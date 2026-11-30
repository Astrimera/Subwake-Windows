import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import updaterModule from "../electron/desktopUpdater.cjs";
import releasesModule from "../electron/updateReleases.cjs";

const { DesktopUpdater } = updaterModule;
const { parseVersion, selectUpdate, SETUP_NAME } = releasesModule;
const installation = {
  repository: "Astrimera/Subwake",
  currentVersion: parseVersion("0.4.0"),
  installDir: "example-install",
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

function fixtureFetch(body = payload, onDownload = () => {}) {
  return async (url) => {
    if (url.startsWith("https://api.github.com/")) {
      return response(JSON.stringify([release("v0.5.0"), release("v0.6.0-beta.1", true)]), url);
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

test("turning updates off aborts the request and persists the channel preference", async (t) => {
  const userData = await isolated(t);
  let signal;
  const updater = new DesktopUpdater({
    userData,
    installation,
    fetch: (_url, options) => {
      signal = options.signal;
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
    onChange: () => {},
  });
  t.after(() => updater.stop());
  await updater.start();
  const checking = updater.check();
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
