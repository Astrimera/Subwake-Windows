use super::guard::Directory;
use anyhow::{Context, Result, ensure};
use quick_xml::{Reader, events::Event};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::Permissions;
#[cfg(test)]
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const FILE_LIMIT: usize = 6 * 1024 * 1024;
pub const SAVE_REQUEST_LIMIT: usize = 36 * 1024 * 1024 + 65536;

pub fn is_svg(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("svg"))
}

fn resolve(path: &Path) -> Result<PathBuf> {
    ensure!(path.is_absolute() && is_svg(path), "请选择本地 SVG 文件");
    let resolved = dunce::canonicalize(path).context("SVG 文件暂不可读")?;
    ensure!(resolved == path, "SVG 文件路径已经变化，请重新打开");
    Ok(resolved)
}

enum Encoding {
    Utf8 { bom: bool },
    Utf16 { big_endian: bool },
}

impl Encoding {
    fn decode(bytes: &[u8]) -> Result<(Self, String)> {
        if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
            ensure!(bytes.len().is_multiple_of(2), "UTF-16 SVG 内容不完整");
            let big_endian = bytes[0] == 0xfe;
            let units: Vec<_> = bytes[2..]
                .chunks_exact(2)
                .map(|pair| {
                    let pair = [pair[0], pair[1]];
                    if big_endian {
                        u16::from_be_bytes(pair)
                    } else {
                        u16::from_le_bytes(pair)
                    }
                })
                .collect();
            return Ok((Self::Utf16 { big_endian }, String::from_utf16(&units)?));
        }
        let body = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
        let text = std::str::from_utf8(body).context("SVG 需要使用 UTF-8 或带 BOM 的 UTF-16")?;
        Ok((
            Self::Utf8 {
                bom: body.len() != bytes.len(),
            },
            text.to_owned(),
        ))
    }

    fn encode(&self, text: &str) -> Vec<u8> {
        match self {
            Self::Utf8 { bom } => {
                let mut bytes = if *bom {
                    vec![0xef, 0xbb, 0xbf]
                } else {
                    Vec::new()
                };
                bytes.extend_from_slice(text.as_bytes());
                bytes
            }
            Self::Utf16 { big_endian } => {
                let mut bytes = if *big_endian {
                    vec![0xfe, 0xff]
                } else {
                    vec![0xff, 0xfe]
                };
                for unit in text.encode_utf16() {
                    bytes.extend_from_slice(&if *big_endian {
                        unit.to_be_bytes()
                    } else {
                        unit.to_le_bytes()
                    });
                }
                bytes
            }
        }
    }
}

fn revision(path: &Path, bytes: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update(path.to_string_lossy().as_bytes());
    hash.update([0]);
    hash.update(bytes);
    format!("{:x}", hash.finalize())
}

struct FileState {
    bytes: Vec<u8>,
    revision: String,
    permissions: Permissions,
}

impl FileState {
    fn read(directory: &Directory, path: &Path) -> Result<Self> {
        let file = directory.open_file(path.file_name().context("SVG file name is required")?)?;
        let metadata = file.metadata()?;
        ensure!(metadata.is_file(), "SVG 路径需要指向普通文件");
        ensure!(
            metadata.len() <= FILE_LIMIT as u64,
            "SVG 编辑器支持不超过 6 MiB 的文件"
        );
        let mut bytes = Vec::new();
        file.take((FILE_LIMIT + 1) as u64).read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() <= FILE_LIMIT,
            "SVG 编辑器支持不超过 6 MiB 的文件"
        );
        Ok(Self {
            revision: revision(path, &bytes),
            bytes,
            permissions: metadata.permissions(),
        })
    }

    fn document(self, path: &Path) -> Result<Value> {
        let (_, text) = Encoding::decode(&self.bytes)?;
        Ok(document(path, &self.revision, &text))
    }
}

fn document(path: &Path, revision: &str, text: &str) -> Value {
    json!({"path":path,"name":path.file_name().unwrap_or(path.as_os_str()).to_string_lossy(),
        "revision":revision,"text":text})
}

pub fn read(
    root: &Path,
    source: &Path,
    known: Option<&str>,
    snapshot_sha256: Option<&str>,
) -> Result<Value> {
    let path = resolve(source)?;
    let directory = Directory::pin(
        root,
        path.parent().context("SVG parent directory is required")?,
        false,
    )?;
    let current = FileState::read(&directory, &path)?;
    if let Some(expected) = snapshot_sha256 {
        ensure!(
            crate::types::digest(&current.bytes) == expected,
            "stored SVG content changed"
        );
    }
    let read_only = snapshot_sha256.is_some() || current.permissions.readonly();
    let mut result = if known == Some(&current.revision) {
        json!({"unchanged":true})
    } else {
        current.document(&path)?
    };
    result["read_only"] = Value::Bool(read_only);
    Ok(result)
}

pub fn save(root: &Path, source: &Path, expected: &str, text: &str) -> Result<Value> {
    let _guard = super::workspace_write_guard();
    // Serialize the edited document only after checking the exact version seen by the editor.
    let path = resolve(source)?;
    let directory = Directory::pin(
        root,
        path.parent().context("SVG parent directory is required")?,
        false,
    )?;
    let current = FileState::read(&directory, &path)?;
    let target = directory.child(path.file_name().context("SVG file name is required")?);
    if current.revision != expected {
        return Ok(json!({"conflict":true,"document":current.document(&path)?}));
    }
    ensure!(!current.permissions.readonly(), "SVG 文件是只读的");
    // Read permissions alone are insufficient when a directory permits replacement.
    super::workspace::check_writable(&target)
        .context("SVG 文件不可写")?;
    ensure!(
        text.len() <= FILE_LIMIT,
        "SVG 编辑器支持不超过 6 MiB 的文件"
    );
    validate(text).context("SVG 文档格式无效")?;
    let (encoding, _) = Encoding::decode(&current.bytes)?;
    let bytes = encoding.encode(text);
    ensure!(
        bytes.len() <= FILE_LIMIT,
        "SVG 编辑器支持不超过 6 MiB 的文件"
    );
    let mut temporary = tempfile::NamedTempFile::new_in(directory.path())?;
    temporary.as_file_mut().write_all(&bytes)?;
    temporary.as_file().set_permissions(current.permissions)?;
    temporary.as_file().sync_all()?;

    directory.verify()?;
    let latest = FileState::read(&directory, &path)?;
    if latest.revision != expected {
        return Ok(json!({"conflict":true,"document":latest.document(&path)?}));
    }
    temporary
        .persist(&target)
        .map_err(|error| error.error)
        .context("无法保存 SVG 文件")?;
    Ok(document(&path, &revision(&path, &bytes), text))
}

fn validate(text: &str) -> Result<()> {
    let mut reader = Reader::from_str(text);
    let mut root = false;
    let mut depth = 0usize;
    loop {
        let event = reader.read_event()?;
        match &event {
            Event::Start(node) | Event::Empty(node) => {
                if depth == 0 {
                    ensure!(
                        !root && node.local_name().as_ref() == b"svg",
                        "SVG 根节点无效"
                    );
                    root = true;
                }
                for attribute in node.attributes() {
                    attribute?;
                }
                depth += usize::from(matches!(event, Event::Start(_)));
            }
            Event::End(_) => depth = depth.checked_sub(1).context("SVG 元素未闭合")?,
            Event::Text(text) if depth == 0 => ensure!(
                text.iter().all(u8::is_ascii_whitespace),
                "SVG 根节点之外有内容"
            ),
            Event::CData(_) | Event::GeneralRef(_) if depth == 0 => {
                anyhow::bail!("SVG 根节点之外有内容")
            }
            Event::Eof => break,
            _ => {}
        }
    }
    ensure!(root && depth == 0, "SVG 元素未闭合");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_external_edits_and_supports_utf16() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let file = directory.path().join("diagram.SVG");
        let encoding = Encoding::Utf16 { big_endian: false };
        fs::write(
            &file,
            encoding.encode(r#"<svg xmlns="http://www.w3.org/2000/svg"><text>初始</text></svg>"#),
        )?;
        let file = dunce::canonicalize(file)?;
        let root = file.parent().unwrap();
        let opened = read(root, &file, None, None)?;
        assert_eq!(opened["read_only"], false);
        let digest = crate::types::digest(&fs::read(&file)?);
        let uploaded = read(root, &file, None, Some(&digest))?;
        assert_eq!(uploaded["read_only"], true);
        assert_eq!(uploaded["text"], opened["text"]);
        let initial = opened["revision"].as_str().unwrap();
        assert_eq!(
            read(root, &file, Some(initial), None)?,
            json!({"unchanged":true,"read_only":false})
        );
        assert_eq!(
            read(root, &file, Some(initial), Some(&digest))?,
            json!({"unchanged":true,"read_only":true})
        );
        let external = r#"<svg xmlns="http://www.w3.org/2000/svg"><text>代理修改</text></svg>"#;
        fs::write(&file, encoding.encode(external))?;
        let result = save(root, &file, initial, "<svg/>")?;
        assert_eq!(result["conflict"], true);
        assert_eq!(result["document"]["text"], external);
        let current = result["document"]["revision"].as_str().unwrap();
        let edited = r#"<svg xmlns="http://www.w3.org/2000/svg"><path d="M 0 0 L 1 1"/></svg>"#;
        assert_eq!(save(root, &file, current, edited)?["text"], edited);
        assert_eq!(fs::read(&file)?, encoding.encode(edited));
        Ok(())
    }

    #[test]
    fn rejects_non_svg_and_malformed_xml() {
        assert!(validate("<svg viewBox=\"0 0 10 10\"/>").is_ok());
        assert!(validate("<svg><g></svg>").is_err());
        assert!(validate("<html/>").is_err());
        assert!(validate("<svg/><svg/>").is_err());
    }
}
