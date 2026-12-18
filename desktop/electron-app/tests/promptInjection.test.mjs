import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const { validateV1Route } = require(path.resolve(APP_ROOT, "electron/coordinatorClient.cjs"));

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

const {
  normalizePromptInjectionSettings,
  normalizeChatPromptInjection,
  isPresetActiveForChat,
  togglePresetForChat,
  summarizeActivePromptInjection,
  estimatePromptMetrics,
} = await loadTsModule("src/lib/promptInjection.ts");

const { buildV1ConversationMessages } = await loadTsModule("src/lib/v1Adapters.ts");

describe("manual prompt injection & Developer Mode helpers", () => {
  const sampleGlobal = normalizePromptInjectionSettings({
    developer_mode: true,
    enabled: true,
    layer: "developer",
    content: "Always answer concisely.",
    presets: [
      {
        id: "p_agents",
        name: "Codex AGENTS.md",
        description: "Imported global context",
        layer: "agents_md",
        content: "Use Rust 2024 idioms.",
        enabled_globally: true,
        updated_at: 100,
      },
      {
        id: "p_prefix",
        name: "Debug Prefix",
        description: "",
        layer: "user_prefix",
        content: "Show step-by-step trace.",
        enabled_globally: false,
        updated_at: 100,
      },
    ],
    revision: 3,
  });

  it("reports zero active prompt injections when Developer Mode is disabled", () => {
    const devOff = { ...sampleGlobal, developer_mode: false };
    const chat = normalizeChatPromptInjection({
      inherit_global: true,
      enabled: true,
      layer: "developer",
      content: "Chat custom rule",
      active_preset_ids: ["p_prefix"],
      disabled_global_preset_ids: [],
    });
    const summary = summarizeActivePromptInjection(devOff, chat, "One-shot prefix");
    assert.equal(summary.activeCount, 0);
    assert.deepEqual(summary.activeLayers, []);
    assert.equal(summary.globalMainActive, false);
    assert.equal(summary.activePresetCount, 0);
    assert.equal(summary.chatCustomActive, false);
    assert.equal(summary.hasOneShot, false);
  });

  it("accurately summarizes global, preset, chat custom, and one-shot layers when Developer Mode is enabled", () => {
    const chat = normalizeChatPromptInjection({
      inherit_global: true,
      enabled: true,
      layer: "developer",
      content: "Chat custom rule",
      active_preset_ids: ["p_prefix"],
      disabled_global_preset_ids: [],
    });
    const summary = summarizeActivePromptInjection(sampleGlobal, chat, "One-shot prefix");
    assert.equal(summary.activeCount, 5); // global + 2 presets + chat custom + one-shot
    assert.deepEqual(summary.activeLayers, ["developer", "agents_md", "user_prefix"]);
    assert.equal(summary.globalMainActive, true);
    assert.equal(summary.activePresetCount, 2);
    assert.equal(summary.chatCustomActive, true);
    assert.equal(summary.hasOneShot, true);
  });

  it("toggles global-default and opt-in presets cleanly without losing state", () => {
    const [globalPreset, optInPreset] = sampleGlobal.presets;
    let chat = normalizeChatPromptInjection(null);

    assert.equal(isPresetActiveForChat(chat, globalPreset), true);
    assert.equal(isPresetActiveForChat(chat, optInPreset), false);

    // Mute global preset for this chat
    chat = togglePresetForChat(chat, globalPreset);
    assert.equal(isPresetActiveForChat(chat, globalPreset), false);
    assert.deepEqual(chat.disabled_global_preset_ids, ["p_agents"]);

    // Un-mute global preset for this chat
    chat = togglePresetForChat(chat, globalPreset);
    assert.equal(isPresetActiveForChat(chat, globalPreset), true);
    assert.deepEqual(chat.disabled_global_preset_ids, []);

    // Enable opt-in preset for this chat, then disable again
    chat = togglePresetForChat(chat, optInPreset);
    assert.equal(isPresetActiveForChat(chat, optInPreset), true);
    assert.deepEqual(chat.active_preset_ids, ["p_prefix"]);
    chat = togglePresetForChat(chat, optInPreset);
    assert.equal(isPresetActiveForChat(chat, optInPreset), false);
    assert.deepEqual(chat.active_preset_ids, []);
  });

  it("estimates characters, UTF-8 bytes, and tokens for mixed CJK/ASCII prompts", () => {
    const empty = estimatePromptMetrics("");
    assert.deepEqual(empty, { chars: 0, bytes: 0, approxTokens: 0 });
    const mixed = estimatePromptMetrics("你好 world");
    assert.equal(mixed.chars, 8);
    assert.ok(mixed.bytes > mixed.chars);
    assert.ok(mixed.approxTokens >= 2);
  });

  it("preserves injected_prefix on persisted, pending receipt, and optimistic user messages", () => {
    const timeline = buildV1ConversationMessages({
      chatId: "chat-1",
      messages: [
        {
          seq: 1,
          chat_id: "chat-1",
          run_id: "run-1",
          item: {
            type: "user",
            text: "Hello",
            files: [],
            injected_prefix: "Be direct.",
          },
          created_at: 1000,
        },
      ],
      inputs: [],
      filesById: new Map(),
      optimisticMessages: [
        {
          request_id: "opt-2",
          chat_id: "chat-1",
          text: "Next question",
          injected_prefix: "One-shot prefix",
          created_at: 2000,
        },
      ],
    });
    assert.equal(timeline.length, 2);
    assert.equal(timeline[0].text, "Hello");
    assert.equal(timeline[0].injected_prefix, "Be direct.");
    assert.equal(timeline[1].text, "Next question");
    assert.equal(timeline[1].injected_prefix, "One-shot prefix");
  });

  it("allows documented prompt-injection and developer-mode IPC routes and rejects invalid methods", () => {
    assert.doesNotThrow(() => validateV1Route("GET", "/prompt-injection"));
    assert.doesNotThrow(() => validateV1Route("PUT", "/prompt-injection"));
    assert.doesNotThrow(() => validateV1Route("POST", "/prompt-injection/import-codex-agents"));
    assert.doesNotThrow(() => validateV1Route("GET", "/developer-mode"));
    assert.doesNotThrow(() => validateV1Route("PUT", "/developer-mode"));
    assert.throws(() => validateV1Route("DELETE", "/prompt-injection"));
    assert.throws(() => validateV1Route("DELETE", "/developer-mode"));
  });
});
