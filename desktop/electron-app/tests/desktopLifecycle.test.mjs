import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import locale from "../electron/desktopLocale.cjs";

const require = createRequire(import.meta.url);
const main = readFileSync(new URL("../electron/main.cjs", import.meta.url), "utf8");
const preload = readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8");
const noop = () => {};
const cancelable = () => ({ preventDefault() { this.canceled = true; } });

// Run the real main/preload IPC paths without a native desktop, profile, or backend.
async function desktop({ closeToTray = false, argv = [], failQuit = false, beforeWindow } = {}) {
  let win, tray, notification, renderer;
  const shutdown = [], errors = [];
  const browser = { startRpcServer: async () => {}, async shutdown() { this.stopped = true; } };
  const ipcMain = Object.assign(new EventEmitter(), { handle: noop });
  const app = Object.assign(new EventEmitter(), {
    commandLine: { getSwitchValue: noop, appendSwitch: noop },
    isPackaged: false, setAppUserModelId: noop, setName: noop,
    requestSingleInstanceLock() { assert.equal(this.developmentPrepared, true); return true; },
    getAppPath: () => ".", getPath: () => ".", getLocale: () => "en-US",
    whenReady: async () => {},
    quit() {
      const event = cancelable();
      this.emit("before-quit", event);
      if (!event.canceled) win.close();
    },
  });
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      win = this;
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => !!this.closed, setWindowOpenHandler: noop,
        send: (channel, payload) => renderer.emit(channel, {}, payload),
      });
    }
    loadFile(file) {
      this.webContents.mainFrame = { url: pathToFileURL(file).href };
      this.webContents.emit("did-navigate");
    }
    isDestroyed() { return !!this.closed; }
    isFocused() { return true; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isVisible() { return true; }
    hide() { this.hidden = true; }
    show() { this.hidden = false; }
    focus() {}
    close() {
      const event = cancelable();
      this.emit("close", event);
      if (event.canceled) return;
      this.closed = true;
      this.emit("closed"); // A parking window remains, so no window-all-closed.
    }
  }
  const modules = {
    electron: {
      app, BrowserWindow, ipcMain, nativeTheme: new EventEmitter(),
      Menu: { buildFromTemplate: items => items, setApplicationMenu: noop },
      Tray: class extends EventEmitter {
        setToolTip() {}
        setContextMenu(items) { tray = this; this.items = items; }
        isDestroyed() { return !!this.destroyed; }
        destroy() { this.destroyed = true; }
      },
      Notification: class extends EventEmitter {
        static isSupported() { return true; }
        show() { notification = this; }
      },
      dialog: { showErrorBox: (...args) => errors.push(args) },
    },
    "node:fs": {
      statSync: () => ({ isFile: () => true }),
      promises: { readFile: async () => JSON.stringify({ closeToTray }) },
    },
    "./desktopLocale.cjs": locale,
    "./windowState.cjs": { loadWindowState: () => ({}), trackWindowState: noop },
    "./windowsAppIdentity.cjs": {
      DEV_APP_NAME: "Subwake 开发版",
      prepareDevelopmentDesktop(app) { app.developmentPrepared = true; },
      registerWindowsIdentity: noop, updateTaskbarProgress: noop,
    },
    "./desktopUpdater.cjs": { DesktopUpdater: class { start() {} stop() {} status() {} } },
    "./updateReleases.cjs": { installationInfo: noop },
    "./builtinBrowser.cjs": { createBuiltinBrowserManager: () => browser },
    "./automationsManager.cjs": { AutomationsManager: class { start() {} stop() {} } },
    "./accountsManager.cjs": { AccountsManager: class {
      async init() { beforeWindow?.({ app, click, notifyClick }); }
      startAutoMonitor() {}
      stopAutoMonitor() {}
    } },
    "./coordinatorClient.cjs": {
      stopEventStream: noop, abortAllRequests: noop,
      async shutdownBackend(options) {
        shutdown.push({ ...options });
        if (failQuit) throw Error("shutdown failed");
      },
    },
  };
  const notify = vm.runInNewContext(main + "\nshowDesktopNotification", {
    __dirname: fileURLToPath(new URL("../electron", import.meta.url)),
    process: { platform: "win32", execPath: "electron.exe", env: {}, argv },
    Buffer, URL, setTimeout, clearTimeout,
    require: name => modules[name] ?? (name.startsWith("node:") ? require(name) : {}),
  });
  const click = label => tray.items.find(item => item.label ===
    locale.desktopStrings("en-US")[label].replace("Subwake", "Subwake 开发版")).click();
  const notifyClick = payload => {
    assert.equal(notify(payload).ok, true);
    notification.emit("click");
  };
  await tick();
  const contents = win.webContents;
  function mount() {
    let bridge;
    const senderFrame = contents.mainFrame;
    renderer = Object.assign(new EventEmitter(), {
      send: (channel, value) => ipcMain.emit(channel, { sender: contents, senderFrame }, value),
    });
    vm.runInNewContext(preload, { require: () => ({
      ipcRenderer: renderer,
      contextBridge: { exposeInMainWorld(_key, value) { bridge = value; } },
    }) });
    return bridge;
  }
  return { win, tray, app, browser, shutdown, errors, contents, click, mount, notifyClick };
}

test("main close starts ordinary shutdown despite a parking window and waits for cleanup", async () => {
  const { win, browser, tray, shutdown } = await desktop();
  win.close();
  win.close();
  assert.equal(win.isDestroyed(), false);
  assert.deepEqual(shutdown, [{ preserveResponsibilities: true }]);
  await tick();
  assert.ok(win.isDestroyed() && tray.isDestroyed() && browser.stopped);
});

test("tray close still hides and explicit quit still cancels background tasks", async () => {
  const { win, shutdown, click } = await desktop({ closeToTray: true });
  win.close();
  assert.ok(win.hidden && !win.isDestroyed());
  assert.deepEqual(shutdown, []);
  click("quitAndStop");
  await tick();
  assert.deepEqual(shutdown, [{ cancelAgents: true }]);
  assert.ok(win.isDestroyed());
});

test("failed shutdown keeps the window and tray usable", async () => {
  const { win, tray, errors, browser } = await desktop({ failQuit: true });
  win.close();
  await tick();
  assert.equal(errors.length, 1);
  assert.ok(!win.hidden && !win.isDestroyed() && !tray.isDestroyed() && !browser.stopped);
});

test("cold launch queues tray, new chat and notification actions in order until both listeners exist", async () => {
  const { contents, mount, click } = await desktop({
    argv: ["--new-chat"],
    beforeWindow({ app, click, notifyClick }) {
      app.emit("second-instance", {}, [], "", { newChat: true });
      click("monitor");
      notifyClick({ page: "automations", deliverySeq: 31 });
    },
  });
  const got = [];
  const bridge = mount();
  contents.emit("did-finish-load");
  const off = bridge.onMenuCommand(cmd => got.push(cmd));
  assert.deepEqual(got, []);
  bridge.onNotificationClick(payload => got.push([payload.page, payload.deliverySeq]));
  assert.deepEqual(got, ["new-chat", "open-monitor", ["automations", 31]]);
  off();
  click("settings");
  assert.equal(got.length, 3);
  bridge.onMenuCommand(cmd => got.push(cmd));
  assert.deepEqual(got.slice(3), ["open-settings"]);
});

test("reload discards readiness, ignores stale frames and replays each click once", async () => {
  const { contents, mount, click, notifyClick } = await desktop();
  const got = [];
  const old = mount();
  old.onNotificationClick(() => assert.fail("old document"));
  const off = old.onMenuCommand(cmd => got.push(cmd));
  contents.emit("did-start-navigation", { isMainFrame: false });
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  click("monitor");
  assert.deepEqual(got, ["open-monitor"]);
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  notifyClick({ sessionId: "session" });
  off();
  const offDuringReload = old.onMenuCommand(() => assert.fail("old document re-subscribed"));
  contents.mainFrame = { ...contents.mainFrame };
  contents.emit("did-navigate");
  offDuringReload();
  old.onMenuCommand(() => assert.fail("stale ready"));
  click("schedules");
  const next = mount();
  next.onNotificationClick(payload => got.push(payload.sessionId));
  assert.deepEqual(got, ["open-monitor"]);
  next.onMenuCommand(cmd => got.push(cmd));
  click("settings");
  assert.deepEqual(got, ["open-monitor", "session", "open-automations", "open-settings"]);
});

test("a canceled navigation resumes the current listeners without resubscribing", async () => {
  const { contents, mount, click } = await desktop();
  const got = [];
  const bridge = mount();
  bridge.onMenuCommand(cmd => got.push(cmd));
  bridge.onNotificationClick(noop);
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  click("settings");
  assert.deepEqual(got, []);
  contents.emit("did-stop-loading");
  click("monitor");
  assert.deepEqual(got, ["open-settings", "open-monitor"]);
});
