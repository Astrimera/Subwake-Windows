import assert from "node:assert/strict";
import { it } from "node:test";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSync } from "esbuild";
import { parseConfigToml } from "../electron/configToml.mjs";

const source = file => fileURLToPath(new URL(file, import.meta.url));
const { outputFiles } = buildSync({
  entryPoints: [source("../src/lib/codexSettings.ts")], bundle: true,
  write: false, format: "esm", platform: "node",
});
const { parseTopLevelTomlStrings, upsertTopLevelTomlString } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

it("edits TOML Unicode escapes in place while preserving BOM, line endings, comments and scope", () => {
  for (const escaped of [String.raw`"approval_\u0070olicy"`, String.raw`"\U00000061pproval_policy"`]) {
    const original = "\uFEFF# example\r\n  " + escaped + ' = "on-\\U00000072equest"  # keep\r\n' +
      "[project]\r\napproval_policy = 'never'\r\n";
    assert.deepEqual(parseTopLevelTomlStrings(original), { approval_policy: "on-request" });
    const saved = upsertTopLevelTomlString(original, "approval_policy", "untrusted");
    assert.equal(saved, original.replace('"on-\\U00000072equest"', '"untrusted"'));
    assert.equal(parseConfigToml(saved).approval_policy, "untrusted");
    assert.equal(upsertTopLevelTomlString(saved, "approval_policy", null),
      "\uFEFF# example\r\n  # keep\r\n[project]\r\napproval_policy = 'never'\r\n");
  }
});

it("rejects duplicate or conflicting TOML keys and does not quote configuration content in errors", () => {
  const duplicate = '"approval_\\u0070olicy" = "test-secret"\napproval_policy = "never"';
  for (const input of [duplicate, "x = 1\n[model]\nname = 'test-secret'\nname = 'other'", "x = ["]) {
    assert.throws(() => parseConfigToml(input),
      error => /Invalid config\.toml/.test(error.message) && !error.message.includes("test-secret"));
    assert.throws(() => upsertTopLevelTomlString(input, "approval_policy", "never"));
  }
  for (const input of ['["approval_\\u0070olicy"]', 'approval_policy.foo = "x"']) {
    assert.throws(() => upsertTopLevelTomlString(input, "approval_policy", "never"));
  }
});

it("protects model targets, settings refreshes and developer drafts in the rendered desktop UI", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-settings-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  buildSync({
    entryPoints: [source("./fixtures/settingsRaces.tsx")], outfile: path.join(root, "fixture.js"),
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
  assert.deepEqual(receipt, { writes: ["/models/B", "/developer-mode", "/developer-mode", "/prompt-injection"],
    promptReads: 1, content: "unsaved edit", revision: 3, errors: [] });
});
