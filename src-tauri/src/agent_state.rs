//! Agent state shared by every program that runs this machine's agents: each
//! agent's settings, the owner's teams, unfinished setups, and the agent types'
//! saved sessions. It lives in `agents/state/`, next to `identities.json`, so
//! the app and the standalone `buzz-agent-host` read and write the same state.
//!
//! One file per key, each replaced whole through a rename, so a crash leaves
//! the last complete copy, and two programs that write different keys never
//! overwrite each other. Every write to an agent's record takes the record's
//! lock in `state-locks/`, so a conditional save (`set_if`), which only
//! records take, replaces only the value it expects even when another program
//! saves the record at the same moment. The `hosts/` locks decide which
//! program runs an agent.
//!
//! A file's name is its key, encoded. A key whose encoded name is too long for
//! the file system gets a fixed-length name instead, `~` and the SHA-256 of the
//! key, and its file holds `{"key": …, "value": …}` so `load` can recover it.
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// The largest value kept, as an upper bound on what `localStorage` held.
const VALUE_LIMIT: usize = 4 * 1024 * 1024;
/// The longest file name macOS, Linux and Windows all allow, in bytes.
const NAME_LIMIT: usize = 255;
const TEMPORARY: &str = ".tmp";
/// Beside `state/`, the folder of each agent record's lock, named by its
/// key's hash. A record's lock is kept after the record is removed, as
/// another program may hold or wait for it.
const LOCKS: &str = "state-locks";
/// Starts the key of an agent's record, the only keys that are locked.
const RECORD_PREFIX: &str = "buzz.agent.v1:";
/// How long a write waits for another program to finish with its key.
const LOCK_WAIT: Duration = Duration::from_secs(2);
/// Starts the name of a file that holds its key. `encode` never writes `~`.
const HASHED: char = '~';
/// Bound reuse even on a file system with coarse directory timestamps.
const PREFIX_CACHE_AGE: Duration = Duration::from_secs(5);
const PREFIX_CACHE_LIMIT: usize = 8;

#[tauri::command]
pub(crate) fn app_agent_take_page_recovery<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
) -> Option<bool> {
    #[cfg(target_os = "macos")]
    if webview.label() == "main" {
        return Some(crate::page_recovery::take_recovery());
    }
    let _ = webview;
    None
}

/// The contents of a file whose name is a hash of its key.
#[derive(Serialize, Deserialize)]
struct Hashed<'a> {
    key: std::borrow::Cow<'a, str>,
    value: std::borrow::Cow<'a, str>,
}

#[derive(Clone)]
pub(crate) struct AgentState {
    dir: Result<PathBuf, String>,
    prefixes: Arc<Mutex<Option<CachedPrefixes>>>,
    hashed_keys: Arc<Mutex<Arc<HashedKeys>>>,
}

type HashedKeys = HashMap<Arc<str>, Arc<str>>;

struct CachedPrefixes {
    stamp: DirectoryStamp,
    since: Instant,
    items: HashMap<String, HashMap<String, String>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct DirectoryStamp {
    modified: SystemTime,
    #[cfg(unix)]
    identity_and_change: (u64, u64, i64, i64),
    #[cfg(windows)]
    created: SystemTime,
}

impl DirectoryStamp {
    fn read(dir: &Path) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;

        let metadata = fs::metadata(dir).ok()?;
        Some(Self {
            modified: metadata.modified().ok()?,
            #[cfg(unix)]
            identity_and_change: (
                metadata.dev(),
                metadata.ino(),
                metadata.ctime(),
                metadata.ctime_nsec(),
            ),
            #[cfg(windows)]
            created: metadata.created().ok()?,
        })
    }

    fn settled(&self) -> bool {
        // A second write in the same timestamp tick can leave the same stamp.
        // Allow for the Linux and Windows clock ticks and for file systems
        // that round modification times to whole seconds.
        let whole_seconds = self
            .modified
            .duration_since(SystemTime::UNIX_EPOCH)
            .is_ok_and(|time| time.subsec_nanos() == 0);
        let margin = if whole_seconds {
            Duration::from_secs(2)
        } else {
            Duration::from_millis(50)
        };
        self.modified.elapsed().is_ok_and(|age| age >= margin)
    }
}

#[derive(Serialize)]
pub(crate) struct AgentStateEntry {
    value: String,
    version: Option<String>,
}

/// What a conditional save did.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub(crate) enum SetIf {
    /// The key held the value expected, and now holds the new one.
    Saved,
    /// The key held `current` instead, as the file of `version`, which is
    /// kept: nothing was written.
    Changed {
        current: Option<String>,
        version: Option<String>,
    },
    /// It failed before anything was written.
    Unsaved { error: String },
}

/// Why a write failed: before anything was written, or after the new value
/// replaced the file.
enum Failure {
    Unwritten(String),
    Landed(String),
}

impl From<Failure> for String {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Unwritten(error) | Failure::Landed(error) => error,
        }
    }
}

/// A key's lock, held until dropped. Its file is never removed, so every
/// program locks the same file.
struct KeyLock(fs::File);

impl Drop for KeyLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

impl AgentState {
    /// `dir` is `agents/state`.
    pub(crate) fn new(dir: Result<PathBuf, String>) -> Self {
        Self {
            dir,
            prefixes: Arc::default(),
            hashed_keys: Arc::default(),
        }
    }

    fn dir(&self) -> Result<&Path, String> {
        self.dir.as_deref().map_err(Clone::clone)
    }

    /// The Agents root selected at startup, shared with identities and hosting.
    pub(crate) fn agents_root(&self) -> Result<&Path, String> {
        self.dir()?
            .parent()
            .ok_or_else(|| "Invalid agent storage".into())
    }

    /// Every key and its value.
    #[cfg(test)]
    pub(crate) fn load(&self) -> Result<HashMap<String, String>, String> {
        self.load_where(|_| true)
    }

    /// Reuse a display scan while the directory stays unchanged. Saves and
    /// deletes change its metadata even when an older app does the writing.
    fn load_cached_prefix(
        &self,
        prefix: &str,
        scan: impl FnOnce() -> Result<HashMap<String, String>, String>,
    ) -> Result<HashMap<String, String>, String> {
        let dir = self.dir()?;
        // Only keep a scan when a write made after it began would advance
        // the stamp, even if several writes land in the same clock tick.
        let Some(stamp) = DirectoryStamp::read(dir).filter(DirectoryStamp::settled) else {
            if let Ok(mut cache) = self.prefixes.lock() {
                *cache = None;
            }
            return scan();
        };
        let now = Instant::now();
        if let Ok(cache) = self.prefixes.lock() {
            if let Some(values) = cache
                .as_ref()
                .filter(|cached| cached.stamp == stamp && cached.since.elapsed() < PREFIX_CACHE_AGE)
                .and_then(|cached| cached.items.get(prefix))
            {
                return Ok(values.clone());
            }
        }
        // Slow directory reads must not hold up another agent's history read.
        let values = scan()?;
        // A scan that overlapped a write must not seed later reads.
        if DirectoryStamp::read(dir).as_ref() != Some(&stamp) {
            return Ok(values);
        }
        if let Ok(mut cache) = self.prefixes.lock() {
            if cache.as_ref().is_none_or(|cached| {
                cached.since <= now
                    && (cached.stamp != stamp || cached.since.elapsed() >= PREFIX_CACHE_AGE)
            }) {
                *cache = Some(CachedPrefixes {
                    stamp,
                    since: now,
                    items: HashMap::new(),
                });
            }
            if let Some(cached) = cache
                .as_mut()
                .filter(|cached| cached.stamp == stamp && cached.items.len() < PREFIX_CACHE_LIMIT)
            {
                cached
                    .items
                    .entry(prefix.to_owned())
                    .or_insert_with(|| values.clone());
            }
        }
        Ok(values)
    }

    /// The keys `wanted` accepts, and their values. Unreadable or foreign
    /// files are skipped. A file whose name gives its key is read only when
    /// its key is wanted; a hashed file is read to learn its key.
    pub(crate) fn load_where(
        &self,
        wanted: impl Fn(&str) -> bool,
    ) -> Result<HashMap<String, String>, String> {
        self.scan_files(wanted, None, |path| fs::read_to_string(path))
    }

    /// A directory write invalidates the prefix values, but a validated hash
    /// can only name the same key. Reuse those keys even in a busy directory.
    fn scan_history(
        &self,
        wanted: impl Fn(&str) -> bool,
        read_file: impl FnMut(&Path) -> std::io::Result<String>,
    ) -> Result<HashMap<String, String>, String> {
        let index = self
            .hashed_keys
            .lock()
            .map(|index| Arc::clone(&index))
            .unwrap_or_default();
        let mut seen = HashMap::new();
        let values = self.scan_files(wanted, Some((&index, &mut seen)), read_file)?;
        // Keep only names seen on this scan. A scan racing another may miss a
        // name, in which case the next scan discovers it again.
        if let Ok(mut index) = self.hashed_keys.lock() {
            *index = Arc::new(seen);
        }
        Ok(values)
    }

    fn scan_files(
        &self,
        wanted: impl Fn(&str) -> bool,
        mut hashes: Option<(&HashedKeys, &mut HashedKeys)>,
        mut read_file: impl FnMut(&Path) -> std::io::Result<String>,
    ) -> Result<HashMap<String, String>, String> {
        let dir = self.dir()?;
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(_) => return Err("Could not read agent state".into()),
        };
        let mut items = HashMap::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let key = decode(name);
            let readable = key.as_deref().map_or(name.starts_with(HASHED), &wanted);
            if !readable {
                continue;
            }
            if let Some((prior, seen)) = hashes.as_mut() {
                if let Some((name, key)) = prior.get_key_value(name).filter(|(_, key)| !wanted(key))
                {
                    seen.insert(Arc::clone(name), Arc::clone(key));
                    continue;
                }
            }
            let Ok(text) = read_file(&entry.path()) else {
                continue;
            };
            let (key, value) = match key {
                Some(key) => (key, text),
                None => match serde_json::from_str::<Hashed>(&text) {
                    // Skip a file whose key does not give its name.
                    Ok(saved) if !saved.key.is_empty() && hashed_name(&saved.key) == name => {
                        if let Some((_, seen)) = hashes.as_mut() {
                            seen.insert(Arc::from(name), Arc::from(saved.key.as_ref()));
                        }
                        (saved.key.into_owned(), saved.value.into_owned())
                    }
                    _ => continue,
                },
            };
            if !wanted(&key) {
                continue;
            }
            // Where a moved folder holds both of a key's names, `read`'s wins.
            if file_name(dir, &key) == name {
                items.insert(key, value);
            } else {
                items.entry(key).or_insert(value);
            }
        }
        Ok(items)
    }

    /// Reads one key. Only a missing file, or a name too long for the file system
    /// to hold, is absent; other failures stop the read.
    pub(crate) fn read(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.read_entry(key, false)?.map(|entry| entry.value))
    }

    fn read_entry(&self, key: &str, versioned: bool) -> Result<Option<AgentStateEntry>, String> {
        if key.is_empty() {
            return Err("Invalid agent state key".into());
        }
        let dir = self.dir()?;
        let (name, other) = names(dir, key);
        for name in std::iter::once(name).chain(other) {
            match fs::File::open(dir.join(&name)) {
                Ok(mut file) => {
                    let failed = |_| "Could not read agent state".to_owned();
                    let mut text = String::new();
                    file.read_to_string(&mut text).map_err(failed)?;
                    let version = if versioned {
                        let metadata = file.metadata().map_err(failed)?;
                        let id = crate::host_files::transcripts::file_id(&file, &metadata)?;
                        let modified = metadata.modified().map_err(failed)?;
                        // Stable replaces the file on a save, even if the
                        // settings later return to the same bytes.
                        Some(hex::encode(Sha256::digest(format!("{id}:{modified:?}"))))
                    } else {
                        None
                    };
                    return Ok(Some(AgentStateEntry {
                        value: stored_value(&name, key, text)?,
                        version,
                    }));
                }
                Err(error) if missing(&error) => continue,
                Err(_) => return Err("Could not read agent state".into()),
            }
        }
        Ok(None)
    }

    /// Saves `value` under `key`, or removes the key when `value` is `None`.
    pub(crate) fn set(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        let _lock = self.record_lock(key)?;
        Ok(self.write(key, value, false).map(|_| ())?)
    }

    /// Saves `value` under `key` only if no file holds the key, in one step, so
    /// two programs that add the same key at once never replace each other's.
    /// Returns what the file already held when it was there.
    pub(crate) fn add(&self, key: &str, value: &str) -> Result<Option<String>, String> {
        let _lock = self.record_lock(key)?;
        Ok(self.write(key, Some(value), true)?)
    }

    /// Saves `value` under an agent record's `key` only while it holds
    /// `expected`, or nothing when `expected` is `None`, and, with a
    /// `version`, only while it is still that file, so a value another
    /// program saved since it was read is never replaced, even one with the
    /// same text. An empty `version`, from a caller that couldn't read the
    /// file, saves nothing while a file holds the key and returns it, so the
    /// caller saves onto that file next. Other keys are never saved this way.
    /// Errs only when the save failed after the new value replaced the file.
    pub(crate) fn set_if(
        &self,
        key: &str,
        value: &str,
        expected: Option<&str>,
        version: Option<&str>,
    ) -> Result<SetIf, String> {
        let unsaved = |error: String| Ok(SetIf::Unsaved { error });
        if !key.starts_with(RECORD_PREFIX) {
            return unsaved("Only agent records save conditionally".into());
        }
        let _lock = match self.lock(key) {
            Ok(lock) => lock,
            Err(error) => return unsaved(error),
        };
        let (current, held) = match self.read_entry(key, true) {
            Ok(Some(entry)) => (Some(entry.value), entry.version),
            Ok(None) => (None, None),
            Err(error) => return unsaved(error),
        };
        if current.as_deref() != expected
            || version.is_some_and(|version| held.as_deref() != Some(version))
        {
            return Ok(SetIf::Changed {
                current,
                version: held,
            });
        }
        match self.write(key, Some(value), false) {
            Ok(_) => Ok(SetIf::Saved),
            Err(Failure::Unwritten(error)) => unsaved(error),
            Err(Failure::Landed(error)) => Err(error),
        }
    }

    /// The lock of `key` when it is an agent's record; other keys have none.
    fn record_lock(&self, key: &str) -> Result<Option<KeyLock>, String> {
        if key.starts_with(RECORD_PREFIX) {
            self.lock(key).map(Some)
        } else {
            Ok(None)
        }
    }

    /// Waits up to `LOCK_WAIT` for `key`'s lock.
    fn lock(&self, key: &str) -> Result<KeyLock, String> {
        if key.is_empty() {
            return Err("Invalid agent state key".into());
        }
        let locks = self
            .dir()?
            .parent()
            .ok_or("Invalid agent storage")?
            .join(LOCKS);
        let file = fs::create_dir_all(&locks)
            .and_then(|_| {
                fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(false)
                    .open(locks.join(hashed_name(key)))
            })
            .map_err(|_| "Could not save agent state")?;
        let deadline = Instant::now() + LOCK_WAIT;
        loop {
            if fs2::FileExt::try_lock_exclusive(&file).is_ok() {
                return Ok(KeyLock(file));
            }
            if Instant::now() >= deadline {
                return Err("Agent state is busy".into());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Writes `key` while its lock is held.
    fn write(
        &self,
        key: &str,
        value: Option<&str>,
        absent: bool,
    ) -> Result<Option<String>, Failure> {
        let unwritten = |error: &str| Failure::Unwritten(error.into());
        if key.is_empty() {
            return Err(unwritten("Invalid agent state key"));
        }
        let dir = self.dir().map_err(Failure::Unwritten)?;
        let (name, other) = names(dir, key);
        let path = dir.join(&name);
        // The key's file under the name it had when `dir`'s path was another
        // length, as after the folder moved.
        let other = other.map(|other| dir.join(other));
        let remove = |path: &Path| match fs::remove_file(path) {
            Err(error) if !missing(&error) => Err("Could not save agent state".to_owned()),
            _ => Ok(()),
        };
        // The other name first, so a failed delete never leaves it to
        // bring back an older value.
        let Some(value) = value else {
            other
                .as_deref()
                .map_or(Ok(()), remove)
                .map_err(Failure::Unwritten)?;
            return remove(&path).map(|_| None).map_err(Failure::Landed);
        };
        if value.len() > VALUE_LIMIT {
            return Err(unwritten("Agent state is too large"));
        }
        if absent {
            match self.read(key) {
                Ok(Some(text)) => return Ok(Some(text)),
                Ok(None) => {}
                Err(_) => return Err(unwritten("Could not save agent state")),
            }
        }
        let hashed;
        let contents = if name.starts_with(HASHED) {
            hashed = serde_json::to_string(&Hashed {
                key: key.into(),
                value: value.into(),
            })
            .map_err(|_| unwritten("Could not save agent state"))?;
            hashed.as_str()
        } else {
            value
        };
        let saved = (|| {
            fs::create_dir_all(dir)?;
            let mut file = tempfile::Builder::new()
                .suffix(TEMPORARY)
                .tempfile_in(dir)?;
            std::io::Write::write_all(&mut file, contents.as_bytes())?;
            file.as_file().sync_all()?;
            if !absent {
                file.persist(&path).map_err(|error| error.error)?;
                return Ok(None);
            }
            match file.persist_noclobber(&path) {
                Ok(_) => Ok(None),
                Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
                    let text = fs::read_to_string(&path)?;
                    stored_value(&name, key, text)
                        .map(Some)
                        .map_err(|error| std::io::Error::new(ErrorKind::InvalidData, error))
                }
                Err(error) => Err(error.error),
            }
        })()
        .map_err(|_| unwritten("Could not save agent state"))?;
        if let (false, Some(other)) = (absent, &other) {
            remove(other).map_err(Failure::Landed)?;
        }
        Ok(saved)
    }
}

/// Whether `error` means no file is there: missing, or under a name too long
/// for the file system to hold, as the other name can be.
fn missing(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::NotFound | ErrorKind::InvalidFilename
    )
}

/// The value a file named `name` holds for `key`.
fn stored_value(name: &str, key: &str, text: String) -> Result<String, String> {
    if !name.starts_with(HASHED) {
        return Ok(text);
    }
    let saved = serde_json::from_str::<Hashed>(&text).map_err(|_| "Could not read agent state")?;
    if saved.key != key {
        return Err("Invalid agent state key".into());
    }
    Ok(saved.value.into_owned())
}

/// The names `key`'s file can have: [`file_name`] in `dir`, then the other
/// one it had in a directory whose path was another length, if any: none
/// when the encoded name is too long anywhere.
fn names(dir: &Path, key: &str) -> (String, Option<String>) {
    let name = file_name(dir, key);
    let encoded = encode(key);
    if encoded.len() > NAME_LIMIT {
        return (name, None);
    }
    let other = if name.starts_with(HASHED) {
        encoded
    } else {
        hashed_name(key)
    };
    (name, Some(other))
}

fn hashed_name(key: &str) -> String {
    format!("{HASHED}{}", hex::encode(Sha256::digest(key.as_bytes())))
}

/// The file `key` is saved in, in `dir`: its encoded name, or `~` and the
/// key's SHA-256 when that name is too long.
pub(crate) fn file_name(dir: &Path, key: &str) -> String {
    let name = encode(key);
    if name.len() <= NAME_LIMIT && fits(dir, &name) {
        return name;
    }
    hashed_name(key)
}

/// Whether `dir` and `name` make a path Windows opens without long-path
/// support: under `MAX_PATH`, 260 UTF-16 units including the final NUL.
#[cfg(windows)]
fn fits(dir: &Path, name: &str) -> bool {
    use std::os::windows::ffi::OsStrExt as _;
    dunce::simplified(dir)
        .join(name)
        .as_os_str()
        .encode_wide()
        .count()
        < 260
}
/// Whether `name` is within the file name limit of `dir`'s file system, which
/// is lower than [`NAME_LIMIT`] on some, such as 143 bytes on eCryptfs. A
/// folder not made yet has its nearest existing parent's limit.
#[cfg(not(windows))]
fn fits(dir: &Path, name: &str) -> bool {
    use std::os::unix::ffi::OsStrExt as _;
    let limit = dir.ancestors().find_map(|path| {
        let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
        // SAFETY: `path` is a valid NUL-terminated string for the whole call.
        let limit = unsafe { libc::pathconf(path.as_ptr(), libc::_PC_NAME_MAX) };
        usize::try_from(limit).ok().filter(|&limit| limit > 0)
    });
    limit.is_none_or(|limit| name.len() <= limit)
}

/// A file name for `key`: bytes other than `A-Z a-z 0-9 . _ -` become `%XX`.
pub(crate) fn encode(key: &str) -> String {
    let mut name = String::with_capacity(key.len());
    for byte in key.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-') {
            name.push(byte as char);
        } else {
            name.push_str(&format!("%{byte:02X}"));
        }
    }
    name
}

/// The key a file name holds, or `None` for a file that is not one, such as a
/// write in progress.
pub(crate) fn decode(name: &str) -> Option<String> {
    if name.is_empty() || name.ends_with(TEMPORARY) || name.starts_with('.') {
        return None;
    }
    let bytes = name.as_bytes();
    let mut key = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                let hex = name.get(index + 1..index + 3)?;
                key.push(u8::from_str_radix(hex, 16).ok()?);
                index += 3;
            }
            byte if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-') => {
                key.push(byte);
                index += 1;
            }
            _ => return None,
        }
    }
    String::from_utf8(key).ok()
}

/// Reads `key` alone, or else the keys that start with `prefix`, or else
/// every key; in the last two cases, none that starts with one of `skip`.
#[tauri::command]
pub(crate) async fn app_agent_state_load(
    state: tauri::State<'_, AgentState>,
    key: Option<String>,
    prefix: Option<String>,
    skip: Option<Vec<String>>,
    cache: Option<bool>,
) -> Result<HashMap<String, String>, String> {
    if let Some(key) = key {
        return Ok(state
            .read(&key)?
            .map(|value| (key, value))
            .into_iter()
            .collect());
    }
    let prefix = prefix.unwrap_or_default();
    let skip = skip.unwrap_or_default();
    let wanted = |key: &str| {
        key.starts_with(&prefix) && !skip.iter().any(|skip| key.starts_with(skip.as_str()))
    };
    if cache == Some(true) && !prefix.is_empty() && skip.is_empty() {
        return state.load_cached_prefix(&prefix, || {
            state.scan_history(wanted, |path| fs::read_to_string(path))
        });
    }
    state.load_where(wanted)
}

/// Reads the value and the identity of the same opened file.
#[tauri::command]
pub(crate) async fn app_agent_state_entry(
    state: tauri::State<'_, AgentState>,
    key: String,
) -> Result<Option<AgentStateEntry>, String> {
    state.read_entry(&key, true)
}

/// Saves or removes `value` under `key`. With `absent`, it saves only if no
/// file holds the key, and returns what the file held when one did.
#[tauri::command]
pub(crate) async fn app_agent_state_set(
    state: tauri::State<'_, AgentState>,
    key: String,
    value: Option<String>,
    absent: Option<bool>,
) -> Result<Option<String>, String> {
    let state = state.inner().clone();
    // A write can wait for another program's lock.
    blocking(move || match (value, absent.unwrap_or(false)) {
        (Some(value), true) => state.add(&key, &value),
        (value, _) => state.set(&key, value.as_deref()).map(|_| None),
    })
    .await
}

/// Saves `value` under `key` only while it holds `expected` (`null`: no
/// value), as [`AgentState::set_if`].
#[tauri::command]
pub(crate) async fn app_agent_state_set_if(
    state: tauri::State<'_, AgentState>,
    key: String,
    value: String,
    expected: Option<String>,
    version: Option<String>,
) -> Result<SetIf, String> {
    let state = state.inner().clone();
    blocking(move || state.set_if(&key, &value, expected.as_deref(), version.as_deref())).await
}

async fn blocking<T: Send + 'static>(
    run: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(run)
        .await
        .map_err(|_| "Could not save agent state".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECORD: &str = "buzz.agent.v1:aa";

    fn state_in(root: &Path) -> AgentState {
        AgentState::new(Ok(root.join("state")))
    }

    fn locks_in(root: &Path) -> Vec<String> {
        let Ok(entries) = fs::read_dir(root.join(LOCKS)) else {
            return Vec::new();
        };
        let mut names: Vec<String> = entries
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    /// Only agent records are locked: saving and removing a day's one-off
    /// sessions again and again leaves no lock files, while a removed
    /// record's lock stays for whoever may hold it.
    #[test]
    fn locks_only_agent_records() {
        let root = tempfile::tempdir().unwrap();
        let state = state_in(root.path());
        for day in 0..12 {
            let key = format!("buzz.standalone-sessions.v1:codex:aa:{day}");
            state
                .set(&key, Some(r#"{"version":1,"sessions":[]}"#))
                .unwrap();
            assert_eq!(
                state.add(&key, "other").unwrap().as_deref(),
                Some(r#"{"version":1,"sessions":[]}"#)
            );
            state.set(&key, None).unwrap();
            assert_eq!(state.read(&key).unwrap(), None);
            // A conditional save is only for records, so it never runs unlocked.
            assert_eq!(
                state.set_if(&key, "x", None, None),
                Ok(SetIf::Unsaved {
                    error: "Only agent records save conditionally".into()
                })
            );
            assert_eq!(state.read(&key).unwrap(), None);
        }
        assert!(state.load().unwrap().is_empty());
        assert_eq!(locks_in(root.path()), Vec::<String>::new());
        for _ in 0..3 {
            assert_eq!(state.add(RECORD, "a").unwrap(), None);
            state.set(RECORD, Some("b")).unwrap();
            assert_eq!(state.set_if(RECORD, "c", Some("b"), None), Ok(SetIf::Saved));
            state.set(RECORD, None).unwrap();
        }
        assert_eq!(state.read(RECORD).unwrap(), None);
        assert_eq!(locks_in(root.path()), vec![hashed_name(RECORD)]);
    }

    /// Every write to a record waits for its lock: removing it and adding it
    /// as well as saving it.
    #[test]
    fn writes_nothing_to_a_record_while_another_program_holds_it() {
        let root = tempfile::tempdir().unwrap();
        let state = state_in(root.path());
        state.set(RECORD, Some("a")).unwrap();
        let held = state.lock(RECORD).unwrap();
        let other = state.clone();
        let session = "buzz.standalone-sessions.v1:codex:aa:1";
        let results = std::thread::spawn(move || {
            (
                other.set(RECORD, Some("b")),
                other.set(RECORD, None),
                other.add("buzz.agent.v1:bb", "b").map(|_| ()),
                // Other keys don't wait.
                other.set(session, Some("s")),
            )
        })
        .join()
        .unwrap();
        let busy = Err("Agent state is busy".to_owned());
        assert_eq!(results.0, busy);
        assert_eq!(results.1, busy);
        assert_eq!(results.2, Ok(()));
        assert_eq!(results.3, Ok(()));
        drop(held);
        assert_eq!(state.read(RECORD).unwrap().as_deref(), Some("a"));
        assert_eq!(state.read(session).unwrap().as_deref(), Some("s"));
    }

    #[test]
    fn saves_only_over_the_file_expected_even_when_its_replacement_has_the_same_text() {
        let root = tempfile::tempdir().unwrap();
        let state = state_in(root.path());
        state.set(RECORD, Some("a")).unwrap();
        let read = state.read_entry(RECORD, true).unwrap().unwrap().version;
        assert!(read.is_some());
        // Another program replaces the file with the same text.
        state.set(RECORD, Some("a")).unwrap();
        let replaced = state.read_entry(RECORD, true).unwrap().unwrap().version;
        assert_ne!(replaced, read);
        assert_eq!(
            state.set_if(RECORD, "b", Some("a"), read.as_deref()),
            Ok(SetIf::Changed {
                current: Some("a".into()),
                version: replaced.clone(),
            })
        );
        assert_eq!(state.read(RECORD).unwrap().as_deref(), Some("a"));
        assert_eq!(
            state.set_if(RECORD, "b", Some("a"), replaced.as_deref()),
            Ok(SetIf::Saved)
        );
        assert_eq!(state.read(RECORD).unwrap().as_deref(), Some("b"));
    }

    #[test]
    fn tells_a_caller_that_could_not_read_the_file_which_one_it_is_before_saving() {
        let root = tempfile::tempdir().unwrap();
        let state = state_in(root.path());
        // Nothing holds the key: the caller learns there is no file.
        assert_eq!(
            state.set_if(RECORD, "a", None, Some("")),
            Ok(SetIf::Changed {
                current: None,
                version: None,
            })
        );
        assert_eq!(state.set_if(RECORD, "a", None, None), Ok(SetIf::Saved));
        let held = state.read_entry(RECORD, true).unwrap().unwrap().version;
        assert_eq!(
            state.set_if(RECORD, "b", Some("a"), Some("")),
            Ok(SetIf::Changed {
                current: Some("a".into()),
                version: held.clone(),
            })
        );
        assert_eq!(state.read(RECORD).unwrap().as_deref(), Some("a"));
        assert_eq!(
            state.set_if(RECORD, "b", Some("a"), held.as_deref()),
            Ok(SetIf::Saved)
        );
    }

    #[test]
    fn saves_only_over_the_value_expected() {
        let root = tempfile::tempdir().unwrap();
        let state = state_in(root.path());
        assert_eq!(state.set_if(RECORD, "a", None, None), Ok(SetIf::Saved));
        assert_eq!(
            state.set_if(RECORD, "b", None, None),
            Ok(SetIf::Changed {
                current: Some("a".into()),
                version: state.read_entry(RECORD, true).unwrap().unwrap().version,
            })
        );
        assert_eq!(state.set_if(RECORD, "b", Some("a"), None), Ok(SetIf::Saved));
        assert_eq!(
            state.set_if(RECORD, "c", Some("a"), None),
            Ok(SetIf::Changed {
                current: Some("b".into()),
                version: state.read_entry(RECORD, true).unwrap().unwrap().version,
            })
        );
        assert_eq!(state.read(RECORD).unwrap().as_deref(), Some("b"));
        // A long key, saved under its hash, compares the same way.
        let long = format!("{RECORD_PREFIX}{}", "k".repeat(300));
        assert_eq!(state.set_if(&long, "a", None, None), Ok(SetIf::Saved));
        assert_eq!(state.set_if(&long, "b", Some("a"), None), Ok(SetIf::Saved));
        assert_eq!(state.read(&long).unwrap().as_deref(), Some("b"));
        // The locks are beside the state, never in it.
        assert!(root.path().join(LOCKS).join(hashed_name(RECORD)).exists());
        assert_eq!(state.load().unwrap().len(), 2);
    }

    #[test]
    fn saves_nothing_while_another_program_holds_the_key() {
        let root = tempfile::tempdir().unwrap();
        let state = state_in(root.path());
        state.set(RECORD, Some("a")).unwrap();
        let held = state.lock(RECORD).unwrap();
        let other = state.clone();
        let waited = std::thread::spawn(move || {
            let started = Instant::now();
            (
                other.set_if(RECORD, "b", Some("a"), None),
                started.elapsed(),
            )
        })
        .join()
        .unwrap();
        assert_eq!(
            waited.0,
            Ok(SetIf::Unsaved {
                error: "Agent state is busy".into()
            })
        );
        assert!(waited.1 >= LOCK_WAIT);
        drop(held);
        assert_eq!(state.read(RECORD).unwrap().as_deref(), Some("a"));
        assert_eq!(state.set_if(RECORD, "b", Some("a"), None), Ok(SetIf::Saved));
    }

    #[test]
    fn reports_a_save_that_replaced_the_file_but_failed_after() {
        let root = tempfile::tempdir().unwrap();
        let state = state_in(root.path());
        state.set(RECORD, Some("a")).unwrap();
        // The other name can't be removed, after the file is replaced.
        let hashed = root.path().join("state").join(hashed_name(RECORD));
        fs::create_dir(&hashed).unwrap();
        fs::write(hashed.join("file"), "x").unwrap();
        assert!(state.set_if(RECORD, "b", Some("a"), None).is_err());
        assert_eq!(state.read(RECORD).unwrap().as_deref(), Some("b"));
    }

    /// Two programs each read the key, then save onto what they read, with
    /// the second one's read made before the first one's save: the second
    /// save is refused, retried onto the first, and both are kept, as they
    /// are when a third program opens the folder afterwards.
    #[test]
    fn keeps_both_programs_saves_when_they_overlap() {
        if std::env::var_os(CHILD).is_some() {
            return;
        }
        for conditional in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let run = |role: &str| {
                std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "agent_state::tests::program", "--nocapture"])
                    .env(CHILD, role)
                    .env(ROOT, root.path())
                    .env(CONDITIONAL, if conditional { "1" } else { "" })
                    .stdout(std::process::Stdio::null())
                    .spawn()
                    .unwrap()
            };
            let mut first = run("first");
            let mut second = run("second");
            assert!(second.wait().unwrap().success());
            assert!(first.wait().unwrap().success());
            let reader = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "agent_state::tests::program", "--nocapture"])
                .env(CHILD, "reader")
                .env(ROOT, root.path())
                .output()
                .unwrap();
            assert!(reader.status.success());
            let saved = std::fs::read_to_string(root.path().join("saved")).unwrap();
            // Without the condition the second save replaces the first.
            assert_eq!(
                saved,
                if conditional {
                    "first,second"
                } else {
                    "second"
                }
            );
        }
    }

    const CHILD: &str = "BUZZ_AGENT_STATE_TEST_PROGRAM";
    const ROOT: &str = "BUZZ_AGENT_STATE_TEST_ROOT";
    const CONDITIONAL: &str = "BUZZ_AGENT_STATE_TEST_CONDITIONAL";

    fn wait_for(path: &Path) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !path.exists() {
            assert!(Instant::now() < deadline, "waited too long for {path:?}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// One of the programs `keeps_both_programs_saves_when_they_overlap`
    /// runs; does nothing when run as a test itself.
    #[test]
    fn program() {
        let Some(role) = std::env::var_os(CHILD) else {
            return;
        };
        let root = PathBuf::from(std::env::var_os(ROOT).unwrap());
        let state = state_in(&root);
        let conditional = std::env::var_os(CONDITIONAL).is_some_and(|value| !value.is_empty());
        let append = |seen: Option<&str>, name: &str| match seen {
            Some(seen) if !seen.is_empty() => format!("{seen},{name}"),
            _ => name.to_owned(),
        };
        let save = |name: &str, mut seen: Option<String>| {
            if !conditional {
                state
                    .set(RECORD, Some(&append(seen.as_deref(), name)))
                    .unwrap();
                return;
            }
            loop {
                let value = append(seen.as_deref(), name);
                match state.set_if(RECORD, &value, seen.as_deref(), None).unwrap() {
                    SetIf::Saved => return,
                    SetIf::Changed { current, .. } => seen = current,
                    SetIf::Unsaved { error } => panic!("{error}"),
                }
            }
        };
        match role.to_str().unwrap() {
            // Reads, waits for the second to read too, saves.
            "first" => {
                let seen = state.read(RECORD).unwrap();
                fs::write(root.join("first-read"), "").unwrap();
                wait_for(&root.join("second-read"));
                save("first", seen);
                fs::write(root.join("first-saved"), "").unwrap();
            }
            // Reads before the first saves, saves after it.
            "second" => {
                wait_for(&root.join("first-read"));
                let seen = state.read(RECORD).unwrap();
                fs::write(root.join("second-read"), "").unwrap();
                wait_for(&root.join("first-saved"));
                save("second", seen);
            }
            "reader" => {
                let saved = state.load().unwrap().remove(RECORD).unwrap_or_default();
                fs::write(root.join("saved"), saved).unwrap();
            }
            _ => unreachable!(),
        }
    }

    #[test]
    fn a_replacement_changes_the_version_even_with_the_same_value() {
        let dir = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(dir.path().to_path_buf()));
        state.set("key", Some("settings")).unwrap();
        let before = state.read_entry("key", true).unwrap().unwrap();
        assert_eq!(state.read("key").unwrap().as_deref(), Some("settings"));
        assert_eq!(
            state.read_entry("key", true).unwrap().unwrap().version,
            before.version
        );
        state.set("key", Some("settings")).unwrap();
        let after = state.read_entry("key", true).unwrap().unwrap();
        assert_eq!(after.value, before.value);
        assert_ne!(after.version, before.version);
    }

    #[test]
    fn agents_root_preserves_startup_storage_errors() {
        let state = AgentState::new(Err("Local agent storage is unavailable".into()));
        assert_eq!(
            state.agents_root().unwrap_err(),
            "Local agent storage is unavailable"
        );
    }

    #[test]
    fn prefers_the_encoded_name_and_clears_the_hashed_one() {
        let dir = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(dir.path().to_path_buf()));
        let hashed = dir.path().join(hashed_name("key"));
        let old = r#"{"key":"key","value":"old"}"#;
        fs::write(&hashed, old).unwrap();
        fs::write(dir.path().join(encode("key")), "new").unwrap();
        assert_eq!(state.read("key").unwrap().as_deref(), Some("new"));
        assert_eq!(state.load().unwrap()["key"], "new");
        state.set("key", Some("newer")).unwrap();
        assert!(!hashed.exists());
        fs::write(&hashed, old).unwrap();
        state.set("key", None).unwrap();
        assert!(!hashed.exists());
        assert_eq!(state.read("key").unwrap(), None);
    }

    /// With the hashed name current, `load` still prefers it, so precedence
    /// holds whichever name the folder lists first.
    #[cfg(windows)]
    #[test]
    fn prefers_the_hashed_name_where_it_is_current() {
        use std::os::windows::ffi::OsStrExt as _;
        let root = tempfile::tempdir().unwrap();
        let dir = dunce::canonicalize(root.path()).unwrap();
        let key = "k".repeat(259 - dir.as_os_str().encode_wide().count());
        assert!(file_name(&dir, &key).starts_with(HASHED));
        let saved = serde_json::json!({ "key": key, "value": "new" }).to_string();
        fs::write(dir.join(hashed_name(&key)), saved).unwrap();
        fs::write(dir.join(encode(&key)), "old").unwrap();
        let state = AgentState::new(Ok(dir));
        assert_eq!(state.read(&key).unwrap().as_deref(), Some("new"));
        assert_eq!(state.load().unwrap()[&key], "new");
    }

    /// A delete that fails on the other name keeps the current value.
    #[test]
    fn keeps_the_value_when_the_other_name_cannot_be_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(dir.path().to_path_buf()));
        state.set("key", Some("value")).unwrap();
        let hashed = dir.path().join(hashed_name("key"));
        fs::create_dir(&hashed).unwrap();
        fs::write(hashed.join("file"), "x").unwrap();
        assert!(state.set("key", None).is_err());
        assert_eq!(state.read("key").unwrap().as_deref(), Some("value"));
    }

    #[test]
    fn names_round_trip() {
        for key in [
            "buzz.agents.v1",
            "buzz.codex.sessions.v4:wss://relay.example/a:ab",
            "a/b c%d",
        ] {
            let name = encode(key);
            assert!(!name.contains('/') && !name.contains(':'), "{name}");
            assert_eq!(decode(&name).as_deref(), Some(key));
        }
        assert_eq!(decode("x.tmp"), None);
        assert_eq!(decode(".hidden"), None);
        assert_eq!(decode("bad%Z"), None);
        assert_eq!(decode("has space"), None);
    }

    #[test]
    fn saves_loads_and_removes() {
        let root = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(root.path().join("state")));
        assert!(state.load().unwrap().is_empty());
        state.set("one:a", Some("1")).unwrap();
        state.set("two", Some("2")).unwrap();
        state.set("two", Some("22")).unwrap();
        fs::write(root.path().join("state").join("partial.tmp"), "x").unwrap();
        let items = state.load().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items["one:a"], "1");
        assert_eq!(items["two"], "22");
        state.set("one:a", None).unwrap();
        state.set("missing", None).unwrap();
        assert_eq!(state.load().unwrap().keys().collect::<Vec<_>>(), ["two"]);
        assert!(state.set("", Some("x")).is_err());
        let long = "k".repeat(NAME_LIMIT);
        state.set(&long, Some("x")).unwrap();
        let dir = root.path().join("state");
        assert!(dir.join(file_name(&dir, &long)).exists());
    }

    /// On Windows a name is hashed once its full path would reach `MAX_PATH`.
    #[cfg(windows)]
    #[test]
    fn hashes_names_whose_path_would_reach_max_path() {
        use std::os::windows::ffi::OsStrExt as _;
        let root = tempfile::tempdir().unwrap();
        let dir = dunce::canonicalize(root.path()).unwrap().join("state");
        let state = AgentState::new(Ok(dir.clone()));
        let room = 259 - dir.as_os_str().encode_wide().count() - 1;
        let (last, over) = ("k".repeat(room), "k".repeat(room + 1));
        assert_eq!(file_name(&dir, &last), last);
        assert!(file_name(&dir, &over).starts_with(HASHED));
        for key in [&last, &over] {
            assert_eq!(state.add(key, "1").unwrap(), None);
            assert_eq!(state.add(key, "2").unwrap().as_deref(), Some("1"));
            state.set(key, Some("3")).unwrap();
            assert_eq!(state.read(key).unwrap().as_deref(), Some("3"));
            assert_eq!(state.load().unwrap()[key.as_str()], "3");
            state.set(key, None).unwrap();
            assert_eq!(state.read(key).unwrap(), None);
        }
    }

    /// A key keeps its value after its folder moves to a path of another
    /// length, though its name in the new folder is the other one.
    #[cfg(windows)]
    #[test]
    fn keeps_keys_whose_folder_moved_to_another_path_length() {
        use std::os::windows::ffi::OsStrExt as _;
        let root = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(root.path()).unwrap();
        let (short, long) = (root.join("s"), root.join("s".repeat(20)));
        let room = 259 - short.as_os_str().encode_wide().count() - 1;
        let key = "k".repeat(room);
        assert!(!file_name(&short, &key).starts_with(HASHED));
        assert!(file_name(&long, &key).starts_with(HASHED));
        for (from, to) in [(&short, &long), (&long, &short)] {
            AgentState::new(Ok(from.clone()))
                .set(&key, Some("0"))
                .unwrap();
            fs::rename(from, to).unwrap();
            let state = AgentState::new(Ok(to.clone()));
            state.set(&key, None).unwrap();
            assert!(state.load().unwrap().is_empty());
            fs::rename(to, from).unwrap();
            AgentState::new(Ok(from.clone()))
                .set(&key, Some("1"))
                .unwrap();
            fs::rename(from, to).unwrap();
            assert_eq!(state.read(&key).unwrap().as_deref(), Some("1"));
            assert_eq!(state.load().unwrap()[&key], "1");
            assert_eq!(state.add(&key, "2").unwrap().as_deref(), Some("1"));
            state.set(&key, Some("3")).unwrap();
            assert_eq!(fs::read_dir(to).unwrap().count(), 1);
            assert_eq!(state.read(&key).unwrap().as_deref(), Some("3"));
            state.set(&key, None).unwrap();
            assert_eq!(state.read(&key).unwrap(), None);
            assert_eq!(fs::read_dir(to).unwrap().count(), 0);
            fs::remove_dir(to).unwrap();
        }
    }

    #[test]
    fn adds_a_key_only_where_none_is_saved() {
        let root = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(root.path().join("state")));
        assert_eq!(state.add("one", "first").unwrap(), None);
        // Another program saved it first: it keeps that value, and gets it back.
        assert_eq!(state.add("one", "stale").unwrap().as_deref(), Some("first"));
        assert_eq!(state.load().unwrap()["one"], "first");
        let long = "k".repeat(NAME_LIMIT + 1);
        assert_eq!(state.add(&long, "first").unwrap(), None);
        assert_eq!(state.add(&long, "stale").unwrap().as_deref(), Some("first"));
        assert_eq!(state.load().unwrap()[&long], "first");
        // No write in progress is left behind.
        assert_eq!(fs::read_dir(root.path().join("state")).unwrap().count(), 2);
    }

    #[test]
    fn reads_one_key_without_writing_and_rejects_unreadable_state() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("state");
        let state = AgentState::new(Ok(dir.clone()));
        assert_eq!(state.read("missing").unwrap(), None);
        assert!(!dir.exists());
        for key in ["short".to_owned(), "k".repeat(NAME_LIMIT + 1)] {
            state.set(&key, Some("first")).unwrap();
            assert_eq!(state.read(&key).unwrap().as_deref(), Some("first"));
            state.set(&key, Some("second")).unwrap();
            assert_eq!(state.read(&key).unwrap().as_deref(), Some("second"));
            let path = dir.join(file_name(&dir, &key));
            fs::remove_file(&path).unwrap();
            fs::create_dir(&path).unwrap();
            assert!(state.read(&key).is_err());
            fs::remove_dir(&path).unwrap();
        }
        let key = "k".repeat(NAME_LIMIT + 1);
        let path = dir.join(file_name(&dir, &key));
        for text in ["not json", r#"{"key":"other","value":"x"}"#] {
            fs::write(&path, text).unwrap();
            assert!(state.read(&key).is_err());
        }
    }

    #[test]
    fn saves_keys_whose_names_are_too_long_under_a_hash() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("state");
        let state = AgentState::new(Ok(dir.clone()));
        // 251 bytes, as Codex names it for a community on a 95-character host;
        // `encode` makes it 263.
        let key = format!(
            "buzz.codex.sessions.v4:https://agents.production.us-west-2.buzz-workspace.platform.engineering.internal.tools.example.com:{}:{}",
            "a".repeat(64),
            "b".repeat(64),
        );
        assert_eq!(key.len(), 251);
        assert!(encode(&key).len() > NAME_LIMIT);
        for key in [key.as_str(), &":".repeat(86), &"k".repeat(NAME_LIMIT + 1)] {
            state.set(key, Some("{\"a\":1}")).unwrap();
            let name = file_name(&dir, key);
            assert!(name.starts_with(HASHED) && name.len() == 65, "{name}");
            assert!(dir.join(&name).exists());
            assert_eq!(state.load().unwrap()[key], "{\"a\":1}");
            state.set(key, Some("2")).unwrap();
            assert_eq!(state.load().unwrap()[key], "2");
            state.set(key, None).unwrap();
            assert!(!state.load().unwrap().contains_key(key));
        }
        // A hashed file whose key does not give its name is not loaded.
        fs::write(
            dir.join(format!("{HASHED}{}", "0".repeat(64))),
            r#"{"key":"other","value":"x"}"#,
        )
        .unwrap();
        fs::write(dir.join(format!("{HASHED}bad")), "not json").unwrap();
        assert!(state.load().unwrap().is_empty());
    }

    #[test]
    fn loads_only_the_wanted_keys_of_both_name_kinds() {
        let root = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(root.path().join("state")));
        let long = format!("wanted:{}", "k".repeat(NAME_LIMIT));
        for key in ["wanted:a", long.as_str(), "other", "wanted"] {
            state.set(key, Some(key)).unwrap();
        }
        let items = state.load_where(|key| key.starts_with("wanted:")).unwrap();
        assert_eq!(
            items,
            HashMap::from([
                ("wanted:a".to_owned(), "wanted:a".to_owned()),
                (long.clone(), long.clone()),
            ])
        );
    }

    fn open_directory_for_mtime(dir: &Path) -> fs::File {
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_WRITE_ATTRIBUTES,
            };
            options
                .access_mode(FILE_WRITE_ATTRIBUTES)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        }
        options.open(dir).unwrap()
    }

    #[test]
    fn cached_prefix_skips_the_scan_until_another_copy_writes_or_removes() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("state");
        let reader = AgentState::new(Ok(dir.clone()));
        let writer = AgentState::new(Ok(dir.clone()));
        let prefix = "buzz.attention-wakes.v1:agent:";
        let key = format!("{prefix}{}", "k".repeat(NAME_LIMIT));
        let scan = || reader.load_where(|key| key.starts_with(prefix));
        let load = || reader.load_cached_prefix(prefix, scan).unwrap();
        writer.set("unrelated", Some("state")).unwrap();
        let directory = open_directory_for_mtime(&dir);
        // Use distinct settled stamps so invalidation is tested without
        // depending on a clock tick or taking the unsettled-stamp path.
        let now = SystemTime::now();
        let settle = |seconds_ago| {
            directory
                .set_modified(now - Duration::from_secs(seconds_ago))
                .unwrap();
        };
        settle(12);
        assert!(load().is_empty());
        writer.set(&key, Some("fire")).unwrap();
        let expected = HashMap::from([(key.clone(), "fire".to_owned())]);
        // An unsettled stamp must not seed a cache even if it matches twice.
        directory
            .set_modified(SystemTime::now() + Duration::from_secs(60))
            .unwrap();
        let mut scans = 0;
        for _ in 0..2 {
            let values = reader.load_cached_prefix(prefix, || {
                scans += 1;
                scan()
            });
            assert_eq!(values.unwrap(), expected);
        }
        assert_eq!(scans, 2);
        settle(9);
        assert_eq!(load(), expected);
        assert_eq!(
            reader
                .load_cached_prefix(prefix, || panic!("cache hit scanned the directory"))
                .unwrap(),
            expected
        );

        let stamp = || DirectoryStamp::read(&dir).unwrap();
        let before_update = stamp();
        writer.set(&key, Some("fire and handoff")).unwrap();
        assert!(stamp() != before_update, "update did not change the stamp");
        settle(6);
        assert_eq!(load()[&key], "fire and handoff");
        let before_removal = stamp();
        writer.set(&key, None).unwrap();
        assert!(
            stamp() != before_removal,
            "removal did not change the stamp"
        );
        settle(3);
        assert!(load().is_empty());
    }

    #[test]
    fn history_scans_read_matching_and_new_hashed_files_after_other_writes() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("state");
        let reader = AgentState::new(Ok(dir.clone()));
        let writer = AgentState::new(Ok(dir.clone()));
        let prefix = "buzz.attention-wakes.v1:agent:";
        let history = format!("{prefix}{}", "a".repeat(NAME_LIMIT));
        let new_history = format!("{prefix}{}", "b".repeat(NAME_LIMIT));
        let unrelated = "c".repeat(NAME_LIMIT + 1);
        let scan = || {
            let mut opened = Vec::new();
            let values = reader
                .scan_history(
                    |key| key.starts_with(prefix),
                    |path| {
                        opened.push(path.file_name().unwrap().to_str().unwrap().to_owned());
                        fs::read_to_string(path)
                    },
                )
                .unwrap();
            opened.sort();
            (values, opened)
        };

        writer.set(&history, Some("first")).unwrap();
        writer.set(&unrelated, Some("unrelated")).unwrap();
        let (values, opened) = scan();
        assert_eq!(values[&history], "first");
        assert_eq!(opened.len(), 2);

        writer.set(&unrelated, Some("updated")).unwrap();
        writer.set(&history, Some("updated")).unwrap();
        writer.set(&new_history, Some("new")).unwrap();
        let (values, opened) = scan();
        assert_eq!(values[&history], "updated");
        assert_eq!(values[&new_history], "new");
        let mut expected = vec![file_name(&dir, &history), file_name(&dir, &new_history)];
        expected.sort();
        assert_eq!(opened, expected);

        writer.set(&history, None).unwrap();
        let (values, opened) = scan();
        assert_eq!(values, HashMap::from([(new_history.clone(), "new".into())]));
        assert_eq!(opened, [file_name(&dir, &new_history)]);
    }

    #[test]
    fn a_slow_history_scan_does_not_block_another_agents_scan() {
        use std::sync::mpsc;

        let dir = tempfile::tempdir().unwrap();
        open_directory_for_mtime(dir.path())
            .set_modified(SystemTime::now() - Duration::from_secs(3))
            .unwrap();
        let state = AgentState::new(Ok(dir.path().to_owned()));
        let (started, wait_for_start) = mpsc::channel();
        let (release, wait_for_release) = mpsc::channel();
        let (finished, wait_for_finish) = mpsc::channel();
        std::thread::scope(|scope| {
            let state = &state;
            scope.spawn(move || {
                state
                    .load_cached_prefix("first:", || {
                        started.send(()).unwrap();
                        wait_for_release.recv().unwrap();
                        Ok(HashMap::new())
                    })
                    .unwrap();
            });
            wait_for_start.recv().unwrap();
            scope.spawn(move || {
                let result = state.load_cached_prefix("second:", || Ok(HashMap::new()));
                finished.send(result).unwrap();
            });
            let second = wait_for_finish.recv_timeout(Duration::from_secs(3));
            release.send(()).unwrap();
            assert!(second
                .expect("independent history scan was blocked")
                .is_ok());
        });
    }

    #[test]
    fn saves_codex_session_keys_of_long_community_hosts() {
        let root = tempfile::tempdir().unwrap();
        let state = AgentState::new(Ok(root.path().join("state")));
        // 202 bytes, as Codex names it for a community on a 47-character host.
        let key = format!(
            "buzz.codex.sessions.v4:https://agents.production.engineering.example.com:{}:{}",
            "a".repeat(64),
            "b".repeat(64),
        );
        assert_eq!(key.len(), 202);
        state.set(&key, Some("{}")).unwrap();
        assert_eq!(state.load().unwrap()[&key], "{}");
    }
}
