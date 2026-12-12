import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

it("preserves native popup, navigation and project tab behavior in isolated Electron Chromium", { timeout: 60000 }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-oauth-test-"));
  const receipt = path.join(root, "receipt.json");
  fs.mkdirSync(path.join(root, "profile"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.SUBWAKE_OAUTH_RECEIPT = receipt;
  env.SUBWAKE_OAUTH_PROFILE = path.join(root, "profile");
  env.SUBWAKE_OAUTH_MODULE = path.resolve(here, "..", "electron", "builtinBrowser.cjs");
  const result = spawnSync(require("electron"), [
    path.join(here, "fixtures", "browser-oauth-electron.cjs"),
  ], { env, encoding: "utf8", windowsHide: true, timeout: 55000 });
  try {
    const evidence = fs.existsSync(receipt) ? JSON.parse(fs.readFileSync(receipt, "utf8")) : null;
    assert.ok(evidence?.ok, JSON.stringify({ evidence, error: result.error?.message, stderr: result.stderr }));
    assert.equal(result.status, 0);
    assert.equal(evidence.checks.length, 15);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
