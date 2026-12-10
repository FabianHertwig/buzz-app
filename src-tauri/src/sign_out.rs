//! Sign out of Buzz. The command only records intent in a marker outside app
//! data and restarts, which stops agents. The next launch, holding alone the lock for
//! its key (and, for a wipe, the lock every Buzz shares), does every deletion before any window, service or identity read:
//! agent keys (when asked), the wipe, then the human key. Each step is safe to
//! repeat; any failure keeps the marker and Buzz exits, so the next launch retries.
//! An erase also waits for every agent's supervisor to let go of its ownership lock.
//! Finishing first advances a record beside the marker that is never removed, so
//! a running copy can tell a sign-out finished while it let go of its locks.
//! A sign-out is committed by its record beside app data, shared by every
//! copy using this data folder and key store; it names the plugin home whose
//! saved credentials go too, removed only if that home is bound here.
//! Removing those is the one optional step: if it fails, the sign-out still
//! finishes and its record goes, so Buzz opens and says what may remain.
use buzzodz_plugins::secret_vault;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

const FAILED: &str = "Sign out of Buzz didn't finish. Open Buzz again to retry.";
const BUSY: &str = "Another Buzz window using this sign-in is still open. Quit it, then open Buzz again to finish signing out.";
const BUSY_ALL: &str =
    "Another Buzz window is still open. Quit every Buzz window, then open Buzz again to finish erasing.";
const OTHERS: &str =
    "Quit every other Buzz window using this sign-in, then sign out again. Nothing was removed.";
const OTHERS_ALL: &str =
    "Quit every other Buzz window, then sign out and erase again. Nothing was removed.";
const SIGNING_OUT: &str = "Buzz is signing out in another window. Open Buzz again in a moment.";
const PENDING_ELSEWHERE: &str =
    "Another copy of Buzz is still signing out. Open it to finish, then try again.";
const UNKNOWN_OWNER: &str = "Couldn't confirm who is signed in; nothing was removed. Try again.";
const INCOMPATIBLE: &str =
    "A different sign-out from another version of Buzz is also pending; nothing was removed.";
const UNCHECKED: &str =
    "Buzz couldn't check whether a sign-out is still pending. Open Buzz again to retry.";
const UNREADABLE: &str = "Buzz couldn't read a pending sign-out, so it can't start safely. \
    Nothing was removed. Open the newest Buzz you've used, or ask for help before changing any files.";
const NOT_PREPARED: &str = "Couldn't prepare sign out; nothing was removed. Try again.";
const FENCED: &str = "Buzz had to quit to sign out safely. Open Buzz again to continue.";
const AGENT_STOPPING: &str =
    "Erasing didn't finish because an agent is still stopping; nothing was removed. Open Buzz again to retry.";
const ALREADY: &str = "Buzz is already signing out.";
const LINKED: &str = "Erasing is unavailable because a Buzz storage folder is a link or couldn't be checked; nothing was removed";
const DEV_WIPE: &str = "Erasing is unavailable in development builds because they share agent keys with the installed Buzz";
const LEFT: &str = "Signed out, but some saved plugin credentials may not have been removed. \
    Buzz won't try again, and restoring their storage could make them usable.";
const UNFINISHED: &str = "A sign-out from another data folder couldn't finish. Some saved plugin \
    credentials may remain. Buzz won't automatically remove leftovers from completed sign-outs; \
    restoring their storage could make them usable.";
pub(crate) mod legacy_identifier;
mod recorded;
// TEMPORARY agents rename: remove after 2026-10-18; see the migration module.
pub(crate) mod migrate_agents;
/// App data folder holding the current Agents identities.
pub(crate) const AGENTS: &str = "agents";
pub(crate) const OLD_AGENTS: &str = "agent-controller";
/// One lock per running agent, held by its supervisor until the agent has
/// stopped, even after Buzz exits. Shared by every Buzz, under the user data folder.
pub(crate) const AGENT_OWNERSHIP: &str = "dev.local.buzz.agent-ownership";
/// What kept agents need to be identified and start again, by app data folder:
/// the Agents list, and the earlier system's list and defaults to port from.
/// Their keys live in the keychain. Anything else in these folders (hosting
/// locks, saved logins, logs, run folders, and whatever is added later) is wiped.
const KEPT: Kept = &[
    (
        AGENTS,
        &[
            "identities.json",
            buzz_agent_controller::JOINED,
            "protection.json",
        ],
    ),
    (migrate_agents::LEGACY, &["identities.json"]),
    (OLD_AGENTS, &["agents.json", "defaults.json"]),
];
/// The children a wiped folder keeps, each with the files it keeps.
type Kept = &'static [(&'static str, &'static [&'static str])];
/// Held shared by every Buzz and alone only to wipe or move legacy storage.
/// Named for the storage every Buzz shares whatever its identifier: the default
/// plugin folder and the fixed agent key service. It keeps the legacy identifier
/// so builds from before 1.0 and later ones exclude each other.
const LOCK: &str = ".dev.local.buzz.foundation.instance.lock";
/// How long a launch waits for an exiting or signing-out instance to let go.
const WAIT: Duration = if cfg!(test) {
    Duration::from_secs(1)
} else {
    Duration::from_secs(10)
};

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Choices {
    wipe: bool,
    remove_agents: bool,
}

/// The marker, the shared instance lock and the folders a wipe clears, resolved like Tauri's app paths.
pub(crate) struct Paths {
    marker: PathBuf,
    /// Grows by one byte each time a sign-out of this key store finishes. Named,
    /// like the key lock, for the key store alone: copies with any identifier
    /// share the key, and the record carries no choices.
    finished: PathBuf,
    lock: PathBuf,
    /// Held shared by every Buzz using this human key store, alone to sign out of it.
    key_lock: PathBuf,
    /// Agent ownership locks; an erase waits until none is held.
    ownership: PathBuf,
    pub(crate) app_data: PathBuf,
    backups: PathBuf,
    /// Other app-owned folders: local data and WebView storage, caches.
    others: Vec<PathBuf>,
    /// Saved relay images, inside the caches.
    media: PathBuf,
    /// Storage the legacy identifier left, each with where it goes.
    moves: Vec<(PathBuf, PathBuf)>,
    /// Where a first development launch copies the installed app's folders, app data last.
    seeds: Vec<PathBuf>,
    identifier: String,
    /// The human key store this storage signs out of.
    service: String,
    /// The paired-tools approval's account, named for the app data path.
    pub(crate) pairing: String,
    /// Federated sessions' index, beside app data.
    pub(crate) federated: PathBuf,
    /// This build's saved plugin credentials for the OS account, by plugin home.
    domain: Result<secret_vault::Domain, secret_vault::Error>,
    /// The plugin home this launch's plugins use, or why its folder can't be
    /// found. Its credentials are optional: damage there disables them only.
    home: Result<secret_vault::Root, secret_vault::Error>,
    /// This data folder and key store's sign-out record, or why it can't be
    /// found. Unavailable is never absence: a sign-out may be pending there.
    custodian: Result<secret_vault::Custodian, secret_vault::Error>,
    vault_keys: Arc<dyn secret_vault::Keys>,
    /// The installed build's sign-out record: a development build's first
    /// launch copies nothing while a sign-out is pending there.
    release: Result<secret_vault::Custodian, secret_vault::Error>,
}
/// One marker per key store, so a debug launch never acts on a release sign-out.
fn marker_name(identifier: &str, service: &str) -> String {
    format!(".{identifier}--{service}.sign-out-pending")
}
fn finished_name(service: &str) -> String {
    format!(".{service}.sign-outs-finished")
}
/// How many sign-outs of this key store have finished; absent is none.
fn finished(path: &Path) -> std::io::Result<u64> {
    match fs::metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(0),
        other => other.map(|meta| meta.len()),
    }
}
/// Named for the key store alone: copies with different identifiers can share a key.
fn key_lock_name(service: &str) -> String {
    format!(".{service}.instance.lock")
}
impl Paths {
    pub(crate) fn resolve(identifier: &str) -> Option<Self> {
        let data = dirs::data_dir()?;
        let app_data = data.join(identifier);
        let cache = dirs::cache_dir()?.join(identifier);
        let media = cache.join(crate::relay::MEDIA_CACHE_DIR);
        let mut others = vec![dirs::data_local_dir()?.join(identifier), cache];
        #[cfg(target_os = "macos")]
        others.push(dirs::home_dir()?.join("Library/WebKit").join(identifier));
        others.retain(|path| *path != app_data);
        others.dedup();
        let build = secret_vault::Build::current();
        let domain = secret_vault::Domain::os(build);
        let home = buzzodz_plugins::env_home(Some(app_data.clone()))?;
        Some(Self {
            marker: data.join(marker_name(identifier, buzz_credential_store::HUMAN_STORE)),
            finished: data.join(finished_name(buzz_credential_store::HUMAN_STORE)),
            lock: data.join(LOCK),
            key_lock: data.join(key_lock_name(buzz_credential_store::HUMAN_STORE)),
            ownership: data.join(AGENT_OWNERSHIP),
            pairing: crate::host_mcp::pairing::account_id(&app_data),
            federated: crate::federated_identity::store::root_in(&data),
            app_data,
            backups: crate::nsec_backup_choice::root()?,
            others,
            media,
            moves: legacy_identifier::moves(identifier)?,
            seeds: legacy_identifier::seeds(identifier)?,
            identifier: identifier.to_owned(),
            service: buzz_credential_store::HUMAN_STORE.to_owned(),
            home: domain.clone().and_then(|domain| domain.home(&home)),
            domain,
            custodian: secret_vault::Custodian::new(
                &data,
                buzz_credential_store::HUMAN_STORE,
                build,
            ),
            vault_keys: Arc::new(secret_vault::OsKeys(build)),
            release: secret_vault::Custodian::new(
                &data,
                buzz_credential_store::human_store(false),
                secret_vault::Build::Release,
            ),
        })
    }
    fn custodian(&self) -> Result<&secret_vault::Custodian, secret_vault::Error> {
        self.custodian.as_ref().map_err(Clone::clone)
    }
    /// Each wiped folder, and the children it keeps (the agent registries) unless agents go too.
    fn targets(&self, choices: Choices) -> Vec<(&Path, Kept)> {
        let kept = if choices.remove_agents { &[] } else { KEPT };
        std::iter::once((self.app_data.as_path(), kept))
            .chain(self.others.iter().map(|path| (path.as_path(), &[] as Kept)))
            .chain(std::iter::once((self.backups.as_path(), &[] as Kept)))
            .collect()
    }
    /// The wipe never deletes through a link: every folder it moves, opens or
    /// removes, its trash and the kept registries must be a real folder or absent.
    fn unlinked(&self, choices: Choices) -> std::io::Result<()> {
        if choices.remove_agents {
            for (registry, _) in KEPT {
                real_dir(&self.app_data.join(registry))?;
            }
        }
        if !choices.wipe {
            return Ok(());
        }
        // This target is outside app data; refuse links in its shared parents too.
        for parent in self.backups.ancestors().take(3) {
            real_dir(parent)?;
        }
        for (path, kept) in self.targets(choices) {
            for path in [path.to_owned(), trash(path)] {
                if real_dir(&path)? {
                    for (child, _) in kept {
                        real_dir(&path.join(child))?;
                    }
                }
            }
        }
        Ok(())
    }
}

/// Whether `path` is a real folder; absent is `false`. A link, anything else
/// or failing to look is an error, never absence.
fn real_dir(path: &Path) -> std::io::Result<bool> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(std::io::Error::other(format!(
            "{} is a link or not a folder",
            path.display()
        ))),
    }
}

/// Every running Buzz holds both locks shared. Signing out needs this key's lock
/// alone, so no copy using the key runs; a wipe also needs the all-Buzz lock
/// alone, so no copy using shared storage runs. Locks are taken key first, then
/// all-Buzz, and released in reverse, never waiting while holding one alone.
/// `started` admits one sign-out per instance: after it commits, Buzz restarts
/// or exits, so it is never cleared. `seen` is the finished record at launch: a
/// change means a sign-out finished while this instance let go of its locks.
/// `custodian` is the sign-out record every copy using this key lock shares;
/// `elsewhere` is whether one was pending at launch. `home` is the plugin
/// home and `custody` its finished count at launch, `None` where it couldn't
/// be read; these are compared the same way. `left` is whether a sign-out
/// this launch finished or tried couldn't remove every saved plugin
/// credential it named: then none is used until Buzz opens again.
pub(crate) struct Instance {
    locks: Mutex<Locks>,
    marker: PathBuf,
    finished: PathBuf,
    seen: u64,
    started: AtomicBool,
    custodian: secret_vault::Custodian,
    elsewhere: bool,
    home: Option<secret_vault::Root>,
    custody: Option<u64>,
    left: Removal,
}
struct Locks {
    key: File,
    all: File,
}
/// A plugin home's finished count, `None` where it can't be read: its saved
/// credentials are then unavailable, but Buzz still runs.
fn custody(home: Option<&secret_vault::Root>) -> Option<u64> {
    home.and_then(|home| home.custody().ok())
}
// `File` locking is Rust 1.89; credential-store and plugin-manager already need it.
#[allow(clippy::incompatible_msrv)]
impl Instance {
    /// What to say once Buzz is up, if anything.
    pub(crate) fn warning(&self) -> Option<&'static str> {
        match self.left {
            Removal::Done => None,
            Removal::Incomplete => Some(LEFT),
            Removal::Unfinished => Some(UNFINISHED),
        }
    }
    /// Admit this instance's one sign-out, holding the locks it needs alone.
    fn begin(&self, choices: Choices) -> Result<(), Failure> {
        if self.started.swap(true, Ordering::SeqCst) {
            return Err(refuse(ALREADY));
        }
        let locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(error) = locks.key.unlock() {
            return Err(lost(error));
        }
        if locks.key.try_lock().is_err() {
            handoff();
            return Err(self.share(&locks, false, OTHERS));
        }
        if choices.wipe {
            if let Err(error) = locks.all.unlock() {
                return Err(lost(error));
            }
            if locks.all.try_lock().is_err() {
                if let Err(error) = locks.key.unlock() {
                    return Err(lost(error));
                }
                handoff();
                return Err(self.share(&locks, true, OTHERS_ALL));
            }
        }
        Ok(())
    }
    /// Withdraw a sign-out that committed nothing, returning why.
    fn abort(&self, choices: Choices, failure: Failure) -> Failure {
        let locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        let released = if choices.wipe {
            locks.all.unlock()
        } else {
            Ok(())
        };
        match released.and_then(|()| locks.key.unlock()) {
            Ok(()) => self.share(&locks, choices.wipe, &failure.message),
            Err(error) => lost(error),
        }
    }
    /// Share the unlocked key lock again, and the all-Buzz lock when
    /// `all` was let go too. Another process may have committed, or even
    /// finished, a sign-out meanwhile; only with neither can this instance carry on.
    fn share(&self, locks: &Locks, all: bool, message: &str) -> Failure {
        // Bounded: a stuck owner must not hang the refusal; not sharing again means exiting.
        if !wait_for(|| locks.key.try_lock_shared())
            || (all && !wait_for(|| locks.all.try_lock_shared()))
        {
            return fenced();
        }
        let changed = self
            .marker
            .try_exists()
            .and_then(|pending| Ok(pending || finished(&self.finished)? != self.seen));
        let signed_out = self.custodian.pending().map(|pending| {
            pending.is_some() != self.elsewhere || custody(self.home.as_ref()) != self.custody
        });
        match (changed, signed_out) {
            (Ok(false), Ok(false)) => {
                self.started.store(false, Ordering::SeqCst);
                refuse(message)
            }
            (Err(error), _) => lost(error),
            (_, Err(error)) => {
                eprintln!("buzz: plugin credential lock: {error}");
                fenced()
            }
            _ => fenced(),
        }
    }
}
fn lost(error: std::io::Error) -> Failure {
    eprintln!("buzz: instance lock: {error}");
    fenced()
}
// Test seam: runs wherever ownership is briefly let go, and after the first
// failed attempt to take it while waiting.
#[cfg(test)]
thread_local!(static HANDOFF: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = Default::default());
fn handoff() {
    #[cfg(test)]
    if let Some(gap) = HANDOFF.take() {
        gap();
    }
}
fn wait_for<E>(mut attempt: impl FnMut() -> Result<(), E>) -> bool {
    let start = Instant::now();
    loop {
        if attempt().is_ok() {
            return true;
        }
        if start.elapsed() >= WAIT {
            return false;
        }
        handoff();
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A pending erase's agent cleanup: the old agents' keys, then each registry's
/// own environment variables and keys, while the registry still names them.
/// A failure leaves the marker, so the next launch retries.
pub(crate) fn remove_local_agents(
    app_data: &Path,
    credentials: &dyn buzz_agent_controller::Credentials,
    env: &dyn Fn(&str) -> Box<dyn crate::claude_key::KeyStore>,
) -> Result<(), String> {
    let old = app_data.join(OLD_AGENTS);
    if old
        .try_exists()
        .map_err(|error| format!("check agent registry: {error}"))?
    {
        buzz_agent_controller::delete_local_agent_keys(old, credentials)?;
    }
    // The pending erase runs before the temporary startup migration.
    for folder in [AGENTS, migrate_agents::LEGACY] {
        let agents =
            buzz_agent_controller::AppAgents::open(app_data.join(folder).join("identities.json"));
        crate::agent_env::forget_registry(&agents, env)?;
        agents.delete_keys(credentials)?;
    }
    Ok(())
}

/// Run at launch, before anything else. Returns this instance's lock, or the
/// message to show before exiting.
#[allow(clippy::incompatible_msrv)] // `File` locking; see `Instance`.
/// `remove_key` gets the storage being signed out of, which may be a recorded
/// launch's rather than this one's.
pub(crate) fn boot(
    paths: &Paths,
    mut remove_agent_keys: impl FnMut(&Path) -> Result<(), String>,
    mut remove_key: impl FnMut(&Paths) -> Result<(), String>,
) -> Result<Instance, String> {
    // Where the sign-out record can't be found, a sign-out may be pending
    // there, so nothing local is moved, finished or removed before it is known.
    let custodian = paths.custodian().map_err(unchecked)?;
    data_folder(paths)?;
    let key = open_lock(&paths.key_lock)?;
    let all = open_lock(&paths.lock)?;
    // Before anything here is moved, copied or read: the sign-out may be of
    // this storage, or of storage this launch no longer uses.
    let mut removal = Removal::Done;
    replay(
        paths,
        custodian,
        &mut removal,
        &mut remove_agent_keys,
        &mut remove_key,
    )?;
    removal = removal.max(routed(
        paths,
        custodian,
        &mut remove_agent_keys,
        &mut remove_key,
    ));
    // Before looking for a marker: a pending sign-out may be the legacy one.
    legacy_identifier::migrate(
        &paths.moves,
        &paths.seeds,
        &paths.release,
        &all,
        &paths.ownership,
    )?;
    // Shared first, then look: a sign-out that commits after this sees our locks.
    // Every time they are taken again, look again.
    loop {
        if !wait_for(|| key.try_lock_shared()) || !wait_for(|| all.try_lock_shared()) {
            return Err(SIGNING_OUT.into());
        }
        let local = pending_wipe(&paths.marker).map_err(failed)?;
        let owed = owed_here(paths)?;
        let wipe = match (local, &owed) {
            (None, None) => break,
            (local, owed) => local == Some(true) || owed.as_ref().is_some_and(|owed| owed.wipe),
        };
        // A restarting instance may still be exiting; wait for it to let go.
        all.unlock().map_err(failed)?;
        key.unlock().map_err(failed)?;
        let mut busy = BUSY;
        let mut stuck = None;
        let taken = wait_for(|| {
            busy = BUSY;
            let released = if key.try_lock().is_err() {
                Ok(())
            } else if wipe && all.try_lock().is_err() {
                busy = BUSY_ALL;
                key.unlock()
            } else {
                return Ok(());
            };
            // Never wait holding a lock alone: if one can't be let go, stop
            // trying (`Ok` ends the wait) and fail below.
            match released {
                Ok(()) => Err(()),
                Err(error) => {
                    stuck = Some(error);
                    Ok(())
                }
            }
        });
        if let Some(error) = stuck {
            return Err(failed(error));
        }
        if !taken {
            return Err(busy.into());
        }
        // Read again under exclusive ownership and run only what these locks
        // cover: another launch may have finished it or committed a wipe since.
        let choices = pending(&paths.marker)?;
        let owed = owed_here(paths)?;
        let needs_all = choices.is_some_and(|choices| choices.wipe)
            || owed.as_ref().is_some_and(|owed| owed.wipe);
        // Otherwise let go and loop to take the locks it needs now.
        if wipe || !needs_all {
            let done = match (&owed, choices) {
                (Some(owed), Some(choices)) if choices != intended(owed) => {
                    return Err(INCOMPATIBLE.into());
                }
                (Some(owed), _) => {
                    if owed.wipe {
                        agents_stopped(&paths.ownership)?;
                    }
                    complete(
                        paths,
                        custodian,
                        owed,
                        &mut removal,
                        &mut remove_agent_keys,
                        &mut remove_key,
                    )
                }
                (None, Some(choices)) => {
                    if choices.wipe {
                        agents_stopped(&paths.ownership)?;
                    }
                    finish(paths, choices, &mut remove_agent_keys, &mut remove_key)
                }
                (None, None) => Ok(()),
            };
            done.map_err(|error| {
                eprintln!("buzz: sign out did not finish: {error}");
                FAILED.to_owned()
            })?;
        }
        if wipe {
            all.unlock().map_err(failed)?;
        }
        key.unlock().map_err(failed)?;
        handoff();
    }
    migrate_agents::migrate(paths, &all)?;
    let home = paths.home.as_ref().ok().cloned();
    Ok(Instance {
        marker: paths.marker.clone(),
        finished: paths.finished.clone(),
        seen: finished(&paths.finished).map_err(failed)?,
        started: AtomicBool::new(false),
        elsewhere: custodian
            .pending()
            .map_err(|error| {
                eprintln!("buzz: sign-out record: {error}");
                FAILED.to_owned()
            })?
            .is_some(),
        custodian: custodian.clone(),
        custody: custody(home.as_ref()),
        home,
        left: removal,
        locks: Mutex::new(Locks { key, all }),
    })
}

/// A first launch may find no user-data folder yet; the locks live in it.
fn data_folder(paths: &Paths) -> Result<(), String> {
    match paths.lock.parent() {
        Some(data) => fs::create_dir_all(data).map_err(|error| {
            eprintln!("buzz: could not create user data folder: {error}");
            FAILED.to_owned()
        }),
        None => Ok(()),
    }
}
fn open_lock(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .map_err(|error| {
            eprintln!("buzz: could not open instance lock: {error}");
            FAILED.to_owned()
        })
}
fn unchecked(error: secret_vault::Error) -> String {
    eprintln!("buzz: can't check for a pending sign-out: {error}");
    UNCHECKED.to_owned()
}
fn failed(error: std::io::Error) -> String {
    eprintln!("buzz: instance lock: {error}");
    FAILED.to_owned()
}

/// Finish each sign-out recorded in `slot` with its cleanup, wherever its
/// launch kept its storage, holding that storage's locks alone as its own
/// launch would have: the key lock, and the all-Buzz lock for an erase.
/// `removal` keeps what each attempt left, even one that fails after.
#[allow(clippy::incompatible_msrv)] // `File` locking; see `Instance`.
fn replay(
    paths: &Paths,
    slot: &secret_vault::Custodian,
    removal: &mut Removal,
    remove_agent_keys: &mut impl FnMut(&Path) -> Result<(), String>,
    remove_key: &mut impl FnMut(&Paths) -> Result<(), String>,
) -> Result<(), String> {
    while let Some((owed, recorded)) = recorded_owed(paths, slot)? {
        data_folder(&recorded)?;
        let key = open_lock(&recorded.key_lock)?;
        let all = open_lock(&recorded.lock)?;
        let mut stuck = None;
        let taken = wait_for(|| {
            let released = if key.try_lock().is_err() {
                Ok(())
            } else if owed.wipe && all.try_lock().is_err() {
                key.unlock()
            } else {
                return Ok(());
            };
            // Never wait holding a lock alone (see `boot`).
            match released {
                Ok(()) => Err(()),
                Err(error) => {
                    stuck = Some(error);
                    Ok(())
                }
            }
        });
        if let Some(error) = stuck {
            return Err(failed(error));
        }
        if !taken {
            return Err(if owed.wipe { BUSY_ALL } else { BUSY }.into());
        }
        // Read again holding them: another launch may have finished it since.
        let done = match recorded_owed(paths, slot) {
            Ok(Some((now, _))) if now == owed => complete_recorded(
                &recorded,
                slot,
                &owed,
                &mut *removal,
                &mut *remove_agent_keys,
                &mut *remove_key,
            ),
            other => other.map(drop),
        };
        let released = if owed.wipe { all.unlock() } else { Ok(()) }.and_then(|()| key.unlock());
        done?;
        released.map_err(failed)?;
        handoff();
    }
    Ok(())
}

/// Finish a sign-out recorded where this launch's plugin home is bound to
/// another data folder, if it removes this home's credentials: its own
/// launch may never open again. This launch doesn't take that home's
/// credentials over; until the sign-out finishes they stay unavailable, so
/// a failure here only says why, and that some may remain.
fn routed(
    paths: &Paths,
    custodian: &secret_vault::Custodian,
    remove_agent_keys: &mut impl FnMut(&Path) -> Result<(), String>,
    remove_key: &mut impl FnMut(&Paths) -> Result<(), String>,
) -> Removal {
    let Ok(home) = &paths.home else {
        return Removal::Done;
    };
    let slot = match home.binding() {
        Ok(Some(binding)) if binding.admits(custodian).is_err() => {
            secret_vault::Custodian::recorded(&binding)
        }
        _ => return Removal::Done,
    };
    let ours = matches!(
        slot.pending(),
        Ok(Some(Some(intent))) if intent.home.as_deref() == Some(home.home())
    );
    if !ours {
        return Removal::Done;
    }
    let mut removal = Removal::Done;
    match replay(paths, &slot, &mut removal, remove_agent_keys, remove_key) {
        Ok(()) => removal,
        Err(error) => {
            eprintln!("buzz: another data folder's sign-out did not finish: {error}");
            // Still recorded, so it is tried again: never say it finished.
            match removal {
                Removal::Done => Removal::Done,
                _ => Removal::Unfinished,
            }
        }
    }
}

fn complete_recorded(
    recorded: &Paths,
    slot: &secret_vault::Custodian,
    owed: &secret_vault::Intent,
    removal: &mut Removal,
    remove_agent_keys: impl FnOnce(&Path) -> Result<(), String>,
    remove_key: impl FnOnce(&Paths) -> Result<(), String>,
) -> Result<(), String> {
    // A marker an older Buzz left there for another sign-out.
    if pending(&recorded.marker)?.is_some_and(|choices| choices != intended(owed)) {
        return Err(INCOMPATIBLE.into());
    }
    if owed.wipe {
        agents_stopped(&recorded.ownership)?;
    }
    complete(recorded, slot, owed, removal, remove_agent_keys, remove_key).map_err(|error| {
        eprintln!("buzz: sign out did not finish: {error}");
        FAILED.to_owned()
    })
}

/// The sign-out pending in `slot` and the storage its cleanup names, which
/// must be that record's own data folder. Unreadable, untrusted, or naming
/// storage policy 1 can't check stops the launch and removes nothing.
fn recorded_owed(
    paths: &Paths,
    slot: &secret_vault::Custodian,
) -> Result<Option<(secret_vault::Intent, Paths)>, String> {
    let Some(intent) = pending_intent(slot)? else {
        return Ok(None);
    };
    let recorded = serde_json::from_str(intent.cleanup.json())
        .map_err(|_| "malformed sign-out cleanup")
        .and_then(|cleanup| paths.recorded(&intent.identifier, &cleanup))
        .and_then(|recorded| match recorded.custodian() {
            Ok(found) if found == slot => Ok(recorded),
            _ => Err("another data folder's sign-out"),
        })
        .map_err(|error| {
            eprintln!("buzz: pending sign-out refused: {error}");
            UNREADABLE.to_owned()
        })?;
    Ok(Some((intent, recorded)))
}

/// The sign-out pending in `slot`. Unknown, never absent, where it can't be read.
fn pending_intent(slot: &secret_vault::Custodian) -> Result<Option<secret_vault::Intent>, String> {
    match slot.pending() {
        Ok(None) => Ok(None),
        Ok(Some(Some(intent))) => Ok(Some(intent)),
        Ok(Some(None)) => {
            eprintln!("buzz: a pending sign-out is unreadable or untrusted");
            Err(UNREADABLE.into())
        }
        Err(error) => {
            eprintln!("buzz: sign out did not finish: {error}");
            Err(FAILED.to_owned())
        }
    }
}

fn intended(owed: &secret_vault::Intent) -> Choices {
    Choices {
        wipe: owed.wipe,
        remove_agents: owed.remove_agents,
    }
}
/// The sign-out this launch owes, once `replay` ran: one pending for this
/// identifier and storage, committed by another copy since. One recorded for
/// other storage is left for the next launch, which replays it.
fn owed_here(paths: &Paths) -> Result<Option<secret_vault::Intent>, String> {
    let Some(intent) = pending_intent(paths.custodian().map_err(unchecked)?)? else {
        return Ok(None);
    };
    let here = intent.identifier == paths.identifier
        && paths.recording().ok().as_ref() == Some(&intent.cleanup);
    if here {
        Ok(Some(intent))
    } else {
        Err(SIGNING_OUT.into())
    }
}

/// The plugin home a sign-out names, held alone with its catalog; `None`
/// when that home is bound to another data folder, so it has nothing saved
/// from `slot`'s. Waits briefly for credentials in use.
fn completing<'a>(
    root: &'a secret_vault::Root,
    slot: &secret_vault::Custodian,
) -> Result<Option<secret_vault::Completion<'a>>, secret_vault::Error> {
    let mut outcome = None;
    wait_for(|| match root.complete_for(slot) {
        Err(secret_vault::Error::Busy) => Err(()),
        other => {
            outcome = Some(other);
            Ok(())
        }
    });
    outcome.unwrap_or(Err(secret_vault::Error::Busy))
}

/// What this launch's sign-outs left of the saved plugin credentials they
/// named. Only ever raised: once some may remain, a launch stays so.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Removal {
    Done,
    /// Some may remain: they couldn't be found, locked or removed.
    Incomplete,
    /// Some may remain from another data folder's sign-out, still recorded.
    Unfinished,
}

/// Finish a new-format sign-out: the departing identity's saved plugin
/// credentials, or every identity's for an erase, go first; then the same
/// local cleanup and finished record as any sign-out; then the home's
/// custody count, so a copy that let go of its locks meanwhile exits; the
/// record goes last. Only the local cleanup and the record can fail it: it
/// is kept, and a retry repeats every step. The credentials are optional:
/// a failure there leaves them and raises `removal`, even when the sign-out
/// then fails; once the record goes, it is never retried.
fn complete(
    paths: &Paths,
    slot: &secret_vault::Custodian,
    owed: &secret_vault::Intent,
    removal: &mut Removal,
    remove_agent_keys: impl FnOnce(&Path) -> Result<(), String>,
    remove_key: impl FnOnce(&Paths) -> Result<(), String>,
) -> Result<(), String> {
    let mut optional = |result: Result<(), secret_vault::Error>| {
        if let Err(error) = result {
            eprintln!("buzz: saved plugin credentials may remain: {error}");
            *removal = (*removal).max(Removal::Incomplete);
        }
    };
    let root = owed
        .home
        .as_ref()
        .map(|id| paths.domain.clone().and_then(|domain| domain.recorded(id)));
    // Held until the record goes, so no credential is used meanwhile.
    let completion = match &root {
        Some(Ok(root)) => match completing(root, slot) {
            Ok(completion) => completion,
            Err(error) => {
                optional(Err(error));
                None
            }
        },
        Some(Err(error)) => {
            optional(Err(error.clone()));
            None
        }
        // Named none, perhaps because its plugin home couldn't be found then.
        None => {
            optional(paths.home.as_ref().map(drop).map_err(Clone::clone));
            None
        }
    };
    if let Some(completion) = &completion {
        let keys = paths.vault_keys.as_ref();
        optional(match (&owed.owner, owed.wipe) {
            (_, true) => completion.remove_all(keys),
            (Some(owner), false) => completion.retire_owner(keys, owner),
            (None, false) => Ok(()),
        });
    }
    finish(paths, intended(owed), remove_agent_keys, remove_key)?;
    sync_record(&paths.finished).map_err(|error| format!("record finished: {error}"))?;
    if let Some(completion) = &completion {
        optional(completion.advance_custody());
    }
    slot.retire()
        .map_err(|error| format!("remove the sign-out record: {error}"))
}

/// `finish` appends to the finished record without syncing it, as shipped; a
/// new-format sign-out syncs it before its own record goes.
fn sync_record(path: &Path) -> std::io::Result<()> {
    OpenOptions::new().append(true).open(path)?.sync_all()?;
    match path.parent() {
        Some(folder) if cfg!(unix) => File::open(folder)?.sync_all(),
        _ => Ok(()),
    }
}

/// Builds from before 1.0 sign out by deleting the human key under its previous
/// service only, so the copy reads made under the current one outlives it. A
/// record beside the finished one keeps the count this function last saw: when
/// a sign-out finished since, the current key goes too. Runs after `boot`,
/// before any identity read; on failure it records nothing and Buzz exits.
/// Copies launching together share the key lock, so each decides holding the
/// record's own lock alone: one that waited sees the count another recorded,
/// and never deletes a key saved since.
pub(crate) fn forget_signed_out_key(
    instance: &Instance,
    paths: &Paths,
    remove_current_key: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let forget = || {
        // Another copy signed out of the key this one shares, so the next
        // identity here must not see the saved images (see `finish`).
        missing(fs::remove_dir_all(&paths.media))
            .map_err(|error| format!("delete saved images: {error}"))?;
        remove_current_key()
    };
    // std can't sync a folder on Windows.
    reconcile_sign_outs(instance, forget, |folder| {
        if cfg!(unix) {
            File::open(folder)?.sync_all()
        } else {
            Ok(())
        }
    })
}

#[allow(clippy::incompatible_msrv)] // `File` locking; see `Instance`.
fn reconcile_sign_outs(
    instance: &Instance,
    remove_current_key: impl FnOnce() -> Result<(), String>,
    sync_folder: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<(), String> {
    use std::io::Write;
    let failed = |error: String| {
        eprintln!("buzz: sign out did not finish: {error}");
        FAILED.to_owned()
    };
    let name = format!(".{}.sign-outs-seen", buzz_credential_store::HUMAN_STORE);
    let [path, lock, staged] = ["", ".lock", ".staged"]
        .map(|suffix| instance.finished.with_file_name(format!("{name}{suffix}")));
    let io = |error: std::io::Error| failed(format!("{}: {error}", path.display()));
    // A separate lock file, never replaced, so a waiter holds the same one.
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock)
        .map_err(io)?;
    lock.lock().map_err(io)?;
    // Absent, empty or unreadable as a count: start counting from now.
    let recorded = match fs::read(&path) {
        Ok(bytes) => std::str::from_utf8(&bytes)
            .ok()
            .and_then(|text| text.trim().parse::<u64>().ok()),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(io(error)),
    };
    if recorded.is_some_and(|recorded| recorded < instance.seen) {
        remove_current_key().map_err(failed)?;
    }
    if recorded != Some(instance.seen) {
        // Replaced whole, so an interrupted write leaves the old count.
        File::create(&staged)
            .and_then(|mut file| {
                file.write_all(instance.seen.to_string().as_bytes())?;
                file.sync_all()
            })
            .and_then(|()| fs::rename(&staged, &path))
            .map_err(io)?;
    }
    // Durable before any key is saved, as a lost rename would replay this
    // deletion on a newer key. Synced on every launch: a count read back may
    // be one whose sync failed.
    path.parent().map_or(Ok(()), sync_folder).map_err(io)
}

/// An erase deletes storage agents use, so it waits until no supervisor holds an
/// agent's ownership lock. A plain sign-out removes only the human key and skips
/// this: the folder is shared with every Buzz, so another copy's agents would block it.
#[allow(clippy::incompatible_msrv)] // `File` locking; see `Instance`.
fn agents_stopped(ownership: &Path) -> Result<(), String> {
    let failed = |error: std::io::Error| {
        eprintln!("buzz: agent ownership: {error}");
        FAILED.to_owned()
    };
    let entries = match fs::read_dir(ownership) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        other => other.map_err(failed)?,
    };
    for entry in entries {
        let path = entry.map_err(failed)?.path();
        if path.extension() != Some("lock".as_ref()) {
            continue;
        }
        // Closing the file releases a lock taken here.
        let file = File::open(&path).map_err(failed)?;
        match file.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => return Err(AGENT_STOPPING.into()),
            Err(fs::TryLockError::Error(error)) => return Err(failed(error)),
        }
    }
    Ok(())
}

/// Whether a pending sign-out wipes, to choose the locks; `None` when none is
/// pending. Malformed JSON counts as a wipe, so every lock is taken before
/// `pending` reports it; a read error returns at once and nothing is deleted.
fn pending_wipe(marker: &Path) -> std::io::Result<Option<bool>> {
    match fs::read(marker) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
        Ok(raw) => Ok(Some(
            serde_json::from_slice::<Choices>(&raw).map_or(true, |choices| choices.wipe),
        )),
    }
}

/// Shown when `boot` fails: no window opens, so nothing recreates wiped storage.
pub(crate) fn exit_with(message: &str) -> ! {
    eprintln!("buzz: {message}");
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title("Buzz")
        .set_description(message)
        .show();
    std::process::exit(1)
}

/// Shown from setup, once the event loop runs: a dialog before it would
/// create the macOS application first, without the event handling it needs.
pub(crate) fn warn(message: &str) {
    eprintln!("buzz: {message}");
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Warning)
        .set_title("Buzz")
        .set_description(message)
        .show();
}

fn trash(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".sign-out-trash");
    path.with_file_name(name)
}

fn missing(result: std::io::Result<()>) -> std::io::Result<()> {
    match result {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Move `path` to its trash name, then return its kept children. Resumes an
/// earlier attempt that stopped part-way.
fn move_aside(path: &Path, kept: Kept) -> std::io::Result<()> {
    let moved = trash(path);
    if !real_dir(&moved)? {
        real_dir(path)?;
        missing(fs::rename(path, &moved))?;
    }
    for (child, _) in kept {
        if real_dir(&moved.join(child))? && !(real_dir(path)? && real_dir(&path.join(child))?) {
            fs::create_dir_all(path)?;
            fs::rename(moved.join(child), path.join(child))?;
        }
    }
    Ok(())
}

fn move_back(path: &Path, kept: Kept) -> std::io::Result<()> {
    let moved = trash(path);
    if !real_dir(&moved)? {
        return Ok(());
    }
    for (child, _) in kept {
        if real_dir(path)? && real_dir(&path.join(child))? {
            real_dir(&moved.join(child))?;
            fs::rename(path.join(child), moved.join(child))?;
        }
    }
    // Only the kept children were returned, so anything else here is unexpected; keep it.
    if real_dir(path)? {
        missing(fs::remove_dir(path))?;
    }
    fs::rename(moved, path)
}

/// Delete `path` except its kept children's kept files, whether it is the
/// original or was recreated.
fn clear(path: &Path, kept: Kept) -> std::io::Result<()> {
    if kept.is_empty() {
        return remove_real_dir(path);
    }
    let children: Vec<&str> = kept.iter().map(|(child, _)| *child).collect();
    clear_except(path, &children)?;
    for (child, files) in kept {
        clear_except(&path.join(child), files)?;
    }
    Ok(())
}

/// Delete a real folder; absent is done, and a link is refused, never followed or unlinked.
fn remove_real_dir(path: &Path) -> std::io::Result<()> {
    if !real_dir(path)? {
        return Ok(());
    }
    missing(fs::remove_dir_all(path))
}

/// Delete `path`'s trash, refusing a link at the trash or a kept child.
fn remove_trash(path: &Path, kept: Kept) -> std::io::Result<()> {
    let moved = trash(path);
    if real_dir(&moved)? {
        for (child, _) in kept {
            real_dir(&moved.join(child))?;
        }
    }
    remove_real_dir(&moved)
}

fn clear_except(path: &Path, keep: &[&str]) -> std::io::Result<()> {
    if !real_dir(path)? {
        return Ok(());
    }
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if keep.iter().any(|name| entry.file_name() == *name) {
            continue;
        }
        if entry.file_type()?.is_dir() {
            fs::remove_dir_all(entry.path())?;
        } else {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// The pending sign-out's choices, if any. Unreadable or malformed is the
/// message shown before exiting, never absence.
fn pending(marker: &Path) -> Result<Option<Choices>, String> {
    let raw = match fs::read(marker) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        other => other,
    };
    raw.map_err(|error| error.to_string())
        .and_then(|raw| serde_json::from_slice(&raw).map_err(|e| e.to_string()))
        .map(Some)
        .map_err(|error| {
            eprintln!("buzz: sign out did not finish: {error}");
            FAILED.to_owned()
        })
}

fn finish(
    paths: &Paths,
    choices: Choices,
    remove_agent_keys: impl FnOnce(&Path) -> Result<(), String>,
    remove_key: impl FnOnce(&Paths) -> Result<(), String>,
) -> Result<(), String> {
    // Agent keys go first, while their registries in app data are still in
    // place; nothing is moved until every key is gone, so a registry confirmed
    // absent means it's done. Failing to look is not absence: stop before moving anything.
    paths
        .unlinked(choices)
        .map_err(|error| format!("check wipe folders: {error}"))?;
    if choices.remove_agents {
        remove_agent_keys(&paths.app_data)
            .map_err(|error| format!("remove agent keys: {error}"))?;
    }
    let targets = if choices.wipe {
        paths.targets(choices)
    } else {
        Vec::new()
    };
    let mut moved = Vec::new();
    let mut outcome = Ok(());
    for &(path, kept) in &targets {
        moved.push((path, kept));
        if let Err(error) = move_aside(path, kept) {
            outcome = Err(format!("move {} aside: {error}", path.display()));
            break;
        }
    }
    if outcome.is_ok() {
        // Idempotent: an absent key is success, so a resumed attempt passes here.
        outcome = remove_key(paths);
    }
    if let Err(error) = outcome {
        // Partially moved folders go back; the marker stays so the next launch retries.
        for &(path, kept) in moved.iter().rev() {
            if let Err(undo) = move_back(path, kept) {
                eprintln!("buzz: could not restore {}: {undo}", path.display());
            }
        }
        return Err(error);
    }
    // The key is gone, so nothing is rolled back from here: clear what was moved
    // aside and anything in place now, then the marker.
    for (path, kept) in targets {
        remove_trash(path, kept)
            .and_then(|()| clear(path, kept))
            .map_err(|error| format!("delete wiped {}: {error}", path.display()))?;
    }
    // Saved images are keyed by URL alone and served without the relay, so the
    // next identity on this device would see this one's private images.
    missing(fs::remove_dir_all(&paths.media))
        .map_err(|error| format!("delete saved images: {error}"))?;
    // Record it before the marker goes; a resumed attempt records it again. A
    // new-format sign-out's marker goes here too: once this local cleanup is
    // done, it owes an older Buzz nothing, though its intent stays until last.
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(&paths.finished)
        .and_then(|mut record| std::io::Write::write_all(&mut record, b"."))
        .map_err(|error| format!("record finished: {error}"))?;
    missing(fs::remove_file(&paths.marker)).map_err(|error| format!("remove marker: {error}"))
}

/// A refusal the dialog shows. `fenced` means this instance can't continue (its
/// locks or agents are in an unknown state): Buzz exits natively instead, and
/// it never reaches the dialog.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct Failure {
    message: String,
    #[serde(skip)]
    fenced: bool,
}
fn refuse(message: &str) -> Failure {
    Failure {
        message: message.into(),
        fenced: false,
    }
}
fn fenced() -> Failure {
    Failure {
        message: FENCED.into(),
        fenced: true,
    }
}

/// Revoke paired tools, commit intent, close signing, then run `shutdown`.
/// Deleting is left to the next launch. The intent names `owner`, who is
/// signed in now, where this launch keeps its storage and, once something
/// was saved there, its plugin home; it is recorded beside app data, so
/// every copy using it sees it. A home with nothing saved yet is left out,
/// so a first save racing this sign-out is kept, never removed later. The
/// launch that finishes it removes a named home's credentials only if that
/// home is bound here then.
/// Its choices then go in the marker too, so an older Buzz opened next still
/// does the local cleanup. Two files can't commit together: a failure between
/// them leaves the intent alone, which only a newer Buzz sees.
async fn prepare<V, S, G>(
    paths: &Paths,
    choices: Choices,
    owner: impl FnOnce() -> Result<(Option<String>, G), String>,
    revoke: impl FnOnce() -> V,
    close: impl FnOnce(),
    shutdown: impl FnOnce() -> S,
) -> Result<(), Failure>
where
    V: Future<Output = Result<(), Failure>>,
    S: Future<Output = Result<(), String>>,
{
    if let Err(error) = paths.unlinked(choices) {
        eprintln!("buzz: sign out refused: {error}");
        return Err(refuse(LINKED));
    }
    let custodian = match paths.custodian() {
        Ok(custodian) => custodian,
        Err(error) => {
            eprintln!("buzz: sign out refused: {error}");
            return Err(refuse(NOT_PREPARED));
        }
    };
    // One sign-out at a time: its record is never replaced by another's.
    match custodian.pending() {
        Ok(None) => {}
        Ok(Some(_)) => return Err(refuse(PENDING_ELSEWHERE)),
        Err(error) => {
            eprintln!("buzz: sign out refused: {error}");
            return Err(refuse(NOT_PREPARED));
        }
    }
    // Nor is an older Buzz's marker replaced, even one this can't read.
    match fs::symlink_metadata(&paths.marker) {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Ok(_) => return Err(refuse(PENDING_ELSEWHERE)),
        Err(error) => {
            eprintln!("buzz: sign out refused: {error}");
            return Err(refuse(NOT_PREPARED));
        }
    }
    // Recorded whole, so any later launch can finish it: refused here if it couldn't.
    let cleanup = match paths.recording() {
        Ok(cleanup) => cleanup,
        Err(error) => {
            eprintln!("buzz: sign out refused: {error}");
            return Err(refuse(NOT_PREPARED));
        }
    };
    // Only a home checked to hold nothing is left out. A home bound elsewhere
    // keeps its credentials, which this launch can't use; one whose binding
    // can't be read, or is missing where something was saved, might be bound
    // here, so the next launch tries and reports what it can't remove. One
    // that can't be found is left out: its credentials are optional.
    let home = match &paths.home {
        Ok(home) => match home.binding() {
            Ok(None) => None,
            Ok(Some(_)) => Some(home.home().to_owned()),
            Err(error) => {
                eprintln!("buzz: saved plugin credentials may remain: {error}");
                Some(home.home().to_owned())
            }
        },
        Err(error) => {
            eprintln!("buzz: saved plugin credentials may remain: {error}");
            None
        }
    };
    // The owner stays signed in until this returns: `fence` holds off every
    // identity change, and a refusal drops it. An erase removes every
    // identity's credentials, so it needs no owner.
    let (owner, _fence) = match owner() {
        Ok((owner, fence)) => (owner, Some(fence)),
        Err(_) if choices.wipe => (None, None),
        Err(error) => {
            eprintln!("buzz: sign out refused: {error}");
            return Err(refuse(UNKNOWN_OWNER));
        }
    };
    let intent = secret_vault::Intent::new(
        choices.wipe,
        choices.remove_agents,
        owner,
        paths.identifier.clone(),
        home,
        cleanup,
    );
    // Last before the commit, so a refusal above keeps paired tools, and none
    // outlives the intent, even past a crash.
    revoke().await?;
    match custodian.commit(&intent) {
        Ok(true) => {}
        // Another copy committed first, after the check above.
        Ok(false) => return Err(refuse(PENDING_ELSEWHERE)),
        Err(error) => {
            eprintln!("buzz: could not record sign-out: {error}");
            // Withdrawn only once the intent is known absent. Otherwise it may be
            // recorded, so signing closes while `_fence` still holds identity off.
            return match custodian.pending() {
                Ok(None) => Err(refuse(NOT_PREPARED)),
                _ => {
                    close();
                    Err(fenced())
                }
            };
        }
    }
    // Committed: the key is removed at the next launch, so it signs or pairs nothing more.
    close();
    // The intent stays whatever happens here: a launch may already rely on it.
    if let Err(error) = publish_marker(&paths.marker, choices) {
        eprintln!("buzz: could not record sign-out for older builds: {error}");
        return Err(fenced());
    }
    shutdown().await.map_err(|error| {
        eprintln!("buzz: agents did not stop: {error}");
        fenced()
    })
}

/// Write `choices` where a Buzz from before saved plugin credentials looks
/// for a pending sign-out, never replacing a marker: through a private
/// temporary, synced with its folder, so it is there whole or absent.
fn publish_marker(marker: &Path, choices: Choices) -> std::io::Result<()> {
    use std::io::Write;
    let folder = marker.parent().ok_or(ErrorKind::NotFound)?;
    let mut staged = tempfile::Builder::new()
        .prefix(".sign-out-pending.")
        .tempfile_in(folder)?;
    staged.write_all(&serde_json::to_vec(&choices)?)?;
    staged.as_file().sync_all()?;
    staged
        .persist_noclobber(marker)
        .map_err(|error| error.error)?;
    // std can't sync a folder on Windows.
    if cfg!(unix) {
        File::open(folder)?.sync_all()?;
    }
    Ok(())
}

/// Admit, commit and shut down. A refusal before the marker withdraws; any
/// fenced failure, before or after it, closes signing and goes to `exit`, never
/// to the dialog.
#[allow(clippy::too_many_arguments)]
async fn attempt<V, S, E, G>(
    instance: &Instance,
    paths: &Paths,
    choices: Choices,
    owner: impl FnOnce() -> Result<(Option<String>, G), String>,
    revoke: impl FnOnce() -> V,
    close: impl Fn(),
    shutdown: impl FnOnce() -> S,
    exit: impl FnOnce() -> E,
) -> Result<(), Failure>
where
    V: Future<Output = Result<(), Failure>>,
    S: Future<Output = Result<(), String>>,
    E: Future<Output = Result<(), Failure>>,
{
    let result = match instance.begin(choices) {
        Ok(()) => prepare(paths, choices, owner, revoke, &close, shutdown)
            .await
            .map_err(|failure| {
                if failure.fenced {
                    failure
                } else {
                    instance.abort(choices, failure)
                }
            }),
        Err(failure) => Err(failure),
    };
    match result {
        Err(failure) if failure.fenced => {
            close();
            exit().await
        }
        other => other,
    }
}

/// Tear down as Quit does, however that goes, then explain and exit. Agent
/// processes stop when Buzz exits; a pending erase waits for any ownership lock at launch.
async fn exit_fenced<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<(), Failure> {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        crate::shut_down(&handle);
        exit_with(FENCED)
    }) {
        eprintln!("buzz: could not reach the main thread: {error}");
        exit_with(FENCED)
    }
    // The dialog waits while the main thread tears down and exits.
    std::future::pending().await
}

/// Why this build can't sign out, if it can't.
fn refusal(
    debug: bool,
    dev_viewer: bool,
    plugin_home: bool,
    wipe: bool,
    remove_agents: bool,
) -> Option<&'static str> {
    if dev_viewer {
        Some("Sign out is unavailable while the development broker supplies your identity")
    } else if remove_agents && !wipe {
        Some("Removing agents is part of erasing this device")
    } else if wipe && debug {
        // Debug builds have their own human key, but share agent keys with the
        // installed app, so only plain sign-out is safe.
        Some(DEV_WIPE)
    } else if wipe && plugin_home {
        Some("Erasing is unavailable while BUZZODZ_HOME moves plugin storage")
    } else {
        None
    }
}

/// Why this build can't sign out with these choices, from its build and environment.
fn current_refusal(wipe: bool, remove_agents: bool) -> Option<&'static str> {
    let set = |name| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    refusal(
        cfg!(debug_assertions),
        set("BUZZ_DEV_VIEWER"),
        set("BUZZODZ_HOME"),
        wipe,
        remove_agents,
    )
}

/// Why wipe is unavailable here, if it is, so the dialog can say so up front;
/// `sign_out` still enforces it.
#[tauri::command]
pub(crate) fn sign_out_wipe_refusal() -> Option<&'static str> {
    current_refusal(true, false)
}

/// Paired tools act as this human, whose key a plain sign-out keeps, so it
/// needs their revoke-all at least owed: once the marker is saved, the next
/// launch finishes it. Sign out and erase needs it done.
pub(crate) fn pairings_allow(
    cleared: &Result<(), crate::credential_service::Unrevoked>,
    wipe: bool,
) -> bool {
    match cleared {
        Ok(()) => true,
        Err(unrevoked) => !wipe && unrevoked.recorded,
    }
}

/// Records the choices and restarts; the next launch deletes.
#[tauri::command]
pub(crate) async fn sign_out<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    wipe: bool,
    remove_agents: bool,
) -> Result<(), Failure> {
    if let Some(message) = current_refusal(wipe, remove_agents) {
        return Err(refuse(message));
    }
    let paths = Paths::resolve(&app.config().identifier);
    let (Some(paths), Some(instance)) = (paths, app.try_state::<Instance>()) else {
        return Err(refuse(
            "Couldn't find this app's local storage; nothing was removed",
        ));
    };
    let choices = Choices {
        wipe,
        remove_agents,
    };
    // Agents run as plugin host processes, which stop when Buzz exits.
    let shutdown = || async { Ok(()) };
    let revoke = || async {
        match app.try_state::<crate::credential_service::CredentialService>() {
            Some(credentials) if !pairings_allow(&credentials.clear_pairings().await, wipe) => Err(
                refuse("Couldn't revoke paired command-line tools; nothing was signed out"),
            ),
            _ => Ok(()),
        }
    };
    let identity = app.state::<crate::identity::IdentityHost>().inner().clone();
    let pairing = app.state::<crate::pairing::Pairing>().inner().clone();
    let backup = app
        .state::<crate::nsec_backup::NsecBackupHost>()
        .inner()
        .clone();
    // Close the signer and any pairing that already holds a copy of the key.
    let close = || {
        backup.close();
        app.state::<crate::federated_identity::FederatedIdentity>()
            .close();
        identity.close();
        pairing.close();
    };
    // Captured natively before signing closes, never from the caller.
    let owner = || {
        identity
            .prepare_sign_out()
            .map(|fence| (fence.owner().clone(), fence))
    };
    attempt(
        &instance,
        &paths,
        choices,
        owner,
        revoke,
        close,
        shutdown,
        || exit_fenced(app.clone()),
    )
    .await?;
    crate::relaunch::request(&app);
    Ok(())
}

#[cfg(test)]
mod tests;
