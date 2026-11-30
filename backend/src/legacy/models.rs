use super::{Entry, source_key, track};
use crate::error::{Fault, Result};
use crate::provider::{registry::import_model, secret};
use crate::store::emit;
use crate::types::nonempty;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::path::Path;

pub(super) async fn apply(
    db: &mut SqliteConnection,
    file: &Path,
    item: &Value,
    preview: bool,
    include_credentials: bool,
) -> Result<Entry> {
    let model = item["model"]
        .as_str()
        .ok_or_else(|| Fault::invalid("legacy model ID is missing"))?;
    let name = item["name"]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .unwrap_or(model);
    let url = item["url"]
        .as_str()
        .ok_or_else(|| Fault::invalid("legacy model URL is missing"))?;
    let wire = item["protocol"].as_str().unwrap_or(
        if url.trim_end_matches('/').ends_with("/chat/completions") {
            "chat_completions"
        } else {
            "responses"
        },
    );
    let fingerprint = format!(
        "model\0{}\0{url}\0{wire}\0{model}",
        item["id"].as_str().unwrap_or_default()
    );
    let source = source_key(file, &fingerprint);
    let existing:Option<String>=sqlx::query_scalar("SELECT l.import_id FROM legacy_imports l JOIN models m ON m.id=l.import_id WHERE l.source_key=?")
        .bind(&source).fetch_optional(&mut *db).await?;
    if existing.is_some() {
        return Ok(Entry::new(
            name,
            "already_imported",
            existing,
            "preserved current Subwake entry",
        ));
    }
    let encrypted = item["credential"].as_str().filter(|text| !text.is_empty());
    let mut detail = "registered without probing the upstream".to_owned();
    let selected = if let Some(encoded) = encrypted {
        if !include_credentials {
            detail = "enter the upstream API key in Subwake after import".into();
            None
        } else if preview {
            detail =
                "encrypted key will be checked under the current Windows user when applied".into();
            None
        } else {
            let bytes = STANDARD
                .decode(encoded)
                .map_err(|_| Fault::invalid("invalid protected legacy API key"))?;
            if bytes.len() > 32 * 1024 {
                return Err(Fault::invalid("protected legacy key is too large"));
            }
            let plaintext = secret::unprotect(&bytes)?;
            nonempty(&plaintext, 8192, "legacy API key")?;
            detail = "copied encrypted API key to Subwake storage".into();
            Some(secret::protect(&plaintext)?)
        }
    } else {
        None
    };
    let spec = json!({"name":name,"model":model,"url":url,"wire":wire,
        "context_tokens":item["context_window"].as_u64().unwrap_or(32_768),
        "efforts":item["efforts"].as_array().cloned().unwrap_or_default(),
        "image_input":item["vision"]==true,"input_price":item["input_price"],"output_price":item["output_price"],
        "stream":item["stream"].as_bool().unwrap_or(true),
    });
    let stored = import_model(db, spec, selected, preview).await?;
    if let Some(id) = &stored {
        track(db, &source, id).await?;
        emit(db, "model.saved", json!({"id":id})).await?;
    }
    let status = if encrypted.is_some() && !include_credentials {
        "requires_credential"
    } else if preview {
        "ready"
    } else {
        "imported"
    };
    Ok(Entry::new(name, status, stored, detail))
}
