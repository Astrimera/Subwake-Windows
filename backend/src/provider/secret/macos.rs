use crate::error::{Fault, Result};
use ring::aead::{self, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use security_framework::base::Error;
use security_framework::os::macos::keychain::SecKeychain;

const SERVICE: &str = "com.astrimera.subwake.credentials";
const ACCOUNT: &str = "database-encryption-key-v1";
const ENVELOPE: &[u8] = b"subwake-keychain-v1\0";
const ITEM_NOT_FOUND: i32 = -25300;
const DUPLICATE_ITEM: i32 = -25299;

fn keychain_error(error: Error) -> Fault {
    Fault::invalid(format!(
        "Subwake could not access the macOS Keychain (status {}). Unlock your login keychain and try again.",
        error.code()
    ))
}

fn encryption_key(bytes: &[u8]) -> Result<LessSafeKey> {
    UnboundKey::new(&aead::CHACHA20_POLY1305, bytes)
        .map(LessSafeKey::new)
        .map_err(|_| Fault::invalid("Subwake's Keychain encryption key is invalid"))
}

fn new_random_bytes<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Fault::internal("could not generate credential encryption material"))?;
    Ok(bytes)
}

fn key(create: bool) -> Result<LessSafeKey> {
    let keychain = SecKeychain::default().map_err(keychain_error)?;
    match keychain.find_generic_password(SERVICE, ACCOUNT) {
        Ok((stored, _)) => encryption_key(stored.as_ref()),
        Err(error) if create && error.code() == ITEM_NOT_FOUND => {
            let generated = new_random_bytes::<32>()?;
            // An insert cannot overwrite the key if another process just created it.
            match keychain.add_generic_password(SERVICE, ACCOUNT, &generated) {
                Ok(()) => encryption_key(&generated),
                Err(duplicate) if duplicate.code() == DUPLICATE_ITEM => {
                    let (stored, _) = keychain
                        .find_generic_password(SERVICE, ACCOUNT)
                        .map_err(keychain_error)?;
                    encryption_key(stored.as_ref())
                }
                Err(error) => Err(keychain_error(error)),
            }
        }
        Err(error) if error.code() == ITEM_NOT_FOUND => Err(Fault::invalid(
            "The Keychain key for this Subwake database is missing. Re-enter this credential.",
        )),
        Err(error) => Err(keychain_error(error)),
    }
}

fn seal(key: &LessSafeKey, value: &str) -> Result<Vec<u8>> {
    let nonce = new_random_bytes::<NONCE_LEN>()?;
    let mut encrypted = value.as_bytes().to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(ENVELOPE),
        &mut encrypted,
    )
    .map_err(|_| Fault::internal("could not encrypt the credential"))?;
    let mut output = Vec::with_capacity(ENVELOPE.len() + nonce.len() + encrypted.len());
    output.extend_from_slice(ENVELOPE);
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&encrypted);
    Ok(output)
}

fn open(key: &LessSafeKey, bytes: &[u8]) -> Result<String> {
    let (nonce, encrypted) = bytes
        .split_first_chunk::<NONCE_LEN>()
        .ok_or_else(|| Fault::invalid("stored credential is truncated"))?;
    let mut plaintext = encrypted.to_vec();
    let decoded = key
        .open_in_place(
            Nonce::assume_unique_for_key(*nonce),
            Aad::from(ENVELOPE),
            &mut plaintext,
        )
        .map_err(|_| Fault::invalid("this credential could not be decrypted; re-enter it"))?;
    String::from_utf8(decoded.to_vec())
        .map_err(|_| Fault::invalid("stored credential is not valid UTF-8"))
}

pub fn protect(value: &str) -> Result<Vec<u8>> {
    seal(&key(true)?, value)
}

pub fn unprotect(bytes: &[u8]) -> Result<String> {
    let body = bytes.strip_prefix(ENVELOPE).ok_or_else(|| {
        Fault::invalid("this credential was saved on a different platform; re-enter it")
    })?;
    open(&key(false)?, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelope_round_trips_and_rejects_tampering() {
        let key = encryption_key(&[1; 32]).unwrap();
        let encrypted = seal(&key, "凭据").unwrap();
        let body = encrypted.strip_prefix(ENVELOPE).unwrap();
        assert_eq!(open(&key, body).unwrap(), "凭据");
        assert_ne!(encrypted, seal(&key, "凭据").unwrap());
        assert!(open(&key, &body[..4]).is_err());
        let other_key = encryption_key(&[2; 32]).unwrap();
        assert!(open(&other_key, body).is_err());
        let mut changed = body.to_vec();
        changed[NONCE_LEN] ^= 1;
        assert!(open(&key, &changed).is_err());
        assert!(unprotect(b"legacy credential").is_err());
    }

    #[test]
    #[ignore = "requires an unlocked disposable default Keychain"]
    fn macos_keychain_round_trip() {
        let encrypted = protect("subwake-keychain-smoke").unwrap();
        assert_eq!(unprotect(&encrypted).unwrap(), "subwake-keychain-smoke");
    }
}
