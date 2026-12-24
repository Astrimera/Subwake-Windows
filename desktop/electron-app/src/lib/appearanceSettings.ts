import type { ResolvedTheme } from "../types/protocol";

export const LS_ACCENT_COLOR = "subwake-accent-color";
export const LS_CHAT_STYLE = "subwake-chat-style";
export type ChatStyle = "minimal" | "classic";
export const DEFAULT_CHAT_STYLE: ChatStyle = "classic";

export function loadChatStyle(): ChatStyle {
  try {
    const value = localStorage.getItem(LS_CHAT_STYLE);
    return value === "classic" || value === "minimal" ? value : DEFAULT_CHAT_STYLE;
  } catch {
    return DEFAULT_CHAT_STYLE;
  }
}

export function saveChatStyle(style: ChatStyle): void {
  try {
    localStorage.setItem(LS_CHAT_STYLE, style);
  } catch {
    // The selection still applies to the open window.
  }
}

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

// No override follows the active style. Explicitly choosing violet must still
// tint a minimal chat, even though violet is also the default accent.
export function loadAccentColor(): string | null {
  try {
    const value = localStorage.getItem(LS_ACCENT_COLOR)?.trim();
    return value && HEX_RE.test(value) ? normalizeAccentHex(value) : null;
  } catch {
    return null;
  }
}

export function saveAccentColor(hex: string | null): void {
  try {
    if (hex === null) localStorage.removeItem(LS_ACCENT_COLOR);
    else localStorage.setItem(LS_ACCENT_COLOR, normalizeAccentHex(hex));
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

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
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

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = clamp(t, 0, 1);
  return {
    r: Math.round(a.r + (b.r - a.r) * k),
    g: Math.round(a.g + (b.g - a.g) * k),
    b: Math.round(a.b + (b.b - a.b) * k),
  };
}

function rgbChroma({ r, g, b }: Rgb): number {
  return (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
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

function relativeLuminance({ r, g, b }: Rgb): number {
  const lin = (c: number) => {
    const n = c / 255;
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Derives a contrast-safe UI accent (icons, active borders, rings, links) from the
 * user's chosen color without blowing up pale pastels into neon or tinting neutrals red.
 */
function deriveReadableAccent(baseRgb: Rgb, isLight: boolean, targetContrast: number): Rgb {
  const bgRgb: Rgb = isLight ? { r: 255, g: 255, b: 255 } : { r: 16, g: 18, b: 26 };
  if (contrastRatio(baseRgb, bgRgb) >= targetContrast) {
    return baseRgb;
  }

  const chroma = rgbChroma(baseRgb);
  const hsl = rgbToHsl(baseRgb);

  // Neutral / near-neutral picks stay strictly achromatic (never introduce phantom red hue).
  if (chroma < 0.03) {
    let lo = isLight ? 14 : 52;
    let hi = isLight ? 58 : 88;
    let best = hslToRgb({ h: 0, s: 0, l: isLight ? 40 : 72 });
    for (let i = 0; i < 12; i += 1) {
      const mid = (lo + hi) / 2;
      const cand = hslToRgb({ h: 0, s: 0, l: mid });
      if (contrastRatio(cand, bgRgb) >= targetContrast) {
        best = cand;
        if (isLight) lo = mid;
        else hi = mid;
      } else {
        if (isLight) hi = mid;
        else lo = mid;
      }
    }
    return best;
  }

  // Scale saturation from true RGB chroma rather than raw HSL saturation
  // (e.g., #FFF0F7 has HSL S=100% but RGB chroma=0.059 -> stays soft dusty rose, not neon magenta).
  const perceptualS = clamp(chroma * 220 + 20, 18, Math.min(hsl.s, 86));
  let lo = isLight ? 20 : clamp(hsl.l, 48, 76);
  let hi = isLight ? clamp(hsl.l, 30, 66) : 88;
  let best = hslToRgb({ h: hsl.h, s: perceptualS, l: isLight ? 42 : 68 });
  for (let i = 0; i < 12; i += 1) {
    const mid = (lo + hi) / 2;
    const cand = hslToRgb({ h: hsl.h, s: perceptualS, l: mid });
    if (contrastRatio(cand, bgRgb) >= targetContrast) {
      best = cand;
      if (isLight) lo = mid;
      else hi = mid;
    } else {
      if (isLight) hi = mid;
      else lo = mid;
    }
  }
  return best;
}

/**
 * Shifts hue around a base color while preserving its exact RGB chroma & lightness,
 * so pastel colors produce pastel Prism gradients and dark/neutral colors stay refined.
 */
function shiftHuePreservingChroma(baseRgb: Rgb, hueDelta: number): string {
  const chroma = rgbChroma(baseRgb);
  if (chroma < 0.03) {
    return rgbToHex(
      hueDelta < 0
        ? mixRgb(baseRgb, { r: 255, g: 255, b: 255 }, 0.08)
        : mixRgb(baseRgb, { r: 0, g: 0, b: 0 }, 0.08)
    );
  }
  const hsl = rgbToHsl(baseRgb);
  const lNorm = clamp(hsl.l / 100, 0.02, 0.98);
  const maxChromaAtL = Math.max(0.001, 1 - Math.abs(2 * lNorm - 1));
  const preservedS = clamp((chroma / maxChromaAtL) * 100, 0, 100);
  return rgbToHex(
    hslToRgb({
      h: ((hsl.h + hueDelta) % 360 + 360) % 360,
      s: preservedS,
      l: hsl.l,
    })
  );
}

const WHITE: Rgb = { r: 255, g: 255, b: 255 };
const BLACK: Rgb = { r: 0, g: 0, b: 0 };

export interface DerivedAccentPalette {
  hex: string;
  isDefault: boolean;
  bubbleHex: string;
  bubbleHoverHex: string;
  fgUserBubble: string;
  bubbleBorder: string;
  shadowUserBubble: string;
  accentMain: string;
  accentHover: string;
  accentLink: string;
  accentRgb: string;
  sendDisabledLight: string;
  accent3dTop: string;
  accent3dBottom: string;
  prismCustomGrad: string;
}

/**
 * Computes a faithful, contrast-safe accent palette for the active theme.
 * Custom colors preserve the user's exact hue, lightness, and pastel/dark character
 * on bubbles & primary surfaces while keeping text, borders, and UI icons readable.
 */
export function computeAccentPalette(
  rawHex: string,
  resolvedTheme: ResolvedTheme,
  isDefault = isDefaultAccentColor(rawHex)
): DerivedAccentPalette {
  const hex = normalizeAccentHex(rawHex);
  const isLight = resolvedTheme === "light" || resolvedTheme === "prism-light";

  const baseRgb = hexToRgb(hex);
  const baseLum = relativeLuminance(baseRgb);
  const chroma = rgbChroma(baseRgb);

  // Preserve exact legacy Dot-Studio violet values for the default accent;
  // for every custom pick, honor the user's exact color directly on bubbles!
  const bubbleHex = isDefault ? (isLight ? "#9b5cf6" : "#8c52eb") : hex;
  const bubbleRgb = hexToRgb(bubbleHex);
  const bubbleLum = relativeLuminance(bubbleRgb);

  const accentMainRgb = isDefault
    ? hexToRgb(isLight ? "#8b5cf6" : "#9b5cf6")
    : deriveReadableAccent(baseRgb, isLight, isLight ? 3.2 : 4.2);
  const accentMain = rgbToHex(accentMainRgb);

  const accentHover = isDefault
    ? isLight
      ? "#7c3aed"
      : "#ab74fa"
    : rgbToHex(
        isLight
          ? mixRgb(accentMainRgb, BLACK, 0.14)
          : mixRgb(accentMainRgb, WHITE, 0.14)
      );

  const accentLink = isDefault
    ? isLight
      ? "#8b5cf6"
      : "#b794f6"
    : rgbToHex(deriveReadableAccent(baseRgb, isLight, 4.5));

  // Preserve the selected fill. Choose text and hover together so even
  // mid-tone swatches stay legible as the pointer crosses a button.
  // The automatic violet pair is part of the original classic chat style.
  const whiteText = isDefault || contrastRatio(bubbleRgb, WHITE) >= 4.5;
  const ink = chroma >= 0.03
    ? mixRgb({ r: 22, g: 24, b: 32 }, deriveReadableAccent(baseRgb, true, 4.5), 0.24)
    : { r: 24, g: 26, b: 36 };
  const darkInk = contrastRatio(bubbleRgb, ink) >= 4.5 ? ink : mixRgb(ink, BLACK, 0.65);
  const foreground = whiteText ? WHITE : contrastRatio(bubbleRgb, darkInk) >= 4.5 ? darkInk : BLACK;
  const fgUserBubble = rgbToHex(foreground);
  const hover = mixRgb(bubbleRgb, isLight ? BLACK : WHITE, 0.09);
  const bubbleHoverHex = rgbToHex(contrastRatio(hover, foreground) >= 4.5
    ? hover
    : mixRgb(bubbleRgb, whiteText ? BLACK : WHITE, 0.09));

  // Subtle hairline edge ONLY when a custom bubble is very close to the canvas luminance
  // (e.g. pale pastel / white on Light mode, or near-black on Dark mode).
  const rgbTriplet = `${accentMainRgb.r}, ${accentMainRgb.g}, ${accentMainRgb.b}`;
  const needsLightEdge = !isDefault && isLight && bubbleLum > 0.72;
  const needsDarkEdge = !isDefault && !isLight && bubbleLum < 0.06;
  const bubbleBorder = needsLightEdge
    ? chroma >= 0.03
      ? `rgba(${rgbTriplet}, 0.28)`
      : "rgba(15, 23, 42, 0.14)"
    : needsDarkEdge
      ? "rgba(255, 255, 255, 0.16)"
      : "transparent";
  const shadowUserBubble =
    bubbleBorder !== "transparent" ? `inset 0 0 0 1px ${bubbleBorder}` : "none";

  const sendDisabledLight = isDefault
    ? "#ccb4fa"
    : rgbToHex(mixRgb(accentMainRgb, WHITE, 0.62));

  const accent3dTop = rgbToHex(mixRgb(bubbleRgb, WHITE, bubbleLum > 0.7 ? 0.28 : 0.2));
  const accent3dBottom = rgbToHex(
    mixRgb(bubbleRgb, bubbleLum > 0.55 ? accentMainRgb : BLACK, 0.18)
  );

  // Subtle multi-stop harmonic gradient for Prism centered on the user's exact bubble color
  const prismStopA = shiftHuePreservingChroma(bubbleRgb, -15);
  const prismStopB = bubbleHex;
  const prismStopC = shiftHuePreservingChroma(bubbleRgb, 17);
  const prismCustomGrad = `linear-gradient(135deg, ${prismStopA} 0%, ${prismStopB} 52%, ${prismStopC} 100%)`;

  void baseLum;

  return {
    hex,
    isDefault,
    bubbleHex,
    bubbleHoverHex,
    fgUserBubble,
    bubbleBorder,
    shadowUserBubble,
    accentMain,
    accentHover,
    accentLink,
    accentRgb: rgbTriplet,
    sendDisabledLight,
    accent3dTop,
    accent3dBottom,
    prismCustomGrad,
  };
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
  "--bg-user-bubble-border",
  "--shadow-user-bubble",
  "--fg-user-bubble",
  "--fg-accent-icon",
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
export function applyAccentToRoot(rawHex: string | null, resolvedTheme: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const palette = computeAccentPalette(rawHex ?? DEFAULT_ACCENT_COLOR, resolvedTheme, rawHex === null);
  const isLight = resolvedTheme === "light" || resolvedTheme === "prism-light";
  const isPrism = resolvedTheme === "prism" || resolvedTheme === "prism-light";

  if (palette.isDefault) {
    delete root.dataset.accentCustom;
  } else {
    root.dataset.accentCustom = "1";
  }

  // When on Prism with default violet, keep Prism's signature tokens untouched
  if (isPrism && palette.isDefault) {
    for (const key of MANAGED_ACCENT_VARS) {
      root.style.removeProperty(key);
    }
    root.style.setProperty("--accent-rgb", isLight ? "124, 58, 237" : "167, 139, 250");
    root.style.setProperty("--accent-bubble", isLight ? "#7c3aed" : "#8c52eb");
    root.style.setProperty("--accent-bubble-hover", isLight ? "#6d28d9" : "#955cf0");
    root.style.setProperty("--accent-link", isLight ? "#7c3aed" : "#c4b5fd");
    root.style.setProperty("--accent-send-disabled", palette.sendDisabledLight);
    root.style.setProperty("--accent-3d-top", isLight ? "#9764f5" : "#a974ff");
    root.style.setProperty("--accent-3d-bottom", isLight ? "#5f26cc" : "#6e38cc");
    return;
  }

  root.style.setProperty("--accent-rgb", palette.accentRgb);
  root.style.setProperty("--accent", palette.accentMain);
  root.style.setProperty("--accent-hover", palette.accentHover);
  root.style.setProperty(
    "--accent-soft",
    `rgba(${palette.accentRgb}, ${isLight ? "0.1" : "0.15"})`
  );
  root.style.setProperty(
    "--accent-border",
    `rgba(${palette.accentRgb}, ${isLight ? "0.28" : "0.34"})`
  );
  root.style.setProperty("--accent-bubble", palette.bubbleHex);
  root.style.setProperty("--accent-bubble-hover", palette.bubbleHoverHex);
  root.style.setProperty("--bg-user-bubble", palette.bubbleHex);
  root.style.setProperty("--bg-user-bubble-border", palette.bubbleBorder);
  root.style.setProperty("--shadow-user-bubble", palette.shadowUserBubble);
  root.style.setProperty("--fg-user-bubble", palette.fgUserBubble);
  root.style.setProperty("--fg-accent-icon",
    contrastRatio(hexToRgb(palette.bubbleHex), WHITE) >= 3.3 ? "#ffffff" : palette.fgUserBubble);
  root.style.setProperty("--accent-link", palette.accentLink);
  root.style.setProperty("--accent-send-disabled", palette.sendDisabledLight);
  root.style.setProperty("--accent-3d-top", palette.accent3dTop);
  root.style.setProperty("--accent-3d-bottom", palette.accent3dBottom);
  root.style.setProperty("--accent-prism-grad", palette.prismCustomGrad);

  root.style.setProperty("--brand-mint", palette.accentMain);
  root.style.setProperty(
    "--brand-mint-dim",
    `rgba(${palette.accentRgb}, ${isLight ? "0.1" : "0.14"})`
  );
  root.style.setProperty(
    "--brand-mint-border",
    `rgba(${palette.accentRgb}, ${isLight ? "0.26" : "0.32"})`
  );
  root.style.setProperty("--tone-active", palette.accentMain);
  root.style.setProperty(
    "--tone-active-soft",
    `rgba(${palette.accentRgb}, ${isLight ? "0.1" : "0.15"})`
  );
  root.style.setProperty(
    "--shadow-glow-mint",
    `0 0 18px -4px rgba(${palette.accentRgb}, ${isLight ? "0.24" : "0.3"})`
  );
  root.style.setProperty(
    "--shadow-glow-accent",
    `0 0 0 3px rgba(${palette.accentRgb}, ${isLight ? "0.18" : "0.24"})`
  );
}
