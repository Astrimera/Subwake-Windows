"use strict";

const path = require("node:path");
const { randomUUID } = require("node:crypto");
const {
  BrowserWindow,
  clipboard,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  nativeTheme,
  screen,
} = require("electron");

const HIDE_SHORTCUT_CANDIDATES = ["CommandOrControl+Alt+H", "CommandOrControl+Shift+H"];
const SHOW_SHORTCUT_CANDIDATES = ["CommandOrControl+Alt+S", "CommandOrControl+Shift+U"];

function formatShortcutLabel(acc) {
  return String(acc || "").replace(/CommandOrControl/g, process.platform === "darwin" ? "Cmd" : "Ctrl");
}

function registerFirstAvailable(candidates, handler) {
  for (const acc of candidates) {
    try {
      if (globalShortcut.isRegistered(acc)) globalShortcut.unregister(acc);
      if (globalShortcut.register(acc, handler)) {
        return { accelerator: acc, registered: true };
      }
    } catch {
      // Try next candidate
    }
  }
  return { accelerator: candidates[0], registered: false };
}
const EDGE_MARGIN = 12;
const DEFAULT_FADE_MS = 5000;
const MIN_FADE_MS = 3000;
const MAX_FADE_MS = 30000;
const CHAMELEON_INTERVAL_MS = 900;

function normalizeFadeMs(value) {
  if (value === 0) return 0;
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_FADE_MS;
  return Math.min(MAX_FADE_MS, Math.max(MIN_FADE_MS, Math.round(num)));
}

function buildChameleonTheme(r, g, b, busy = 0) {
  const cr = Math.max(0, Math.min(255, Math.round(r)));
  const cg = Math.max(0, Math.min(255, Math.round(g)));
  const cb = Math.max(0, Math.min(255, Math.round(b)));
  const luminance = (0.299 * cr + 0.587 * cg + 0.114 * cb) / 255;
  const isLight = luminance > 0.52;

  // Gamma-calibrated low-contrast ink: on bright/light backdrops human eyes are far more
  // sensitive to dark strokes, so keep ink very close to the backdrop color (~84% luminance).
  const inkR = isLight ? Math.round(cr * 0.84) : Math.round(cr + (255 - cr) * 0.28);
  const inkG = isLight ? Math.round(cg * 0.84) : Math.round(cg + (255 - cg) * 0.28);
  const inkB = isLight ? Math.round(cb * 0.84) : Math.round(cb + (255 - cb) * 0.28);

  return {
    r: cr,
    g: cg,
    b: cb,
    inkR,
    inkG,
    inkB,
    isLight,
    busy: Math.max(0, Math.min(1, Number(busy) || 0)),
  };
}

function fallbackTheme() {
  return nativeTheme.shouldUseDarkColors
    ? buildChameleonTheme(28, 31, 38, 0)
    : buildChameleonTheme(244, 246, 250, 0);
}

function sampleRectStats(bitmap, bw, bh, x0, y0, x1, y1) {
  const startX = Math.max(0, Math.min(bw - 1, Math.floor(x0)));
  const endX = Math.max(startX, Math.min(bw - 1, Math.ceil(x1)));
  const startY = Math.max(0, Math.min(bh - 1, Math.floor(y0)));
  const endY = Math.max(startY, Math.min(bh - 1, Math.ceil(y1)));
  const stepX = Math.max(1, Math.floor((endX - startX + 1) / 14));
  const stepY = Math.max(1, Math.floor((endY - startY + 1) / 8));

  const pixels = [];
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;

  for (let y = startY; y <= endY; y += stepY) {
    for (let x = startX; x <= endX; x += stepX) {
      const idx = (y * bw + x) * 4;
      if (idx + 2 >= bitmap.length) continue;
      // Electron NativeImage.toBitmap() uses BGRA byte order
      const b = bitmap[idx];
      const g = bitmap[idx + 1];
      const r = bitmap[idx + 2];
      pixels.push([r, g, b]);
      sumR += r;
      sumG += g;
      sumB += b;
    }
  }
  return { pixels, sumR, sumG, sumB, count: pixels.length };
}

function createStealthPlugin(ctx, initialConfig) {
  let active = true;
  let hidden = false;
  let hideShortcutAcc = HIDE_SHORTCUT_CANDIDATES[0];
  let showShortcutAcc = SHOW_SHORTCUT_CANDIDATES[0];
  let hideShortcutRegistered = false;
  let showShortcutRegistered = false;
  let lastResult = null;
  let input = null;
  let output = null;
  let timer = null;
  let chameleonTimer = null;
  let sampling = false;
  let hovering = false;
  let config = {
    contentProtection:
      typeof initialConfig?.contentProtection === "boolean"
        ? initialConfig.contentProtection
        : true,
    fadeMs:
      initialConfig?.fadeMs !== undefined
        ? normalizeFadeMs(initialConfig.fadeMs)
        : DEFAULT_FADE_MS,
  };
  const pending = new Set();
  const page = path.join(__dirname, "stealth.html");
  const preload = path.join(__dirname, "stealthPreload.cjs");

  const stopTimer = () => {
    clearTimeout(timer);
    timer = null;
  };

  const stopChameleon = () => {
    clearInterval(chameleonTimer);
    chameleonTimer = null;
  };

  const getState = () => ({
    connected: active,
    enabled: active && !hidden,
    hidden: active && hidden,
    hideShortcut: formatShortcutLabel(hideShortcutAcc),
    showShortcut: formatShortcutLabel(showShortcutAcc),
    hideShortcutRegistered,
    showShortcutRegistered,
    hasLastResult: Boolean(lastResult),
    contentProtection: config.contentProtection,
    fadeMs: config.fadeMs,
  });

  const emitState = () => {
    ctx.emit("state", getState());
  };

  const emitPending = () => {
    if (input && !input.isDestroyed() && !input.webContents.isDestroyed()) {
      input.webContents.send("stealth:pending", {
        count: pending.size,
        hasLastResult: Boolean(lastResult),
      });
    }
  };

  const pushTheme = (win, theme) => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send("stealth:theme", theme);
    }
  };

  async function syncChameleonColors() {
    if (!active || hidden || sampling) return;
    const targets = [];
    if (input && !input.isDestroyed() && input.isVisible()) {
      targets.push({ win: input, kind: "input" });
    }
    if (output && !output.isDestroyed() && output.isVisible()) {
      targets.push({ win: output, kind: "output" });
    }
    if (targets.length === 0) return;

    sampling = true;
    try {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 320, height: 180 },
      });
      if (!active || !sources.length) return;

      const source =
        sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
      const size = source.thumbnail.getSize();
      if (!size.width || !size.height) return;
      const bitmap = source.thumbnail.toBitmap();
      const scaleX = size.width / display.bounds.width;
      const scaleY = size.height / display.bounds.height;

      for (const { win, kind } of targets) {
        if (win.isDestroyed()) continue;
        const b = win.getBounds();
        const relX = b.x - display.bounds.x;
        const relY = b.y - display.bounds.y;

        let samples = [];
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;

        if (config.contentProtection) {
          // Content protection excludes the stealth window from screen capture,
          // allowing exact sampling of the true pixels directly behind the window.
          const inner = sampleRectStats(
            bitmap,
            size.width,
            size.height,
            relX * scaleX,
            relY * scaleY,
            (relX + b.width) * scaleX,
            (relY + b.height) * scaleY
          );
          samples = inner.pixels;
          sumR = inner.sumR;
          sumG = inner.sumG;
          sumB = inner.sumB;
        } else {
          const topBand = sampleRectStats(
            bitmap,
            size.width,
            size.height,
            relX * scaleX,
            (relY - 12) * scaleY,
            (relX + b.width) * scaleX,
            (relY - 2) * scaleY
          );
          const sideBand =
            kind === "input"
              ? sampleRectStats(
                  bitmap,
                  size.width,
                  size.height,
                  (relX - 12) * scaleX,
                  relY * scaleY,
                  (relX - 2) * scaleX,
                  (relY + b.height) * scaleY
                )
              : sampleRectStats(
                  bitmap,
                  size.width,
                  size.height,
                  (relX + b.width + 2) * scaleX,
                  relY * scaleY,
                  (relX + b.width + 12) * scaleX,
                  (relY + b.height) * scaleY
                );
          samples = [...topBand.pixels, ...sideBand.pixels];
          sumR = topBand.sumR + sideBand.sumR;
          sumG = topBand.sumG + sideBand.sumG;
          sumB = topBand.sumB + sideBand.sumB;
        }

        if (samples.length > 0) {
          const meanR = sumR / samples.length;
          const meanG = sumG / samples.length;
          const meanB = sumB / samples.length;
          let diffSum = 0;
          for (const [pr, pg, pb] of samples) {
            diffSum +=
              (Math.abs(pr - meanR) + Math.abs(pg - meanG) + Math.abs(pb - meanB)) / 3;
          }
          const busy = Math.min(1, diffSum / samples.length / 42);
          pushTheme(win, buildChameleonTheme(meanR, meanG, meanB, busy));
        }
      }
    } catch {
      const fb = fallbackTheme();
      for (const { win } of targets) pushTheme(win, fb);
    } finally {
      sampling = false;
    }
  }

  const startChameleon = () => {
    stopChameleon();
    void syncChameleonColors();
    chameleonTimer = setInterval(() => {
      void syncChameleonColors();
    }, CHAMELEON_INTERVAL_MS);
  };

  const getWindowBounds = (kind) => {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = Math.min(kind === "input" ? 320 : 400, Math.max(200, area.width - EDGE_MARGIN * 2));
    const height = Math.min(kind === "input" ? 78 : 260, Math.max(60, area.height - EDGE_MARGIN * 2));
    const x = kind === "input"
      ? area.x + area.width - width - EDGE_MARGIN
      : area.x + EDGE_MARGIN;
    const y = area.y + area.height - height - EDGE_MARGIN;
    return { x, y, width, height };
  };

  const repositionWindow = (win, kind) => {
    if (!win || win.isDestroyed()) return;
    win.setBounds(getWindowBounds(kind));
  };

  const applyContentProtection = () => {
    for (const win of [input, output]) {
      if (win && !win.isDestroyed()) {
        try {
          win.setContentProtection(Boolean(config.contentProtection));
        } catch {
          // Ignore if unsupported
        }
      }
    }
  };

  const scheduleHide = () => {
    stopTimer();
    if (config.fadeMs === 0) return;
    if (!hovering && output && !output.isDestroyed()) {
      timer = setTimeout(() => {
        if (output && !output.isDestroyed()) output.hide();
      }, config.fadeMs);
    }
  };

  function createWindow(kind) {
    const bounds = getWindowBounds(kind);
    const win = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      focusable: kind === "input",
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      transparent: true,
      backgroundColor: "#00000000",
      webPreferences: {
        preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.setAlwaysOnTop(true, "floating");
    try {
      win.setContentProtection(Boolean(config.contentProtection));
    } catch {
      // Ignore if unsupported
    }
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.once("did-finish-load", () => {
      pushTheme(win, fallbackTheme());
      void syncChameleonColors();
    });
    if (kind === "input") {
      win.on("focus", () => {
        void syncChameleonColors();
      });
    }
    void win.loadFile(page, { query: { kind } });
    return win;
  }

  function trustedAux(event, win) {
    return (
      active &&
      win &&
      !win.isDestroyed() &&
      event.sender === win.webContents &&
      event.senderFrame === win.webContents.mainFrame
    );
  }

  function showResult(text) {
    if (!output || output.isDestroyed()) return;
    const win = output;
    const show = () => {
      if (!active || output !== win || win.isDestroyed()) return;
      lastResult = text;
      if (hidden) {
        emitPending();
        emitState();
        return;
      }
      repositionWindow(win, "output");
      win.webContents.send("stealth:display", { text, fadeMs: config.fadeMs });
      win.showInactive();
      void syncChameleonColors();
      scheduleHide();
      emitPending();
      emitState();
    };
    if (win.webContents.isLoading()) win.webContents.once("did-finish-load", show);
    else show();
  }

  function hideAll() {
    if (!active) return;
    hidden = true;
    stopTimer();
    stopChameleon();
    hovering = false;
    for (const win of [input, output]) {
      if (win && !win.isDestroyed()) win.hide();
    }
    emitState();
  }

  function showInputOnly() {
    if (!active) return;
    hidden = false;
    if (input && !input.isDestroyed()) {
      repositionWindow(input, "input");
      input.show();
      input.moveTop();
      input.focus();
    }
    startChameleon();
    emitPending();
    emitState();
  }

  function applyConfigPatch(patch) {
    if (!patch || typeof patch !== "object") return;
    if (typeof patch.contentProtection === "boolean") {
      config.contentProtection = patch.contentProtection;
      applyContentProtection();
    }
    if (patch.fadeMs !== undefined) {
      config.fadeMs = normalizeFadeMs(patch.fadeMs);
      if (output && !output.isDestroyed() && output.isVisible()) {
        if (config.fadeMs === 0) stopTimer();
        else if (!hovering) scheduleHide();
      }
    }
  }

  const handleSubmit = (event, payload) => {
    if (
      !trustedAux(event, input) ||
      !payload ||
      typeof payload.text !== "string" ||
      payload.text.length > 10000 ||
      !Array.isArray(payload.files) ||
      payload.files.length > 20 ||
      payload.files.some(
        (file) =>
          typeof file !== "string" ||
          file.length > 32767 ||
          file.includes("\0") ||
          !path.isAbsolute(file)
      ) ||
      (!payload.text.trim() && payload.files.length === 0) ||
      pending.size >= 100
    ) {
      return { ok: false };
    }
    const id = randomUUID();
    pending.add(id);
    emitPending();
    ctx.emit("message", { id, text: payload.text, files: payload.files });
    return { ok: true };
  };

  const handleCopy = (event, text) => {
    if (!trustedAux(event, output) || typeof text !== "string" || text.length > 100000) {
      return { ok: false };
    }
    clipboard.writeText(text);
    return { ok: true };
  };

  const onHover = (event, value) => {
    if (!trustedAux(event, output) || typeof value !== "boolean") return;
    hovering = value;
    if (hovering) stopTimer();
    else scheduleHide();
  };

  const onDismiss = (event) => {
    if (!trustedAux(event, output)) return;
    stopTimer();
    hovering = false;
    if (output && !output.isDestroyed()) output.hide();
  };

  const onReplay = (event) => {
    if (!trustedAux(event, input) || !lastResult) return;
    showResult(lastResult);
  };

  const onClose = (event) => {
    if (trustedAux(event, input)) hideAll();
  };

  ipcMain.handle("stealth:submit", handleSubmit);
  ipcMain.handle("stealth:copy", handleCopy);
  ipcMain.on("stealth:hover", onHover);
  ipcMain.on("stealth:dismiss", onDismiss);
  ipcMain.on("stealth:replay", onReplay);
  ipcMain.on("stealth:close", onClose);

  const hideReg = registerFirstAvailable(HIDE_SHORTCUT_CANDIDATES, () => {
    if (!active) return;
    hideAll();
  });
  hideShortcutAcc = hideReg.accelerator;
  hideShortcutRegistered = hideReg.registered;

  const showReg = registerFirstAvailable(SHOW_SHORTCUT_CANDIDATES, () => {
    if (!active) return;
    showInputOnly();
  });
  showShortcutAcc = showReg.accelerator;
  showShortcutRegistered = showReg.registered;

  input = createWindow("input");
  output = createWindow("output");
  input.once("ready-to-show", () => {
    if (active && !hidden && input && !input.isDestroyed()) {
      input.show();
      emitPending();
      startChameleon();
    }
  });

  return {
    getState,
    invoke(action, payload) {
      switch (action) {
        case "status":
          return getState();
        case "configure":
          applyConfigPatch(payload);
          emitState();
          return getState();
        case "show":
          showInputOnly();
          return getState();
        case "hide":
          hideAll();
          return getState();
        case "replay":
          if (!lastResult) return { ok: false };
          if (hidden) showInputOnly();
          showResult(lastResult);
          return { ok: true };
        case "result": {
          if (
            !payload ||
            typeof payload.id !== "string" ||
            !pending.has(payload.id) ||
            typeof payload.text !== "string" ||
            payload.text.length > 100000
          ) {
            return { ok: false };
          }
          pending.delete(payload.id);
          emitPending();
          if (!output || output.isDestroyed()) return { ok: false };
          if (hidden) {
            lastResult = payload.text;
            emitPending();
            emitState();
          } else {
            showResult(payload.text);
          }
          return { ok: true };
        }
        default:
          throw new Error(`Unknown stealth plugin action: ${action}`);
      }
    },
    deactivate() {
      if (!active) return;
      active = false;
      hidden = false;
      lastResult = null;
      pending.clear();
      stopTimer();
      stopChameleon();
      hovering = false;
      if (hideShortcutRegistered && hideShortcutAcc) {
        try {
          globalShortcut.unregister(hideShortcutAcc);
        } catch {
          // Ignore
        }
        hideShortcutRegistered = false;
      }
      if (showShortcutRegistered && showShortcutAcc) {
        try {
          globalShortcut.unregister(showShortcutAcc);
        } catch {
          // Ignore
        }
        showShortcutRegistered = false;
      }
      ipcMain.removeHandler("stealth:submit");
      ipcMain.removeHandler("stealth:copy");
      ipcMain.removeListener("stealth:hover", onHover);
      ipcMain.removeListener("stealth:dismiss", onDismiss);
      ipcMain.removeListener("stealth:replay", onReplay);
      ipcMain.removeListener("stealth:close", onClose);
      for (const win of [input, output]) {
        if (win && !win.isDestroyed()) win.destroy();
      }
      input = null;
      output = null;
    },
  };
}

module.exports = {
  activate(ctx, initialConfig) {
    return createStealthPlugin(ctx, initialConfig);
  },
};
