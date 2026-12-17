//! Internal transport composition plus public command denial, not trusted HTTPS/Wry acceptance.
use super::*;
use crate::host_files::managed_tests::{commands, digest, Fixture};
use crate::host_files::ManagedFiles;
use std::io::{Read as _, Write as _};

fn server(response: Vec<u8>) -> (reqwest::Url, std::thread::JoinHandle<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    listener.set_nonblocking(true).unwrap();
    let thread = std::thread::spawn(move || {
        let end = std::time::Instant::now() + Duration::from_secs(5);
        let mut socket = loop {
            match listener.accept() {
                Ok((socket, _)) => break socket,
                Err(e)
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        && std::time::Instant::now() < end =>
                {
                    std::thread::yield_now()
                }
                other => panic!("fixture accept failed: {other:?}"),
            }
        };
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = [0; 4096];
        let n = socket.read(&mut request).unwrap();
        assert!(request[..n].starts_with(b"GET /bytes HTTP/1.1"));
        assert!(!String::from_utf8_lossy(&request[..n])
            .to_ascii_lowercase()
            .contains("cookie:"));
        let _ = socket.write_all(&response);
    });
    (
        reqwest::Url::parse(&format!("http://{address}/bytes")).unwrap(),
        thread,
    )
}

#[test]
fn actual_non_utf8_get_frame_save_and_existing_native_reader_compose() {
    let _serial = commands();
    let f = Fixture::new(true, true);
    let (url, server) = server(b"HTTP/1.1 418 Unavailable\r\nContent-Length: 4\r\nSet-Cookie: ignored=1\r\nX-Test: bytes\r\nConnection: close\r\n\r\n\x00\x9f\xff\x01".to_vec());
    let (status, headers, bytes) = tauri::async_runtime::block_on(read_bytes(
        reqwest::Client::new()
            .get(url)
            .timeout(Duration::from_secs(5)),
        4,
    ))
    .unwrap();
    server.join().unwrap();
    assert_eq!(status, 418);
    assert_eq!(bytes, [0, 159, 255, 1]);
    assert!(!headers.contains_key("set-cookie"));
    let frame = byte_frame(status, headers, bytes).unwrap();
    let length = u32::from_be_bytes(frame[..4].try_into().unwrap()) as usize;
    let metadata: serde_json::Value = serde_json::from_slice(&frame[4..4 + length]).unwrap();
    assert_eq!(metadata["status"], 418);
    assert_eq!(metadata["headers"]["x-test"], "bytes");
    let bytes = &frame[4 + length..];
    let saved = f.save(bytes, &digest(bytes)).unwrap();
    let result = f
        .ipc(
            "plugin_host_read_file",
            tauri::ipc::InvokeBody::Json(serde_json::json!({
                "id":"example.bytes", "revision":f.revision, "path":saved["path"]
            })),
            Default::default(),
        )
        .unwrap();
    match result {
        tauri::ipc::InvokeResponseBody::Raw(read) => assert_eq!(read, bytes),
        _ => panic!("expected raw bytes"),
    }
}

#[test]
fn chunked_actual_bytes_are_bounded_and_empty_non_success_is_valid() {
    for (response, cap, expected) in [
        (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\nAB\r\n2\r\nCD\r\n0\r\n\r\n".to_vec(), 3, None),
        (b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".to_vec(), 1, Some(0)),
        (b"HTTP/1.1 404 Not Found\r\nContent-Length: 3\r\nConnection: close\r\n\r\nABC".to_vec(), 3, Some(3)),
        (b"HTTP/1.1 200 OK\r\nContent-Length: 99\r\nConnection: close\r\n\r\nABC".to_vec(), 3, None),
    ] {
        let (url, server) = server(response);
        let result = tauri::async_runtime::block_on(read_bytes(reqwest::Client::new().get(url).timeout(Duration::from_secs(5)), cap));
        server.join().unwrap();
        match expected { Some(n) => assert_eq!(result.unwrap().2.len(), n), None => assert!(result.is_err()) }
    }
    assert!(byte_frame(
        200,
        BTreeMap::from([("large".into(), "x".repeat(20 * 1024))]),
        vec![]
    )
    .is_err());
}

#[test]
fn byte_ipc_refuses_headers_http_bad_limits_stale_disabled_and_undeclared_origins() {
    let _serial = commands();
    let f = Fixture::new(true, false);
    let invoke = |request: serde_json::Value, revision: &str| {
        f.ipc(
            "plugin_host_request_bytes",
            tauri::ipc::InvokeBody::Json(serde_json::json!({
                "id":"example.bytes", "revision":revision, "request":request
            })),
            Default::default(),
        )
    };
    for request in [
        serde_json::json!({"url":"http://example.test/","maxBytes":1}),
        serde_json::json!({"url":"https://user:pass@example.test/","maxBytes":1}),
        serde_json::json!({"url":"https://example.test/","maxBytes":0}),
        serde_json::json!({"url":"https://example.test/","maxBytes":MAX_RESPONSE_BYTES+1}),
        serde_json::json!({"url":"https://example.test/","maxBytes":1.5}),
        serde_json::json!({"url":"https://example.test/","maxBytes":1,"timeoutMs":30001}),
        serde_json::json!({"url":"https://example.test/","maxBytes":1,"timeoutMs":0}),
        serde_json::json!({"url":"https://example.test/","maxBytes":1,"headers":{"Cookie":"private"}}),
        serde_json::json!({"url":"https://example.test/","maxBytes":1,"body":"x"}),
        serde_json::json!({"url":"https://example.test/","maxBytes":1,"method":"POST"}),
        serde_json::json!({"url":"https://example.test/","maxBytes":1,"once":{}}),
    ] {
        assert!(invoke(request, &f.revision).is_err());
    }
    let request = serde_json::json!({"url":"https://other.example.test/","maxBytes":1});
    assert!(invoke(request, &f.revision)
        .err()
        .unwrap()
        .contains("not declared"));
    let request = serde_json::json!({"url":"https://example.test/","maxBytes":1});
    assert!(invoke(request.clone(), "stale")
        .err()
        .unwrap()
        .contains("unavailable"));
    f.manager.change("disable", "example.bytes").unwrap();
    assert!(invoke(request, &f.revision)
        .err()
        .unwrap()
        .contains("unavailable"));
    assert!(!f.root().exists());
}

#[test]
fn byte_origin_recheck_observes_revocation_and_queue_respects_request_deadline() {
    // Hold process-wide fixture serialization outside the async task until it completes.
    let _serial = commands();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            use tauri::Manager as _;
            let f = Fixture::new(true, false);
            let url = reqwest::Url::parse("https://example.test/bytes").unwrap();
            byte_origin(f.app.state(), "example.bytes", &f.revision, &url)
                .await
                .unwrap();
            f.manager.change("disable", "example.bytes").unwrap();
            assert!(
                byte_origin(f.app.state(), "example.bytes", &f.revision, &url)
                    .await
                    .is_err()
            );
            let permit = crate::host_files::BYTE_WORK.try_acquire().unwrap();
            let result = plugin_host_request_bytes(
                f.app.state(),
                "example.bytes".into(),
                f.revision.clone(),
                ByteRequest {
                    url: url.to_string(),
                    max_bytes: 1,
                    timeout_ms: Some(1),
                },
            )
            .await;
            assert!(result.err().unwrap().contains("timed out"));
            drop(permit);
        });
}

#[tokio::test]
async fn stalled_chunk_reader_obeys_its_deadline_without_an_application_retry() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, held) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = [0; 1024];
        assert!(socket.read(&mut request).await.unwrap() > 0);
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nA\r\n")
            .await
            .unwrap();
        started.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), held)
            .await
            .unwrap()
            .unwrap();
        listener
    });
    let request = reqwest::Client::new()
        .get(format!("http://{address}/bytes"))
        .timeout(Duration::from_millis(100));
    let reading = tokio::spawn(read_bytes(request, 4));
    tokio::time::timeout(Duration::from_secs(5), ready)
        .await
        .unwrap()
        .unwrap();
    assert!(tokio::time::timeout(Duration::from_secs(5), reading)
        .await
        .unwrap()
        .unwrap()
        .is_err());
    release.send(()).unwrap();
    let listener = server.await.unwrap().into_std().unwrap();
    assert!(matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock));
}

#[test]
fn post_bytes_round_trips_binary_request_and_response_without_following_redirects() {
    let payload: Vec<u8> = vec![0x00, 0x0a, 0xff, 0xfe, 0x42];
    let response_body: Vec<u8> = vec![0x08, 0x96, 0x01, 0xff];

    // Binary POST round-trip against local TcpListener.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let expected_payload = payload.clone();
    let wire_response = {
        let mut resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/x-protobuf\r\nSet-Cookie: secret=1\r\nX-Reply: bin\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            response_body.len()
        )
        .into_bytes();
        resp.extend_from_slice(&response_body);
        resp
    };
    let thread = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        let header_end = loop {
            let n = socket.read(&mut chunk).unwrap();
            assert!(n > 0);
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let head = String::from_utf8_lossy(&buf[..header_end]).to_ascii_lowercase();
        assert!(head.starts_with("post /ingest http/1.1\r\n"));
        assert!(head.contains("content-type: application/x-protobuf\r\n"));
        assert!(!head.contains("cookie:"));
        while buf.len() < header_end + expected_payload.len() {
            let n = socket.read(&mut chunk).unwrap();
            assert!(n > 0);
            buf.extend_from_slice(&chunk[..n]);
        }
        assert_eq!(
            &buf[header_end..header_end + expected_payload.len()],
            &expected_payload[..]
        );
        let _ = socket.write_all(&wire_response);
    });
    let mut headers = HeaderMap::new();
    headers.insert(
        reqwest::header::CONTENT_TYPE,
        HeaderValue::from_static("application/x-protobuf"),
    );
    let url = reqwest::Url::parse(&format!("http://{address}/ingest")).unwrap();
    let (status, resp_headers, resp_bytes) = tauri::async_runtime::block_on(send_post_bytes(
        url,
        headers,
        payload,
        Duration::from_secs(5),
    ))
    .unwrap();
    thread.join().unwrap();
    assert_eq!(status, 200);
    assert_eq!(resp_bytes, response_body);
    assert_eq!(resp_headers.get("x-reply").map(String::as_str), Some("bin"));
    assert!(!resp_headers.contains_key("set-cookie"));
    let frame = byte_frame(status, resp_headers, resp_bytes).unwrap();
    let length = u32::from_be_bytes(frame[..4].try_into().unwrap()) as usize;
    assert_eq!(&frame[4 + length..], &response_body[..]);

    // Does not follow redirects.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let redirect_thread = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut req = [0u8; 1024];
        let _ = socket.read(&mut req).unwrap();
        let _ = socket.write_all(
            b"HTTP/1.1 302 Found\r\nLocation: https://outside.example/\r\nSet-Cookie: nope=1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n\x00\xff",
        );
    });
    let url = reqwest::Url::parse(&format!("http://{address}/redirect")).unwrap();
    let (status, resp_headers, resp_bytes) = tauri::async_runtime::block_on(send_post_bytes(
        url,
        HeaderMap::new(),
        vec![1, 2],
        Duration::from_secs(5),
    ))
    .unwrap();
    redirect_thread.join().unwrap();
    assert_eq!(status, 302);
    assert_eq!(
        resp_headers.get("location").map(String::as_str),
        Some("https://outside.example/")
    );
    assert!(!resp_headers.contains_key("set-cookie"));
    assert_eq!(resp_bytes, [0x00, 0xff]);
}

#[test]
fn post_bytes_ipc_enforces_raw_body_declared_origins_bounds_and_headers() {
    let _serial = commands();
    let f = Fixture::new(true, false);
    let post = |bytes: Vec<u8>, meta: serde_json::Value| {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            "x-buzz-post-bytes",
            reqwest::header::HeaderValue::from_str(&meta.to_string()).unwrap(),
        );
        f.ipc(
            "plugin_host_post_bytes",
            tauri::ipc::InvokeBody::Raw(bytes),
            headers,
        )
    };
    let meta = |revision: &str, request: serde_json::Value| {
        serde_json::json!({
            "id": "example.bytes",
            "revision": revision,
            "request": request,
        })
    };

    // Rejects JSON body fallback.
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        "x-buzz-post-bytes",
        reqwest::header::HeaderValue::from_str(
            &meta(
                &f.revision,
                serde_json::json!({"url": "https://example.test/"}),
            )
            .to_string(),
        )
        .unwrap(),
    );
    let err = f
        .ipc(
            "plugin_host_post_bytes",
            tauri::ipc::InvokeBody::Json(serde_json::json!([1, 2, 3])),
            headers,
        )
        .unwrap_err();
    assert!(err.contains("raw bytes"), "unexpected error: {err}");

    // Rejects missing metadata header.
    assert!(f
        .ipc(
            "plugin_host_post_bytes",
            tauri::ipc::InvokeBody::Raw(vec![1]),
            Default::default(),
        )
        .err()
        .unwrap()
        .contains("metadata"));

    // Rejects oversized request body (> 1 MiB).
    assert!(post(
        vec![0u8; MAX_REQUEST_BYTES + 1],
        meta(
            &f.revision,
            serde_json::json!({"url": "https://example.test/"})
        ),
    )
    .err()
    .unwrap()
    .contains("too large"));

    // Rejects bad URLs, bad timeouts, disallowed headers, and unknown fields.
    for request in [
        serde_json::json!({"url": "http://example.test/"}),
        serde_json::json!({"url": "https://user:pass@example.test/"}),
        serde_json::json!({"url": "https://example.test/", "timeoutMs": 0}),
        serde_json::json!({"url": "https://example.test/", "timeoutMs": 180_001}),
        serde_json::json!({"url": "https://example.test/", "headers": {"Cookie": "a=b"}}),
        serde_json::json!({"url": "https://example.test/", "headers": {"Host": "other.test"}}),
        serde_json::json!({"url": "https://example.test/", "headers": {"Transfer-Encoding": "chunked"}}),
        serde_json::json!({"url": "https://example.test/", "headers": {"Content-Length": "10"}}),
        serde_json::json!({"url": "https://example.test/", "method": "GET"}),
        serde_json::json!({"url": "https://example.test/", "body": "text"}),
        // Byte POSTs carry no credential, so a slot is refused, not ignored.
        serde_json::json!({"url": "https://example.test/", "secretSlot": "api"}),
    ] {
        assert!(
            post(vec![1], meta(&f.revision, request.clone())).is_err(),
            "{request}"
        );
    }

    // Rejects undeclared origin, stale revision, and disabled plugin.
    assert!(post(
        vec![1],
        meta(
            &f.revision,
            serde_json::json!({"url": "https://other.example.test/"})
        ),
    )
    .err()
    .unwrap()
    .contains("not declared"));
    assert!(post(
        vec![1],
        meta("stale", serde_json::json!({"url": "https://example.test/"})),
    )
    .err()
    .unwrap()
    .contains("unavailable"));
    f.manager.change("disable", "example.bytes").unwrap();
    assert!(post(
        vec![1],
        meta(
            &f.revision,
            serde_json::json!({"url": "https://example.test/"})
        ),
    )
    .err()
    .unwrap()
    .contains("unavailable"));

    // publicImages alone never authorizes allows_origin (which post_bytes checks).
    let public_images_only = HostGrants {
        public_images: true,
        ..HostGrants::default()
    };
    assert!(!allows_origin(
        &public_images_only,
        &reqwest::Url::parse("https://cdn.example.org/ingest").unwrap(),
    ));
}

/// An HTTPS loopback server answering each connection, in order, with one of
/// `responses`; it returns the requests it read.
fn tls_server(responses: Vec<Vec<u8>>) -> (String, std::thread::JoinHandle<Vec<String>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let thread = std::thread::spawn(move || {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async move {
            listener.set_nonblocking(true).unwrap();
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            let mut requests = Vec::new();
            for response in responses {
                let (socket, _) = tokio::time::timeout(Duration::from_secs(30), listener.accept())
                    .await
                    .expect("fixture accept watchdog")
                    .unwrap();
                let mut tls = crate::federated_identity::testing::acceptor()
                    .accept(socket)
                    .await
                    .unwrap();
                let mut request = Vec::new();
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    let mut chunk = [0; 1024];
                    let n = tls.read(&mut chunk).await.unwrap();
                    assert!(n > 0, "request ended early");
                    request.extend_from_slice(&chunk[..n]);
                }
                requests.push(String::from_utf8_lossy(&request).into_owned());
                // A client that refuses the response may close before it is all sent.
                let _ = tls.write_all(&response).await;
                let _ = tls.shutdown().await;
            }
            requests
        })
    });
    (format!("https://127.0.0.1:{port}"), thread)
}

fn http(head: &str, body: &[u8]) -> Vec<u8> {
    let mut response = format!("{head}\r\nConnection: close\r\n\r\n").into_bytes();
    response.extend_from_slice(body);
    response
}

fn retrieve(f: &Fixture, request: serde_json::Value) -> Result<serde_json::Value, String> {
    f.ipc_within(
        "plugin_host_retrieve_file",
        tauri::ipc::InvokeBody::Json(serde_json::json!({
            "id":"example.bytes", "revision":f.revision, "request":request
        })),
        Default::default(),
        Duration::from_secs(150),
    )
    .map(|r| r.deserialize().unwrap())
}

fn saved_files(f: &Fixture) -> usize {
    std::fs::read_dir(f.root())
        .map(|entries| entries.count().saturating_sub(1))
        .unwrap_or(0)
}

#[test]
fn declared_https_file_over_the_small_byte_limit_is_saved_as_a_private_managed_file() {
    let _serial = commands();
    let body: Vec<u8> = (0..17 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: Application/PDF; charset=binary\r\nContent-Length: {}",
        body.len()
    );
    let (origin, server) = tls_server(vec![http(&head, &body)]);
    let f = Fixture::with_host(
        serde_json::json!({"managedFiles":true,"networkOrigins":[origin]}),
        ManagedFiles::default(),
    );
    let reply = retrieve(
        &f,
        serde_json::json!({"url":format!("{origin}/report.pdf?v=1"),"maxBytes":crate::host_files::MAX_RETRIEVED_BYTES}),
    )
    .unwrap();
    let requests = server.join().unwrap();
    assert!(requests[0].starts_with("GET /report.pdf?v=1 HTTP/1.1"));
    let file = &reply["file"];
    assert_eq!(reply["status"], 200);
    assert_eq!(reply["type"], "application/pdf");
    assert!(reply.get("location").is_none());
    assert!(file.get("releaseAfterSend").is_none());
    assert_eq!(file["size"], body.len());
    assert_eq!(file["sha256"], digest(&body));
    let path = std::path::PathBuf::from(file["path"].as_str().unwrap());
    assert_eq!(path.parent().unwrap(), f.root());
    assert!(std::fs::read(&path).unwrap() == body);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    // The connected send journey reads this very file through its own receipt.
    if let Some(receipt) = std::env::var_os("BUZZ_RETRIEVED_FILE_OUT") {
        let Fixture {
            temp, app, view, ..
        } = f;
        drop(view);
        drop(app);
        let kept = temp.keep();
        std::fs::write(
            receipt,
            serde_json::to_vec_pretty(&serde_json::json!({
                "kept": kept, "path": path, "size": file["size"],
                "sha256": file["sha256"], "type": reply["type"], "expiresAt": file["expiresAt"],
            }))
            .unwrap(),
        )
        .unwrap();
    }
}

#[cfg(unix)]
#[test]
fn a_retrieved_file_issued_as_a_source_reads_back_exactly_for_its_recipient() {
    use crate::host_files::sources::tests as sources;
    let _serial = commands();
    let body: Vec<u8> = (0..17 * 1024 * 1024).map(|i| (i % 253) as u8).collect();
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}",
        body.len()
    );
    let (origin, server) = tls_server(vec![http(&head, &body), http(&head, &body)]);
    let agents = sources::agents();
    let f = Fixture::with_agents(
        serde_json::json!({"managedFiles":true,"networkOrigins":[origin]}),
        agents.host.clone(),
    );
    let request = |recipient: serde_json::Value| {
        serde_json::json!({
            "url":format!("{origin}/report.pdf"),
            "maxBytes":crate::host_files::MAX_RETRIEVED_BYTES,
            "recipient":recipient,
        })
    };
    let reply = retrieve(
        &f,
        request(serde_json::json!({"pubkey":agents.agent.pubkey,"relay":agents.agent.relay})),
    )
    .unwrap();
    let file = &reply["file"];
    assert_eq!(reply["status"], 200);
    assert!(file.get("releaseAfterSend").is_none());
    assert_eq!(file["sha256"], digest(&body));
    let source = sources::token(file);
    assert!(sources::read(&f, &source, &agents.agent).unwrap() == body);

    // Without a recipient the receipt is as before; an unknown field refuses.
    let plain = retrieve(&f, request(serde_json::Value::Null)).unwrap();
    assert!(plain["file"].get("source").is_none());
    server.join().unwrap();
    assert!(retrieve(
        &f,
        request(
            serde_json::json!({"pubkey":agents.agent.pubkey,"relay":agents.agent.relay,"path":"/x"})
        ),
    )
    .is_err());

    f.manager.change("disable", "example.bytes").unwrap();
    assert!(sources::read(&f, &source, &agents.agent).is_err());
}

#[cfg(unix)]
#[test]
fn retrieved_sources_shared_one_after_another_never_fill_storage() {
    use crate::host_files::sources::tests as sources;
    let _serial = commands();
    let body: Vec<u8> = (0..17 * 1024 * 1024).map(|i| (i % 241) as u8).collect();
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}",
        body.len()
    );
    let (origin, server) = tls_server(vec![http(&head, &body); 5]);
    let agents = sources::agents();
    let f = Fixture::with_agents(
        serde_json::json!({"managedFiles":true,"networkOrigins":[origin]}),
        agents.host.clone(),
    );
    // Five 17 MiB retrievals, 85 MiB in all, each shared before the next.
    for round in 0..5 {
        let reply = retrieve(
            &f,
            serde_json::json!({
                "url":format!("{origin}/report.pdf"),
                "maxBytes":crate::host_files::MAX_RETRIEVED_BYTES,
                "recipient":{"pubkey":agents.agent.pubkey,"relay":agents.agent.relay},
            }),
        )
        .unwrap();
        assert_eq!(
            saved_files(&f),
            1,
            "round {round}: the shared ones are gone"
        );
        assert!(sources::read(&f, &sources::token(&reply["file"]), &agents.agent).unwrap() == body);
        sources::share(&f, &agents, &reply["file"], &body);
    }
    assert_eq!(server.join().unwrap().len(), 5);
}

#[cfg(unix)]
#[test]
fn plain_retrieval_needs_no_source_record_while_an_old_root_holds_them_all() {
    use crate::host_files::sources::tests as sources;
    let _serial = commands();
    let body = b"plain report".to_vec();
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}",
        body.len()
    );
    let (origin, server) = tls_server(vec![http(&head, &body), http(&head, &body)]);
    let agents = sources::agents();
    let f = Fixture::with_agents(
        serde_json::json!({"managedFiles":true,"networkOrigins":[origin]}),
        agents.host.clone(),
    );
    for n in 0..16u8 {
        sources::issue(&f, &[n], &agents.agent).unwrap();
    }
    // Its 16 occupied files keep their records with the replaced root.
    std::fs::rename(f.root(), f.temp.path().join("replaced")).unwrap();
    let request = |recipient: serde_json::Value| {
        serde_json::json!({
            "url":format!("{origin}/report.pdf"),
            "maxBytes":crate::host_files::MAX_RETRIEVED_BYTES,
            "recipient":recipient,
        })
    };
    let plain = retrieve(&f, request(serde_json::Value::Null)).unwrap();
    assert_eq!(plain["status"], 200);
    assert!(plain["file"].get("source").is_none());
    assert_eq!(saved_files(&f), 1);
    let error = retrieve(
        &f,
        request(serde_json::json!({"pubkey":agents.agent.pubkey,"relay":agents.agent.relay})),
    )
    .unwrap_err();
    assert!(error.contains("Too many managed sources"), "{error}");
    assert_eq!(saved_files(&f), 1);
    server.join().unwrap();
}

#[test]
fn retrieved_responses_other_than_a_whole_plain_200_save_nothing() {
    let _serial = commands();
    let responses = [
        http(
            "HTTP/1.1 302 Found\r\nLocation: https://files.example.test/next\r\nContent-Length: 0",
            b"",
        ),
        http("HTTP/1.1 404 Not Found\r\nContent-Length: 3", b"ABC"),
        http("HTTP/1.1 200 OK\r\nContent-Length: 0", b""),
        http(
            "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 3",
            b"ABC",
        ),
        http("HTTP/1.1 200 OK\r\nContent-Length: 5", b"ABCDE"),
        http(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked",
            b"3\r\nABC\r\n2\r\nDE\r\n0\r\n\r\n",
        ),
        // Only the first of repeated Content-Encoding fields is identity.
        http(
            "HTTP/1.1 200 OK\r\nContent-Encoding: identity\r\nContent-Encoding: gzip\r\nContent-Length: 3",
            b"ABC",
        ),
        http(
            "HTTP/1.1 200 OK\r\nContent-Encoding: identity, gzip\r\nContent-Length: 3",
            b"ABC",
        ),
        // Not valid header text, so not provably plain.
        [
            b"HTTP/1.1 200 OK\r\nContent-Encoding: gz\xffip\r\nContent-Length: 3".as_slice(),
            b"\r\nConnection: close\r\n\r\nABC",
        ]
        .concat(),
        // A coding applied before the chunked framing stays undecoded.
        http(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked",
            b"3\r\nABC\r\n0\r\n\r\n",
        ),
        http(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\nTransfer-Encoding: chunked",
            b"3\r\nABC\r\n0\r\n\r\n",
        ),
        http(
            "HTTP/1.1 200 OK\r\nContent-Encoding: identity\r\nTransfer-Encoding: chunked",
            b"3\r\nABC\r\n0\r\n\r\n",
        ),
    ];
    let (origin, server) = tls_server(responses.to_vec());
    let f = Fixture::with_host(
        serde_json::json!({"managedFiles":true,"networkOrigins":[origin]}),
        ManagedFiles::default(),
    );
    let get = || {
        retrieve(
            &f,
            serde_json::json!({"url":format!("{origin}/f"),"maxBytes":4}),
        )
    };
    assert_eq!(
        get().unwrap(),
        serde_json::json!({"status":302,"location":"https://files.example.test/next"})
    );
    assert_eq!(get().unwrap(), serde_json::json!({"status":404}));
    assert!(get().err().unwrap().contains("empty"));
    assert!(get().err().unwrap().contains("encoded"));
    assert!(get().err().unwrap().contains("too large"));
    assert!(get().err().unwrap().contains("too large"));
    for _ in 0..5 {
        assert!(get().err().unwrap().contains("encoded"));
    }
    assert_eq!(saved_files(&f), 0);
    // Plain chunked framing with identity content is still a whole file.
    assert_eq!(get().unwrap()["file"]["size"], 3);
    // One request each: nothing was followed or retried.
    assert_eq!(server.join().unwrap().len(), responses.len());
    assert_eq!(saved_files(&f), 1);
}

#[test]
fn retrieve_ipc_refuses_bad_requests_and_undeclared_reach_before_connecting() {
    let _serial = commands();
    let f = Fixture::with_host(
        serde_json::json!({"managedFiles":true,"networkOrigins":["https://example.test"]}),
        ManagedFiles::default(),
    );
    for request in [
        serde_json::json!({"url":"http://example.test/f","maxBytes":1}),
        serde_json::json!({"url":"https://user:pass@example.test/f","maxBytes":1}),
        serde_json::json!({"url":"https://example.test/f#part","maxBytes":1}),
        serde_json::json!({"url":"https://example.test/f","maxBytes":0}),
        serde_json::json!({"url":"https://example.test/f","maxBytes":crate::host_files::MAX_RETRIEVED_BYTES+1}),
        serde_json::json!({"url":"https://example.test/f","maxBytes":1,"timeoutMs":0}),
        serde_json::json!({"url":"https://example.test/f","maxBytes":1,"timeoutMs":120_001}),
        serde_json::json!({"url":"https://example.test/f","maxBytes":1,"headers":{}}),
    ] {
        assert!(retrieve(&f, request).is_err());
    }
    let other = serde_json::json!({"url":"https://other.example.test/f","maxBytes":1});
    assert!(retrieve(&f, other).err().unwrap().contains("not declared"));
    let unmanaged = Fixture::with_host(
        serde_json::json!({"networkOrigins":["https://example.test"]}),
        ManagedFiles::default(),
    );
    let declared = serde_json::json!({"url":"https://example.test/f","maxBytes":1});
    assert!(retrieve(&unmanaged, declared)
        .err()
        .unwrap()
        .contains("not declared"));
    assert!(!f.root().exists() && !unmanaged.root().exists());
}

/// Public reach connects only to the addresses the name was checked at,
/// follows no redirect, and never reaches a private address.
#[test]
fn public_files_reach_pins_checked_addresses_and_refuses_private_ones() {
    let _serial = commands();
    let (origin, server) = tls_server(vec![http(
        "HTTP/1.1 307 Temporary Redirect\r\nLocation: https://127.0.0.1/elsewhere\r\nContent-Length: 0",
        b"",
    )]);
    let port = reqwest::Url::parse(&origin).unwrap().port().unwrap();
    let url = reqwest::Url::parse(&format!("https://files.example.test:{port}/f")).unwrap();
    let pinned = [std::net::SocketAddr::from(([127, 0, 0, 1], 0))];
    let reply = tauri::async_runtime::block_on(async {
        let response = public_image::file_request(url, &pinned, Duration::from_secs(10))
            .unwrap()
            .send()
            .await
            .unwrap();
        match read_file(response, 4).await.unwrap() {
            Fetched::Status(status) => serde_json::to_value(status).unwrap(),
            Fetched::Body(..) => panic!("a redirect is not a file"),
        }
    });
    let requests = server.join().unwrap();
    assert_eq!(requests.len(), 1);
    assert!(requests[0]
        .to_ascii_lowercase()
        .contains("host: files.example.test"));
    assert_eq!(
        reply,
        serde_json::json!({"status":307,"location":"https://127.0.0.1/elsewhere"})
    );

    let f = Fixture::with_host(
        serde_json::json!({"managedFiles":true,"publicFiles":true}),
        ManagedFiles::default(),
    );
    for url in [
        "https://127.0.0.1/f",
        "https://10.0.0.1/f",
        "https://example.org:8443/f",
    ] {
        let request = serde_json::json!({"url":url,"maxBytes":1});
        let error = retrieve(&f, request).err().unwrap();
        assert!(error.contains("Public host"), "{url}: {error}");
    }
    assert_eq!(saved_files(&f), 0);
}

/// The writer keeps the byte-work permit past the caller's deadline and a
/// page change, then refuses to commit and removes its file.
#[test]
fn held_retrieval_writer_keeps_admission_until_its_refused_save_is_cleaned_up() {
    let _serial = commands();
    for page_change in [false, true] {
        let (origin, server) =
            tls_server(vec![http("HTTP/1.1 200 OK\r\nContent-Length: 3", b"ABC")]);
        let registry = ManagedFiles::default();
        let (entered, mut ready) = tokio::sync::oneshot::channel();
        let (release, allowed) = std::sync::mpsc::channel();
        registry.hold_save(entered, allowed);
        let f = Fixture::with_host(
            serde_json::json!({"managedFiles":true,"networkOrigins":[origin]}),
            registry,
        );
        let reply = f.start_ipc(
            "plugin_host_retrieve_file",
            tauri::ipc::InvokeBody::Json(serde_json::json!({
                "id":"example.bytes", "revision":f.revision,
                // A page change refuses well before this deadline.
                "request":{"url":format!("{origin}/f"),"maxBytes":3,
                    "timeoutMs":if page_change { 60_000 } else { 3_000 }}
            })),
            Default::default(),
        );
        let watchdog = std::time::Instant::now() + Duration::from_secs(10);
        while ready.try_recv().is_err() {
            assert!(
                std::time::Instant::now() < watchdog,
                "save gate not entered"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        server.join().unwrap();
        let mut saved = std::fs::read_dir(f.root()).unwrap().count();
        assert_eq!(saved, 2, "the synced file waits at the gate");
        if page_change {
            tauri::Manager::state::<HostCalls>(&f.app).page_load();
            std::thread::sleep(Duration::from_millis(50));
        } else {
            let error = match reply.recv_timeout(Duration::from_secs(10)).unwrap() {
                tauri::ipc::InvokeResponse::Err(error) => error.0.to_string(),
                tauri::ipc::InvokeResponse::Ok(_) => panic!("timed out retrieval succeeded"),
            };
            assert!(error.contains("outcome unknown"));
        }
        assert!(crate::host_files::BYTE_WORK.try_acquire().is_err());
        release.send(()).unwrap();
        if page_change {
            let error = match reply.recv_timeout(Duration::from_secs(10)).unwrap() {
                tauri::ipc::InvokeResponse::Err(error) => error.0.to_string(),
                tauri::ipc::InvokeResponse::Ok(_) => panic!("retired page saved a file"),
            };
            assert!(error.contains("page changed"));
        }
        let watchdog = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(permit) = crate::host_files::BYTE_WORK.try_acquire() {
                drop(permit);
                break;
            }
            assert!(
                std::time::Instant::now() < watchdog,
                "writer kept admission"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        saved = saved_files(&f);
        assert_eq!(saved, 0);
    }
}
