"use strict";

const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { parseVersion, compareVersions, MAX_INSTALLER_BYTES } = require("./updateReleases.cjs");
const { isAuthentic } = require("./updateSignature.cjs");

async function readReceipt(file, installation, channel) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 2048) return null;
    const entry = JSON.parse(await fs.readFile(file, "utf8"));
    const version = parseVersion(entry.version);
    if (!version || compareVersions(version, installation.currentVersion) <= 0 ||
        typeof entry.prerelease !== "boolean" || (channel === "stable" && (entry.prerelease || version.prerelease.length)) ||
        !Number.isSafeInteger(entry.bytes) || entry.bytes <= 16 || entry.bytes > MAX_INSTALLER_BYTES ||
        typeof entry.digest !== "string" || !/^[a-f0-9]{64}$/.test(entry.digest)) return null;
    const update = { version, prerelease: entry.prerelease, bytes: entry.bytes, digest: entry.digest, signature: entry.signature };
    return isAuthentic(installation, update) ? update : null;
  } catch {
    // Unsigned caches from earlier versions and interrupted writes are cache misses.
    return null;
  }
}

async function saveReceipt(file, update) {
  const { version, prerelease, bytes, digest, signature } = update;
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(tmp, JSON.stringify({ version: version.name, prerelease, bytes, digest, signature }), { flag: "wx", mode: 0o600 });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

module.exports = { readReceipt, saveReceipt };
