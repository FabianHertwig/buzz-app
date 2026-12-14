//! Scheduled sends (NIP-SL): plaintext kind:30360 instructions carrying the
//! author's own signed kind:9 message, or an empty cancel. Validates templates
//! before signing and signed events before publication against the community's
//! NIP-11 `send_later` descriptor.
use super::{relay_info, verify_owned_event, verify_signature, Result};
use crate::identity::{EventTemplate, IdentityHost};
use serde_json::{json, Value};

pub(super) const INSTRUCTION_KIND: u16 = 30360;
pub(super) const MAX_EVENT_BYTES: usize = 512 * 1024 - 16;
const EXTENSION: &str = "nip-sl";
/// Send now dates the message at the current second; the relay allows 60 s.
const SKEW: u64 = 60;

fn hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn decimal(value: &str) -> Option<u64> {
    (!value.is_empty()
        && value.bytes().all(|b| b.is_ascii_digit())
        && (value == "0" || !value.starts_with('0')))
    .then(|| value.parse::<u64>().ok())
    .flatten()
    .filter(|n| *n < (1 << 53))
}

struct Descriptor {
    accepting: bool,
    max_ahead: u64,
    max_content_len: usize,
}

impl Descriptor {
    fn from_info(info: &Value) -> Result<Self> {
        let unavailable = || "Scheduled sends are unavailable".to_owned();
        let advertised = info
            .get("supported_extensions")
            .and_then(Value::as_array)
            .is_some_and(|list| list.iter().any(|item| item.as_str() == Some(EXTENSION)));
        let has_self = info["self"].as_str().is_some_and(|key| hex(key, 64));
        let descriptor = &info["send_later"];
        let limitation = &descriptor["limitation"];
        let limit = |name: &str| limitation[name].as_u64().filter(|n| *n > 0);
        let max_ahead = limit("max_not_before_delta").ok_or_else(unavailable)?;
        let max_pending = limit("max_pending").ok_or_else(unavailable)?;
        limit("release_window")
            .filter(|n| *n > SKEW)
            .ok_or_else(unavailable)?;
        let text_retention = limit("text_retention").ok_or_else(unavailable)?;
        limit("status_retention")
            .filter(|n| *n > text_retention)
            .ok_or_else(unavailable)?;
        let max_content_len = limit("max_content_len")
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(unavailable)?;
        let max_limit = info["limitation"]["max_limit"]
            .as_u64()
            .filter(|n| *n >= max_pending.saturating_mul(2));
        if !advertised
            || !has_self
            || descriptor["v"].as_u64() != Some(1)
            || !descriptor["accepting"].is_boolean()
            || !descriptor["kinds"]
                .as_array()
                .is_some_and(|kinds| kinds.contains(&json!(9)))
            || max_limit.is_none()
        {
            return Err(unavailable());
        }
        Ok(Self {
            accepting: descriptor["accepting"] == true,
            max_ahead,
            max_content_len,
        })
    }
}

/// Parse NIP-SL kind:30360 tags: exact 2-element tags, no duplicates, only
/// `d`, `generation`, optional `alt`, and optional `not_before`.
fn instruction_not_before(tags: &[Vec<String>]) -> Option<Option<u64>> {
    let mut values = std::collections::BTreeMap::new();
    for tag in tags {
        let [name, value] = tag.as_slice() else {
            return None;
        };
        if !matches!(name.as_str(), "d" | "not_before" | "generation" | "alt")
            || values.insert(name.as_str(), value.as_str()).is_some()
        {
            return None;
        }
    }
    values.get("d").filter(|d| hex(d, 32))?;
    decimal(values.get("generation")?).filter(|g| *g >= 1)?;
    match values.get("not_before") {
        Some(raw) => Some(Some(decimal(raw)?)),
        None => Some(None),
    }
}

enum ParsedTemplate {
    Cancel,
    Active { not_before: u64, author: String },
}

fn parse_inner_author(content: &str, at: u64) -> Option<String> {
    let message: Value = serde_json::from_str(content).ok()?;
    let object = message.as_object()?;
    let exact_members = object.len() == 7
        && [
            "id",
            "pubkey",
            "created_at",
            "kind",
            "tags",
            "content",
            "sig",
        ]
        .iter()
        .all(|key| object.contains_key(*key));
    let h_tags: Vec<&Value> = message["tags"].as_array().map_or_else(Vec::new, |tags| {
        tags.iter()
            .filter(|tag| tag.get(0).and_then(Value::as_str) == Some("h"))
            .collect()
    });
    let channel_ok = h_tags.len() == 1
        && h_tags[0]
            .get(1)
            .and_then(Value::as_str)
            .is_some_and(|h| !h.is_empty());
    let author = message["pubkey"].as_str()?;
    (exact_members
        && message["kind"].as_u64() == Some(9)
        && message["created_at"].as_u64() == Some(at)
        && channel_ok
        && verify_signature(&message).is_ok())
    .then(|| author.to_owned())
}

fn now() -> Result<u64> {
    Ok(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "System clock is unavailable")?
        .as_secs())
}

fn parse_template(event: &EventTemplate, current: u64) -> Result<ParsedTemplate> {
    let invalid = || "Invalid scheduled message".to_owned();
    if event.kind != INSTRUCTION_KIND
        || event.created_at.saturating_add(SKEW) < current
        || event.created_at > current.saturating_add(3600)
    {
        return Err(invalid());
    }
    let Some(not_before) = instruction_not_before(&event.tags) else {
        return Err(invalid());
    };
    match not_before {
        Some(at) => {
            if event.content.is_empty()
                || event.content.len() > MAX_EVENT_BYTES
                || at.saturating_add(SKEW) < current
            {
                return Err(invalid());
            }
            let author = parse_inner_author(&event.content, at).ok_or_else(invalid)?;
            Ok(ParsedTemplate::Active {
                not_before: at,
                author,
            })
        }
        None => {
            if !event.content.is_empty() {
                return Err(invalid());
            }
            Ok(ParsedTemplate::Cancel)
        }
    }
}

/// Synchronous structural check on a kind:30360 template before signing.
pub(super) fn valid_template(event: &EventTemplate) -> Result<()> {
    parse_template(event, now()?).map(|_| ())
}

/// Validate a kind:30360 template against the community's NIP-11 `send_later`
/// descriptor and verify the inner message belongs to the signed-in viewer.
pub(super) async fn validate_signing(
    host: &IdentityHost,
    community: &str,
    event: &EventTemplate,
) -> Result<()> {
    let descriptor = Descriptor::from_info(&relay_info(community).await?)?;
    validate_with_descriptor(host, &descriptor, event, now()?).await
}

async fn validate_with_descriptor(
    host: &IdentityHost,
    descriptor: &Descriptor,
    event: &EventTemplate,
    current: u64,
) -> Result<()> {
    let invalid = || "Invalid scheduled message".to_owned();
    match parse_template(event, current)? {
        ParsedTemplate::Cancel => Ok(()),
        ParsedTemplate::Active { not_before, author } => {
            if !descriptor.accepting {
                return Err("Scheduling is turned off in this community".into());
            }
            if not_before > current.saturating_add(descriptor.max_ahead)
                || event.content.len() > descriptor.max_content_len
            {
                return Err(invalid());
            }
            let viewer = host.viewer().await?;
            if author != viewer {
                return Err(invalid());
            }
            Ok(())
        }
    }
}

/// Admit for publication only a viewer-signed kind:30360 instruction that
/// satisfies the community's NIP-11 `send_later` descriptor.
pub(super) async fn admit_schedule(
    host: &IdentityHost,
    community: &str,
    event: &Value,
) -> Result<()> {
    verify_owned_event(host, event).await?;
    let template = super::template(event, "Invalid scheduled message")?;
    validate_signing(host, community, &template).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const D: &str = "0123456789abcdef0123456789abcdef";
    const SELF_HEX: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn info(accepting: bool) -> Value {
        json!({
            "self": SELF_HEX,
            "supported_extensions": [EXTENSION],
            "limitation": { "max_limit": 200 },
            "send_later": {
                "v": 1,
                "accepting": accepting,
                "kinds": [9],
                "limitation": {
                    "max_not_before_delta": 10_368_000,
                    "max_pending": 100,
                    "release_window": 900,
                    "text_retention": 604_800,
                    "status_retention": 2_592_000,
                    "max_content_len": 393_216,
                },
            },
        })
    }

    #[test]
    fn descriptor_requires_extension_self_and_valid_limits() {
        assert!(Descriptor::from_info(&info(true)).is_ok());
        assert!(Descriptor::from_info(&info(false)).is_ok());

        let mut no_self = info(true);
        no_self.as_object_mut().unwrap().remove("self");
        assert!(Descriptor::from_info(&no_self).is_err());

        let mut old_ext = info(true);
        old_ext["supported_extensions"] = json!(["buzz-scheduled-send"]);
        assert!(Descriptor::from_info(&old_ext).is_err());

        let mut small_limit = info(true);
        small_limit["limitation"]["max_limit"] = json!(199);
        assert!(Descriptor::from_info(&small_limit).is_err());

        let mut bad_retention = info(true);
        bad_retention["send_later"]["limitation"]["status_retention"] = json!(604_800);
        assert!(Descriptor::from_info(&bad_retention).is_err());
    }

    #[test]
    fn instruction_tags_accept_active_and_cancel_and_reject_exec() {
        assert_eq!(
            instruction_not_before(&[
                vec!["d".into(), D.into()],
                vec!["not_before".into(), "1900000000".into()],
                vec!["generation".into(), "1".into()],
                vec!["alt".into(), "Scheduled message".into()],
            ]),
            Some(Some(1_900_000_000))
        );
        assert_eq!(
            instruction_not_before(&[
                vec!["d".into(), D.into()],
                vec!["generation".into(), "2".into()],
            ]),
            Some(None)
        );
        // Legacy NIP-44 `exec` tag is malformed under merged NIP-SL.
        assert_eq!(
            instruction_not_before(&[
                vec!["d".into(), D.into()],
                vec!["not_before".into(), "1900000000".into()],
                vec!["generation".into(), "1".into()],
                vec!["exec".into(), "2026-11".into()],
            ]),
            None
        );
    }

    #[tokio::test]
    async fn validates_plaintext_instruction_and_cancel_against_descriptor() {
        let host = IdentityHost::fixture();
        let current = now().unwrap();
        let at = current + 3600;
        let inner = host
            .sign(EventTemplate {
                kind: 9,
                created_at: at,
                content: "see you Monday".into(),
                tags: vec![vec!["h".into(), "c1".into()]],
            })
            .await
            .unwrap();
        let active = EventTemplate {
            kind: INSTRUCTION_KIND,
            created_at: current,
            content: serde_json::to_string(&inner).unwrap(),
            tags: vec![
                vec!["d".into(), D.into()],
                vec!["not_before".into(), at.to_string()],
                vec!["generation".into(), "1".into()],
                vec!["alt".into(), "Scheduled message".into()],
            ],
        };
        assert!(valid_template(&active).is_ok());
        let accepting = Descriptor::from_info(&info(true)).unwrap();
        assert!(
            validate_with_descriptor(&host, &accepting, &active, current)
                .await
                .is_ok()
        );

        // When accepting is false, active is rejected but cancel is allowed.
        let paused = Descriptor::from_info(&info(false)).unwrap();
        assert!(validate_with_descriptor(&host, &paused, &active, current)
            .await
            .is_err());
        let cancel = EventTemplate {
            kind: INSTRUCTION_KIND,
            created_at: current,
            content: String::new(),
            tags: vec![
                vec!["d".into(), D.into()],
                vec!["generation".into(), "2".into()],
            ],
        };
        assert!(valid_template(&cancel).is_ok());
        assert!(validate_with_descriptor(&host, &paused, &cancel, current)
            .await
            .is_ok());

        // Another signer's inner message is rejected.
        use nostr::event::{EventBuilder, FinalizeEvent as _, Kind, Tag};
        use nostr::key::Keys;
        use nostr::types::Timestamp;
        let other = Keys::generate();
        let foreign = EventBuilder::new(Kind::Custom(9), "forged")
            .tag(Tag::parse(["h", "c1"]).unwrap())
            .custom_created_at(Timestamp::from(at))
            .finalize(&other)
            .unwrap();
        let forged = EventTemplate {
            content: serde_json::to_string(&foreign).unwrap(),
            ..active
        };
        assert!(
            validate_with_descriptor(&host, &accepting, &forged, current)
                .await
                .is_err()
        );
    }
}
