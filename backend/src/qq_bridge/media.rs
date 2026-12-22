use crate::error::{Fault, Result};
use crate::types::id;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub(crate) const MAX_TEXT_CHUNK_CHARS: usize = 1800;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct IncomingSegmentMedia {
    pub kind: String, // "image" | "file"
    pub file: String,
    pub url: Option<String>,
    pub name: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct ParsedIncomingMessage {
    pub text: String,
    pub command_text: String,
    pub reply_ids: Vec<String>,
    pub sent_at_upper_ms: Option<i64>,
    pub media: Vec<IncomingSegmentMedia>,
}

#[derive(Clone, Debug)]
pub(crate) struct SpoolItem {
    pub kind: String, // "image" | "file"
    pub spool_path: PathBuf,
    pub display_name: String,
}

pub(crate) fn safe_filename(raw: &str, fallback: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(fallback)
        .trim();
    let mut cleaned: String = base
        .chars()
        .map(|ch| {
            if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                || ch.is_control()
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    cleaned = cleaned.trim_matches(['.', ' ']).to_owned();
    if cleaned.is_empty() || matches!(cleaned.as_str(), "." | "..") {
        cleaned = fallback.to_owned();
    }
    let upper = cleaned
        .split('.')
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    ) {
        cleaned = format!("file_{cleaned}");
    }
    if cleaned.len() > 140 {
        let mut truncated = String::new();
        for ch in cleaned.chars() {
            if truncated.len() + ch.len_utf8() > 120 {
                break;
            }
            truncated.push(ch);
        }
        if let Some(ext) = Path::new(&cleaned).extension().and_then(|e| e.to_str())
            && ext.len() <= 16
        {
            return format!("{truncated}.{ext}");
        }
        return truncated;
    }
    cleaned
}

pub(crate) fn detect_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("webp")
    } else {
        None
    }
}

pub(crate) fn is_valid_image_file(path: &Path) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut header = [0u8; 16];
    use std::io::Read;
    let Ok(n) = file.read(&mut header) else {
        return false;
    };
    detect_image_ext(&header[..n]).is_some()
}

pub(crate) fn path_to_file_uri(path: &Path) -> String {
    let resolved = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = resolved.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 16);
    for byte in raw.as_bytes() {
        match *byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'~'
            | b'/'
            | b':' => encoded.push(*byte as char),
            other => {
                encoded.push_str(&format!("%{:02X}", other));
            }
        }
    }
    if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        format!("file:///{encoded}")
    }
}

pub(crate) fn percent_encode_query_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 8);
    for byte in value.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            other => out.push_str(&format!("%{:02X}", other)),
        }
    }
    out
}

pub(crate) fn parse_incoming_message(event: &Value, self_id: &str) -> ParsedIncomingMessage {
    let mut text_parts: Vec<String> = Vec::new();
    let mut reply_ids = Vec::new();
    let mut reply_positions = Vec::new();
    let mut media: Vec<IncomingSegmentMedia> = Vec::new();

    if let Some(segments) = event.get("message").and_then(Value::as_array) {
        for seg in segments {
            let seg_type = seg.get("type").and_then(Value::as_str).unwrap_or("");
            let data = seg.get("data").unwrap_or(&Value::Null);
            match seg_type {
                "text" => {
                    if let Some(t) = data.get("text").and_then(Value::as_str) {
                        text_parts.push(t.to_owned());
                    }
                }
                "image" => {
                    let file = data
                        .get("file")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_owned();
                    let url = data
                        .get("url")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_owned())
                        .filter(|s| !s.is_empty());
                    let name = data
                        .get("file_name")
                        .or_else(|| data.get("name"))
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_owned())
                        .filter(|s| !s.is_empty());
                    if !file.is_empty() || url.is_some() {
                        media.push(IncomingSegmentMedia {
                            kind: "image".into(),
                            file,
                            url,
                            name,
                        });
                    }
                }
                "file" => {
                    let file = data
                        .get("file_id")
                        .or_else(|| data.get("file"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_owned();
                    let url = data
                        .get("url")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_owned())
                        .filter(|s| !s.is_empty());
                    let name = data
                        .get("name")
                        .or_else(|| data.get("file_name"))
                        .or_else(|| data.get("file"))
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_owned())
                        .filter(|s| !s.is_empty());
                    if !file.is_empty() || url.is_some() {
                        media.push(IncomingSegmentMedia {
                            kind: "file".into(),
                            file,
                            url,
                            name,
                        });
                    }
                }
                "at" => {
                    let qq = data
                        .get("qq")
                        .map(|v| match v {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        })
                        .unwrap_or_default();
                    if !qq.is_empty() && qq != self_id {
                        text_parts.push(format!("@{qq}"));
                    }
                }
                "reply" => {
                    if let Some(reply_id) = data.get("id").and_then(|v| {
                        v.as_str()
                            .map(str::to_owned)
                            .or_else(|| v.as_i64().map(|n| n.to_string()))
                    }) {
                        reply_positions.push(text_parts.len());
                        text_parts.push(format!("[回复消息 #{reply_id}] "));
                        reply_ids.push(reply_id);
                    }
                }
                "record" => text_parts.push("[收到语音消息]".into()),
                "video" => text_parts.push("[收到视频消息]".into()),
                _ => {}
            }
        }
    } else if let Some(raw) = event
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| event.get("raw_message").and_then(Value::as_str))
    {
        text_parts.push(raw.to_owned());
    }

    let text = text_parts.join("").trim().to_owned();
    let mut quotes = reply_positions.into_iter().peekable();
    let command_text = text_parts.into_iter().enumerate().filter_map(|(index, part)| {
        if quotes.next_if_eq(&index).is_some() { None } else { Some(part) }
    }).collect::<String>();
    ParsedIncomingMessage {
        text,
        command_text: command_text.trim().to_owned(),
        reply_ids,
        // OneBot timestamps are second-resolution. Local acceptance provides the
        // millisecond upper bound when delivery and the reply share a second.
        sent_at_upper_ms: event.get("time").and_then(Value::as_i64).filter(|t| *t > 0)
            .and_then(|t| t.checked_mul(1000)).and_then(|t| t.checked_add(999)),
        media,
    }
}

/// Render local attachment references as plain text. This path must never read files.
pub(crate) fn mirrored_reply_text(text: &str) -> String {
    let mut cleaned = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        // Check [[qq-image:...]] or [[qq-file:...]]
        if text[i..].starts_with("[[qq-image:") || text[i..].starts_with("[[qq-file:") {
            let prefix_len = if text[i..].starts_with("[[qq-image:") {
                "[[qq-image:".len()
            } else {
                "[[qq-file:".len()
            };
            if let Some(rel_end) = text[i + prefix_len..].find("]]") {
                cleaned.push_str("[本地附件未发送]");
                i += prefix_len + rel_end + 2;
                continue;
            }
        }

        // Check Markdown ![alt](local_abs_path) or [label](local_abs_path)
        let is_img = text[i..].starts_with("![");
        let is_link = !is_img && bytes[i] == b'[' && !text[i..].starts_with("[[");
        if (is_img || is_link)
            && let Some(parsed) = parse_local_markdown_link(&text[i..], is_img)
        {
            if !parsed.label.is_empty() {
                cleaned.push_str(&parsed.label);
            } else {
                cleaned.push_str("[本地附件未发送]");
            }
            i += parsed.consumed;
            continue;
        }

        let ch = text[i..].chars().next().unwrap();
        cleaned.push(ch);
        i += ch.len_utf8();
    }

    cleaned.trim().to_owned()
}

struct ParsedMdLink {
    label: String,
    consumed: usize,
}

fn parse_local_markdown_link(slice: &str, is_img: bool) -> Option<ParsedMdLink> {
    let start = if is_img { 2 } else { 1 };
    let close_bracket = slice[start..].find(']')?;
    let label = &slice[start..start + close_bracket];
    if label.contains('\n') || label.contains('[') {
        return None;
    }
    let after_bracket = start + close_bracket + 1;
    if !slice[after_bracket..].starts_with('(') {
        return None;
    }
    let close_paren = slice[after_bracket + 1..].find(')')?;
    let target = slice[after_bracket + 1..after_bracket + 1 + close_paren].trim();
    if target.is_empty() || target.contains('\n') {
        return None;
    }
    let target = target.trim_matches(['<', '>']);
    if !(target.to_ascii_lowercase().starts_with("file://")
        || looks_like_windows_abs(target)
        || Path::new(target).is_absolute())
    {
        return None;
    }
    Some(ParsedMdLink {
        label: label.trim().to_owned(),
        consumed: after_bracket + 1 + close_paren + 1,
    })
}

fn looks_like_windows_abs(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// Validates that `source` is an existing regular file strictly under one of `allowed_roots`,
/// then freezes a complete copy into `spool_dir` before it is queued.
pub(crate) fn freeze_outbound_file(
    source: &Path,
    kind: &str,
    allowed_roots: &[PathBuf],
    spool_dir: &Path,
) -> Result<SpoolItem> {
    if !source.is_absolute() {
        return Err(Fault::invalid("outbound QQ attachment must be an absolute path"));
    }
    let resolved = dunce::canonicalize(source)
        .map_err(|_| Fault::invalid(format!("outbound file not found: {}", source.display())))?;
    let meta = std::fs::metadata(&resolved).map_err(Fault::internal)?;
    if !meta.is_file() {
        return Err(Fault::invalid("outbound QQ attachment must be a regular file"));
    }
    if meta.len() == 0 {
        return Err(Fault::invalid("outbound QQ attachment is empty"));
    }
    let allowed = allowed_roots.iter().any(|root| {
        dunce::canonicalize(root)
            .map(|canon_root| resolved.starts_with(&canon_root))
            .unwrap_or(false)
    });
    if !allowed {
        return Err(Fault::invalid(format!(
            "outbound QQ attachment is outside allowed roots: {}",
            resolved.display()
        )));
    }

    let effective_kind = if kind == "image" && !is_valid_image_file(&resolved) {
        "file".to_owned()
    } else {
        kind.to_owned()
    };

    std::fs::create_dir_all(spool_dir).map_err(Fault::internal)?;
    let display_name = safe_filename(
        resolved
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("attachment"),
        "attachment",
    );
    let spool_name = format!("{}_{}", &id()[..12], display_name);
    let spool_path = spool_dir.join(spool_name);
    let mut staged = tempfile::NamedTempFile::new_in(spool_dir).map_err(Fault::internal)?;
    let mut source = std::fs::File::open(&resolved).map_err(Fault::internal)?;
    let copied = std::io::copy(&mut source, staged.as_file_mut()).map_err(Fault::internal)?;
    if copied != meta.len() {
        return Err(Fault::conflict("QQ 附件大小在复制期间发生变化，请重新发送"));
    }
    staged.persist_noclobber(&spool_path).map_err(|e| Fault::internal(e.error))?;

    Ok(SpoolItem {
        kind: effective_kind,
        spool_path,
        display_name,
    })
}

/// Splits text into QQ-friendly chunks of at most `max_chars` Unicode characters,
/// preferring paragraph (`\n\n`) and newline (`\n`) boundaries.
pub(crate) fn chunk_text(text: &str, max_chars: usize) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let limit = max_chars.max(200);
    if trimmed.chars().count() <= limit {
        return vec![trimmed.to_owned()];
    }

    let mut chunks = Vec::new();
    let mut remaining = trimmed;
    while !remaining.is_empty() {
        if remaining.chars().count() <= limit {
            chunks.push(remaining.trim().to_owned());
            break;
        }
        let cutoff = remaining
            .char_indices()
            .nth(limit)
            .map(|(idx, _)| idx)
            .unwrap_or(remaining.len());
        let window = &remaining[..cutoff];
        let split_at = window
            .rfind("\n\n")
            .filter(|&pos| pos >= cutoff / 3)
            .or_else(|| window.rfind('\n').filter(|&pos| pos >= cutoff / 3))
            .unwrap_or(cutoff);
        let head = remaining[..split_at].trim();
        if !head.is_empty() {
            chunks.push(head.to_owned());
        }
        remaining = remaining[split_at..].trim_start();
    }
    chunks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mirrored_text_removes_local_attachment_references() {
        let input = "已完成截图：\n[[qq-image:F:\\demo\\shot.png]]\n报告：[report.pdf](file:///F:/demo/report.pdf)\n官网：[Subwake](https://example.com)";
        let cleaned = mirrored_reply_text(input);
        assert!(cleaned.contains("report.pdf"));
        assert!(!cleaned.contains("file:///"));
        assert!(!cleaned.contains("shot.png"));
        assert!(cleaned.contains("已完成截图"));
        assert!(cleaned.contains("https://example.com"));
        assert!(!cleaned.contains("[[qq-image:"));
    }

    #[test]
    fn chunks_long_text_on_newlines() {
        let long = (0..100)
            .map(|i| format!("第 {i} 行说明内容用于验证长文本切分行为"))
            .collect::<Vec<_>>()
            .join("\n");
        let chunks = chunk_text(&long, 300);
        assert!(chunks.len() > 3);
        for chunk in &chunks {
            assert!(chunk.chars().count() <= 300);
        }
    }
}
