//! Saved plugin credentials: one vault file and one OS key per signed-in
//! identity and build, kept under the OS account's home, outside every profile,
//! app data folder and plugin home, so all of them share one lifetime.
//!
//! An owner file keeps its routing metadata readable and encrypts only values.
//! Each value is sealed with XChaCha20-Poly1305 under that owner's key, bound to
//! the owner, vault, profile namespace, plugin, slot and policy. So management
//! can remove an inactive identity's rows without its key, and a moved or
//! edited row fails authentication when it is read. Readable metadata is
//! checked for shape only: it is authenticated only by decrypting its row. The
//! file's key check catches a different, well-formed key before any write. No
//! whole-file MAC, rollback detection or metadata confidentiality is claimed.
//!
//! Locks, always taken in this order and never waited for: `native.lock`
//! (shared by every cooperating process while it can use custody, exclusive to
//! commit or finish a sign-out), `catalog.lock` (shared by credential
//! operations, exclusive to plugin management and sign-out completion), then an
//! owner's lock. Plugin management takes the plugin registry's lock between
//! the catalog and owner locks: while it holds the catalog alone, no
//! credential operation holds an owner's lock. Contention is [`Error::Busy`].
//! Because credential operations hold the catalog shared, any management
//! action can be Busy, even for an unrelated plugin or identity.
//!
//! Reads never create a key. A saved row whose key is missing, denied, wrong or
//! malformed is [`Error::Unreadable`], never absent; only an explicit Reset
//! clears it. Before a first key is added, the owner's lock file and every
//! folder above it are synced, so an erase can find the key.
//!
//! Durability: Unix syncs files and folders (`F_FULLFSYNC` on macOS), so
//! names survive a crash or power loss. Windows flushes file contents and
//! replaces files atomically within a folder, but can't flush folder entries:
//! after an OS crash or power loss, a newly registered owner, a sign-out
//! intent, the finished-sign-out count, a published vault or a removal may
//! not have reached disk. Restarts and ordinary failures see what the disk
//! kept, so a key whose owner's lock file was lost can outlive an erase. A
//! failure after a vault file is renamed into place is [`Error::Uncertain`],
//! never retried automatically.
use crate::secret_slots::SecretSlot;
use base64::{engine::general_purpose::STANDARD, Engine};
use buzz_credential_store::Error as StoreError;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use zeroize::Zeroizing;

const VERSION: u32 = 1;
/// Sign-out records name the cleanup they owe (2); older ones only hash it (1).
const INTENT_VERSION: u32 = 2;
const MAX_INTENT: u64 = 64 * 1024;
const MAX_ENTRIES: usize = 256;
const MAX_FILE: u64 = 1 << 20;
const MAX_OWNERS: usize = 1024;
/// Every owner has a lock and a vault, plus any temporaries a crash left.
const MAX_DIR_ENTRIES: usize = 4 * MAX_OWNERS;
const MAX_VALUE: usize = 512;
const NONCE: usize = 24;
const TAG: usize = 16;
const KEY: usize = 32;
const KEY_CHECK: &[u8] = b"buzz.plugin-vault.key-check.v1";
const ENTRY: &[u8] = b"buzz.plugin-vault.entry.v1";
const NAMESPACE: &[u8] = b"buzz.plugin-vault.namespace.v1";
const CONTEXT: &[u8] = b"buzz.plugin-vault.sign-out-context.v1";
const INTENT: &str = "sign-out.json";
/// How long management waits for credential work, which is short unless an
/// OS prompt is open, before reporting Busy.
const MANAGE_WAIT: std::time::Duration = if cfg!(test) {
    std::time::Duration::from_millis(200)
} else {
    std::time::Duration::from_secs(5)
};
const CUSTODY: &str = "custody-finished";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Build {
    Release,
    Debug,
}
impl Build {
    pub fn current() -> Self {
        if cfg!(debug_assertions) {
            Self::Debug
        } else {
            Self::Release
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Release => "release",
            Self::Debug => "debug",
        }
    }
    /// The OS key store service holding this build's owner keys.
    pub fn service(self) -> &'static str {
        match self {
            Self::Release => "xyz.block.buzz.desktop.plugin-vault-key",
            Self::Debug => "xyz.block.buzz.desktop.plugin-vault-key.debug",
        }
    }
}

/// The OS key store account of `viewer`'s key.
pub fn account(viewer: &str) -> String {
    format!("vault-kek-v1.{viewer}")
}

/// Sanitized outcomes; none carries a credential.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// Another operation holds a lock this one needs.
    Busy,
    /// A sign-out is pending; custody resumes once it finishes.
    SigningOut,
    /// A sign-out finished after this process admitted custody.
    Stale,
    /// No credential is saved for this slot and policy.
    Missing,
    /// A credential is saved but can't be read: its key is missing, malformed
    /// or different, or the row fails authentication. Reset clears it.
    Unreadable,
    /// The OS key store refused or failed.
    Store(StoreError),
    /// A vault file has an unexpected shape, size or name.
    Invalid(&'static str),
    /// Credentials are 1–512 visible ASCII bytes.
    Value,
    /// This identity's vault holds the most rows or bytes it can.
    Full,
    /// The new vault file was renamed into place but couldn't be confirmed durable.
    Uncertain,
    /// The vault's folder can't be found or made durable here.
    Unavailable,
    Io(String),
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Busy => f.write_str("Saved plugin credentials are in use; try again in a moment"),
            Self::SigningOut => f.write_str(
                "Buzz is signing out; saved plugin credentials are unavailable until it finishes",
            ),
            Self::Stale => f.write_str("Buzz signed out in another window; restart Buzz"),
            Self::Missing => f.write_str("No credential is saved"),
            Self::Unreadable => {
                f.write_str("The saved credential can't be read; reset saved plugin credentials")
            }
            Self::Store(error) => write!(f, "Secure storage failed: {error:?}"),
            Self::Invalid(what) => write!(f, "Saved plugin credentials are unreadable: {what}"),
            Self::Value => f.write_str("A credential must be 1–512 visible ASCII characters"),
            Self::Full => f.write_str("Too many saved plugin credentials"),
            Self::Uncertain => f.write_str(
                "Saving may not have finished; check the credential before relying on it",
            ),
            Self::Unavailable => {
                f.write_str("Saved plugin credentials are unavailable on this device")
            }
            Self::Io(error) => write!(f, "Saved plugin credentials: {error}"),
        }
    }
}
impl From<Error> for String {
    fn from(error: Error) -> Self {
        error.to_string()
    }
}
pub type Result<T> = std::result::Result<T, Error>;
fn io(error: std::io::Error) -> Error {
    Error::Io(error.to_string())
}

/// The OS key store, by account under one build's service.
pub trait Keys: Send + Sync {
    fn read(&self, account: &str) -> std::result::Result<Zeroizing<Vec<u8>>, StoreError>;
    /// Create-only.
    fn add(&self, account: &str, value: &[u8]) -> std::result::Result<(), StoreError>;
    fn delete(&self, account: &str) -> std::result::Result<(), StoreError>;
}

/// This OS account's key store.
pub struct OsKeys(pub Build);
impl Keys for OsKeys {
    fn read(&self, account: &str) -> std::result::Result<Zeroizing<Vec<u8>>, StoreError> {
        buzz_credential_store::read(self.0.service(), account)
    }
    fn add(&self, account: &str, value: &[u8]) -> std::result::Result<(), StoreError> {
        buzz_credential_store::add(self.0.service(), account, value)
    }
    fn delete(&self, account: &str) -> std::result::Result<(), StoreError> {
        buzz_credential_store::delete(self.0.service(), account)
    }
}

/// The profile namespace: a hash of the plugin home and profile name, so
/// profiles keep separate credentials in one owner's vault. A home not created
/// yet resolves through its deepest existing folder, as it will once created.
pub fn namespace(home: &Path, profile: &str) -> Result<String> {
    crate::valid_id(profile).map_err(|_| Error::Invalid("profile"))?;
    let mut existing = home.to_path_buf();
    let mut rest = Vec::new();
    let canonical = loop {
        match existing.canonicalize() {
            Ok(path) => break path,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let name = existing.file_name().ok_or(Error::Unavailable)?.to_owned();
                rest.push(name);
                existing = existing.parent().ok_or(Error::Unavailable)?.to_path_buf();
            }
            Err(error) => return Err(io(error)),
        }
    };
    let path = rest
        .iter()
        .rev()
        .fold(canonical, |path, name| path.join(name));
    let path = path.to_str().ok_or(Error::Unavailable)?;
    Ok(hex(&digest(&[
        NAMESPACE,
        path.as_bytes(),
        profile.as_bytes(),
    ])))
}

/// One build's vault folder.
#[derive(Clone, Debug)]
pub struct Root {
    base: PathBuf,
    dir: PathBuf,
    build: Build,
}
impl Root {
    /// The build's folder under the OS account's home.
    pub fn os(build: Build) -> Result<Self> {
        let home = buzz_credential_store::os_account_home().map_err(|_| Error::Unavailable)?;
        Ok(Self::at(home, build))
    }
    /// The build's folder under `home` instead; for tests.
    pub fn at(home: PathBuf, build: Build) -> Self {
        let dir = home
            .join(".buzz-foundation")
            .join("plugin-vaults")
            .join(build.name());
        Self {
            base: home,
            dir,
            build,
        }
    }
    pub fn build(&self) -> Build {
        self.build
    }
    pub fn folder(&self) -> &Path {
        &self.dir
    }
    fn owners(&self) -> PathBuf {
        self.dir.join("owners")
    }
    fn owner_lock(&self, viewer: &str) -> PathBuf {
        self.owners().join(format!("{viewer}.lock"))
    }
    fn owner_file(&self, viewer: &str) -> PathBuf {
        self.owners().join(format!("{viewer}.vault"))
    }
    /// Create `dir` one folder at a time below the OS account's home,
    /// refusing a link or file in the folders Buzz owns before creating
    /// anything inside it.
    fn ensure(&self, dir: &Path) -> Result<()> {
        let rest = dir
            .strip_prefix(&self.base)
            .map_err(|_| Error::Unavailable)?;
        // The OS account's home is the trusted boundary; only folders below it are checked.
        fs::create_dir_all(&self.base).map_err(io)?;
        let mut folder = self.base.clone();
        for name in rest.components() {
            folder.push(name);
            if self.checked(&folder)? {
                continue;
            }
            let builder = fs::DirBuilder::new();
            #[cfg(unix)]
            let builder = {
                let mut builder = builder;
                std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
                builder
            };
            match builder.create(&folder) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(error) => return Err(io(error)),
            }
            if !self.checked(&folder)? {
                return Err(Error::Invalid("a vault folder is a link or not a folder"));
            }
        }
        Ok(())
    }
    /// Whether `dir` is there, checking each folder from the OS account's
    /// home down as `ensure` does: a missing one is absence, but a link or
    /// file where Buzz keeps a folder is an error, so a missing record or
    /// owners folder never hides one.
    fn found(&self, dir: &Path) -> Result<bool> {
        let rest = dir
            .strip_prefix(&self.base)
            .map_err(|_| Error::Unavailable)?;
        let mut folder = self.base.clone();
        for name in rest.components() {
            folder.push(name);
            if !self.checked(&folder)? {
                return Ok(false);
            }
        }
        Ok(true)
    }
    /// Whether `folder`, below the OS account's home, is a folder; absent is
    /// `false`. `.buzz-foundation` is the OS user's to place, so it may link to
    /// a folder elsewhere. Every folder Buzz makes inside it must be real:
    /// cleanup lists and removes through them, so a link would lead it out.
    fn checked(&self, folder: &Path) -> Result<bool> {
        if folder.parent() == Some(self.base.as_path()) {
            followed_folder(folder)
        } else {
            real_folder(folder)
        }
    }
    /// A lock file, opened writable since some platforms lock exclusively
    /// only through a writable handle; created only when `create`.
    fn lock_file(&self, path: &Path, create: bool) -> Result<Option<File>> {
        self.ensure(path.parent().ok_or(Error::Unavailable)?)?;
        match open_nofollow(path, create, true) {
            Ok(file) => Ok(Some(file)),
            Err(error) if !create && error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(io(error)),
        }
    }
    fn native(&self) -> Result<File> {
        self.lock_file(&self.dir.join("native.lock"), true)
            .map(|file| file.expect("created"))
    }
    fn catalog(&self, exclusive: bool) -> Result<Lock> {
        let file = self
            .lock_file(&self.dir.join("catalog.lock"), true)?
            .expect("created");
        Lock::take(file, exclusive)
    }

    /// Hold the lifetime fence shared, as every cooperating native app does
    /// while it runs; Busy while a sign-out holds it.
    pub fn hold(&self) -> Result<Lifetime> {
        let lifetime = self.lifetime()?;
        try_lock(&lifetime.0, false)?;
        Ok(lifetime)
    }
    /// The lifetime fence, not yet locked, for a launch that waits its turn.
    pub fn lifetime(&self) -> Result<Lifetime> {
        self.native().map(Lifetime)
    }

    /// How many vault-aware sign-outs have finished. A process compares it
    /// after taking the lifetime fence again: a change means its identity was
    /// signed out meanwhile.
    pub fn custody(&self) -> Result<u64> {
        if !self.found(&self.dir)? {
            return Ok(0);
        }
        match fs::symlink_metadata(self.dir.join(CUSTODY)) {
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(0),
            Err(error) => Err(io(error)),
            Ok(meta) if meta.is_file() => Ok(meta.len()),
            Ok(_) => Err(Error::Invalid("the sign-out record is not a file")),
        }
    }

    /// The pending sign-out, if any. Malformed, oversized, or writable by
    /// another account is `Some(None)`, never absence; failing to read it is
    /// an error.
    pub fn pending(&self) -> Result<Option<Option<Intent>>> {
        if !self.found(&self.dir)? {
            return Ok(None);
        }
        let path = self.dir.join(INTENT);
        let file = match open_nofollow(&path, false, false) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            other => other.map_err(io)?,
        };
        let private = private(&file.metadata().map_err(io)?)
            && private(&fs::symlink_metadata(&self.dir).map_err(io)?);
        let bytes = match read_bounded(file, MAX_INTENT) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::FileTooLarge => return Ok(Some(None)),
            Err(error) => return Err(io(error)),
        };
        Ok(Some(
            serde_json::from_slice::<Intent>(&bytes)
                .ok()
                .filter(|intent| private && intent.valid()),
        ))
    }

    /// Durably record a sign-out. The caller holds the lifetime fence alone.
    pub fn commit_intent(&self, intent: &Intent) -> Result<()> {
        if !intent.valid() {
            return Err(Error::Invalid("sign-out"));
        }
        let bytes = serde_json::to_vec(intent).map_err(|e| Error::Io(e.to_string()))?;
        if bytes.len() as u64 > MAX_INTENT {
            return Err(Error::Invalid("sign-out size"));
        }
        self.ensure(&self.dir)?;
        publish(&self.dir, INTENT, ".", &bytes)?;
        self.sync_ancestors(&self.dir)
    }

    /// Take the catalog alone to finish a sign-out. The caller holds the
    /// lifetime fence alone, so no cooperating process uses custody.
    pub fn complete(&self) -> Result<Completion<'_>> {
        Ok(Completion {
            root: self,
            _catalog: self.catalog(true)?,
        })
    }

    /// Take the catalog alone for a plugin management action. Actions in this
    /// process wait for each other; one in another process, or a credential
    /// in use, is waited for briefly, then Busy.
    pub fn manage(&self) -> Result<Management<'_>> {
        static MANAGING: Mutex<()> = Mutex::new(());
        let process = MANAGING.lock().unwrap_or_else(|e| e.into_inner());
        let start = std::time::Instant::now();
        loop {
            let attempt = self.native().and_then(|native| {
                try_lock(&native, false)?;
                Ok((Lock(native), self.catalog(true)?))
            });
            match attempt {
                Ok((native, catalog)) => {
                    return Ok(Management {
                        root: self,
                        _catalog: catalog,
                        _native: native,
                        _process: process,
                    })
                }
                Err(Error::Busy) if start.elapsed() < MANAGE_WAIT => {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
                Err(error) => return Err(error),
            }
        }
    }

    /// Sync `dir` and every folder up to the OS account's home, so newly
    /// created folders survive a crash.
    fn sync_ancestors(&self, dir: &Path) -> Result<()> {
        for folder in dir.ancestors() {
            sync_dir(folder).map_err(|_| Error::Unavailable)?;
            if folder == self.base {
                return Ok(());
            }
        }
        Err(Error::Unavailable)
    }

    fn read_owner(&self, viewer: &str) -> Result<Option<OwnerFile>> {
        Ok(match self.read_payload(viewer)? {
            None => None,
            Some(payload) => Some(payload.map_err(Error::Invalid)?),
        })
    }

    /// `viewer`'s vault, telling apart a file that was read but is positively
    /// invalid (the inner error) from a failure to read it (the outer one).
    fn read_payload(
        &self,
        viewer: &str,
    ) -> Result<Option<std::result::Result<OwnerFile, &'static str>>> {
        let file = match open_nofollow(&self.owner_file(viewer), false, false) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            other => other.map_err(io)?,
        };
        let bytes = match read_bounded(file, MAX_FILE) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::FileTooLarge => {
                return Ok(Some(Err("vault size")))
            }
            Err(error) => return Err(io(error)),
        };
        let Ok(owner) = serde_json::from_slice::<OwnerFile>(&bytes) else {
            return Ok(Some(Err("vault format")));
        };
        Ok(Some(owner.check(self.build, viewer).map(|()| owner)))
    }

    fn write_owner(&self, viewer: &str, owner: &OwnerFile) -> Result<()> {
        let bytes = serde_json::to_vec(owner).map_err(|e| Error::Io(e.to_string()))?;
        if bytes.len() as u64 > MAX_FILE {
            return Err(Error::Full);
        }
        publish(
            &self.owners(),
            &format!("{viewer}.vault"),
            &format!("{viewer}.vault."),
            &bytes,
        )
    }

    /// Remove `viewer`'s vault and temporaries; its key must already be gone.
    fn remove_data(&self, viewer: &str, temps: &[PathBuf]) -> Result<()> {
        for path in std::iter::once(self.owner_file(viewer)).chain(temps.iter().cloned()) {
            match fs::remove_file(&path) {
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                other => other.map_err(io)?,
            }
        }
        sync_existing(&self.owners())
    }

    /// The owners directory, bounded: each owner's lock, vault and
    /// temporaries, or only `viewer`'s. Names Buzz doesn't use are skipped
    /// unopened; a name it uses that isn't a regular file is an error.
    fn list(&self, viewer: Option<&str>) -> Result<BTreeMap<String, Files>> {
        if !self.found(&self.owners())? {
            return Ok(BTreeMap::new());
        }
        let entries = match fs::read_dir(self.owners()) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
            other => other.map_err(io)?,
        };
        let mut owners = BTreeMap::<String, Files>::new();
        for (count, entry) in entries.enumerate() {
            if count >= MAX_DIR_ENTRIES {
                return Err(Error::Invalid("too many vault files"));
            }
            let entry = entry.map_err(io)?;
            let name = entry.file_name();
            let Some((owner, kind)) = name.to_str().and_then(parse_name) else {
                continue;
            };
            if viewer.is_some_and(|viewer| viewer != owner) {
                continue;
            }
            if !entry.file_type().map_err(io)?.is_file() {
                return Err(Error::Invalid("a vault entry is not a file"));
            }
            let files = owners.entry(owner.to_owned()).or_default();
            match kind {
                Kind::Lock => files.lock = true,
                Kind::Vault => files.vault = true,
                Kind::Temp => files.temps.push(entry.path()),
            }
            if owners.len() > MAX_OWNERS {
                return Err(Error::Invalid("too many saved identities"));
            }
        }
        Ok(owners)
    }

    fn temps(&self, viewer: &str) -> Result<Vec<PathBuf>> {
        Ok(self
            .list(Some(viewer))?
            .remove(viewer)
            .map(|files| files.temps)
            .unwrap_or_default())
    }

    /// Register `viewer` durably before its first key is added: its lock file
    /// and every folder above it reach disk, so an erase finds the key even if
    /// Buzz stops before anything else is written.
    fn register(&self, lock: &File) -> Result<()> {
        #[cfg(test)]
        tests::fault(tests::Point::Register)?;
        lock.sync_all().map_err(|_| Error::Unavailable)?;
        self.sync_ancestors(&self.owners())
    }

    /// Delete `viewer`'s key, confirming it is absent, then its vault.
    fn retire(&self, keys: &dyn Keys, viewer: &str, temps: &[PathBuf]) -> Result<()> {
        match keys.delete(&account(viewer)) {
            Ok(()) | Err(StoreError::Absent) => {}
            Err(error) => return Err(Error::Store(error)),
        }
        self.remove_data(viewer, temps)
    }
}

#[derive(Default)]
struct Files {
    lock: bool,
    vault: bool,
    temps: Vec<PathBuf>,
}
enum Kind {
    Lock,
    Vault,
    Temp,
}
fn parse_name(name: &str) -> Option<(&str, Kind)> {
    let (viewer, rest) = name.split_at_checked(64)?;
    if !valid_viewer(viewer) {
        return None;
    }
    match rest {
        ".lock" => Some((viewer, Kind::Lock)),
        ".vault" => Some((viewer, Kind::Vault)),
        _ => rest
            .strip_prefix(".vault.")
            .and_then(|rest| rest.strip_suffix(".tmp"))
            .filter(|random| {
                (1..=32).contains(&random.len())
                    && random.bytes().all(|b| b.is_ascii_alphanumeric())
            })
            .map(|_| (viewer, Kind::Temp)),
    }
}

/// Credentials are 1–512 visible ASCII bytes.
pub fn valid_value(value: &[u8]) -> bool {
    (1..=MAX_VALUE).contains(&value.len()) && value.iter().all(u8::is_ascii_graphic)
}

pub fn valid_viewer(viewer: &str) -> bool {
    viewer.len() == 64
        && viewer
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The lifetime fence one native app holds, shared, for as long as it runs.
/// Sign-out lets go and takes it alone, as with the instance locks.
pub struct Lifetime(File);
#[allow(clippy::incompatible_msrv)] // `File` locking is Rust 1.89, this crate's MSRV.
impl Lifetime {
    pub fn unlock(&self) -> std::io::Result<()> {
        self.0.unlock()
    }
    pub fn try_exclusive(&self) -> bool {
        self.0.try_lock().is_ok()
    }
    pub fn try_shared(&self) -> bool {
        self.0.try_lock_shared().is_ok()
    }
}

/// A sign-out in progress.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Intent {
    pub version: u32,
    pub wipe: bool,
    pub remove_agents: bool,
    /// The signed-in identity when sign-out began, or none if there was none.
    pub owner: Option<String>,
    /// The app identifier it began under.
    pub identifier: String,
    /// Version 1 only: a hash of where it began, so only a launch with the
    /// same app identifier and storage folders can finish it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    /// Version 2 only: the cleanup it owes, recorded and interpreted by the
    /// native app, so any compatible launch can finish it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup: Option<Cleanup>,
}
impl Intent {
    pub fn new(
        wipe: bool,
        remove_agents: bool,
        owner: Option<String>,
        identifier: String,
        cleanup: Cleanup,
    ) -> Self {
        Self {
            version: INTENT_VERSION,
            wipe,
            remove_agents,
            owner,
            identifier,
            context: None,
            cleanup: Some(cleanup),
        }
    }
    fn valid(&self) -> bool {
        let format = match self.version {
            1 => self.cleanup.is_none() && self.context.as_deref().is_some_and(valid_hash),
            INTENT_VERSION => self.context.is_none() && self.cleanup.is_some(),
            _ => false,
        };
        format
            && self.owner.as_deref().is_none_or(valid_viewer)
            && (1..=255).contains(&self.identifier.len())
    }
}

/// A sign-out's cleanup, kept as the exact JSON the native app wrote. This
/// crate bounds it with the record; only the native app gives it meaning.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(transparent)]
pub struct Cleanup(Box<RawValue>);
impl Cleanup {
    pub fn new(value: &impl Serialize) -> Result<Self> {
        serde_json::value::to_raw_value(value)
            .map(Self)
            .map_err(|e| Error::Io(e.to_string()))
    }
    pub fn json(&self) -> &str {
        self.0.get()
    }
}
impl PartialEq for Cleanup {
    fn eq(&self, other: &Self) -> bool {
        self.json() == other.json()
    }
}
impl Eq for Cleanup {}

/// Exclusive ownership for finishing a sign-out.
pub struct Completion<'a> {
    root: &'a Root,
    _catalog: Lock,
}
impl Completion<'_> {
    /// Delete `viewer`'s key and vault, leaving every other identity alone.
    /// Absence of the vault doesn't skip the key: a first save may have
    /// stopped right after adding it.
    pub fn retire_owner(&self, keys: &dyn Keys, viewer: &str) -> Result<()> {
        if !valid_viewer(viewer) {
            return Err(Error::Invalid("identity"));
        }
        let temps = self.root.temps(viewer)?;
        self.root.retire(keys, viewer, &temps)?;
        self.reclaim(viewer)
    }

    /// Delete every identity's key and vault in this build. Each key comes
    /// from its file's name, so a malformed vault never hides one. Continues
    /// past a failure and returns the first; some identities may be erased.
    pub fn remove_all(&self, keys: &dyn Keys) -> Result<()> {
        let mut outcome = Ok(());
        for (viewer, files) in self.root.list(None)? {
            let result = self
                .root
                .retire(keys, &viewer, &files.temps)
                .and_then(|()| self.reclaim(&viewer));
            if outcome.is_ok() {
                outcome = result;
            }
        }
        outcome
    }

    /// Lock files go once the key and data are gone; nothing else can hold
    /// one while the lifetime fence is held alone.
    fn reclaim(&self, viewer: &str) -> Result<()> {
        match fs::remove_file(self.root.owner_lock(viewer)) {
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            other => other.map_err(io)?,
        }
        sync_existing(&self.root.owners())
    }

    /// Record that a sign-out finished. Repeating it on a retry is harmless.
    pub fn advance_custody(&self) -> Result<()> {
        #[cfg(test)]
        tests::fault(tests::Point::Custody)?;
        let mut file = open_nofollow(&self.root.dir.join(CUSTODY), true, true).map_err(io)?;
        file.seek(SeekFrom::End(0))
            .and_then(|_| file.write_all(b"."))
            .and_then(|()| file.sync_all())
            .map_err(io)?;
        sync_dir(&self.root.dir).map_err(io)
    }

    /// Remove the pending sign-out, after everything it owed is done.
    pub fn retire_intent(&self) -> Result<()> {
        #[cfg(test)]
        tests::fault(tests::Point::Retire)?;
        match fs::remove_file(self.root.dir.join(INTENT)) {
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            other => other.map_err(io)?,
        }
        sync_dir(&self.root.dir).map_err(io)
    }
}

/// Exclusive ownership for one plugin management action.
pub struct Management<'a> {
    root: &'a Root,
    _catalog: Lock,
    _native: Lock,
    _process: MutexGuard<'static, ()>,
}
impl Management<'_> {
    /// Remove `plugin`'s rows in `namespace` from every identity's vault,
    /// except those for a `(slot, policy hash)` in `keep`; all of the
    /// namespace's rows when `plugin` is `None`. Never reads a key. Other rows
    /// stay byte-for-byte. A vault that is read but invalid stays untouched:
    /// every credential operation but Reset already refuses it, so none of its
    /// rows can be used again. Continues past a failure and returns the first.
    /// Succeeds only once the owners folder is synced, even when nothing was
    /// left to remove: an earlier, uncertain removal may not be on disk yet.
    pub fn purge(
        &self,
        namespace: &str,
        plugin: Option<&str>,
        keep: &[(String, String)],
    ) -> Result<()> {
        let mut outcome = Ok(());
        for (viewer, files) in self.root.list(None)? {
            if !files.vault {
                continue;
            }
            let result = self.purge_owner(&viewer, namespace, plugin, keep);
            if outcome.is_ok() {
                outcome = result;
            }
        }
        outcome?;
        #[cfg(test)]
        tests::fault(tests::Point::Settle)?;
        sync_existing(&self.root.owners())
    }
    fn purge_owner(
        &self,
        viewer: &str,
        namespace: &str,
        plugin: Option<&str>,
        keep: &[(String, String)],
    ) -> Result<()> {
        let lock = self.root.lock_file(&self.root.owner_lock(viewer), true)?;
        let _owner = Lock::take(lock.expect("created"), true)?;
        let Some(Ok(mut owner)) = self.root.read_payload(viewer)? else {
            return Ok(());
        };
        let before = owner.entries.len();
        owner.entries.retain(|entry| {
            entry.namespace != namespace
                || plugin.is_some_and(|plugin| entry.plugin != plugin)
                || keep
                    .iter()
                    .any(|(slot, policy)| entry.slot == *slot && entry.policy_hash == *policy)
        });
        if owner.entries.len() == before {
            return Ok(());
        }
        self.root.write_owner(viewer, &owner)
    }
}

/// The `(slot, policy hash)` pairs a manifest's slots authorize.
pub fn policies(slots: &[SecretSlot]) -> Vec<(String, String)> {
    slots
        .iter()
        .map(|slot| (slot.id.clone(), slot.policy_hash()))
        .collect()
}

/// One process's credential custody: its key store and the sign-out count
/// it admitted custody at.
pub struct Vault {
    root: Root,
    keys: Arc<dyn Keys>,
    custody: u64,
}
impl Vault {
    pub fn open(root: Root, keys: Arc<dyn Keys>) -> Result<Self> {
        let custody = root.custody()?;
        Ok(Self {
            root,
            keys,
            custody,
        })
    }
    pub fn root(&self) -> &Root {
        &self.root
    }

    /// The lifetime fence and catalog, refusing while a sign-out is pending or
    /// after one finished since this process admitted custody.
    fn admit(&self) -> Result<(Lock, Lock)> {
        let native = self.root.native()?;
        try_lock(&native, false)?;
        if self.root.pending()?.is_some() {
            return Err(Error::SigningOut);
        }
        if self.root.custody()? != self.custody {
            return Err(Error::Stale);
        }
        Ok((Lock(native), self.root.catalog(false)?))
    }
    fn owner(&self, viewer: &str, exclusive: bool, create: bool) -> Result<Option<(Lock, File)>> {
        if !valid_viewer(viewer) {
            return Err(Error::Invalid("identity"));
        }
        let Some(file) = self.root.lock_file(&self.root.owner_lock(viewer), create)? else {
            return Ok(None);
        };
        let handle = file.try_clone().map_err(io)?;
        Ok(Some((Lock::take(file, exclusive)?, handle)))
    }

    fn read_key(&self, viewer: &str) -> Result<Kek> {
        match self.keys.read(&account(viewer)) {
            Ok(bytes) => Kek::decode(&bytes),
            Err(StoreError::Absent | StoreError::Corrupt) => Err(Error::Unreadable),
            Err(error) => Err(Error::Store(error)),
        }
    }

    /// The saved credential for `slot` under its current policy. Never creates
    /// a key; a row saved under another policy is missing.
    pub fn read(
        &self,
        viewer: &str,
        namespace: &str,
        plugin: &str,
        slot: &SecretSlot,
    ) -> Result<Zeroizing<Vec<u8>>> {
        let _admitted = self.admit()?;
        let Some(_owner) = self.owner(viewer, false, false)? else {
            return Err(Error::Missing);
        };
        let owner = self.root.read_owner(viewer)?.ok_or(Error::Missing)?;
        let entry = owner
            .entries
            .iter()
            .find(|e| e.namespace == namespace && e.plugin == plugin && e.slot == slot.id)
            .filter(|e| e.policy_hash == slot.policy_hash())
            .ok_or(Error::Missing)?;
        let kek = self.read_key(viewer)?;
        owner.verify(&kek)?;
        kek.open(&owner.entry_aad(entry), &entry.nonce, &entry.ciphertext)
    }

    /// Save `value` for `slot`, replacing any saved one. Only a first save with
    /// no vault or temporaries creates a key, after registering the owner.
    pub fn save(
        &self,
        viewer: &str,
        namespace: &str,
        plugin: &str,
        slot: &SecretSlot,
        value: &[u8],
    ) -> Result<()> {
        if !valid_value(value) {
            return Err(Error::Value);
        }
        crate::valid_id(plugin).map_err(|_| Error::Invalid("plugin"))?;
        // Checked before any effect: a saved bad ID would make every read of
        // this identity's file refuse its other credentials too.
        crate::valid_id(&slot.id).map_err(|_| Error::Invalid("slot"))?;
        if !valid_hash(namespace) {
            return Err(Error::Invalid("namespace"));
        }
        let _admitted = self.admit()?;
        let (_owner, lock) = self.owner(viewer, true, true)?.expect("created");
        let (mut owner, kek) = match self.root.read_owner(viewer)? {
            Some(owner) => {
                let kek = self.read_key(viewer)?;
                owner.verify(&kek)?;
                (owner, kek)
            }
            None => {
                let kek = self.first_key(viewer, &lock)?;
                (OwnerFile::new(self.root.build, viewer, &kek)?, kek)
            }
        };
        owner
            .entries
            .retain(|e| !(e.namespace == namespace && e.plugin == plugin && e.slot == slot.id));
        if owner.entries.len() >= MAX_ENTRIES {
            return Err(Error::Full);
        }
        let mut entry = Entry {
            namespace: namespace.into(),
            plugin: plugin.into(),
            slot: slot.id.clone(),
            policy_hash: slot.policy_hash(),
            nonce: String::new(),
            ciphertext: String::new(),
        };
        let sealed = kek.seal(&owner.entry_aad(&entry), value)?;
        (entry.nonce, entry.ciphertext) = (sealed.nonce, sealed.ciphertext);
        owner.entries.push(entry);
        self.root.write_owner(viewer, &owner)
    }

    /// The key for a vault that doesn't exist yet: the saved one when a first
    /// save stopped after adding it, else a new one, but only with no
    /// temporaries left and once the owner is durably registered.
    fn first_key(&self, viewer: &str, lock: &File) -> Result<Kek> {
        // Only confirmed absence may create; anything else is never absence.
        match self.keys.read(&account(viewer)) {
            // Registered before its first vault too: the owners folder may
            // have been recreated since the key was added.
            Ok(bytes) => {
                let kek = Kek::decode(&bytes)?;
                self.root.register(lock)?;
                return Ok(kek);
            }
            Err(StoreError::Absent) => {}
            Err(StoreError::Corrupt) => return Err(Error::Unreadable),
            Err(error) => return Err(Error::Store(error)),
        }
        if !self.root.temps(viewer)?.is_empty() {
            return Err(Error::Unreadable);
        }
        self.root.register(lock)?;
        let (kek, text) = Kek::generate()?;
        match self.keys.add(&account(viewer), text.as_bytes()) {
            Ok(()) => Ok(kek),
            Err(StoreError::Occupied) => self.read_key(viewer),
            Err(error) => Err(Error::Store(error)),
        }
    }

    /// Remove one slot's credential; never reads a key.
    pub fn clear(&self, viewer: &str, namespace: &str, plugin: &str, slot: &str) -> Result<()> {
        let _admitted = self.admit()?;
        let Some(_owner) = self.owner(viewer, true, false)? else {
            return Ok(());
        };
        let Some(mut owner) = self.root.read_owner(viewer)? else {
            return Ok(());
        };
        let before = owner.entries.len();
        owner
            .entries
            .retain(|e| !(e.namespace == namespace && e.plugin == plugin && e.slot == slot));
        if owner.entries.len() == before {
            return Ok(());
        }
        self.root.write_owner(viewer, &owner)
    }

    /// Delete `viewer`'s key, then every credential it saved in this build,
    /// across profiles. No new key is made until the next save.
    pub fn reset(&self, viewer: &str) -> Result<()> {
        let _admitted = self.admit()?;
        let _owner = self.owner(viewer, true, true)?;
        let temps = self.root.temps(viewer)?;
        self.root.retire(self.keys.as_ref(), viewer, &temps)
    }
}

/// An owner's vault file.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerFile {
    version: u32,
    build: Build,
    owner: String,
    vault_id: String,
    key_check: Sealed,
    entries: Vec<Entry>,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    nonce: String,
    ciphertext: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    namespace: String,
    plugin: String,
    slot: String,
    policy_hash: String,
    nonce: String,
    ciphertext: String,
}
impl OwnerFile {
    fn new(build: Build, viewer: &str, kek: &Kek) -> Result<Self> {
        let mut id = [0; 16];
        random(&mut id)?;
        let mut owner = Self {
            version: VERSION,
            build,
            owner: viewer.into(),
            vault_id: hex(&id),
            key_check: Sealed::default(),
            entries: Vec::new(),
        };
        owner.key_check = kek.seal(&owner.header_aad(), KEY_CHECK)?;
        Ok(owner)
    }
    /// Shape only: this authenticates nothing.
    fn check(&self, build: Build, viewer: &str) -> std::result::Result<(), &'static str> {
        let sealed = |nonce: &str, ciphertext: &str, sizes: std::ops::RangeInclusive<usize>| {
            decode(nonce).is_some_and(|nonce| nonce.len() == NONCE)
                && decode(ciphertext).is_some_and(|text| sizes.contains(&text.len()))
        };
        if self.version != VERSION || self.build != build || self.owner != viewer {
            return Err("vault owner");
        }
        if self.vault_id.len() != 32
            || !self
                .vault_id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !sealed(
                &self.key_check.nonce,
                &self.key_check.ciphertext,
                KEY_CHECK.len() + TAG..=KEY_CHECK.len() + TAG,
            )
        {
            return Err("vault header");
        }
        if self.entries.len() > MAX_ENTRIES {
            return Err("too many credentials");
        }
        let mut tuples = std::collections::BTreeSet::new();
        for entry in &self.entries {
            if !valid_hash(&entry.namespace)
                || crate::valid_id(&entry.plugin).is_err()
                || crate::valid_id(&entry.slot).is_err()
                || !valid_hash(&entry.policy_hash)
                || !sealed(&entry.nonce, &entry.ciphertext, 1 + TAG..=MAX_VALUE + TAG)
                || !tuples.insert((&entry.namespace, &entry.plugin, &entry.slot))
            {
                return Err("vault entry");
            }
        }
        Ok(())
    }
    fn header_aad(&self) -> Vec<u8> {
        frame(&[
            KEY_CHECK,
            &self.version.to_be_bytes(),
            self.build.name().as_bytes(),
            self.owner.as_bytes(),
            self.vault_id.as_bytes(),
        ])
    }
    fn entry_aad(&self, entry: &Entry) -> Vec<u8> {
        frame(&[
            ENTRY,
            &self.version.to_be_bytes(),
            self.build.name().as_bytes(),
            self.owner.as_bytes(),
            self.vault_id.as_bytes(),
            entry.namespace.as_bytes(),
            entry.plugin.as_bytes(),
            entry.slot.as_bytes(),
            entry.policy_hash.as_bytes(),
        ])
    }
    /// Whether `kek` is this vault's key.
    fn verify(&self, kek: &Kek) -> Result<()> {
        let check = kek.open(
            &self.header_aad(),
            &self.key_check.nonce,
            &self.key_check.ciphertext,
        )?;
        if check.as_slice() != KEY_CHECK {
            return Err(Error::Unreadable);
        }
        Ok(())
    }
}

/// An owner key. The key store holds it as canonical base64 ASCII text,
/// which every platform adapter stores unchanged.
struct Kek(Zeroizing<[u8; KEY]>);
impl Kek {
    fn generate() -> Result<(Self, Zeroizing<String>)> {
        let mut key = Zeroizing::new([0; KEY]);
        random(key.as_mut())?;
        let text = Zeroizing::new(STANDARD.encode(key.as_ref()));
        Ok((Self(key), text))
    }
    fn decode(text: &[u8]) -> Result<Self> {
        let bytes = Zeroizing::new(STANDARD.decode(text).map_err(|_| Error::Unreadable)?);
        let key: [u8; KEY] = bytes.as_slice().try_into().map_err(|_| Error::Unreadable)?;
        let key = Zeroizing::new(key);
        if Zeroizing::new(STANDARD.encode(key.as_ref())).as_bytes() != text {
            return Err(Error::Unreadable);
        }
        Ok(Self(key))
    }
    fn cipher(&self) -> XChaCha20Poly1305 {
        XChaCha20Poly1305::new(self.0.as_ref().into())
    }
    fn seal(&self, aad: &[u8], value: &[u8]) -> Result<Sealed> {
        let mut nonce = [0; NONCE];
        random(&mut nonce)?;
        let ciphertext = self
            .cipher()
            .encrypt(XNonce::from_slice(&nonce), Payload { msg: value, aad })
            .map_err(|_| Error::Unavailable)?;
        Ok(Sealed {
            nonce: STANDARD.encode(nonce),
            ciphertext: STANDARD.encode(ciphertext),
        })
    }
    fn open(&self, aad: &[u8], nonce: &str, ciphertext: &str) -> Result<Zeroizing<Vec<u8>>> {
        let nonce = decode(nonce)
            .filter(|n| n.len() == NONCE)
            .ok_or(Error::Unreadable)?;
        let ciphertext = decode(ciphertext).ok_or(Error::Unreadable)?;
        self.cipher()
            .decrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &ciphertext,
                    aad,
                },
            )
            .map(Zeroizing::new)
            .map_err(|_| Error::Unreadable)
    }
}

struct Lock(File);
#[allow(clippy::incompatible_msrv)] // `File` locking; see `Lifetime`.
impl Lock {
    fn take(file: File, exclusive: bool) -> Result<Self> {
        try_lock(&file, exclusive)?;
        Ok(Self(file))
    }
}
#[allow(clippy::incompatible_msrv)]
impl Drop for Lock {
    fn drop(&mut self) {
        // A forked child can keep the open file description; let go explicitly.
        let _ = self.0.unlock();
    }
}
#[allow(clippy::incompatible_msrv)]
fn try_lock(file: &File, exclusive: bool) -> Result<()> {
    let result = if exclusive {
        file.try_lock()
    } else {
        file.try_lock_shared()
    };
    result.map_err(|error| match error {
        fs::TryLockError::WouldBlock => Error::Busy,
        fs::TryLockError::Error(error) => io(error),
    })
}

fn open_nofollow(path: &Path, create: bool, write: bool) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(write || create);
    if create {
        options.create(true).truncate(false);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW).mode(0o600);
    }
    #[cfg(windows)]
    if fs::symlink_metadata(path).is_ok_and(|meta| !meta.is_file()) {
        return Err(std::io::Error::other("not a regular file"));
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    Ok(file)
}

fn read_bounded(file: File, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(ErrorKind::FileTooLarge.into());
    }
    Ok(bytes)
}

/// Replace `dir/name` with `bytes` through a private temporary named with
/// `prefix`. A failure before the rename keeps the old file; after it, the
/// outcome is uncertain.
fn publish(dir: &Path, name: &str, prefix: &str, bytes: &[u8]) -> Result<()> {
    let mut temp = tempfile::Builder::new()
        .prefix(prefix)
        .suffix(".tmp")
        .tempfile_in(dir)
        .map_err(io)?;
    temp.write_all(bytes)
        .and_then(|()| temp.as_file().sync_all())
        .map_err(io)?;
    #[cfg(test)]
    tests::fault(tests::Point::BeforeRename)?;
    temp.persist(dir.join(name)).map_err(|e| io(e.error))?;
    #[cfg(test)]
    tests::fault(tests::Point::AfterRename).map_err(|_| Error::Uncertain)?;
    sync_dir(dir).map_err(|_| Error::Uncertain)
}

/// Flush a folder's entries where the platform can; elsewhere only file
/// contents are flushed (see the module's durability note).
fn sync_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    return File::open(path)?.sync_all();
    #[cfg(not(unix))]
    fs::symlink_metadata(path).map(drop)
}

/// Whether only this OS account can replace or write what `meta` describes.
#[cfg(unix)]
fn private(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: geteuid takes nothing and cannot fail.
    meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0
}
/// Elsewhere the folder's inherited access from the OS account's home applies.
#[cfg(not(unix))]
fn private(_meta: &fs::Metadata) -> bool {
    true
}

/// Whether `path` is a real folder; absent is `false`, a link or file an error.
fn real_folder(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(io(error)),
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(Error::Invalid("a vault folder is a link or not a folder")),
    }
}

/// Like `real_folder`, but following a link to the folder it names; a link
/// to anything else, or to nothing, is an error.
fn followed_folder(path: &Path) -> Result<bool> {
    match fs::metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(Error::Invalid("a vault folder is not a folder")),
        Err(error) if error.kind() == ErrorKind::NotFound => real_folder(path),
        Err(error) => Err(io(error)),
    }
}

/// Sync a folder that may never have been created.
fn sync_existing(dir: &Path) -> Result<()> {
    match sync_dir(dir) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        other => other.map_err(io),
    }
}

fn random(bytes: &mut [u8]) -> Result<()> {
    getrandom::fill(bytes).map_err(|_| Error::Unavailable)
}
fn decode(text: &str) -> Option<Vec<u8>> {
    STANDARD.decode(text).ok()
}
/// Names where a sign-out began, from its app identifier and the folders its
/// cleanup removes, so a launch elsewhere never runs it on its own data.
pub fn context(identifier: &str, folders: &[&Path]) -> String {
    let mut parts: Vec<&[u8]> = vec![CONTEXT, identifier.as_bytes()];
    parts.extend(
        folders
            .iter()
            .map(|path| path.as_os_str().as_encoded_bytes()),
    );
    hex(&digest(&parts))
}
fn frame(parts: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for part in parts {
        out.extend_from_slice(&(part.len() as u64).to_be_bytes());
        out.extend_from_slice(part);
    }
    out
}
fn digest(parts: &[&[u8]]) -> [u8; 32] {
    Sha256::digest(frame(parts)).into()
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn valid_hash(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(test)]
pub(crate) mod tests;
