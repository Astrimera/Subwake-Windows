use super::Store;
use crate::error::{Fault, Result};
use crate::files::File;
use crate::types::{Item, id};
use serde_json::Value;
use sqlx::{Sqlite, Transaction};
use std::collections::{BTreeSet, HashMap};
use std::io::Write;

#[derive(Default)]
pub(super) struct ForkFiles {
    files: HashMap<String, File>,
    staged: Vec<tempfile::TempDir>,
}

pub(super) fn artifact_ids(value: &Value, ids: &mut BTreeSet<String>) {
    if let Some(id) = value.get("file_id").and_then(Value::as_str) {
        ids.insert(id.into());
    }
    for key in ["file", "artifact"] {
        if let Some(id) = value[key]["id"].as_str() {
            ids.insert(id.into());
        }
    }
    for id in value["artifact_files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        ids.insert(id.into());
    }
}

pub(super) fn remap(value: &mut Value, files: &HashMap<String, File>) -> Result<()> {
    match value {
        Value::Array(values) => {
            for v in values {
                remap(v, files)?;
            }
        }
        Value::Object(object) => {
            for (key, v) in object.iter_mut() {
                match key.as_str() {
                    "file" | "artifact"
                        if v["id"].as_str().is_some_and(|id| files.contains_key(id)) =>
                    {
                        *v = serde_json::to_value(&files[v["id"].as_str().unwrap()])?;
                    }
                    "file_id" => {
                        if let Some(file) = v.as_str().and_then(|id| files.get(id)) {
                            *v = Value::String(file.id.clone());
                        }
                    }
                    "artifact_files" => {
                        if let Some(ids) = v.as_array_mut() {
                            for id in ids {
                                if let Some(f) = id.as_str().and_then(|s| files.get(s)) {
                                    *id = Value::String(f.id.clone());
                                }
                            }
                        }
                    }
                    _ => remap(v, files)?,
                }
            }
        }
        _ => (),
    }
    Ok(())
}

impl ForkFiles {
    pub async fn copy_for_message(
        &mut self,
        store: &Store,
        tx: &mut Transaction<'_, Sqlite>,
        source: &str,
        target: &str,
        item: &mut Item,
    ) -> Result<()> {
        let mut ids = BTreeSet::new();
        match &*item {
            Item::User { files, .. } => ids.extend(files.iter().cloned()),
            Item::Tool { output, .. } => artifact_ids(output, &mut ids),
            _ => return Ok(()),
        }
        for old in ids {
            if self.files.contains_key(&old) {
                continue;
            }
            let file = match store.file(&old).await {
                Err(e) if e.code == "not_found" && matches!(item, Item::Tool { .. }) => continue,
                other => other?,
            };
            if file.chat_id != source && !store.shared_task_artifact(source, item, &file).await? {
                return Err(Fault::conflict("source chat cannot share attachment"));
            }
            if crate::files::paths::relative(&file.name)? != file.name || file.name.contains('/') {
                return Err(Fault::invalid("invalid attachment filename"));
            }
            let bytes = store.file_bytes(&file).await?;
            let new_id = id();
            let dir = tempfile::Builder::new()
                .prefix(&new_id)
                .rand_bytes(0)
                .tempdir_in(store.root.join("files"))
                .map_err(Fault::internal)?;
            let mut out =
                std::fs::File::create_new(dir.path().join(&file.name)).map_err(Fault::internal)?;
            out.write_all(&bytes).map_err(Fault::internal)?;
            out.sync_all().map_err(Fault::internal)?;
            self.staged.push(dir);
            let fresh: File = sqlx::query_as(
                "INSERT INTO files(id,chat_id,run_id,name,media_type,bytes,sha256,workspace_path,created_at)
                 VALUES(?,?,NULL,?,?,?,?,NULL,?) RETURNING *",
            ).bind(&new_id).bind(target).bind(&file.name).bind(&file.media_type).bind(file.bytes)
                .bind(&file.sha256).bind(file.created_at).fetch_one(&mut **tx).await?;
            self.files.insert(old, fresh);
        }
        match item {
            Item::User { files, .. } => {
                for id in files {
                    *id = self.files[id].id.clone();
                }
            }
            Item::Tool { output, .. } => remap(output, &self.files)?,
            _ => (),
        }
        Ok(())
    }

    pub fn commit(self) {
        for dir in self.staged {
            let _retained = dir.keep();
        }
    }
}
