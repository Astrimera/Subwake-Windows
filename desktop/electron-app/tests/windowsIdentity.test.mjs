import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { APP_ID, configureInstalledWindow } from "../electron/windowsAppIdentity.cjs";

test("development and portable windows do not require shell folders", async () => {
  let lookups = 0;
  await configureInstalledWindow({}, {
    execPath: path.join(os.tmpdir(), "electron.exe"),
    app: { getPath() { lookups++; throw new Error("unavailable"); } },
  });
  assert.equal(lookups, 0);
});

test("a missing Windows profile folder cannot prevent startup or updating other shortcuts", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "subwake-window-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const launcher = path.join(root, "Subwake.exe");
  const link = path.join(root, "Subwake.lnk");
  await fs.writeFile(launcher, "");
  await fs.writeFile(link, "");
  const calls = [];
  const taskbar = [];
  const app = {
    getPath(key) {
      if (key === "desktop") return root;
      throw new Error("Failed to get 'appData' path");
    },
  };
  const shell = {
    readShortcutLink() { return { target: launcher }; },
    writeShortcutLink(...args) { calls.push(args); },
  };
  await configureInstalledWindow({ setAppDetails: details => taskbar.push(details) }, {
    shell, app, execPath: path.join(root, "app", "SubwakeApp.exe"),
  });
  assert.equal(taskbar[0].appId, APP_ID);
  assert.deepEqual(calls, [[link, "update", { appUserModelId: APP_ID, icon: launcher, iconIndex: 0 }]]);
});
