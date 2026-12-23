import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

async function loadTsModule(relativePath) {
  const entry = path.resolve(APP_ROOT, relativePath);
  const result = buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node20",
  });
  const js = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(js, "utf8").toString("base64")}`;
  return import(dataUrl);
}

const orchMod = await loadTsModule("src/lib/orchestration.ts");
const adaptersMod = await loadTsModule("src/lib/v1Adapters.ts");
const zhMod = await loadTsModule("src/i18n/zh-CN.ts");
const enMod = await loadTsModule("src/i18n/en-US.ts");

function lookupKey(dict, dottedKey) {
  return dottedKey
    .split(".")
    .reduce((acc, part) => (acc && typeof acc === "object" ? acc[part] : undefined), dict);
}

describe("multi-model orchestration settings, preview & task mapping", () => {
  it("preserves worker wake policies and defaults older settings to bounded wakeups", () => {
    for (const progress_wakeups of ["all", "manual_only", "adaptive"]) {
      assert.equal(orchMod.normalizeOrchestrationSettings({ progress_wakeups }).progress_wakeups, progress_wakeups);
    }
    for (const saved of [null, {}, { progress_wakeups: "unknown" }]) {
      assert.equal(orchMod.normalizeOrchestrationSettings(saved).progress_wakeups, "adaptive");
    }
  });

  it("exposes 5 specialist roles and 2-round review cap defaults", () => {
    assert.equal(orchMod.ORCHESTRATION_ROLES.length, 5);
    assert.equal(orchMod.DEFAULT_ORCHESTRATION_SETTINGS.enabled, true);
    assert.equal(orchMod.DEFAULT_ORCHESTRATION_SETTINGS.review_gate.max_rounds, 2);
    assert.equal(orchMod.DEFAULT_ORCHESTRATION_SETTINGS.review_gate.default_effort, "high");
    assert.equal(orchMod.DEFAULT_ORCHESTRATION_SETTINGS.review_gate.high_risk_effort, "xhigh");
    assert.ok(orchMod.DEFAULT_ORCHESTRATION_SETTINGS.ask_first_checklist.length >= 5);
  });

  it("normalizes and clamps max_rounds safely", () => {
    const norm = orchMod.normalizeOrchestrationSettings({
      enabled: true,
      review_gate: {
        enabled: true,
        max_rounds: 99,
        default_effort: " ",
        high_risk_effort: "xhigh",
        high_risk_patterns: ["auth", "billing"],
        blocking_categories: ["data loss"],
      },
    });
    assert.equal(norm.review_gate.max_rounds, 5);
    assert.equal(norm.review_gate.default_effort, "high");
    assert.deepEqual(norm.review_gate.high_risk_patterns, ["auth", "billing"]);
  });

  it("deduplicates comma/newline lists cleanly", () => {
    assert.deepEqual(orchMod.parseCommaOrLineList("auth, billing，auth\npayment\n"), [
      "auth",
      "billing",
      "payment",
    ]);
    assert.deepEqual(orchMod.parseMultilineList("line 1\n\n  line 2 \nline 1"), [
      "line 1",
      "line 2",
    ]);
  });

  it("renders role bindings in preview and has complete zh-CN & en-US i18n keys", () => {
    const settings = orchMod.normalizeOrchestrationSettings({
      enabled: true,
      roles: {
        lead: { model_id: "m1", effort: "high" },
        advisor: { model_id: "m2", effort: "high" },
        worker: {},
        reviewer: { model_id: "m3" },
        browser_research: {},
      },
      global_rules: "Always write guard tests.",
    });
    const models = [
      { id: "m1", spec: { name: "Claude Lead", model: "claude-opus", efforts: ["high"] } },
      { id: "m2", spec: { name: "Gemini Advisor", model: "gemini-4-neon", efforts: ["high"] } },
      { id: "m3", spec: { name: "GPT Reviewer", model: "gpt-6.2-sol", efforts: ["high", "xhigh"] } },
    ];
    const preview = orchMod.buildOrchestrationPreview(settings, models);
    assert.ok(preview.includes("<harness_orchestration_policy>"));
    assert.ok(preview.includes("Claude Lead (claude-opus) effort=high"));
    assert.ok(preview.includes("advisor [read-only]: Gemini Advisor (gemini-4-neon) effort=high"));
    assert.ok(preview.includes("max_rounds=2"));
    assert.ok(preview.includes("Always write guard tests."));

    const allKeys = [
      "settings.navOrchestration",
      "orchestration.title",
      "orchestration.stateEnabled",
      "orchestration.stateDisabled",
      "orchestration.readOnlyBadge",
      "orchestration.reviewCapReachedToast",
      ...orchMod.ORCHESTRATION_ROLES.flatMap((r) => [r.labelKey, r.descKey]),
      ...["implementation", "advisor_plan", "advisor_copy", "code_review", "browser_research"].map(
        (k) => orchMod.taskKindI18nKey(k)
      ),
    ];
    for (const key of allKeys) {
      const zh = lookupKey(zhMod.zhCN, key);
      const en = lookupKey(enMod.enUS, key);
      assert.equal(typeof zh, "string", `missing zh-CN key: ${key}`);
      assert.equal(typeof en, "string", `missing en-US key: ${key}`);
      assert.ok(zh.trim().length > 0, `empty zh-CN key: ${key}`);
      assert.ok(en.trim().length > 0, `empty en-US key: ${key}`);
    }
  });

  it("maps V1Task task_kind, read_only, review_round, and high_risk_paths to AgentTask", () => {
    const mapped = adaptersMod.mapV1TaskToAgentTask(
      {
        id: "t-rev-1",
        source_chat_id: "mgr-1",
        target_chat_id: "wk-1",
        parent_task_id: null,
        spec: {
          request_id: "req-1",
          title: "Review auth module",
          brief: "Check auth paths",
          task_kind: "code_review",
          read_only: true,
          review_round: 2,
          high_risk_paths: ["src/auth.rs"],
          checks: [],
          artifacts: [],
          depends_on: [],
        },
        state: "open",
        active_run_id: "run-2",
        run_state: "running",
        run_model_id: "m-rev",
        run_effort: "xhigh",
        result_message_seq: null,
        result_excerpt: null,
        blocked_dependencies: 0,
        created_at: 1000,
        updated_at: 2000,
      },
      new Map(),
      new Map()
    );
    assert.equal(mapped.task_kind, "code_review");
    assert.equal(mapped.read_only, true);
    assert.equal(mapped.review_round, 2);
    assert.deepEqual(mapped.high_risk_paths, ["src/auth.rs"]);
  });
});
