import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { APP_ID, prepareDevelopmentDesktop, prepareInstalledDesktop, configureInstalledWindow, registerWindowsIdentity, updateTaskbarProgress } from "../electron/windowsAppIdentity.cjs";

test("Windows development starts with its own profile and backend even with installed overrides", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "subwake separated "));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const checkout = path.join(root, "Subwake");
  const sourceDir = path.join(checkout, "desktop", "electron-app");
  const installed = path.join(root, "Subwake-Data");
  const dev = path.join(root, "Subwake-Dev-Data");
  const paths = {};
  const app = { setPath(key, dir) { paths[key] = dir; } };
  const env = {
    SUBWAKE_DESKTOP_PROFILE: path.join(installed, "profile"), SUBWAKE_DATA_DIR: path.join(installed, "backend-v1"),
    SUBWAKE_HOME: installed, CODEX_HOME: installed, CODEX_SQLITE_HOME: installed,
    SUBWAKE_BACKEND_EXE: path.join(installed, "subwake-backend.exe"),
  };
  prepareDevelopmentDesktop(app, sourceDir, env);
  assert.equal(env.SUBWAKE_BACKEND_EXE, undefined);
  assert.equal(env.SUBWAKE_DATA_DIR, path.join(dev, "backend-v1"));
  assert.equal(env.SUBWAKE_HOME, path.join(dev, "home"));
  assert.equal(env.CODEX_HOME, path.join(dev, "codex"));
  assert.equal(env.CODEX_SQLITE_HOME, undefined);
  assert.equal(env.SUBWAKE_DESKTOP_PROFILE, path.join(dev, "profile"));
  assert.deepEqual(paths, { userData: env.SUBWAKE_DESKTOP_PROFILE, sessionData: env.SUBWAKE_DESKTOP_PROFILE });
  assert.ok((await fs.stat(paths.userData)).isDirectory());
  await assert.rejects(fs.stat(installed), { code: "ENOENT" });
  const debug = path.join(checkout, "backend", "target", "debug", "subwake-backend.exe");
  await fs.mkdir(path.dirname(debug), { recursive: true });
  await fs.writeFile(debug, "");
  prepareDevelopmentDesktop(app, sourceDir, env);
  assert.equal(env.SUBWAKE_BACKEND_EXE, debug);
});

test("direct and launcher starts agree on a local profile and ignore a stale update lock file", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "subwake-profile-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const exe = path.join(root, "app", "SubwakeApp.exe");
  const local = path.join(root, "Local");
  const profile = path.join(local, "Subwake", "profile");
  function start(switchValue, override) {
    const paths = {};
    const app = {
      commandLine: { getSwitchValue: key => key === "user-data-dir" ? switchValue : "" },
      setPath(key, value) { paths[key] = value; },
    };
    assert(prepareInstalledDesktop(app, exe, { LOCALAPPDATA: local, SUBWAKE_DESKTOP_PROFILE: override }));
    return paths;
  }
  const direct = start("");
  assert.deepEqual(direct, { userData: profile, sessionData: profile });
  assert.ok((await fs.stat(profile)).isDirectory());
  await fs.writeFile(path.join(root, ".subwake-update.lock"), "");
  assert.deepEqual(start(profile), direct);
  const custom = path.join(root, "custom");
  assert.deepEqual(start("", custom), { userData: custom, sessionData: custom });
  assert.deepEqual(start(custom), start("", custom));
  assert.throws(() => start("", "relative"), /absolute/);
});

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
        appId: installed ? "Subwake.Desktop" : "Subwake.Desktop.Dev", appIconPath: iconPath,
        relaunchCommand: `"${launcher}"`, relaunchDisplayName: installed ? "Subwake" : "Subwake 开发版",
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

test("Windows notification sender migrates only a matching legacy Electron Start menu link", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "subwake-sender-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const programs = path.join(root, "Microsoft", "Windows", "Start Menu", "Programs");
  const old = path.join(programs, "Electron.lnk");
  const correct = path.join(programs, "Subwake.lnk");
  const execPath = path.join(root, "app", "SubwakeApp.exe");
  await fs.mkdir(programs, { recursive: true });
  await fs.writeFile(path.join(root, "Subwake.exe"), "");
  const app = { getPath: () => root };
  const details = { target: execPath, appUserModelId: APP_ID };
  let source = details;
  let destination = details;
  const shell = { readShortcutLink: link => link === old ? source : destination };
  const repair = () => configureInstalledWindow({ setAppDetails() {} }, { shell, app, execPath });
  await fs.writeFile(old, "original");
  for (const override of [{ target: execPath + ".other" }, { appUserModelId: "Other" }, { args: "--other" }]) {
    source = { ...details, ...override };
    await repair();
    assert.equal(await fs.readFile(old, "utf8"), "original");
    await assert.rejects(fs.access(correct), { code: "ENOENT" });
  }
  source = details;
  await repair();
  assert.equal(await fs.readFile(correct, "utf8"), "original");
  await assert.rejects(fs.access(old), { code: "ENOENT" });
  await fs.writeFile(old, "duplicate");
  destination = { ...details, appUserModelId: "Other" };
  await repair();
  assert.equal(await fs.readFile(old, "utf8"), "duplicate");
  destination = details;
  await repair();
  await repair();
  await assert.rejects(fs.access(old), { code: "ENOENT" });
  assert.equal(await fs.readFile(correct, "utf8"), "original");
  const backup = path.join(root, "ShortcutBackups");
  const files = await fs.readdir(backup);
  assert.equal(files.length, 1);
  assert.equal(await fs.readFile(path.join(backup, files[0]), "utf8"), "duplicate");
});
