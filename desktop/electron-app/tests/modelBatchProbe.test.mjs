import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const ts = require("typescript");

function loadTsModule(relPath) {
  const fullPath = path.join(appRoot, relPath);
  const src = fs.readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const mod = { exports: {} };
  vm.runInNewContext(outputText, {
    module: mod,
    exports: mod.exports,
    require,
    Date,
    Set,
    Array,
    Promise,
    Math,
    Error,
    String,
  });
  return mod.exports;
}

const { runBatchModelProbe, formatBatchProbeError, batchApplies, currentProbeError, isSupersededProbe } = loadTsModule(
  "src/lib/modelBatchProbe.ts"
);

describe("src/lib/modelBatchProbe.ts", () => {
  it("distinguishes superseded single probes from real connection failures", () => {
    assert.equal(isSupersededProbe(new Error("a newer model connection test was started")), true);
    assert.equal(isSupersededProbe({ message: "a newer model connection test was started" }), true);
    assert.equal(isSupersededProbe(new Error("model connection changed during testing")), false);
    assert.equal(isSupersededProbe("HTTP 409: provider conflict"), false);
    assert.equal(isSupersededProbe(null), false);
  });

  it("discards a late conflict while still probing and reporting the other models", async () => {
    const seen = [];
    const batch = await runBatchModelProbe({
      modelIds: ["slow", "ok", "offline"],
      concurrency: 1,
      probe: async (id) => {
        if (id === "slow") throw new Error("a newer model connection test was started");
        if (id === "offline") throw new Error("offline");
      },
      onProgress: (_, latest) => { if (latest) seen.push(latest.modelId); },
    });
    assert.deepEqual(seen, ["ok", "offline"]);
    assert.equal(batch.failed, 1);
    assert.equal(batch.passed, 1);
    assert.equal(batch.completed, 2);
    assert.equal(batch.activeIds.length, 0);
    assert.equal(batch.outcomes[1].error, "offline");
    assert.equal(batch.superseded, true);
    assert.equal(batchApplies(batch, ["slow", "ok", "offline"].map(id => ({ id }))), false);
  });

  it("invalidates stale batch totals after filtering or a retest from the other editor", async () => {
    let active;
    const batch = await runBatchModelProbe({
      modelIds: ["a", "b"],
      probe: async () => { throw new Error("offline"); },
      onProgress: (p) => { active = p; },
    });
    const at = batch.finished.get("a");
    const a = { id: "a", last_probe: { ok: false, checked_at: at } };
    const b = { id: "b", last_probe: null };
    assert.equal(batchApplies(active, [a]), true);
    assert.equal(batchApplies(batch, [b, a]), true);
    assert.equal(batchApplies(batch, [a]), false);
    assert.equal(batchApplies(batch, [a, { id: "c" }]), false);
    const failure = { message: "offline", receivedAt: at };
    assert.equal(currentProbeError(a, failure), "offline");
    for (const ok of [true, false]) {
      const fresh = { ...a, last_probe: { ok, checked_at: at + 1 } };
      assert.equal(currentProbeError(fresh, failure), undefined);
      assert.equal(batchApplies(batch, [fresh, b]), false);
    }
  });

  it("probes unique models with bounded concurrency and reports mixed outcomes", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const progressSnapshots = [];

    const result = await runBatchModelProbe({
      modelIds: ["m1", "m2", "m1", " ", "m3", "m4", "m5", "m6", "m7"],
      concurrency: 3,
      probe: async (id) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 12));
        inFlight -= 1;
        if (id === "m2") throw new Error("401 Unauthorized");
        if (id === "m5") throw new Error("model probe timed out");
      },
      onProgress: (p, latest) => {
        progressSnapshots.push({ ...p, latestId: latest?.modelId ?? null });
      },
    });

    assert.equal(result.total, 7);
    assert.equal(result.completed, 7);
    assert.equal(result.passed, 5);
    assert.equal(result.failed, 2);
    assert.equal(result.cancelled, false);
    assert.deepEqual(result.activeIds, []);
    assert.ok(peakInFlight >= 2 && peakInFlight <= 3, `peak=${peakInFlight}`);

    const errById = new Map(
      result.outcomes.filter((o) => !o.ok).map((o) => [o.modelId, o.error])
    );
    assert.equal(errById.get("m2"), "401 Unauthorized");
    assert.equal(errById.get("m5"), "model probe timed out");
    assert.ok(progressSnapshots.length >= 14);
  });

  it("stops launching remaining queued models when aborted via AbortSignal", async () => {
    const controller = new AbortController();
    const launched = [];

    const result = await runBatchModelProbe({
      modelIds: ["a", "b", "c", "d", "e", "f"],
      concurrency: 2,
      signal: controller.signal,
      probe: async (id) => {
        launched.push(id);
        await new Promise((r) => setTimeout(r, 15));
        if (launched.length >= 2) {
          controller.abort();
        }
      },
    });

    assert.equal(result.cancelled, true);
    assert.equal(result.total, 6);
    assert.ok(result.completed < 6, `expected early stop, completed=${result.completed}`);
    assert.equal(result.passed, result.completed);
    assert.equal(result.failed, 0);
    assert.deepEqual(result.activeIds, []);
  });

  it("handles empty list and normalizes unknown error shapes", async () => {
    const empty = await runBatchModelProbe({
      modelIds: ["", "   "],
      probe: async () => {},
    });
    assert.equal(empty.total, 0);
    assert.equal(empty.completed, 0);
    assert.equal(empty.outcomes.length, 0);

    assert.equal(formatBatchProbeError(new Error("boom")), "boom");
    assert.equal(formatBatchProbeError("raw err"), "raw err");
    assert.equal(formatBatchProbeError({ message: "obj err" }), "obj err");
    assert.equal(formatBatchProbeError(null), "Connection test failed");
  });

  it("wires Test All Models controls and i18n keys in SettingsPage and ModelsModal", () => {
    const settingsSrc = fs.readFileSync(
      path.join(appRoot, "src/components/pages/SettingsPage.tsx"),
      "utf8"
    );
    const modalSrc = fs.readFileSync(
      path.join(appRoot, "src/components/ModelsModal.tsx"),
      "utf8"
    );
    const zh = fs.readFileSync(path.join(appRoot, "src/i18n/zh-CN.ts"), "utf8");
    const en = fs.readFileSync(path.join(appRoot, "src/i18n/en-US.ts"), "utf8");

    for (const src of [settingsSrc, modalSrc]) {
      assert.ok(src.includes("runBatchModelProbe"));
      assert.ok(src.includes("batchApplies("));
      assert.ok(src.includes("currentProbeError("));
      assert.ok(src.includes("if (isSupersededProbe(err)) return;"));
      assert.ok(src.includes("if (result.superseded)"));
      assert.ok(src.includes('t("v1.probeAllModelsBtn")'));
      assert.ok(src.includes('t("v1.probeAllCancel")'));
      assert.ok(src.includes("cy-probe-batch-bar"));
      assert.ok(src.includes("cy-model-probe-error"));
    }

    for (const key of [
      "probeAllModelsBtn",
      "probeAllProbing",
      "probeAllCancel",
      "probeAllOk",
      "probeAllPartial",
      "probeAllCancelled",
      "probeAllSummaryRunning",
      "probeAllSummaryDone",
      "probeAllPassedCount",
      "probeAllFailedCount",
    ]) {
      assert.ok(zh.includes(`${key}:`), `zh-CN missing ${key}`);
      assert.ok(en.includes(`${key}:`), `en-US missing ${key}`);
    }
  });
});
