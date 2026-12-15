use super::agent::{exact, key, relay, verified, AgentEvent};
use super::Result;
use crate::{app_agents::AppAgentHost, identity::IdentityHost};
use hmac::{Hmac, KeyInit, Mac};
use nostr::key::{PublicKey, SecretKey};
use nostr::nips::nip44::{self, v2::ConversationKey};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use uuid::Uuid;

const RECORD_TYPE: &str = "buzz.plugin.record";
const RECORD_DOMAIN: &str = "buzz.plugin.record.v1";
const MAX_VALUE_BYTES: usize = 32 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RecordScope {
    agent: String,
    plugin: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum RecordAction {
    Locate,
    Seal { channel: Uuid, value: String },
    Open { channel: Uuid, event: AgentEvent },
}

#[tauri::command]
pub(crate) async fn relay_agent_plugin_record(
    host: tauri::State<'_, IdentityHost>,
    state: tauri::State<'_, AppAgentHost>,
    community: String,
    scope: RecordScope,
    operation: RecordAction,
) -> Result<Value> {
    let community = relay(&community)?;
    let agents = state.agents()?;
    host.with_key(move |secret, viewer| {
        let agent = agents.get(&scope.agent, &community)?;
        if agent.owner != viewer || agent.deleting {
            return Err("Plugin storage is unavailable for this agent".into());
        }
        record_crypt(secret, viewer, &community, scope, operation)
    })
    .await
}

fn coordinate(key: &ConversationKey, scope: impl serde::Serialize) -> Result<Uuid> {
    let bytes = serde_json::to_vec(&scope).map_err(|_| "Invalid plugin storage scope")?;
    let mut mac =
        Hmac::<Sha256>::new_from_slice(key.as_bytes()).map_err(|_| "Invalid plugin storage key")?;
    mac.update(&bytes);
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&mac.finalize().into_bytes()[..16]);
    Ok(uuid::Builder::from_custom_bytes(bytes).into_uuid())
}

fn record_crypt(
    secret: &[u8; 32],
    viewer: &str,
    community: &str,
    scope: RecordScope,
    operation: RecordAction,
) -> Result<Value> {
    if !key(&scope.agent)
        || scope.plugin.is_empty()
        || scope.plugin.len() > 128
        || !scope
            .plugin
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b".-_".contains(&b))
        || scope.id.is_empty()
        || scope.id.len() > 128
        || scope.id.chars().any(char::is_control)
    {
        return Err("Invalid plugin record scope".into());
    }
    let secret = SecretKey::from_slice(secret).map_err(|_| "Invalid identity")?;
    let peer = PublicKey::from_hex(&scope.agent).map_err(|_| "Invalid agent")?;
    let key = ConversationKey::derive(&secret, &peer).map_err(|_| "Invalid agent")?;
    let namespace = (
        RECORD_DOMAIN,
        community,
        viewer,
        &scope.agent,
        &scope.plugin,
    );
    let address = coordinate(&key, (namespace, &scope.id))?.to_string();

    match operation {
        RecordAction::Locate => {
            let home = coordinate(&key, namespace)?;
            Ok(json!({ "address": address, "label": format!("plugin-data-{home}") }))
        }
        RecordAction::Seal { channel, value } => {
            if value.len() > MAX_VALUE_BYTES {
                return Err("Plugin record value is too large".into());
            }
            let clear = format!("{RECORD_DOMAIN}:{address}:{channel}:{value}");
            let sealed = nip44::encrypt(&secret, &peer, clear, nip44::Version::V2)
                .map_err(|_| "Plugin record encryption failed")?;
            Ok(json!(sealed))
        }
        RecordAction::Open { channel, event } => {
            verified(&event)?;
            if event.kind != 45010
                || event.pubkey != viewer
                || !exact(&event, "ar", "1")
                || !exact(&event, "d", &address)
                || !exact(&event, "h", &channel.to_string())
                || !exact(&event, "type", RECORD_TYPE)
                || !(exact(&event, "op", "create") || exact(&event, "op", "update"))
            {
                return Err("Invalid plugin record event".into());
            }
            let clear = nip44::decrypt(&secret, &peer, &event.content)
                .map_err(|_| "Plugin record decryption failed")?;
            let value = clear
                .strip_prefix(&format!("{RECORD_DOMAIN}:{address}:{channel}:"))
                .filter(|value| value.len() <= MAX_VALUE_BYTES)
                .ok_or("Invalid plugin record binding")?;
            Ok(json!(value))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{
        event::{EventBuilder, FinalizeEvent, Kind, Tag},
        key::Keys,
    };

    #[test]
    fn encrypted_records_are_bound_to_their_scope_and_home() {
        let owner = Keys::generate();
        let secret = owner.secret_key().to_secret_bytes();
        let viewer = owner.public_key().to_hex();
        let agent = Keys::generate().public_key().to_hex();
        let another_agent = Keys::generate().public_key().to_hex();
        let channel = Uuid::new_v4();
        let community = "wss://relay.example.org";
        let plugin = "example.notes";
        let id = "draft/one";
        let scope = |agent: &str, plugin: &str, id: &str| RecordScope {
            agent: agent.into(),
            plugin: plugin.into(),
            id: id.into(),
        };
        let run = |community, agent, plugin, id, operation| {
            record_crypt(
                &secret,
                &viewer,
                community,
                scope(agent, plugin, id),
                operation,
            )
        };
        let located = run(community, &agent, plugin, id, RecordAction::Locate).unwrap();
        let address = located["address"].as_str().unwrap();
        let value = "\u{1f4dd}\n\0".repeat(5300);
        let sealed = run(
            community,
            &agent,
            plugin,
            id,
            RecordAction::Seal {
                channel,
                value: value.clone(),
            },
        )
        .unwrap();
        let ciphertext = sealed.as_str().unwrap();
        assert!(!ciphertext.contains(&value));
        let signed = |home: Uuid, coordinate: &str, body: &str| {
            let tags = [
                ["ar", "1"],
                ["d", coordinate],
                ["h", &home.to_string()],
                ["type", RECORD_TYPE],
                ["op", "create"],
                ["title", "Private plugin data"],
            ]
            .map(|tag| Tag::parse(tag).unwrap());
            let event = EventBuilder::new(Kind::Custom(45010), body)
                .tags(tags)
                .finalize(&owner)
                .unwrap();
            serde_json::from_value::<AgentEvent>(serde_json::to_value(event).unwrap()).unwrap()
        };
        let event = signed(channel, address, ciphertext);
        assert_eq!(
            run(
                community,
                &agent,
                plugin,
                id,
                RecordAction::Open {
                    channel,
                    event: event.clone()
                }
            )
            .unwrap(),
            value
        );
        for (other_community, other_agent, other_plugin, other_id) in [
            ("wss://other.example.org", agent.as_str(), plugin, id),
            (community, another_agent.as_str(), plugin, id),
            (community, agent.as_str(), "example.other", id),
            (community, agent.as_str(), plugin, "draft/two"),
        ] {
            let other = run(
                other_community,
                other_agent,
                other_plugin,
                other_id,
                RecordAction::Locate,
            )
            .unwrap();
            assert_ne!(other["address"], address);
            let moved = signed(channel, other["address"].as_str().unwrap(), ciphertext);
            assert!(run(
                other_community,
                other_agent,
                other_plugin,
                other_id,
                RecordAction::Open {
                    channel,
                    event: moved
                },
            )
            .is_err());
        }
        let other_channel = Uuid::new_v4();
        assert!(run(
            community,
            &agent,
            plugin,
            id,
            RecordAction::Open {
                channel: other_channel,
                event: signed(other_channel, address, ciphertext),
            }
        )
        .is_err());
    }
}
