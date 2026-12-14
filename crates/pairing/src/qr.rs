//! NIP-AB QR code URI encoding and decoding.
//!
//! The QR code encodes a `nostrpair://` URI that the scanning device uses to
//! bootstrap a pairing session. The URI carries:
//!
//! - The source device's ephemeral public key (hex, 64 chars)
//! - A 32-byte session secret shared between both devices (hex, 64 chars)
//! - One or more relay URLs where the pairing messages will be exchanged
//! - A protocol version (`v=1`)
//!
//! # URI format
//!
//! ```text
//! nostrpair://<source_pubkey_hex>?secret=<session_secret_hex>&relay=<url-encoded-relay>&v=1
//! ```
//!
//! Multiple relays are represented as repeated `relay=` parameters:
//!
//! ```text
//! nostrpair://abc123...?secret=def456...&relay=wss%3A%2F%2Frelay1.example.com&relay=wss%3A%2F%2Frelay2.example.com&v=1
//! ```
//!
//! All characters unsafe in a query-parameter value (`:`, `/`, `?`, `#`,
//! `&`, `=`, `%`, and space) are percent-encoded.

use nostr::key::PublicKey;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use zeroize::Zeroize;

use super::PairingError;

/// Data encoded in the QR code displayed by the source device.
#[derive(Debug, Clone)]
pub struct QrPayload {
    /// The source device's ephemeral public key.
    pub source_pubkey: PublicKey,
    /// 32-byte session secret shared between both devices.
    ///
    /// This is generated fresh for each pairing session and never reused.
    pub session_secret: [u8; 32],
    /// One or more relay URLs where pairing messages will be exchanged.
    pub relays: Vec<String>,
    /// Protocol version. Always `1` for this implementation.
    ///
    /// Encoded as `v=1` in the URI. Absent in legacy URIs; defaults to `1`
    /// on decode for backward compatibility. Values > 1 are rejected.
    pub version: u32,
}

/// Zero the session secret on drop using `zeroize` to prevent dead-store
/// elimination by the compiler (plain `fill(0)` can be optimized away).
impl Drop for QrPayload {
    fn drop(&mut self) {
        self.session_secret.zeroize();
    }
}

/// Encode a [`QrPayload`] as a `nostrpair://` URI.
///
/// Relay URLs are percent-encoded (`:` → `%3A`, `/` → `%2F`) so they can
/// safely appear as query parameter values.
///
/// # Example
///
/// ```
/// use buzz_pairing::qr::{QrPayload, encode_qr};
/// use nostr::key::Keys;
///
/// let keys = Keys::generate();
/// let payload = QrPayload {
///     source_pubkey: keys.public_key(),
///     session_secret: [0u8; 32],
///     relays: vec!["wss://relay.example.com".to_string()],
///     version: 1,
/// };
/// let uri = encode_qr(&payload);
/// assert!(uri.starts_with("nostrpair://"));
/// ```
pub fn encode_qr(payload: &QrPayload) -> String {
    let pubkey_hex = payload.source_pubkey.to_hex();
    let secret_hex = hex::encode(payload.session_secret);

    let mut uri = format!("nostrpair://{}?secret={}", pubkey_hex, secret_hex);

    for relay in &payload.relays {
        uri.push_str("&relay=");
        uri.push_str(&url_encode(relay));
    }

    uri.push_str("&v=1");

    uri
}

/// Decode a `nostrpair://` URI into a [`QrPayload`].
///
/// # Errors
///
/// Returns [`PairingError::InvalidQr`] if:
/// - The scheme is not `nostrpair`
/// - The public key is not a valid 64-char hex string
/// - The `secret` parameter is missing or not a valid 64-char hex string
/// - No `relay` parameters are present
pub fn decode_qr(uri: &str) -> Result<QrPayload, PairingError> {
    // NIP-AB §QR Code Format: URI length MUST NOT exceed 2048 characters.
    if uri.len() > 2048 {
        return Err(PairingError::InvalidQr(format!(
            "URI exceeds 2048-character limit ({} chars)",
            uri.len()
        )));
    }

    // Split scheme from the rest.
    let rest = uri
        .strip_prefix("nostrpair://")
        .ok_or_else(|| PairingError::InvalidQr("URI must start with nostrpair://".into()))?;

    // Split pubkey from query string.
    let (pubkey_hex, query) = match rest.split_once('?') {
        Some((pk, q)) => (pk, q),
        None => {
            return Err(PairingError::InvalidQr(
                "missing query string (expected ?secret=…&relay=…)".into(),
            ))
        }
    };

    // Validate pubkey: must be exactly 64 lowercase hex chars (NIP-AB §QR Code Format).
    if pubkey_hex.len() != 64 || !pubkey_hex.chars().all(is_lowercase_hex) {
        return Err(PairingError::InvalidQr(format!(
            "pubkey must be 64 lowercase hex chars, got {:?}",
            pubkey_hex
        )));
    }
    let source_pubkey = PublicKey::from_hex(pubkey_hex)
        .map_err(|e| PairingError::InvalidQr(format!("invalid pubkey: {e}")))?;

    // Parse query parameters.
    let mut secret_hex: Option<&str> = None;
    let mut relays: Vec<String> = Vec::new();
    let mut version: Option<u32> = None;

    for pair in query.split('&') {
        if let Some((key, value)) = pair.split_once('=') {
            match key {
                "secret" => secret_hex = Some(value),
                "relay" => relays.push(url_decode(value)),
                "v" => version = value.parse::<u32>().ok(),
                _ => {} // ignore unknown params
            }
        }
    }

    // Default to version 1 if absent (backward compat); reject unsupported versions.
    let version = version.unwrap_or(1);
    if version != 1 {
        return Err(PairingError::InvalidQr(format!(
            "unsupported protocol version {version}, expected 1"
        )));
    }

    // Validate secret: must be exactly 64 hex chars.
    let secret_str = secret_hex
        .ok_or_else(|| PairingError::InvalidQr("missing 'secret' query parameter".into()))?;

    if secret_str.len() != 64 || !secret_str.chars().all(is_lowercase_hex) {
        return Err(PairingError::InvalidQr(format!(
            "secret must be 64 lowercase hex chars, got {:?}",
            secret_str
        )));
    }
    let secret_bytes = hex::decode(secret_str)
        .map_err(|e| PairingError::InvalidQr(format!("invalid secret hex: {e}")))?;
    let session_secret: [u8; 32] = secret_bytes
        .try_into()
        .map_err(|_| PairingError::InvalidQr("secret must be exactly 32 bytes".into()))?;

    // NIP-AB §Test Vectors: all-zeros session_secret MUST be rejected.
    if session_secret == [0u8; 32] {
        return Err(PairingError::InvalidQr(
            "session_secret must not be all zeros".into(),
        ));
    }

    // Must have at least one relay.
    if relays.is_empty() {
        return Err(PairingError::InvalidQr(
            "at least one 'relay' query parameter is required".into(),
        ));
    }

    // Validate relay URLs — parse fully and require WebSocket scheme + host.
    // Prefix-matching alone would accept malformed URLs that crash downstream.
    for relay in &relays {
        let parsed = url::Url::parse(relay)
            .map_err(|e| PairingError::InvalidQr(format!("invalid relay URL {:?}: {e}", relay)))?;
        match parsed.scheme() {
            "wss" | "ws" => {}
            other => {
                return Err(PairingError::InvalidQr(format!(
                    "relay URL must use wss:// or ws:// scheme, got {:?}",
                    other
                )));
            }
        }
        if parsed.host().is_none() {
            return Err(PairingError::InvalidQr(format!(
                "relay URL has no host: {:?}",
                relay
            )));
        }
    }

    Ok(QrPayload {
        source_pubkey,
        session_secret,
        relays,
        version,
    })
}

/// Percent-encode a relay URL for use as a query parameter value.
///
/// Uses `percent-encoding` crate's `NON_ALPHANUMERIC` set, which encodes
/// everything except ASCII alphanumerics. This is a strict superset of the
/// characters unsafe in query-parameter values (`:`, `/`, `?`, `#`, `&`,
/// `=`, `%`, space) — safe by construction.
fn url_encode(s: &str) -> String {
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

/// Percent-decode a query parameter value.
///
/// Falls back to lossy UTF-8 conversion for non-UTF-8 sequences (which
/// shouldn't appear in valid relay URLs, but we handle it safely).
fn url_decode(s: &str) -> String {
    percent_decode_str(s).decode_utf8_lossy().into_owned()
}

/// NIP-AB §QR Code Format requires lowercase hex only (`0-9`, `a-f`).
fn is_lowercase_hex(c: char) -> bool {
    c.is_ascii_digit() || ('a'..='f').contains(&c)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::key::Keys;

    fn make_payload(relays: Vec<String>) -> QrPayload {
        let keys = Keys::generate();
        QrPayload {
            source_pubkey: keys.public_key(),
            session_secret: [0xab; 32],
            relays,
            version: 1,
        }
    }

    // Round-trip encode/decode, with relay URLs holding reserved characters
    // and ws:// beside wss://.
    #[test]
    fn round_trip_multiple_relays() {
        let original = make_payload(vec![
            "wss://relay1.example.com".to_string(),
            "wss://relay2.example.com/path?token=abc&flag=1".to_string(),
            "wss://relay3.example.com/path#frag%20ment".to_string(),
            "ws://relay4.example.com".to_string(),
        ]);
        let uri = encode_qr(&original);
        assert!(uri.ends_with("&v=1"), "URI must carry v=1: {uri}");
        let decoded = decode_qr(&uri).expect("decode should succeed");

        assert_eq!(original.source_pubkey, decoded.source_pubkey);
        assert_eq!(original.session_secret, decoded.session_secret);
        assert_eq!(decoded.relays, original.relays);
        assert_eq!(decoded.version, 1);
    }

    #[test]
    fn default_version_when_absent() {
        // Strip the &v=1 from a well-formed URI to simulate a legacy QR code.
        let payload = make_payload(vec!["wss://relay.example.com".to_string()]);
        let uri = encode_qr(&payload).replace("&v=1", "");
        let decoded = decode_qr(&uri).expect("legacy URI without v= should decode as version 1");
        assert_eq!(decoded.version, 1, "missing v= should default to version 1");
    }

    #[test]
    fn rejects_each_malformed_field() {
        let pubkey = Keys::generate().public_key().to_hex();
        let secret = hex::encode([0xab; 32]);
        let relay = url_encode("wss://relay.example.com");
        let not_hex = "z".repeat(64);
        let uri = |pubkey: &str, query: String| format!("nostrpair://{pubkey}?{query}");
        let cases = [
            (
                "https://relay.example.com".to_string(),
                "must start with nostrpair://",
            ),
            (format!("nostrpair://{pubkey}"), "missing query string"),
            (
                uri(&not_hex, format!("secret={secret}&relay={relay}")),
                "pubkey must be",
            ),
            (
                uri("abc123", format!("secret={secret}&relay={relay}")),
                "pubkey must be",
            ),
            (
                uri(
                    &pubkey.to_uppercase(),
                    format!("secret={secret}&relay={relay}"),
                ),
                "pubkey must be",
            ),
            (uri(&pubkey, format!("relay={relay}")), "missing 'secret'"),
            (
                uri(&pubkey, format!("secret={not_hex}&relay={relay}")),
                "secret must be",
            ),
            (
                uri(&pubkey, format!("secret=abc123&relay={relay}")),
                "secret must be",
            ),
            (
                uri(
                    &pubkey,
                    format!("secret={}&relay={relay}", secret.to_uppercase()),
                ),
                "secret must be",
            ),
            // NIP-AB test vectors: an all-zeros session secret must be rejected.
            (
                uri(&pubkey, format!("secret={}&relay={relay}", "00".repeat(32))),
                "all zeros",
            ),
            (
                uri(&pubkey, format!("secret={secret}")),
                "at least one 'relay'",
            ),
            (
                uri(
                    &pubkey,
                    format!(
                        "secret={secret}&relay={}",
                        url_encode("https://evil.example.com")
                    ),
                ),
                "wss:// or ws://",
            ),
            (
                uri(
                    &pubkey,
                    format!("secret={secret}&relay={}", url_encode("relay.example.com")),
                ),
                "invalid relay URL",
            ),
            (
                uri(&pubkey, format!("secret={secret}&relay={relay}&v=2")),
                "unsupported protocol version 2",
            ),
        ];
        for (uri, expected) in cases {
            let err = decode_qr(&uri).unwrap_err();
            assert!(
                matches!(&err, PairingError::InvalidQr(msg) if msg.contains(expected)),
                "{uri}: expected {expected:?}, got {err:?}"
            );
        }
    }
}
