//! Only upgrade/frame transport. The renderer retains subscriptions and reconnects.
use super::{config::canonical_relay, FederatedIdentity};
use crate::identity::IdentityHost;
use futures_util::{FutureExt, SinkExt, StreamExt};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::ipc::Channel;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest, protocol::WebSocketConfig, Message,
};
use tokio_util::sync::CancellationToken;

struct Connection {
    relay: String,
    stop: CancellationToken,
    sender: mpsc::Sender<String>,
    start: Option<oneshot::Sender<()>>,
}
#[derive(Default)]
pub(crate) struct Sockets(Arc<Mutex<HashMap<String, Connection>>>);
impl Sockets {
    pub(crate) fn clear(&self) {
        for (_, connection) in self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain()
        {
            connection.stop.cancel();
        }
    }
}
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub(crate) enum SocketEvent {
    Text {
        data: String,
    },
    TextBatch {
        frames: Vec<String>,
    },
    /// The relay's close code and reason, when it sent a close frame.
    Closed {
        code: Option<u16>,
        reason: Option<String>,
    },
    /// The relay refused, after the upgrade, a connection sent without a token
    /// for missing evidence; `reason` is the sign-in reason, as for a `401`.
    Refused {
        reason: String,
    },
    /// The assertion reached its refresh point; the renderer reconnects at
    /// once with a fresh one. Ends the socket before the relay's deadline.
    Renew,
}
#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum SocketMode {
    Public,
    /// Native, but admitted without a federated assertion: the relay decides.
    Native,
    /// Native and admitted by this community's own federated authorization.
    Federated,
}

#[tauri::command]
pub(crate) async fn relay_socket_connect(
    sockets: tauri::State<'_, Sockets>,
    fi: tauri::State<'_, FederatedIdentity>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    relay: String,
    on_event: Channel<SocketEvent>,
) -> Result<SocketMode, String> {
    uuid::Uuid::parse_str(&id).map_err(|_| "Invalid socket connection")?;
    let relay = canonical_relay(&relay)?;
    crate::relay_policy::allowed(&relay)?;
    let stop = CancellationToken::new();
    let (sender, mut outgoing) = mpsc::channel(16);
    let (start, started) = oneshot::channel();
    {
        let mut live = sockets
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if live.len() >= 32 || live.contains_key(&id) {
            return Err("Native sockets are busy".into());
        }
        live.insert(
            id.clone(),
            Connection {
                relay: relay.clone(),
                stop: stop.clone(),
                sender,
                start: Some(start),
            },
        );
    }
    let connect = upgrade(
        fi.inner(),
        identity.inner(),
        &relay,
        id.clone(),
        stop.clone(),
    );
    let result = tokio::select! { _ = stop.cancelled() => Err("Native socket canceled".into()), result = connect => result };
    let (mut socket, assertion, unsigned, cancel) = match result {
        Ok(Some(connection)) => connection,
        result => {
            sockets
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&id);
            return result.map(|_| SocketMode::Public);
        }
    };
    let federated = assertion.is_some();
    let host = fi.inner().clone();
    let identity = identity.inner().clone();
    let registry = sockets.0.clone();
    tauri::async_runtime::spawn(async move {
        // A connection without a token (the relay decides) never expires here.
        let expiry = async {
            match &assertion {
                Some(assertion) => tokio::time::sleep(assertion.renew_in()).await,
                None => std::future::pending().await,
            }
        };
        tokio::pin!(expiry);
        let mut outcome = PumpOutcome::default();
        let mut renew = false;
        let ready = tokio::select! {
            result = tokio::time::timeout(Duration::from_secs(10), started) => result.is_ok_and(|value| value.is_ok()),
            _ = cancel.cancelled() => false,
            _ = stop.cancelled() => false,
            _ = &mut expiry => { renew = true; false },
        };
        if ready {
            let pump = pump_socket(
                &mut socket,
                &mut outgoing,
                &host,
                &identity,
                assertion.as_ref(),
                unsigned,
                |event| on_event.send(event).is_ok(),
            );
            tokio::select! {
                _ = cancel.cancelled() => {},
                _ = stop.cancelled() => {},
                _ = &mut expiry => renew = true,
                result = pump => outcome = result,
            }
        }
        // Do not flush queued protected frames after expiry or retirement.
        drop(socket);
        registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&id);
        // A policy close may end an expired or refused assertion: never reuse it.
        if let Some(assertion) = assertion.as_ref().filter(|_| {
            outcome
                .closing
                .as_ref()
                .is_some_and(|(code, _)| *code == 1008)
        }) {
            host.reject_assertion(assertion).await;
        }
        let (code, reason) = match outcome.closing {
            Some((code, reason)) => (Some(code), Some(reason)),
            None => (None, None),
        };
        let _ = on_event.send(match outcome.refused {
            Some(reason) => SocketEvent::Refused {
                reason: reason.into(),
            },
            None if renew => SocketEvent::Renew,
            None => SocketEvent::Closed { code, reason },
        });
    });
    Ok(if federated {
        SocketMode::Federated
    } else {
        SocketMode::Native
    })
}
#[tauri::command]
pub(crate) fn relay_socket_start(
    sockets: tauri::State<'_, Sockets>,
    id: String,
) -> Result<(), String> {
    sockets
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get_mut(&id)
        .and_then(|entry| entry.start.take())
        .ok_or("Native socket retired")?
        .send(())
        .map_err(|_| "Native socket retired".into())
}
#[tauri::command]
pub(crate) fn relay_socket_send(
    sockets: tauri::State<'_, Sockets>,
    id: String,
    data: String,
) -> Result<(), String> {
    if data.len() > 1024 * 1024 {
        return Err("Socket frame too large".into());
    }
    let leave = leave_frame(&data)?;
    let live = sockets
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let connection = live.get(&id).ok_or("Native socket retired")?;
    if leave {
        crate::relay_policy::removable(&connection.relay)?;
    }
    connection
        .sender
        .try_send(data)
        .map_err(|_| "Socket send queue is full".into())
}

/// A NIP-43 leave names no relay, so one signed for another community could
/// leave whichever relay receives it: the caller checks removal against this
/// socket's. An EVENT kind the relay would narrow to another value is refused,
/// and so is a NIP-SL instruction: it is published only over HTTP, which checks
/// it against the community's `send_later` descriptor.
fn leave_frame(data: &str) -> Result<bool, String> {
    let Ok(frame) = serde_json::from_str::<serde_json::Value>(data) else {
        return Ok(false);
    };
    if frame.get(0).and_then(|v| v.as_str()) != Some("EVENT") {
        return Ok(false);
    }
    let event = frame.get(1).ok_or("Invalid event kind")?;
    match crate::relay::event_kind(event)? {
        30360 => Err("Scheduled messages are not sent on the socket".into()),
        kind => Ok(kind == 28936),
    }
}
#[tauri::command]
pub(crate) fn relay_socket_close(
    sockets: tauri::State<'_, Sockets>,
    fi: tauri::State<'_, FederatedIdentity>,
    id: String,
) {
    fi.close_discovery(&id);
    if let Some(entry) = sockets
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&id)
    {
        entry.stop.cancel();
    }
}

/// The socket, its assertion, or the sign-in reason a connection sent without
/// one to an advertising relay keeps for its whole lifetime.
type Upgraded = (
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    Option<super::assertion::Assertion>,
    Option<&'static str>,
    CancellationToken,
);

#[derive(Default, Debug, PartialEq, Eq)]
struct PumpOutcome {
    closing: Option<(u16, String)>,
    refused: Option<&'static str>,
}

async fn pump_socket<S, E, F>(
    socket: &mut S,
    outgoing: &mut mpsc::Receiver<String>,
    host: &FederatedIdentity,
    identity: &IdentityHost,
    assertion: Option<&super::assertion::Assertion>,
    unsigned: Option<&'static str>,
    mut emit: F,
) -> PumpOutcome
where
    S: futures_util::Stream<Item = Result<Message, E>>
        + futures_util::Sink<Message, Error = E>
        + Unpin,
    F: FnMut(SocketEvent) -> bool,
{
    let mut closing: Option<(u16, String)> = None;
    let mut refused = None;
    loop {
        tokio::select! {
            data = outgoing.recv() => {
                let Some(data) = data else { break; };
                if let Some(assertion) = assertion {
                    if host.admit_assertion(identity, assertion).await.is_err() { break; }
                    if let Ok(serde_json::Value::Array(frame)) = serde_json::from_str::<serde_json::Value>(&data) {
                        if frame.first().and_then(|v| v.as_str()) == Some("AUTH")
                            && frame.get(1).and_then(|v| v.get("pubkey")).and_then(|v| v.as_str()) != Some(assertion.viewer.as_str())
                        {
                            break;
                        }
                    }
                }
                if socket.send(Message::Text(data.into())).await.is_err() { break; }
            }
            frame = socket.next() => {
                if let Some(assertion) = assertion {
                    if host.admit_assertion(identity, assertion).await.is_err() { break; }
                }
                match frame {
                    Some(Ok(Message::Text(data))) => {
                        let (event, pongs, batch_stop) = collect_text_batch(socket, data.to_string(), unsigned).await.into_event();
                        if let Some(assertion) = assertion {
                            if host.admit_assertion(identity, assertion).await.is_err() { break; }
                        }
                        if let Some(event) = event {
                            if !emit(event) { break; }
                        }
                        if let Some(stop) = batch_stop {
                            match stop {
                                BatchStop::Refused(reason) => refused = Some(reason),
                                BatchStop::Closed(frame) => closing = frame,
                                BatchStop::Ended => {}
                            }
                            break;
                        }
                        let mut pong_failed = false;
                        for payload in pongs {
                            if socket.send(Message::Pong(payload)).await.is_err() {
                                pong_failed = true;
                                break;
                            }
                        }
                        if pong_failed { break; }
                    }
                    Some(Ok(Message::Ping(data))) => {
                        if socket.send(Message::Pong(data)).await.is_err() { break; }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(frame))) => {
                        closing = frame.map(|frame| (u16::from(frame.code), frame.reason.to_string()));
                        break;
                    }
                    _ => break,
                }
            }
        }
    }
    PumpOutcome { closing, refused }
}

const MAX_TEXT_BATCH_FRAMES: usize = 64;
const MAX_TEXT_BATCH_BYTES: usize = 1024 * 1024;
const MAX_TEXT_BATCH_CONTROL_FRAMES: usize = 16;
const TEXT_BATCH_WINDOW: Duration = Duration::from_millis(2);

fn is_event_frame(data: &str) -> bool {
    let rest = data.trim_start();
    let Some(rest) = rest.strip_prefix('[') else {
        return false;
    };
    let rest = rest.trim_start();
    let Some(rest) = rest.strip_prefix("\"EVENT\"") else {
        return false;
    };
    rest.trim_start().starts_with(',')
}

#[derive(Debug, PartialEq, Eq)]
enum BatchStop {
    Refused(&'static str),
    Closed(Option<(u16, String)>),
    Ended,
}

struct CollectedBatch {
    frames: Vec<String>,
    pongs: Vec<bytes::Bytes>,
    stop: Option<BatchStop>,
}

impl CollectedBatch {
    fn into_event(mut self) -> (Option<SocketEvent>, Vec<bytes::Bytes>, Option<BatchStop>) {
        let event = match self.frames.len() {
            0 => None,
            1 => Some(SocketEvent::Text {
                data: self.frames.pop().unwrap(),
            }),
            _ => Some(SocketEvent::TextBatch {
                frames: self.frames,
            }),
        };
        (event, self.pongs, self.stop)
    }
}

async fn collect_text_batch<S, E>(
    socket: &mut S,
    first: String,
    unsigned: Option<&'static str>,
) -> CollectedBatch
where
    S: futures_util::Stream<Item = Result<Message, E>> + Unpin,
{
    let mut frames = Vec::new();
    let mut pongs = Vec::new();
    let mut stop = None;
    if let Some(reason) = missing_evidence(unsigned, &first) {
        return CollectedBatch {
            frames,
            pongs,
            stop: Some(BatchStop::Refused(reason)),
        };
    }
    let mut bytes = first.len();
    let coalesce = is_event_frame(&first);
    frames.push(first);
    if !coalesce {
        return CollectedBatch {
            frames,
            pongs,
            stop,
        };
    }
    let mut control_frames = 0usize;
    let mut deadline: Option<tokio::time::Instant> = None;
    while frames.len() < MAX_TEXT_BATCH_FRAMES
        && bytes < MAX_TEXT_BATCH_BYTES
        && control_frames < MAX_TEXT_BATCH_CONTROL_FRAMES
    {
        if deadline.is_some_and(|until| tokio::time::Instant::now() >= until) {
            break;
        }
        let next = match socket.next().now_or_never() {
            Some(item) => item,
            None => {
                if frames.len() < 2 {
                    break;
                }
                let until = *deadline
                    .get_or_insert_with(|| tokio::time::Instant::now() + TEXT_BATCH_WINDOW);
                match tokio::time::timeout_at(until, socket.next()).await {
                    Ok(item) => item,
                    Err(_) => break,
                }
            }
        };
        match next {
            Some(Ok(Message::Text(data))) => {
                let text = data.to_string();
                if let Some(reason) = missing_evidence(unsigned, &text) {
                    stop = Some(BatchStop::Refused(reason));
                    break;
                }
                let keep_going = is_event_frame(&text);
                bytes += text.len();
                frames.push(text);
                if !keep_going {
                    break;
                }
            }
            Some(Ok(Message::Ping(payload))) => {
                pongs.push(payload);
                control_frames += 1;
            }
            Some(Ok(Message::Pong(_))) => {
                control_frames += 1;
            }
            Some(Ok(Message::Close(frame))) => {
                stop =
                    Some(BatchStop::Closed(frame.map(|frame| {
                        (u16::from(frame.code), frame.reason.to_string())
                    })));
                break;
            }
            _ => {
                stop = Some(BatchStop::Ended);
                break;
            }
        }
    }
    CollectedBatch {
        frames,
        pongs,
        stop,
    }
}

/// NIP-FI's missing-evidence Nostr text: a denial after the upgrade.
const MISSING_EVIDENCE: &str = "auth-required: authentication required";
/// The sign-in reason when `data` is the relay's missing-evidence refusal of
/// a connection sent without a token (`unsigned`); otherwise `None`.
fn missing_evidence(unsigned: Option<&'static str>, data: &str) -> Option<&'static str> {
    let unsigned = unsigned?;
    let Ok(serde_json::Value::Array(frame)) = serde_json::from_str(data) else {
        return None;
    };
    let text = match frame.first()?.as_str()? {
        "NOTICE" => frame.get(1),
        "CLOSED" => frame.get(2),
        "OK" if frame.get(2) == Some(&serde_json::Value::Bool(false)) => frame.get(3),
        _ => None,
    }?;
    (text.as_str()? == MISSING_EVIDENCE).then_some(unsigned)
}
/// The native upgrade to `relay`, or `None` when the community does not
/// advertise NIP-FI and the renderer connects instead. An advertising relay
/// is upgraded natively even without a token, so its missing-evidence `401`
/// can become the sign-in prompt; a shadow relay admits that upgrade.
async fn upgrade(
    fi: &FederatedIdentity,
    identity: &IdentityHost,
    relay: &str,
    id: String,
    stop: CancellationToken,
) -> Result<Option<Upgraded>, String> {
    let url = url::Url::parse(relay).map_err(|_| "Invalid relay")?;
    let authorization = fi.assertion_for_socket(identity, &url, id, stop).await?;
    let (assertion, unsigned) = (authorization.assertion, authorization.unsigned);
    if assertion.is_none() && unsigned.is_none() {
        return Ok(None);
    }
    let cancel = match &assertion {
        Some(assertion) => {
            let cancel = assertion.cancellation()?;
            fi.admit_assertion(identity, assertion).await?;
            cancel
        }
        None => CancellationToken::new(),
    };
    let mut request = relay
        .into_client_request()
        .map_err(|_| "Invalid native socket request")?;
    request.headers_mut().insert(
        tokio_tungstenite::tungstenite::http::header::USER_AGENT,
        crate::relay::user_agent()
            .parse()
            .map_err(|_| "Invalid native socket request")?,
    );
    if let Some(assertion) = &assertion {
        request.headers_mut().insert(
            super::assertion::HEADER,
            assertion
                .header
                .as_str()
                .parse()
                .map_err(|_| "Invalid federated authorization")?,
        );
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(1024 * 1024))
        .max_frame_size(Some(1024 * 1024));
    let (socket, _) = tokio::select! {
        _ = cancel.cancelled() => return Err("Federated session changed".into()),
        result = tokio::time::timeout(Duration::from_secs(30), tokio_tungstenite::connect_async_tls_with_config(request, Some(config), false, connector())) => match result.map_err(|_| "Native socket timed out")? {
            Ok(connection) => connection,
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                // NIP-FI's fixed refusal classes: 401 wants fresh evidence,
                // 403 is a decision to stop, 503 is a temporary outage.
                return Err(match response.status().as_u16() {
                    401 => match &assertion {
                        Some(assertion) => {
                            fi.reject_assertion(assertion).await;
                            "relay-unauthorized"
                        }
                        // Missing evidence: the relay requires a token after all.
                        None => unsigned.unwrap_or("relay-unauthorized"),
                    },
                    403 => {
                        if let Ok(server) = fi.server_for(relay) {
                            server.note_clock_offset(super::protocol::clock_offset(
                                response
                                    .headers()
                                    .get("date")
                                    .and_then(|v| v.to_str().ok()),
                            ));
                        }
                        "relay-forbidden"
                    }
                    503 => "relay-unavailable",
                    _ => "Native socket upgrade refused",
                }
                .into());
            }
            Err(_) => return Err("Native socket upgrade refused".into()),
        },
    };
    if let Some(assertion) = &assertion {
        fi.admit_assertion(identity, assertion).await?;
    }
    // Only a connection sent without a token can be refused for missing it.
    let unsigned = unsigned.filter(|_| assertion.is_none());
    Ok(Some((socket, assertion, unsigned, cancel)))
}

/// Tests' loopback communities use one self-signed root.
fn connector() -> Option<tokio_tungstenite::Connector> {
    #[cfg(test)]
    return Some(super::testing::trusted_connector());
    #[cfg(not(test))]
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn leave_frames_and_their_kind_aliases_are_detected_or_refused() {
        use nostr::event::{EventBuilder, FinalizeEvent, Kind, Tag};
        use nostr::key::Keys;
        let leave = EventBuilder::new(Kind::Custom(28936), "")
            .tags([Tag::parse(["-"]).unwrap()])
            .finalize(&Keys::generate())
            .unwrap();
        let leave = serde_json::to_string(&leave).unwrap();
        assert!(super::leave_frame(&format!(r#"["EVENT",{leave}]"#)).unwrap());
        for alias in ["94472", "4294996232"] {
            let aliased = leave.replace(r#""kind":28936"#, &format!(r#""kind":{alias}"#));
            // A parser that truncates the kind to 16 bits, as nostr 0.44 did, reads
            // it back as this validly signed leave.
            assert_eq!(alias.parse::<u64>().unwrap() as u16, 28936);
            assert!(super::leave_frame(&format!(r#"["EVENT",{aliased}]"#)).is_err());
        }
        for frame in [
            r#"["EVENT",{"kind":-1}]"#,
            r#"["EVENT",{"kind":28936.0}]"#,
            r#"["EVENT",{"kind":"28936"}]"#,
            r#"["EVENT",{"kind":30360,"content":"","tags":[]}]"#,
            r#"["EVENT"]"#,
        ] {
            assert!(super::leave_frame(frame).is_err(), "{frame}");
        }
        for frame in [
            r#"["EVENT",{"kind":9,"content":"hi","tags":[]}]"#,
            r#"["REQ","s",{"kinds":[28936]}]"#,
            "not json",
        ] {
            assert!(!super::leave_frame(frame).unwrap(), "{frame}");
        }
        let policy = crate::relay_policy::RelayPolicy::parse(Some(
            r#"{"pinned":"relay.example","allowlist":["other.example"]}"#,
        ))
        .unwrap()
        .unwrap();
        assert!(policy
            .removable("wss://relay.example")
            .unwrap_err()
            .contains("pinned relay"));
        assert!(policy.removable("wss://other.example").is_ok());
    }

    use super::*;
    use crate::federated_identity::testing::{community, reply};

    fn relay(community: &super::super::testing::Community) -> String {
        format!("wss://{}", community.origin.authority())
    }

    /// The upgrade request carries exactly the issued assertion; the relay's
    /// refusal ends the attempt after it is captured.
    #[tokio::test]
    async fn upgrade_attaches_for_required_discovery() {
        let community = community(true).await;
        let server = community.serve(vec![reply("403 Forbidden", "{}")]);
        let result = upgrade(
            &community.fi,
            &community.host,
            &relay(&community),
            uuid::Uuid::new_v4().to_string(),
            CancellationToken::new(),
        )
        .await;
        assert_eq!(result.err().as_deref(), Some("relay-forbidden"));
        let heads = server.heads().await;
        assert!(
            heads[0].to_ascii_lowercase().contains("upgrade: websocket"),
            "{}",
            heads[0]
        );
        assert!(
            heads[0]
                .lines()
                .any(|line| line.eq_ignore_ascii_case("user-agent: Buzz")),
            "{}",
            heads[0]
        );
        community.assert_carried(&heads[0]);
    }

    /// Ordinary discovery leaves the socket public: no native upgrade, so no
    /// request that could carry an assertion.
    #[tokio::test]
    async fn upgrade_omits_for_ordinary_discovery() {
        let community = community(false).await;
        let server = community.serve(vec![reply("403 Forbidden", "{}")]);
        let result = upgrade(
            &community.fi,
            &community.host,
            &relay(&community),
            uuid::Uuid::new_v4().to_string(),
            CancellationToken::new(),
        )
        .await;
        assert!(matches!(result, Ok(None)));
        assert!(server.received().is_empty());
    }

    /// A signed-out client still upgrades to an advertising relay, plainly: a
    /// shadow relay admits it, and NIP-42 runs over the native socket.
    #[tokio::test]
    async fn upgrade_without_session_goes_plainly_to_an_advertising_relay() {
        let community = community(true).await;
        community.fi.sign_out_for_test();
        let server = community.serve_socket(|mut relay| async move {
            relay
                .send(Message::Text(r#"["AUTH","challenge"]"#.into()))
                .await
                .unwrap();
            let Some(Ok(Message::Text(auth))) = relay.next().await else {
                panic!("no AUTH")
            };
            assert_eq!(auth.as_str(), r#"["AUTH",{"id":"auth"}]"#);
            relay
                .send(Message::Text(r#"["OK","auth",true,""]"#.into()))
                .await
                .unwrap();
        });
        let (mut socket, assertion, unsigned, _) = upgrade(
            &community.fi,
            &community.host,
            &relay(&community),
            uuid::Uuid::new_v4().to_string(),
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(assertion.is_none());
        let Some(Ok(Message::Text(challenge))) = socket.next().await else {
            panic!("no challenge")
        };
        assert_eq!(challenge.as_str(), r#"["AUTH","challenge"]"#);
        socket
            .send(Message::Text(r#"["AUTH",{"id":"auth"}]"#.into()))
            .await
            .unwrap();
        let Some(Ok(Message::Text(ok))) = socket.next().await else {
            panic!("no OK")
        };
        assert_eq!(ok.as_str(), r#"["OK","auth",true,""]"#);
        // Admitted frames pass through; only the canonical refusal is one.
        assert_eq!(missing_evidence(unsigned, &ok), None);
        community.assert_uncarried(&server.await.unwrap());
    }

    /// That connection keeps its unsigned context, so the relay's later
    /// missing-evidence text becomes the sign-in reason, as its `401` does.
    #[tokio::test]
    async fn missing_evidence_text_after_upgrade_without_session_asks_for_sign_in() {
        let community = community(true).await;
        community.fi.sign_out_for_test();
        let _server = community.serve_socket(|mut relay| async move {
            relay
                .send(Message::Text(
                    r#"["NOTICE","auth-required: authentication required"]"#.into(),
                ))
                .await
                .unwrap();
            let _ = relay.next().await;
        });
        let (mut socket, _, unsigned, _) = upgrade(
            &community.fi,
            &community.host,
            &relay(&community),
            uuid::Uuid::new_v4().to_string(),
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .unwrap();
        let Some(Ok(Message::Text(frame))) = socket.next().await else {
            panic!("no refusal")
        };
        assert_eq!(
            missing_evidence(unsigned, &frame),
            Some("Federated sign-in is required")
        );
        for refusal in [
            r#"["CLOSED","sub","auth-required: authentication required"]"#,
            r#"["OK","auth",false,"auth-required: authentication required"]"#,
        ] {
            assert_eq!(missing_evidence(unsigned, refusal), unsigned);
        }
        // Other refusals keep their ordinary handling.
        for other in [
            r#"["NOTICE","restricted: evidence rejected"]"#,
            r#"["CLOSED","sub","auth-required: please authenticate"]"#,
            r#"["EVENT","sub",{"content":"auth-required: authentication required"}]"#,
            r#"["OK","auth",true,"auth-required: authentication required"]"#,
        ] {
            assert_eq!(missing_evidence(unsigned, other), None);
        }
    }

    /// A connection that sent a token keeps no unsigned context: the same text
    /// is not a sign-in refusal. (A relay that does not advertise NIP-FI is
    /// never upgraded natively; see `upgrade_omits_for_ordinary_discovery`.)
    #[tokio::test]
    async fn missing_evidence_text_after_signed_upgrade_is_not_a_sign_in_refusal() {
        let community = community(true).await;
        let server = community.serve_socket(|_| async {});
        let (_, assertion, unsigned, _) = upgrade(
            &community.fi,
            &community.host,
            &relay(&community),
            uuid::Uuid::new_v4().to_string(),
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(assertion.is_some());
        assert_eq!(unsigned, None);
        assert_eq!(
            missing_evidence(
                unsigned,
                r#"["NOTICE","auth-required: authentication required"]"#
            ),
            None
        );
        community.assert_carried(&server.await.unwrap());
    }

    /// An enforcing relay's missing-evidence 401 to that plain upgrade becomes
    /// the sign-in reason the app prompts for.
    #[tokio::test]
    async fn missing_evidence_refusal_without_session_asks_for_sign_in() {
        let community = community(true).await;
        community.fi.sign_out_for_test();
        let server = community.serve(vec![reply("401 Unauthorized", "authentication required\n")]);
        let result = upgrade(
            &community.fi,
            &community.host,
            &relay(&community),
            uuid::Uuid::new_v4().to_string(),
            CancellationToken::new(),
        )
        .await;
        assert_eq!(
            result.err().as_deref(),
            Some("Federated sign-in is required")
        );
        community.assert_uncarried(&server.heads().await[0]);
    }

    #[tokio::test]
    async fn text_batching_flushes_single_frames_immediately_and_preserves_burst_order() {
        struct PendingAfter<I>(I);
        impl<I: Iterator<Item = Result<Message, ()>> + Unpin> futures_util::Stream for PendingAfter<I> {
            type Item = Result<Message, ()>;
            fn poll_next(
                mut self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<Option<Self::Item>> {
                match self.0.next() {
                    Some(item) => std::task::Poll::Ready(Some(item)),
                    None => std::task::Poll::Pending,
                }
            }
        }

        let mut idle = PendingAfter(std::iter::empty::<Result<Message, ()>>());
        let started = std::time::Instant::now();
        let (event, pongs, stop) =
            collect_text_batch(&mut idle, r#"["EVENT","s",{"id":"1"}]"#.into(), None)
                .await
                .into_event();
        assert!(started.elapsed() < Duration::from_millis(50));
        assert!(pongs.is_empty());
        assert_eq!(stop, None);
        assert!(matches!(
            event,
            Some(SocketEvent::Text { data }) if data == r#"["EVENT","s",{"id":"1"}]"#
        ));

        let total = 100;
        let expected: Vec<String> = (0..total)
            .map(|i| format!(r#"["EVENT","s",{{"seq":{i}}}]"#))
            .collect();
        let mut stream = futures_util::stream::iter(
            expected
                .iter()
                .skip(1)
                .cloned()
                .map(|text| Ok::<Message, ()>(Message::Text(text.into()))),
        );
        let (first_batch, _, stop1) = collect_text_batch(&mut stream, expected[0].clone(), None)
            .await
            .into_event();
        assert_eq!(stop1, None);
        let first_frames = match first_batch {
            Some(SocketEvent::TextBatch { frames }) => frames,
            _ => panic!("expected TextBatch for first 64 frames"),
        };
        assert_eq!(first_frames.len(), MAX_TEXT_BATCH_FRAMES);

        let next_first = match stream.next().await {
            Some(Ok(Message::Text(text))) => text.to_string(),
            _ => panic!("expected frame 64"),
        };
        let (second_batch, _, stop2) = collect_text_batch(&mut stream, next_first, None)
            .await
            .into_event();
        assert_eq!(stop2, Some(BatchStop::Ended));
        let second_frames = match second_batch {
            Some(SocketEvent::TextBatch { frames }) => frames,
            _ => panic!("expected TextBatch for remaining 36 frames"),
        };
        assert_eq!(second_frames.len(), total - MAX_TEXT_BATCH_FRAMES);
        let mut combined = first_frames;
        combined.extend(second_frames);
        assert_eq!(combined, expected);

        let mut with_eose = futures_util::stream::iter([
            Ok::<Message, ()>(Message::Text(r#"["EVENT","s",{"seq":2}]"#.into())),
            Ok(Message::Text(r#"["EOSE","s"]"#.into())),
            Ok(Message::Text(r#"["EVENT","s",{"seq":3}]"#.into())),
        ]);
        let (eose_batch, _, stop) =
            collect_text_batch(&mut with_eose, r#"["EVENT","s",{"seq":1}]"#.into(), None)
                .await
                .into_event();
        assert_eq!(stop, None);
        assert!(matches!(
            eose_batch,
            Some(SocketEvent::TextBatch { frames }) if frames == vec![
                r#"["EVENT","s",{"seq":1}]"#,
                r#"["EVENT","s",{"seq":2}]"#,
                r#"["EOSE","s"]"#,
            ]
        ));
        let trailing = match with_eose.next().await {
            Some(Ok(Message::Text(text))) => text.to_string(),
            _ => panic!("expected trailing frame after EOSE"),
        };
        assert_eq!(trailing, r#"["EVENT","s",{"seq":3}]"#);

        let mut with_ping_close = futures_util::stream::iter([
            Ok::<Message, ()>(Message::Ping(bytes::Bytes::from_static(b"hi"))),
            Ok(Message::Text(r#"["EVENT","s",{"seq":2}]"#.into())),
            Ok(Message::Close(Some(
                tokio_tungstenite::tungstenite::protocol::CloseFrame {
                    code:
                        tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Normal,
                    reason: "bye".into(),
                },
            ))),
        ]);
        let (closed_batch, pongs, stop) = collect_text_batch(
            &mut with_ping_close,
            r#"["EVENT","s",{"seq":1}]"#.into(),
            None,
        )
        .await
        .into_event();
        assert_eq!(pongs, vec![bytes::Bytes::from_static(b"hi")]);
        assert_eq!(stop, Some(BatchStop::Closed(Some((1000, "bye".into())))));
        assert!(matches!(
            closed_batch,
            Some(SocketEvent::TextBatch { frames }) if frames == vec![
                r#"["EVENT","s",{"seq":1}]"#,
                r#"["EVENT","s",{"seq":2}]"#,
            ]
        ));

        let mut with_refusal = futures_util::stream::iter([Ok::<Message, ()>(Message::Text(
            r#"["NOTICE","auth-required: authentication required"]"#.into(),
        ))]);
        let (refused_batch, _, stop) = collect_text_batch(
            &mut with_refusal,
            r#"["EVENT","s",{"seq":1}]"#.into(),
            Some("Federated sign-in is required"),
        )
        .await
        .into_event();
        assert_eq!(
            stop,
            Some(BatchStop::Refused("Federated sign-in is required"))
        );
        assert!(matches!(
            refused_batch,
            Some(SocketEvent::Text { data }) if data == r#"["EVENT","s",{"seq":1}]"#
        ));
    }

    #[tokio::test]
    async fn text_batch_close_1008_and_refusal_survive_pong_send_failure() {
        struct FailingPongSocket {
            incoming: std::collections::VecDeque<Result<Message, ()>>,
            pong_attempts: usize,
        }

        impl futures_util::Stream for FailingPongSocket {
            type Item = Result<Message, ()>;
            fn poll_next(
                mut self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<Option<Self::Item>> {
                std::task::Poll::Ready(self.incoming.pop_front())
            }
        }

        impl futures_util::Sink<Message> for FailingPongSocket {
            type Error = ();
            fn poll_ready(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<Result<(), Self::Error>> {
                std::task::Poll::Ready(Ok(()))
            }
            fn start_send(mut self: std::pin::Pin<&mut Self>, item: Message) -> Result<(), ()> {
                if matches!(item, Message::Pong(_)) {
                    self.pong_attempts += 1;
                    return Err(());
                }
                Ok(())
            }
            fn poll_flush(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<Result<(), Self::Error>> {
                std::task::Poll::Ready(Ok(()))
            }
            fn poll_close(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<Result<(), Self::Error>> {
                std::task::Poll::Ready(Ok(()))
            }
        }

        let community = community(false).await;
        let (_tx, mut rx) = mpsc::channel(4);
        let mut close_socket = FailingPongSocket {
            incoming: std::collections::VecDeque::from([
                Ok(Message::Text(r#"["EVENT","s",{"seq":1}]"#.into())),
                Ok(Message::Ping(bytes::Bytes::from_static(b"hi"))),
                Ok(Message::Close(Some(
                    tokio_tungstenite::tungstenite::protocol::CloseFrame {
                        code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Policy,
                        reason: "assertion rejected".into(),
                    },
                ))),
            ]),
            pong_attempts: 0,
        };
        let mut emitted = Vec::new();
        let outcome = pump_socket(
            &mut close_socket,
            &mut rx,
            &community.fi,
            &community.host,
            None,
            None,
            |ev| {
                emitted.push(ev);
                true
            },
        )
        .await;
        assert_eq!(
            outcome.closing,
            Some((1008, "assertion rejected".to_string()))
        );
        assert_eq!(outcome.refused, None);
        assert_eq!(close_socket.pong_attempts, 0);
        assert_eq!(emitted.len(), 1);

        let (_tx2, mut rx2) = mpsc::channel(4);
        let mut refuse_socket = FailingPongSocket {
            incoming: std::collections::VecDeque::from([
                Ok(Message::Text(r#"["EVENT","s",{"seq":1}]"#.into())),
                Ok(Message::Ping(bytes::Bytes::from_static(b"hi"))),
                Ok(Message::Text(
                    r#"["NOTICE","auth-required: authentication required"]"#.into(),
                )),
            ]),
            pong_attempts: 0,
        };
        let mut emitted2 = Vec::new();
        let outcome2 = pump_socket(
            &mut refuse_socket,
            &mut rx2,
            &community.fi,
            &community.host,
            None,
            Some("Federated sign-in is required"),
            |ev| {
                emitted2.push(ev);
                true
            },
        )
        .await;
        assert_eq!(outcome2.refused, Some("Federated sign-in is required"));
        assert_eq!(outcome2.closing, None);
        assert_eq!(refuse_socket.pong_attempts, 0);
        assert_eq!(emitted2.len(), 1);
    }

    #[tokio::test]
    async fn text_batching_bounds_control_frames_and_flushes_promptly() {
        let mut items: Vec<Result<Message, ()>> = (0..100u8)
            .map(|i| Ok(Message::Ping(bytes::Bytes::from(vec![i]))))
            .collect();
        items.push(Ok(Message::Text(r#"["EVENT","s",{"seq":2}]"#.into())));
        let mut stream = futures_util::stream::iter(items);

        let (event, pongs, stop) =
            collect_text_batch(&mut stream, r#"["EVENT","s",{"seq":1}]"#.into(), None)
                .await
                .into_event();
        assert_eq!(stop, None);
        assert_eq!(pongs.len(), MAX_TEXT_BATCH_CONTROL_FRAMES);
        assert!(matches!(
            event,
            Some(SocketEvent::Text { data }) if data == r#"["EVENT","s",{"seq":1}]"#
        ));
        assert!(stream.next().await.is_some());

        let mut pong_items: Vec<Result<Message, ()>> = (0..100u8)
            .map(|i| Ok(Message::Pong(bytes::Bytes::from(vec![i]))))
            .collect();
        pong_items.push(Ok(Message::Text(r#"["EVENT","s",{"seq":3}]"#.into())));
        let mut pong_stream = futures_util::stream::iter(pong_items);
        let (pong_event, trailing_pongs, pong_stop) =
            collect_text_batch(&mut pong_stream, r#"["EVENT","s",{"seq":1}]"#.into(), None)
                .await
                .into_event();
        assert_eq!(pong_stop, None);
        assert!(trailing_pongs.is_empty());
        assert!(matches!(
            pong_event,
            Some(SocketEvent::Text { data }) if data == r#"["EVENT","s",{"seq":1}]"#
        ));
        assert!(pong_stream.next().await.is_some());
    }

    #[tokio::test]
    async fn loopback_tls_socket_delivers_event_burst_eose_and_mid_burst_close_in_order() {
        let community = community(true).await;
        community.fi.sign_out_for_test();
        let expected_events: Vec<String> = (0..75)
            .map(|i| format!(r#"["EVENT","sub",{{"seq":{i}}}]"#))
            .collect();
        let eose = r#"["EOSE","sub"]"#.to_string();
        let tail_events: Vec<String> = (75..80)
            .map(|i| format!(r#"["EVENT","sub",{{"seq":{i}}}]"#))
            .collect();

        let server_events = expected_events.clone();
        let server_eose = eose.clone();
        let server_tail = tail_events.clone();
        let server = community.serve_socket(move |mut relay| async move {
            for frame in server_events {
                relay.send(Message::Text(frame.into())).await.unwrap();
            }
            relay.send(Message::Text(server_eose.into())).await.unwrap();
            for frame in server_tail {
                relay.send(Message::Text(frame.into())).await.unwrap();
            }
            relay
                .send(Message::Close(Some(
                    tokio_tungstenite::tungstenite::protocol::CloseFrame {
                        code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Normal,
                        reason: "burst complete".into(),
                    },
                )))
                .await
                .unwrap();
        });

        let (mut socket, _, unsigned, _) = upgrade(
            &community.fi,
            &community.host,
            &relay(&community),
            uuid::Uuid::new_v4().to_string(),
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .unwrap();

        let (_tx, mut rx) = mpsc::channel(4);
        let mut emitted = Vec::new();
        let outcome = pump_socket(
            &mut socket,
            &mut rx,
            &community.fi,
            &community.host,
            None,
            unsigned,
            |ev| {
                emitted.push(ev);
                true
            },
        )
        .await;
        server.await.unwrap();

        assert_eq!(outcome.refused, None);
        assert_eq!(outcome.closing, Some((1000, "burst complete".to_string())));

        let mut delivered = Vec::new();
        let mut saw_batch = false;
        for event in emitted {
            match event {
                SocketEvent::Text { data } => delivered.push(data),
                SocketEvent::TextBatch { frames } => {
                    assert!(frames.len() <= MAX_TEXT_BATCH_FRAMES);
                    saw_batch = true;
                    delivered.extend(frames);
                }
                _ => panic!("unexpected socket event"),
            }
        }
        let mut expected = expected_events;
        expected.push(eose);
        expected.extend(tail_events);
        assert_eq!(delivered, expected);
        assert!(
            saw_batch,
            "expected >64 EVENT burst over loopback TLS to coalesce into at least one TextBatch"
        );
    }
}
