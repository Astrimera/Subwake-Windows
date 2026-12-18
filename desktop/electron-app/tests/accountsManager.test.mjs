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
  parseJwtClaimsFromAuthJson,
  isQuotaExhausted,
  selectFailoverChatgptAccount,
  PROVIDER_PRESETS,
} = accountsMod;

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature_placeholder`;
}

function makeAuthJson({
  email,
  accountId,
  planType = "plus",
  sub = "user-sub",
  refreshToken = "rt_test",
}) {
  const idToken = makeJwt({
    sub,
    email,
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountId,
      chatgpt_plan_type: planType,
    },
  });
  return JSON.stringify(
    {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: idToken,
        access_token: makeJwt({ sub, exp: 2_000_000_000 }),
        refresh_token: refreshToken,
        account_id: accountId,
      },
    },
    null,
    2
  );
}

function createMockSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (str) => Buffer.from(`MOCKENC:${str}`, "utf8"),
    decryptString: (buf) => {
      const text = Buffer.from(buf).toString("utf8");
      if (!text.startsWith("MOCKENC:")) {
        throw new Error("Invalid mock ciphertext");
      }
      return text.slice("MOCKENC:".length);
    },
  };
}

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
      "subwake:accounts-add-chatgpt",
      "subwake:accounts-cancel-chatgpt",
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

    assert.match(mainSource, /safeStorage/);
    assert.match(mainSource, /startAutoMonitor\(\)/);
    assert.match(mainSource, /stopAutoMonitor\(\)/);

    for (const method of [
      "listAccounts(",
      "addChatgptAccount(",
      "cancelChatgptAccountAdd(",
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

describe("electron/accountsManager.cjs — parseJwtClaimsFromAuthJson", () => {
  it("extracts email, planType, accountId, isChatgpt, and SHA-256 fingerprint from nested JWT claims", () => {
    const raw = makeAuthJson({
      email: "alice@example.com",
      accountId: "acct_alice_001",
      planType: "pro",
    });

    const parsed = parseJwtClaimsFromAuthJson(raw);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.isChatgpt, true);
    assert.equal(parsed.email, "alice@example.com");
    assert.equal(parsed.accountId, "acct_alice_001");
    assert.equal(parsed.planType, "pro");
    assert.match(parsed.fingerprint, /^[0-9a-f]{64}$/);
  });

  it("supports flat OpenAI JWT claim keys and fallback sub/profile claims", () => {
    const idToken = makeJwt({
      sub: "user-flat-123",
      "https://api.openai.com/profile.email": "bob@example.com",
      "https://api.openai.com/auth.chatgpt_account_id": "acct_bob_flat",
      "https://api.openai.com/auth.chatgpt_plan_type": "team",
    });
    const raw = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { id_token: idToken },
    });

    const parsed = parseJwtClaimsFromAuthJson(raw);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.isChatgpt, true);
    assert.equal(parsed.email, "bob@example.com");
    assert.equal(parsed.accountId, "acct_bob_flat");
    assert.equal(parsed.planType, "team");
  });

  it("handles non-ChatGPT API key auth.json and malformed input safely", () => {
    const apiKeyOnly = JSON.stringify({
      auth_mode: "apikey",
      OPENAI_API_KEY: "sk-test-key",
    });
    const res1 = parseJwtClaimsFromAuthJson(apiKeyOnly);
    assert.equal(res1.valid, true);
    assert.equal(res1.isChatgpt, false);
    assert.equal(res1.email, null);
    assert.equal(res1.accountId, null);

    const bad = parseJwtClaimsFromAuthJson("{not-valid-json");
    assert.equal(bad.valid, false);
    assert.equal(bad.isChatgpt, false);

    const empty = parseJwtClaimsFromAuthJson("");
    assert.equal(empty.valid, false);
    assert.equal(empty.fingerprint, null);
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

describe("electron/accountsManager.cjs — isQuotaExhausted & selectFailoverChatgptAccount", () => {
  const now = 1_750_000_000_000;

  it("detects threshold exhaustion, rateLimitReachedType, ordinaryUsageAllowed=false, and past resetsAt recovery", () => {
    // Primary over threshold with future reset (epoch ms)
    assert.equal(
      isQuotaExhausted(
        { primaryUsedPercent: 98, primaryResetsAt: now + 60_000 },
        98,
        now
      ),
      true
    );

    // Below threshold
    assert.equal(
      isQuotaExhausted(
        { primaryUsedPercent: 97, primaryResetsAt: now + 60_000 },
        98,
        now
      ),
      false
    );

    // Secondary over threshold with future reset (epoch seconds)
    assert.equal(
      isQuotaExhausted(
        {
          primaryUsedPercent: 20,
          secondaryUsedPercent: 99,
          secondaryResetsAt: Math.floor((now + 3_600_000) / 1000),
        },
        98,
        now
      ),
      true
    );

    // Primary over threshold but resetsAt (epoch seconds) is in the past -> recovered!
    assert.equal(
      isQuotaExhausted(
        {
          primaryUsedPercent: 100,
          primaryResetsAt: Math.floor((now - 5_000) / 1000),
          rateLimitReachedType: "primary_window",
          ordinaryUsageAllowed: false,
        },
        98,
        now
      ),
      false
    );

    // Primary reset passed, but secondary STILL over threshold with future reset -> still exhausted!
    assert.equal(
      isQuotaExhausted(
        {
          primaryUsedPercent: 100,
          primaryResetsAt: now - 5_000,
          secondaryUsedPercent: 100,
          secondaryResetsAt: now + 3_600_000,
        },
        98,
        now
      ),
      true
    );

    // Explicit ordinaryUsageAllowed=false / rateLimitReachedType without passed window reset
    assert.equal(
      isQuotaExhausted({ ordinaryUsageAllowed: false }, 98, now),
      true
    );
    assert.equal(
      isQuotaExhausted({ rateLimitReachedType: "usage_limit_reached" }, 98, now),
      true
    );
  });

  it("selects highest-priority healthy ChatGPT account with stored credentials", () => {
    const accounts = [
      {
        id: "c1",
        kind: "chatgpt",
        enabled: true,
        status: "limited",
        encryptedAuthBlob: "plain:e30=",
        quota: { primaryUsedPercent: 100, primaryResetsAt: now + 60_000 },
      },
      {
        id: "c2",
        kind: "chatgpt",
        enabled: true,
        status: "ready",
        encryptedAuthBlob: null, // missing stored creds
        quota: null,
      },
      {
        id: "c3",
        kind: "chatgpt",
        enabled: false,
        status: "disabled",
        encryptedAuthBlob: "plain:e30=",
        quota: null,
      },
      {
        id: "c4",
        kind: "chatgpt",
        enabled: true,
        status: "ready",
        encryptedAuthBlob: "plain:e30=",
        quota: { primaryUsedPercent: 35, primaryResetsAt: now + 60_000 },
      },
    ];

    const selected = selectFailoverChatgptAccount(accounts, "c1", 98, now);
    assert.equal(selected?.id, "c4");

    // Once c1's resetsAt passes, c1 becomes top priority again!
    const recovered = selectFailoverChatgptAccount(
      accounts,
      "c4",
      98,
      now + 120_000
    );
    assert.equal(recovered?.id, "c1");
  });
});

describe("electron/accountsManager.cjs — AccountsManager end-to-end lifecycle", () => {
  it("syncs ChatGPT + API accounts, strips secrets, reorders, fails over on quota limit, and recovers after reset", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-accounts-e2e-"));
    const storagePath = path.join(tmp, "accounts.json");
    const authFilePath = path.join(tmp, "auth.json");
    const mockSafeStorage = createMockSafeStorage();

    const authAlice = makeAuthJson({
      email: "alice@example.com",
      accountId: "acct_alice",
      planType: "pro",
      refreshToken: "rt_alice_secret",
    });
    const authBob = makeAuthJson({
      email: "bob@example.com",
      accountId: "acct_bob",
      planType: "plus",
      refreshToken: "rt_bob_secret",
    });

    let fakeNow = 1_760_000_000_000;
    const backendCalls = [];
    const notifications = [];
    const updates = [];
    let nativeRestarts = 0;

    let customModels = [
      {
        id: "subwake-custom-aws-1",
        model: "claude-opus-4-6",
        name: "AWS Quick Opus",
        url: "https://quick.aws-proxy.internal/v1",
        protocol: "chat_completions",
        context_window: 200000,
        efforts: ["high"],
        vision: true,
      },
    ];
    let savedPreferences = [null, null, null, null, null];
    let mockRateLimits = {
      ordinaryUsageAllowed: true,
      accountId: "acct_alice",
      rateLimits: {
        limitId: "primary",
        limitName: "5h",
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Math.floor((fakeNow + 3600_000) / 1000) },
        secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: Math.floor((fakeNow + 86400_000) / 1000) },
      },
    };

    const requestBackend = async (routePath, body) => {
      backendCalls.push({ routePath, body });
      if (routePath === "/api/model-connections") {
        return {
          chatgpt: fs.existsSync(authFilePath),
          openai: fs.existsSync(authFilePath),
          models: customModels,
          preferenceModels: [
            { id: "gpt-5.4", name: "GPT-5.4", model: "gpt-5.4", source: "openai" },
            { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", model: "gpt-5.3-codex", source: "openai" },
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
        return { ok: true, modelPreferences: savedPreferences };
      }
      if (routePath === "/api/custom-models/connect") {
        const added = {
          id: "subwake-custom-ds-1",
          model: body.model || "deepseek-reasoner",
          name: body.name || "DeepSeek Reasoner",
          url: body.url,
          protocol: body.protocol || "chat_completions",
          context_window: 128000,
          efforts: ["medium"],
          vision: false,
        };
        customModels = [...customModels, added];
        return added;
      }
      if (routePath === "/api/custom-models/remove") {
        customModels = customModels.filter((m) => m.id !== body.id);
        return { ok: true };
      }
      if (routePath === "/api/model-connections/chatgpt") {
        if (body.action === "start") {
          return {
            loginId: "login-uuid-001",
            authUrl: "https://auth.openai.com/oauth/authorize?client_id=test",
          };
        }
        return { ok: true };
      }
      return {};
    };

    try {
      // Seed Alice's auth.json
      fs.writeFileSync(authFilePath, authAlice, "utf8");

      const openedUrls = [];
      const mgr = new AccountsManager({
        storagePath,
        authFilePath,
        safeStorage: mockSafeStorage,
        requestBackend,
        syncConnectionsAndNative: async (state, opts) => {
          if (opts?.forceRestartIfRunning) {
            nativeRestarts += 1;
          }
          return state;
        },
        readNativeRateLimits: async () => mockRateLimits,
        openExternal: async (u) => {
          openedUrls.push(u);
        },
        onUpdate: (state) => updates.push(state),
        onNotify: (n) => notifications.push(n),
        nowFn: () => fakeNow,
        pollIntervalMs: 25,
      });

      const initial = await mgr.syncFromRuntime({ checkFailover: false });
      assert.equal(initial.accounts.some((a) => a.kind === "chatgpt"), false);
      const state1 = await mgr.setAutoManage({ autoManage: true });
      assert.equal(state1.accounts.length, 2);
      const alice = state1.accounts.find((a) => a.kind === "chatgpt");
      const aws = state1.accounts.find((a) => a.kind === "api");
      assert.ok(alice);
      assert.ok(aws);
      assert.equal(alice.email, "alice@example.com");
      assert.equal(alice.planType, "pro");
      assert.equal(alice.status, "active");
      assert.equal(alice.quota?.primaryUsedPercent, 25);
      assert.equal(aws.provider, "aws");
      assert.equal(aws.label, "AWS Quick");
      assert.deepEqual(aws.modelIds, ["subwake-custom-aws-1"]);

      // Verify getPublicState() NEVER leaks encryptedAuthBlob or authFingerprint
      for (const acct of state1.accounts) {
        assert.equal("encryptedAuthBlob" in acct, false);
        assert.equal("authFingerprint" in acct, false);
      }
      assert.equal(JSON.stringify(state1).includes("rt_alice_secret"), false);

      // Verify disk vault encrypted Alice's blob with "enc:" prefix
      const disk1 = JSON.parse(fs.readFileSync(storagePath, "utf8"));
      const diskAlice = disk1.accounts.find((a) => a.id === alice.id);
      assert.ok(diskAlice.encryptedAuthBlob.startsWith("enc:"));

      // 2) Add a second ChatGPT account (Bob) via OAuth poll flow
      const startRes = await mgr.addChatgptAccount("Bob Work");
      assert.equal(startRes.ok, true);
      assert.equal(startRes.state.pendingChatgptAdd, true);
      assert.equal(openedUrls.length, 1);
      assert.match(openedUrls[0], /^https:\/\/auth\.openai\.com\//);

      // Simulate OAuth callback writing Bob's auth.json
      fs.writeFileSync(authFilePath, authBob, "utf8");
      await new Promise((r) => setTimeout(r, 90));

      const afterBob = mgr.getPublicState();
      assert.equal(afterBob.pendingChatgptAdd, false);
      assert.equal(afterBob.accounts.length, 3);
      const bob = afterBob.accounts.find((a) => a.email === "bob@example.com");
      assert.ok(bob);
      assert.equal(bob.label, "Bob Work");
      assert.equal(afterBob.activeChatgptAccountId, bob.id);

      // 3) Add an API account (DeepSeek)
      const apiRes = await mgr.addApiAccount({
        provider: "deepseek",
        label: "DeepSeek Prod",
        url: "https://api.deepseek.com/v1",
        api_key: "sk-ds-test",
        model: "deepseek-reasoner",
        name: "DeepSeek Reasoner",
      });
      assert.equal(apiRes.ok, true);
      assert.equal(apiRes.account.provider, "deepseek");
      assert.equal(apiRes.account.label, "DeepSeek Prod");
      assert.deepEqual(apiRes.account.modelIds, ["subwake-custom-ds-1"]);

      // 4) Reorder accounts so priority is: [Alice, Bob, DeepSeek, AWS]
      const reordered = await mgr.reorderAccounts([
        alice.id,
        bob.id,
        apiRes.account.id,
        aws.id,
      ]);
      assert.deepEqual(
        reordered.accounts.map((a) => a.id),
        [alice.id, bob.id, apiRes.account.id, aws.id]
      );
      // Reordering Alice above Bob swapped auth.json back to Alice!
      assert.equal(reordered.activeChatgptAccountId, alice.id);
      assert.equal(
        parseJwtClaimsFromAuthJson(fs.readFileSync(authFilePath, "utf8")).email,
        "alice@example.com"
      );
      // And pushed updated /api/model-preferences strictly matching top-to-bottom order
      assert.deepEqual(savedPreferences, [
        "gpt-5.4",
        "gpt-5.3-codex",
        "subwake-custom-ds-1",
        "subwake-custom-aws-1",
        null,
      ]);

      // 5) Simulate Alice hitting 100% quota -> auto failover switches to Bob & notifies!
      const aliceResetAt = fakeNow + 3_600_000;
      mockRateLimits = {
        ordinaryUsageAllowed: false,
        accountId: "acct_alice",
        rateLimits: {
          limitId: "primary",
          limitName: "5h",
          rateLimitReachedType: "primary_window",
          primary: {
            usedPercent: 100,
            windowDurationMins: 300,
            resetsAt: Math.floor(aliceResetAt / 1000),
          },
          secondary: {
            usedPercent: 30,
            windowDurationMins: 10080,
            resetsAt: Math.floor((fakeNow + 86400_000) / 1000),
          },
        },
      };

      const afterFailover = await mgr.syncFromRuntime({ checkFailover: true });
      assert.equal(afterFailover.activeChatgptAccountId, bob.id);
      assert.equal(
        parseJwtClaimsFromAuthJson(fs.readFileSync(authFilePath, "utf8")).email,
        "bob@example.com"
      );
      assert.equal(
        afterFailover.accounts.find((a) => a.id === alice.id)?.status,
        "limited"
      );
      assert.equal(
        afterFailover.accounts.find((a) => a.id === bob.id)?.status,
        "active"
      );
      assert.equal(afterFailover.lastAutoSwitch?.fromAccountId, alice.id);
      assert.equal(afterFailover.lastAutoSwitch?.toAccountId, bob.id);
      assert.equal(afterFailover.lastAutoSwitch?.reason, "quota_exhausted");
      assert.equal(notifications.length, 1);
      assert.match(notifications[0].body, /Bob Work/);
      assert.ok(nativeRestarts >= 2);

      // 6) Advance time past Alice's resetsAt -> Alice recovers & auto-restores as higher-priority account!
      fakeNow = aliceResetAt + 60_000;
      mockRateLimits = {
        ordinaryUsageAllowed: true,
        accountId: "acct_bob",
        rateLimits: {
          limitId: "primary",
          limitName: "5h",
          primary: {
            usedPercent: 15,
            windowDurationMins: 300,
            resetsAt: Math.floor((fakeNow + 3_600_000) / 1000),
          },
          secondary: null,
        },
      };

      const afterRecovery = await mgr.syncFromRuntime({ checkFailover: true });
      assert.equal(afterRecovery.activeChatgptAccountId, alice.id);
      assert.equal(
        parseJwtClaimsFromAuthJson(fs.readFileSync(authFilePath, "utf8")).email,
        "alice@example.com"
      );
      assert.equal(
        afterRecovery.accounts.find((a) => a.id === alice.id)?.status,
        "active"
      );
      assert.equal(afterRecovery.lastAutoSwitch?.reason, "priority_recovered");
      assert.equal(notifications.length, 2);

      // 7) Remove DeepSeek account with deleteModels=true removes custom model in backend
      const afterRemoveApi = await mgr.removeAccount(apiRes.account.id, true);
      assert.equal(
        afterRemoveApi.accounts.some((a) => a.id === apiRes.account.id),
        false
      );
      assert.equal(
        customModels.some((m) => m.id === "subwake-custom-ds-1"),
        false
      );

      // 8) Reload from disk on a fresh AccountsManager instance preserves persisted state
      const mgr2 = new AccountsManager({
        storagePath,
        authFilePath,
        safeStorage: mockSafeStorage,
        requestBackend,
        nowFn: () => fakeNow,
      });
      const reloaded = await mgr2.load();
      assert.equal(reloaded.accounts.length, 3);
      assert.equal(reloaded.activeChatgptAccountId, alice.id);
      assert.equal(reloaded.autoManage, true);

      // 9) Removing active ChatGPT account (Alice) automatically activates next available ChatGPT account (Bob)
      const afterRemoveActive = await mgr.removeAccount(alice.id, false);
      assert.equal(afterRemoveActive.activeChatgptAccountId, bob.id);
      assert.equal(
        parseJwtClaimsFromAuthJson(fs.readFileSync(authFilePath, "utf8")).email,
        "bob@example.com"
      );

      mgr.stopAutoMonitor();
      mgr2.stopAutoMonitor();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects untrusted ChatGPT OAuth URLs and cancels cleanly without disturbing auth.json", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-accounts-sec-"));
    const storagePath = path.join(tmp, "accounts.json");
    const authFilePath = path.join(tmp, "auth.json");
    const authAlice = makeAuthJson({
      email: "alice@example.com",
      accountId: "acct_alice",
    });

    try {
      fs.writeFileSync(authFilePath, authAlice, "utf8");
      const canceledIds = [];
      let returnedUrl = "https://evil.example.com/oauth";

      const mgr = new AccountsManager({
        storagePath,
        authFilePath,
        safeStorage: createMockSafeStorage(),
        requestBackend: async (routePath, body) => {
          if (routePath === "/api/model-connections/chatgpt") {
            if (body.action === "start") {
              return { loginId: "login-sec-1", authUrl: returnedUrl };
            }
            if (body.action === "cancel") {
              canceledIds.push(body.loginId);
              return { ok: true };
            }
          }
          return {};
        },
        openExternal: async () => {},
        pollIntervalMs: 5000,
      });

      // Untrusted host must be rejected and login canceled
      await assert.rejects(
        () => mgr.addChatgptAccount("Evil"),
        /untrusted ChatGPT authorization URL/i
      );
      assert.deepEqual(canceledIds, ["login-sec-1"]);
      assert.equal(mgr.getPublicState().pendingChatgptAdd, false);

      // Valid auth.openai.com URL starts cleanly; cancel preserves auth.json intact
      returnedUrl = "https://auth.openai.com/authorize?state=ok";
      const started = await mgr.addChatgptAccount("Second Account");
      assert.equal(started.ok, true);
      assert.equal(started.state.pendingChatgptAdd, true);

      const canceled = await mgr.cancelChatgptAccountAdd();
      assert.equal(canceled.ok, true);
      assert.equal(canceled.state.pendingChatgptAdd, false);
      assert.equal(canceledIds.length, 2);
      assert.equal(fs.readFileSync(authFilePath, "utf8"), authAlice);

      mgr.stopAutoMonitor();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles array connect returns, activateAccount (API & ChatGPT), updateAccount, setAutoManage, and secure vault requirements", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-accounts-extra-"));
    const storagePath = path.join(tmp, "accounts.json");
    const authFilePath = path.join(tmp, "auth.json");
    const authA = makeAuthJson({ email: "a@example.com", accountId: "acct_a" });
    const authB = makeAuthJson({ email: "b@example.com", accountId: "acct_b" });

    let customModels = [];
    let savedPreferences = [null, null, null, null, null];

    const requestBackend = async (routePath, body) => {
      if (routePath === "/api/model-connections") {
        return {
          chatgpt: fs.existsSync(authFilePath),
          openai: fs.existsSync(authFilePath),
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

    try {
      // A missing OS key store must never create a reversible credential backup.
      fs.writeFileSync(authFilePath, authA, "utf8");
      const headless = new AccountsManager({ storagePath, authFilePath, safeStorage: null, requestBackend });
      await assert.rejects(headless.setAutoManage({ autoManage: true }), /secure credential storage/i);
      assert.equal(fs.existsSync(storagePath), false);

      const mgr = new AccountsManager({ storagePath, authFilePath, safeStorage: createMockSafeStorage(), requestBackend });
      const s1 = await mgr.setAutoManage({ autoManage: true });
      const acctA = s1.accounts[0];
      const disk = JSON.parse(fs.readFileSync(storagePath, "utf8"));
      assert.ok(disk.accounts[0].encryptedAuthBlob.startsWith("enc:"));

      // Add second ChatGPT account by writing authB and syncing
      fs.writeFileSync(authFilePath, authB, "utf8");
      const unchanged = await mgr.syncFromRuntime({checkFailover:false});
      assert.equal(unchanged.accounts.some((a)=>a.email === "b@example.com"), false);
      const s2 = await mgr.setAutoManage({ autoManage: true });
      const acctB = s2.accounts.find((a) => a.email === "b@example.com");
      assert.ok(acctB);
      assert.equal(s2.activeChatgptAccountId, acctB.id);

      // Manually activate Account A (ChatGPT) -> swaps auth.json back to A
      const s3 = await mgr.activateAccount(acctA.id);
      assert.equal(s3.activeChatgptAccountId, acctA.id);
      assert.equal(
        parseJwtClaimsFromAuthJson(fs.readFileSync(authFilePath, "utf8")).email,
        "a@example.com"
      );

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

      // updateAccount: rename & disable active ChatGPT Account A -> auto-switches ChatGPT to Account B
      const s5 = await mgr.updateAccount(acctA.id, {
        label: "Alice Archived",
        enabled: false,
      });
      const updatedA = s5.accounts.find((a) => a.id === acctA.id);
      assert.equal(updatedA.label, "Alice Archived");
      assert.equal(updatedA.enabled, false);
      assert.equal(updatedA.status, "disabled");
      assert.equal(s5.activeChatgptAccountId, acctB.id);

      // setAutoManage updates policy & clamps threshold
      const s6 = await mgr.setAutoManage({
        autoManage: false,
        failoverThresholdPct: 120,
      });
      assert.equal(s6.autoManage, false);
      assert.equal(s6.failoverThresholdPct, 100);

      const s7 = await mgr.setAutoManage({
        autoManage: true,
        failoverThresholdPct: 10,
      });
      assert.equal(s7.autoManage, true);
      assert.equal(s7.failoverThresholdPct, 50);

      mgr.stopAutoMonitor();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
