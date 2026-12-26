import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const accountsMod = require(
  path.join(appRoot, "electron", "accountsManager.cjs")
);

const {
  AccountsManager,
  computePriorityPreferences,
  detectProviderFromUrl,
  PROVIDER_PRESETS,
} = accountsMod;

describe("electron/main.cjs — closeToTray default & Accounts IPC contract", () => {
  it("defaults closeToTray to true and preserves explicit false in preferences.json", () => {
    const mainSource = fs.readFileSync(
      path.join(appRoot, "electron", "main.cjs"),
      "utf8"
    );

    // Initial state defaults to true
    assert.match(
      mainSource,
      /let desktopPreferences\s*=\s*\{\s*closeToTray:\s*true,\s*notificationsEnabled:\s*true,\s*notificationPreviews:\s*true,?\s*\};/
    );

    // loadDesktopPreferences treats missing/unset closeToTray as true, explicit false as false
    assert.match(
      mainSource,
      /closeToTray:\s*prefs\.closeToTray\s*!==\s*false/
    );

    // Verify exact boolean semantics
    const resolveCloseToTray = (prefs) => prefs.closeToTray !== false;
    assert.equal(resolveCloseToTray({}), true);
    assert.equal(resolveCloseToTray({ closeToTray: undefined }), true);
    assert.equal(resolveCloseToTray({ closeToTray: true }), true);
    assert.equal(resolveCloseToTray({ closeToTray: false }), false);
  });

  it("registers all accounts IPC handlers with assertTrustedSender and exposes preload bridge methods", () => {
    const mainSource = fs.readFileSync(
      path.join(appRoot, "electron", "main.cjs"),
      "utf8"
    );
    const preloadSource = fs.readFileSync(
      path.join(appRoot, "electron", "preload.cjs"),
      "utf8"
    );

    const channels = [
      "subwake:accounts-list",
      "subwake:v1-chatgpt-login-start",
      "subwake:accounts-add-api",
      "subwake:accounts-update",
      "subwake:accounts-remove",
      "subwake:accounts-reorder",
      "subwake:accounts-activate",
      "subwake:accounts-set-auto",
      "subwake:accounts-sync",
      "subwake:accounts-updated",
    ];

    for (const ch of channels) {
      assert.ok(
        mainSource.includes(`"${ch}"`),
        `Expected main.cjs to reference ${ch}`
      );
      assert.ok(
        preloadSource.includes(`"${ch}"`),
        `Expected preload.cjs to reference ${ch}`
      );
    }

    // Verify every accounts ipcMain.handle invokes assertTrustedSender(event)
    for (const ch of channels.filter((c) => c !== "subwake:accounts-updated")) {
      const idx = mainSource.indexOf(`ipcMain.handle("${ch}"`);
      assert.ok(idx !== -1, `Expected handler for ${ch}`);
      const snippet = mainSource.slice(idx, idx + 180);
      assert.match(
        snippet,
        /assertTrustedSender\(event\)/,
        `Expected ${ch} handler to call assertTrustedSender(event)`
      );
    }

    assert.doesNotMatch(mainSource, /accounts-add-chatgpt|authFilePath|model-connections\x2fchatgpt/);
    assert.match(mainSource, /startAutoMonitor\(\)/);
    assert.match(mainSource, /stopAutoMonitor\(\)/);

    for (const method of [
      "listAccounts(",
      "v1StartChatgptLogin(",
      "addApiAccount(",
      "updateAccount(",
      "removeAccount(",
      "reorderAccounts(",
      "activateAccount(",
      "setAccountsAutoManage(",
      "syncAccounts(",
      "onAccountsUpdated(",
    ]) {
      assert.ok(
        preloadSource.includes(method),
        `Expected preload.cjs to expose ${method}`
      );
    }
  });
});

describe("electron/accountsManager.cjs — detectProviderFromUrl & PROVIDER_PRESETS", () => {
  it("exposes all 12 provider presets", () => {
    for (const id of [
      "chatgpt",
      "openai",
      "anthropic",
      "gemini",
      "deepseek",
      "aws",
      "xai",
      "kimi",
      "qwen",
      "openrouter",
      "ollama",
      "custom",
    ]) {
      assert.equal(PROVIDER_PRESETS[id]?.id, id);
    }
  });

  it("maps well-known API URLs and model names accurately", () => {
    assert.equal(detectProviderFromUrl("https://api.openai.com/v1"), "openai");
    assert.equal(detectProviderFromUrl("https://api.anthropic.com/v1"), "anthropic");
    assert.equal(
      detectProviderFromUrl("https://generativelanguage.googleapis.com/v1beta/openai"),
      "gemini"
    );
    assert.equal(detectProviderFromUrl("https://api.deepseek.com/v1"), "deepseek");
    assert.equal(detectProviderFromUrl("https://api.x.ai/v1"), "xai");
    assert.equal(detectProviderFromUrl("https://api.moonshot.ai/v1"), "kimi");
    assert.equal(detectProviderFromUrl("https://api.moonshot.cn/v1"), "kimi");
    assert.equal(detectProviderFromUrl("https://api.kimi.ai/v1"), "kimi");
    assert.equal(
      detectProviderFromUrl("https://dashscope.aliyuncs.com/compatible-mode/v1"),
      "qwen"
    );
    assert.equal(detectProviderFromUrl("https://openrouter.ai/api/v1"), "openrouter");
    assert.equal(detectProviderFromUrl("http://127.0.0.1:11434/v1"), "ollama");
    assert.equal(detectProviderFromUrl("http://localhost:11434/v1"), "ollama");
    assert.equal(
      detectProviderFromUrl("https://bedrock-runtime.us-east-1.amazonaws.com/v1"),
      "aws"
    );
    assert.equal(
      detectProviderFromUrl("https://quick.example.internal/v1"),
      "aws"
    );
    assert.equal(
      detectProviderFromUrl("https://proxy.example.com/v1", "AWS Quick Claude 4.6"),
      "aws"
    );
    assert.equal(
      detectProviderFromUrl("https://my-gateway.internal:8443/v1", "my-custom-llm"),
      "custom"
    );
    assert.equal(detectProviderFromUrl("", ""), "custom");
  });
});

describe("electron/accountsManager.cjs — computePriorityPreferences", () => {
  const prefModels = [
    { id: "gpt-5.4", name: "GPT-5.4", source: "openai" },
    { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", source: "openai" },
    { id: "gpt-5.2", name: "GPT-5.2", source: "openai" },
    { id: "aws-claude-opus", name: "AWS Opus", source: "api" },
    { id: "aws-claude-sonnet", name: "AWS Sonnet", source: "api" },
    { id: "ds-reasoner", name: "DeepSeek Reasoner", source: "api" },
    { id: "ds-chat", name: "DeepSeek Chat", source: "api" },
  ];

  it("orders slots strictly top-to-bottom in Pass 1 round-robin and fills remaining slots in Pass 2 without duplicates", () => {
    const accounts = [
      { id: "a1", kind: "chatgpt", enabled: true, status: "active", modelIds: [] },
      {
        id: "a2",
        kind: "api",
        enabled: true,
        status: "ready",
        modelIds: ["aws-claude-opus", "aws-claude-sonnet"],
      },
      {
        id: "a3",
        kind: "api",
        enabled: true,
        status: "ready",
        modelIds: ["ds-reasoner", "ds-chat"],
      },
    ];

    const prefs = computePriorityPreferences(accounts, prefModels, {
      autoManage: true,
    });
    assert.deepEqual(prefs, [
      "gpt-5.4",
      "aws-claude-opus",
      "ds-reasoner",
      "gpt-5.3-codex",
      "aws-claude-sonnet",
    ]);
    assert.equal(new Set(prefs.filter(Boolean)).size, 5);
  });

  it("respects reordering when API account is dragged above ChatGPT", () => {
    const accounts = [
      {
        id: "a2",
        kind: "api",
        enabled: true,
        status: "ready",
        modelIds: ["aws-claude-opus", "aws-claude-sonnet"],
      },
      { id: "a1", kind: "chatgpt", enabled: true, status: "active", modelIds: [] },
    ];

    const prefs = computePriorityPreferences(accounts, prefModels, {
      autoManage: true,
    });
    assert.deepEqual(prefs, [
      "aws-claude-opus",
      "gpt-5.4",
      "aws-claude-sonnet",
      "gpt-5.3-codex",
      "gpt-5.2",
    ]);
  });

  it("skips disabled accounts and skips limited accounts when autoManage is true (unless none healthy)", () => {
    const accounts = [
      { id: "a1", kind: "chatgpt", enabled: true, status: "limited", modelIds: [] },
      {
        id: "a2",
        kind: "api",
        enabled: false,
        status: "disabled",
        modelIds: ["aws-claude-opus"],
      },
      {
        id: "a3",
        kind: "api",
        enabled: true,
        status: "ready",
        modelIds: ["ds-reasoner"],
      },
    ];

    // Healthy API account exists -> limited ChatGPT account skipped, pads with null to length 5
    const autoPrefs = computePriorityPreferences(accounts, prefModels, {
      autoManage: true,
    });
    assert.deepEqual(autoPrefs, ["ds-reasoner", null, null, null, null]);

    // When autoManage is false, limited account is included
    const manualPrefs = computePriorityPreferences(accounts, prefModels, {
      autoManage: false,
    });
    assert.deepEqual(manualPrefs, [
      "gpt-5.4",
      "ds-reasoner",
      "gpt-5.3-codex",
      "gpt-5.2",
      null,
    ]);

    // When NO healthy accounts remain, falls back to limited enabled account
    const allLimited = [
      { id: "a1", kind: "chatgpt", enabled: true, status: "limited", modelIds: [] },
    ];
    const fallbackPrefs = computePriorityPreferences(allLimited, prefModels, {
      autoManage: true,
    });
    assert.deepEqual(fallbackPrefs, [
      "gpt-5.4",
      "gpt-5.3-codex",
      "gpt-5.2",
      null,
      null,
    ]);
  });
});


describe("API account isolation", () => {
  it("does not import, change, or authorize a subscription through an external credential file", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-no-import-"));
    const storagePath = path.join(tmp, "accounts.json");
    const external = path.join(tmp, "external.json");
    try {
      fs.writeFileSync(external, "external credential sentinel");
      fs.writeFileSync(storagePath, JSON.stringify({ version: 2, autoManage: true,
        accounts:[{id:"legacy",kind:"chatgpt",label:"Retained profile",enabled:true,
        encryptedAuthBlob:"plain:legacy-sentinel",authFingerprint:"fixture"}]}));
      const manager = new AccountsManager({
        storagePath, authFilePath: external,
        requestBackend: async p => {
          assert.equal(p, "/api/model-connections");
          return { models: [], preferenceModels: [] };
        }
      });
      const state = await manager.syncFromRuntime({checkFailover:true});
      assert.equal(state.activeChatgptAccountId,null);
      assert.equal(state.accounts[0].status,"needs_auth");
      assert.equal(state.accounts[0].label,"Retained profile");
      await assert.rejects(manager.activateAccount("legacy"), /Sign in with ChatGPT/);
      assert.doesNotMatch(fs.readFileSync(storagePath,"utf8"),/legacy-sentinel|encryptedAuthBlob/);
      assert.equal(fs.readFileSync(external,"utf8"),"external credential sentinel");
      assert.equal(manager.addChatgptAccount, undefined);
    } finally {
      fs.rmSync(tmp, {recursive:true,force:true});
    }
  });
  it("preserves discovery, editing, preferences and activation for API accounts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-accounts-extra-"));
    const storagePath = path.join(tmp, "accounts.json");

    let customModels = [];
    let savedPreferences = [null, null, null, null, null];

    const requestBackend = async (routePath, body) => {
      if (routePath === "/api/model-connections") {
        return {
          chatgpt: false,
          openai: false,
          models: customModels,
          preferenceModels: [
            { id: "gpt-5.4", name: "GPT-5.4", model: "gpt-5.4", source: "openai" },
            ...customModels.map((m) => ({
              id: m.id,
              name: m.name,
              model: m.model,
              source: "api",
            })),
          ],
          modelPreferences: savedPreferences,
        };
      }
      if (routePath === "/api/model-preferences") {
        savedPreferences = body.preferences;
        return { ok: true };
      }
      if (routePath === "/api/custom-models/connect") {
        // Return an array of auto-discovered models
        const discovered = [
          {
            id: "subwake-custom-or-1",
            model: "anthropic/claude-sonnet-4",
            name: "Claude Sonnet 4",
            url: body.url,
            protocol: "chat_completions",
          },
          {
            id: "subwake-custom-or-2",
            model: "google/gemini-2.5-pro",
            name: "Gemini 2.5 Pro",
            url: body.url,
            protocol: "chat_completions",
          },
        ];
        customModels = [...customModels, ...discovered];
        return discovered;
      }
      return {};
    };


    const mgr = new AccountsManager({storagePath,requestBackend});
    try {
      // Add API account with array return from /api/custom-models/connect
      const apiRes = await mgr.addApiAccount({
        provider: "openrouter",
        label: "OpenRouter Team",
        url: "https://openrouter.ai/api/v1",
        api_key: "sk-or-test",
      });
      assert.equal(apiRes.ok, true);
      assert.deepEqual(apiRes.account.modelIds, [
        "subwake-custom-or-1",
        "subwake-custom-or-2",
      ]);

      // Activate API account -> moves to priority #1 & updates /api/model-preferences
      const s4 = await mgr.activateAccount(apiRes.account.id);
      assert.equal(s4.accounts[0].id, apiRes.account.id);
      assert.equal(savedPreferences[0], "subwake-custom-or-1");

      const edited = await mgr.updateAccount(apiRes.account.id, {label:"Team API",enabled:false});
      assert.equal(edited.accounts[0].label,"Team API");
      assert.equal(edited.accounts[0].status,"disabled");
      assert.equal((await mgr.setAutoManage({autoManage:false,failoverThresholdPct:120})).failoverThresholdPct,100);
      assert.equal((await mgr.removeAccount(apiRes.account.id)).accounts.length,0);
      assert.doesNotMatch(fs.readFileSync(storagePath,"utf8"), /sk-or-test/);
    } finally {
      fs.rmSync(tmp, {recursive:true,force:true});
    }
  });
});
