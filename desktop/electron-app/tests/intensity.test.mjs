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

const intensityMod = await loadTsModule("src/lib/intensity.ts");
const adaptersMod = await loadTsModule("src/lib/v1Adapters.ts");
const zhMod = await loadTsModule("src/i18n/zh-CN.ts");
const enMod = await loadTsModule("src/i18n/en-US.ts");

function lookupKey(dict, dottedKey) {
  return dottedKey.split(".").reduce((acc, part) => (acc && typeof acc === "object" ? acc[part] : undefined), dict);
}

describe("prompt-driven task intensity metadata, resolution & i18n", () => {
  it("exposes 7 ordered model intensity tiers and 7 ordered task precision tiers", () => {
    assert.equal(intensityMod.MODEL_INTENSITY_LEVELS.length, 7);
    assert.deepEqual(
      intensityMod.MODEL_INTENSITY_LEVELS.map((l) => l.level),
      [1, 2, 3, 4, 5, 6, 7]
    );
    assert.equal(intensityMod.TASK_PRECISION_LEVELS.length, 7);
    assert.deepEqual(
      intensityMod.TASK_PRECISION_LEVELS.map((l) => l.level),
      [1, 2, 3, 4, 5, 6, 7]
    );
    assert.ok(intensityMod.INTENSITY_PRESETS.length >= 4);
  });

  it("resolves precedence: explicit axes > legacy task_intensity > global defaults > built-in defaults", () => {
    const globalDefaults = {
      default_model_intensity: "flagship",
      default_task_precision: "proactive",
      revision: 2,
    };

    // Falls back to global defaults when chat settings have no intensity fields
    assert.deepEqual(intensityMod.resolveChatIntensityPair({}, globalDefaults), {
      modelIntensity: "flagship",
      taskPrecision: "proactive",
    });

    // Legacy single-axis task_intensity maps cleanly when explicit dual axes are absent
    assert.deepEqual(
      intensityMod.resolveChatIntensityPair({ task_intensity: "extreme" }, globalDefaults),
      { modelIntensity: "max", taskPrecision: "obsessive" }
    );
    assert.deepEqual(
      intensityMod.resolveChatIntensityPair({ task_intensity: "light" }, globalDefaults),
      { modelIntensity: "low", taskPrecision: "rapid" }
    );

    // Explicit dual axes take highest priority over legacy and global defaults
    assert.deepEqual(
      intensityMod.resolveChatIntensityPair(
        { task_intensity: "extreme", model_intensity: "ultra_low", task_precision: "quick" },
        globalDefaults
      ),
      { modelIntensity: "ultra_low", taskPrecision: "quick" }
    );

    // Built-in defaults when neither chat nor global defaults are present
    assert.deepEqual(intensityMod.resolveChatIntensityPair(null, null), {
      modelIntensity: "balanced",
      taskPrecision: "standard",
    });
  });

  it("keeps defaultV1ChatSettings unpinned before snapshot and applies global defaults when provided", () => {
    const preSnapshot = adaptersMod.defaultV1ChatSettings();
    assert.equal(preSnapshot.model_intensity, null);
    assert.equal(preSnapshot.task_precision, null);
    assert.equal(preSnapshot.task_intensity, null);

    const withGlobals = adaptersMod.defaultV1ChatSettings({
      default_model_intensity: "max",
      default_task_precision: "obsessive",
      revision: 3,
    });
    assert.equal(withGlobals.model_intensity, "max");
    assert.equal(withGlobals.task_precision, "obsessive");
    assert.equal(withGlobals.task_intensity, "extreme");
  });

  it("has complete zh-CN and en-US i18n strings for all tiers and presets", () => {
    const allKeys = [
      ...intensityMod.MODEL_INTENSITY_LEVELS.flatMap((m) => [m.labelKey, m.shortDescKey, m.descKey, m.costTagKey]),
      ...intensityMod.TASK_PRECISION_LEVELS.flatMap((p) => [p.labelKey, p.shortDescKey, p.descKey, p.modeTagKey]),
      ...intensityMod.INTENSITY_PRESETS.flatMap((p) => [p.labelKey, p.descKey]),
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
});
