export interface BrowserViewportPreset {
  id: string;
  width: number;
  height: number;
  ratioLabel: string;
}

export const DEFAULT_BROWSER_VIEWPORT = {
  width: 1280,
  height: 800,
} as const;

export const BROWSER_VIEWPORT_PRESETS: readonly BrowserViewportPreset[] = [
  { id: "1280x800", width: 1280, height: 800, ratioLabel: "16:10" },
  { id: "1280x960", width: 1280, height: 960, ratioLabel: "4:3" },
  { id: "1440x900", width: 1440, height: 900, ratioLabel: "16:10" },
  { id: "1920x1080", width: 1920, height: 1080, ratioLabel: "16:9" },
] as const;

export const LS_BROWSER_VIEWPORT_SIZE = "subwake-browser-viewport-size";

const MIN_LOGICAL_WIDTH = 640;
const MAX_LOGICAL_WIDTH = 2560;
const MIN_LOGICAL_HEIGHT = 480;
const MAX_LOGICAL_HEIGHT = 1600;
const MIN_ZOOM_FACTOR = 0.25;
const MAX_ZOOM_FACTOR = 4.0;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function gcdInt(a: number, b: number): number {
  let x = Math.abs(Math.round(a)) || 1;
  let y = Math.abs(Math.round(b)) || 1;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

export function normalizeLogicalViewportSize(
  width: number,
  height: number
): { width: number; height: number } {
  const w = Number.isFinite(width) && width > 0 ? Math.round(width) : DEFAULT_BROWSER_VIEWPORT.width;
  const h = Number.isFinite(height) && height > 0 ? Math.round(height) : DEFAULT_BROWSER_VIEWPORT.height;
  return {
    width: clamp(w, MIN_LOGICAL_WIDTH, MAX_LOGICAL_WIDTH),
    height: clamp(h, MIN_LOGICAL_HEIGHT, MAX_LOGICAL_HEIGHT),
  };
}

export function loadStoredBrowserViewport(): { width: number; height: number } {
  try {
    const raw = localStorage.getItem(LS_BROWSER_VIEWPORT_SIZE);
    if (!raw) return { ...DEFAULT_BROWSER_VIEWPORT };
    const match = raw.trim().match(/^(\d{3,4})x(\d{3,4})$/i);
    if (!match) return { ...DEFAULT_BROWSER_VIEWPORT };
    return normalizeLogicalViewportSize(Number(match[1]), Number(match[2]));
  } catch {
    return { ...DEFAULT_BROWSER_VIEWPORT };
  }
}

export function saveStoredBrowserViewport(width: number, height: number): void {
  try {
    const norm = normalizeLogicalViewportSize(width, height);
    localStorage.setItem(LS_BROWSER_VIEWPORT_SIZE, `${norm.width}x${norm.height}`);
  } catch {
    // ignore storage errors
  }
}

export interface FittedViewportResult {
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  scale: number;
  logicalWidth: number;
  logicalHeight: number;
}

/**
 * Mirrors `computeFittedViewportBounds` in `electron/builtinBrowser.cjs` so the
 * React bezel frame and native Chromium `WebContentsView` align to the exact pixel.
 */
export function computeFittedViewport(
  stageWidth: number,
  stageHeight: number,
  logicalWidth: number,
  logicalHeight: number
): FittedViewportResult {
  const norm = normalizeLogicalViewportSize(logicalWidth, logicalHeight);
  const lw = norm.width;
  const lh = norm.height;
  const sw = Math.max(80, Math.round(stageWidth || lw));
  const sh = Math.max(80, Math.round(stageHeight || lh));

  const rawScale = Math.min(sw / lw, sh / lh);
  let fitW = Math.max(80, Math.floor(lw * rawScale));
  let fitH = Math.max(80, Math.floor(lh * rawScale));

  const g = gcdInt(lw, lh);
  const unitW = lw / g;
  const unitH = lh / g;
  let snapW = unitW;
  let snapH = unitH;
  if (unitW <= 16 && unitH <= 16) {
    const mult = unitW <= 8 && unitH <= 8 ? 4 : 2;
    if (Math.floor(sw / (unitW * mult)) >= 1 && Math.floor(sh / (unitH * mult)) >= 1) {
      snapW = unitW * mult;
      snapH = unitH * mult;
    }
  }
  const maxStepCount = Math.min(Math.floor(sw / snapW), Math.floor(sh / snapH));
  if (maxStepCount >= 1) {
    const candW = maxStepCount * snapW;
    const candH = maxStepCount * snapH;
    if (candW >= fitW * 0.96 && candH >= fitH * 0.96) {
      fitW = candW;
      fitH = candH;
    } else if (snapW !== unitW) {
      const fineCount = Math.min(Math.floor(sw / unitW), Math.floor(sh / unitH));
      if (fineCount >= 1 && fineCount * unitW >= fitW * 0.96 && fineCount * unitH >= fitH * 0.96) {
        fitW = fineCount * unitW;
        fitH = fineCount * unitH;
      }
    }
  }

  const scale = clamp(fitW / lw, MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR);
  return {
    offsetX: Math.floor((sw - fitW) / 2),
    offsetY: Math.floor((sh - fitH) / 2),
    width: fitW,
    height: fitH,
    scale,
    logicalWidth: lw,
    logicalHeight: lh,
  };
}

/** Minimum dock width so `fitW / logicalWidth` stays above Chromium's 0.25 zoom floor. */
export function minDockWidthForViewport(logicalWidth: number): number {
  return Math.max(360, Math.ceil(logicalWidth * MIN_ZOOM_FACTOR) + 24);
}
