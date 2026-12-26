"use strict";

// Run after signing. Upload v<version>/ first, then stable.json or beta.json.
// The staging directory contains only public objects, never publisher keys.
const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const path = require("node:path");
const { parseVersion, SETUP_NAME, MAX_INSTALLER_BYTES } = require("../desktop/electron-app/electron/updateReleases.cjs");
const { isAuthentic, releasePublicKey } = require("../desktop/electron-app/electron/updateSignature.cjs");

async function prepare([dir, tag, publicPem, dest, ...flags]) {
  const version = parseVersion(tag);
  if (!dir || !version || !publicPem || !dest || flags.some(f => f !== "--prerelease")) {
    throw new Error("Usage: node installer/prepare-r2.cjs <signed-folder> <version> <public-key.pem> <new-output-folder> [--prerelease]");
  }
  const installation = {
    repository: "Astrimera/Subwake-Windows",
    publicKey: releasePublicKey(await fs.readFile(publicPem, "utf8")),
  };
  const src = path.join(dir, SETUP_NAME);
  const signature = (await fs.readFile(src + ".sig", "ascii")).trim();
  const prerelease = flags.includes("--prerelease") || version.prerelease.length > 0;
  const stat = await fs.lstat(src);
  if (!stat.isFile() || stat.size <= 16 || stat.size > MAX_INSTALLER_BYTES) throw new Error("Invalid installer size");
  const bytes = stat.size;
  const hash = crypto.createHash("sha256");
  for await (const chunk of require("node:fs").createReadStream(src)) hash.update(chunk);
  const digest = hash.digest("hex");
  if (!isAuthentic(installation, { version, prerelease, bytes, digest, signature })) {
    throw new Error("Installer, version, channel or publisher signature mismatch");
  }
  const folder = path.join(dest, "v" + version.name);
  await fs.mkdir(dest);
  await fs.mkdir(folder);
  await fs.copyFile(src, path.join(folder, SETUP_NAME), fs.constants.COPYFILE_EXCL);
  await fs.writeFile(path.join(folder, SETUP_NAME + ".sig"), signature + "\n", { flag: "wx" });
  const manifest = { version: version.name, prerelease, bytes, digest, signature };
  const channel = prerelease ? "beta" : "stable";
  await fs.writeFile(path.join(dest, channel + ".json"), JSON.stringify(manifest) + "\n", { flag: "wx" });
  console.log("Staged verified", channel, version.name, bytes, digest);
}

if (require.main === module) prepare(process.argv.slice(2)).catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
