import type { ResolvedTheme } from "../types/protocol";

export const LS_ACCENT_COLOR = "subwake-accent-color";
export const LS_UI_3D_MODE = "subwake-ui-3d-mode";
export const DEFAULT_ACCENT_COLOR = "#9b5cf6";

export interface AccentColorPreset {
  id: string;
  hex: string;
  labelKey: string;
}

export const ACCENT_COLOR_PRESETS: readonly AccentColorPreset[] = [
  { id: "violet", hex: "#9b5cf6", labelKey: "settings.accentPresetViolet" },
  { id: "blue", hex: "#3b82f6", labelKey: "settings.accentPresetBlue" },
  { id: "emerald", hex: "#10b981", labelKey: "settings.accentPresetEmerald" },
  { id: "cyan", hex: "#06b6d4", labelKey: "settings.accentPresetCyan" },
  { id: "rose", hex: "#ec4899", labelKey: "settings.accentPresetRose" },
  { id: "coral", hex: "#f43f5e", labelKey: "settings.accentPresetCoral" },
  { id: "amber", hex: "#f59e0b", labelKey: "settings.accentPresetAmber" },
  { id: "slate", hex: "#64748b", labelKey: "settings.accentPresetSlate" },
] as const;

const HEX_RE = /^#?[0-9a-f]{6}$/i;

export function normalizeAccentHex(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_ACCENT_COLOR;
  const trimmed = raw.trim().toLowerCase();
  if (!HEX_RE.test(trimmed)) return DEFAULT_ACCENT_COLOR;
  return trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
}

export function isDefaultAccentColor(hex: string): boolean {
  return normalizeAccentHex(hex) === DEFAULT_ACCENT_COLOR;
}

export function matchingAccentPresetId(hex: string): string | null {
  const norm = normalizeAccentHex(hex);
  const found = ACCENT_COLOR_PRESETS.find((p) => p.hex === norm);
  return found ? found.id : null;
}

export function loadAccentColor(): string {
  try {
    return normalizeAccentHex(localStorage.getItem(LS_ACCENT_COLOR));
  } catch {
    return DEFAULT_ACCENT_COLOR;
  }
}

export function saveAccentColor(hex: string): void {
  try {
    localStorage.setItem(LS_ACCENT_COLOR, normalizeAccentHex(hex));
  } catch {
    // ignore storage errors
  }
}

export function loadUi3dMode(): boolean {
  try {
    const raw = localStorage.getItem(LS_UI_3D_MODE);
    return raw === "1" || raw === "true" || raw === "on";
  } catch {
    return false;
  }
}

export function saveUi3dMode(enabled: boolean): void {
  try {
    localStorage.setItem(LS_UI_3D_MODE, enabled ? "1" : "0");
  } catch {
    // ignore storage errors
  }
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface Hsl {
  h: number;
  s: number;
  l: number;
}

function hexToRgb(hex: string): Rgb {
  const norm = normalizeAccentHex(hex).slice(1);
  return {
    r: parseInt(norm.slice(0, 2), 16),
    g: parseInt(norm.slice(2, 4), 16),
    b: parseInt(norm.slice(4, 6), 16),
  };
}

function rgbToHex({ r, g, b }: Rgb): string {
  const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    "#" +
    [clampByte(r), clampByte(g), clampByte(b)]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("")
  );
}

function rgbToHsl({ r, g, b }: Rgb): Hsl {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (d !== 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    switch (max) {
      case rn:
        h = ((gn - bn) / d) % 6;
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
        break;
    }
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: s * 100, l: l * 100 };
}

function hslToRgb({ h, s, l }: Hsl): Rgb {
  const sn = Math.max(0, Math.min(100, s)) / 100;
  const ln = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = ln - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  const hh = ((h % 360) + 360) % 360;
  if (hh < 60) {
    r1 = c;
    g1 = x;
  } else if (hh < 120) {
    r1 = x;
    g1 = c;
  } else if (hh < 180) {
    g1 = c;
    b1 = x;
  } else if (hh < 240) {
    g1 = x;
    b1 = c;
  } else if (hh < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

function hslHex(h: number, s: number, l: number): string {
  return rgbToHex(
    hslToRgb({
      h: ((h % 360) + 360) % 360,
      s: Math.max(0, Math.min(100, s)),
      l: Math.max(4, Math.min(96, l)),
    })
  );
}

function relativeLuminance({ r, g, b }: Rgb): number {
  const lin = (c: number) => {
    const n = c / 255;
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

const MANAGED_ACCENT_VARS = [
  "--accent-rgb",
  "--accent",
  "--accent-hover",
  "--accent-soft",
  "--accent-border",
  "--accent-bubble",
  "--accent-bubble-hover",
  "--accent-link",
  "--accent-send-disabled",
  "--accent-3d-top",
  "--accent-3d-bottom",
  "--accent-prism-grad",
  "--bg-user-bubble",
  "--fg-user-bubble",
  "--brand-mint",
  "--brand-mint-dim",
  "--brand-mint-border",
  "--tone-active",
  "--tone-active-soft",
  "--shadow-glow-mint",
  "--shadow-glow-accent",
] as const;

/**
 * Computes and applies a complete, contrast-safe accent color palette
 * to `document.documentElement` for the active theme.
 */
export function applyAccentToRoot(rawHex: string, resolvedTheme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const hex = normalizeAccentHex(rawHex);
  const isDefault = hex === DEFAULT_ACCENT_COLOR;
  const isLight = resolvedTheme === "light" || resolvedTheme === "prism-light";
  const isPrism = resolvedTheme === "prism" || resolvedTheme === "prism-light";

  if (isDefault) {
    delete root.dataset.accentCustom;
  } else {
    root.dataset.accentCustom = "1";
  }

  // Always compute crisp derived palette values from the chosen hex
  const baseRgb = hexToRgb(hex);
  const hsl = rgbToHsl(baseRgb);

  // For default violet, preserve exact legacy Dot-Studio hex values on Dark/Light
  const bubbleHex = isDefault
    ? isLight
      ? "#9b5cf6"
      : "#8c52eb"
    : isLight
      ? hslHex(hsl.h, clamp(hsl.s, 14, 92), clamp(hsl.l, 36, 56))
      : hslHex(hsl.h, clamp(hsl.s, 14, 88), clamp(hsl.l - 4, 34, 54));

  const bubbleHoverHex = isDefault
    ? isLight
      ? "#9150f2"
      : "#955cf0"
    : isLight
      ? hslHex(hsl.h, clamp(hsl.s, 14, 92), clamp(hsl.l - 5, 30, 50))
      : hslHex(hsl.h, clamp(hsl.s, 14, 88), clamp(hsl.l + 2, 38, 60));

  const accentMain = isDefault
    ? isLight
      ? "#8b5cf6"
      : "#9b5cf6"
    : isLight
      ? hslHex(hsl.h, clamp(hsl.s, 14, 90), clamp(hsl.l - 4, 34, 50))
      : hslHex(hsl.h, clamp(hsl.s, 14, 90), clamp(hsl.l + 2, 46, 66));

  const accentHover = isDefault
    ? isLight
      ? "#7c3aed"
      : "#ab74fa"
    : isLight
      ? hslHex(hsl.h, clamp(hsl.s, 14, 92), clamp(hsl.l - 10, 28, 44))
      : hslHex(hsl.h, clamp(hsl.s, 14, 92), clamp(hsl.l + 8, 52, 74));

  const accentLink = isDefault
    ? isLight
      ? "#8b5cf6"
      : "#b794f6"
    : isLight
      ? hslHex(hsl.h, clamp(hsl.s, 18, 90), clamp(hsl.l - 8, 30, 46))
      : hslHex(hsl.h, clamp(hsl.s, 20, 88), clamp(hsl.l + 15, 64, 78));

  const sendDisabledLight = isDefault
    ? "#ccb4fa"
    : hslHex(hsl.h, clamp(hsl.s * 0.72, 10, 68), 83);

  const bubbleRgb = hexToRgb(bubbleHex);
  const bubbleHsl = rgbToHsl(bubbleRgb);
  const accent3dTop = hslHex(
    bubbleHsl.h,
    clamp(bubbleHsl.s + 4, 12, 95),
    clamp(bubbleHsl.l + 11, 44, 74)
  );
  const accent3dBottom = hslHex(
    bubbleHsl.h,
    clamp(bubbleHsl.s + 3, 12, 95),
    clamp(bubbleHsl.l - 11, 20, 48)
  );

  // Subtle multi-stop harmonic gradient for Prism when user chose a custom accent
  const prismStopA = hslHex(bubbleHsl.h - 18, clamp(bubbleHsl.s + 6, 20, 94), clamp(bubbleHsl.l + 4, 42, 62));
  const prismStopB = bubbleHex;
  const prismStopC = hslHex(bubbleHsl.h + 22, clamp(bubbleHsl.s + 6, 20, 94), clamp(bubbleHsl.l + 2, 42, 62));
  const prismCustomGrad = `linear-gradient(135deg, ${prismStopA} 0%, ${prismStopB} 52%, ${prismStopC} 100%)`;

  // Ensure text inside user bubbles / primary buttons always has strong contrast
  const fgUserBubble = relativeLuminance(bubbleRgb) > 0.52 ? "#14161f" : "#ffffff";

  const accentRgbObj = hexToRgb(accentMain);
  const rgbTriplet = `${accentRgbObj.r}, ${accentRgbObj.g}, ${accentRgbObj.b}`;

  // When on Prism with default violet, keep Prism's signature tokens untouched
  if (isPrism && isDefault) {
    for (const key of MANAGED_ACCENT_VARS) {
      root.style.removeProperty(key);
    }
    root.style.setProperty("--accent-rgb", "155, 92, 246");
    root.style.setProperty("--accent-bubble", "#8c52eb");
    root.style.setProperty("--accent-bubble-hover", "#955cf0");
    root.style.setProperty("--accent-link", isLight ? "#8b5cf6" : "#c4b5fd");
    root.style.setProperty("--accent-send-disabled", sendDisabledLight);
    root.style.setProperty("--accent-3d-top", "#a974ff");
    root.style.setProperty("--accent-3d-bottom", "#6e38cc");
    return;
  }

  root.style.setProperty("--accent-rgb", rgbTriplet);
  root.style.setProperty("--accent", accentMain);
  root.style.setProperty("--accent-hover", accentHover);
  root.style.setProperty(
    "--accent-soft",
    `rgba(${rgbTriplet}, ${isLight ? "0.1" : "0.15"})`
  );
  root.style.setProperty(
    "--accent-border",
    `rgba(${rgbTriplet}, ${isLight ? "0.28" : "0.34"})`
  );
  root.style.setProperty("--accent-bubble", bubbleHex);
  root.style.setProperty("--accent-bubble-hover", bubbleHoverHex);
  root.style.setProperty("--bg-user-bubble", bubbleHex);
  root.style.setProperty("--fg-user-bubble", fgUserBubble);
  root.style.setProperty("--accent-link", accentLink);
  root.style.setProperty("--accent-send-disabled", sendDisabledLight);
  root.style.setProperty("--accent-3d-top", accent3dTop);
  root.style.setProperty("--accent-3d-bottom", accent3dBottom);
  root.style.setProperty("--accent-prism-grad", prismCustomGrad);

  root.style.setProperty("--brand-mint", accentMain);
  root.style.setProperty(
    "--brand-mint-dim",
    `rgba(${rgbTriplet}, ${isLight ? "0.1" : "0.14"})`
  );
  root.style.setProperty(
    "--brand-mint-border",
    `rgba(${rgbTriplet}, ${isLight ? "0.26" : "0.32"})`
  );
  root.style.setProperty("--tone-active", accentMain);
  root.style.setProperty(
    "--tone-active-soft",
    `rgba(${rgbTriplet}, ${isLight ? "0.1" : "0.15"})`
  );
  root.style.setProperty(
    "--shadow-glow-mint",
    `0 0 18px -4px rgba(${rgbTriplet}, ${isLight ? "0.24" : "0.3"})`
  );
  root.style.setProperty(
    "--shadow-glow-accent",
    `0 0 0 3px rgba(${rgbTriplet}, ${isLight ? "0.18" : "0.24"})`
  );
}
