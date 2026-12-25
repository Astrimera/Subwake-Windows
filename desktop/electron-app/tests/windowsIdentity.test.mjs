import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { APP_ID, configureInstalledWindow, registerWindowsIdentity, updateTaskbarProgress } from "../electron/windowsAppIdentity.cjs";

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

test("development and installed windows always relaunch through the outer launcher", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "subwake identity "));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const launcher = path.join(root, "Subwake.exe");
  await fs.writeFile(launcher, "");
  const iconPath = path.join(root, "assets", "subwake.ico");
  for (const installed of [false, true]) {
    const app = new EventEmitter();
    const tasks = [];
    let lookups = 0;
    app.getLocale = () => "en";
    app.setUserTasks = (items) => tasks.push(...items);
    app.getPath = () => { lookups++; return ""; };
    const windows = [];
    const updateTasks = registerWindowsIdentity({
      app, sourceDir: path.join(root, "desktop", "electron-app"), iconPath,
      execPath: installed ? path.join(root, "app", "SubwakeApp.exe") : path.join(root, "electron.exe"),
      warn: assert.fail,
    });
    app.emit("ready");
    for (let i = 0; i < 2; i++) {
      app.emit("browser-window-created", {}, { setAppDetails: details => windows.push(details) });
      assert.deepEqual(windows[i], {
        appId: "Subwake.Desktop", appIconPath: iconPath,
        relaunchCommand: `"${launcher}"`, relaunchDisplayName: "Subwake",
      });
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(lookups, installed ? 2 : 0);
    assert.equal(tasks.length, installed ? 1 : 0);
    if (installed) {
      assert.equal(tasks[0].program, launcher);
      assert.equal(tasks[0].arguments, "--new-chat");
      updateTasks("en-US");
      updateTasks("de-DE");
      assert.deepEqual(tasks.map(task => task.title), ["New Chat", "Neuer Chat"]);
      assert.equal(tasks[1].arguments, "--new-chat");
    }
  }
});

test("update progress clears on completion, cancellation or error", () => {
  const progress = [];
  const win = { isDestroyed: () => false, setProgressBar: p => progress.push(p) };
  updateTaskbarProgress(win, { phase: "downloading", progress: 35 });
  for (const phase of ["ready", "off", "error"]) updateTaskbarProgress(win, { phase });
  assert.deepEqual(progress, [0.35, -1, -1, -1]);
});
