//! First-class `present_files` tool: lets any agent showcase local files, images,
//! and folders as interactive cards directly inside the Subwake chat stream.

use crate::error::{Fault, Result};
use crate::provider::Definition;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const MAX_ITEMS: usize = 32;
const MAX_FOLDER_CHILDREN: usize = 48;
const MAX_LABEL_LEN: usize = 160;
const MAX_DESC_LEN: usize = 400;

struct InputSpec {
    raw_path: String,
    label: Option<String>,
    description: Option<String>,
}

pub fn definition() -> Definition {
    Definition {
        name: "present_files".into(),
        description: "Display local files, images, or folders directly inside the chat as interactive file/folder cards (with thumbnails, in-app preview, one-click open, reveal in Explorer, folder browsing, and drag-out). Call this whenever delivering created files, screenshots, exports, documents, or answering where files/folders are stored instead of only printing raw file paths.".into(),
        parameters: json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "title": {
                    "type": ["string", "null"],
                    "description": "Optional short heading for the file group (e.g. 'GIS 作业文件')."
                },
                "path": {
                    "type": ["string", "null"],
                    "description": "Convenience shorthand for presenting a single file or folder path."
                },
                "paths": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Convenience array of local file or folder paths to present."
                },
                "items": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "path": { "type": "string", "description": "Absolute local path or workspace-relative path to a file or folder." },
                            "label": { "type": ["string", "null"], "description": "Optional display label override." },
                            "description": { "type": ["string", "null"], "description": "Optional brief description shown on the card." }
                        },
                        "required": ["path"]
                    },
                    "description": "Structured list of files or folders with optional labels and descriptions."
                }
            }
        }),
    }
}

pub fn codex_wire_spec() -> Value {
    let def = definition();
    json!({
        "type": "function",
        "name": def.name,
        "description": def.description,
        "parameters": def.parameters,
    })
}

fn is_windows_reserved_segment(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or(segment);
    let upper = stem.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && matches!(upper.as_bytes()[3], b'1'..=b'9'))
}

fn normalize_input_path(raw: &str, workspace_root: Option<&Path>) -> Result<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.contains('\0') {
        return Err(Fault::invalid("invalid file or folder path"));
    }
    if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        return Err(Fault::invalid("UNC and device paths are not allowed"));
    }
    let candidate = PathBuf::from(trimmed);
    let resolved = if candidate.is_absolute() {
        candidate
    } else if let Some(root) = workspace_root {
        root.join(trimmed)
    } else {
        return Err(Fault::invalid(format!(
            "path '{trimmed}' must be absolute when no project workspace is active"
        )));
    };
    let text = resolved.to_string_lossy();
    if text.starts_with("\\\\") || text.starts_with("//") {
        return Err(Fault::invalid("UNC and device paths are not allowed"));
    }
    #[cfg(windows)]
    {
        let bytes = text.as_bytes();
        let has_drive = bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/');
        if !has_drive {
            return Err(Fault::invalid("Windows path must include a local drive letter"));
        }
        for part in text[3..].split(['\\', '/']).filter(|s| !s.is_empty()) {
            if part.contains(':') || is_windows_reserved_segment(part) {
                return Err(Fault::invalid("reserved Windows device path is not allowed"));
            }
        }
    }
    Ok(resolved)
}

fn strip_windows_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return rest.to_owned();
            }
        }
    }
    raw
}

fn dedup_key(path_str: &str) -> String {
    #[cfg(windows)]
    {
        path_str
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        path_str.trim_end_matches('/').to_owned()
    }
}

pub fn classify_extension(ext: &str, name: &str, is_dir: bool) -> &'static str {
    if is_dir {
        return "folder";
    }
    let lower = ext.to_ascii_lowercase();
    match lower.as_str() {
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "avif" | "ico" | "tif" | "tiff" => {
            "image"
        }
        "svg" => "svg",
        "pdf" => "pdf",
        "doc" | "docx" | "rtf" | "odt" | "pages" | "md" | "markdown" | "txt" | "log" => "document",
        "xls" | "xlsx" | "csv" | "tsv" | "ods" | "numbers" => "spreadsheet",
        "ppt" | "pptx" | "key" | "odp" => "presentation",
        "zip" | "rar" | "7z" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "zst" => "archive",
        "mp3" | "wav" | "flac" | "ogg" | "m4a" | "aac" | "opus" => "audio",
        "mp4" | "webm" | "mov" | "mkv" | "avi" | "m4v" => "video",
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "mts" | "cts" | "py" | "go"
        | "java" | "kt" | "kts" | "swift" | "c" | "cc" | "cpp" | "cxx" | "h" | "hh" | "hpp"
        | "cs" | "rb" | "php" | "sh" | "bash" | "zsh" | "ps1" | "bat" | "cmd" | "sql" | "json"
        | "jsonc" | "yaml" | "yml" | "toml" | "xml" | "html" | "htm" | "css" | "scss" | "sass"
        | "less" | "vue" | "svelte" | "astro" | "lua" | "r" | "dart" | "zig" | "proto"
        | "graphql" | "gql" | "ini" | "cfg" | "conf" | "env" => "code",
        _ => {
            let lower_name = name.to_ascii_lowercase();
            if matches!(
                lower_name.as_str(),
                "dockerfile" | "makefile" | "justfile" | "cargo.toml" | "package.json"
            ) {
                "code"
            } else {
                "file"
            }
        }
    }
}

fn is_noise_entry(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(lower.as_str(), "desktop.ini" | "thumbs.db" | ".ds_store")
}

fn modified_ms(meta: &std::fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
}

fn inspect_directory_children(dir: &Path) -> (usize, usize, usize, Vec<Value>) {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return (0, 0, 0, Vec::new());
    };
    let mut entries: Vec<(bool, String, PathBuf, Option<u64>, Option<usize>)> = Vec::new();
    let mut noise: Vec<(bool, String, PathBuf, Option<u64>, Option<usize>)> = Vec::new();

    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let is_dir = meta.is_dir();
        let bytes = if is_dir { None } else { Some(meta.len()) };
        let sub_count = if is_dir {
            std::fs::read_dir(&path)
                .ok()
                .map(|rd| rd.flatten().filter(|e| !is_noise_entry(&e.file_name().to_string_lossy())).count())
        } else {
            None
        };
        let row = (is_dir, name.clone(), path, bytes, sub_count);
        if is_noise_entry(&name) {
            noise.push(row);
        } else {
            entries.push(row);
        }
    }

    if entries.is_empty() && !noise.is_empty() {
        entries = noise;
    }

    entries.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.to_ascii_lowercase().cmp(&b.1.to_ascii_lowercase()))
    });

    let total = entries.len();
    let dir_count = entries.iter().filter(|e| e.0).count();
    let file_count = total.saturating_sub(dir_count);

    let children = entries
        .into_iter()
        .take(MAX_FOLDER_CHILDREN)
        .map(|(is_dir, name, path, bytes, sub_count)| {
            let ext = if is_dir {
                String::new()
            } else {
                path.extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase()
            };
            let category = classify_extension(&ext, &name, is_dir);
            json!({
                "path": strip_windows_verbatim_prefix(&path),
                "name": name,
                "is_dir": is_dir,
                "exists": true,
                "bytes": bytes,
                "ext": ext,
                "category": category,
                "child_count": sub_count,
            })
        })
        .collect();

    (total, dir_count, file_count, children)
}

fn collect_specs(args: &Value) -> Result<Vec<InputSpec>> {
    let mut specs = Vec::new();
    if let Some(items) = args.get("items").and_then(Value::as_array) {
        for item in items {
            let Some(raw) = item.get("path").and_then(Value::as_str) else {
                continue;
            };
            if raw.trim().is_empty() {
                continue;
            }
            let label = item
                .get("label")
                .and_then(Value::as_str)
                .map(|s| s.trim().chars().take(MAX_LABEL_LEN).collect::<String>())
                .filter(|s| !s.is_empty());
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .map(|s| s.trim().chars().take(MAX_DESC_LEN).collect::<String>())
                .filter(|s| !s.is_empty());
            specs.push(InputSpec {
                raw_path: raw.trim().to_owned(),
                label,
                description,
            });
        }
    }
    if let Some(paths) = args.get("paths").and_then(Value::as_array) {
        for p in paths {
            if let Some(raw) = p.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                specs.push(InputSpec {
                    raw_path: raw.to_owned(),
                    label: None,
                    description: None,
                });
            }
        }
    }
    if let Some(raw) = args.get("path").and_then(Value::as_str).map(str::trim) {
        if !raw.is_empty() {
            specs.push(InputSpec {
                raw_path: raw.to_owned(),
                label: None,
                description: None,
            });
        }
    }
    if specs.is_empty() {
        return Err(Fault::invalid(
            "provide at least one path in `items`, `paths`, or `path`",
        ));
    }
    if specs.len() > MAX_ITEMS {
        specs.truncate(MAX_ITEMS);
    }
    Ok(specs)
}

pub fn execute_sync(workspace_root: Option<&Path>, args: &Value) -> Result<Value> {
    let title = args
        .get("title")
        .and_then(Value::as_str)
        .map(|s| s.trim().chars().take(MAX_LABEL_LEN).collect::<String>())
        .filter(|s| !s.is_empty());
    let specs = collect_specs(args)?;

    let mut seen = HashSet::new();
    let mut items = Vec::new();
    let mut missing = Vec::new();

    for spec in specs {
        let resolved = normalize_input_path(&spec.raw_path, workspace_root)?;
        let display_path = match std::fs::canonicalize(&resolved) {
            Ok(canon) => strip_windows_verbatim_prefix(&canon),
            Err(_) => strip_windows_verbatim_prefix(&resolved),
        };
        let key = dedup_key(&display_path);
        if !seen.insert(key) {
            continue;
        }
        let target = PathBuf::from(&display_path);
        let name = target
            .file_name()
            .and_then(|s| s.to_str())
            .map(str::to_owned)
            .unwrap_or_else(|| display_path.clone());

        match std::fs::metadata(&target) {
            Ok(meta) => {
                let is_dir = meta.is_dir();
                let ext = if is_dir {
                    String::new()
                } else {
                    target
                        .extension()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase()
                };
                let category = classify_extension(&ext, &name, is_dir);
                let bytes = if is_dir { None } else { Some(meta.len()) };
                let mod_ms = modified_ms(&meta);
                let (child_count, dir_count, file_count, children) = if is_dir {
                    let (t, d, f, c) = inspect_directory_children(&target);
                    (Some(t), Some(d), Some(f), Some(c))
                } else {
                    (None, None, None, None)
                };
                items.push(json!({
                    "path": display_path,
                    "name": name,
                    "label": spec.label,
                    "description": spec.description,
                    "is_dir": is_dir,
                    "exists": true,
                    "bytes": bytes,
                    "modified_at": mod_ms,
                    "ext": ext,
                    "category": category,
                    "child_count": child_count,
                    "dir_count": dir_count,
                    "file_count": file_count,
                    "children": children,
                }));
            }
            Err(_) => {
                let ext = target
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let category = classify_extension(&ext, &name, false);
                missing.push(display_path.clone());
                items.push(json!({
                    "path": display_path,
                    "name": name,
                    "label": spec.label,
                    "description": spec.description,
                    "is_dir": false,
                    "exists": false,
                    "bytes": null,
                    "modified_at": null,
                    "ext": ext,
                    "category": category,
                }));
            }
        }
    }

    let present_count = items
        .iter()
        .filter(|it| it.get("exists").and_then(Value::as_bool) == Some(true))
        .count();

    Ok(json!({
        "ok": present_count > 0,
        "kind": "chat_files",
        "title": title,
        "count": present_count,
        "items": items,
        "missing": missing,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presents_files_and_folders_with_sorted_children() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("Maps");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("world.jpg"), b"\xff\xd8\xff\xe0jpg").unwrap();
        let doc = dir.path().join("Reflection Guide.docx");
        std::fs::write(&doc, b"hello docx").unwrap();

        let out = execute_sync(
            Some(dir.path()),
            &json!({
                "title": "GIS Assignment",
                "items": [
                    { "path": dir.path().to_string_lossy(), "description": "Output folder" },
                    { "path": "Reflection Guide.docx", "label": "Word 报告" },
                    { "path": doc.to_string_lossy() } // duplicate should dedup
                ]
            }),
        )
        .unwrap();

        assert_eq!(out["ok"], true);
        assert_eq!(out["kind"], "chat_files");
        assert_eq!(out["title"], "GIS Assignment");
        assert_eq!(out["count"], 2);
        let items = out["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["is_dir"], true);
        assert_eq!(items[0]["category"], "folder");
        assert_eq!(items[0]["child_count"], 2);
        let children = items[0]["children"].as_array().unwrap();
        assert_eq!(children[0]["name"], "Maps");
        assert_eq!(children[0]["is_dir"], true);
        assert_eq!(children[0]["child_count"], 1);
        assert_eq!(children[1]["name"], "Reflection Guide.docx");
        assert_eq!(children[1]["category"], "document");
        assert_eq!(items[1]["label"], "Word 报告");
    }

    #[test]
    fn rejects_unc_and_reserved_paths() {
        assert!(execute_sync(None, &json!({"path": r"\\server\share\a.txt"})).is_err());
        #[cfg(windows)]
        {
            assert!(execute_sync(None, &json!({"path": r"C:\tmp\CON.txt"})).is_err());
        }
    }

    #[test]
    fn reports_missing_files_gracefully() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("does-not-exist.pdf");
        let out = execute_sync(None, &json!({"paths": [missing.to_string_lossy()]})).unwrap();
        assert_eq!(out["ok"], false);
        assert_eq!(out["count"], 0);
        assert_eq!(out["missing"].as_array().unwrap().len(), 1);
    }
}
