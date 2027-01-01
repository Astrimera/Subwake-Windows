"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { desktopStrings } = require("./desktopLocale.cjs");

const APP_ID = "Subwake.Desktop";
const APP_NAME = "Subwake";
const DEV_APP_ID = "Subwake.Desktop.Dev";
const DEV_APP_NAME = "Subwake 开发版";

// Source launches can inherit the installed profile from the Windows environment.
// Set both sides of the connection before locking the profile or finding a backend.
function prepareDevelopmentDesktop(app, sourceDir, env = process.env) {
  const checkout = path.resolve(sourceDir, "../..");
  const root = checkout + "-Dev-Data";
  const profile = path.join(root, "profile");
  env.SUBWAKE_DATA_DIR = path.join(root, "backend-v1");
  env.SUBWAKE_DESKTOP_PROFILE = profile;
  env.SUBWAKE_HOME = path.join(root, "home");
  env.CODEX_HOME = path.join(root, "codex");
  delete env.CODEX_SQLITE_HOME;
  const debug = path.join(checkout, "backend", "target", "debug", "subwake-backend.exe");
  if (fs.existsSync(debug)) env.SUBWAKE_BACKEND_EXE = debug;
  else delete env.SUBWAKE_BACKEND_EXE;
  for (const dir of [profile, env.SUBWAKE_HOME, env.CODEX_HOME]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
}

// A pinned shortcut can start app/SubwakeApp.exe without going through Launcher.cs.
// Electron scopes the Windows single-instance lock to userData. Resolve it before
// taking the lock, and keep session storage and downloaded updates together.
function prepareInstalledDesktop(app, execPath, env = process.env) {
  const root = path.resolve(path.dirname(execPath), "..");
  let fd;
  try {
    // The installer holds this file with FileShare.None until the swap is complete.
    fd = fs.openSync(path.join(root, ".subwake-update.lock"), "r");
  } catch (error) {
    if (error.code === "EBUSY") return false;
    if (error.code !== "ENOENT") throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }

  const local = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const explicit = app.commandLine.getSwitchValue("user-data-dir") || env.SUBWAKE_DESKTOP_PROFILE?.trim();
  const profile = explicit || path.join(local, APP_NAME, "profile");
  if (!path.isAbsolute(profile)) throw new Error("Subwake requires an absolute desktop profile path");
  const dir = path.resolve(profile);
  fs.mkdirSync(dir, { recursive: true });
  app.setPath("userData", dir);
  app.setPath("sessionData", dir);
  return true;
}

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

// An older pinned Electron build could leave a second Start menu entry
// with our AppUserModelID. Windows then uses "Electron" as the toast sender.
// Only migrate the exact shortcut owned by this installation, never pins.
async function repairNotificationShortcut(programs, app, shell, execPath, launcher) {
  const old = path.join(programs, "Electron.lnk");
  const correct = path.join(programs, APP_NAME + ".lnk");
  const owned = (file, targets) => {
    const info = shell.readShortcutLink(file);
    return info.appUserModelId === APP_ID && !info.args?.trim() &&
      targets.some(target => target.toLowerCase() === path.resolve(info.target).toLowerCase());
  };
  try {
    const original = await fs.promises.lstat(old);
    if (!original.isFile() || !owned(old, [execPath])) return;
    try {
      await fs.promises.copyFile(old, correct, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== "EEXIST" || !(await fs.promises.lstat(correct)).isFile() ||
          !owned(correct, [execPath, launcher])) return;
      const userData = app.getPath("userData");
      if (!userData || !path.isAbsolute(userData)) return;
      const backups = path.join(userData, "ShortcutBackups");
      await fs.promises.mkdir(backups, { recursive: true });
      await fs.promises.copyFile(old, path.join(backups, "Electron-" + Date.now() + ".lnk.bak"), fs.constants.COPYFILE_EXCL);
    }
    const now = await fs.promises.lstat(old);
    if (now.isFile() && original.ino === now.ino && original.mtimeMs === now.mtimeMs &&
        owned(old, [execPath]) && owned(correct, [execPath, launcher])) {
      await fs.promises.unlink(old);
    }
  } catch {
    // Missing or locked links must not block launch or other shortcut repairs.
  }
}

async function configureInstalledWindow(win, {
  shell, app, execPath, iconPath, sourceDir, repair = true,
}) {
  const launcher = resolveLauncher(execPath, sourceDir);
  if (!launcher) return;

  const installed = path.basename(execPath).toLowerCase() === "subwakeapp.exe";
  win.setAppDetails({
    appId: installed ? APP_ID : DEV_APP_ID,
    appIconPath: iconPath || launcher,
    relaunchCommand: `"${launcher}"`,
    relaunchDisplayName: installed ? APP_NAME : DEV_APP_NAME,
  });

  // Never edit installed shortcuts from a development window.
  if (!repair || !installed) return;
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
      if (folder === "appData") {
        await repairNotificationShortcut(path.dirname(dir), app, shell, execPath, launcher);
      }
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

module.exports = {
  APP_ID, APP_NAME, DEV_APP_ID, DEV_APP_NAME, prepareDevelopmentDesktop, prepareInstalledDesktop,
  configureInstalledWindow, registerWindowsIdentity, updateTaskbarProgress,
};
