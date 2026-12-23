use super::super::{entries, read_link};
use super::*;

/// A temp folder by its real path, so no link above it (macOS `/var`) trips
/// the refusal.
fn dir() -> (tempfile::TempDir, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().canonicalize().unwrap();
    (temp, path)
}

#[cfg(unix)]
fn symlink(target: &Path, path: &Path) {
    std::os::unix::fs::symlink(target, path).unwrap();
}

#[cfg(windows)]
fn symlink(target: &Path, path: &Path) {
    junction::create(target, path).unwrap();
}

fn only_temp_files_gone(folder: &Path) {
    let left: Vec<_> = std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".tmp"))
        .collect();
    assert!(left.is_empty(), "{left:?}");
}

#[test]
fn write_file_replaces_whole_and_makes_its_folder() {
    let (_temp, base) = dir();
    let file = base.join("a/b/auth.json");
    write_file(&file, b"one").unwrap();
    write_file(&file, b"two").unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), b"two");
    only_temp_files_gone(&base.join("a/b"));
}

#[test]
fn writes_refuse_a_linked_folder_above() {
    let (_temp, base) = dir();
    let (_outside, outside) = dir();
    symlink(&outside, &base.join("linked"));
    let file = base.join("linked/auth.json");
    assert!(write_file(&file, b"x").is_err());
    std::fs::write(outside.join("from"), "x").unwrap();
    let copy = CopyOptions::default();
    assert!(copy_file(&outside.join("from"), &file, &copy).is_err());
    assert!(copy_file(&file, &base.join("to"), &copy).is_err());
    std::fs::write(outside.join("auth.json"), "x").unwrap();
    assert!(remove(&file).is_err());
    assert!(outside.join("auth.json").exists());
    assert!(link(&outside, &base.join("linked/x")).is_err());
}

#[cfg(unix)]
#[test]
fn writes_refuse_a_linked_file() {
    let (_temp, base) = dir();
    std::fs::write(base.join("real"), "keep").unwrap();
    symlink(&base.join("real"), &base.join("file"));
    assert!(write_file(&base.join("file"), b"x").is_err());
    assert!(remove(&base.join("file")).is_err());
    std::fs::write(base.join("from"), "x").unwrap();
    let options = CopyOptions::default();
    assert!(copy_file(&base.join("from"), &base.join("file"), &options).is_err());
    assert!(copy_file(&base.join("file"), &base.join("to"), &options).is_err());
    assert_eq!(std::fs::read(base.join("real")).unwrap(), b"keep");
}

#[test]
fn copy_file_keeps_the_time_finishes_the_line_and_never_clobbers() {
    let (_temp, base) = dir();
    let from = base.join("rollout.jsonl");
    std::fs::write(&from, "{\"a\":1}").unwrap();
    let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
    std::fs::File::options()
        .write(true)
        .open(&from)
        .unwrap()
        .set_modified(old)
        .unwrap();
    let to = base.join("home/sessions/2026/rollout.jsonl");
    let options = CopyOptions {
        keep_mtime: true,
        no_clobber: true,
        ensure_trailing_newline: true,
        replace_link: false,
        follow_from: false,
        unchanged: None,
    };
    assert!(copy_file(&from, &to, &options).unwrap());
    assert_eq!(std::fs::read(&to).unwrap(), b"{\"a\":1}\n");
    assert_eq!(std::fs::metadata(&to).unwrap().modified().unwrap(), old);
    std::fs::write(&from, "new").unwrap();
    assert!(!copy_file(&from, &to, &options).unwrap());
    assert_eq!(std::fs::read(&to).unwrap(), b"{\"a\":1}\n");
    assert!(copy_file(&from, &to, &CopyOptions::default()).unwrap());
    assert_eq!(std::fs::read(&to).unwrap(), b"new");
    only_temp_files_gone(to.parent().unwrap());
}

#[cfg(unix)]
#[test]
fn written_and_copied_files_are_user_only() {
    use std::os::unix::fs::PermissionsExt as _;
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    let open = std::fs::Permissions::from_mode(0o644);
    let (_temp, base) = dir();
    let written = base.join("auth.json");
    write_file(&written, b"one").unwrap();
    assert_eq!(mode(&written), 0o600);
    std::fs::set_permissions(&written, open.clone()).unwrap();
    write_file(&written, b"two").unwrap();
    assert_eq!(mode(&written), 0o600);
    let from = base.join("from.json");
    for source in [0o600, 0o644] {
        std::fs::write(&from, "x").unwrap();
        std::fs::set_permissions(&from, std::fs::Permissions::from_mode(source)).unwrap();
        for no_clobber in [false, true] {
            let to = base.join(format!("to-{source:o}-{no_clobber}.json"));
            let options = CopyOptions {
                no_clobber,
                ..CopyOptions::default()
            };
            assert!(copy_file(&from, &to, &options).unwrap());
            assert_eq!(mode(&to), 0o600);
        }
    }
    let replaced = base.join("replaced.json");
    std::fs::write(&replaced, "old").unwrap();
    std::fs::set_permissions(&replaced, open).unwrap();
    assert!(copy_file(&from, &replaced, &CopyOptions::default()).unwrap());
    assert_eq!(mode(&replaced), 0o600);
}

#[test]
fn remove_takes_only_files() {
    let (_temp, base) = dir();
    remove(&base.join("missing")).unwrap();
    std::fs::write(base.join("file"), "x").unwrap();
    remove(&base.join("file")).unwrap();
    assert!(!base.join("file").exists());
    std::fs::create_dir(base.join("folder")).unwrap();
    assert!(remove(&base.join("folder")).is_err());
}

fn private(base: &Path, name: &str) -> PathBuf {
    let folder = base.join(name);
    std::fs::create_dir(&folder).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    #[cfg(windows)]
    crate::private_folder::make_at(&folder).unwrap();
    folder
}

/// The private folders these tests' plugin declares.
fn owned() -> Vec<String> {
    ["codex-login", "review-home", "codex"]
        .map(String::from)
        .to_vec()
}

#[test]
fn delete_private_stays_inside_its_own_private_folders() {
    let (_temp, data) = dir();
    let theirs = private(&data, "claude-code-review-home");
    std::fs::write(theirs.join("keep"), "x").unwrap();
    assert!(delete_private(&data, &owned(), &theirs.join("keep")).is_err());
    assert!(delete_private(&data, &owned(), &theirs).is_err());
    assert!(theirs.join("keep").exists());
}

#[test]
fn only_a_path_in_the_data_folder_skips_links_above_it() {
    let (_temp, base) = dir();
    let data = base.join("Buzz");
    assert!(inside(&data, &data.join("codex-home/config.toml")));
    assert!(!inside(&data, &base.join("Other/config.toml")));
    assert!(!inside(&data, &data.join("../Other/config.toml")));
}

#[test]
fn a_link_above_the_base_is_not_refused() {
    let (_temp, real) = dir();
    let (_links, links) = dir();
    std::fs::create_dir_all(real.join("Buzz/codex-home")).unwrap();
    symlink(&real, &links.join("data"));
    let path = links.join("data/Buzz/codex-home/config.toml");
    assert!(refuse_links_below(None, &path).is_err());
    refuse_links_below(Some(&links.join("data")), &path).unwrap();
    symlink(&real, &real.join("Buzz/codex-home/skills"));
    assert!(refuse_links_below(
        Some(&links.join("data")),
        &links.join("data/Buzz/codex-home/skills/x")
    )
    .is_err());
}

#[test]
fn delete_private_stays_inside_private_folders() {
    let (_temp, data) = dir();
    let folder = private(&data, "codex-login");
    std::fs::create_dir_all(folder.join("a/b")).unwrap();
    std::fs::write(folder.join("a/b/auth.json"), "x").unwrap();
    delete_private(&data, &owned(), &folder.join("a")).unwrap();
    assert!(!folder.join("a").exists());
    delete_private(&data, &owned(), &folder).unwrap();
    assert!(!folder.exists());

    std::fs::create_dir(data.join("codex")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(data.join("codex"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        assert!(delete_private(&data, &owned(), &data.join("codex")).is_err());
    }
    assert!(delete_private(&data, &owned(), &data).is_err());
    let (_outside, outside) = dir();
    assert!(delete_private(&data, &owned(), &outside).is_err());
}

#[test]
fn delete_private_removes_a_link_but_not_what_it_names() {
    let (_temp, data) = dir();
    let (_outside, outside) = dir();
    std::fs::write(outside.join("keep"), "x").unwrap();
    let folder = private(&data, "review-home");
    symlink(&outside, &folder.join("tmp"));
    delete_private(&data, &owned(), &folder.join("tmp")).unwrap();
    assert!(outside.join("keep").exists());
    assert!(folder.join("tmp").symlink_metadata().is_err());
    // A path through a link is refused.
    symlink(&outside, &folder.join("tmp"));
    assert!(delete_private(&data, &owned(), &folder.join("tmp/keep")).is_err());
    assert!(outside.join("keep").exists());
}

#[test]
fn delete_private_refuses_a_link_at_the_private_folder() {
    let (_temp, data) = dir();
    let (_outside, outside) = dir();
    let target = private(&outside, "codex-login");
    std::fs::write(target.join("keep"), "x").unwrap();
    symlink(&target, &data.join("codex-login"));
    assert!(delete_private(&data, &owned(), &data.join("codex-login")).is_err());
    assert!(delete_private(&data, &owned(), &data.join("codex-login/keep")).is_err());
    assert!(target.join("keep").exists());
    // A dangling link is refused too, not taken as nothing to delete.
    std::fs::remove_dir_all(&target).unwrap();
    assert!(delete_private(&data, &owned(), &data.join("codex-login")).is_err());
    assert!(data.join("codex-login").symlink_metadata().is_ok());
}

#[test]
fn link_makes_a_link_once_and_reads_it_back() {
    let (_temp, base) = dir();
    std::fs::create_dir(base.join("skills")).unwrap();
    let path = base.join("home/skills");
    link(&base.join("skills"), &path).unwrap();
    let target = PathBuf::from(read_link(&path).unwrap().unwrap());
    assert_eq!(target.canonicalize().unwrap(), base.join("skills"));
    assert!(link(&base.join("skills"), &path).is_err());
    std::fs::write(base.join("file"), "x").unwrap();
    assert_eq!(read_link(&base.join("file")).unwrap(), None);
    assert_eq!(read_link(&base.join("missing")).unwrap(), None);
}

#[test]
fn writes_refuse_parts_the_os_would_resolve_later() {
    for path in ["/a/../b", "/a/./b", "/a/b/", "/a/b/.", "/a//b"] {
        assert!(writable(path).is_err(), "{path}");
        assert!(refuse_links(Path::new(path)).is_err(), "{path}");
    }
    #[cfg(windows)]
    for path in [r"C:\a\..\b", r"C:\a\b\", r"C:\a\b\."] {
        assert!(writable(path).is_err(), "{path}");
    }
    #[cfg(unix)]
    writable("/a/b").unwrap();
    #[cfg(windows)]
    writable(r"C:\a\b").unwrap();
}

#[test]
fn delete_private_and_read_link_never_follow_a_link_written_with_a_slash() {
    let (_temp, data) = dir();
    let (_outside, outside) = dir();
    std::fs::write(outside.join("keep"), "x").unwrap();
    let folder = private(&data, "codex");
    symlink(&outside, &folder.join("skills"));
    for written in ["skills/", "skills/."] {
        let path = PathBuf::from(format!("{}/{written}", folder.display()));
        assert!(delete_private(&data, &owned(), &path).is_err(), "{written}");
        assert!(read_link(&path).is_err(), "{written}");
    }
    assert!(outside.join("keep").exists());
    assert!(read_link(&folder.join("skills")).unwrap().is_some());
}

#[test]
fn entries_refuse_a_link_reached_past_a_missing_folder() {
    let (_temp, base) = dir();
    let (_outside, outside) = dir();
    symlink(&outside, &base.join("linked"));
    let path = PathBuf::from(format!("{}/missing/../linked", base.display()));
    assert!(entries(&path).is_err());
}

#[test]
fn copy_never_clobbers_through_a_linked_folder() {
    let (_temp, base) = dir();
    let (_outside, outside) = dir();
    symlink(&outside, &base.join("linked"));
    std::fs::write(base.join("from"), "x").unwrap();
    let options = CopyOptions {
        no_clobber: true,
        ..CopyOptions::default()
    };
    assert!(copy_file(&base.join("from"), &base.join("linked/to"), &options).is_err());
    assert!(!outside.join("to").exists());
}

#[cfg(unix)]
#[test]
fn copy_replaces_a_link_at_its_target_without_following_it() {
    let (_temp, base) = dir();
    std::fs::write(base.join("dotfiles-auth.json"), "first").unwrap();
    symlink(&base.join("dotfiles-auth.json"), &base.join("auth.json"));
    std::fs::create_dir(base.join("protected")).unwrap();
    symlink(&base.join("protected"), &base.join("folder.json"));
    std::fs::write(base.join("from"), "second").unwrap();
    let options = CopyOptions {
        replace_link: true,
        ..CopyOptions::default()
    };
    for to in ["auth.json", "folder.json"] {
        copy_file(&base.join("from"), &base.join(to), &options).unwrap();
        let copied = base.join(to).symlink_metadata().unwrap();
        assert!(copied.is_file(), "{to}");
        assert_eq!(std::fs::read(base.join(to)).unwrap(), b"second");
    }
    assert_eq!(
        std::fs::read(base.join("dotfiles-auth.json")).unwrap(),
        b"first"
    );
    assert_eq!(
        std::fs::read_dir(base.join("protected")).unwrap().count(),
        0
    );
    // A link above it is still refused.
    let (_outside, outside) = dir();
    symlink(&outside, &base.join("linked"));
    assert!(copy_file(&base.join("from"), &base.join("linked/auth.json"), &options).is_err());
    only_temp_files_gone(&base);
}

#[cfg(unix)]
#[test]
fn copy_reads_a_linked_source_only_when_asked_and_keeps_its_time() {
    let (_temp, base) = dir();
    std::fs::write(base.join("dotfiles-config.toml"), "model = 'x'").unwrap();
    symlink(
        &base.join("dotfiles-config.toml"),
        &base.join("config.toml"),
    );
    let to = base.join("copy.toml");
    assert!(copy_file(&base.join("config.toml"), &to, &CopyOptions::default()).is_err());
    let options = CopyOptions {
        keep_mtime: true,
        follow_from: true,
        ..CopyOptions::default()
    };
    copy_file(&base.join("config.toml"), &to, &options).unwrap();
    assert_eq!(std::fs::read(&to).unwrap(), b"model = 'x'");
    let modified = |path: &Path| path.metadata().unwrap().modified().unwrap();
    assert_eq!(modified(&to), modified(&base.join("dotfiles-config.toml")));
    assert!(base
        .join("config.toml")
        .symlink_metadata()
        .unwrap()
        .file_type()
        .is_symlink());
}

#[cfg(unix)]
#[test]
fn copy_refuses_a_fifo_without_waiting_for_a_writer() {
    let (_temp, base) = dir();
    let fifo = base.join("fifo");
    let name = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    let error = copy_file(&fifo, &base.join("to"), &CopyOptions::default()).unwrap_err();
    assert!(error.ends_with("is not a file"), "{error}");
}

#[test]
fn a_refused_publish_leaves_no_temp_file() {
    let (_temp, base) = dir();
    let (_outside, outside) = dir();
    let to = base.join("home/auth.json");
    let temp = temp_beside(&to, &b"secret"[..], None).unwrap();
    // A link planted at the target after the temp file was made beside it.
    symlink(&outside, &to);
    assert!(publish(temp, &to, false, false, None).is_err());
    only_temp_files_gone(&base.join("home"));
}

#[test]
fn copy_streams_a_file_past_the_read_cap() {
    let (_temp, base) = dir();
    let big = vec![b'x'; super::super::MAX_READ_BYTES as usize + 1];
    std::fs::write(base.join("from"), &big).unwrap();
    let options = CopyOptions {
        ensure_trailing_newline: true,
        ..CopyOptions::default()
    };
    copy_file(&base.join("from"), &base.join("to"), &options).unwrap();
    let copied = std::fs::read(base.join("to")).unwrap();
    assert_eq!(copied.len(), big.len() + 1);
    assert_eq!(copied.last(), Some(&b'\n'));
}

#[test]
fn entries_refuse_a_folder_too_large_to_list_whole() {
    let (_temp, base) = dir();
    for index in 0..=super::super::MAX_LISTED {
        std::fs::write(base.join(index.to_string()), "").unwrap();
    }
    assert!(entries(&base)
        .unwrap_err()
        .ends_with("has too many names to list"));
    std::fs::remove_file(base.join("0")).unwrap();
    assert_eq!(entries(&base).unwrap().len(), super::super::MAX_LISTED);
}

#[test]
fn copy_finishes_only_an_unfinished_last_line() {
    let (_temp, base) = dir();
    let options = CopyOptions {
        ensure_trailing_newline: true,
        ..CopyOptions::default()
    };
    for (from, expected) in [("a", "a\n"), ("a\n", "a\n"), ("", "")] {
        std::fs::write(base.join("from"), from).unwrap();
        std::fs::remove_file(base.join("to")).ok();
        copy_file(&base.join("from"), &base.join("to"), &options).unwrap();
        assert_eq!(
            std::fs::read_to_string(base.join("to")).unwrap(),
            expected,
            "{from:?}"
        );
    }
}

#[test]
fn copy_replaces_only_an_unchanged_file() {
    let (_temp, base) = dir();
    let from = base.join("from");
    let to = base.join("to");
    std::fs::write(&from, "new").unwrap();
    std::fs::write(&to, "old").unwrap();
    let metadata = std::fs::metadata(&to).unwrap();
    let mtime_ms = super::super::transcripts::ms(metadata.modified());
    let options = |size: u64| -> CopyOptions {
        serde_json::from_value(serde_json::json!({
            "unchanged": { "size": size, "mtimeMs": mtime_ms }
        }))
        .unwrap()
    };
    let leftovers = || std::fs::read_dir(&base).unwrap().count();
    assert!(!copy_file(&from, &to, &options(99)).unwrap());
    assert_eq!(std::fs::read_to_string(&to).unwrap(), "old");
    assert_eq!(leftovers(), 2);
    let missing = base.join("missing");
    assert!(!copy_file(&from, &missing, &options(3)).unwrap());
    assert!(!missing.exists());
    assert_eq!(leftovers(), 2);
    assert!(copy_file(&from, &to, &options(metadata.len())).unwrap());
    assert_eq!(std::fs::read_to_string(&to).unwrap(), "new");
}
