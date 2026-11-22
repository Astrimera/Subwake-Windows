"""Message-scoped file references and bounded previews for the desktop."""

import base64
import mimetypes
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit


LINK = re.compile(r'!?\[[^\]\n]*\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)')
DIRECTIVE = re.compile(r'^\s*\[\[(?:qq|codey)-(image|file):(.+?)\]\]\s*$', re.MULTILINE)
IMAGES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}


def local_path(value):
    value = unquote(str(value).strip().strip('<>"'))
    if value.startswith("file:"):
        uri = urlsplit(value)
        if uri.netloc not in ("", "localhost"):
            return None
        value = uri.path.lstrip("/") if re.match(r"^/[a-zA-Z]:", uri.path) else uri.path
    path = Path(value)
    return str(path) if path.is_absolute() else None


def references(text, context=None):
    entries = []
    def add(path=None, name=None, image_url=None):
        path = local_path(path) if path else None
        if not path and not (isinstance(image_url, str) and image_url.startswith("data:image/")):
            return
        identity = path or image_url
        if any(entry.get("path", entry.get("image_url")) == identity for entry in entries):
            return
        suffix = Path(path).suffix.lower() if path else ".png"
        entry = {"name": name or (Path(path).name if path else "图片"), "kind": "image" if suffix in IMAGES or image_url else "file"}
        entry["path" if path else "image_url"] = identity
        entries.append(entry)
    context = context or {}
    for attachment in context.get("attachments") or []:
        if isinstance(attachment, dict):
            add(attachment.get("path") or attachment.get("fsPath"), attachment.get("label") or attachment.get("name"))
    for item in context.get("input") or []:
        if isinstance(item, dict):
            if item.get("type") == "localImage":
                add(item.get("path"))
            elif item.get("type") == "image":
                add(image_url=item.get("url") or item.get("image_url"))
    for match in LINK.finditer(text):
        add(match[1])
    for match in DIRECTIVE.finditer(text):
        add(match[2])
    return entries


def metadata(entries):
    return [{"index": index, "name": entry["name"], "kind": entry["kind"]} for index, entry in enumerate(entries)]


def preview(entry):
    if entry.get("image_url"):
        if len(entry["image_url"]) > 20 * 1024 * 1024:
            raise ValueError("图片较大，请打开原文件查看")
        return {"image_url": entry["image_url"], "name": entry["name"]}
    path = Path(entry["path"]).resolve(strict=True)
    if not path.is_file():
        raise ValueError("附件文件不存在")
    mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    result = {"name": entry["name"], "path": str(path), "mime": mime, "size": path.stat().st_size}
    if entry["kind"] == "image":
        with path.open("rb") as stream:
            data = stream.read(15 * 1024 * 1024 + 1)
        if len(data) > 15 * 1024 * 1024:
            raise ValueError("图片较大，请打开原文件查看")
        result["image_url"] = "data:" + mime + ";base64," + base64.b64encode(data).decode("ascii")
    elif mime.startswith("text/") or path.suffix.lower() in {".json", ".md", ".py", ".rs", ".toml", ".log", ".csv"}:
        with path.open("rb") as stream:
            data = stream.read(256 * 1024 + 1)
        result.update(text=data[:256 * 1024].decode("utf8", errors="replace"), truncated=len(data) > 256 * 1024)
    return result
