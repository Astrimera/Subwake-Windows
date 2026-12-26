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
const WEB_HOSTS = new Set(["github.com"]);
const MIRROR_REPOSITORY = "astrimera/subwake-windows";
const MIRROR_HOST = "download.subwake.dev";
const MIRROR_HOSTS = new Set([MIRROR_HOST]);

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
function fetchUpdate(net, url, { headers, signal, credentials, cache, method = "GET" }, hosts) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    assertUpdateUrl(url, hosts);
    const request = net.request({ url, method, headers, credentials, cache, redirect: "manual" });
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
      const length = response.headers?.["content-length"];
      resolve({ status, ok: status >= 200 && status < 300, url: current, body,
        contentLength: Array.isArray(length) ? length[0] : length });
    });
    request.end();
  });
}

async function openResponse(fetch, url, hosts, headers, signal, method = "GET") {
  const response = await fetch(url, { method, headers, signal, credentials: "omit", cache: "no-store" }, hosts);
  try {
    assertUpdateUrl(response.url, hosts);
    if (!response.ok || (!response.body && method !== "HEAD")) {
      throw Object.assign(new Error(`Unexpected update response (${response.status})`), { status: response.status });
    }
    return response;
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
}

async function releaseText(response, limit = MAX_RELEASES_BYTES) {
  let length = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > limit) throw new Error("Release list exceeds its size limit");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

// GitHub's unauthenticated REST quota is shared by everyone on the same egress IP.
// Public release pages supply candidate metadata only. A valid publisher signature
// over the exact version, channel, byte count and digest is still required below.
async function publicRelease(fetch, installation, channel, signal) {
  const { repository, currentVersion } = installation;
  const base = `https://github.com/${repository}/releases`;
  const tagPrefix = base + "/tag/";
  const headers = { "User-Agent": "Subwake-Updater" };
  const head = async (url, hosts) => {
    const res = await openResponse(fetch, url, hosts, headers, signal, "HEAD");
    await res.body?.cancel();
    return res;
  };
  let tags;
  if (channel === "stable") {
    const latest = await head(base + "/latest", WEB_HOSTS);
    tags = [latest.url];
  } else {
    const feed = await releaseText(await openResponse(fetch, base + ".atom", WEB_HOSTS, headers, signal));
    tags = Array.from(feed.matchAll(/<link\b[^>]*\bhref="([^"]+)"/g), match => match[1]);
  }
  const candidates = tags.filter(url => url.startsWith(tagPrefix))
    .map(url => url.slice(tagPrefix.length))
    .map(tag => ({ tag, version: parseVersion(tag) }))
    .filter(({ version }) => version && (channel === "beta" || !version.prerelease.length))
    .sort((a, b) => compareVersions(b.version, a.version));
  if (!candidates.length) throw new Error("Invalid public release list");
  const { tag, version } = candidates[0];
  if (compareVersions(version, currentVersion) <= 0) return null;

  const assetPath = `/${repository}/releases/download/${encodeURIComponent(tag)}/${SETUP_NAME}`;
  const assets = await releaseText(await openResponse(fetch,
    base + "/expanded_assets/" + encodeURIComponent(tag), WEB_HOSTS, headers, signal));
  const row = assets.split("</li>").find(item => item.includes(`href="${assetPath}"`));
  const digest = row?.match(/\bsha256:([0-9a-f]{64})\b/i)?.[1]?.toLowerCase();
  if (!digest) throw new Error("Missing public installer digest");
  const url = "https://github.com" + assetPath;
  const info = await head(url, RELEASE_HOSTS);
  const bytes = Number(info.contentLength);
  if (!Number.isSafeInteger(bytes) || bytes <= 16 || bytes > MAX_INSTALLER_BYTES) {
    throw new Error("Invalid public installer size");
  }
  // Atom omits GitHub's prerelease flag for preview builds without a SemVer suffix.
  const prerelease = version.prerelease.length > 0 ? true : channel === "beta" ? null : false;
  return { version, prerelease, bytes, digest, url };
}

async function lookupRelease(fetch, installation, channel, signal) {
  let releases;
  try {
    releases = await openResponse(
      fetch,
      `https://api.github.com/repos/${installation.repository}/releases?per_page=100`,
      new Set(["api.github.com"]),
      { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Subwake-Updater" },
      signal
    );
  } catch (error) {
    if (signal.aborted || (error.status !== 403 && error.status !== 429)) throw error;
    return publicRelease(fetch, installation, channel, signal);
  }
  const rows = JSON.parse(await releaseText(releases));
  if (!Array.isArray(rows)) throw new Error("Invalid release list");
  return selectUpdate(rows, installation, channel);
}

async function findGitHubUpdate(fetch, installation, channel, signal) {
  const update = await lookupRelease(fetch, installation, channel,
    AbortSignal.any([signal, AbortSignal.timeout(30000)]));
  if (!update) return null;
  const signed = await openResponse(fetch, update.url + ".sig", RELEASE_HOSTS,
    { Accept: "application/octet-stream" }, AbortSignal.any([signal, AbortSignal.timeout(30000)]));
  let signature = "";
  for await (const chunk of signed.body) {
    if (signature.length + chunk.byteLength > 128) throw new Error("Invalid update signature length");
    signature += Buffer.from(chunk).toString("latin1");
  }
  update.signature = signature.trim();
  if (channel === "beta" && update.prerelease === null) {
    update.prerelease = isAuthentic(installation, { ...update, prerelease: true });
  }
  if (!isAuthentic(installation, update)) throw new Error("Invalid publisher signature on update");
  return update;
}

// Only the signed metadata is portable. Never follow a URL supplied by a manifest.
async function mirrorRelease(fetch, installation, channel, signal) {
  const origin = "https://" + MIRROR_HOST;
  const response = await openResponse(fetch, origin + "/" + channel + ".json", MIRROR_HOSTS,
    { Accept: "application/json", "User-Agent": "Subwake-Updater" },
    AbortSignal.any([signal, AbortSignal.timeout(7000)]));
  const data = JSON.parse(await releaseText(response, 4096));
  const version = parseVersion(data?.version);
  if (!version || version.name !== data.version ||
      data.prerelease !== (channel === "beta") || (!data.prerelease && version.prerelease.length) ||
      !Number.isSafeInteger(data.bytes) || data.bytes <= 16 || data.bytes > MAX_INSTALLER_BYTES ||
      typeof data.digest !== "string" || !/^[a-f0-9]{64}$/.test(data.digest)) {
    throw new Error("Invalid mirror release metadata");
  }
  const { prerelease, digest, signature, bytes } = data;
  const update = { version, prerelease, digest, signature, bytes };
  if (!isAuthentic(installation, update)) throw new Error("Invalid mirror publisher signature");
  const asset = "/v" + encodeURIComponent(version.name) + "/" + SETUP_NAME;
  return { ...update, url: origin + asset,
    fallbackUrl: "https://github.com/" + installation.repository + "/releases/download" + asset };
}

async function findUpdate(fetch, installation, channel, signal, cachedVersion) {
  signal.throwIfAborted();
  if (installation.repository.toLowerCase() !== MIRROR_REPOSITORY) {
    return findGitHubUpdate(fetch, installation, channel, signal);
  }
  // Check both during publication skew. Beta users also receive stable releases.
  const channels = channel === "beta" ? ["stable", "beta"] : ["stable"];
  const github = new AbortController();
  const primary = Promise.allSettled([
    findGitHubUpdate(fetch, installation, channel, AbortSignal.any([signal, github.signal])),
  ]);
  const results = await Promise.allSettled(channels.map(name => mirrorRelease(fetch, installation, name, signal)));
  // Give a slow GitHub feed a short grace period only if we already have a verified feed.
  let timer;
  if (results.some(r => r.status === "fulfilled" && compareVersions(r.value.version, installation.currentVersion) >= 0)) {
    timer = setTimeout(() => github.abort(), 6000);
  }
  const [gh] = await primary;
  clearTimeout(timer);
  signal.throwIfAborted();
  let newest = gh.status === "fulfilled" ? gh.value : null;
  let current = false;
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    const candidate = result.value;
    const order = compareVersions(candidate.version, installation.currentVersion);
    if (order === 0) current = true;
    if (order <= 0) continue;
    if (newest && compareVersions(candidate.version, newest.version) < 0) continue;
    if (newest && candidate.version.name === newest.version.name && candidate.signature !== newest.signature) {
      throw new Error("Conflicting signed update metadata");
    }
    newest = candidate;
  }
  if (!newest && !current && gh.status === "rejected") throw gh.reason;
  // An incomplete check must not discard a newer verified offline installer
  // just because the reachable feed still lists an older release.
  if (cachedVersion && (!newest || compareVersions(newest.version, cachedVersion) < 0) &&
      (gh.status === "rejected" || results.some(r => r.status === "rejected"))) {
    throw new Error("Incomplete release check for cached update");
  }
  return newest;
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
  if (!update.fallbackUrl) return downloadFrom(fetch, update.url, RELEASE_HOSTS, update, destination, report, signal);
  try {
    await downloadFrom(fetch, update.url, MIRROR_HOSTS, update, destination, report, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (["ENOSPC", "EACCES", "EPERM", "EROFS"].includes(error.code)) throw error;
    report(0, update.bytes);
    await downloadFrom(fetch, update.fallbackUrl, RELEASE_HOSTS, update, destination, report, signal);
  }
}

async function downloadFrom(fetch, url, hosts, update, destination, report, signal) {
  const part = `${destination}.${crypto.randomUUID()}.part`;
  const stalled = new AbortController();
  const timeout = AbortSignal.any([signal, stalled.signal, AbortSignal.timeout(30 * 60 * 1000)]);
  const idleTimer = setTimeout(() => stalled.abort(), 45000);
  const hash = crypto.createHash("sha256");
  let received = 0;
  try {
    const response = await openResponse(fetch, url, hosts, { Accept: "application/octet-stream" }, timeout);
    const meter = new Transform({
      transform(chunk, _encoding, done) {
        idleTimer.refresh();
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
    clearTimeout(idleTimer);
    await fs.promises.rm(part, { force: true }).catch(() => {});
  }
}

module.exports = { fetchUpdate, readInstallation, installationInfo, isRepository, parseVersion, compareVersions, selectUpdate, findUpdate, verifyInstaller, downloadInstaller, SETUP_NAME, MAX_INSTALLER_BYTES };
