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
    /// Holds the next reclamation after each file it tried, before the next.
    #[cfg(test)]
    pub(crate) reclaiming: Mutex<
        Option<(
            tokio::sync::oneshot::Sender<()>,
            std::sync::mpsc::Receiver<()>,
        )>,
    >,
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
    /// The saver's pass, holding admission and the lock of `dir`, the
    /// directory `root` named when it was locked: removes the files of
    /// completed sources there until `deadline`, then lets `inventory`
    /// account for `dir` and drops the records of files it proves absent.
    /// Only a complete inventory of that same directory, still current at
    /// `root`, counts as absence; a busy, failed or replaced root keeps every
    /// record. Never holds the map during I/O.
    pub(crate) fn reconcile<T>(
        &self,
        root: &Path,
        dir: &std::fs::File,
        deadline: std::time::Instant,
        inventory: impl FnOnce() -> Result<(T, Option<HashSet<FileId>>), String>,
    ) -> Result<T, String> {
        let root_id = descriptor_id(dir)?;
        let retained: Vec<_> = self
            .snapshot()
            .into_iter()
            .filter(|source| source.root == root && source.root_id == root_id)
            .collect();
        self.drop_exact(&self.reclaim(dir, &retained, deadline));
        let (counted, present) = inventory()?;
        if let Some(present) = present {
            let absent: Vec<_> = retained
                .into_iter()
                .filter(|source| !present.contains(&source.file_id))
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
    /// Drops the record of the one file explicit deletion just removed from
    /// the directory `root_id` names.
    pub(crate) fn removed(&self, root: &Path, root_id: Option<FileId>, file_id: Option<FileId>) {
        let (Some(root_id), Some(file_id)) = (root_id, file_id) else {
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
    /// Removes each completed source's own exact file through the held root,
    /// never by following a path, and starts none after `deadline`. Returns
    /// those actually gone. Skips everything while any file read may hold a
    /// path open.
    fn reclaim(
        &self,
        dir: &std::fs::File,
        retained: &[Arc<Source>],
        deadline: std::time::Instant,
    ) -> Vec<Arc<Source>> {
        let completed: Vec<_> = retained
            .iter()
            .filter(|source| source.completed.load(Ordering::SeqCst))
            .collect();
        if completed.is_empty() {
            return vec![];
        }
        let Ok(_reads) = super::FileReadExclusion::new() else {
            return vec![];
        };
        let mut gone = vec![];
        for source in completed {
            if std::time::Instant::now() >= deadline {
                break;
            }
            let exact = super::Exact {
                id: source.file_id,
                size: source.size,
                hash: &source.hash,
                private: true,
            };
            if super::remove_exact(dir, &source.child, &exact, deadline, || {}).is_ok() {
                gone.push(source.clone());
            }
            #[cfg(test)]
            {
                let gate = self.reclaiming.lock().unwrap().take();
                super::gated_work(gate);
            }
        }
        gone
    }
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
    /// The held directory `root` named, where `child` was created.
    pub(crate) dir: &'a std::fs::File,
    pub(crate) child: &'a str,
    pub(crate) file: &'a std::fs::File,
    pub(crate) size: u64,
    pub(crate) hash: &'a str,
    pub(crate) expires_at: u64,
}

impl Issue {
    /// Records the source for `created` as the save's last refusal point:
    /// fresh registry, recipient and root checks first, then, holding no I/O, the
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
        // After every blocking step, so no wait above can hide a replaced
        // root from the path this receipt hands out.
        super::held_current(created.dir, created.root)?;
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
    if !private_root(created.dir) {
        return Err(UNAVAILABLE.into());
    }
    let root_id = descriptor_id(created.dir)?;
    let opened = descriptor_id(created.file)?;
    let exact = super::Exact {
        id: opened,
        size: created.size,
        hash: created.hash,
        private: true,
    };
    super::still_exact(created.dir, created.child, created.file, &exact)
        .map_err(|_| "Managed file changed before its source was recorded")?;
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
    // A known-completed source never reads again: refuse it here rather than
    // let it wait for admission. The reader's own checks still catch a
    // completion that comes after this.
    if record.recipient.pubkey != recipient.pubkey
        || record.recipient.relay != recipient.relay
        || record.completed.load(Ordering::SeqCst)
    {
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
        super::attached(tags, &self.url, &self.sha256, self.size)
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
    let lock = super::existing_lock(&source.root).map_err(|_| UNAVAILABLE)?;
    let root = &lock.root;
    if !private_root(root) || descriptor_id(root)? != source.root_id {
        return Err(UNAVAILABLE.into());
    }
    let exact = super::Exact {
        id: source.file_id,
        size: source.size,
        hash: &source.hash,
        private: true,
    };
    let file = super::open_exact(root, &source.child, &exact, false).map_err(|_| UNAVAILABLE)?;
    let mut bytes = Vec::with_capacity(usize::try_from(source.size).map_err(|_| UNAVAILABLE)?);
    (&file)
        .take(source.size + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| UNAVAILABLE)?;
    super::still_exact(root, &source.child, &file, &exact).map_err(|_| UNAVAILABLE)?;
    if bytes.len() as u64 != source.size || hex::encode(Sha256::digest(&bytes)) != source.hash {
        return Err(UNAVAILABLE.into());
    }
    Ok(bytes)
}
/// Whether the held root is a directory private to this user.
fn private_root(root: &std::fs::File) -> bool {
    #[cfg(unix)]
    {
        super::private_handle(root, true).is_ok()
    }
    #[cfg(windows)]
    {
        crate::private_folder::windows::effective_private(root).unwrap_or(false)
    }
}

fn descriptor_id(file: &std::fs::File) -> Result<FileId, String> {
    super::handle_identity(file).ok_or_else(|| UNSUPPORTED.into())
}

#[cfg(test)]
#[path = "source_tests.rs"]
pub(crate) mod tests;
