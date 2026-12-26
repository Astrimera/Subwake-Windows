"use strict";

/**
 * Subwake Built-in Chromium Browser Engine.
 *
 * Provides a full-featured, isolated Chromium browser inside Subwake Electron
 * (`persist:subwake-browser` partition) with:
 * - Multi-tab BrowserWindow + WebContentsView UI (tabs, address bar, back/forward/reload,
 *   DevTools, live AI-control status indicator, seamless human takeover anytime)
 * - Trusted hardware-level input events (`webContents.sendInputEvent` + CDP `Input.*` ->
 *   `isTrusted === true` for mouse move, click, double/right click, drag-and-drop, smooth
 *   wheel scroll, keyboard shortcuts, and native text input)
 * - Default first-principles Newtonian & biomechanical human mouse trajectories (`humanTrajectory.cjs`)
 *   with subtle non-blocking visual cursor overlay so the user can watch AI interact in real time
 * - High-efficiency agent-first perception: fast structured DOM/A11y interactive snapshots
 *   with stable `@e1..@eN` element refs (<30ms, zero screenshot tokens needed for 90% of steps),
 *   compound `batch` multi-step execution, event-driven `wait_for`, `eval_js`, `network` /
 *   `console` / `cookies` / `set_input_files`, plus optional Set-of-Marks annotated `screenshot`
 * - Loopback-only Bearer-authenticated HTTP JSON RPC server advertised via
 *   `<dataDir>/browser-runtime.json` so `subwake-backend` (both Subwake & Codex agents)
 *   has full programmatic access.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { Script } = require("node:vm");
const { assertSafeLocalPathString } = require("./localPathSafety.cjs");
const {
  createMousePersona,
  buildHumanMousePath,
  buildHumanDragPath,
  buildHumanDwellTremor,
  buildPostClickRelaxDrift,
  buildHumanScrollChunks,
  buildHumanScrollFlicks,
  buildHumanTypingDelays,
  pickHumanPointInRect,
  sampleHumanClickTimings,
  sampleHumanKeyHoldMs,
  sampleHumanPauseMs,
  sampleLognormal,
  clamp,
} = require("./humanTrajectory.cjs");

const PARTITION_NAME = "persist:subwake-browser";
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const MIN_LOGICAL_WIDTH = 640;
const MAX_LOGICAL_WIDTH = 2560;
const MIN_LOGICAL_HEIGHT = 480;
const MAX_LOGICAL_HEIGHT = 1600;
const MIN_ZOOM_FACTOR = 0.25;
const MAX_ZOOM_FACTOR = 4.0;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_NETWORK_ENTRIES = 120;
const MAX_CONSOLE_ENTRIES = 120;
const MAX_DOWNLOAD_ENTRIES = 50;
const MAX_BATCH_ACTIONS = 30;
const RUNTIME_FILENAME = "browser-runtime.json";
const WINDOWS_RESERVED_BASENAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

function sanitizeDownloadFilename(rawFilename) {
  const leaf = path.basename(String(rawFilename || "").replace(/\\/g, "/")).trim();
  let cleaned = leaf
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = "download.bin";
  }
  let ext = path.extname(cleaned);
  let stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
  if (!stem) {
    stem = "download";
  }
  if (ext.length > 24) {
    ext = ext.slice(0, 24);
  }
  if (stem.length > 140) {
    stem = stem.slice(0, 140).replace(/[. ]+$/g, "") || "download";
  }
  if (WINDOWS_RESERVED_BASENAMES.has(stem.toUpperCase())) {
    stem = `_${stem}`;
  }
  return `${stem}${ext}`;
}

function resolveSafeDownloadPath(downloadDir, rawFilename, reservedPaths = null, fsModule = fs) {
  const targetDir = path.resolve(String(downloadDir || "."));
  fsModule.mkdirSync(targetDir, { recursive: true });
  const safeName = sanitizeDownloadFilename(rawFilename);
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  const isTaken = (candidate) => {
    const key = candidate.toLowerCase();
    if (reservedPaths && reservedPaths.has(key)) return true;
    try {
      return fsModule.existsSync(candidate);
    } catch {
      return false;
    }
  };
  let candidate = path.join(targetDir, safeName);
  if (isTaken(candidate)) {
    let found = null;
    for (let i = 1; i <= 999; i += 1) {
      const next = path.join(targetDir, `${stem} (${i})${ext}`);
      if (!isTaken(next)) {
        found = next;
        break;
      }
    }
    candidate = found || path.join(targetDir, `${stem}-${Date.now()}${ext}`);
  }
  if (reservedPaths) {
    reservedPaths.add(candidate.toLowerCase());
  }
  return candidate;
}

function gcdInt(a, b) {
  let x = Math.abs(Math.round(a)) || 1;
  let y = Math.abs(Math.round(b)) || 1;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function normalizeLogicalViewport(width, height) {
  const rawW = Number(width);
  const rawH = Number(height);
  const w = Number.isFinite(rawW) && rawW > 0 ? Math.round(rawW) : DEFAULT_WIDTH;
  const h = Number.isFinite(rawH) && rawH > 0 ? Math.round(rawH) : DEFAULT_HEIGHT;
  return {
    width: clamp(w, MIN_LOGICAL_WIDTH, MAX_LOGICAL_WIDTH),
    height: clamp(h, MIN_LOGICAL_HEIGHT, MAX_LOGICAL_HEIGHT),
  };
}

/**
 * Fits a canonical logical viewport (e.g. 1280x800) inside an arbitrary host stage
 * rectangle (standalone page or narrow sidebar dock) while preserving the exact
 * aspect ratio. Snaps to clean integer ratio steps when losing <4% area so
 * `bounds / zoomFactor` lands on exact logical CSS pixels even under 125%/150% DPI.
 */
function computeFittedViewportBounds(stage, logical) {
  const norm = normalizeLogicalViewport(logical?.width, logical?.height);
  const logicalW = norm.width;
  const logicalH = norm.height;
  const stageX = Math.max(0, Math.round(Number(stage?.x) || 0));
  const stageY = Math.max(0, Math.round(Number(stage?.y) || 0));
  const stageW = Math.max(80, Math.round(Number(stage?.width) || logicalW));
  const stageH = Math.max(80, Math.round(Number(stage?.height) || logicalH));

  const rawScale = Math.min(stageW / logicalW, stageH / logicalH);
  let fitW = Math.max(80, Math.floor(logicalW * rawScale));
  let fitH = Math.max(80, Math.floor(logicalH * rawScale));

  const g = gcdInt(logicalW, logicalH);
  const unitW = logicalW / g;
  const unitH = logicalH / g;
  let snapW = unitW;
  let snapH = unitH;
  if (unitW <= 16 && unitH <= 16) {
    const mult = unitW <= 8 && unitH <= 8 ? 4 : 2;
    if (Math.floor(stageW / (unitW * mult)) >= 1 && Math.floor(stageH / (unitH * mult)) >= 1) {
      snapW = unitW * mult;
      snapH = unitH * mult;
    }
  }
  const maxStepCount = Math.min(Math.floor(stageW / snapW), Math.floor(stageH / snapH));
  if (maxStepCount >= 1) {
    const candW = maxStepCount * snapW;
    const candH = maxStepCount * snapH;
    if (candW >= fitW * 0.96 && candH >= fitH * 0.96) {
      fitW = candW;
      fitH = candH;
    } else if (snapW !== unitW) {
      const fineCount = Math.min(Math.floor(stageW / unitW), Math.floor(stageH / unitH));
      if (fineCount >= 1 && fineCount * unitW >= fitW * 0.96 && fineCount * unitH >= fitH * 0.96) {
        fitW = fineCount * unitW;
        fitH = fineCount * unitH;
      }
    }
  }

  const scale = clamp(fitW / logicalW, MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR);
  const x = stageX + Math.floor((stageW - fitW) / 2);
  const y = stageY + Math.floor((stageH - fitH) / 2);

  return {
    x,
    y,
    width: fitW,
    height: fitH,
    scale,
    logicalWidth: logicalW,
    logicalHeight: logicalH,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * High-precision deadline wait that avoids Windows 15.6ms `setTimeout` timer-tick
 * bursting while keeping the Node/Electron event loop responsive. Enforces a
 * minimum monotonic gap (`minGapMs`) between consecutive dispatched input events.
 */
async function preciseWaitUntil(deadlineMs, minGapMs = 0, lastEventAt = 0) {
  const target = Math.max(deadlineMs, lastEventAt > 0 ? lastEventAt + minGapMs : 0);
  while (true) {
    const remaining = target - performance.now();
    if (remaining <= 0.6) break;
    if (remaining >= 18) {
      await sleep(Math.floor(remaining - 14));
    } else {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

function withTimeout(promise, ms, label = "Operation timed out") {
  const limit = Math.max(50, Number(ms) || 10000);
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} after ${limit}ms`)), limit);
      if (typeof timer.unref === "function") timer.unref();
    }),
  ]);
}

// Choose the wrapper by syntax before sending any code to the page. A runtime
// rejection can occur after a click or submission and must never trigger replay.
function wrapPageScript(source, awaitPromise) {
  const first = awaitPromise
    ? `(async () => { return (\n${source}\n); })()`
    : `(() => {\n${source}\n})()`;
  try {
    // Parse only. The source must execute exclusively in its browser tab.
    new Script(first);
    return first;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return `(async () => {\n${source}\n})()`;
  }
}

function execJs(wc, script, userGesture = true, timeoutMs = 12000) {
  if (!wc || wc.isDestroyed()) {
    return Promise.reject(new Error("Tab webContents was destroyed"));
  }
  return withTimeout(
    wc.executeJavaScript(script, userGesture),
    timeoutMs,
    "Built-in browser script evaluation timed out"
  );
}

function cdpCommand(dbg, method, params = {}, timeoutMs = 6000) {
  return withTimeout(
    dbg.sendCommand(method, params),
    timeoutMs,
    `CDP ${method} timed out`
  );
}

function normalizeUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "about:blank";
  if (/^(https?|about):/i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new Error(`Unsupported URL scheme in built-in browser: ${trimmed.slice(0, 32)}`);
  }
  return `https://${trimmed}`;
}

function buildCleanUserAgent(rawUa) {
  const base = String(rawUa || "");
  if (!base) return "";
  return base
    .replace(/\s*Electron\/[^\s]+/gi, "")
    .replace(/\s*subwake(?:-desktop|app)?\/[^\s]+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function normalizeLanguageTag(rawTag) {
  const cleaned = String(rawTag || "")
    .trim()
    .replace(/_/g, "-");
  if (!cleaned) return "";
  const parts = cleaned.split("-").filter(Boolean);
  if (parts.length === 0) return "";
  const lang = parts[0].toLowerCase();
  if (!/^[a-z]{2,3}$/.test(lang)) return "";
  if (parts.length === 1) return lang;
  // Normalize BCP-47 script-bearing tags such as zh-Hans-CN -> zh-CN, zh-Hant-TW -> zh-TW
  const last = parts[parts.length - 1];
  if (/^[a-z]{2}$/i.test(last)) {
    return `${lang}-${last.toUpperCase()}`;
  }
  if (parts.length >= 2 && /^hans$/i.test(parts[1])) return `${lang}-CN`;
  if (parts.length >= 2 && /^hant$/i.test(parts[1])) return `${lang}-TW`;
  return lang;
}

function buildAcceptLanguageHeader(preferredLanguages) {
  const rawList = Array.isArray(preferredLanguages)
    ? preferredLanguages
    : typeof preferredLanguages === "string"
      ? preferredLanguages.split(",")
      : [];
  const ordered = [];
  const seen = new Set();
  const pushTag = (tag) => {
    const norm = normalizeLanguageTag(tag.split(";")[0]);
    if (!norm) return;
    const key = norm.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      ordered.push(norm);
    }
    const base = norm.includes("-") ? norm.split("-")[0] : "";
    if (base && !seen.has(base)) {
      seen.add(base);
      ordered.push(base);
    }
  };
  for (const item of rawList) {
    pushTag(item);
    if (ordered.length >= 6) break;
  }
  if (ordered.length === 0) {
    pushTag("en-US");
  }
  if (!seen.has("en") && ordered.length < 6) {
    pushTag("en-US");
  }
  const capped = ordered.slice(0, 6);
  return capped
    .map((tag, idx) => {
      if (idx === 0) return tag;
      const q = Math.max(0.1, Number((1 - idx * 0.1).toFixed(1)));
      return `${tag};q=${q}`;
    })
    .join(",");
}

function extractChromeVersion(rawUa, explicitVersion) {
  const fromExplicit = String(explicitVersion || "").trim();
  if (/^\d+(?:\.\d+){0,3}$/.test(fromExplicit)) return fromExplicit;
  const uaMatch = String(rawUa || "").match(/Chrome\/(\d+(?:\.\d+){0,3})/i);
  if (uaMatch) return uaMatch[1];
  const procChrome = typeof process !== "undefined" && process.versions ? String(process.versions.chrome || "").trim() : "";
  if (/^\d+(?:\.\d+){0,3}$/.test(procChrome)) return procChrome;
  return "";
}

/**
 * Strip any Electron/Subwake brand entries from `Sec-CH-UA` / `Sec-CH-UA-Full-Version-List`
 * while keeping the real embedded Chromium version aligned with `User-Agent`.
 */
function buildCleanSecChUa(rawHeader, { fullVersion = false, chromeVersion = "" } = {}) {
  const raw = String(rawHeader || "").trim();
  const resolvedVersion = extractChromeVersion("", chromeVersion);
  const major = resolvedVersion ? resolvedVersion.split(".")[0] : "";
  const full = resolvedVersion || (major ? `${major}.0.0.0` : "");
  const targetVer = fullVersion ? full : major;

  const entries = [];
  const itemRe = /"([^"]+)"\s*;\s*v="([^"]*)"/g;
  let m;
  while ((m = itemRe.exec(raw)) !== null) {
    const brand = m[1];
    const ver = m[2];
    if (/electron|subwake/i.test(brand)) continue;
    if (brand === "Chromium" && targetVer) {
      entries.push(`"Chromium";v="${targetVer}"`);
    } else {
      entries.push(`"${brand}";v="${ver}"`);
    }
  }
  const hasChromium = entries.some((e) => e.startsWith('"Chromium";'));
  if (!hasChromium && targetVer) {
    entries.push(`"Chromium";v="${targetVer}"`);
  }
  if (entries.length === 0) {
    if (!targetVer) return raw;
    return fullVersion
      ? `"Not:A-Brand";v="8.0.0.0", "Chromium";v="${full}"`
      : `"Not:A-Brand";v="8", "Chromium";v="${major}"`;
  }
  return entries.join(", ");
}

function detectHumanVerificationChallenge({ url = "", title = "", text = "", signals = null } = {}) {
  const safeUrl = String(url || "");
  const safeTitle = String(title || "");
  const safeText = String(text || "");
  const lowUrl = safeUrl.toLowerCase();
  const lowTitle = safeTitle.toLowerCase();
  const lowText = safeText.toLowerCase();
  const sig = signals && typeof signals === "object" ? signals : {};
  const iframeSrcs = Array.isArray(sig.iframe_srcs)
    ? sig.iframe_srcs.map((s) => String(s || "").toLowerCase())
    : [];

  let provider = null;
  if (
    sig.has_turnstile ||
    sig.has_cf_challenge ||
    iframeSrcs.some((s) => s.includes("challenges.cloudflare.com")) ||
    lowUrl.includes("/cdn-cgi/challenge-platform") ||
    ((lowTitle.includes("just a moment") ||
      lowTitle.includes("attention required") ||
      lowTitle.includes("请稍候")) &&
      (lowText.includes("cloudflare") ||
        lowText.includes("verify you are human") ||
        lowText.includes("checking your browser") ||
        lowText.includes("验证您是真人") ||
        lowText.includes("ray id")))
  ) {
    provider = "cloudflare_turnstile";
  } else if (
    sig.has_recaptcha ||
    iframeSrcs.some((s) => s.includes("google.com/recaptcha") || s.includes("recaptcha.net/recaptcha"))
  ) {
    provider = "recaptcha";
  } else if (sig.has_hcaptcha || iframeSrcs.some((s) => s.includes("hcaptcha.com"))) {
    provider = "hcaptcha";
  } else if (
    sig.has_arkose ||
    iframeSrcs.some((s) => s.includes("arkoselabs.com") || s.includes("funcaptcha.com"))
  ) {
    provider = "arkose";
  } else if (
    sig.has_aws_waf ||
    iframeSrcs.some((s) => s.includes("captcha.awswaf.com") || s.includes("token.awswaf.com"))
  ) {
    provider = "aws_waf";
  } else if (
    safeText.length > 0 &&
    safeText.length < 1800 &&
    (lowText.includes("verify you are human") ||
      lowText.includes("please verify you are a human") ||
      lowText.includes("complete the security check") ||
      lowText.includes("human verification") ||
      lowText.includes("请完成人机验证") ||
      lowText.includes("请完成安全验证") ||
      lowText.includes("验证您是真人"))
  ) {
    provider = "challenge";
  }

  if (!provider) return null;
  return {
    required: true,
    kind: "human_verification",
    provider,
    message:
      "This page presents a human verification challenge. The built-in browser has been brought to the foreground for the user to complete it manually. Do not attempt to click, solve, or bypass the challenge.",
  };
}

function resolvePermissionOrigin(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return parsed.origin;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]")
    ) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeModifiers(mods) {
  if (!Array.isArray(mods)) return [];
  const out = [];
  for (const m of mods) {
    const low = String(m || "").trim().toLowerCase();
    if (low === "ctrl" || low === "control") out.push("control");
    else if (low === "shift") out.push("shift");
    else if (low === "alt" || low === "option") out.push("alt");
    else if (low === "meta" || low === "cmd" || low === "command" || low === "super") out.push("meta");
  }
  return [...new Set(out)];
}

function cdpModifierBitmask(mods) {
  let mask = 0;
  for (const m of mods) {
    if (m === "alt") mask |= 1;
    else if (m === "control") mask |= 2;
    else if (m === "meta") mask |= 4;
    else if (m === "shift") mask |= 8;
  }
  return mask;
}

const KEY_DEFINITIONS = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, electronKey: "Return", text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, electronKey: "Return", text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9, electronKey: "Tab" },
  escape: { key: "Escape", code: "Escape", keyCode: 27, electronKey: "Escape" },
  esc: { key: "Escape", code: "Escape", keyCode: 27, electronKey: "Escape" },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8, electronKey: "Backspace" },
  delete: { key: "Delete", code: "Delete", keyCode: 46, electronKey: "Delete" },
  space: { key: " ", code: "Space", keyCode: 32, electronKey: "Space", text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, electronKey: "Space", text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38, electronKey: "Up" },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38, electronKey: "Up" },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40, electronKey: "Down" },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40, electronKey: "Down" },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, electronKey: "Left" },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, electronKey: "Left" },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39, electronKey: "Right" },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39, electronKey: "Right" },
  home: { key: "Home", code: "Home", keyCode: 36, electronKey: "Home" },
  end: { key: "End", code: "End", keyCode: 35, electronKey: "End" },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33, electronKey: "PageUp" },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34, electronKey: "PageDown" },
  insert: { key: "Insert", code: "Insert", keyCode: 45, electronKey: "Insert" },
  f1: { key: "F1", code: "F1", keyCode: 112, electronKey: "F1" },
  f2: { key: "F2", code: "F2", keyCode: 113, electronKey: "F2" },
  f3: { key: "F3", code: "F3", keyCode: 114, electronKey: "F3" },
  f4: { key: "F4", code: "F4", keyCode: 115, electronKey: "F4" },
  f5: { key: "F5", code: "F5", keyCode: 116, electronKey: "F5" },
  f6: { key: "F6", code: "F6", keyCode: 117, electronKey: "F6" },
  f7: { key: "F7", code: "F7", keyCode: 118, electronKey: "F7" },
  f8: { key: "F8", code: "F8", keyCode: 119, electronKey: "F8" },
  f9: { key: "F9", code: "F9", keyCode: 120, electronKey: "F9" },
  f10: { key: "F10", code: "F10", keyCode: 121, electronKey: "F10" },
  f11: { key: "F11", code: "F11", keyCode: 122, electronKey: "F11" },
  f12: { key: "F12", code: "F12", keyCode: 123, electronKey: "F12" },
};

const PUNCTUATION_KEY_DEFS = {
  ";": { code: "Semicolon", keyCode: 186 },
  ":": { code: "Semicolon", keyCode: 186 },
  "=": { code: "Equal", keyCode: 187 },
  "+": { code: "Equal", keyCode: 187 },
  ",": { code: "Comma", keyCode: 188 },
  "<": { code: "Comma", keyCode: 188 },
  "-": { code: "Minus", keyCode: 189 },
  _: { code: "Minus", keyCode: 189 },
  ".": { code: "Period", keyCode: 190 },
  ">": { code: "Period", keyCode: 190 },
  "/": { code: "Slash", keyCode: 191 },
  "?": { code: "Slash", keyCode: 191 },
  "`": { code: "Backquote", keyCode: 192 },
  "~": { code: "Backquote", keyCode: 192 },
  "[": { code: "BracketLeft", keyCode: 219 },
  "{": { code: "BracketLeft", keyCode: 219 },
  "\\": { code: "Backslash", keyCode: 220 },
  "|": { code: "Backslash", keyCode: 220 },
  "]": { code: "BracketRight", keyCode: 221 },
  "}": { code: "BracketRight", keyCode: 221 },
  "'": { code: "Quote", keyCode: 222 },
  '"': { code: "Quote", keyCode: 222 },
  "!": { code: "Digit1", keyCode: 49 },
  "@": { code: "Digit2", keyCode: 50 },
  "#": { code: "Digit3", keyCode: 51 },
  "$": { code: "Digit4", keyCode: 52 },
  "%": { code: "Digit5", keyCode: 53 },
  "^": { code: "Digit6", keyCode: 54 },
  "&": { code: "Digit7", keyCode: 55 },
  "*": { code: "Digit8", keyCode: 56 },
  "(": { code: "Digit9", keyCode: 57 },
  ")": { code: "Digit0", keyCode: 48 },
};

function resolveKeySpec(rawKey) {
  const s = String(rawKey || "");
  if (!s) throw new Error("key is required");
  const preset = KEY_DEFINITIONS[s.toLowerCase()];
  if (preset) return preset;
  if (s.length === 1) {
    const upper = s.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(s);
    if (isLetter || isDigit) {
      return {
        key: s,
        code: isLetter ? `Key${upper}` : `Digit${s}`,
        keyCode: upper.charCodeAt(0),
        electronKey: s,
        text: s,
      };
    }
    const punct = PUNCTUATION_KEY_DEFS[s];
    return {
      key: s,
      code: punct ? punct.code : "",
      keyCode: punct ? punct.keyCode : 0,
      electronKey: s,
      text: s,
    };
  }
  return {
    key: s,
    code: s,
    keyCode: 0,
    electronKey: s,
    text: undefined,
  };
}

/**
 * In-page JavaScript scanner executed during `snapshot` to extract compact interactive
 * elements with stable `@e1..@eN` refs, bounding boxes, and clean readable text —
 * supporting Shadow DOM and same-origin iframes in ~15ms.
 */
function buildSnapshotScript(options) {
  const mode = JSON.stringify(options.mode || "interactive");
  const selector = JSON.stringify(options.selector || "");
  const maxElements = Math.max(10, Math.min(400, Number(options.max_elements) || 140));
  const maxChars = Math.max(500, Math.min(30000, Number(options.max_text_chars ?? options.max_chars) || 5500));
  const includeHidden = Boolean(options.include_hidden);
  return `(() => {
    const mode = ${mode};
    const scopeSel = ${selector};
    const maxElements = ${maxElements};
    const maxChars = ${maxChars};
    const includeHidden = ${includeHidden};

    const INTERACTIVE_TAGS = new Set(["A","BUTTON","INPUT","TEXTAREA","SELECT","OPTION","SUMMARY","DETAILS","LABEL"]);
    const INTERACTIVE_ROLES = new Set([
      "button","link","textbox","searchbox","combobox","listbox","option","checkbox","radio",
      "switch","tab","menuitem","menuitemcheckbox","menuitemradio","slider","spinbutton","treeitem","gridcell"
    ]);

    const refMap = new Map();
    const elements = [];
    let counter = 0;

    function cleanText(s, limit) {
      const t = String(s || "").replace(/\\s+/g, " ").trim();
      return t.length > limit ? t.slice(0, limit - 1) + "…" : t;
    }

    function getStyle(el) {
      const view = (el && el.ownerDocument && el.ownerDocument.defaultView) || window;
      try { return view.getComputedStyle(el); } catch { return null; }
    }

    function isVisible(el, rect, frameOffsetX = 0, frameOffsetY = 0) {
      if (includeHidden) return true;
      if (!rect || (rect.width < 2 && rect.height < 2)) return false;
      const absL = rect.left + frameOffsetX;
      const absT = rect.top + frameOffsetY;
      // Filter classic offscreen screen-reader-only traps (e.g. left: -9999px)
      if (absL + rect.width < -500 || absT + rect.height < -500) return false;
      const style = getStyle(el);
      if (!style) return false;
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) {
        return false;
      }
      // Filter clipped 1x1/2x2 sr-only accessibility shims
      if (
        style.clip === "rect(0px, 0px, 0px, 0px)" ||
        style.clip === "rect(1px, 1px, 1px, 1px)" ||
        (style.clipPath && style.clipPath.includes("inset(50%")) ||
        (style.overflow === "hidden" && (rect.width <= 2 || rect.height <= 2))
      ) {
        return false;
      }
      return true;
    }

    function isInteractive(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      if (INTERACTIVE_TAGS.has(tag)) {
        if (tag === "A" && !el.hasAttribute("href") && !el.getAttribute("role") && !el.onclick) {
          return false;
        }
        return true;
      }
      const role = (el.getAttribute("role") || "").toLowerCase().trim();
      if (role && INTERACTIVE_ROLES.has(role)) return true;
      if (el.isContentEditable) return true;
      const tabIdx = el.getAttribute("tabindex");
      if (tabIdx !== null && tabIdx !== "-1") return true;
      if (typeof el.onclick === "function" || el.hasAttribute("onclick")) return true;
      try {
        const st = getStyle(el);
        const cursor = st ? st.cursor : "";
        if (cursor === "pointer" && el.children.length <= 4 && cleanText(el.innerText, 80).length > 0) {
          return true;
        }
      } catch {}
      return false;
    }

    function getAccessibleName(el) {
      const aria = el.getAttribute("aria-label");
      if (aria && aria.trim()) return cleanText(aria, 120);
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const parts = labelledBy.split(/\\s+/).map((id) => {
          const target = el.getRootNode && el.getRootNode().getElementById
            ? el.getRootNode().getElementById(id)
            : document.getElementById(id);
          return target ? cleanText(target.innerText || target.textContent, 80) : "";
        }).filter(Boolean);
        if (parts.length) return cleanText(parts.join(" "), 120);
      }
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
        if (el.labels && el.labels.length > 0) {
          const lbl = cleanText(Array.from(el.labels).map((l) => l.innerText).join(" "), 120);
          if (lbl) return lbl;
        }
        const ph = el.getAttribute("placeholder");
        if (ph && ph.trim()) return cleanText(ph, 120);
        const nm = el.getAttribute("name");
        if (nm && nm.trim()) return cleanText(nm, 80);
      }
      const title = el.getAttribute("title");
      const text = cleanText(el.innerText || el.textContent, 120);
      if (text) return text;
      const alt = el.getAttribute("alt");
      if (alt && alt.trim()) return cleanText(alt, 100);
      if (title && title.trim()) return cleanText(title, 100);
      return "";
    }

    function walkRoot(root, frameOffsetX, frameOffsetY) {
      if (!root) return;
      const stack = [];
      if (root.nodeType === 1) stack.push(root);
      else if (root.children) {
        for (let i = root.children.length - 1; i >= 0; i--) stack.push(root.children[i]);
      }
      while (stack.length > 0 && elements.length < maxElements) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        if (el.id === "__subwake_ai_cursor" || el.id === "__subwake_som_layer") continue;
        const tag = el.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") continue;

        if (tag === "IFRAME") {
          try {
            const fRect = el.getBoundingClientRect();
            if (el.contentDocument && el.contentDocument.body && isVisible(el, fRect, frameOffsetX, frameOffsetY)) {
              const fStyle = getStyle(el);
              const bl = fStyle ? parseFloat(fStyle.borderLeftWidth) || 0 : 0;
              const bt = fStyle ? parseFloat(fStyle.borderTopWidth) || 0 : 0;
              const pl = fStyle ? parseFloat(fStyle.paddingLeft) || 0 : 0;
              const pt = fStyle ? parseFloat(fStyle.paddingTop) || 0 : 0;
              walkRoot(
                el.contentDocument.body,
                frameOffsetX + fRect.left + bl + pl,
                frameOffsetY + fRect.top + bt + pt
              );
            }
          } catch {}
        }

        if (mode !== "text" && isInteractive(el)) {
          const rect = el.getBoundingClientRect();
          if (isVisible(el, rect, frameOffsetX, frameOffsetY)) {
            counter += 1;
            const ref = "@e" + counter;
            refMap.set(ref, { el, frameOffsetX, frameOffsetY });
            const entry = {
              ref,
              tag: tag.toLowerCase(),
              role: (el.getAttribute("role") || "").toLowerCase() || undefined,
              name: getAccessibleName(el) || undefined,
              rect: [
                Math.round(rect.left + frameOffsetX),
                Math.round(rect.top + frameOffsetY),
                Math.round(rect.width),
                Math.round(rect.height),
              ],
            };
            if (tag === "INPUT") {
              const inputType = (el.getAttribute("type") || "text").toLowerCase();
              entry.type = inputType;
              if (inputType === "checkbox" || inputType === "radio") {
                entry.checked = Boolean(el.checked);
              } else if (inputType === "password") {
                entry.value = el.value ? "[filled:" + el.value.length + "]" : "";
              } else if (el.value) {
                entry.value = cleanText(el.value, 100);
              }
              if (el.placeholder) entry.placeholder = cleanText(el.placeholder, 80);
            } else if (tag === "TEXTAREA") {
              if (el.value) entry.value = cleanText(el.value, 120);
              if (el.placeholder) entry.placeholder = cleanText(el.placeholder, 80);
            } else if (tag === "SELECT") {
              const selOpt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
              entry.value = selOpt ? cleanText(selOpt.text || selOpt.value, 80) : "";
            } else if (tag === "A" && el.href) {
              entry.href = cleanText(el.href, 140);
            }
            if (el.disabled || el.getAttribute("aria-disabled") === "true") entry.disabled = true;
            const expanded = el.getAttribute("aria-expanded");
            if (expanded === "true" || expanded === "false") entry.expanded = expanded === "true";
            const ownerDoc = el.ownerDocument || document;
            if (el === ownerDoc.activeElement) entry.focused = true;
            elements.push(entry);
          }
        }

        if (el.shadowRoot) {
          const sChildren = el.shadowRoot.children;
          for (let i = sChildren.length - 1; i >= 0; i--) stack.push(sChildren[i]);
        }
        const children = el.children;
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      }
    }

    const rootNode = scopeSel ? document.querySelector(scopeSel) : (document.body || document.documentElement);
    if (mode === "html") {
      const target = rootNode || document.documentElement;
      const html = String(target ? target.outerHTML : "");
      return {
        url: location.href,
        title: document.title,
        ready_state: document.readyState,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        scroll: {
          x: Math.round(window.scrollX),
          y: Math.round(window.scrollY),
          max_x: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
          max_y: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)),
        },
        html: html.length > maxChars ? html.slice(0, maxChars) + "\\n<!-- truncated -->" : html,
      };
    }

    if (mode !== "text") {
      walkRoot(rootNode, 0, 0);
      window.__subwakeRefs = refMap;
    }

    let focusedRef = null;
    for (const [k, v] of refMap.entries()) {
      if (v.el === document.activeElement) { focusedRef = k; break; }
    }

    let text = undefined;
    if (mode === "interactive" || mode === "text") {
      const rawText = rootNode ? String(rootNode.innerText || rootNode.textContent || "") : "";
      const lines = rawText
        .split(/\\r?\\n/)
        .map((l) => l.replace(/\\s+/g, " ").trim())
        .filter(Boolean);
      const joined = lines.join("\\n");
      text = joined.length > maxChars ? joined.slice(0, maxChars) + "\\n…[truncated]" : joined;
    }

    const verificationSignals = (() => {
      try {
        const iframeSrcs = [];
        const frames = document.querySelectorAll("iframe[src]");
        for (let i = 0; i < frames.length && iframeSrcs.length < 24; i += 1) {
          const src = String(frames[i].getAttribute("src") || "").trim();
          if (src) iframeSrcs.push(src.slice(0, 260));
        }
        return {
          iframe_srcs: iframeSrcs,
          has_turnstile: Boolean(document.querySelector(".cf-turnstile, [data-sitekey][class*='turnstile'], #turnstile-wrapper")),
          has_cf_challenge: Boolean(document.querySelector("#challenge-running, #challenge-stage, #cf-challenge-running, form#challenge-form")),
          has_recaptcha: Boolean(document.querySelector(".g-recaptcha, #recaptcha, [data-sitekey][class*='recaptcha']")),
          has_hcaptcha: Boolean(document.querySelector(".h-captcha, [data-hcaptcha-widget-id]")),
          has_arkose: Boolean(document.querySelector("#arkose, #FunCaptcha, [id*='arkose-']")),
          has_aws_waf: Boolean(document.querySelector("#captcha-container awswaf-captcha, script[src*='awswaf.com']")),
        };
      } catch {
        return null;
      }
    })();

    return {
      url: location.href,
      title: document.title,
      ready_state: document.readyState,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        max_x: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
        max_y: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)),
      },
      focused_ref: focusedRef,
      element_count: elements.length,
      elements: mode === "text" ? undefined : elements,
      text,
      _verification_signals: verificationSignals,
    };
  })()`;
}

/**
 * Inspect a target (`ref` or `selector`) and return live viewport coordinates,
 * visibility status, and bounding box. By default (`scrollMode: "none"`), does NOT
 * teleport page scroll so the host can scroll there smoothly via real wheel flicks.
 */
function buildResolveTargetScript({ ref, selector, offsetX, offsetY, scrollMode = "none" }) {
  return `(() => {
    const ref = ${JSON.stringify(ref || "")};
    const sel = ${JSON.stringify(selector || "")};
    const offsetX = ${typeof offsetX === "number" ? offsetX : "null"};
    const offsetY = ${typeof offsetY === "number" ? offsetY : "null"};
    const scrollMode = ${JSON.stringify(scrollMode)};

    function getStyle(node) {
      const view = (node && node.ownerDocument && node.ownerDocument.defaultView) || window;
      try { return view.getComputedStyle(node); } catch { return null; }
    }

    function isElementVisibleQuick(node) {
      if (!node || !node.isConnected) return false;
      const r = node.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) return false;
      const st = getStyle(node);
      if (!st) return true;
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") === 0) return false;
      return true;
    }

    function getLiveFrameMetrics(node) {
      let fx = 0, fy = 0;
      let clipL = -Infinity, clipT = -Infinity, clipR = Infinity, clipB = Infinity;
      let win = node && node.ownerDocument && node.ownerDocument.defaultView;
      let guard = 0;
      while (win && win !== window && guard++ < 8) {
        let frameEl = null;
        try { frameEl = win.frameElement; } catch { break; }
        if (!frameEl) break;
        const fr = frameEl.getBoundingClientRect();
        const fWin = frameEl.ownerDocument && frameEl.ownerDocument.defaultView;
        const fStyle = fWin ? fWin.getComputedStyle(frameEl) : null;
        const bl = fStyle ? parseFloat(fStyle.borderLeftWidth) || 0 : 0;
        const bt = fStyle ? parseFloat(fStyle.borderTopWidth) || 0 : 0;
        const pl = fStyle ? parseFloat(fStyle.paddingLeft) || 0 : 0;
        const pt = fStyle ? parseFloat(fStyle.paddingTop) || 0 : 0;
        const br = fStyle ? parseFloat(fStyle.borderRightWidth) || 0 : 0;
        const bb = fStyle ? parseFloat(fStyle.borderBottomWidth) || 0 : 0;
        const pr = fStyle ? parseFloat(fStyle.paddingRight) || 0 : 0;
        const pb = fStyle ? parseFloat(fStyle.paddingBottom) || 0 : 0;
        const contentL = fr.left + bl + pl;
        const contentT = fr.top + bt + pt;
        const contentR = fr.right - br - pr;
        const contentB = fr.bottom - bb - pb;
        fx += contentL;
        fy += contentT;
        clipL = Math.max(contentL, clipL + contentL);
        clipT = Math.max(contentT, clipT + contentT);
        clipR = Math.min(contentR, clipR + contentL);
        clipB = Math.min(contentB, clipB + contentT);
        win = fWin;
      }
      return {
        fx,
        fy,
        clipL: Math.max(0, clipL),
        clipT: Math.max(0, clipT),
        clipR: Math.min(window.innerWidth, clipR),
        clipB: Math.min(window.innerHeight, clipB),
      };
    }

    let el = null;
    if (ref) {
      const rec = window.__subwakeRefs && window.__subwakeRefs.get(ref);
      if (!rec || !rec.el || !rec.el.isConnected) {
        return { ok: false, error: "Element ref " + ref + " is stale or no longer in DOM; take a fresh snapshot." };
      }
      el = rec.el;
    } else if (sel) {
      const matches = Array.from(document.querySelectorAll(sel));
      if (matches.length === 0) {
        return { ok: false, error: "No element matched selector: " + sel };
      }
      el = matches.find(isElementVisibleQuick) || matches[0];
    } else {
      return { ok: false, error: "No ref or selector provided" };
    }

    const computeVisibility = () => {
      const fm = getLiveFrameMetrics(el);
      const r = el.getBoundingClientRect();
      const left = r.left + fm.fx;
      const top = r.top + fm.fy;
      const right = r.right + fm.fx;
      const bottom = r.bottom + fm.fy;
      const visL = Math.max(left, fm.clipL);
      const visT = Math.max(top, fm.clipT);
      const visR = Math.min(right, fm.clipR);
      const visB = Math.min(bottom, fm.clipB);
      const visW = Math.max(0, visR - visL);
      const visH = Math.max(0, visB - visT);
      const padY = Math.min(24, Math.max(4, (fm.clipB - fm.clipT) * 0.05));
      const padX = Math.min(16, Math.max(4, (fm.clipR - fm.clipL) * 0.04));
      const fullyPadded =
        top >= fm.clipT + padY &&
        left >= fm.clipL + padX &&
        bottom <= fm.clipB - padY &&
        right <= fm.clipR - padX;
      const elemArea = Math.max(1, r.width * r.height);
      const visFrac = (visW * visH) / elemArea;
      const inView =
        visW >= Math.min(r.width, 8) &&
        visH >= Math.min(r.height, 8) &&
        (fullyPadded || visFrac >= 0.78);
      return { fm, r, left, top, right, bottom, visL, visT, visW, visH, inView };
    };

    try {
      const v0 = computeVisibility();
      if (!v0.inView && scrollMode !== "none") {
        el.scrollIntoView({
          behavior: scrollMode === "smooth" ? "smooth" : "instant",
          block: "center",
          inline: "center",
        });
      }
    } catch {}

    const v = computeVisibility();
    if (v.r.width <= 0 && v.r.height <= 0) {
      return { ok: false, error: "Target element has zero size / is hidden" };
    }
    const visibleRect =
      v.visW >= 1 && v.visH >= 1
        ? [Math.round(v.visL), Math.round(v.visT), Math.round(v.visW), Math.round(v.visH)]
        : null;

    // Detect nearest scrollable ancestor so wheel scrolling aims inside the right pane.
    let scrollContainerRect = null;
    try {
      let cur = el.parentElement;
      const docEl = el.ownerDocument ? el.ownerDocument.documentElement : document.documentElement;
      const bodyEl = el.ownerDocument ? el.ownerDocument.body : document.body;
      while (cur && cur !== docEl && cur !== bodyEl) {
        const st = getStyle(cur);
        if (st) {
          const oy = st.overflowY;
          const ox = st.overflowX;
          const canScrollY = (oy === "auto" || oy === "scroll" || oy === "overlay") && cur.scrollHeight > cur.clientHeight + 4;
          const canScrollX = (ox === "auto" || ox === "scroll" || ox === "overlay") && cur.scrollWidth > cur.clientWidth + 4;
          if (canScrollY || canScrollX) {
            const cr = cur.getBoundingClientRect();
            const cl = Math.max(cr.left + v.fm.fx, v.fm.clipL);
            const ct = Math.max(cr.top + v.fm.fy, v.fm.clipT);
            const cRight = Math.min(cr.right + v.fm.fx, v.fm.clipR);
            const cBot = Math.min(cr.bottom + v.fm.fy, v.fm.clipB);
            if (cRight - cl >= 24 && cBot - ct >= 24) {
              scrollContainerRect = [
                Math.round(cl),
                Math.round(ct),
                Math.round(cRight - cl),
                Math.round(cBot - ct),
              ];
              break;
            }
          }
        }
        cur = cur.parentElement;
      }
    } catch {}

    const scrollAim = scrollContainerRect
      ? [
          Math.round(scrollContainerRect[0] + scrollContainerRect[2] * 0.5),
          Math.round(scrollContainerRect[1] + scrollContainerRect[3] * 0.5),
        ]
      : [
          Math.round((v.fm.clipL + v.fm.clipR) * 0.5),
          Math.round((v.fm.clipT + v.fm.clipB) * 0.5),
        ];

    // Check if a fixed/sticky header or footer occludes the visible center of the target.
    let occludedStickyDeltaY = 0;
    if (visibleRect) {
      try {
        const ownerDoc = el.ownerDocument || document;
        const cxDoc = (visibleRect[0] + visibleRect[2] * 0.5) - v.fm.fx;
        const cyDoc = (visibleRect[1] + visibleRect[3] * 0.5) - v.fm.fy;
        const hit = ownerDoc.elementFromPoint(cxDoc, cyDoc);
        const isLabelForEl =
          hit &&
          hit.tagName === "LABEL" &&
          ((el.id && hit.getAttribute("for") === el.id) || hit.contains(el));
        if (hit && hit !== el && !el.contains(hit) && !hit.contains(el) && !isLabelForEl) {
          let anc = hit;
          let depth = 0;
          while (anc && anc.nodeType === 1 && depth++ < 8) {
            const st = getStyle(anc);
            if (st && (st.position === "fixed" || st.position === "sticky")) {
              const hr = anc.getBoundingClientRect();
              if (hr.height > 0 && hr.height < window.innerHeight * 0.45) {
                if (hr.top <= 40 && hr.bottom > cyDoc) {
                  occludedStickyDeltaY = -Math.round(Math.min(260, hr.bottom - (v.r.top) + 24));
                } else if (hr.bottom >= window.innerHeight - 40 && hr.top < cyDoc) {
                  occludedStickyDeltaY = Math.round(Math.min(260, (v.r.bottom) - hr.top + 24));
                }
              }
              break;
            }
            anc = anc.parentElement;
          }
        }
      } catch {}
    }

    const rawX = offsetX !== null ? v.left + offsetX : (visibleRect ? visibleRect[0] + visibleRect[2] / 2 : v.left + v.r.width / 2);
    const rawY = offsetY !== null ? v.top + offsetY : (visibleRect ? visibleRect[1] + visibleRect[3] / 2 : v.top + v.r.height / 2);
    const inputType = el.tagName === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : undefined;
    return {
      ok: true,
      in_view: v.inView,
      x: Math.max(1, Math.min(window.innerWidth - 1, Math.round(rawX))),
      y: Math.max(1, Math.min(window.innerHeight - 1, Math.round(rawY))),
      raw_x: Math.round(rawX),
      raw_y: Math.round(rawY),
      rect: [Math.round(v.left), Math.round(v.top), Math.round(v.r.width), Math.round(v.r.height)],
      visible_rect: visibleRect,
      scroll_container_rect: scrollContainerRect,
      scroll_aim: scrollAim,
      occluded_sticky_delta_y: occludedStickyDeltaY,
      tag: el.tagName.toLowerCase(),
      input_type: inputType,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        max_x: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
        max_y: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)),
      },
    };
  })()`;
}

/**
 * Subtle non-blocking GPU-composited visual cursor overlay driven by
 * requestAnimationFrame with monotonic sequence guarding so out-of-order
 * executeJavaScript IPC completions can never snap the cursor backwards.
 */
const CURSOR_UPDATE_SCRIPT = (seq, x, y, pulse) => `(() => {
  try {
    let ctrl = window.__subwakeCursor;
    let cur = document.getElementById("__subwake_ai_cursor");
    if (!cur && document.documentElement) {
      cur = document.createElement("div");
      cur.id = "__subwake_ai_cursor";
      cur.style.cssText = [
        "position:fixed",
        "left:0",
        "top:0",
        "width:22px",
        "height:22px",
        "pointer-events:none",
        "z-index:2147483647",
        "will-change:transform,opacity",
        "opacity:0",
        "transition:opacity 240ms ease",
      ].join(";");
      cur.innerHTML = [
        '<div data-role="ripple" style="position:absolute;left:-7px;top:-7px;width:14px;height:14px;border-radius:50%;border:2px solid rgba(139,92,246,0.85);background:rgba(139,92,246,0.18);transform:scale(0.5);opacity:0;transition:transform 260ms cubic-bezier(0.16,1,0.3,1),opacity 260ms ease;pointer-events:none;"></div>',
        '<svg width="20" height="20" viewBox="0 0 20 20" style="position:absolute;left:-2px;top:-2px;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.42));overflow:visible;">',
        '<path d="M3 2.2L15.6 10.6L10.3 11.4L12.7 16.4L10.4 17.5L8.0 12.5L4.1 15.8Z" fill="#181c26" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round"/>',
        "</svg>",
      ].join("");
      document.documentElement.appendChild(cur);
      ctrl = null;
    }
    if (!cur) return;
    if (!ctrl || ctrl.el !== cur) {
      ctrl = {
        el: cur,
        seq: -1,
        curX: ${Number(x)},
        curY: ${Number(y)},
        targetX: ${Number(x)},
        targetY: ${Number(y)},
        raf: 0,
        fadeTimer: 0,
      };
      cur.style.transform = "translate3d(" + Math.round(ctrl.curX) + "px," + Math.round(ctrl.curY) + "px,0)";
      window.__subwakeCursor = ctrl;
    }
    if (${Number(seq)} < ctrl.seq) return;
    ctrl.seq = ${Number(seq)};
    ctrl.targetX = ${Number(x)};
    ctrl.targetY = ${Number(y)};
    cur.style.opacity = "1";
    clearTimeout(ctrl.fadeTimer);
    ctrl.fadeTimer = setTimeout(() => {
      if (cur && cur.isConnected) cur.style.opacity = "0";
    }, 3600);
    const renderFrame = () => {
      ctrl.raf = 0;
      const dx = ctrl.targetX - ctrl.curX;
      const dy = ctrl.targetY - ctrl.curY;
      if (document.hidden || (Math.abs(dx) < 0.6 && Math.abs(dy) < 0.6)) {
        ctrl.curX = ctrl.targetX;
        ctrl.curY = ctrl.targetY;
      } else {
        ctrl.curX += dx * 0.68;
        ctrl.curY += dy * 0.68;
        ctrl.raf = requestAnimationFrame(renderFrame);
      }
      cur.style.transform = "translate3d(" + ctrl.curX.toFixed(1) + "px," + ctrl.curY.toFixed(1) + "px,0)";
    };
    if (document.hidden) {
      ctrl.curX = ctrl.targetX;
      ctrl.curY = ctrl.targetY;
      cur.style.transform = "translate3d(" + Math.round(ctrl.curX) + "px," + Math.round(ctrl.curY) + "px,0)";
    } else if (!ctrl.raf) {
      ctrl.raf = requestAnimationFrame(renderFrame);
    }
    if (${Boolean(pulse)}) {
      const rip = cur.querySelector('[data-role="ripple"]');
      if (rip) {
        rip.style.transition = "none";
        rip.style.transform = "scale(0.45)";
        rip.style.opacity = "0.95";
        void rip.offsetWidth;
        rip.style.transition = "transform 280ms cubic-bezier(0.16,1,0.3,1),opacity 280ms ease";
        rip.style.transform = "scale(2.1)";
        rip.style.opacity = "0";
      }
    }
  } catch {}
})()`;

const SOM_SHOW_SCRIPT = `(() => {
  try {
    const existing = document.getElementById("__subwake_som_layer");
    if (existing) existing.remove();
    const refs = window.__subwakeRefs;
    if (!refs || refs.size === 0 || !document.documentElement) return 0;
    const layer = document.createElement("div");
    layer.id = "__subwake_som_layer";
    layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;";
    const getLiveOffset = (node) => {
      let fx = 0, fy = 0;
      let win = node && node.ownerDocument && node.ownerDocument.defaultView;
      let guard = 0;
      while (win && win !== window && guard++ < 8) {
        let frameEl = null;
        try { frameEl = win.frameElement; } catch { break; }
        if (!frameEl) break;
        const fr = frameEl.getBoundingClientRect();
        const fWin = frameEl.ownerDocument && frameEl.ownerDocument.defaultView;
        const fSt = fWin ? fWin.getComputedStyle(frameEl) : null;
        fx += fr.left + (fSt ? (parseFloat(fSt.borderLeftWidth) || 0) + (parseFloat(fSt.paddingLeft) || 0) : 0);
        fy += fr.top + (fSt ? (parseFloat(fSt.borderTopWidth) || 0) + (parseFloat(fSt.paddingTop) || 0) : 0);
        win = fWin;
      }
      return { fx, fy };
    };
    let count = 0;
    for (const [ref, rec] of refs.entries()) {
      if (!rec.el || !rec.el.isConnected) continue;
      const r = rec.el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const off = getLiveOffset(rec.el);
      const left = r.left + off.fx;
      const top = r.top + off.fy;
      if (top + r.height < 0 || top > window.innerHeight || left + r.width < 0 || left > window.innerWidth) continue;
      const box = document.createElement("div");
      box.style.cssText = "position:fixed;left:" + Math.round(left) + "px;top:" + Math.round(top) + "px;width:" + Math.round(r.width) + "px;height:" + Math.round(r.height) + "px;border:1.5px solid #ef4444;border-radius:3px;box-sizing:border-box;";
      const tag = document.createElement("span");
      tag.textContent = ref;
      tag.style.cssText = "position:absolute;left:-1px;top:-15px;background:#ef4444;color:#fff;font:600 10px/14px monospace;padding:0 3px;border-radius:2px;white-space:nowrap;";
      box.appendChild(tag);
      layer.appendChild(box);
      count += 1;
    }
    document.documentElement.appendChild(layer);
    return count;
  } catch { return 0; }
})()`;

const SOM_HIDE_SCRIPT = `(() => { try { const el = document.getElementById("__subwake_som_layer"); if (el) el.remove(); } catch {} })()`;

function createBuiltinBrowserManager({
  electron,
  getDataDir,
  getHostWindow,
  getChatProject,
  onStatusChanged,
  onRevealRequested,
  cdpIdleDetachMs = 1500,
  pointerHoldTimeoutMs = 15000,
}) {
  const { app, BrowserWindow, WebContentsView, session, Menu, clipboard, screen, nativeImage, dialog } = electron;

  /** @type {import("electron").BrowserWindow | null} */
  let attachedHostWin = null;
  /** @type {import("electron").BrowserWindow | null} */
  let parkingWin = null;
  /** @type {Map<string, { id: string; view: any; cursor: { x: number; y: number; lastAngle: number | null; lastMoveAt: number; buttons: number; pressedButton: string | null; pageSynced: boolean }; cursorPaintSeq: number; userZoomFactor: number; attachedToHost: boolean; parkedInHidden: boolean; network: Array<any>; console: Array<any>; cdpAttached: boolean; loading: boolean; favicon: string }>} */
  const tabs = new Map();
  /** Per-chat active tab ownership (`chatId -> tabId`) so concurrent chats never hijack each other's tabs. */
  const chatTabBindings = new Map();
  const chatProjects = new Map();
  const selectedTabByProject = new Map();
  /** Per-origin camera/microphone decisions (`origin -> boolean`) scoped to this session. */
  const mediaOriginDecisions = new Map();
  /** In-flight media prompt callbacks deduplicated by origin. */
  const pendingMediaPrompts = new Map();
  let activeTabId = null;
  let layoutDeferred = false;
  let tabSeq = 0;
  let aiBusyCount = 0;
  let aiCurrentAction = "";
  let sessionConfigured = false;
  let downloadSeq = 0;
  const recentDownloads = [];
  const reservedDownloadPaths = new Set();
  const downloadWaiters = new Set();

  function resolveDownloadDir() {
    try {
      const sysDownloads = app && typeof app.getPath === "function" ? app.getPath("downloads") : "";
      if (sysDownloads && typeof sysDownloads === "string" && sysDownloads.trim()) {
        fs.mkdirSync(sysDownloads, { recursive: true });
        return sysDownloads;
      }
    } catch {
      // fallback to Subwake data dir when system downloads path is unavailable
    }
    const fallback = path.join(getDataDir(), "browser-downloads");
    try {
      fs.mkdirSync(fallback, { recursive: true });
    } catch {
      // ignore
    }
    return fallback;
  }

  function serializeDownload(entry) {
    return {
      id: entry.id,
      filename: entry.filename,
      save_path: entry.save_path,
      url: entry.url,
      mime_type: entry.mime_type,
      total_bytes: entry.total_bytes,
      received_bytes: entry.received_bytes,
      state: entry.state,
      tab_id: entry.tab_id,
      started_at: entry.started_at,
      updated_at: entry.updated_at,
      completed_at: entry.completed_at,
    };
  }

  function notifyDownloadWaiters() {
    for (const wake of Array.from(downloadWaiters)) {
      try {
        wake();
      } catch {
        // ignore
      }
    }
  }

  function findTabIdByWebContents(wc) {
    if (!wc) return null;
    for (const [id, tab] of tabs.entries()) {
      if (tab.view?.webContents === wc) return id;
    }
    return null;
  }

  function findTabByWebContentsId(wcId) {
    if (typeof wcId !== "number") return null;
    for (const tab of tabs.values()) {
      const wc = tab.view?.webContents;
      if (wc && !wc.isDestroyed() && wc.id === wcId) return tab;
    }
    return null;
  }

  function handleWillDownload(_event, item, webContents) {
    if (!item || typeof item.setSavePath !== "function") return;
    const downloadDir = resolveDownloadDir();
    const rawName = typeof item.getFilename === "function" ? item.getFilename() : "";
    let savePath;
    try {
      savePath = resolveSafeDownloadPath(downloadDir, rawName, reservedDownloadPaths, fs);
    } catch {
      const fallbackDir = path.join(getDataDir(), "browser-downloads");
      savePath = resolveSafeDownloadPath(fallbackDir, rawName, reservedDownloadPaths, fs);
    }
    // Setting savePath synchronously suppresses Chromium/Electron's native Explorer Save As dialog.
    item.setSavePath(savePath);
    const seq = ++downloadSeq;
    const nowMs = Date.now();
    const entry = {
      _seq: seq,
      id: `dl_${seq}`,
      filename: path.basename(savePath),
      save_path: savePath,
      url: typeof item.getURL === "function" ? String(item.getURL() || "") : "",
      mime_type: typeof item.getMimeType === "function" ? String(item.getMimeType() || "") : "",
      total_bytes: typeof item.getTotalBytes === "function" ? Number(item.getTotalBytes()) || 0 : 0,
      received_bytes:
        typeof item.getReceivedBytes === "function" ? Number(item.getReceivedBytes()) || 0 : 0,
      state: "progressing",
      tab_id: findTabIdByWebContents(webContents),
      started_at: nowMs,
      updated_at: nowMs,
      completed_at: null,
    };
    recentDownloads.push(entry);
    if (recentDownloads.length > MAX_DOWNLOAD_ENTRIES) {
      recentDownloads.splice(0, recentDownloads.length - MAX_DOWNLOAD_ENTRIES);
    }
    if (typeof item.on === "function") {
      item.on("updated", (_ev, state) => {
        entry.received_bytes =
          typeof item.getReceivedBytes === "function"
            ? Number(item.getReceivedBytes()) || entry.received_bytes
            : entry.received_bytes;
        entry.total_bytes =
          typeof item.getTotalBytes === "function"
            ? Number(item.getTotalBytes()) || entry.total_bytes
            : entry.total_bytes;
        entry.state = state === "interrupted" ? "interrupted" : "progressing";
        entry.updated_at = Date.now();
      });
    }
    const onDone = (_ev, state) => {
      entry.received_bytes =
        typeof item.getReceivedBytes === "function"
          ? Number(item.getReceivedBytes()) || entry.received_bytes
          : entry.received_bytes;
      entry.total_bytes =
        typeof item.getTotalBytes === "function"
          ? Number(item.getTotalBytes()) || entry.total_bytes
          : entry.total_bytes;
      entry.state = String(state || "completed");
      entry.updated_at = Date.now();
      entry.completed_at = entry.updated_at;
      reservedDownloadPaths.delete(savePath.toLowerCase());
      notifyDownloadWaiters();
      broadcastChromeState();
    };
    if (typeof item.once === "function") {
      item.once("done", onDone);
    } else if (typeof item.on === "function") {
      item.on("done", onDone);
    }
    notifyDownloadWaiters();
    broadcastChromeState();
  }
  // Canonical logical CSS viewport shared identically across standalone page, sidebar dock,
  // and off-tree/background execution so switching views never reflows pages or breaks AI steps.
  let logicalViewport = {
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
  };
  let viewport = {
    visible: false,
    owner: null,
    projectId: undefined,
    x: 0,
    y: 0,
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
  };
  let fittedDisplay = {
    x: 0,
    y: 0,
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    scale: 1,
  };
  // Persistent biomechanical mouse persona for this browser session (handedness, wrist arc,
  // tremor signature, grip damping, mousepad friction, and slow attention/fatigue rhythm)
  const mousePersona = createMousePersona();

  // Shared continuous pointer memory so switching/opening tabs never teleports the cursor
  const sharedCursor = {
    x: Math.round(DEFAULT_WIDTH * (0.38 + Math.random() * 0.24)),
    y: Math.round(DEFAULT_HEIGHT * (0.32 + Math.random() * 0.26)),
    lastAngle: null,
    lastMoveAt: 0,
    initialized: false,
  };
  let lastObservedOsCursor = null;

  function syncSharedCursorFromTab(tab) {
    sharedCursor.x = tab.cursor.x;
    sharedCursor.y = tab.cursor.y;
    sharedCursor.lastAngle = tab.cursor.lastAngle;
    sharedCursor.lastMoveAt = tab.cursor.lastMoveAt;
    sharedCursor.initialized = true;
  }

  /**
   * When the embedded browser is visible and the user physically moved the OS mouse
   * inside the browser viewport since the last AI step, seamlessly adopt that cursor
   * position so AI resumes right where the human left off with zero jump.
   */
  function syncCursorFromRealPointer(tab, vp) {
    if (!tab.attachedToHost || !viewport.visible || tab.cursor.buttons !== 0) return;
    if (!screen || typeof screen.getCursorScreenPoint !== "function") return;
    const host = attachedHostWin && !attachedHostWin.isDestroyed() ? attachedHostWin : null;
    if (!host || typeof host.getContentBounds !== "function") return;
    // Only adopt the real OS cursor when Subwake itself is visible, unminimized, and focused
    // so moving the mouse in another window sitting above Subwake never hijacks the AI cursor.
    if (typeof host.isMinimized === "function" && host.isMinimized()) return;
    if (typeof host.isVisible === "function" && !host.isVisible()) return;
    if (typeof host.isFocused === "function" && !host.isFocused()) return;
    try {
      const osPt = screen.getCursorScreenPoint();
      if (!osPt || typeof osPt.x !== "number" || typeof osPt.y !== "number") return;
      const movedSinceLastCheck =
        lastObservedOsCursor !== null &&
        Math.hypot(osPt.x - lastObservedOsCursor.x, osPt.y - lastObservedOsCursor.y) >= 3;
      lastObservedOsCursor = { x: osPt.x, y: osPt.y };
      if (!movedSinceLastCheck) return;
      const hostBounds = host.getContentBounds();
      const viewBounds = tab.view.getBounds();
      const relX = osPt.x - hostBounds.x - viewBounds.x;
      const relY = osPt.y - hostBounds.y - viewBounds.y;
      if (relX >= 0 && relX <= viewBounds.width && relY >= 0 && relY <= viewBounds.height) {
        const effZoom = getEffectiveZoomFactor(tab);
        const cssX = relX / effZoom;
        const cssY = relY / effZoom;
        if (cssX >= 1 && cssX <= vp.width - 1 && cssY >= 1 && cssY <= vp.height - 1) {
          tab.cursor.x = Math.round(cssX);
          tab.cursor.y = Math.round(cssY);
          tab.cursor.pageSynced = true;
          syncSharedCursorFromTab(tab);
        }
      }
    } catch {
      // ignore unavailable screen coordinates
    }
  }

  /** @type {http.Server | null} */
  let rpcServer = null;
  let rpcPort = 0;
  let rpcToken = "";
  let runtimeFilePath = null;

  // Serialize mutating actions so concurrent tool calls don't tangle cursor/input events
  let actionTail = Promise.resolve();

  function resolveAcceptLanguage() {
    try {
      if (app && typeof app.getPreferredSystemLanguages === "function") {
        const langs = app.getPreferredSystemLanguages();
        if (Array.isArray(langs) && langs.length > 0) {
          return buildAcceptLanguageHeader(langs);
        }
      }
      if (app && typeof app.getLocale === "function") {
        const locale = app.getLocale();
        if (locale) return buildAcceptLanguageHeader([locale]);
      }
    } catch {
      // fallback to Intl below
    }
    try {
      const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
      if (intlLocale) return buildAcceptLanguageHeader([intlLocale]);
    } catch {
      // ignore
    }
    return buildAcceptLanguageHeader(["en-US"]);
  }

  function getBrowserSession() {
    const sess = session.fromPartition(PARTITION_NAME);
    const cleanUa = buildCleanUserAgent(sess.getUserAgent());
    const acceptLanguage = resolveAcceptLanguage();
    if (cleanUa) {
      sess.setUserAgent(cleanUa, acceptLanguage);
    }
    if (!sessionConfigured) {
      sessionConfigured = true;
      const autoAllowed = new Set([
        "clipboard-read",
        "clipboard-sanitized-write",
        "fullscreen",
        "pointerLock",
        "keyboardLock",
        "mediaKeySystem",
        "notifications",
        "persistent-storage",
        "storage-access",
        "top-level-storage-access",
        "window-management",
      ]);
      if (typeof sess.setPermissionRequestHandler === "function") {
        sess.setPermissionRequestHandler((wc, permission, callback, details) => {
          if (autoAllowed.has(permission)) {
            callback(true);
            return;
          }
          if (permission === "media") {
            const origin = resolvePermissionOrigin(
              details?.requestingUrl || details?.securityOrigin || (wc && !wc.isDestroyed?.() ? wc.getURL?.() : "")
            );
            if (!origin) {
              callback(false);
              return;
            }
            if (mediaOriginDecisions.has(origin)) {
              callback(mediaOriginDecisions.get(origin));
              return;
            }
            if (!dialog || typeof dialog.showMessageBox !== "function") {
              callback(false);
              return;
            }
            if (pendingMediaPrompts.has(origin)) {
              pendingMediaPrompts.get(origin).push(callback);
              return;
            }
            const waiters = [callback];
            pendingMediaPrompts.set(origin, waiters);
            const mediaTypes = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
            const deviceDesc =
              mediaTypes.includes("video") && mediaTypes.includes("audio")
                ? "摄像头和麦克风"
                : mediaTypes.includes("video")
                  ? "摄像头"
                  : mediaTypes.includes("audio")
                    ? "麦克风"
                    : "摄像头/麦克风";
            const host = resolveHostWindow();
            const promptOpts = {
              type: "question",
              buttons: ["允许", "拒绝"],
              defaultId: 0,
              cancelId: 1,
              noLink: true,
              title: "设备权限请求",
              message: `${origin} 请求使用${deviceDesc}`,
              detail: "允许后仅在当前 Subwake 会话内对该站点生效。",
            };
            const promptPromise = host
              ? dialog.showMessageBox(host, promptOpts)
              : dialog.showMessageBox(promptOpts);
            void Promise.resolve(promptPromise)
              .then((res) => {
                const granted = Boolean(res && res.response === 0);
                mediaOriginDecisions.set(origin, granted);
                const queued = pendingMediaPrompts.get(origin) || [];
                pendingMediaPrompts.delete(origin);
                for (const cb of queued) {
                  try {
                    cb(granted);
                  } catch {
                    // ignore
                  }
                }
              })
              .catch(() => {
                const queued = pendingMediaPrompts.get(origin) || [];
                pendingMediaPrompts.delete(origin);
                for (const cb of queued) {
                  try {
                    cb(false);
                  } catch {
                    // ignore
                  }
                }
              });
            return;
          }
          callback(false);
        });
      }
      if (typeof sess.setPermissionCheckHandler === "function") {
        sess.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
          if (autoAllowed.has(permission)) return true;
          if (permission === "media") {
            const origin = resolvePermissionOrigin(
              requestingOrigin ||
                details?.securityOrigin ||
                details?.requestingUrl ||
                (wc && !wc.isDestroyed?.() ? wc.getURL?.() : "")
            );
            return Boolean(origin && mediaOriginDecisions.get(origin) === true);
          }
          return false;
        });
      }
      if (sess.webRequest && typeof sess.webRequest.onBeforeSendHeaders === "function") {
        sess.webRequest.onBeforeSendHeaders((details, callback) => {
          const headers = details.requestHeaders || {};
          const findKey = (target) => Object.keys(headers).find((k) => k.toLowerCase() === target);
          const uaKey = findKey("user-agent");
          let effectiveUa = "";
          if (uaKey && typeof headers[uaKey] === "string") {
            const cleaned = buildCleanUserAgent(headers[uaKey]);
            effectiveUa = cleaned || headers[uaKey];
            if (cleaned && cleaned !== headers[uaKey]) {
              headers[uaKey] = cleaned;
            }
          }
          const chromeVer = extractChromeVersion(effectiveUa);
          const chUaKey = findKey("sec-ch-ua");
          if (chUaKey && typeof headers[chUaKey] === "string") {
            const cleanedCh = buildCleanSecChUa(headers[chUaKey], {
              fullVersion: false,
              chromeVersion: chromeVer,
            });
            if (cleanedCh && cleanedCh !== headers[chUaKey]) {
              headers[chUaKey] = cleanedCh;
            }
          }
          const chFullKey = findKey("sec-ch-ua-full-version-list");
          if (chFullKey && typeof headers[chFullKey] === "string") {
            const cleanedFull = buildCleanSecChUa(headers[chFullKey], {
              fullVersion: true,
              chromeVersion: chromeVer,
            });
            if (cleanedFull && cleanedFull !== headers[chFullKey]) {
              headers[chFullKey] = cleanedFull;
            }
          }
          const alKey = findKey("accept-language");
          const currentAl = alKey && typeof headers[alKey] === "string" ? headers[alKey].trim() : "";
          if (!currentAl || (!currentAl.includes(",") && !currentAl.includes(";"))) {
            const normalizedAl = resolveAcceptLanguage();
            if (normalizedAl) {
              headers[alKey || "Accept-Language"] = normalizedAl;
            }
          }
          callback({ requestHeaders: headers });
        });
      }
      // Capture per-tab network telemetry natively via Electron webRequest so manual logins
      // NEVER require attaching CDP debugger (`Network.enable` / `Runtime.enable`).
      if (sess.webRequest && typeof sess.webRequest.onBeforeRequest === "function") {
        sess.webRequest.onBeforeRequest((details, callback) => {
          const tab = findTabByWebContentsId(details.webContentsId);
          if (tab) {
            const reqId = `wr-${details.id}`;
            tab.network.push({
              request_id: reqId,
              method: details.method || "GET",
              url: details.url || "",
              resource_type: details.resourceType || "",
              status: null,
              mime_type: null,
              error: null,
              started_at: Date.now(),
              duration_ms: null,
            });
            if (tab.network.length > MAX_NETWORK_ENTRIES) {
              tab.network.splice(0, tab.network.length - MAX_NETWORK_ENTRIES);
            }
          }
          callback({});
        });
      }
      if (sess.webRequest && typeof sess.webRequest.onCompleted === "function") {
        sess.webRequest.onCompleted((details) => {
          const tab = findTabByWebContentsId(details.webContentsId);
          if (!tab) return;
          const entry = tab.network.find((e) => e.request_id === `wr-${details.id}`);
          if (entry) {
            entry.status = typeof details.statusCode === "number" ? details.statusCode : entry.status;
            const ctHeaders = details.responseHeaders || {};
            const ctKey = Object.keys(ctHeaders).find((k) => k.toLowerCase() === "content-type");
            if (ctKey && Array.isArray(ctHeaders[ctKey]) && ctHeaders[ctKey][0]) {
              entry.mime_type = String(ctHeaders[ctKey][0]).split(";")[0].trim();
            }
            entry.duration_ms = Date.now() - entry.started_at;
          }
        });
      }
      if (sess.webRequest && typeof sess.webRequest.onErrorOccurred === "function") {
        sess.webRequest.onErrorOccurred((details) => {
          const tab = findTabByWebContentsId(details.webContentsId);
          if (!tab) return;
          const entry = tab.network.find((e) => e.request_id === `wr-${details.id}`);
          if (entry) {
            entry.error = details.error || "failed";
            entry.duration_ms = Date.now() - entry.started_at;
          }
        });
      }
      if (typeof sess.setDownloadPath === "function") {
        try {
          sess.setDownloadPath(resolveDownloadDir());
        } catch {
          // ignore if session rejects download path override
        }
      }
      if (typeof sess.on === "function") {
        sess.on("will-download", handleWillDownload);
      }
    }
    return sess;
  }

  function resolveHostWindow() {
    const host = typeof getHostWindow === "function" ? getHostWindow() : null;
    if (!host || host.isDestroyed()) return null;
    if (attachedHostWin !== host) {
      // Host BrowserWindow changed; mark all tabs detached so layoutActiveView re-attaches only when visible.
      attachedHostWin = host;
      for (const tab of tabs.values()) {
        tab.attachedToHost = false;
      }
    }
    return host;
  }

  function presentedTabId() {
    return viewport.projectId === undefined ? activeTabId : selectedTabByProject.get(viewport.projectId) ?? null;
  }

  function selectTab(tab) {
    activeTabId = tab.id;
    selectedTabByProject.set(tab.projectId, tab.id);
  }

  function getEffectiveZoomFactor(tab) {
    const userZoom = clamp(Number(tab?.userZoomFactor) || 1, 0.5, 2.5);
    const isVisibleActive = Boolean(
      tab && tab.id === presentedTabId() && tab.attachedToHost && viewport.visible
    );
    const baseScale = isVisibleActive ? fittedDisplay.scale : 1;
    return clamp(baseScale * userZoom, MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR);
  }

  function applyTabZoom(tab) {
    const wc = tab?.view?.webContents;
    if (!wc || wc.isDestroyed() || typeof wc.setZoomFactor !== "function") return;
    const effective = getEffectiveZoomFactor(tab);
    try {
      const current = typeof wc.getZoomFactor === "function" ? Number(wc.getZoomFactor()) : NaN;
      if (!Number.isFinite(current) || Math.abs(current - effective) > 0.0004) {
        wc.setZoomFactor(effective);
      }
    } catch {
      // ignore if webContents is mid-teardown
    }
  }

  function getTabsSummary() {
    const list = [];
    for (const tab of tabs.values()) {
      const wc = tab.view.webContents;
      const destroyed = wc.isDestroyed();
      const url = destroyed ? "" : wc.getURL() || "";
      const retryUrl = tab.retryAfterStop;
      list.push({
        id: tab.id,
        title: destroyed ? "" : wc.getTitle() || "",
        url,
        favicon: tab.favicon || "",
        is_secure: /^https:\/\//i.test(url),
        project_id: tab.projectId,
        selected_in_project: selectedTabByProject.get(tab.projectId) === tab.id,
        active: tab.id === presentedTabId(),
        loading: destroyed ? false : tab.loading || wc.isLoading(),
        navigation_id: tab.navigationId || 0,
        can_retry_stopped: Boolean(retryUrl),
        retry_host: retryUrl && URL.canParse(retryUrl) ? new URL(retryUrl).host : null,
        navigation_error: tab.navigationError || null,
        can_go_back: destroyed ? false : wc.navigationHistory?.canGoBack?.() ?? wc.canGoBack(),
        can_go_forward: destroyed ? false : wc.navigationHistory?.canGoForward?.() ?? wc.canGoForward(),
        zoom_factor: destroyed ? 1 : Number(tab.userZoomFactor || 1),
        verification_required: destroyed ? null : tab.verificationRequired || null,
      });
    }
    return list;
  }

  function getStatus() {
    const active = tabs.get(presentedTabId());
    const scale = viewport.visible ? fittedDisplay.scale : 1;
    return {
      ok: true,
      embedded: true,
      window_open: viewport.visible,
      window_visible: viewport.visible,
      active_tab_id: active?.id ?? null,
      tab_count: tabs.size,
      tabs: getTabsSummary(),
      cursor: active ? { x: active.cursor.x, y: active.cursor.y } : { x: 640, y: 400 },
      viewport: {
        width: logicalViewport.width,
        height: logicalViewport.height,
        display_width: viewport.visible ? fittedDisplay.width : logicalViewport.width,
        display_height: viewport.visible ? fittedDisplay.height : logicalViewport.height,
        scale: Number(scale.toFixed(4)),
      },
      ai_busy: aiBusyCount > 0,
      ai_action: aiCurrentAction,
      rpc_port: rpcPort,
      download_dir: resolveDownloadDir(),
      active_downloads: recentDownloads.filter((d) => d.state === "progressing").length,
      recent_downloads: recentDownloads.slice(-8).map(serializeDownload),
    };
  }

  function broadcastChromeState() {
    const status = getStatus();
    if (typeof onStatusChanged === "function") {
      try {
        onStatusChanged(status);
      } catch {
        // ignore
      }
    }
  }

  function ensureParkingWindow() {
    if (typeof BrowserWindow !== "function") return null;
    if (parkingWin && !parkingWin.isDestroyed()) return parkingWin;
    try {
      parkingWin = new BrowserWindow({
        title: "",
        width: logicalViewport.width,
        height: logicalViewport.height,
        show: false,
        opacity: 0,
        skipTaskbar: true,
        focusable: false,
        frame: false,
        hasShadow: false,
        useContentSize: true,
      });
      if (typeof parkingWin.setIgnoreMouseEvents === "function") {
        parkingWin.setIgnoreMouseEvents(true);
      }
      // Map the 0%-opacity click-through parking host without stealing focus so Chromium's
      // Aura WindowTreeHost keeps every parked tab natively in `visibilityState === "visible"`.
      if (typeof parkingWin.showInactive === "function") {
        parkingWin.showInactive();
      }
      parkingWin.on("closed", () => {
        parkingWin = null;
        for (const tab of tabs.values()) {
          tab.parkedInHidden = false;
        }
      });
      return parkingWin;
    } catch {
      parkingWin = null;
      return null;
    }
  }

  function hasActivePointerHold() {
    for (const tab of tabs.values()) {
      if (tab.cursor && tab.cursor.buttons !== 0) return true;
    }
    return false;
  }

  function flushDeferredLayout() {
    if (layoutDeferred && !hasActivePointerHold()) {
      layoutActiveView();
    }
  }

  function resetPointerHold(tab) {
    clearTimeout(tab.pointerHoldTimer);
    tab.pointerHoldTimer = null;
    tab.cursor.buttons = 0;
    tab.cursor.pressedButton = null;
    flushDeferredLayout();
  }

  async function cancelPointerHold(tab) {
    const timer = tab?.pointerHoldTimer;
    if (!timer) return;
    clearTimeout(timer);
    const wc = tab.view.webContents;
    try {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) {
        await cdpCommand(wc.debugger, "Input.dispatchMouseEvent", {
          type: "mouseReleased", button: tab.cursor.pressedButton, buttons: 0,
          x: tab.cursor.x, y: tab.cursor.y, clickCount: 1, pointerType: "mouse",
        }, 1000);
      }
    } catch {
      // A disconnected or unresponsive renderer must not block the host layout.
    } finally {
      if (tab.pointerHoldTimer === timer) {
        resetPointerHold(tab);
        scheduleCdpIdleDetach(tab);
      }
    }
  }

  // Only a standalone mouse_down can outlive its action. Click and drag have their own finally.
  function armPointerRelease(tab) {
    clearTimeout(tab.pointerHoldTimer);
    tab.pointerHoldTimer = setTimeout(() => cancelPointerHold(tab), pointerHoldTimeoutMs);
    tab.pointerHoldTimer.unref?.();
  }

  function bindChatToTab(chatId, tabId) {
    if (chatId && tabId && tabs.has(tabId)) {
      chatTabBindings.set(chatId, tabId);
    }
  }

  function isTabOwnedByOtherChat(tabId, chatId) {
    if (!chatId || !tabId) return false;
    const owner = tabs.get(tabId)?.ownerChatId;
    if (owner) return owner !== chatId;
    for (const [ownerChat, boundTabId] of chatTabBindings.entries()) {
      if (ownerChat !== chatId && boundTabId === tabId && tabs.has(boundTabId)) {
        return true;
      }
    }
    return false;
  }

  function canCloseTab(tab, chatId, projectId) {
    if (!chatId) return true;
    return tab.projectId === projectId &&
      (tab.ownerChatId === chatId || chatTabBindings.get(chatId) === tab.id) &&
      !isTabOwnedByOtherChat(tab.id, chatId);
  }

  function layoutActiveView() {
    if (hasActivePointerHold()) {
      // Keep Aura capture on the original host, but hide a stale native view immediately.
      layoutDeferred = true;
      const selected = viewport.visible ? presentedTabId() : null;
      for (const tab of tabs.values()) {
        if (tab.attachedToHost && tab.id !== selected && !tab.view.webContents.isDestroyed()) {
          tab.view.setVisible(false);
        }
      }
      return;
    }
    layoutDeferred = false;
    const host = resolveHostWindow();
    const canShow = Boolean(host && viewport.visible && viewport.width >= 80 && viewport.height >= 80);
    if (canShow) {
      const fitted = computeFittedViewportBounds(viewport, logicalViewport);
      fittedDisplay = {
        x: fitted.x,
        y: fitted.y,
        width: fitted.width,
        height: fitted.height,
        scale: fitted.scale,
      };
    } else {
      fittedDisplay = {
        x: 0,
        y: 0,
        width: logicalViewport.width,
        height: logicalViewport.height,
        scale: 1,
      };
    }
    const visibleBounds = {
      x: fittedDisplay.x,
      y: fittedDisplay.y,
      width: fittedDisplay.width,
      height: fittedDisplay.height,
    };
    const offscreenBounds = {
      x: 0,
      y: 0,
      width: logicalViewport.width,
      height: logicalViewport.height,
    };
    const park = tabs.size > 0 ? ensureParkingWindow() : null;
    if (park && !park.isDestroyed() && typeof park.setContentSize === "function") {
      try {
        const [pw, ph] = typeof park.getContentSize === "function" ? park.getContentSize() : [0, 0];
        if (pw !== logicalViewport.width || ph !== logicalViewport.height) {
          park.setContentSize(logicalViewport.width, logicalViewport.height);
        }
      } catch {
        // ignore
      }
    }
    for (const tab of tabs.values()) {
      const isAct = tab.id === presentedTabId();
      try {
        if (isAct && canShow) {
          if (tab.parkedInHidden && park && !park.isDestroyed()) {
            try {
              park.contentView.removeChildView(tab.view);
            } catch {
              // ignore
            }
            tab.parkedInHidden = false;
          }
          if (!tab.attachedToHost) {
            host.contentView.addChildView(tab.view);
            tab.attachedToHost = true;
          }
          // Apply fitted zoom & bounds together so logical CSS width/height stays constant.
          applyTabZoom(tab);
          tab.view.setBounds(visibleBounds);
          tab.view.setVisible(true);
        } else {
          if (tab.attachedToHost && host && !host.isDestroyed()) {
            try {
              host.contentView.removeChildView(tab.view);
            } catch {
              // ignore if already removed
            }
            tab.attachedToHost = false;
          }
          if (park && !park.isDestroyed()) {
            // Park hidden/background tabs inside an invisible hidden host window so
            // Chromium retains a live Aura host and background CDP mouse/scroll actions
            // never time out when the user hides the browser or switches to Chat.
            if (!tab.parkedInHidden) {
              park.contentView.addChildView(tab.view);
              tab.parkedInHidden = true;
            }
            applyTabZoom(tab);
            tab.view.setBounds(offscreenBounds);
            tab.view.setVisible(true);
          } else {
            tab.view.setVisible(false);
            applyTabZoom(tab);
            tab.view.setBounds(offscreenBounds);
          }
        }
      } catch {
        // ignore destroyed view
      }
    }
  }

  // Sample only the current tab of this isolated browser. Never reveal or navigate it to build a wall preview.
  async function captureTabPreview(id, expectedUrl) {
    const wc = tabs.get(id)?.view.webContents;
    if (id !== presentedTabId() || !wc || wc.isDestroyed() || wc.getURL() !== expectedUrl) return null;
    try {
      const image = await withTimeout(wc.capturePage(undefined, { stayHidden: true }), 1800);
      if (id !== presentedTabId() || wc.isDestroyed() || wc.getURL() !== expectedUrl || image.isEmpty()) return null;
      const { width, height } = image.getSize();
      const ratio = Math.min(1, 960 / width, 640 / height);
      const thumb = ratio < 1 ? image.resize({ width: Math.max(1, Math.round(width * ratio)) }) : image;
      return "data:image/jpeg;base64," + thumb.toJPEG(74).toString("base64");
    } catch { return null; }
  }

  function setLogicalViewportSize(width, height) {
    const next = normalizeLogicalViewport(width, height);
    const changed = next.width !== logicalViewport.width || next.height !== logicalViewport.height;
    logicalViewport = next;
    if (changed) {
      const maxX = Math.max(1, logicalViewport.width - 1);
      const maxY = Math.max(1, logicalViewport.height - 1);
      sharedCursor.x = clamp(sharedCursor.x, 1, maxX);
      sharedCursor.y = clamp(sharedCursor.y, 1, maxY);
      for (const tab of tabs.values()) {
        tab.cursor.x = clamp(tab.cursor.x, 1, maxX);
        tab.cursor.y = clamp(tab.cursor.y, 1, maxY);
      }
    }
    layoutActiveView();
    broadcastChromeState();
    return getStatus();
  }

  function setViewport(rect) {
    if (!rect || typeof rect !== "object") {
      viewport.visible = false;
      viewport.owner = null;
      viewport.projectId = undefined;
      layoutActiveView();
      broadcastChromeState();
      return getStatus();
    }
    const reqOwner = rect.owner === "page" || rect.owner === "dock" ? rect.owner : null;
    const scoped = reqOwner && (typeof rect.project_id === "string" || rect.project_id === null);
    const nextVisible = Boolean(rect.visible);
    // Guard against stale cleanup `{ visible: false, owner: "page" }` overriding a newly
    // mounted `{ visible: true, owner: "dock" }` during seamless page <-> dock handoff.
    if (!nextVisible && !scoped && reqOwner && viewport.owner && viewport.owner !== reqOwner) {
      return getStatus();
    }
    viewport.visible = nextVisible;
    if (nextVisible || scoped) {
      viewport.owner = reqOwner;
      viewport.projectId = scoped ? rect.project_id : undefined;
    } else if (!reqOwner || viewport.owner === reqOwner) {
      viewport.owner = null;
      viewport.projectId = undefined;
    }
    if (
      typeof rect.width === "number" &&
      Number.isFinite(rect.width) &&
      rect.width >= 80 &&
      typeof rect.height === "number" &&
      Number.isFinite(rect.height) &&
      rect.height >= 80
    ) {
      const host = resolveHostWindow();
      const hostZoom =
        host && host.webContents && typeof host.webContents.getZoomFactor === "function"
          ? clamp(Number(host.webContents.getZoomFactor()) || 1, 0.25, 4)
          : 1;
      viewport.x =
        typeof rect.x === "number" && Number.isFinite(rect.x)
          ? Math.max(0, Math.round(rect.x * hostZoom))
          : 0;
      viewport.y =
        typeof rect.y === "number" && Number.isFinite(rect.y)
          ? Math.max(0, Math.round(rect.y * hostZoom))
          : 0;
      viewport.width = Math.round(rect.width * hostZoom);
      viewport.height = Math.round(rect.height * hostZoom);
    }
    // Cursor coordinates stay strictly in canonical logicalViewport space, so resizing
    // the dock or switching page <-> dock NEVER clamps or teleports the AI pointer.
    layoutActiveView();
    broadcastChromeState();
    return getStatus();
  }

  function attachContextMenu(tab) {
    const wc = tab.view.webContents;
    wc.on("context-menu", (_event, params) => {
      const host = resolveHostWindow();
      if (!host || host.isDestroyed() || !Menu) return;
      const items = [];
      if (params.linkURL && /^https?:\/\//i.test(params.linkURL)) {
        items.push(
          {
            label: "在新标签页打开链接",
            click: () => void createTab(params.linkURL, true, { projectId: tab.projectId }),
          },
          {
            label: "复制链接地址",
            click: () => clipboard?.writeText(params.linkURL),
          },
          { type: "separator" }
        );
      }
      if (params.isEditable) {
        items.push(
          { role: "cut", enabled: Boolean(params.editFlags?.canCut) },
          { role: "copy", enabled: Boolean(params.editFlags?.canCopy) },
          { role: "paste", enabled: Boolean(params.editFlags?.canPaste) },
          { role: "selectAll", enabled: Boolean(params.editFlags?.canSelectAll) },
          { type: "separator" }
        );
      } else if (params.selectionText && params.selectionText.trim()) {
        items.push({ role: "copy" }, { type: "separator" });
      }
      items.push(
        {
          label: "后退",
          enabled: wc.navigationHistory?.canGoBack?.() ?? wc.canGoBack(),
          click: () => (wc.navigationHistory?.canGoBack?.() ? wc.navigationHistory.goBack() : wc.goBack()),
        },
        {
          label: "前进",
          enabled: wc.navigationHistory?.canGoForward?.() ?? wc.canGoForward(),
          click: () => (wc.navigationHistory?.canGoForward?.() ? wc.navigationHistory.goForward() : wc.goForward()),
        },
        {
          label: "重新加载",
          click: () => wc.reload(),
        },
        { type: "separator" },
        {
          label: "检查元素 (DevTools)",
          click: () => {
            if (!wc.isDestroyed()) {
              wc.inspectElement(params.x, params.y);
            }
          },
        }
      );
      Menu.buildFromTemplate(items).popup({ window: host });
    });
  }

  function bindCdpListeners(tab) {
    if (tab.cdpListenersBound) return;
    tab.cdpListenersBound = true;
    const wc = tab.view.webContents;
    wc.debugger.on("detach", () => {
      tab.cdpAttached = false;
      tab.cdpDomEnabled = false;
      tab.cdpNetworkEnabled = false;
      if (tab.cursor.buttons !== 0) resetPointerHold(tab);
    });
    wc.debugger.on("message", (_event, method, params) => {
      if (method === "Network.requestWillBeSent") {
        const entry = {
          request_id: params.requestId,
          method: params.request?.method || "GET",
          url: params.request?.url || "",
          resource_type: params.type || "",
          status: null,
          mime_type: null,
          error: null,
          started_at: Date.now(),
          duration_ms: null,
        };
        tab.network.push(entry);
        if (tab.network.length > MAX_NETWORK_ENTRIES) {
          tab.network.splice(0, tab.network.length - MAX_NETWORK_ENTRIES);
        }
      } else if (method === "Network.responseReceived") {
        const entry = tab.network.find((e) => e.request_id === params.requestId);
        if (entry) {
          entry.status = params.response?.status ?? null;
          entry.mime_type = params.response?.mimeType ?? null;
          entry.duration_ms = Date.now() - entry.started_at;
        }
      } else if (method === "Network.loadingFailed") {
        const entry = tab.network.find((e) => e.request_id === params.requestId);
        if (entry) {
          entry.error = params.errorText || "failed";
          entry.duration_ms = Date.now() - entry.started_at;
        }
      } else if (method === "Runtime.consoleAPICalled") {
        const text = (params.args || [])
          .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ""))
          .join(" ");
        tab.console.push({
          level: params.type || "log",
          text: text.slice(0, 1000),
          ts: Date.now(),
        });
        if (tab.console.length > MAX_CONSOLE_ENTRIES) {
          tab.console.splice(0, tab.console.length - MAX_CONSOLE_ENTRIES);
        }
      } else if (method === "Runtime.exceptionThrown") {
        const details = params.exceptionDetails || {};
        const text =
          details.exception?.description ||
          details.text ||
          "Uncaught exception";
        tab.console.push({
          level: "error",
          text: String(text).slice(0, 1000),
          ts: Date.now(),
        });
        if (tab.console.length > MAX_CONSOLE_ENTRIES) {
          tab.console.splice(0, tab.console.length - MAX_CONSOLE_ENTRIES);
        }
      }
    });
  }

  function cancelCdpIdleDetach(tab) {
    if (tab && tab.cdpIdleTimer) {
      clearTimeout(tab.cdpIdleTimer);
      tab.cdpIdleTimer = null;
    }
  }

  function detachCdp(tab, { force = false } = {}) {
    if (!tab) return false;
    cancelCdpIdleDetach(tab);
    if (!force && (aiBusyCount > 0 || (tab.cursor && tab.cursor.buttons !== 0))) {
      return false;
    }
    const wc = tab.view?.webContents;
    try {
      if (wc && !wc.isDestroyed() && wc.debugger && wc.debugger.isAttached()) {
        wc.debugger.detach();
      }
    } catch {
      // ignore if already detached or destroyed
    }
    tab.cdpAttached = false;
    tab.cdpDomEnabled = false;
    tab.cdpNetworkEnabled = false;
    return true;
  }

  function scheduleCdpIdleDetach(tab, delayMs = cdpIdleDetachMs) {
    if (!tab) return;
    cancelCdpIdleDetach(tab);
    if (!tab.cdpAttached || (tab.cursor && tab.cursor.buttons !== 0)) return;
    if (!(typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs >= 0)) return;
    tab.cdpIdleTimer = setTimeout(() => {
      tab.cdpIdleTimer = null;
      detachCdp(tab);
    }, delayMs);
    if (typeof tab.cdpIdleTimer.unref === "function") {
      tab.cdpIdleTimer.unref();
    }
  }

  async function ensureCdp(tab, { enableDom = false, enableNetwork = false } = {}) {
    cancelCdpIdleDetach(tab);
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) throw new Error("Tab webContents was destroyed");
    if (!tab.cdpAttached || !wc.debugger.isAttached()) {
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach("1.3");
        }
        tab.cdpAttached = true;
        bindCdpListeners(tab);
      } catch (err) {
        if (!wc.debugger.isAttached()) {
          throw new Error(`Failed to attach Chromium debugger: ${err instanceof Error ? err.message : String(err)}`);
        }
        tab.cdpAttached = true;
        bindCdpListeners(tab);
      }
    }
    // Never send `Runtime.enable`: console logs are captured natively via `wc.on("console-message")`
    // without exposing the #1 CDP automation fingerprint checked by login/anti-bot pages.
    if (enableNetwork && !tab.cdpNetworkEnabled) {
      await cdpCommand(wc.debugger, "Network.enable", {}, 2000)
        .then(() => {
          tab.cdpNetworkEnabled = true;
        })
        .catch(() => {});
    }
    if (enableDom && !tab.cdpDomEnabled) {
      await cdpCommand(wc.debugger, "DOM.enable", {}, 3000)
        .then(() => {
          tab.cdpDomEnabled = true;
        })
        .catch(() => {});
    }
    return wc.debugger;
  }

  function browserWebPreferences() {
    return {
      session: getBrowserSession(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      zoomMode: "isolated",
    };
  }

  // Registration must be synchronous: Electron's createWindow callback must return
  // the original guest WebContents, without loading its URL a second time.
  function registerTab(view, activate = true, { deferLayout = false, returnTabId = null, projectId = null, ownerChatId = null } = {}) {
    const id = `tab-${++tabSeq}`;
    const initW = logicalViewport.width;
    const initH = logicalViewport.height;
    const startCursorX = sharedCursor.initialized
      ? clamp(sharedCursor.x, 1, Math.max(1, initW - 1))
      : Math.round(initW * (0.36 + Math.random() * 0.28));
    const startCursorY = sharedCursor.initialized
      ? clamp(sharedCursor.y, 1, Math.max(1, initH - 1))
      : Math.round(initH * (0.3 + Math.random() * 0.3));
    const tab = {
      id,
      projectId,
      // An active binding changes on switch_tab. Keep the creator for older tabs and popups.
      ownerChatId,
      view,
      cursor: {
        x: startCursorX,
        y: startCursorY,
        lastAngle: sharedCursor.lastAngle,
        lastMoveAt: sharedCursor.lastMoveAt,
        buttons: 0,
        pressedButton: null,
        pageSynced: false,
      },
      cursorPaintSeq: 0,
      userZoomFactor: 1,
      network: [],
      console: [],
      cdpAttached: false,
      cdpListenersBound: false,
      cdpDomEnabled: false,
      cdpNetworkEnabled: false,
      cdpIdleTimer: null,
      verificationRequired: null,
      lastVerificationRevealKey: "",
      attachedToHost: false,
      parkedInHidden: false,
      loading: false,
      favicon: "",
      returnTabId,
    };
    const wc = view.webContents;
    const cleanUa = buildCleanUserAgent(wc.getUserAgent());
    if (cleanUa) wc.setUserAgent(cleanUa, resolveAcceptLanguage());
    // Isolate zoom per WebContents so docked/parked tabs sharing the same origin NEVER
    // overwrite each other's zoomFactor through Chromium's shared HostZoomMap!
    if (typeof wc.setZoomMode === "function") {
      try {
        wc.setZoomMode("isolated");
      } catch {
        // ignore if unsupported in mock or older runtime
      }
    }
    if (typeof wc.setVisualZoomLevelLimits === "function") {
      void Promise.resolve(wc.setVisualZoomLevelLimits(1, 1)).catch(() => {});
    }
    wc.on("zoom-changed", (_ev, zoomDirection) => {
      if (zoomDirection === "in" || zoomDirection === "out") {
        const factor = zoomDirection === "in" ? 1.1 : 1 / 1.1;
        tab.userZoomFactor = clamp(Number((tab.userZoomFactor * factor).toFixed(3)), 0.5, 2.5);
        applyTabZoom(tab);
        broadcastChromeState();
      }
    });

    // Capture console output natively without attaching CDP or sending Runtime.enable.
    // Single-argument listener uses Electron 45's non-deprecated Event<WebContentsConsoleMessageEventParams>.
    wc.on("console-message", (details) => {
      if (!details || typeof details.message !== "string") return;
      const rawLevel = details.level;
      const levelMap = { 0: "debug", 1: "log", 2: "warning", 3: "error" };
      const level =
        typeof rawLevel === "string"
          ? (rawLevel === "info" ? "log" : rawLevel)
          : levelMap[rawLevel] || "log";
      tab.console.push({
        level,
        text: details.message.slice(0, 1000),
        ts: Date.now(),
      });
      if (tab.console.length > MAX_CONSOLE_ENTRIES) {
        tab.console.splice(0, tab.console.length - MAX_CONSOLE_ENTRIES);
      }
    });

    // Keep Chromium's native browsing-context relationship (opener, postMessage,
    // named windows, noopener and POST bodies). Deny-and-loadURL loses all of it.
    wc.setWindowOpenHandler(({ url }) => {
      const normalized = String(url || "").trim();
      if (normalized && normalized !== "about:blank" && !/^https?:/i.test(normalized)) {
        return { action: "deny" };
      }
      return {
        action: "allow",
        // Tabs have an independent lifetime, as they did before native popups.
        outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences: browserWebPreferences() },
        createWindow: (options) => {
          const wasActive = presentedTabId() === id;
          const childView = new WebContentsView({ webContents: options.webContents });
          const newTab = registerTab(childView, false, { deferLayout: true, returnTabId: id, projectId, ownerChatId });
          for (const [ownerChat, boundId] of chatTabBindings.entries()) {
            if (boundId === id) {
              chatTabBindings.set(ownerChat, newTab.id);
            }
          }
          // Defer only presentation, never native creation, until Aura capture is released.
          void (async () => {
            const waitUntil = Date.now() + 450;
            while (hasActivePointerHold() && Date.now() < waitUntil) await sleep(15);
            if (!tabs.has(newTab.id) || newTab.view.webContents.isDestroyed()) return;
            if (wasActive && presentedTabId() === id) selectTab(newTab);
            layoutActiveView();
            broadcastChromeState();
          })().catch(() => {});
          return childView.webContents;
        },
      };
    });
    // window.close() destroys native OAuth guests without going through close_tab.
    wc.once("destroyed", () => {
      if (tabs.has(id)) closeTab(id);
    });

    // Re-enforce canonical viewport zoom across cross-origin navigations because Chromium's
    // per-origin HostZoomMap otherwise resets zoomFactor to 1.0 on new origins.
    wc.on("did-start-navigation", (_ev, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame !== false) {
        tab.navigationId = (tab.navigationId || 0) + 1;
        tab.navigationError = null;
        tab.retryAfterStop = null;
        applyTabZoom(tab);
        broadcastChromeState();
      }
    });
    wc.on("did-start-loading", () => {
      tab.loading = true;
      applyTabZoom(tab);
      broadcastChromeState();
    });
    wc.on("did-stop-loading", () => {
      tab.loading = false;
      applyTabZoom(tab);
      broadcastChromeState();
    });
    wc.on("dom-ready", () => {
      applyTabZoom(tab);
    });
    wc.on("did-finish-load", () => {
      applyTabZoom(tab);
    });
    wc.on("page-favicon-updated", (_ev, favicons) => {
      if (Array.isArray(favicons) && favicons.length > 0 && typeof favicons[0] === "string") {
        tab.favicon = favicons[0];
        broadcastChromeState();
      }
    });
    wc.on("page-title-updated", () => broadcastChromeState());
    wc.on("did-start-navigation", (_ev, _url, isInPlace, isMainFrame) => {
      if (isMainFrame !== false && !isInPlace && aiBusyCount === 0 && tab.cursor.buttons === 0 && tab.cdpAttached) {
        detachCdp(tab, { force: true });
      }
    });
    wc.on("did-navigate", () => {
      tab.explicitLoad = null;
      tab.retryAfterStop = null;
      tab.favicon = "";
      tab.cursor.pageSynced = false;
      resetPointerHold(tab);
      tab.verificationRequired = null;
      tab.lastVerificationRevealKey = "";
      if (aiBusyCount === 0 && tab.cdpAttached) {
        detachCdp(tab, { force: true });
      }
      applyTabZoom(tab);
      broadcastChromeState();
    });
    wc.on("did-navigate-in-page", () => {
      applyTabZoom(tab);
      broadcastChromeState();
    });
    attachContextMenu(tab);

    view.setBounds({
      x: 0,
      y: 0,
      width: logicalViewport.width,
      height: logicalViewport.height,
    });
    view.setVisible(false);
    tabs.set(id, tab);
    if (!selectedTabByProject.has(projectId)) selectedTabByProject.set(projectId, id);
    if (activate || !activeTabId) {
      selectTab(tab);
    }
    if (!deferLayout) layoutActiveView();
    return tab;
  }

  async function createTab(initialUrl = "about:blank", activate = true, { background = false, projectId = null, ownerChatId = null } = {}) {
    if (!resolveHostWindow()) {
      throw new Error("Subwake main window is not ready to host the embedded browser");
    }
    const view = new WebContentsView({ webPreferences: browserWebPreferences() });
    const tab = registerTab(view, activate, { projectId, ownerChatId });
    const wc = view.webContents;

    const targetUrl = normalizeUrl(initialUrl);
    if (targetUrl !== "about:blank") {
      if (!background && typeof onRevealRequested === "function") {
        onRevealRequested({ focus: false, mode: "auto", project_id: tab.projectId });
      }
      await loadTabUrl(tab, targetUrl, "domcontentloaded", 25000);
    } else {
      await withTimeout(wc.loadURL("about:blank"), 4000, "Initial blank tab load timed out").catch(() => {});
    }
    liveTabContents(tab);
    broadcastChromeState();
    return tab;
  }

  function switchTab(tabId) {
    if (!tabs.has(tabId)) {
      throw new Error(`Tab not found: ${tabId}`);
    }
    const prevTab = tabs.get(presentedTabId());
    if (prevTab) syncSharedCursorFromTab(prevTab);
    const nextTab = tabs.get(tabId);
    selectTab(nextTab);
    if (nextTab && sharedCursor.initialized) {
      const vp = getViewportSize(nextTab);
      nextTab.cursor.x = clamp(sharedCursor.x, 1, vp.width - 1);
      nextTab.cursor.y = clamp(sharedCursor.y, 1, vp.height - 1);
      nextTab.cursor.lastAngle = sharedCursor.lastAngle;
      nextTab.cursor.lastMoveAt = sharedCursor.lastMoveAt;
      nextTab.cursor.pageSynced = false;
    }
    layoutActiveView();
    broadcastChromeState();
    return nextTab;
  }

  function closeTab(tabId) {
    const tab = tabs.get(tabId);
    if (!tab) throw new Error(`Tab not found: ${tabId}`);
    // Remove first: closing a live guest also synchronously emits destroyed.
    tabs.delete(tabId);
    tab.pendingLoad?.cancel();
    clearTimeout(tab.pointerHoldTimer);
    tab.pointerHoldTimer = null;
    const host = resolveHostWindow();
    if (host && !host.isDestroyed() && tab.attachedToHost) {
      try {
        host.contentView.removeChildView(tab.view);
      } catch {
        // ignore
      }
      tab.attachedToHost = false;
    }
    if (parkingWin && !parkingWin.isDestroyed() && tab.parkedInHidden) {
      try {
        parkingWin.contentView.removeChildView(tab.view);
      } catch {
        // ignore
      }
      tab.parkedInHidden = false;
    }
    try {
      cancelCdpIdleDetach(tab);
      if (!tab.view.webContents.isDestroyed()) {
        if (tab.cdpAttached) tab.view.webContents.debugger.detach();
        tab.view.webContents.close({ waitForBeforeUnload: false });
      }
    } catch {
      // ignore
    }
    if (activeTabId === tabId) {
      syncSharedCursorFromTab(tab);
    }
    for (const [ownerChat, boundId] of chatTabBindings.entries()) {
      if (boundId === tabId) {
        if (tabs.has(tab.returnTabId)) chatTabBindings.set(ownerChat, tab.returnTabId);
        else chatTabBindings.delete(ownerChat);
      }
    }
    if (selectedTabByProject.get(tab.projectId) === tabId) {
      const sibling = tabs.get(tab.returnTabId) ?? [...tabs.values()].reverse().find(t => t.projectId === tab.projectId);
      if (sibling) selectedTabByProject.set(tab.projectId, sibling.id);
      else selectedTabByProject.delete(tab.projectId);
    }
    if (activeTabId === tabId) {
      const lastTab = [...tabs.values()].at(-1);
      activeTabId = selectedTabByProject.get(tab.projectId) ?? selectedTabByProject.get(lastTab?.projectId) ?? null;
      const nextTab = activeTabId ? tabs.get(activeTabId) : null;
      if (nextTab) {
        if (sharedCursor.initialized) {
          const vp = getViewportSize(nextTab);
          nextTab.cursor.x = clamp(sharedCursor.x, 1, vp.width - 1);
          nextTab.cursor.y = clamp(sharedCursor.y, 1, vp.height - 1);
          nextTab.cursor.lastAngle = sharedCursor.lastAngle;
          nextTab.cursor.lastMoveAt = sharedCursor.lastMoveAt;
        }
        nextTab.cursor.pageSynced = false;
      }
    }
    layoutActiveView();
    broadcastChromeState();
  }

  async function resolveActiveTab(
    tabId,
    {
      background = false,
      chatId = null,
      projectId,
      allowCreateOnConflict = false,
      allowReadShared = false,
      requireHistory = false,
    } = {}
  ) {
    if (tabId) {
      const target = tabs.get(tabId);
      if (!target) throw new Error(`Tab not found: ${tabId}`);
      bindChatToTab(chatId, target.id);
      return target;
    }
    if (chatId) {
      const boundId = chatTabBindings.get(chatId);
      const bound = tabs.get(boundId);
      if (bound && (projectId === undefined || bound.projectId === projectId)) {
        return bound;
      }
      if (boundId) {
        chatTabBindings.delete(chatId);
      }
    }
    const candidateId = projectId === undefined ? presentedTabId() : selectedTabByProject.get(projectId);
    if (candidateId && tabs.has(candidateId)) {
      if (chatId && isTabOwnedByOtherChat(candidateId, chatId)) {
        if (allowCreateOnConflict) {
          const fresh = await createTab("about:blank", !background, { background, projectId, ownerChatId: chatId });
          bindChatToTab(chatId, fresh.id);
          return fresh;
        }
        if (allowReadShared) {
          return tabs.get(candidateId);
        }
        throw new Error(
          `Active tab ${candidateId} belongs to another chat session; call navigate or open_tab to create your own tab, or pass tab_id explicitly.`
        );
      }
      const active = tabs.get(candidateId);
      bindChatToTab(chatId, active.id);
      return active;
    }
    if (requireHistory) {
      throw Object.assign(new Error("No active tab with browser history"), { code: "NAV_FAILED", tabId: null });
    }
    const created = await createTab("about:blank", !background, { background, projectId, ownerChatId: chatId });
    bindChatToTab(chatId, created.id);
    return created;
  }

  function navigationCancelled(tab) {
    return Object.assign(new Error("Browser navigation cancelled"), {
      code: "NAV_CANCELLED", tabId: tab.id,
    });
  }

  function liveTabContents(tab) {
    if (tabs.get(tab.id) !== tab || tab.view.webContents.isDestroyed()) throw navigationCancelled(tab);
    return tab.view.webContents;
  }

  function loadTabUrl(tab, url, waitUntil = "domcontentloaded", timeoutMs = 25000) {
    return runTabNavigation(tab, { url, waitUntil, timeoutMs, start: wc => wc.loadURL(url) });
  }

  async function runTabNavigation(tab, { url, start, waitUntil = "commit", timeoutMs }) {
    const wc = liveTabContents(tab);
    const deadline = Math.max(1000, Math.min(120000, Number(timeoutMs) || 25000));
    // Address entry, history and reload all compete for the same main frame.
    const replacingLoad = tab.loading || wc.isLoading();
    tab.pendingLoad?.cancel();
    const navigation = { url, cancelled: false, cancel: () => {} };
    tab.pendingLoad = navigation;
    tab.explicitLoad = url ? navigation : null;
    tab.navigationError = null;
    tab.retryAfterStop = null;
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        let started = false;
        const done = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          wc.removeListener("dom-ready", onDomReady);
          wc.removeListener("did-finish-load", onFinishLoad);
          wc.removeListener("did-fail-load", onFailLoad);
          wc.removeListener("did-fail-provisional-load", onFailLoad);
          wc.removeListener("did-start-navigation", onStart);
          wc.removeListener("did-navigate", onDidNavigate);
          wc.removeListener("did-navigate-in-page", onInPage);
          wc.removeListener("destroyed", onDestroyed);
          if (err) reject(err);
          else resolve();
        };
        navigation.cancel = () => {
          navigation.cancelled = true;
          done(navigationCancelled(tab));
        };
        const onStart = (event, _url, _inPlace, isMainFrame) => {
          if ((event?.isMainFrame ?? isMainFrame) === false) return;
          if (started && !url) navigation.cancel();
          started = true;
        };
        const onDidNavigate = () => {
          if (waitUntil === "commit" && (!replacingLoad || started)) done();
        };
        const onInPage = (_event, _url, isMainFrame) => {
          if (isMainFrame !== false && (!replacingLoad || started)) done();
        };
        const onDomReady = () => {
          if (waitUntil === "domcontentloaded") done();
        };
        const onFinishLoad = () => {
          // History and reload require a new commit. The previous document may still finish.
          if (url) done();
        };
        const onDestroyed = () => navigation.cancel();
        const failed = (reason) => {
          if (settled) return;
          if (tab.pendingLoad !== navigation || wc.isDestroyed()) return navigation.cancel();
          tab.navigationError = reason;
          // Only offer the explicit address. Never repeat a page POST or a
          // form submission when Chromium stops before commit.
          if (tab.explicitLoad === navigation) tab.retryAfterStop = url;
          done(Object.assign(new Error(reason === "timeout" ? "Navigation timed out" : "Page failed to load"), {
            code: "NAV_FAILED", tabId: tab.id,
          }));
          if (reason === "timeout") wc.stop?.();
          broadcastChromeState();
        };
        const onFailLoad = (_ev, errorCode, _description, _target, isMainFrame) => {
          if (isMainFrame === false || (replacingLoad && !started)) return;
          // loadURL rejects its own promise on abort. History and reload return void.
          if (errorCode !== -3) failed("failed");
          else if (!url) navigation.cancel();
        };
        const timer = setTimeout(() => failed("timeout"), deadline);
        timer.unref?.();
        wc.on("dom-ready", onDomReady);
        wc.on("did-finish-load", onFinishLoad);
        wc.on("did-fail-load", onFailLoad);
        wc.on("did-fail-provisional-load", onFailLoad);
        wc.on("did-start-navigation", onStart);
        wc.on("did-navigate", onDidNavigate);
        wc.on("did-navigate-in-page", onInPage);
        wc.once("destroyed", onDestroyed);
        const onError = (err) => {
          if (settled) return;
          if (err?.code === "ERR_ABORTED" || err?.errno === -3) navigation.cancel();
          else failed("failed");
        };
        try {
          Promise.resolve(start(wc)).catch(onError);
        } catch (err) {
          onError(err);
        }
      });
      applyTabZoom(tab);
      if (waitUntil === "networkidle") {
        if (!await waitForNetworkIdle(tab, Math.min(deadline, 10000))) {
          throw new Error("Page did not become idle before timeout");
        }
      } else if (url) {
        await sleep(120);
      }
      if (navigation.cancelled || tab.pendingLoad !== navigation || wc.isDestroyed()) throw navigationCancelled(tab);
      applyTabZoom(tab);
    } finally {
      if (tab.explicitLoad === navigation) tab.explicitLoad = null;
      if (tab.pendingLoad === navigation) tab.pendingLoad = null;
    }
  }

  async function waitForNetworkIdle(tab, timeoutMs = 8000) {
    const start = Date.now();
    const quietMs = 550;
    while (Date.now() - start < timeoutMs) {
      liveTabContents(tab);
      const recent = tab.network[tab.network.length - 1];
      const inFlight = tab.network.some(
        (e) => e.status === null && e.error === null && Date.now() - e.started_at < 15000
      );
      if (!inFlight && (!recent || Date.now() - recent.started_at >= quietMs)) {
        return true;
      }
      await sleep(120);
    }
    return false;
  }

  function getViewportSize(tab) {
    const effZoom = getEffectiveZoomFactor(tab);
    const isVisibleActive = Boolean(
      tab && tab.id === presentedTabId() && tab.attachedToHost && viewport.visible
    );
    const dipW = isVisibleActive ? fittedDisplay.width : logicalViewport.width;
    const dipH = isVisibleActive ? fittedDisplay.height : logicalViewport.height;
    return {
      width: Math.max(320, Math.round(dipW / effZoom)),
      height: Math.max(240, Math.round(dipH / effZoom)),
    };
  }

  async function resolvePoint(tab, params, prefix = "") {
    const refKey = prefix ? `${prefix}_ref` : "ref";
    const selKey = prefix ? `${prefix}_selector` : "selector";
    const xKey = prefix ? `${prefix}_x` : "x";
    const yKey = prefix ? `${prefix}_y` : "y";
    const ref = params[refKey];
    const selector = params[selKey];
    const humanize = params.humanize !== false;
    if (ref || selector) {
      const inspectTarget = (scrollMode) =>
        execJs(
          tab.view.webContents,
          buildResolveTargetScript({
            ref,
            selector,
            offsetX: params.offset_x,
            offsetY: params.offset_y,
            scrollMode,
          }),
          true,
          10000
        );

      let res = await inspectTarget(humanize ? "none" : "instant");
      if (!res || !res.ok) {
        throw new Error(res?.error || `Could not locate target ${ref || selector}`);
      }

      // If target lies off-screen in humanized mode, scroll there organically via
      // momentum wheel flicks aimed inside the actual scroll container (not a stale sidebar).
      if (humanize && res.in_view === false && res.viewport && Array.isArray(res.rect)) {
        const vpH = Math.max(200, res.viewport.height || getViewportSize(tab).height);
        const vpW = Math.max(240, res.viewport.width || getViewportSize(tab).width);
        const targetBandY = vpH * (0.36 + Math.random() * 0.22);
        const targetBandX = vpW * (0.38 + Math.random() * 0.24);
        const elemCenterY = res.rect[1] + res.rect[3] * 0.5;
        const elemCenterX = res.rect[0] + res.rect[2] * 0.5;
        const needDy =
          res.rect[1] < 24 || res.rect[1] + res.rect[3] > vpH - 24
            ? Math.round(elemCenterY - targetBandY)
            : 0;
        const needDx =
          res.rect[0] < 16 || res.rect[0] + res.rect[2] > vpW - 16
            ? Math.round(elemCenterX - targetBandX)
            : 0;
        if (Math.abs(needDy) >= 16 || Math.abs(needDx) >= 16) {
          const scrollOpts = {
            delta_x: clamp(needDx, -2400, 2400),
            delta_y: clamp(needDy, -3200, 3200),
            smooth: true,
            humanize: true,
          };
          // Aim wheel inside the element's scroll container (or central band) if cursor sits
          // outside the container or near a sidebar/edge that won't scroll the target pane.
          const scRect = Array.isArray(res.scroll_container_rect) && res.scroll_container_rect.length === 4
            ? res.scroll_container_rect
            : null;
          const cursorOutsideContainer = scRect
            ? tab.cursor.x < scRect[0] + 8 ||
              tab.cursor.x > scRect[0] + scRect[2] - 8 ||
              tab.cursor.y < scRect[1] + 8 ||
              tab.cursor.y > scRect[1] + scRect[3] - 8
            : tab.cursor.x < vpW * 0.14 ||
              tab.cursor.x > vpW * 0.86 ||
              tab.cursor.y < vpH * 0.14 ||
              tab.cursor.y > vpH * 0.86;
          if (cursorOutsideContainer && Array.isArray(res.scroll_aim) && res.scroll_aim.length === 2) {
            scrollOpts.x = clamp(Math.round(res.scroll_aim[0] + (Math.random() - 0.5) * 32), 2, vpW - 2);
            scrollOpts.y = clamp(Math.round(res.scroll_aim[1] + (Math.random() - 0.5) * 24), 2, vpH - 2);
          }
          await scrollAt(tab, scrollOpts);
          await sleep(sampleHumanPauseMs("after_scroll"));
          const afterWheel = await inspectTarget("none");
          if (afterWheel && afterWheel.ok) {
            res = afterWheel;
          }
        }
        // Fallback for nested scroll containers or long distances where wheel didn't reach target:
        // trigger smooth scrollIntoView and poll until rect settles (up to 650ms), then instant fallback.
        if (res.in_view === false) {
          const smoothRes = await inspectTarget("smooth");
          if (smoothRes && smoothRes.ok) res = smoothRes;
          let prevSig = Array.isArray(res.rect) ? res.rect.join(",") : "";
          let stableTicks = 0;
          const settleDeadline = Date.now() + 650;
          while (Date.now() < settleDeadline && res.in_view === false) {
            await sleep(75);
            const polled = await inspectTarget("none");
            if (!polled || !polled.ok) break;
            res = polled;
            const sig = Array.isArray(res.rect) ? res.rect.join(",") : "";
            if (sig === prevSig) {
              stableTicks += 1;
              if (stableTicks >= 2) break;
            } else {
              prevSig = sig;
              stableTicks = 0;
            }
          }
          if (res.in_view === false) {
            const instRes = await inspectTarget("instant");
            if (instRes && instRes.ok) res = instRes;
          }
        }
      }

      // If a fixed/sticky navbar or bottom bar covers the target's center, nudge scroll clear of it.
      if (typeof res.occluded_sticky_delta_y === "number" && Math.abs(res.occluded_sticky_delta_y) >= 12) {
        await scrollAt(tab, {
          delta_x: 0,
          delta_y: clamp(res.occluded_sticky_delta_y, -280, 280),
          smooth: humanize,
          humanize,
        });
        await sleep(humanize ? 90 : 25);
        const afterNudge = await inspectTarget("none");
        if (afterNudge && afterNudge.ok) {
          res = afterNudge;
        }
      }

      const vpW = Math.max(1, res.viewport?.width || getViewportSize(tab).width);
      const vpH = Math.max(1, res.viewport?.height || getViewportSize(tab).height);
      let visRect = null;
      if (Array.isArray(res.visible_rect) && res.visible_rect.length === 4) {
        visRect = res.visible_rect;
      } else if (res.visible_rect !== null && Array.isArray(res.rect) && res.rect.length === 4) {
        const vl = Math.max(0, res.rect[0]);
        const vt = Math.max(0, res.rect[1]);
        const vr = Math.min(vpW, res.rect[0] + res.rect[2]);
        const vb = Math.min(vpH, res.rect[1] + res.rect[3]);
        if (vr - vl >= 1 && vb - vt >= 1) {
          visRect = [Math.round(vl), Math.round(vt), Math.round(vr - vl), Math.round(vb - vt)];
        }
      }
      if (!visRect || visRect[2] < 1 || visRect[3] < 1) {
        throw new Error(
          `Target ${ref || selector} is outside the visible viewport after scrolling (rect=${JSON.stringify(res.rect || null)}, viewport=${vpW}x${vpH}); scroll its container or take a fresh snapshot.`
        );
      }

      const hasExplicitOffset =
        typeof params.offset_x === "number" || typeof params.offset_y === "number";
      let targetX = Math.round(visRect[0] + visRect[2] * 0.5);
      let targetY = Math.round(visRect[1] + visRect[3] * 0.5);
      if (hasExplicitOffset) {
        const rawX = Number(res.raw_x);
        const rawY = Number(res.raw_y);
        if (rawX < 0 || rawX >= vpW || rawY < 0 || rawY >= vpH) {
          throw new Error(
            `Requested offset on ${ref || selector} resolves outside the visible viewport (${rawX}, ${rawY} in ${vpW}x${vpH})`
          );
        }
        targetX = clamp(Math.round(rawX), 0, vpW - 1);
        targetY = clamp(Math.round(rawY), 0, vpH - 1);
      } else if (humanize) {
        const picked = pickHumanPointInRect(visRect, {
          fromX: tab.cursor.x,
          fromY: tab.cursor.y,
          viewportWidth: vpW,
          viewportHeight: vpH,
          tag: res.tag,
          inputType: res.input_type,
        });
        targetX = picked.x;
        targetY = picked.y;
      }
      return {
        x: targetX,
        y: targetY,
        rect: visRect,
        tag: res.tag,
        input_type: res.input_type,
        viewport: res.viewport || { width: vpW, height: vpH },
      };
    }
    if (typeof params[xKey] === "number" && typeof params[yKey] === "number") {
      const vp = getViewportSize(tab);
      return {
        x: clamp(Math.round(params[xKey]), 0, vp.width - 1),
        y: clamp(Math.round(params[yKey]), 0, vp.height - 1),
        viewport: vp,
      };
    }
    throw new Error(`Provide ${refKey}, ${selKey}, or numeric (${xKey}, ${yKey}) coordinates`);
  }

  async function paintCursor(tab, x, y, pulse = false) {
    const seq = ++tab.cursorPaintSeq;
    try {
      await execJs(tab.view.webContents, CURSOR_UPDATE_SCRIPT(seq, x, y, pulse), false, 1500);
    } catch {
      // ignore if page is mid-navigation or blank
    }
  }

  /**
   * Ensure the current page document has received at least one anchor `mouseMoved`
   * at `tab.cursor` so the first gesture after navigation/tab-switch never jumps in
   * mid-flight from an undefined pointer origin.
   */
  async function ensureCursorPageSynced(tab, dbg, modMask = 0) {
    if (tab.cursor.pageSynced) return;
    const vp = getViewportSize(tab);
    const ax = clamp(Math.round(tab.cursor.x), 0, vp.width - 1);
    const ay = clamp(Math.round(tab.cursor.y), 0, vp.height - 1);
    tab.cursor.x = ax;
    tab.cursor.y = ay;
    await cdpCommand(
      dbg,
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x: ax,
        y: ay,
        button: tab.cursor.pressedButton || undefined,
        buttons: tab.cursor.buttons || 0,
        pointerType: "mouse",
        modifiers: modMask,
      },
      3000
    );
    tab.cursor.pageSynced = true;
    void paintCursor(tab, ax, ay, false);
  }

  /**
   * Play subtle 1-2px physiological hand micro-tremor twitches while resting on a
   * target during pre-click visual fixation or hover dwell (strictly bounded inside
   * safe target interior bounds).
   */
  async function playDwellTremor(tab, dbg, durationMs, { rect = null, viewport: vpArg, modMask = 0, buttons = 0, button } = {}) {
    const dur = Math.max(0, Math.round(Number(durationMs) || 0));
    if (dur <= 0) return;
    const vp = vpArg || getViewportSize(tab);
    const twitches = buildHumanDwellTremor({
      x: tab.cursor.x,
      y: tab.cursor.y,
      durationMs: dur,
      rect,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    });
    if (twitches.length === 0) {
      await sleep(dur);
      return;
    }
    const startAt = performance.now();
    let elapsed = 0;
    for (const tw of twitches) {
      elapsed += tw.delayMs;
      await preciseWaitUntil(startAt + elapsed, 4, 0);
      await cdpCommand(
        dbg,
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          x: tw.x,
          y: tw.y,
          button: buttons ? button || tab.cursor.pressedButton || "left" : undefined,
          buttons,
          pointerType: "mouse",
          modifiers: modMask,
        },
        3000
      );
      tab.cursor.x = tw.x;
      tab.cursor.y = tw.y;
      tab.cursor.pageSynced = true;
      void paintCursor(tab, tw.x, tw.y, false);
    }
    const leftover = Math.round(startAt + dur - performance.now());
    if (leftover >= 2) await sleep(leftover);
    syncSharedCursorFromTab(tab);
  }

  /**
   * Move pointer using isolated CDP `Input.dispatchMouseEvent` along a 500 Hz
   * biomechanical human trajectory with multi-band hand jitter by default
   * (`humanize !== false`), paced with sub-millisecond hybrid waiting so Windows
   * timer granularity never causes bursting or pixel jumps.
   * Automatically maintains held button state (`buttons`) when moving after `mouse_down`.
   */
  async function moveMouse(tab, toX, toY, opts = {}) {
    const dbg = await ensureCdp(tab);
    const vp = opts.viewport || getViewportSize(tab);
    syncCursorFromRealPointer(tab, vp);
    const humanize = opts.humanize !== false;
    const pollingHz = clamp(Number(opts.polling_hz ?? opts.pollingHz) || 500, 60, 1000);
    const minEventGapMs = pollingHz >= 350 ? 1.0 : pollingHz >= 180 ? 2.0 : 3.5;
    const modifiers = normalizeModifiers(opts.modifiers);
    const modMask = cdpModifierBitmask(modifiers);
    const isHeldDrag = tab.cursor.buttons !== 0 || Boolean(opts.dragMode);
    const heldButtons = typeof opts.buttons === "number" ? opts.buttons : tab.cursor.buttons || 0;
    const heldButtonName = opts.button || tab.cursor.pressedButton || (heldButtons ? "left" : undefined);

    const now = performance.now();
    const recentAngle =
      typeof tab.cursor.lastAngle === "number" &&
      now - (tab.cursor.lastMoveAt || 0) < 1800
        ? tab.cursor.lastAngle
        : undefined;
    const targetRect = Array.isArray(opts.rect) && opts.rect.length === 4 ? opts.rect : null;
    const startX = clamp(Math.round(tab.cursor.x), 0, vp.width - 1);
    const startY = clamp(Math.round(tab.cursor.y), 0, vp.height - 1);
    tab.cursor.x = startX;
    tab.cursor.y = startY;

    const pathBuilder = isHeldDrag ? buildHumanDragPath : buildHumanMousePath;
    const pathPoints = pathBuilder({
      fromX: startX,
      fromY: startY,
      toX,
      toY,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      targetWidth: targetRect ? targetRect[2] : opts.targetWidth,
      targetHeight: targetRect ? targetRect[3] : opts.targetHeight,
      prevAngle: recentAngle,
      persona: mousePersona,
      steps: opts.steps,
      durationMs: opts.duration_ms,
      pollingHz,
      jitterFactor: opts.jitter_factor ?? opts.jitterFactor,
      humanize,
      overshoot: isHeldDrag ? false : opts.overshoot,
    });

    // Anchor pointer smoothly at `(startX, startY)` if page hasn't seen a cursor event yet
    if (
      humanize &&
      !tab.cursor.pageSynced &&
      pathPoints.length > 0 &&
      (pathPoints[0].x !== startX || pathPoints[0].y !== startY)
    ) {
      await ensureCursorPageSynced(tab, dbg, modMask);
      await preciseWaitUntil(performance.now() + Math.max(2, Math.round(1000 / pollingHz)), minEventGapMs, 0);
    }

    const t0 = performance.now();
    let scheduledMs = 0;
    let lastEventAt = 0;
    let lastPaintAt = 0;
    for (let i = 0; i < pathPoints.length; i += 1) {
      const pt = pathPoints[i];
      if (humanize && i > 0 && lastEventAt > 0) {
        await preciseWaitUntil(t0 + scheduledMs, minEventGapMs, lastEventAt);
      }
      await cdpCommand(
        dbg,
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          x: pt.x,
          y: pt.y,
          button: heldButtons ? heldButtonName : undefined,
          buttons: heldButtons,
          pointerType: "mouse",
          modifiers: modMask,
        },
        3000
      );
      lastEventAt = performance.now();
      tab.cursor.x = pt.x;
      tab.cursor.y = pt.y;
      tab.pointerHoldTimer?.refresh?.();
      tab.cursor.pageSynced = true;
      // Keep DOM visual cursor overlay at ~60fps so executeJavaScript never throttles 500 Hz CDP input
      const paintNow = lastEventAt;
      if (
        i === 0 ||
        i === pathPoints.length - 1 ||
        paintNow - lastPaintAt >= 16
      ) {
        lastPaintAt = paintNow;
        void paintCursor(tab, pt.x, pt.y, false);
      }
      if (pt.delayMs > 0) {
        scheduledMs += pt.delayMs;
      }
    }
    const totalDx = tab.cursor.x - startX;
    const totalDy = tab.cursor.y - startY;
    if (Math.hypot(totalDx, totalDy) > 4) {
      tab.cursor.lastAngle = Math.atan2(totalDy, totalDx);
      tab.cursor.lastMoveAt = performance.now();
    }
    syncSharedCursorFromTab(tab);
    return {
      x: tab.cursor.x,
      y: tab.cursor.y,
      steps: pathPoints.length,
      polling_hz: pollingHz,
      humanized: humanize,
    };
  }

  async function clickAt(tab, x, y, opts = {}) {
    const dbg = await ensureCdp(tab);
    const button = ["left", "right", "middle"].includes(opts.button) ? opts.button : "left";
    const cdpButtons = button === "left" ? 1 : button === "right" ? 2 : 4;
    const clickCount = clamp(Number(opts.click_count) || 1, 1, 3);
    const modifiers = normalizeModifiers(opts.modifiers);
    const modMask = cdpModifierBitmask(modifiers);
    const humanize = opts.humanize !== false;
    const targetRect = Array.isArray(opts.rect) && opts.rect.length === 4 ? opts.rect : null;
    const vp = opts.viewport || getViewportSize(tab);

    const moved = await moveMouse(tab, x, y, {
      humanize,
      duration_ms: opts.duration_ms,
      steps: opts.steps,
      polling_hz: opts.polling_hz,
      jitter_factor: opts.jitter_factor,
      overshoot: opts.overshoot,
      modifiers,
      viewport: vp,
      rect: targetRect,
    });

    const timings = humanize
      ? sampleHumanClickTimings({
          targetWidth: targetRect ? targetRect[2] : 48,
          targetHeight: targetRect ? targetRect[3] : 32,
          clickCount,
          handedness: mousePersona.handedness,
        })
      : {
          preClickMs: 0,
          presses: Array.from({ length: clickCount }, (_, idx) => ({
            holdMs: 12,
            afterMs: idx < clickCount - 1 ? 15 : 0,
            slipX: 0,
            slipY: 0,
          })),
        };

    if (timings.preClickMs > 0) {
      // Only add pre-click dwell micro-tremor when bounded inside a known element rect;
      // explicit (x, y) coordinate clicks stay exact on the requested pixel.
      if (humanize && targetRect) {
        await playDwellTremor(tab, dbg, timings.preClickMs, {
          rect: targetRect,
          viewport: vp,
          modMask,
        });
      } else {
        await sleep(timings.preClickMs);
      }
    }
    void paintCursor(tab, tab.cursor.x, tab.cursor.y, true);

    let clickX = tab.cursor.x;
    let clickY = tab.cursor.y;
    for (let c = 1; c <= clickCount; c += 1) {
      const press = timings.presses[c - 1];
      await cdpCommand(
        dbg,
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          x: clickX,
          y: clickY,
          button,
          buttons: cdpButtons,
          clickCount: c,
          pointerType: "mouse",
          modifiers: modMask,
        },
        4000
      );
      tab.cursor.buttons = cdpButtons;
      tab.cursor.pressedButton = button;
      tab.cursor.pageSynced = true;
      // Optional 1px natural finger micro-slip while depressing the button (only if safely inside target)
      let releaseX = clickX;
      let releaseY = clickY;
      try {
        if (humanize && (press.slipX !== 0 || press.slipY !== 0)) {
          const candX = clamp(clickX + press.slipX, 1, vp.width - 1);
          const candY = clamp(clickY + press.slipY, 1, vp.height - 1);
          const safeInRect =
            Boolean(targetRect) &&
            candX >= targetRect[0] + 3 &&
            candX <= targetRect[0] + targetRect[2] - 3 &&
            candY >= targetRect[1] + 3 &&
            candY <= targetRect[1] + targetRect[3] - 3;
          if (safeInRect) {
            await sleep(Math.max(12, Math.round(press.holdMs * 0.55)));
            await cdpCommand(
              dbg,
              "Input.dispatchMouseEvent",
              {
                type: "mouseMoved",
                x: candX,
                y: candY,
                button,
                buttons: cdpButtons,
                pointerType: "mouse",
                modifiers: modMask,
              },
              3000
            );
            releaseX = candX;
            releaseY = candY;
            tab.cursor.x = candX;
            tab.cursor.y = candY;
            void paintCursor(tab, candX, candY, false);
            await sleep(Math.max(10, press.holdMs - Math.round(press.holdMs * 0.55)));
          } else {
            await sleep(press.holdMs);
          }
        } else {
          await sleep(press.holdMs);
        }
      } finally {
        await cdpCommand(
          dbg,
          "Input.dispatchMouseEvent",
          {
            type: "mouseReleased",
            x: releaseX,
            y: releaseY,
            button,
            buttons: 0,
            clickCount: c,
            pointerType: "mouse",
            modifiers: modMask,
          },
          4000
        ).catch(() => {});
        resetPointerHold(tab);
      }
      clickX = releaseX;
      clickY = releaseY;
      syncSharedCursorFromTab(tab);
      if (press.afterMs > 0) await sleep(press.afterMs);
    }

    // Subtle organic post-click wrist-relaxation micro-drift (2-7px at 500 Hz)
    // on standalone clicks so the pointer doesn't freeze rigidly on the exact release pixel
    if (humanize && !opts.skip_relax_drift) {
      const relaxPollingHz = clamp(Number(opts.polling_hz ?? opts.pollingHz) || 500, 60, 1000);
      const relaxGapMs = relaxPollingHz >= 350 ? 1.0 : relaxPollingHz >= 180 ? 2.0 : 3.5;
      const relaxPts = buildPostClickRelaxDrift({
        x: tab.cursor.x,
        y: tab.cursor.y,
        prevAngle: tab.cursor.lastAngle,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        persona: mousePersona,
        pollingHz: relaxPollingHz,
      });
      if (relaxPts.length > 0) {
        const relaxT0 = performance.now();
        let relaxScheduled = 0;
        let relaxLastAt = 0;
        let relaxLastPaint = 0;
        for (let i = 0; i < relaxPts.length; i += 1) {
          const rpt = relaxPts[i];
          relaxScheduled += rpt.delayMs;
          await preciseWaitUntil(relaxT0 + relaxScheduled, relaxGapMs, relaxLastAt);
          await cdpCommand(
            dbg,
            "Input.dispatchMouseEvent",
            {
              type: "mouseMoved",
              x: rpt.x,
              y: rpt.y,
              buttons: 0,
              pointerType: "mouse",
              modifiers: modMask,
            },
            3000
          ).catch(() => {});
          relaxLastAt = performance.now();
          tab.cursor.x = rpt.x;
          tab.cursor.y = rpt.y;
          tab.cursor.pageSynced = true;
          if (i === relaxPts.length - 1 || relaxLastAt - relaxLastPaint >= 16) {
            relaxLastPaint = relaxLastAt;
            void paintCursor(tab, rpt.x, rpt.y, false);
          }
        }
        syncSharedCursorFromTab(tab);
      }
    }
    return { x: clickX, y: clickY, button, click_count: clickCount, humanized: humanize };
  }

  async function dragBetween(tab, from, toOrResolver, opts = {}) {
    const dbg = await ensureCdp(tab);
    const button = ["left", "right", "middle"].includes(opts.button) ? opts.button : "left";
    const cdpButtons = button === "left" ? 1 : button === "right" ? 2 : 4;
    const modifiers = normalizeModifiers(opts.modifiers);
    const modMask = cdpModifierBitmask(modifiers);
    const humanize = opts.humanize !== false;
    const vp = from.viewport || getViewportSize(tab);

    // 1. Move smoothly to drag origin
    await moveMouse(tab, from.x, from.y, {
      humanize,
      modifiers,
      viewport: vp,
      rect: from.rect,
    });
    if (humanize) {
      await sleep(Math.round(sampleLognormal(Math.random, 52, 0.3, 24, 125)));
    }

    // 2. Press mouse button via CDP Input.dispatchMouseEvent (preserves buttons bitmask for HTML5 DnD + sliders)
    void paintCursor(tab, from.x, from.y, true);
    await cdpCommand(
      dbg,
      "Input.dispatchMouseEvent",
      {
        type: "mousePressed",
        x: from.x,
        y: from.y,
        button,
        buttons: cdpButtons,
        clickCount: 1,
        pointerType: "mouse",
        modifiers: modMask,
      },
      4000
    );
    tab.cursor.buttons = cdpButtons;
    tab.cursor.pressedButton = button;
    tab.cursor.pageSynced = true;

    let dragPoints = [];
    try {
      const defaultHold = humanize
        ? Math.round(sampleLognormal(Math.random, 88, 0.28, 45, 165))
        : 15;
      const holdMs = clamp(
        typeof opts.hold_ms === "number" ? Math.round(opts.hold_ms) : defaultHold,
        10,
        1500
      );
      await sleep(holdMs);

      const to =
        typeof toOrResolver === "function" ? await toOrResolver() : toOrResolver;

      // 3. Glide along 500 Hz biomechanical human drag trajectory while holding button
      const pollingHz = clamp(Number(opts.polling_hz ?? opts.pollingHz) || 500, 60, 1000);
      const minEventGapMs = pollingHz >= 350 ? 1.0 : pollingHz >= 180 ? 2.0 : 3.5;
      dragPoints = buildHumanDragPath({
        fromX: tab.cursor.x,
        fromY: tab.cursor.y,
        toX: to.x,
        toY: to.y,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        targetWidth: Array.isArray(to.rect) ? to.rect[2] : undefined,
        targetHeight: Array.isArray(to.rect) ? to.rect[3] : undefined,
        persona: mousePersona,
        steps: opts.steps,
        durationMs: opts.duration_ms,
        pollingHz,
        jitterFactor: opts.jitter_factor ?? opts.jitterFactor,
        humanize,
      });
      const t0 = performance.now();
      let scheduledMs = 0;
      let lastEventAt = 0;
      let lastPaintAt = 0;
      for (let i = 0; i < dragPoints.length; i += 1) {
        const pt = dragPoints[i];
        if (humanize && i > 0 && lastEventAt > 0) {
          await preciseWaitUntil(t0 + scheduledMs, minEventGapMs, lastEventAt);
        }
        await cdpCommand(
          dbg,
          "Input.dispatchMouseEvent",
          {
            type: "mouseMoved",
            x: pt.x,
            y: pt.y,
            button,
            buttons: cdpButtons,
            pointerType: "mouse",
            modifiers: modMask,
          },
          4000
        );
        lastEventAt = performance.now();
        tab.cursor.x = pt.x;
        tab.cursor.y = pt.y;
        const paintNow = lastEventAt;
        if (i === 0 || i === dragPoints.length - 1 || paintNow - lastPaintAt >= 16) {
          lastPaintAt = paintNow;
          void paintCursor(tab, pt.x, pt.y, false);
        }
        if (pt.delayMs > 0) {
          scheduledMs += pt.delayMs;
        }
      }

      // 4. Pause briefly to visually confirm drop target, then release
      if (humanize) {
        await sleep(Math.round(sampleLognormal(Math.random, 68, 0.28, 32, 145)));
      }
    } finally {
      await cdpCommand(
        dbg,
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          x: tab.cursor.x,
          y: tab.cursor.y,
          button,
          buttons: 0,
          clickCount: 1,
          pointerType: "mouse",
          modifiers: modMask,
        },
        4000
      ).catch(() => {});
      resetPointerHold(tab);
    }
    tab.cursor.lastAngle = Math.atan2(tab.cursor.y - from.y, tab.cursor.x - from.x);
    tab.cursor.lastMoveAt = performance.now();
    syncSharedCursorFromTab(tab);
    void paintCursor(tab, tab.cursor.x, tab.cursor.y, true);
    return {
      from: { x: from.x, y: from.y },
      to: { x: tab.cursor.x, y: tab.cursor.y },
      steps: dragPoints.length,
      humanized: humanize,
    };
  }

  async function scrollAt(tab, params) {
    const dbg = await ensureCdp(tab);
    const vp = getViewportSize(tab);
    const humanize = params.humanize !== false;
    let x = clamp(Math.round(tab.cursor.x), 1, vp.width - 1);
    let y = clamp(Math.round(tab.cursor.y), 1, vp.height - 1);
    if (params.ref || params.selector || (typeof params.x === "number" && typeof params.y === "number")) {
      const pt = await resolvePoint(tab, params);
      await moveMouse(tab, pt.x, pt.y, {
        humanize,
        viewport: vp,
        rect: pt.rect,
      });
      x = tab.cursor.x;
      y = tab.cursor.y;
    } else if (humanize && !tab.cursor.pageSynced) {
      await ensureCursorPageSynced(tab, dbg, 0);
      await preciseWaitUntil(performance.now() + 7, 3, 0);
    }
    const deltaX = Number(params.delta_x) || 0;
    const deltaY = Number(params.delta_y ?? 520);
    const smooth = params.smooth !== false && humanize;
    const flicks = buildHumanScrollFlicks({ deltaX, deltaY, smooth });
    let totalChunks = 0;
    for (const flick of flicks) {
      const t0 = performance.now();
      let scheduledMs = 0;
      let lastEventAt = 0;
      for (let i = 0; i < flick.chunks.length; i += 1) {
        const chunk = flick.chunks[i];
        if (smooth && i > 0 && lastEventAt > 0) {
          await preciseWaitUntil(t0 + scheduledMs, 4, lastEventAt);
        }
        // CDP Input.dispatchMouseEvent mouseWheel uses positive deltaY = scroll DOWN (matches caller convention).
        await cdpCommand(
          dbg,
          "Input.dispatchMouseEvent",
          {
            type: "mouseWheel",
            x,
            y,
            deltaX: chunk.deltaX,
            deltaY: chunk.deltaY,
            pointerType: "mouse",
          },
          4000
        );
        lastEventAt = performance.now();
        totalChunks += 1;
        if (chunk.delayMs > 0) {
          scheduledMs += chunk.delayMs;
        }
      }
      if (flick.pauseAfterMs > 0) {
        // Subtle 1-3px unconscious hand micro-drift between wheel flicks (skipped while holding a mouse button)
        if (smooth && tab.cursor.buttons === 0 && (flick.driftX !== 0 || flick.driftY !== 0)) {
          const nextX = clamp(x + flick.driftX, 2, vp.width - 2);
          const nextY = clamp(y + flick.driftY, 2, vp.height - 2);
          await sleep(Math.round(flick.pauseAfterMs * 0.45));
          await cdpCommand(
            dbg,
            "Input.dispatchMouseEvent",
            {
              type: "mouseMoved",
              x: nextX,
              y: nextY,
              pointerType: "mouse",
            },
            3000
          );
          x = nextX;
          y = nextY;
          tab.cursor.x = x;
          tab.cursor.y = y;
          syncSharedCursorFromTab(tab);
          void paintCursor(tab, x, y, false);
          await sleep(Math.max(12, flick.pauseAfterMs - Math.round(flick.pauseAfterMs * 0.45)));
        } else {
          await sleep(flick.pauseAfterMs);
        }
      }
    }
    await sleep(smooth ? 55 : 20);
    return { x, y, delta_x: deltaX, delta_y: deltaY, chunks: totalChunks, flicks: flicks.length };
  }

  function parseKeyChord(rawKey, extraModifiers) {
    const s = String(rawKey || "");
    const mods = [...normalizeModifiers(extraModifiers)];
    let baseKey = s;
    if (s.includes("+") && s.length > 1) {
      if (s.endsWith("++")) {
        const prefix = s.slice(0, -2).split("+").filter(Boolean);
        if (prefix.length > 0) {
          mods.push(...normalizeModifiers(prefix));
          baseKey = "+";
        }
      } else {
        const parts = s.split("+").filter(Boolean);
        if (parts.length > 1) {
          const last = parts.pop();
          mods.push(...normalizeModifiers(parts));
          baseKey = last;
        }
      }
    }
    return { spec: resolveKeySpec(baseKey), modifiers: [...new Set(mods)] };
  }

  function resolveCdpEditCommands(key, modifiers) {
    const hasPrimary = modifiers.includes("control") || modifiers.includes("meta");
    if (!hasPrimary || modifiers.includes("alt")) return undefined;
    const shift = modifiers.includes("shift");
    const lower = String(key || "").toLowerCase();
    if (!shift && lower === "a") return ["selectAll"];
    if (!shift && lower === "c") return ["copy"];
    if (!shift && lower === "x") return ["cut"];
    if (!shift && lower === "v") return ["paste"];
    if (!shift && lower === "z") return ["undo"];
    if ((shift && lower === "z") || (!shift && lower === "y")) return ["redo"];
    return undefined;
  }

  async function dispatchKey(tab, rawKey, opts = {}) {
    const dbg = await ensureCdp(tab);
    const { spec, modifiers } = parseKeyChord(rawKey, opts.modifiers);
    const modMask = cdpModifierBitmask(modifiers);
    const repeat = clamp(Number(opts.repeat) || 1, 1, 30);
    const humanize = opts.humanize !== false;
    const explicitHold = typeof opts.hold_ms === "number" && Number.isFinite(opts.hold_ms);
    const hasCommandMod = modifiers.some((m) => m === "control" || m === "meta" || m === "alt");
    const commands = resolveCdpEditCommands(spec.key, modifiers);
    const isSpecial = !spec.text || spec.key.length > 1;

    for (let i = 0; i < repeat; i += 1) {
      const holdMs = explicitHold
        ? clamp(Math.round(opts.hold_ms), 5, 1000)
        : humanize
          ? sampleHumanKeyHoldMs({ rapid: Boolean(opts._rapid), isSpecial })
          : 18;
      const emitText = Boolean(spec.text && !hasCommandMod);
      await cdpCommand(
        dbg,
        "Input.dispatchKeyEvent",
        {
          type: emitText ? "keyDown" : "rawKeyDown",
          key: spec.key,
          code: spec.code || undefined,
          windowsVirtualKeyCode: spec.keyCode || undefined,
          nativeVirtualKeyCode: spec.keyCode || undefined,
          modifiers: modMask,
          text: emitText ? spec.text : undefined,
          unmodifiedText: emitText ? spec.text : undefined,
          commands,
        },
        4000
      );
      await sleep(holdMs);
      await cdpCommand(
        dbg,
        "Input.dispatchKeyEvent",
        {
          type: "keyUp",
          key: spec.key,
          code: spec.code || undefined,
          windowsVirtualKeyCode: spec.keyCode || undefined,
          nativeVirtualKeyCode: spec.keyCode || undefined,
          modifiers: modMask,
        },
        4000
      );
      if (i + 1 < repeat) {
        await sleep(humanize ? Math.round(sampleLognormal(Math.random, 36, 0.28, 18, 82)) : 20);
      }
    }
    return { key: spec.key, modifiers, repeat };
  }

  async function insertTextNative(tab, text) {
    const dbg = await ensureCdp(tab);
    await cdpCommand(dbg, "Input.insertText", { text: String(text || "") }, 6000);
  }

  async function focusTargetElementInTab(tab, params) {
    if (!params.ref && !params.selector) return;
    await execJs(
      tab.view.webContents,
      `(() => {
        const ref = ${JSON.stringify(params.ref || "")};
        const sel = ${JSON.stringify(params.selector || "")};
        let el = null;
        if (ref) {
          el = window.__subwakeRefs && window.__subwakeRefs.get(ref)?.el;
        } else if (sel) {
          const matches = Array.from(document.querySelectorAll(sel));
          el = matches.find((n) => {
            const r = n.getBoundingClientRect();
            const st = (n.ownerDocument?.defaultView || window).getComputedStyle(n);
            return (r.width > 0 || r.height > 0) && st.display !== "none" && st.visibility !== "hidden";
          }) || matches[0];
        }
        if (el && typeof el.focus === "function") el.focus({ preventScroll: true });
      })()`,
      true,
      4000
    ).catch(() => {});
  }

  async function clearActiveEditable(tab) {
    // Select text strictly inside the tab's focused input/textarea/contentEditable (piercing
    // Shadow DOM and same-origin iframes) so host-window shortcuts never touch Subwake's main UI.
    const hadContent = await execJs(
      tab.view.webContents,
      `(() => {
        let doc = document;
        let el = doc.activeElement;
        let guard = 0;
        while (el && guard++ < 12) {
          if (el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
            continue;
          }
          if (el.tagName === "IFRAME") {
            try {
              if (el.contentDocument && el.contentDocument.activeElement) {
                doc = el.contentDocument;
                el = doc.activeElement;
                continue;
              }
            } catch {}
          }
          break;
        }
        if (!el) return false;
        if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
          const len = String(el.value || "").length;
          if (typeof el.select === "function") el.select();
          else if (typeof el.setSelectionRange === "function") el.setSelectionRange(0, len);
          return len > 0;
        }
        if (el.isContentEditable) {
          const range = doc.createRange();
          range.selectNodeContents(el);
          const win = doc.defaultView || window;
          const sel = win.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(range); }
          return String(el.textContent || "").length > 0;
        }
        return false;
      })()`,
      true,
      4000
    ).catch(() => false);
    if (hadContent) {
      await dispatchKey(tab, "Backspace", { humanize: true, _rapid: true });
      await sleep(Math.round(sampleLognormal(Math.random, 42, 0.28, 18, 95)));
    }
  }

  async function typeText(tab, params, { defaultHumanizeTyping = true } = {}) {
    const text = String(params.text ?? params.value ?? "");
    const humanizeMouse = params.humanize_mouse !== false && params.humanize !== false;
    if (params.ref || params.selector || (typeof params.x === "number" && typeof params.y === "number")) {
      const pt = await resolvePoint(tab, params);
      await clickAt(tab, pt.x, pt.y, {
        humanize: humanizeMouse,
        viewport: pt.viewport,
        rect: pt.rect,
        skip_relax_drift: true,
      });
      await focusTargetElementInTab(tab, params);
      await sleep(humanizeMouse ? sampleHumanPauseMs("after_click_focus") : 25);
    }
    if (params.clear) {
      await clearActiveEditable(tab);
    }
    const humanizeTyping =
      typeof params.humanize_typing === "boolean"
        ? params.humanize_typing
        : typeof params.humanize === "boolean"
          ? params.humanize
          : defaultHumanizeTyping;

    if (!humanizeTyping || text.length > 240) {
      await insertTextNative(tab, text);
    } else {
      const delayMs = Number(params.delay_ms);
      const effectiveWpm =
        params.wpm !== undefined
          ? params.wpm
          : Number.isFinite(delayMs) && delayMs > 0
            ? clamp(Math.round(60000 / (5 * delayMs)), 35, 300)
            : undefined;
      const delays = buildHumanTypingDelays(text, { wpm: effectiveWpm });
      const chars = Array.from(text);
      for (let i = 0; i < chars.length; i += 1) {
        const ch = chars[i];
        if (ch === "\n") {
          await dispatchKey(tab, "Enter", { humanize: true, _rapid: true });
        } else if (ch === "\t") {
          await dispatchKey(tab, "Tab", { humanize: true, _rapid: true });
        } else if (ch.charCodeAt(0) < 128) {
          await dispatchKey(tab, ch, { humanize: true, _rapid: true });
        } else {
          // Non-ASCII / CJK / emoji via trusted CDP Input.insertText char-by-char
          await insertTextNative(tab, ch);
        }
        if (delays[i] > 0) await sleep(delays[i]);
      }
    }
    if (params.submit || params.press_enter) {
      await sleep(humanizeMouse ? sampleHumanPauseMs("before_submit") : 30);
      await dispatchKey(tab, "Enter", { humanize: humanizeMouse });
    }
    return { chars: Array.from(text).length, humanized_typing: humanizeTyping && text.length <= 240 };
  }

  async function takeSnapshot(tab, params = {}) {
    const raw = await execJs(tab.view.webContents, buildSnapshotScript(params), true, 12000);
    const data = raw && typeof raw === "object" ? { ...raw } : {};
    const signals = data._verification_signals || null;
    delete data._verification_signals;
    const verification = detectHumanVerificationChallenge({
      url: data.url || tab.view.webContents.getURL(),
      title: data.title || tab.view.webContents.getTitle(),
      text: data.text || "",
      signals,
    });
    if (verification) {
      const targetUrl = String(data.url || tab.view.webContents.getURL() || "");
      const revealKey = `${tab.id}:${verification.provider}:${targetUrl}`;
      const changed =
        !tab.verificationRequired || tab.verificationRequired.provider !== verification.provider;
      tab.verificationRequired = {
        provider: verification.provider,
        url: targetUrl,
        detected_at: Date.now(),
      };
      if (tab.lastVerificationRevealKey !== revealKey) {
        tab.lastVerificationRevealKey = revealKey;
        if (presentedTabId() !== tab.id && tabs.has(tab.id)) {
          selectTab(tab);
          layoutActiveView();
        }
        if (typeof onRevealRequested === "function") {
          onRevealRequested({
            focus: true,
            mode: "auto",
            reason: "human_verification",
            project_id: tab.projectId,
            provider: verification.provider,
            tab_id: tab.id,
            url: targetUrl,
          });
        }
      }
      if (changed) broadcastChromeState();
    } else if (tab.verificationRequired) {
      tab.verificationRequired = null;
      tab.lastVerificationRevealKey = "";
      broadcastChromeState();
    }
    return {
      ...data,
      ...(verification ? { human_verification: verification } : {}),
      tab_id: tab.id,
      cursor: { x: tab.cursor.x, y: tab.cursor.y },
      tabs: getTabsSummary(),
    };
  }

  async function captureScreenshot(tab, params = {}) {
    const wc = tab.view.webContents;
    const format = params.format === "jpeg" ? "jpeg" : "png";
    const quality = clamp(Number(params.quality) || 82, 20, 100);
    const annotate = Boolean(params.annotate);
    const fullPage = Boolean(params.full_page);
    const mime = format === "png" ? "image/png" : "image/jpeg";
    const vp = getViewportSize(tab);

    // Resolve caller's ref/selector clip BEFORE `annotate` re-scans DOM and updates __subwakeRefs.
    let clip = undefined;
    if (params.clip && typeof params.clip === "object") {
      clip = {
        x: Math.max(0, Number(params.clip.x) || 0),
        y: Math.max(0, Number(params.clip.y) || 0),
        width: Math.max(1, Number(params.clip.width) || 100),
        height: Math.max(1, Number(params.clip.height) || 100),
        scale: 1,
      };
    } else if (params.ref || params.selector) {
      const pt = await resolvePoint(tab, params);
      if (pt.rect) {
        clip = {
          x: Math.max(0, pt.rect[0]),
          y: Math.max(0, pt.rect[1]),
          width: Math.max(1, pt.rect[2]),
          height: Math.max(1, pt.rect[3]),
          scale: 1,
        };
      }
    }

    let somCount = 0;
    if (annotate) {
      await execJs(wc, buildSnapshotScript({ mode: "elements", max_elements: 140 }), true, 8000).catch(() => {});
      somCount = await execJs(wc, SOM_SHOW_SCRIPT, true, 4000).catch(() => 0);
      await sleep(40);
    }

    const canTransformBitmap = Boolean(nativeImage && typeof nativeImage.createFromBuffer === "function");
    const targetW = clip ? Math.max(1, Math.round(clip.width)) : vp.width;
    const targetH = clip ? Math.max(1, Math.round(clip.height)) : vp.height;

    function normalizeViewportImage(img) {
      const fullSize = img.getSize();
      if (!(fullSize.width > 0 && fullSize.height > 0)) return null;
      let outImg = img;
      if (clip && typeof outImg.crop === "function") {
        const sx = fullSize.width / vp.width;
        const sy = fullSize.height / vp.height;
        const cropX = clamp(Math.round(clip.x * sx), 0, Math.max(0, fullSize.width - 1));
        const cropY = clamp(Math.round(clip.y * sy), 0, Math.max(0, fullSize.height - 1));
        const cropW = clamp(Math.round(clip.width * sx), 1, Math.max(1, fullSize.width - cropX));
        const cropH = clamp(Math.round(clip.height * sy), 1, Math.max(1, fullSize.height - cropY));
        outImg = outImg.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
      }
      const curSize = outImg.getSize();
      if (
        typeof outImg.resize === "function" &&
        (curSize.width !== targetW || curSize.height !== targetH)
      ) {
        outImg = outImg.resize({ width: targetW, height: targetH, quality: "good" });
      }
      const finalSize = outImg.getSize();
      const buf = format === "png" ? outImg.toPNG() : outImg.toJPEG(quality);
      return {
        width: finalSize.width || targetW,
        height: finalSize.height || targetH,
        base64: buf.toString("base64"),
      };
    }

    try {
      // Prefer Electron's native `wc.capturePage` for viewport screenshots on BOTH visible
      // and parked tabs so screenshots never require attaching CDP (`wc.debugger.attach`),
      // and never stall on hidden/parked tabs waiting for an onscreen compositor frame.
      if (!fullPage && typeof wc.capturePage === "function") {
        try {
          const captureOpts = tab.attachedToHost ? undefined : { stayHidden: true };
          const img = await withTimeout(
            captureOpts ? wc.capturePage(undefined, captureOpts) : wc.capturePage(),
            4000,
            "capturePage timed out"
          );
          if (img && (typeof img.isEmpty !== "function" || !img.isEmpty())) {
            const norm = normalizeViewportImage(img);
            if (norm) {
              return {
                ok: true,
                tab_id: tab.id,
                url: wc.getURL(),
                title: wc.getTitle(),
                annotated: annotate,
                som_count: somCount,
                viewport: vp,
                image: {
                  format,
                  mime,
                  width: norm.width,
                  height: norm.height,
                  coordinate_space: "css_viewport_pixels",
                  ...(clip ? { clip: { x: Math.round(clip.x), y: Math.round(clip.y), width: targetW, height: targetH } } : {}),
                  base64: norm.base64,
                },
              };
            }
          }
        } catch {
          // fall through to CDP captureScreenshot
        }
      }
      // Normalize non-fullPage viewport captures in bitmap space so output pixels ALWAYS match
      // CSS viewport pixels 1:1 across 100%-200% DPI and 0.25x-1.0x dock scales (and avoid
      // CDP clip document-vs-viewport scroll offsets!).
      const normalizeViaBitmap = !fullPage && canTransformBitmap;
      const wasAttached = Boolean(tab.cdpAttached && wc.debugger && wc.debugger.isAttached());
      try {
        const dbg = await ensureCdp(tab);
        const cdpRes = await cdpCommand(
          dbg,
          "Page.captureScreenshot",
          {
            format: normalizeViaBitmap ? "png" : format,
            quality: !normalizeViaBitmap && format === "jpeg" ? quality : undefined,
            captureBeyondViewport: fullPage,
            clip: normalizeViaBitmap ? undefined : clip,
          },
          10000
        );
        let outBase64 = cdpRes.data;
        let outWidth = targetW;
        let outHeight = targetH;
        if (normalizeViaBitmap && typeof cdpRes.data === "string" && cdpRes.data.length > 0) {
          const fullImg = nativeImage.createFromBuffer(Buffer.from(cdpRes.data, "base64"));
          const norm = normalizeViewportImage(fullImg);
          if (norm) {
            outBase64 = norm.base64;
            outWidth = norm.width;
            outHeight = norm.height;
          }
        } else if (fullPage && canTransformBitmap && typeof cdpRes.data === "string" && cdpRes.data.length > 0) {
          const fullImg = nativeImage.createFromBuffer(Buffer.from(cdpRes.data, "base64"));
          const sz = fullImg.getSize();
          if (sz.width > 0 && sz.height > 0) {
            outWidth = sz.width;
            outHeight = sz.height;
          }
        }
        return {
          ok: true,
          tab_id: tab.id,
          url: wc.getURL(),
          title: wc.getTitle(),
          annotated: annotate,
          som_count: somCount,
          viewport: vp,
          image: {
            format,
            mime,
            width: outWidth,
            height: outHeight,
            coordinate_space: fullPage ? "document_pixels" : "css_viewport_pixels",
            ...(clip ? { clip: { x: Math.round(clip.x), y: Math.round(clip.y), width: targetW, height: targetH } } : {}),
            base64: outBase64,
          },
        };
      } catch {
        const img = await wc.capturePage();
        const norm = !fullPage ? normalizeViewportImage(img) : null;
        if (norm) {
          return {
            ok: true,
            tab_id: tab.id,
            url: wc.getURL(),
            title: wc.getTitle(),
            annotated: annotate,
            som_count: somCount,
            viewport: vp,
            image: {
              format,
              mime,
              width: norm.width,
              height: norm.height,
              coordinate_space: "css_viewport_pixels",
              ...(clip ? { clip: { x: Math.round(clip.x), y: Math.round(clip.y), width: targetW, height: targetH } } : {}),
              base64: norm.base64,
            },
          };
        }
        const size = img.getSize();
        const buf = format === "png" ? img.toPNG() : img.toJPEG(quality);
        return {
          ok: true,
          tab_id: tab.id,
          url: wc.getURL(),
          title: wc.getTitle(),
          annotated: annotate,
          som_count: somCount,
          viewport: vp,
          image: {
            format,
            mime,
            width: size.width,
            height: size.height,
            coordinate_space: "capture_pixels",
            base64: buf.toString("base64"),
          },
        };
      } finally {
        if (!wasAttached && tab.cursor.buttons === 0) {
          detachCdp(tab, { force: true });
        }
      }
    } finally {
      if (annotate) {
        await execJs(wc, SOM_HIDE_SCRIPT, false, 3000).catch(() => {});
      }
    }
  }

  async function waitForCondition(tab, params = {}) {
    const timeoutMs = clamp(Number(params.timeout_ms) || 15000, 100, 120000);
    const hasUrl = Boolean(params.url_contains);
    const hasSelector = Boolean(params.selector);
    const hasText = Boolean(params.text);
    const hasTextGone = Boolean(params.text_gone);
    const hasLoad = Boolean(params.load);
    const hasNetIdle = Boolean(params.network_idle);
    const hasAnyCondition = hasUrl || hasSelector || hasText || hasTextGone || hasLoad || hasNetIdle;

    if (!hasAnyCondition) {
      if (typeof params.ms === "number" && params.ms > 0) {
        await sleep(clamp(params.ms, 10, 30000));
        return { satisfied: true, waited_ms: Math.round(params.ms) };
      }
      return { satisfied: true, waited_ms: 0 };
    }
    if (hasNetIdle && !hasUrl && !hasSelector && !hasText && !hasTextGone && !hasLoad) {
      const ok = await waitForNetworkIdle(tab, timeoutMs);
      return { satisfied: ok, condition: "network_idle" };
    }
    const start = Date.now();
    const wc = tab.view.webContents;
    while (Date.now() - start < timeoutMs) {
      let allMet = true;
      if (hasUrl && !(wc.getURL() || "").includes(String(params.url_contains))) {
        allMet = false;
      }
      if (allMet && hasLoad && wc.isLoading()) {
        allMet = false;
      }
      if (allMet && hasSelector) {
        const found = await execJs(
          wc,
          `Boolean(document.querySelector(${JSON.stringify(String(params.selector))}))`,
          true,
          4000
        ).catch(() => false);
        if (!found) allMet = false;
      }
      if (allMet && (hasText || hasTextGone)) {
        const pageText = await execJs(
          wc,
          `String((document.body && document.body.innerText) || "")`,
          true,
          4000
        ).catch(() => null);
        if (typeof pageText !== "string") {
          allMet = false;
        } else {
          if (hasText && !pageText.includes(String(params.text))) allMet = false;
          if (hasTextGone && pageText.includes(String(params.text_gone))) allMet = false;
        }
      }
      if (allMet && hasNetIdle) {
        const recent = tab.network[tab.network.length - 1];
        const inFlight = tab.network.some(
          (e) => e.status === null && e.error === null && Date.now() - e.started_at < 15000
        );
        if (inFlight || (recent && Date.now() - recent.started_at < 550)) {
          allMet = false;
        }
      }
      if (allMet) {
        return {
          satisfied: true,
          url: wc.getURL(),
          ...(hasSelector ? { selector: params.selector } : {}),
          waited_ms: Date.now() - start,
        };
      }
      await sleep(150);
    }
    throw new Error(`wait_for timed out after ${timeoutMs}ms`);
  }

  async function selectOption(tab, params) {
    const wc = tab.view.webContents;
    const humanize = params.humanize !== false;
    if (humanize && (params.ref || params.selector)) {
      const pt = await resolvePoint(tab, params);
      await moveMouse(tab, pt.x, pt.y, {
        humanize: true,
        viewport: pt.viewport,
        rect: pt.rect,
      });
      await sleep(sampleHumanPauseMs("pre_press"));
    }
    const res = await execJs(
      wc,
      `(() => {
        const ref = ${JSON.stringify(params.ref || "")};
        const sel = ${JSON.stringify(params.selector || "")};
        let el = ref ? (window.__subwakeRefs && window.__subwakeRefs.get(ref)?.el) : document.querySelector(sel);
        if (!el || el.tagName !== "SELECT") return { ok: false, error: "Target is not a <select> element" };
        if (typeof el.focus === "function") el.focus({ preventScroll: true });
        const value = ${params.value !== undefined ? JSON.stringify(String(params.value)) : "null"};
        const label = ${params.label !== undefined ? JSON.stringify(String(params.label)) : "null"};
        const index = ${typeof params.index === "number" ? Math.round(params.index) : "null"};
        let matched = -1;
        for (let i = 0; i < el.options.length; i++) {
          const opt = el.options[i];
          if (index !== null && i === index) { matched = i; break; }
          if (value !== null && opt.value === value) { matched = i; break; }
          if (label !== null && (opt.text || "").trim() === label.trim()) { matched = i; break; }
        }
        if (matched < 0) return { ok: false, error: "Matching option not found" };
        el.selectedIndex = matched;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, selected_index: matched, value: el.value, label: el.options[matched].text };
      })()`,
      true,
      8000
    );
    if (!res || !res.ok) throw new Error(res?.error || "select_option failed");
    return res;
  }

  async function setInputFiles(tab, params) {
    if (!Array.isArray(params.files) || !params.files.length) throw new Error("files array is required");
    const files = params.files.map(assertSafeLocalPathString);
    for (const file of files) {
      const info = await fs.promises.stat(file).catch(() => null);
      if (!info?.isFile()) throw new Error("Select an existing local file");
    }
    const wc = tab.view.webContents;
    const wasAttached = Boolean(tab.cdpAttached && wc.debugger && wc.debugger.isAttached());
    try {
      const dbg = await ensureCdp(tab, { enableDom: true });
      const evalRes = await cdpCommand(
        dbg,
        "Runtime.evaluate",
        {
          expression: `(() => {
            const ref = ${JSON.stringify(params.ref || "")};
            const sel = ${JSON.stringify(params.selector || "")};
            const el = ref ? window.__subwakeRefs?.get(ref)?.el : document.querySelector(sel);
            if (!el?.isConnected || el.tagName !== "INPUT" || el.type !== "file" || el.matches(":disabled")) {
              return "Target is not an available file input";
            }
            if (!el.multiple && ${files.length} > 1) return "This input accepts only one file";
            return el;
          })()`,
          returnByValue: false,
        },
        6000
      );
      const objectId = evalRes?.result?.objectId;
      if (evalRes?.exceptionDetails) throw new Error("Invalid file input selector");
      if (!objectId) throw new Error(evalRes?.result?.value || "File input element not found");
      // DOM.requestNode can return an unusable nodeId before the frontend has
      // fetched a document tree. Use the actual element handle directly.
      try {
        await cdpCommand(dbg, "DOM.setFileInputFiles", { objectId, files }, 6000);
        return { ok: true, files_attached: files.length };
      } finally {
        await cdpCommand(dbg, "Runtime.releaseObject", { objectId }, 1500).catch(() => {});
      }
    } finally {
      if (!wasAttached && tab.cursor.buttons === 0) {
        detachCdp(tab, { force: true });
      }
    }
  }

  async function handleSingleAction(payload, projectId) {
    const action = String(payload?.action || "").trim().toLowerCase();
    if (!action) throw new Error("Missing `action` field");
    const chatId =
      typeof payload?._chat_id === "string" && payload._chat_id.trim()
        ? payload._chat_id.trim()
        : null;

    if (action === "status" || action === "tabs") {
      return getStatus();
    }
    if (chatId && projectId === undefined) {
      if (!chatProjects.has(chatId)) {
        const id = getChatProject ? await getChatProject(chatId) : null;
        chatProjects.set(chatId, id ?? null);
      }
      projectId = chatProjects.get(chatId);
    }

    if (action === "downloads") {
      const limit = clamp(Number(payload.limit) || 20, 1, MAX_DOWNLOAD_ENTRIES);
      const waitComplete = Boolean(payload.wait_for_complete);
      const timeoutMs = clamp(Number(payload.timeout_ms) || 30000, 200, 60000);
      if (waitComplete) {
        const deadline = Date.now() + timeoutMs;
        while (
          recentDownloads.some((d) => d.state === "progressing") &&
          Date.now() < deadline
        ) {
          const remaining = Math.max(20, Math.min(500, deadline - Date.now()));
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              downloadWaiters.delete(wake);
              resolve();
            }, remaining);
            const wake = () => {
              clearTimeout(timer);
              downloadWaiters.delete(wake);
              resolve();
            };
            downloadWaiters.add(wake);
          });
        }
      }
      const items = recentDownloads.slice(-limit).map(serializeDownload);
      return {
        ok: true,
        download_dir: resolveDownloadDir(),
        active_count: recentDownloads.filter((d) => d.state === "progressing").length,
        count: items.length,
        downloads: items,
      };
    }

    if (action === "window") {
      const cmd = String(payload.operation || payload.command || "show").toLowerCase();
      if (cmd === "hide" || cmd === "minimize") {
        viewport.visible = false;
        layoutActiveView();
        if (typeof onRevealRequested === "function") {
          onRevealRequested({ hide: true });
        }
        broadcastChromeState();
        return getStatus();
      }
      if (cmd === "close") {
        const targets = [...tabs.values()].filter(tab => canCloseTab(tab, chatId, projectId));
        if (chatId && !targets.length) throw new Error("No browser tab belongs to this chat session");
        for (const tab of targets) closeTab(tab.id);
        if (chatId && tabs.size) return getStatus();
        viewport.visible = false;
        if (typeof onRevealRequested === "function") {
          onRevealRequested({ hide: true });
        }
        broadcastChromeState();
        return getStatus();
      }
      if (cmd === "resize") {
        if (typeof payload.width === "number" || typeof payload.height === "number") {
          return setLogicalViewportSize(
            payload.width ?? logicalViewport.width,
            payload.height ?? logicalViewport.height
          );
        }
        return getStatus();
      }
      if (cmd === "devtools") {
        const tab = await resolveActiveTab(payload.tab_id, { chatId, projectId });
        if (tab.view.webContents.isDevToolsOpened()) tab.view.webContents.closeDevTools();
        else tab.view.webContents.openDevTools({ mode: "detach" });
        return getStatus();
      }
      const host = resolveHostWindow();
      if (host && (cmd === "focus" || cmd === "show" || cmd === "restore")) {
        if (host.isMinimized()) host.restore();
        if (!host.isVisible()) host.show();
        if (cmd === "focus") host.focus();
      }
      if (typeof onRevealRequested === "function") {
        const explicit = cmd === "show" || cmd === "restore" || cmd === "focus";
        onRevealRequested({ focus: cmd === "focus", mode: cmd === "maximize" ? "page" : explicit ? "user" : "auto" });
      }
      broadcastChromeState();
      return getStatus();
    }

    if (action === "devtools") {
      const tab = await resolveActiveTab(payload.tab_id, { chatId, projectId });
      if (tab.view.webContents.isDevToolsOpened()) tab.view.webContents.closeDevTools();
      else tab.view.webContents.openDevTools({ mode: "detach" });
      return getStatus();
    }

    if (action === "set_viewport_size") {
      return setLogicalViewportSize(
        payload.width ?? logicalViewport.width,
        payload.height ?? logicalViewport.height
      );
    }

    if (action === "set_zoom") {
      const tab = await resolveActiveTab(payload.tab_id, { chatId, projectId });
      const z = clamp(Number(payload.zoom_factor) || 1, 0.5, 2.5);
      tab.userZoomFactor = z;
      applyTabZoom(tab);
      broadcastChromeState();
      return { ok: true, zoom_factor: z };
    }

    if (action === "open_tab") {
      const tab = await createTab(payload.url || "about:blank", payload.activate !== false, {
        background: Boolean(payload.background),
        projectId,
        ownerChatId: chatId,
      });
      bindChatToTab(chatId, tab.id);
      const result = { ok: true, tab_id: tab.id, url: tab.view.webContents.getURL(), title: tab.view.webContents.getTitle(), tabs: getTabsSummary() };
      if (payload.include_snapshot || payload.return_snapshot) {
        result.snapshot = await takeSnapshot(tab, payload);
      }
      return result;
    }

    if (action === "switch_tab") {
      const tab = switchTab(String(payload.tab_id || ""));
      bindChatToTab(chatId, tab.id);
      return { ok: true, tab_id: tab.id, url: tab.view.webContents.getURL(), title: tab.view.webContents.getTitle(), tabs: getTabsSummary() };
    }

    if (action === "close_tab") {
      const closeTarget =
        payload.tab_id || (chatId && chatTabBindings.get(chatId)) ||
        (projectId === undefined ? presentedTabId() : selectedTabByProject.get(projectId)) || "";
      const target = tabs.get(String(closeTarget));
      if (!target) throw new Error(closeTarget ? `Tab not found: ${closeTarget}` : "No browser tab to close");
      if (!canCloseTab(target, chatId, projectId)) {
        throw new Error("Cannot close a tab that is unbound or belongs to another chat session");
      }
      closeTab(target.id);
      return getStatus();
    }

    if (action === "batch") {
      const list = Array.isArray(payload.actions) ? payload.actions : [];
      if (list.length === 0) throw new Error("batch requires non-empty `actions` array");
      if (list.length > MAX_BATCH_ACTIONS) {
        throw new Error(`batch supports at most ${MAX_BATCH_ACTIONS} actions per call`);
      }
      const stopOnError = payload.stop_on_error !== false;
      const shouldSnapBatch =
        payload.include_snapshot !== undefined
          ? Boolean(payload.include_snapshot)
          : payload.return_snapshot !== false;
      const batchInteractive = new Set([
        "click", "double_click", "right_click", "move", "hover",
        "mouse_down", "mouse_up", "drag", "scroll", "fill", "type",
        "press_key", "select_option",
      ]);
      const batchHumanize = payload.humanize !== false;
      const results = [];
      const pressedTabs = new Set();
      let batchTabId = payload.tab_id || undefined;
      // Looking up the result of a batch must not open a replacement tab or change bindings.
      const currentBatchTab = () => {
        if (batchTabId) return tabs.get(batchTabId);
        const bound = chatId && tabs.get(chatTabBindings.get(chatId));
        if (bound && bound.projectId === projectId) return bound;
        return tabs.get(projectId === undefined ? presentedTabId() : selectedTabByProject.get(projectId));
      };
      const invalid = list.findIndex(step => !step || typeof step !== "object" || String(step.action).trim().toLowerCase() === "batch");
      if (invalid !== -1) throw new Error(`Invalid batch step at index ${invalid}`);
      for (let i = 0; i < list.length; i += 1) {
        const step = list[i];
        if (
          i > 0 &&
          batchHumanize &&
          step.humanize !== false &&
          batchInteractive.has(String(step.action || "").toLowerCase()) &&
          batchInteractive.has(String(list[i - 1]?.action || "").toLowerCase())
        ) {
          await sleep(sampleHumanPauseMs("between_batch"));
        }
        try {
          const stepResult = await handleSingleAction({
            ...(batchTabId ? { tab_id: batchTabId } : {}),
            ...step,
            _chat_id: chatId,
            include_snapshot: false,
            return_snapshot: false,
          }, projectId);
          if (stepResult && typeof stepResult.tab_id === "string" && tabs.has(stepResult.tab_id)) {
            batchTabId = stepResult.tab_id;
            if (String(step.action).trim().toLowerCase() === "mouse_down") pressedTabs.add(batchTabId);
          } else if (batchTabId && !tabs.has(batchTabId)) {
            batchTabId = undefined;
          }
          results.push({ index: i, action: step.action, ok: true, result: stepResult });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push({ index: i, action: step.action, ok: false, error: msg });
          if (stopOnError) {
            await Promise.all([...pressedTabs].map(id => cancelPointerHold(tabs.get(id))));
            const snapTab = currentBatchTab();
            const snap =
              shouldSnapBatch && snapTab
                ? await takeSnapshot(snapTab, { mode: payload.snapshot_mode || "interactive" }).catch(() => null)
                : null;
            return {
              ok: false,
              tab_id: snapTab?.id || batchTabId || null,
              failed_at: i,
              error: msg,
              steps: results,
              snapshot: snap,
            };
          }
        }
      }
      const finalTab = currentBatchTab();
      const snap = shouldSnapBatch && finalTab
        ? await takeSnapshot(finalTab, {
            mode: payload.snapshot_mode || "interactive",
            max_elements: payload.max_elements,
            max_text_chars: payload.max_text_chars ?? payload.max_chars,
          })
        : undefined;
      return { ok: true, tab_id: finalTab?.id ?? null, steps: results, snapshot: snap };
    }

    const READ_SHARED_ACTIONS = new Set([
      "snapshot",
      "screenshot",
      "wait_for",
      "eval_js",
      "network",
      "console",
      "cookies",
    ]);
    const tab = await resolveActiveTab(payload.tab_id, {
      background: Boolean(payload.background),
      chatId,
      projectId,
      allowCreateOnConflict: action === "navigate",
      allowReadShared: READ_SHARED_ACTIONS.has(action),
      requireHistory: action === "back" || action === "forward",
    });
    const wc = liveTabContents(tab);
    const wantsSnapshot = Boolean(payload.include_snapshot ?? payload.return_snapshot);

    switch (action) {
      case "navigate": {
        const target = normalizeUrl(payload.url);
        if (!payload.background && typeof onRevealRequested === "function") {
          onRevealRequested({ focus: false, mode: "auto", project_id: tab.projectId });
        }
        await loadTabUrl(tab, target, payload.wait_until || "domcontentloaded", payload.timeout_ms);
        const out = { ok: true, tab_id: tab.id, url: wc.getURL(), title: wc.getTitle() };
        const shouldSnap = payload.include_snapshot !== undefined
          ? Boolean(payload.include_snapshot)
          : payload.return_snapshot !== false;
        if (shouldSnap) {
          out.snapshot = await takeSnapshot(tab, {
            mode: payload.snapshot_mode || "interactive",
            max_elements: payload.max_elements,
            max_text_chars: payload.max_text_chars ?? payload.max_chars,
          });
        }
        return out;
      }
      case "back":
      case "forward": {
        const history = wc.navigationHistory ?? wc;
        const back = action === "back";
        if (!(back ? history.canGoBack() : history.canGoForward())) {
          throw Object.assign(new Error(`Cannot go ${action}: no history entry`), {
            code: "NAV_FAILED", tabId: tab.id,
          });
        }
        await runTabNavigation(tab, {
          start: () => back ? history.goBack() : history.goForward(),
          timeoutMs: payload.timeout_ms,
        });
        liveTabContents(tab);
        broadcastChromeState();
        return { ok: true, tab_id: tab.id, url: wc.getURL(), title: wc.getTitle() };
      }
      case "stop":
      case "reload": {
        if (action === "stop" || payload.stop_if_loading) {
          const sameNavigation = payload.navigation_id == null || payload.navigation_id === (tab.navigationId || 0);
          if (sameNavigation && (tab.pendingLoad || tab.loading || wc.isLoading())) {
            tab.retryAfterStop = tab.explicitLoad?.url || null;
            tab.pendingLoad?.cancel();
            wc.stop();
          }
          broadcastChromeState();
          return { ok: true, tab_id: tab.id };
        }
        if (payload.retry_stopped) {
          if (!tab.retryAfterStop || payload.navigation_id !== tab.navigationId) throw navigationCancelled(tab);
          const url = tab.retryAfterStop;
          tab.retryAfterStop = null;
          await loadTabUrl(tab, url);
        } else {
          await runTabNavigation(tab, {
            start: () => payload.ignore_cache ? wc.reloadIgnoringCache() : wc.reload(),
            timeoutMs: payload.timeout_ms,
          });
        }
        liveTabContents(tab);
        broadcastChromeState();
        return { ok: true, tab_id: tab.id, url: wc.getURL(), title: wc.getTitle() };
      }
      case "snapshot": {
        return takeSnapshot(tab, payload);
      }
      case "screenshot": {
        return captureScreenshot(tab, payload);
      }
      case "move":
      case "hover": {
        const pt = await resolvePoint(tab, payload);
        const humanize = payload.humanize !== false;
        const moved = await moveMouse(tab, pt.x, pt.y, {
          humanize,
          duration_ms: payload.duration_ms,
          steps: payload.steps,
          polling_hz: payload.polling_hz,
          jitter_factor: payload.jitter_factor,
          overshoot: payload.overshoot,
          modifiers: payload.modifiers,
          viewport: pt.viewport,
          rect: pt.rect,
        });
        if (action === "hover" && typeof payload.hold_ms === "number" && payload.hold_ms > 0) {
          const holdMs = clamp(payload.hold_ms, 10, 5000);
          if (humanize) {
            const dbg = await ensureCdp(tab);
            await playDwellTremor(tab, dbg, holdMs, {
              rect: pt.rect,
              viewport: pt.viewport,
              modMask: cdpModifierBitmask(normalizeModifiers(payload.modifiers)),
            });
          } else {
            await sleep(holdMs);
          }
        }
        const out = { ok: true, tab_id: tab.id, ...moved, x: tab.cursor.x, y: tab.cursor.y };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "click":
      case "double_click":
      case "right_click": {
        const pt = await resolvePoint(tab, payload);
        const res = await clickAt(tab, pt.x, pt.y, {
          button: action === "right_click" ? "right" : payload.button || "left",
          click_count: action === "double_click" ? 2 : payload.click_count || 1,
          modifiers: payload.modifiers,
          humanize: payload.humanize !== false,
          duration_ms: payload.duration_ms,
          steps: payload.steps,
          polling_hz: payload.polling_hz,
          jitter_factor: payload.jitter_factor,
          overshoot: payload.overshoot,
          viewport: pt.viewport,
          rect: pt.rect,
        });
        await sleep(payload.humanize !== false ? sampleHumanPauseMs("post_click") : 20);
        const out = { ok: true, tab_id: tab.id, ...res, url: wc.getURL() };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "mouse_down":
      case "mouse_up": {
        const dbg = await ensureCdp(tab);
        const humanize = payload.humanize !== false;
        const button = ["left", "right", "middle"].includes(payload.button) ? payload.button : "left";
        const cdpButtons = button === "left" ? 1 : button === "right" ? 2 : 4;
        const modifiers = normalizeModifiers(payload.modifiers);
        const modMask = cdpModifierBitmask(modifiers);
        let x = tab.cursor.x;
        let y = tab.cursor.y;
        if (payload.ref || payload.selector || (typeof payload.x === "number" && typeof payload.y === "number")) {
          const pt = await resolvePoint(tab, payload);
          const dist = Math.hypot(pt.x - tab.cursor.x, pt.y - tab.cursor.y);
          if (humanize && dist >= 2) {
            // Never teleport cursor on mouse_down/mouse_up — smoothly glide (or drag if button is held)!
            const moved = await moveMouse(tab, pt.x, pt.y, {
              humanize: true,
              duration_ms: payload.duration_ms,
              steps: payload.steps,
              polling_hz: payload.polling_hz,
              jitter_factor: payload.jitter_factor,
              overshoot: action === "mouse_up" ? false : payload.overshoot,
              modifiers,
              viewport: pt.viewport,
              rect: pt.rect,
              dragMode: action === "mouse_up" && tab.cursor.buttons !== 0,
            });
            x = moved.x;
            y = moved.y;
            await sleep(sampleHumanPauseMs("pre_press"));
          } else {
            x = pt.x;
            y = pt.y;
            if (!tab.cursor.pageSynced || dist >= 1) {
              await cdpCommand(
                dbg,
                "Input.dispatchMouseEvent",
                {
                  type: "mouseMoved",
                  x,
                  y,
                  button: tab.cursor.buttons ? tab.cursor.pressedButton || button : undefined,
                  buttons: tab.cursor.buttons || 0,
                  pointerType: "mouse",
                  modifiers: modMask,
                },
                3000
              );
            }
            tab.cursor.x = x;
            tab.cursor.y = y;
            tab.cursor.pageSynced = true;
          }
        } else if (humanize && !tab.cursor.pageSynced) {
          await ensureCursorPageSynced(tab, dbg, modMask);
          await preciseWaitUntil(performance.now() + 7, 3, 0);
          x = tab.cursor.x;
          y = tab.cursor.y;
        }
        try {
          await cdpCommand(dbg, "Input.dispatchMouseEvent", {
            type: action === "mouse_down" ? "mousePressed" : "mouseReleased",
            x, y, button,
            buttons: action === "mouse_down" ? cdpButtons : 0,
            clickCount: 1,
            pointerType: "mouse",
            modifiers: modMask,
          }, 4000);
        } finally {
          if (action === "mouse_up") resetPointerHold(tab);
        }
        if (action === "mouse_down") {
          tab.cursor.buttons |= cdpButtons;
          tab.cursor.pressedButton = button;
          armPointerRelease(tab);
        }
        tab.cursor.pageSynced = true;
        syncSharedCursorFromTab(tab);
        void paintCursor(tab, x, y, true);
        return { ok: true, tab_id: tab.id, x, y, button, humanized: humanize };
      }
      case "drag": {
        const from = await resolvePoint(tab, payload, "from");
        const res = await dragBetween(
          tab,
          from,
          () => resolvePoint(tab, payload, "to"),
          payload
        );
        const out = { ok: true, tab_id: tab.id, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "scroll": {
        const res = await scrollAt(tab, payload);
        const out = { ok: true, tab_id: tab.id, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "fill": {
        const res = await typeText(
          tab,
          { clear: true, ...payload },
          { defaultHumanizeTyping: false }
        );
        const out = { ok: true, tab_id: tab.id, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "type": {
        const res = await typeText(tab, payload, { defaultHumanizeTyping: true });
        const out = { ok: true, tab_id: tab.id, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "press_key": {
        const res = await dispatchKey(tab, payload.key, payload);
        const out = { ok: true, tab_id: tab.id, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "select_option": {
        const res = await selectOption(tab, payload);
        const out = { ok: true, tab_id: tab.id, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "set_input_files": {
        const res = await setInputFiles(tab, payload);
        return { tab_id: tab.id, ...res };
      }
      case "wait_for": {
        const res = await waitForCondition(tab, payload);
        const out = { ok: true, tab_id: tab.id, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "eval_js": {
        const script = String(payload.expression || payload.script || "");
        if (!script.trim()) throw new Error("expression/script is required");
        const value = await execJs(wc, wrapPageScript(script, payload.await_promise !== false), true, 15000);
        return { ok: true, tab_id: tab.id, result: value === undefined ? null : value };
      }
      case "network": {
        if (payload.request_id) {
          const wasAttached = Boolean(tab.cdpAttached && wc.debugger && wc.debugger.isAttached());
          try {
            const dbg = await ensureCdp(tab, { enableNetwork: true });
            const bodyRes = await cdpCommand(
              dbg,
              "Network.getResponseBody",
              {
                requestId: String(payload.request_id),
              },
              6000
            );
            const body = String(bodyRes.body || "");
            return {
              ok: true,
              tab_id: tab.id,
              request_id: payload.request_id,
              base64_encoded: Boolean(bodyRes.base64Encoded),
              body: body.length > 24000 ? body.slice(0, 24000) + "\n…[truncated]" : body,
            };
          } finally {
            if (!wasAttached && tab.cursor.buttons === 0) {
              detachCdp(tab, { force: true });
            }
          }
        }
        const limit = clamp(Number(payload.limit) || 40, 1, MAX_NETWORK_ENTRIES);
        const filter = String(payload.url_filter || payload.filter || "").toLowerCase();
        const onlyErrors = Boolean(payload.only_errors);
        let items = tab.network;
        if (filter) items = items.filter((e) => e.url.toLowerCase().includes(filter));
        if (onlyErrors) items = items.filter((e) => e.error || (typeof e.status === "number" && e.status >= 400));
        return { ok: true, tab_id: tab.id, count: items.length, requests: items.slice(-limit) };
      }
      case "console": {
        const limit = clamp(Number(payload.limit) || 40, 1, MAX_CONSOLE_ENTRIES);
        const level = String(payload.level || "").toLowerCase();
        let items = tab.console;
        if (level) items = items.filter((e) => e.level === level);
        return { ok: true, tab_id: tab.id, count: items.length, messages: items.slice(-limit) };
      }
      case "cookies": {
        const sess = getBrowserSession();
        const op = String(payload.operation || payload.op || "get").toLowerCase();
        if (op === "get") {
          const filter = {};
          if (payload.url) filter.url = String(payload.url);
          if (payload.domain) filter.domain = String(payload.domain);
          if (payload.name) filter.name = String(payload.name);
          const list = await sess.cookies.get(filter);
          return { ok: true, cookies: list };
        }
        if (op === "set") {
          const c = payload.cookie && typeof payload.cookie === "object" ? payload.cookie : payload;
          await sess.cookies.set({
            url: normalizeUrl(c.url || payload.url || wc.getURL()),
            name: String(c.name || ""),
            value: String(c.value || ""),
            domain: c.domain ? String(c.domain) : undefined,
            path: c.path ? String(c.path) : "/",
            httpOnly: Boolean(c.httpOnly ?? c.http_only),
            secure: Boolean(c.secure),
          });
          return { ok: true };
        }
        if (op === "delete") {
          await sess.cookies.remove(normalizeUrl(payload.url || wc.getURL()), String(payload.name || ""));
          return { ok: true };
        }
        if (op === "clear") {
          await sess.clearStorageData({ storages: ["cookies"] });
          return { ok: true };
        }
        throw new Error(`Unknown cookies operation: ${op}`);
      }
      default:
        throw new Error(`Unknown subwake_browser action: ${action}`);
    }
  }

  function runAction(payload, { fromUser = false } = {}) {
    const label = String(payload?.action || "action").trim().toLowerCase() || "action";
    // Read-only status queries bypass the serialized queue so diagnostics and UI polling
    // always return immediately even while a slow navigation or batch is running.
    if (label === "status" || label === "tabs") {
      return Promise.resolve(getStatus());
    }
    let projectId;
    if (fromUser) {
      projectId = typeof payload?.project_id === "string" || payload?.project_id === null
        ? payload.project_id : viewport.projectId;
      // Report expected interruptions without logging native errors or URLs.
      // Agent actions still fail so an old page cannot count as success.
      const userAction = () => handleSingleAction(payload, projectId).catch((err) => {
        if (err?.code === "NAV_CANCELLED") return { ok: false, tab_id: err.tabId, cancelled: true };
        if (err?.code === "NAV_FAILED") return { ok: false, tab_id: err.tabId, error: err.message };
        throw err;
      });
      // The tab strip must remain usable while another tab waits for a response.
      if (label === "switch_tab" || label === "open_tab" || label === "close_tab") {
        return userAction();
      }
      // Pin commands to the tab the user clicked, even if the group selection changes.
      const target = projectId === undefined ? presentedTabId() : selectedTabByProject.get(projectId);
      if (target && !payload?.tab_id) payload = { ...payload, tab_id: target };
      // Chromium orders navigation per WebContents and cancels superseded loads.
      // Interactive controls cannot wait on an unrelated tab or an agent batch.
      if (["navigate", "back", "forward", "stop", "reload"].includes(label)) {
        return userAction();
      }
    }
    const requestedTimeout = Number(payload?.timeout_ms);
    const actionTimeoutMs =
      Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? clamp(requestedTimeout + 15000, 10000, 80000)
        : 50000;
    const task = actionTail.then(async () => {
      aiBusyCount += 1;
      aiCurrentAction = label;
      const dlWatermark = downloadSeq;
      broadcastChromeState();
      try {
        const result = await withTimeout(
          handleSingleAction(payload, projectId),
          actionTimeoutMs,
          `Built-in browser action '${label}' timed out`
        );
        if (
          label !== "downloads" &&
          downloadSeq > dlWatermark &&
          result &&
          typeof result === "object" &&
          !Array.isArray(result)
        ) {
          const triggered = recentDownloads
            .filter((d) => d._seq > dlWatermark)
            .map(serializeDownload);
          if (triggered.length > 0) {
            result.downloads = triggered;
          }
        }
        return result;
      } finally {
        aiBusyCount = Math.max(0, aiBusyCount - 1);
        if (aiBusyCount === 0) {
          aiCurrentAction = "";
          for (const t of tabs.values()) {
            if (t.cdpAttached && t.cursor.buttons === 0) {
              scheduleCdpIdleDetach(t);
            }
          }
        }
        broadcastChromeState();
      }
    });
    actionTail = task.catch(() => {});
    return task;
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          reject(new Error("Request body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve(raw.trim() ? JSON.parse(raw) : {});
        } catch (err) {
          reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
        }
      });
      req.on("error", reject);
    });
  }

  async function startRpcServer() {
    if (rpcServer) return { port: rpcPort, token: rpcToken };
    rpcToken = crypto.randomBytes(32).toString("hex");
    rpcServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(getStatus()));
        return;
      }
      const auth = req.headers.authorization || "";
      const expected = `Bearer ${rpcToken}`;
      const authBuf = Buffer.from(auth);
      const expBuf = Buffer.from(expected);
      if (authBuf.length !== expBuf.length || !crypto.timingSafeEqual(authBuf, expBuf)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/action") {
        try {
          const body = await readJsonBody(req);
          const result = await runAction(body);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
    });

    await new Promise((resolve, reject) => {
      rpcServer.once("error", reject);
      rpcServer.listen(0, "127.0.0.1", () => {
        const addr = rpcServer.address();
        rpcPort = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });

    const dataDir = getDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    runtimeFilePath = path.join(dataDir, RUNTIME_FILENAME);
    const tmp = `${runtimeFilePath}.${process.pid}.tmp`;
    const meta = JSON.stringify(
      {
        version: 1,
        port: rpcPort,
        token: rpcToken,
        pid: process.pid,
        started_at: Date.now(),
      },
      null,
      2
    );
    fs.writeFileSync(tmp, meta, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, runtimeFilePath);
    return { port: rpcPort, token: rpcToken };
  }

  async function openForUser(url) {
    if (typeof onRevealRequested === "function") {
      onRevealRequested({ focus: true, mode: "user" });
    }
    if (!presentedTabId() || url) {
      await createTab(url || "about:blank", true, { projectId: viewport.projectId });
    }
    return getStatus();
  }

  async function shutdown() {
    if (runtimeFilePath) {
      try {
        const raw = fs.readFileSync(runtimeFilePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed.pid === process.pid) {
          fs.unlinkSync(runtimeFilePath);
        }
      } catch {
        // ignore
      }
      runtimeFilePath = null;
    }
    if (rpcServer) {
      try {
        rpcServer.close();
      } catch {
        // ignore
      }
      rpcServer = null;
    }
    const host = attachedHostWin && !attachedHostWin.isDestroyed() ? attachedHostWin : null;
    for (const tab of tabs.values()) {
      try {
        clearTimeout(tab.pointerHoldTimer);
        tab.pointerHoldTimer = null;
        tab.pendingLoad?.cancel();
        cancelCdpIdleDetach(tab);
        if (host && tab.attachedToHost) host.contentView.removeChildView(tab.view);
        if (parkingWin && !parkingWin.isDestroyed() && tab.parkedInHidden) {
          parkingWin.contentView.removeChildView(tab.view);
        }
        if (!tab.view.webContents.isDestroyed()) {
          if (tab.cdpAttached) tab.view.webContents.debugger.detach();
          tab.view.webContents.close({ waitForBeforeUnload: false });
        }
      } catch {
        // ignore
      }
    }
    if (parkingWin && !parkingWin.isDestroyed()) {
      try {
        parkingWin.destroy();
      } catch {
        // ignore
      }
    }
    parkingWin = null;
    tabs.clear();
    chatTabBindings.clear();
    chatProjects.clear();
    selectedTabByProject.clear();
    mediaOriginDecisions.clear();
    pendingMediaPrompts.clear();
    layoutDeferred = false;
    activeTabId = null;
    attachedHostWin = null;
  }

  return {
    startRpcServer,
    captureTabPreview,
    openForUser,
    setViewport,
    setLogicalViewportSize,
    runAction,
    getStatus,
    shutdown,
  };
}

module.exports = {
  createBuiltinBrowserManager,
  computeFittedViewportBounds,
  normalizeLogicalViewport,
  sanitizeDownloadFilename,
  resolveSafeDownloadPath,
  normalizeUrl,
  buildCleanUserAgent,
  buildAcceptLanguageHeader,
  buildCleanSecChUa,
  detectHumanVerificationChallenge,
  resolvePermissionOrigin,
  resolveKeySpec,
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  PARTITION_NAME,
  RUNTIME_FILENAME,
};
