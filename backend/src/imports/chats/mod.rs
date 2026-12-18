mod formats;
mod gemini;
mod jsonl;

use super::{read_file, utf8};
use crate::error::{Fault, Result};
use crate::store::{ChatMode, NewChat, Store, event, insert_chat, insert_message};
use crate::types::{Item, digest, now};
use formats::{Format, Transcript, Turn};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::path::PathBuf;

pub const FORMATS: &[&str] = &[
    "portable_json",
    "codex_jsonl",
    "claude_jsonl",
    "opencode_json",
    "gemini_session",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChatImport {
    pub files: Vec<PathBuf>,
    pub expected_digests: Option<Vec<String>>,
    #[serde(default)]
    pub format: Format,
    pub project_id: Option<String>,
    #[serde(default)]
    pub preview: bool,
}

#[derive(Serialize)]
struct Receipt {
    file: String,
    source_digest: Option<String>,
    title: Option<String>,
    format: Option<Format>,
    status: &'static str,
    chat_id: Option<String>,
    message_count: usize,
    skipped_records: usize,
    detail: Option<String>,
}

impl Store {
    pub async fn import_chats(&self, request: ChatImport) -> Result<Value> {
        if !(1..=16).contains(&request.files.len()) {
            return Err(Fault::invalid("select 1 to 16 transcript files"));
        }
        if let Some(project) = &request.project_id {
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM projects WHERE id=?)")
                    .bind(project)
                    .fetch_one(&self.pool)
                    .await?;
            if !exists {
                return Err(Fault::missing("project"));
            }
        }
        let mut entries = Vec::with_capacity(request.files.len());
        let context = serde_json::to_string(&(request.format, &request.project_id))?;
        for file in request.files {
            let name = file
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let format = request.format;
            let context = context.clone();
            let expected = request.expected_digests.as_ref();
            let parsed = tokio::task::spawn_blocking(move || {
                let (path, bytes) = read_file(&file, 64 * 1024 * 1024)?;
                let identity = super::config_digest(&path, &context, &bytes);
                formats::parse(utf8(&bytes)?, format).map(|transcript| (identity, transcript))
            })
            .await
            .map_err(Fault::internal)?;
            let receipt = match parsed {
                Ok((identity, transcript)) => {
                    // Batch import is per-file. Keep valid entries even if
                    // another source changed after the user reviewed it.
                    let changed = !request.preview && expected.is_some_and(|ids| !ids.contains(&identity));
                    let mut receipt = self.import_chat(
                        name,
                        transcript,
                        request.project_id.as_deref(),
                        request.preview || changed,
                    )
                    .await?;
                    if changed {
                        receipt.status = "changed";
                        receipt.chat_id = None;
                    } else {
                        receipt.source_digest = Some(identity);
                    }
                    receipt
                }
                Err(error) => Receipt {
                    file: name,
                    source_digest: None,
                    title: None,
                    format: None,
                    status: "requires_configuration",
                    chat_id: None,
                    message_count: 0,
                    skipped_records: 0,
                    detail: Some(error.message),
                },
            };
            entries.push(receipt);
        }
        Ok(json!({"preview":request.preview,"entries":entries}))
    }

    async fn import_chat(
        &self,
        file: String,
        transcript: Transcript,
        project: Option<&str>,
        preview: bool,
    ) -> Result<Receipt> {
        let key = digest(&serde_json::to_vec(&(
            transcript.format,
            &transcript.source_id,
            project,
            &transcript.turns,
        ))?);
        let mut receipt = Receipt {
            file,
            source_digest: None,
            title: Some(transcript.title),
            format: Some(transcript.format),
            status: "ready",
            chat_id: None,
            message_count: transcript.turns.len(),
            skipped_records: transcript.skipped,
            detail: None,
        };
        if preview {
            receipt.chat_id = existing(&mut *self.pool.acquire().await?, &key).await?;
            if receipt.chat_id.is_some() {
                receipt.status = "already_imported";
            }
            return Ok(receipt);
        }

        let mut tx = self.write().await?;
        if let Some(id) = existing(&mut tx, &key).await? {
            receipt.chat_id = Some(id);
            receipt.status = "already_imported";
            return Ok(receipt);
        }
        let chat = insert_chat(
            &mut tx,
            NewChat {
                title: receipt.title.clone(),
                project_id: project.map(str::to_owned),
                mode: ChatMode::Quick,
                ..NewChat::default()
            },
            None,
        )
        .await?;
        let mut last_seq = 0;
        for turn in transcript.turns {
            let created_at = timestamp(&mut tx, &turn).await?;
            let item = match turn.role {
                formats::Role::User => Item::User {
                    text: turn.text,
                    files: vec![],
                    injected_prefix: None,
                },
                formats::Role::Assistant => Item::Assistant {
                    text: turn.text,
                    calls: vec![],
                    provider_items: vec![],
                },
            };
            last_seq = insert_message(&mut tx, &chat.id, None, &item, created_at).await?;
        }
        sqlx::query("UPDATE chats SET read_seq=? WHERE id=?")
            .bind(last_seq)
            .bind(&chat.id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO chat_imports(source_key,chat_id) VALUES(?,?)")
            .bind(key)
            .bind(&chat.id)
            .execute(&mut *tx)
            .await?;
        event(
            &mut tx,
            "chat.imported",
            Some(&chat.id),
            None,
            None,
            json!({
                "format":receipt.format,"message_count":receipt.message_count,
            }),
        )
        .await?;
        self.commit(tx).await?;
        receipt.status = "imported";
        receipt.chat_id = Some(chat.id);
        Ok(receipt)
    }
}

async fn existing(db: &mut SqliteConnection, key: &str) -> Result<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT chat_id FROM chat_imports WHERE source_key=?")
            .bind(key)
            .fetch_optional(db)
            .await?,
    )
}

async fn timestamp(db: &mut SqliteConnection, turn: &Turn) -> Result<i64> {
    let Some(value) = &turn.timestamp else {
        return Ok(now());
    };
    if let Some(millis) = value.as_i64().filter(|n| *n > 0) {
        return Ok(millis);
    }
    if let Some(iso) = value.as_str().filter(|s| s.len() <= 40) {
        let millis: Option<i64> =
            sqlx::query_scalar("SELECT CAST(round(unixepoch(?, 'subsec') * 1000) AS INTEGER)")
                .bind(iso)
                .fetch_one(db)
                .await?;
        return Ok(millis.unwrap_or_else(now));
    }
    Ok(now())
}
