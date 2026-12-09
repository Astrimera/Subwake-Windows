use crate::{items, str_field};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

const IMAGES: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp"];

pub struct Attachment {
    pub name: String,
    path: Option<PathBuf>,
    image_url: Option<String>,
    image: bool,
}

impl Attachment {
    pub fn kind(&self) -> &'static str {
        if self.path.as_deref().is_some_and(crate::svg::is_svg) {
            "svg"
        } else if self.image {
            "image"
        } else {
            "file"
        }
    }

    pub fn svg_path(self) -> Result<PathBuf> {
        self.path
            .filter(|path| crate::svg::is_svg(path))
            .context("此附件不是本地 SVG 文件")
    }

    pub fn preview(self, open: bool) -> Result<Value> {
        if let Some(data) = self.image_url {
            ensure!(!open, "此图片只有内嵌预览");
            ensure!(data.len() <= 20 * 1024 * 1024, "图片较大，请打开原文件查看");
            return Ok(json!({"image_url":data,"name":self.name}));
        }
        let path = self.path.as_deref().context("附件文件不存在")?;
        let path = dunce::canonicalize(path).context("附件文件不存在")?;
        let file = File::open(&path).context("附件文件不存在")?;
        ensure!(file.metadata()?.is_file(), "附件文件不存在");
        if open {
            return Ok(json!({"path":path}));
        }
        preview_file(file, &path, &self.name, self.image)
    }
}

pub fn references(text: &str, context: &Value) -> Vec<Attachment> {
    static LINK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"!?(?:\[[^\]\n]*\])\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)").unwrap()
    });
    static DIRECTIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^\s*\[\[(?:qq|codey)-(?:image|file):(.+?)\]\]\s*$").unwrap()
    });
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |path: &str, name: &str, image_url: &str| {
        let path = local_path(path);
        let image_url = (image_url.starts_with("data:image/") && image_url.contains(","))
            .then(|| image_url.to_owned());
        let Some(identity) = path
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned())
            .or_else(|| image_url.clone())
        else {
            return;
        };
        if !seen.insert(identity) {
            return;
        }
        let image = image_url.is_some()
            || path
                .as_ref()
                .is_some_and(|path| IMAGES.contains(&extension(path).as_str()));
        let name = if name.is_empty() {
            path.as_ref()
                .and_then(|path| path.file_name())
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| "图片".into())
        } else {
            name.into()
        };
        entries.push(Attachment {
            name,
            path,
            image_url,
            image,
        });
    };
    for item in items(&context["attachments"]) {
        let path = item["path"]
            .as_str()
            .or(item["fsPath"].as_str())
            .unwrap_or_default();
        let name = item["label"]
            .as_str()
            .or(item["name"].as_str())
            .unwrap_or_default();
        add(path, name, "");
    }
    for item in items(&context["input"]) {
        match str_field(item, "type") {
            "localImage" => add(str_field(item, "path"), "", ""),
            "image" => add(
                "",
                "",
                item["url"]
                    .as_str()
                    .or(item["image_url"].as_str())
                    .unwrap_or_default(),
            ),
            _ => {}
        }
    }
    for reference in LINK
        .captures_iter(text)
        .chain(DIRECTIVE.captures_iter(text))
    {
        add(&reference[1], "", "");
    }
    entries
}

fn local_path(value: &str) -> Option<PathBuf> {
    let value = value.trim().trim_matches(['<', '>', '"']);
    if value.starts_with("file:") {
        let uri = url::Url::parse(value).ok()?;
        if !matches!(uri.host_str(), None | Some("localhost")) {
            return None;
        }
        return uri.to_file_path().ok();
    }
    let value = percent_decode_str(value).decode_utf8().ok()?;
    let path = PathBuf::from(value.as_ref());
    path.is_absolute().then_some(path)
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn preview_file(file: File, path: &Path, name: &str, image: bool) -> Result<Value> {
    let size = file.metadata()?.len();
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let mut result = json!({"name":name,"path":path,"mime":mime.as_ref(),"size":size});
    if image {
        let mut data = Vec::new();
        file.take(15 * 1024 * 1024 + 1).read_to_end(&mut data)?;
        ensure!(data.len() <= 15 * 1024 * 1024, "图片较大，请打开原文件查看");
        result["image_url"] = json!(format!("data:{mime};base64,{}", STANDARD.encode(data)));
    } else if mime.type_().as_str() == "text"
        || matches!(
            extension(path).as_str(),
            "json" | "md" | "py" | "rs" | "toml" | "log" | "csv"
        )
    {
        let mut data = Vec::new();
        const LIMIT: usize = 256 * 1024;
        file.take(LIMIT as u64 + 1).read_to_end(&mut data)?;
        result["truncated"] = json!(data.len() > LIMIT);
        data.truncate(LIMIT);
        result["text"] = json!(String::from_utf8_lossy(&data));
    }
    Ok(result)
}

pub fn artifact(path: PathBuf, expected: &str) -> Result<Value> {
    let path = dunce::canonicalize(path).context("产物文件不存在")?;
    let mut file = File::open(&path)?;
    ensure!(file.metadata()?.is_file(), "产物文件不存在");
    let mut hash = Sha1::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    ensure!(
        format!("{:x}", hash.finalize()) == expected,
        "产物已在验收后发生变化，请重新验证"
    );
    file.seek(SeekFrom::Start(0))?;
    let name = path
        .file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy();
    preview_file(
        file,
        &path,
        &name,
        IMAGES.contains(&extension(&path).as_str()),
    )
}
