use super::*;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::mpsc;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Point {
    Register,
    BeforeRename,
    AfterRename,
    Custody,
    Retire,
    Settle,
}
thread_local! {
    static FAULTS: RefCell<Vec<Point>> = const { RefCell::new(Vec::new()) };
    static TRACE: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}
pub(super) fn fault(point: Point) -> Result<()> {
    TRACE.with_borrow_mut(|trace| trace.push(format!("{point:?}")));
    FAULTS.with_borrow_mut(|faults| match faults.iter().position(|p| *p == point) {
        Some(index) => {
            faults.remove(index);
            Err(Error::Io("injected".into()))
        }
        None => Ok(()),
    })
}
fn inject(point: Point) {
    FAULTS.with_borrow_mut(|faults| faults.push(point));
}
fn trace() -> Vec<String> {
    TRACE.with_borrow_mut(std::mem::take)
}

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const VALUE: &[u8] = b"sk-test-DUMMY-not-a-real-credential";

/// A key store in memory. `refuse` makes one account's operations fail;
/// `gate` holds an add until the test lets it go.
#[derive(Default)]
pub(crate) struct FakeKeys {
    items: Mutex<BTreeMap<String, Vec<u8>>>,
    refuse: Mutex<BTreeMap<String, StoreError>>,
    calls: Mutex<Vec<String>>,
    gate: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
}
impl FakeKeys {
    fn check(&self, op: &str, account: &str) -> std::result::Result<(), StoreError> {
        self.calls.lock().unwrap().push(format!("{op} {account}"));
        TRACE.with_borrow_mut(|trace| trace.push(format!("{op} {account}")));
        match self.refuse.lock().unwrap().get(account) {
            Some(error) => Err(*error),
            None => Ok(()),
        }
    }
    fn has(&self, viewer: &str) -> bool {
        self.items.lock().unwrap().contains_key(&account(viewer))
    }
    fn put(&self, viewer: &str, value: &[u8]) {
        self.items
            .lock()
            .unwrap()
            .insert(account(viewer), value.to_vec());
    }
    fn refuse(&self, viewer: &str, error: StoreError) {
        self.refuse.lock().unwrap().insert(account(viewer), error);
    }
    fn calls(&self) -> Vec<String> {
        std::mem::take(&mut self.calls.lock().unwrap())
    }
}
impl Keys for FakeKeys {
    fn read(&self, account: &str) -> std::result::Result<Zeroizing<Vec<u8>>, StoreError> {
        self.check("read", account)?;
        let item = self.items.lock().unwrap().get(account).cloned();
        item.map(Zeroizing::new).ok_or(StoreError::Absent)
    }
    fn add(&self, account: &str, value: &[u8]) -> std::result::Result<(), StoreError> {
        self.check("add", account)?;
        let gate = self.gate.lock().unwrap().take();
        if let Some((started, release)) = gate {
            started.send(()).unwrap();
            release.recv().unwrap();
        }
        let mut items = self.items.lock().unwrap();
        if items.contains_key(account) {
            return Err(StoreError::Occupied);
        }
        items.insert(account.into(), value.to_vec());
        Ok(())
    }
    fn delete(&self, account: &str) -> std::result::Result<(), StoreError> {
        self.check("delete", account)?;
        self.items
            .lock()
            .unwrap()
            .remove(account)
            .map(drop)
            .ok_or(StoreError::Absent)
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    root: Root,
    keys: Arc<FakeKeys>,
    vault: Vault,
}
fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let root = Root::at(dir.path().to_owned(), Build::Debug);
    let keys = Arc::new(FakeKeys::default());
    let vault = Vault::open(root.clone(), keys.clone()).unwrap();
    trace();
    Fixture {
        _dir: dir,
        root,
        keys,
        vault,
    }
}
impl Fixture {
    fn reopen(&self) -> Vault {
        Vault::open(self.root.clone(), self.keys.clone()).unwrap()
    }
    fn file(&self, viewer: &str) -> Option<Vec<u8>> {
        fs::read(self.root.owner_file(viewer)).ok()
    }
    fn edit(&self, viewer: &str, change: impl FnOnce(&mut serde_json::Value)) {
        let mut json: serde_json::Value =
            serde_json::from_slice(&self.file(viewer).unwrap()).unwrap();
        change(&mut json);
        fs::write(
            self.root.owner_file(viewer),
            serde_json::to_vec(&json).unwrap(),
        )
        .unwrap();
    }
    fn owner_files(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.root.owners())
            .map(|dir| {
                dir.map(|e| e.unwrap().file_name().into_string().unwrap())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }
}

fn slot(id: &str, origin: &str) -> SecretSlot {
    SecretSlot {
        id: id.into(),
        label: id.into(),
        origins: vec![origin.into()],
        header: "authorization".into(),
        scheme: "Bearer".into(),
        methods: Vec::new(),
        path_prefixes: Vec::new(),
    }
}
fn ns(profile: &str) -> String {
    hex(&digest(&[profile.as_bytes()]))
}
const PLUGIN: &str = "example.plugin";
fn api() -> SecretSlot {
    slot("api", "https://api.example.com")
}

#[test]
fn saved_credentials_round_trip_encrypted_and_per_build() {
    let f = fixture();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    assert_eq!(
        f.vault
            .read(A, &ns("p"), PLUGIN, &api())
            .unwrap()
            .as_slice(),
        VALUE
    );
    let bytes = f.file(A).unwrap();
    assert!(!bytes.windows(VALUE.len()).any(|w| w == VALUE));
    let stored = f.keys.items.lock().unwrap()[&account(A)].clone();
    assert_eq!(stored.len(), 44);
    assert_eq!(STANDARD.decode(&stored).unwrap().len(), KEY);
    // A second save under the same key adds a row; another profile is separate.
    f.vault.save(A, &ns("q"), PLUGIN, &api(), b"other").unwrap();
    assert_eq!(
        f.vault
            .read(A, &ns("p"), PLUGIN, &api())
            .unwrap()
            .as_slice(),
        VALUE
    );
    assert_eq!(
        f.vault
            .read(A, &ns("q"), PLUGIN, &api())
            .unwrap()
            .as_slice(),
        b"other"
    );
    // The release build shares neither the folder nor, in practice, the service.
    let release = Vault::open(
        Root::at(f.root.base.clone(), Build::Release),
        f.keys.clone(),
    )
    .unwrap();
    assert_eq!(
        release.read(A, &ns("p"), PLUGIN, &api()),
        Err(Error::Missing)
    );
    assert_ne!(Build::Debug.service(), Build::Release.service());
    let long = [b'a'; 513];
    let bad: [&[u8]; 4] = [b"", b"has space", &long, "caf\u{e9}".as_bytes()];
    for bad in bad {
        assert_eq!(
            f.vault.save(A, &ns("p"), PLUGIN, &api(), bad),
            Err(Error::Value)
        );
    }
}

#[test]
fn moved_edited_or_differently_keyed_rows_never_read() {
    let f = fixture();
    let other = slot("other", "https://api.example.com");
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    f.vault
        .save(A, &ns("p"), PLUGIN, &other, b"second")
        .unwrap();
    let original = f.file(A).unwrap();
    f.keys.calls();
    // Swapping rows' routing makes each fail authentication.
    f.edit(A, |json| {
        let entries = json["entries"].as_array_mut().unwrap();
        let first = entries[0]["ciphertext"].clone();
        entries[0]["ciphertext"] = entries[1]["ciphertext"].clone();
        entries[1]["ciphertext"] = first;
        let nonce = entries[0]["nonce"].clone();
        entries[0]["nonce"] = entries[1]["nonce"].clone();
        entries[1]["nonce"] = nonce;
    });
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &api()),
        Err(Error::Unreadable)
    );
    // Moving a row to another profile.
    fs::write(f.root.owner_file(A), &original).unwrap();
    f.edit(A, |json| json["entries"][0]["namespace"] = ns("q").into());
    assert_eq!(
        f.vault.read(A, &ns("q"), PLUGIN, &api()),
        Err(Error::Unreadable)
    );
    // A row whose policy changed is not this policy's credential at all.
    fs::write(f.root.owner_file(A), &original).unwrap();
    let widened = SecretSlot {
        origins: vec![
            "https://api.example.com".into(),
            "https://b.example.com".into(),
        ],
        ..api()
    };
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &widened),
        Err(Error::Missing)
    );
    f.edit(A, |json| {
        json["entries"][0]["policyHash"] = widened.policy_hash().into()
    });
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &widened),
        Err(Error::Unreadable)
    );
    // A different well-formed key: reads fail and saves write nothing.
    fs::write(f.root.owner_file(A), &original).unwrap();
    f.keys.put(A, STANDARD.encode([7; KEY]).as_bytes());
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &other),
        Err(Error::Unreadable)
    );
    assert_eq!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), b"new"),
        Err(Error::Unreadable)
    );
    assert_eq!(f.file(A).unwrap(), original);
    // Non-canonical or wrong-length key text is unreadable, never replaced.
    for text in [
        STANDARD.encode([7; 31]),
        format!("{}\n", STANDARD.encode([7; KEY])),
    ] {
        f.keys.put(A, text.as_bytes());
        assert_eq!(
            f.vault.read(A, &ns("p"), PLUGIN, &api()),
            Err(Error::Unreadable)
        );
        assert_eq!(
            f.vault.save(A, &ns("p"), PLUGIN, &api(), b"new"),
            Err(Error::Unreadable)
        );
    }
    assert!(!f.keys.calls().iter().any(|call| call.starts_with("add")));
}

#[test]
fn missing_or_refused_keys_never_create_or_reset() {
    let f = fixture();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    // Even a vault with every row cleared keeps its key check.
    f.vault.clear(A, &ns("p"), PLUGIN, "api").unwrap();
    let emptied = f.file(A).unwrap();
    f.keys.items.lock().unwrap().clear();
    f.keys.calls();
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &api()),
        Err(Error::Missing)
    );
    assert_eq!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Unreadable)
    );
    assert_eq!(f.file(A).unwrap(), emptied);
    for error in [
        StoreError::Denied,
        StoreError::Busy,
        StoreError::Ambiguous,
        StoreError::Unavailable,
    ] {
        f.keys.refuse(A, error);
        assert_eq!(
            f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
            Err(Error::Store(error))
        );
    }
    assert!(!f.keys.calls().iter().any(|call| call.starts_with("add")));
    // With no vault, a refused read is not absence either.
    assert_eq!(f.vault.save(B, &ns("p"), PLUGIN, &api(), VALUE), Ok(()));
    f.keys.refuse(B, StoreError::Denied);
    fs::remove_file(f.root.owner_file(B)).unwrap();
    assert_eq!(
        f.vault.save(B, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Store(StoreError::Denied))
    );
    // Reading never creates a key or even an owner lock.
    let c = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
    assert_eq!(
        f.vault.read(c, &ns("p"), PLUGIN, &api()),
        Err(Error::Missing)
    );
    assert!(!f.root.owner_lock(c).exists());
}

#[test]
fn a_first_save_registers_its_owner_durably_before_adding_a_key() {
    let f = fixture();
    inject(Point::Register);
    assert!(matches!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Io(_))
    ));
    assert!(!f.keys.has(A));
    assert!(!f.keys.calls().iter().any(|call| call.starts_with("add")));
    trace();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    let order = trace();
    let register = order.iter().position(|p| p == "Register").unwrap();
    let add = order.iter().position(|p| p.starts_with("add")).unwrap();
    assert!(register < add, "{order:?}");
    // A later save of an existing vault never registers or adds again.
    f.vault.save(A, &ns("q"), PLUGIN, &api(), VALUE).unwrap();
    assert!(!trace()
        .iter()
        .any(|p| p == "Register" || p.starts_with("add")));
}

#[test]
fn a_first_save_that_stops_after_adding_its_key_is_still_erased() {
    let f = fixture();
    inject(Point::BeforeRename);
    assert!(f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).is_err());
    assert!(f.keys.has(A));
    assert_eq!(f.owner_files(), [format!("{A}.lock")]);
    // The key already saved is reused, never replaced.
    let key = f.keys.items.lock().unwrap()[&account(A)].clone();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    assert_eq!(f.keys.items.lock().unwrap()[&account(A)], key);
    // A key adopted after its owners folder was recreated is registered
    // again before its vault is published.
    fs::remove_dir_all(f.root.owners()).unwrap();
    inject(Point::Register);
    assert!(matches!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Io(_))
    ));
    assert_eq!(f.root.read_owner(A).unwrap().map(|_| ()), None);
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    assert_eq!(f.keys.items.lock().unwrap()[&account(A)], key);
    // Stopping again: the stable owner name lets an erase find the key.
    fs::remove_file(f.root.owner_file(A)).unwrap();
    f.root
        .complete()
        .unwrap()
        .remove_all(f.keys.as_ref())
        .unwrap();
    assert!(!f.keys.has(A));
    assert!(f.owner_files().is_empty());
}

#[test]
fn abandoned_temporaries_block_a_new_key_and_are_never_promoted() {
    let f = fixture();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    let temp = f.root.owners().join(format!("{A}.vault.abc123.tmp"));
    fs::copy(f.root.owner_file(A), &temp).unwrap();
    f.keys.items.lock().unwrap().clear();
    fs::remove_file(f.root.owner_file(A)).unwrap();
    assert_eq!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Unreadable)
    );
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &api()),
        Err(Error::Missing)
    );
    assert!(!f.keys.has(A));
    // Reset clears them; then a new key is made only by the next save.
    f.vault.reset(A).unwrap();
    assert_eq!(f.owner_files(), [format!("{A}.lock")]);
    assert!(!f.keys.has(A));
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    assert!(f.keys.has(A));
}

#[test]
fn a_failed_publication_keeps_the_old_vault_or_reports_uncertainty() {
    let f = fixture();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    let before = f.file(A).unwrap();
    inject(Point::BeforeRename);
    assert!(matches!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), b"new"),
        Err(Error::Io(_))
    ));
    assert_eq!(f.file(A).unwrap(), before);
    assert_eq!(f.owner_files(), [format!("{A}.lock"), format!("{A}.vault")]);
    inject(Point::AfterRename);
    assert_eq!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), b"new"),
        Err(Error::Uncertain)
    );
    assert_eq!(
        f.vault
            .read(A, &ns("p"), PLUGIN, &api())
            .unwrap()
            .as_slice(),
        b"new"
    );
}

#[test]
fn a_running_save_holds_its_locks_until_it_returns() {
    let f = fixture();
    let (started_tx, started) = mpsc::channel();
    let (release, release_rx) = mpsc::channel();
    *f.keys.gate.lock().unwrap() = Some((started_tx, release_rx));
    std::thread::scope(|scope| {
        let save = scope.spawn(|| f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE));
        started.recv().unwrap();
        // Its caller may have given up; the worker still owns its locks.
        assert_eq!(
            f.vault
                .save(A, &ns("q"), PLUGIN, &api(), VALUE)
                .unwrap_err(),
            Error::Busy
        );
        assert_eq!(f.root.manage().err(), Some(Error::Busy));
        let fence = f.root.native().unwrap();
        assert_eq!(try_lock(&fence, true), Err(Error::Busy));
        // Another identity can still save.
        f.vault.save(B, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
        release.send(()).unwrap();
        save.join().unwrap().unwrap();
        try_lock(&fence, true).unwrap();
        // Release the probe even if a forked child retained its file description.
        fence.unlock().unwrap();
    });
    assert_eq!(
        f.vault
            .read(A, &ns("p"), PLUGIN, &api())
            .unwrap()
            .as_slice(),
        VALUE
    );
}

fn intent() -> Intent {
    let cleanup = Cleanup::new(&serde_json::json!({ "policy": 1 })).unwrap();
    Intent::new(false, false, Some(A.into()), "app".into(), cleanup)
}

#[test]
fn a_signed_out_or_signing_out_process_creates_nothing() {
    let f = fixture();
    let intent = intent();
    let held = f.root.hold().unwrap();
    held.unlock().unwrap();
    assert!(held.try_exclusive());
    f.root.commit_intent(&intent).unwrap();
    held.unlock().unwrap();
    assert_eq!(f.root.pending().unwrap(), Some(Some(intent.clone())));
    assert_eq!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::SigningOut)
    );
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &api()),
        Err(Error::SigningOut)
    );
    {
        let done = f.root.complete().unwrap();
        done.retire_owner(f.keys.as_ref(), A).unwrap();
        done.advance_custody().unwrap();
        done.retire_intent().unwrap();
    }
    // A process that admitted custody before the sign-out stays fenced.
    assert_eq!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Stale)
    );
    assert!(!f.keys.has(A));
    f.reopen().save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    // A malformed, oversized, unknown or unreleased record is pending too,
    // never absence.
    let record = f.root.dir.join(INTENT);
    let current = String::from_utf8(serde_json::to_vec(&intent).unwrap()).unwrap();
    fs::write(&record, &current).unwrap();
    assert_eq!(f.root.pending().unwrap(), Some(Some(intent)));
    let duplicated = current.replace(r#""wipe":false"#, r#""wipe":false,"wipe":true"#);
    let unknown = current.replace(r#""version":2"#, r#""version":3"#);
    let extra = current.replace(r#""identifier""#, r#""context":"","identifier""#);
    let uncleaned = current.replace(r#","cleanup":{"policy":1}"#, "");
    assert_ne!(uncleaned, current);
    let unreleased = format!(
        r#"{{"version":1,"wipe":false,"removeAgents":false,"owner":null,"identifier":"app","context":"{}"}}"#,
        ns("context")
    );
    let oversized = vec![b' '; MAX_INTENT as usize + 1];
    for bad in [
        b"{".to_vec(),
        duplicated.into(),
        unknown.into(),
        extra.into(),
        uncleaned.into(),
        unreleased.into(),
        oversized,
    ] {
        fs::write(&record, &bad).unwrap();
        assert_eq!(f.root.pending().unwrap(), Some(None));
        assert_eq!(
            f.vault.read(A, &ns("p"), PLUGIN, &api()),
            Err(Error::SigningOut)
        );
    }
    // Failing to read it is neither absence nor a malformed record.
    fs::remove_file(&record).unwrap();
    fs::create_dir(&record).unwrap();
    assert!(matches!(f.root.pending(), Err(Error::Io(_))));
}

#[cfg(unix)]
#[test]
fn a_sign_out_record_another_account_could_write_is_pending_but_never_trusted() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture();
    let held = f.root.hold().unwrap();
    held.unlock().unwrap();
    f.root.commit_intent(&intent()).unwrap();
    held.unlock().unwrap();
    let record = f.root.dir.join(INTENT);
    fs::set_permissions(&record, fs::Permissions::from_mode(0o622)).unwrap();
    assert_eq!(f.root.pending().unwrap(), Some(None));
    fs::set_permissions(&record, fs::Permissions::from_mode(0o600)).unwrap();
    let mode = |folder: &Path, mode| {
        fs::set_permissions(folder, fs::Permissions::from_mode(mode)).unwrap();
    };
    // Nor is a folder above it trusted, even where the record or the build's
    // folder beneath it is missing; once private again, those are absence.
    let vaults = f.root.dir.parent().unwrap().to_owned();
    let top = f.root.base.join(".buzz-foundation");
    let aside = f.root.base.join("aside");
    for (folder, moved) in [
        (&f.root.dir, None),
        (&vaults, None),
        (&top, None),
        (&f.root.dir, Some(&record)),
        (&top, Some(&f.root.dir)),
    ] {
        if let Some(moved) = moved {
            fs::rename(moved, &aside).unwrap();
        }
        for unsafe_mode in [0o777, 0o720, 0o702] {
            mode(folder, unsafe_mode);
            assert_eq!(
                f.root.pending().unwrap(),
                Some(None),
                "{folder:?} {unsafe_mode:o}"
            );
            mode(folder, 0o700);
        }
        if let Some(moved) = moved {
            assert_eq!(f.root.pending().unwrap(), None);
            fs::rename(&aside, moved).unwrap();
        }
    }
    assert_eq!(f.root.pending().unwrap(), Some(Some(intent())));
}

/// Where another account could change a vault folder, nothing is made in it
/// and no key is added, even where nothing is saved below it yet.
#[cfg(unix)]
#[test]
fn a_vault_folder_another_account_could_change_is_never_used() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture();
    let top = f.root.base.join(".buzz-foundation");
    fs::create_dir(&top).unwrap();
    fs::set_permissions(&top, fs::Permissions::from_mode(0o777)).unwrap();
    f.keys.calls();
    assert_eq!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Unreadable)
    );
    assert!(matches!(f.root.hold(), Err(Error::Unreadable)));
    assert_eq!(f.root.custody(), Err(Error::Unreadable));
    assert_eq!(f.root.pending().unwrap(), Some(None));
    assert_eq!(fs::read_dir(&top).unwrap().count(), 0);
    assert!(f.keys.calls().is_empty());
    fs::set_permissions(&top, fs::Permissions::from_mode(0o700)).unwrap();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    // A folder Buzz made, changed later, stops every use until it is private.
    let owners = f.root.owners();
    fs::set_permissions(&owners, fs::Permissions::from_mode(0o770)).unwrap();
    f.keys.calls();
    for result in [
        f.vault.read(A, &ns("p"), PLUGIN, &api()).map(drop),
        f.vault.save(B, &ns("p"), PLUGIN, &api(), VALUE),
    ] {
        assert_eq!(result, Err(Error::Unreadable));
    }
    assert!(f.keys.calls().is_empty());
    assert_eq!(f.owner_files(), [format!("{A}.lock"), format!("{A}.vault")]);
    fs::set_permissions(&owners, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(
        &f.vault.read(A, &ns("p"), PLUGIN, &api()).unwrap()[..],
        VALUE
    );
}

#[test]
fn failed_completion_steps_keep_the_intent_for_an_idempotent_retry() {
    let f = fixture();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    let intent = intent();
    f.root.commit_intent(&intent).unwrap();
    let finish = |fault: Option<Point>| -> Result<()> {
        if let Some(point) = fault {
            inject(point);
        }
        let done = f.root.complete()?;
        done.retire_owner(f.keys.as_ref(), A)?;
        done.advance_custody()?;
        done.retire_intent()
    };
    // The key store refuses: nothing is deleted and the intent stays.
    f.keys.refuse(A, StoreError::Denied);
    assert!(finish(None).is_err());
    assert!(f.file(A).is_some());
    f.refuse_clear();
    assert!(finish(Some(Point::Custody)).is_err());
    assert_eq!(
        (
            f.root.custody().unwrap(),
            f.root.pending().unwrap().is_some()
        ),
        (0, true)
    );
    assert!(finish(Some(Point::Retire)).is_err());
    assert_eq!(
        (
            f.root.custody().unwrap(),
            f.root.pending().unwrap().is_some()
        ),
        (1, true)
    );
    finish(None).unwrap();
    assert_eq!(
        (f.root.custody().unwrap(), f.root.pending().unwrap()),
        (2, None)
    );
    assert!(!f.keys.has(A));
    assert!(f.owner_files().is_empty());
}
impl Fixture {
    fn refuse_clear(&self) {
        self.keys.refuse.lock().unwrap().clear();
    }
}

#[test]
fn signing_out_or_resetting_one_identity_leaves_the_others_byte_for_byte() {
    let f = fixture();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    f.vault.save(B, &ns("p"), PLUGIN, &api(), b"bee").unwrap();
    let b_file = f.file(B).unwrap();
    let b_key = f.keys.items.lock().unwrap()[&account(B)].clone();
    f.keys.calls();
    f.vault.reset(A).unwrap();
    assert!(!f.keys.has(A));
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &api()),
        Err(Error::Missing)
    );
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    f.root
        .complete()
        .unwrap()
        .retire_owner(f.keys.as_ref(), A)
        .unwrap();
    assert!(!f.keys.has(A));
    assert_eq!(f.owner_files(), [format!("{B}.lock"), format!("{B}.vault")]);
    assert_eq!(f.file(B).unwrap(), b_file);
    assert_eq!(f.keys.items.lock().unwrap()[&account(B)], b_key);
    assert!(!f
        .keys
        .calls()
        .iter()
        .any(|call| call.ends_with(&account(B)) && !call.starts_with("read")));
}

#[test]
fn erasing_everything_finds_keys_by_file_name_and_reports_what_remains() {
    let f = fixture();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    f.vault.save(B, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    fs::write(f.root.owner_file(A), b"not json").unwrap();
    f.keys.refuse(B, StoreError::Denied);
    let done = f.root.complete().unwrap();
    assert_eq!(
        done.remove_all(f.keys.as_ref()),
        Err(Error::Store(StoreError::Denied))
    );
    assert!(!f.keys.has(A));
    assert_eq!(f.owner_files(), [format!("{B}.lock"), format!("{B}.vault")]);
    // A resumed erase finishes the rest.
    f.refuse_clear();
    done.remove_all(f.keys.as_ref()).unwrap();
    assert!(f.owner_files().is_empty());
    assert!(!f.keys.has(B));
    // A name Buzz doesn't use is left alone; one it uses must be a file.
    fs::write(f.root.owners().join("stray"), b"").unwrap();
    done.remove_all(f.keys.as_ref()).unwrap();
    assert_eq!(f.owner_files(), ["stray"]);
    fs::create_dir(f.root.owner_file(A)).unwrap();
    f.keys.put(A, &[0; KEY]);
    assert!(matches!(
        done.remove_all(f.keys.as_ref()),
        Err(Error::Invalid(_))
    ));
    assert!(f.keys.has(A));
}

#[test]
fn unrelated_files_and_another_identitys_invalid_vault_never_block_an_identity() {
    let f = fixture();
    let c = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
    f.vault.save(c, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    fs::write(f.root.owner_file(c), b"{}").unwrap();
    fs::write(f.root.owners().join("stray"), b"").unwrap();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    f.vault.reset(A).unwrap();
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    f.root
        .complete()
        .unwrap()
        .retire_owner(f.keys.as_ref(), A)
        .unwrap();
    assert!(!f.keys.has(A) && f.keys.has(c));
    assert_eq!(fs::read(f.root.owner_file(c)).unwrap(), b"{}");
    // An invalid slot ID is refused before anything changes, so the
    // identity's other credentials stay readable.
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    let before = f.file(A);
    assert_eq!(
        f.vault.save(
            A,
            &ns("p"),
            PLUGIN,
            &slot("Not An ID", "https://x.example"),
            VALUE
        ),
        Err(Error::Invalid("slot"))
    );
    assert_eq!(f.file(A), before);
    assert_eq!(*f.vault.read(A, &ns("p"), PLUGIN, &api()).unwrap(), VALUE);
    let d = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
    assert!(f
        .vault
        .save(d, &ns("p"), PLUGIN, &slot("", "https://x.example"), VALUE)
        .is_err());
    assert!(!f.keys.has(d) && !f.root.owner_lock(d).exists());
    // A recognized temporary of the identity itself must still be a file.
    fs::create_dir(f.root.owners().join(format!("{A}.vault.abc.tmp"))).unwrap();
    assert!(matches!(f.vault.reset(A), Err(Error::Invalid(_))));
}

#[cfg(unix)]
#[test]
fn a_linked_vault_folder_or_sign_out_record_is_refused_before_anything_changes() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture();
    let elsewhere = tempfile::tempdir().unwrap();
    fs::create_dir_all(f.root.base.join(".buzz-foundation")).unwrap();
    std::os::unix::fs::symlink(
        elsewhere.path(),
        f.root.base.join(".buzz-foundation/plugin-vaults"),
    )
    .unwrap();
    assert!(matches!(
        f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Invalid(_))
    ));
    // Nor does a missing record or count beneath it read as none.
    assert!(matches!(f.root.pending(), Err(Error::Invalid(_))));
    assert!(matches!(f.root.custody(), Err(Error::Invalid(_))));
    assert_eq!(fs::read_dir(elsewhere.path()).unwrap().count(), 0);
    fs::remove_file(f.root.base.join(".buzz-foundation/plugin-vaults")).unwrap();
    // Created folders are private.
    f.vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    let mode = fs::metadata(f.root.owners()).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o700);
    let target = elsewhere.path().join("record");
    fs::write(&target, b"kept").unwrap();
    std::os::unix::fs::symlink(&target, f.root.dir.join(CUSTODY)).unwrap();
    let done = f.root.complete().unwrap();
    assert!(done.advance_custody().is_err());
    assert_eq!(fs::read(&target).unwrap(), b"kept");
    fs::remove_file(f.root.dir.join(CUSTODY)).unwrap();
    done.advance_custody().unwrap();
    done.advance_custody().unwrap();
    assert_eq!(f.root.custody().unwrap(), 2);
    let mode = fs::metadata(f.root.dir.join(CUSTODY))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
}

/// The OS user may keep `.buzz-foundation` elsewhere through a link; the
/// folders Buzz makes inside it still can't be links.
#[cfg(unix)]
#[test]
fn a_linked_buzz_foundation_folder_is_trusted_and_nothing_below_it() {
    use std::os::unix::fs::symlink;
    let home = tempfile::tempdir().unwrap();
    let chosen = tempfile::tempdir().unwrap();
    fs::write(chosen.path().join("unrelated"), b"kept").unwrap();
    let top = home.path().join(".buzz-foundation");
    symlink(chosen.path(), &top).unwrap();
    let root = Root::at(home.path().to_owned(), Build::Debug);
    let keys = Arc::new(FakeKeys::default());
    let vault = Vault::open(root.clone(), keys.clone()).unwrap();
    // Registration reaches disk before any key, through the link too.
    inject(Point::Register);
    assert!(matches!(
        vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Io(_))
    ));
    assert!(!keys.has(A));
    vault.save(A, &ns("p"), PLUGIN, &api(), VALUE).unwrap();
    assert_eq!(&vault.read(A, &ns("p"), PLUGIN, &api()).unwrap()[..], VALUE);
    assert!(chosen.path().join("plugin-vaults/debug/owners").is_dir());
    assert_eq!(root.pending().unwrap(), None);
    let done = root.complete().unwrap();
    done.retire_owner(keys.as_ref(), A).unwrap();
    drop(done);
    assert!(!keys.has(A));
    assert_eq!(fs::read(chosen.path().join("unrelated")).unwrap(), b"kept");
    // A linked build folder is refused, even with no record beneath it.
    let build = chosen.path().join("plugin-vaults/debug");
    fs::rename(&build, chosen.path().join("moved")).unwrap();
    symlink(chosen.path().join("moved"), &build).unwrap();
    keys.calls();
    assert!(matches!(root.pending(), Err(Error::Invalid(_))));
    assert!(matches!(root.custody(), Err(Error::Invalid(_))));
    assert!(matches!(
        vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(root.complete().err(), Some(Error::Invalid(_))));
    assert!(keys.calls().is_empty());
    fs::remove_file(&build).unwrap();
    fs::rename(chosen.path().join("moved"), &build).unwrap();
    assert_eq!(root.pending().unwrap(), None);
    // The folder it names must be private too: a link reaches it, so nothing
    // checks the route there (see `Root::checked`).
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |mode| {
            fs::set_permissions(chosen.path(), fs::Permissions::from_mode(mode)).unwrap();
        };
        mode(0o777);
        assert_eq!(root.pending().unwrap(), Some(None));
        assert!(matches!(root.hold(), Err(Error::Unreadable)));
        assert_eq!(
            vault.save(A, &ns("p"), PLUGIN, &api(), VALUE),
            Err(Error::Unreadable)
        );
        assert!(keys.calls().is_empty());
        mode(0o700);
        assert_eq!(root.pending().unwrap(), None);
    }
    // A link to a file or to nothing is no folder.
    for target in [chosen.path().join("unrelated"), home.path().join("absent")] {
        fs::remove_file(&top).unwrap();
        symlink(&target, &top).unwrap();
        assert!(matches!(root.pending(), Err(Error::Invalid(_))));
        assert!(matches!(root.hold().err(), Some(Error::Invalid(_))));
    }
    assert_eq!(fs::read(chosen.path().join("unrelated")).unwrap(), b"kept");
}

#[cfg(unix)]
#[test]
fn erasing_never_follows_a_linked_owners_folder() {
    let f = fixture();
    let elsewhere = tempfile::tempdir().unwrap();
    let target = elsewhere.path().join("owners");
    fs::create_dir(&target).unwrap();
    for name in [format!("{A}.lock"), format!("{A}.vault")] {
        fs::write(target.join(name), b"kept").unwrap();
    }
    fs::create_dir_all(f.root.dir.clone()).unwrap();
    std::os::unix::fs::symlink(&target, f.root.owners()).unwrap();
    f.keys.put(A, &[0; KEY]);
    let done = f.root.complete().unwrap();
    for result in [
        done.retire_owner(f.keys.as_ref(), A),
        done.remove_all(f.keys.as_ref()),
    ] {
        assert!(matches!(result, Err(Error::Invalid(_))));
    }
    assert!(f.keys.calls().is_empty() && f.keys.has(A));
    assert_eq!(
        fs::read(target.join(format!("{A}.vault"))).unwrap(),
        b"kept"
    );
    assert_eq!(fs::read_dir(&target).unwrap().count(), 2);
}

#[test]
fn management_purges_every_identity_without_reading_keys() {
    let f = fixture();
    let other = slot("other", "https://api.example.com");
    for viewer in [A, B] {
        f.vault
            .save(viewer, &ns("p"), PLUGIN, &api(), VALUE)
            .unwrap();
        f.vault
            .save(viewer, &ns("p"), PLUGIN, &other, VALUE)
            .unwrap();
        f.vault
            .save(viewer, &ns("q"), PLUGIN, &api(), VALUE)
            .unwrap();
        f.vault
            .save(viewer, &ns("p"), "example.unrelated", &api(), VALUE)
            .unwrap();
    }
    // B's key is locked, and one of its unrelated rows fails authentication.
    f.keys.refuse(B, StoreError::Denied);
    f.edit(B, |json| {
        let entries = json["entries"].as_array_mut().unwrap();
        let row = entries
            .iter_mut()
            .find(|e| e["plugin"] == "example.unrelated")
            .unwrap();
        row["ciphertext"] = STANDARD.encode([0; 40]).into();
    });
    f.keys.calls();
    let manage = f.root.manage().unwrap();
    // An update that changed `api`'s policy keeps only `other`.
    manage
        .purge(
            &ns("p"),
            Some(PLUGIN),
            &[("other".into(), other.policy_hash())],
        )
        .unwrap();
    drop(manage);
    assert!(f.keys.calls().is_empty());
    f.refuse_clear();
    for viewer in [A, B] {
        assert_eq!(
            f.vault.read(viewer, &ns("p"), PLUGIN, &api()),
            Err(Error::Missing)
        );
        assert!(f.vault.read(viewer, &ns("p"), PLUGIN, &other).is_ok());
        assert!(f.vault.read(viewer, &ns("q"), PLUGIN, &api()).is_ok());
    }
    assert!(f
        .vault
        .read(A, &ns("p"), "example.unrelated", &api())
        .is_ok());
    assert_eq!(
        f.vault.read(B, &ns("p"), "example.unrelated", &api()),
        Err(Error::Unreadable)
    );
    // A removal whose folder sync was uncertain is synced again on retry,
    // though nothing is left to remove; until then the purge fails.
    let manage = f.root.manage().unwrap();
    inject(Point::AfterRename);
    assert_eq!(
        manage.purge(&ns("p"), Some(PLUGIN), &[]),
        Err(Error::Uncertain)
    );
    let removed = f.file(A).unwrap();
    inject(Point::Settle);
    assert!(manage.purge(&ns("p"), Some(PLUGIN), &[]).is_err());
    trace();
    manage.purge(&ns("p"), Some(PLUGIN), &[]).unwrap();
    assert_eq!(trace(), ["Settle"]);
    assert_eq!(f.file(A).unwrap(), removed);
    drop(manage);
    // The policy returning to `api`'s old one finds nothing to revive.
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &api()),
        Err(Error::Missing)
    );
    // A vault that reads but is invalid stays as it is and unusable; the
    // others still purge.
    let oversized = vec![b' '; MAX_FILE as usize + 1];
    for invalid in [b"{}".as_slice(), &oversized] {
        fs::write(f.root.owner_file(B), invalid).unwrap();
        let manage = f.root.manage().unwrap();
        manage.purge(&ns("p"), Some(PLUGIN), &[]).unwrap();
        drop(manage);
        assert_eq!(fs::read(f.root.owner_file(B)).unwrap(), invalid);
        assert!(matches!(
            f.vault.read(B, &ns("q"), PLUGIN, &api()),
            Err(Error::Invalid(_))
        ));
        assert!(matches!(
            f.vault.save(B, &ns("q"), PLUGIN, &api(), VALUE),
            Err(Error::Invalid(_))
        ));
    }
    // One that can't be read leaves the purge incomplete.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file = f.root.owner_file(B);
        fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
        let manage = f.root.manage().unwrap();
        assert!(matches!(
            manage.purge(&ns("p"), Some(PLUGIN), &[]),
            Err(Error::Io(_))
        ));
        drop(manage);
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    }
    // Only Reset clears it, deleting its old key before a new save.
    f.keys.put(B, &[0; KEY]);
    f.vault.reset(B).unwrap();
    assert!(!f.keys.has(B) && f.file(B).is_none());
    f.vault.save(B, &ns("q"), PLUGIN, &api(), VALUE).unwrap();
    let manage = f.root.manage().unwrap();
    manage.purge(&ns("q"), None, &[]).unwrap();
    drop(manage);
    assert_eq!(
        f.vault.read(A, &ns("p"), PLUGIN, &other),
        Err(Error::Missing)
    );
    assert_eq!(
        f.vault.read(A, &ns("q"), PLUGIN, &api()),
        Err(Error::Missing)
    );
    assert!(f
        .vault
        .read(A, &ns("p"), "example.unrelated", &api())
        .is_ok());
}

#[test]
fn profile_namespaces_are_stable_and_distinct() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("not-yet").join("home");
    let before = namespace(&home, "default").unwrap();
    fs::create_dir_all(&home).unwrap();
    assert_eq!(namespace(&home, "default").unwrap(), before);
    assert_ne!(namespace(&home, "other").unwrap(), before);
    assert_ne!(namespace(dir.path(), "default").unwrap(), before);
    assert!(namespace(&home, "Bad Profile").is_err());
}
