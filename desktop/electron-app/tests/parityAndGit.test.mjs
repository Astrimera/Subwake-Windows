import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const gitWorkspace = require(path.join(appRoot, "electron", "gitWorkspace.cjs"));
const nativeClientMod = require(
  path.join(appRoot, "electron", "nativeAppServerClient.cjs")
);

const {
  validateBranchName,
  parseGitBranchesOutput,
  getGitStatus,
  gitStage,
  gitUnstage,
  gitDiscard,
  gitBranches,
  gitSwitchBranch,
  gitCommit,
} = gitWorkspace;

const {
  ALLOWED_NATIVE_RPC_METHODS,
  UNCONFIGURED_MODEL_ID,
  SUBWAKE_LOCAL_PROVIDER_OVERRIDE,
  buildApiOnlyLaunchArgs,
  NativeAppServerClient,
} = nativeClientMod;

function isGitAvailable() {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function createMockChild(onClientMessage) {
  const child = new EventEmitter();
  child.pid = 7777;
  child.killed = false;
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
  };

  let inBuf = "";
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk) => {
    inBuf += chunk;
    let idx;
    while ((idx = inBuf.indexOf("\n")) !== -1) {
      const line = inBuf.slice(0, idx).trim();
      inBuf = inBuf.slice(idx + 1);
      if (line) {
        onClientMessage(JSON.parse(line), child);
      }
    }
  });

  return child;
}

describe("electron/gitWorkspace.cjs — parseGitBranchesOutput & validateBranchName", () => {
  it("parses branch list with current marker, upstream, CRLF, and ignores detached pseudo-entries", () => {
    const sample = [
      "*\tmain\torigin/main",
      " \tfeat/interactive-git\torigin/feat/interactive-git",
      " \tlocal-only\t",
      "*\t(HEAD detached at 1a2b3c4)\t",
      "",
      " \trelease/v2.0\tupstream/release/v2.0",
    ].join("\r\n");

    const parsed = parseGitBranchesOutput(sample);
    assert.deepEqual(parsed, [
      { name: "main", current: true, upstream: "origin/main" },
      {
        name: "feat/interactive-git",
        current: false,
        upstream: "origin/feat/interactive-git",
      },
      { name: "local-only", current: false, upstream: null },
      { name: "release/v2.0", current: false, upstream: "upstream/release/v2.0" },
    ]);
  });

  it("validates safe branch names and rejects unsafe/malformed branch names", () => {
    for (const valid of [
      "main",
      "develop",
      "feat/ui-polish",
      "release/v1.2.3",
      "bugfix_issue-42",
    ]) {
      assert.equal(validateBranchName(valid), valid);
    }

    const invalidCases = [
      "",
      "   ",
      " feat/space",
      "feat/space ",
      "feat/two words",
      "feat\tname",
      "feat\nname",
      "feat\0nul",
      "-c",
      "--orphan",
      "/leading-slash",
      "trailing-slash/",
      "double//slash",
      "back\\slash",
      "bad..range",
      "bad@{ref}",
      "tilde~1",
      "caret^2",
      "colon:ref",
      "glob*star",
      "question?mark",
      "bracket[0]",
      "@",
      "ends-with.",
      "bad.lock",
      "dir/.hidden",
      "a".repeat(256),
    ];

    for (const invalid of invalidCases) {
      assert.throws(
        () => validateBranchName(invalid),
        Error,
        `Expected branch name to be rejected: ${JSON.stringify(invalid)}`
      );
    }
  });
});

describe("electron/nativeAppServerClient.cjs — expanded RPC allowlist & API-only bootstrap", () => {
  const NEW_VERIFIED_RPC_METHODS = [
    "thread/revert",
    "thread/approveGuardianDeniedAction",
    "thread/shellCommand",
    "thread/backgroundTerminals/list",
    "thread/backgroundTerminals/terminate",
    "thread/backgroundTerminals/clean",
    "thread/queue/add",
    "thread/queue/list",
    "thread/queue/update",
    "thread/queue/delete",
    "thread/queue/reorder",
    "thread/queue/start",
    "collaborationMode/list",
  ];

  it("includes all 13 newly verified native RPC methods and keeps unsafe methods blocked", () => {
    for (const method of NEW_VERIFIED_RPC_METHODS) {
      assert.equal(
        ALLOWED_NATIVE_RPC_METHODS.has(method),
        true,
        `Expected new RPC method to be allowed: ${method}`
      );
    }
    assert.equal(ALLOWED_NATIVE_RPC_METHODS.has("fs/writeFile"), false);
    assert.equal(ALLOWED_NATIVE_RPC_METHODS.has("command/exec"), false);
  });

  it("buildApiOnlyLaunchArgs returns no overrides for null or native OpenAI/ChatGPT connections", () => {
    assert.deepEqual(buildApiOnlyLaunchArgs(null), {
      apiOnly: false,
      unconfigured: false,
      entryModel: null,
      args: [],
      env: {},
    });

    const openaiCfg = buildApiOnlyLaunchArgs({
      openai: true,
      chatgpt: false,
      models: [{ id: "subwake-custom-0123456789abcdef0123456789abcdef" }],
    });
    assert.equal(openaiCfg.apiOnly, false);
    assert.equal(openaiCfg.unconfigured, false);
    assert.equal(openaiCfg.entryModel, "native");
    assert.deepEqual(openaiCfg.args, []);
    assert.deepEqual(openaiCfg.env, {
      SUBWAKE_API_ONLY: "0",
      SUBWAKE_UNCONFIGURED: "0",
      SUBWAKE_ENTRY_MODEL: "native",
    });

    const chatgptCfg = buildApiOnlyLaunchArgs({
      openai: false,
      chatgpt: true,
      models: [],
    });
    assert.equal(chatgptCfg.apiOnly, false);
    assert.equal(chatgptCfg.entryModel, "native");
    assert.deepEqual(chatgptCfg.args, []);
  });

  it("buildApiOnlyLaunchArgs selects preferred custom model and emits startup-login.js parity flags & env", () => {
    const modelA = "subwake-custom-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const modelB = "subwake-custom-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const byModelPreferences = buildApiOnlyLaunchArgs({
      openai: false,
      chatgpt: false,
      models: [{ id: modelA }, { id: modelB }],
      modelPreferences: ["gpt-5.4", modelB],
      preferenceModels: [
        { id: modelA, source: "api" },
        { id: modelB, source: "api" },
      ],
    });

    assert.equal(byModelPreferences.apiOnly, true);
    assert.equal(byModelPreferences.unconfigured, false);
    assert.equal(byModelPreferences.entryModel, modelB);
    assert.deepEqual(byModelPreferences.args, [
      "-c",
      "model_provider=subwake_local",
      "-c",
      SUBWAKE_LOCAL_PROVIDER_OVERRIDE,
      "-c",
      `model=${JSON.stringify(modelB)}`,
    ]);
    assert.deepEqual(byModelPreferences.env, {
      SUBWAKE_API_ONLY: "1",
      SUBWAKE_UNCONFIGURED: "0",
      SUBWAKE_ENTRY_MODEL: modelB,
    });

    const byPreferenceModels = buildApiOnlyLaunchArgs({
      openai: false,
      chatgpt: false,
      models: [{ id: modelA }, { id: modelB }],
      preferenceModels: [
        { id: "gpt-5.4", source: "openai" },
        { id: modelB, source: "api" },
      ],
    });
    assert.equal(byPreferenceModels.entryModel, modelB);

    const fallbackFirst = buildApiOnlyLaunchArgs({
      openai: false,
      chatgpt: false,
      models: [{ id: modelA }, { id: modelB }],
    });
    assert.equal(fallbackFirst.entryModel, modelA);
  });

  it("buildApiOnlyLaunchArgs sets SUBWAKE_UNCONFIGURED=1 when API-only with 0 custom models", () => {
    const unconfigured = buildApiOnlyLaunchArgs({
      openai: false,
      chatgpt: false,
      models: [],
      preferenceModels: [],
    });

    assert.equal(unconfigured.apiOnly, true);
    assert.equal(unconfigured.unconfigured, true);
    assert.equal(unconfigured.entryModel, UNCONFIGURED_MODEL_ID);
    assert.deepEqual(unconfigured.args, [
      "-c",
      "model_provider=subwake_local",
      "-c",
      SUBWAKE_LOCAL_PROVIDER_OVERRIDE,
      "-c",
      `model=${JSON.stringify(UNCONFIGURED_MODEL_ID)}`,
    ]);
    assert.deepEqual(unconfigured.env, {
      SUBWAKE_API_ONLY: "1",
      SUBWAKE_UNCONFIGURED: "1",
      SUBWAKE_ENTRY_MODEL: UNCONFIGURED_MODEL_ID,
    });
  });

  it("NativeAppServerClient automatically fetches connections before spawn and applies updated auth on restart", async () => {
    const customId = "subwake-custom-11111111111111111111111111111111";
    const spawns = [];

    const client = new NativeAppServerClient({
      defaultTimeoutMs: 5000,
      fetchConnections: async () => ({
        openai: false,
        chatgpt: false,
        models: [{ id: customId }],
        preferenceModels: [{ id: customId, source: "api" }],
      }),
      resolveLaunchSpec: () => ({
        kind: "mock",
        command: "mock-codex",
        args: ["app-server"],
        runtimeDir: "",
        agentDir: "",
        cwd: process.cwd(),
        extraPathDir: null,
      }),
      spawnFn: (command, args, opts) => {
        spawns.push({ command, args, env: opts.env });
        return createMockChild((msg, child) => {
          if (msg.method === "initialize") {
            child.stdout.write(
              JSON.stringify({ id: msg.id, result: { userAgent: "mock/api-only" } }) +
                "\n"
            );
          } else if (msg.method === "model/list") {
            child.stdout.write(
              JSON.stringify({ id: msg.id, result: { data: [] } }) + "\n"
            );
          }
        });
      },
    });

    await client.request("model/list", {});
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0].args, [
      "app-server",
      "-c",
      "model_provider=subwake_local",
      "-c",
      SUBWAKE_LOCAL_PROVIDER_OVERRIDE,
      "-c",
      `model=${JSON.stringify(customId)}`,
    ]);
    assert.equal(spawns[0].env.SUBWAKE_API_ONLY, "1");
    assert.equal(spawns[0].env.SUBWAKE_UNCONFIGURED, "0");
    assert.equal(spawns[0].env.SUBWAKE_ENTRY_MODEL, customId);
    assert.deepEqual(client.getActiveLaunchConfig(), {
      apiOnly: true,
      unconfigured: false,
      entryModel: customId,
    });

    // Simulate ChatGPT sign-in flipping auth to native mode
    client.setLaunchConnections({
      openai: true,
      chatgpt: true,
      models: [{ id: customId }],
    });
    await client.restart();
    assert.equal(spawns.length, 2);
    assert.deepEqual(spawns[1].args, ["app-server"]);
    assert.equal(spawns[1].env.SUBWAKE_API_ONLY, "0");
    assert.equal(spawns[1].env.SUBWAKE_ENTRY_MODEL, "native");
    assert.deepEqual(client.getActiveLaunchConfig(), {
      apiOnly: false,
      unconfigured: false,
      entryModel: "native",
    });

    await client.shutdown();
  });
});

describe("electron/gitWorkspace.cjs — interactive stage, unstage, discard, branches, switch & commit", () => {
  it("blocks hidden and stale stage sets without changing partial staging", async (t) => {
    if (!isGitAvailable()) return t.skip("Git is unavailable");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-git-scope-"));
    const git = (...args) => execFileSync("git", args, { cwd: tmp, encoding: "utf8", windowsHide: true }).trim();
    try {
      git("init", "-q");
      git("config", "user.name", "Local Test");
      git("config", "user.email", "test@example.invalid");
      const sub = path.join(tmp, "nested");
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(tmp, "other"), "outside");
      fs.writeFileSync(path.join(sub, "a"), "staged");
      git("add", "other", "nested/a");
      const { staged } = await getGitStatus(sub);
      assert.equal(staged.length, 1);
      const before = git("write-tree");
      assert.equal((await gitCommit(sub, "blocked", undefined, { expectedStaged: staged })).error, "staged_outside_workspace");
      assert.equal(git("write-tree"), before);
      git("rm", "--cached", "other");
      fs.writeFileSync(path.join(sub, "b"), "second");
      git("add", "nested/b");
      assert.equal((await gitCommit(sub, "stale", undefined, { expectedStaged: staged })).error, "staged_list_changed");
      fs.writeFileSync(path.join(sub, "a"), "unstaged");
      const res = await gitCommit(sub, "reviewed", undefined, { expectedStaged: (await getGitStatus(sub)).staged });
      assert.equal(res.ok, true, res.error);
      assert.equal(git("show", "HEAD:nested/a"), "staged");
      assert.equal(git("diff", "--name-only"), "nested/a");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("commits only reviewed blobs and leaves sibling staging untouched even on a new branch", async (t) => {
    if (!isGitAvailable()) return t.skip("Git is unavailable");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-git-subdir-"));
    const git = (...args) => execFileSync("git", args, { cwd: tmp, encoding: "utf8", windowsHide: true }).trim();
    try {
      git("init", "-q");
      git("config", "user.name", "Local Test");
      git("config", "user.email", "test@example.invalid");
      const sub = path.join(tmp, "nested");
      fs.mkdirSync(sub);
      const put = (name, value) => fs.writeFileSync(path.join(tmp, name), value);
      put("other", "outside");
      put("nested/a", "staged");
      git("add", "other", "nested/a");
      const staged = (await getGitStatus(sub)).staged;
      const preview = await gitCommit(sub, "scope", undefined, { expectedStaged: staged });
      assert.deepEqual(preview.outside, ["other"]);
      put("nested/a", "updated");
      git("add", "nested/a");
      const stale = await gitCommit(sub, "stale", undefined, { expectedStaged: staged, confirmedTree: preview.stagedTree });
      assert.equal(stale.error, "staged_list_changed");
      const commit = async (message) => {
        const expectedStaged = (await getGitStatus(sub)).staged;
        const review = await gitCommit(sub, message, undefined, { expectedStaged });
        assert.deepEqual(review.outside, ["other"]);
        const result = await gitCommit(sub, message, undefined, { expectedStaged, confirmedTree: review.stagedTree });
        assert.equal(result.ok, true, result.error);
        assert.equal(git("diff", "--cached", "--name-only"), "other");
        assert.equal(git("show", ":other"), "outside");
      };
      put("nested/a", "unstaged");
      await commit("scoped initial");
      assert.equal(git("show", "HEAD:nested/a"), "updated");
      assert.equal(git("diff", "--name-only"), "nested/a");
      git("rm", "--cached", "nested/a");
      put("nested/b", "new");
      git("add", "nested/b");
      await commit("scoped deletion and addition");
      assert.equal(git("ls-tree", "-r", "--name-only", "HEAD"), "nested/b");
      assert.equal(fs.readFileSync(path.join(sub, "a"), "utf8"), "unstaged");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("performs full interactive Git workflow in a temporary repository (or mocked fallback)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-git-interactive-"));
    try {
      if (!isGitAvailable()) {
        // Fallback mocked runner verification if git is absent from PATH
        const calls = [];
        const mockExec = (_cmd, args, _opts, cb) => {
          calls.push(args);
          const child = { stdin: new PassThrough() };
          if (args[0] === "branch") {
            cb(null, "*\tmain\torigin/main\n", "");
          } else {
            cb(null, "ok\n", "");
          }
          return child;
        };

        assert.equal((await gitStage(tmp, [], true, undefined, { execFileFn: mockExec })).ok, true);
        assert.equal((await gitUnstage(tmp, ["a.txt"], false, undefined, { execFileFn: mockExec })).ok, true);
        assert.equal((await gitSwitchBranch(tmp, "feat/mock", true, undefined, { execFileFn: mockExec })).ok, true);
        assert.equal((await gitCommit(tmp, "Initial commit", undefined, { execFileFn: mockExec })).ok, true);
        const br = await gitBranches(tmp, undefined, { execFileFn: mockExec });
        assert.equal(br.branches[0].name, "main");
        assert.ok(calls.some((c) => c[0] === "commit" && c[1] === "-F" && c[2] === "-"));
        return;
      }

      const runSync = (args) =>
        execFileSync("git", args, { cwd: tmp, encoding: "utf8", windowsHide: true });

      runSync(["init", "-b", "main"]);
      runSync(["config", "core.autocrlf", "false"]);
      runSync(["config", "user.email", "subwake-test@example.com"]);
      runSync(["config", "user.name", "Subwake Test"]);

      // 1) Unborn HEAD: stage a file and verify gitUnstage falls back cleanly without commits
      const readmePath = path.join(tmp, "README.md");
      fs.writeFileSync(readmePath, "# Hello Subwake\n", "utf8");

      const stage1 = await gitStage(tmp, ["README.md"], false);
      assert.equal(stage1.ok, true);
      let st = await getGitStatus(tmp);
      assert.equal(st.staged.length, 1);
      assert.equal(st.staged[0].path, "README.md");

      const unstageUnborn = await gitUnstage(tmp, ["README.md"], false);
      assert.equal(unstageUnborn.ok, true);
      st = await getGitStatus(tmp);
      assert.equal(st.staged.length, 0);
      assert.equal(st.untracked.length, 1);

      // Unborn HEAD: stage all + unstage all
      assert.equal((await gitStage(tmp, [], true)).ok, true);
      assert.equal((await gitUnstage(tmp, [], true)).ok, true);
      st = await getGitStatus(tmp);
      assert.equal(st.staged.length, 0);
      assert.equal(st.untracked.length, 1);

      // 2) Stage all + commit UTF-8 multi-line message via stdin (`git commit -F -`)
      const stageAll = await gitStage(tmp, [], true);
      assert.equal(stageAll.ok, true);

      await assert.rejects(() => gitCommit(tmp, "   \n  "), /empty/i);
      await assert.rejects(() => gitCommit(tmp, "bad\0msg"), /NUL/);

      const commitMsg = 'feat: 初始化中文提交 "quotes" & $vars\n\nSecond paragraph line.';
      const commitRes = await gitCommit(tmp, commitMsg);
      assert.equal(commitRes.ok, true);
      const actualLog = runSync(["log", "-1", "--pretty=%B"]).replace(/\r\n/g, "\n").trim();
      assert.equal(actualLog, commitMsg);

      // 3) Modify tracked file -> stage -> unstage (born HEAD) -> discard tracked changes
      fs.writeFileSync(readmePath, "# Modified content\n", "utf8");
      assert.equal((await gitStage(tmp, ["README.md"], false)).ok, true);
      st = await getGitStatus(tmp);
      assert.equal(st.staged.length, 1);

      assert.equal((await gitUnstage(tmp, [], true)).ok, true);
      st = await getGitStatus(tmp);
      assert.equal(st.staged.length, 0);
      assert.equal(st.unstaged.length, 1);

      assert.equal((await gitDiscard(tmp, "README.md", false)).ok, true);
      assert.equal(
        fs.readFileSync(readmePath, "utf8").replace(/\r\n/g, "\n"),
        "# Hello Subwake\n"
      );

      // 4) Untracked file discard + security rejections
      const scratchPath = path.join(tmp, "scratch.tmp");
      fs.writeFileSync(scratchPath, "temporary", "utf8");
      assert.equal((await gitDiscard(tmp, "scratch.tmp", true)).ok, true);
      assert.equal(fs.existsSync(scratchPath), false);

      // Reject traversal, leading '-', and .git metadata deletion
      await assert.rejects(() => gitDiscard(tmp, "../outside.txt", true), /escape/);
      await assert.rejects(() => gitDiscard(tmp, "--worktree", false), /start with '-'/);
      await assert.rejects(() => gitDiscard(tmp, ".git/HEAD", true), /\.git/);

      // Reject discarding a directory as untracked file
      const subDir = path.join(tmp, "subdir");
      fs.mkdirSync(subDir);
      await assert.rejects(() => gitDiscard(tmp, "subdir", true), /non-regular|symlink/i);

      // 5) Branches listing, creating, switching, and rejecting unsafe branch names
      const initialBranches = await gitBranches(tmp);
      assert.equal(initialBranches.branches.length, 1);
      assert.equal(initialBranches.branches[0].name, "main");
      assert.equal(initialBranches.branches[0].current, true);

      await assert.rejects(() => gitSwitchBranch(tmp, "--orphan", true), /start with '-'/);
      await assert.rejects(() => gitSwitchBranch(tmp, "bad name", true), /whitespace/i);
      await assert.rejects(() => gitSwitchBranch(tmp, "bad..branch", true), /Invalid Git branch/);

      const createBranch = await gitSwitchBranch(tmp, "feat/git-panel", true);
      assert.equal(createBranch.ok, true);

      const twoBranches = await gitBranches(tmp);
      assert.equal(twoBranches.branches.length, 2);
      const current = twoBranches.branches.find((b) => b.current);
      assert.equal(current?.name, "feat/git-panel");

      const switchBack = await gitSwitchBranch(tmp, "main", false);
      assert.equal(switchBack.ok, true);
      const backBranches = await gitBranches(tmp);
      assert.equal(backBranches.branches.find((b) => b.current)?.name, "main");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("electron/main.cjs & preload.cjs parity + Git + Config IPC contract check", () => {
  it("computes deterministic UUIDv5 Windows Tray GUID for Subwake", () => {
    const mainSource = fs.readFileSync(
      path.join(appRoot, "electron", "main.cjs"),
      "utf8"
    );

    // Independently verify UUIDv5(NAMESPACE_DNS, "subwake.desktop.tray.rainbow")
    const nsBytes = Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex");
    const hash = crypto
      .createHash("sha1")
      .update(nsBytes)
      .update("subwake.desktop.tray.rainbow", "utf8")
      .digest();
    hash[6] = (hash[6] & 0x0f) | 0x50;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    const hex = hash.subarray(0, 16).toString("hex");
    const expectedGuid = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20, 32),
    ].join("-");
    assert.equal(expectedGuid, "ac4a661c-5c75-58e5-9159-572fe2f6c3ed");

    assert.match(mainSource, /subwake\.desktop\.tray\.rainbow/);
    assert.match(mainSource, /WINDOWS_TRAY_GUID/);
    assert.match(mainSource, /new Tray\(iconPath,\s*WINDOWS_TRAY_GUID\)/);
  });

  it("registers all new Git, config.toml, tray tooltip, console logger, and the plan login bridge in main.cjs", () => {
    const mainSource = fs.readFileSync(
      path.join(appRoot, "electron", "main.cjs"),
      "utf8"
    );

    for (const channel of [
      "subwake:set-tray-status",
      "subwake:git-stage",
      "subwake:git-unstage",
      "subwake:git-discard",
      "subwake:git-branches",
      "subwake:git-switch-branch",
      "subwake:git-commit",
      "subwake:read-codex-config",
      "subwake:save-codex-config",
    ]) {
      assert.ok(
        mainSource.includes(`"${channel}"`),
        `Expected main.cjs to handle IPC channel ${channel}`
      );
    }

    assert.match(mainSource, /console-message/);
    assert.match(mainSource, /subwake-ui\.log/);
    assert.match(mainSource, /MAX_UI_LOG_BYTES/);
    assert.doesNotMatch(mainSource, /watchChatgptLogin/);
    assert.match(mainSource, /handleV1ChatgptLoginStart/);
    assert.match(mainSource, /parsed\.origin === "https:\/\/auth\.openai\.com"/);
    assert.match(mainSource, /parsed\.origin === loopback/);
    assert.match(mainSource, /MAX_CODEX_CONFIG_BYTES/);
    assert.match(mainSource, /config\.toml/);
    assert.doesNotMatch(mainSource, /nativeAppServerClient\.start/);
  });

  it("exposes all 9 new frozen bridge methods on window.subwake in preload.cjs", () => {
    const preloadSource = fs.readFileSync(
      path.join(appRoot, "electron", "preload.cjs"),
      "utf8"
    );

    for (const method of [
      "setTrayStatus(",
      "gitStage(",
      "gitUnstage(",
      "gitDiscard(",
      "gitBranches(",
      "gitSwitchBranch(",
      "gitCommit(",
      "readCodexConfig(",
      "saveCodexConfig(",
    ]) {
      assert.ok(
        preloadSource.includes(method),
        `Expected preload.cjs to expose ${method}`
      );
    }
  });
});
