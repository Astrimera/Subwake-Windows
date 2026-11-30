export type PrismTone = "dark" | "light";
export type PrismEffectStyle = "fluid" | "glow";
export type PrismThemeMode = "prism" | "prism-light";
export type PrismColorMode = "preset" | "custom";

export interface PrismToneConfig {
  /** 0..100 motion speed (0 = paused, 100 = calm max flow). */
  flowSpeed: number;
  /** 0..100 mouse interaction strength (0 = off, 100 = subtle max). */
  mouseStrength: number;
  /** Whether active colors come from a built-in preset or the standalone Custom Colors option. */
  colorMode: PrismColorMode;
  /** 4 active palette colors in #rrggbb hex format. */
  colors: [string, string, string, string];
  /** Remembered 4-channel custom colors used whenever colorMode === "custom". */
  customColors: [string, string, string, string];
}

export interface PrismSettings {
  /** Appearance tone inside the unified Prism theme: dark or light. */
  tone: PrismTone;
  /** Background visual style: fluid liquid silk or pure dynamic light glow. */
  effectStyle: PrismEffectStyle;
  /** Color, speed, and mouse settings when tone === "dark". */
  dark: PrismToneConfig;
  /** Color, speed, and mouse settings when tone === "light". */
  light: PrismToneConfig;
}

export interface PrismColorPreset {
  id: string;
  labelKey:
    | "settings.prismPresetAurora"
    | "settings.prismPresetOcean"
    | "settings.prismPresetSunset"
    | "settings.prismPresetEmerald"
    | "settings.prismPresetStardust"
    | "settings.prismPresetOpal"
    | "settings.prismPresetLagoon"
    | "settings.prismPresetBlossom"
    | "settings.prismPresetMeadow"
    | "settings.prismPresetMist";
  colors: [string, string, string, string];
}

export const PRISM_SETTINGS_STORAGE_KEY = "subwake-prism-settings";

/**
 * Calm, refined defaults calibrated for the toned-down 20% motion & mouse ceiling.
 */
export const DEFAULT_PRISM_SETTINGS: PrismSettings = {
  tone: "dark",
  effectStyle: "fluid",
  dark: {
    flowSpeed: 50,
    mouseStrength: 50,
    colorMode: "preset",
    colors: ["#22b89a", "#2f8cd6", "#7454d6", "#cc5d9b"],
    customColors: ["#22b89a", "#2f8cd6", "#7454d6", "#cc5d9b"],
  },
  light: {
    flowSpeed: 50,
    mouseStrength: 50,
    colorMode: "preset",
    colors: ["#6ad6c2", "#78baf0", "#a692ee", "#ec9ec9"],
    customColors: ["#6ad6c2", "#78baf0", "#a692ee", "#ec9ec9"],
  },
};

export const PRISM_COLOR_PRESETS: Record<PrismTone, ReadonlyArray<PrismColorPreset>> = {
  dark: [
    {
      id: "aurora",
      labelKey: "settings.prismPresetAurora",
      colors: ["#22b89a", "#2f8cd6", "#7454d6", "#cc5d9b"],
    },
    {
      id: "ocean",
      labelKey: "settings.prismPresetOcean",
      colors: ["#1fb6aa", "#2578d4", "#3d52c7", "#5cc2e8"],
    },
    {
      id: "sunset",
      labelKey: "settings.prismPresetSunset",
      colors: ["#e07a5f", "#c94f8a", "#7f4fd6", "#e6a756"],
    },
    {
      id: "emerald",
      labelKey: "settings.prismPresetEmerald",
      colors: ["#24b47e", "#1996a8", "#4368cc", "#72d69f"],
    },
    {
      id: "stardust",
      labelKey: "settings.prismPresetStardust",
      colors: ["#6d7da8", "#8f7dc4", "#5c6a94", "#a68ec9"],
    },
  ],
  light: [
    {
      id: "opal",
      labelKey: "settings.prismPresetOpal",
      colors: ["#6ad6c2", "#78baf0", "#a692ee", "#ec9ec9"],
    },
    {
      id: "lagoon",
      labelKey: "settings.prismPresetLagoon",
      colors: ["#6fdcc9", "#74b9f2", "#88a2f0", "#9de2e8"],
    },
    {
      id: "blossom",
      labelKey: "settings.prismPresetBlossom",
      colors: ["#f2a79b", "#ef9ac8", "#b399ee", "#f6cb8b"],
    },
    {
      id: "meadow",
      labelKey: "settings.prismPresetMeadow",
      colors: ["#74dbb2", "#7bc9db", "#9aa8ee", "#a9e3bc"],
    },
    {
      id: "mist",
      labelKey: "settings.prismPresetMist",
      colors: ["#9fb3d9", "#b7a6de", "#97b8cf", "#d5b5db"],
    },
  ],
};

const HEX_COLOR_RE = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i;

export function normalizeHexColor(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return fallback;
  if (trimmed.length === 4) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function clampPercent(value: unknown, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export function hexToRgb255(hex: string): [number, number, number] {
  const normalized = normalizeHexColor(hex, "#7454d6");
  const r = parseInt(normalized.slice(1, 3), 16);
  const g = parseInt(normalized.slice(3, 5), 16);
  const b = parseInt(normalized.slice(5, 7), 16);
  return [r, g, b];
}

export function hexToRgb01(hex: string): [number, number, number] {
  const [r, g, b] = hexToRgb255(hex);
  return [r / 255, g / 255, b / 255];
}

export function cloneDefaultPrismToneConfig(tone: PrismTone): PrismToneConfig {
  const base = DEFAULT_PRISM_SETTINGS[tone];
  return {
    flowSpeed: base.flowSpeed,
    mouseStrength: base.mouseStrength,
    colorMode: "preset",
    colors: [...base.colors] as [string, string, string, string],
    customColors: [...base.customColors] as [string, string, string, string],
  };
}

export function cloneDefaultPrismSettings(toneOverride?: PrismTone): PrismSettings {
  return {
    tone: toneOverride ?? DEFAULT_PRISM_SETTINGS.tone,
    effectStyle: DEFAULT_PRISM_SETTINGS.effectStyle,
    dark: cloneDefaultPrismToneConfig("dark"),
    light: cloneDefaultPrismToneConfig("light"),
  };
}

export function sanitizePrismToneConfig(
  raw: unknown,
  tone: PrismTone
): PrismToneConfig {
  const fallback = DEFAULT_PRISM_SETTINGS[tone];
  if (!raw || typeof raw !== "object") {
    return cloneDefaultPrismToneConfig(tone);
  }
  const rec = raw as Record<string, unknown>;
  const rawColors = Array.isArray(rec.colors) ? rec.colors : [];
  const colors: [string, string, string, string] = [
    normalizeHexColor(rawColors[0], fallback.colors[0]),
    normalizeHexColor(rawColors[1], fallback.colors[1]),
    normalizeHexColor(rawColors[2], fallback.colors[2]),
    normalizeHexColor(rawColors[3], fallback.colors[3]),
  ];
  const rawCustomColors = Array.isArray(rec.customColors) ? rec.customColors : rawColors;
  const customColors: [string, string, string, string] = [
    normalizeHexColor(rawCustomColors[0], colors[0]),
    normalizeHexColor(rawCustomColors[1], colors[1]),
    normalizeHexColor(rawCustomColors[2], colors[2]),
    normalizeHexColor(rawCustomColors[3], colors[3]),
  ];
  const inferredMode: PrismColorMode =
    matchingPrismPresetId(colors, tone) === null ? "custom" : "preset";
  const colorMode: PrismColorMode =
    rec.colorMode === "custom" || rec.colorMode === "preset"
      ? (rec.colorMode as PrismColorMode)
      : inferredMode;
  return {
    flowSpeed: clampPercent(rec.flowSpeed, fallback.flowSpeed),
    mouseStrength: clampPercent(rec.mouseStrength, fallback.mouseStrength),
    colorMode,
    colors,
    customColors,
  };
}

export function sanitizePrismSettings(
  raw: unknown,
  legacyThemePref?: string | null
): PrismSettings {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const explicitTone =
    rec.tone === "light" || rec.tone === "dark" ? (rec.tone as PrismTone) : null;
  const tone: PrismTone =
    explicitTone ??
    (legacyThemePref === "prism-light" ? "light" : DEFAULT_PRISM_SETTINGS.tone);
  const effectStyle: PrismEffectStyle =
    rec.effectStyle === "glow" || rec.effectStyle === "fluid"
      ? (rec.effectStyle as PrismEffectStyle)
      : DEFAULT_PRISM_SETTINGS.effectStyle;

  // Support both new `{ dark, light }` and previous `{ prism, "prism-light" }` shapes
  const rawDark = rec.dark ?? rec.prism;
  const rawLight = rec.light ?? rec["prism-light"];

  return {
    tone,
    effectStyle,
    dark: sanitizePrismToneConfig(rawDark, "dark"),
    light: sanitizePrismToneConfig(rawLight, "light"),
  };
}

export function loadPrismSettings(legacyThemePref?: string | null): PrismSettings {
  if (typeof localStorage === "undefined") {
    return cloneDefaultPrismSettings(
      legacyThemePref === "prism-light" ? "light" : undefined
    );
  }
  try {
    const raw = localStorage.getItem(PRISM_SETTINGS_STORAGE_KEY);
    if (!raw) {
      return cloneDefaultPrismSettings(
        legacyThemePref === "prism-light" ? "light" : undefined
      );
    }
    return sanitizePrismSettings(JSON.parse(raw), legacyThemePref);
  } catch {
    return cloneDefaultPrismSettings(
      legacyThemePref === "prism-light" ? "light" : undefined
    );
  }
}

export function savePrismSettings(settings: PrismSettings): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(PRISM_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export function getActivePrismToneConfig(settings: PrismSettings): PrismToneConfig {
  return settings[settings.tone];
}

export function isDefaultPrismToneConfig(
  config: PrismToneConfig,
  tone: PrismTone
): boolean {
  const def = DEFAULT_PRISM_SETTINGS[tone];
  return (
    config.flowSpeed === def.flowSpeed &&
    config.mouseStrength === def.mouseStrength &&
    config.colorMode === "preset" &&
    config.colors.every((c, idx) => c.toLowerCase() === def.colors[idx].toLowerCase())
  );
}

export function matchingPrismPresetId(
  colors: readonly string[],
  tone: PrismTone
): string | null {
  const presets = PRISM_COLOR_PRESETS[tone];
  for (const preset of presets) {
    if (
      preset.colors.every(
        (hex, idx) => hex.toLowerCase() === (colors[idx] || "").toLowerCase()
      )
    ) {
      return preset.id;
    }
  }
  return null;
}
