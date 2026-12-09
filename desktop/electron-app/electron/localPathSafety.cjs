"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const WINDOWS_RESERVED_DEVICE_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

function assertSafeLocalPathString(targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
    throw new Error("Invalid local file path");
  }
  const value = targetPath.trim();
  if (/^[\\/]{2}/.test(value)) {
    throw new Error("UNC and device paths are not allowed");
  }
  if (!path.isAbsolute(value)) throw new Error("Path must be absolute");
  if (process.platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/.test(value)) throw new Error("Windows path must include a local drive letter");
    if (value.slice(3).split(/[\\/]+/).some(part => part.includes(":") || WINDOWS_RESERVED_DEVICE_RE.test(part))) {
      throw new Error("Reserved Windows device paths are not allowed");
    }
  }
  return value;
}

// Unrecognized types can have executable shell associations. The user can
// inspect those files in Explorer without invoking the registered handler.
const VIEWABLE_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".log", ".json", ".yaml", ".yml", ".toml",
  ".pdf", ".docx", ".pptx", ".xlsx",
  ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif",
  ".mp3", ".wav", ".flac", ".ogg", ".mp4", ".webm", ".mov",
]);

async function openResolvedLocalPath(shell, requestedPath, realPath, revealOnly) {
  assertSafeLocalPathString(requestedPath);
  assertSafeLocalPathString(realPath);
  const stat = await fs.stat(realPath);
  const viewable = stat.isFile()
    && VIEWABLE_EXTENSIONS.has(path.extname(requestedPath).toLowerCase())
    && VIEWABLE_EXTENSIONS.has(path.extname(realPath).toLowerCase());
  const shellFolder = process.platform === "win32"
    && [requestedPath, realPath].some(p => /\.\{[0-9a-f-]+\}(?:[\\/]|$)/i.test(p));
  if (revealOnly || shellFolder || (!stat.isDirectory() && !viewable)) {
    shell.showItemInFolder(realPath);
    return { ok: true, revealed: true, opened: false };
  }
  const error = await shell.openPath(realPath);
  if (error) throw new Error(error);
  return { ok: true, opened: true, revealed: false };
}

async function openLocalPath(shell, targetPath, revealOnly = false) {
  const requested = path.resolve(assertSafeLocalPathString(targetPath));
  let real;
  try {
    real = await fs.realpath(requested);
  } catch {
    throw new Error("Target file or folder does not exist");
  }
  return openResolvedLocalPath(shell, requested, real, revealOnly);
}

module.exports = { WINDOWS_RESERVED_DEVICE_RE, assertSafeLocalPathString, openLocalPath, openResolvedLocalPath };
