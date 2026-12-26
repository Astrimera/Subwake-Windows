"use strict";

const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { parseVersion, compareVersions, MAX_INSTALLER_BYTES, verifyInstaller } = require("./updateReleases.cjs");
const { isAuthentic } = require("./updateSignature.cjs");

async function signedReceipt(file, installation) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 2048) return null;
    const entry = JSON.parse(await fs.readFile(file, "utf8"));
    const version = parseVersion(entry.version);
    if (!version || typeof entry.prerelease !== "boolean" ||
        !Number.isSafeInteger(entry.bytes) || entry.bytes <= 16 || entry.bytes > MAX_INSTALLER_BYTES ||
        typeof entry.digest !== "string" || !/^[a-f0-9]{64}$/.test(entry.digest)) return null;
    const update = { version, prerelease: entry.prerelease, bytes: entry.bytes, digest: entry.digest, signature: entry.signature };
    return isAuthentic(installation, update) ? update : null;
  } catch {
    // Unsigned caches from earlier versions and interrupted writes are cache misses.
    return null;
  }
}

async function readReceipt(file, installation, channel) {
  const entry = await signedReceipt(file, installation);
  if (!entry || compareVersions(entry.version, installation.currentVersion) <= 0 ||
      (channel === "stable" && (entry.prerelease || entry.version.prerelease.length))) return null;
  return entry;
}

// Leave unrecognized files, pending installs and offline upgrades untouched.
// Never follow a redirected cache directory or remove a file replaced during hashing.
async function retireInstalledUpdate(receipt, installer, installation) {
  if (!installation || !(await fs.lstat(path.dirname(installer))).isDirectory()) return;
  const entry = await signedReceipt(receipt, installation);
  if (!entry || entry.version.name !== installation.currentVersion.name) return;
  const before = await fs.lstat(installer, { bigint: true });
  if (!before.isFile() || !await verifyInstaller(installer, entry)) return;
  const after = await fs.lstat(installer, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
      !after.isFile() || (await signedReceipt(receipt, installation))?.signature !== entry.signature) return;
  await fs.unlink(installer);
  await fs.unlink(receipt);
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

module.exports = { readReceipt, saveReceipt, retireInstalledUpdate };
