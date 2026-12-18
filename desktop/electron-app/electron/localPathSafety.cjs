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

// The destination is exclusively created. Neither Save As nor reopening a
// temporary attachment may replace a user's existing file or edited copy.
async function writeNewCopy(destination, buffer) {
  const file = await fs.open(assertSafeLocalPathString(destination), "wx", 0o600);
  try {
    await file.writeFile(buffer);
  } catch (error) {
    await file.close().catch(() => {});
    await fs.unlink(destination).catch(() => {});
    throw error;
  }
  await file.close();
}

async function cacheFolder(root, name) {
  if (!name || name === "." || name === ".." || path.basename(name) !== name) throw new Error("Invalid cache folder");
  const folder = assertSafeLocalPathString(path.join(root, name));
  try {
    await fs.mkdir(folder, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  const stat = await fs.lstat(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(folder, await fs.realpath(folder))) {
    throw new Error("Invalid attachment cache directory");
  }
  return folder;
}

const cacheWrites = new Map();

async function cacheAttachment(temp, id, filename, buffer) {
  if (!filename || path.basename(filename) !== filename || filename === "." || filename === "..") {
    throw new Error("Invalid attachment filename");
  }
  const root = await cacheFolder(await fs.realpath(temp), "subwake-v1-files");
  const folder = await cacheFolder(root, id);
  const { name, ext } = path.parse(filename);
  // Serialize the short local write so two Open / Reveal clicks reuse one file.
  const key = path.join(folder, filename);
  const task = (cacheWrites.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
    for (let i = 1; i <= 64; i++) {
      const current = i === 1 ? key : path.join(folder, name + " (" + i + ")" + ext);
      try {
        await writeNewCopy(current, buffer);
        return current;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      try {
        const stat = await fs.lstat(current);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size === buffer.length &&
            (await fs.readFile(current)).equals(buffer)) return current;
      } catch (error) {
        // A locked copy may still be open in its editor.
        if (!["EACCES", "EBUSY", "ENOENT", "EPERM"].includes(error?.code)) throw error;
      }
    }
    throw new Error("Too many edited copies. Save the original under a different name.");
  });
  cacheWrites.set(key, task);
  try { return await task; }
  finally { if (cacheWrites.get(key) === task) cacheWrites.delete(key); }
}

module.exports = {
  WINDOWS_RESERVED_DEVICE_RE, assertSafeLocalPathString, openLocalPath, openResolvedLocalPath,
  writeNewCopy, cacheAttachment,
};
