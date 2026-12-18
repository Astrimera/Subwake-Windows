"use strict";

const fs = require("node:fs");
const path = require("node:path");

const APP_ID = "Subwake.Desktop";
const APP_NAME = "Subwake";

async function configureInstalledWindow(win, { shell, app, execPath, iconPath }) {
  const launcher = path.resolve(path.dirname(execPath), "..", "Subwake.exe");
  if (path.basename(execPath).toLowerCase() !== "subwakeapp.exe" || !fs.existsSync(launcher)) return;

  win.setAppDetails({
    appId: APP_ID,
    appIconPath: iconPath || launcher,
    relaunchCommand: `"${launcher}"`,
    relaunchDisplayName: APP_NAME,
  });

  // Keep the installed shortcuts and the running window in the same taskbar group.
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

module.exports = { APP_ID, APP_NAME, configureInstalledWindow };
