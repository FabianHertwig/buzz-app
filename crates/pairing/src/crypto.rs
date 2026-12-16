//! NIP-AB HKDF-SHA256 key derivation primitives.
//!
//! All functions are pure (no I/O, no side effects) and operate on fixed-size
//! `[u8; 32]` arrays. HKDF uses the RustCrypto `hkdf` crate over SHA-256.
//!
//! # Derivation overview
//!
//! ```text
//! session_secret (32 bytes, random)
//!        │
//!        ├─► derive_session_id  → session_id   (HKDF, salt=[], info="nostr-pair-session-id")
//!        │
//!        ├─► derive_sas(ecdh_shared, …)
//!        │       ├─ sas_input   (HKDF, salt=session_secret, info="nostr-pair-sas-v1")
//!        │       └─ sas_code    = be_u32(sas_input[0..4]) % 1_000_000
//!        │
//!        └─► derive_transcript_hash(session_id, src_pk, tgt_pk, sas_input, …)
//!                └─ transcript_hash (HKDF, salt=session_secret,
//!                                    info="nostr-pair-transcript-v1")
//! ```

use zeroize::Zeroizing;

const INFO_SESSION_ID: &[u8] = b"nostr-pair-session-id";
const INFO_SAS: &[u8] = b"nostr-pair-sas-v1";
const INFO_TRANSCRIPT: &[u8] = b"nostr-pair-transcript-v1";

/// Run HKDF-SHA256(IKM=`ikm`, salt=`salt`, info=`info`) and return 32 bytes.
fn hkdf32(salt: &[u8], ikm: &[u8], info: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    // HKDF-Expand accepts up to 255 * HashLen bytes, so 32 never fails.
    let _ = hkdf::Hkdf::<sha2::Sha256>::new(Some(salt), ikm).expand(info, &mut out);
    out
}

/// Compute the raw 32-byte ECDH shared x-coordinate between `secret_key` and
/// the even-parity point of the x-only `public_key`.
///
/// This is the `ecdh_shared` input to [`derive_sas`]. Callers zero the result
/// after deriving from it.
pub fn ecdh_shared_x(
    secret_key: &nostr::key::SecretKey,
    public_key: &nostr::key::PublicKey,
) -> Result<[u8; 32], secp256k1::Error> {
    let x_only = secp256k1::XOnlyPublicKey::from_byte_array(public_key.as_bytes())?;
    let point = secp256k1::PublicKey::from_x_only_public_key(x_only, secp256k1::Parity::Even);
    let shared_point = Zeroizing::new(secp256k1::ecdh::shared_secret_point(&point, secret_key));
    let mut shared_x = [0u8; 32];
    shared_x.copy_from_slice(&shared_point[..32]);
    Ok(shared_x)
}

/// Derive the session ID from the session secret.
///
/// ```text
/// session_id = HKDF-SHA256(IKM=session_secret, salt=[], info="nostr-pair-session-id", L=32)
/// ```
///
/// The session ID is safe to share publicly (e.g., in the QR code or as a
/// Nostr event tag). It uniquely identifies the pairing session without
/// revealing the secret.
pub fn derive_session_id(session_secret: &[u8; 32]) -> [u8; 32] {
    hkdf32(b"", session_secret, INFO_SESSION_ID)
}

/// Derive the Short Authentication String (SAS) code and the raw SAS input.
///
/// ```text
/// sas_input = HKDF-SHA256(IKM=ecdh_shared, salt=session_secret, info="nostr-pair-sas-v1", L=32)
/// sas_code  = be_u32(sas_input[0..4]) mod 1_000_000
/// ```
///
/// Returns `(sas_code, sas_input)`. The caller needs `sas_input` to compute
/// the transcript hash — see [`derive_transcript_hash`].
///
/// `ecdh_shared` is the raw 32-byte x-coordinate from [`ecdh_shared_x`].
pub fn derive_sas(ecdh_shared: &[u8; 32], session_secret: &[u8; 32]) -> (u32, [u8; 32]) {
    let sas_input = hkdf32(session_secret, ecdh_shared, INFO_SAS);
    let sas_code =
        u32::from_be_bytes([sas_input[0], sas_input[1], sas_input[2], sas_input[3]]) % 1_000_000;
    (sas_code, sas_input)
}

/// Derive the transcript hash that binds all session parameters together.
///
/// ```text
/// transcript     = session_id ‖ source_pubkey ‖ target_pubkey ‖ sas_input  (128 bytes)
/// transcript_hash = HKDF-SHA256(IKM=transcript, salt=session_secret,
///                               info="nostr-pair-transcript-v1", L=32)
/// ```
///
/// Both parties must independently compute this value and compare it before
/// exchanging the actual payload. A mismatch means the session is compromised.
///
/// `sas_input` is the second return value of [`derive_sas`].
pub fn derive_transcript_hash(
    session_id: &[u8; 32],
    source_pubkey: &[u8; 32],
    target_pubkey: &[u8; 32],
    sas_input: &[u8; 32],
    session_secret: &[u8; 32],
) -> [u8; 32] {
    // Concatenate into a 128-byte transcript.
    let mut transcript = [0u8; 128];
    transcript[0..32].copy_from_slice(session_id);
    transcript[32..64].copy_from_slice(source_pubkey);
    transcript[64..96].copy_from_slice(target_pubkey);
    transcript[96..128].copy_from_slice(sas_input);

    hkdf32(session_secret, &transcript, INFO_TRANSCRIPT)
}

/// Format a SAS code as a zero-padded 6-digit string.
///
/// # Examples
/// ```
/// use buzz_pairing::crypto::format_sas;
/// assert_eq!(format_sas(291),    "000291");
/// assert_eq!(format_sas(47291),  "047291");
/// assert_eq!(format_sas(999999), "999999");
/// assert_eq!(format_sas(0),      "000000");
/// ```
pub fn format_sas(code: u32) -> String {
    format!("{code:06}")
}

/// Constant-time comparison of two 32-byte arrays.
///
/// Returns `true` iff all bytes are equal. Uses [`subtle::ConstantTimeEq`]
/// to guarantee the comparison is not optimized into a short-circuit by the
/// compiler, preventing timing side-channels on secret-derived values like
/// transcript hashes and session IDs.
pub fn ct_eq(a: &[u8; 32], b: &[u8; 32]) -> bool {
    use subtle::ConstantTimeEq;
    a.ct_eq(b).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// session_secret = 0xa1b2c3d4…
    fn session_secret() -> [u8; 32] {
        hex_to_32("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2")
    }

    /// source ephemeral private key bytes (used to derive pubkey for transcript test)
    fn source_privkey_bytes() -> [u8; 32] {
        hex_to_32("7f4c11a9c9d1e3b5a7f2e4d6c8b0a2f4e6d8c0b2a4f6e8d0c2b4a6f8e0d2c4b5")
    }

    /// target ephemeral private key bytes
    fn target_privkey_bytes() -> [u8; 32] {
        hex_to_32("3a5b7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9a1b3c5d7e9f1a3b5c7d9e1f3a5b")
    }

    fn hex_to_32(s: &str) -> [u8; 32] {
        let bytes = hex::decode(s).expect("valid hex");
        bytes.try_into().expect("32 bytes")
    }

    fn bytes_to_hex(b: &[u8]) -> String {
        hex::encode(b)
    }

    /// Full test vector suite — all values pinned against the NIP-AB spec.
    #[test]
    fn all_test_vectors() {
        use nostr::key::{Keys, SecretKey};

        let src_sk = SecretKey::from_slice(&source_privkey_bytes()).expect("valid key");
        let tgt_sk = SecretKey::from_slice(&target_privkey_bytes()).expect("valid key");
        let src_keys = Keys::new(src_sk);
        let tgt_keys = Keys::new(tgt_sk);

        // Pubkeys
        assert_eq!(
            bytes_to_hex(&src_keys.public_key().to_bytes()),
            "199e64ca60662cb2d6e91d16cb065be51ad74a6ee5f8c5b0fdc53d246611ed9a"
        );
        assert_eq!(
            bytes_to_hex(&tgt_keys.public_key().to_bytes()),
            "89a9fa762105d0aee2b19678246fe7b823aabbc4f4bf691a1ce8a70fcd36d6e4"
        );

        // ECDH
        let ecdh = ecdh_shared_x(src_keys.secret_key(), &tgt_keys.public_key()).unwrap();
        assert_eq!(
            bytes_to_hex(&ecdh),
            "9b4b6d6990713d89d6d9982e506ee1bbcde6f05c54d9d2978696e8a7274d4408"
        );

        // Session ID
        let session_id = derive_session_id(&session_secret());
        assert_eq!(
            bytes_to_hex(&session_id),
            "fb357d0f8e8d5a5ba3b2a91cb18c119e1567b07ffa38cdebb73e68df78f5a380"
        );

        // SAS
        let (sas_code, sas_input) = derive_sas(&ecdh, &session_secret());
        assert_eq!(
            bytes_to_hex(&sas_input),
            "e8b03a329f3a0ac37fe7fbe929171e14b72812be67e33c5d6e193543c41798d3"
        );
        assert_eq!(format_sas(sas_code), "863346");

        // Transcript hash
        let src_pk = src_keys.public_key().to_bytes();
        let tgt_pk = tgt_keys.public_key().to_bytes();
        let transcript_hash =
            derive_transcript_hash(&session_id, &src_pk, &tgt_pk, &sas_input, &session_secret());
        assert_eq!(
            bytes_to_hex(&transcript_hash),
            "d662818ff8911fc60a2d025f8b8b4756107104e85888dd202d28db5ca2cf28d3"
        );
    }

    #[test]
    fn transcript_hash_sensitive_to_pubkey_order() {
        use nostr::key::{Keys, SecretKey};

        let src_sk = SecretKey::from_slice(&source_privkey_bytes()).expect("valid key");
        let tgt_sk = SecretKey::from_slice(&target_privkey_bytes()).expect("valid key");
        let src_keys = Keys::new(src_sk);
        let tgt_keys = Keys::new(tgt_sk);

        let session_id = derive_session_id(&session_secret());
        let ecdh = ecdh_shared_x(src_keys.secret_key(), &tgt_keys.public_key()).unwrap();
        let (_, sas_input) = derive_sas(&ecdh, &session_secret());

        let src_pk: [u8; 32] = src_keys.public_key().to_bytes();
        let tgt_pk: [u8; 32] = tgt_keys.public_key().to_bytes();

        let h_correct =
            derive_transcript_hash(&session_id, &src_pk, &tgt_pk, &sas_input, &session_secret());
        // Swap source and target — must produce a different hash.
        let h_swapped =
            derive_transcript_hash(&session_id, &tgt_pk, &src_pk, &sas_input, &session_secret());
        assert_ne!(
            h_correct, h_swapped,
            "transcript_hash must be sensitive to pubkey order"
        );
    }

    #[test]
    fn format_sas_zero_padding() {
        assert_eq!(format_sas(0), "000000");
        assert_eq!(format_sas(1), "000001");
        assert_eq!(format_sas(291), "000291");
        assert_eq!(format_sas(47291), "047291");
        assert_eq!(format_sas(999999), "999999");
    }

    #[test]
    fn full_derivation_round_trip() {
        use nostr::key::{Keys, SecretKey};

        // Simulate both sides of the pairing independently deriving the same values.
        let src_sk = SecretKey::from_slice(&source_privkey_bytes()).expect("valid key");
        let tgt_sk = SecretKey::from_slice(&target_privkey_bytes()).expect("valid key");
        let src_keys = Keys::new(src_sk);
        let tgt_keys = Keys::new(tgt_sk);
        let secret = session_secret();

        // Both sides derive the same session_id.
        let session_id = derive_session_id(&secret);

        // Both sides compute ECDH (symmetric).
        let ecdh_src = ecdh_shared_x(src_keys.secret_key(), &tgt_keys.public_key()).unwrap();
        let ecdh_tgt = ecdh_shared_x(tgt_keys.secret_key(), &src_keys.public_key()).unwrap();
        assert_eq!(ecdh_src, ecdh_tgt, "ECDH must be symmetric");

        // Both sides derive the same SAS.
        let (code_src, sas_input_src) = derive_sas(&ecdh_src, &secret);
        let (code_tgt, sas_input_tgt) = derive_sas(&ecdh_tgt, &secret);
        assert_eq!(code_src, code_tgt, "SAS codes must match");
        assert_eq!(sas_input_src, sas_input_tgt, "sas_input must match");

        // Both sides derive the same transcript hash (using the agreed pubkey ordering).
        let src_pk: [u8; 32] = src_keys.public_key().to_bytes();
        let tgt_pk: [u8; 32] = tgt_keys.public_key().to_bytes();

        let th_src = derive_transcript_hash(&session_id, &src_pk, &tgt_pk, &sas_input_src, &secret);
        let th_tgt = derive_transcript_hash(&session_id, &src_pk, &tgt_pk, &sas_input_tgt, &secret);
        assert_eq!(th_src, th_tgt, "transcript hashes must match");

        println!(
            "✅ Round-trip OK: sas={} transcript={}",
            format_sas(code_src),
            bytes_to_hex(&th_src)
        );
    }
}
