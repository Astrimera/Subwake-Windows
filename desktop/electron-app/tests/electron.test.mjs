import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const client = require(path.join(appRoot, "electron", "coordinatorClient.cjs"));
const winState = require(path.join(appRoot, "electron", "windowState.cjs"));
const { openResolvedLocalPath } = require("../electron/localPathSafety.cjs");

describe("shell opening of local artifacts", () => {
  it("opens recognized documents and reveals unrecognized or active types without invoking their handlers", async t => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "subwake-artifact-"));
    t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const opened = [];
    const revealed = [];
    const shell = {
      openPath: async p => { opened.push(p); return ""; },
      showItemInFolder: p => revealed.push(p),
    };
    const document = path.join(dir, "notes.TXT");
    await fs.promises.writeFile(document, "a benign fixture");
    assert.equal((await openResolvedLocalPath(shell, document, document, false)).opened, true);
    assert.equal((await openResolvedLocalPath(shell, dir, dir, false)).opened, true);
    for (const name of ["ref.URL", "notes.txt.website", "a.search-ms", "unknown.format", "task", "link.lnk"]) {
      const file = path.join(dir, name);
      await fs.promises.writeFile(file, "");
      assert.equal((await openResolvedLocalPath(shell, file, file, false)).revealed, true);
      assert.equal((await openResolvedLocalPath(shell, document, file, false)).revealed, true);
      assert.equal((await openResolvedLocalPath(shell, file, document, false)).revealed, true);
    }
    assert.equal((await openResolvedLocalPath(shell, document, document, true)).revealed, true);
    assert.deepEqual(opened, [document, dir]);
    assert.equal(revealed.length, 19);
  });
});

describe("electron/coordinatorClient.cjs", () => {
  it("enforces exact route-specific body limits matching subwake-runtime", () => {
    assert.equal(client.getBodyLimit("/api/coordinator/svg/save"), 36 * 1024 * 1024 + 65536);
    assert.equal(client.getBodyLimit("/api/coordinator/message"), 64 * 1024 * 1024);
    assert.equal(client.getBodyLimit("/api/history/send"), 64 * 1024 * 1024);
    assert.equal(client.getBodyLimit("/api/coordinator/settings"), 65536);
    assert.equal(client.getBodyLimit("/api/custom-models/connect"), 65536);
  });

  it("validates rust connection.json strictly and rejects unsafe addresses", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-conn-"));
    try {
      const write = (obj) =>
        fs.writeFileSync(path.join(tmp, "connection.json"), JSON.stringify(obj), "utf8");

      write({
        url: "http://127.0.0.1:54321/#abcdef0123456789",
        pid: 999,
        instance: "subwake-test-",
        runtimeKind: "rust",
      });
      const valid = await client.readConnection(tmp);
      assert.equal(valid.origin, "http://127.0.0.1:54321");
      assert.equal(valid.token, "abcdef0123456789");

      // Reject non-rust runtimeKind
      write({
        url: "http://127.0.0.1:54321/#abcdef",
        runtimeKind: "python",
      });
      await assert.rejects(() => client.readConnection(tmp));

      // Reject non-loopback host
      write({
        url: "http://evil.example:54321/#abcdef",
        runtimeKind: "rust",
      });
      await assert.rejects(() => client.readConnection(tmp));

      // Reject URL with embedded userinfo
      write({
        url: "http://user:pass@127.0.0.1:54321/#abcdef",
        runtimeKind: "rust",
      });
      await assert.rejects(() => client.readConnection(tmp));

      // Reject empty token fragment
      write({
        url: "http://127.0.0.1:54321/#",
        runtimeKind: "rust",
      });
      await assert.rejects(() => client.readConnection(tmp));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles abortRequest safely for unknown request IDs", () => {
    assert.doesNotThrow(() => client.abortRequest("nonexistent-req-id"));
  });
});

describe("electron/windowState.cjs", () => {
  it("detects display intersections accurately", () => {
    const display = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
    assert.equal(
      winState.boundsIntersectDisplay({ x: 100, y: 100, width: 1200, height: 800 }, display),
      true
    );
    assert.equal(
      winState.boundsIntersectDisplay({ x: 3000, y: 2000, width: 1200, height: 800 }, display),
      false
    );
  });

  it("returns sensible default centered bounds", () => {
    const fakeScreen = {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    };
    const bounds = winState.getDefaultWindowState(fakeScreen);
    assert.equal(bounds.width, winState.DEFAULT_WIDTH);
    assert.equal(bounds.height, winState.DEFAULT_HEIGHT);
    assert.equal(bounds.maximized, false);
    assert.ok(bounds.x >= 0 && bounds.y >= 0);
  });
});

describe("electron/main.cjs security invariants (static contract check)", () => {
  it("enforces hardened BrowserWindow webPreferences and path safety", () => {
    const mainSource = fs.readFileSync(path.join(appRoot, "electron", "main.cjs"), "utf8");
    assert.match(mainSource, /contextIsolation:\s*true/);
    assert.match(mainSource, /nodeIntegration:\s*false/);
    assert.match(mainSource, /sandbox:\s*true/);
    assert.match(mainSource, /webSecurity:\s*true/);
    assert.match(mainSource, /auth\.openai\.com/);
    assert.match(mainSource, /openLocalPath\(shell, targetPath, revealOnly\)/);
    assert.match(mainSource, /openResolvedLocalPath\(shell, resolvedTarget, realTarget, reveal\)/);
  });

  it("contains built dist/index.html with strict CSP meta header", () => {
    const distHtml = fs.readFileSync(path.join(appRoot, "dist", "index.html"), "utf8");
    assert.match(distHtml, /Content-Security-Policy/);
    assert.match(distHtml, /default-src 'self'/);
  });
});
