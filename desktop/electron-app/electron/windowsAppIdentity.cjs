"use strict";

const fs = require("node:fs");
const path = require("node:path");

const APP_ID = "Subwake.Desktop";
const APP_NAME = "Subwake";

function configureInstalledWindow(win, { shell, appData, desktop, execPath, iconPath }) {
  const launcher = path.resolve(path.dirname(execPath), "..", "Subwake.exe");
  if (path.basename(execPath).toLowerCase() !== "subwakeapp.exe" || !fs.existsSync(launcher)) return;

  win.setAppDetails({
    appId: APP_ID,
    appIconPath: iconPath || launcher,
    relaunchCommand: `"${launcher}"`,
    relaunchDisplayName: APP_NAME,
  });

  // Keep the installed shortcuts and the running window in the same taskbar group.
  const programs = path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs");
  for (const link of [
    path.join(programs, APP_NAME, `${APP_NAME}.lnk`),
    path.join(desktop, `${APP_NAME}.lnk`),
  ]) {
    try {
      if (!fs.statSync(link).isFile()) continue;
      const current = shell.readShortcutLink(link);
      if (path.resolve(current.target).toLowerCase() !== launcher.toLowerCase() ||
          current.appUserModelId === APP_ID) continue;
      shell.writeShortcutLink(link, "update", { appUserModelId: APP_ID, icon: launcher, iconIndex: 0 });
    } catch {
      // Shortcuts are optional. The window still has an explicit taskbar identity.
    }
  }
}

module.exports = { APP_ID, APP_NAME, configureInstalledWindow };
