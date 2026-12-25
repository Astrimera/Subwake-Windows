"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { desktopStrings } = require("./desktopLocale.cjs");

const APP_ID = "Subwake.Desktop";
const APP_NAME = "Subwake";

function resolveLauncher(execPath, sourceDir) {
  const installed = path.basename(execPath).toLowerCase() === "subwakeapp.exe";
  if (!installed && (!sourceDir || path.basename(sourceDir) !== "electron-app" ||
      path.basename(path.dirname(sourceDir)) !== "desktop")) return null;
  const launcher = installed
    ? path.resolve(path.dirname(execPath), "..", "Subwake.exe")
    : path.resolve(sourceDir, "../..", "Subwake.exe");
  try {
    return fs.statSync(launcher).isFile() ? launcher : null;
  } catch { return null; }
}

async function configureInstalledWindow(win, {
  shell, app, execPath, iconPath, sourceDir, repair = true,
}) {
  const launcher = resolveLauncher(execPath, sourceDir);
  if (!launcher) return;

  win.setAppDetails({
    appId: APP_ID,
    appIconPath: iconPath || launcher,
    relaunchCommand: `"${launcher}"`,
    relaunchDisplayName: APP_NAME,
  });

  // Only repair older installations, once per launch. Development windows
  // share the taskbar identity but must never edit installed shortcuts.
  if (!repair || path.basename(execPath).toLowerCase() !== "subwakeapp.exe") return;
  // Windows may not resolve a redirected Desktop or roaming profile. Look
  // them up independently, after the window can continue loading.
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.all(["appData", "desktop"].map(async (folder) => {
    try {
      const base = app.getPath(folder);
      if (!base || !path.isAbsolute(base)) return;
      const dir = folder === "appData"
        ? path.join(base, "Microsoft", "Windows", "Start Menu", "Programs", APP_NAME)
        : base;
      const link = path.join(dir, `${APP_NAME}.lnk`);
      if (!(await fs.promises.stat(link)).isFile()) return;
      const current = shell.readShortcutLink(link);
      if (path.resolve(current.target).toLowerCase() !== launcher.toLowerCase() ||
          current.appUserModelId === APP_ID) return;
      shell.writeShortcutLink(link, "update", { appUserModelId: APP_ID, icon: launcher, iconIndex: 0 });
    } catch {
      // Shortcuts are optional. The window still has an explicit taskbar identity.
    }
  }));
}

function registerWindowsIdentity({ app, shell, execPath, sourceDir, iconPath, warn }) {
  let repair = true;
  app.on("browser-window-created", (_event, win) => {
    void configureInstalledWindow(win, { app, shell, execPath, sourceDir, iconPath, repair })
      .catch(() => warn("Windows taskbar identity unavailable"));
    repair = false;
  });
  let previousTitle;
  function updateTasks(locale) {
    if (path.basename(execPath).toLowerCase() !== "subwakeapp.exe") return;
    try {
      const title = desktopStrings(locale).newChat;
      if (title === previousTitle) return;
      const launcher = resolveLauncher(execPath);
      if (!launcher) return;
      if (!app.setUserTasks([{
        program: launcher, arguments: "--new-chat", title, description: title,
        iconPath: launcher, iconIndex: 0,
      }])) warn("Windows Jump List unavailable");
      else previousTitle = title;
    } catch { warn("Windows Jump List unavailable"); }
  }
  app.once("ready", () => updateTasks(app.getLocale()));
  return updateTasks;
}

function updateTaskbarProgress(win, state) {
  if (!win || win.isDestroyed()) return;
  const downloading = state?.phase === "downloading";
  win.setProgressBar(downloading ? Math.max(0, Math.min(1, (state.progress || 0) / 100)) : -1);
}

module.exports = { APP_ID, APP_NAME, configureInstalledWindow, registerWindowsIdentity, updateTaskbarProgress };
