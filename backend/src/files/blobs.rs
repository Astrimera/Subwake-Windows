use super::{paths, workspace::read_scoped};
use crate::error::{Fault, Result};
use crate::store::{
    Store, emit,
    paging::{Cursor, Page},
};
use crate::types::{Chat, Run, digest, id, now};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;
use tokio::io::AsyncWriteExt;

const FILE_LIMIT: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, sqlx::FromRow)]
pub struct File {
    pub id: String,
    pub chat_id: String,
    pub run_id: Option<String>,
    pub name: String,
    pub media_type: String,
    pub bytes: i64,
    pub sha256: String,
    pub workspace_path: Option<String>,
    pub created_at: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Upload {
    pub name: String,
    pub data_base64: String,
}

impl Store {
    pub(super) fn blob_path(&self, id: &str) -> PathBuf {
        self.root.join("files").join(id)
    }

    pub async fn file(&self, id: &str) -> Result<File> {
        sqlx::query_as("SELECT * FROM files WHERE id=?")
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or_else(|| Fault::missing("file"))
    }

    pub(crate) async fn message_files(&self, chat: &str, ids: &[&str]) -> Result<Vec<File>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        Ok(sqlx::query_as(
            "SELECT * FROM files WHERE chat_id=? AND id IN (SELECT value FROM json_each(?))",
        )
        .bind(chat)
        .bind(serde_json::to_string(ids)?)
        .fetch_all(&self.pool)
        .await?)
    }

    pub async fn files(&self, chat: &str, cursor: Option<&str>, limit: i64) -> Result<Page<File>> {
        let key = Cursor::decode(cursor)?;
        let limit = limit.clamp(1, 300);
        let rows = sqlx::query_as(
            "SELECT * FROM files WHERE chat_id=? AND (? IS NULL OR (-created_at,id) > (?,?))
             ORDER BY created_at DESC,id LIMIT ?",
        )
        .bind(chat)
        .bind(cursor)
        .bind(key.as_ref().map(|key| key.1))
        .bind(key.as_ref().map(|key| key.2.as_str()))
        .bind(limit + 1)
        .fetch_all(&self.pool)
        .await?;
        Page::from_rows(rows, limit, |row: &File| {
            Cursor(0, -row.created_at, row.id.clone())
        })
    }

    pub(crate) fn attachment_path(&self, file: &File) -> PathBuf {
        self.blob_path(&file.id).join(&file.name)
    }

    pub async fn file_bytes(&self, file: &File) -> Result<Vec<u8>> {
        let path = self.attachment_path(file);
        let root = self.root.clone();
        let data = tokio::task::spawn_blocking(move || read_scoped(&root, &path, FILE_LIMIT))
            .await
            .map_err(Fault::internal)??;
        if digest(&data) != file.sha256 {
            return Err(Fault::conflict("stored file content changed"));
        }
        Ok(data)
    }

    pub async fn upload(&self, chat: &str, upload: Upload) -> Result<File> {
        self.chat(chat).await?;
        let name = paths::relative(&upload.name)?;
        if name.contains('/') || name.len() > 240 {
            return Err(Fault::invalid("attachment name must be a filename"));
        }
        let content = STANDARD
            .decode(upload.data_base64)
            .map_err(|_| Fault::invalid("invalid base64 attachment"))?;
        self.store_file(chat, None, name, None, content).await
    }

    pub async fn publish(&self, chat: &Chat, run: Option<&Run>, path: &str) -> Result<File> {
        let root = self.workspace(chat).await?;
        self.publish_from(chat, run, path, &root, true).await
    }

    pub(crate) async fn publish_from(
        &self,
        chat: &Chat,
        run: Option<&Run>,
        path: &str,
        root: &std::path::Path,
        in_project: bool,
    ) -> Result<File> {
        let logical = paths::relative(path)?;
        let resolved = paths::existing(root, &logical)?;
        let root = root.to_owned();
        let name = logical.rsplit('/').next().unwrap().to_owned();
        let content =
            tokio::task::spawn_blocking(move || read_scoped(&root, &resolved, FILE_LIMIT))
                .await
                .map_err(Fault::internal)??;
        self.store_file(
            &chat.id,
            run.map(|run| run.id.as_str()),
            name,
            in_project.then_some(logical),
            content,
        )
        .await
    }

    pub(crate) async fn store_file(
        &self,
        chat: &str,
        run: Option<&str>,
        name: String,
        path: Option<String>,
        content: Vec<u8>,
    ) -> Result<File> {
        if content.len() > FILE_LIMIT {
            return Err(Fault::invalid("file exceeds 16 MiB"));
        }
        let id = id();
        let directory = self.blob_path(&id);
        tokio::fs::create_dir(&directory)
            .await
            .map_err(Fault::internal)?;
        let destination = directory.join(&name);
        let sha = digest(&content);
        let media_type = media(&name, &content);
        let bytes = content.len() as i64;
        let result = async {
            let mut blob = tokio::fs::File::create_new(&destination).await.map_err(Fault::internal)?;
            blob.write_all(&content).await.map_err(Fault::internal)?;
            blob.sync_all().await.map_err(Fault::internal)?;
            drop(blob);
            let mut tx = self.write().await?;
            let file: File = sqlx::query_as("INSERT INTO files(id,chat_id,run_id,name,media_type,bytes,sha256,workspace_path,created_at)
                VALUES(?,?,?,?,?,?,?,?,?) RETURNING *").bind(&id).bind(chat).bind(run).bind(&name)
                .bind(media_type).bind(bytes).bind(sha).bind(path).bind(now()).fetch_one(&mut *tx).await?;
            emit(&mut tx, "file.available", json!({"id":id,"chat_id":chat,"run_id":run})).await?;
            self.commit(tx).await?;
            Ok(file)
        }.await;
        if result.is_err() {
            let _ = tokio::fs::remove_file(destination).await;
            let _ = tokio::fs::remove_dir(directory).await;
        }
        result
    }
}

pub(crate) fn raster_media(content: &[u8]) -> Option<&'static str> {
    Some(if content.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if content.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if content.starts_with(b"GIF87a") || content.starts_with(b"GIF89a") {
        "image/gif"
    } else if content.starts_with(b"RIFF") && content.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        return None;
    })
}

fn av_media(name: &str, data: &[u8]) -> Option<&'static str> {
    // Require both the expected extension and a container signature. A renamed
    // document must not turn into an upload to a provider's media endpoint.
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    let iso = data.get(4..8) == Some(b"ftyp");
    let webm = data.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]);
    match ext.as_str() {
        "wav" if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WAVE") => Some("audio/wav"),
        "mp3" if data.starts_with(b"ID3") || matches!(data, [0xff, b, ..] if b & 0xe0 == 0xe0) => Some("audio/mpeg"),
        "m4a" if iso => Some("audio/mp4"),
        "opus" | "ogg" | "oga" if data.starts_with(b"OggS") => Some("audio/ogg"),
        "weba" if webm => Some("audio/webm"),
        "webm" if webm => {
            let header = &data[..data.len().min(65536)];
            if header.windows(2).any(|s| s == b"A_") && !header.windows(2).any(|s| s == b"V_") {
                Some("audio/webm")
            } else {
                Some("video/webm")
            }
        }
        "mp4" | "m4v" if iso => Some("video/mp4"),
        "mov" if iso => Some("video/quicktime"),
        _ => None,
    }
}

fn media(name: &str, content: &[u8]) -> String {
    let kind = if let Some(kind) = raster_media(content).or_else(|| av_media(name, content)) { kind } else if name.to_ascii_lowercase().ends_with(".svg") {
        "image/svg+xml"
    } else if mime_guess::from_path(name)
        .first_raw()
        .is_some_and(|mime| mime.starts_with("text/"))
        && std::str::from_utf8(content).is_ok()
    {
        "text/plain"
    } else {
        "application/octet-stream"
    };
    kind.into()
}
