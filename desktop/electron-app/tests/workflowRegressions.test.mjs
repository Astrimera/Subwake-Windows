import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { AutomationsManager } from "../electron/automationsManager.cjs";
import { policyPermissions } from "../electron/permissions.mjs";
import { AccountsManager } from "../electron/accountsManager.cjs";

test("an approval preference does not expand OS access", () => {
  assert.deepEqual(policyPermissions("workspace-write", "never"), { write: "allow", shell: "deny", mcp: "deny" });
  assert.deepEqual(policyPermissions("read-only", "never"), { write: "deny", shell: "deny", mcp: "deny" });
  assert.deepEqual(policyPermissions("danger-full-access", "on-request"), { write: "ask", shell: "ask", mcp: "ask" });
  assert.deepEqual(policyPermissions("danger-full-access", "never"), { write: "allow", shell: "allow", mcp: "allow" });
});

async function waitForStatus(manager, status) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const [item] = await manager.list();
    if (item?.lastStatus === status) return item;
    await delay(20);
  }
  assert.fail(`Automation did not reach ${status}`);
}

test("scheduled v1 tasks persist failures and reconcile a lost run acknowledgment", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "subwake-v1-schedule-")));
  const storagePath = path.join(root, "tasks.json");
  let now = Date.now();
  let online = false;
  let finished = false;
  const submissions = [];
  const v1Request = async (method, route, body) => {
    if (route === "/capabilities") return { features: ["global_permissions"] };
    if (route === "/projects") return { projects: [{ root, id: "project" }] };
    if (route === "/chats") {
      assert.deepEqual(body.settings.permissions, { write: "deny", shell: "deny", mcp: "deny" });
      assert.deepEqual(body.settings.permission_ceiling, body.settings.permissions);
      assert.equal(body.project_id, "project");
      assert.equal(body.mode, "quick");
      return { id: "chat" };
    }
    if (method === "POST" && route === "/chats/chat/runs") {
      submissions.push(body);
      if (submissions.length === 1) throw new Error("Lost response after acceptance");
      return { id: "run" };
    }
    if (route === "/runs/run") return { id: "run", state: finished ? "succeeded" : "running" };
    if (route === "/chats/chat/messages?limit=50") {
      return { messages: [{ run_id: "run", item: { type: "assistant", text: "Finished" } }] };
    }
    throw new Error(`Unexpected operation: ${method} ${route}`);
  };
  const options = {
    storagePath, v1Request, nowFn: () => now, tickIntervalMs: 60000,
    ensureBackend: async () => ({ ok: online, error: "Offline" }),
  };
  const first = new AutomationsManager(options);
  const restarted = new AutomationsManager(options);
  t.after(async () => {
    first.stop();
    restarted.stop();
    await rm(root, { recursive: true, force: true });
  });
  const saved = await first.save({
    cwd: root, name: "Local workflow", prompt: "Review the project", sandbox: "read-only",
    approvalPolicy: "never", enabled: true, schedule: { type: "interval", minutes: 1 },
  });
  now = saved.nextRunAt;
  await first.tick();
  const failure = await waitForStatus(first, "failed");
  assert.equal(failure.runs[0].error, "Offline");
  assert.ok(failure.nextRunAt > now);

  online = true;
  now = failure.nextRunAt;
  await first.tick();
  await waitForStatus(first, "running");
  const deadline = Date.now() + 6000;
  while (true) {
    const stored = JSON.parse(await readFile(storagePath, "utf8"));
    if (stored[0].runs[0].turnId === "run") break;
    if (Date.now() > deadline) assert.fail("Acknowledgment never reached disk before restart");
    await delay(15);
  }
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[1], submissions[0]);
  first.stop();
  finished = true;
  restarted.start();
  const result = await waitForStatus(restarted, "completed");
  assert.equal(result.runs[0].summary, "Finished");
  assert.equal(result.runs[0].threadId, "chat");
  assert.equal(submissions.length, 2);
});

test("old subscription backups are retired without reading or decrypting legacy credentials", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "subwake-vault-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storagePath = path.join(root, "accounts.json");
  const authFilePath = path.join(root, "unused.json");
  const legacy = JSON.stringify({ version: 1, autoManage: true, accounts: [{
    id: "old", kind: "chatgpt", provider: "chatgpt", label: "Example",
    encryptedAuthBlob: "plain:" + Buffer.from("fixture-only").toString("base64"),
  }] });
  await writeFile(storagePath, legacy);
  const upgraded = new AccountsManager({
    storagePath, authFilePath, safeStorage: {
      isEncryptionAvailable: () => true,
      decryptString: () => assert.fail("must never decrypt old credentials"),
      encryptString: () => assert.fail("must never reissue old credentials")
    }
  });
  const state = await upgraded.init();
  assert.equal(state.accounts[0].label, "Example");
  assert.equal(state.accounts[0].status, "needs_auth");
  assert.equal(state.autoManage, false);
  const disk = JSON.parse(await readFile(storagePath, "utf8"));
  assert.equal(disk.version, 2);
  assert.equal(disk.accounts[0].encryptedAuthBlob, undefined);
});
