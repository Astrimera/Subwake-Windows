use crate::error::Result;
#[cfg(not(any(windows, target_os = "macos")))]
use crate::error::Fault;
use subtle::ConstantTimeEq;

/// RFC 3174 SHA-1 digest (used exclusively for OneBot 11 X-Signature HMAC-SHA1).
pub(crate) fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xefcd_ab89;
    let mut h2: u32 = 0x98ba_dcfe;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xc3d2_e1f0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in msg.chunks_exact(64) {
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let mut a = h0;
        let mut b = h1;
        let mut c = h2;
        let mut d = h3;
        let mut e = h4;

        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a82_7999),
                20..=39 => (b ^ c ^ d, 0x6ed9_eba1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdc),
                _ => (b ^ c ^ d, 0xca62_c1d6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

/// RFC 2104 HMAC-SHA1.
pub(crate) fn hmac_sha1(key: &[u8], data: &[u8]) -> [u8; 20] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha1(key);
        block[..20].copy_from_slice(&hashed);
    } else {
        block[..key.len()].copy_from_slice(key);
    }

    let mut inner = Vec::with_capacity(64 + data.len());
    for byte in &block {
        inner.push(byte ^ 0x36);
    }
    inner.extend_from_slice(data);
    let inner_hash = sha1(&inner);

    let mut outer = [0u8; 64 + 20];
    for (idx, byte) in block.iter().enumerate() {
        outer[idx] = byte ^ 0x5c;
    }
    outer[64..].copy_from_slice(&inner_hash);
    sha1(&outer)
}

pub(crate) fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn hmac_sha1_hex(secret: &str, body: &[u8]) -> String {
    hex_lower(&hmac_sha1(secret.as_bytes(), body))
}

/// Verifies either `X-Signature: sha1=<hex>` or `Authorization: Bearer <secret>` in constant time.
pub(crate) fn verify_event_auth(
    secret: &str,
    body: &[u8],
    signature_header: Option<&str>,
    authorization_header: Option<&str>,
) -> bool {
    if secret.is_empty() {
        return false;
    }
    if let Some(sig) = signature_header
        && let Some(provided) = sig
            .trim()
            .strip_prefix("sha1=")
            .or_else(|| sig.trim().strip_prefix("SHA1="))
    {
        let provided_lower = provided.trim().to_ascii_lowercase();
        let expected = hmac_sha1_hex(secret, body);
        if provided_lower.len() == expected.len()
            && bool::from(provided_lower.as_bytes().ct_eq(expected.as_bytes()))
        {
            return true;
        }
    }
    if let Some(auth) = authorization_header
        && let Some(token) = auth.trim().strip_prefix("Bearer ")
    {
        let token = token.trim();
        if token.len() == secret.len() && bool::from(token.as_bytes().ct_eq(secret.as_bytes())) {
            return true;
        }
    }
    false
}

pub(crate) fn generate_secret() -> String {
    format!("{}{}", crate::types::id(), crate::types::id())
}

pub(crate) fn protect_secret(value: &str) -> Result<Vec<u8>> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        crate::provider::secret::protect(value)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = value;
        Err(Fault::invalid("Encrypted credential storage is unavailable on this platform"))
    }
}

pub(crate) fn unprotect_secret(blob: &[u8]) -> Result<String> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        crate::provider::secret::unprotect(blob)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = blob;
        Err(Fault::invalid("Encrypted credential storage is unavailable on this platform"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc2202_hmac_sha1_vectors() {
        // Test Case 1
        let key1 = [0x0bu8; 20];
        assert_eq!(
            hex_lower(&hmac_sha1(&key1, b"Hi There")),
            "b617318655057264e28bc0b6fb378c8ef146be00"
        );
        // Test Case 2
        assert_eq!(
            hex_lower(&hmac_sha1(b"Jefe", b"what do ya want for nothing?")),
            "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79"
        );
        // Test Case 6 (key > 64 bytes)
        let key6 = [0xaau8; 80];
        assert_eq!(
            hex_lower(&hmac_sha1(
                &key6,
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "aa4ae5e15272d00e95705637ce8a3b55ed402112"
        );
    }

    #[test]
    fn verify_signature_and_bearer() {
        let body = br#"{"post_type":"message"}"#;
        let sig = format!("sha1={}", hmac_sha1_hex("topsecret", body));
        assert!(verify_event_auth("topsecret", body, Some(&sig), None));
        assert!(verify_event_auth(
            "topsecret",
            body,
            None,
            Some("Bearer topsecret")
        ));
        assert!(!verify_event_auth("topsecret", body, Some("sha1=deadbeef"), None));
        assert!(!verify_event_auth("topsecret", body, None, Some("Bearer wrong")));
        assert!(!verify_event_auth("", body, Some(&sig), Some("Bearer ")));
    }
}
