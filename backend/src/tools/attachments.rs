use super::{required, tasks::allowed_task};
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::Chat;
use serde_json::{Value, json};

pub async fn read(store: &Store, chat: &Chat, name: &str, args: &Value) -> Result<Value> {
    let file = store.file(required(args, "file_id")?).await?;
    if name == "read_task_artifact" {
        let task = allowed_task(store, chat, required(args, "task_id")?).await?;
        let id = file
            .run_id
            .as_deref()
            .ok_or_else(|| Fault::missing("published task artifact"))?;
        if store.run(id).await?.task_id.as_deref() != Some(&task.id) {
            return Err(Fault::missing("published task artifact"));
        }
    } else if file.chat_id != chat.id && !store.global_permissions().await?.full_access {
        return Err(Fault::missing("file in this chat"));
    }
    let text = if file.media_type == "image/svg+xml" {
        let document = store.read_svg(&file.id, None).await?;
        document["text"].as_str().map(str::to_owned)
    } else if file.media_type.starts_with("image/") {
        return Ok(
            json!({"ok":true,"file":file,"task_id":args["task_id"],"artifact_files":[file.id],
            "text":null,"reason":"image bytes are attached when supported by the model and image budget"}),
        );
    } else {
        String::from_utf8(store.file_bytes(&file).await?)
            .ok()
            .filter(|text| !text.contains('\0'))
    };
    if let Some(text) = text.as_deref() {
        let offset = args["offset"].as_u64().unwrap_or(0).min(text.len() as u64) as usize;
        let start = text.floor_char_boundary(offset);
        let max = args["max_bytes"]
            .as_u64()
            .unwrap_or(12 * 1024)
            .clamp(256, 32 * 1024) as usize;
        let end = text.floor_char_boundary((start + max).min(text.len()));
        return Ok(
            json!({"ok":true,"file":file,"task_id":args["task_id"],"text":&text[start..end],"offset":start,
            "next_offset":(end < text.len()).then_some(end)}),
        );
    }
    Ok(json!({"ok":true,"file":file,"text":null,"reason":"file has no UTF-8 text representation"}))
}
