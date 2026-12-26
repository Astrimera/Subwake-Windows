"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const { releasePublicKey, isAuthentic } = require("./updateSignature.cjs");
const SETUP_NAME = "Subwake-Setup.exe";
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
const MAX_RELEASES_BYTES = 8 * 1024 * 1024;
const RELEASE_HOSTS = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);

function parseVersion(raw) {
  if (typeof raw !== "string" || raw.length > 100 || raw.trim() !== raw) return null;
  const match = /^v?((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9a-z-]+(?:\.[0-9a-z-]+)*))?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?)$/i.exec(raw);
  if (!match) return null;
  const prerelease = match[5]?.split(".") ?? [];
  if (prerelease.some((part) => /^0\d+$/.test(part))) return null;
  return { name: match[1], core: match.slice(2, 5).map(BigInt), prerelease };
}

function compareVersions(left, right) {
  const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;
  for (let i = 0; i < left.core.length; i++) {
    const order = compare(left.core[i], right.core[i]);
    if (order) return order;
  }
  if (!left.prerelease.length || !right.prerelease.length) {
    return compare(!left.prerelease.length, !right.prerelease.length);
  }
  for (let i = 0; i < Math.min(left.prerelease.length, right.prerelease.length); i++) {
    const a = left.prerelease[i];
    const b = right.prerelease[i];
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    const order = aNumeric && bNumeric
      ? compare(BigInt(a), BigInt(b))
      : aNumeric !== bNumeric
        ? aNumeric ? -1 : 1
        : compare(a, b);
    if (order) return order;
  }
  return compare(left.prerelease.length, right.prerelease.length);
}

function isRepository(value) {
  return typeof value === "string" && value.trim() === value &&
    /^[\w-]+\/[\w.-]+$/.test(value) && !/\/(?:\.|\.\.)$/.test(value);
}

function installationInfo(execPath, appPath, platform = process.platform, arch = process.arch) {
  const unknown = { installation: null, installedVersion: null, unavailableReason: "portable" };
  if (platform !== "win32" || arch !== "x64" || path.basename(execPath).toLowerCase() !== "subwakeapp.exe") {
    return unknown;
  }
  const installDir = path.dirname(path.dirname(execPath));
  let currentVersion;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(installDir, "install-config.json"), "utf8"));
    currentVersion = parseVersion(config.version);
    if (config.app !== "Subwake" || !currentVersion || !fs.statSync(path.join(installDir, "Subwake.exe")).isFile()) {
      return unknown;
    }
  } catch {
    return unknown;
  }
  const info = { installation: null, installedVersion: currentVersion.name, unavailableReason: "feed" };
  try {
    const feedPath = path.join(appPath, "update-feed.json");
    const { repository, publicKeyPem } = JSON.parse(fs.readFileSync(feedPath, "utf8"));
    if (!isRepository(repository)) return info;
    info.unavailableReason = "publisher";
    const installation = { installDir, currentVersion, repository, publicKey: releasePublicKey(publicKeyPem) };
    return { installation, installedVersion: currentVersion.name, unavailableReason: null };
  } catch {
    return info;
  }
}

function readInstallation(...args) {
  return installationInfo(...args).installation;
}

function selectUpdate(releases, { currentVersion, repository }, channel) {
  let newest = null;
  for (const release of releases) {
    if (release?.draft !== false || typeof release.prerelease !== "boolean") continue;
    const version = parseVersion(release.tag_name);
    if (!version || compareVersions(version, currentVersion) <= 0) continue;
    if (channel === "stable" && (release.prerelease || version.prerelease.length)) continue;

    const asset = Array.isArray(release.assets) && release.assets.find((entry) =>
      entry?.name === SETUP_NAME && entry.state === "uploaded" &&
      Number.isSafeInteger(entry.size) && entry.size > 16 && entry.size <= MAX_INSTALLER_BYTES &&
      typeof entry.digest === "string" && /^sha256:[a-f0-9]{64}$/i.test(entry.digest)
    );
    if (!asset || (newest && compareVersions(version, newest.version) <= 0)) continue;
    newest = {
      version,
      prerelease: release.prerelease,
      bytes: asset.size,
      digest: asset.digest.slice(7).toLowerCase(),
      url: `https://github.com/${repository}/releases/download/${encodeURIComponent(release.tag_name)}/${SETUP_NAME}`,
    };
  }
  return newest;
}

function assertUpdateUrl(raw, hosts) {
  if (!URL.canParse(raw)) throw new Error("Invalid update URL");
  const target = new URL(raw);
  if (target.protocol !== "https:" || target.username || target.password ||
      target.port || !hosts.has(target.hostname)) {
    throw new Error("Unexpected update source");
  }
}

// Electron net.fetch can return an empty Response.url even after a redirect.
// Track the actual hops with ClientRequest and authorize each before following it.
function fetchUpdate(net, url, { headers, signal, credentials, cache }, hosts) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    assertUpdateUrl(url, hosts);
    const request = net.request({ url, headers, credentials, cache, redirect: "manual" });
    let current = url;
    let redirects = 0;
    let stream;
    const fail = (error) => {
      if (stream) stream.destroy(error);
      else reject(error);
    };
    const cancel = () => {
      fail(signal.reason);
      request.abort();
    };
    signal.addEventListener("abort", cancel, { once: true });
    request.once("close", () => signal.removeEventListener("abort", cancel));
    request.on("error", fail);
    request.on("redirect", (_status, _method, next) => {
      try {
        if (++redirects > 5) throw new Error("Too many update redirects");
        assertUpdateUrl(next, hosts);
        current = next;
        request.followRedirect();
      } catch (error) {
        reject(error);
        request.abort();
      }
    });
    request.once("response", (response) => {
      stream = response;
      const status = response.statusCode;
      const body = Readable.toWeb(response, {
        strategy: { highWaterMark: 256 * 1024, size: chunk => chunk.byteLength },
      });
      response.once("aborted", () => fail(new Error("Update response interrupted")));
      response.once("close", () => { if (!response.readableEnded) request.abort(); });
      resolve({ status, ok: status >= 200 && status < 300, url: current, body });
    });
    request.end();
  });
}

async function openResponse(fetch, url, hosts, headers, signal) {
  const response = await fetch(url, { headers, signal, credentials: "omit", cache: "no-store" }, hosts);
  try {
    assertUpdateUrl(response.url, hosts);
    if (!response.ok || !response.body) throw new Error(`Unexpected update response (${response.status})`);
    return response;
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
}

async function findUpdate(fetch, installation, channel, signal) {
  const releases = await openResponse(
    fetch,
    `https://api.github.com/repos/${installation.repository}/releases?per_page=100`,
    new Set(["api.github.com"]),
    { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Subwake-Updater" },
    AbortSignal.any([signal, AbortSignal.timeout(30000)])
  );
  let length = 0;
  const chunks = [];
  for await (const chunk of releases.body) {
    length += chunk.byteLength;
    if (length > MAX_RELEASES_BYTES) throw new Error("Release list exceeds its size limit");
    chunks.push(Buffer.from(chunk));
  }
  const rows = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Array.isArray(rows)) throw new Error("Invalid release list");
  const update = selectUpdate(rows, installation, channel);
  if (!update) return null;
  const signed = await openResponse(fetch, update.url + ".sig", RELEASE_HOSTS,
    { Accept: "application/octet-stream" }, AbortSignal.any([signal, AbortSignal.timeout(30000)]));
  let signature = "";
  for await (const chunk of signed.body) {
    if (signature.length + chunk.byteLength > 128) throw new Error("Invalid update signature length");
    signature += Buffer.from(chunk).toString("latin1");
  }
  update.signature = signature.trim();
  if (!isAuthentic(installation, update)) throw new Error("Invalid publisher signature on update");
  return update;
}

async function verifyInstaller(file, update, signal) {
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size !== update.bytes) return false;
    const hash = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
    return hash.digest("hex") === update.digest;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function downloadInstaller(fetch, update, destination, report, signal) {
  const part = `${destination}.${crypto.randomUUID()}.part`;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(30 * 60 * 1000)]);
  const hash = crypto.createHash("sha256");
  let received = 0;
  try {
    const response = await openResponse(fetch, update.url, RELEASE_HOSTS, { Accept: "application/octet-stream" }, timeout);
    const meter = new Transform({
      transform(chunk, _encoding, done) {
        received += chunk.length;
        if (received > update.bytes) {
          done(new Error("Installer exceeds the expected size"));
          return;
        }
        hash.update(chunk);
        report(received, update.bytes);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(part, { flags: "wx", mode: 0o600 }), { signal: timeout });
    if (received !== update.bytes || hash.digest("hex") !== update.digest) {
      throw new Error("Installer size or SHA-256 does not match its release");
    }
    signal.throwIfAborted();
    await fs.promises.rename(part, destination);
  } finally {
    await fs.promises.rm(part, { force: true }).catch(() => {});
  }
}

module.exports = { fetchUpdate, readInstallation, installationInfo, isRepository, parseVersion, compareVersions, selectUpdate, findUpdate, verifyInstaller, downloadInstaller, SETUP_NAME, MAX_INSTALLER_BYTES };
