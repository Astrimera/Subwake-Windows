"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

async function prepareUpdateInstaller(file, version, installDir, dataDir) {
  const cache = path.dirname(file);
  const ready = path.join(cache, `install-${randomUUID()}.ready`);
  const cancelPath = `${ready}.cancel`;
  const installer = spawn(file, [
    "--silent", "--apply-update", String(process.pid),
    "--install-dir", installDir, "--data-dir", dataDir,
    "--update-version", version, "--update-ready", ready,
    "--log", path.join(cache, "install.log"),
  ], { cwd: cache, detached: true, windowsHide: true, stdio: "ignore" });
  const cancel = async () => {
    try {
      await fs.writeFile(cancelPath, "");
    } catch {
      installer.kill();
    } finally {
      installer.unref();
    }
  };
  let spawnError;
  installer.on("error", (error) => { spawnError = error; });
  installer.once("close", () => {
    void fs.rm(ready, { force: true }).catch(() => {});
    void fs.rm(cancelPath, { force: true }).catch(() => {});
  });
  try {
    await once(installer, "spawn");
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (installer.exitCode === 32) {
        throw Object.assign(new Error("Another Subwake desktop is using this installation"), { code: "update_instance" });
      }
      if (spawnError || installer.exitCode !== null || installer.signalCode !== null) {
        throw spawnError ?? new Error("The update installer exited during preparation");
      }
      if (await fs.stat(ready).then(() => true, () => false)) return { installer, cancel };
      await delay(150);
    }
    throw new Error("Timed out preparing the update installer");
  } catch (error) {
    if (installer.pid && installer.exitCode === null && installer.signalCode === null) await cancel();
    throw error;
  }
}

module.exports = { prepareUpdateInstaller };
