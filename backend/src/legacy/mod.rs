mod models;
mod projects;

use crate::error::{Fault, Result};
use crate::files::workspace;
use crate::store::{Store, emit};
use crate::types::digest;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImportRequest {
    pub file: PathBuf,
    pub kind: Kind,
    pub expected_digest: Option<String>,
    #[serde(default)]
    pub preview: bool,
    // Older clients can send this flag. Credentials always require fresh entry.
    #[serde(default, rename = "include_credentials")]
    _include_credentials: bool,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Projects,
    Models,
}

#[derive(Serialize)]
struct Entry {
    name: String,
    status: &'static str,
    id: Option<String>,
    detail: String,
}

impl Entry {
    fn new(
        name: &str,
        status: &'static str,
        id: Option<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            name: name.into(),
            status,
            id,
            detail: detail.into(),
        }
    }
}

impl Store {
    pub async fn import_legacy(&self, request: ImportRequest) -> Result<Value> {
        if !request.file.is_absolute() {
            return Err(Fault::invalid(
                "choose an absolute old Subwake configuration file",
            ));
        }
        let ImportRequest {
            file,
            kind,
            preview,
            ..
        } = request;
        let (file, entries, preview_digest) = tokio::task::spawn_blocking(move || load(&file, kind))
            .await
            .map_err(Fault::internal)??;
        crate::imports::check_preview(request.expected_digest.as_deref(), &preview_digest)?;
        let mut tx = self.write().await?;
        let mut results = vec![];
        for (index, item) in entries.into_iter().enumerate() {
            let result = match kind {
                Kind::Projects => projects::apply(&mut tx, &self.root, &item, preview).await,
                Kind::Models => models::apply(&mut tx, &file, &item, preview).await,
            };
            match result {
                Ok(entry) => results.push(entry),
                Err(error)
                    if error.code == "invalid_request"
                        || error.code == "conflict"
                        || error.code == "not_found" =>
                {
                    results.push(Entry::new(
                        &format!("entry {}", index + 1),
                        "requires_configuration",
                        None,
                        error.message,
                    ))
                }
                Err(error) => return Err(error),
            }
        }
        if !preview {
            emit(
                &mut tx,
                "legacy.imported",
                json!({"kind":match kind{Kind::Projects=>"projects",Kind::Models=>"models"}}),
            )
            .await?;
            self.commit(tx).await?;
        }
        Ok(json!({"preview":preview,"preview_digest":preview_digest,"entries":results}))
    }
}

fn load(file: &Path, kind: Kind) -> Result<(PathBuf, Vec<Value>, String)> {
    let file =
        dunce::canonicalize(file).map_err(|_| Fault::missing("old Subwake configuration file"))?;
    let root = file
        .parent()
        .ok_or_else(|| Fault::invalid("old Subwake configuration has no parent directory"))?;
    let bytes = workspace::read_scoped(root, &file, 4 * 1024 * 1024)?;
    let value: Value =
        serde_json::from_slice(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes))
            .map_err(|_| Fault::invalid("invalid old Subwake JSON configuration"))?;
    let key = match kind {
        Kind::Projects => "projects",
        Kind::Models => "models",
    };
    let list = value
        .as_array()
        .or_else(|| value[key].as_array())
        .ok_or_else(|| Fault::invalid("expected an old Subwake projects or custom-models array"))?;
    if list.len() > 500 {
        return Err(Fault::invalid(
            "legacy import is limited to 500 entries per file",
        ));
    }
    let preview_digest = crate::imports::config_digest(&file, key, &bytes);
    Ok((file, list.clone(), preview_digest))
}

pub(super) fn source_key(file: &Path, name: &str) -> String {
    digest(format!("{}\0{name}", file.display()).as_bytes())
}

pub(super) async fn track(db: &mut SqliteConnection, key: &str, id: &str) -> Result<()> {
    sqlx::query("INSERT INTO legacy_imports(source_key,import_id) VALUES(?,?) ON CONFLICT(source_key) DO UPDATE SET import_id=excluded.import_id")
        .bind(key).bind(id).execute(db).await?;
    Ok(())
}
