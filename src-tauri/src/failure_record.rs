//! A small persistent record of failed, slow and stalled relay work, so a
//! standstill that a restart clears still leaves evidence. Entries hold only
//! a path kind, an outcome class, a status, the request class, the relay's
//! short error code, durations and queue counts: never content, URLs, keys,
//! tokens or error text.
//!
//! Recording is an in-memory push. One thread writes this process's entries
//! to `relay-failures.jsonl` in the bundle's data directory every few seconds
//! when they changed, and also notes work in flight for too long, so a request
//! that never returns is recorded too. A page end and an exit write at once.
//! Every running copy that shares the data directory (parallel development
//! launches do) merges its own entries into the file under a lock, keeping
//! the others' entries.

use serde::{Deserialize, Serialize};
use std::cell::Cell;
use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::path::{Path as FilePath, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Entries kept, oldest dropped first: about 60 KiB on disk.
const CAPACITY: usize = 400;
const FLUSH_EVERY: Duration = Duration::from_secs(5);
/// Work that succeeds after this long is recorded as slow.
const SLOW: Duration = Duration::from_secs(10);
/// Work still in flight after this long is recorded as stalled...
const STALLED: Duration = Duration::from_secs(30);
/// ...at most this often.
const STALL_EVERY: Duration = Duration::from_secs(60);
/// Like entries this close together, among the newest few, are counted in one
/// entry, so a standstill of many hours still fits with its start.
const MERGE_WINDOW_MS: u64 = 10 * 60 * 1000;
const MERGE_DEPTH: usize = 16;
pub(crate) const FILE_NAME: &str = "relay-failures.jsonl";
/// Taken alone around each read, merge and replace of the record.
const LOCK_NAME: &str = "relay-failures.jsonl.lock";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Kind {
    /// The app started; separates runs in the file.
    App,
    /// The main window's page: each load, and the end of its web process.
    Page,
    WindowSend,
    WindowRead,
    /// The window's request lane, shared by its sends and reads.
    WindowLane,
    AgentRelay,
    /// Federated sign-in evidence for the window or an agent.
    Auth,
    Connection,
    /// A process the page starts, such as an agent's harness. `active` holds
    /// the processes the host tracks, `queued` those from an earlier page.
    HostProcess,
    /// The window's saved outbox of messages to send.
    Outbox,
    /// The window replaced its live socket; `outcome` is why, `status` a close code.
    LiveReconnect,
    /// The window's timers skipped long enough to look like a machine wake:
    /// `ms` is the gap, `outcome` the page's visibility.
    Wake,
    /// A live subscription's replay reached its end: `ms` is the window it
    /// asked for, `events` what arrived.
    LiveReplay,
}

/// The browser's name for a storage error: a fixed class, never its message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum ErrorClass {
    AbortError,
    DataError,
    InvalidStateError,
    NotAllowedError,
    NotFoundError,
    QuotaExceededError,
    SecurityError,
    TimeoutError,
    TransactionInactiveError,
    UnknownError,
    VersionError,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Outcome {
    Started,
    Slow,
    Stalled,
    /// Any other non-success HTTP status, in `status`.
    Http,
    RateLimited,
    /// The relay's plain-text 503 while its authorization is unavailable.
    AuthorizationUnavailable,
    Network,
    Timeout,
    SignedOut,
    /// Sign-in evidence could not be issued, checked or kept.
    Auth,
    /// The relay refused this account's sign-in or access.
    Refused,
    /// The relay answered a publish with a receipt that did not accept it.
    Rejected,
    /// The window's request lane is paused after a quota reply.
    Paused,
    /// The window's request lane is full.
    Capacity,
    /// The window gave up on the request.
    Deadline,
    Invalid,
    Closed,
    /// WebKit's web content process ended; the page reloads.
    Terminated,
    /// Browser storage could not be opened, read or written; see `error`.
    Storage,
    /// A live socket did not answer the probe a wake sent.
    WakeCheck,
    /// The window's live event queue was full.
    Backlog,
    Visible,
    Hidden,
    /// A replay ended below its event limit (`Capacity`: it reached it).
    Replayed,
    Other,
}

/// What a window request asked the relay for, from its path and the keys of
/// its filters: never their values.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Request {
    Query,
    /// A filter with a `search` term.
    Search,
    /// An incremental artifact sync page or current-rows read.
    ArtifactSync,
    /// Another artifact view: current heads, history or a head.
    Artifact,
    Invite,
    /// The relay's information document or join policy.
    Info,
    Other,
}

/// The part of a `/query` body that the relay's NIP-01 filter parse refuses,
/// by name only, so an `invalid_filters` refusal names its caller's mistake.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Field {
    /// The body is not a list of filters.
    Body,
    /// A filter is not an object.
    Filter,
    Ids,
    Authors,
    Kinds,
    /// A `#x` tag query, or a `#` key with a single non-letter.
    Tag,
    Since,
    Until,
    Limit,
}

/// The window's scheduling class for a read or lane request.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Priority {
    Foreground,
    Background,
    Artifact,
}

/// Which token a refused artifact sync read sent: a saved checkpoint, or a
/// cursor within one pass. A refused cursor means the relay's state moved
/// while that pass ran.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum SyncToken {
    Checkpoint,
    Cursor,
}

/// Longest error code kept; longer ones are not codes.
const CODE_BYTES: usize = 32;

/// The relay's short error code for a refused request, such as
/// `incremental_reset` or the NIP-01 prefix `invalid`: lowercase ASCII
/// letters, `_` and `-` only, so no identifier, number or text fits.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Code {
    bytes: [u8; CODE_BYTES],
    len: u8,
}
impl Code {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let valid = (1..=CODE_BYTES).contains(&text.len())
            && text.as_bytes()[0].is_ascii_lowercase()
            && text
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'_' || byte == b'-');
        valid.then(|| {
            let mut bytes = [0; CODE_BYTES];
            bytes[..text.len()].copy_from_slice(text.as_bytes());
            Self {
                bytes,
                len: u8::try_from(text.len()).unwrap_or(0),
            }
        })
    }
    fn as_str(&self) -> &str {
        std::str::from_utf8(&self.bytes[..usize::from(self.len)]).unwrap_or_default()
    }
}
impl std::fmt::Debug for Code {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}
impl Serialize for Code {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}
impl<'de> Deserialize<'de> for Code {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Self::parse(&text).ok_or_else(|| serde::de::Error::custom("invalid error code"))
    }
}

/// Longest collection name kept.
const LABEL_BYTES: usize = 64;

/// The name of the artifact collection whose sync made a request, as a
/// plugin defines it: lowercase ASCII letters, digits, `.`, `_` and `-`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Label {
    bytes: [u8; LABEL_BYTES],
    len: u8,
}
impl Label {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let valid = (1..=LABEL_BYTES).contains(&text.len())
            && text.as_bytes()[0].is_ascii_lowercase()
            && text.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"._-".contains(&byte)
            });
        valid.then(|| {
            let mut bytes = [0; LABEL_BYTES];
            bytes[..text.len()].copy_from_slice(text.as_bytes());
            Self {
                bytes,
                len: u8::try_from(text.len()).unwrap_or(0),
            }
        })
    }
    fn as_str(&self) -> &str {
        std::str::from_utf8(&self.bytes[..usize::from(self.len)]).unwrap_or_default()
    }
}
impl std::fmt::Debug for Label {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}
impl Serialize for Label {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}
impl<'de> Deserialize<'de> for Label {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Self::parse(&text).ok_or_else(|| serde::de::Error::custom("invalid collection name"))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Entry {
    /// Unix time in milliseconds.
    pub(crate) at: u64,
    /// When the last like entry counted in this one happened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last: Option<u64>,
    /// How many like entries this one counts, when more than one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) count: Option<u32>,
    #[serde(default)]
    pub(crate) pid: u32,
    pub(crate) kind: Kind,
    pub(crate) outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) status: Option<u16>,
    /// What a window request asked for; see [`Request`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) request: Option<Request>,
    /// The relay's error code for a refused request; see [`Code`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) code: Option<Code>,
    /// For an `invalid_filters` refusal, the field the relay could not parse.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) field: Option<Field>,
    /// For an `invalid_filters` refusal, the first kind of the refused
    /// filter, which tells its caller apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) filter_kind: Option<u16>,
    /// For a send the relay refused, the kind of the event it sent, which
    /// tells its sender apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) event_kind: Option<u16>,
    /// For a refused artifact sync read, the collection whose sync sent it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) collection: Option<Label>,
    /// For a refused artifact sync read, the age in seconds of the checkpoint
    /// it sent, by the relay's capture time; merged entries keep the oldest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) checkpoint_age_s: Option<u64>,
    /// For an `incremental_reset` refusal, the relay's short reason, such as
    /// `policy_changed`; see [`Code`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<Code>,
    /// For a refused artifact sync read, the token it sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) token: Option<SyncToken>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) priority: Option<Priority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) ms: Option<u64>,
    /// How long a window request waited for a slot before it was sent; merged
    /// entries keep the longest, and the sum in `wait_sum_ms`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) wait_ms: Option<u64>,
    /// How long a sent window request was in flight; merged as `wait_ms`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) run_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) wait_sum_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) run_sum_ms: Option<u64>,
    /// Requests the window's lane runs, or host work in flight.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) active: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) queued: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) paused_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<ErrorClass>,
    /// Events received; merged entries add theirs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) events: Option<u32>,
}

impl Entry {
    pub(crate) fn new(kind: Kind, outcome: Outcome) -> Self {
        Self {
            at: unix_ms(),
            last: None,
            count: None,
            pid: std::process::id(),
            kind,
            outcome,
            status: None,
            request: None,
            code: None,
            field: None,
            filter_kind: None,
            event_kind: None,
            collection: None,
            checkpoint_age_s: None,
            reason: None,
            token: None,
            priority: None,
            ms: None,
            wait_ms: None,
            run_ms: None,
            wait_sum_ms: None,
            run_sum_ms: None,
            active: None,
            queued: None,
            paused_ms: None,
            error: None,
            events: None,
        }
    }
    pub(crate) fn status(self, status: u16) -> Self {
        Self {
            status: Some(status),
            ..self
        }
    }
    fn merges(&self, other: &Entry) -> bool {
        // Each run and each page is its own entry: they are rare, and their
        // times bound the failures between them.
        !matches!(self.kind, Kind::App | Kind::Page)
            && (
                self.pid,
                self.kind,
                self.outcome,
                self.status,
                self.request,
                self.code,
                self.field,
                self.filter_kind,
                self.event_kind,
                self.collection,
                self.priority,
                self.error,
            ) == (
                other.pid,
                other.kind,
                other.outcome,
                other.status,
                other.request,
                other.code,
                other.field,
                other.filter_kind,
                other.event_kind,
                other.collection,
                other.priority,
                other.error,
            )
            && (self.reason, self.token) == (other.reason, other.token)
            && other.at.saturating_sub(self.at) < MERGE_WINDOW_MS
    }
    fn ms(self, elapsed: Duration) -> Self {
        Self {
            ms: Some(u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)),
            ..self
        }
    }
}

fn sum(total: Option<u64>, more: Option<u64>) -> Option<u64> {
    match (total, more) {
        (Some(total), Some(more)) => Some(total.saturating_add(more)),
        (total, more) => total.or(more),
    }
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

/// The outcome class of a relay reply; `None` for success and for a read the
/// window cancelled. The relay clients never follow a redirect, so a 3xx is
/// where the request ended: a failure.
pub(crate) fn reply(status: u16, body: &str) -> Option<Outcome> {
    match status {
        100..=299 | 499 => None,
        429 => Some(Outcome::RateLimited),
        503 if body == "authorization unavailable\n" => Some(Outcome::AuthorizationUnavailable),
        401 if body == "authentication required\n" => Some(Outcome::Refused),
        403 if matches!(body, "evidence rejected\n" | "authorization denied\n") => {
            Some(Outcome::Refused)
        }
        _ => Some(Outcome::Http),
    }
}

/// The outcome class of a publish receipt the relay answered with a success
/// status: `None` when it accepted the event `id`.
pub(crate) fn receipt(body: &[u8], id: Option<&str>) -> Option<Outcome> {
    #[derive(Deserialize)]
    struct Receipt {
        accepted: bool,
        event_id: Option<String>,
        message: Option<String>,
    }
    let Ok(receipt) = serde_json::from_slice::<Receipt>(body) else {
        return Some(Outcome::Invalid);
    };
    if id.is_none() || receipt.event_id.as_deref() != id {
        Some(Outcome::Invalid)
    } else if receipt.accepted {
        None
    } else if receipt
        .message
        .is_some_and(|message| message.starts_with("rate-limited:"))
    {
        Some(Outcome::RateLimited)
    } else {
        Some(Outcome::Rejected)
    }
}

/// The `id` of an event sent as a publish body.
pub(crate) fn sent_id(body: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Sent {
        id: String,
    }
    serde_json::from_str::<Sent>(body).ok().map(|sent| sent.id)
}

/// Whether `status` is an answer a caller expects from an optional endpoint
/// at `path`: a relay without profile search or a join policy says so.
pub(crate) fn expected(path: &str, status: u16) -> bool {
    matches!(
        (path, status),
        ("/profiles/search", 404 | 405) | ("/api/join-policy", 404)
    )
}

tokio::task_local! {
    static NOTED: Cell<Option<(Outcome, Option<u16>)>>;
}

/// Runs `work`, returning with its output the class a step inside it noted
/// for a failure whose returned message no longer tells it.
pub(crate) async fn noting<F: Future>(work: F) -> (F::Output, Option<(Outcome, Option<u16>)>) {
    NOTED
        .scope(Cell::new(None), async {
            let output = work.await;
            (output, NOTED.with(Cell::get))
        })
        .await
}

/// Notes the class of a failure for the enclosing [`noting`], if any.
pub(crate) fn note(outcome: Outcome, status: Option<u16>) {
    let _ = NOTED.try_with(|noted| noted.set(Some((outcome, status))));
}

/// Notes a transport error as a timeout or a network failure.
pub(crate) fn note_transport(error: &reqwest::Error) {
    note(transport(error), None);
}

/// A transport error as a timeout or a network failure.
pub(crate) fn transport(error: &reqwest::Error) -> Outcome {
    if error.is_timeout() {
        Outcome::Timeout
    } else {
        Outcome::Network
    }
}

/// Longest reply body read for its code; the relay's refusals are short.
const CODE_BODY_BYTES: usize = 4096;

/// The relay's fixed reasons for refusing a read that carry no code, by their
/// fixed start, each with the code kept for it. Only the start is compared,
/// so any detail after it is never read.
const READ_REASONS: &[(&str, &str)] = &[
    ("invalid filters", "invalid_filters"),
    ("invalid JSON body", "invalid_json"),
    ("too many explicit channels", "too_many_channels"),
    ("thread_window cannot mix", "thread_window_mixed"),
    ("at most four thread windows", "too_many_thread_windows"),
    ("mixed search and non-search", "mixed_search"),
    ("search_from ", "invalid_search_from"),
    ("consistency must be", "invalid_consistency"),
    ("before_id ", "invalid_before_id"),
    // As the prefix of its `top_level: ...` reasons.
    ("top_level", "top_level"),
    ("count filter requires", "count_too_broad"),
    ("artifact queries require", "invalid_artifact_query"),
    ("membership", "invalid_membership_query"),
    (
        "read_state_snapshot requires",
        "invalid_read_state_snapshot",
    ),
    ("resolve_thread_roots", "invalid_thread_roots"),
];

/// The relay's error code in a refusal body: a JSON `code`, else the prefix
/// of a JSON `error` or of a plain-text body before its first `:`, as NIP-01
/// prefixes its reasons, else the code of a known reason (`READ_REASONS`).
pub(crate) fn code(body: &str) -> Option<Code> {
    if body.len() > CODE_BODY_BYTES {
        return None;
    }
    let prefix = |text: &str| text.split_once(':').and_then(|(head, _)| Code::parse(head));
    match serde_json::from_str::<serde_json::Value>(body) {
        Ok(serde_json::Value::Object(fields)) => fields
            .get("code")
            .and_then(serde_json::Value::as_str)
            .and_then(Code::parse)
            .or_else(|| {
                let error = fields.get("error")?.as_str()?;
                prefix(error).or_else(|| Code::parse(error)).or_else(|| {
                    READ_REASONS
                        .iter()
                        .find(|(start, _)| error.starts_with(start))
                        .and_then(|(_, code)| Code::parse(code))
                })
            }),
        Ok(_) => None,
        Err(_) => prefix(body),
    }
}

/// What a window request to `path` with `body` asks for. Only the keys of its
/// filters and the artifact view are read.
pub(crate) fn request(path: &str, body: Option<&str>) -> Request {
    match path {
        "/query" => {
            let filters: Vec<serde_json::Map<String, serde_json::Value>> = body
                .and_then(|body| serde_json::from_str(body).ok())
                .unwrap_or_default();
            let view = |filter: &serde_json::Map<String, serde_json::Value>| {
                filter.get("artifact").map(|view| view == "incremental")
            };
            if filters.iter().any(|filter| view(filter) == Some(true)) {
                Request::ArtifactSync
            } else if filters.iter().any(|filter| view(filter).is_some()) {
                Request::Artifact
            } else if filters.iter().any(|filter| filter.contains_key("search")) {
                Request::Search
            } else {
                Request::Query
            }
        }
        "/profiles/search" | "/gifs/search" => Request::Search,
        "/" | "/api/join-policy" => Request::Info,
        _ if path == "/api/invites" || path.starts_with("/api/invites/") => Request::Invite,
        _ => Request::Other,
    }
}

/// The kind of the event a send's `body` carries; the event is not kept.
pub(crate) fn sent_kind(body: &str) -> Option<u16> {
    #[derive(Deserialize)]
    struct Sent {
        kind: u16,
    }
    serde_json::from_str::<Sent>(body)
        .ok()
        .map(|sent| sent.kind)
}

/// For a `/query` the relay refused as `invalid_filters`, the first field of
/// `body` that its NIP-01 filter parse refuses, with the first kind of that
/// filter; `None` for any other refusal or when every filter parses. Mirrors
/// that parse: an id or author must be 64 hex digits (or bech32), a tag query
/// a list of strings, and kinds, `since`, `until` and `limit` unsigned
/// integers. Values are checked, never kept.
pub(crate) fn refused_filter(code: Option<Code>, body: &str) -> Option<(Field, Option<u16>)> {
    use serde_json::Value;
    if code.map(|code| code.as_str() == "invalid_filters") != Some(true) {
        return None;
    }
    let Ok(Value::Array(filters)) = serde_json::from_str::<Value>(body) else {
        return Some((Field::Body, None));
    };
    let key = |text: &str, bech32: &[&str]| {
        (text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_hexdigit()))
            || bech32.iter().any(|prefix| text.starts_with(prefix))
    };
    let keys = |value: &Value, bech32: &[&str]| match value {
        Value::Null => true,
        Value::Array(items) => items
            .iter()
            .all(|item| item.as_str().is_some_and(|text| key(text, bech32))),
        _ => false,
    };
    let unsigned = |value: &Value| value.is_null() || value.is_u64();
    filters.iter().find_map(|filter| {
        let Value::Object(fields) = filter else {
            return Some((Field::Filter, None));
        };
        let kinds = fields.get("kinds");
        let kind = kinds
            .and_then(|kinds| kinds.get(0)?.as_u64())
            .and_then(|kind| u16::try_from(kind).ok());
        let field = fields
            .iter()
            .find_map(|(name, value)| match name.as_str() {
                "ids" => (!keys(value, &["note1", "nostr:"])).then_some(Field::Ids),
                "authors" => (!keys(value, &["npub1", "nostr:"])).then_some(Field::Authors),
                "kinds" => (!match value {
                    Value::Null => true,
                    Value::Array(items) => items.iter().all(Value::is_u64),
                    _ => false,
                })
                .then_some(Field::Kinds),
                "since" => (!unsigned(value)).then_some(Field::Since),
                "until" => (!unsigned(value)).then_some(Field::Until),
                "limit" => (!unsigned(value)).then_some(Field::Limit),
                tag => {
                    let mut chars = tag.chars();
                    let single = matches!(
                        (chars.next(), chars.next(), chars.next()),
                        (Some('#'), Some(_), None)
                    );
                    let letter = tag
                        .chars()
                        .nth(1)
                        .is_some_and(|ch| ch.is_ascii_alphabetic());
                    let strings = value
                        .as_array()
                        .is_some_and(|items| items.iter().all(Value::is_string));
                    (single && !(letter && strings)).then_some(Field::Tag)
                }
            })?;
        Some((field, kind))
    })
}

/// For an artifact sync read the relay refused as `incremental_reset` or
/// `incremental_unavailable`, the collection that sent it and the age in
/// seconds of the checkpoint or cursor in `body`, by the capture time the
/// relay wrote into that token at `now_s` Unix seconds. The token's signature
/// is not checked and no other part of it is kept.
pub(crate) fn refused_sync(
    code: Option<Code>,
    label: Option<&str>,
    body: &str,
    now_s: i64,
) -> (Option<Label>, Option<u64>) {
    use base64::Engine;
    use serde_json::Value;
    let incremental = code.is_some_and(|code| {
        matches!(
            code.as_str(),
            "incremental_reset" | "incremental_unavailable"
        )
    });
    if !incremental {
        return (None, None);
    }
    let age = || {
        let filters = serde_json::from_str::<Vec<Value>>(body).ok()?;
        let filter = filters.first()?;
        let token = filter.get("cursor").or_else(|| filter.get("checkpoint"))?;
        let (data, _) = token.as_str()?.split_once('.')?;
        let data = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(data)
            .ok()?;
        let at = serde_json::from_slice::<Value>(&data).ok()?;
        let at = chrono::DateTime::parse_from_rfc3339(at.get("at")?.as_str()?).ok()?;
        u64::try_from(now_s.saturating_sub(at.timestamp()).max(0)).ok()
    };
    (label.and_then(Label::parse), age())
}

/// The JSON `reason` of an `incremental_reset` refusal body.
pub(crate) fn reset_reason(code: Option<Code>, body: &str) -> Option<Code> {
    if body.len() > CODE_BODY_BYTES
        || !code.is_some_and(|code| code.as_str() == "incremental_reset")
    {
        return None;
    }
    serde_json::from_str::<serde_json::Value>(body)
        .ok()?
        .get("reason")?
        .as_str()
        .and_then(Code::parse)
}

/// The kind of token in a refused artifact sync read's `query` body.
pub(crate) fn refused_token(code: Option<Code>, body: &str) -> Option<SyncToken> {
    code.filter(|code| {
        matches!(
            code.as_str(),
            "incremental_reset" | "incremental_unavailable"
        )
    })?;
    let filters = serde_json::from_str::<Vec<serde_json::Value>>(body).ok()?;
    let filter = filters.first()?;
    if filter.get("cursor").is_some() {
        Some(SyncToken::Cursor)
    } else if filter.get("checkpoint").is_some() {
        Some(SyncToken::Checkpoint)
    } else {
        None
    }
}

/// The class of a host error message. Only the class is recorded.
pub(crate) fn error(message: &str) -> Outcome {
    let lower = message.to_ascii_lowercase();
    if message == crate::federated_identity::assertion::SIGNED_OUT {
        Outcome::SignedOut
    } else if lower.contains("timed out") || lower.contains("timeout") {
        Outcome::Timeout
    } else if lower.contains("could not be confirmed")
        || lower.contains("unconfirmed")
        || lower.contains("interrupted")
        || lower.contains("read failed")
        || lower.contains("request failed")
    {
        Outcome::Network
    } else if lower.contains("sign-in")
        || lower.contains("sign in")
        || lower.contains("federated")
        || lower.contains("assertion")
        || lower.contains("organization")
        || lower.contains("authorization")
    {
        Outcome::Auth
    } else if lower.contains("refused") {
        Outcome::Refused
    } else if lower.starts_with("invalid") || lower.contains("unsupported") {
        Outcome::Invalid
    } else {
        Outcome::Other
    }
}

#[derive(Default)]
struct State {
    ring: VecDeque<Entry>,
    dirty: bool,
    next: u64,
    /// Work in flight by start order, so the first is the oldest.
    in_flight: BTreeMap<u64, (Kind, Instant)>,
    last_stall: Option<Instant>,
}

pub(crate) struct Log {
    state: Mutex<State>,
    /// This process: the entries it recorded carry its pid and start no
    /// earlier than `since`, so a former process with the same pid is not it.
    pid: u32,
    since: u64,
    /// Set when the writer starts.
    file: OnceLock<PathBuf>,
    /// The writer thread and a write on exit take and write their snapshots
    /// in turn, so an older snapshot never replaces a newer one.
    writing: Mutex<()>,
}

impl Default for Log {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            pid: std::process::id(),
            since: unix_ms(),
            file: OnceLock::new(),
            writing: Mutex::default(),
        }
    }
}

impl Log {
    /// A log for another process `pid`, as a second copy of Buzz has.
    #[cfg(test)]
    fn of(pid: u32) -> Self {
        Self {
            pid,
            ..Self::default()
        }
    }
    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    pub(crate) fn record(&self, mut entry: Entry) {
        if entry.pid == self.pid {
            // A window's clock, or a clock step, can date an entry before this
            // process started; the merge would then take it for a former one's.
            entry.at = entry.at.max(self.since);
        }
        let mut state = self.state();
        state.dirty = true;
        // Sums are the host's own: they start at the entry's durations.
        entry.wait_sum_ms = entry.wait_ms;
        entry.run_sum_ms = entry.run_ms;
        if let Some(like) = state
            .ring
            .iter_mut()
            .rev()
            .take(MERGE_DEPTH)
            .find(|like| like.merges(&entry))
        {
            like.last = Some(entry.at);
            like.count = Some(like.count.unwrap_or(1).saturating_add(1));
            like.ms = like.ms.max(entry.ms);
            like.checkpoint_age_s = like.checkpoint_age_s.max(entry.checkpoint_age_s);
            like.wait_ms = like.wait_ms.max(entry.wait_ms);
            like.run_ms = like.run_ms.max(entry.run_ms);
            like.wait_sum_ms = sum(like.wait_sum_ms, entry.wait_ms);
            like.run_sum_ms = sum(like.run_sum_ms, entry.run_ms);
            like.active = entry.active.or(like.active);
            like.queued = entry.queued.or(like.queued);
            like.paused_ms = entry.paused_ms.or(like.paused_ms);
            like.events = match (like.events, entry.events) {
                (Some(a), Some(b)) => Some(a.saturating_add(b)),
                (a, b) => a.or(b),
            };
            return;
        }
        if state.ring.len() >= CAPACITY {
            state.ring.pop_front();
        }
        state.ring.push_back(entry);
    }
    fn begin(&'static self, kind: Kind) -> Pending {
        let started = Instant::now();
        let mut state = self.state();
        let id = state.next;
        state.next += 1;
        state.in_flight.insert(id, (kind, started));
        Pending {
            log: self,
            id,
            kind,
            started,
        }
    }
    /// Records a page event with the host work still in flight: work a
    /// crashed page started can outlive it.
    fn page(&self, outcome: Outcome) {
        let active = u32::try_from(self.state().in_flight.len()).unwrap_or(u32::MAX);
        self.record(Entry {
            active: Some(active),
            ..Entry::new(Kind::Page, outcome)
        });
        // Buzz can quit or be stopped soon after a page end, before the
        // writer's next pass.
        if outcome == Outcome::Terminated {
            self.save();
        }
    }
    /// Records the oldest work in flight once it is stalled.
    fn check(&self, now: Instant) {
        let mut state = self.state();
        let Some(&(kind, started)) = state.in_flight.values().next() else {
            return;
        };
        let age = now.saturating_duration_since(started);
        if age < STALLED
            || state
                .last_stall
                .is_some_and(|last| now.saturating_duration_since(last) < STALL_EVERY)
        {
            return;
        }
        state.last_stall = Some(now);
        let active = u32::try_from(state.in_flight.len()).unwrap_or(u32::MAX);
        drop(state);
        self.record(Entry {
            active: Some(active),
            ..Entry::new(kind, Outcome::Stalled).ms(age)
        });
    }
    /// This process's entries when they changed since the last call.
    fn own(&self) -> Option<Vec<Entry>> {
        let mut state = self.state();
        if !std::mem::take(&mut state.dirty) {
            return None;
        }
        Some(state.ring.iter().copied().collect())
    }
    /// This process's entries as JSON lines when they changed.
    #[cfg(test)]
    fn changes(&self) -> Option<String> {
        self.own().map(|entries| lines(&entries))
    }
    fn owns(&self, entry: &Entry) -> bool {
        entry.pid == self.pid && entry.at >= self.since
    }
    /// Writes the changes to the started writer's file, if it started.
    fn save(&self) {
        if let Some(file) = self.file.get() {
            self.flush(file);
        }
    }
    fn flush(&self, file: &FilePath) {
        let _writing = self
            .writing
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(own) = self.own() else { return };
        if self.merge(file, &own).is_err() {
            self.state().dirty = true;
        }
    }
    /// Replaces this process's entries in `file` with `own`, keeping every
    /// other process's, newest `CAPACITY` in time order.
    #[allow(clippy::incompatible_msrv)] // `File` locking; see `sign_out::Instance`.
    fn merge(&self, file: &FilePath, own: &[Entry]) -> std::io::Result<()> {
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Closing the file lets go of the lock, however the merge ends.
        let lock = private(std::fs::OpenOptions::new().write(true).create(true))
            .open(file.with_file_name(LOCK_NAME))?;
        lock.lock()?;
        let saved = match std::fs::read_to_string(file) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(error) => return Err(error),
        };
        let mut entries: Vec<Entry> = saved
            .lines()
            .filter_map(|line| serde_json::from_str::<Entry>(line).ok())
            .filter(|entry| !self.owns(entry))
            .chain(own.iter().copied())
            .collect();
        entries.sort_by_key(|entry| entry.at);
        let newest = entries.len().saturating_sub(CAPACITY);
        write(file, &lines(&entries[newest..]))
    }
}

fn lines(entries: &[Entry]) -> String {
    let mut lines = String::with_capacity(entries.len() * 128);
    for entry in entries {
        if let Ok(line) = serde_json::to_string(entry) {
            lines.push_str(&line);
            lines.push('\n');
        }
    }
    lines
}

/// `options` creating a file only this account can read.
fn private(options: &mut std::fs::OpenOptions) -> &mut std::fs::OpenOptions {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

fn write(file: &FilePath, lines: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    // A name of its own, so a copy writing without the lock never shares it.
    let temporary = file.with_extension(format!("jsonl.{}.tmp", std::process::id()));
    private(
        std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true),
    )
    .open(&temporary)?
    .write_all(lines.as_bytes())?;
    std::fs::rename(temporary, file)
}

/// Work in flight; dropping it ends that, finished or not.
pub(crate) struct Pending {
    log: &'static Log,
    id: u64,
    kind: Kind,
    started: Instant,
}
impl Pending {
    /// Records a failure, or success that was slow.
    pub(crate) fn finish(self, failure: Option<Entry>) {
        let elapsed = self.started.elapsed();
        match failure {
            Some(entry) => self.log.record(entry.ms(elapsed)),
            None if elapsed >= SLOW => self
                .log
                .record(Entry::new(self.kind, Outcome::Slow).ms(elapsed)),
            None => {}
        }
    }
    /// As [`Self::finish`], for a host result whose error is a message.
    pub(crate) fn finish_result<T>(self, result: &Result<T, String>) {
        let failure = result
            .as_ref()
            .err()
            .map(|message| Entry::new(self.kind, error(message)));
        self.finish(failure);
    }
}
impl Drop for Pending {
    fn drop(&mut self) {
        self.log.state().in_flight.remove(&self.id);
    }
}

fn log() -> &'static Log {
    static LOG: OnceLock<Log> = OnceLock::new();
    LOG.get_or_init(Log::default)
}

/// The app-wide ring, for tests of the paths that record into it.
#[cfg(test)]
pub(crate) fn recorded() -> Vec<Entry> {
    log().state().ring.iter().copied().collect()
}

pub(crate) fn record(entry: Entry) {
    log().record(entry);
}

pub(crate) fn begin(kind: Kind) -> Pending {
    log().begin(kind)
}

/// The main page started to load, or its web content process ended.
pub(crate) fn page(outcome: Outcome) {
    log().page(outcome);
}

/// Writes what the writer has not written yet, so an exit keeps it.
pub(crate) fn save() {
    log().save();
}

/// Starts the writer, which merges this process's entries into the record in
/// `directory`. Before this runs, entries are kept in memory only.
pub(crate) fn start(directory: PathBuf) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    let log = log();
    log.file.get_or_init(|| directory.join(FILE_NAME));
    log.record(Entry::new(Kind::App, Outcome::Started));
    let spawned = std::thread::Builder::new()
        .name("relay-failures".into())
        .spawn(move || loop {
            // A thread of its own keeps writing while the async runtime is stuck.
            std::thread::sleep(FLUSH_EVERY);
            log.check(Instant::now());
            log.save();
        });
    if spawned.is_err() {
        eprintln!("Relay failure record unavailable");
    }
}

/// Failures the window met, which never reached the host: a full or paused
/// request lane, a read deadline, a live connection change.
#[tauri::command]
pub(crate) fn relay_failures_record<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    entries: Vec<Entry>,
) -> Result<(), String> {
    if webview.label() != "main" || entries.is_empty() || entries.len() > 100 {
        return Err("Invalid relay failure record".into());
    }
    let entries = entries
        .into_iter()
        .map(from_window)
        .collect::<Option<Vec<_>>>()
        .ok_or("Invalid relay failure record")?;
    entries.into_iter().for_each(record);
    Ok(())
}

/// A window entry as the host keeps it, or `None` if the window may not send
/// it: the window never sees the relay's reply, so the host records its code.
fn from_window(entry: Entry) -> Option<Entry> {
    let lane = matches!(entry.kind, Kind::WindowRead | Kind::WindowLane);
    let valid = !matches!(entry.kind, Kind::App | Kind::Page | Kind::HostProcess)
        && (entry.code, entry.field, entry.filter_kind, entry.event_kind)
            == (None, None, None, None)
        && (entry.collection, entry.checkpoint_age_s) == (None, None)
        && (entry.reason, entry.token) == (None, None)
        && (lane
            || (entry.request, entry.priority, entry.wait_ms, entry.run_ms)
                == (None, None, None, None));
    valid.then(|| Entry {
        pid: std::process::id(),
        ..entry
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leaked() -> &'static Log {
        Box::leak(Box::default())
    }

    fn saved(file: &FilePath) -> Vec<Entry> {
        std::fs::read_to_string(file)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn from(pid: u32, entry: Entry) -> Entry {
        Entry { pid, ..entry }
    }

    #[test]
    fn keeps_the_newest_entries_across_a_restart() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join(FILE_NAME);
        let first = Log::of(1);
        for status in 0..(CAPACITY as u16 + 50) {
            first.record(from(
                1,
                Entry::new(Kind::WindowSend, Outcome::Http).status(status),
            ));
        }
        first.flush(&file);
        assert!(
            first.changes().is_none(),
            "an unchanged ring is not rewritten"
        );

        let second = Log::of(2);
        second.record(from(2, Entry::new(Kind::AgentRelay, Outcome::Network)));
        second.flush(&file);
        let entries = saved(&file);
        assert_eq!(entries.len(), CAPACITY);
        assert_eq!(entries[0].status, Some(51));
        assert_eq!(entries[CAPACITY - 2].status, Some(CAPACITY as u16 + 49));
        assert_eq!(entries[CAPACITY - 1].kind, Kind::AgentRelay);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn two_copies_writing_at_once_keep_each_others_entries() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join(FILE_NAME);
        let writers: Vec<_> = [1, 2]
            .map(|pid| {
                let file = file.clone();
                std::thread::spawn(move || {
                    // Each takes the lock through a file of its own, as two
                    // processes do.
                    let log = Log::of(pid);
                    for status in 0..100 {
                        log.record(from(
                            pid,
                            Entry::new(Kind::WindowRead, Outcome::Http).status(status),
                        ));
                        log.flush(&file);
                    }
                })
            })
            .into();
        for writer in writers {
            writer.join().unwrap();
        }
        let entries = saved(&file);
        for pid in [1, 2] {
            let mut statuses: Vec<_> = entries
                .iter()
                .filter(|entry| entry.pid == pid)
                .filter_map(|entry| entry.status)
                .collect();
            statuses.sort_unstable();
            assert_eq!(statuses, (0..100).collect::<Vec<u16>>(), "pid {pid}");
        }
        let left: Vec<_> = std::fs::read_dir(directory.path())
            .unwrap()
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn a_former_process_with_the_same_pid_keeps_its_entries() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join(FILE_NAME);
        let earlier = Entry {
            at: unix_ms() - 60_000,
            ..from(7, Entry::new(Kind::App, Outcome::Started))
        };
        write(&file, &lines(&[earlier])).unwrap();
        let log = Log::of(7);
        log.record(from(7, Entry::new(Kind::App, Outcome::Started)));
        log.flush(&file);
        log.record(from(7, Entry::new(Kind::WindowSend, Outcome::Network)));
        log.flush(&file);
        let entries = saved(&file);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0], earlier);
    }

    #[test]
    fn a_long_standstill_keeps_its_start() {
        let log = Log::default();
        log.record(Entry::new(Kind::Connection, Outcome::Closed));
        let start = unix_ms();
        // One failed read a second for twelve hours.
        for second in 0..12 * 3600 {
            log.record(Entry {
                at: start + second * 1000,
                ..Entry::new(Kind::WindowRead, Outcome::Deadline)
            });
        }
        let lines = log.changes().unwrap();
        let entries: Vec<Entry> = lines
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(entries.len(), 1 + 12 * 6);
        assert_eq!(entries[0].outcome, Outcome::Closed);
        assert_eq!((entries[1].at, entries[1].count), (start, Some(600)));
        assert_eq!(entries[1].last, Some(start + 599_000));
    }

    #[test]
    fn records_work_that_never_returns_once_per_interval() {
        let log = leaked();
        let now = Instant::now();
        let stuck = log.begin(Kind::Auth);
        let later = log.begin(Kind::WindowSend);
        log.check(now + STALLED / 2);
        assert!(log.changes().is_none());
        log.check(now + STALLED + Duration::from_secs(1));
        log.check(now + STALLED + Duration::from_secs(2));
        let lines = log.changes().unwrap();
        let entries: Vec<Entry> = lines
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(entries.len(), 1);
        assert_eq!(
            (entries[0].kind, entries[0].outcome, entries[0].active),
            (Kind::Auth, Outcome::Stalled, Some(2))
        );
        drop((stuck, later));
        log.check(now + STALLED + STALL_EVERY + Duration::from_secs(1));
        assert!(log.changes().is_none(), "finished work is never stalled");
    }

    #[test]
    fn each_page_load_and_crash_is_its_own_entry_with_the_work_left_running() {
        let log = leaked();
        log.page(Outcome::Started);
        let left = log.begin(Kind::WindowSend);
        log.page(Outcome::Terminated);
        log.page(Outcome::Started);
        drop(left);
        let entries: Vec<Entry> = log
            .changes()
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let pages: Vec<_> = entries
            .iter()
            .map(|entry| (entry.kind, entry.outcome, entry.active, entry.count))
            .collect();
        assert_eq!(
            pages,
            [
                (Kind::Page, Outcome::Started, Some(0), None),
                (Kind::Page, Outcome::Terminated, Some(1), None),
                (Kind::Page, Outcome::Started, Some(1), None),
            ]
        );
    }

    #[test]
    fn a_page_end_is_on_disk_before_the_writer_runs() {
        // The only test of the app-wide writer, which runs until the tests
        // end, so its directory is kept.
        let directory = tempfile::tempdir().unwrap().keep();
        start(directory.clone());
        page(Outcome::Terminated);
        let text = std::fs::read_to_string(directory.join(FILE_NAME))
            .expect("a page end is written before the writer runs");
        assert!(text
            .lines()
            .filter_map(|line| serde_json::from_str::<Entry>(line).ok())
            .any(|entry| entry.kind == Kind::Page && entry.outcome == Outcome::Terminated));
    }

    #[test]
    fn the_window_sends_only_classes_and_counts() {
        let entry = serde_json::json!({
            "at": 1, "kind": "window-send", "outcome": "capacity",
            "active": 10, "queued": 128, "pausedMs": 0
        });
        assert!(serde_json::from_value::<Entry>(entry.clone()).is_ok());
        let mut text = entry.clone();
        text["error"] = "private message".into();
        assert!(serde_json::from_value::<Entry>(text).is_err());
        let mut class = entry.clone();
        class["error"] = "UnknownError".into();
        assert_eq!(
            serde_json::from_value::<Entry>(class).unwrap().error,
            Some(ErrorClass::UnknownError)
        );
        let mut outcome = entry;
        outcome["outcome"] = "private message".into();
        assert!(serde_json::from_value::<Entry>(outcome).is_err());
    }

    #[test]
    fn merged_replays_add_their_events_and_keep_the_longest_window() {
        let log = leaked();
        let replay = |ms, events| Entry {
            ms: Some(ms),
            events: Some(events),
            ..Entry::new(Kind::LiveReplay, Outcome::Replayed)
        };
        log.record(replay(960_000, 40));
        log.record(replay(300_000, 2));
        let wake = serde_json::json!({
            "at": 1, "kind": "wake", "outcome": "hidden", "ms": 21_000
        });
        log.record(serde_json::from_value::<Entry>(wake).unwrap());
        let reconnect = serde_json::json!({
            "at": 1, "kind": "live-reconnect", "outcome": "closed", "status": 1006
        });
        log.record(serde_json::from_value::<Entry>(reconnect).unwrap());
        let ring = &log.state().ring;
        assert_eq!(ring.len(), 3);
        assert_eq!(
            (ring[0].count, ring[0].ms, ring[0].events),
            (Some(2), Some(960_000), Some(42))
        );
        assert_eq!(
            (ring[1].kind, ring[1].outcome),
            (Kind::Wake, Outcome::Hidden)
        );
        assert_eq!(ring[2].status, Some(1006));
    }

    #[test]
    fn classifies_the_relay_outage_and_quota_replies() {
        assert_eq!(
            reply(503, "authorization unavailable\n"),
            Some(Outcome::AuthorizationUnavailable)
        );
        assert_eq!(reply(503, "busy"), Some(Outcome::Http));
        assert_eq!(reply(429, "{}"), Some(Outcome::RateLimited));
        assert_eq!(reply(200, ""), None);
        assert_eq!(reply(499, ""), None);
        // A redirect is never followed, so the request ended there.
        for status in [301, 302, 307, 308] {
            assert_eq!(reply(status, ""), Some(Outcome::Http), "{status}");
        }
    }

    #[test]
    fn a_publish_receipt_is_a_failure_unless_it_accepts_the_event() {
        let id = Some("aa");
        let receipt = |body: &str| receipt(body.as_bytes(), id);
        assert_eq!(receipt(r#"{"accepted":true,"event_id":"aa"}"#), None);
        assert_eq!(
            receipt(r#"{"accepted":false,"event_id":"aa","message":"blocked: no"}"#),
            Some(Outcome::Rejected)
        );
        assert_eq!(
            receipt(r#"{"accepted":false,"event_id":"aa","message":"rate-limited: slow"}"#),
            Some(Outcome::RateLimited)
        );
        for invalid in [
            r#"{"accepted":true,"event_id":"bb"}"#,
            r#"{"event_id":"aa"}"#,
            "OK",
            "",
        ] {
            assert_eq!(receipt(invalid), Some(Outcome::Invalid), "{invalid}");
        }
        assert_eq!(
            super::receipt(br#"{"accepted":true,"event_id":"aa"}"#, None),
            Some(Outcome::Invalid)
        );
        assert_eq!(sent_id(r#"{"id":"aa","kind":1}"#).as_deref(), Some("aa"));
    }

    #[test]
    fn an_optional_endpoint_may_answer_that_it_is_absent() {
        assert!(expected("/profiles/search", 404));
        assert!(expected("/profiles/search", 405));
        assert!(expected("/api/join-policy", 404));
        assert!(!expected("/api/join-policy", 405));
        assert!(!expected("/query", 404));
        assert!(!expected("/profiles/search", 500));
    }

    #[tokio::test]
    async fn noting_returns_the_class_a_step_noted() {
        let (output, noted) = noting(async {
            note(Outcome::Timeout, None);
            1
        })
        .await;
        assert_eq!((output, noted), (1, Some((Outcome::Timeout, None))));
        assert_eq!(noting(async {}).await.1, None);
        // Outside `noting`, a note is dropped.
        note(Outcome::Network, None);
    }

    #[test]
    fn keeps_only_the_relay_error_code_of_a_refusal() {
        let named = |body: &str| code(body).map(|code| code.as_str().to_owned());
        assert_eq!(
            named(r#"{"code":"incremental_reset","reason":"checkpoint_expired"}"#).as_deref(),
            Some("incremental_reset")
        );
        assert_eq!(
            named(r#"{"error":"invalid: unknown filter field \"x\""}"#).as_deref(),
            Some("invalid")
        );
        assert_eq!(
            named(r#"{"error":"rate-limited: quota exceeded; retry in 5s"}"#).as_deref(),
            Some("rate-limited")
        );
        assert_eq!(
            named(r#"{"error":"relay_membership_required"}"#).as_deref(),
            Some("relay_membership_required")
        );
        assert_eq!(named("blocked: you are banned").as_deref(), Some("blocked"));
        // The relay's fixed read refusals without a code, never their detail.
        for (body, expected) in [
            (
                r#"{"error":"invalid filters: unknown variant `x`, expected y"}"#,
                "invalid_filters",
            ),
            (
                r#"{"error":"too many explicit channels"}"#,
                "too_many_channels",
            ),
            (
                r#"{"error":"top_level cursor requires both until and before_id"}"#,
                "top_level",
            ),
            (
                r#"{"error":"mixed search and non-search filters not supported"}"#,
                "mixed_search",
            ),
        ] {
            assert_eq!(named(body).as_deref(), Some(expected), "{body}");
        }
        // Text, numbers, identifiers and long words are not codes.
        let id = "a".repeat(33);
        for body in [
            r#"{"error":"Something went wrong"}"#,
            r#"{"error":"event 0f3a: not found"}"#,
            r#"{"code":"E400"}"#,
            "authorization unavailable\n",
            "<html>Bad Gateway</html>",
            "[]",
            "",
        ] {
            assert_eq!(named(body), None, "{body}");
        }
        assert_eq!(named(&format!("{id}: x")), None);
        assert_eq!(
            named(&format!(r#"{{"error":"invalid: {}"}}"#, "x".repeat(5000))),
            None
        );
    }

    #[test]
    fn names_the_filter_field_the_relay_refused() {
        let invalid = Code::parse("invalid_filters");
        let refused = |body: &str| refused_filter(invalid, body);
        let id = "ab".repeat(32);
        for (body, expected) in [
            (
                format!(r#"[{{"kinds":[0],"authors":["{id}"],"limit":1}}]"#),
                None,
            ),
            (
                format!(r##"[{{"ids":["{id}"],"limit":1}},{{"kinds":[9],"#h":["a"],"#e":[]}}]"##),
                None,
            ),
            (
                r#"[{"kinds":[0],"authors":["npub1x"],"until":null}]"#.into(),
                None,
            ),
            (r#"{"kinds":[0]}"#.into(), Some((Field::Body, None))),
            ("[1]".into(), Some((Field::Filter, None))),
            (
                r#"[{"kinds":[0],"authors":[""]}]"#.into(),
                Some((Field::Authors, Some(0))),
            ),
            (
                format!(r#"[{{"kinds":[9],"ids":["{id}"]}},{{"kinds":[7],"ids":["x"]}}]"#),
                Some((Field::Ids, Some(7))),
            ),
            (
                r##"[{"kinds":[39002],"#d":[null]}]"##.into(),
                Some((Field::Tag, Some(39002))),
            ),
            (
                r##"[{"kinds":[9],"#1":["a"]}]"##.into(),
                Some((Field::Tag, Some(9))),
            ),
            (
                r#"[{"kinds":[9],"since":1.5}]"#.into(),
                Some((Field::Since, Some(9))),
            ),
            (
                r#"[{"kinds":[9],"limit":-1}]"#.into(),
                Some((Field::Limit, Some(9))),
            ),
            (r#"[{"kinds":[9.5]}]"#.into(), Some((Field::Kinds, None))),
        ] {
            assert_eq!(refused(&body), expected, "{body}");
        }
        // Only an `invalid_filters` refusal is checked.
        assert_eq!(refused_filter(Code::parse("invalid"), "[1]"), None);
        assert_eq!(refused_filter(None, "[1]"), None);
        // The window cannot claim a field; only the host's reply check names it.
        assert!(from_window(Entry {
            field: Some(Field::Ids),
            ..Entry::new(Kind::WindowRead, Outcome::Http)
        })
        .is_none());
        assert!(from_window(Entry {
            filter_kind: Some(9),
            ..Entry::new(Kind::WindowRead, Outcome::Http)
        })
        .is_none());
    }

    #[test]
    fn names_the_event_kind_of_a_refused_send() {
        let event = r#"{"id":"00","pubkey":"00","created_at":1,"kind":30078,"tags":[],"content":"secret","sig":"00"}"#;
        assert_eq!(sent_kind(event), Some(30078));
        for body in ["", "[]", r#"{"kind":"7"}"#, r#"{"kind":70000}"#] {
            assert_eq!(sent_kind(body), None, "{body}");
        }
        let entry = Entry {
            code: Code::parse("invalid"),
            event_kind: sent_kind(event),
            ..Entry::new(Kind::WindowSend, Outcome::Http).status(400)
        };
        let line = serde_json::to_string(&entry).expect("entry");
        assert!(line.contains(r#""eventKind":30078"#), "{line}");
        assert!(!line.contains("secret"), "{line}");
        // The window cannot claim it; only the host's reply check names it.
        assert!(from_window(Entry {
            event_kind: Some(9),
            ..Entry::new(Kind::WindowSend, Outcome::Http)
        })
        .is_none());
    }

    #[test]
    fn names_the_collection_and_checkpoint_age_of_a_refused_sync() {
        use base64::Engine;
        let token = |at: &str| {
            let data = serde_json::json!({ "at": at, "reader": "r" }).to_string();
            let data = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(data);
            format!("{data}.sig")
        };
        let body = |key: &str, at: &str| {
            serde_json::json!([{ "artifact": "incremental", key: token(at) }]).to_string()
        };
        // 2026-01-01T00:00:00Z
        let now = 1_767_225_600;
        let reset = Code::parse("incremental_reset");
        let sync = |code, label, body: &str| refused_sync(code, label, body, now);
        assert_eq!(
            sync(
                reset,
                Some("task-heads"),
                &body("checkpoint", "2025-12-31T23:00:00Z")
            ),
            (Label::parse("task-heads"), Some(3600))
        );
        assert_eq!(
            sync(
                Code::parse("incremental_unavailable"),
                Some("pr-cache"),
                &body("cursor", "2025-12-31T23:59:30.5Z")
            ),
            (Label::parse("pr-cache"), Some(30))
        );
        // A first read has no token; a token from the future has no age.
        assert_eq!(
            sync(reset, Some("a"), r#"[{"artifact":"incremental"}]"#),
            (Label::parse("a"), None)
        );
        assert_eq!(
            sync(reset, None, &body("checkpoint", "2026-01-01T00:01:00Z")),
            (None, Some(0))
        );
        // A name outside the allowed form, a bad token and other refusals are dropped.
        assert_eq!(
            sync(reset, Some("Task Heads"), r#"[{"checkpoint":"x.y"}]"#),
            (None, None)
        );
        assert_eq!(
            sync(
                Code::parse("invalid_filters"),
                Some("a"),
                &body("checkpoint", "2025-12-31T23:00:00Z")
            ),
            (None, None)
        );
        assert_eq!(Label::parse(&"a".repeat(65)), None);
        // The window cannot claim either field; only the host's reply check names them.
        assert!(from_window(Entry {
            collection: Label::parse("a"),
            ..Entry::new(Kind::WindowRead, Outcome::Http)
        })
        .is_none());
        assert!(from_window(Entry {
            checkpoint_age_s: Some(1),
            ..Entry::new(Kind::WindowRead, Outcome::Http)
        })
        .is_none());
        // Merged refusals keep the oldest checkpoint, and collections stay apart.
        let log = Log::default();
        let entry = |name, age| Entry {
            code: reset,
            collection: Label::parse(name),
            checkpoint_age_s: Some(age),
            ..Entry::new(Kind::WindowRead, Outcome::Http).status(409)
        };
        log.record(entry("a", 5));
        log.record(entry("a", 50));
        log.record(entry("b", 1));
        let saved = serde_json::to_value(&log.state().ring).unwrap();
        let fields: Vec<_> = saved
            .as_array()
            .unwrap()
            .iter()
            .map(|row| (row["collection"].clone(), row["checkpointAgeS"].clone()))
            .collect();
        assert_eq!(fields, [("a".into(), 50.into()), ("b".into(), 1.into())]);
    }

    #[test]
    fn names_the_reason_and_token_of_a_refused_sync() {
        let refused = |reply: &str, query: &str| {
            let code = code(reply);
            Entry {
                code,
                reason: reset_reason(code, reply),
                token: refused_token(code, query),
                ..Entry::new(Kind::WindowRead, Outcome::Http).status(409)
            }
        };
        let reset =
            r#"{"error":"incremental_reset","code":"incremental_reset","reason":"policy_changed"}"#;
        let entry = refused(reset, r#"[{"artifact":"incremental","checkpoint":"c"}]"#);
        assert_eq!(entry.reason, Code::parse("policy_changed"));
        assert_eq!(entry.token, Some(SyncToken::Checkpoint));
        let row = serde_json::to_value(entry).unwrap();
        assert_eq!(row["reason"], "policy_changed");
        assert_eq!(row["token"], "checkpoint");
        assert_eq!(serde_json::from_value::<Entry>(row).unwrap(), entry);
        let entry = refused(reset, r#"[{"artifact":"incremental","cursor":"c"}]"#);
        assert_eq!(entry.token, Some(SyncToken::Cursor));
        // A reason outside the code form, or on another refusal, is not kept.
        let entry = refused(
            r#"{"code":"incremental_reset","reason":"Policy Changed"}"#,
            r#"[{"artifact":"incremental"}]"#,
        );
        assert_eq!((entry.reason, entry.token), (None, None));
        let entry = refused(
            r#"{"code":"incremental_unavailable","reason":"policy_changed"}"#,
            r#"[{"artifact":"incremental","cursor":"c"}]"#,
        );
        assert_eq!((entry.reason, entry.token), (None, Some(SyncToken::Cursor)));
        // The window cannot claim either field.
        assert!(from_window(Entry {
            reason: Code::parse("policy_changed"),
            ..Entry::new(Kind::WindowRead, Outcome::Http)
        })
        .is_none());
        assert!(from_window(Entry {
            token: Some(SyncToken::Cursor),
            ..Entry::new(Kind::WindowRead, Outcome::Http)
        })
        .is_none());
        // Refusals with different reasons or tokens stay apart.
        let log = Log::default();
        for (reply, query) in [
            (reset, r#"[{"checkpoint":"c"}]"#),
            (reset, r#"[{"checkpoint":"d"}]"#),
            (reset, r#"[{"cursor":"c"}]"#),
            (
                r#"{"code":"incremental_reset","reason":"checkpoint_expired"}"#,
                r#"[{"checkpoint":"c"}]"#,
            ),
        ] {
            log.record(refused(reply, query));
        }
        let saved = serde_json::to_value(&log.state().ring).unwrap();
        let rows: Vec<_> = saved
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                (
                    row["reason"].clone(),
                    row["token"].clone(),
                    row["count"].clone(),
                )
            })
            .collect();
        assert_eq!(
            rows,
            [
                ("policy_changed".into(), "checkpoint".into(), 2.into()),
                (
                    "policy_changed".into(),
                    "cursor".into(),
                    serde_json::Value::Null
                ),
                (
                    "checkpoint_expired".into(),
                    "checkpoint".into(),
                    serde_json::Value::Null
                ),
            ]
        );
    }

    #[test]
    fn names_what_a_window_request_asked_for() {
        let query = |body: &str| request("/query", Some(body));
        assert_eq!(
            query(r##"[{"kinds":[9],"#h":["a"],"limit":5}]"##),
            Request::Query
        );
        assert_eq!(
            query(r#"[{"artifact":"incremental","query":{"type":"x"},"checkpoint":"c"}]"#),
            Request::ArtifactSync
        );
        assert_eq!(
            query(r#"[{"kinds":[30500],"artifact":"current","limit":5}]"#),
            Request::Artifact
        );
        assert_eq!(
            query(r#"[{"kinds":[9],"search":"hello","limit":5}]"#),
            Request::Search
        );
        assert_eq!(request("/query", Some("not json")), Request::Query);
        assert_eq!(request("/profiles/search", Some("{}")), Request::Search);
        assert_eq!(request("/api/invites/redeem", Some("{}")), Request::Invite);
        assert_eq!(request("/api/invites", Some("{}")), Request::Invite);
        assert_eq!(request("/api/invitesx", None), Request::Other);
        assert_eq!(request("/", None), Request::Info);
    }

    #[test]
    fn a_window_deadline_names_its_class_and_splits_its_wait() {
        let log = leaked();
        let deadline = |wait_ms, run_ms| {
            from_window(
                serde_json::from_value(serde_json::json!({
                    "at": 1, "kind": "window-read", "outcome": "deadline",
                    "request": "query", "priority": "background",
                    "waitMs": wait_ms, "runMs": run_ms, "active": 7, "queued": 50,
                    "waitSumMs": 1
                }))
                .unwrap(),
            )
            .unwrap()
        };
        log.record(deadline(9_000, 1_000));
        log.record(deadline(10_000, 0));
        log.record(Entry {
            priority: Some(Priority::Foreground),
            ..deadline(2_000, 8_000)
        });
        let saved = serde_json::to_value(&log.state().ring).unwrap();
        let fields: serde_json::Value = saved
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                [
                    "count",
                    "priority",
                    "waitMs",
                    "runMs",
                    "waitSumMs",
                    "runSumMs",
                ]
                .iter()
                .map(|field| row[*field].clone())
                .collect::<serde_json::Value>()
            })
            .collect();
        assert_eq!(
            fields,
            serde_json::json!([
                [2, "background", 10_000, 1_000, 19_000, 1_000],
                [null, "foreground", 2_000, 8_000, 2_000, 8_000]
            ])
        );
        // Only the window's reads and lane carry a request's class or timing.
        let send = Entry {
            wait_ms: Some(1),
            ..Entry::new(Kind::WindowSend, Outcome::Deadline)
        };
        assert!(from_window(send).is_none());
        assert!(from_window(Entry {
            request: Some(Request::Query),
            ..Entry::new(Kind::Outbox, Outcome::Other)
        })
        .is_none());
        assert!(from_window(Entry::new(Kind::WindowSend, Outcome::Deadline)).is_some());
    }

    #[test]
    fn the_window_cannot_name_a_relay_code() {
        let entry = serde_json::json!({
            "at": 1, "kind": "window-read", "outcome": "http", "status": 400,
            "request": "query", "code": "invalid"
        });
        let parsed: Entry = serde_json::from_value(entry).unwrap();
        assert!(from_window(parsed).is_none());
        assert!(from_window(Entry {
            code: None,
            ..parsed
        })
        .is_some());
        assert_eq!(parsed.request, Some(Request::Query));
        assert_eq!(
            parsed.code.map(|code| code.as_str().to_owned()).as_deref(),
            Some("invalid")
        );
        let mut text = serde_json::to_value(parsed).unwrap();
        text["code"] = "private message".into();
        assert!(serde_json::from_value::<Entry>(text).is_err());
    }
}
