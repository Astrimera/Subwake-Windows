use super::File;
use crate::error::Result;
use crate::provider::ContextFile;
use crate::store::Store;
use crate::types::Item;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::HashMap;

impl Store {
    pub async fn context_files(
        &self,
        chat: &str,
        history: &[Item],
        attach_images: bool,
    ) -> Result<HashMap<String, ContextFile>> {
        let mut result = HashMap::new();
        let mut bytes_left = 8 * 1024 * 1024;
        for item in history.iter().rev() {
            let files: Vec<&str> = match item {
                Item::User { files, .. } => files.iter().map(String::as_str).collect(),
                Item::Tool { output, .. } => output["artifact_files"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(serde_json::Value::as_str)
                    .collect(),
                _ => continue,
            };
            for id in files {
                if result.contains_key(id) {
                    continue;
                }
                let file = self.file(id).await?;
                if file.chat_id != chat && !self.shared_task_artifact(chat, item, &file).await? {
                    continue;
                }
                let image = if attach_images
                    && file.media_type.starts_with("image/")
                    && file.media_type != "image/svg+xml"
                    && file.bytes as usize <= bytes_left
                {
                    let content = self.file_bytes(&file).await?;
                    bytes_left -= content.len();
                    Some(format!(
                        "data:{};base64,{}",
                        file.media_type,
                        STANDARD.encode(content)
                    ))
                } else {
                    None
                };
                result.insert(
                    id.to_owned(),
                    ContextFile {
                        name: file.name,
                        media_type: file.media_type,
                        image,
                    },
                );
            }
        }
        Ok(result)
    }
    pub(crate) async fn shared_task_artifact(&self, chat: &str, item: &Item, file: &File) -> Result<bool> {
        let Item::Tool { name, output, .. } = item else {
            return Ok(false);
        };
        if name != "read_task_artifact" {
            return Ok(false);
        }
        let (Some(task_id), Some(run_id)) = (output["task_id"].as_str(), file.run_id.as_deref())
        else {
            return Ok(false);
        };
        if self.run(run_id).await?.task_id.as_deref() != Some(task_id) {
            return Ok(false);
        }
        let task = self.task(task_id).await?;
        Ok(chat == "top" || task.source_chat_id == chat || task.target_chat_id == chat)
    }
}
