"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_WIDTH = 1380;
const DEFAULT_HEIGHT = 880;
const MIN_WIDTH = 980;
const MIN_HEIGHT = 640;
const SAVE_DEBOUNCE_MS = 250;

function getStateFilePath(app) {
  return path.join(app.getPath("userData"), "window-state.json");
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Check whether candidate window bounds meaningfully intersect a display workArea
 * so the window titlebar and body remain reachable on an active monitor.
 */
function boundsIntersectDisplay(bounds, display) {
  if (!bounds || !display || !display.workArea) return false;
  const area = display.workArea;
  const overlapLeft = Math.max(bounds.x, area.x);
  const overlapTop = Math.max(bounds.y, area.y);
  const overlapRight = Math.min(bounds.x + bounds.width, area.x + area.width);
  const overlapBottom = Math.min(bounds.y + bounds.height, area.y + area.height);
  const overlapW = overlapRight - overlapLeft;
  const overlapH = overlapBottom - overlapTop;
  const minVisibleW = Math.min(120, bounds.width);
  const minVisibleH = Math.min(60, bounds.height);
  const titlebarReachable =
    bounds.y >= area.y - 40 && bounds.y < area.y + area.height - 40;
  return overlapW >= minVisibleW && overlapH >= minVisibleH && titlebarReachable;
}

function getDefaultWindowState(screen) {
  const primary = screen && typeof screen.getPrimaryDisplay === "function"
    ? screen.getPrimaryDisplay()
    : null;
  const area = primary && primary.workArea
    ? primary.workArea
    : { x: 0, y: 0, width: 1920, height: 1080 };

  const width = Math.max(
    Math.min(MIN_WIDTH, area.width),
    Math.min(DEFAULT_WIDTH, area.width)
  );
  const height = Math.max(
    Math.min(MIN_HEIGHT, area.height),
    Math.min(DEFAULT_HEIGHT, area.height)
  );
  const x = Math.round(area.x + (area.width - width) / 2);
  const y = Math.round(area.y + (area.height - height) / 2);

  return {
    x,
    y,
    width: Math.round(width),
    height: Math.round(height),
    maximized: false,
  };
}

function loadWindowState(app, screen) {
  const fallback = getDefaultWindowState(screen);
  try {
    const raw = fs.readFileSync(getStateFilePath(app), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return fallback;
    }

    const width = isFiniteNumber(parsed.width)
      ? Math.max(MIN_WIDTH, Math.round(parsed.width))
      : null;
    const height = isFiniteNumber(parsed.height)
      ? Math.max(MIN_HEIGHT, Math.round(parsed.height))
      : null;
    const x = isFiniteNumber(parsed.x) ? Math.round(parsed.x) : null;
    const y = isFiniteNumber(parsed.y) ? Math.round(parsed.y) : null;

    if (width === null || height === null || x === null || y === null) {
      return fallback;
    }

    const candidate = {
      x,
      y,
      width,
      height,
      maximized: Boolean(parsed.maximized),
    };

    const displays = screen && typeof screen.getAllDisplays === "function"
      ? screen.getAllDisplays()
      : [];

    if (
      displays.length > 0 &&
      !displays.some((display) => boundsIntersectDisplay(candidate, display))
    ) {
      return fallback;
    }

    return candidate;
  } catch {
    return fallback;
  }
}

function saveWindowState(app, state) {
  if (!state || typeof state !== "object") return;
  const payload = {
    x: isFiniteNumber(state.x) ? Math.round(state.x) : 0,
    y: isFiniteNumber(state.y) ? Math.round(state.y) : 0,
    width: isFiniteNumber(state.width)
      ? Math.max(MIN_WIDTH, Math.round(state.width))
      : DEFAULT_WIDTH,
    height: isFiniteNumber(state.height)
      ? Math.max(MIN_HEIGHT, Math.round(state.height))
      : DEFAULT_HEIGHT,
    maximized: Boolean(state.maximized),
  };

  const filePath = getStateFilePath(app);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const data = JSON.stringify(payload, null, 2);

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmpPath, data, "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      fs.writeFileSync(filePath, data, "utf8");
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  } catch {
    // Never throw during window move/resize/close persistence
  }
}

function trackWindowState(win, app, initialState) {
  let normalBounds = {
    x: initialState.x,
    y: initialState.y,
    width: initialState.width,
    height: initialState.height,
  };
  let saveTimer = null;

  const captureCurrentState = () => {
    if (!win || win.isDestroyed()) return null;
    const maximized = win.isMaximized();
    if (!maximized && !win.isMinimized() && !win.isFullScreen()) {
      const bounds = win.getBounds();
      if (
        isFiniteNumber(bounds.x) &&
        isFiniteNumber(bounds.y) &&
        isFiniteNumber(bounds.width) &&
        isFiniteNumber(bounds.height) &&
        bounds.width >= MIN_WIDTH &&
        bounds.height >= MIN_HEIGHT
      ) {
        normalBounds = {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
        };
      }
    }
    return {
      x: normalBounds.x,
      y: normalBounds.y,
      width: normalBounds.width,
      height: normalBounds.height,
      maximized,
    };
  };

  const flushSave = () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const state = captureCurrentState();
    if (state) {
      saveWindowState(app, state);
    }
  };

  const scheduleSave = () => {
    captureCurrentState();
    if (saveTimer) {
      clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushSave();
    }, SAVE_DEBOUNCE_MS);
  };

  win.on("resize", scheduleSave);
  win.on("move", scheduleSave);
  win.on("maximize", scheduleSave);
  win.on("unmaximize", scheduleSave);
  win.on("close", flushSave);
  win.on("closed", () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  });
}

module.exports = {
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  MIN_WIDTH,
  MIN_HEIGHT,
  boundsIntersectDisplay,
  getDefaultWindowState,
  loadWindowState,
  saveWindowState,
  trackWindowState,
};
