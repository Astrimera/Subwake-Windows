import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { PassThrough } from "node:stream";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import updaterModule from "../electron/desktopUpdater.cjs";
import releasesModule from "../electron/updateReleases.cjs";
import signatureModule from "../electron/updateSignature.cjs";

const { DesktopUpdater } = updaterModule;
const { parseVersion, selectUpdate, SETUP_NAME } = releasesModule;
const { isAuthentic, signingPayload } = signatureModule;
const publisher = generateKeyPairSync("ed25519");
const installation = {
  repository: "Astrimera/Subwake",
  currentVersion: parseVersion("0.4.0"),
  installDir: "example-install",
  publicKey: publisher.publicKey,
};
const payload = Buffer.alloc(100, 42);
const digest = createHash("sha256").update(payload).digest("hex");

function release(tag, prerelease = false, asset = {}) {
  return {
    tag_name: tag,
    prerelease,
    draft: false,
    assets: [{ name: SETUP_NAME, size: payload.length, state: "uploaded", digest: `sha256:${digest}`, ...asset }],
  };
}

function response(body, url) {
  const result = new Response(body);
  Object.defineProperty(result, "url", { value: url });
  return result;
}

const official = { ...installation, repository: "Astrimera/Subwake-Windows" };
const mirror = "https://download.subwake.dev";
function signedFeed(version = "0.5.0", prerelease = false, hash = digest) {
  const data = { version: parseVersion(version), prerelease, bytes: payload.length, digest: hash };
  const signature = sign(null, signingPayload(official.repository, data), publisher.privateKey).toString("base64");
  return { ...data, version, signature };
}

function dualFeed({ stable = signedFeed(), beta, github, calls = [], cdnPayload = payload } = {}) {
  return async (url, options) => {
    calls.push(url);
    assert.equal(options.credentials, "omit");
    if (url === mirror + "/stable.json") return response(JSON.stringify(stable), url);
    if (url === mirror + "/beta.json" && beta) return response(JSON.stringify(beta), url);
    if (url.startsWith("https://api.github.com/") && github) {
      return response(JSON.stringify([release("v" + github.version, github.prerelease)]), url);
    }
    if (url.startsWith("https://github.com/") && url.endsWith(".sig") && github) return response(github.signature, url);
    if (url.startsWith(mirror + "/") && url.endsWith(".exe")) return response(cdnPayload, url);
    if (url.startsWith("https://github.com/") && url.endsWith(".exe")) return response(payload, url);
    throw new Error("feed unavailable");
  };
}

test("official installer can update from R2 alone and ignores URLs in the manifest", async (t) => {
  const calls = [];
  const stable = { ...signedFeed(), url: "https://other.invalid/setup.exe", fallbackUrl: "https://other.invalid" };
  const updater = new DesktopUpdater({
    installation: official, userData: await isolated(t), fetch: dualFeed({ stable, calls }), onChange() {},
  });
  t.after(() => updater.stop());
  assert.equal((await updater.checkNow()).phase, "ready");
  assert.deepEqual(await fs.readFile(updater.installerPath), payload);
  assert.deepEqual(calls.filter(url => url.endsWith(".exe")), [mirror + "/v0.5.0/" + SETUP_NAME]);
  assert.ok(!calls.some(url => url.endsWith("beta.json")));
});

test("mirror verification rejects unsigned, altered, oversized and wrong-channel feeds", async () => {
  const signal = new AbortController().signal;
  const bad = [
    { ...signedFeed(), signature: "" }, { ...signedFeed(), version: "0.9.0" },
    { ...signedFeed(), comment: "x".repeat(4096) }, signedFeed("0.6.0-beta.1", false),
    signedFeed("0.6.0", true), { ...signedFeed(), digest: "0".repeat(64) },
  ];
  for (const stable of bad) {
    await assert.rejects(releasesModule.findUpdate(dualFeed({ stable }), official, "stable", signal));
    const gh = await releasesModule.findUpdate(dualFeed({ stable, github: signedFeed() }), official, "stable", signal);
    assert.equal(new URL(gh.url).hostname, "github.com");
  }
});

test("both feeds choose the newest eligible signed update, with R2 preferred for a match", async () => {
  const find = (config, channel = "stable") => releasesModule.findUpdate(
    dualFeed(config), official, channel, new AbortController().signal);
  assert.equal((await find({ github: signedFeed() })).url, mirror + "/v0.5.0/" + SETUP_NAME);
  assert.equal((await find({ github: signedFeed("0.7.0") })).version.name, "0.7.0");
  assert.equal((await find({ beta: signedFeed("0.8.0-rc.1", true) }, "beta")).version.name, "0.8.0-rc.1");
  assert.equal((await find({}, "beta")).version.name, "0.5.0");
  assert.equal(await find({ stable: signedFeed("0.4.0") }), null);
  await assert.rejects(find({ stable: signedFeed("0.3.0") }));
  await assert.rejects(find({ stable: signedFeed("0.5.0", false, "1".repeat(64)), github: signedFeed() }), /Conflicting/);
});

test("a corrupt R2 object retries the same signed release on GitHub and cleans up the failed file", async (t) => {
  const calls = [];
  const fetch = dualFeed({ cdnPayload: Buffer.alloc(payload.length), calls });
  const signal = new AbortController().signal;
  const update = await releasesModule.findUpdate(fetch, official, "stable", signal);
  const dir = await isolated(t);
  const output = path.join(dir, SETUP_NAME);
  await releasesModule.downloadInstaller(fetch, update, output, () => {}, signal);
  assert.deepEqual(calls.slice(-2), [mirror + "/v0.5.0/" + SETUP_NAME,
    "https://github.com/" + official.repository + "/releases/download/v0.5.0/" + SETUP_NAME]);
  assert.deepEqual(await fs.readdir(dir), [SETUP_NAME]);
  assert.deepEqual(await fs.readFile(output), payload);
});

test("mirror failures never bypass verification or retry a cancelled download", async (t) => {
  const controller = new AbortController();
  const update = await releasesModule.findUpdate(dualFeed(), official, "stable", controller.signal);
  const dir = await isolated(t);
  const attempt = fetch => releasesModule.downloadInstaller(fetch, update, path.join(dir, SETUP_NAME), () => {}, controller.signal);
  await assert.rejects(attempt(async () => response(payload, "https://other.invalid/setup.exe")), /Unexpected update source/);
  await assert.rejects(attempt(async url => response(Buffer.alloc(100), url)), /SHA-256/);
  let requests = 0;
  await assert.rejects(attempt(async () => {
    requests++;
    controller.abort();
    controller.signal.throwIfAborted();
  }), { name: "AbortError" });
  assert.equal(requests, 1);
  assert.deepEqual(await fs.readdir(dir), []);
});

test("an older reachable mirror cannot evict a newer verified offline download", async (t) => {
  const userData = await isolated(t);
  const first = new DesktopUpdater({ installation: official, userData, fetch: dualFeed(), onChange() {} });
  t.after(() => first.stop());
  assert.equal((await first.checkNow()).phase, "ready");
  first.stop();
  const next = new DesktopUpdater({
    installation: official, userData, fetch: dualFeed({ stable: signedFeed("0.4.0") }), onChange() {},
  });
  t.after(() => next.stop());
  const status = await next.checkNow();
  assert.equal(status.phase, "ready");
  assert.equal(status.version, "0.5.0");
  assert.equal(status.problem, "check");
  assert.deepEqual(await fs.readFile(next.installerPath), payload);
});

test("R2 staging only publishes verified files and separates preview manifests", async (t) => {
  const dir = await isolated(t);
  const publicPem = path.join(dir, "publisher.pem");
  const script = fileURLToPath(new URL("../../../installer/prepare-r2.cjs", import.meta.url));
  const stage = (dirName, ...flags) => promisify(execFile)(process.execPath,
    [script, dir, "v0.5.0", publicPem, path.join(dir, dirName), ...flags]);
  await fs.writeFile(publicPem, publisher.publicKey.export({ format: "pem", type: "spki" }));
  await fs.writeFile(path.join(dir, SETUP_NAME), payload);
  for (const channel of ["stable", "beta"]) {
    const data = signedFeed("0.5.0", channel === "beta");
    await fs.writeFile(path.join(dir, SETUP_NAME + ".sig"), data.signature + "\n");
    await stage(channel, ...channel === "beta" ? ["--prerelease"] : []);
    const output = path.join(dir, channel);
    assert.deepEqual((await fs.readdir(output)).sort(), [channel + ".json", "v0.5.0"]);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(output, channel + ".json"), "utf8")), data);
    assert.deepEqual((await fs.readdir(path.join(output, "v0.5.0"))).sort(), [SETUP_NAME, SETUP_NAME + ".sig"]);
  }
  await assert.rejects(stage("wrong-channel"), /signature mismatch/);
  await fs.writeFile(path.join(dir, SETUP_NAME), Buffer.alloc(payload.length));
  await assert.rejects(stage("corrupt", "--prerelease"), /signature mismatch/);
  await assert.rejects(fs.stat(path.join(dir, "corrupt")), { code: "ENOENT" });
});

function fixtureFetch(body = payload, onDownload = () => {}, signer = publisher.privateKey) {
  return async (url) => {
    if (url.startsWith("https://api.github.com/")) {
      return response(JSON.stringify([release("v0.5.0"), release("v0.6.0-beta.1", true)]), url);
    }
    if (url.endsWith(".sig")) {
      const prerelease = url.includes("v0.6.0-beta.1/");
      const version = parseVersion(prerelease ? "0.6.0-beta.1" : "0.5.0");
      const metadata = { version, prerelease, bytes: payload.length, digest };
      const signature = sign(null, signingPayload(installation.repository, metadata), signer).toString("base64");
      return response(signature, url);
    }
    onDownload(url);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(body.subarray(0, body.length / 2));
        controller.enqueue(body.subarray(body.length / 2));
        controller.close();
      },
    });
    return response(stream, "https://release-assets.githubusercontent.com/fixture");
  };
}

async function isolated(t) {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), "subwake-update-test-"));
  t.after(() => fs.rm(userData, { recursive: true, force: true }));
  return userData;
}

function electronRequest() {
  const req = new EventEmitter();
  req.end = () => {};
  req.abort = () => { req.aborted = true; req.emit("close"); };
  req.followRedirect = () => { req.followed = true; };
  const net = { request(options) { req.options = options; return req; } };
  return { net, req };
}

test("Electron checks a current release even when the response has no URL", async (t) => {
  const { net, req } = electronRequest();
  const updater = new DesktopUpdater({
    installation, userData: await isolated(t), onChange() {},
    fetch(...args) {
      const pending = releasesModule.fetchUpdate(net, ...args);
      const res = Object.assign(new PassThrough(), { statusCode: 200, url: "" });
      req.emit("response", res);
      res.end(JSON.stringify([release("v0.4.0")]));
      return pending;
    },
  });
  t.after(() => updater.stop());
  const result = await updater.checkNow();
  assert.equal(result.phase, "idle");
  assert.equal(result.problem, null);
  assert.ok(result.checkedAt > 0);
  assert.equal(req.options.credentials, "omit");
  assert.equal(req.options.cache, "no-store");
  assert.equal(req.options.redirect, "manual");
});

test("Electron follows approved installer redirects and streams the body", async (t) => {
  const { net, req } = electronRequest();
  const target = path.join(await isolated(t), SETUP_NAME);
  const asset = { url: "https://github.com/example/setup.exe", bytes: payload.length, digest };
  const pending = releasesModule.downloadInstaller(
    (...args) => releasesModule.fetchUpdate(net, ...args), asset, target, () => {}, new AbortController().signal
  );
  req.emit("redirect", 302, "GET", "https://release-assets.githubusercontent.com/installer");
  assert.equal(req.followed, true);
  const res = Object.assign(new PassThrough(), { statusCode: 200 });
  req.emit("response", res);
  res.end(payload);
  await pending;
  assert.deepEqual(await fs.readFile(target), payload);
});

function limitedFeed({ status = 403, tag = "v0.5.0", prerelease = false, bytes = payload.length,
  hash = digest, target, calls = [] } = {}) {
  const base = "https://github.com/" + installation.repository + "/releases";
  const asset = base + "/download/" + tag + "/" + SETUP_NAME;
  return async (url, options) => {
    const { method, credentials, headers } = options;
    assert.equal(credentials, "omit");
    assert(!Object.keys(headers).some(key => key.toLowerCase() === "authorization"));
    calls.push(method + " " + new URL(url).pathname);
    if (url.startsWith("https://api.github.com/")) {
      return { ok: false, url, status, body: new Response("limit").body };
    }
    if (url === base + "/latest" && method === "HEAD") {
      return { ok: true, status: 200, url: target ?? base + "/tag/" + tag };
    }
    if (url === base + ".atom") {
      return response(`<feed><link href="${base}/tag/v0.4.0"/><link href="${base}/tag/${tag}"/>
        <link href="https://github.com/other/project/releases/tag/v9.0.0"/></feed>`, url);
    }
    if (url === base + "/expanded_assets/" + tag) {
      const file = new URL(asset).pathname;
      return response(`<li><a href="${file}.sig"></a>sha256:${"0".repeat(64)}</li>
        <li><a href="${file}"></a>sha256:${hash}</li>`, url);
    }
    if (url === asset && method === "HEAD") return { ok: true, status: 200, url, contentLength: String(bytes) };
    if (url === asset + ".sig") {
      const metadata = { version: parseVersion(tag), prerelease, bytes: payload.length, digest };
      return response(sign(null, signingPayload(installation.repository, metadata), publisher.privateKey).toString("base64"), url);
    }
    assert.equal(url, asset);
    return response(payload, url);
  };
}

test("a rate-limited stable check uses public metadata, verifies the download and reuses it", async (t) => {
  const calls = [];
  const updater = new DesktopUpdater({
    installation, userData: await isolated(t), onChange() {}, fetch: limitedFeed({ calls }),
  });
  t.after(() => updater.stop());
  assert.equal((await updater.checkNow()).phase, "ready");
  assert.equal((await updater.checkNow()).problem, null);
  assert.equal(calls.filter(call => call.startsWith("GET ") && call.endsWith(".exe")).length, 1);
  assert.deepEqual(await fs.readFile(updater.installerPath), payload);
});

test("rate-limited checks honor the channel, current version and publisher's preview flag", async () => {
  const find = (options, channel = "stable") =>
    releasesModule.findUpdate(limitedFeed(options), installation, channel, new AbortController().signal);
  const calls = [];
  assert.equal(await find({ status: 429, tag: "v0.4.0", calls }), null);
  assert.equal(calls.length, 2);
  assert.equal((await find({ status: 429, tag: "v0.6.0-beta.1", prerelease: true }, "beta")).version.name, "0.6.0-beta.1");
  assert.equal((await find({ prerelease: true }, "beta")).prerelease, true);
  assert.equal((await find({}, "beta")).prerelease, false);
  await assert.rejects(find({ prerelease: true }), /signature/);
  await assert.rejects(find({ tag: "v0.6.0-beta.1" }), /Invalid public release/);
});

test("public metadata cannot substitute another repository, size or digest, or hide non-quota failures", async () => {
  for (const [options, expected] of [
    [{ target: "https://github.com/wrong/repo/releases/tag/v1.0.0" }, /Invalid public release/],
    [{ target: "https://example.org/redirect" }, /Unexpected update source/],
    [{ bytes: 0 }, /installer size/], [{ bytes: payload.length + 1 }, /signature/],
    [{ hash: "a".repeat(64) }, /signature/], [{ hash: "" }, /digest/],
    [{ status: 401 }, /401/],
  ]) {
    const calls = [];
    await assert.rejects(releasesModule.findUpdate(limitedFeed({ ...options, calls }),
      installation, "stable", new AbortController().signal), expected);
    assert(!calls.some(call => call.startsWith("GET ") && call.endsWith(".exe")));
    if (options.status === 401) assert.equal(calls.length, 1);
  }
});

test("Electron refuses unapproved update hops before following them", async () => {
  for (const next of ["http://api.github.com/list", "https://api.github.com.invalid/list",
    "https://api.github.com:8443/list", "https://user@api.github.com/list", "https://github.com/list", ""]) {
    const { net, req } = electronRequest();
    const pending = releasesModule.findUpdate(
      (...args) => releasesModule.fetchUpdate(net, ...args), installation, "stable", new AbortController().signal
    );
    req.emit("redirect", 302, "GET", next);
    await assert.rejects(pending, /Unexpected update source|Invalid update URL/);
    assert.ok(!req.followed && req.aborted);
  }
});

test("cancelling an Electron check stops both pending requests and open bodies", async () => {
  for (const hasHeaders of [false, true]) {
    const { net, req } = electronRequest();
    const controller = new AbortController();
    const pending = releasesModule.findUpdate(
      (...args) => releasesModule.fetchUpdate(net, ...args), installation, "stable", controller.signal
    );
    if (hasHeaders) {
      const res = Object.assign(new PassThrough(), { statusCode: 200 });
      req.emit("response", res);
      res.write("[");
    }
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(req.aborted, true);
  }
});

test("channels select the highest eligible release without downgrading", () => {
  const rows = [
    release("v0.5.1-beta.2", true),
    release("v0.5.1-beta.10", true),
    release("v0.5.1-beta.1"),
    release("v0.5.0"),
    release("v0.9.0", false, { digest: null }),
    { ...release("v1.0.0"), draft: true },
  ];
  assert.equal(selectUpdate(rows, installation, "stable").version.name, "0.5.0");
  assert.equal(selectUpdate(rows, installation, "beta").version.name, "0.5.1-beta.10");
  assert.equal(selectUpdate(rows, { ...installation, currentVersion: parseVersion("0.5.1-beta.10") }, "stable"), null);
  assert.equal(parseVersion("0.5.1-beta.01"), null);
  assert.equal(parseVersion("0.5.1\n"), null);
});

test("background download reports progress, reuses the verified installer, and installs on click", async (t) => {
  const userData = await isolated(t);
  const states = [];
  let downloads = 0;
  const fetch = fixtureFetch(payload, () => { downloads++; });
  const first = new DesktopUpdater({ userData, installation, fetch, onChange: (state) => states.push(state) });
  t.after(() => first.stop());
  await first.start();
  await first.check();
  assert.ok(states.some((state) => state.phase === "downloading" && state.progress === 50));
  assert.equal(first.status().phase, "ready");
  assert.equal(first.status().version, "0.5.0");
  first.stop();
  const reopened = new DesktopUpdater({ userData, installation, fetch, onChange: () => {} });
  t.after(() => reopened.stop());
  await reopened.start();
  await reopened.check();
  assert.equal(downloads, 1);
  assert.equal(reopened.status().phase, "ready");
  await reopened.install(async (file, version, installDir) => {
    assert.deepEqual(await fs.readFile(file), payload);
    assert.equal(version, "0.5.0");
    assert.equal(installDir, installation.installDir);
    assert.equal(reopened.status().phase, "installing");
  });
});

test("a second desktop blocks installation without losing the verified update or requiring another download", async t => {
  let downloads = 0;
  const updater = new DesktopUpdater({
    installation, userData: await isolated(t), onChange() {},
    fetch: fixtureFetch(payload, () => { downloads++; }),
  });
  t.after(() => updater.stop());
  await updater.checkNow();
  await updater.install(async () => {
    throw Object.assign(new Error("Other desktop"), { code: "update_instance" });
  });
  assert.equal(updater.status().phase, "ready");
  assert.equal(updater.status().problem, "instance");
  assert.equal(updater.installInFlight, false);
  let launched = false;
  await updater.install(async () => { launched = true; });
  assert(launched);
  assert.equal(updater.status().problem, null);
  assert.equal(downloads, 1);
});

test("turning updates off aborts the request and persists the channel preference", async (t) => {
  const userData = await isolated(t);
  let signal;
  let started;
  const requestStarted = new Promise((resolve) => { started = resolve; });
  const updater = new DesktopUpdater({
    userData,
    installation,
    fetch: (_url, options) => {
      signal = options.signal;
      started();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    onChange: () => {},
  });
  t.after(() => updater.stop());
  await updater.start();
  const checking = updater.check();
  await requestStarted;
  await updater.configure({ enabled: false, channel: "beta" });
  await checking;
  assert.equal(signal.aborted, true);
  assert.equal(updater.status().phase, "off");
  const reopened = new DesktopUpdater({
    userData, installation,
    fetch: () => assert.fail("disabled updater must not fetch"),
    onChange: () => {},
  });
  await reopened.start();
  assert.equal(reopened.status().phase, "off");
  assert.equal(reopened.status().channel, "beta");
});

test("manual checks deduplicate, keep background updates off and refuse a changed installer", async (t) => {
  const userData = await isolated(t);
  await fs.writeFile(path.join(userData, "update-preferences.json"), JSON.stringify({ enabled: false }));
  let calls = 0, downloads = 0;
  const transport = fixtureFetch(payload, () => { downloads++; });
  const updater = new DesktopUpdater({
    userData, installation, onChange: () => {},
    fetch(url, opts) {
      if (url.startsWith("https://api.github.com/")) calls++;
      return transport(url, opts);
    },
  });
  t.after(() => updater.stop());
  await updater.start();
  assert.equal(updater.status().phase, "off");
  assert.equal(calls, 0);
  await Promise.all([updater.checkNow(), updater.checkNow()]);
  assert.equal(calls, 1);
  assert.equal(downloads, 1);
  assert.equal(updater.status().phase, "ready");
  assert.equal(updater.status().enabled, false);
  assert.ok(updater.status().checkedAt > 0);
  assert.ok(!updater.timer);
  await fs.writeFile(path.join(userData, "updates", SETUP_NAME), Buffer.alloc(payload.length, 7));
  let launches = 0;
  await updater.install(() => { launches++; });
  assert.equal(launches, 0);
  assert.equal(updater.status().phase, "error");
  assert.equal(updater.status().problem, "download");
  assert.equal(calls, 1);
  assert.equal(updater.status().enabled, false);
});

test("a local build displays its version and cannot make an unverified one-off check", async (t) => {
  const userData = await isolated(t);
  const updater = new DesktopUpdater({
    userData, installation: null, installedVersion: "0.4.0", unavailableReason: "publisher",
    onChange: () => {}, fetch: () => assert.fail("unexpected fetch"),
  });
  t.after(() => updater.stop());
  await updater.start();
  const status = await updater.checkNow();
  assert.equal(status.phase, "unavailable");
  assert.equal(status.enabled, false);
  assert.equal(status.currentVersion, "0.4.0");
  assert.equal(status.unavailableReason, "publisher");
});

test("a corrupted release never becomes installable", async (t) => {
  const userData = await isolated(t);
  const updater = new DesktopUpdater({
    userData, installation, fetch: fixtureFetch(Buffer.alloc(payload.length, 99)),
    onChange: () => {},
  });
  t.after(() => updater.stop());
  await updater.start();
  await updater.check();
  assert.equal(updater.status().problem, "download");
  assert.deepEqual(await fs.readdir(path.join(userData, "updates")), []);
  await updater.install(() => assert.fail("unverified installer must not execute"));
});

test("the signing tool signs metadata for the intended publisher, version, channel, and installer", async (t) => {
  const temp = await isolated(t);
  const file = path.join(temp, SETUP_NAME);
  const key = path.join(temp, "test-only-key.pem");
  await fs.writeFile(file, payload);
  await fs.writeFile(key, publisher.privateKey.export({ format: "pem", type: "pkcs8" }));
  const script = fileURLToPath(new URL("../../../installer/sign-update.cjs", import.meta.url));
  await promisify(execFile)(process.execPath, [script, file, installation.repository, "v0.5.0", key, "--prerelease"]);
  const update = {
    version: parseVersion("0.5.0"), prerelease: true, bytes: payload.length, digest,
    signature: (await fs.readFile(file + ".sig", "utf8")).trim(),
  };
  assert.ok(isAuthentic(installation, update));
  assert.equal(isAuthentic({ ...installation, repository: "another/repository" }, update), false);
  assert.equal(isAuthentic(installation, { ...update, prerelease: false }), false);
  assert.equal(isAuthentic(installation, { ...update, version: parseVersion("0.5.1") }), false);
  assert.equal(isAuthentic(installation, { ...update, bytes: 101 }), false);
  assert.equal(isAuthentic(installation, { ...update, digest: "1".repeat(64) }), false);
});

test("an untrusted release signature blocks installer download and launch", async (t) => {
  const userData = await isolated(t);
  let downloads = 0;
  const signer = generateKeyPairSync("ed25519").privateKey;
  const updater = new DesktopUpdater({
    userData, installation, fetch: fixtureFetch(payload, () => { downloads++; }, signer), onChange: () => {},
  });
  t.after(() => updater.stop());
  await updater.start();
  await updater.check();
  assert.equal(updater.status().phase, "error");
  assert.equal(downloads, 0);
  await updater.install(() => assert.fail("untrusted publisher"));
});

test("only a packaged public Ed25519 key can enable the installed updater", async (t) => {
  const dir = await isolated(t);
  const appPath = path.join(dir, "app", "resources", "app");
  const execPath = path.join(dir, "app", "SubwakeApp.exe");
  await fs.mkdir(appPath, { recursive: true });
  await fs.writeFile(path.join(dir, "Subwake.exe"), "");
  await fs.writeFile(path.join(dir, "install-config.json"), JSON.stringify({ app: "Subwake", version: "0.4.0" }));
  const read = () => releasesModule.readInstallation(execPath, appPath, "win32", "x64");
  const setKey = (publicKeyPem) => fs.writeFile(path.join(appPath, "update-feed.json"),
    JSON.stringify({ repository: installation.repository, publicKeyPem }));
  const inspect = () => releasesModule.installationInfo(execPath, appPath, "win32", "x64");
  assert.equal(inspect().unavailableReason, "feed");
  await setKey(undefined);
  assert.equal(read(), null);
  assert.equal(inspect().unavailableReason, "publisher");
  assert.equal(inspect().installedVersion, "0.4.0");
  await setKey(publisher.privateKey.export({ format: "pem", type: "pkcs8" }));
  assert.equal(read(), null);
  await setKey(publisher.publicKey.export({ format: "pem", type: "spki" }));
  assert.ok(read().publicKey.equals(publisher.publicKey));
});

test("a beta receipt cannot be installed after switching to stable while offline", async (t) => {
  const userData = await isolated(t);
  await fs.writeFile(path.join(userData, "update-preferences.json"), JSON.stringify({ channel: "beta" }));
  let online = true;
  const transport = fixtureFetch();
  const updater = new DesktopUpdater({
    userData, installation, onChange: () => {},
    fetch: (...args) => { if (!online) throw new Error("offline"); return transport(...args); },
  });
  t.after(() => updater.stop());
  await updater.start();
  await updater.check();
  assert.equal(updater.status().version, "0.6.0-beta.1");
  online = false;
  await updater.configure({ channel: "stable" });
  await updater.check();
  assert.equal(updater.status().phase, "error");
  await updater.install(() => assert.fail("a beta update was offered on the stable channel"));
});

test("a cached, authenticated installer can be installed after restarting offline", async (t) => {
  const userData = await isolated(t);
  const online = new DesktopUpdater({ userData, installation, fetch: fixtureFetch(), onChange: () => {} });
  t.after(() => online.stop());
  await online.start();
  await online.check();
  online.stop();
  const offline = async () => { throw new Error("offline"); };
  const reopened = new DesktopUpdater({ userData, installation, fetch: offline, onChange: () => {} });
  t.after(() => reopened.stop());
  await reopened.start();
  await reopened.check();
  assert.equal(reopened.status().phase, "ready");
  let launched = false;
  await reopened.install(async (file) => { launched = true; assert.deepEqual(await fs.readFile(file), payload); });
  assert.equal(launched, true);
});

const offlineFeed = async () => { throw new Error("offline"); };

test("a completed upgrade retires only its own verified installer, even offline", async (t) => {
  const userData = await isolated(t);
  const cache = path.join(userData, "updates");
  await fs.mkdir(cache);
  await fs.writeFile(path.join(cache, "verified-release.json"), JSON.stringify(signedFeed("0.4.0")));
  await fs.writeFile(path.join(cache, SETUP_NAME), payload);
  await fs.writeFile(path.join(cache, "install.log"), "history");
  const updater = new DesktopUpdater({ userData, installation: official, fetch: offlineFeed, onChange: () => {} });
  t.after(() => updater.stop());
  await updater.start();
  await updater.check();
  assert.deepEqual(await fs.readdir(cache), ["install.log"]);
});

test("cleanup leaves unsigned, replaced, unrelated and uninstalled files alone", async (t) => {
  const actual = signedFeed("0.4.0");
  for (const [entry, bytes] of [
    [null, payload], [{ ...actual, signature: "" }, payload],
    [actual, Buffer.alloc(payload.length, 7)], [signedFeed("0.3.9"), payload],
    [signedFeed("0.4.1"), payload],
  ]) {
    const userData = await isolated(t);
    const cache = path.join(userData, "updates");
    await fs.mkdir(cache);
    if (entry) await fs.writeFile(path.join(cache, "verified-release.json"), JSON.stringify(entry));
    await fs.writeFile(path.join(cache, SETUP_NAME), bytes);
    const updater = new DesktopUpdater({ userData, installation: official, fetch: offlineFeed, onChange: () => {} });
    t.after(() => updater.stop());
    await updater.start();
    await updater.check();
    assert.deepEqual(await fs.readFile(path.join(cache, SETUP_NAME)), bytes);
    if (entry?.version === "0.4.1") assert.equal(updater.status().phase, "ready");
  }
});

test("cleanup does not follow a redirected updates folder", async (t) => {
  const userData = await isolated(t);
  const other = await isolated(t);
  await fs.writeFile(path.join(other, "verified-release.json"), JSON.stringify(signedFeed("0.4.0")));
  await fs.writeFile(path.join(other, SETUP_NAME), payload);
  await fs.symlink(other, path.join(userData, "updates"), process.platform === "win32" ? "junction" : "dir");
  const updater = new DesktopUpdater({ userData, installation: official, fetch: offlineFeed, onChange: () => {} });
  t.after(() => updater.stop());
  await updater.start();
  await updater.check();
  assert.deepEqual(await fs.readFile(path.join(other, SETUP_NAME)), payload);
});

test("a same-version cache is retired before the next release is written", async (t) => {
  const userData = await isolated(t);
  const cache = path.join(userData, "updates");
  await fs.mkdir(cache);
  const stale = Buffer.alloc(payload.length, 4);
  const old = signedFeed("0.4.0", false, createHash("sha256").update(stale).digest("hex"));
  await fs.writeFile(path.join(cache, "verified-release.json"), JSON.stringify(old));
  await fs.writeFile(path.join(cache, SETUP_NAME), stale);
  const updater = new DesktopUpdater({ userData, installation: official, fetch: dualFeed(), onChange: () => {} });
  t.after(() => updater.stop());
  await updater.start();
  await updater.check();
  assert.equal(updater.status().version, "0.5.0");
  assert.deepEqual(await fs.readFile(path.join(cache, SETUP_NAME)), payload);
  assert.equal(JSON.parse(await fs.readFile(path.join(cache, "verified-release.json"), "utf8")).version, "0.5.0");
});

test("a changed receipt or installer cannot launch offline", async (t) => {
  const userData = await isolated(t);
  const online = new DesktopUpdater({ userData, installation, fetch: fixtureFetch(), onChange: () => {} });
  t.after(() => online.stop());
  await online.start();
  await online.check();
  online.stop();
  const offline = async () => { throw new Error("offline"); };
  const reopen = () => {
    const updater = new DesktopUpdater({ userData, installation, fetch: offline, onChange: () => {} });
    t.after(() => updater.stop());
    return updater;
  };
  const cached = reopen();
  await cached.start();
  await cached.check();
  const installer = path.join(userData, "updates", SETUP_NAME);
  await fs.writeFile(installer, Buffer.alloc(payload.length, 9));
  await cached.install(() => assert.fail("altered installer launched"));
  await cached.check();
  assert.equal(cached.status().phase, "error");
  cached.stop();

  await fs.writeFile(installer, payload);
  const receiptFile = path.join(userData, "updates", "verified-release.json");
  const receipt = JSON.parse(await fs.readFile(receiptFile, "utf8"));
  await fs.writeFile(receiptFile, JSON.stringify({ ...receipt, version: "0.9.1" }));
  const changed = reopen();
  await changed.start();
  await changed.check();
  assert.equal(changed.status().phase, "error");
  await changed.install(() => assert.fail("altered receipt accepted"));
});
