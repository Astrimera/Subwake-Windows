import type {
  V1ChatPromptInjection,
  V1PromptInjectionLayer,
  V1PromptInjectionPreset,
  V1PromptInjectionSettings,
} from "../types/protocol";

export const PROMPT_INJECTION_LAYERS: readonly V1PromptInjectionLayer[] = [
  "developer",
  "agents_md",
  "user_prefix",
];

export const MAX_PROMPT_INJECTION_BYTES = 64 * 1024;
export const MAX_PROMPT_INJECTION_PRESETS = 32;

export const DEFAULT_PROMPT_INJECTION_SETTINGS: V1PromptInjectionSettings = {
  developer_mode: false,
  enabled: false,
  layer: "developer",
  content: "",
  presets: [],
  revision: 0,
};

export const DEFAULT_CHAT_PROMPT_INJECTION: V1ChatPromptInjection = {
  inherit_global: true,
  enabled: false,
  layer: "developer",
  content: "",
  active_preset_ids: [],
  disabled_global_preset_ids: [],
};

export function normalizePromptInjectionLayer(raw: unknown): V1PromptInjectionLayer {
  if (raw === "developer" || raw === "agents_md" || raw === "user_prefix") {
    return raw;
  }
  return "developer";
}

export function normalizePromptInjectionPreset(raw: unknown): V1PromptInjectionPreset | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  if (!name) return null;
  return {
    id,
    name,
    description: typeof rec.description === "string" ? rec.description.trim() : "",
    layer: normalizePromptInjectionLayer(rec.layer),
    content: typeof rec.content === "string" ? rec.content : "",
    enabled_globally: Boolean(rec.enabled_globally),
    updated_at: typeof rec.updated_at === "number" && Number.isFinite(rec.updated_at) ? rec.updated_at : 0,
  };
}

export function normalizePromptInjectionSettings(raw: unknown): V1PromptInjectionSettings {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_PROMPT_INJECTION_SETTINGS, presets: [] };
  }
  const rec = raw as Record<string, unknown>;
  const presets = Array.isArray(rec.presets)
    ? rec.presets
        .map(normalizePromptInjectionPreset)
        .filter((item): item is V1PromptInjectionPreset => item !== null)
    : [];
  return {
    developer_mode: Boolean(rec.developer_mode),
    enabled: Boolean(rec.enabled),
    layer: normalizePromptInjectionLayer(rec.layer),
    content: typeof rec.content === "string" ? rec.content : "",
    presets,
    revision: typeof rec.revision === "number" && Number.isFinite(rec.revision) ? rec.revision : 0,
  };
}

export function normalizeChatPromptInjection(
  raw: V1ChatPromptInjection | null | undefined
): V1ChatPromptInjection {
  if (!raw || typeof raw !== "object") {
    return {
      ...DEFAULT_CHAT_PROMPT_INJECTION,
      active_preset_ids: [],
      disabled_global_preset_ids: [],
    };
  }
  return {
    inherit_global: raw.inherit_global !== false,
    enabled: Boolean(raw.enabled),
    layer: normalizePromptInjectionLayer(raw.layer),
    content: typeof raw.content === "string" ? raw.content : "",
    active_preset_ids: Array.isArray(raw.active_preset_ids)
      ? Array.from(new Set(raw.active_preset_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)))
      : [],
    disabled_global_preset_ids: Array.isArray(raw.disabled_global_preset_ids)
      ? Array.from(new Set(raw.disabled_global_preset_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)))
      : [],
  };
}

export function isPresetActiveForChat(
  chat: V1ChatPromptInjection | null | undefined,
  preset: V1PromptInjectionPreset
): boolean {
  const norm = normalizeChatPromptInjection(chat);
  if (norm.active_preset_ids.includes(preset.id)) {
    return true;
  }
  if (norm.inherit_global && preset.enabled_globally) {
    return !norm.disabled_global_preset_ids.includes(preset.id);
  }
  return false;
}

export function togglePresetForChat(
  chat: V1ChatPromptInjection | null | undefined,
  preset: V1PromptInjectionPreset
): V1ChatPromptInjection {
  const norm = normalizeChatPromptInjection(chat);
  const currentlyActive = isPresetActiveForChat(norm, preset);
  const nextActive = norm.active_preset_ids.filter((id) => id !== preset.id);
  const nextDisabledGlobal = norm.disabled_global_preset_ids.filter((id) => id !== preset.id);

  if (currentlyActive) {
    // Turn off: remove from active_preset_ids, and if inherited globally add to disabled_global_preset_ids
    if (norm.inherit_global && preset.enabled_globally) {
      nextDisabledGlobal.push(preset.id);
    }
  } else {
    // Turn on: if inherited globally simply un-mute it; otherwise add to active_preset_ids
    if (!(norm.inherit_global && preset.enabled_globally)) {
      nextActive.push(preset.id);
    }
  }

  return {
    ...norm,
    active_preset_ids: nextActive,
    disabled_global_preset_ids: nextDisabledGlobal,
  };
}

export interface PromptInjectionSummary {
  activeCount: number;
  activeLayers: V1PromptInjectionLayer[];
  inheritsGlobal: boolean;
  globalMainActive: boolean;
  activePresetCount: number;
  chatCustomActive: boolean;
  hasOneShot: boolean;
}

export function summarizeActivePromptInjection(
  globalSettings: V1PromptInjectionSettings | null | undefined,
  chatInjection: V1ChatPromptInjection | null | undefined,
  oneShotPrefix?: string | null
): PromptInjectionSummary {
  const globalNorm = normalizePromptInjectionSettings(globalSettings);
  const chatNorm = normalizeChatPromptInjection(chatInjection);
  if (!globalNorm.developer_mode) {
    return {
      activeCount: 0,
      activeLayers: [],
      inheritsGlobal: chatNorm.inherit_global,
      globalMainActive: false,
      activePresetCount: 0,
      chatCustomActive: false,
      hasOneShot: false,
    };
  }
  const layers = new Set<V1PromptInjectionLayer>();

  const globalMainActive =
    chatNorm.inherit_global && globalNorm.enabled && globalNorm.content.trim().length > 0;
  if (globalMainActive) {
    layers.add(globalNorm.layer);
  }

  let activePresetCount = 0;
  for (const preset of globalNorm.presets) {
    if (preset.content.trim().length === 0) continue;
    if (isPresetActiveForChat(chatNorm, preset)) {
      activePresetCount += 1;
      layers.add(preset.layer);
    }
  }

  const chatCustomActive = chatNorm.enabled && chatNorm.content.trim().length > 0;
  if (chatCustomActive) {
    layers.add(chatNorm.layer);
  }

  const hasOneShot = Boolean(oneShotPrefix && oneShotPrefix.trim().length > 0);
  if (hasOneShot) {
    layers.add("user_prefix");
  }

  const activeCount =
    (globalMainActive ? 1 : 0) +
    activePresetCount +
    (chatCustomActive ? 1 : 0) +
    (hasOneShot ? 1 : 0);

  return {
    activeCount,
    activeLayers: PROMPT_INJECTION_LAYERS.filter((layer) => layers.has(layer)),
    inheritsGlobal: chatNorm.inherit_global,
    globalMainActive,
    activePresetCount,
    chatCustomActive,
    hasOneShot,
  };
}

export function estimatePromptMetrics(text: string): { chars: number; bytes: number; approxTokens: number } {
  const trimmed = text || "";
  const bytes = new TextEncoder().encode(trimmed).length;
  // Rough token estimate accounting for both Latin (~4 chars/token) and CJK (~1.5 chars/token)
  let cjk = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) > 0x2e80) cjk += 1;
  }
  const other = trimmed.length - cjk;
  const approxTokens = trimmed.length === 0 ? 0 : Math.max(1, Math.round(cjk * 0.75 + other / 4));
  return { chars: trimmed.length, bytes, approxTokens };
}
