//! Unix managed-storage operations that stay on a root descriptor the caller
//! already holds, through cap-std: one-component opens, stats and removals
//! relative to it, and a listing of that same directory, never of a path
//! looked up again.

use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt as _};
use cap_std::fs::{Dir, Metadata, MetadataExt as _, OpenOptions};
use std::ffi::OsString;
use std::fs::File;
use std::io::{Error, ErrorKind, Result};
use std::path::{Component, Path};

/// The held directory itself, not a path to it.
fn held(root: &File) -> Result<Dir> {
    Ok(Dir::from_std_file(root.try_clone()?))
}

/// One name directly in a directory, never a path.
fn one(child: &impl AsRef<Path>) -> Result<&Path> {
    let path = child.as_ref();
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(path),
        _ => Err(Error::from(ErrorKind::InvalidInput)),
    }
}

/// The directory at `path`, refusing a final link.
pub(crate) fn open_dir(path: &Path) -> Result<File> {
    use std::os::unix::fs::OpenOptionsExt as _;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
}

/// Opens the child `child` of the held directory `root`, never following a link.
pub(crate) fn open_at(
    root: &File,
    child: impl AsRef<Path>,
    options: &mut OpenOptions,
) -> Result<File> {
    options.follow(FollowSymlinks::No);
    Ok(held(root)?.open_with(one(&child)?, options)?.into_std())
}

/// What the child `child` of `root` names, without following a link.
pub(crate) fn stat_at(root: &File, child: impl AsRef<Path>) -> Result<Metadata> {
    held(root)?.symlink_metadata(one(&child)?)
}

/// Removes the child `child` of `root`.
pub(crate) fn unlink_at(root: &File, child: impl AsRef<Path>) -> Result<()> {
    held(root)?.remove_file(one(&child)?)
}

/// Device and inode.
pub(crate) fn id(metadata: &Metadata) -> (u64, u128) {
    (metadata.dev(), u128::from(metadata.ino()))
}

/// Every name in the held directory `root` itself, up to `limit` of them,
/// from its own fresh descriptor so no other reader's position matters.
pub(crate) fn listing(root: &File, limit: usize) -> Result<Vec<OsString>> {
    let mut names = Vec::new();
    for entry in held(root)?.entries()? {
        if names.len() == limit {
            break;
        }
        names.push(entry?.file_name());
    }
    Ok(names)
}
