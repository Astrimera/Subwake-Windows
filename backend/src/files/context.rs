use super::File;
use crate::error::Result;
use crate::provider::ContextFile;
use crate::store::Store;
use crate::types::Item;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::{HashMap, HashSet};

pub(crate) const MAX_TOOL_CONTEXT_IMAGES: usize = 12;
pub(crate) const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

/// Record available space as each capture entered the text history. Reusing
/// today's smaller limit for every earlier frame changes old batch boundaries
/// and can even reintroduce a screen that had already been retired.
pub(crate) struct ImageBudget<'a> {
    pub slots: usize,
    pub at_capture: HashMap<&'a str, usize>,
}

impl ImageBudget<'_> {
    fn fixed(slots: usize) -> Self {
        Self {
            slots,
            at_capture: HashMap::new(),
        }
    }
}

/// Plan the visible frames before reading any image bytes. Replaying a trailing
/// window one frame at a time changes an old tool result on every new capture.
/// Instead grow a batch by appending, keeping one comparison frame on rollover.
/// The plan is derived from history, so a reconnect needs no in-memory cursor.
pub(crate) struct ToolImages {
    frames: Vec<(usize, usize, bool)>,
    bytes: usize,
    capacity: usize,
}

impl Default for ToolImages {
    fn default() -> Self {
        Self::bounded(MAX_TOOL_CONTEXT_IMAGES)
    }
}

impl ToolImages {
    fn bounded(slots: usize) -> Self {
        Self {
            frames: Vec::new(),
            bytes: 0,
            capacity: slots.min(MAX_TOOL_CONTEXT_IMAGES),
        }
    }

    pub(crate) fn push(&mut self, index: usize, size: usize, capture: bool, budget: usize) {
        if self.capacity == 0 || size > budget {
            return;
        }
        if capture && (self.frames.len() >= self.capacity || self.bytes + size > budget) {
            let last = self.frames.iter().rposition(|&(_, _, screen)| screen);
            if let Some(last) = last {
                let keep = self.frames[last].0;
                self.frames.retain(|&(i, _, screen)| !screen || i == keep);
                self.bytes = self.frames.iter().map(|&(_, n, _)| n).sum();
            }
        }
        while self.frames.len() >= self.capacity || self.bytes + size > budget {
            self.bytes -= self.frames.remove(0).1;
        }
        self.frames.push((index, size, capture));
        self.bytes += size;
    }

    pub(crate) fn indices(&self) -> impl Iterator<Item = usize> + '_ {
        self.frames.iter().map(|f| f.0)
    }
}

pub(crate) fn is_capture(tool: &str) -> bool {
    matches!(tool, crate::computer::TOOL | crate::browser::TOOL)
}

/// Only deduplicate selected, immutable images. Never look up pixels in
/// another request (the previous copy may have rotated out or been deleted).
#[derive(Default)]
pub(crate) struct InlineImages<'a>(HashMap<(&'a str, i64, &'a str), &'a str>);

impl<'a> InlineImages<'a> {
    pub(crate) fn previous(&mut self, file: &'a File) -> Option<&'a str> {
        let key = (file.media_type.as_str(), file.bytes, file.sha256.as_str());
        match self.0.entry(key) {
            std::collections::hash_map::Entry::Occupied(e) => Some(*e.get()),
            std::collections::hash_map::Entry::Vacant(e) => {
                e.insert(file.id.as_str());
                None
            }
        }
    }
}

#[derive(sqlx::FromRow)]
struct SharedArtifact {
    #[sqlx(flatten)]
    file: File,
    source_task: String,
}

fn task_read(item: &Item) -> Option<&str> {
    if let Item::Tool { name, output, .. } = item
        && name == "read_task_artifact"
    {
        return output["task_id"].as_str();
    }
    None
}

/// Candidates are newest first. Ordinary document inspection keeps the
/// previous most-recent-first behavior, including the shared byte limit.
fn plan_images(images: &[(File, Option<&str>)], budget: &ImageBudget<'_>) -> Vec<usize> {
    let slots = budget.slots;
    let batch = images.iter().any(|(_, tool)| tool.is_some_and(is_capture));
    let mut selected = Vec::new();
    let mut remaining = MAX_IMAGE_BYTES;
    let mut tools_left = MAX_TOOL_CONTEXT_IMAGES;
    let mut reserved = 0;
    for (index, (file, tool)) in images.iter().enumerate() {
        if selected.len() >= slots {
            break;
        }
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
        if size <= remaining - reserved && selected.len() + usize::from(reserved > 0) < slots {
            remaining -= size;
            selected.push(index);
        }
    }
    if batch {
        let remaining_slots = slots.saturating_sub(selected.len());
        let mut tools = ToolImages::default();
        for (index, (file, tool)) in images.iter().enumerate().rev() {
            if let Some(name) = tool {
                tools.capacity = budget
                    .at_capture
                    .get(file.id.as_str())
                    .copied()
                    .unwrap_or(slots)
                    .saturating_sub(selected.len())
                    .min(MAX_TOOL_CONTEXT_IMAGES);
                tools.push(index, file.bytes as usize, is_capture(name), remaining);
            }
        }
        // A later user message or notice can reduce the final allowance.
        selected.extend(
            tools
                .indices()
                .skip(tools.frames.len().saturating_sub(remaining_slots)),
        );
    }
    selected
}

impl Store {
    pub(crate) async fn image_data_url(&self, file: &File) -> Result<String> {
        let content = self.file_bytes(file).await?;
        let mut data =
            String::with_capacity(file.media_type.len() + 16 + content.len().div_ceil(3) * 4);
        data.push_str("data:");
        data.push_str(&file.media_type);
        data.push_str(";base64,");
        STANDARD.encode_string(content, &mut data);
        Ok(data)
    }

    pub async fn context_files(
        &self,
        chat: &str,
        history: &[Item],
        attach_images: bool,
    ) -> Result<HashMap<String, ContextFile>> {
        self.context_files_with_limit(chat, history, attach_images, ImageBudget::fixed(usize::MAX))
            .await
    }

    pub(crate) async fn context_files_with_limit(
        &self,
        chat: &str,
        history: &[Item],
        attach_images: bool,
        budget: ImageBudget<'_>,
    ) -> Result<HashMap<String, ContextFile>> {
        // Gather references in priority order, but fetch ordinary metadata in
        // one scoped lookup. A discarded old capture never needs a blob read.
        let mut references = Vec::new();
        let mut uploads = HashSet::new();
        for item in history.iter().rev() {
            match item {
                Item::User { files, .. } => {
                    uploads.extend(files.iter().map(String::as_str));
                    references.extend(files.iter().map(|id| (id.as_str(), item, None)))
                }
                Item::Tool { name, output, .. } => references.extend(
                    output["artifact_files"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(serde_json::Value::as_str)
                        .map(|id| (id, item, Some(name.as_str()))),
                ),
                _ => continue,
            }
        }
        let ids: HashSet<_> = references.iter().map(|&(id, _, _)| id).collect();
        let mut scoped: HashMap<_, _> = self
            .message_files(chat, &ids.into_iter().collect::<Vec<_>>())
            .await?
            .into_iter()
            .map(|file| (file.id.clone(), file))
            .collect();
        let wanted: HashSet<_> = references
            .iter()
            .filter_map(|&(id, item, _)| {
                let task = task_read(item)?;
                (!scoped.contains_key(id)).then_some((id, task))
            })
            .collect();
        let mut shared = self.shared_artifacts(chat, &wanted).await?;
        let mut result = HashMap::with_capacity(scoped.len() + shared.len());
        let mut images = Vec::new();
        for (id, item, tool) in references {
            if result.contains_key(id) {
                continue;
            }
            let (file, source_task) = if let Some(file) = scoped.remove(id) {
                (file, None)
            } else if let Some(task) = task_read(item)
                && shared
                    .get(id)
                    .is_some_and(|entry| entry.source_task == task)
                && let Some(entry) = shared.remove(id)
            {
                (entry.file, Some(entry.source_task))
            } else {
                continue;
            };
            result.insert(
                id.to_owned(),
                ContextFile {
                    name: file.name.clone(),
                    media_type: file.media_type.clone(),
                    image: None,
                    source_task,
                    same_image_as: None,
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
        let mut selected = plan_images(&images, &budget);
        // Keep the first visible copy. A matching later observation appends
        // an explicit reference without rewriting the earlier result.
        selected.sort_unstable_by(|a, b| b.cmp(a));
        let mut inline = InlineImages::default();
        for index in selected {
            let (file, tool) = &images[index];
            if let Some(entry) = result.get_mut(&file.id) {
                if tool.is_some_and(|name| is_capture(name) || name == "view_image")
                    && entry.source_task.is_none()
                    && !uploads.contains(file.id.as_str())
                    && let Some(original) = inline.previous(file)
                {
                    entry.same_image_as = Some(original.to_owned());
                    continue;
                }
                entry.image = Some(self.image_data_url(file).await?);
            }
        }
        Ok(result)
    }

    // Validate all delegated evidence in a single snapshot. A stale reference
    // must not fail the next model turn after the originating task is deleted.
    async fn shared_artifacts(
        &self,
        chat: &str,
        wanted: &HashSet<(&str, &str)>,
    ) -> Result<HashMap<String, SharedArtifact>> {
        if wanted.is_empty() {
            return Ok(HashMap::new());
        }
        let rows: Vec<SharedArtifact> = sqlx::query_as(
            "SELECT f.*, t.id AS source_task FROM json_each(?1) pair
             JOIN files f ON f.id=json_extract(pair.value,'$[0]')
             JOIN runs r ON r.id=f.run_id AND r.task_id=json_extract(pair.value,'$[1]')
             JOIN tasks t ON t.id=r.task_id
             WHERE ?2='top' OR t.source_chat_id=?2 OR t.target_chat_id=?2",
        )
        .bind(serde_json::to_string(wanted)?)
        .bind(chat)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|row| (row.file.id.clone(), row))
            .collect())
    }

    pub(crate) async fn shared_task_artifact(
        &self,
        chat: &str,
        item: &Item,
        file: &File,
    ) -> Result<bool> {
        let Some(task_id) = task_read(item) else {
            return Ok(false);
        };
        let wanted = HashSet::from([(file.id.as_str(), task_id)]);
        Ok(self
            .shared_artifacts(chat, &wanted)
            .await?
            .contains_key(&file.id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn select_images(images: &[(File, Option<&str>)], slots: usize) -> Vec<usize> {
        plan_images(images, &ImageBudget::fixed(slots))
    }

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

    fn file(size: usize) -> File {
        File {
            id: String::new(),
            chat_id: String::new(),
            run_id: None,
            name: String::new(),
            media_type: "image/png".into(),
            bytes: size as i64,
            sha256: String::new(),
            workspace_path: None,
            created_at: 0,
        }
    }

    #[test]
    fn shrinking_room_does_not_restore_retired_screens() {
        let screens: Vec<_> = (1..=7)
            .rev()
            .map(|n| {
                (
                    File {
                        id: n.to_string(),
                        ..file(200)
                    },
                    Some(crate::browser::TOOL),
                )
            })
            .collect();
        let mut budget = ImageBudget::fixed(5);
        budget
            .at_capture
            .extend(screens.iter().map(|(f, _)| (f.id.as_str(), 5)));
        // Sixth observation rotated the first five down to [5, 6].
        assert_eq!(plan_images(&screens[1..], &budget), [1, 0]);
        budget.slots = 4;
        budget.at_capture.insert("7", 4);
        assert_eq!(plan_images(&screens, &budget), [2, 1, 0]);
        // A later notice can shrink the final request without another capture.
        budget.slots = 1;
        assert_eq!(plan_images(&screens, &budget), [0]);
        budget.slots = 0;
        assert!(plan_images(&screens, &budget).is_empty());
    }

    #[test]
    fn a_large_old_upload_cannot_hide_the_latest_screen() {
        let screen = Some(crate::computer::TOOL);
        assert_eq!(
            select_images(
                &[(file(200), screen), (file(MAX_IMAGE_BYTES), None)],
                usize::MAX
            ),
            [0]
        );
        assert_eq!(
            select_images(
                &[(file(MAX_IMAGE_BYTES), None), (file(200), screen)],
                usize::MAX
            ),
            [0]
        );
        assert_eq!(
            select_images(
                &[(file(200), screen), (file(MAX_IMAGE_BYTES - 200), None)],
                usize::MAX
            ),
            [1, 0]
        );
        assert_eq!(
            select_images(
                &[
                    (file(200), Some("view_image")),
                    (file(MAX_IMAGE_BYTES), None)
                ],
                usize::MAX
            ),
            [0]
        );
        let candidates = [(file(120), screen), (file(300), None), (file(400), screen)];
        assert!(select_images(&candidates, 0).is_empty());
        assert_eq!(select_images(&candidates, 1), [0]);
        assert_eq!(select_images(&candidates, 2), [1, 0]);
        let newer = [(file(100), None), (file(200), screen), (file(300), None)];
        assert_eq!(select_images(&newer, 1), [0]);
        assert_eq!(select_images(&newer, 2), [0, 1]);
    }

    #[test]
    fn reduced_visual_budgets_keep_the_last_valid_frame_through_rotations() {
        for limit in 0..=16 {
            let mut plan = ToolImages::bounded(limit);
            for index in 0..48 {
                plan.push(index, 50, true, MAX_IMAGE_BYTES);
                assert!(plan.frames.len() <= limit.min(MAX_TOOL_CONTEXT_IMAGES));
                assert_eq!(plan.indices().last(), (limit > 0).then_some(index));
            }
        }
    }

    // Minimal valid 1x1 PNG signature bytes recognized by `raster_media`
    const PNG_BYTES: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H', b'D',
        b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
        0x77, 0x53, 0xde,
    ];

    #[tokio::test]
    async fn repeated_tool_images_share_pixels_only_while_both_are_in_view() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(dunce::canonicalize(dir.path())?).await?;
        let mut history = Vec::new();
        let mut ids = Vec::new();
        for i in 0..3 {
            let file = store
                .store_file(
                    "top",
                    None,
                    format!("shot-{i}.png"),
                    None,
                    PNG_BYTES.to_vec(),
                )
                .await?;
            history.push(Item::Tool {
                name: crate::computer::TOOL.into(),
                call_id: i.to_string(),
                output: json!({"artifact_files":[file.id]}),
            });
            ids.push(file.id);
        }
        let files = store.context_files("top", &history, true).await?;
        assert!(files[&ids[0]].image.is_some());
        for id in &ids[1..] {
            assert!(files[id].image.is_none());
            assert_eq!(files[id].same_image_as.as_ref(), Some(&ids[0]));
        }
        let after = store.context_files("top", &history[1..], true).await?;
        assert!(after[&ids[1]].image.is_some());
        assert_eq!(after[&ids[2]].same_image_as.as_ref(), Some(&ids[1]));
        let upload = Item::User {
            files: vec![ids[2].clone()],
            text: "compare".into(),
            injected_prefix: None,
        };
        history.insert(0, upload);
        let user = store.context_files("top", &history, true).await?;
        assert!(user[&ids[2]].image.is_some() && user[&ids[2]].same_image_as.is_none());
        Ok(())
    }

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
                .store_file(
                    "top",
                    None,
                    format!("shot-{i}.png"),
                    None,
                    PNG_BYTES.to_vec(),
                )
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
