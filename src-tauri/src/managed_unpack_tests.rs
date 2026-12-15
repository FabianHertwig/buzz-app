use super::*;

enum Entry<'a> {
    Dir(&'a str),
    /// A folder whose header claims contents.
    FullDir(&'a str, &'a [u8]),
    File(&'a str, &'a [u8], u32),
    Link(&'a str),
}

/// Writes names straight into the header so unsafe ones survive `tar::Builder`.
fn package(entries: &[Entry]) -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    for entry in entries {
        let mut header = tar::Header::new_gnu();
        let (name, data, kind, mode) = match entry {
            Entry::File(name, data, mode) => (*name, *data, tar::EntryType::Regular, *mode),
            Entry::Dir(name) => (*name, &b""[..], tar::EntryType::Directory, 0o755),
            Entry::FullDir(name, data) => (*name, *data, tar::EntryType::Directory, 0o755),
            Entry::Link(name) => (*name, &b""[..], tar::EntryType::Symlink, 0o777),
        };
        header.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
        header.set_entry_type(kind);
        header.set_mode(mode);
        header.set_size(data.len() as u64);
        header.set_cksum();
        builder.append(&header, data).unwrap();
    }
    let tar = builder.into_inner().unwrap();
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&tar).unwrap();
    gz.finish().unwrap()
}

fn unpacked(entries: &[Entry]) -> (tempfile::TempDir, Result<(), String>) {
    let dir = tempfile::tempdir().unwrap();
    let result = unpack_within(&package(entries)[..], &dir.path().join("out"), 64, 8);
    (dir, result)
}

#[test]
fn unpacks_the_package_layout() {
    let (dir, result) = unpacked(&[
        Entry::File("bin/codex", b"#!", 0o755),
        Entry::File("codex-package.json", b"{}", 0o644),
    ]);
    result.unwrap();
    let codex = dir.path().join("out/bin/codex");
    assert_eq!(fs::read(&codex).unwrap(), b"#!");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(codex).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }
}

#[test]
fn refuses_entries_that_could_escape_or_collide() {
    for entries in [
        vec![Entry::File("../evil", b"x", 0o644)],
        vec![Entry::File("/etc/evil", b"x", 0o644)],
        vec![Entry::Link("bin/codex")],
        vec![Entry::File("bin/NUL.txt", b"x", 0o644)],
        vec![Entry::File("bin/nul .txt", b"x", 0o644)],
        vec![Entry::FullDir("bin", b"hidden")],
        vec![Entry::FullDir("./", b"hidden")],
        vec![Entry::File("bin/codex.", b"x", 0o644)],
        vec![Entry::File("C:evil", b"x", 0o644)],
    ] {
        let (dir, result) = unpacked(&entries);
        assert!(result.is_err());
        assert!(!dir.path().join("evil").exists());
    }
}

#[test]
fn refuses_two_names_that_differ_only_by_case() {
    let (_dir, result) = unpacked(&[
        Entry::File("bin/Codex", b"x", 0o644),
        Entry::File("bin/codex", b"x", 0o644),
    ]);
    let repeated = std::path::Path::new("bin").join("codex");
    assert_eq!(
        result,
        Err(format!("The package repeats {}", repeated.display()))
    );
}

#[test]
fn refuses_extension_metadata_past_its_budget() {
    let mut builder = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_size(0);
    header.set_mode(0o644);
    // A name this long goes in a GNU long-name entry, which tar reads whole.
    let name = "a".repeat(2 * BETWEEN as usize);
    builder.append_data(&mut header, &name, &b""[..]).unwrap();
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&builder.into_inner().unwrap()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let result = unpack_within(&gz.finish().unwrap()[..], &dir.path().join("out"), 64, 8);
    assert_eq!(
        result,
        Err("The package unpacks to more than Buzz allows".into())
    );
}

#[test]
fn stops_at_the_size_and_entry_caps() {
    let (_dir, result) = unpacked(&[Entry::File("big", &[0; 65], 0o644)]);
    assert!(result.is_err());
    let names: Vec<String> = (0..9).map(|n| format!("f{n}")).collect();
    let many: Vec<Entry> = names.iter().map(|n| Entry::File(n, b"", 0o644)).collect();
    assert!(unpacked(&many).1.is_err());
}

#[test]
fn places_a_package_once_it_holds_the_program() {
    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("codex.tar.gz");
    fs::write(&archive, package(&[Entry::File("bin/codex", b"#!", 0o755)])).unwrap();
    let entry = Path::new("bin/codex");
    let place_at = |name: &str| {
        place(
            &archive,
            &dir.path().join(name),
            &dir.path().join("1.0.0"),
            entry,
            || dir.path().join("1.0.0/bin/codex").is_file(),
        )
    };
    assert_eq!(place_at(".tmp-a"), Ok("installed"));
    assert!(dir.path().join("1.0.0/bin/codex").is_file());
    // A second build unpacking the same version at once finds it in place.
    assert_eq!(place_at(".tmp-b"), Ok("already-installed"));
}

#[test]
fn refuses_a_package_without_the_program() {
    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("codex.tar.gz");
    fs::write(&archive, package(&[Entry::File("README", b"", 0o644)])).unwrap();
    let version = dir.path().join("1.0.0");
    let result = place(
        &archive,
        &dir.path().join(".tmp"),
        &version,
        Path::new("bin/codex"),
        || false,
    );
    assert!(result.is_err());
    assert!(!version.exists());
}

#[test]
fn skips_the_root_folder_entry() {
    let (dir, result) = unpacked(&[Entry::Dir("./"), Entry::File("./bin/codex", b"#!", 0o755)]);
    assert_eq!(result, Ok(()));
    assert!(dir.path().join("out/bin/codex").is_file());
    assert!(unpacked(&[Entry::File("./", b"", 0o644)]).1.is_err());
}

#[test]
fn a_version_that_is_not_installed_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let archive = dir.path().join("codex.tar.gz");
    fs::write(&archive, package(&[Entry::File("bin/codex", b"#!", 0o755)])).unwrap();
    let version = dir.path().join("1.0.0");
    fs::create_dir_all(version.join("bin/codex")).unwrap();
    fs::write(version.join("other"), b"").unwrap();
    let result = place(
        &archive,
        &dir.path().join(".tmp"),
        &version,
        Path::new("bin/codex"),
        || false,
    );
    assert!(result.is_err());
}

/// One entry whose PAX `size` overrides its header's, then `rest`.
fn with_pax_size(
    kind: tar::EntryType,
    header_size: u64,
    pax_size: u64,
    data: &[u8],
    rest: impl FnOnce(&mut tar::Builder<Vec<u8>>),
) -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    builder
        .append_pax_extensions([("size", pax_size.to_string().as_bytes())])
        .unwrap();
    let mut header = tar::Header::new_ustar();
    header.set_path("entry").unwrap();
    header.set_entry_type(kind);
    header.set_mode(0o644);
    header.set_size(header_size);
    header.set_cksum();
    builder.append(&header, data).unwrap();
    rest(&mut builder);
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&builder.into_inner().unwrap()).unwrap();
    gz.finish().unwrap()
}

fn unpack_big(archive: &[u8]) -> Result<(), String> {
    let dir = tempfile::tempdir().unwrap();
    unpack_within(archive, &dir.path().join("out"), 1 << 20, 8)
}

#[test]
fn a_pax_size_of_zero_raises_no_budget() {
    // The raw header claims 2 MiB; then a long name past what may come between.
    let archive = with_pax_size(tar::EntryType::Regular, 2 << 20, 0, b"", |builder| {
        let mut header = tar::Header::new_gnu();
        header.set_size(0);
        header.set_mode(0o644);
        let name = "a".repeat(2 * BETWEEN as usize);
        builder.append_data(&mut header, &name, &b""[..]).unwrap();
    });
    assert_eq!(
        unpack_big(&archive),
        Err("The package unpacks to more than Buzz allows".into())
    );
}

#[test]
fn refuses_a_folder_with_a_pax_size() {
    let archive = with_pax_size(tar::EntryType::Directory, 0, 5, b"hello", |_| {});
    assert_eq!(
        unpack_big(&archive),
        Err("The package has a folder with data: entry".into())
    );
}

#[test]
fn unpacks_a_file_sized_by_pax() {
    let data = vec![7; 2 * BETWEEN as usize];
    let archive = with_pax_size(tar::EntryType::Regular, 0, data.len() as u64, &data, |_| {});
    let dir = tempfile::tempdir().unwrap();
    unpack_within(&archive[..], &dir.path().join("out"), 1 << 20, 8).unwrap();
    assert_eq!(fs::read(dir.path().join("out/entry")).unwrap(), data);
}
