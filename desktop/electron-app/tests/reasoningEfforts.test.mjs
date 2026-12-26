import assert from "node:assert/strict";
import { it } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const bundle = buildSync({
  entryPoints: [path.join(here, "../src/lib/reasoningEfforts.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const mod = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`,
);

it("defaults missing import metadata to six reasoning levels", () => {
  assert.deepEqual(mod.normalizeImportedReasoningEfforts(null), [
    "minimal", "low", "medium", "high", "xhigh", "max",
  ]);
  assert.deepEqual(mod.normalizeImportedReasoningEfforts([]), [
    "minimal", "low", "medium", "high", "xhigh", "max",
  ]);
});

it("maps advertised aliases and keeps provider-specific levels", () => {
  assert.deepEqual(
    mod.normalizeImportedReasoningEfforts(["very-low", "high", "maximum", "ultra", "vendor-depth"]),
    ["minimal", "high", "max", "vendor-depth"],
  );
});

