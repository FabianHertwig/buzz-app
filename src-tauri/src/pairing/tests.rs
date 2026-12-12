use super::*;
use buzz_pairing::{crypto, PairingMessage};
use nostr::event::{EventBuilder, FinalizeEvent, Kind, Tag};
use nostr::key::Keys;

fn message(keys: &Keys, source: &PairingSession, value: PairingMessage) -> Event {
    raw(keys, source, serde_json::to_value(&value).unwrap())
}
fn raw(keys: &Keys, source: &PairingSession, value: serde_json::Value) -> Event {
    let content = nostr::nips::nip44::encrypt(
        keys.secret_key(),
        &source.pubkey(),
        value.to_string(),
        nostr::nips::nip44::Version::V2,
    )
    .unwrap();
    EventBuilder::new(Kind::Custom(buzz_pairing::session::KIND_PAIRING), content)
        .tags([Tag::public_key(source.pubkey())])
        .finalize(keys)
        .unwrap()
}
// Current phones still request the removed desktop-code-v1 confirmation and
// fall back to checking entered digits against their SAS when desktop ignores it.
fn entry() -> (Exchange, Keys, buzz_pairing::QrPayload, String) {
    let (session, qr) = PairingSession::new_source("wss://relay.test".into());
    let target = Keys::generate();
    let mut exchange = Exchange {
        session,
        payload: Some(Zeroizing::new("identity-fixture".into())),
        agents: None,
        added: None,
        keys: Vec::new(),
    };
    let offer = raw(
        &target,
        &exchange.session,
        serde_json::json!({
            "type": "offer",
            "session_id": hex::encode(crypto::derive_session_id(&qr.session_secret)),
            "version": 1,
            "confirmation": "desktop-code-v1",
        }),
    );
    let output = exchange.receive(&offer).unwrap();
    assert!(
        output.events.is_empty(),
        "desktop must not start code entry"
    );
    let Some(Status::Code { code }) = output.status else {
        panic!("missing code")
    };
    (exchange, target, qr, code)
}
fn proof(exchange: &Exchange, target: &Keys, qr: &buzz_pairing::QrPayload) -> Event {
    let shared = crypto::ecdh_shared_x(target.secret_key(), &qr.source_pubkey).unwrap();
    let (_, sas) = crypto::derive_sas(&shared, &qr.session_secret);
    let hash = crypto::derive_transcript_hash(
        &crypto::derive_session_id(&qr.session_secret),
        &qr.source_pubkey.to_bytes(),
        &target.public_key().to_bytes(),
        &sas,
        &qr.session_secret,
    );
    message(
        target,
        &exchange.session,
        PairingMessage::SasConfirm {
            transcript_hash: hex::encode(hash),
        },
    )
}
#[test]
fn phone_messages_alone_never_export_the_identity() {
    let (mut exchange, target, qr, code) = entry();
    let submission = raw(
        &target,
        &exchange.session,
        serde_json::json!({ "type": "code-submit", "code": code, "request_id": "1" }),
    );
    for event in [proof(&exchange, &target, &qr), submission] {
        let output = exchange.receive(&event).unwrap();
        assert!(output.events.is_empty());
        assert_eq!(output.status, None);
        assert!(exchange.payload.is_some());
    }
    assert_eq!(exchange.session.state(), SessionState::Confirming);
}
#[test]
fn timeout_preserves_possible_import_only_after_payload_publication() {
    let manager = Pairing::default();
    let (tx, _) = mpsc::channel(1);
    *manager.0.lock().unwrap() = Some(Active {
        id: "live".into(),
        cancel: CancellationToken::new(),
        finished: CancellationToken::new(),
        confirm: tx,
        status: Status::Transferring,
        payload_sent: false,
    });
    manager.expire("live");
    assert_eq!(
        manager.0.lock().unwrap().as_ref().unwrap().status,
        Status::Expired
    );
    manager.mark_payload_sent("live");
    manager.expire("stale");
    assert_eq!(
        manager.0.lock().unwrap().as_ref().unwrap().status,
        Status::Expired
    );
    manager.expire("live");
    assert_eq!(
        manager.0.lock().unwrap().as_ref().unwrap().status,
        Status::Uncertain
    );
}
#[test]
fn desktop_confirmation_transfers_and_waits_for_real_completion() {
    let (mut exchange, target, qr, _) = entry();
    let output = exchange.confirm().unwrap();
    assert_eq!(output.status, Some(Status::Transferring));
    assert_eq!(output.events.len(), 2);
    let plain = Zeroizing::new(
        nostr::nips::nip44::decrypt(
            target.secret_key(),
            &qr.source_pubkey,
            &output.events[1].content,
        )
        .unwrap(),
    );
    assert!(plain.contains("identity-fixture"));
    assert!(!serde_json::to_string(&output.status)
        .unwrap()
        .contains("identity-fixture"));
    let done = message(
        &target,
        &exchange.session,
        PairingMessage::Complete { success: true },
    );
    assert_eq!(
        exchange.receive(&done).unwrap().status,
        Some(Status::Complete)
    );
}
#[test]
fn phone_import_failure_never_claims_success() {
    let (mut exchange, target, _, _) = entry();
    exchange.confirm().unwrap();
    let rejected = message(
        &target,
        &exchange.session,
        PairingMessage::Complete { success: false },
    );
    assert!(exchange.receive(&rejected).is_err());
}
#[test]
fn refused_batch_keeps_its_keys_to_archive_itself() {
    let (mut exchange, target, _, _) = entry();
    exchange.confirm().unwrap();
    let agent = nostr::key::Keys::generate();
    exchange.added = Some(vec![AddedAgent {
        pubkey: agent.public_key().to_hex(),
        name: "Scout".into(),
        tool: "buzz.goose/goose".into(),
    }]);
    exchange.keys = vec![(agent, vec!["auth".into()])];
    let rejected = message(
        &target,
        &exchange.session,
        PairingMessage::Complete { success: false },
    );
    let refused = exchange.receive(&rejected).unwrap().status;
    assert!(matches!(refused, Some(Status::Refused { .. })));
    // The keys stay for the agents' own archive requests.
    assert_eq!(exchange.keys.len(), 1);
}
#[test]
fn legacy_phone_still_needs_explicit_desktop_confirmation() {
    let (session, qr) = PairingSession::new_source("wss://relay.test".into());
    let (mut phone, offer) = PairingSession::new_target(&qr).unwrap();
    let mut exchange = Exchange {
        session,
        payload: Some(Zeroizing::new("fixture".into())),
        agents: None,
        added: None,
        keys: Vec::new(),
    };
    assert!(matches!(
        exchange.receive(&offer).unwrap().status,
        Some(Status::Code { .. })
    ));
    let output = exchange.confirm().unwrap();
    phone.handle_sas_confirm(&output.events[0]).unwrap();
    phone.confirm_target_sas().unwrap();
    assert_eq!(
        &*phone.handle_payload(&output.events[1]).unwrap().1,
        "fixture"
    );
    assert_eq!(
        exchange
            .receive(&phone.send_complete().unwrap())
            .unwrap()
            .status,
        Some(Status::Complete)
    );
}
#[tokio::test]
async fn old_session_cleanup_cannot_cancel_or_overwrite_replacement() {
    let manager = Pairing::default();
    let (tx, _) = mpsc::channel(1);
    let cancel = CancellationToken::new();
    *manager.0.lock().unwrap() = Some(Active {
        id: "new".into(),
        cancel: cancel.clone(),
        finished: CancellationToken::new(),
        confirm: tx,
        status: Status::Connecting,
        payload_sent: false,
    });
    manager.cancel("old").await.unwrap();
    manager.update("old", Status::Complete);
    assert!(!cancel.is_cancelled());
    assert_eq!(
        manager.0.lock().unwrap().as_ref().unwrap().status,
        Status::Connecting
    );
    manager
        .0
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .finished
        .cancel();
    manager.cancel("new").await.unwrap();
    assert!(cancel.is_cancelled());
    manager.update("new", Status::Complete);
    assert!(manager.0.lock().unwrap().is_none());
}

#[tokio::test]
async fn window_reload_or_destruction_cancels_the_live_attempt() {
    let manager = Pairing::default();
    let (tx, _) = mpsc::channel(1);
    let cancel = CancellationToken::new();
    *manager.0.lock().unwrap() = Some(Active {
        id: "live".into(),
        cancel: cancel.clone(),
        finished: CancellationToken::new(),
        confirm: tx,
        status: Status::Connecting,
        payload_sent: false,
    });
    manager.cancel_all();
    assert!(cancel.is_cancelled());
    assert!(manager.0.lock().unwrap().is_none());
}

#[test]
fn cancellation_preserves_post_publication_outcomes() {
    for (before, after) in [
        (Status::Transferring, Status::Uncertain),
        (Status::Complete, Status::Complete),
        (
            Status::Error {
                message: "Your phone couldn’t save the account. Try pairing again.".into(),
            },
            Status::Error {
                message: "Your phone couldn’t save the account. Try pairing again.".into(),
            },
        ),
    ] {
        let manager = Pairing::default();
        let (tx, _) = mpsc::channel(1);
        *manager.0.lock().unwrap() = Some(Active {
            id: "live".into(),
            cancel: CancellationToken::new(),
            finished: CancellationToken::new(),
            confirm: tx,
            status: before,
            payload_sent: true,
        });
        // Window close, reload, and macOS hide all use this path.
        manager.cancel_all();
        let active = manager.0.lock().unwrap();
        let active = active.as_ref().unwrap();
        assert!(active.cancel.is_cancelled());
        assert_eq!(active.status, after);
    }
}

#[test]
fn cancellation_before_publication_blocks_the_payload() {
    let manager = Pairing::default();
    let (tx, _) = mpsc::channel(1);
    *manager.0.lock().unwrap() = Some(Active {
        id: "live".into(),
        cancel: CancellationToken::new(),
        finished: CancellationToken::new(),
        confirm: tx,
        status: Status::Transferring,
        payload_sent: false,
    });
    manager.cancel_all();
    assert!(!manager.mark_payload_sent("live"));
}

#[tokio::test]
async fn unexpected_connection_failure_becomes_a_visible_error() {
    let result = guard(async { panic!("simulated connection setup failure") }).await;
    assert_eq!(
        match result.unwrap_err() {
            Failure::Transport(message) => message,
            other => panic!("{other:?}"),
        },
        "Pairing stopped unexpectedly. Create a new code and try again."
    );
}

#[test]
fn transport_failure_is_uncertain_after_publication_but_phone_rejection_is_definite() {
    let manager = Pairing::default();
    let (tx, _) = mpsc::channel(1);
    *manager.0.lock().unwrap() = Some(Active {
        id: "live".into(),
        cancel: CancellationToken::new(),
        finished: CancellationToken::new(),
        confirm: tx,
        status: Status::Transferring,
        payload_sent: false,
    });
    let error = Status::Error {
        message: "connection lost".into(),
    };
    manager.fail("live", error.clone(), true);
    assert_eq!(manager.0.lock().unwrap().as_ref().unwrap().status, error);
    manager.mark_payload_sent("live");
    manager.fail("stale", error.clone(), true);
    assert_eq!(manager.0.lock().unwrap().as_ref().unwrap().status, error);
    manager.fail("live", error.clone(), true);
    assert_eq!(
        manager.0.lock().unwrap().as_ref().unwrap().status,
        Status::Uncertain
    );
    manager.fail("live", error.clone(), false);
    assert_eq!(manager.0.lock().unwrap().as_ref().unwrap().status, error);
}

#[test]
fn mismatched_legacy_code_sends_user_denied_without_exporting() {
    let (session, qr) = PairingSession::new_source("wss://relay.test".into());
    let (mut phone, offer) = PairingSession::new_target(&qr).unwrap();
    let mut exchange = Exchange {
        session,
        payload: Some(Zeroizing::new("fixture".into())),
        agents: None,
        added: None,
        keys: Vec::new(),
    };
    exchange.receive(&offer).unwrap();
    let event = exchange
        .session
        .abort(AbortReason::UserDenied)
        .unwrap()
        .expect("legacy peer is known");
    assert_eq!(phone.handle_abort(&event).unwrap(), AbortReason::UserDenied);
    assert_eq!(exchange.session.state(), SessionState::Aborted);
    assert!(
        exchange.payload.is_some(),
        "denial must not release the identity"
    );
    assert!(exchange.confirm().is_err());
}

// Exercise the actual post-setup owner, not just PairingSession::abort.
async fn local_sockets() -> (
    relay::Socket,
    tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        tokio_tungstenite::accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap()
    });
    let (client, _) = tokio_tungstenite::connect_async(format!("ws://{address}"))
        .await
        .unwrap();
    (client, server.await.unwrap())
}

#[tokio::test]
async fn cancellation_notifies_a_known_peer_before_transfer_and_waits_for_teardown() {
    use futures_util::StreamExt;
    let (exchange, target, _, _) = entry();
    let (mut socket, mut server) = local_sockets().await;
    let (tx, mut rx) = mpsc::channel(1);
    let manager = Pairing::default();
    let cancel = CancellationToken::new();
    let finished = CancellationToken::new();
    *manager.0.lock().unwrap() = Some(Active {
        id: "live".into(),
        cancel: cancel.clone(),
        finished: finished.clone(),
        confirm: tx,
        status: Status::Code {
            code: "000000".into(),
        },
        payload_sent: false,
    });
    let owner = manager.clone();
    let task = tokio::spawn(async move {
        let mut exchange = exchange;
        let mut auth = relay::Authentication::default();
        let result = exchange_until_deadline(
            ExchangeContext {
                pairing: &owner,
                host: &crate::identity::IdentityHost::default(),
                viewer: "",
                id: "live",
                relay_url: &url::Url::parse("wss://relay.test").unwrap(),
                pending: vec![],
            },
            &mut exchange,
            &mut socket,
            &mut auth,
            &mut rx,
            &cancel,
            tokio::time::Instant::now() + Duration::from_secs(120),
        )
        .await;
        finished.cancel();
        result
    });
    manager.cancel("live").await.unwrap();
    assert!(task.is_finished(), "cancel returned before owner teardown");
    assert!(task.await.unwrap().is_ok());
    let frame = tokio::time::timeout(Duration::from_secs(2), server.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let json: serde_json::Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert_eq!(json[0], "EVENT");
    let event = serde_json::from_value::<Event>(json[1].clone()).unwrap();
    let plaintext =
        nostr::nips::nip44::decrypt(target.secret_key(), &event.pubkey, &event.content).unwrap();
    assert!(matches!(
        serde_json::from_str::<PairingMessage>(&plaintext).unwrap(),
        PairingMessage::Abort {
            reason: AbortReason::UserDenied
        }
    ));
}

#[tokio::test]
async fn cancellation_after_transfer_closes_without_aborting_the_importing_phone() {
    use futures_util::StreamExt;
    let (exchange, target, _, code) = entry();
    let (socket, mut server) = local_sockets().await;
    let (tx, mut rx) = mpsc::channel(1);
    let manager = Pairing::default();
    let cancel = CancellationToken::new();
    let finished = CancellationToken::new();
    *manager.0.lock().unwrap() = Some(Active {
        id: "live".into(),
        cancel: cancel.clone(),
        finished: finished.clone(),
        confirm: tx,
        status: Status::Code { code },
        payload_sent: false,
    });
    let owner = manager.clone();
    let owner_cancel = cancel.clone();
    let task = tokio::spawn(async move {
        let mut exchange = exchange;
        let mut socket = socket;
        let mut auth = relay::Authentication::default();
        let result = exchange_until_deadline(
            ExchangeContext {
                pairing: &owner,
                host: &crate::identity::IdentityHost::default(),
                viewer: "",
                id: "live",
                relay_url: &url::Url::parse("wss://relay.test").unwrap(),
                pending: vec![],
            },
            &mut exchange,
            &mut socket,
            &mut auth,
            &mut rx,
            &owner_cancel,
            tokio::time::Instant::now() + Duration::from_secs(120),
        )
        .await;
        finished.cancel();
        result
    });
    decide(&manager, "live", Decision::Confirm).unwrap();
    let mut messages = vec![];
    for _ in 0..2 {
        let frame = tokio::time::timeout(Duration::from_secs(2), server.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let json: serde_json::Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        assert_eq!(json[0], "EVENT");
        let event = serde_json::from_value::<Event>(json[1].clone()).unwrap();
        let plaintext =
            nostr::nips::nip44::decrypt(target.secret_key(), &event.pubkey, &event.content)
                .unwrap();
        messages.push(serde_json::from_str::<PairingMessage>(&plaintext).unwrap());
    }
    assert!(matches!(messages[1], PairingMessage::Payload { .. }));
    // Cancel before any status poll observes the transfer.
    assert_eq!(manager.cancel("live").await.unwrap(), Status::Uncertain);
    assert!(task.await.unwrap().is_ok());
    assert_eq!(
        manager.0.lock().unwrap().as_ref().unwrap().status,
        Status::Uncertain,
        "a later status read must not report an unsent cancellation"
    );
    assert!(
        !matches!(
            server.next().await,
            Some(Ok(tokio_tungstenite::tungstenite::Message::Text(_)))
        ),
        "post-publication abort was sent"
    );
}

#[tokio::test]
async fn native_deadline_expires_without_a_peer_or_an_abort() {
    use futures_util::StreamExt;
    let (mut exchange, _, _, _) = entry();
    let (mut socket, mut server) = local_sockets().await;
    let (_tx, mut rx) = mpsc::channel(1);
    let mut auth = relay::Authentication::default();
    let result = exchange_until_deadline(
        ExchangeContext {
            pairing: &Pairing::default(),
            host: &crate::identity::IdentityHost::default(),
            viewer: "",
            id: "live",
            relay_url: &url::Url::parse("wss://relay.test").unwrap(),
            pending: vec![],
        },
        &mut exchange,
        &mut socket,
        &mut auth,
        &mut rx,
        &CancellationToken::new(),
        tokio::time::Instant::now(),
    )
    .await;
    assert!(matches!(result, Err(Failure::Expired)));
    drop(socket);
    assert!(!matches!(
        server.next().await,
        Some(Ok(tokio_tungstenite::tungstenite::Message::Text(_)))
    ));
}

#[test]
fn denial_keeps_native_code_until_abort_has_finished() {
    let manager = Pairing::default();
    let (tx, mut rx) = mpsc::channel(1);
    *manager.0.lock().unwrap() = Some(Active {
        id: "live".into(),
        cancel: CancellationToken::new(),
        finished: CancellationToken::new(),
        confirm: tx,
        status: Status::Code {
            code: "123456".into(),
        },
        payload_sent: false,
    });
    decide(&manager, "live", Decision::Deny).unwrap();
    assert!(matches!(rx.try_recv(), Ok(Decision::Deny)));
    assert!(matches!(
        manager.0.lock().unwrap().as_ref().unwrap().status,
        Status::Code { .. }
    ));
    manager.fail(
        "live",
        Status::Error {
            message: "Pairing was canceled.".into(),
        },
        false,
    );
    assert!(matches!(
        manager.0.lock().unwrap().as_ref().unwrap().status,
        Status::Error { .. }
    ));
}

#[tokio::test]
async fn delayed_subscription_expires_before_sidecar_connection_cap() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    let (mut socket, mut server) = local_sockets().await;
    let relay_url = url::Url::parse("wss://relay.test/pair").unwrap();
    let (session, _) = PairingSession::new_source(relay_url.to_string());
    let subscription = tokio::spawn(async move {
        let (pending, auth) = relay::subscribe(&mut socket, &session, &relay_url)
            .await
            .unwrap();
        (socket, session, relay_url, pending, auth)
    });
    assert!(server
        .next()
        .await
        .unwrap()
        .unwrap()
        .to_text()
        .unwrap()
        .contains("REQ"));
    assert!(!subscription.is_finished(), "QR must wait for EOSE");
    server
        .send(Message::Text(r#"["EOSE","pair"]"#.into()))
        .await
        .unwrap();
    let (mut socket, mut session, relay_url, pending, mut auth) = subscription.await.unwrap();
    session.start_source_lifetime();
    // Model five seconds consumed by the held EOSE without waiting on wall time.
    // Pause only after real subscription I/O, avoiding auto-advance during I/O.
    tokio::time::pause();
    let connection_started = tokio::time::Instant::now() - Duration::from_secs(5);
    let deadline = exchange_deadline(&session, connection_started);
    assert_eq!(
        deadline - tokio::time::Instant::now(),
        Duration::from_secs(110)
    );
    let task = tokio::spawn(async move {
        let mut exchange = Exchange {
            session,
            payload: Some(Zeroizing::new("fixture".into())),
            agents: None,
            added: None,
            keys: Vec::new(),
        };
        let (_tx, mut rx) = mpsc::channel(1);
        exchange_until_deadline(
            ExchangeContext {
                pairing: &Pairing::default(),
                host: &crate::identity::IdentityHost::default(),
                viewer: "",
                id: "live",
                relay_url: &relay_url,
                pending,
            },
            &mut exchange,
            &mut socket,
            &mut auth,
            &mut rx,
            &CancellationToken::new(),
            deadline,
        )
        .await
    });
    tokio::time::advance(Duration::from_secs(109)).await;
    assert!(!task.is_finished());
    tokio::time::advance(Duration::from_secs(1)).await;
    assert!(matches!(task.await.unwrap(), Err(Failure::Expired)));
    // The native expiry maps to Expired (covered above), which the existing UI
    // renewal regression consumes. The sidecar cap has not arrived yet.
    assert!(tokio::time::Instant::now() < connection_started + Duration::from_secs(120));
    tokio::time::advance(Duration::from_secs(5)).await;
    drop(server);
}

#[tokio::test]
async fn early_connection_loss_is_error_before_publication_and_uncertain_after() {
    for payload_sent in [false, true] {
        let (mut socket, server) = local_sockets().await;
        let (session, _) = PairingSession::new_source("wss://relay.test".into());
        let manager = Pairing::default();
        let (tx, mut rx) = mpsc::channel(1);
        let cancel = CancellationToken::new();
        *manager.0.lock().unwrap() = Some(Active {
            id: "live".into(),
            cancel: cancel.clone(),
            finished: CancellationToken::new(),
            confirm: tx,
            status: Status::Qr {
                svg: "fixture".into(),
                uri: "fixture".into(),
            },
            payload_sent,
        });
        let deadline = exchange_deadline(&session, tokio::time::Instant::now());
        let mut exchange = Exchange {
            session,
            payload: Some(Zeroizing::new("fixture".into())),
            agents: None,
            added: None,
            keys: Vec::new(),
        };
        drop(server);
        let result = exchange_until_deadline(
            ExchangeContext {
                pairing: &manager,
                host: &crate::identity::IdentityHost::default(),
                viewer: "",
                id: "live",
                relay_url: &url::Url::parse("wss://relay.test").unwrap(),
                pending: vec![],
            },
            &mut exchange,
            &mut socket,
            &mut relay::Authentication::default(),
            &mut rx,
            &cancel,
            deadline,
        )
        .await;
        let Err(Failure::Transport(message)) = result else {
            panic!("unexpected result: {result:?}");
        };
        manager.fail("live", Status::Error { message }, true);
        let active = manager.0.lock().unwrap();
        let status = &active.as_ref().unwrap().status;
        if payload_sent {
            assert_eq!(status, &Status::Uncertain);
        } else {
            assert!(matches!(status, Status::Error { .. }));
        }
    }
}

#[tokio::test]
async fn sign_out_blocks_a_prepared_payload_and_any_later_attempt() {
    use futures_util::StreamExt;
    let (exchange, target, _, code) = entry();
    let (socket, mut server) = local_sockets().await;
    let (tx, mut rx) = mpsc::channel(1);
    let manager = Pairing::default();
    let cancel = CancellationToken::new();
    let finished = CancellationToken::new();
    let attempt = |id: &str, cancel: CancellationToken, finished, confirm| Active {
        id: id.into(),
        cancel,
        finished,
        confirm,
        status: Status::Code { code: code.clone() },
        payload_sent: false,
    };
    manager
        .admit(attempt(
            "live",
            cancel.clone(),
            finished.clone(),
            tx.clone(),
        ))
        .unwrap();
    // The payload is prepared and waits only for desktop confirmation.
    manager.close();
    let owner = manager.clone();
    let task = tokio::spawn(async move {
        let mut exchange = exchange;
        let mut socket = socket;
        let mut auth = relay::Authentication::default();
        let result = exchange_loop(
            ExchangeContext {
                pairing: &owner,
                host: &crate::identity::IdentityHost::default(),
                viewer: "",
                id: "live",
                relay_url: &url::Url::parse("wss://relay.test").unwrap(),
                pending: vec![],
            },
            &mut exchange,
            &mut socket,
            &mut auth,
            &mut rx,
        )
        .await;
        finished.cancel();
        result
    });
    tx.send(Decision::Confirm).await.unwrap();
    while let Ok(Some(Ok(frame))) =
        tokio::time::timeout(Duration::from_millis(500), server.next()).await
    {
        let Ok(text) = frame.to_text() else { continue };
        let json: serde_json::Value = serde_json::from_str(text).unwrap();
        let event = serde_json::from_value::<Event>(json[1].clone()).unwrap();
        let plaintext =
            nostr::nips::nip44::decrypt(target.secret_key(), &event.pubkey, &event.content)
                .unwrap();
        assert!(
            !matches!(
                serde_json::from_str::<PairingMessage>(&plaintext).unwrap(),
                PairingMessage::Payload { .. }
            ),
            "the key was published after sign-out"
        );
    }
    let ended = tokio::time::timeout(Duration::from_secs(2), task).await;
    assert!(ended.unwrap().unwrap().is_ok());
    // A start raced past the close is refused, not registered.
    let (tx, _) = mpsc::channel(1);
    let late = CancellationToken::new();
    assert!(manager
        .admit(attempt("late", late.clone(), CancellationToken::new(), tx))
        .is_err());
    assert!(!manager.mark_payload_sent("late"));
}

#[tokio::test]
async fn agent_keys_are_made_only_on_confirmation_and_only_public_parts_are_kept() {
    use futures_util::{SinkExt, StreamExt};
    let (mut exchange, target, qr, _) = entry();
    exchange.payload = None;
    exchange.agents = Some(vec![AgentRow {
        name: "Scout".into(),
        tool: "buzz.codex/codex".into(),
    }]);
    let host = crate::identity::IdentityHost::fixture();
    let viewer = host.viewer().await.unwrap();
    let (mut socket, mut server) = local_sockets().await;
    let (tx, mut rx) = mpsc::channel(1);
    let manager = Pairing::default();
    *manager.0.lock().unwrap() = Some(Active {
        id: "live".into(),
        cancel: CancellationToken::new(),
        finished: CancellationToken::new(),
        confirm: tx.clone(),
        status: Status::Transferring,
        payload_sent: false,
    });
    let task = tokio::spawn(async move {
        let mut auth = relay::Authentication::default();
        exchange_loop(
            ExchangeContext {
                pairing: &manager,
                host: &host,
                viewer: &viewer,
                id: "live",
                relay_url: &url::Url::parse("wss://relay.test").unwrap(),
                pending: vec![],
            },
            &mut exchange,
            &mut socket,
            &mut auth,
            &mut rx,
        )
        .await
    });
    tx.send(Decision::Confirm).await.unwrap();
    let mut plaintexts = vec![];
    let mut source = None;
    for _ in 0..2 {
        let frame = server.next().await.unwrap().unwrap();
        let json: serde_json::Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        let event = serde_json::from_value::<Event>(json[1].clone()).unwrap();
        source = Some(event.pubkey);
        plaintexts.push(
            nostr::nips::nip44::decrypt(target.secret_key(), &qr.source_pubkey, &event.content)
                .unwrap(),
        );
    }
    let message: serde_json::Value = serde_json::from_str(&plaintexts[1]).unwrap();
    assert_eq!(message["payload_type"], "custom");
    let payload: serde_json::Value =
        serde_json::from_str(message["payload"].as_str().unwrap()).unwrap();
    let agent = &payload["agents"][0];
    assert_eq!(agent["name"], "Scout");
    let pubkey = agent["pubkey"].as_str().unwrap().to_owned();
    // The target's completion, as the pairing relay delivers it.
    let source_pubkey = source.unwrap();
    let content = nostr::nips::nip44::encrypt(
        target.secret_key(),
        &source_pubkey,
        serde_json::to_string(&PairingMessage::Complete { success: true }).unwrap(),
        nostr::nips::nip44::Version::V2,
    )
    .unwrap();
    let done = EventBuilder::new(Kind::Custom(buzz_pairing::session::KIND_PAIRING), content)
        .tags([Tag::public_key(source_pubkey)])
        .finalize(&target)
        .unwrap();
    server
        .send(tokio_tungstenite::tungstenite::Message::Text(
            serde_json::json!(["EVENT", "pair", done])
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let added = task.await.unwrap().unwrap().unwrap();
    assert_eq!(
        added,
        vec![AddedAgent {
            pubkey,
            name: "Scout".into(),
            tool: "buzz.codex/codex".into(),
        }]
    );
    assert!(!serde_json::to_string(&Status::Added { agents: added })
        .unwrap()
        .contains("nsec"));
}
