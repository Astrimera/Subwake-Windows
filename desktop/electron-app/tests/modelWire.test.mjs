import assert from "node:assert/strict";
import { it } from "node:test";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSync } from "esbuild";

const source = file => fileURLToPath(new URL(file, import.meta.url));
const { outputFiles } = buildSync({
  entryPoints: [source("../src/lib/modelWire.ts")], bundle: true,
  write: false, format: "esm", platform: "node",
});
const { suggestServiceWire, discoveryEfforts, discoveryKey } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

it("keeps explicit formats and compatibility endpoints distinct from native providers", () => {
  const guess = (url, linked = []) => suggestServiceWire({ id: "a", url }, linked);
  assert.equal(guess("https://api.anthropic.com/v1"), "anthropic");
  assert.equal(guess("https://api.anthropic.com.untrusted.invalid/v1"), "chat_completions");
  assert.equal(guess("https://gateway.invalid/prefix/v1/messages/"), "anthropic");
  const google = "https://generativelanguage.googleapis.com/v1beta";
  assert.equal(guess(google), "gemini");
  assert.equal(guess(google + "/openai"), "chat_completions");
  assert.equal(guess(google, [{ service_id: "a", spec: { wire: "responses" } }]), "responses");
  assert.equal(guess("https://gateway.invalid/v1beta/models/model:generateContent"), "gemini");
  assert.deepEqual(discoveryEfforts("anthropic", ["high"]), []);
  assert.deepEqual(discoveryEfforts("gemini"), []);
  assert.ok(discoveryEfforts("responses").length);
  const svc = { id: "example", url: "https://gateway.invalid" };
  assert.equal(discoveryKey(svc, "responses"), discoveryKey(svc, "chat_completions"));
  assert.notEqual(discoveryKey(svc, "anthropic"), discoveryKey(svc, "gemini"));
});

it("round trips native model edits, presets, discovery and registration in both settings surfaces", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-model-wire-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  buildSync({
    entryPoints: [source("./fixtures/modelWire.tsx")], outfile: path.join(root, "fixture.js"),
    bundle: true, platform: "browser", loader: { ".webp": "empty" },
  });
  fs.writeFileSync(path.join(root, "index.html"),
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="connect-src \'none\'">' +
    '<div id="root"></div><script src="fixture.js"></script>');
  const env = { ...process.env, SUBWAKE_DESKTOP_WORKER_TEST: root };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(createRequire(import.meta.url)("electron"), [source("./fixtures/desktopWorkers.cjs")], {
    env, windowsHide: true, encoding: "utf8", timeout: 25000,
  });
  const result = path.join(root, "result.json");
  assert.ok(fs.existsSync(result), run.error?.message || run.stderr);
  const receipt = JSON.parse(fs.readFileSync(result, "utf8"));
  assert.equal(run.status, 0, receipt.failure || run.stderr);
  const base = "https://generativelanguage.googleapis.com/v1beta";
  assert.deepEqual(receipt, { actions: [
    ["PUT", "/models/test", "anthropic", 0, "https://api.anthropic.com/v1", null],
    ["POST", "/models", "gemini", 0, base, "GEMINI_API_KEY"],
    "/model-services/custom/discover?wire=anthropic",
    ["POST", "/model-services/custom/models", "anthropic", 0, "https://gateway.invalid/v1", null],
    "/model-services/google/discover?wire=gemini",
    ["POST", "/model-services/google/models", "gemini", 0, base, null],
  ], errors: [] });
});
