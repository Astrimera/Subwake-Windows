import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const require = createRequire(import.meta.url);
const fixture = filename => fileURLToPath(new URL("./fixtures/" + filename, import.meta.url));

it("permits only reading and explicit actions on a CLI configuration", () => {
  const { validateV1Route } = require("../electron/coordinatorClient.cjs");
  const route = "/acp-workers/worker/config";
  for (const method of ["GET", "POST"]) assert.equal(validateV1Route(method, route).pathname, route);
  for (const method of ["PUT", "PATCH", "DELETE"]) assert.throws(() => validateV1Route(method, route));
});

it("edits an isolated CLI profile, tests it before use and restores the original CLI", { timeout: 35000 }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-cli-providers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  buildSync({
    entryPoints: [fixture("cliProviders.tsx")],
    outfile: path.join(root, "fixture.js"), bundle: true, platform: "browser",
  });
  fs.writeFileSync(path.join(root, "index.html"),
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="fixture.css">' +
    '<div id="root"></div><script src="fixture.js"></script>');
  const env = { ...process.env, SUBWAKE_DESKTOP_WORKER_TEST: root };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(require("electron"), [fixture("desktopWorkers.cjs")], {
    env, windowsHide: true, encoding: "utf8", timeout: 29000,
  });
  const receipt = path.join(root, "result.json");
  assert.ok(fs.existsSync(receipt), run.error?.message || run.stderr);
  const result = JSON.parse(fs.readFileSync(receipt, "utf8"));
  assert.equal(run.status, 0, result.failure || run.stderr);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.actions, ["test", "apply", "restore", "remove"]);
  assert.deepEqual(result.discovery, ["anthropic", "gemini"]);
});
