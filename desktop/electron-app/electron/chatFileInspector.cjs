"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { assertSafeLocalPathString } = require("./localPathSafety.cjs");

const MAX_INSPECT_PATHS = 32;
const MAX_FOLDER_CHILDREN = 60;
const MAX_CHILD_THUMBNAILS = 12;
const MAX_RAW_THUMBNAIL_BYTES = 3 * 1024 * 1024;
const MAX_PREVIEW_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_PREVIEW_RAW_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PREVIEW_SVG_BYTES = 4 * 1024 * 1024;
const MAX_PREVIEW_TEXT_BYTES = 256 * 1024;

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "avif",
  "ico",
  "tif",
  "tiff",
]);
const DOC_EXTS = new Set([
  "doc",
  "docx",
  "rtf",
  "odt",
  "pages",
  "md",
  "markdown",
  "txt",
  "log",
]);
const SHEET_EXTS = new Set(["xls", "xlsx", "csv", "tsv", "ods", "numbers"]);
const SLIDE_EXTS = new Set(["ppt", "pptx", "key", "odp"]);
const ARCHIVE_EXTS = new Set([
  "zip",
  "rar",
  "7z",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "zst",
]);
const AUDIO_EXTS = new Set(["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi", "m4v"]);
const CODE_EXTS = new Set([
  "rs",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "mts",
  "cts",
  "py",
  "go",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "cc",
  "cpp",
  "cxx",
  "h",
  "hh",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "bat",
  "cmd",
  "sql",
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "vue",
  "svelte",
  "astro",
  "lua",
  "r",
  "dart",
  "zig",
  "proto",
  "graphql",
  "gql",
  "ini",
  "cfg",
  "conf",
  "env",
]);
const TEXT_PREVIEW_EXTS = new Set([
  ...CODE_EXTS,
  "txt",
  "md",
  "markdown",
  "log",
  "csv",
  "tsv",
  "svg",
  "gitignore",
  "editorconfig",
]);
const WELL_KNOWN_CODE_NAMES = new Set([
  "dockerfile",
  "makefile",
  "justfile",
  "cargo.toml",
  "package.json",
  "readme",
  "license",
  ".gitignore",
  ".env",
  ".env.example",
]);
const NOISE_ENTRIES = new Set(["desktop.ini", "thumbs.db", ".ds_store"]);

function extOf(name) {
  const raw = path.extname(name || "");
  return raw.startsWith(".") ? raw.slice(1).toLowerCase() : "";
}

function classifyExtension(ext, name, isDir) {
  if (isDir) return "folder";
  const lower = (ext || "").toLowerCase();
  if (IMAGE_EXTS.has(lower)) return "image";
  if (lower === "svg") return "svg";
  if (lower === "pdf") return "pdf";
  if (DOC_EXTS.has(lower)) return "document";
  if (SHEET_EXTS.has(lower)) return "spreadsheet";
  if (SLIDE_EXTS.has(lower)) return "presentation";
  if (ARCHIVE_EXTS.has(lower)) return "archive";
  if (AUDIO_EXTS.has(lower)) return "audio";
  if (VIDEO_EXTS.has(lower)) return "video";
  if (CODE_EXTS.has(lower) || WELL_KNOWN_CODE_NAMES.has((name || "").toLowerCase())) {
    return "code";
  }
  return "file";
}

function imageMimeForExt(ext) {
  switch ((ext || "").toLowerCase()) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    case "avif":
      return "image/avif";
    case "ico":
      return "image/x-icon";
    default:
      return "image/png";
  }
}

function mimeForFile(ext, category) {
  if (category === "image") return imageMimeForExt(ext);
  if (category === "svg") return "image/svg+xml";
  if (category === "pdf") return "application/pdf";
  switch ((ext || "").toLowerCase()) {
    case "json":
    case "jsonc":
      return "application/json";
    case "md":
    case "markdown":
      return "text/markdown";
    case "csv":
      return "text/csv";
    case "html":
    case "htm":
      return "text/html";
    case "xml":
      return "application/xml";
    case "txt":
    case "log":
      return "text/plain";
    default:
      return category === "code" ? "text/plain" : "application/octet-stream";
  }
}

async function buildImageThumbnail(realPath, ext, sizeBytes, nativeImage) {
  // Fast resized thumbnail using Electron nativeImage when available
  if (nativeImage && typeof nativeImage.createFromPath === "function") {
    try {
      const img = nativeImage.createFromPath(realPath);
      if (img && !img.isEmpty()) {
        const size = img.getSize();
        const maxDim = 440;
        let resized = img;
        if (size && (size.width > maxDim || size.height > maxDim)) {
          resized =
            size.width >= size.height
              ? img.resize({ width: maxDim, quality: "good" })
              : img.resize({ height: maxDim, quality: "good" });
        }
        const preserveAlpha = ext === "png" || ext === "webp" || ext === "gif" || ext === "ico";
        if (preserveAlpha) {
          const png = resized.toPNG();
          if (png && png.length > 0 && png.length <= 320 * 1024) {
            return `data:image/png;base64,${png.toString("base64")}`;
          }
        }
        const jpg = resized.toJPEG(82);
        if (jpg && jpg.length > 0) {
          return `data:image/jpeg;base64,${jpg.toString("base64")}`;
        }
      }
    } catch {
      // Fall through to bounded raw read
    }
  }
  // Fallback for formats nativeImage may not decode (e.g., avif / webp / tests without Electron)
  if (typeof sizeBytes === "number" && sizeBytes > 0 && sizeBytes <= MAX_RAW_THUMBNAIL_BYTES) {
    try {
      const buf = await fs.promises.readFile(realPath);
      return `data:${imageMimeForExt(ext)};base64,${buf.toString("base64")}`;
    } catch {
      return null;
    }
  }
  return null;
}

function isNoiseEntry(name) {
  const lower = (name || "").toLowerCase();
  return NOISE_ENTRIES.has(lower) || lower.startsWith("~$");
}

async function countVisibleEntries(dirPath) {
  try {
    const names = await fs.promises.readdir(dirPath);
    const visible = names.filter((n) => !isNoiseEntry(n));
    return visible.length || names.length;
  } catch {
    return 0;
  }
}

async function inspectDirectoryChildren(realDirPath, options, nativeImage) {
  const maxChildren = Math.max(
    1,
    Math.min(MAX_FOLDER_CHILDREN, Number(options?.maxChildren) || MAX_FOLDER_CHILDREN)
  );
  const includeThumbnails = Boolean(options?.includeThumbnails);
  let dirents;
  try {
    dirents = await fs.promises.readdir(realDirPath, { withFileTypes: true });
  } catch {
    return { childCount: null, dirCount: null, fileCount: null, children: null, childrenUnavailable: true };
  }

  let visible = dirents.filter((d) => !isNoiseEntry(d.name));
  if (visible.length === 0 && dirents.length > 0) {
    visible = dirents;
  }

  // Dirent supplies the type for ordinary entries. Sort first and read file
  // metadata only for the rows that can actually fit on the card.
  const entries = [];
  let dirCount = 0;
  for (const d of visible) {
    let isDir = d.isDirectory();
    if (!isDir && !d.isFile()) {
      // Preserve the established treatment of working links and skip broken ones.
      try {
        isDir = (await fs.promises.stat(path.join(realDirPath, d.name))).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDir) dirCount++;
    entries.push({ name: d.name, isDir });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  const childCount = entries.length;
  const fileCount = childCount - dirCount;
  const sliced = [];
  for (const entry of entries) {
    if (sliced.length >= maxChildren) break;
    const full = path.join(realDirPath, entry.name);
    let stat;
    try {
      stat = await fs.promises.stat(full);
    } catch {
      continue;
    }
    const isDir = stat.isDirectory();
    const ext = isDir ? "" : extOf(entry.name);
    sliced.push({
      path: full,
      name: entry.name,
      isDir,
      exists: true,
      bytes: isDir ? null : stat.size,
      modifiedAt: Math.round(stat.mtimeMs),
      ext,
      category: classifyExtension(ext, entry.name, isDir),
      childCount: null,
      thumbnailUrl: null,
    });
  }

  let thumbBudget = MAX_CHILD_THUMBNAILS;
  for (const row of sliced) {
    if (row.isDir) {
      row.childCount = await countVisibleEntries(row.path);
    } else if (includeThumbnails && row.category === "image" && thumbBudget > 0) {
      thumbBudget -= 1;
      row.thumbnailUrl = await buildImageThumbnail(row.path, row.ext, row.bytes, nativeImage);
    }
  }

  return { childCount, dirCount, fileCount, children: sliced };
}

async function inspectOnePath(rawPath, options, nativeImage) {
  let clean;
  try {
    clean = assertSafeLocalPathString(rawPath);
  } catch {
    return { path: String(rawPath || ""), exists: false };
  }
  const requested = path.resolve(clean);
  let realPath;
  let stat;
  try {
    realPath = await fs.promises.realpath(requested);
    stat = await fs.promises.stat(realPath);
  } catch {
    return { path: requested, name: path.basename(requested) || requested, exists: false };
  }

  const isDir = stat.isDirectory();
  const name = path.basename(realPath) || realPath;
  const ext = isDir ? "" : extOf(name);
  const category = classifyExtension(ext, name, isDir);
  const base = {
    path: realPath,
    name,
    isDir,
    exists: true,
    bytes: isDir ? null : stat.size,
    modifiedAt: Math.round(stat.mtimeMs),
    ext,
    category,
    thumbnailUrl: null,
    childCount: null,
    dirCount: null,
    fileCount: null,
    children: null,
  };

  if (isDir && options?.includeChildren !== false) {
    const dirInfo = await inspectDirectoryChildren(realPath, options, nativeImage);
    base.childCount = dirInfo.childCount;
    base.dirCount = dirInfo.dirCount;
    base.fileCount = dirInfo.fileCount;
    base.children = dirInfo.children;
    if (dirInfo.childrenUnavailable) base.childrenUnavailable = true;
  } else if (!isDir && category === "image" && options?.includeThumbnails) {
    base.thumbnailUrl = await buildImageThumbnail(realPath, ext, stat.size, nativeImage);
  }

  return base;
}

async function inspectLocalPaths(rawPaths, options = {}, nativeImage = null) {
  if (!Array.isArray(rawPaths)) {
    return [];
  }
  const unique = [];
  const seen = new Set();
  for (const raw of rawPaths) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
    if (unique.length >= MAX_INSPECT_PATHS) break;
  }

  const results = [];
  for (const candidate of unique) {
    results.push(await inspectOnePath(candidate, options, nativeImage));
  }
  return results;
}

async function previewLocalFile(targetPath, nativeImage = null) {
  const clean = path.resolve(assertSafeLocalPathString(targetPath));
  let realPath;
  let stat;
  try {
    realPath = await fs.promises.realpath(clean);
    stat = await fs.promises.stat(realPath);
  } catch {
    throw new Error("Target file does not exist");
  }
  if (!stat.isFile()) {
    throw new Error("Target path is not a file");
  }
  const name = path.basename(realPath) || realPath;
  const ext = extOf(name);
  const category = classifyExtension(ext, name, false);
  const mime = mimeForFile(ext, category);

  if (category === "image") {
    if (stat.size > MAX_PREVIEW_IMAGE_BYTES) {
      return {
        previewable: false,
        name,
        path: realPath,
        size: stat.size,
        mime,
      };
    }
    let imageUrl = null;
    if (stat.size <= MAX_PREVIEW_RAW_IMAGE_BYTES) {
      const buf = await fs.promises.readFile(realPath);
      imageUrl = `data:${mime};base64,${buf.toString("base64")}`;
    } else if (nativeImage && typeof nativeImage.createFromPath === "function") {
      const img = nativeImage.createFromPath(realPath);
      if (img && !img.isEmpty()) {
        const sz = img.getSize();
        const scaled =
          sz.width > 2048 || sz.height > 2048
            ? sz.width >= sz.height
              ? img.resize({ width: 2048, quality: "better" })
              : img.resize({ height: 2048, quality: "better" })
            : img;
        imageUrl = `data:image/jpeg;base64,${scaled.toJPEG(88).toString("base64")}`;
      }
    }
    return {
      previewable: Boolean(imageUrl),
      name,
      path: realPath,
      size: stat.size,
      mime,
      image_url: imageUrl || undefined,
    };
  }

  if (category === "svg") {
    if (stat.size > MAX_PREVIEW_SVG_BYTES) {
      return { previewable: false, name, path: realPath, size: stat.size, mime };
    }
    const text = await fs.promises.readFile(realPath, "utf8");
    return {
      previewable: true,
      name,
      path: realPath,
      size: stat.size,
      mime,
      text,
    };
  }

  const shouldTryText =
    TEXT_PREVIEW_EXTS.has(ext) ||
    WELL_KNOWN_CODE_NAMES.has(name.toLowerCase()) ||
    (category === "document" && (ext === "txt" || ext === "md" || ext === "markdown" || ext === "log"));

  if (shouldTryText) {
    const readLen = Math.min(stat.size, MAX_PREVIEW_TEXT_BYTES);
    const handle = await fs.promises.open(realPath, "r");
    try {
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await handle.read(buf, 0, readLen, 0);
      const slice = buf.subarray(0, bytesRead);
      // Reject binary content containing NUL bytes
      if (!slice.includes(0)) {
        return {
          previewable: true,
          name,
          path: realPath,
          size: stat.size,
          mime,
          text: new TextDecoder().decode(slice, { stream: stat.size > MAX_PREVIEW_TEXT_BYTES }),
          truncated: stat.size > MAX_PREVIEW_TEXT_BYTES,
        };
      }
    } finally {
      await handle.close();
    }
  }

  return {
    previewable: false,
    name,
    path: realPath,
    size: stat.size,
    mime,
  };
}

module.exports = {
  classifyExtension,
  inspectLocalPaths,
  previewLocalFile,
};
