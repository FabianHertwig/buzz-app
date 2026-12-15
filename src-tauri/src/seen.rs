use crate::identity::IdentityHost;
use nostr::key::PublicKey;
use rusqlite::{params, Connection, TransactionBehavior};
use std::{path::Path, time::Duration};
use tauri::Manager;

#[tauri::command]
pub(crate) async fn seen_merge<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    identity: tauri::State<'_, IdentityHost>,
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
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        merge(&dir.join("seen.sqlite3"), &viewer, &marks).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn merge(path: &Path, viewer: &str, marks: &[String]) -> rusqlite::Result<Vec<String>> {
    let mut db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(2))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS seen_marks (
            viewer TEXT NOT NULL,
            mark TEXT NOT NULL,
            PRIMARY KEY (viewer, mark)
        ) WITHOUT ROWID;",
    )?;
    if !marks.is_empty() {
        let write = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut insert = write.prepare("INSERT OR IGNORE INTO seen_marks VALUES (?1, ?2)")?;
            for mark in marks {
                insert.execute(params![viewer, mark])?;
            }
        }
        write.commit()?;
    }
    let mut select = db.prepare("SELECT mark FROM seen_marks WHERE viewer = ?1 ORDER BY mark")?;
    let rows = select.query_map([viewer], |row| row.get(0))?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::merge;
    use std::sync::Barrier;

    #[test]
    fn concurrent_worktrees_keep_both_marks_in_their_account() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("seen.sqlite3");
        let start = Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                start.wait();
                merge(&path, "alice", &["plugin/first".into()]).unwrap();
            });
            start.wait();
            merge(&path, "alice", &["plugin/second".into()]).unwrap();
        });
        assert_eq!(
            merge(&path, "alice", &[]).unwrap(),
            ["plugin/first", "plugin/second"]
        );
        assert!(merge(&path, "bob", &[]).unwrap().is_empty());
    }
}
