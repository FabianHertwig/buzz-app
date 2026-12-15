use nostr::key::{Keys, SecretKey};
use nostr::nips::nip19::ToBech32;
use zeroize::Zeroizing;

pub(super) async fn prepare(
    host: &crate::identity::IdentityHost,
    viewer: String,
    origin: String,
) -> Result<Zeroizing<String>, String> {
    host.with_key(move |secret, current| {
        if current != viewer {
            return Err("The active account changed. Reopen Pair mobile.".into());
        }
        let secret =
            SecretKey::from_slice(secret).map_err(|_| "Couldn’t read your Buzz account.")?;
        payload(&Keys::new(secret), &viewer, &origin)
    })
    .await
}

pub(super) fn payload(
    keys: &Keys,
    expected: &str,
    relay: &str,
) -> Result<Zeroizing<String>, String> {
    if keys.public_key().to_hex() != expected {
        return Err("The saved Buzz account has changed. Reopen Pair mobile and try again.".into());
    }
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Payload<'a> {
        relay_url: &'a str,
        pubkey: &'a str,
        nsec: &'a str,
    }
    let secret = Zeroizing::new(
        keys.secret_key()
            .to_bech32()
            .map_err(|_| "Couldn’t prepare your Buzz account.")?,
    );
    serde_json::to_string(&Payload {
        relay_url: relay,
        pubkey: expected,
        nsec: &secret,
    })
    .map(Zeroizing::new)
    .map_err(|_| "Couldn’t prepare your Buzz account.".into())
}
/// One agent the owner asked to add, as a batch row gives it.
#[derive(serde::Deserialize, Clone)]
pub struct AgentRow {
    pub name: String,
    pub tool: String,
}
/// An agent of a sent batch: everything the app keeps of it once the key is gone.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct AddedAgent {
    pub pubkey: String,
    pub name: String,
    pub tool: String,
}
pub(super) const AGENT_TOOLS: [&str; 3] = [
    "buzz.goose/goose",
    "buzz.codex/codex",
    "buzz.claude-code/claude-code",
];
/// NIP-AB's remote-agent cap on the whole decrypted `payload` message.
const MAX_AGENT_MESSAGE: usize = 8192;

/// A batch's serialized payload, what the app keeps of each agent, and their keys.
pub(super) type Prepared = (Zeroizing<String>, Vec<AddedAgent>, Vec<SentAgent>);
/// A sent agent's key and NIP-OA tag, kept only so a refused batch can archive itself.
pub(super) type SentAgent = (Keys, Vec<String>);

use unicode_categories::UnicodeCategories;

pub(super) fn check_rows(rows: &[AgentRow]) -> Result<(), String> {
    if rows.is_empty() || rows.len() > 10 {
        return Err("Add between 1 and 10 agents.".into());
    }
    for row in rows {
        if row.name.trim().is_empty()
            || row.name.len() > 64
            || row
                .name
                .chars()
                .any(|c| c.is_control() || c.is_other_format())
        {
            return Err("Give each agent a name of up to 64 bytes.".into());
        }
        if !AGENT_TOOLS.contains(&row.tool.as_str()) {
            return Err("Choose goose, Codex or Claude Code for each agent.".into());
        }
    }
    Ok(())
}

/// Creates each agent's key and has the owner's key sign its NIP-OA tag,
/// then serializes the remote-agent payload. Called only after the owner
/// confirmed the code. The keys come back too, so a refused batch can archive
/// itself; they never leave Rust.
pub(super) async fn agents(
    host: &crate::identity::IdentityHost,
    viewer: String,
    rows: Vec<AgentRow>,
) -> Result<Prepared, String> {
    check_rows(&rows)?;
    let mut signed = Vec::with_capacity(rows.len());
    for row in rows {
        let keys = Keys::generate();
        let auth = host
            .authorize_agent(viewer.clone(), keys.public_key().to_hex())
            .await
            .map_err(|_| "The active account changed. Start again.")?;
        signed.push((keys, auth, row));
    }
    agent_payload(signed)
}

fn agent_payload(signed: Vec<(Keys, Vec<String>, AgentRow)>) -> Result<Prepared, String> {
    // Borrowed throughout, so the only copies of each key are the zeroized ones.
    #[derive(serde::Serialize)]
    struct Entry<'a> {
        pubkey: &'a str,
        nsec: &'a str,
        auth: &'a [String],
        name: &'a str,
        tool: &'a str,
    }
    #[derive(serde::Serialize)]
    struct Inner<'a> {
        app: &'a str,
        version: u8,
        agents: Vec<Entry<'a>>,
    }
    #[derive(serde::Serialize)]
    struct Message<'a> {
        r#type: &'a str,
        payload_type: &'a str,
        payload: &'a str,
    }
    let pubkeys: Vec<String> = signed
        .iter()
        .map(|(keys, ..)| keys.public_key().to_hex())
        .collect();
    let nsecs = signed
        .iter()
        .map(|(keys, ..)| keys.secret_key().to_bech32().map(Zeroizing::new))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "Couldn’t prepare the agents.")?;
    let agents = signed
        .iter()
        .zip(&pubkeys)
        .zip(&nsecs)
        .map(|(((_, auth, row), pubkey), nsec)| Entry {
            pubkey,
            nsec,
            auth,
            name: &row.name,
            tool: &row.tool,
        })
        .collect();
    let inner = Zeroizing::new(
        serde_json::to_string(&Inner {
            app: "xyz.block.buzz.remote-agents",
            version: 1,
            agents,
        })
        .map_err(|_| "Couldn’t prepare the agents.")?,
    );
    let message = Zeroizing::new(
        serde_json::to_string(&Message {
            r#type: "payload",
            payload_type: "custom",
            payload: &inner,
        })
        .map_err(|_| "Couldn’t prepare the agents.")?,
    );
    if message.len() > MAX_AGENT_MESSAGE {
        return Err(
            "These agents’ names are too long to send together. Shorten them or add fewer.".into(),
        );
    }
    let (keys, added) = signed
        .into_iter()
        .zip(pubkeys)
        .map(|((keys, auth, row), pubkey)| {
            let agent = AddedAgent {
                pubkey,
                name: row.name,
                tool: row.tool,
            };
            ((keys, auth), agent)
        })
        .unzip();
    Ok((inner, added, keys))
}

/// An agent's own NIP-IA archive request (kind:9035), signed with its key:
/// the relay's self path, which needs neither a profile nor the owner's role.
pub(super) fn self_archive(keys: &Keys) -> Result<nostr::event::Event, String> {
    use nostr::event::{EventBuilder, FinalizeEvent, Kind, Tag};
    EventBuilder::new(Kind::Custom(9035), "")
        .tags([Tag::protected(), Tag::public_key(keys.public_key())])
        .finalize(keys)
        .map_err(|_| "Couldn’t sign the archive request.".into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn agent_payload_matches_the_remote_agent_schema() {
        let host = crate::identity::IdentityHost::fixture();
        let owner = host.viewer().await.unwrap();
        let rows: Vec<AgentRow> = (0..10)
            .map(|i| AgentRow {
                name: format!("{}{i}", "n".repeat(62)),
                tool: AGENT_TOOLS[i % 3].into(),
            })
            .collect();
        let (payload, added, _) = agents(&host, owner.clone(), rows).await.unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(parsed["app"], "xyz.block.buzz.remote-agents");
        assert_eq!(parsed["version"], 1);
        let entries = parsed["agents"].as_array().unwrap();
        assert_eq!(entries.len(), 10);
        for (entry, added) in entries.iter().zip(&added) {
            let mut fields: Vec<_> = entry.as_object().unwrap().keys().cloned().collect();
            fields.sort();
            assert_eq!(fields, ["auth", "name", "nsec", "pubkey", "tool"]);
            let keys = Keys::parse(entry["nsec"].as_str().unwrap()).unwrap();
            assert_eq!(keys.public_key().to_hex(), added.pubkey);
            assert_eq!(entry["pubkey"], added.pubkey);
            assert_eq!(entry["auth"][1], owner);
        }
        assert!(agents(
            &host,
            "f".repeat(64),
            vec![AgentRow {
                name: "a".into(),
                tool: AGENT_TOOLS[0].into()
            }]
        )
        .await
        .is_err());
    }
    #[test]
    fn agent_rows_are_checked_before_any_key_is_made() {
        let row = |name: &str, tool: &str| AgentRow {
            name: name.into(),
            tool: tool.into(),
        };
        assert!(check_rows(&[]).is_err());
        assert!(check_rows(&vec![row("a", AGENT_TOOLS[0]); 11]).is_err());
        assert!(check_rows(&[row("", AGENT_TOOLS[0])]).is_err());
        assert!(check_rows(&[row(&"a".repeat(65), AGENT_TOOLS[0])]).is_err());
        assert!(check_rows(&[row("a\n", AGENT_TOOLS[0])]).is_err());
        assert!(check_rows(&[row("a\u{200b}", AGENT_TOOLS[0])]).is_err());
        assert!(check_rows(&[row("   ", AGENT_TOOLS[0])]).is_err());
        assert!(check_rows(&[row("a", "buzz.other/other")]).is_err());
        assert!(check_rows(&[row(&"a".repeat(64), AGENT_TOOLS[1])]).is_ok());
    }
    #[tokio::test]
    async fn current_native_identity_is_the_only_payload_source() {
        let host = crate::identity::IdentityHost::fixture();
        let viewer = host.viewer().await.unwrap();
        assert!(prepare(&host, "f".repeat(64), "https://relay.test".into())
            .await
            .is_err());
        let data = prepare(&host, viewer.clone(), "https://relay.test".into())
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(parsed["pubkey"], viewer);
        assert_eq!(
            Keys::parse(parsed["nsec"].as_str().unwrap())
                .unwrap()
                .public_key()
                .to_hex(),
            viewer
        );
        assert!(prepare(
            &crate::identity::IdentityHost::default(),
            viewer,
            "https://relay.test".into()
        )
        .await
        .is_err());
    }
    #[test]
    fn account_pin_is_checked_before_export() {
        let keys = Keys::generate();
        assert!(payload(
            &keys,
            &Keys::generate().public_key().to_hex(),
            "https://relay.test"
        )
        .is_err());
        let data = payload(&keys, &keys.public_key().to_hex(), "https://relay.test").unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&data).unwrap();
        assert_eq!(parsed["relayUrl"], "https://relay.test");
        assert_eq!(
            Keys::parse(parsed["nsec"].as_str().unwrap())
                .unwrap()
                .public_key(),
            keys.public_key()
        );
    }
}
