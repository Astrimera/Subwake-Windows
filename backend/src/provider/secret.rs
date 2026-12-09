use crate::error::{Fault, Result};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::{protect, unprotect};

pub(crate) const fn supported() -> bool {
    cfg!(any(windows, target_os = "macos"))
}

pub fn validate_env(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 128
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(Fault::invalid(
            "invalid credential environment variable name",
        ));
    }
    Ok(())
}

pub fn read_env(name: &str) -> Result<String> {
    validate_env(name)?;
    let value = std::env::var(name)
        .map_err(|_| Fault::invalid(format!("credential {name} is unavailable")))?;
    if value.trim().is_empty() {
        return Err(Fault::invalid(format!("credential {name} is empty")));
    }
    Ok(value)
}

#[cfg(windows)]
fn crypt(bytes: &[u8], decrypt: bool) -> Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // DPAPI reads input and allocates the returned buffer with LocalAlloc.
    let ok = unsafe {
        if decrypt {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 || output.pbData.is_null() {
        return Err(Fault::invalid(
            "the current Windows user could not access the stored credential",
        ));
    }
    // Both the buffer and length are valid until LocalFree.
    let value = unsafe {
        let bytes = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = bytes.to_vec();
        bytes.fill(0);
        LocalFree(output.pbData.cast());
        result
    };
    Ok(value)
}

#[cfg(windows)]
pub fn protect(value: &str) -> Result<Vec<u8>> {
    crypt(value.as_bytes(), false)
}

#[cfg(windows)]
pub fn unprotect(bytes: &[u8]) -> Result<String> {
    String::from_utf8(crypt(bytes, true)?)
        .map_err(|_| Fault::invalid("stored credential is not valid UTF-8"))
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn protect(_value: &str) -> Result<Vec<u8>> {
    Err(Fault::invalid("use api_key_env on this platform"))
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn unprotect(_bytes: &[u8]) -> Result<String> {
    Err(Fault::invalid(
        "this credential belongs to a Windows user; configure api_key_env",
    ))
}
