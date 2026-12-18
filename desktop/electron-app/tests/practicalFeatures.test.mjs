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

async function waitForUpdate(check, description) {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= end) assert.fail("Timed out waiting for " + description);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const gitWorkspace = require(path.join(appRoot, "electron", "gitWorkspace.cjs"));
const automationsMod = require(
  path.join(appRoot, "electron", "automationsManager.cjs")
);

const {
  MAX_DIFF_BYTES,
  MAX_UNTRACKED_BYTES,
  unquoteGitPath,
  parseGitStatusPorcelain,
  validateGitRelativePath,
  getGitStatus,
  getGitDiff,
} = gitWorkspace;

const {
  MAX_RUNS_HISTORY,
  computeNextRunAt,
  AutomationsManager,
} = automationsMod;

describe("electron/gitWorkspace.cjs — parseGitStatusPorcelain", () => {
  it("parses branch, upstream, ahead/behind, staged, unstaged, untracked, and deduplicated totalCount", () => {
    const sample = [
      "## main...origin/main [ahead 2, behind 1]",
      "M  src/index.ts",
      " M src/App.tsx",
      "MM src/shared.ts",
      "A  src/new-feature.ts",
      "D  src/obsolete.ts",
      "?? notes/todo.md",
      "?? src/untracked.ts",
      "!! dist/bundle.js",
    ].join("\n");

    const parsed = parseGitStatusPorcelain(sample);
    assert.equal(parsed.branch, "main");
    assert.equal(parsed.upstream, "origin/main");
    assert.equal(parsed.ahead, 2);
    assert.equal(parsed.behind, 1);

    assert.deepEqual(
      parsed.staged.map((f) => [f.path, f.status, f.staged, f.unstaged]),
      [
        ["src/index.ts", "M", true, false],
        ["src/shared.ts", "M", true, true],
        ["src/new-feature.ts", "A", true, false],
        ["src/obsolete.ts", "D", true, false],
      ]
    );

    assert.deepEqual(
      parsed.unstaged.map((f) => [f.path, f.status, f.staged, f.unstaged]),
      [
        ["src/App.tsx", "M", false, true],
        ["src/shared.ts", "M", true, true],
      ]
    );

    assert.deepEqual(
      parsed.untracked.map((f) => [f.path, f.status, f.untracked]),
      [
        ["notes/todo.md", "??", true],
        ["src/untracked.ts", "??", true],
      ]
    );

    // src/shared.ts is in both staged and unstaged, so 7 unique files total (ignored !! skipped)
    assert.equal(parsed.totalCount, 7);
  });

  it("parses unborn branch (`No commits yet on ...`) and detached HEAD headers", () => {
    const unborn = parseGitStatusPorcelain("## No commits yet on develop\n?? README.md\n");
    assert.equal(unborn.branch, "develop");
    assert.equal(unborn.upstream, null);
    assert.equal(unborn.ahead, 0);
    assert.equal(unborn.behind, 0);
    assert.equal(unborn.untracked.length, 1);
    assert.equal(unborn.totalCount, 1);

    const detached = parseGitStatusPorcelain("## HEAD (no branch)\n M file.txt\n");
    assert.equal(detached.branch, "HEAD");
    assert.equal(detached.upstream, null);
    assert.equal(detached.ahead, 0);
    assert.equal(detached.behind, 0);
    assert.equal(detached.unstaged.length, 1);

    const aheadOnly = parseGitStatusPorcelain("## feat/ui...origin/feat/ui [ahead 5]\n");
    assert.equal(aheadOnly.branch, "feat/ui");
    assert.equal(aheadOnly.upstream, "origin/feat/ui");
    assert.equal(aheadOnly.ahead, 5);
    assert.equal(aheadOnly.behind, 0);
  });

  it("parses renamed files, quoted paths, UTF-8 octal escapes, and conflicts", () => {
    const sample = [
      "## main",
      "R  old/path.ts -> new/path.ts",
      'RM "dir with spaces/old \\"a\\".txt" -> "dir with spaces/new \\"b\\".txt"',
      '?? "\\344\\270\\255\\346\\226\\207.md"',
      "UU conflicted.ts",
    ].join("\r\n");

    const parsed = parseGitStatusPorcelain(sample);
    assert.equal(parsed.staged.length, 2);
    assert.deepEqual(parsed.staged[0], {
      path: "new/path.ts",
      originalPath: "old/path.ts",
      status: "R",
      staged: true,
      unstaged: false,
      untracked: false,
    });
    assert.deepEqual(parsed.staged[1], {
      path: 'dir with spaces/new "b".txt',
      originalPath: 'dir with spaces/old "a".txt',
      status: "R",
      staged: true,
      unstaged: true,
      untracked: false,
    });

    assert.equal(parsed.untracked.length, 1);
    assert.equal(parsed.untracked[0].path, "中文.md");

    const conflict = parsed.unstaged.find((f) => f.path === "conflicted.ts");
    assert.ok(conflict);
    assert.equal(conflict.status, "U");
    assert.equal(parsed.totalCount, 4);
  });

  it("unquotes git paths accurately", () => {
    assert.equal(unquoteGitPath("plain/path.js"), "plain/path.js");
    assert.equal(unquoteGitPath('"with spaces/a.ts"'), "with spaces/a.ts");
    assert.equal(
      unquoteGitPath('"\\344\\270\\255\\346\\226\\207/\\346\\226\\207\\344\\273\\266.txt"'),
      "中文/文件.txt"
    );
  });
});

describe("electron/gitWorkspace.cjs — path safety, status & diff", () => {
  it("rejects NUL bytes, leading hyphens, traversal `..`, and absolute paths", () => {
    const base = os.tmpdir();
    assert.throws(() => validateGitRelativePath("foo\0bar.txt", base), /NUL/);
    assert.throws(() => validateGitRelativePath("--exec=evil", base), /start with '-'/);
    assert.throws(() => validateGitRelativePath("../secret.txt", base), /escape/);
    assert.throws(() => validateGitRelativePath("a/../../secret.txt", base), /escape/);
    assert.throws(() => validateGitRelativePath(path.resolve(base, "file.txt"), base), /relative/);
    assert.equal(validateGitRelativePath("src/nested/file.ts", base), "src/nested/file.ts");
  });

  it("returns isRepo: false when git reports not a git repository or git is missing", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-git-nonrepo-"));
    try {
      const notRepoMock = (_cmd, _args, _opts, cb) => {
        const err = new Error("Command failed");
        err.code = 128;
        cb(err, "", "fatal: not a git repository (or any of the parent directories): .git\n");
      };
      const res1 = await getGitStatus(tmp, undefined, { execFileFn: notRepoMock });
      assert.equal(res1.isRepo, false);
      assert.equal(res1.branch, null);
      assert.equal(res1.totalCount, 0);
      assert.deepEqual(res1.staged, []);

      const missingGitMock = (_cmd, _args, _opts, cb) => {
        const err = new Error("spawn git ENOENT");
        err.code = "ENOENT";
        cb(err, "", "");
      };
      const res2 = await getGitStatus(tmp, undefined, { execFileFn: missingGitMock });
      assert.equal(res2.isRepo, false);
      assert.equal(res2.totalCount, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("formats untracked text, binary, and oversized files safely and truncates huge git diffs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-git-diff-"));
    try {
      fs.writeFileSync(path.join(tmp, "hello.txt"), "line one\nline two\n", "utf8");
      fs.writeFileSync(path.join(tmp, "image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      fs.writeFileSync(
        path.join(tmp, "large.txt"),
        "a".repeat(MAX_UNTRACKED_BYTES + 2048),
        "utf8"
      );

      // Mock git returning empty diff & empty ls-files (untracked)
      const untrackedMock = (_cmd, args, _opts, cb) => {
        if (args.includes("rev-parse")) {
          cb(null, tmp + "\n", "");
          return;
        }
        cb(null, "", "");
      };

      const textDiff = await getGitDiff(tmp, "hello.txt", false, undefined, {
        execFileFn: untrackedMock,
      });
      assert.equal(textDiff.isUntracked, true);
      assert.equal(textDiff.truncated, false);
      assert.equal(
        textDiff.diff,
        "--- /dev/null\n+++ b/hello.txt\n@@ -0,0 +1,2 @@\n+line one\n+line two\n"
      );

      const binDiff = await getGitDiff(tmp, "image.bin", false, undefined, {
        execFileFn: untrackedMock,
      });
      assert.equal(binDiff.isUntracked, true);
      assert.match(binDiff.diff, /Binary file/);

      const largeUntracked = await getGitDiff(tmp, "large.txt", false, undefined, {
        execFileFn: untrackedMock,
      });
      assert.equal(largeUntracked.isUntracked, true);
      assert.equal(largeUntracked.truncated, true);

      // Mock giant tracked git diff exceeding 256 KiB
      const hugeLine = "+".repeat(120) + "\n";
      const hugeDiffPayload = hugeLine.repeat(Math.ceil((MAX_DIFF_BYTES + 4096) / hugeLine.length));
      const trackedMock = (_cmd, args, _opts, cb) => {
        assert.ok(args.includes("--no-ext-diff"));
        assert.ok(args.includes("--cached"));
        cb(null, hugeDiffPayload, "");
      };

      const trackedRes = await getGitDiff(tmp, "hello.txt", true, undefined, {
        execFileFn: trackedMock,
      });
      assert.equal(trackedRes.truncated, true);
      assert.ok(Buffer.byteLength(trackedRes.diff, "utf8") <= MAX_DIFF_BYTES);

      // Verify getGitDiff rejects unsafe file paths before executing git
      let gitInvoked = false;
      const failIfCalled = () => {
        gitInvoked = true;
        throw new Error("git should not be called");
      };
      await assert.rejects(
        () => getGitDiff(tmp, "../escape.txt", false, undefined, { execFileFn: failIfCalled }),
        /escape/
      );
      await assert.rejects(
        () => getGitDiff(tmp, "--cached", false, undefined, { execFileFn: failIfCalled }),
        /start with '-'/
      );
      await assert.rejects(
        () => getGitDiff(tmp, "bad\0name", false, undefined, { execFileFn: failIfCalled }),
        /NUL/
      );
      assert.equal(gitInvoked, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("electron/automationsManager.cjs — computeNextRunAt", () => {
  it("computes interval and hourly schedules with strict clamping", () => {
    const base = new Date(2026, 4, 15, 10, 0, 0, 0).getTime();

    assert.equal(
      computeNextRunAt({ type: "interval", minutes: 15 }, base),
      base + 15 * 60 * 1000
    );
    assert.equal(
      computeNextRunAt({ type: "interval", minutes: 0 }, base),
      base + 1 * 60 * 1000
    );
    assert.equal(
      computeNextRunAt({ type: "interval", minutes: 9999 }, base),
      base + 1440 * 60 * 1000
    );

    assert.equal(
      computeNextRunAt({ type: "hourly", intervalHours: 6 }, base),
      base + 6 * 60 * 60 * 1000
    );
    assert.equal(
      computeNextRunAt({ type: "hourly", intervalHours: -3 }, base),
      base + 1 * 60 * 60 * 1000
    );
    assert.equal(
      computeNextRunAt({ type: "hourly", intervalHours: 500 }, base),
      base + 168 * 60 * 60 * 1000
    );
  });

  it("computes daily schedules before, at, and after target HH:MM", () => {
    const before = new Date(2026, 9, 14, 8, 30, 0, 0).getTime(); // Wed 08:30
    const nextBefore = new Date(computeNextRunAt({ type: "daily", time: "09:00" }, before));
    assert.equal(nextBefore.getFullYear(), 2026);
    assert.equal(nextBefore.getMonth(), 9);
    assert.equal(nextBefore.getDate(), 14);
    assert.equal(nextBefore.getHours(), 9);
    assert.equal(nextBefore.getMinutes(), 0);

    const exact = new Date(2026, 9, 14, 9, 0, 0, 0).getTime();
    const nextExact = new Date(computeNextRunAt({ type: "daily", time: "09:00" }, exact));
    assert.equal(nextExact.getDate(), 15);
    assert.equal(nextExact.getHours(), 9);

    const after = new Date(2026, 9, 14, 17, 45, 0, 0).getTime();
    const nextAfter = new Date(computeNextRunAt({ type: "daily", time: "09:00" }, after));
    assert.equal(nextAfter.getDate(), 15);
    assert.equal(nextAfter.getHours(), 9);
  });

  it("computes weekdays schedules with weekend wrap-around to Monday", () => {
    // 2026-10-16 is Friday
    const friMorning = new Date(2026, 9, 16, 8, 15, 0, 0).getTime();
    const nextFri = new Date(computeNextRunAt({ type: "weekdays", time: "09:30" }, friMorning));
    assert.equal(nextFri.getDay(), 5); // Friday
    assert.equal(nextFri.getDate(), 16);
    assert.equal(nextFri.getHours(), 9);
    assert.equal(nextFri.getMinutes(), 30);

    const friEvening = new Date(2026, 9, 16, 18, 0, 0, 0).getTime();
    const nextMon = new Date(computeNextRunAt({ type: "weekdays", time: "09:30" }, friEvening));
    assert.equal(nextMon.getDay(), 1); // Monday
    assert.equal(nextMon.getDate(), 19);
    assert.equal(nextMon.getHours(), 9);
    assert.equal(nextMon.getMinutes(), 30);

    // 2026-10-17 is Saturday
    const satNoon = new Date(2026, 9, 17, 12, 0, 0, 0).getTime();
    const nextFromSat = new Date(computeNextRunAt({ type: "weekdays", time: "08:00" }, satNoon));
    assert.equal(nextFromSat.getDay(), 1);
    assert.equal(nextFromSat.getDate(), 19);
  });

  it("computes weekly schedules including same-day wrap-around to next week", () => {
    // 2026-10-14 is Wednesday
    const wedAfter = new Date(2026, 9, 14, 15, 0, 0, 0).getTime();

    // Only WE selected after 10:00 -> next Wednesday (Oct 21)
    const nextWed = new Date(
      computeNextRunAt({ type: "weekly", days: ["WE"], time: "10:00" }, wedAfter)
    );
    assert.equal(nextWed.getDay(), 3);
    assert.equal(nextWed.getDate(), 21);
    assert.equal(nextWed.getHours(), 10);

    // MO + FR selected on Wednesday -> Friday Oct 16
    const nextFri = new Date(
      computeNextRunAt({ type: "weekly", days: ["MO", "FR"], time: "07:15" }, wedAfter)
    );
    assert.equal(nextFri.getDay(), 5);
    assert.equal(nextFri.getDate(), 16);
    assert.equal(nextFri.getHours(), 7);
    assert.equal(nextFri.getMinutes(), 15);

    // SU selected on Wednesday -> Sunday Oct 18
    const nextSun = new Date(
      computeNextRunAt({ type: "weekly", days: ["SU"], time: "20:00" }, wedAfter)
    );
    assert.equal(nextSun.getDay(), 0);
    assert.equal(nextSun.getDate(), 18);
    assert.equal(nextSun.getHours(), 20);
  });
});

describe("electron/automationsManager.cjs — AutomationsManager persistence & execution", () => {
  function createMockNativeClient() {
    const listeners = new Set();
    const calls = [];
    let threadSeq = 0;
    let turnSeq = 0;
    let failOnMethod = null;

    return {
      calls,
      setFailOnMethod(method) {
        failOnMethod = method;
      },
      async request(method, params) {
        calls.push({ method, params });
        if (failOnMethod === method) {
          throw new Error(`Mock failure on ${method}`);
        }
        if (method === "thread/start") {
          threadSeq += 1;
          return { thread: { id: `thr-auto-${threadSeq}` } };
        }
        if (method === "turn/start") {
          turnSeq += 1;
          return { turn: { id: `turn-auto-${turnSeq}` } };
        }
        return {};
      },
      onEvent(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      emit(event) {
        for (const fn of Array.from(listeners)) {
          fn(event);
        }
      },
      listenerCount() {
        return listeners.size;
      },
    };
  }

  it("persists automations atomically, preserves runs history up to 20, and recovers across reloads", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-auto-persist-"));
    const storagePath = path.join(tmp, "automations.json");
    const mockClient = createMockNativeClient();
    const updates = [];
    let fakeNow = new Date(2026, 9, 14, 10, 0, 0, 0).getTime();

    try {
      const mgr1 = new AutomationsManager({
        storagePath,
        nativeClient: mockClient,
        onUpdate: (items) => updates.push(items),
        nowFn: () => fakeNow,
      });

      const saved = await mgr1.save({
        name: "Nightly Audit",
        cwd: tmp,
        prompt: "Check git status and summarize issues.",
        enabled: true,
        schedule: { type: "interval", minutes: 30 },
        sandbox: "read-only",
        approvalPolicy: "never",
        model: "gpt-5.4",
        effort: "medium",
      });

      assert.ok(saved.id.startsWith("auto-"));
      assert.equal(saved.enabled, true);
      assert.equal(saved.nextRunAt, fakeNow + 30 * 60 * 1000);
      assert.equal(saved.lastStatus, "idle");
      assert.equal(updates.length, 1);

      // Seed 25 runs directly on disk to verify capping to last 20 on reload + save
      const rawDisk = JSON.parse(fs.readFileSync(storagePath, "utf8"));
      rawDisk[0].runs = Array.from({ length: 25 }, (_, idx) => ({
        id: `run-${idx}`,
        startedAt: fakeNow - idx * 1000,
        finishedAt: fakeNow - idx * 1000 + 500,
        status: "completed",
        threadId: `thr-${idx}`,
        turnId: `turn-${idx}`,
        summary: `Run #${idx}`,
        error: null,
      }));
      fs.writeFileSync(storagePath, JSON.stringify(rawDisk, null, 2), "utf8");

      const mgr2 = new AutomationsManager({
        storagePath,
        nativeClient: mockClient,
        nowFn: () => fakeNow,
      });

      const reloaded = await mgr2.list();
      assert.equal(reloaded.length, 1);
      assert.equal(reloaded[0].runs.length, MAX_RUNS_HISTORY);

      fakeNow += 10 * 60 * 1000;
      const renamed = await mgr2.save({ ...saved, name: "Renamed", schedule: undefined });
      assert.equal(renamed.nextRunAt, saved.nextRunAt);
      const rescheduled = await mgr2.save({ ...renamed, schedule: { type: "interval", minutes: 45 } });
      assert.equal(rescheduled.nextRunAt, fakeNow + 45 * 60 * 1000);

      // Saving an update preserves runs history and disables nextRunAt when disabled
      const edited = await mgr2.save({
        id: saved.id,
        name: "Nightly Audit v2",
        cwd: tmp,
        prompt: "Updated prompt",
        enabled: false,
        schedule: { type: "daily", time: "22:00" },
      });
      assert.equal(edited.name, "Nightly Audit v2");
      assert.equal(edited.nextRunAt, null);
      assert.equal(edited.runs.length, MAX_RUNS_HISTORY);

      const delRes = await mgr2.remove(saved.id);
      assert.deepEqual(delRes, { ok: true });
      assert.deepEqual(await mgr2.list(), []);
      assert.deepEqual(await mgr2.remove("nonexistent"), { ok: false });
      await assert.rejects(mgr2.setEnabled(saved.id, true), /Invalid automation/);
      assert.deepEqual(await mgr2.list(), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("executes runNow via thread/start & turn/start, tracks turn/completed, notifies, and handles failures", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-auto-run-"));
    const storagePath = path.join(tmp, "automations.json");
    const mockClient = createMockNativeClient();
    const notifications = [];
    const updates = [];
    let fakeNow = new Date(2026, 9, 14, 10, 0, 0, 0).getTime();

    try {
      const mgr = new AutomationsManager({
        storagePath,
        nativeClient: mockClient,
        onUpdate: (items) => updates.push(items),
        onNotify: (payload) => notifications.push(payload),
        nowFn: () => fakeNow,
        tickIntervalMs: 60_000,
      });

      mgr.start();

      const item = await mgr.save({
        name: "Dependency Check",
        cwd: tmp,
        prompt: "Inspect outdated packages.",
        enabled: true,
        schedule: { type: "hourly", intervalHours: 2 },
        sandbox: "read-only",
        approvalPolicy: "never",
        model: "gpt-5.4",
        effort: "high",
      });

      const runRes = await mgr.runNow(item.id);
      assert.equal(runRes.ok, true);
      assert.equal(runRes.run.status, "running");
      assert.equal(runRes.run.threadId, "thr-auto-1");
      assert.equal(runRes.run.turnId, "turn-auto-1");

      // Verify exact thread/start and turn/start payloads
      assert.deepEqual(mockClient.calls[0], {
        method: "thread/start",
        params: {
          cwd: tmp,
          threadSource: "automation",
          sandbox: "read-only",
          approvalPolicy: "never",
          model: "gpt-5.4",
        },
      });
      assert.deepEqual(mockClient.calls[1], {
        method: "turn/start",
        params: {
          threadId: "thr-auto-1",
          input: [{ type: "text", text: "Inspect outdated packages." }],
          effort: "high",
        },
      });

      // Prevent duplicate concurrent run while running
      const dupRes = await mgr.runNow(item.id);
      assert.equal(dupRes.ok, false);
      assert.match(dupRes.error, /already running/i);

      assert.deepEqual(await mgr.remove(item.id), { ok: false });
      const paused = await mgr.setEnabled(item.id, false);
      assert.equal(paused.lastStatus, "running");
      assert.equal(paused.nextRunAt, null);
      const resumed = await mgr.setEnabled(item.id, true);
      assert.ok(resumed.nextRunAt > fakeNow);
      assert.equal(resumed.runs[0].turnId, "turn-auto-1");
      // Stream agent text and complete turn
      fakeNow += 5000;
      mockClient.emit({
        kind: "notification",
        method: "item/agentMessage/delta",
        params: { threadId: "thr-auto-1", turnId: "turn-auto-1", delta: "All packages are up to date." },
      });
      mockClient.emit({
        kind: "notification",
        method: "turn/completed",
        params: {
          threadId: "thr-auto-1",
          turn: { id: "turn-auto-1", status: "completed", items: [] },
        },
      });

      await waitForUpdate(() => notifications.length === 1, "completion notification");

      const afterComplete = (await mgr.list())[0];
      assert.equal(afterComplete.lastStatus, "completed");
      assert.equal(afterComplete.lastError, null);
      assert.equal(afterComplete.runs[0].status, "completed");
      assert.equal(afterComplete.runs[0].summary, "All packages are up to date.");
      assert.equal(afterComplete.runs[0].finishedAt, fakeNow);
      assert.equal(mockClient.listenerCount(), 0);

      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].threadId, "thr-auto-1");
      assert.equal(notifications[0].page, "codex");
      assert.match(notifications[0].title, /Dependency Check/);
      assert.match(notifications[0].body, /All packages are up to date/);

      // Test scheduled tick firing when nextRunAt <= now
      fakeNow = afterComplete.nextRunAt + 1000;
      await mgr.tick();
      await waitForUpdate(() => updates.at(-1)?.[0]?.runs?.[0]?.turnId === "turn-auto-2", "scheduled turn");

      const duringTick = (await mgr.list())[0];
      assert.equal(duringTick.lastStatus, "running");
      assert.ok(duringTick.nextRunAt > fakeNow);

      // Fail this turn
      mockClient.emit({
        kind: "notification",
        method: "turn/completed",
        params: {
          threadId: "thr-auto-2",
          turn: {
            id: "turn-auto-2",
            status: "failed",
            error: { message: "Rate limit exceeded" },
          },
        },
      });
      await waitForUpdate(() => notifications.length === 2, "failure notification");

      const afterFail = (await mgr.list())[0];
      assert.equal(afterFail.lastStatus, "failed");
      assert.equal(afterFail.lastError, "Rate limit exceeded");
      assert.equal(afterFail.runs[0].status, "failed");
      assert.equal(notifications.length, 2);
      assert.equal(notifications[1].urgent, true);

      mgr.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles RPC launch errors, safety timeouts, and stale running-state recovery on reload", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-auto-edge-"));
    const storagePath = path.join(tmp, "automations.json");
    const mockClient = createMockNativeClient();
    const notifications = [];

    try {
      const mgr = new AutomationsManager({
        storagePath,
        nativeClient: mockClient,
        onNotify: (payload) => notifications.push(payload),
        runTimeoutMs: 35,
      });

      const item = await mgr.save({
        name: "Timeout & Error Test",
        cwd: tmp,
        prompt: "Run checks",
        enabled: true,
        schedule: { type: "interval", minutes: 10 },
      });

      // 1) RPC error on thread/start
      mockClient.setFailOnMethod("thread/start");
      const errRes = await mgr.runNow(item.id);
      assert.equal(errRes.ok, false);
      assert.match(errRes.error, /Mock failure on thread\/start/);
      assert.equal((await mgr.list())[0].lastStatus, "failed");
      assert.equal(notifications.length, 1);
      assert.equal(notifications[0].urgent, true);

      // 2) Safety timeout when turn/completed never arrives
      mockClient.setFailOnMethod(null);
      const startRes = await mgr.runNow(item.id);
      assert.equal(startRes.ok, true);
      // The timeout marks the run failed before its asynchronous disk write
      // and notification complete. Wait for the observable completion.
      await waitForUpdate(() => notifications.length === 2, "timeout notification");

      const afterTimeout = (await mgr.list())[0];
      assert.equal(afterTimeout.lastStatus, "failed");
      assert.match(afterTimeout.lastError, /timed out/i);
      assert.equal(mockClient.listenerCount(), 0);
      assert.equal(notifications.length, 2);

      // 3) Simulate crash leaving stale "running" item on disk, verify recovery on new manager instance
      const diskItems = JSON.parse(fs.readFileSync(storagePath, "utf8"));
      diskItems[0].lastStatus = "running";
      diskItems[0].lastError = null;
      diskItems[0].runs.unshift({
        id: "run-stale",
        startedAt: Date.now() - 10_000,
        finishedAt: null,
        status: "running",
        threadId: "thr-stale",
        turnId: "turn-stale",
        summary: null,
        error: null,
      });
      fs.writeFileSync(storagePath, JSON.stringify(diskItems, null, 2), "utf8");

      const recoveredMgr = new AutomationsManager({
        storagePath,
        nativeClient: mockClient,
      });
      const recovered = (await recoveredMgr.list())[0];
      assert.equal(recovered.lastStatus, "failed");
      assert.match(recovered.lastError, /restart/i);
      assert.equal(recovered.runs[0].status, "failed");
      assert.ok(typeof recovered.runs[0].finishedAt === "number");

      mgr.stop();
      recoveredMgr.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("electron/main.cjs & preload.cjs practical power-user IPC contract check", () => {
  it("registers all new IPC channels, desktop notifications, context menu, open-in-app, save-markdown, and Automations menu", () => {
    const mainSource = fs.readFileSync(
      path.join(appRoot, "electron", "main.cjs"),
      "utf8"
    );

    for (const channel of [
      "subwake:get-desktop-preferences",
      "subwake:set-desktop-preferences",
      "subwake:notify",
      "subwake:notification-click",
      "subwake:git-status",
      "subwake:git-diff",
      "subwake:open-in-app",
      "subwake:save-markdown",
      "subwake:automations-list",
      "subwake:automations-save",
      "subwake:automations-delete",
      "subwake:automations-run",
      "subwake:automations-updated",
    ]) {
      assert.ok(
        mainSource.includes(`"${channel}"`),
        `Expected main.cjs to reference IPC channel ${channel}`
      );
    }

    assert.ok(mainSource.includes('"open-automations"'));
    assert.match(mainSource, /context-menu/);
    assert.match(mainSource, /flashFrame\(true\)/);
    assert.match(mainSource, /flashFrame\(false\)/);
    assert.match(mainSource, /new Notification\(/);
    assert.match(mainSource, /wt\.exe/);
    assert.match(mainSource, /powershell\.exe/);
    assert.match(mainSource, /Code\.exe/);
    assert.match(mainSource, /Cursor\.exe/);
    assert.match(mainSource, /showSaveDialog/);
  });

  it("exposes all practical feature bridge methods in preload.cjs", () => {
    const preloadSource = fs.readFileSync(
      path.join(appRoot, "electron", "preload.cjs"),
      "utf8"
    );

    for (const method of [
      "getDesktopPreferences(",
      "setDesktopPreferences(",
      "sendNotification(",
      "onNotificationClick(",
      "gitStatus(",
      "gitDiff(",
      "openInApp(",
      "saveMarkdownFile(",
      "listAutomations(",
      "saveAutomation(",
      "deleteAutomation(",
      "runAutomationNow(",
      "onAutomationsUpdated(",
    ]) {
      assert.ok(
        preloadSource.includes(method),
        `Expected preload.cjs to expose ${method}`
      );
    }
  });

  it("uses execFile (never exec/execSync) inside gitWorkspace.cjs", () => {
    const gitSource = fs.readFileSync(
      path.join(appRoot, "electron", "gitWorkspace.cjs"),
      "utf8"
    );
    assert.match(gitSource, /execFile/);
    assert.doesNotMatch(gitSource, /\bexecSync\s*\(/);
    assert.doesNotMatch(gitSource, /[^A-Za-z0-9_.]exec\s*\(/);
  });
});
