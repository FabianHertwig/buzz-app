//! Private plugin configuration carried by ordinary NIP-AR snapshots.
//! Never accept a recipient, a plaintext envelope or a naked ciphertext.
use super::{hex_key, origin, verify_signature, Result};
use crate::identity::IdentityHost;
use nostr::{
    key::{Keys, SecretKey},
    nips::nip44,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

const INVALID: &str = "Private artifact content unavailable";
const MAX_CONTENT: usize = 48 * 1024;
const MAX_ENVELOPE: usize = u16::MAX as usize;
// Largest legacy v2 bucket plus version, nonce, two-byte length and MAC.
const MAX_CIPHERTEXT: usize = (65536usize + 67).div_ceil(3) * 4;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Scope {
    viewer: String,
    community: String,
    plugin: String,
    collection: String,
    #[serde(rename = "type")]
    artifact_type: String,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Operation {
    Seal {
        #[serde(rename = "channelId")]
        channel_id: String,
        id: String,
        // The caller must explicitly pass null for creation.
        prev: Value,
        content: String,
    },
    Read {
        event: Value,
    },
}

fn uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|id| !id.is_nil() && id.to_string() == value)
}

fn artifact_type(name: &str) -> bool {
    name.len() <= 128
        && name.contains('.')
        && name.split('.').all(|part| {
            part.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                && part.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-')
                })
        })
}

impl Scope {
    fn validate(&self) -> Result<()> {
        if !hex_key(&self.viewer)
            || origin(&self.community)?.origin().ascii_serialization() != self.community
            || self.plugin.is_empty()
            || self.collection.is_empty()
            || self.plugin.len() > 1024
            || self.collection.len() > 1024
            || !artifact_type(&self.artifact_type)
        {
            return Err(INVALID.into());
        }
        Ok(())
    }

    // A non-JSON domain prefix keeps this outside other self-encrypted record
    // formats. The one-line tuple is unambiguous even for names with delimiters.
    // Keep content verbatim so JSON escaping cannot expand the caller's budget.
    fn prefix(&self, channel: &str, id: &str, prev: Option<&str>) -> Result<String> {
        if !uuid(channel) || !uuid(id) || prev.is_some_and(|p| !hex_key(p)) {
            return Err(INVALID.into());
        }
        let header = serde_json::to_string(&(
            &self.viewer,
            &self.community,
            &self.plugin,
            &self.collection,
            &self.artifact_type,
            channel,
            id,
            prev,
        ))
        .map_err(|_| INVALID)?;
        Ok(format!("buzz:private-artifact:v1\n{header}\n"))
    }

    fn signed_prefix(&self, event: &Value) -> Result<String> {
        let tags = event["tags"].as_array().ok_or(INVALID)?;
        if event["kind"] != 45010
            || event["pubkey"] != self.viewer
            || !event["created_at"].as_u64().is_some_and(|t| t < 1 << 53)
            || !event["content"]
                .as_str()
                .is_some_and(|s| s.len() <= MAX_CIPHERTEXT)
            || !matches!(tags.len(), 6 | 7)
        {
            return Err(INVALID.into());
        }
        // Inspect raw tags before deserialization can collapse duplicates.
        let mut fields = BTreeMap::new();
        for tag in tags {
            let [Value::String(key), Value::String(value)] =
                tag.as_array().ok_or(INVALID)?.as_slice()
            else {
                return Err(INVALID.into());
            };
            if fields.insert(key.as_str(), value.as_str()).is_some() {
                return Err(INVALID.into());
            }
        }
        let field = |name: &str| fields.get(name).copied().ok_or(INVALID);
        let prev = match (field("op")?, fields.len()) {
            ("create", 6) => None,
            ("update", 7) => Some(field("prev")?),
            _ => return Err(INVALID.into()),
        };
        if field("ar")? != "1"
            || field("title")? != "Private configuration"
            || field("type")? != self.artifact_type
        {
            return Err(INVALID.into());
        }
        let prefix = self.prefix(field("h")?, field("d")?, prev)?;
        verify_signature(event)?;
        Ok(prefix)
    }
}

async fn process(host: &IdentityHost, scope: Scope, operation: Operation) -> Result<String> {
    scope.validate()?;
    let viewer = scope.viewer.clone();
    let result = host
        .with_key(move |bytes, current| {
            if current != scope.viewer {
                return Err(INVALID.into());
            }
            let secret = SecretKey::from_slice(bytes).map_err(|_| INVALID)?;
            let public = Keys::new(secret.clone()).public_key();
            match operation {
                Operation::Seal {
                    channel_id,
                    id,
                    prev,
                    content,
                } => {
                    let previous = match &prev {
                        Value::Null => None,
                        Value::String(value) => Some(value.as_str()),
                        _ => return Err(INVALID.into()),
                    };
                    let mut envelope = scope.prefix(&channel_id, &id, previous)?;
                    if content.len() > MAX_CONTENT || envelope.len() + content.len() > MAX_ENVELOPE
                    {
                        return Err(INVALID.into());
                    }
                    envelope.push_str(&content);
                    nip44::encrypt(&secret, &public, envelope, nip44::Version::V2)
                        .map_err(|_| INVALID.into())
                }
                Operation::Read { event } => {
                    let prefix = scope.signed_prefix(&event)?;
                    let content = event["content"].as_str().ok_or(INVALID)?;
                    let envelope =
                        nip44::decrypt(&secret, &public, content).map_err(|_| INVALID)?;
                    if envelope.len() > MAX_ENVELOPE {
                        return Err(INVALID.into());
                    }
                    envelope
                        .strip_prefix(&prefix)
                        .filter(|s| s.len() <= MAX_CONTENT)
                        .map(str::to_owned)
                        .ok_or_else(|| INVALID.into())
                }
            }
        })
        .await?;
    if host.current_viewer()?.as_deref() != Some(&viewer) {
        return Err(INVALID.into());
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn relay_private_artifact_content(
    host: tauri::State<'_, IdentityHost>,
    scope: Scope,
    operation: Operation,
) -> Result<String> {
    process(host.inner(), scope, operation)
        .await
        .map_err(|_| INVALID.into())
}

#[cfg(test)]
mod tests;
