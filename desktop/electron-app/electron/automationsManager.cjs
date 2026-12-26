"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_TICK_INTERVAL_MS = 30 * 1000;
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_AUTOMATIONS = 200;
const MAX_RUNS_HISTORY = 20;

const VALID_SANDBOXES = new Set([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

const VALID_APPROVAL_POLICIES = new Set([
  "untrusted",
  "on-request",
  "never",
]);

const WEEKDAY_CODE_TO_INDEX = Object.freeze({
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
});

const ORDERED_WEEKDAY_CODES = Object.freeze([
  "MO",
  "TU",
  "WE",
  "TH",
  "FR",
  "SA",
  "SU",
]);

function clampInt(value, min, max, fallback) {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * Parse and normalize "HH:MM" (24-hour local time).
 *
 * @param {unknown} rawTime
 * @returns {{ hours: number; minutes: number; formatted: string }}
 */
function parseTimeHHMM(rawTime) {
  let hours = 9;
  let minutes = 0;

  if (typeof rawTime === "string") {
    const match = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(rawTime);
    if (match) {
      const parsedH = Number.parseInt(match[1], 10);
      const parsedM = Number.parseInt(match[2], 10);
      if (parsedH >= 0 && parsedH <= 23 && parsedM >= 0 && parsedM <= 59) {
        hours = parsedH;
        minutes = parsedM;
      }
    }
  }

  const formatted = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  return { hours, minutes, formatted };
}

/**
 * Validate and normalize an AutomationSchedule into one of the 5 supported shapes.
 *
 * @param {unknown} raw
 */
function sanitizeSchedule(raw) {
  const sched = raw && typeof raw === "object" ? raw : {};
  const type = sched.type;

  if (type === "interval") {
    return {
      type: "interval",
      minutes: clampInt(sched.minutes, 1, 1440, 30),
    };
  }

  if (type === "hourly") {
    return {
      type: "hourly",
      intervalHours: clampInt(sched.intervalHours, 1, 168, 1),
    };
  }

  if (type === "daily") {
    return {
      type: "daily",
      time: parseTimeHHMM(sched.time).formatted,
    };
  }

  if (type === "weekdays") {
    return {
      type: "weekdays",
      time: parseTimeHHMM(sched.time).formatted,
    };
  }

  if (type === "weekly") {
    const rawDays = Array.isArray(sched.days) ? sched.days : [];
    const validSet = new Set();
    for (const d of rawDays) {
      if (typeof d === "string") {
        const upper = d.trim().toUpperCase();
        if (upper in WEEKDAY_CODE_TO_INDEX) {
          validSet.add(upper);
        }
      }
    }
    const days = ORDERED_WEEKDAY_CODES.filter((code) => validSet.has(code));
    return {
      type: "weekly",
      days: days.length > 0 ? days : ["MO"],
      time: parseTimeHHMM(sched.time).formatted,
    };
  }

  return {
    type: "daily",
    time: "09:00",
  };
}

/**
 * Compute the next scheduled execution timestamp (ms since epoch) strictly after `fromMs`.
 *
 * Supports all 5 AutomationSchedule variants:
 * - `{ type: "interval", minutes }` (clamped 1..1440)
 * - `{ type: "hourly", intervalHours }` (clamped 1..168)
 * - `{ type: "daily", time: "HH:MM" }`
 * - `{ type: "weekdays", time: "HH:MM" }` (Mon–Fri)
 * - `{ type: "weekly", days: ["MO", ...], time: "HH:MM" }`
 *
 * @param {unknown} schedule
 * @param {number} [fromMs]
 * @returns {number}
 */
function computeNextRunAt(schedule, fromMs = Date.now()) {
  const baseMs =
    typeof fromMs === "number" && Number.isFinite(fromMs) ? fromMs : Date.now();
  const norm = sanitizeSchedule(schedule);

  if (norm.type === "interval") {
    return baseMs + norm.minutes * 60 * 1000;
  }

  if (norm.type === "hourly") {
    return baseMs + norm.intervalHours * 60 * 60 * 1000;
  }

  const { hours, minutes } = parseTimeHHMM(norm.time);

  if (norm.type === "daily") {
    const candidate = new Date(baseMs);
    candidate.setHours(hours, minutes, 0, 0);
    if (candidate.getTime() <= baseMs) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(hours, minutes, 0, 0);
    }
    return candidate.getTime();
  }

  if (norm.type === "weekdays") {
    for (let offset = 0; offset <= 7; offset += 1) {
      const candidate = new Date(baseMs);
      candidate.setDate(candidate.getDate() + offset);
      candidate.setHours(hours, minutes, 0, 0);
      const dow = candidate.getDay();
      if (dow >= 1 && dow <= 5 && candidate.getTime() > baseMs) {
        return candidate.getTime();
      }
    }
  }

  if (norm.type === "weekly") {
    const targetDays = new Set(
      norm.days.map((code) => WEEKDAY_CODE_TO_INDEX[code])
    );
    if (targetDays.size === 0) {
      targetDays.add(1);
    }
    for (let offset = 0; offset <= 8; offset += 1) {
      const candidate = new Date(baseMs);
      candidate.setDate(candidate.getDate() + offset);
      candidate.setHours(hours, minutes, 0, 0);
      if (targetDays.has(candidate.getDay()) && candidate.getTime() > baseMs) {
        return candidate.getTime();
      }
    }
  }

  // Fallback should never be reached
  return baseMs + 24 * 60 * 60 * 1000;
}

function generateId(prefix) {
  if (typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;
}

function sanitizeRunRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id =
    typeof raw.id === "string" && raw.id.trim().length > 0
      ? raw.id.trim().slice(0, 128)
      : generateId("run");
  const startedAt =
    typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt)
      ? raw.startedAt
      : Date.now();
  const finishedAt =
    typeof raw.finishedAt === "number" && Number.isFinite(raw.finishedAt)
      ? raw.finishedAt
      : null;
  const status =
    raw.status === "running" || raw.status === "completed" || raw.status === "failed"
      ? raw.status
      : "failed";
  const threadId =
    typeof raw.threadId === "string" && raw.threadId.trim().length > 0
      ? raw.threadId.trim().slice(0, 160)
      : null;
  const turnId =
    typeof raw.turnId === "string" && raw.turnId.trim().length > 0
      ? raw.turnId.trim().slice(0, 160)
      : null;
  const summary =
    typeof raw.summary === "string" && raw.summary.trim().length > 0
      ? raw.summary.trim().slice(0, 500)
      : null;
  const error =
    typeof raw.error === "string" && raw.error.trim().length > 0
      ? raw.error.trim().slice(0, 500)
      : null;

  return {
    id,
    startedAt,
    finishedAt,
    status,
    ...(raw.backend === "v1" ? { backend: "v1" } : {}),
    ...(typeof raw.pendingInput === "string" ? { pendingInput: raw.pendingInput.slice(0, 64000) } : {}),
    threadId,
    turnId,
    summary,
    error,
  };
}

function sanitizeStoredAutomation(raw, nowMs) {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 160) : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim().slice(0, 64000) : "";
  if (!name || !cwd || !prompt || cwd.includes("\0")) {
    return null;
  }

  const id =
    typeof raw.id === "string" && raw.id.trim().length > 0
      ? raw.id.trim().slice(0, 128)
      : generateId("auto");
  const enabled = Boolean(raw.enabled);
  const schedule = sanitizeSchedule(raw.schedule);
  const sandbox = VALID_SANDBOXES.has(raw.sandbox)
    ? raw.sandbox
    : "workspace-write";
  const approvalPolicy = VALID_APPROVAL_POLICIES.has(raw.approvalPolicy)
    ? raw.approvalPolicy
    : "on-request";
  const model =
    typeof raw.model === "string" && raw.model.trim().length > 0
      ? raw.model.trim().slice(0, 128)
      : null;
  const effort =
    typeof raw.effort === "string" && raw.effort.trim().length > 0
      ? raw.effort.trim().slice(0, 64)
      : null;
  const createdAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
      ? raw.createdAt
      : nowMs;
  const updatedAt =
    typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : createdAt;
  const lastRunAt =
    typeof raw.lastRunAt === "number" && Number.isFinite(raw.lastRunAt)
      ? raw.lastRunAt
      : null;
  let lastStatus =
    raw.lastStatus === "idle" ||
    raw.lastStatus === "running" ||
    raw.lastStatus === "completed" ||
    raw.lastStatus === "failed"
      ? raw.lastStatus
      : "idle";
  let lastError =
    typeof raw.lastError === "string" && raw.lastError.trim().length > 0
      ? raw.lastError.trim().slice(0, 500)
      : null;

  const runs = Array.isArray(raw.runs)
    ? raw.runs
        .map(sanitizeRunRecord)
        .filter(Boolean)
        .slice(0, MAX_RUNS_HISTORY)
    : [];

  // Recover any stale "running" status left behind by a previous process shutdown
  if (lastStatus === "running" && !runs.some((r) => r.backend === "v1" && r.status === "running" && r.threadId && (r.turnId || r.pendingInput))) {
    lastStatus = "failed";
    lastError = "Interrupted by application restart";
    for (const run of runs) {
      if (run.status === "running") {
        run.status = "failed";
        run.finishedAt = nowMs;
        run.error = "Interrupted by application restart";
      }
    }
  }

  let nextRunAt =
    typeof raw.nextRunAt === "number" && Number.isFinite(raw.nextRunAt)
      ? raw.nextRunAt
      : null;
  if (enabled && nextRunAt === null) {
    nextRunAt = computeNextRunAt(schedule, nowMs);
  } else if (!enabled) {
    nextRunAt = null;
  }

  return {
    id,
    name,
    cwd,
    prompt,
    enabled,
    schedule,
    sandbox,
    approvalPolicy,
    model,
    effort,
    createdAt,
    updatedAt,
    lastRunAt,
    nextRunAt,
    lastStatus,
    lastError,
    runs,
  };
}

function cloneAutomation(item) {
  return {
    ...item,
    schedule:
      item.schedule.type === "weekly"
        ? { ...item.schedule, days: [...item.schedule.days] }
        : { ...item.schedule },
    runs: item.runs.map((run) => ({ ...run })),
  };
}

function extractSummaryFromTurn(turn, fallbackText) {
  if (turn && typeof turn === "object" && Array.isArray(turn.items)) {
    for (let i = turn.items.length - 1; i >= 0; i -= 1) {
      const it = turn.items[i];
      if (
        it &&
        typeof it === "object" &&
        it.type === "agentMessage" &&
        typeof it.text === "string" &&
        it.text.trim().length > 0
      ) {
        return it.text.trim().slice(0, 300);
      }
    }
  }
  if (typeof fallbackText === "string" && fallbackText.trim().length > 0) {
    return fallbackText.trim().slice(0, 300);
  }
  return null;
}

class AutomationsManager {
  /**
   * @param {{
   *   storagePath: string;
   *   v1Request?: Function;
   *   ensureBackend?: Function;
   *   nativeClient?: { request: (method: string, params?: unknown, options?: unknown) => Promise<any>; onEvent: (fn: (ev: any) => void) => () => void };
   *   onUpdate?: (items: any[]) => void;
   *   onNotify?: (payload: { title: string; body: string; threadId?: string; page?: string; urgent?: boolean }) => void;
   *   tickIntervalMs?: number;
   *   runTimeoutMs?: number;
   *   nowFn?: () => number;
   *   validateCwd?: (cwd: string) => string;
   * }} options
   */
  constructor(options) {
    if (!options || typeof options.storagePath !== "string" || !options.storagePath) {
      throw new Error("AutomationsManager requires a storagePath");
    }
    this._storagePath = options.storagePath;
    this._nativeClient = options.nativeClient;
    this._v1Request = options.v1Request;
    this._ensureBackend = options.ensureBackend;
    this._onUpdate = typeof options.onUpdate === "function" ? options.onUpdate : null;
    this._onNotify = typeof options.onNotify === "function" ? options.onNotify : null;
    this._tickIntervalMs =
      typeof options.tickIntervalMs === "number" && options.tickIntervalMs > 0
        ? options.tickIntervalMs
        : DEFAULT_TICK_INTERVAL_MS;
    this._runTimeoutMs =
      typeof options.runTimeoutMs === "number" && options.runTimeoutMs > 0
        ? options.runTimeoutMs
        : DEFAULT_RUN_TIMEOUT_MS;
    this._nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
    this._validateCwd =
      typeof options.validateCwd === "function" ? options.validateCwd : null;

    /** @type {any[]} */
    this._items = [];
    this._loaded = false;
    /** @type {Promise<void> | null} */
    this._loadPromise = null;
    this._persistChain = Promise.resolve();
    this._startRetries = new WeakMap();
    this._progressRetry = null;
    this._pendingNotices = [];
    /** @type {NodeJS.Timeout | null} */
    this._timer = null;
    /** @type {Map<string, () => void>} */
    this._activeCleanups = new Map();
  }

  async _ensureLoaded() {
    if (this._loaded) return;
    if (!this._loadPromise) {
      this._loadPromise = this._loadFromDisk().finally(() => {
        this._loadPromise = null;
      });
    }
    await this._loadPromise;
  }

  async _loadFromDisk() {
    const now = this._nowFn();
    try {
      const raw = await fs.promises.readFile(this._storagePath, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const seen = new Set();
        const items = [];
        for (const entry of parsed) {
          if (items.length >= MAX_AUTOMATIONS) break;
          const sanitized = sanitizeStoredAutomation(entry, now);
          if (!sanitized || seen.has(sanitized.id)) continue;
          seen.add(sanitized.id);
          items.push(sanitized);
        }
        this._items = items;
      } else {
        this._items = [];
      }
    } catch {
      this._items = [];
    }
    this._loaded = true;
  }

  // Serialize the decision and snapshot as well as the write. A second due
  // item must never persist another item's uncommitted "running" state.
  _queueWrite(operation) {
    this._persistChain = this._persistChain.then(operation, operation);
    return this._persistChain;
  }

  async _persist(items = this._items) {
    const snapshot = JSON.stringify(items, null, 2);
    const targetPath = this._storagePath;
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await fs.promises.writeFile(tmpPath, snapshot, "utf8");
      // A concurrent reader or virus scanner can briefly hold the destination
      // on Windows. Retry the atomic replacement, never the submitted operation.
      for (let retry = 0; ; retry++) {
        try {
          await fs.promises.rename(tmpPath, targetPath);
          break;
        } catch (error) {
          if (retry >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(error?.code)) throw error;
          await new Promise(resolve => setTimeout(resolve, 10 * 2 ** retry));
        }
      }
    } catch (error) {
      // Never truncate a previously valid file if replacing it fails.
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw error;
    }
    this._progressRetry = null;
    for (const notice of this._pendingNotices.splice(0)) this._emitNotify(notice);
  }

  async _commitItem(existing, next) {
    const items = existing
      ? this._items.map(item => item === existing ? next : item)
      : [next, ...this._items];
    await this._persist(items);
    // Preserve references held by running watchers.
    if (existing) Object.assign(existing, next);
    else this._items.unshift(next);
    this._emitUpdate();
  }

  _backoff(previous) {
    const delay = previous ? Math.min(previous.delay * 2, 300_000) : DEFAULT_TICK_INTERVAL_MS;
    return { delay, at: this._nowFn() + delay };
  }

  // A submitted run cannot safely be rolled back or launched again. Keep
  // tracking it, retry the snapshot and send completion only once durable.
  _saveProgress(update) {
    return this._queueWrite(async () => {
      if (!update && (!this._progressRetry || this._progressRetry.at > this._nowFn())) return;
      const notice = update?.();
      if (notice) this._pendingNotices.push(notice);
      try {
        await this._persist();
      } catch {
        if (!this._progressRetry) {
          this._emitNotify({ title: "Subwake", body: "Could not save automation progress. Retrying automatically.",
            page: "automations", urgent: true });
        }
        this._progressRetry = this._backoff(this._progressRetry);
      }
      this._emitUpdate();
    });
  }

  _cloneAll() {
    return this._items.map(cloneAutomation);
  }

  _emitUpdate() {
    if (!this._onUpdate) return;
    try {
      this._onUpdate(this._cloneAll());
    } catch {
      // isolate callback errors
    }
  }

  _emitNotify(payload) {
    if (!this._onNotify) return;
    try {
      this._onNotify(payload);
    } catch {
      // isolate callback errors
    }
  }

  start() {
    if (this._timer) return;
    void this._ensureLoaded().then(() => {
      if (!this._timer || !this._v1Request) return;
      for (const item of this._items) {
        const run = item.runs.find((r) => r.backend === "v1" && r.status === "running" && r.threadId);
        if (run) this._watchV1(item, run);
      }
    });
    this._timer = setInterval(() => {
      void this.tick();
    }, this._tickIntervalMs);
    if (typeof this._timer.unref === "function") {
      this._timer.unref();
    }
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    for (const cleanup of Array.from(this._activeCleanups.values())) {
      try {
        cleanup();
      } catch {
        // ignore cleanup errors
      }
    }
    this._activeCleanups.clear();
  }

  async tick() {
    await this._ensureLoaded();
    const now = this._nowFn();
    if (this._progressRetry && this._progressRetry.at <= now) await this._saveProgress();
    for (const item of this._items) {
      if (!this._isDue(item, now)) continue;
      void this._executeItem(item, { scheduled: true }).catch(() => {});
    }
  }

  _isDue(item, now) {
    return item.enabled && item.lastStatus !== "running" &&
      typeof item.nextRunAt === "number" && item.nextRunAt <= now &&
      (this._startRetries.get(item)?.at ?? 0) <= now;
  }

  async list() {
    await this._ensureLoaded();
    return this._cloneAll();
  }

  async ownsRunNotification(runId, chatId) {
    if (typeof runId !== "string" || !runId || typeof chatId !== "string" || !chatId) return false;
    await this._ensureLoaded();
    // Each launch creates its own quick chat. An SSE completion can beat the
    // POST response. Once acknowledged, only that run (including replay) is ours.
    return this._items.some(item => item.runs.some(record =>
      record.backend === "v1" && record.threadId === chatId &&
      (record.turnId === runId ||
        (!record.turnId && record.status === "running" && !!record.pendingInput))
    ));
  }

  async save(input) {
    await this._ensureLoaded();
    return this._queueWrite(() => this._save(input));
  }

  async _save(input) {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid automation payload");
    }

    const name = typeof input.name === "string" ? input.name.trim().slice(0, 160) : "";
    if (!name) {
      throw new Error("Automation name is required");
    }

    const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
    if (!rawCwd || rawCwd.includes("\0")) {
      throw new Error("Automation workspace directory is required");
    }
    const cwd = this._validateCwd ? this._validateCwd(rawCwd) : rawCwd;

    const prompt =
      typeof input.prompt === "string" ? input.prompt.trim().slice(0, 64000) : "";
    if (!prompt) {
      throw new Error("Automation prompt is required");
    }

    const now = this._nowFn();
    const requestedId =
      typeof input.id === "string" && input.id.trim().length > 0
        ? input.id.trim().slice(0, 128)
        : null;
    const existingIndex = requestedId
      ? this._items.findIndex((it) => it.id === requestedId)
      : -1;
    const existing = existingIndex >= 0 ? this._items[existingIndex] : null;

    if (!existing && this._items.length >= MAX_AUTOMATIONS) {
      throw new Error(`Maximum of ${MAX_AUTOMATIONS} automations reached`);
    }

    const schedule = sanitizeSchedule(input.schedule ?? existing?.schedule);
    const enabled =
      input.enabled !== undefined
        ? Boolean(input.enabled)
        : existing
          ? existing.enabled
          : true;

    const sandbox = VALID_SANDBOXES.has(input.sandbox)
      ? input.sandbox
      : existing
        ? existing.sandbox
        : "workspace-write";

    const approvalPolicy = VALID_APPROVAL_POLICIES.has(input.approvalPolicy)
      ? input.approvalPolicy
      : existing
        ? existing.approvalPolicy
        : "on-request";

    let model = existing ? existing.model : null;
    if (input.model === null) {
      model = null;
    } else if (typeof input.model === "string") {
      model = input.model.trim().slice(0, 128) || null;
    }

    let effort = existing ? existing.effort : null;
    if (input.effort === null) {
      effort = null;
    } else if (typeof input.effort === "string") {
      effort = input.effort.trim().slice(0, 64) || null;
    }

    const preservedRuns = existing
      ? existing.runs.slice(0, MAX_RUNS_HISTORY)
      : [];

    const keepScheduledTime = existing?.enabled && existing.nextRunAt != null &&
      JSON.stringify(existing.schedule) === JSON.stringify(schedule);
    const nextItem = {
      id: existing ? existing.id : requestedId || generateId("auto"),
      name,
      cwd,
      prompt,
      enabled,
      schedule,
      sandbox,
      approvalPolicy,
      model,
      effort,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
      lastRunAt: existing ? existing.lastRunAt : null,
      nextRunAt: !enabled ? null : keepScheduledTime ? existing.nextRunAt : computeNextRunAt(schedule, now),
      lastStatus: existing ? existing.lastStatus : "idle",
      lastError: existing ? existing.lastError : null,
      runs: preservedRuns,
    };

    await this._commitItem(existing, nextItem);
    if (existing) this._startRetries.delete(existing);
    return cloneAutomation(nextItem);
  }

  // Pausing an existing schedule must work even when its old workspace is gone.
  // Never recreate an item from a stale renderer snapshot or replace an active run.
  async setEnabled(id, enabled) {
    await this._ensureLoaded();
    return this._queueWrite(() => this._setEnabled(id, enabled));
  }

  async _setEnabled(id, enabled) {
    const item = this._items.find((it) => it.id === id);
    if (!item || typeof enabled !== "boolean") throw new Error("Invalid automation");
    if (item.enabled === enabled) return cloneAutomation(item);
    if (enabled && this._validateCwd) this._validateCwd(item.cwd);
    const now = this._nowFn();
    await this._commitItem(item, {
      ...item, enabled, nextRunAt: enabled ? computeNextRunAt(item.schedule, now) : null, updatedAt: now,
    });
    this._startRetries.delete(item);
    return cloneAutomation(item);
  }

  async remove(id) {
    await this._ensureLoaded();
    return this._queueWrite(() => this._remove(id));
  }

  async _remove(id) {
    if (typeof id !== "string" || id.trim().length === 0) {
      return { ok: false };
    }
    const idx = this._items.findIndex((it) => it.id === id);
    if (idx === -1 || this._items[idx].lastStatus === "running") {
      return { ok: false };
    }

    await this._persist(this._items.filter((_, index) => index !== idx));
    const activeCleanup = this._activeCleanups.get(id);
    if (activeCleanup) {
      this._activeCleanups.delete(id);
      try {
        activeCleanup();
      } catch {
        // ignore
      }
    }

    this._items.splice(idx, 1);
    this._emitUpdate();
    return { ok: true };
  }

  async runNow(id) {
    await this._ensureLoaded();
    if (typeof id !== "string" || id.trim().length === 0) {
      return { ok: false, error: "Invalid automation ID" };
    }
    const item = this._items.find((it) => it.id === id);
    if (!item) {
      return { ok: false, error: "Automation not found" };
    }
    if (item.lastStatus === "running") {
      return { ok: false, error: "Automation is already running" };
    }
    return this._executeItem(item, { scheduled: false });
  }

  async _launchV1(item, record) {
    try {
      if (this._ensureBackend) {
        const ready = await this._ensureBackend();
        if (!ready.ok) throw new Error(ready.error || "Subwake backend unavailable");
      }
      const { policyPermissions } = await import("./permissions.mjs");
      const root = await fs.promises.realpath(item.cwd);
      const pathKey = (p) => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
      const { projects } = await this._v1Request("GET", "/projects");
      const project = projects.find((p) => pathKey(p.root) === pathKey(root)) ||
        await this._v1Request("POST", "/projects", { title: path.basename(root) || root, root });
      let modelId = null;
      if (item.model) {
        const { models } = await this._v1Request("GET", "/models");
        const matches = models.filter((m) => m.spec.model === item.model);
        const chosen = models.find((m) => m.id === item.model) || (matches.length === 1 && matches[0]);
        if (!chosen) throw new Error("Choose a configured, unambiguous automation model");
        modelId = chosen.id;
      }
      const permissions = policyPermissions(item.sandbox, item.approvalPolicy);
      const capabilities = await this._v1Request("GET", "/capabilities");
      const chat = await this._v1Request("POST", "/chats", {
        title: item.name, project_id: project.id, mode: "quick",
        settings: {
          model_id: modelId, effort: item.effort, permissions,
          ...(capabilities.features?.includes("global_permissions") ? { permission_ceiling: permissions } : {}),
        },
      });
      // Persist the exact request before submission so a lost reply or restart can be reconciled.
      await this._queueWrite(async () => {
        record.threadId = chat.id;
        record.pendingInput = item.prompt;
        try {
          await this._persist();
        } catch {
          // This is a local checkpoint failure, not an ambiguous POST response.
          delete record.pendingInput;
          throw new Error("Could not save automation input. No run was submitted.");
        }
      });
      await this._submitV1(record);
      this._watchV1(item, record);
      return { ok: true, run: { ...record } };
    } catch (err) {
      if (record.threadId && record.pendingInput && this._retryableV1(err)) {
        this._watchV1(item, record);
        return { ok: true, run: { ...record } };
      }
      const error = err instanceof Error ? err.message : String(err);
      await this._finishV1(item, record, "failed", null, error);
      return { ok: false, run: { ...record }, error };
    }
  }

  _retryableV1(error) {
    const status = error?.statusCode;
    return !status || status === 408 || status === 429 || status >= 500;
  }

  async _submitV1(record) {
    const run = await this._v1Request("POST", `/chats/${encodeURIComponent(record.threadId)}/runs`, {
      request_id: record.id, input: { text: record.pendingInput, files: [] },
    });
    await this._saveProgress(() => {
      record.turnId = run.id;
      delete record.pendingInput;
    });
  }

  _watchV1(item, record) {
    if (this._activeCleanups.has(item.id)) return;
    let stopped = false;
    let timer;
    const stop = () => { stopped = true; clearTimeout(timer); };
    this._activeCleanups.set(item.id, stop);
    const poll = async () => {
      try {
        if (!record.turnId) await this._submitV1(record);
        const run = await this._v1Request("GET", `/runs/${encodeURIComponent(record.turnId)}`);
        if (stopped) return;
        if (["succeeded", "failed", "cancelled"].includes(run.state)) {
          let summary = null;
          if (run.state === "succeeded") {
            const history = await this._v1Request("GET", `/chats/${encodeURIComponent(record.threadId)}/messages?limit=50`);
            summary = history.messages.slice().reverse().find((m) => m.run_id === run.id && m.item.type === "assistant" && m.item.text)?.item.text.slice(0, 500) || null;
          }
          if (!stopped) await this._finishV1(item, record, run.state === "succeeded" ? "completed" : "failed", summary, run.error || (run.state === "cancelled" ? "Run cancelled" : null));
          return;
        }
      } catch (err) {
        if (!stopped && !this._retryableV1(err)) {
          await this._finishV1(item, record, "failed", null, err.message);
          return;
        }
      }
      if (!stopped) {
        timer = setTimeout(poll, 1500);
        timer.unref?.();
      }
    };
    void poll();
  }

  async _finishV1(item, record, status, summary, error) {
    this._activeCleanups.get(item.id)?.();
    this._activeCleanups.delete(item.id);
    await this._saveProgress(() => {
      if (record.status !== "running") return;
      delete record.pendingInput;
      record.status = status;
      record.summary = summary;
      record.error = error;
      record.finishedAt = this._nowFn();
      item.lastStatus = status;
      item.lastError = error;
      item.updatedAt = record.finishedAt;
      return { title: item.name, body: summary || error || status,
        sessionId: record.threadId, page: "subwake", urgent: status === "failed" };
    });
  }

  async _prepareRun(item, scheduled) {
    const startedAt = this._nowFn();
    if (!this._items.includes(item)) return { ok: false, error: "Automation not found" };
    if (item.lastStatus === "running") return { ok: false, error: "Automation is already running" };
    if (scheduled && !this._isDue(item, startedAt)) return { ok: false, error: "Automation is no longer due" };
    const runRecord = {
      id: generateId("run"),
      ...(this._v1Request ? { backend: "v1" } : {}),
      startedAt,
      finishedAt: null,
      status: "running",
      threadId: null,
      turnId: null,
      summary: null,
      error: null,
    };

    try {
      await this._commitItem(item, {
        ...item,
        lastStatus: "running",
        lastRunAt: startedAt,
        lastError: null,
        updatedAt: startedAt,
        nextRunAt: scheduled ? computeNextRunAt(item.schedule, startedAt) : item.nextRunAt,
        runs: [runRecord, ...item.runs].slice(0, MAX_RUNS_HISTORY),
      });
    } catch (err) {
      const error = err?.code === "ENOSPC"
        ? "Not enough disk space to save the automation. It did not start."
        : "Could not save the automation. It did not start.";
      if (scheduled) {
        const previous = this._startRetries.get(item);
        this._startRetries.set(item, this._backoff(previous));
        if (!previous) this._emitNotify({ title: item.name, body: error + " Retrying automatically.",
          page: "automations", urgent: true });
      }
      return { ok: false, error };
    }
    this._startRetries.delete(item);
    return { ok: true, run: runRecord };
  }

  async _executeItem(item, { scheduled }) {
    const prepared = await this._queueWrite(() => this._prepareRun(item, scheduled));
    if (!prepared.ok) return prepared;
    const runRecord = prepared.run;
    if (this._v1Request) return this._launchV1(item, runRecord);

    let settled = false;
    let unsubscribe = null;
    let timeoutHandle = null;
    let trackedThreadId = null;
    let trackedTurnId = null;
    let accumulatedAgentText = "";

    const cleanupTracking = () => {
      if (unsubscribe) {
        const fn = unsubscribe;
        unsubscribe = null;
        try {
          fn();
        } catch {
          // ignore
        }
      }
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (this._activeCleanups.get(item.id) === cleanupTracking) {
        this._activeCleanups.delete(item.id);
      }
    };

    const finalizeRun = async ({ status, summary, error, threadId, turnId }) => {
      if (settled) return;
      settled = true;
      cleanupTracking();

      const finishedAt = this._nowFn();
      await this._saveProgress(() => {
        if (threadId && !runRecord.threadId) runRecord.threadId = threadId;
        if (turnId && !runRecord.turnId) runRecord.turnId = turnId;
        runRecord.status = status;
        runRecord.finishedAt = finishedAt;
        runRecord.summary = summary || null;
        runRecord.error = error || null;

        item.lastStatus = status;
        item.lastError = error || null;
        item.updatedAt = finishedAt;
        return {
          title: status === "completed"
            ? `Automation completed: ${item.name}`
            : `Automation failed: ${item.name}`,
          body: (status === "completed" ? summary : error) || item.prompt.slice(0, 140),
          ...(runRecord.threadId ? { threadId: runRecord.threadId } : {}),
          page: "codex",
          urgent: status === "failed",
        };
      });
    };

    try {
      if (!this._nativeClient) throw new Error("Automation backend unavailable");
      const threadParams = {
        cwd: item.cwd,
        threadSource: "automation",
        sandbox: item.sandbox,
        approvalPolicy: item.approvalPolicy,
        ...(item.model ? { model: item.model } : {}),
      };

      const threadResp = await this._nativeClient.request("thread/start", threadParams);
      const threadId =
        (threadResp &&
          typeof threadResp === "object" &&
          (typeof threadResp.threadId === "string"
            ? threadResp.threadId
            : threadResp.thread && typeof threadResp.thread.id === "string"
              ? threadResp.thread.id
              : typeof threadResp.id === "string"
                ? threadResp.id
                : null)) ||
        null;

      if (!threadId) {
        throw new Error("Native app-server did not return a threadId");
      }

      trackedThreadId = threadId;
      runRecord.threadId = threadId;

      // Subscribe BEFORE turn/start so fast synchronous/early turn/completed events are never missed
      if (typeof this._nativeClient.onEvent === "function") {
        unsubscribe = this._nativeClient.onEvent((event) => {
          if (settled || !event || typeof event !== "object") return;
          if (event.kind !== "notification") return;
          const params =
            event.params && typeof event.params === "object" ? event.params : {};

          const evThreadId =
            typeof params.threadId === "string"
              ? params.threadId
              : params.thread && typeof params.thread.id === "string"
                ? params.thread.id
                : null;
          if (evThreadId !== trackedThreadId) return;

          if (event.method === "item/agentMessage/delta") {
            const delta = typeof params.delta === "string" ? params.delta : "";
            if (delta) {
              accumulatedAgentText = (accumulatedAgentText + delta).slice(0, 4000);
            }
            return;
          }

          if (event.method === "item/completed") {
            const evItem = params.item;
            if (
              evItem &&
              typeof evItem === "object" &&
              evItem.type === "agentMessage" &&
              typeof evItem.text === "string" &&
              evItem.text.trim().length > 0
            ) {
              accumulatedAgentText = evItem.text.trim().slice(0, 4000);
            }
            return;
          }

          if (event.method === "turn/completed") {
            const turn =
              params.turn && typeof params.turn === "object" ? params.turn : null;
            const evTurnId =
              (turn && typeof turn.id === "string" ? turn.id : null) ||
              (typeof params.turnId === "string" ? params.turnId : null);

            if (trackedTurnId && evTurnId && evTurnId !== trackedTurnId) {
              return;
            }

            const turnStatus =
              (turn && typeof turn.status === "string" ? turn.status : null) ||
              (typeof params.status === "string" ? params.status : "completed");
            const rawErr = (turn && turn.error) || params.error || null;
            const errMessage =
              rawErr && typeof rawErr === "object" && typeof rawErr.message === "string"
                ? rawErr.message
                : typeof rawErr === "string" && rawErr.length > 0
                  ? rawErr
                  : turnStatus === "interrupted"
                    ? "Automation turn interrupted"
                    : turnStatus === "failed"
                      ? "Automation turn failed"
                      : null;

            const finalStatus =
              turnStatus === "failed" || turnStatus === "interrupted" || Boolean(errMessage)
                ? "failed"
                : "completed";
            const summary = extractSummaryFromTurn(turn, accumulatedAgentText);

            void finalizeRun({
              status: finalStatus,
              summary,
              error: finalStatus === "failed" ? errMessage || "Automation failed" : null,
              threadId: trackedThreadId,
              turnId: evTurnId || trackedTurnId,
            });
          }
        });
      }

      timeoutHandle = setTimeout(() => {
        void finalizeRun({
          status: "failed",
          summary: accumulatedAgentText ? accumulatedAgentText.slice(0, 300) : null,
          error: "Automation timed out waiting for turn completion",
          threadId: trackedThreadId,
          turnId: trackedTurnId,
        });
      }, this._runTimeoutMs);
      if (typeof timeoutHandle.unref === "function") {
        timeoutHandle.unref();
      }
      this._activeCleanups.set(item.id, cleanupTracking);

      const turnParams = {
        threadId,
        input: [{ type: "text", text: item.prompt }],
        ...(item.effort ? { effort: item.effort } : {}),
      };

      const turnResp = await this._nativeClient.request("turn/start", turnParams);
      const turnId =
        (turnResp &&
          typeof turnResp === "object" &&
          (typeof turnResp.turnId === "string"
            ? turnResp.turnId
            : turnResp.turn && typeof turnResp.turn.id === "string"
              ? turnResp.turn.id
              : typeof turnResp.id === "string"
                ? turnResp.id
                : null)) ||
        null;

      trackedTurnId = turnId;
      await this._saveProgress(() => {
        if (turnId) runRecord.turnId = turnId;
      });
      return { ok: true, run: { ...runRecord } };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await finalizeRun({
        status: "failed",
        summary: null,
        error: message,
        threadId: trackedThreadId,
        turnId: trackedTurnId,
      });
      return { ok: false, run: { ...runRecord }, error: message };
    }
  }
}

module.exports = {
  DEFAULT_TICK_INTERVAL_MS,
  DEFAULT_RUN_TIMEOUT_MS,
  MAX_AUTOMATIONS,
  MAX_RUNS_HISTORY,
  sanitizeSchedule,
  computeNextRunAt,
  AutomationsManager,
};
