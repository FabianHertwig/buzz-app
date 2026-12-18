//! Files a plugin that declares `host.files` reads, and directories it
//! resolves, with the user's own access, the same on every platform: no
//! program such as `base64` or `pwd` has to be on the computer for it.
use crate::host_process::{expand_home, under_home};
use crate::{with_manager, PluginManager};
use std::io::Read as _;
use std::path::{Path, PathBuf};

#[cfg(unix)]
mod managed_unix;
#[cfg(windows)]
mod managed_windows;
pub(crate) mod sources;
pub(crate) mod transcripts;
pub(crate) mod writes;

/// The largest file a plugin reads: the community's upload limit.
const MAX_READ_BYTES: u64 = 50 * 1024 * 1024;
/// How long a read may take, as on a stalled network share, before its caller
/// is answered; the blocked read itself cannot be stopped.
const READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);
/// Reads, and directory resolutions, under way at once, including ones stuck
/// past their timeout, so they cannot take every blocking thread the app has.
/// Each has its own places, so reads stuck on one share cannot keep Goose from
/// resolving the home it starts in.
static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
static DIRECTORIES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

async fn granted(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
) -> Result<(), String> {
    let granted = with_manager(manager, move |manager| {
        Ok(manager.host_grants(&id, &revision)?.files)
    })
    .await?;
    if granted {
        Ok(())
    } else {
        Err("Files are not declared".into())
    }
}

/// Runs `work` on a blocking thread, holding one of `places` until it ends.
async fn bounded<T: Send + 'static>(
    places: &'static tokio::sync::Semaphore,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let place = places
        .try_acquire()
        .map_err(|_| "Too many file operations are under way; try again soon".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _place = place;
        work()
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Lists a folder with directory resolution's limit on blocking work, and
/// answers its caller with `late` after the read timeout.
pub(crate) async fn bounded_listing<T: Send + 'static>(
    late: &'static str,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::time::timeout(READ_TIMEOUT, bounded(&DIRECTORIES, work))
        .await
        .map_err(|_| late.to_string())?
}

/// The most names a listing returns, so a huge folder can't flood the page.
const MAX_LISTED: usize = 10_000;

/// Runs `work` as `bounded` does with the reads' places, answering its caller
/// that `what` took too long after the read timeout.
async fn timed<T: Send + 'static>(
    what: String,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::time::timeout(READ_TIMEOUT, bounded(&READS, work))
        .await
        .map_err(|_| format!("{what} took too long"))?
}

/// `path`, absolute or `~/…` (`~\…` too on Windows), or else relative to
/// `cwd`, which is one of those.
fn locate(path: &str, cwd: Option<&str>) -> Result<PathBuf, String> {
    if path.is_empty() || path.contains('\0') {
        return Err(format!("Cannot read {path}"));
    }
    if path == "~" || under_home(path).is_some() || Path::new(path).is_absolute() {
        return expand_home(path);
    }
    let cwd = cwd.ok_or_else(|| format!("Cannot read {path} without a directory"))?;
    let cwd = expand_home(cwd).map_err(|_| format!("Cannot read {path} from {cwd}"))?;
    Ok(cwd.join(path))
}

/// The bytes of the file at `path`, at most 50 MB.
fn read(path: &str, cwd: Option<&str>) -> Result<Vec<u8>, String> {
    let full = locate(path, cwd)?;
    let failed = |error: std::io::Error| match error.kind() {
        // Callers tell a missing file from a failed read by this wording.
        std::io::ErrorKind::NotFound => format!("{path}: No such file"),
        _ => format!("Could not read {path}: {error}"),
    };
    // Windows refuses to open a folder at all, with "Access is denied".
    if full.is_dir() {
        return Err(format!("{path} is not a file"));
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    // Opening a FIFO without a writer would block until one came; without
    // waiting, it opens and then fails the check below. A file reads alike.
    // Windows counts pipes and devices as files; the timeout bounds those.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NONBLOCK);
    let file = options.open(&full).map_err(failed)?;
    let metadata = file.metadata().map_err(failed)?;
    if !metadata.is_file() {
        return Err(format!("{path} is not a file"));
    }
    let too_large = || format!("{path} is larger than 50 MB");
    if metadata.len() > MAX_READ_BYTES {
        return Err(too_large());
    }
    let mut data = Vec::new();
    // One more byte than allowed tells a file that grew past it.
    file.take(MAX_READ_BYTES + 1)
        .read_to_end(&mut data)
        .map_err(failed)?;
    if data.len() as u64 > MAX_READ_BYTES {
        return Err(too_large());
    }
    Ok(data)
}

/// `path`, absolute or `~/…`, as an absolute directory without symbolic
/// links, created if missing unless `create` is false.
fn directory(path: &str, create: bool) -> Result<String, String> {
    let full = expand_home(path)?;
    if create {
        std::fs::create_dir_all(&full)
            .map_err(|error| format!("Could not create {path}: {error}"))?;
    }
    // `dunce` keeps Windows paths in their ordinary `C:\…` form, which agents
    // and the programs they run expect, rather than `\\?\C:\…`.
    let resolved = dunce::canonicalize(&full).map_err(|_| format!("Could not find {path}"))?;
    if !Path::new(&resolved).is_dir() {
        return Err(format!("{path} is not a directory"));
    }
    resolved
        .into_os_string()
        .into_string()
        .map_err(|_| format!("{path} is not a UTF-8 path"))
}

/// A canonical directory or confirmed absence. A dangling link and an
/// unreadable or replaced ancestor are errors, even if canonicalize reports
/// NotFound for the full path.
fn probe_directory(path: &str) -> Result<Option<String>, String> {
    let unavailable = || "Could not verify the directory".to_string();
    let full = expand_home(path).map_err(|_| unavailable())?;
    if path.contains('\0')
        || full
            .components()
            .any(|part| part == std::path::Component::ParentDir)
    {
        return Err(unavailable());
    }
    let resolved = match dunce::canonicalize(&full) {
        Ok(resolved) => resolved,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && confirmed_missing(&full) => {
            return Ok(None);
        }
        Err(_) => return Err(unavailable()),
    };
    if !std::fs::metadata(resolved.join(".")).is_ok_and(|entry| entry.is_dir()) {
        return Err(unavailable());
    }
    resolved
        .into_os_string()
        .into_string()
        .map(Some)
        .map_err(|_| unavailable())
}

fn confirmed_missing(full: &Path) -> bool {
    for ancestor in full.ancestors() {
        match std::fs::symlink_metadata(ancestor) {
            Ok(entry) => {
                return ancestor != full
                    && entry.is_dir()
                    && dunce::canonicalize(ancestor).is_ok_and(|found| found == ancestor);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return false,
        }
    }
    false
}

/// Reads a file for a plugin that declares `host.files`. `path` is absolute,
/// `~/…`, or relative to `cwd`, which is absolute or `~/…`.
#[tauri::command]
pub(crate) async fn plugin_host_read_file(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
    cwd: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    // Reserve before any await; a delete racing an admitted attachment read refuses.
    let lease = FileReadLease::new()?;
    granted(manager, id, revision).await?;
    let late = format!("Reading {path} took too long");
    tokio::time::timeout(
        READ_TIMEOUT,
        bounded(&READS, move || {
            let _lease = lease;
            read(&path, cwd.as_deref())
        }),
    )
    .await
    .map_err(|_| late)?
    .map(tauri::ipc::Response::new)
}

/// Resolves a directory for a plugin that declares `host.files`, creating it
/// if missing, as a process's `cwd` is, unless `create` is false.
#[tauri::command]
pub(crate) async fn plugin_host_resolve_directory(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
    create: Option<bool>,
    probe: Option<bool>,
) -> Result<Option<String>, String> {
    granted(manager, id, revision).await?;
    if probe == Some(true) {
        return bounded_listing("Checking the directory took too long", move || {
            probe_directory(&path)
        })
        .await;
    }
    bounded(&DIRECTORIES, move || {
        directory(&path, create.unwrap_or(true)).map(Some)
    })
    .await
}

/// Lists the repositories folder for a plugin that declares `host.files`,
/// checking that grant before touching the filesystem. The app's renderer
/// supplies the folder its community and account configured; the plugin never
/// chooses `path`.
#[tauri::command]
pub(crate) async fn plugin_host_repository_folders<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
) -> Result<Vec<crate::repositories_folder::RepositoryFolder>, String> {
    use tauri::Manager as _;
    granted(manager, id, revision).await?;
    let home = app.path().home_dir().ok();
    bounded_listing(crate::repositories_folder::LATE, move || {
        crate::repositories_folder::folders(&path, home.as_deref())
    })
    .await
}

// One admitted byte operation; waiting never clones a raw save body. Tokio's
// semaphore preserves FIFO order. At most 16 callers can wait, within their own deadline.
pub(crate) static BYTE_WORK: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
pub(crate) static BYTE_WAITERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
pub(crate) async fn byte_admission(
    deadline: tokio::time::Instant,
) -> Result<tokio::sync::SemaphorePermit<'static>, String> {
    if tokio::time::Instant::now() >= deadline {
        return Err("Byte operation timed out in admission".into());
    }
    let _waiting = BYTE_WAITERS
        .try_acquire()
        .map_err(|_| "Byte operation queue is full")?;
    let permit = tokio::time::timeout_at(deadline, BYTE_WORK.acquire())
        .await
        .map_err(|_| "Byte operation timed out in admission")?
        .map_err(|_| "Byte admission unavailable")?;
    if tokio::time::Instant::now() >= deadline {
        return Err("Byte operation timed out in admission".into());
    }
    Ok(permit)
}

// App-wide, conservative deletion exclusion: any plugin's host.readFile call or
// process named read/read-protected blocks every plugin's managed deletion.
// Leases outlive async waiters until the actual blocking/process work completes.
static FILE_READS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
const READ_EXCLUSIVE: usize = usize::MAX;
pub(crate) struct FileReadLease(());
impl FileReadLease {
    pub(crate) fn new() -> Result<Self, String> {
        FILE_READS
            .try_update(
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
                |reads| (reads < READ_EXCLUSIVE - 1).then(|| reads + 1),
            )
            .map_err(|reads| {
                if reads == READ_EXCLUSIVE {
                    "File reads are busy; try again later"
                } else {
                    "Too many file reads"
                }
            })?;
        Ok(Self(()))
    }
}
impl Drop for FileReadLease {
    fn drop(&mut self) {
        FILE_READS.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}
// A single nonblocking transition excludes new readers only when no real work
// holds a lease. Pinned rustc E0277 confirms std::sync::RwLockReadGuard is !Send;
// these leases must move into actual blocking-read/process-monitor work and outlive
// timed-out waiters. No mutex in async admission.
struct FileReadExclusion(());
impl FileReadExclusion {
    fn new() -> Result<Self, String> {
        FILE_READS
            .compare_exchange(
                0,
                READ_EXCLUSIVE,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            )
            .map_err(|_| "Managed file is in use by a file read")?;
        Ok(Self(()))
    }
}
impl Drop for FileReadExclusion {
    fn drop(&mut self) {
        FILE_READS.store(0, std::sync::atomic::Ordering::SeqCst);
    }
}
const MAX_SAVE_BYTES: usize = 16 * 1024 * 1024;
/// A retrieved file's ceiling; plain saves and cleanup receipts keep `MAX_SAVE_BYTES`.
pub(crate) const MAX_RETRIEVED_BYTES: usize = 50 * 1024 * 1024;
const ROOT_BYTES: u64 = 64 * 1024 * 1024;
const ROOT_FILES: usize = 16;
const SAVE_WINDOW: std::time::Duration = std::time::Duration::from_secs(30);
const RETENTION_MS: u64 = 86_430_000; // 24 hours plus the save window.
const LOCK_NAME: &str = ".ownership";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedBytes {
    path: String,
    size: usize,
    sha256: String,
    expires_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    release_after_send: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<sources::SourceReceipt>,
}

fn managed_granted(
    manager: &buzzodz_plugins::Manager,
    id: &str,
    revision: &str,
) -> Result<(), String> {
    save_granted(manager, id, revision, None)
}

/// One grant read covers the managed grant and, for a retrieval, its reach.
fn save_granted(
    manager: &buzzodz_plugins::Manager,
    id: &str,
    revision: &str,
    retrieval: Option<&Retrieval<'_>>,
) -> Result<(), String> {
    let grants = manager.host_grants(id, revision)?;
    if !grants.managed_files {
        return Err("Managed files are not declared".into());
    }
    if retrieval.is_some_and(|retrieval| !(retrieval.reach)(&grants)) {
        return Err("Host request origin is not declared".into());
    }
    Ok(())
}

pub(crate) fn managed_root<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<PathBuf, String> {
    use tauri::Manager as _;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("plugin-artifacts"))
}

fn save_header(
    request: &tauri::ipc::Request<'_>,
    name: &str,
    max: usize,
) -> Result<String, String> {
    let value = request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty() && s.len() <= max)
        .ok_or("Invalid managed save metadata")?;
    Ok(value.to_owned())
}

#[tauri::command]
pub(crate) async fn plugin_host_save_bytes<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    manager: tauri::State<'_, PluginManager>,
    request: tauri::ipc::Request<'_>,
) -> Result<SavedBytes, String> {
    use tauri::Manager as _;
    let deadline = std::time::Instant::now() + SAVE_WINDOW;
    let app = webview.app_handle().clone();
    let tauri::ipc::InvokeBody::Raw(body) = request.body() else {
        return Err("Managed save body must be raw bytes; outcome may be unknown".into());
    };
    let id = save_header(&request, "x-buzz-plugin-id", 256)?;
    let revision = save_header(&request, "x-buzz-plugin-revision", 128)?;
    let hash = save_header(&request, "x-buzz-sha256", 64)?;
    let release = match request.headers().get("x-buzz-release-after-send") {
        None => false,
        Some(value) if value.as_bytes() == b"1" => true,
        _ => return Err("Invalid managed save release flag".into()),
    };
    let recipient = match (
        request.headers().get("x-buzz-recipient-pubkey"),
        request.headers().get("x-buzz-recipient-relay"),
    ) {
        (None, None) => None,
        (Some(_), Some(_)) if !release => Some(sources::RecipientInput::new(
            save_header(&request, "x-buzz-recipient-pubkey", 64)?,
            save_header(&request, "x-buzz-recipient-relay", 512)?,
        )?),
        _ => return Err("Invalid managed save recipient".into()),
    };
    validate_save(body, &hash)?;
    let registry = app.state::<ManagedFiles>().inner().clone();
    // Captured on entry, before admission: see `sources::Sources`.
    let requested = match recipient {
        Some(recipient) => {
            let calls = app.state::<crate::host_request::HostCalls>();
            let page = calls.context(webview.label())?.page;
            Some(sources::requested(&registry.1, page, recipient)?)
        }
        None => None,
    };
    let identity = release.then(|| app.state::<crate::identity::IdentityHost>().inner().clone());
    let root = managed_root(&app)?;
    // The outer future owns this guard before its first await. Renderer disposal
    // is not a native cancellation signal; timeout/drop here is.
    let eligibility = SaveEligibility::default();
    let operation = async {
        let owner = match identity.as_ref() {
            Some(identity) => Some(identity.viewer().await?),
            None => None,
        };
        #[cfg(test)]
        if let Some(entered) = registry.2.lock().unwrap().captured.take() {
            let _ = entered.send(());
        }
        let place = byte_admission(tokio::time::Instant::from_std(deadline)).await?;
        let manager = manager.0.clone()?;
        let (place, issue) = match requested {
            Some(requested) => {
                let (place, issue) = sources::observe(
                    &app,
                    place,
                    requested,
                    manager.clone(),
                    id.clone(),
                    revision.clone(),
                )
                .await?;
                (place, Some(issue))
            }
            None => (place, None),
        };
        let bytes = body.clone();
        let flag = eligibility.flag();
        let fence = app.clone();
        let consent = identity.zip(owner).map(|(identity, owner)| SaveConsent {
            identity,
            owner,
            registry: registry.clone(),
            eligibility: eligibility.0.clone(),
        });
        managed_writer(place, move || {
            let finish = issue.as_ref().map(|issue| {
                move |created: &sources::Created<'_>| {
                    let calls = fence.state::<crate::host_request::HostCalls>();
                    issue.finish(created, &calls, deadline, &flag).map(Some)
                }
            });
            save_managed(ManagedSave {
                root: &root,
                bytes: &bytes,
                hash: &hash,
                deadline,
                manager: &manager,
                id: &id,
                revision: &revision,
                registry: Some(&registry),
                consent: consent.as_ref(),
                retrieval: None,
                issues_source: issue.is_some(),
                finish: finish.as_ref().map(|finish| finish as &Finish<'_>),
            })
        })
        .await
        .map_err(|e| e.to_string())?
    };
    tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), operation)
        .await
        .map_err(|_| "Managed save timed out; outcome unknown")?
}

/// Saves a retrieved body as a plain managed file, on a writer that keeps
/// `place` until the save and any cleanup actually end. `reach` rechecks the
/// retrieval's grant with each grant read; `finish` is its last refusal point,
/// which issues a source only when `issues_source` says so.
#[allow(clippy::too_many_arguments)]
pub(crate) fn save_retrieved<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    place: tokio::sync::SemaphorePermit<'static>,
    manager: buzzodz_plugins::Manager,
    id: String,
    revision: String,
    bytes: Vec<u8>,
    deadline: std::time::Instant,
    reach: impl Fn(&buzzodz_plugins::HostGrants) -> bool + Send + Sync + 'static,
    issues_source: bool,
    finish: impl Fn(&sources::Created<'_>) -> Result<Option<sources::SourceReceipt>, String>
        + Send
        + Sync
        + 'static,
) -> Result<tauri::async_runtime::JoinHandle<Result<SavedBytes, String>>, String> {
    use sha2::{Digest as _, Sha256};
    use tauri::Manager as _;
    let root = managed_root(app)?;
    let registry = app.state::<ManagedFiles>().inner().clone();
    Ok(managed_writer(place, move || {
        let hash = hex::encode(Sha256::digest(&bytes));
        save_managed(ManagedSave {
            root: &root,
            bytes: &bytes,
            hash: &hash,
            deadline,
            manager: &manager,
            id: &id,
            revision: &revision,
            registry: Some(&registry),
            consent: None,
            retrieval: Some(&Retrieval {
                max_bytes: MAX_RETRIEVED_BYTES,
                reach: &reach,
            }),
            issues_source,
            finish: Some(&finish),
        })
    }))
}

/// What a retrieved file adds to a plain save.
struct Retrieval<'a> {
    max_bytes: usize,
    reach: &'a (dyn Fn(&buzzodz_plugins::HostGrants) -> bool + Sync),
}

/// A save's last refusal point, given what it created; it may add a source.
type Finish<'a> =
    dyn Fn(&sources::Created<'_>) -> Result<Option<sources::SourceReceipt>, String> + Sync + 'a;

// Command-owned cancellation races atomically with the short identity/map commit.
// Neither a lost reply nor JS-local retirement is evidence this guard was dropped.
#[derive(Default)]
pub(crate) struct SaveEligibility(std::sync::Arc<std::sync::atomic::AtomicU8>);
impl SaveEligibility {
    pub(crate) fn flag(&self) -> std::sync::Arc<std::sync::atomic::AtomicU8> {
        self.0.clone()
    }
}
/// Commits once, unless the owning command already ended.
pub(crate) fn commit_eligible(flag: &std::sync::atomic::AtomicU8) -> Result<(), String> {
    flag.compare_exchange(
        0,
        1,
        std::sync::atomic::Ordering::SeqCst,
        std::sync::atomic::Ordering::SeqCst,
    )
    .map(|_| ())
    .map_err(|_| "Managed save cancelled".into())
}
impl Drop for SaveEligibility {
    fn drop(&mut self) {
        let _ = self.0.compare_exchange(
            0,
            2,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        );
    }
}
struct SaveConsent {
    identity: crate::identity::IdentityHost,
    owner: String,
    registry: ManagedFiles,
    eligibility: std::sync::Arc<std::sync::atomic::AtomicU8>,
}

// One actual app owns one root and at most ROOT_FILES compact process-local records.
// Never adopt a filename after restart. No bytes, sidecars, timers or public release command.
#[derive(Clone, Default)]
pub(crate) struct ManagedFiles(
    std::sync::Arc<std::sync::Mutex<std::collections::HashMap<PathBuf, Consent>>>,
    pub(crate) std::sync::Arc<sources::Sources>,
    #[cfg(test)] std::sync::Arc<std::sync::Mutex<ManagedGates>>,
);
#[cfg(test)]
#[derive(Default)]
struct ManagedGates {
    released: Option<tokio::sync::oneshot::Sender<()>>,
    captured: Option<tokio::sync::oneshot::Sender<()>>,
    save: Option<(
        tokio::sync::oneshot::Sender<()>,
        std::sync::mpsc::Receiver<()>,
    )>,
    hash: Option<(
        tokio::sync::oneshot::Sender<()>,
        std::sync::mpsc::Receiver<()>,
    )>,
    /// Holds the next source issuance after its blocking checks, before its
    /// final root check and fences.
    source: Option<(
        tokio::sync::oneshot::Sender<()>,
        std::sync::mpsc::Receiver<()>,
    )>,
}
#[cfg(test)]
impl ManagedFiles {
    /// Holds the next managed save after its checks, before it commits.
    pub(crate) fn hold_save(
        &self,
        entered: tokio::sync::oneshot::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
    ) {
        self.2.lock().unwrap().save = Some((entered, release));
    }
}
#[cfg(test)]
fn gated_work(
    gate: Option<(
        tokio::sync::oneshot::Sender<()>,
        std::sync::mpsc::Receiver<()>,
    )>,
) {
    if let Some((entered, release)) = gate {
        let _ = entered.send(());
        release
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("managed work barrier watchdog");
    }
}
#[derive(Clone)]
struct Consent {
    root: PathBuf,
    saver: String,
    owner: String,
    hash: String,
    size: u64,
    identity: Option<sources::FileId>,
}
#[cfg_attr(windows, allow(dead_code))]
fn file_identity(metadata: &std::fs::Metadata) -> Option<sources::FileId> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        Some((metadata.dev(), u128::from(metadata.ino())))
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        None
    }
}
/// The identity of an open handle; on Windows, its volume and 128-bit file ID.
fn handle_identity(file: &std::fs::File) -> Option<sources::FileId> {
    #[cfg(windows)]
    {
        managed_windows::object(file)
            .ok()
            .map(|object| (object.volume, object.id))
    }
    #[cfg(not(windows))]
    {
        file_identity(&file.metadata().ok()?)
    }
}
impl ManagedFiles {
    // Only called inside admitted work with the root lock held. No map -> root/identity order.
    fn removed(&self, path: &Path) {
        if let Ok(mut records) = self.0.try_lock() {
            records.remove(path);
        }
    }
    fn prune(&self, root: &Path) -> Result<(), String> {
        let stale: Vec<_> = {
            let records = self.0.try_lock().map_err(|_| "Managed consent is busy")?;
            records
                .keys()
                .filter(|path| path.parent() == Some(root))
                .cloned()
                .collect()
        };
        // Filesystem I/O never holds the map mutex.
        for path in stale {
            if std::fs::symlink_metadata(&path)
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            {
                self.removed(&path);
            }
        }
        Ok(())
    }
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ManagedAttachment {
    path: String,
    sha256: String,
    size: u64,
    url: String,
}
/// Whether one `imeta` tag of `tags` carries the whole upload receipt.
pub(crate) fn attached(tags: &[serde_json::Value], url: &str, sha256: &str, size: u64) -> bool {
    let fields = [
        format!("url {url}"),
        format!("x {sha256}"),
        format!("size {size}"),
    ];
    tags.iter()
        .filter_map(serde_json::Value::as_array)
        .any(|tag| {
            tag.first().and_then(serde_json::Value::as_str) == Some("imeta")
                && fields
                    .iter()
                    .all(|field| tag.iter().any(|value| value.as_str() == Some(field)))
        })
}

fn confirmed_candidates(
    signed: &serde_json::Value,
    hints: Option<serde_json::Value>,
) -> Vec<ManagedAttachment> {
    if signed.get("kind").and_then(serde_json::Value::as_u64) != Some(9) {
        return vec![];
    }
    let Some(serde_json::Value::Array(hints)) = hints else {
        return vec![];
    };
    if hints.len() > ROOT_FILES {
        return vec![];
    }
    let Some(tags) = signed.get("tags").and_then(serde_json::Value::as_array) else {
        return vec![];
    };
    let mut candidates: Vec<Option<ManagedAttachment>> = vec![];
    let mut paths = std::collections::HashMap::new();
    for hint in hints {
        let Ok(candidate) = serde_json::from_value::<ManagedAttachment>(hint) else {
            return vec![];
        };
        if candidate.path.is_empty()
            || candidate.path.len() > 4096
            || candidate.path.contains('\0')
            || candidate.url.is_empty()
            || candidate.url.len() > 8192
            || candidate.size == 0
            || candidate.size > MAX_SAVE_BYTES as u64
            || validate_save(&[1], &candidate.sha256).is_err()
        {
            return vec![];
        }
        let matches = attached(tags, &candidate.url, &candidate.sha256, candidate.size);
        if let Some(&index) = paths.get(&candidate.path) {
            let previous: &mut Option<ManagedAttachment> = &mut candidates[index];
            if !matches
                || previous.as_ref().is_none_or(|previous| {
                    previous.sha256 != candidate.sha256 || previous.size != candidate.size
                })
            {
                *previous = None;
            }
        } else {
            paths.insert(candidate.path.clone(), candidates.len());
            candidates.push(matches.then_some(candidate));
        }
    }
    candidates.into_iter().flatten().collect()
}

/// Called only after the full evidence-wrapped exact-ID post has succeeded.
/// Invalid hints and every cleanup failure preserve that original send success.
pub(crate) fn release_after_send(
    registry: ManagedFiles,
    root: PathBuf,
    owner: String,
    signed: serde_json::Value,
    hints: Option<serde_json::Value>,
) -> impl std::future::Future<Output = ()> + Send + 'static {
    // Capture before detaching: scheduling never grants a fresh 30-second budget.
    let deadline = tokio::time::Instant::now() + SAVE_WINDOW;
    async move {
        let candidates = confirmed_candidates(&signed, hints);
        if candidates.is_empty() {
            return;
        }
        let budget = SaveEligibility::default();
        let active = budget.0.clone();
        #[cfg(test)]
        let completion = registry.clone();
        let _ = delete_with_admission(deadline, move || {
            release_batch(
                &registry,
                &root,
                &owner,
                &candidates,
                deadline.into_std(),
                &active,
            )
        })
        .await;
        #[cfg(test)]
        {
            let released = completion.2.lock().unwrap().released.take();
            if let Some(released) = released {
                let _ = released.send(());
            }
        }
    }
}

fn release_batch(
    registry: &ManagedFiles,
    root: &Path,
    owner: &str,
    candidates: &[ManagedAttachment],
    deadline: std::time::Instant,
    active: &std::sync::atomic::AtomicU8,
) -> Result<(), String> {
    let lock = managed_lock(root)?;
    let _reads = FileReadExclusion::new()?;
    for candidate in candidates {
        if std::time::Instant::now() >= deadline
            || active.load(std::sync::atomic::Ordering::SeqCst) != 0
        {
            break;
        }
        // One refusal never authorizes another path or prevents later safe candidates.
        let _ = (|| -> Result<(), String> {
            let path = Path::new(&candidate.path);
            if path.parent() != Some(root)
                || path
                    .file_name()
                    .is_none_or(|name| root.join(name).as_os_str() != path.as_os_str())
            {
                return Err("Invalid managed attachment path".into());
            }
            let record = registry
                .0
                .try_lock()
                .map_err(|_| "Managed consent is busy")?
                .get(path)
                .cloned();
            let Some(record) = record else {
                return Ok(());
            };
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("Invalid managed attachment name")?;
            if record.root != root
                || record.owner != owner
                || record.hash != candidate.sha256
                || record.size != candidate.size
                || artifact_expiry(name).is_none()
                || !name.ends_with(&format!("-{}", managed_owner(&record.saver)))
            {
                return Err("Managed attachment consent mismatch".into());
            }
            let identity = record.identity.ok_or("Managed attachment changed")?;
            let exact = Exact {
                id: identity,
                size: record.size,
                hash: &record.hash,
                private: false,
            };
            // Already-dispatched work: timeout may have answered the sender,
            // but the writer retains all admission until actual completion.
            remove_exact(&lock.root, name, &exact, deadline, || {
                #[cfg(test)]
                {
                    let gate = registry.2.lock().unwrap().hash.take();
                    gated_work(gate);
                }
            })?;
            registry.removed(path);
            Ok(())
        })();
    }
    Ok(())
}

/// The writer owns admission until actual completion, not merely until await ends.
fn managed_writer<T: Send + 'static>(
    place: tokio::sync::SemaphorePermit<'static>,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> tauri::async_runtime::JoinHandle<Result<T, String>> {
    tauri::async_runtime::spawn_blocking(move || {
        let _place = place;
        work()
    })
}

fn validate_save(bytes: &[u8], hash: &str) -> Result<(), String> {
    validate_save_within(bytes, hash, MAX_SAVE_BYTES)
}

fn validate_save_within(bytes: &[u8], hash: &str, max_bytes: usize) -> Result<(), String> {
    if bytes.is_empty()
        || bytes.len() > max_bytes
        || hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("Invalid managed save bytes or SHA256".into());
    }
    Ok(())
}

fn wall_ms() -> Result<u64, String> {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    u64::try_from(ms).map_err(|_| "Invalid managed file clock".into())
}

/// An open managed object's own metadata, refused unless it is a plain
/// directory or single-link file private to this user.
#[cfg(unix)]
fn private_handle(file: &std::fs::File, directory: bool) -> Result<std::fs::Metadata, String> {
    use std::os::unix::fs::MetadataExt as _;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    let kind = if directory {
        metadata.is_dir()
    } else {
        metadata.is_file()
    };
    if !kind {
        return Err("Managed storage must not contain links or unexpected file kinds".into());
    }
    if metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
        || (!directory && metadata.nlink() != 1)
    {
        return Err("Managed storage is not private to this user".into());
    }
    Ok(metadata)
}

// Explicit unlock matters when a concurrent fork temporarily inherits an open
// file description: close alone would leave flock held until that child execs.
struct ManagedLock {
    lock: std::fs::File,
    /// The verified root whose entry `lock` is: every child operation is
    /// relative to it, never to the path looked up again. Windows holds it
    /// without delete sharing, so it can't be renamed or removed; on Unix it
    /// can be, which [`held_current`] detects.
    root: std::fs::File,
}
impl std::ops::Deref for ManagedLock {
    type Target = std::fs::File;
    fn deref(&self) -> &Self::Target {
        &self.lock
    }
}
impl Drop for ManagedLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.lock);
    }
}

/// One verified fixed lock covers accounting through final eligibility/cleanup.
#[cfg(unix)]
fn managed_lock(root: &Path) -> Result<ManagedLock, String> {
    use std::os::unix::fs::DirBuilderExt as _;
    match std::fs::DirBuilder::new().mode(0o700).create(root) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.to_string()),
    }
    ownership_lock(root, true)
}

/// [`managed_lock`] for a root that must already exist, as for a source
/// read, which checks the root's privacy.
fn existing_lock(root: &Path) -> Result<ManagedLock, String> {
    #[cfg(unix)]
    let lock = ownership_lock(root, false);
    #[cfg(windows)]
    let lock = ownership_lock(root, false, true);
    lock
}

/// [`managed_lock`] for a save that issues a source, which checks the
/// root's privacy: on Windows its handle may read the root's access list.
fn source_lock(root: &Path) -> Result<ManagedLock, String> {
    #[cfg(unix)]
    let lock = managed_lock(root);
    #[cfg(windows)]
    let lock = ownership_lock(root, true, true);
    lock
}

#[cfg(unix)]
fn ownership_lock(root: &Path, create: bool) -> Result<ManagedLock, String> {
    let dir = managed_unix::open_dir(root).map_err(|e| e.to_string())?;
    private_handle(&dir, true)?;
    if dunce::canonicalize(root).map_err(|e| e.to_string())? != root {
        return Err("Managed storage path contains a link or alias".into());
    }
    use cap_std::fs::OpenOptionsExt as _;
    let options = || {
        let mut options = cap_std::fs::OpenOptions::new();
        options
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK);
        options
    };
    let lock = match create
        .then(|| managed_unix::open_at(&dir, LOCK_NAME, options().create_new(true).mode(0o600)))
    {
        Some(Ok(file)) => file,
        Some(Err(e)) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e.to_string()),
        _ => managed_unix::open_at(&dir, LOCK_NAME, &mut options()).map_err(|e| e.to_string())?,
    };
    if private_handle(&lock, false)?.len() != 0 {
        return Err("Invalid managed storage ownership file".into());
    }
    fs2::FileExt::try_lock_exclusive(&lock).map_err(|_| "Managed storage is busy")?;
    let lock = ManagedLock { lock, root: dir };
    held_current(&lock.root, root)?;
    Ok(lock)
}

/// Whether `root` still names the held directory `held`. What that
/// directory holds counts as the root's, and a path under the root is handed
/// out, only while it does.
fn held_current(held: &std::fs::File, root: &Path) -> Result<(), String> {
    #[cfg(windows)]
    let current = managed_windows::current(held, root);
    #[cfg(unix)]
    let current = managed_unix::open_dir(root)
        .ok()
        .and_then(|dir| handle_identity(&dir))
        .is_some_and(|id| Some(id) == handle_identity(held))
        && dunce::canonicalize(root).is_ok_and(|canonical| canonical == root);
    if !current {
        return Err("Managed storage changed while it was in use".into());
    }
    Ok(())
}

/// Windows: open the root relative to its verified parent, creating a new one
/// exclusively with the private access list already in place; an existing
/// root keeps its own list. Ordinary storage needs safe mechanics only;
/// source privacy is checked separately.
#[cfg(windows)]
fn managed_lock(root: &Path) -> Result<ManagedLock, String> {
    ownership_lock(root, true, false)
}

#[cfg(windows)]
fn ownership_lock(root: &Path, create: bool, inspect: bool) -> Result<ManagedLock, String> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    let (Some(parent), Some(name)) = (root.parent(), root.file_name().and_then(|n| n.to_str()))
    else {
        return Err("Invalid managed storage path".into());
    };
    let parent = managed_windows::boundary(parent)?;
    let descriptor = create
        .then(crate::private_folder::windows::PrivateDescriptor::new)
        .transpose()?;
    let (dir, _) =
        managed_windows::root(&parent, name, descriptor.as_ref().map(|d| d.get()), inspect)?;
    if !managed_windows::current(&dir, root) {
        return Err("Managed storage path contains a link or alias".into());
    }
    let (access, share) = (
        FILE_GENERIC_READ | FILE_GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
    );
    let lock = match create.then(|| managed_windows::create_file(&dir, LOCK_NAME, access, share)) {
        Some(Ok(file)) => file,
        Some(Err(e)) if e.kind() != std::io::ErrorKind::AlreadyExists => {
            return Err(format!("Managed storage lock create failed: {e}"))
        }
        _ => managed_windows::open_file(&dir, LOCK_NAME, access, share)
            .map_err(|e| format!("Managed storage lock open failed: {e}"))?,
    };
    let object = managed_windows::object(&lock).map_err(|e| e.to_string())?;
    if object.directory() || object.links != 1 || object.size != 0 {
        return Err("Invalid managed storage ownership file".into());
    }
    fs2::FileExt::try_lock_exclusive(&lock).map_err(|_| "Managed storage is busy")?;
    Ok(ManagedLock { lock, root: dir })
}

/// Windows: sharing that leaves every other opener alone.
#[cfg(windows)]
const ALL_SHARE: u32 = windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ
    | windows_sys::Win32::Storage::FileSystem::FILE_SHARE_WRITE
    | windows_sys::Win32::Storage::FileSystem::FILE_SHARE_DELETE;

/// Windows: an existing managed child, opened relative to the held root.
#[cfg(windows)]
fn windows_child(
    root: &std::fs::File,
    name: &str,
    access: u32,
    share: u32,
) -> Result<std::fs::File, String> {
    let file = managed_windows::open_file(root, name, access, share).map_err(|e| e.to_string())?;
    let object = managed_windows::object(&file).map_err(|e| e.to_string())?;
    if object.directory() || object.links != 1 {
        return Err("Managed storage must not contain links or unexpected file kinds".into());
    }
    Ok(file)
}

/// Explicitly deletes the held root's child `name` once `granted` still
/// holds, returning the identity it removed. Neither platform opens the
/// payload: Windows disposes of the exact handle it validated, and Unix
/// validates the entry's metadata, then unlinks it relative to the root.
fn release_child(
    lock: &ManagedLock,
    name: &str,
    granted: impl FnOnce() -> Result<(), String>,
) -> Result<Option<sources::FileId>, String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_READ_ATTRIBUTES};
        let file = windows_child(&lock.root, name, FILE_READ_ATTRIBUTES | DELETE, ALL_SHARE)?;
        let identity = handle_identity(&file);
        granted()?;
        remove_child(&lock.root, name, file)?;
        Ok(identity)
    }
    #[cfg(unix)]
    {
        let identity = private_entry(&lock.root, name)?;
        granted()?;
        managed_unix::unlink_at(&lock.root, name).map_err(|e| e.to_string())?;
        Ok(Some(identity))
    }
}

/// Unix: the identity of the held root's entry `name`, which must be a
/// single-link plain file private to this user, read without following a
/// link or opening it.
#[cfg(unix)]
fn private_entry(root: &std::fs::File, name: &str) -> Result<sources::FileId, String> {
    use cap_std::fs::MetadataExt as _;
    let metadata = managed_unix::stat_at(root, name).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Managed storage must not contain links or unexpected file kinds".into());
    }
    if metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
        || metadata.nlink() != 1
    {
        return Err("Managed storage is not private to this user".into());
    }
    Ok(managed_unix::id(&metadata))
}

/// The identity the held root's entry `name` currently names, when it is a
/// single-link plain file (on Unix, also private to this user).
fn entry_identity(root: &std::fs::File, name: &str) -> Option<sources::FileId> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;
        handle_identity(&windows_child(root, name, FILE_READ_ATTRIBUTES, ALL_SHARE).ok()?)
    }
    #[cfg(unix)]
    {
        private_entry(root, name).ok()
    }
}

/// Whether the held root conclusively has no entry `name`.
fn child_absent(root: &std::fs::File, name: &str) -> bool {
    #[cfg(windows)]
    {
        managed_windows::absent(root, name)
    }
    #[cfg(unix)]
    {
        managed_unix::stat_at(root, name)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    }
}

/// Removes the verified child `file` holds. On Windows that deletes the exact
/// handle's object and proves the name is gone, which only happens once
/// every other handle to it has closed.
fn remove_child(root: &std::fs::File, name: &str, file: std::fs::File) -> Result<(), String> {
    #[cfg(windows)]
    {
        managed_windows::dispose(&file).map_err(|e| e.to_string())?;
        drop(file);
        if !managed_windows::absent(root, name) {
            return Err("Managed file is still open elsewhere".into());
        }
        Ok(())
    }
    #[cfg(unix)]
    {
        let removed = managed_unix::unlink_at(root, name).map_err(|e| e.to_string());
        drop(file);
        removed
    }
}

/// The exact managed object a caller recorded, which must still be what the
/// held root's entry names before anything reads it out or removes it.
pub(crate) struct Exact<'a> {
    pub(crate) id: sources::FileId,
    pub(crate) size: u64,
    pub(crate) hash: &'a str,
    /// Also require the handle's effective access to be private to this user.
    /// Unix managed files always are; on Windows only source files must be.
    #[cfg_attr(unix, allow(dead_code))]
    pub(crate) private: bool,
}

const EXACT_CHANGED: &str = "Managed file changed";

/// Opens the held root's entry `name` while it is still `exact`. On Windows
/// only a handle opened `for_removal` carries `DELETE` (Unix unlink authority
/// comes from the directory, not the handle), and the handle shares only
/// reads, which keeps new data writers and deleters out while it is read;
/// attribute-only handles, duplicates and mappings are not excluded, so
/// removal is proved by absence after disposition.
pub(crate) fn open_exact(
    root: &std::fs::File,
    name: &str,
    exact: &Exact<'_>,
    #[cfg_attr(unix, allow(unused_variables))] for_removal: bool,
) -> Result<std::fs::File, String> {
    #[cfg(windows)]
    let file = {
        use windows_sys::Win32::Storage::FileSystem::{
            DELETE, FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_READ, READ_CONTROL,
        };
        let delete = if for_removal { DELETE } else { 0 };
        // Only a private object's access list is read, by `still_exact`.
        let security = if exact.private { READ_CONTROL } else { 0 };
        windows_child(
            root,
            name,
            FILE_READ_DATA | FILE_READ_ATTRIBUTES | security | delete,
            FILE_SHARE_READ,
        )?
    };
    #[cfg(unix)]
    let file = {
        use cap_std::fs::OpenOptionsExt as _;
        let mut options = cap_std::fs::OpenOptions::new();
        options.read(true).custom_flags(libc::O_NONBLOCK);
        managed_unix::open_at(root, name, &mut options).map_err(|e| e.to_string())?
    };
    still_exact(root, name, &file, exact)?;
    Ok(file)
}

/// Whether `file`, still named `name` in the held root, is `exact`'s object
/// with its recorded size.
pub(crate) fn still_exact(
    root: &std::fs::File,
    name: &str,
    file: &std::fs::File,
    exact: &Exact<'_>,
) -> Result<(), String> {
    #[cfg(unix)]
    let private = private_handle(file, false).is_ok();
    #[cfg(windows)]
    let private =
        !exact.private || crate::private_folder::windows::effective_private(file).unwrap_or(false);
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    if !private
        || handle_identity(file) != Some(exact.id)
        || entry_identity(root, name) != Some(exact.id)
        || size != exact.size
    {
        return Err(EXACT_CHANGED.into());
    }
    Ok(())
}

/// Removes the held root's entry `name` only while it still names `exact`'s
/// private, single-link object with its recorded size and digest, checked
/// again after hashing, then proves the name is gone. Starts no read or
/// removal past `deadline`. `verified` runs once the object has first matched.
fn remove_exact(
    root: &std::fs::File,
    name: &str,
    exact: &Exact<'_>,
    deadline: std::time::Instant,
    verified: impl FnOnce(),
) -> Result<(), String> {
    use sha2::{Digest as _, Sha256};
    let current = || {
        if std::time::Instant::now() >= deadline {
            return Err(String::from("Managed file removal expired"));
        }
        Ok(())
    };
    current()?;
    let file = open_exact(root, name, exact, true)?;
    verified();
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut size = 0u64;
    let mut reader = (&file).take(exact.size + 1);
    loop {
        current()?;
        let count = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        size += count as u64;
        hash.update(&buffer[..count]);
    }
    if size != exact.size || hex::encode(hash.finalize()) != exact.hash {
        return Err(EXACT_CHANGED.into());
    }
    still_exact(root, name, &file, exact)?;
    current()?;
    remove_child(root, name, file)?;
    if !child_absent(root, name) {
        return Err(EXACT_CHANGED.into());
    }
    Ok(())
}

fn artifact_expiry(name: &str) -> Option<u64> {
    let (expiry, id) = name.split_once('-')?;
    let expiry: u64 = expiry.parse().ok()?;
    let (id, owner) = if id.len() == 36 {
        (id, None)
    } else {
        let (id, owner) = id.split_at_checked(36)?;
        let owner = owner.strip_prefix('-')?;
        if owner.len() != 64
            || !owner
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        (id, Some(owner))
    };
    let uuid = uuid::Uuid::parse_str(id).ok()?;
    let canonical = match owner {
        Some(owner) => format!("{expiry}-{uuid}-{owner}"),
        None => format!("{expiry}-{uuid}"),
    };
    (name == canonical).then_some(expiry)
}

fn managed_owner(id: &str) -> String {
    use sha2::{Digest as _, Sha256};
    hex::encode(Sha256::digest(id.as_bytes()))
}

/// Deletes only host-named files owned by this plugin; legacy unowned files refuse.
fn delete_managed(
    root: &Path,
    path: &str,
    manager: &buzzodz_plugins::Manager,
    id: &str,
    revision: &str,
    registry: Option<&ManagedFiles>,
) -> Result<(), String> {
    managed_granted(manager, id, revision)?;
    let path = Path::new(path);
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("Invalid managed file")?;
    if path.parent() != Some(root)
        || artifact_expiry(name).is_none()
        || !name.ends_with(&format!("-{}", managed_owner(id)))
    {
        return Err("Managed file is not owned by this plugin".into());
    }
    let lock = managed_lock(root)?;
    let _reads = FileReadExclusion::new()?;
    let identity = release_child(&lock, name, || managed_granted(manager, id, revision))?;
    if let Some(registry) = registry {
        registry.removed(path);
        registry
            .1
            .removed(root, handle_identity(&lock.root), identity);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn plugin_host_delete_managed_file<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
) -> Result<(), String> {
    use tauri::Manager as _;
    let deadline = tokio::time::Instant::now() + SAVE_WINDOW;
    let root = managed_root(&app)?;
    let manager = manager.0.clone()?;
    let registry = app.state::<ManagedFiles>().inner().clone();
    delete_with_admission(deadline, move || {
        delete_managed(&root, &path, &manager, &id, &revision, Some(&registry))
    })
    .await
}

async fn delete_with_admission(
    deadline: tokio::time::Instant,
    work: impl FnOnce() -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    // Same ordering as saves: byte permit, root lock, then nonblocking reader
    // exclusion. No filesystem work has started if admission refuses or expires.
    let place = byte_admission(deadline)
        .await
        .map_err(|error| format!("{error}; managed file not deleted"))?;
    let writer = managed_writer(place, work);
    // Once handed to the blocking pool, cancellation cannot prove no unlink.
    tokio::time::timeout_at(deadline, writer)
        .await
        .map_err(|_| "Managed deletion timed out; outcome unknown")?
        .map_err(|e| e.to_string())?
}

/// How many files a root holds and their bytes.
type Occupied = (usize, u64);
/// Every file's identity, when the platform gives one for each.
type Present = Option<std::collections::HashSet<sources::FileId>>;

/// The held root's files after sweeping expired host-named ones.
#[cfg(unix)]
fn managed_inventory(lock: &ManagedLock, now: u64) -> Result<(Occupied, Present), String> {
    let unexpected = || "Managed storage contains an unexpected entry".to_string();
    let (mut count, mut bytes) = (0, 0u64);
    let mut present = std::collections::HashSet::new();
    // The lock file plus one more than fits, so overflow is reported as such.
    let names = managed_unix::listing(&lock.root, ROOT_FILES + 2).map_err(|e| e.to_string())?;
    let names: Vec<_> = names.iter().filter(|name| *name != LOCK_NAME).collect();
    if names.len() > ROOT_FILES {
        return Err("Managed storage has too many entries".into());
    }
    for name in names {
        let metadata = managed_unix::stat_at(&lock.root, name).map_err(|e| e.to_string())?;
        if !metadata.is_file() {
            return Err(unexpected());
        }
        if name
            .to_str()
            .and_then(artifact_expiry)
            .is_some_and(|t| t <= now)
            && managed_unix::unlink_at(&lock.root, name).is_ok()
        {
            continue;
        }
        count += 1;
        bytes = bytes
            .checked_add(metadata.len())
            .ok_or("Managed storage accounting overflow")?;
        present.insert(managed_unix::id(&metadata));
    }
    Ok(((count, bytes), Some(present)))
}

/// Windows: one complete listing of the held root, then each listed name
/// opened relative to it and matched to its listed ID before it is counted
/// or swept. A name that changed in between refuses the whole inventory.
#[cfg(windows)]
fn managed_inventory(lock: &ManagedLock, now: u64) -> Result<(Occupied, Present), String> {
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_READ_ATTRIBUTES};
    let (mut count, mut bytes) = (0, 0u64);
    let mut present = std::collections::HashSet::new();
    let volume = managed_windows::object(&lock.root)
        .map_err(|e| e.to_string())?
        .volume;
    // The lock file plus one more than fits, so overflow is reported as such.
    let entries = managed_windows::listing(&lock.root, ROOT_FILES + 2)?;
    if entries
        .iter()
        .filter(|entry| entry.name != LOCK_NAME)
        .count()
        > ROOT_FILES
    {
        return Err("Managed storage has too many entries".into());
    }
    for entry in entries.iter().filter(|entry| entry.name != LOCK_NAME) {
        let name = entry
            .name
            .to_str()
            .ok_or("Managed storage contains an unexpected entry")?;
        let unexpected = || "Managed storage contains an unexpected entry".to_string();
        if !entry.plain() {
            return Err(unexpected());
        }
        let file = match windows_child(&lock.root, name, FILE_READ_ATTRIBUTES, ALL_SHARE) {
            Ok(file) => file,
            // A deleted file another handle still holds keeps occupying its
            // listed bytes until that handle closes.
            Err(_) if managed_windows::pending(&lock.root, name) => {
                count += 1;
                bytes = bytes
                    .checked_add(entry.size)
                    .ok_or("Managed storage accounting overflow")?;
                present.insert((volume, entry.id));
                continue;
            }
            Err(_) => return Err(unexpected()),
        };
        let object = managed_windows::object(&file).map_err(|e| e.to_string())?;
        if object.id != entry.id {
            return Err("Managed storage changed while it was counted".into());
        }
        drop(file);
        if artifact_expiry(name).is_some_and(|t| t <= now)
            && windows_child(&lock.root, name, FILE_READ_ATTRIBUTES | DELETE, ALL_SHARE)
                .ok()
                .filter(|file| handle_identity(file) == Some((object.volume, object.id)))
                .is_some_and(|file| remove_child(&lock.root, name, file).is_ok())
        {
            continue;
        }
        count += 1;
        bytes = bytes
            .checked_add(object.size)
            .ok_or("Managed storage accounting overflow")?;
        present.insert((object.volume, object.id));
    }
    Ok(((count, bytes), Some(present)))
}

fn managed_room((count, bytes): Occupied, incoming: usize) -> Result<(), String> {
    if count >= ROOT_FILES
        || bytes
            .checked_add(incoming as u64)
            .is_none_or(|n| n > ROOT_BYTES)
    {
        return Err("Managed storage is full".into());
    }

    Ok(())
}

fn save_managed(input: ManagedSave<'_>) -> Result<SavedBytes, String> {
    use std::io::Write as _;
    save_managed_with_io(
        input,
        |file, bytes| file.write_all(bytes),
        std::fs::File::sync_all,
        |root| {
            #[cfg(unix)]
            root.sync_all()?;
            #[cfg(not(unix))]
            let _ = root;
            Ok(())
        },
    )
}

struct ManagedSave<'a> {
    root: &'a Path,
    bytes: &'a [u8],
    hash: &'a str,
    deadline: std::time::Instant,
    manager: &'a buzzodz_plugins::Manager,
    id: &'a str,
    revision: &'a str,
    registry: Option<&'a ManagedFiles>,
    consent: Option<&'a SaveConsent>,
    retrieval: Option<&'a Retrieval<'a>>,
    /// Whether this save issues a source, which needs a free source record.
    issues_source: bool,
    finish: Option<&'a Finish<'a>>,
}

// Keep OS operations private and local; admission, result and cleanup stay in one sequence.
fn save_managed_with_io(
    input: ManagedSave<'_>,
    write: impl FnOnce(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
    sync_file: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
    sync_directory: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
) -> Result<SavedBytes, String> {
    use sha2::{Digest as _, Sha256};
    let ManagedSave {
        root,
        bytes,
        hash,
        deadline,
        manager,
        id,
        revision,
        registry,
        consent,
        retrieval,
        issues_source,
        finish,
    } = input;
    let max_bytes = retrieval.map_or(MAX_SAVE_BYTES, |retrieval| retrieval.max_bytes);
    validate_save_within(bytes, hash, max_bytes)?;
    save_granted(manager, id, revision, retrieval)?;
    let lock = if issues_source {
        source_lock(root)
    } else {
        managed_lock(root)
    }?;
    let now = wall_ms()?;
    let expiry = now
        .checked_add(RETENTION_MS)
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or("Invalid managed file expiry")?;
    // One pass before every capacity decision: completed sources' files go,
    // then the inventory accounts for what remains. Its counts are the root's
    // only while the root is still the directory whose lock this holds.
    let inventory = || {
        let counted = managed_inventory(&lock, now)?;
        held_current(&lock.root, root)?;
        Ok(counted)
    };
    let occupied = match registry {
        Some(registry) => registry.1.reconcile(root, &lock.root, deadline, inventory),
        None => inventory().map(|(occupied, _)| occupied),
    };
    if let Some(registry) = registry {
        registry.prune(root)?;
    }
    managed_room(occupied?, bytes.len())?;
    if let (Some(registry), true) = (registry, issues_source) {
        registry.1.room()?;
    }
    let child = format!("{expiry}-{}-{}", uuid::Uuid::new_v4(), managed_owner(id));
    let path = root.join(&child);
    let path_text = path
        .to_str()
        .ok_or("Managed file path is not UTF-8")?
        .to_owned();
    if std::time::Instant::now() >= deadline {
        return Err("Managed save expired".into());
    }
    // Exclusive final names: a collision is a refusal, never adoption/overwrite.
    let mut file = create_child(&lock, &child)?;
    let result = (|| {
        write(&mut file, bytes).map_err(|e| e.to_string())?;
        if hex::encode(Sha256::digest(bytes)) != hash {
            return Err("Managed save SHA256 mismatch".into());
        }
        sync_file(&file).map_err(|e| e.to_string())?;
        sync_directory(&lock.root).map_err(|e| e.to_string())?;
        save_granted(manager, id, revision, retrieval)?;
        if std::time::Instant::now() >= deadline {
            return Err("Managed save expired".into());
        }
        #[cfg(test)]
        if let Some(registry) = registry {
            let gate = registry.2.lock().unwrap().save.take();
            gated_work(gate);
        }
        // No receipt names this path unless the root is still the held one,
        // checked after the last blocking step before each final commit:
        // here for a plain save, inside the hook for a source, and after
        // consent's own verification below.
        if !issues_source && consent.is_none() {
            held_current(&lock.root, root)?;
        }
        let source = match finish {
            Some(finish) => finish(&sources::Created {
                root,
                dir: &lock.root,
                child: &child,
                file: &file,
                size: bytes.len() as u64,
                hash,
                expires_at: expiry,
            })?,
            None => None,
        };
        if let Some(consent) = consent {
            let opened = file.metadata().map_err(|e| e.to_string())?;
            let identity = handle_identity(&file);
            if identity.is_none()
                || entry_identity(&lock.root, &child) != identity
                || opened.len() != bytes.len() as u64
            {
                return Err("Managed file changed before consent".into());
            }
            held_current(&lock.root, root)?;
            let record = Consent {
                root: root.to_owned(),
                saver: id.into(),
                owner: consent.owner.clone(),
                hash: hash.into(),
                size: bytes.len() as u64,
                identity,
            };
            consent.identity.try_commit_as(&consent.owner, || {
                let mut records = consent
                    .registry
                    .0
                    .try_lock()
                    .map_err(|_| "Managed consent is busy")?;
                if records.len() >= ROOT_FILES || std::time::Instant::now() >= deadline {
                    return Err("Managed consent expired or full".into());
                }
                consent
                    .eligibility
                    .compare_exchange(
                        0,
                        1,
                        std::sync::atomic::Ordering::SeqCst,
                        std::sync::atomic::Ordering::SeqCst,
                    )
                    .map_err(|_| "Managed save cancelled")?;
                records.insert(path.clone(), record);
                Ok(())
            })?;
        }
        Ok(SavedBytes {
            path: path_text,
            size: bytes.len(),
            sha256: hash.into(),
            expires_at: expiry,
            release_after_send: consent.map(|_| true),
            source,
        })
    })();
    if result.is_err() {
        let _ = remove_child(&lock.root, &child, file);
    } else {
        drop(file);
    }
    result
}

/// Creates the new child exclusively: an existing name refuses.
fn create_child(lock: &ManagedLock, child: &str) -> Result<std::fs::File, String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::{
            DELETE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
        };
        managed_windows::create_file(
            &lock.root,
            child,
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE,
            0,
        )
        .map_err(|e| e.to_string())
    }
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt as _;
        let mut options = cap_std::fs::OpenOptions::new();
        options
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NONBLOCK);
        managed_unix::open_at(&lock.root, child, &mut options).map_err(|e| e.to_string())
    }
}

/// What the link at `path` names, or `None` when it isn't a link.
fn read_link(path: &Path) -> Result<Option<String>, String> {
    writes::plain(path)?;
    let Ok(metadata) = path.symlink_metadata() else {
        return Ok(None);
    };
    if !crate::managed::is_link(&metadata) {
        return Ok(None);
    }
    #[cfg(unix)]
    let target = std::fs::read_link(path);
    // A Developer Mode symlink is a reparse point too, but not a junction.
    #[cfg(windows)]
    let target = junction::get_target(path).or_else(|_| std::fs::read_link(path));
    let target = target.map_err(|error| error.to_string())?;
    target
        .into_os_string()
        .into_string()
        .map(Some)
        .map_err(|_| "The link is not a UTF-8 path".into())
}

/// The names directly in the folder `dir`, which must not be a link: at
/// more than `MAX_LISTED` is an error.
fn entries(dir: &Path) -> Result<Vec<String>, String> {
    writes::refuse_links(dir)?;
    let mut names = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|error| error.to_string())? {
        // Never a partial listing: a caller cleaning a folder would miss
        // the rest.
        if names.len() == MAX_LISTED {
            return Err(format!("{} has too many names to list", dir.display()));
        }
        let name = entry.map_err(|error| error.to_string())?.file_name();
        names.push(name.into_string().map_err(|_| "A name is not UTF-8")?);
    }
    names.sort();
    Ok(names)
}

/// What the link at `path` names, for a plugin that reads files.
#[tauri::command]
pub(crate) async fn plugin_host_read_link(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
) -> Result<Option<String>, String> {
    granted(manager, id, revision).await?;
    let file = locate(&path, None)?;
    timed(format!("Reading {path}"), move || read_link(&file)).await
}

/// The names directly in a folder, for a plugin that reads files.
#[tauri::command]
pub(crate) async fn plugin_host_list_entries(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    dir: String,
) -> Result<Vec<String>, String> {
    granted(manager, id, revision).await?;
    let folder = locate(&dir, None)?;
    timed(format!("Listing {dir}"), move || entries(&folder)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_files_by_absolute_or_relative_path() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("-project")).unwrap();
        let file = root.path().join("-project").join("a.bin");
        std::fs::write(&file, [0, 159, 255]).unwrap();
        let cwd = root.path().to_str().unwrap();

        assert_eq!(read(file.to_str().unwrap(), None).unwrap(), [0, 159, 255]);
        // A name starting `-` is a path, never an option.
        assert_eq!(read("-project/a.bin", Some(cwd)).unwrap(), [0, 159, 255]);
        assert!(read("-project/missing", Some(cwd))
            .unwrap_err()
            .contains("No such file"));
        assert!(read("-project", Some(cwd))
            .unwrap_err()
            .contains("not a file"));
        #[cfg(unix)]
        {
            let fifo = root.path().join("fifo");
            let name = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
            assert!(read("fifo", Some(cwd)).unwrap_err().contains("not a file"));
        }
        #[cfg(windows)]
        assert_eq!(
            locate(r"~\a.bin", None).unwrap(),
            expand_home("~").unwrap().join("a.bin")
        );
        assert!(read("a.bin", None).is_err());
        assert!(read("", Some(cwd)).is_err());
        assert!(read("a.bin", Some("relative")).is_err());
    }

    #[test]
    fn refuses_files_over_the_limit() {
        let root = tempfile::tempdir().unwrap();
        let file = std::fs::File::create(root.path().join("large")).unwrap();
        file.set_len(MAX_READ_BYTES + 1).unwrap();
        assert!(read("large", root.path().to_str())
            .unwrap_err()
            .contains("larger than 50 MB"));
    }

    #[test]
    fn resolves_and_creates_directories() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("new").join("workspace");
        let resolved = directory(path.to_str().unwrap(), true).unwrap();
        assert!(Path::new(&resolved).is_dir());
        assert!(Path::new(&resolved).is_absolute());
        assert_eq!(
            resolved,
            dunce::canonicalize(&path).unwrap().to_str().unwrap()
        );
        assert!(directory("relative", true).is_err());
    }

    #[test]
    fn resolves_only_existing_directories_without_creating() {
        let root = tempfile::tempdir().unwrap();
        let canonical = dunce::canonicalize(root.path()).unwrap();
        let missing = canonical.join("missing");
        assert!(directory(missing.to_str().unwrap(), false)
            .unwrap_err()
            .contains("Could not find"));
        assert!(!missing.exists());
        let file = root.path().join("file");
        std::fs::write(&file, b"").unwrap();
        assert!(directory(file.to_str().unwrap(), false)
            .unwrap_err()
            .contains("not a directory"));
        assert_eq!(
            directory(root.path().to_str().unwrap(), false).unwrap(),
            dunce::canonicalize(root.path()).unwrap().to_str().unwrap()
        );
        assert!(directory("relative", false).is_err());
        assert_eq!(
            probe_directory(canonical.to_str().unwrap()).unwrap(),
            canonical.to_str().map(str::to_owned)
        );
        assert_eq!(
            probe_directory(missing.join("checkout").to_str().unwrap()).unwrap(),
            None
        );
        assert!(probe_directory(file.join("checkout").to_str().unwrap()).is_err());
        assert!(probe_directory("relative").is_err());
        assert!(probe_directory(canonical.join("missing/../checkout").to_str().unwrap()).is_err());
        assert!(!missing.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_replaced_folder_or_inaccessible_parent_is_not_missing() {
        use std::os::unix::fs::{symlink, PermissionsExt as _};
        let root = tempfile::tempdir().unwrap();
        let canonical = dunce::canonicalize(root.path()).unwrap();
        let dangling = canonical.join("dangling");
        symlink(canonical.join("target"), &dangling).unwrap();
        assert!(probe_directory(dangling.join("checkout").to_str().unwrap()).is_err());
        let restricted = canonical.join("restricted");
        std::fs::create_dir(&restricted).unwrap();
        std::fs::set_permissions(&restricted, std::fs::Permissions::from_mode(0o000)).unwrap();
        let protected = restricted.join("checkout");
        let probe = probe_directory(protected.to_str().unwrap());
        let can_traverse = std::fs::metadata(restricted.join(".")).is_ok();
        std::fs::set_permissions(&restricted, std::fs::Permissions::from_mode(0o700)).unwrap();
        if !can_traverse {
            assert!(probe.is_err());
        }
    }

    #[test]
    fn an_installed_plugin_with_files_cannot_write() {
        let fixture = managed_tests::Fixture::new(false, true);
        let file = dunce::canonicalize(fixture.temp.path())
            .unwrap()
            .join("written.txt");
        let error = fixture
            .ipc(
                "plugin_host_write_file",
                tauri::ipc::InvokeBody::Json(serde_json::json!({
                    "id": "example.bytes", "revision": fixture.revision,
                    "path": file.to_str().unwrap(), "bytes": [120]
                })),
                Default::default(),
            )
            .unwrap_err();
        assert_eq!(error, "\"File writes are not granted\"");
        assert!(!file.exists());
    }

    #[test]
    fn repository_folders_check_the_file_grant_before_listing() {
        let list = |fixture: &managed_tests::Fixture, command: &str, body: serde_json::Value| {
            fixture
                .ipc(
                    command,
                    tauri::ipc::InvokeBody::Json(body),
                    Default::default(),
                )
                .map(|body| body.deserialize::<serde_json::Value>().unwrap())
        };
        let granted = managed_tests::Fixture::new(false, true);
        let root = dunce::canonicalize(granted.temp.path())
            .unwrap()
            .join("repos");
        std::fs::create_dir_all(root.join("checkout")).unwrap();
        let path = root.to_str().unwrap();
        let expected = serde_json::json!([{
            "name": "checkout",
            "path": root.join("checkout").to_str().unwrap(),
            "displayPath": crate::workspace_folder::display(&root.join("checkout"), dirs::home_dir().as_deref()).unwrap(),
        }]);
        let plugin = |fixture: &managed_tests::Fixture, revision: &str, path: &str| {
            let body =
                serde_json::json!({ "id": "example.bytes", "revision": revision, "path": path });
            list(fixture, "plugin_host_repository_folders", body)
        };
        assert_eq!(plugin(&granted, &granted.revision, path).unwrap(), expected);
        assert!(plugin(&granted, "stale", path).is_err());
        assert_eq!(
            list(
                &granted,
                "repositories_folder_list",
                serde_json::json!({ "path": path })
            )
            .unwrap(),
            expected
        );
        // Refused before any filesystem work: a missing folder reports the grant.
        let ungranted = managed_tests::Fixture::new(false, false);
        let missing = root.join("absent");
        assert_eq!(
            plugin(&ungranted, &ungranted.revision, missing.to_str().unwrap()).unwrap_err(),
            "\"Files are not declared\""
        );
        assert_eq!(
            plugin(&ungranted, &ungranted.revision, path).unwrap_err(),
            "\"Files are not declared\""
        );
        assert!(
            plugin(&granted, &granted.revision, missing.to_str().unwrap())
                .unwrap_err()
                .contains("unavailable")
        );
    }
}

#[cfg(test)]
#[path = "host_files/managed_tests.rs"]
pub(crate) mod managed_tests;
