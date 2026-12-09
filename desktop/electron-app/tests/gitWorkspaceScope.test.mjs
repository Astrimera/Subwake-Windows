import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import gitWorkspace from "../electron/gitWorkspace.cjs";
import gitProcess from "../electron/gitProcess.cjs";

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-git-scope-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("workspace Git operations use the installation executable and a constrained environment", async (t) => {
  const cwd = workspace(t);
  const saved = process.env.SUBWAKE_GIT_TEST_MARKER;
  process.env.SUBWAKE_GIT_TEST_MARKER = "test-only";
  t.after(() => {
    if (saved === undefined) delete process.env.SUBWAKE_GIT_TEST_MARKER;
    else process.env.SUBWAKE_GIT_TEST_MARKER = saved;
  });
  const calls = [];
  const options = {
    execFileFn(executable, args, options, cb) {
      calls.push({ executable, env: options.env });
      cb(null, "ok", "");
      return {};
    },
  };
  await gitWorkspace.getGitStatus(cwd, undefined, options);
  await gitWorkspace.getGitDiff(cwd, null, true, undefined, options);
  await gitWorkspace.gitStage(cwd, ["file"], false, undefined, options);
  await gitWorkspace.gitUnstage(cwd, ["file"], false, undefined, options);
  await gitWorkspace.gitDiscard(cwd, "file", false, undefined, options);
  assert.equal(calls.length, 5);
  for (const { executable, env } of calls) {
    assert.equal(executable, gitProcess.gitExecutable());
    assert.ok(path.isAbsolute(executable));
    assert.ok(!executable.startsWith(cwd + path.sep));
    assert.equal(env.SUBWAKE_GIT_TEST_MARKER, undefined);
    assert.equal(env.GIT_LITERAL_PATHSPECS, "1");
    assert.ok(env.PATH.split(path.delimiter).every((entry) => path.isAbsolute(entry) && entry !== cwd));
  }
});

test("nested project status, diff, index and discard all address the displayed files", async (t) => {
  const root = workspace(t);
  const exe = gitProcess.gitExecutable();
  if (!fs.existsSync(exe)) return t.skip("requires a Git installation");
  const cwd = path.join(root, "pkg");
  const outer = path.join(cwd, "entry.txt");
  const inner = path.join(cwd, "pkg", "entry.txt");
  const sibling = path.join(root, "outside.txt");
  const git = (...args) => execFileSync(exe, args, {
    cwd: root, env: gitProcess.gitEnvironment(exe), encoding: "utf8", windowsHide: true,
  });
  fs.mkdirSync(path.dirname(inner), { recursive: true });
  git("init", "-q");
  for (const item of [outer, inner, sibling]) fs.writeFileSync(item, "baseline\n");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", "commit", "-qm", "baseline");
  fs.writeFileSync(outer, "project edit\n");
  fs.writeFileSync(inner, "nested edit\n");
  fs.writeFileSync(sibling, "outside edit\n");
  fs.writeFileSync(path.join(cwd, "new.txt"), "untracked\n");
  // Even a repo configured for root-relative output must match the project's path contract.
  git("config", "status.relativePaths", "false");
  const status = await gitWorkspace.getGitStatus(cwd);
  assert.deepEqual(status.unstaged.map((file) => file.path).sort(), ["entry.txt", "pkg/entry.txt"]);
  assert.deepEqual(status.untracked.map((file) => file.path), ["new.txt"]);
  assert.match((await gitWorkspace.getGitDiff(cwd, "entry.txt")).diff, /\+project edit/);
  assert.doesNotMatch((await gitWorkspace.getGitDiff(cwd)).diff, /outside edit/);
  assert.equal((await gitWorkspace.gitStage(cwd, ["entry.txt"])).ok, true);
  assert.deepEqual(git("diff", "--cached", "--name-only").trim(), "pkg/entry.txt");
  assert.equal((await gitWorkspace.gitUnstage(cwd, ["entry.txt"])).ok, true);
  assert.equal((await gitWorkspace.gitDiscard(cwd, "entry.txt")).ok, true);
  assert.equal(fs.readFileSync(outer, "utf8").trim(), "baseline");
  assert.equal(fs.readFileSync(inner, "utf8").trim(), "nested edit");
  assert.equal((await gitWorkspace.gitDiscard(cwd, "entry.txt", true)).ok, false);
  assert.ok(fs.existsSync(outer));
  assert.equal((await gitWorkspace.gitStage(cwd, [], true)).ok, true);
  assert.deepEqual(git("diff", "--cached", "--name-only").trim().split(/\r?\n/),
    ["pkg/new.txt", "pkg/pkg/entry.txt"]);
  git("add", "--", "outside.txt");
  assert.equal((await gitWorkspace.gitUnstage(cwd, [], true)).ok, true);
  assert.equal(git("diff", "--cached", "--name-only").trim(), "outside.txt");
});
