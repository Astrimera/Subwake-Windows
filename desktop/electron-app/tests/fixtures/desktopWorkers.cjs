const { app, BrowserWindow } = require("electron");
const { writeFileSync } = require("node:fs");
const path = require("node:path");
const root = process.env.SUBWAKE_DESKTOP_WORKER_TEST;
app.setPath("userData", root);
app.setPath("sessionData", root);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, backgroundThrottling: false } });
  await win.loadFile(path.join(root, "index.html"));
  const result = await win.webContents.executeJavaScript("window.result");
  writeFileSync(path.join(root, "result.json"), JSON.stringify(result));
  app.exit(0);
}).catch(error => {
  writeFileSync(path.join(root, "result.json"), JSON.stringify({ failure: String(error) }));
  app.exit(1);
});
