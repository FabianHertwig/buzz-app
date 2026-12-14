//! Unpacks a downloaded `.tar.gz` release into a fresh folder, refusing any
//! entry that could land outside it or that Windows can't hold. The caller
//! streams the download through here and renames the folder into place.
use std::collections::HashSet;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};

/// Total bytes a package may unpack to; Codex unpacks to about 630 MB.
pub(crate) const MAX_UNPACKED: u64 = 2 << 30;
/// Entries a package may hold; Codex has about 55.
pub(crate) const MAX_ENTRIES: usize = 1_000;
/// What tar may read between one entry's contents and the next's: padding,
/// headers and extension metadata such as long names, which tar reads into
/// memory whole.
const BETWEEN: u64 = 64 * 1024;

/// Unpacks the package at `archive` into `staging` and moves it to `version`
/// once `entry` inside it is a regular file. A `version` another build put in
/// place first counts as installed when `installed` says so.
pub(crate) fn place(
    archive: &Path,
    staging: &Path,
    version: &Path,
    entry: &Path,
    installed: impl Fn() -> bool,
) -> Result<&'static str, String> {
    let file = fs::File::open(archive).map_err(io_error)?;
    unpack(io::BufReader::new(file), staging)?;
    if !fs::symlink_metadata(staging.join(entry)).is_ok_and(|m| m.is_file()) {
        return Err("The package holds no program".into());
    }
    match fs::rename(staging, version) {
        Ok(()) => Ok("installed"),
        Err(_) if installed() => Ok("already-installed"),
        Err(error) => Err(io_error(error)),
    }
}

/// Unpacks gzip-compressed tar `source` into `dest`, which must not exist yet.
pub(crate) fn unpack(source: impl Read, dest: &Path) -> Result<(), String> {
    unpack_within(source, dest, MAX_UNPACKED, MAX_ENTRIES)
}

fn unpack_within(
    source: impl Read,
    dest: &Path,
    max_bytes: u64,
    max_entries: usize,
) -> Result<(), String> {
    fs::create_dir(dest).map_err(|error| format!("Couldn't create {}: {error}", dest.display()))?;
    let budget = std::rc::Rc::new(Budget::default());
    budget.left.set(BETWEEN);
    let mut archive = tar::Archive::new(Budgeted {
        inner: flate2::read::GzDecoder::new(source),
        budget: budget.clone(),
    });
    let too_large = || "The package unpacks to more than Buzz allows".to_string();
    let bad = |error: io::Error| {
        if budget.over.get() {
            too_large()
        } else {
            bad(error)
        }
    };
    let mut seen = HashSet::new();
    let mut total = 0u64;
    let entries = archive.entries().map_err(bad)?;
    for (index, entry) in entries.enumerate() {
        if index >= max_entries {
            return Err("The package has too many files".into());
        }
        let mut entry = entry.map_err(bad)?;
        // What comes before the next entry is all the stream may give until
        // then, so nothing is decompressed uncounted. `size` applies a PAX
        // override, as the data reader does.
        budget.left.set(BETWEEN);
        let size = entry.size();
        let relative = checked_path(&entry.path().map_err(bad)?)?;
        let kind = entry.header().entry_type();
        // A folder carries no data; one that declares some would be skipped
        // past by `tar`, uncounted.
        if kind == tar::EntryType::Directory && size != 0 {
            return Err(format!(
                "The package has a folder with data: {}",
                relative.display()
            ));
        }
        // `tar -C dir .` starts with the root itself, as `./`.
        if relative.as_os_str().is_empty() {
            if kind == tar::EntryType::Directory {
                continue;
            }
            return Err("The package has an empty path".into());
        }
        // Windows and macOS fold case, so two names differing by case collide.
        if !seen.insert(relative.to_string_lossy().to_lowercase()) {
            return Err(format!("The package repeats {}", relative.display()));
        }
        let target = dest.join(&relative);
        match kind {
            tar::EntryType::Directory => fs::create_dir_all(&target).map_err(io_error)?,
            tar::EntryType::Regular | tar::EntryType::Continuous => {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(io_error)?;
                }
                let mode = entry.header().mode().unwrap_or(0o644);
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&target)
                    .map_err(io_error)?;
                // Count what is written, not what the header claims.
                let limit = max_bytes - total;
                if size > limit {
                    return Err(too_large());
                }
                budget.left.set(size + BETWEEN);
                let copied =
                    io::copy(&mut (&mut entry).take(limit + 1), &mut file).map_err(|error| {
                        if budget.over.get() {
                            too_large()
                        } else {
                            io_error(error)
                        }
                    })?;
                if copied > limit {
                    return Err(too_large());
                }
                total += copied;
                budget.left.set(BETWEEN);
                file.flush().map_err(io_error)?;
                executable(&file, mode)?;
            }
            _ => {
                return Err(format!(
                    "The package has a link or special file at {}",
                    relative.display()
                ))
            }
        }
    }
    Ok(())
}

/// What a package's stream may still give before it is refused.
#[derive(Default)]
struct Budget {
    left: std::cell::Cell<u64>,
    over: std::cell::Cell<bool>,
}

/// The decompressed stream, failing once it gives more than its budget.
struct Budgeted<R> {
    inner: R,
    budget: std::rc::Rc<Budget>,
}

impl<R: Read> Read for Budgeted<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let left = self.budget.left.get();
        if left == 0 && !buf.is_empty() {
            self.budget.over.set(true);
            return Err(io::Error::other("The package is too large"));
        }
        let most = buf.len().min(usize::try_from(left).unwrap_or(usize::MAX));
        let read = self.inner.read(&mut buf[..most])?;
        self.budget.left.set(left - read as u64);
        Ok(read)
    }
}

/// A relative path of plain names that every OS can hold; empty for the root.
fn checked_path(path: &Path) -> Result<PathBuf, String> {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => {
                let name = name
                    .to_str()
                    .ok_or("The package has a name that isn't UTF-8")?;
                if !portable(name) {
                    return Err(format!("The package has an unsafe name: {name}"));
                }
                out.push(name);
            }
            Component::CurDir => {}
            _ => {
                return Err(format!(
                    "The package has an unsafe path: {}",
                    path.display()
                ))
            }
        }
    }
    Ok(out)
}

fn portable(name: &str) -> bool {
    const RESERVED: [&str; 4] = ["con", "prn", "aux", "nul"];
    // Windows ignores spaces at the end of a name's stem, so `nul .txt` is `nul`.
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_lowercase();
    let numbered = (stem.starts_with("com") || stem.starts_with("lpt"))
        && stem.len() == 4
        && matches!(stem.as_bytes()[3], b'1'..=b'9');
    !name.ends_with(['.', ' '])
        && !name.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
        && !name.chars().any(char::is_control)
        && !RESERVED.contains(&stem.as_str())
        && !numbered
}

#[cfg(unix)]
fn executable(file: &fs::File, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mode = if mode & 0o111 != 0 { 0o755 } else { 0o644 };
    file.set_permissions(fs::Permissions::from_mode(mode))
        .map_err(io_error)
}

#[cfg(not(unix))]
fn executable(_: &fs::File, _: u32) -> Result<(), String> {
    Ok(())
}

fn bad(error: io::Error) -> String {
    format!("The package is damaged: {error}")
}

fn io_error(error: io::Error) -> String {
    format!("Couldn't unpack the package: {error}")
}

#[cfg(test)]
#[path = "managed_unpack_tests.rs"]
mod tests;
