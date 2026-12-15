//! Local diagnostics. The persisted schema accepts only fixed labels and host measurements.
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, MutexGuard, OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const CAPACITY: usize = 400;
const MAX_BYTES: usize = 60 * 1024;
const MERGE_WINDOW_MS: u64 = 10 * 60 * 1000;
const FLUSH_INTERVAL: Duration = Duration::from_secs(5);
const FILE_NAME: &str = "relay-failures.jsonl";
static RECORD: OnceLock<Record> = OnceLock::new();

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    WindowRead,
    WindowSend,
    AgentRelay,
    Auth,
    Socket,
    HostProcess,
    WebProcess,
    App,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Outcome {
    Failed,
    Network,
    Timeout,
    Refused,
    RateLimited,
    ClientError,
    ServerError,
    UnexpectedStatus,
    Closed,
    Capacity,
    Terminated,
    Started,
    Stopped,
    Panic,
}

pub(crate) fn http_failure(status: u16) -> Option<Outcome> {
    match status {
        200..=299 => None,
        401 | 403 => Some(Outcome::Refused),
        408 | 504 => Some(Outcome::Timeout),
        429 => Some(Outcome::RateLimited),
        400..=499 => Some(Outcome::ClientError),
        500..=599 => Some(Outcome::ServerError),
        _ => Some(Outcome::UnexpectedStatus),
    }
}

pub(crate) fn transport_failure(error: &reqwest::Error) -> Outcome {
    if error.is_timeout() {
        Outcome::Timeout
    } else {
        Outcome::Network
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    kind: Kind,
    outcome: Outcome,
    first_ms: u64,
    last_ms: u64,
    count: u32,
}

impl Entry {
    fn new(kind: Kind, outcome: Outcome) -> Self {
        let now = unix_ms();
        Self {
            kind,
            outcome,
            first_ms: now,
            last_ms: now,
            count: 1,
        }
    }

    fn valid(&self) -> bool {
        self.count > 0 && self.last_ms >= self.first_ms
    }
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

#[derive(Serialize)]
struct Snapshot {
    last_flush_ms: u64,
}

#[derive(Default)]
struct Ring(VecDeque<Entry>);

impl Ring {
    fn record(&mut self, mut entry: Entry) {
        // Preserve each lifecycle boundary, including multiple starts in quick succession.
        if matches!(entry.kind, Kind::App | Kind::WebProcess) {
            self.push(entry);
            return;
        }
        let matching = self
            .0
            .iter()
            .enumerate()
            .rev()
            .take_while(|(_, like)| !matches!(like.kind, Kind::App | Kind::WebProcess))
            .find(|(_, like)| {
                like.kind == entry.kind
                    && like.outcome == entry.outcome
                    && entry.first_ms >= like.last_ms
                    && entry.first_ms - like.last_ms <= MERGE_WINDOW_MS
            })
            .map(|(index, _)| index);
        if let Some(like) = matching.and_then(|index| self.0.remove(index)) {
            entry.first_ms = like.first_ms;
            entry.count = like.count.saturating_add(1);
        }
        self.push(entry);
    }

    fn push(&mut self, entry: Entry) {
        if self.0.len() == CAPACITY {
            self.0.pop_front();
        }
        self.0.push_back(entry);
    }

    fn load(path: &Path) -> io::Result<Self> {
        let file = match private_options().read(true).open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(error) => return Err(error),
        };
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o777 != 0o600 {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        let mut bytes = Vec::new();
        file.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes)?;
        let mut ring = Self::default();
        if bytes.len() <= MAX_BYTES {
            for line in bytes.split(|byte| *byte == b'\n') {
                if let Ok(entry) = serde_json::from_slice::<Entry>(line) {
                    if entry.valid() {
                        ring.push(entry);
                    }
                }
            }
        }
        Ok(ring)
    }

    fn write(&self, mut output: impl Write, last_flush_ms: u64) -> io::Result<()> {
        let header = serde_json::to_vec(&Snapshot { last_flush_ms })?;
        let mut remaining = MAX_BYTES - header.len() - 1;
        let mut lines = Vec::with_capacity(self.0.len());
        for entry in self.0.iter().rev() {
            let line = serde_json::to_vec(entry)?;
            if line.len() + 1 > remaining {
                break;
            }
            remaining -= line.len() + 1;
            lines.push(line);
        }
        output.write_all(&header)?;
        output.write_all(b"\n")?;
        for line in lines.iter().rev() {
            output.write_all(line)?;
            output.write_all(b"\n")?;
        }
        Ok(())
    }
}

struct Record {
    ring: Mutex<Ring>,
    dirty: AtomicBool,
    writing: Mutex<()>,
    path: PathBuf,
    // A second host that uses the same app-data directory cannot replace our snapshot.
    _lease: File,
}

impl Record {
    fn open(directory: &Path) -> io::Result<Self> {
        fs::create_dir_all(directory)?;
        let path = directory.join(FILE_NAME);
        let lease = private_options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.with_extension("lock"))?;
        if !lease.metadata()?.is_file() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        fs2::FileExt::try_lock_exclusive(&lease)?;
        let ring = Ring::load(&path)?;
        Ok(Self {
            ring: Mutex::new(ring),
            dirty: AtomicBool::new(false),
            writing: Mutex::new(()),
            path,
            _lease: lease,
        })
    }

    fn append(&self, kind: Kind, outcome: Outcome, wait: bool) {
        if let Some(mut ring) = lock(&self.ring, wait) {
            ring.record(Entry::new(kind, outcome));
            self.dirty.store(true, Ordering::Relaxed);
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn page_terminated(&self) {
        self.append(Kind::WebProcess, Outcome::Terminated, true);
        self.save(true);
    }

    fn page_started(&self) {
        let mut ring = self
            .ring
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let follows_end = ring
            .0
            .iter()
            .rev()
            .find(|entry| entry.kind == Kind::WebProcess)
            .is_some_and(|entry| entry.outcome == Outcome::Terminated);
        ring.record(Entry::new(Kind::WebProcess, Outcome::Started));
        self.dirty.store(true, Ordering::Relaxed);
        drop(ring);
        if follows_end {
            self.save(true);
        }
    }

    fn save(&self, wait: bool) {
        let Some(_writing) = lock(&self.writing, wait) else {
            return;
        };
        let Some(ring) = lock(&self.ring, wait) else {
            return;
        };
        if !self.dirty.swap(false, Ordering::Relaxed) {
            return;
        }
        let last_flush_ms = unix_ms();
        let snapshot = Ring(ring.0.clone());
        drop(ring);
        if self.write(&snapshot, last_flush_ms).is_err() {
            self.dirty.store(true, Ordering::Relaxed);
        }
    }

    fn write(&self, snapshot: &Ring, last_flush_ms: u64) -> io::Result<()> {
        let staged = self.path.with_extension("jsonl.tmp");
        // The lease makes this name safe to reuse after an interrupted write.
        match fs::remove_file(&staged) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let mut file = private_options()
            .write(true)
            .create_new(true)
            .open(&staged)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        snapshot.write(&mut file, last_flush_ms)?;
        file.sync_all()?;
        drop(file);
        fs::rename(staged, &self.path)
    }
}

fn private_options() -> OpenOptions {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut options = OpenOptions::new();
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        options
    }
    #[cfg(not(unix))]
    OpenOptions::new()
}

fn lock<T>(mutex: &Mutex<T>, wait: bool) -> Option<MutexGuard<'_, T>> {
    if wait {
        return Some(
            mutex
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
    }
    match mutex.try_lock() {
        Ok(guard) => Some(guard),
        Err(std::sync::TryLockError::Poisoned(error)) => Some(error.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => None,
    }
}

const OPT_IN: &str = "BUZZ_HOST_FAILURE_RECORD";

pub(crate) fn start<R: tauri::Runtime>(app: &tauri::App<R>) {
    use tauri::Manager;

    if !cfg!(target_os = "macos") || tauri::is_dev() || cfg!(debug_assertions) {
        return;
    }
    let result = start_if_allowed(
        app.package_info().version.pre.as_str(),
        std::env::var_os(OPT_IN).as_deref(),
        has_developer_id_signature,
        || {
            let directory = app.path().app_data_dir().map_err(io::Error::other)?;
            start_at(&directory)
        },
    );
    if result.is_err() {
        eprintln!("Could not start the host failure record");
    }
}

fn start_if_allowed(
    prerelease: &str,
    opt_in: Option<&OsStr>,
    signed: impl FnOnce() -> bool,
    start: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    if opt_in == Some(OsStr::new("1")) && crate::release_version::is_beta(prerelease) && signed() {
        return start();
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn has_developer_id_signature() -> bool {
    use security_framework::os::macos::code_signing::{Flags, SecCode, SecRequirement};

    // Check the running code. A local release build can set a Beta version too.
    let Ok(requirement) = concat!(
        "anchor apple generic ",
        "and certificate 1[field.1.2.840.113635.100.6.2.6] exists ",
        "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
    )
    .parse::<SecRequirement>() else {
        return false;
    };
    SecCode::for_self(Flags::NONE)
        .and_then(|code| code.check_validity(Flags::NONE, &requirement))
        .is_ok()
}

#[cfg(not(target_os = "macos"))]
fn has_developer_id_signature() -> bool {
    false
}

fn start_at(directory: &Path) -> io::Result<()> {
    if RECORD.get().is_some() || RECORD.set(Record::open(directory)?).is_err() {
        return Ok(());
    }
    let record = RECORD.get().expect("failure record initialized");
    record.append(Kind::App, Outcome::Started, true);
    record.save(true);
    std::thread::Builder::new()
        .name("host-failure-record".into())
        .spawn(move || loop {
            std::thread::sleep(FLUSH_INTERVAL);
            record.save(true);
        })?;
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        // A panic may start while this thread already holds either lock.
        record.append(Kind::App, Outcome::Panic, false);
        record.save(false);
        previous(info);
    }));
    Ok(())
}

pub(crate) fn record(kind: Kind, outcome: Outcome) {
    if let Some(record) = RECORD.get() {
        record.append(kind, outcome, true);
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn page_terminated() {
    if let Some(record) = RECORD.get() {
        record.page_terminated();
    }
}

pub(crate) fn page_started() {
    if let Some(record) = RECORD.get() {
        record.page_started();
    }
}

pub(crate) fn save() {
    if let Some(record) = RECORD.get() {
        record.save(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: Kind, outcome: Outcome, at: u64) -> Entry {
        Entry {
            kind,
            outcome,
            first_ms: at,
            last_ms: at,
            count: 1,
        }
    }

    #[test]
    fn disabled_launches_never_enter_writer_setup() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("app-data");
        start_if_allowed("beta.1", None, || true, || start_at(&path)).unwrap();
        assert!(!path.exists());
        assert!(RECORD.get().is_none());

        let flag = Some(OsStr::new("1"));
        for (prerelease, opt_in) in [
            ("beta.1", None),
            ("beta.1", Some(OsStr::new("0"))),
            ("", flag),
            ("preview.1", flag),
            ("beta.0", flag),
        ] {
            start_if_allowed(
                prerelease,
                opt_in,
                || panic!("disabled launches must not validate the signature"),
                || panic!("disabled launches must not start the writer"),
            )
            .unwrap();
        }
    }

    #[test]
    fn only_an_opted_in_beta_with_a_valid_signature_reaches_setup() {
        let started = std::cell::Cell::new(false);
        let flag = Some(OsStr::new("1"));
        start_if_allowed("beta.1", flag, || false, || panic!("unsigned build")).unwrap();
        start_if_allowed(
            "beta.12",
            flag,
            || true,
            || {
                started.set(true);
                Ok(())
            },
        )
        .unwrap();
        assert!(started.get());
    }

    #[test]
    fn merges_within_window_and_restores_the_newest_bounded_rows() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(FILE_NAME);
        let mut ring = Ring::default();
        let first = entry(Kind::WindowRead, Outcome::Timeout, 1);
        ring.record(first);
        ring.record(entry(Kind::Socket, Outcome::Closed, 2));
        ring.record(entry(
            Kind::WindowRead,
            Outcome::Timeout,
            MERGE_WINDOW_MS + 1,
        ));
        assert_eq!(ring.0.back().unwrap().first_ms, 1);
        assert_eq!(ring.0.back().unwrap().count, 2);
        ring.record(entry(
            Kind::WindowRead,
            Outcome::Timeout,
            2 * MERGE_WINDOW_MS + 2,
        ));
        assert_eq!(ring.0.len(), 3);

        for n in 0..CAPACITY as u64 + 1 {
            ring.record(entry(
                Kind::App,
                Outcome::Started,
                u64::MAX - CAPACITY as u64 + n,
            ));
        }
        let record = Record::open(directory.path()).unwrap();
        record.write(&ring, u64::MAX).unwrap();
        assert!(fs::metadata(&path).unwrap().len() <= MAX_BYTES as u64);
        let restored = Ring::load(&path).unwrap();
        assert_eq!(restored.0.len(), CAPACITY);
        assert_eq!(restored.0.back().unwrap().last_ms, u64::MAX);
        assert_eq!(
            restored.0.front().unwrap().first_ms,
            u64::MAX - CAPACITY as u64 + 1
        );
    }

    #[test]
    fn persists_page_and_host_lifecycle_boundaries_across_open() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(FILE_NAME);
        {
            let record = Record::open(directory.path()).unwrap();
            record.append(Kind::App, Outcome::Started, true);
            record.page_started();
            record.page_terminated();
            assert_eq!(
                Ring::load(&path).unwrap().0.back().unwrap().outcome,
                Outcome::Terminated,
            );
            record.page_started();
            assert_eq!(
                Ring::load(&path).unwrap().0.back().unwrap().outcome,
                Outcome::Started,
            );
            record.append(Kind::App, Outcome::Stopped, true);
            record.save(true);
        }

        let record = Record::open(directory.path()).unwrap();
        record.append(Kind::App, Outcome::Started, true);
        record.save(true);
        record.append(Kind::WindowRead, Outcome::Failed, true);
        drop(record); // An abrupt exit could lose the pending failure.

        let text = fs::read_to_string(&path).unwrap();
        let header: serde_json::Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
        let saved = Ring::load(&path).unwrap();
        let lifecycle: Vec<_> = saved
            .0
            .iter()
            .map(|entry| (entry.kind, entry.outcome))
            .collect();
        assert_eq!(
            lifecycle,
            [
                (Kind::App, Outcome::Started),
                (Kind::WebProcess, Outcome::Started),
                (Kind::WebProcess, Outcome::Terminated),
                (Kind::WebProcess, Outcome::Started),
                (Kind::App, Outcome::Stopped),
                (Kind::App, Outcome::Started),
            ]
        );
        assert!(header["last_flush_ms"].as_u64().unwrap() >= saved.0.back().unwrap().last_ms);
    }

    #[cfg(unix)]
    #[test]
    fn owner_can_read_the_record_and_other_users_have_no_file_permissions() {
        use std::os::unix::fs::PermissionsExt;

        // No performance capture or window state is running.
        let directory = tempfile::tempdir().unwrap();
        let record = Record::open(directory.path()).unwrap();
        record.append(Kind::App, Outcome::Started, true);
        record.save(true);
        record.append(Kind::WindowRead, Outcome::Failed, true);
        record.save(true);
        let path = directory.path().join(FILE_NAME);
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(Ring::load(&path).unwrap().0.len(), 2);
    }

    #[test]
    fn reload_rejects_free_text_and_does_not_adopt_an_oversize_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(FILE_NAME);
        let mut file = private_options()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        writeln!(
            file,
            r#"{{"kind":"window_read","outcome":"https://example.org","first_ms":1,"last_ms":1,"count":1}}"#
        ).unwrap();
        assert!(Ring::load(&path).unwrap().0.is_empty());
        file.set_len((MAX_BYTES + 1) as u64).unwrap();
        assert!(Ring::load(&path).unwrap().0.is_empty());
    }
}
