//! Files a bundled plugin granted `host.fileWrites` changes, with the user's
//! own access.
//! No write follows a link: a symlink or Windows reparse point at the
//! path, or at any folder above it, is refused, so a link someone planted
//! can't send a write elsewhere. Only a copy's source with `follow_from` is
//! read through links, as `readFile` reads. Every write goes to a new temp file beside
//! its target, which then replaces or joins it whole. Writes take no
//! timeout: one that detached could land after its caller let go of a lock.
use super::{bounded, locate, READS};
use crate::managed::is_link;
use crate::{with_manager, PluginManager};
use buzzodz_plugins::HostGrants;
use std::path::{Component, Path, PathBuf};

/// The largest file a plugin writes: its bytes come over IPC as JSON, and
/// Codex writes only small settings and markers.
const MAX_WRITE_BYTES: usize = 4 * 1024 * 1024;

/// Whether a plugin at `revision` with `grants` may write files: only a
/// bundled one that declares `host.fileWrites`. The one place the permission
/// is decided.
fn writes_granted(grants: &HostGrants, revision: &str) -> bool {
    grants.file_writes && revision == "bundled"
}

async fn granted(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
) -> Result<HostGrants, String> {
    let lookup = revision.clone();
    let grants = with_manager(manager, move |manager| manager.host_grants(&id, &lookup)).await?;
    if writes_granted(&grants, &revision) {
        Ok(grants)
    } else {
        Err("File writes are not granted".into())
    }
}

/// `path`, absolute or `~/…`, written plainly.
fn writable(path: &str) -> Result<PathBuf, String> {
    let full = locate(path, None)?;
    plain(&full)?;
    Ok(full)
}

/// Refuses a `.` or `..` part, an empty one, or a separator at the end: the
/// OS would resolve those after the checks here, so `link/` could name what
/// the link names, and `missing/../link` the link past a walk that stopped
/// at `missing`.
pub(super) fn plain(path: &Path) -> Result<(), String> {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    let text = text.replace('/', "\\");
    #[cfg(windows)]
    let (text, separator) = (text.strip_prefix(r"\\?\").unwrap_or(&text), '\\');
    #[cfg(unix)]
    let separator = '/';
    let mut parts = text.split(separator);
    // An absolute path starts with an empty part before its root.
    parts.next();
    if parts.any(|part| part.is_empty() || part == "." || part == "..") {
        return Err(format!("Cannot use {}", path.display()));
    }
    Ok(())
}

/// Refuses `path` when it, or a folder above it, is a link, or when it isn't
/// written plainly. Parts that don't exist yet are fine. Inside Buzz's data folder, only the parts below the
/// folder that holds it are checked, as `private_folder::make` does, so a
/// link the user or Windows put above it doesn't stop every write there.
pub(super) fn refuse_links(path: &Path) -> Result<(), String> {
    plain(path)?;
    let base = crate::managed::root("")
        .ok()
        .filter(|data| inside(data, path))
        .and_then(|data| data.parent().map(Path::to_path_buf));
    refuse_links_below(base.as_deref(), path)
}

/// Whether `path` is in `data`, with no `..` to lead back out.
fn inside(data: &Path, path: &Path) -> bool {
    path.starts_with(data) && !path.components().any(|part| part == Component::ParentDir)
}

fn refuse_links_below(base: Option<&Path>, path: &Path) -> Result<(), String> {
    let (mut at, rest) = match base {
        Some(base) => (base.to_path_buf(), path.strip_prefix(base).unwrap_or(path)),
        None => (PathBuf::new(), path),
    };
    for part in rest.components() {
        at.push(part);
        if matches!(part, Component::Prefix(_) | Component::RootDir) {
            continue;
        }
        match at.symlink_metadata() {
            Ok(metadata) if is_link(&metadata) => {
                return Err(format!("{} is a link", at.display()));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

/// Makes `path`'s folder, refusing links in it before and after.
fn folder_for(path: &Path) -> Result<&Path, String> {
    let parent = path.parent().ok_or("No folder")?;
    refuse_links(parent)?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    refuse_links(parent)?;
    Ok(parent)
}

/// A temp file beside a target, removed when dropped however the write
/// ended, so a sign-in it carries is never left behind.
struct Temp(PathBuf);

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// A new temp file beside `path` holding `bytes`, with `modified` if given.
/// On Unix it is user-only from creation, so a sign-in it carries is never
/// readable by others.
fn temp_beside(
    path: &Path,
    mut bytes: impl std::io::Read,
    modified: Option<std::time::SystemTime>,
) -> Result<Temp, String> {
    let parent = folder_for(path)?;
    let name = path.file_name().ok_or("No file name")?.to_string_lossy();
    let temp = Temp(parent.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4().simple())));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    (|| {
        let mut file = options.open(&temp.0)?;
        std::io::copy(&mut bytes, &mut file)?;
        if let Some(modified) = modified {
            file.set_times(std::fs::FileTimes::new().set_modified(modified))?;
        }
        file.sync_all()
    })()
    .map_err(|error| error.to_string())?;
    Ok(temp)
}

/// Replaces `path` with `temp`, or with `no_clobber` adds it only when
/// nothing is at `path`, returning whether it did. With `replace_link`, a
/// link at `path` itself is replaced, never followed. With `unchanged`, it
/// replaces `path` only while it keeps that size and time, else returns
/// `false`.
fn publish(
    temp: Temp,
    path: &Path,
    no_clobber: bool,
    replace_link: bool,
    unchanged: Option<&Unchanged>,
) -> Result<bool, String> {
    // `refuse_links` checks the path's own parts too; a replaced link's parent
    // doesn't, so the path is checked here.
    plain(path)?;
    refuse_links(if replace_link {
        path.parent().ok_or("No folder")?
    } else {
        path
    })?;
    if no_clobber {
        match std::fs::hard_link(&temp.0, path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    } else {
        // As late as a plain rename allows: a write landing after this still
        // wins the race.
        if let Some(Unchanged { size, mtime_ms }) = unchanged {
            let now = std::fs::metadata(path).ok();
            if !now.is_some_and(|now| {
                now.len() == *size && super::transcripts::ms(now.modified()) == *mtime_ms
            }) {
                return Ok(false);
            }
        }
        std::fs::rename(&temp.0, path)
            .map(|()| true)
            .map_err(|error| error.to_string())
    }
}

/// Whether something that isn't a regular file is at `path`.
fn not_a_file(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|metadata| is_link(&metadata) || !metadata.is_file())
}

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_WRITE_BYTES {
        return Err("The file is too large".into());
    }
    if not_a_file(path) {
        return Err(format!("{} is not a file", path.display()));
    }
    let temp = temp_beside(path, bytes, None)?;
    publish(temp, path, false, false, None).map(drop)
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CopyOptions {
    #[serde(default)]
    keep_mtime: bool,
    #[serde(default)]
    no_clobber: bool,
    #[serde(default)]
    ensure_trailing_newline: bool,
    /// A link at `to` itself is replaced by the copy, never followed, as
    /// `mv -f -h` does; a link above it is still refused.
    #[serde(default)]
    replace_link: bool,
    /// `from`, and any folder above it, may be a link: it is read as the file
    /// it resolves to, as `readFile` reads. That file itself is still opened
    /// without following a link.
    #[serde(default)]
    follow_from: bool,
    /// `to` is replaced only while it still has this size and time, as its
    /// last `stat` showed; otherwise the copy returns `false`.
    #[serde(default)]
    unchanged: Option<Unchanged>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Unchanged {
    size: u64,
    mtime_ms: f64,
}

fn copy_file(from: &Path, to: &Path, options: &CopyOptions) -> Result<bool, String> {
    // `refuse_links` checks the path's own parts too; a replaced link's parent
    // doesn't, so the path is checked here.
    plain(to)?;
    refuse_links(if options.replace_link {
        to.parent().ok_or("No folder")?
    } else {
        to
    })?;
    let named;
    let from = if options.follow_from {
        named = from
            .canonicalize()
            .map_err(|error| format!("{}: {error}", from.display()))?;
        &named
    } else {
        from
    };
    refuse_links(from)?;
    let at_to = to.symlink_metadata();
    let link_at_to = at_to.as_ref().is_ok_and(is_link);
    if !(options.replace_link && link_at_to) && not_a_file(to) {
        return Err(format!("{} is not a file", to.display()));
    }
    if options.no_clobber && at_to.is_ok() {
        return Ok(false);
    }
    let (file, modified) = open_plain(from)?;
    let source = FinishLine {
        file,
        finish: options.ensure_trailing_newline,
        last: None,
    };
    let temp = temp_beside(to, source, options.keep_mtime.then_some(modified))?;
    publish(
        temp,
        to,
        options.no_clobber,
        options.replace_link,
        options.unchanged.as_ref(),
    )
}

/// `file`'s bytes, then with `finish` a newline when the last byte read
/// ended an unfinished line, so the choice follows what was actually copied.
struct FinishLine {
    file: std::fs::File,
    finish: bool,
    last: Option<u8>,
}

impl std::io::Read for FinishLine {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.file.read(buf)?;
        if read > 0 {
            self.last = Some(buf[read - 1]);
            return Ok(read);
        }
        if buf.is_empty() || !(self.finish && self.last.is_some_and(|byte| byte != b'\n')) {
            return Ok(0);
        }
        self.finish = false;
        buf[0] = b'\n';
        Ok(1)
    }
}

/// The regular file at `path` and its modification time, opened without
/// following a link or waiting on a FIFO, and checked on the open file, so
/// nothing swapped in after a check is read instead. Copies stream it, so a
/// long rollout has no size cap.
fn open_plain(path: &Path) -> Result<(std::fs::File, std::time::SystemTime), String> {
    let failed = |error: std::io::Error| match error.kind() {
        std::io::ErrorKind::NotFound => format!("{}: No such file", path.display()),
        _ => error.to_string(),
    };
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        libc::O_NOFOLLOW | libc::O_NONBLOCK,
    );
    // FILE_FLAG_OPEN_REPARSE_POINT: a link opens as itself, and fails the
    // check below.
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::custom_flags(&mut options, 0x0020_0000);
    let file = options.open(path).map_err(|error| {
        #[cfg(unix)]
        if error.raw_os_error() == Some(libc::ELOOP) {
            return format!("{} is not a file", path.display());
        }
        failed(error)
    })?;
    let metadata = file.metadata().map_err(failed)?;
    if crate::managed::is_link(&metadata) || !metadata.is_file() {
        return Err(format!("{} is not a file", path.display()));
    }
    let modified = metadata.modified().map_err(|error| error.to_string())?;
    Ok((file, modified))
}

/// Removes the regular file at `path`; nothing there is not an error.
fn remove(path: &Path) -> Result<(), String> {
    refuse_links(path)?;
    match path.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
        Ok(metadata) if metadata.is_file() => {
            std::fs::remove_file(path).map_err(|error| error.to_string())
        }
        Ok(_) => Err(format!("{} is not a file", path.display())),
    }
}

/// Deletes `path`, a link itself or a folder and everything in it, when it is
/// one of the private folders `owned` directly in `data` or inside one.
fn delete_private(data: &Path, owned: &[String], path: &Path) -> Result<(), String> {
    plain(path)?;
    let outside = || format!("{} is not in a private folder", path.display());
    let rest = path.strip_prefix(data).map_err(|_| outside())?;
    let Some(Component::Normal(name)) = rest.components().next() else {
        return Err(outside());
    };
    if !owned.iter().any(|owned| name == owned.as_str()) {
        return Err(outside());
    }
    let folder = data.join(name);
    refuse_links(path.parent().ok_or_else(outside)?)?;
    // The private folder itself must be real: a link there, even a dangling
    // one, is refused rather than followed or ignored.
    match folder.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
        Ok(metadata) if is_link(&metadata) || !metadata.is_dir() => return Err(outside()),
        Ok(_) => {}
    }
    if !crate::private_folder::is_private(&folder)? {
        return Err(outside());
    }
    match path.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
        // Never into a link: it goes, and what it names stays.
        Ok(metadata) if is_link(&metadata) || !metadata.is_dir() => remove_entry(path, &metadata),
        Ok(_) => std::fs::remove_dir_all(path).map_err(|error| error.to_string()),
    }
}

fn remove_entry(path: &Path, metadata: &std::fs::Metadata) -> Result<(), String> {
    // A Windows directory link or junction is removed as a folder.
    #[cfg(windows)]
    let folder = {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
        metadata.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0
    };
    #[cfg(unix)]
    let folder = {
        let _ = metadata;
        false
    };
    let result = if folder {
        std::fs::remove_dir(path)
    } else {
        std::fs::remove_file(path)
    };
    result.map_err(|error| error.to_string())
}

/// Makes `path` a link to the folder or file `target`, unless something is
/// already there. On Windows, where file links need Developer Mode, only a
/// folder can be linked, with a junction.
fn link(target: &Path, path: &Path) -> Result<(), String> {
    folder_for(path)?;
    if path.symlink_metadata().is_ok() {
        return Err(format!("{} is already there", path.display()));
    }
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(target, path);
    #[cfg(windows)]
    let made = if target.is_dir() {
        junction::create(target, path)
    } else {
        return Err("Windows links only folders".into());
    };
    made.map_err(|error| error.to_string())
}

/// Writes `bytes` to `path`, replacing it whole, for a plugin granted file
/// writes.
#[tauri::command]
pub(crate) async fn plugin_host_write_file(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    granted(manager, id, revision).await?;
    let file = writable(&path)?;
    bounded(&READS, move || write_file(&file, &bytes)).await
}

/// Copies `from` to `to`, for a plugin granted file writes; `false` when
/// `noClobber` found a file there.
#[tauri::command]
pub(crate) async fn plugin_host_copy_file(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    from: String,
    to: String,
    options: Option<CopyOptions>,
) -> Result<bool, String> {
    granted(manager, id, revision).await?;
    let (from, to) = (writable(&from)?, writable(&to)?);
    let options = options.unwrap_or_default();
    bounded(&READS, move || copy_file(&from, &to, &options)).await
}

/// Removes a file, for a plugin granted file writes.
#[tauri::command]
pub(crate) async fn plugin_host_remove_file(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
) -> Result<(), String> {
    granted(manager, id, revision).await?;
    let file = writable(&path)?;
    bounded(&READS, move || remove(&file)).await
}

/// Deletes anything inside the private folders a plugin granted file writes
/// declares, or one whole.
#[tauri::command]
pub(crate) async fn plugin_host_delete_private(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    path: String,
) -> Result<(), String> {
    let owned = granted(manager, id, revision).await?.private_folders;
    let target = writable(&path)?;
    let data = crate::managed::root("")?;
    bounded(&READS, move || delete_private(&data, &owned, &target)).await
}

/// Links `path` to `target`, for a plugin granted file writes.
#[tauri::command]
pub(crate) async fn plugin_host_link(
    manager: tauri::State<'_, PluginManager>,
    id: String,
    revision: String,
    target: String,
    path: String,
) -> Result<(), String> {
    granted(manager, id, revision).await?;
    let (target, path) = (writable(&target)?, writable(&path)?);
    bounded(&READS, move || link(&target, &path)).await
}

#[cfg(test)]
#[path = "writes_tests.rs"]
mod tests;
