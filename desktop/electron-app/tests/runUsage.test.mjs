import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/lib/runUsage.ts", import.meta.url))],
  bundle: true, write: false, format: "esm",
});
const { cacheBreakdown, usageScopes, workerOptions } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

const counts = {
  input: 46_000, measured_input: 34_000, cached: 23_200, output: 440,
  missing_input: 0, missing_output: 0, requests: 4, partial: false,
};

it("computes cache hit rate only over measured input and distinguishes missing from zero", () => {
  assert.deepEqual(cacheBreakdown(counts), {
    cached: 23_200, uncached: 10_800, rate: 23_200 / 34_000, unknown: 12_000, partial: false,
  });
  assert.equal(cacheBreakdown({ ...counts, cached: 0 }).rate, 0);
  assert.equal(cacheBreakdown({ ...counts, measured_input: 0, cached: 0 }).rate, null);
  assert.equal(cacheBreakdown({ ...counts, missing_input: 1 }).partial, true);
  assert.equal(cacheBreakdown({ ...counts, missing_output: 1 }).partial, true);
  assert.equal(cacheBreakdown({ ...counts, partial: true }).partial, true);
});

it("does not offer an empty worker view or duplicate the only request", () => {
  assert.deepEqual(usageScopes({ direct: counts, worker_runs: 2 }), ["total", "direct", "workers"]);
  assert.deepEqual(usageScopes({ direct: counts, worker_runs: 0 }), ["total", "last"]);
  assert.deepEqual(usageScopes({ direct: { ...counts, requests: 1 }, worker_runs: 0 }), ["total"]);
});

it("orders workers by input with a stable identity across updates", () => {
  const usage = { worker_details: [8, 3, 5].map((seq) => ({
    seq, title: "Repeated label", counts: { ...counts, input: seq === 5 ? 500 : 100 },
  })) };
  assert.deepEqual(workerOptions(usage).map((w) => w.seq), [5, 3, 8]);
  assert.deepEqual(usage.worker_details.map((w) => w.seq), [8, 3, 5]);
  assert.deepEqual(workerOptions({}), []);
});
