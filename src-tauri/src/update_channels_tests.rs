use base64::{engine::general_purpose::STANDARD, Engine};
use bytes::Bytes;
use http_body_util::Full;
use hyper::{body::Incoming, server::conn::http1, service::service_fn, Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::{
    convert::Infallible,
    future::ready,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    ipc::{CallbackFn, InvokeResponse},
    test::{mock_builder, INVOKE_KEY},
    webview::InvokeRequest,
    WebviewUrl, WebviewWindowBuilder,
};

// The tauri-plugin-updater 2.14.1 offline test vector signs the bytes `test`
// with a throwaway key for version 2.0.0.
const PUBLIC_KEY: &str = concat!(
    "untrusted comment: minisign public key: A49EF4746FA6E6D7\n",
    "RWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe",
);
const SIGNATURE: &str = concat!(
    "untrusted comment: signature from tauri secret key\n",
    "RUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=\n",
    "trusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0\n",
    "DDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==",
);

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn explicit_selected_feed_check_can_download_an_older_signed_release() {
    let cert = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(cert.signing_key.serialize_der().into());
    let tls = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![cert.cert.der().clone()], key)
    .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(tls));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("https://{}", listener.local_addr().unwrap());
    let artifact = format!("{origin}/artifact");
    let requests = Arc::new(Mutex::new(Vec::new()));
    let seen = requests.clone();
    let download_url = artifact.clone();
    tokio::spawn(async move {
        let signature = STANDARD.encode(SIGNATURE);
        loop {
            let (tcp, _) = listener.accept().await.unwrap();
            let tls = acceptor.accept(tcp).await.unwrap();
            let service = service_fn(|request: Request<Incoming>| {
                let path = request.uri().path();
                seen.lock().unwrap().push(path.to_owned());
                let mut response = Response::builder();
                let body = match path {
                    "/artifact" => Bytes::from_static(b"test"),
                    "/stable" | "/equal" | "/beta" | "/unverified" | "/mismatched" => {
                        let version = match path {
                            "/stable" => "2.0.0",
                            "/equal" => "2.1.0",
                            "/beta" => "3.0.0",
                            "/unverified" => "2.0.1",
                            _ => "1.9.0",
                        };
                        response = response.header("content-type", "application/json");
                        let mut manifest = json!({
                            "version": version, "url": download_url, "signature": signature,
                        });
                        if matches!(path, "/stable" | "/mismatched") {
                            manifest["preservesCalendarTimerHistory"] = true.into();
                        }
                        Bytes::from(manifest.to_string())
                    }
                    _ => {
                        response = response.status(404);
                        Bytes::new()
                    }
                };
                ready(Ok::<_, Infallible>(response.body(Full::new(body)).unwrap()))
            });
            http1::Builder::new()
                .keep_alive(false)
                .serve_connection(TokioIo::new(tls), service)
                .await
                .unwrap();
        }
    });

    let stable = format!("{origin}/stable");
    let channels = json!([
        { "id": "stable", "label": "Stable", "endpoint": stable },
        { "id": "equal", "label": "Equal", "endpoint": format!("{origin}/equal") },
        { "id": "beta", "label": "Beta", "endpoint": format!("{origin}/beta") },
        { "id": "unverified", "label": "Unverified", "endpoint": format!("{origin}/unverified") },
        { "id": "mismatched", "label": "Mismatched", "endpoint": format!("{origin}/mismatched") },
    ]);
    let config = super::parse(Some(&channels.to_string()), Some(&stable), true).unwrap();
    let mut context = crate::app_context();
    context.package_info_mut().version = "2.1.0".parse().unwrap();
    context.config_mut().plugins.0.insert(
        "updater".into(),
        json!({
            "endpoints": [stable],
            "pubkey": STANDARD.encode(PUBLIC_KEY),
            "dangerousAcceptInvalidCerts": true,
            "requireSignedVersion": true,
        }),
    );
    let app = mock_builder()
        .manage(config)
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(crate::commands())
        .build(context)
        .unwrap();
    let view = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
        .build()
        .unwrap();
    let invoke = |command: &str, body: Value| -> Result<Value, Value> {
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        view.as_ref().clone().on_message(
            InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: view.url().unwrap(),
                body: body.into(),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
            Box::new(move |_, _, response, _, _| {
                let _ = send.send(response);
            }),
        );
        match receive.recv_timeout(Duration::from_secs(5)) {
            Ok(InvokeResponse::Ok(body)) => Ok(body.deserialize().unwrap()),
            Ok(InvokeResponse::Err(error)) => Err(error.0),
            Err(error) => panic!("{command} did not return a response: {error}"),
        }
    };
    let check = |channel: &str, allow_older: bool| {
        invoke(
            "update_channel_check",
            json!({ "channel": channel, "allowOlder": allow_older }),
        )
    };
    assert!(check(&artifact, true).is_err());
    assert_eq!(
        invoke("plugin:updater|check", json!({})).unwrap(),
        Value::Null
    );
    assert_eq!(check("stable", false).unwrap(), Value::Null);
    assert_eq!(check("equal", true).unwrap(), Value::Null);
    assert_eq!(
        check("unverified", true).unwrap(),
        json!({ "blocked": true, "version": "2.0.1" })
    );
    let newer = check("beta", false).unwrap();
    assert_eq!(newer["version"], "3.0.0");
    assert_eq!(newer["isOlder"], false);
    let update = check("stable", true).unwrap();
    assert_eq!(update["currentVersion"], "2.1.0");
    assert_eq!(update["version"], "2.0.0");
    assert_eq!(update["isOlder"], true);

    let rid = update["rid"].as_u64().unwrap();
    let download = |rid: u64| {
        invoke(
            "plugin:updater|download",
            json!({ "rid": rid, "onEvent": "__CHANNEL__:2", "timeout": 5_000 }),
        )
    };
    let bytes_rid = download(rid).unwrap().as_u64().unwrap();
    let mismatched = check("mismatched", true).unwrap()["rid"].as_u64().unwrap();
    assert!(download(mismatched).is_err());
    for resource in [bytes_rid, rid, mismatched, newer["rid"].as_u64().unwrap()] {
        invoke("plugin:resources|close", json!({ "rid": resource })).unwrap();
    }
    assert!(download(rid).is_err());
    assert_eq!(
        *requests.lock().unwrap(),
        [
            "/stable",
            "/stable",
            "/equal",
            "/unverified",
            "/beta",
            "/stable",
            "/artifact",
            "/mismatched",
            "/artifact"
        ]
    );
}

#[test]
fn package_installs_that_ask_for_a_password_stay_manual() {
    use super::installs_unattended;
    use tauri::utils::config::BundleType;

    for (bundle, unattended) in [
        (Some(BundleType::Deb), false),
        (Some(BundleType::Rpm), false),
        (Some(BundleType::AppImage), true),
        (Some(BundleType::Nsis), true),
        (Some(BundleType::App), true),
        (None, true),
    ] {
        assert_eq!(
            installs_unattended(bundle.clone()),
            unattended,
            "{bundle:?}"
        );
    }
}

#[cfg(target_os = "macos")]
#[test]
fn a_bundle_this_user_cannot_move_stays_manual() {
    use super::bundle_writable;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    let folder = tempfile::tempdir().unwrap();
    let bundle = folder.path().join("Buzz.app");
    std::fs::create_dir(&bundle).unwrap();
    assert!(bundle_writable(&bundle));
    assert!(!bundle_writable(&folder.path().join("Missing.app")));
    // Root can write and delete anything, so the refusals only show for other users.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }

    let mode = |path: &Path, mode| {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap()
    };
    mode(&bundle, 0o555);
    assert!(!bundle_writable(&bundle), "read-only bundle");
    mode(&bundle, 0o755);
    mode(folder.path(), 0o555);
    assert!(!bundle_writable(&bundle), "read-only folder");
    mode(folder.path(), 0o755);

    // A writable folder can still deny removing what it holds.
    let user = std::env::var("USER").unwrap();
    let acl = |op: &str, path: &Path, entry: &str| {
        let status = std::process::Command::new("chmod")
            .arg(op)
            .arg(format!("{user} deny {entry}"))
            .arg(path)
            .status()
            .unwrap();
        assert!(status.success(), "chmod {op} {entry}");
    };
    acl("+a", folder.path(), "delete_child");
    assert!(!bundle_writable(&bundle), "folder denies delete_child");
    acl("-a", folder.path(), "delete_child");
    acl("+a", &bundle, "delete");
    assert!(!bundle_writable(&bundle), "bundle denies delete");
    acl("-a", &bundle, "delete");
    assert!(bundle_writable(&bundle));
}
