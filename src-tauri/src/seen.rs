use crate::identity::IdentityHost;
use nostr::key::PublicKey;
use rusqlite::{params, Connection, TransactionBehavior};
#[cfg(unix)]
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use std::{path::Path, time::Duration};
use tauri::Manager;

fn open_connection(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(path)?;
    connection.busy_timeout(Duration::from_secs(2))?;
    let journal_mode: String = connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    if !journal_mode.eq_ignore_ascii_case("wal") {
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            match connection.execute_batch("PRAGMA journal_mode = WAL;") {
                Ok(()) => break,
                Err(rusqlite::Error::SqliteFailure(code, _))
                    if matches!(
                        code.code,
                        rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                    ) && std::time::Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => return Err(error),
            }
        }
    }
    connection.execute_batch(
        "PRAGMA synchronous = NORMAL;
         CREATE TABLE IF NOT EXISTS seen_marks (
             viewer TEXT NOT NULL,
             mark TEXT NOT NULL,
             PRIMARY KEY (viewer, mark)
         ) WITHOUT ROWID;",
    )?;
    Ok(connection)
}

#[cfg(unix)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    device: u64,
    inode: u64,
}

#[cfg(unix)]
fn file_identity(path: &Path) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::metadata(path).ok()?;
    Some(FileIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
    })
}

#[cfg(unix)]
struct CachedConnection {
    connection: Connection,
    identity: Option<FileIdentity>,
}

#[cfg(unix)]
impl CachedConnection {
    fn open(path: &Path) -> rusqlite::Result<Self> {
        let connection = open_connection(path)?;
        Ok(Self {
            connection,
            identity: file_identity(path),
        })
    }

    fn matches_disk(&self, path: &Path) -> bool {
        match (self.identity, file_identity(path)) {
            (Some(cached), Some(current)) => cached == current,
            _ => false,
        }
    }
}

#[cfg(unix)]
type ConnectionSlot = Arc<Mutex<Option<CachedConnection>>>;

#[cfg(unix)]
#[derive(Clone, Default)]
pub(crate) struct SeenHost {
    connections: Arc<Mutex<HashMap<PathBuf, ConnectionSlot>>>,
}

#[cfg(unix)]
impl SeenHost {
    fn slot(&self, path: &Path) -> Result<ConnectionSlot, String> {
        let mut table = self
            .connections
            .lock()
            .map_err(|_| "Seen storage unavailable".to_string())?;
        Ok(table
            .entry(path.to_path_buf())
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone())
    }

    pub(crate) fn merge(
        &self,
        path: &Path,
        viewer: &str,
        marks: &[String],
    ) -> Result<Vec<String>, String> {
        let slot = self.slot(path)?;
        let mut guard = slot
            .lock()
            .map_err(|_| "Seen storage unavailable".to_string())?;
        let reused = guard
            .as_ref()
            .is_some_and(|cached| cached.matches_disk(path));
        if !reused {
            *guard = Some(CachedConnection::open(path).map_err(|error| error.to_string())?);
        }
        let result = {
            let cached = guard
                .as_mut()
                .ok_or_else(|| "Seen storage unavailable".to_string())?;
            merge_on(&mut cached.connection, viewer, marks)
        };
        match result {
            Ok(values) => Ok(values),
            Err(first_error) if reused => {
                *guard = None;
                let mut fresh = CachedConnection::open(path).map_err(|error| error.to_string())?;
                let retry = merge_on(&mut fresh.connection, viewer, marks);
                match retry {
                    Ok(values) => {
                        *guard = Some(fresh);
                        Ok(values)
                    }
                    Err(_) => Err(first_error.to_string()),
                }
            }
            Err(error) => {
                *guard = None;
                Err(error.to_string())
            }
        }
    }
}

#[cfg(not(unix))]
#[derive(Clone, Default)]
pub(crate) struct SeenHost {
    _private: (),
}

#[cfg(not(unix))]
impl SeenHost {
    pub(crate) fn merge(
        &self,
        path: &Path,
        viewer: &str,
        marks: &[String],
    ) -> Result<Vec<String>, String> {
        let mut connection = open_connection(path).map_err(|error| error.to_string())?;
        merge_on(&mut connection, viewer, marks).map_err(|error| error.to_string())
    }
}

fn merge_on(
    connection: &mut Connection,
    viewer: &str,
    marks: &[String],
) -> rusqlite::Result<Vec<String>> {
    if !marks.is_empty() {
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut insert =
                transaction.prepare_cached("INSERT OR IGNORE INTO seen_marks VALUES (?1, ?2)")?;
            for mark in marks {
                insert.execute(params![viewer, mark])?;
            }
        }
        transaction.commit()?;
    }
    let mut select =
        connection.prepare_cached("SELECT mark FROM seen_marks WHERE viewer = ?1 ORDER BY mark")?;
    let rows = select.query_map([viewer], |row| row.get(0))?;
    rows.collect()
}

#[tauri::command]
pub(crate) async fn seen_merge<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    identity: tauri::State<'_, IdentityHost>,
    seen: tauri::State<'_, SeenHost>,
    viewer: String,
    marks: Vec<String>,
) -> Result<Vec<String>, String> {
    // The launcher forwards the broker's public pin. A development webview
    // uses that identity even when the native key store has a different key.
    let pin = tauri::is_dev()
        .then(|| std::env::var("BUZZ_DEV_VIEWER").ok())
        .flatten();
    let active_viewer = match pin.as_deref().map(str::trim).filter(|pin| !pin.is_empty()) {
        Some(pin) => PublicKey::parse(pin)
            .map_err(|_| "Invalid development account")?
            .to_hex(),
        None => identity.viewer().await?,
    };
    if active_viewer != viewer {
        return Err("Seen account changed".into());
    }
    if marks.iter().any(|key| {
        key.chars().count() > 96
            || !key
                .split_once('/')
                .is_some_and(|(namespace, name)| !namespace.is_empty() && !name.is_empty())
    }) {
        return Err("Invalid Seen mark".into());
    }
    // Worktrees share the development app identifier and file, even when
    // their webviews use different ports. System erase removes this file too.
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let host = seen.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        host.merge(&dir.join("seen.sqlite3"), &viewer, &marks)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::SeenHost;
    use rusqlite::Connection;
    use std::sync::Barrier;

    #[test]
    fn concurrent_worktrees_keep_both_marks_in_their_account() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("seen.sqlite3");
        let first_worktree = SeenHost::default();
        let second_worktree = SeenHost::default();
        let start = Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                start.wait();
                first_worktree
                    .merge(&path, "alice", &["plugin/first".into()])
                    .unwrap();
            });
            start.wait();
            second_worktree
                .merge(&path, "alice", &["plugin/second".into()])
                .unwrap();
        });
        assert_eq!(
            first_worktree.merge(&path, "alice", &[]).unwrap(),
            ["plugin/first", "plugin/second"]
        );
        assert!(first_worktree.merge(&path, "bob", &[]).unwrap().is_empty());
    }

    #[test]
    fn reopens_cleanly_after_disk_erase_and_stays_compatible_with_plain_sqlite_readers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("seen.sqlite3");
        let host = SeenHost::default();

        assert_eq!(
            host.merge(&path, "alice", &["plugin/a".into()]).unwrap(),
            ["plugin/a"]
        );
        assert_eq!(
            host.merge(&path, "alice", &["plugin/b".into()]).unwrap(),
            ["plugin/a", "plugin/b"]
        );

        let reader = Connection::open(&path).unwrap();
        let journal_mode: String = reader
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
        let mut select = reader
            .prepare("SELECT mark FROM seen_marks WHERE viewer = ?1 ORDER BY mark")
            .unwrap();
        let existing: Vec<String> = select
            .query_map(["alice"], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(existing, ["plugin/a", "plugin/b"]);
        drop(select);
        drop(reader);

        std::fs::remove_file(&path).unwrap();
        let _ = std::fs::remove_file(path.with_extension("sqlite3-wal"));
        let _ = std::fs::remove_file(path.with_extension("sqlite3-shm"));

        assert_eq!(
            host.merge(&path, "alice", &["plugin/after-erase".into()])
                .unwrap(),
            ["plugin/after-erase"]
        );
        let after_erase = Connection::open(&path).unwrap();
        let count: i64 = after_erase
            .query_row(
                "SELECT COUNT(*) FROM seen_marks WHERE viewer = 'alice'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1);
        drop(after_erase);

        let replacement = dir.path().join("replacement.sqlite3");
        {
            let replacement_host = SeenHost::default();
            replacement_host
                .merge(&replacement, "alice", &["plugin/replaced".into()])
                .unwrap();
        }
        let _ = std::fs::remove_file(path.with_extension("sqlite3-wal"));
        let _ = std::fs::remove_file(path.with_extension("sqlite3-shm"));
        std::fs::rename(&replacement, &path).unwrap();
        assert_eq!(
            host.merge(&path, "alice", &[]).unwrap(),
            ["plugin/replaced"]
        );
    }
}
