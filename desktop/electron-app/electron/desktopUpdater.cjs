"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { findUpdate, verifyInstaller, downloadInstaller, SETUP_NAME } = require("./updateReleases.cjs");
const { readReceipt, saveReceipt, retireInstalledUpdate } = require("./updateReceipt.cjs");
const { isAuthentic } = require("./updateSignature.cjs");

const CHECK_INTERVAL = 4 * 60 * 60 * 1000;
const RETRY_INTERVAL = 15 * 60 * 1000;

class DesktopUpdater {
  constructor({ userData, installation, installedVersion, unavailableReason, fetch, onChange }) {
    this.installation = installation;
    this.currentVersion = installation?.currentVersion.name ?? installedVersion ?? null;
    this.unavailableReason = installation ? null : unavailableReason ?? "portable";
    this.checkedAt = null;
    this.fetch = fetch;
    this.onChange = onChange;
    this.prefsPath = path.join(userData, "update-preferences.json");
    this.cacheDir = path.join(userData, "updates");
    this.installerPath = path.join(this.cacheDir, SETUP_NAME);
    this.receiptPath = path.join(this.cacheDir, "verified-release.json");
    this.preferences = { enabled: true, channel: "stable" };
    this.preferenceWrite = Promise.resolve();
    this.state = this.emptyState();
  }

  emptyState() {
    return {
      phase: !this.installation ? "unavailable" : this.preferences.enabled ? "idle" : "off",
      version: null,
      progress: 0,
      problem: null,
    };
  }

  status() {
    return {
      ...this.state, ...this.preferences, currentVersion: this.currentVersion, checkedAt: this.checkedAt,
      enabled: !!this.installation && this.preferences.enabled, unavailableReason: this.unavailableReason,
    };
  }

  publish(patch) {
    this.state = { ...this.state, ...patch };
    if (!this.stopped) this.onChange(this.status());
  }

  async start() {
    try {
      const saved = JSON.parse(await fs.readFile(this.prefsPath, "utf8"));
      this.preferences = { enabled: saved.enabled !== false, channel: saved.channel === "beta" ? "beta" : "stable" };
    } catch {
      // Missing or invalid preferences use the stable channel.
    }
    // Do not block the first window on a large installer or a busy file.
    this.cacheCleanup = retireInstalledUpdate(this.receiptPath, this.installerPath, this.installation).catch(() => {});
    this.publish(this.emptyState());
    void this.check();
  }

  configure(patch) {
    const write = this.preferenceWrite.then(async () => {
      if (this.installInFlight || this.stopped) throw new Error("An update is being installed");
      const settings = {
        enabled: typeof patch?.enabled === "boolean" ? patch.enabled : this.preferences.enabled,
        channel: patch?.channel === "stable" || patch?.channel === "beta" ? patch.channel : this.preferences.channel,
      };
      if (settings.enabled === this.preferences.enabled && settings.channel === this.preferences.channel) {
        return this.status();
      }
      const temp = `${this.prefsPath}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.mkdir(path.dirname(this.prefsPath), { recursive: true });
        await fs.writeFile(temp, JSON.stringify(settings), { flag: "wx", mode: 0o600 });
        await fs.rename(temp, this.prefsPath);
      } finally {
        await fs.rm(temp, { force: true }).catch(() => {});
      }
      this.preferences = settings;
      this.checkedAt = null;
      this.ready = null;
      clearTimeout(this.timer);
      this.controller?.abort();
      this.publish(this.emptyState());
      if (this.job) this.recheck = true;
      else void this.check();
      return this.status();
    });
    this.preferenceWrite = write.catch(() => {});
    return write;
  }

  async checkNow() {
    // A one-off check never turns on automatic checks or starts installation.
    await this.preferenceWrite;
    await this.check(true);
    return this.status();
  }

  check(manual = false) {
    if (this.stopped || this.installInFlight || !this.installation || (!manual && !this.preferences.enabled)) return;
    if (this.job) return this.job;
    clearTimeout(this.timer);
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    let next = CHECK_INTERVAL;
    const reportError = async (error) => {
      if (signal.aborted) return;
      next = RETRY_INTERVAL;
      const problem = this.state.phase === "downloading" ? "download" : "check";
      if (problem === "download" && !this.ready) {
        await this.restoreCached(signal).catch(() => {});
        if (signal.aborted) return;
      }
      this.publish(this.ready ? { phase: "ready", problem } : { ...this.emptyState(), phase: "error", problem });
      console.warn("Subwake update check failed:", error.message);
    };
    this.job = this.checkAndDownload(signal).catch(reportError).finally(() => {
      this.job = null;
      this.controller = null;
      if (this.recheck) {
        this.recheck = false;
        void this.check();
      } else if (!this.stopped && !this.installInFlight && this.preferences.enabled) {
        this.schedule(next);
      }
    });
    return this.job;
  }

  schedule(interval) {
    clearTimeout(this.timer);
    if (this.stopped || !this.preferences.enabled) return;
    this.timer = setTimeout(() => void this.check(), interval);
    this.timer.unref();
  }

  async restoreCached(signal) {
    const cached = await readReceipt(this.receiptPath, this.installation, this.preferences.channel);
    if (cached && await verifyInstaller(this.installerPath, cached, signal)) {
      signal.throwIfAborted();
      this.ready = cached;
      this.publish({ phase: "ready", version: cached.version.name, progress: 100, problem: null });
    }
  }

  async checkAndDownload(signal) {
    if (!this.ready) {
      this.publish({ ...this.emptyState(), phase: "checking" });
      await this.cacheCleanup;
      signal.throwIfAborted();
      await this.restoreCached(signal);
    }
    signal.throwIfAborted();
    const update = await findUpdate(this.fetch, this.installation, this.preferences.channel, signal, this.ready?.version);
    signal.throwIfAborted();
    this.checkedAt = Date.now();
    if (!update) {
      this.ready = null;
      this.publish({ ...this.emptyState(), phase: "idle" });
      await fs.rm(this.receiptPath, { force: true });
      return;
    }
    if (this.ready?.signature === update.signature) {
      this.publish({ phase: "ready", problem: null });
      return;
    }
    this.ready = null;
    const version = update.version.name;
    if (!await verifyInstaller(this.installerPath, update, signal)) {
      signal.throwIfAborted();
      this.publish({ phase: "downloading", version, progress: 0, problem: null });
      await fs.mkdir(this.cacheDir, { recursive: true });
      await downloadInstaller(this.fetch, update, this.installerPath, (received, total) => {
        if (signal.aborted) return;
        const progress = Math.floor(100 * received / total);
        if (progress !== this.state.progress) this.publish({ progress });
      }, signal);
    }
    signal.throwIfAborted();
    await saveReceipt(this.receiptPath, update);
    signal.throwIfAborted();
    this.ready = update;
    this.publish({ phase: "ready", version, progress: 100, problem: null });
  }

  async install(launch) {
    await this.preferenceWrite;
    if (!this.ready || this.installInFlight || this.stopped || this.state.phase !== "ready") return;
    this.installInFlight = true;
    const update = this.ready;
    const checking = this.job;
    clearTimeout(this.timer);
    this.controller?.abort();
    this.publish({ phase: "installing", problem: null });
    try {
      await checking;
      if (this.stopped) return;
      if (!isAuthentic(this.installation, update) || !await verifyInstaller(this.installerPath, update)) {
        this.ready = null;
        this.installInFlight = false;
        if (this.preferences.enabled) void this.check();
        else this.publish({ ...this.emptyState(), phase: "error", problem: "download" });
        return;
      }
      await launch(this.installerPath, update.version.name, this.installation.installDir);
    } catch (error) {
      this.installFailed(error.code === "update_instance" ? "instance" : "install");
      console.warn("Subwake update preparation failed:", error.message);
    }
  }

  installFailed(problem) {
    this.installInFlight = false;
    this.publish({ phase: "ready", problem });
    this.schedule(CHECK_INTERVAL);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.controller?.abort();
  }
}

module.exports = { DesktopUpdater };
