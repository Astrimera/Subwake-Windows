"use strict";

const fs = require("node:fs");
const path = require("node:path");

exports.install = function installCodeYMenu(electron) {
  const diagnostic = (message) => {
    fs.appendFileSync(path.join(__dirname, "logs", "codey-ui.log"), new Date().toISOString() + " " + message + "\n");
  };
  electron.app.on("web-contents-created", (_event, contents) => {
    contents.on("console-message", (event, level, message) => {
      const text = event.message || message || "";
      if (text.includes("CodeYDot") || text.includes("CodeY coordinator")) diagnostic(text.slice(0, 1500));
    });
  });
  require("./coordinator-bridge.js").install(electron);
  const originalSetMenu = electron.Menu.setApplicationMenu.bind(electron.Menu);
  electron.Menu.setApplicationMenu = function setCodeYMenu(menu) {
    if (menu && !menu.getMenuItemById("codey-runtime")) {
      const help = menu.getMenuItemById("help-menu");
      if (help?.submenu) {
        help.submenu.append(
          new electron.MenuItem({
            id: "codey-runtime",
            label: "CodeY Agents & Tasks",
            click() {
              try {
                const directory = process.env.CODEY_RUNTIME_DIR;
                const connection = JSON.parse(
                  fs.readFileSync(
                    path.join(directory, "connection.json"),
                    "utf8",
                  ),
                );
                const url = new URL(connection.url);
                if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
                  throw new Error("Invalid CodeY runtime address");
                }
                electron.shell.openExternal(url.href);
              } catch (error) {
                electron.dialog.showErrorBox("CodeY", error.message);
              }
            },
          }),
        );
      }
    }
    return originalSetMenu(menu);
  };
};
