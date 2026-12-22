use super::File;
use crate::error::Result;
use crate::provider::ContextFile;
use crate::store::Store;
use crate::types::Item;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::HashMap;

pub(crate) const MAX_TOOL_CONTEXT_IMAGES: usize = 12;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

/// Plan the visible frames before reading any image bytes. Replaying a trailing
/// window one frame at a time changes an old tool result on every new capture.
/// Instead grow a batch by appending, keeping one comparison frame on rollover.
/// The plan is derived from history, so a reconnect needs no in-memory cursor.
#[derive(Default)]
struct ToolImages {
    frames: Vec<(usize, usize, bool)>,
    bytes: usize,
}

impl ToolImages {
    fn push(&mut self, index: usize, size: usize, capture: bool, budget: usize) {
        if size > budget {
            return;
        }
        if capture && (self.frames.len() == MAX_TOOL_CONTEXT_IMAGES || self.bytes + size > budget) {
            let last = self.frames.iter().rposition(|&(_, _, screen)| screen);
            if let Some(last) = last {
                let keep = self.frames[last].0;
                self.frames.retain(|&(i, _, screen)| !screen || i == keep);
                self.bytes = self.frames.iter().map(|&(_, n, _)| n).sum();
            }
        }
        while self.frames.len() >= MAX_TOOL_CONTEXT_IMAGES || self.bytes + size > budget {
            self.bytes -= self.frames.remove(0).1;
        }
        self.frames.push((index, size, capture));
        self.bytes += size;
    }
}

fn is_capture(tool: &str) -> bool {
    matches!(tool, crate::computer::TOOL | crate::browser::TOOL)
}

/// Candidates are newest first. Ordinary document inspection keeps the
/// previous most-recent-first behavior, including the shared byte limit.
fn select_images(images: &[(File, Option<&str>)]) -> Vec<usize> {
    let batch = images.iter().any(|(_, tool)| tool.is_some_and(is_capture));
    let mut selected = Vec::new();
    let mut remaining = MAX_IMAGE_BYTES;
    let mut tools_left = MAX_TOOL_CONTEXT_IMAGES;
    let mut reserved = 0;
    for (index, (file, tool)) in images.iter().enumerate() {
        let size = file.bytes as usize;
        if size > remaining {
            continue;
        }
        if tool.is_some() {
            if batch {
                // Older uploads must not crowd out a newer screen, even if its
                // size varies between frames. Budget for the largest eligible one.
                reserved = reserved.max(size);
                continue;
            }
            if tools_left == 0 {
                continue;
            }
            tools_left -= 1;
        }
        if size <= remaining - reserved {
            remaining -= size;
            selected.push(index);
        }
    }
    if batch {
        let mut tools = ToolImages::default();
        for (index, (file, tool)) in images.iter().enumerate().rev() {
            if let Some(name) = tool {
                tools.push(index, file.bytes as usize, is_capture(name), remaining);
            }
        }
        selected.extend(tools.frames.iter().map(|f| f.0));
    }
    selected
}

impl Store {
    pub async fn context_files(
        &self,
        chat: &str,
        history: &[Item],
        attach_images: bool,
    ) -> Result<HashMap<String, ContextFile>> {
        let mut result = HashMap::new();
        let mut images = Vec::new();
        for item in history.iter().rev() {
            let (tool, files): (Option<&str>, Vec<&str>) = match item {
                Item::User { files, .. } => (None, files.iter().map(String::as_str).collect()),
                Item::Tool { name, output, .. } => (
                    Some(name),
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
                result.insert(
                    id.to_owned(),
                    ContextFile {
                        name: file.name.clone(),
                        media_type: file.media_type.clone(),
                        image: None,
                    },
                );
                if attach_images
                    && file.media_type.starts_with("image/")
                    && file.media_type != "image/svg+xml"
                    && file.bytes as usize <= MAX_IMAGE_BYTES
                {
                    images.push((file, tool));
                }
            }
        }
        for index in select_images(&images) {
            let file = &images[index].0;
            let content = self.file_bytes(file).await?;
            if let Some(entry) = result.get_mut(&file.id) {
                entry.image = Some(format!(
                    "data:{};base64,{}", file.media_type, STANDARD.encode(content)
                ));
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

    #[test]
    fn rolling_captures_only_replace_an_old_prefix_at_batch_boundaries() {
        let mut plan = ToolImages::default();
        let mut rotations = 0;
        for i in 0..155 {
            let old = plan.frames.clone();
            plan.push(i, 250_000, true, MAX_IMAGE_BYTES);
            assert!(plan.frames.len() <= MAX_TOOL_CONTEXT_IMAGES);
            assert!(plan.bytes <= MAX_IMAGE_BYTES);
            assert_eq!(plan.frames.last().unwrap().0, i);
            if !plan.frames.starts_with(&old) {
                rotations += 1;
                assert_eq!(old.len(), MAX_TOOL_CONTEXT_IMAGES);
                assert_eq!(plan.frames.len(), 2);
                assert_eq!(plan.frames[0].0, i - 1);
            }
        }
        assert_eq!(rotations, 13);
    }

    #[test]
    fn capture_batch_respects_bytes_and_keeps_manual_images_when_possible() {
        let mut plan = ToolImages::default();
        plan.push(0, 2, false, 8);
        plan.push(1, 3, true, 8);
        plan.push(2, 3, true, 8);
        assert_eq!(plan.bytes, 8);
        plan.push(3, 1, true, 8);
        assert_eq!(plan.frames, [(0, 2, false), (2, 3, true), (3, 1, true)]);
        plan.push(4, 9, true, 8);
        assert_eq!(plan.bytes, 6);
        plan.push(5, 8, true, 8);
        assert_eq!(plan.frames, [(5, 8, true)]);
        assert_eq!(plan.bytes, 8);
    }

    #[test]
    fn a_large_old_upload_cannot_hide_the_latest_screen() {
        let file = |size| File {
            id: String::new(),
            chat_id: String::new(),
            run_id: None,
            name: String::new(),
            media_type: "image/png".into(),
            bytes: size as i64,
            sha256: String::new(),
            workspace_path: None,
            created_at: 0,
        };
        let screen = Some(crate::computer::TOOL);
        assert_eq!(
            select_images(&[(file(200), screen), (file(MAX_IMAGE_BYTES), None)]),
            [0]
        );
        assert_eq!(
            select_images(&[(file(MAX_IMAGE_BYTES), None), (file(200), screen)]),
            [0]
        );
        assert_eq!(
            select_images(&[(file(200), screen), (file(MAX_IMAGE_BYTES - 200), None)]),
            [1, 0]
        );
        assert_eq!(
            select_images(&[
                (file(200), Some("view_image")),
                (file(MAX_IMAGE_BYTES), None)
            ]),
            [0]
        );
    }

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
