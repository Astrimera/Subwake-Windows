"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { app, ipcMain } = require("electron");

const PLUGINS_DIR = path.join(__dirname, "plugins");

function discoverManifests() {
  const results = [];
  if (!fs.existsSync(PLUGINS_DIR)) return results;
  let entries = [];
  try {
    entries = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(PLUGINS_DIR, entry.name);
    const manifestPath = path.join(dir, "manifest.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (!raw || typeof raw.id !== "string" || typeof raw.entry !== "string") continue;
      const entryPath = path.resolve(dir, raw.entry);
      if (!entryPath.startsWith(dir + path.sep)) continue;
      results.push({
        id: raw.id,
        name: typeof raw.name === "string" ? raw.name : raw.id,
        version: typeof raw.version === "string" ? raw.version : "1.0.0",
        description: typeof raw.description === "string" ? raw.description : "",
        category: typeof raw.category === "string" ? raw.category : "desktop-plugin",
        shortcut: typeof raw.shortcut === "string" ? raw.shortcut : "",
        capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.filter((c) => typeof c === "string") : [],
        entryPath,
      });
    } catch {
      // Skip malformed plugin manifests
    }
  }
  return results;
}

function registerDesktopPluginHost({ getMainWindow, assertTrustedSender }) {
  const catalog = new Map();
  const activeInstances = new Map();

  for (const meta of discoverManifests()) {
    catalog.set(meta.id, meta);
  }

  function emitPluginEvent(id, event, payload) {
    const main = getMainWindow();
    if (main && !main.isDestroyed() && !main.webContents.isDestroyed()) {
      main.webContents.send("subwake:desktop-plugin-event", { id, event, payload });
    }
  }

  function serializePlugin(meta) {
    const instance = activeInstances.get(meta.id);
    return {
      id: meta.id,
      name: meta.name,
      version: meta.version,
      description: meta.description,
      category: meta.category,
      shortcut: meta.shortcut,
      capabilities: meta.capabilities,
      connected: Boolean(instance),
      state: instance && typeof instance.getState === "function" ? instance.getState() : { connected: false },
    };
  }

  function disconnectAll() {
    for (const [id, instance] of activeInstances.entries()) {
      try {
        instance.deactivate?.();
      } catch {
        // Ignore teardown errors on quit
      }
      activeInstances.delete(id);
    }
  }

  app.on("will-quit", disconnectAll);

  ipcMain.handle("subwake:desktop-plugins-list", (event) => {
    assertTrustedSender(event);
    return Array.from(catalog.values()).map(serializePlugin);
  });

  ipcMain.handle("subwake:desktop-plugin-connect", (event, payload) => {
    assertTrustedSender(event);
    const id = payload?.id;
    const meta = typeof id === "string" ? catalog.get(id) : null;
    if (!meta) throw new Error(`Desktop plugin not found: ${String(id)}`);

    if (!activeInstances.has(id)) {
      try {
        delete require.cache[require.resolve(meta.entryPath)];
      } catch {
        // Ignore cache clear failures
      }
      const mod = require(meta.entryPath);
      if (!mod || typeof mod.activate !== "function") {
        throw new Error(`Invalid desktop plugin entry: ${id}`);
      }
      const instance = mod.activate(
        {
          id,
          getMainWindow,
          emit: (eventName, data) => emitPluginEvent(id, eventName, data),
        },
        payload?.config || {}
      );
      activeInstances.set(id, instance);
      emitPluginEvent(id, "state", instance.getState ? instance.getState() : { connected: true });
    } else if (payload?.config) {
      const instance = activeInstances.get(id);
      instance.invoke?.("configure", payload.config);
      instance.invoke?.("show");
    }

    return serializePlugin(meta);
  });

  ipcMain.handle("subwake:desktop-plugin-disconnect", (event, payload) => {
    assertTrustedSender(event);
    const id = payload?.id;
    const meta = typeof id === "string" ? catalog.get(id) : null;
    if (!meta) throw new Error(`Desktop plugin not found: ${String(id)}`);

    const instance = activeInstances.get(id);
    if (instance) {
      try {
        instance.deactivate?.();
      } finally {
        activeInstances.delete(id);
      }
      emitPluginEvent(id, "state", { connected: false, enabled: false, hidden: false });
    }

    return serializePlugin(meta);
  });

  ipcMain.handle("subwake:desktop-plugin-invoke", (event, payload) => {
    assertTrustedSender(event);
    const id = payload?.id;
    const action = payload?.action;
    if (typeof id !== "string" || typeof action !== "string") {
      throw new Error("Invalid desktop plugin invoke payload");
    }
    const instance = activeInstances.get(id);
    if (!instance || typeof instance.invoke !== "function") {
      return { ok: false, connected: false };
    }
    return instance.invoke(action, payload?.args);
  });
}

module.exports = { registerDesktopPluginHost };
