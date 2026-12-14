//! NIP-AB pairing message types.
//!
//! All message types are serialized as JSON with a `"type"` discriminant field
//! (kebab-case). These are the plaintext payloads that get NIP-44 encrypted
//! before being placed in a [`KIND_PAIRING`] event.

use serde::{Deserialize, Serialize};

fn default_version() -> u32 {
    1
}

/// The set of messages exchanged during a NIP-AB device-pairing session.
///
/// Serialized with `"type"` as the tag field (kebab-case). Example:
/// ```json
/// {"type":"offer","session_id":"a1b2c3..."}
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum PairingMessage {
    /// Target → Source. Announces the session and proves possession of the QR secret.
    Offer {
        /// Hex-encoded 32-byte session ID derived via HKDF from the session secret.
        session_id: String,
        /// Protocol version. Always `1` for this implementation.
        ///
        /// Defaults to `1` when absent (backward compat with pre-versioned implementations).
        #[serde(default = "default_version")]
        version: u32,
    },

    /// Either party → other. Confirms the Short Authentication String matches.
    SasConfirm {
        /// Hex-encoded 32-byte transcript hash, binding all session parameters.
        transcript_hash: String,
    },

    /// Initiator → Responder (or vice-versa). Delivers the actual secret payload.
    Payload {
        /// Discriminates the payload format so the receiver knows how to handle it.
        payload_type: PayloadType,
        /// The payload content (format depends on `payload_type`).
        payload: String,
    },

    /// Sent by either party to signal successful session completion.
    Complete {
        /// `true` if the session completed successfully, `false` on partial failure.
        success: bool,
    },

    /// Sent by either party to abort the session early.
    Abort {
        /// Machine-readable reason for the abort.
        reason: AbortReason,
    },
}

/// Discriminates the content of a [`PairingMessage::Payload`] message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PayloadType {
    /// Raw `nsec` bech32 secret key.
    Nsec,
    /// NIP-46 bunker connection string.
    Bunker,
    /// NIP-46 `nostrconnect://` URI.
    Connect,
    /// Application-defined payload; interpretation is out-of-band.
    Custom,
}

/// Machine-readable reason a pairing session was aborted.
///
/// The spec allows implementations to define additional reason strings.
/// Unknown reasons are deserialized as [`Unknown`](AbortReason::Unknown)
/// and SHOULD be treated as `protocol_error` per NIP-AB §Abort.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AbortReason {
    /// The Short Authentication Strings shown to both users did not match.
    SasMismatch,
    /// The user explicitly denied the pairing request.
    UserDenied,
    /// The session exceeded its time limit without completing.
    Timeout,
    /// An unexpected or malformed message was received.
    ProtocolError,
    /// An unrecognized abort reason from a future or extended implementation.
    /// Produced only by deserialization of unknown reason strings.
    /// Callers MUST NOT use this variant for outbound aborts — use a
    /// spec-defined reason instead. Treat as `ProtocolError` per NIP-AB §Abort.
    #[serde(other)]
    Unknown,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_use_the_nip_ab_wire_shape() {
        let session_id = "deadbeef".repeat(8);
        let transcript_hash = "cafebabe".repeat(8);
        for (msg, json) in [
            (
                PairingMessage::Offer {
                    session_id: session_id.clone(),
                    version: 1,
                },
                format!(r#"{{"type":"offer","session_id":"{session_id}","version":1}}"#),
            ),
            (
                PairingMessage::SasConfirm {
                    transcript_hash: transcript_hash.clone(),
                },
                format!(r#"{{"type":"sas-confirm","transcript_hash":"{transcript_hash}"}}"#),
            ),
            (
                PairingMessage::Payload {
                    payload_type: PayloadType::Nsec,
                    payload: "nsec1abc".to_string(),
                },
                r#"{"type":"payload","payload_type":"nsec","payload":"nsec1abc"}"#.to_string(),
            ),
            (
                PairingMessage::Abort {
                    reason: AbortReason::SasMismatch,
                },
                r#"{"type":"abort","reason":"sas_mismatch"}"#.to_string(),
            ),
        ] {
            assert_eq!(serde_json::to_string(&msg).expect("serialize"), json);
            let back: PairingMessage = serde_json::from_str(&json).expect("deserialize");
            assert_eq!(msg, back);
        }
    }

    #[test]
    fn offer_version_defaults_to_1_when_absent() {
        // Simulate a legacy offer message without the version field.
        let json = r#"{"type":"offer","session_id":"deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"}"#;
        let msg: PairingMessage = serde_json::from_str(json).expect("deserialize");
        assert_eq!(
            msg,
            PairingMessage::Offer {
                session_id: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
                    .to_string(),
                version: 1,
            }
        );
    }

    #[test]
    fn unknown_abort_reason_deserializes_to_unknown() {
        // NIP-AB §Abort: "unknown reasons SHOULD be treated as protocol_error"
        let json = r#"{"type":"abort","reason":"solar_flare"}"#;
        let msg: PairingMessage = serde_json::from_str(json).expect("deserialize");
        assert_eq!(
            msg,
            PairingMessage::Abort {
                reason: AbortReason::Unknown
            }
        );
    }
}
