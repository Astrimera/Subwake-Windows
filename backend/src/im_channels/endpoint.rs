use crate::error::{Fault, Result};
use reqwest::Url;
use sqlx::SqliteConnection;
use std::path::Path;

pub(super) fn display(endpoint: &str) -> Result<String> {
    let url = Url::parse(endpoint).map_err(|_| Fault::invalid("invalid IM endpoint"))?;
    Ok(format!("{}/…", url.origin().ascii_serialization()))
}

#[cfg(windows)]
pub(super) fn seal(_: &Path, endpoint: &str) -> Result<Vec<u8>> {
    crate::provider::secret::protect(endpoint)
}

#[cfg(windows)]
pub(super) fn open(_: &Path, envelope: &[u8]) -> Result<String> {
    crate::provider::secret::unprotect(envelope)
}

// Unix does not provide DPAPI. Keep the encryption key outside SQLite and
// restricted to the owner. An offline copy of the database omits the key.
#[cfg(unix)]
mod unix {
    use super::*;
    use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
    use ring::rand::{SecureRandom, SystemRandom};
    use std::fs::{File, OpenOptions};
    use std::io::{Read, Write};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    fn key(root: &Path, create: bool) -> Result<LessSafeKey> {
        let path = root.join(".im-endpoint-key");
        if create && !path.try_exists().map_err(Fault::internal)? {
            let mut bytes = [0u8; 32];
            SystemRandom::new()
                .fill(&mut bytes)
                .map_err(|_| Fault::internal("OS randomness unavailable"))?;
            let mut file = tempfile::NamedTempFile::new_in(root).map_err(Fault::internal)?;
            file.write_all(&bytes).map_err(Fault::internal)?;
            file.as_file().sync_all().map_err(Fault::internal)?;
            match file.persist_noclobber(&path) {
                Ok(_) => File::open(root)
                    .and_then(|d| d.sync_all())
                    .map_err(Fault::internal)?,
                Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(e) => return Err(Fault::internal(e.error)),
            }
        }
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(|_| Fault::invalid("IM endpoint encryption key unavailable"))?;
        let meta = file.metadata().map_err(Fault::internal)?;
        if !meta.is_file()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o077 != 0
            || meta.len() != 32
        {
            return Err(Fault::invalid(
                "invalid owner, permissions or size for IM endpoint encryption key",
            ));
        }
        let mut bytes = [0u8; 32];
        file.read_exact(&mut bytes).map_err(Fault::internal)?;
        let key = UnboundKey::new(&AES_256_GCM, &bytes)
            .map_err(|_| Fault::invalid("invalid IM endpoint key"))?;
        Ok(LessSafeKey::new(key))
    }

    pub(in crate::im_channels) fn seal(root: &Path, endpoint: &str) -> Result<Vec<u8>> {
        let mut iv = [0u8; 12];
        SystemRandom::new()
            .fill(&mut iv)
            .map_err(|_| Fault::internal("OS randomness unavailable"))?;
        let mut data = endpoint.as_bytes().to_vec();
        key(root, true)?
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(iv),
                Aad::from(b"subwake.im.v1"),
                &mut data,
            )
            .map_err(|_| Fault::invalid("could not protect IM endpoint"))?;
        Ok([iv.as_slice(), data.as_slice()].concat())
    }

    pub(in crate::im_channels) fn open(root: &Path, envelope: &[u8]) -> Result<String> {
        let (iv, ciphertext) = envelope
            .split_at_checked(12)
            .ok_or_else(|| Fault::invalid("invalid IM endpoint"))?;
        let mut bytes = ciphertext.to_vec();
        let value = key(root, false)?
            .open_in_place(
                Nonce::try_assume_unique_for_key(iv)
                    .map_err(|_| Fault::invalid("invalid IM endpoint nonce"))?,
                Aad::from(b"subwake.im.v1"),
                &mut bytes,
            )
            .map_err(|_| Fault::invalid("could not unlock IM endpoint"))?;
        String::from_utf8(value.to_vec()).map_err(|_| Fault::invalid("invalid IM endpoint"))
    }
}
#[cfg(unix)]
pub(super) use unix::{open, seal};

pub(crate) async fn upgrade_endpoints(db: &mut SqliteConnection, root: &Path) -> Result<()> {
    sqlx::query("ALTER TABLE im_channels ADD COLUMN endpoint_blob BLOB")
        .execute(&mut *db)
        .await?;
    let rows: Vec<(String, String)> = sqlx::query_as("SELECT id,endpoint_url FROM im_channels")
        .fetch_all(&mut *db)
        .await?;
    if !rows.is_empty() {
        sqlx::query("INSERT OR REPLACE INTO preferences(key,value) VALUES('v14_reclaim_credential_pages','1')")
            .execute(&mut *db).await?;
    }
    for (id, url) in rows {
        sqlx::query("UPDATE im_channels SET endpoint_url=?,endpoint_blob=? WHERE id=?")
            .bind(display(&url)?)
            .bind(seal(root, &url)?)
            .bind(id)
            .execute(&mut *db)
            .await?;
    }
    Ok(())
}
