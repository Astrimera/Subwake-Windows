"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { SETUP_NAME, parseVersion, isRepository, MAX_INSTALLER_BYTES } = require("../desktop/electron-app/electron/updateReleases.cjs");
const { signingPayload } = require("../desktop/electron-app/electron/updateSignature.cjs");

async function signInstaller([file, repository, releaseTag, privateKeyPath, ...options]) {
  const version = parseVersion(releaseTag);
  if (!file || path.basename(file) !== SETUP_NAME || !isRepository(repository) || !version ||
      !privateKeyPath || options.some(option => option !== "--prerelease")) {
    throw new Error("Usage: node installer/sign-update.cjs <Subwake-Setup.exe> <owner/repo> <version> <Ed25519 private-key file> [--prerelease]");
  }
  const key = crypto.createPrivateKey(await fs.promises.readFile(privateKeyPath));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Signing requires an Ed25519 private key");
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) {
    bytes += chunk.length;
    if (bytes > MAX_INSTALLER_BYTES) throw new Error("Installer exceeds updater size limit");
    hash.update(chunk);
  }
  if (bytes <= 16) throw new Error("Installer is too small");
  const prerelease = options.includes("--prerelease") || version.prerelease.length > 0;
  const payload = signingPayload(repository, { version, bytes, prerelease, digest: hash.digest("hex") });
  const signature = crypto.sign(null, payload, key).toString("base64");
  await fs.promises.writeFile(file + ".sig", signature + "\n");
}

if (require.main === module) signInstaller(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
