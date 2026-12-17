//! Managed sources through the registered commands, against one live
//! synthetic registry, identity and agent list per fixture.
use crate::host_files::managed_tests::{commands, digest, Fixture};
use crate::host_files::{ManagedFiles, BYTE_WORK};
use buzz_agent_controller::{AppAgent, Secret};
use std::path::PathBuf;
use tauri::Manager as _;

const RELAY: &str = "wss://relay.example";

pub(crate) struct Agents {
    _dir: tempfile::TempDir,
    pub(crate) host: crate::app_agents::AppAgentHost,
    pub(crate) agent: AppAgent,
    key: Secret,
    pub(crate) path: PathBuf,
}

/// One unprotected agent of the fixture identity's owner, run by this copy.
pub(crate) fn agents() -> Agents {
    let owner = crate::identity::IdentityHost::fixture()
        .current_viewer()
        .unwrap()
        .unwrap();
    let key = Secret::generate().unwrap();
    let agent = row(&key, &owner);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("identities.json");
    let host = crate::app_agents::AppAgentHost::holding(
        path.clone(),
        &agent,
        Secret::parse(&key.hex(), key.pubkey()).unwrap(),
        crate::federated_identity::agent::AgentTokens::unconfigured(),
    );
    host.claim_for_test(&agent.pubkey);
    Agents {
        _dir: dir,
        host,
        agent,
        key,
        path,
    }
}

fn row(key: &Secret, owner: &str) -> AppAgent {
    AppAgent {
        pubkey: key.pubkey().into(),
        relay: RELAY.into(),
        owner: owner.into(),
        auth: r#"["auth","owner","","sig"]"#.into(),
        agent_type: "p/t".into(),
        name: "Ada".into(),
        picture: None,
        profile: None,
        about: None,
        deleted: false,
        deleting: false,
        home: None,
        joining: false,
        protection: None,
        protection_revision: 0,
    }
}

pub(crate) fn fixture(agents: &Agents) -> Fixture {
    Fixture::with_agents(
        serde_json::json!({"managedFiles":true}),
        agents.host.clone(),
    )
}

fn headers(f: &Fixture, bytes: &[u8], recipient: Option<&AppAgent>) -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::from_iter([
        (
            reqwest::header::HeaderName::from_static("x-buzz-plugin-id"),
            "example.bytes".parse().unwrap(),
        ),
        (
            reqwest::header::HeaderName::from_static("x-buzz-plugin-revision"),
            f.revision.parse().unwrap(),
        ),
        (
            reqwest::header::HeaderName::from_static("x-buzz-sha256"),
            digest(bytes).parse().unwrap(),
        ),
    ]);
    if let Some(agent) = recipient {
        headers.insert("x-buzz-recipient-pubkey", agent.pubkey.parse().unwrap());
        headers.insert("x-buzz-recipient-relay", agent.relay.parse().unwrap());
    }
    headers
}

pub(crate) fn issue(
    f: &Fixture,
    bytes: &[u8],
    agent: &AppAgent,
) -> Result<serde_json::Value, String> {
    f.ipc(
        "plugin_host_save_bytes",
        tauri::ipc::InvokeBody::Raw(bytes.to_vec()),
        headers(f, bytes, Some(agent)),
    )
    .map(|r| r.deserialize().unwrap())
}

fn start_issue(
    f: &Fixture,
    bytes: &[u8],
    agent: &AppAgent,
) -> std::sync::mpsc::Receiver<tauri::ipc::InvokeResponse> {
    f.start_ipc(
        "plugin_host_save_bytes",
        tauri::ipc::InvokeBody::Raw(bytes.to_vec()),
        headers(f, bytes, Some(agent)),
    )
}

fn read_body(source: &str, pubkey: &str, relay: &str) -> tauri::ipc::InvokeBody {
    tauri::ipc::InvokeBody::Json(serde_json::json!({"source":source,"pubkey":pubkey,"relay":relay}))
}

pub(crate) fn read(f: &Fixture, source: &str, agent: &AppAgent) -> Result<Vec<u8>, String> {
    f.ipc(
        "app_agent_read_managed_source",
        read_body(source, &agent.pubkey, &agent.relay),
        Default::default(),
    )
    .map(raw)
}

fn raw(body: tauri::ipc::InvokeResponseBody) -> Vec<u8> {
    match body {
        tauri::ipc::InvokeResponseBody::Raw(bytes) => bytes,
        tauri::ipc::InvokeResponseBody::Json(json) => panic!("expected raw bytes, got {json}"),
    }
}

pub(crate) fn token(saved: &serde_json::Value) -> String {
    saved["source"]["managedSource"]
        .as_str()
        .expect("requested source")
        .to_owned()
}

fn files(f: &Fixture) -> usize {
    std::fs::read_dir(f.root())
        .map(|entries| entries.count().saturating_sub(1))
        .unwrap_or(0)
}

fn sources(f: &Fixture) -> usize {
    f.app
        .state::<ManagedFiles>()
        .1
        .records
        .lock()
        .unwrap()
        .len()
}

fn response(reply: &std::sync::mpsc::Receiver<tauri::ipc::InvokeResponse>) -> Result<(), String> {
    match reply
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("native fixture IPC watchdog")
    {
        tauri::ipc::InvokeResponse::Ok(_) => Ok(()),
        tauri::ipc::InvokeResponse::Err(error) => Err(error.0.to_string()),
    }
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

async fn entered(ready: tokio::sync::oneshot::Receiver<()>) {
    tokio::time::timeout(std::time::Duration::from_secs(10), ready)
        .await
        .expect("gate watchdog")
        .unwrap();
}

#[cfg(any(unix, windows))]
#[test]
fn issued_source_reads_exact_bytes_only_for_its_recipient_until_management_retires_it() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let bytes = [0, 159, 255, 1, 7];
    let saved = issue(&f, &bytes, &agents.agent).unwrap();
    let source = token(&saved);
    assert_eq!(uuid::Uuid::parse_str(&source).unwrap().to_string(), source);
    assert!(saved.get("releaseAfterSend").is_none());
    assert_eq!(saved["sha256"], digest(&bytes));
    let path = PathBuf::from(saved["path"].as_str().unwrap());
    assert_eq!(std::fs::read(&path).unwrap(), bytes);

    // Reading neither consumes the source nor touches the file.
    assert_eq!(read(&f, &source, &agents.agent).unwrap(), bytes);
    assert_eq!(read(&f, &source, &agents.agent).unwrap(), bytes);
    assert_eq!(std::fs::read(&path).unwrap(), bytes);

    // No other recipient, unknown or malformed token reads it.
    let other = row(&Secret::generate().unwrap(), &agents.agent.owner);
    assert!(read(&f, &source, &other).is_err());
    assert!(read(&f, &uuid::Uuid::new_v4().to_string(), &agents.agent).is_err());
    assert!(read(&f, &source.to_uppercase(), &agents.agent).is_err());
    assert!(f
        .ipc(
            "app_agent_read_managed_source",
            read_body(&source, &agents.agent.pubkey, "wss://relay.example/"),
            Default::default(),
        )
        .is_err());

    // Ordinary saves stay as they were: no source, no recipient needed.
    let plain = f.save(b"plain", &digest(b"plain")).unwrap();
    assert!(plain.get("source").is_none());

    // Turning the plugin off and on again retires the source for good.
    f.manager.change("disable", "example.bytes").unwrap();
    f.manager.change("enable", "example.bytes").unwrap();
    assert!(read(&f, &source, &agents.agent)
        .unwrap_err()
        .contains("unavailable"));
    assert_eq!(
        std::fs::read(&path).unwrap(),
        bytes,
        "no cleanup on retirement"
    );
    let fresh = issue(&f, b"again", &agents.agent).unwrap();
    assert_eq!(read(&f, &token(&fresh), &agents.agent).unwrap(), b"again");
}

#[cfg(any(unix, windows))]
#[test]
fn a_request_queued_behind_a_retirement_refuses_even_once_the_plugin_is_enabled_again() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    runtime().block_on(async {
        let held = BYTE_WORK.acquire().await.unwrap();
        let (gate, ready) = tokio::sync::oneshot::channel();
        f.app.state::<ManagedFiles>().2.lock().unwrap().captured = Some(gate);
        let reply = start_issue(&f, b"queued", &agents.agent);
        entered(ready).await;
        // Its first registry sample would find this same release enabled.
        f.manager.change("disable", "example.bytes").unwrap();
        f.manager.change("enable", "example.bytes").unwrap();
        drop(held);
        assert!(response(&reply).unwrap_err().contains("unavailable"));
    });
    assert_eq!(files(&f), 0);
    assert_eq!(sources(&f), 0);
    // A request that enters after the retirement is issued.
    let saved = issue(&f, b"later", &agents.agent).unwrap();
    assert_eq!(read(&f, &token(&saved), &agents.agent).unwrap(), b"later");
}

#[cfg(any(unix, windows))]
#[test]
fn a_writer_past_its_observation_refuses_and_cleans_up_when_retired_before_commit() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    runtime().block_on(async {
        let (gate, ready) = tokio::sync::oneshot::channel();
        let (release, allowed) = std::sync::mpsc::channel();
        f.app.state::<ManagedFiles>().hold_save(gate, allowed);
        let reply = start_issue(&f, b"in flight", &agents.agent);
        entered(ready).await;
        assert_eq!(files(&f), 1, "written and synced, not yet committed");
        f.manager.change("disable", "example.bytes").unwrap();
        f.manager.change("enable", "example.bytes").unwrap();
        release.send(()).unwrap();
        assert!(response(&reply).is_err());
        assert_eq!(files(&f), 0, "the refused save was cleaned up");

        // A retirement that leaves the plugin's save eligibility alone is
        // caught by the epoch alone.
        let (gate, ready) = tokio::sync::oneshot::channel();
        let (release, allowed) = std::sync::mpsc::channel();
        f.app.state::<ManagedFiles>().hold_save(gate, allowed);
        let reply = start_issue(&f, b"in flight", &agents.agent);
        entered(ready).await;
        f.app.state::<ManagedFiles>().1.retire();
        release.send(()).unwrap();
        assert!(response(&reply).unwrap_err().contains("unavailable"));
    });
    assert_eq!(files(&f), 0, "the refused save was cleaned up");
    assert_eq!(sources(&f), 0);
}

#[cfg(any(unix, windows))]
#[test]
fn a_read_queued_behind_a_retirement_refuses() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let source = token(&issue(&f, b"held", &agents.agent).unwrap());
    runtime().block_on(async {
        let held = BYTE_WORK.acquire().await.unwrap();
        let (gate, ready) = tokio::sync::oneshot::channel();
        f.app.state::<ManagedFiles>().2.lock().unwrap().captured = Some(gate);
        let reply = f.start_ipc(
            "app_agent_read_managed_source",
            read_body(&source, &agents.agent.pubkey, &agents.agent.relay),
            Default::default(),
        );
        entered(ready).await;
        // Retirement keeps every record, even one it could take: the epoch
        // alone must end it.
        let files = f.app.state::<ManagedFiles>();
        let records = files.1.records.lock().unwrap();
        files.1.retire();
        drop(records);
        assert_eq!(sources(&f), 1);
        drop(held);
        assert!(response(&reply).unwrap_err().contains("unavailable"));
    });
}

#[cfg(any(unix, windows))]
#[test]
fn only_an_eligible_recipient_of_the_owner_run_here_can_be_issued_a_source() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let refused = |agent: &AppAgent| {
        let error = issue(&f, b"nope", agent).unwrap_err();
        assert_eq!(files(&f), 0, "{error}");
        error
    };
    // Another owner's agent, then protected, joining and deleting rows.
    let key = Secret::generate().unwrap();
    let foreign = row(&key, &"f".repeat(64));
    agents.host.also_holding_for_test(
        agents.path.clone(),
        &[&agents.agent, &foreign],
        Secret::parse(&key.hex(), key.pubkey()).unwrap(),
    );
    agents.host.claim_for_test(&foreign.pubkey);
    refused(&foreign);
    let changes: [fn(&mut AppAgent); 3] = [
        |agent| agent.joining = true,
        |agent| agent.deleting = true,
        |agent| {
            agent.protection = Some(buzz_agent_controller::ProtectionBinding {
                provider: "example.guard".into(),
                policy: serde_json::json!({}),
            })
        },
    ];
    for change in changes {
        let mut changed = agents.agent.clone();
        change(&mut changed);
        std::fs::write(&agents.path, serde_json::to_vec(&[&changed]).unwrap()).unwrap();
        refused(&agents.agent);
    }
    std::fs::write(&agents.path, serde_json::to_vec(&[&agents.agent]).unwrap()).unwrap();
    // A community given in another spelling, and recipient with cleanup.
    let mut spelled = agents.agent.clone();
    spelled.relay = "wss://relay.example/".into();
    refused(&spelled);
    let mut release = headers(&f, b"both", Some(&agents.agent));
    release.insert("x-buzz-release-after-send", "1".parse().unwrap());
    assert!(f
        .ipc(
            "plugin_host_save_bytes",
            tauri::ipc::InvokeBody::Raw(b"both".to_vec()),
            release,
        )
        .unwrap_err()
        .contains("recipient"));
    assert_eq!(files(&f), 0);
    // The same row, now eligible again, is issued one.
    assert!(issue(&f, b"yes", &agents.agent).is_ok());
}

#[cfg(any(unix, windows))]
#[test]
fn page_row_and_account_retirement_each_end_a_source() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let source = token(&issue(&f, b"page", &agents.agent).unwrap());
    f.app.state::<crate::host_request::HostCalls>().page_load();
    assert!(read(&f, &source, &agents.agent).is_err());

    let source = token(&issue(&f, b"row", &agents.agent).unwrap());
    agents
        .host
        .forget_row_for_test(&agents.agent.pubkey, &agents.agent.relay);
    assert!(read(&f, &source, &agents.agent).is_err());
    agents
        .host
        .reopen_row_for_test(&agents.agent.pubkey, &agents.agent.relay);
    assert!(
        read(&f, &source, &agents.agent).is_err(),
        "a reopened row is a new incarnation"
    );

    let source = token(&issue(&f, b"protected", &agents.agent).unwrap());
    let mut changed = agents.agent.clone();
    changed.protection_revision = 1;
    std::fs::write(&agents.path, serde_json::to_vec(&[&changed]).unwrap()).unwrap();
    assert!(read(&f, &source, &agents.agent).is_err());
}

#[cfg(unix)]
#[test]
fn a_source_reads_only_its_own_private_regular_file() {
    use std::os::unix::fs::PermissionsExt as _;
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let saved = issue(&f, b"anchored", &agents.agent).unwrap();
    let source = token(&saved);
    let path = PathBuf::from(saved["path"].as_str().unwrap());

    // Same bytes under the same name, but another file: refused.
    let copy = f.root().join("copy");
    std::fs::write(&copy, b"anchored").unwrap();
    std::fs::set_permissions(&copy, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::rename(&copy, &path).unwrap();
    assert!(read(&f, &source, &agents.agent).is_err());

    let saved = issue(&f, b"linked", &agents.agent).unwrap();
    let source = token(&saved);
    let path = PathBuf::from(saved["path"].as_str().unwrap());
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(read(&f, &source, &agents.agent).is_err());
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(read(&f, &source, &agents.agent).unwrap(), b"linked");
    let second = f.temp.path().join("second-link");
    std::fs::hard_link(&path, &second).unwrap();
    assert!(read(&f, &source, &agents.agent).is_err());
    std::fs::remove_file(&second).unwrap();
    assert_eq!(read(&f, &source, &agents.agent).unwrap(), b"linked");

    let saved = issue(&f, b"symlink", &agents.agent).unwrap();
    let source = token(&saved);
    let path = PathBuf::from(saved["path"].as_str().unwrap());
    let elsewhere = f.temp.path().join("elsewhere");
    std::fs::rename(&path, &elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &path).unwrap();
    assert!(read(&f, &source, &agents.agent).is_err());
    // The saver itself refuses a root holding a symlink.
    std::fs::remove_file(&path).unwrap();

    // A missing root is refused, never created by a read.
    let saved = issue(&f, b"gone", &agents.agent).unwrap();
    let source = token(&saved);
    let moved = f.temp.path().join("moved-root");
    std::fs::rename(f.root(), &moved).unwrap();
    assert!(read(&f, &source, &agents.agent).is_err());
    assert!(!f.root().exists());
}

#[cfg(any(unix, windows))]
#[test]
fn only_the_main_view_reads_a_source() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let source = token(&issue(&f, b"main", &agents.agent).unwrap());
    let other = tauri::WebviewWindowBuilder::new(&f.app, "other", Default::default())
        .build()
        .unwrap();
    let (reply, result) = std::sync::mpsc::sync_channel(1);
    other.as_ref().clone().on_message(
        tauri::webview::InvokeRequest {
            cmd: "app_agent_read_managed_source".into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: other.url().unwrap(),
            body: read_body(&source, &agents.agent.pubkey, &agents.agent.relay),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.into(),
        },
        Box::new(move |_window, _command, response, _callback, _error| {
            let _ = reply.send(response);
        }),
    );
    assert!(matches!(
        result
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap(),
        tauri::ipc::InvokeResponse::Err(_)
    ));
    assert_eq!(read(&f, &source, &agents.agent).unwrap(), b"main");
}

fn delete(f: &Fixture, saved: &serde_json::Value) {
    f.ipc(
        "plugin_host_delete_managed_file",
        tauri::ipc::InvokeBody::Json(serde_json::json!({
            "id":"example.bytes","revision":f.revision,"path":saved["path"]
        })),
        Default::default(),
    )
    .unwrap();
}

/// What any registry save does, from a writer that retires nothing here.
fn replace_registry(f: &Fixture) {
    let registry = f.manager.storage_root().join("registry.json");
    let next = registry.with_extension("next");
    std::fs::copy(&registry, &next).unwrap();
    std::fs::rename(&next, &registry).unwrap();
}

/// The app's note that a send shares `source`, uploaded as `bytes` at `url`.
pub(crate) fn shared(source: &str, url: &str, bytes: &[u8]) -> serde_json::Value {
    serde_json::json!({
        "managedSource":source,"url":url,"sha256":digest(bytes),"size":bytes.len()
    })
}

/// The one `imeta` tag of a post attaching `bytes` uploaded at `url`.
pub(crate) fn imeta(url: &str, bytes: &[u8]) -> Vec<String> {
    vec![
        "imeta".into(),
        format!("url {url}"),
        format!("x {}", digest(bytes)),
        format!("size {}", bytes.len()),
    ]
}

/// Posts a kind 9 event with `tags` as the fixture agent, through a local
/// community that reads exactly one request and answers it as `outcome`
/// says: `accepted`, `refused`, or `lost` for no reply at all. `notes` are
/// the sources the app noted the send shares.
pub(crate) fn send(
    f: &Fixture,
    agents: &Agents,
    tags: Vec<Vec<String>>,
    notes: serde_json::Value,
    outcome: &'static str,
) -> Result<serde_json::Value, String> {
    let registry = f.app.state::<ManagedFiles>().inner().clone();
    let root = f.root();
    runtime().block_on(async {
        let tokens = crate::federated_identity::agent::AgentTokens::unconfigured();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut agent = agents.agent.clone();
        let stamp = tokens.stamp(&agent.pubkey, &agent.relay).unwrap();
        let evidence = tokens.authorize(&agent, &agents.key, stamp).await.unwrap();
        agent.relay = format!("http://{}", listener.local_addr().unwrap());
        let signed = agent.sign(&agents.key, 9, "shared".into(), tags).unwrap();
        let server = tokio::spawn(community(listener, outcome));
        let sent = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            crate::app_agents::confirmed_post(
                &agent,
                &agents.key,
                evidence,
                signed,
                registry,
                Some(root),
                crate::app_agents::SentFiles {
                    community: agents.agent.relay.clone(),
                    attachments: None,
                    sources: Some(notes),
                },
            ),
        )
        .await
        .expect("send watchdog");
        server.await.unwrap();
        sent
    })
}

async fn community(listener: tokio::net::TcpListener, outcome: &'static str) {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let (mut socket, _) =
        tokio::time::timeout(std::time::Duration::from_secs(10), listener.accept())
            .await
            .expect("community accept watchdog")
            .unwrap();
    let mut head = vec![];
    while !head.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        socket.read_exact(&mut byte).await.unwrap();
        head.push(byte[0]);
    }
    let size: usize = String::from_utf8(head)
        .unwrap()
        .lines()
        .find_map(|line| {
            line.to_ascii_lowercase()
                .strip_prefix("content-length: ")
                .map(str::to_owned)
        })
        .unwrap()
        .parse()
        .unwrap();
    let mut body = vec![0; size];
    socket.read_exact(&mut body).await.unwrap();
    let received: serde_json::Value = serde_json::from_slice(&body).unwrap();
    if outcome == "lost" {
        return;
    }
    let receipt =
        serde_json::json!({"accepted":outcome == "accepted","event_id":received["id"]}).to_string();
    socket
        .write_all(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{receipt}",
                receipt.len()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
}

/// Confirms a post sharing `saved`'s source, uploaded unchanged.
pub(crate) fn share(f: &Fixture, agents: &Agents, saved: &serde_json::Value, bytes: &[u8]) {
    let url = format!("https://media.example/{}", digest(bytes));
    send(
        f,
        agents,
        vec![imeta(&url, bytes)],
        serde_json::json!([shared(&token(saved), &url, bytes)]),
        "accepted",
    )
    .unwrap();
}

fn exists(saved: &serde_json::Value) -> bool {
    PathBuf::from(saved["path"].as_str().unwrap()).exists()
}

#[cfg(any(unix, windows))]
#[test]
fn a_send_confirmed_after_retirement_and_an_intervening_save_reclaims_exactly_its_file() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let sent = issue(&f, b"shared", &agents.agent).unwrap();
    let unsent = issue(&f, b"unsent", &agents.agent).unwrap();
    // The worker exports the bytes, then the plugin's management retires
    // every source and a registry writer replaces the file.
    assert_eq!(read(&f, &token(&sent), &agents.agent).unwrap(), b"shared");
    f.manager.change("disable", "example.bytes").unwrap();
    f.manager.change("enable", "example.bytes").unwrap();
    replace_registry(&f);
    assert!(read(&f, &token(&sent), &agents.agent).is_err());
    let between = f.save(b"between", &digest(b"between")).unwrap();
    assert_eq!(sources(&f), 2, "retirement ends reading, not the evidence");
    assert_eq!(files(&f), 3);

    // The send returns as soon as it is confirmed, before any cleanup could
    // take the byte permit.
    let held = runtime().block_on(BYTE_WORK.acquire()).unwrap();
    share(&f, &agents, &sent, b"shared");
    assert!(exists(&sent), "no cleanup ran while the permit was held");
    drop(held);
    assert!(read(&f, &token(&sent), &agents.agent).is_err());

    // No detached cleanup: the next save reclaims the original, only it.
    let next = f.save(b"next", &digest(b"next")).unwrap();
    assert!(!exists(&sent));
    assert!(exists(&unsent) && exists(&between) && exists(&next));
    assert_eq!(sources(&f), 1);
    assert_eq!(files(&f), 3);
}

#[cfg(any(unix, windows))]
#[test]
fn shared_sources_free_their_slots_and_storage_far_past_sixteen_and_64_mib() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let kept = issue(&f, b"kept unsent", &agents.agent).unwrap();
    for n in 0..20u8 {
        let bytes = vec![n; 4 * 1024 * 1024];
        let saved = issue(&f, &bytes, &agents.agent).unwrap();
        assert_eq!(files(&f), 2, "round {n}: only the kept and the new file");
        assert_eq!(sources(&f), 2, "round {n}");
        assert_eq!(read(&f, &token(&saved), &agents.agent).unwrap(), bytes);
        share(&f, &agents, &saved, &bytes);
    }
    // 20 completions and 80 MiB of sequential output later, the unsent file
    // is still there and still reads.
    assert_eq!(
        read(&f, &token(&kept), &agents.agent).unwrap(),
        b"kept unsent"
    );
}

#[cfg(any(unix, windows))]
#[test]
fn occupied_unsent_sources_refuse_more_output_without_evicting_any() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let saved: Vec<_> = (0..16u8)
        .map(|n| issue(&f, &[n], &agents.agent).unwrap())
        .collect();
    let error = issue(&f, b"more", &agents.agent).unwrap_err();
    assert!(error.contains("full"), "{error}");
    assert!(f.save(b"plain", &digest(b"plain")).is_err());
    for (n, saved) in saved.iter().enumerate() {
        assert_eq!(read(&f, &token(saved), &agents.agent).unwrap(), [n as u8]);
    }
    // Explicit deletion frees exactly its own slot.
    delete(&f, &saved[0]);
    assert_eq!(sources(&f), 15);
    assert!(issue(&f, b"more", &agents.agent).is_ok());

    // Storage fills by size as well: four 16 MiB sources fill 64 MiB.
    let f = fixture(&agents);
    let large: Vec<_> = (0..4u8)
        .map(|n| {
            let bytes = vec![n; 16 * 1024 * 1024];
            (issue(&f, &bytes, &agents.agent).unwrap(), bytes)
        })
        .collect();
    let error = issue(&f, b"x", &agents.agent).unwrap_err();
    assert!(error.contains("full"), "{error}");
    for (saved, bytes) in &large {
        assert_eq!(&read(&f, &token(saved), &agents.agent).unwrap(), bytes);
    }
}

#[cfg(any(unix, windows))]
#[test]
fn only_a_confirmed_coherent_send_by_its_recipient_ends_a_source() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let saved = issue(&f, b"retry me", &agents.agent).unwrap();
    let source = token(&saved);
    let url = "https://media.example/retry";
    let note = shared(&source, url, b"retry me");
    let readable = |why: &str| {
        let _ = f.save(why.as_bytes(), &digest(why.as_bytes())).unwrap();
        assert_eq!(
            read(&f, &source, &agents.agent).unwrap(),
            b"retry me",
            "{why}"
        );
        assert!(exists(&saved), "{why}");
    };
    // Unknown and refused outcomes leave it current for a retry.
    assert!(send(
        &f,
        &agents,
        vec![imeta(url, b"retry me")],
        serde_json::json!([note]),
        "lost"
    )
    .is_err());
    readable("lost reply");
    assert!(send(
        &f,
        &agents,
        vec![imeta(url, b"retry me")],
        serde_json::json!([note]),
        "refused"
    )
    .is_err());
    readable("refused");

    // Confirmed, but the notes don't hold together with one attachment.
    let split = vec![
        vec!["imeta".into(), format!("url {url}")],
        vec![
            "imeta".into(),
            format!("x {}", digest(b"retry me")),
            "size 8".into(),
        ],
    ];
    let other = shared(&source, "https://media.example/other", b"retry me");
    let mut unknown = note.clone();
    unknown["path"] = "/elsewhere".into();
    let cases = [
        ("split receipt", split, serde_json::json!([note])),
        (
            "conflicting notes",
            vec![
                imeta(url, b"retry me"),
                imeta("https://media.example/other", b"retry me"),
            ],
            serde_json::json!([note, other]),
        ),
        (
            "too many notes",
            vec![imeta(url, b"retry me")],
            serde_json::Value::Array(vec![note.clone(); 17]),
        ),
        (
            "unknown field",
            vec![imeta(url, b"retry me")],
            serde_json::json!([unknown]),
        ),
    ];
    for (why, tags, notes) in cases {
        send(&f, &agents, tags, notes, "accepted").unwrap();
        readable(why);
    }

    // Another agent's send never ends it.
    let key = Secret::generate().unwrap();
    let posted = row(&key, &agents.agent.owner);
    agents.host.also_holding_for_test(
        agents.path.clone(),
        &[&agents.agent, &posted],
        Secret::parse(&key.hex(), key.pubkey()).unwrap(),
    );
    let stranger = Agents {
        _dir: tempfile::tempdir().unwrap(),
        host: agents.host.clone(),
        agent: posted,
        key,
        path: agents.path.clone(),
    };
    send(
        &f,
        &stranger,
        vec![imeta(url, b"retry me")],
        serde_json::json!([note]),
        "accepted",
    )
    .unwrap();
    readable("another agent's send");

    // The same note twice is one, and it ends the pickup.
    send(
        &f,
        &agents,
        vec![imeta(url, b"retry me")],
        serde_json::json!([note, note]),
        "accepted",
    )
    .unwrap();
    assert!(read(&f, &source, &agents.agent).is_err());
    f.save(b"after", &digest(b"after")).unwrap();
    assert!(!exists(&saved));
    assert_eq!(sources(&f), 0);
}

#[cfg(unix)]
#[test]
fn reclamation_waits_for_file_reads_and_removes_only_the_original_object() {
    use std::os::unix::fs::PermissionsExt as _;
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let saved = issue(&f, b"original", &agents.agent).unwrap();
    share(&f, &agents, &saved, b"original");

    // A file read in progress defers it, still counted, to a later save.
    let lease = crate::host_files::FileReadLease::new().unwrap();
    f.save(b"during", &digest(b"during")).unwrap();
    assert!(exists(&saved));
    assert_eq!(sources(&f), 1);
    drop(lease);
    f.save(b"later", &digest(b"later")).unwrap();
    assert!(!exists(&saved));
    assert_eq!(sources(&f), 0);

    // A same-named replacement with the same bytes is another file: it stays,
    // counted as ordinary storage, and the gone original's record drops.
    let saved = issue(&f, b"original", &agents.agent).unwrap();
    share(&f, &agents, &saved, b"original");
    let path = PathBuf::from(saved["path"].as_str().unwrap());
    let copy = f.root().join("copy");
    std::fs::write(&copy, b"original").unwrap();
    std::fs::set_permissions(&copy, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::rename(&copy, &path).unwrap();
    f.save(b"again", &digest(b"again")).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"original");
    assert_eq!(sources(&f), 0);
}

#[cfg(any(unix, windows))]
#[test]
fn reclamation_starts_nothing_past_the_save_deadline_and_a_later_save_finishes_it() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    // Issue both before sharing either: a save reclaims what is already completed.
    let bytes = [b"first".as_slice(), b"second"];
    let shared: Vec<_> = bytes
        .iter()
        .map(|bytes| issue(&f, bytes, &agents.agent).unwrap())
        .collect();
    for (saved, bytes) in shared.iter().zip(bytes) {
        share(&f, &agents, saved, bytes);
    }
    assert!(shared.iter().all(exists));
    assert_eq!(sources(&f), 2);
    let registry = f.app.state::<ManagedFiles>().inner().clone();
    let (gate, ready) = tokio::sync::oneshot::channel();
    let (release, allowed) = std::sync::mpsc::channel();
    *registry.1.reclaiming.lock().unwrap() = Some((gate, allowed));
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
    let (manager, revision, root) = (f.manager.clone(), f.revision.clone(), f.root());
    let saver = std::thread::spawn(move || {
        crate::host_files::save_managed(crate::host_files::ManagedSave {
            root: &root,
            bytes: b"late",
            hash: &digest(b"late"),
            deadline,
            manager: &manager,
            id: "example.bytes",
            revision: &revision,
            registry: Some(&registry),
            consent: None,
            retrieval: None,
            issues_source: false,
            finish: None,
        })
        .map(|_| ())
    });
    // One original is gone; the deadline passes before the next is touched.
    runtime().block_on(entered(ready));
    std::thread::sleep(deadline.saturating_duration_since(std::time::Instant::now()));
    release.send(()).unwrap();
    let error = saver.join().unwrap().unwrap_err();
    assert!(error.contains("expired"), "{error}");
    assert_eq!(shared.iter().filter(|saved| exists(saved)).count(), 1);
    assert_eq!(sources(&f), 1, "the untouched one keeps its record");
    assert_eq!(files(&f), 1);

    f.save(b"next", &digest(b"next")).unwrap();
    assert!(shared.iter().all(|saved| !exists(saved)));
    assert_eq!(sources(&f), 0);
}

#[cfg(any(unix, windows))]
#[test]
fn a_completed_source_refuses_at_once_instead_of_waiting_for_admission() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let saved = issue(&f, b"shared", &agents.agent).unwrap();
    share(&f, &agents, &saved, b"shared");
    // Still current and retained, with the only byte permit taken: a read
    // that queued would outlast the fixture's watchdog.
    let held = runtime().block_on(BYTE_WORK.acquire()).unwrap();
    let error = read(&f, &token(&saved), &agents.agent).unwrap_err();
    assert!(error.contains("unavailable"), "{error}");
    drop(held);
    assert!(exists(&saved));
    assert_eq!(sources(&f), 1);
}

/// Unix lets a held root be renamed; Windows holds it without delete sharing.
#[cfg(unix)]
#[test]
fn a_root_replaced_under_its_held_lock_refuses_and_keeps_its_evidence() {
    use std::os::unix::fs::DirBuilderExt as _;
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let kept = issue(&f, b"kept", &agents.agent).unwrap();
    let done = issue(&f, b"done", &agents.agent).unwrap();
    share(&f, &agents, &done, b"done");
    let name = |saved: &serde_json::Value| {
        PathBuf::from(saved["path"].as_str().unwrap())
            .file_name()
            .unwrap()
            .to_owned()
    };
    let entries = |dir: &std::path::Path| std::fs::read_dir(dir).unwrap().count();
    // Moves the root away and makes a different private one at its path.
    let substitute = |away: &str| {
        let moved = f.temp.path().join(away);
        std::fs::rename(f.root(), &moved).unwrap();
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(f.root())
            .unwrap();
        moved
    };

    // Swapped while the saver reclaims, before it counts: it counts the
    // directory it locked, which is no longer the root, so it refuses.
    let (gate, ready) = tokio::sync::oneshot::channel();
    let (release, allowed) = std::sync::mpsc::channel();
    *f.app.state::<ManagedFiles>().1.reclaiming.lock().unwrap() = Some((gate, allowed));
    let reply = start_issue(&f, b"counted", &agents.agent);
    runtime().block_on(entered(ready));
    let first = substitute("first");
    release.send(()).unwrap();
    let error = response(&reply).unwrap_err();
    assert!(error.contains("changed"), "{error}");
    assert_eq!(entries(&first), 2, "only the lock and the unsent file");
    assert_eq!(std::fs::read(first.join(name(&kept))).unwrap(), b"kept");
    assert_eq!(
        entries(&f.root()),
        0,
        "nothing counted or made in the new root"
    );
    assert_eq!(sources(&f), 1, "the unsent file keeps its record");

    // Swapped after the source's blocking checks and anchor, before the
    // receipt: the new file goes from the directory it was made in and no
    // path is handed out.
    let (gate, ready) = tokio::sync::oneshot::channel();
    let (release, allowed) = std::sync::mpsc::channel();
    f.app.state::<ManagedFiles>().2.lock().unwrap().source = Some((gate, allowed));
    let reply = start_issue(&f, b"receipt", &agents.agent);
    runtime().block_on(entered(ready));
    let second = substitute("second");
    release.send(()).unwrap();
    let error = response(&reply).unwrap_err();
    assert!(error.contains("changed"), "{error}");
    assert_eq!(entries(&second), 1, "only its lock");
    assert_eq!(entries(&f.root()), 0);
    assert_eq!(sources(&f), 1);

    // The current root works; the old root's evidence stays.
    let fresh = issue(&f, b"fresh", &agents.agent).unwrap();
    assert_eq!(read(&f, &token(&fresh), &agents.agent).unwrap(), b"fresh");
    assert_eq!(sources(&f), 2);
    assert_eq!(std::fs::read(first.join(name(&kept))).unwrap(), b"kept");
}

#[cfg(any(unix, windows))]
#[test]
fn a_replaced_registry_ends_reading_but_occupied_files_keep_their_slots() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let saved: Vec<_> = (0..16u8)
        .map(|n| issue(&f, &[n], &agents.agent).unwrap())
        .collect();
    replace_registry(&f);
    assert!(read(&f, &token(&saved[1]), &agents.agent)
        .unwrap_err()
        .contains("unavailable"));
    // Unreadable is not gone: every file still occupies storage.
    assert_eq!(sources(&f), 16);
    assert!(issue(&f, b"more", &agents.agent)
        .unwrap_err()
        .contains("full"));

    // A removal by another copy of Buzz is seen by the next save's inventory.
    std::fs::remove_file(saved[0]["path"].as_str().unwrap()).unwrap();
    std::fs::remove_file(saved[1]["path"].as_str().unwrap()).unwrap();
    let fresh = issue(&f, b"fresh", &agents.agent).unwrap();
    assert_eq!(sources(&f), 15);
    assert_eq!(read(&f, &token(&fresh), &agents.agent).unwrap(), b"fresh");
}

#[cfg(any(unix, windows))]
#[test]
fn a_busy_final_liveness_lock_refuses_issuance_without_holding_its_fences() {
    let _serial = commands();
    let agents = agents();
    let f = fixture(&agents);
    let kept = token(&issue(&f, b"kept", &agents.agent).unwrap());
    // Every lock the final liveness check reads, each held as its ordinary
    // holders hold it across disk work: runner claims and protection changes
    // custody, admission commits the agent stamps, sign-out the account.
    type Hold = fn(&crate::app_agents::AppAgentHost, &mut dyn FnMut());
    let holds: [(&str, Hold); 3] = [
        ("custody", |host, busy| {
            let _held = host.hold_custody_for_test();
            busy()
        }),
        ("stamps", |host, busy| {
            let _held = host.hold_stamps_for_test();
            busy()
        }),
        ("account", |host, busy| {
            let _held = host.hold_account_for_test();
            busy()
        }),
    ];
    for (lock, hold) in holds {
        runtime().block_on(async {
            let (gate, ready) = tokio::sync::oneshot::channel();
            let (release, allowed) = std::sync::mpsc::channel();
            f.app.state::<ManagedFiles>().2.lock().unwrap().source = Some((gate, allowed));
            let reply = start_issue(&f, b"busy", &agents.agent);
            // Its blocking checks passed; the lock goes busy before its fences.
            entered(ready).await;
            hold(&agents.host, &mut || {
                release.send(()).unwrap();
                let error = response(&reply).unwrap_err();
                assert!(error.contains("unavailable"), "{lock}: {error}");
                assert_eq!(files(&f), 1, "{lock}: the refused save was cleaned up");
                assert_eq!(
                    sources(&f),
                    1,
                    "{lock}: the map is free and keeps the live source"
                );
                let calls = f.app.state::<crate::host_request::HostCalls>();
                calls
                    .while_current(calls.page().unwrap(), || Ok(()))
                    .unwrap();
            });
        });
    }
    assert_eq!(read(&f, &kept, &agents.agent).unwrap(), b"kept");
    let saved = issue(&f, b"after", &agents.agent).unwrap();
    assert_eq!(read(&f, &token(&saved), &agents.agent).unwrap(), b"after");
}

/// Windows: the handle-relative backend against real NTFS objects.
#[cfg(windows)]
mod windows {
    use super::*;
    use crate::private_folder::windows::{
        deny_read_control, grant_everyone_read, private, protect,
    };

    #[test]
    fn a_source_reads_only_its_own_private_regular_file() {
        let _serial = commands();
        let agents = agents();
        let f = fixture(&agents);
        let saved = issue(&f, b"anchored", &agents.agent).unwrap();
        assert!(
            private(&f.root()).unwrap(),
            "a fresh root is created private"
        );
        let source = token(&saved);
        let path = PathBuf::from(saved["path"].as_str().unwrap());

        // Same bytes under the same name, but another file: refused.
        let copy = f.root().join("copy");
        std::fs::write(&copy, b"anchored").unwrap();
        std::fs::rename(&copy, &path).unwrap();
        assert!(read(&f, &source, &agents.agent).is_err());

        // A file anyone else may read is not private.
        let saved = issue(&f, b"broadened", &agents.agent).unwrap();
        let path = PathBuf::from(saved["path"].as_str().unwrap());
        assert_eq!(
            read(&f, &token(&saved), &agents.agent).unwrap(),
            b"broadened"
        );
        grant_everyone_read(&path);
        assert!(read(&f, &token(&saved), &agents.agent).is_err());

        // A second name for the same file is refused until it goes.
        let saved = issue(&f, b"linked", &agents.agent).unwrap();
        let source = token(&saved);
        let path = PathBuf::from(saved["path"].as_str().unwrap());
        let second = f.temp.path().join("second-link");
        std::fs::hard_link(&path, &second).unwrap();
        assert!(read(&f, &source, &agents.agent).is_err());
        std::fs::remove_file(&second).unwrap();
        assert_eq!(read(&f, &source, &agents.agent).unwrap(), b"linked");

        // A reparse point in the file's place is never followed.
        let saved = issue(&f, b"symlink", &agents.agent).unwrap();
        let source = token(&saved);
        let path = PathBuf::from(saved["path"].as_str().unwrap());
        let elsewhere = f.temp.path().join("elsewhere");
        std::fs::rename(&path, &elsewhere).unwrap();
        std::os::windows::fs::symlink_file(&elsewhere, &path).unwrap();
        assert!(read(&f, &source, &agents.agent).is_err());
        std::fs::remove_file(&path).unwrap();
        assert_eq!(std::fs::read(&elsewhere).unwrap(), b"symlink");

        // A missing root is refused, never created by a read.
        let saved = issue(&f, b"gone", &agents.agent).unwrap();
        let source = token(&saved);
        let moved = f.temp.path().join("moved-root");
        std::fs::rename(f.root(), &moved).unwrap();
        assert!(read(&f, &source, &agents.agent).is_err());
        assert!(!f.root().exists());
    }

    #[test]
    fn an_older_open_handle_keeps_a_shared_file_counted_until_it_closes() {
        let _serial = commands();
        let agents = agents();
        let f = fixture(&agents);
        let saved = issue(&f, b"original", &agents.agent).unwrap();
        let path = PathBuf::from(saved["path"].as_str().unwrap());
        // An ordinary reader that allows deletion, opened before the send.
        let reader = std::fs::File::open(&path).unwrap();
        share(&f, &agents, &saved, b"original");
        assert!(read(&f, &token(&saved), &agents.agent).is_err());

        // Deletion is requested, but the name and its bytes stay while the
        // reader holds them, so neither the slot nor the bytes are credited.
        f.save(b"during", &digest(b"during")).unwrap();
        assert_eq!(files(&f), 2);
        assert_eq!(sources(&f), 1);
        f.save(b"again", &digest(b"again")).unwrap();
        assert_eq!(files(&f), 3);
        assert_eq!(sources(&f), 1);
        drop(reader);

        // Once it closes, the next save finds the name gone and drops the record.
        f.save(b"later", &digest(b"later")).unwrap();
        assert!(!path.exists());
        assert_eq!(files(&f), 3);
        assert_eq!(sources(&f), 0);

        // A same-named replacement with the same bytes is another file: it
        // stays, counted as ordinary storage, and the original's record drops.
        let saved = issue(&f, b"original", &agents.agent).unwrap();
        share(&f, &agents, &saved, b"original");
        let path = PathBuf::from(saved["path"].as_str().unwrap());
        let copy = f.root().join("copy");
        std::fs::write(&copy, b"original").unwrap();
        std::fs::rename(&copy, &path).unwrap();
        f.save(b"replaced", &digest(b"replaced")).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(sources(&f), 0);
    }

    #[test]
    fn an_inherited_private_legacy_root_issues_reads_and_reclaims_sources() {
        let _serial = commands();
        let agents = agents();
        let f = fixture(&agents);
        // An older build's root: created plainly inside a private folder,
        // so its list is inherited rather than protected.
        let parent = f.root().parent().unwrap().to_owned();
        std::fs::create_dir_all(&parent).unwrap();
        protect(&parent).unwrap();
        std::fs::create_dir(f.root()).unwrap();
        assert!(!private(&f.root()).unwrap());
        // Sources check the root's list, never the app-data folder's.
        deny_read_control(&parent);

        let saved = issue(&f, b"inherited", &agents.agent).unwrap();
        assert_eq!(
            read(&f, &token(&saved), &agents.agent).unwrap(),
            b"inherited"
        );
        share(&f, &agents, &saved, b"inherited");
        f.save(b"next", &digest(b"next")).unwrap();
        assert!(!exists(&saved));
        assert_eq!(sources(&f), 0);
        assert!(
            !private(&f.root()).unwrap(),
            "the root's list is left alone"
        );

        // A root whose list can't be read issues no source, but keeps
        // ordinary saves.
        deny_read_control(&f.root());
        assert!(issue(&f, b"unreadable", &agents.agent).is_err());
        f.save(b"plain", &digest(b"plain")).unwrap();
        assert_eq!(sources(&f), 0);
    }

    #[test]
    fn a_broader_legacy_root_keeps_ordinary_saves_but_issues_no_source() {
        let _serial = commands();
        let agents = agents();
        let f = fixture(&agents);
        std::fs::create_dir_all(f.root()).unwrap();
        grant_everyone_read(&f.root());

        let plain = f.save(b"plain", &digest(b"plain")).unwrap();
        assert_eq!(
            std::fs::read(plain["path"].as_str().unwrap()).unwrap(),
            b"plain"
        );
        assert!(issue(&f, b"source", &agents.agent).is_err());
        assert_eq!(files(&f), 1, "a refused source leaves no file");
        assert_eq!(sources(&f), 0);
        delete(&f, &plain);
        assert!(!exists(&plain));
        assert!(
            !private(&f.root()).unwrap(),
            "the root's list is left alone"
        );
    }
}
