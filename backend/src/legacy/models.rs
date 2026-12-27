use super::{Entry, source_key, track};
use crate::error::{Fault, Result};
use crate::provider::registry::{default_reasoning_efforts, import_model};
use crate::store::emit;
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::path::Path;

const REASONING_EFFORT_ORDER: [&str; 8] = [
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

fn normalize_effort(raw: &str) -> String {
    let value = raw.trim();
    let key = value.to_ascii_lowercase();
    match key.as_str() {
        "off" | "disabled" | "no-reasoning" | "no_reasoning" => "none".into(),
        "very_low" | "very-low" | "min" => "minimal".into(),
        "normal" | "standard" | "balanced" => "medium".into(),
        "very_high" | "very-high" | "extra_high" | "extra-high" => "xhigh".into(),
        "maximum" => "max".into(),
        "extreme" => "ultra".into(),
        _ => value.to_owned(),
    }
}

fn imported_efforts(item: &Value) -> Vec<String> {
    let values = item["efforts"]
        .as_array()
        .map(|values| values.as_slice())
        .unwrap_or(&[]);
    let mut unique = Vec::new();
    for value in values {
        let Some(value) = value.as_str().map(normalize_effort).filter(|value| !value.is_empty()) else {
            continue;
        };
        if !unique.contains(&value) {
            unique.push(value);
        }
    }
    if unique.is_empty() {
        return default_reasoning_efforts();
    }

    let mut ordered = Vec::with_capacity(unique.len());
    for level in REASONING_EFFORT_ORDER {
        if unique.iter().any(|value| value == level) {
            ordered.push(level.into());
        }
    }
    for value in unique {
        if !ordered.contains(&value) {
            ordered.push(value);
        }
    }
    ordered
}


pub(super) async fn apply(
    db: &mut SqliteConnection,
    file: &Path,
    item: &Value,
    preview: bool,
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
    let route = url.trim_end_matches('/');
    let wire = match item["protocol"].as_str().or_else(|| item["wire"].as_str()) {
        Some("anthropic_messages") => "anthropic",
        Some("gemini_generate_content") => "gemini",
        Some(protocol) => protocol,
        None if route.ends_with("/chat/completions") => "chat_completions",
        None if route.ends_with("/messages") => "anthropic",
        None if route.ends_with(":generateContent") || route.ends_with(":streamGenerateContent")
            || route.ends_with(":streamGenerateContent?alt=sse") => "gemini",
        None => "responses",
    };
    let fingerprint = format!(
        "model\0{}\0{url}\0{wire}\0{model}",
        item["id"].as_str().unwrap_or_default()
    );
    let source = source_key(file, &fingerprint);
    let existing:Option<String>=sqlx::query_scalar("SELECT l.import_id FROM legacy_imports l JOIN models m ON m.id=l.import_id WHERE l.source_key=?")
        .bind(&source).fetch_optional(&mut *db).await?;
    // Only show the origin: a legacy URL may carry a secret in its path.
    // Users can distinguish two endpoints even if the display names match.
    let origin = reqwest::Url::parse(url)
        .map_err(|_| Fault::invalid("legacy model URL is invalid"))?
        .origin()
        .ascii_serialization();
    let detail = format!("{model} · {origin}");
    if existing.is_some() {
        return Ok(Entry::new(
            name,
            "already_imported",
            existing,
            detail,
        ));
    }
    // Legacy credential blobs authenticate the Windows user, not the model endpoint.
    let needs_key = item["credential"].as_str().is_some_and(|v| !v.is_empty())
        || item["api_key_env"].as_str().is_some_and(|v| !v.is_empty());
    let spec = json!({"name":name,"model":model,"url":url,"wire":wire,
        "context_tokens":item["context_window"].as_u64().unwrap_or(272_000),
        "efforts":imported_efforts(item),
        "image_input":item["vision"].as_bool().unwrap_or(true),"input_price":item["input_price"],"output_price":item["output_price"],
        "stream":item["stream"].as_bool().unwrap_or(true),
    });
    let stored = import_model(db, spec, preview).await?;
    if let Some(id) = &stored {
        track(db, &source, id).await?;
        emit(db, "model.saved", json!({"id":id})).await?;
    }
    let status = if needs_key {
        "requires_credential"
    } else if preview {
        "ready"
    } else {
        "imported"
    };
    Ok(Entry::new(name, status, stored, detail))
}
