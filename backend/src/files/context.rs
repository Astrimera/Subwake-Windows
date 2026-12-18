use super::File;
use crate::error::Result;
use crate::provider::ContextFile;
use crate::store::Store;
use crate::types::Item;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::HashMap;

pub(crate) const MAX_TOOL_CONTEXT_IMAGES: usize = 12;

impl Store {
    pub async fn context_files(
        &self,
        chat: &str,
        history: &[Item],
        attach_images: bool,
    ) -> Result<HashMap<String, ContextFile>> {
        let mut result = HashMap::new();
        let mut bytes_left = 8 * 1024 * 1024;
        let mut tool_images_left = MAX_TOOL_CONTEXT_IMAGES;
        for item in history.iter().rev() {
            let (is_tool, files): (bool, Vec<&str>) = match item {
                Item::User { files, .. } => (false, files.iter().map(String::as_str).collect()),
                Item::Tool { output, .. } => (
                    true,
                    output["artifact_files"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(serde_json::Value::as_str)
                        .collect(),
                ),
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
                    && (!is_tool || tool_images_left > 0)
                    && file.media_type.starts_with("image/")
                    && file.media_type != "image/svg+xml"
                    && file.bytes as usize <= bytes_left
                {
                    let content = self.file_bytes(&file).await?;
                    bytes_left -= content.len();
                    if is_tool {
                        tool_images_left -= 1;
                    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Minimal valid 1x1 PNG signature bytes recognized by `raster_media`
    const PNG_BYTES: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, b'I', b'H', b'D', b'R',
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    ];

    #[tokio::test]
    async fn caps_tool_screenshot_images_to_most_recent_limit_while_preserving_user_images() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let store = Store::open(root).await.unwrap();

        let user_img = store
            .store_file("top", None, "user.png".into(), None, PNG_BYTES.to_vec())
            .await
            .unwrap();
        let total = MAX_TOOL_CONTEXT_IMAGES + 2;
        let mut tool_imgs = Vec::new();
        for i in 0..total {
            let f = store
                .store_file("top", None, format!("shot-{i}.png"), None, PNG_BYTES.to_vec())
                .await
                .unwrap();
            tool_imgs.push(f.id);
        }

        let mut history = vec![Item::User {
            text: "inspect".into(),
            files: vec![user_img.id.clone()],
            injected_prefix: None,
        }];
        for (i, fid) in tool_imgs.iter().enumerate() {
            history.push(Item::Tool {
                call_id: format!("c{i}"),
                name: "computer_use".into(),
                output: json!({"ok": true, "artifact_files": [fid]}),
            });
        }

        let files = store.context_files("top", &history, true).await.unwrap();
        // User image is always preserved
        assert!(files[&user_img.id].image.is_some());
        // Oldest 2 tool screenshots are omitted from inline image bytes
        assert!(files[&tool_imgs[0]].image.is_none());
        assert!(files[&tool_imgs[1]].image.is_none());
        // Most recent MAX_TOOL_CONTEXT_IMAGES tool screenshots are attached
        for fid in &tool_imgs[2..] {
            assert!(files[fid].image.is_some());
        }
    }
}
