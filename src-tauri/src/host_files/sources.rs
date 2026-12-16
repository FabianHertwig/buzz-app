//! Recipient-bound read authority for a plugin's newly created managed file.
//!
//! A plugin that saves or retrieves a file may name one of its owner's agents
//! as the recipient. The host then returns an opaque source token beside the
//! ordinary receipt, and only that agent, through the main view, can read the
//! file's exact bytes by it. Restart, page replacement, any plugin management,
//! account changes and the recipient's own retirement all end reading. Reading
//! never removes or renews a source, and never touches cleanup consent.
//!
//! The record of a source outlives its read authority: it is the evidence that
//! lets the host remove the exact file it created once the recipient's first
//! confirmed post shares it. At most [`SOURCES`] records exist, one per backing
//! file still occupying managed storage. The saver reconciles them before
//! every capacity decision; see [`Sources::reconcile`].
use super::wall_ms;
use crate::app_agents::{AppAgentHost, Recipient};
use crate::host_request::HostCalls;
use crate::identity::IdentityHost;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

const SOURCES: usize = 16;
const READ_WINDOW: std::time::Duration = std::time::Duration::from_secs(60);
/// Device and inode, or volume and file ID. Windows file IDs are 128 bits, so they aren't truncated.
pub(crate) type FileId = (u64, u128);
const UNAVAILABLE: &str = "Managed source is unavailable";
const FULL: &str = "Too many managed sources are open; try again later";
const UNSUPPORTED: &str = "Managed sources are not supported on this platform";

/// Whether this build can anchor a source's reads; see [`anchored_read`].
/// Windows runs the source lifecycle under test only until it has passed there.
pub(crate) const SUPPORTED: bool = cfg!(any(unix, all(windows, test)));

/// The retained sources and the epoch that local plugin management advances.
/// Every request captures the epoch on entry, before it waits for admission
/// or reads the registry, so a request queued behind a management action can't
/// bless what that action re-enabled.
#[derive(Default)]
pub(crate) struct Sources {
    epoch: AtomicU64,
    records: Mutex<HashMap<String, Arc<Source>>>,
}

#[cfg_attr(not(unix), allow(dead_code))]
struct Source {
    root: PathBuf,
    child: String,
    root_id: FileId,
    file_id: FileId,
    size: u64,
    hash: String,
    expires_at: u64,
    grants: Arc<buzzodz_plugins::HostGrantsSeen>,
    page: u64,
    recipient: Recipient,
    epoch: u64,
    /// Set once by the recipient's first confirmed post that shared it: it
    /// never reads again, and the saver may remove its file.
    completed: AtomicBool,
}

impl Sources {
    /// Ends reading of every source and every request already under way.
    /// Never waits, and keeps every record: a send that already exported a
    /// source's bytes may still confirm it later.
    pub(crate) fn retire(&self) {
        let _ = self
            .epoch
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |epoch| {
                Some(epoch.saturating_add(1))
            });
    }
    fn epoch(&self) -> Result<u64, String> {
        let epoch = self.epoch.load(Ordering::SeqCst);
        if epoch == u64::MAX {
            return Err(UNAVAILABLE.into());
        }
        Ok(epoch)
    }
    fn current(&self, epoch: u64) -> Result<(), String> {
        if self.epoch.load(Ordering::SeqCst) != epoch {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    }
    fn snapshot(&self) -> Vec<Arc<Source>> {
        self.records
            .lock()
            .map(|records| records.values().cloned().collect())
            .unwrap_or_default()
    }
    fn drop_exact(&self, gone: &[Arc<Source>]) {
        if gone.is_empty() {
            return;
        }
        if let Ok(mut records) = self.records.lock() {
            records.retain(|_, source| !gone.iter().any(|old| Arc::ptr_eq(old, source)));
        }
    }
    /// The saver's pass, holding admission and `root`'s lock: removes the
    /// files of completed sources there, then lets `inventory` account for
    /// the root and drops the records of files it proves absent. Only a
    /// complete inventory of the same root counts as absence; a busy, failed
    /// or replaced root keeps every record. Never holds the map during I/O.
    pub(crate) fn reconcile<T>(
        &self,
        root: &Path,
        inventory: impl FnOnce() -> Result<(T, Option<HashSet<FileId>>), String>,
    ) -> Result<T, String> {
        let retained: Vec<_> = self
            .snapshot()
            .into_iter()
            .filter(|source| source.root == root)
            .collect();
        let anchor = root_anchor(root).ok();
        if let Some((dir, root_id)) = &anchor {
            self.drop_exact(&reclaim(dir, *root_id, &retained));
        }
        let before = anchor.as_ref().map(|(_, id)| *id);
        let (counted, present) = inventory()?;
        let after = root_anchor(root).ok().map(|(_, id)| id);
        if let (Some(root_id), Some(present), true) = (before, present, before == after) {
            let absent: Vec<_> = retained
                .into_iter()
                .filter(|source| source.root_id == root_id && !present.contains(&source.file_id))
                .collect();
            self.drop_exact(&absent);
        }
        Ok(counted)
    }
    /// Refuses a new source while every record is still occupied.
    pub(crate) fn room(&self) -> Result<(), String> {
        if self.records.lock().map_err(|_| UNAVAILABLE)?.len() >= SOURCES {
            return Err(FULL.into());
        }
        Ok(())
    }
    /// Drops the record of the one file explicit deletion just removed.
    pub(crate) fn removed(&self, root: &Path, file_id: Option<FileId>) {
        let (Some(file_id), Ok((_, root_id))) = (file_id, root_anchor(root)) else {
            return;
        };
        let gone: Vec<_> = self
            .snapshot()
            .into_iter()
            .filter(|source| {
                source.root == root && source.root_id == root_id && source.file_id == file_id
            })
            .collect();
        self.drop_exact(&gone);
    }
}

/// Removes each completed source's own file through the verified root, never
/// by following a path. Returns those actually gone. Skips everything while
/// any file read may hold a path open.
#[cfg(any(unix, windows))]
fn reclaim(dir: &std::fs::File, root_id: FileId, retained: &[Arc<Source>]) -> Vec<Arc<Source>> {
    let completed: Vec<_> = retained
        .iter()
        .filter(|source| source.completed.load(Ordering::SeqCst) && source.root_id == root_id)
        .collect();
    if completed.is_empty() {
        return vec![];
    }
    let Ok(_reads) = super::FileReadExclusion::new() else {
        return vec![];
    };
    completed
        .into_iter()
        .filter(|source| remove_original(dir, source).is_ok())
        .cloned()
        .collect()
}
#[cfg(not(any(unix, windows)))]
fn reclaim(_: &std::fs::File, _: FileId, _: &[Arc<Source>]) -> Vec<Arc<Source>> {
    vec![]
}

/// Unlinks the source's entry only while it still names the exact private,
/// single-link file of the recorded size and digest, then confirms the name
/// is gone.
#[cfg(any(unix, windows))]
fn remove_original(dir: &std::fs::File, source: &Source) -> Result<(), String> {
    use sha2::{Digest as _, Sha256};
    use std::io::Read as _;
    let file = open_child(dir, &source.child)?;
    let original = || -> Result<(), String> {
        let metadata = file.metadata().map_err(|_| UNAVAILABLE)?;
        if !private_file(&file)
            || descriptor_id(&file)? != source.file_id
            || entry_id(dir, &source.child)? != source.file_id
            || metadata.len() != source.size
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    };
    original()?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut read = 0u64;
    let mut reader = (&file).take(source.size + 1);
    loop {
        let count = reader.read(&mut buffer).map_err(|_| UNAVAILABLE)?;
        if count == 0 {
            break;
        }
        read += count as u64;
        hash.update(&buffer[..count]);
    }
    if read != source.size || hex::encode(hash.finalize()) != source.hash {
        return Err(UNAVAILABLE.into());
    }
    original()?;
    unlink(dir, &source.child, &file)?;
    drop(file);
    if !entry_absent(dir, &source.child) {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}

/// The verified root and its identity.
#[cfg_attr(not(any(unix, windows)), allow(dead_code))]
fn root_anchor(root: &Path) -> Result<(std::fs::File, FileId), String> {
    let dir = open_root(root)?;
    let id = descriptor_id(&dir)?;
    Ok((dir, id))
}

/// Who a plugin asks to receive its new file.
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RecipientInput {
    pubkey: String,
    relay: String,
}
impl RecipientInput {
    pub(crate) fn new(pubkey: String, relay: String) -> Result<Self, String> {
        let recipient = Self { pubkey, relay };
        recipient.validate()?;
        Ok(recipient)
    }
    fn validate(&self) -> Result<(), String> {
        if self.pubkey.len() != 64
            || !self
                .pubkey
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || self.relay.is_empty()
            || self.relay.len() > 512
        {
            return Err("Invalid managed file recipient".into());
        }
        Ok(())
    }
}

/// The token a successful requested issuance adds to the saved receipt.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceReceipt {
    managed_source: String,
}

/// A source request as its command entered: before admission or any registry read.
pub(crate) struct Requested {
    epoch: u64,
    page: u64,
    recipient: RecipientInput,
}

/// Captures the epoch for a save or retrieval on `page` that asks for a source.
pub(crate) fn requested(
    sources: &Sources,
    page: u64,
    recipient: RecipientInput,
) -> Result<Requested, String> {
    if !SUPPORTED {
        return Err(UNSUPPORTED.into());
    }
    recipient.validate()?;
    Ok(Requested {
        epoch: sources.epoch()?,
        page,
        recipient,
    })
}

/// What a requested issuance observed in its admitted work, before the file
/// exists, and holds the final commit to.
pub(crate) struct Issue {
    requested: Requested,
    sources: Arc<Sources>,
    identity: IdentityHost,
    agents: AppAgentHost,
    manager: buzzodz_plugins::Manager,
    grants: Arc<buzzodz_plugins::HostGrantsSeen>,
    recipient: Recipient,
    #[cfg(test)]
    gates: Arc<Mutex<super::ManagedGates>>,
}

/// Observes the plugin's registry and the recipient on a blocking thread that
/// holds `place` until the observation actually ends.
pub(crate) async fn observe<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    place: tokio::sync::SemaphorePermit<'static>,
    requested: Requested,
    manager: buzzodz_plugins::Manager,
    id: String,
    revision: String,
) -> Result<(tokio::sync::SemaphorePermit<'static>, Issue), String> {
    use tauri::Manager as _;
    let sources = app.state::<super::ManagedFiles>().1.clone();
    #[cfg(test)]
    let gates = app.state::<super::ManagedFiles>().2.clone();
    let identity = app.state::<IdentityHost>().inner().clone();
    let agents = app.state::<AppAgentHost>().inner().clone();
    let (place, issue) = tauri::async_runtime::spawn_blocking(move || {
        let issue = (|| -> Result<Issue, String> {
            let owner = identity
                .current_viewer()?
                .ok_or("Set up your identity first")?;
            let grants = Arc::new(
                manager
                    .host_grants_seen(&id, &revision, &owner)
                    .map_err(String::from)?,
            );
            if !grants.grants.managed_files {
                return Err("Managed files are not declared".into());
            }
            let recipient = agents.recipient_now(
                &requested.recipient.pubkey,
                &requested.recipient.relay,
                &owner,
            )?;
            sources.current(requested.epoch)?;
            Ok(Issue {
                requested,
                sources,
                identity,
                agents,
                manager,
                grants,
                recipient,
                #[cfg(test)]
                gates,
            })
        })();
        (place, issue)
    })
    .await
    .map_err(|_| UNAVAILABLE)?;
    Ok((place, issue?))
}

/// What a managed save actually created, for its final hook.
pub(crate) struct Created<'a> {
    pub(crate) root: &'a Path,
    pub(crate) child: &'a str,
    pub(crate) file: &'a std::fs::File,
    pub(crate) size: u64,
    pub(crate) hash: &'a str,
    pub(crate) expires_at: u64,
}

impl Issue {
    /// Records the source for `created` as the save's last refusal point:
    /// fresh registry and recipient checks first, then, holding no I/O, the
    /// page, identity and source fences around insertion and the command's
    /// own commit. Losing any of them leaves no source behind.
    pub(crate) fn finish(
        &self,
        created: &Created<'_>,
        calls: &HostCalls,
        deadline: std::time::Instant,
        eligible: &AtomicU8,
    ) -> Result<SourceReceipt, String> {
        let owner = &self.recipient.owner;
        self.manager
            .host_grants_current(&self.grants, owner)
            .map_err(String::from)?;
        self.agents.recipient_current(&self.recipient)?;
        let (root_id, file_id) = created_anchor(created)?;
        #[cfg(test)]
        {
            let gate = self.gates.lock().unwrap().source.take();
            super::gated_work(gate);
        }
        let token = uuid::Uuid::new_v4().to_string();
        let source = Arc::new(Source {
            root: created.root.to_owned(),
            child: created.child.to_owned(),
            root_id,
            file_id,
            size: created.size,
            hash: created.hash.to_owned(),
            expires_at: created.expires_at,
            grants: self.grants.clone(),
            page: self.requested.page,
            recipient: self.recipient.clone(),
            epoch: self.requested.epoch,
            completed: AtomicBool::new(false),
        });
        calls.while_current(self.requested.page, || {
            if std::time::Instant::now() >= deadline {
                return Err("Managed save expired".into());
            }
            self.identity.try_commit_as(owner, || {
                let mut records = self.sources.records.lock().map_err(|_| UNAVAILABLE)?;
                if records.len() >= SOURCES {
                    return Err(FULL.into());
                }
                records.insert(token.clone(), source);
                // Retirement advances the epoch without this lock: check it
                // after inserting, so one that came first refuses here and
                // one that comes later finds the source stale.
                let committed = self
                    .sources
                    .current(self.requested.epoch)
                    .and_then(|()| {
                        // Busy custody refuses this issuance, never waits here.
                        if self.agents.recipient_live_now(&self.recipient) == Some(true) {
                            Ok(())
                        } else {
                            Err(UNAVAILABLE.into())
                        }
                    })
                    .and_then(|()| super::commit_eligible(eligible));
                if committed.is_err() {
                    records.remove(&token);
                }
                committed
            })
        })?;
        Ok(SourceReceipt {
            managed_source: token,
        })
    }
}

/// The created file as its directory entry names it, tied to the open
/// descriptor rather than a later look at the path.
fn created_anchor(created: &Created<'_>) -> Result<(FileId, FileId), String> {
    let root = open_root(created.root)?;
    let root_id = descriptor_id(&root)?;
    let opened = descriptor_id(created.file)?;
    let entry = entry_id(&root, created.child)?;
    let metadata = created.file.metadata().map_err(|e| e.to_string())?;
    if entry != opened || !private_file(created.file) || metadata.len() != created.size {
        return Err("Managed file changed before its source was recorded".into());
    }
    Ok((root_id, opened))
}

/// Reads a source's bytes for its recipient, through the main view only.
#[tauri::command]
pub(crate) async fn app_agent_read_managed_source<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    source: String,
    pubkey: String,
    relay: String,
) -> Result<tauri::ipc::Response, String> {
    use tauri::Manager as _;
    let deadline = std::time::Instant::now() + READ_WINDOW;
    let app = webview.app_handle().clone();
    app.state::<HostCalls>().context(webview.label())?;
    if !SUPPORTED {
        return Err(UNSUPPORTED.into());
    }
    let recipient = RecipientInput::new(pubkey, relay)?;
    let token = uuid::Uuid::parse_str(&source)
        .ok()
        .filter(|uuid| uuid.to_string() == source)
        .ok_or("Invalid managed source")?
        .to_string();
    let sources = app.state::<super::ManagedFiles>().1.clone();
    let record = sources
        .records
        .lock()
        .map_err(|_| UNAVAILABLE)?
        .get(&token)
        .cloned()
        .ok_or(UNAVAILABLE)?;
    if record.recipient.pubkey != recipient.pubkey || record.recipient.relay != recipient.relay {
        return Err(UNAVAILABLE.into());
    }
    sources.current(record.epoch)?;
    let end = tokio::time::Instant::from_std(deadline);
    #[cfg(test)]
    if let Some(entered) = app
        .state::<super::ManagedFiles>()
        .2
        .lock()
        .unwrap()
        .captured
        .take()
    {
        let _ = entered.send(());
    }
    let operation = async {
        let place = super::byte_admission(end).await?;
        let reader = Reader {
            token,
            record,
            sources,
            identity: app.state::<IdentityHost>().inner().clone(),
            agents: app.state::<AppAgentHost>().inner().clone(),
            manager: app
                .state::<crate::PluginManager>()
                .0
                .clone()
                .map_err(|_| UNAVAILABLE)?,
        };
        let fence = app.clone();
        super::managed_writer(place, move || {
            reader.read(fence.state::<HostCalls>().inner(), deadline)
        })
        .await
        .map_err(|_| UNAVAILABLE)?
    };
    let bytes = tokio::time::timeout_at(end, operation)
        .await
        .map_err(|_| "Managed source read timed out")??;
    Ok(tauri::ipc::Response::new(bytes))
}

struct Reader {
    token: String,
    record: Arc<Source>,
    sources: Arc<Sources>,
    identity: IdentityHost,
    agents: AppAgentHost,
    manager: buzzodz_plugins::Manager,
}

impl Reader {
    fn read(&self, calls: &HostCalls, deadline: std::time::Instant) -> Result<Vec<u8>, String> {
        self.checked(calls, deadline)?;
        let bytes = anchored_read(&self.record)?;
        self.checked(calls, deadline)?;
        Ok(bytes)
    }
    /// Every check of the source's authority: those that read storage, then,
    /// holding no I/O, the page, identity and source fences.
    fn checked(&self, calls: &HostCalls, deadline: std::time::Instant) -> Result<(), String> {
        let source = &self.record;
        let owner = &source.recipient.owner;
        if self.identity.current_viewer()?.as_ref() != Some(owner) {
            return Err(UNAVAILABLE.into());
        }
        self.manager
            .host_grants_current(&source.grants, owner)
            .map_err(|_| UNAVAILABLE)?;
        self.agents
            .recipient_current(&source.recipient)
            .map_err(|_| UNAVAILABLE)?;
        calls
            .while_current(source.page, || {
                self.identity.try_commit_as(owner, || {
                    let records = self.sources.records.lock().map_err(|_| UNAVAILABLE)?;
                    let live = records
                        .get(&self.token)
                        .is_some_and(|record| Arc::ptr_eq(record, source));
                    if !live
                        || source.completed.load(Ordering::SeqCst)
                        || self.sources.current(source.epoch).is_err()
                        || self.agents.recipient_live_now(&source.recipient) != Some(true)
                        || wall_ms()? >= source.expires_at
                        || std::time::Instant::now() >= deadline
                    {
                        return Err(UNAVAILABLE.into());
                    }
                    Ok(())
                })
            })
            .map_err(|_| UNAVAILABLE.into())
    }
}

/// One source a confirmed post shared, as the app's trusted read→upload
/// bookkeeping names it beside that upload's receipt.
#[derive(Clone, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Shared {
    managed_source: String,
    url: String,
    sha256: String,
    size: u64,
}

impl Shared {
    fn valid(&self) -> bool {
        uuid::Uuid::parse_str(&self.managed_source)
            .is_ok_and(|uuid| uuid.to_string() == self.managed_source)
            && (1..=8192).contains(&self.url.len())
            && self.sha256.len() == 64
            && self
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            && (1..=super::MAX_RETRIEVED_BYTES as u64).contains(&self.size)
    }
    /// Whether one `imeta` tag of `tags` carries this upload's whole receipt.
    fn attached(&self, tags: &[serde_json::Value]) -> bool {
        let fields = [
            format!("url {}", self.url),
            format!("x {}", self.sha256),
            format!("size {}", self.size),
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
}

/// Completes the sources that `signed`, an event the relay just confirmed for
/// the agent `pubkey` of `owner` in `community`, shared: each stops reading
/// for good and becomes reclaimable by the next save. Only that agent's own
/// sources complete; malformed, oversized or conflicting hints complete none.
pub(crate) fn complete(
    sources: &Sources,
    signed: &serde_json::Value,
    hints: Option<serde_json::Value>,
    pubkey: &str,
    community: &str,
    owner: &str,
) {
    let Some(serde_json::Value::Array(hints)) = hints else {
        return;
    };
    let Some(tags) = signed.get("tags").and_then(serde_json::Value::as_array) else {
        return;
    };
    if hints.len() > SOURCES
        || signed.get("kind").and_then(serde_json::Value::as_u64) != Some(9)
        || signed.get("pubkey").and_then(serde_json::Value::as_str) != Some(pubkey)
    {
        return;
    }
    let mut shared: HashMap<String, Option<Shared>> = HashMap::new();
    for hint in hints {
        let Ok(hint) = serde_json::from_value::<Shared>(hint) else {
            return;
        };
        if !hint.valid() {
            return;
        }
        let matched = hint.attached(tags).then_some(hint.clone());
        shared
            .entry(hint.managed_source)
            .and_modify(|seen| {
                if *seen != matched {
                    *seen = None;
                }
            })
            .or_insert(matched);
    }
    let Ok(records) = sources.records.lock() else {
        return;
    };
    for token in shared
        .into_iter()
        .filter_map(|(token, hint)| hint.map(|_| token))
    {
        if let Some(source) = records.get(&token).filter(|source| {
            source.recipient.pubkey == pubkey
                && source.recipient.relay == community
                && source.recipient.owner == owner
        }) {
            source.completed.store(true, Ordering::SeqCst);
        }
    }
}

/// The source's exact bytes, read through its verified root and the one
/// entry created there, never by following a path.
#[cfg(any(unix, windows))]
fn anchored_read(source: &Source) -> Result<Vec<u8>, String> {
    use sha2::{Digest as _, Sha256};
    use std::io::Read as _;
    // Serializes with cooperative deletion and sweeping; never creates the root.
    let _lock = super::existing_lock(&source.root).map_err(|_| UNAVAILABLE)?;
    let root = open_root(&source.root)?;
    if descriptor_id(&root)? != source.root_id {
        return Err(UNAVAILABLE.into());
    }
    let file = open_child(&root, &source.child)?;
    let anchored = || -> Result<(), String> {
        let metadata = file.metadata().map_err(|_| UNAVAILABLE)?;
        if !private_file(&file)
            || descriptor_id(&file)? != source.file_id
            || entry_id(&root, &source.child)? != source.file_id
            || metadata.len() != source.size
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    };
    anchored()?;
    let mut bytes = Vec::with_capacity(usize::try_from(source.size).map_err(|_| UNAVAILABLE)?);
    (&file)
        .take(source.size + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| UNAVAILABLE)?;
    anchored()?;
    if bytes.len() as u64 != source.size || hex::encode(Sha256::digest(&bytes)) != source.hash {
        return Err(UNAVAILABLE.into());
    }
    Ok(bytes)
}
#[cfg(not(any(unix, windows)))]
fn anchored_read(_: &Source) -> Result<Vec<u8>, String> {
    Err(UNSUPPORTED.into())
}

#[cfg(unix)]
fn private_file(file: &std::fs::File) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    file.metadata().is_ok_and(|metadata| {
        metadata.is_file()
            && metadata.uid() == unsafe { libc::geteuid() }
            && metadata.mode() & 0o077 == 0
            && metadata.nlink() == 1
    })
}

#[cfg(unix)]
fn open_root(root: &Path) -> Result<std::fs::File, String> {
    use std::os::unix::fs::OpenOptionsExt as _;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root)
        .map_err(|_| UNAVAILABLE)?;
    let metadata = file.metadata().map_err(|_| UNAVAILABLE)?;
    {
        use std::os::unix::fs::MetadataExt as _;
        if !metadata.is_dir()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
        {
            return Err(UNAVAILABLE.into());
        }
    }
    Ok(file)
}
#[cfg(not(any(unix, windows)))]
fn open_root(_: &Path) -> Result<std::fs::File, String> {
    Err(UNSUPPORTED.into())
}

#[cfg(unix)]
fn child_name(child: &str) -> Result<std::ffi::CString, String> {
    if child.is_empty() || child.contains('/') || child == "." || child == ".." {
        return Err(UNAVAILABLE.into());
    }
    std::ffi::CString::new(child).map_err(|_| UNAVAILABLE.into())
}

#[cfg(unix)]
fn open_child(root: &std::fs::File, child: &str) -> Result<std::fs::File, String> {
    use std::os::fd::{AsRawFd as _, FromRawFd as _};
    let name = child_name(child)?;
    // SAFETY: `name` is a valid C string and `root` an open directory.
    let fd = unsafe {
        libc::openat(
            root.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(UNAVAILABLE.into());
    }
    // SAFETY: `fd` was just opened and nothing else owns it.
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

#[cfg(unix)]
fn entry_id(root: &std::fs::File, child: &str) -> Result<FileId, String> {
    use std::os::fd::AsRawFd as _;
    let name = child_name(child)?;
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: valid directory descriptor, C string and output buffer.
    let result = unsafe {
        libc::fstatat(
            root.as_raw_fd(),
            name.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result != 0 {
        return Err(UNAVAILABLE.into());
    }
    // SAFETY: fstatat succeeded, so it filled `stat`.
    let stat = unsafe { stat.assume_init() };
    if stat.st_mode & libc::S_IFMT != libc::S_IFREG {
        return Err(UNAVAILABLE.into());
    }
    #[allow(clippy::unnecessary_cast)] // dev_t and ino_t widths vary by platform.
    Ok((stat.st_dev as u64, u128::from(stat.st_ino as u64)))
}
/// Whether `child` is conclusively absent from the open directory.
#[cfg(unix)]
fn entry_absent(root: &std::fs::File, child: &str) -> bool {
    use std::os::fd::AsRawFd as _;
    let Ok(name) = child_name(child) else {
        return false;
    };
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: valid directory descriptor, C string and output buffer.
    let result = unsafe {
        libc::fstatat(
            root.as_raw_fd(),
            name.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    result != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT)
}

#[cfg(unix)]
fn unlink(root: &std::fs::File, child: &str, _: &std::fs::File) -> Result<(), String> {
    use std::os::fd::AsRawFd as _;
    let name = child_name(child)?;
    // SAFETY: valid directory descriptor and C string.
    if unsafe { libc::unlinkat(root.as_raw_fd(), name.as_ptr(), 0) } != 0 {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}

// Windows: the same operations, on handles opened relative to the held root.
// Source files need the private, single-link, plain-file facts of their own
// handle; the root must be effectively private as well.
#[cfg(windows)]
fn private_file(file: &std::fs::File) -> bool {
    super::managed_windows::object(file)
        .is_ok_and(|object| !object.directory() && !object.reparse() && object.links == 1)
        && crate::private_folder::windows::effective_private(file).unwrap_or(false)
}

#[cfg(windows)]
fn open_root(root: &Path) -> Result<std::fs::File, String> {
    let file = super::managed_windows::boundary(root).map_err(|_| UNAVAILABLE)?;
    if !crate::private_folder::windows::effective_private(&file).unwrap_or(false) {
        return Err(UNAVAILABLE.into());
    }
    Ok(file)
}

#[cfg(windows)]
fn open_child(root: &std::fs::File, child: &str) -> Result<std::fs::File, String> {
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_READ, READ_CONTROL,
    };
    // Sharing only reads: a writer or deleter holding the file refuses this
    // open, and none can open it after us until we close.
    super::managed_windows::open_file(
        root,
        child,
        FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL | DELETE,
        FILE_SHARE_READ,
    )
    .map_err(|_| UNAVAILABLE.into())
}

#[cfg(windows)]
fn entry_id(root: &std::fs::File, child: &str) -> Result<FileId, String> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    let entry = super::managed_windows::open_file(
        root,
        child,
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    )
    .map_err(|_| UNAVAILABLE)?;
    let object = super::managed_windows::object(&entry).map_err(|_| UNAVAILABLE)?;
    if object.directory() {
        return Err(UNAVAILABLE.into());
    }
    Ok((object.volume, object.id))
}

#[cfg(windows)]
fn entry_absent(root: &std::fs::File, child: &str) -> bool {
    super::managed_windows::absent(root, child)
}

/// Marks the exact verified handle for deletion; the caller's close and
/// absence check prove it actually went.
#[cfg(windows)]
fn unlink(_: &std::fs::File, _: &str, file: &std::fs::File) -> Result<(), String> {
    super::managed_windows::dispose(file).map_err(|_| UNAVAILABLE.into())
}

#[cfg(not(any(unix, windows)))]
fn entry_id(_: &std::fs::File, _: &str) -> Result<FileId, String> {
    Err(UNSUPPORTED.into())
}

fn descriptor_id(file: &std::fs::File) -> Result<FileId, String> {
    super::handle_identity(file).ok_or_else(|| UNSUPPORTED.into())
}

#[cfg(test)]
#[path = "source_tests.rs"]
pub(crate) mod tests;
