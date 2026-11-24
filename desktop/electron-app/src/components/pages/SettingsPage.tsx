import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AccountsState,
  AddApiAccountInput,
  ChatDensity,
  CodexRawConfigFile,
  LocalProject,
  LocalePreference,
  ManagedAccount,
  ManagedAccountProvider,
  ModelConnections,
  NativeAccountInfo,
  NativeBackendStatus,
  NativeConfigLayerInfo,
  NativeExperimentalFeature,
  NativeMemoryStatus,
  NativePermissionProfile,
  NativeProject,
  NativeRateLimitSnapshot,
  NativeRateLimitWindow,
  NativeRateLimitsResponse,
  NativeServerDiagnostics,
  NativeUsageResponse,
  NativeWindowsSandboxReadiness,
  ThemePreference,
  UiScale,
  V1Capabilities,
  V1Health,
  V1LegacyImportResponse,
  V1Model,
  V1ModelCapabilities,
  V1ModelService,
  V1Project,
  V1ServiceDiscoverResponse,
  V1ServiceInput,
  V1SummarySettings,
  V1Wire,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import {
  apiRequest,
  desktopBridge,
  hasDesktopBridge,
  makeRequestId,
  nativeRpc,
} from "../../lib/ipc";
import { hasV1Feature, v1Api } from "../../lib/v1Client";
import { basename, cn, formatBytes, normalizePath } from "../../lib/format";
import {
  IconActivity,
  IconAlert,
  IconArrowDown,
  IconArrowUp,
  IconBell,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCommand,
  IconCopy,
  IconCpu,
  IconDatabase,
  IconDownload,
  IconEdit,
  IconExternalLink,
  IconEye,
  IconEyeOff,
  IconFileCode,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconGauge,
  IconGripVertical,
  IconImage,
  IconKey,
  IconLanguages,
  IconLayers,
  IconLogOut,
  IconMoon,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconSave,
  IconSearch,
  IconShield,
  IconSliders,
  IconSparkles,
  IconSun,
  IconTrash,
  IconUsers,
  IconX,
  IconZap,
} from "../Icons";
import "../../styles/modals.css";
import "../../styles/settings.css";

export interface SettingsPageProps {
  themePref: ThemePreference;
  onChangeTheme: (theme: ThemePreference) => void;
  uiScale?: UiScale;
  onChangeUiScale?: (scale: UiScale) => void;
  chatDensity?: ChatDensity;
  onChangeChatDensity?: (density: ChatDensity) => void;
  connections: ModelConnections | null;
  onConnectionsUpdated: () => void;
  projects: LocalProject[];
  onProjectsUpdated: (projects: LocalProject[]) => void;
  nativeStatus: NativeBackendStatus;
  onReconnectNative: () => void;
  onOpenModelsModal: (startAdding?: boolean, editModelId?: string | null) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
  v1Capabilities?: V1Capabilities | null;
  v1Models?: V1Model[];
  summarySettings?: V1SummarySettings | null;
  onV1Refresh?: () => Promise<void> | void;
}

type SettingsSectionId =
  | "account"
  | "models"
  | "general"
  | "permissions"
  | "projects"
  | "memory";

interface MergedProjectEntry {
  key: string;
  path: string;
  label: string;
  nativeId?: string;
  localId?: string;
  v1Id?: string;
  isNative: boolean;
  isLocal: boolean;
  isV1: boolean;
}

interface V1ServiceDraft {
  name: string;
  url: string;
  api_key: string;
  api_key_env: string;
  clear_secret: boolean;
}

const BLANK_V1_SERVICE_DRAFT: V1ServiceDraft = {
  name: "",
  url: "",
  api_key: "",
  api_key_env: "",
  clear_secret: false,
};

function isV1ConflictError(error: unknown): boolean {
  const msg = errorMessage(error).toLowerCase();
  return msg.includes("409") || msg.includes("conflict") || msg.includes("in use") || msg.includes("linked");
}

function isV1NotFoundError(error: unknown): boolean {
  const msg = errorMessage(error).toLowerCase();
  return msg.includes("404") || msg.includes("not found");
}

function v1ModelFeatureKeys(model: V1Model): string[] {
  return [
    "text",
    "streaming",
    "tools",
    "vision",
    ...(model.spec.efforts || []).map((lvl) => `effort:${lvl}`),
  ];
}

interface NativeConfigOriginMeta {
  name: NativeConfigLayerInfo["name"];
  version: string;
}

interface ConfigReadRpcResponse {
  config?: Record<string, unknown>;
  origins?: Record<string, NativeConfigOriginMeta>;
  layers?: NativeConfigLayerInfo[] | null;
}

interface ConfigRequirementsReadRpcResponse {
  requirements?: Record<string, unknown> | null;
}

function getConfigLayerPrecedence(name: NativeConfigLayerInfo["name"]): number {
  switch (name?.type) {
    case "packagedDefaults":
      return -10;
    case "mdm":
      return 0;
    case "system":
      return 10;
    case "enterpriseManaged":
      return 15;
    case "user":
      return name.profile ? 21 : 20;
    case "project":
      return 25;
    case "sessionFlags":
      return 30;
    case "legacyManagedConfigTomlFromFile":
      return 40;
    case "legacyManagedConfigTomlFromMdm":
      return 50;
    default:
      return 100;
  }
}

function getConfigLayerIdentity(name: NativeConfigLayerInfo["name"]): string {
  if (!name || typeof name !== "object") return "unknown";
  return [
    name.type || "",
    name.file || "",
    name.dotCodexFolder || "",
    name.domain || "",
    name.key || "",
    name.id || "",
    name.name || "",
    name.profile || "",
  ].join("|");
}

function getConfigLayerSourceLabel(name: NativeConfigLayerInfo["name"]): string {
  if (!name || typeof name !== "object") return "";
  if (name.file) return name.file;
  if (name.dotCodexFolder) return name.dotCodexFolder;
  if (name.domain || name.key) {
    return [name.domain, name.key].filter(Boolean).join(" / ");
  }
  if (name.name || name.id) {
    return [name.name, name.id && name.id !== name.name ? `(${name.id})` : ""]
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function getConfigLayerTone(
  type: string
): "active" | "done" | "warn" | "error" | "idle" {
  switch (type) {
    case "user":
      return "done";
    case "project":
    case "sessionFlags":
      return "active";
    case "mdm":
    case "system":
    case "enterpriseManaged":
    case "legacyManagedConfigTomlFromFile":
    case "legacyManagedConfigTomlFromMdm":
      return "warn";
    default:
      return "idle";
  }
}

function formatVersionShort(version: string | null | undefined): string {
  const trimmed = (version || "").trim();
  if (!trimmed) return "";
  return trimmed.length > 14 ? `${trimmed.slice(0, 12)}…` : trimmed;
}

function countObjectKeys(value: unknown): number {
  if (!value || typeof value !== "object" || Array.isArray(value)) return 0;
  return Object.keys(value as Record<string, unknown>).length;
}

function formatJsonPreview(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return String(value ?? "");
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown error");
}

function formatCompactCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "")}B`;
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.?0+$/, "")}K`;
  }
  return value.toLocaleString();
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${Number.isInteger(val) ? val : val.toFixed(1)}M`;
  }
  if (tokens >= 1024 && tokens % 1024 === 0) {
    return `${tokens / 1024}K`;
  }
  if (tokens >= 1000) {
    const val = tokens / 1000;
    return `${Number.isInteger(val) ? val : val.toFixed(1)}K`;
  }
  return String(tokens);
}

function formatPriceTag(value: number): string {
  if (!Number.isFinite(value)) return "";
  if (value === 0) return "0";
  if (value >= 10) return value.toFixed(2).replace(/\.?0+$/, "");
  if (value >= 0.01) return value.toFixed(3).replace(/\.?0+$/, "");
  return value.toFixed(4).replace(/\.?0+$/, "");
}

function formatDurationSeconds(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "—";
  const rounded = Math.max(0, Math.round(sec));
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const remSec = rounded % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

function formatWindowMinutes(mins: number | null | undefined): string {
  if (mins === null || mins === undefined || !Number.isFinite(mins) || mins <= 0) {
    return "";
  }
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function formatResetTimestamp(ts: number | null | undefined, locale: string): string {
  if (!ts || !Number.isFinite(ts)) return "";
  try {
    const ms = ts > 1_000_000_000_000 ? ts : ts * 1000;
    return new Date(ms).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function meterLevel(usedPercent: number): "normal" | "warn" | "high" {
  if (usedPercent >= 90) return "high";
  if (usedPercent >= 70) return "warn";
  return "normal";
}

function readStringConfig(
  cfg: Record<string, unknown> | null,
  key: string,
  fallback = ""
): string {
  if (!cfg) return fallback;
  const val = cfg[key];
  return typeof val === "string" ? val : fallback;
}

type ApiAccountProvider = Exclude<ManagedAccountProvider, "chatgpt">;

interface ApiProviderPreset {
  id: ApiAccountProvider;
  labelKey:
    | "settings.accountsProviderOpenai"
    | "settings.accountsProviderAnthropic"
    | "settings.accountsProviderGemini"
    | "settings.accountsProviderDeepseek"
    | "settings.accountsProviderAws"
    | "settings.accountsProviderXai"
    | "settings.accountsProviderKimi"
    | "settings.accountsProviderQwen"
    | "settings.accountsProviderOpenrouter"
    | "settings.accountsProviderOllama"
    | "settings.accountsProviderCustom";
  defaultUrl: string;
  defaultProtocol: "" | "responses" | "chat_completions";
  requiresKey: boolean;
}

const API_PROVIDER_PRESETS: ReadonlyArray<ApiProviderPreset> = [
  {
    id: "openai",
    labelKey: "settings.accountsProviderOpenai",
    defaultUrl: "https://api.openai.com/v1",
    defaultProtocol: "responses",
    requiresKey: true,
  },
  {
    id: "anthropic",
    labelKey: "settings.accountsProviderAnthropic",
    defaultUrl: "https://api.anthropic.com/v1",
    defaultProtocol: "chat_completions",
    requiresKey: true,
  },
  {
    id: "gemini",
    labelKey: "settings.accountsProviderGemini",
    defaultUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultProtocol: "chat_completions",
    requiresKey: true,
  },
  {
    id: "deepseek",
    labelKey: "settings.accountsProviderDeepseek",
    defaultUrl: "https://api.deepseek.com/v1",
    defaultProtocol: "chat_completions",
    requiresKey: true,
  },
  {
    id: "aws",
    labelKey: "settings.accountsProviderAws",
    defaultUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
    defaultProtocol: "chat_completions",
    requiresKey: true,
  },
  {
    id: "xai",
    labelKey: "settings.accountsProviderXai",
    defaultUrl: "https://api.x.ai/v1",
    defaultProtocol: "chat_completions",
    requiresKey: true,
  },
  {
    id: "kimi",
    labelKey: "settings.accountsProviderKimi",
    defaultUrl: "https://api.moonshot.ai/v1",
    defaultProtocol: "chat_completions",
    requiresKey: true,
  },
  {
    id: "qwen",
    labelKey: "settings.accountsProviderQwen",
    defaultUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    defaultProtocol: "chat_completions",
    requiresKey: true,
  },
  {
    id: "openrouter",
    labelKey: "settings.accountsProviderOpenrouter",
    defaultUrl: "https://openrouter.ai/api/v1",
    defaultProtocol: "chat_completions",
    requiresKey: true,
  },
  {
    id: "ollama",
    labelKey: "settings.accountsProviderOllama",
    defaultUrl: "http://127.0.0.1:11434/v1",
    defaultProtocol: "chat_completions",
    requiresKey: false,
  },
  {
    id: "custom",
    labelKey: "settings.accountsProviderCustom",
    defaultUrl: "",
    defaultProtocol: "",
    requiresKey: false,
  },
];

function getProviderLabelKey(provider: ManagedAccountProvider) {
  switch (provider) {
    case "chatgpt":
      return "settings.accountsProviderChatgpt" as const;
    case "openai":
      return "settings.accountsProviderOpenai" as const;
    case "anthropic":
      return "settings.accountsProviderAnthropic" as const;
    case "gemini":
      return "settings.accountsProviderGemini" as const;
    case "deepseek":
      return "settings.accountsProviderDeepseek" as const;
    case "aws":
      return "settings.accountsProviderAws" as const;
    case "xai":
      return "settings.accountsProviderXai" as const;
    case "kimi":
      return "settings.accountsProviderKimi" as const;
    case "qwen":
      return "settings.accountsProviderQwen" as const;
    case "openrouter":
      return "settings.accountsProviderOpenrouter" as const;
    case "ollama":
      return "settings.accountsProviderOllama" as const;
    case "custom":
    default:
      return "settings.accountsProviderCustom" as const;
  }
}

function getAccountStatusMeta(status: ManagedAccount["status"]) {
  switch (status) {
    case "active":
      return {
        tone: "done" as const,
        labelKey: "settings.accountsStatusActive" as const,
      };
    case "ready":
      return {
        tone: "idle" as const,
        labelKey: "settings.accountsStatusReady" as const,
      };
    case "limited":
      return {
        tone: "warn" as const,
        labelKey: "settings.accountsStatusLimited" as const,
      };
    case "needs_auth":
      return {
        tone: "error" as const,
        labelKey: "settings.accountsStatusNeedsAuth" as const,
      };
    case "disabled":
    default:
      return {
        tone: "idle" as const,
        labelKey: "settings.accountsStatusDisabled" as const,
      };
  }
}

function formatAccountHost(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.host}${cleanPath && cleanPath !== "/" ? cleanPath : ""}`;
  } catch {
    return rawUrl;
  }
}

const REASONING_EFFORT_OPTIONS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

function readInitialUiScale(): UiScale {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.scale;
    if (attr === "compact" || attr === "default" || attr === "comfortable") {
      return attr;
    }
  }
  try {
    const stored = localStorage.getItem("codey-ui-scale");
    if (stored === "compact" || stored === "default" || stored === "comfortable") {
      return stored;
    }
  } catch {
    // Ignore storage read errors
  }
  return "default";
}

function readInitialChatDensity(): ChatDensity {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.density;
    if (attr === "compact" || attr === "default" || attr === "relaxed") {
      return attr;
    }
  }
  try {
    const stored = localStorage.getItem("codey-chat-density");
    if (stored === "compact" || stored === "default" || stored === "relaxed") {
      return stored;
    }
  } catch {
    // Ignore storage read errors
  }
  return "default";
}

function handleRadioKeyDown<T extends string>(
  e: React.KeyboardEvent<HTMLButtonElement>,
  options: ReadonlyArray<{ value: T }>,
  currentIndex: number,
  onSelect: (value: T) => void
) {
  if (
    e.key !== "ArrowLeft" &&
    e.key !== "ArrowRight" &&
    e.key !== "Home" &&
    e.key !== "End"
  ) {
    return;
  }
  e.preventDefault();
  const count = options.length;
  let nextIdx = currentIndex;
  if (e.key === "ArrowRight") nextIdx = (currentIndex + 1) % count;
  else if (e.key === "ArrowLeft") nextIdx = (currentIndex - 1 + count) % count;
  else if (e.key === "Home") nextIdx = 0;
  else if (e.key === "End") nextIdx = count - 1;
  const target = options[nextIdx];
  if (target) {
    onSelect(target.value);
    const parent = e.currentTarget.parentElement;
    const buttons = parent?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    buttons?.[nextIdx]?.focus();
  }
}

export function SettingsPage({
  themePref,
  onChangeTheme,
  uiScale,
  onChangeUiScale,
  chatDensity,
  onChangeChatDensity,
  connections,
  onConnectionsUpdated,
  projects,
  onProjectsUpdated,
  nativeStatus,
  onReconnectNative,
  onOpenModelsModal,
  onNotify,
  v1Capabilities = null,
  v1Models,
  summarySettings = null,
  onV1Refresh,
}: SettingsPageProps) {
  const { t, locale, preference, setPreference } = useI18n();
  const bi = useCallback(
    (zh: string, en: string) => (locale === "zh-CN" ? zh : en),
    [locale]
  );

  const [section, setSection] = useState<SettingsSectionId>("account");

  // Account & Usage state
  const [accountInfo, setAccountInfo] = useState<NativeAccountInfo | null>(null);
  const [rateLimits, setRateLimits] = useState<NativeRateLimitsResponse | null>(null);
  const [usageData, setUsageData] = useState<NativeUsageResponse | null>(null);
  const [accountLoading, setAccountLoading] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);
  const [hoveredBucketIdx, setHoveredBucketIdx] = useState<number | null>(null);
  const [localLoginPending, setLocalLoginPending] = useState(false);

  // Multi-Account & Dispatch Priority Pool state
  const [accountsState, setAccountsState] = useState<AccountsState | null>(null);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [accountsBusy, setAccountsBusy] = useState(false);
  const [activatingAccountId, setActivatingAccountId] = useState<string | null>(null);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [addAccountTab, setAddAccountTab] = useState<"chatgpt" | "api">("chatgpt");
  const [chatgptAliasInput, setChatgptAliasInput] = useState("");
  const [apiProvider, setApiProvider] = useState<ApiAccountProvider>("openai");
  const [apiLabelInput, setApiLabelInput] = useState("");
  const [apiUrlInput, setApiUrlInput] = useState("https://api.openai.com/v1");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [apiProtocol, setApiProtocol] = useState<"" | "responses" | "chat_completions">(
    "responses"
  );
  const [apiModelInput, setApiModelInput] = useState("");
  const [apiContextInput, setApiContextInput] = useState("128000");
  const [apiVision, setApiVision] = useState(false);
  const [apiShowKey, setApiShowKey] = useState(false);
  const [apiAdvancedOpen, setApiAdvancedOpen] = useState(false);
  const [removingAccountId, setRemovingAccountId] = useState<string | null>(null);
  const [draggingAccountId, setDraggingAccountId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    id: string;
    pos: "before" | "after";
  } | null>(null);

  // Models embedded management state
  const [modelsBusy, setModelsBusy] = useState(false);
  const [summarySaved, setSummarySaved] = useState(false);
  const [preferenceDraft, setPreferenceDraft] = useState<(string | null)[] | null>(
    null
  );
  const [preferenceSaved, setPreferenceSaved] = useState(false);
  const [removingModelId, setRemovingModelId] = useState<string | null>(null);

  // General / Appearance & Desktop Preferences state
  const [localUiScale, setLocalUiScale] = useState<UiScale>(readInitialUiScale);
  const [localChatDensity, setLocalChatDensity] = useState<ChatDensity>(
    readInitialChatDensity
  );
  const [closeToTray, setCloseToTray] = useState(true);
  const [notificationsEnabled, setNotificationsEnabled] = useState(true);
  const [prefsBusy, setPrefsBusy] = useState(false);

  const activeUiScale: UiScale = uiScale ?? localUiScale;
  const activeChatDensity: ChatDensity = chatDensity ?? localChatDensity;

  // Permissions & Sandbox state
  const [nativeConfig, setNativeConfig] = useState<Record<string, unknown> | null>(
    null
  );
  const [configLayers, setConfigLayers] = useState<NativeConfigLayerInfo[]>([]);
  const [configOrigins, setConfigOrigins] = useState<
    Record<string, NativeConfigOriginMeta>
  >({});
  const [configRequirements, setConfigRequirements] = useState<
    Record<string, unknown> | null
  >(null);
  const [layersCardOpen, setLayersCardOpen] = useState(false);
  const [expandedLayers, setExpandedLayers] = useState<Record<string, boolean>>({});
  const [copiedLayerKey, setCopiedLayerKey] = useState<string | null>(null);
  const [rawConfigOpen, setRawConfigOpen] = useState(false);
  const [rawConfigPath, setRawConfigPath] = useState("");
  const [rawConfigExists, setRawConfigExists] = useState(false);
  const [rawConfigContent, setRawConfigContent] = useState("");
  const [rawConfigSavedContent, setRawConfigSavedContent] = useState("");
  const [rawConfigLoaded, setRawConfigLoaded] = useState(false);
  const [rawConfigLoading, setRawConfigLoading] = useState(false);
  const [rawConfigSaving, setRawConfigSaving] = useState(false);
  const [rawConfigError, setRawConfigError] = useState("");
  const [profiles, setProfiles] = useState<NativePermissionProfile[]>([]);
  const [sandboxReadiness, setSandboxReadiness] =
    useState<NativeWindowsSandboxReadiness | null>(null);
  const [sandboxSettingUp, setSandboxSettingUp] = useState(false);
  const [permissionsLoading, setPermissionsLoading] = useState(false);
  const [savingConfigKey, setSavingConfigKey] = useState<string | null>(null);

  // Projects state
  const [nativeProjects, setNativeProjects] = useState<NativeProject[]>([]);
  const [projectsBusy, setProjectsBusy] = useState(false);

  // Memory, Experimental Features & Diagnostics state
  const [memoryStatus, setMemoryStatus] = useState<NativeMemoryStatus | null>(null);
  const [confirmResetMemory, setConfirmResetMemory] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [features, setFeatures] = useState<NativeExperimentalFeature[]>([]);
  const [togglingFeature, setTogglingFeature] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<NativeServerDiagnostics | null>(
    null
  );
  const [memoryLoading, setMemoryLoading] = useState(false);

  // Rust v1 Backend State (Models, Shared Services, Capabilities, Summary, Projects & Legacy Import)
  const [localV1Caps, setLocalV1Caps] = useState<V1Capabilities | null>(v1Capabilities);
  const [v1Health, setV1Health] = useState<V1Health | null>(null);
  const [v1DiagLoading, setV1DiagLoading] = useState(false);
  const [v1ModelsList, setV1ModelsList] = useState<V1Model[]>(v1Models || []);
  const [v1Services, setV1Services] = useState<V1ModelService[]>([]);
  const [v1ServicesSupported, setV1ServicesSupported] = useState(
    !v1Capabilities || hasV1Feature(v1Capabilities, "model_services")
  );
  const [v1CapsSupported, setV1CapsSupported] = useState(
    !v1Capabilities || hasV1Feature(v1Capabilities, "model_capabilities")
  );
  const [v1Summary, setV1Summary] = useState<V1SummarySettings>(
    summarySettings || { model_id: null, automatic: true }
  );
  const [v1Projects, setV1Projects] = useState<V1Project[]>([]);
  const [v1BackendAvailable, setV1BackendAvailable] = useState(Boolean(v1Capabilities || v1Models));

  // V1 Shared Model Services UI state
  const [svcAdding, setSvcAdding] = useState(false);
  const [svcEditingId, setSvcEditingId] = useState<string | null>(null);
  const [svcEditingHasKey, setSvcEditingHasKey] = useState(false);
  const [svcDraft, setSvcDraft] = useState<V1ServiceDraft>(BLANK_V1_SERVICE_DRAFT);
  const [svcShowKey, setSvcShowKey] = useState(false);
  const [svcRemovingId, setSvcRemovingId] = useState<string | null>(null);
  const [svcDiscoveringId, setSvcDiscoveringId] = useState<string | null>(null);
  const [svcDiscovered, setSvcDiscovered] = useState<Record<string, V1ServiceDiscoverResponse>>({});
  const [svcExpandedDiscoverId, setSvcExpandedDiscoverId] = useState<string | null>(null);
  const [svcDiscoverFilter, setSvcDiscoverFilter] = useState("");
  const [svcDiscoverWire, setSvcDiscoverWire] = useState<V1Wire>("chat_completions");
  const [svcRegisteringKey, setSvcRegisteringKey] = useState<string | null>(null);

  // V1 Per-Model Probe & Capabilities UI state
  const [v1ProbingModelId, setV1ProbingModelId] = useState<string | null>(null);
  const [v1ProbePassedId, setV1ProbePassedId] = useState<string | null>(null);
  const [v1OpenCapsId, setV1OpenCapsId] = useState<string | null>(null);
  const [v1CapsByModel, setV1CapsByModel] = useState<Record<string, V1ModelCapabilities>>({});
  const [v1LoadingCapsId, setV1LoadingCapsId] = useState<string | null>(null);
  const [v1ProbingCapsId, setV1ProbingCapsId] = useState<string | null>(null);
  const [v1SavingOverrideKey, setV1SavingOverrideKey] = useState<string | null>(null);

  // V1 Legacy CodeY Config Import state
  const [legacyIncludeCreds, setLegacyIncludeCreds] = useState(false);
  const [legacyBusy, setLegacyBusy] = useState(false);
  const [legacyError, setLegacyError] = useState("");
  const [legacyPreview, setLegacyPreview] = useState<{
    file: string;
    kind: "projects" | "models";
    includeCredentials: boolean;
    committed: boolean;
    response: V1LegacyImportResponse;
  } | null>(null);

  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;
  const connectionsUpdatedRef = useRef(onConnectionsUpdated);
  connectionsUpdatedRef.current = onConnectionsUpdated;
  const onV1RefreshRef = useRef(onV1Refresh);
  onV1RefreshRef.current = onV1Refresh;
  const confirmResetTimerRef = useRef<number | null>(null);
  const copiedLayerTimerRef = useRef<number | null>(null);
  const rawConfigDirty =
    rawConfigLoaded && rawConfigContent !== rawConfigSavedContent;
  const rawConfigDirtyRef = useRef(rawConfigDirty);
  rawConfigDirtyRef.current = rawConfigDirty;
  const rawConfigLoadedRef = useRef(rawConfigLoaded);
  rawConfigLoadedRef.current = rawConfigLoaded;

  const nativeReady = nativeStatus.state === "ready";
  const isLoginPending = Boolean(
    !connections?.chatgpt && (connections?.loginPending || localLoginPending)
  );

  useEffect(() => {
    if (connections?.chatgpt) {
      setLocalLoginPending(false);
    }
  }, [connections?.chatgpt]);

  // Poll connections while ChatGPT OAuth flow is pending
  useEffect(() => {
    if (!isLoginPending) return;
    let active = true;
    const id = window.setInterval(() => {
      if (active) {
        connectionsUpdatedRef.current();
      }
    }, 1500);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [isLoginPending]);

  // Load Desktop Preferences (tray & notifications) once on mount
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    let cancelled = false;
    const loadDesktopPrefs = async () => {
      if (window.codey?.getDesktopPreferences) {
        try {
          const prefs = await desktopBridge.getDesktopPreferences();
          if (!cancelled && prefs) {
            setCloseToTray(prefs.closeToTray !== false);
            setNotificationsEnabled(prefs.notificationsEnabled !== false);
            return;
          }
        } catch {
          // Fall back to legacy getTraySettings()
        }
      }
      try {
        const res = await desktopBridge.getTraySettings();
        if (!cancelled) {
          setCloseToTray(res?.closeToTray !== false);
        }
      } catch {
        // Ignore unavailable preferences
      }
    };
    void loadDesktopPrefs();
    return () => {
      cancelled = true;
    };
  }, []);

  // Subscribe to multi-account pool state pushes from Electron main process
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    const unsubscribe = desktopBridge.onAccountsUpdated((next) => {
      setAccountsState(next);
    });
    return () => {
      unsubscribe();
    };
  }, []);

  // Load managed accounts pool & sync live metadata without forcing failover
  const loadAccountsPool = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    setAccountsLoading(true);
    try {
      const [listedRes, syncedRes] = await Promise.allSettled([
        desktopBridge.listAccounts(),
        desktopBridge.syncAccounts({ checkFailover: false }),
      ]);
      if (syncedRes.status === "fulfilled" && syncedRes.value) {
        setAccountsState(syncedRes.value);
      } else if (listedRes.status === "fulfilled" && listedRes.value) {
        setAccountsState(listedRes.value);
      }
    } finally {
      setAccountsLoading(false);
    }
  }, []);

  // Load Account section data
  const loadAccountSection = useCallback(async () => {
    if (!nativeReady || !hasDesktopBridge()) return;
    setAccountLoading(true);
    try {
      const [acctRes, limitsRes, usageRes] = await Promise.allSettled([
        nativeRpc<NativeAccountInfo>("account/read", {}),
        nativeRpc<NativeRateLimitsResponse>("account/rateLimits/read"),
        nativeRpc<NativeUsageResponse>("account/usage/read"),
      ]);
      if (acctRes.status === "fulfilled") setAccountInfo(acctRes.value);
      if (limitsRes.status === "fulfilled") setRateLimits(limitsRes.value);
      if (usageRes.status === "fulfilled") setUsageData(usageRes.value);
    } finally {
      setAccountLoading(false);
    }
  }, [nativeReady]);

  // Load raw ~/.codex/config.toml file safely via Electron desktop bridge
  const loadRawConfig = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    setRawConfigLoading(true);
    setRawConfigError("");
    try {
      const file: CodexRawConfigFile = await desktopBridge.readCodexConfig();
      const resolvedPath = file?.path || "~/.codex/config.toml";
      const content = typeof file?.content === "string" ? file.content : "";
      setRawConfigPath(resolvedPath);
      setRawConfigExists(Boolean(file?.exists));
      setRawConfigContent(content);
      setRawConfigSavedContent(content);
      setRawConfigLoaded(true);
    } catch (err) {
      const msg = errorMessage(err);
      setRawConfigError(msg);
      notifyRef.current?.(msg, "error");
    } finally {
      setRawConfigLoading(false);
    }
  }, []);

  // Load Permissions & Sandbox section data
  const loadPermissionsSection = useCallback(async () => {
    if (!nativeReady || !hasDesktopBridge()) return;
    setPermissionsLoading(true);
    try {
      const [cfgRes, reqRes, profRes, sbRes] = await Promise.allSettled([
        nativeRpc<ConfigReadRpcResponse>("config/read", {
          includeLayers: true,
        }),
        nativeRpc<ConfigRequirementsReadRpcResponse>("configRequirements/read"),
        nativeRpc<{ data?: NativePermissionProfile[] }>(
          "permissionProfile/list",
          {}
        ),
        nativeRpc<NativeWindowsSandboxReadiness>("windowsSandbox/readiness"),
      ]);
      if (cfgRes.status === "fulfilled") {
        setNativeConfig(cfgRes.value?.config || {});
        setConfigLayers(
          Array.isArray(cfgRes.value?.layers) ? cfgRes.value.layers : []
        );
        setConfigOrigins(
          cfgRes.value?.origins && typeof cfgRes.value.origins === "object"
            ? cfgRes.value.origins
            : {}
        );
      }
      if (reqRes.status === "fulfilled") {
        const reqVal = reqRes.value?.requirements;
        setConfigRequirements(
          reqVal && typeof reqVal === "object" ? reqVal : null
        );
      }
      if (profRes.status === "fulfilled") {
        setProfiles(Array.isArray(profRes.value?.data) ? profRes.value.data : []);
      }
      if (sbRes.status === "fulfilled") {
        setSandboxReadiness(sbRes.value);
      }
    } finally {
      setPermissionsLoading(false);
    }
  }, [nativeReady]);

  // Load Projects native list
  const loadNativeProjects = useCallback(async () => {
    if (!nativeReady || !hasDesktopBridge()) {
      setNativeProjects([]);
      return;
    }
    try {
      const res = await nativeRpc<{ data?: NativeProject[] }>(
        "project/list",
        {}
      );
      setNativeProjects(Array.isArray(res?.data) ? res.data : []);
    } catch {
      // Keep local projects functional if native project/list fails
    }
  }, [nativeReady]);

  // Load Memory, Experimental Features & Diagnostics
  const loadMemorySection = useCallback(async () => {
    if (!nativeReady || !hasDesktopBridge()) return;
    setMemoryLoading(true);
    try {
      const [memRes, featRes, diagRes] = await Promise.allSettled([
        nativeRpc<NativeMemoryStatus>("memory/status", {}),
        nativeRpc<{ data?: NativeExperimentalFeature[] }>(
          "experimentalFeature/list",
          { limit: 100 }
        ),
        nativeRpc<NativeServerDiagnostics>("server/diagnostics", {}),
      ]);
      if (memRes.status === "fulfilled") setMemoryStatus(memRes.value);
      if (featRes.status === "fulfilled") {
        setFeatures(Array.isArray(featRes.value?.data) ? featRes.value.data : []);
      }
      if (diagRes.status === "fulfilled") setDiagnostics(diagRes.value);
    } finally {
      setMemoryLoading(false);
    }
  }, [nativeReady]);

  // Keep local Rust v1 state synced with incoming props
  useEffect(() => {
    if (v1Capabilities) {
      setLocalV1Caps(v1Capabilities);
      setV1BackendAvailable(true);
      setV1ServicesSupported(hasV1Feature(v1Capabilities, "model_services"));
      setV1CapsSupported(hasV1Feature(v1Capabilities, "model_capabilities"));
    }
  }, [v1Capabilities]);

  useEffect(() => {
    if (v1Models) {
      setV1ModelsList(v1Models);
      setV1BackendAvailable(true);
    }
  }, [v1Models]);

  useEffect(() => {
    if (summarySettings) {
      setV1Summary(summarySettings);
    }
  }, [summarySettings]);

  const effectiveV1Caps = v1Capabilities ?? localV1Caps;
  const hasV1Bridge =
    hasDesktopBridge() && typeof window.codey?.v1Request === "function";

  const loadV1Diagnostics = useCallback(async () => {
    if (!hasV1Bridge) return;
    setV1DiagLoading(true);
    try {
      const [capsRes, healthRes] = await Promise.allSettled([
        v1Api.capabilities(),
        v1Api.health(),
      ]);
      if (capsRes.status === "fulfilled" && capsRes.value) {
        setLocalV1Caps(capsRes.value);
        setV1BackendAvailable(true);
        if (Array.isArray(capsRes.value.features) && capsRes.value.features.length > 0) {
          setV1ServicesSupported(hasV1Feature(capsRes.value, "model_services"));
          setV1CapsSupported(hasV1Feature(capsRes.value, "model_capabilities"));
        }
      }
      if (healthRes.status === "fulfilled" && healthRes.value) {
        setV1Health(healthRes.value);
        setV1BackendAvailable(true);
      }
    } finally {
      setV1DiagLoading(false);
    }
  }, [hasV1Bridge]);

  const loadV1ModelsSection = useCallback(async () => {
    if (!hasV1Bridge) return;
    const shouldFetchServices =
      !effectiveV1Caps ||
      effectiveV1Caps.features.length === 0 ||
      hasV1Feature(effectiveV1Caps, "model_services");
    const [modelsRes, servicesRes, summaryRes] = await Promise.allSettled([
      v1Api.listModels(),
      shouldFetchServices ? v1Api.listModelServices() : Promise.resolve(null),
      v1Api.getSummarySettings(),
    ]);
    if (modelsRes.status === "fulfilled" && Array.isArray(modelsRes.value?.models)) {
      setV1ModelsList(modelsRes.value.models);
      setV1BackendAvailable(true);
    }
    if (servicesRes.status === "fulfilled" && servicesRes.value) {
      setV1Services(
        Array.isArray(servicesRes.value.services) ? servicesRes.value.services : []
      );
      setV1ServicesSupported(true);
    } else if (
      servicesRes.status === "rejected" &&
      isV1NotFoundError(servicesRes.reason)
    ) {
      setV1ServicesSupported(false);
    }
    if (summaryRes.status === "fulfilled" && summaryRes.value) {
      setV1Summary(summaryRes.value);
    }
  }, [hasV1Bridge, effectiveV1Caps]);

  const loadV1Projects = useCallback(async () => {
    if (!hasV1Bridge) return;
    try {
      const res = await v1Api.listProjects();
      if (Array.isArray(res?.projects)) {
        setV1Projects(res.projects);
        setV1BackendAvailable(true);
      }
    } catch {
      // Keep local/native projects functional if v1 projects unavailable
    }
  }, [hasV1Bridge]);

  // Fetch Rust v1 data lazily on section switch & initial mount
  useEffect(() => {
    if (!hasV1Bridge) return;
    if (!effectiveV1Caps) {
      void loadV1Diagnostics();
    }
    if (section === "models") {
      void loadV1ModelsSection();
    } else if (section === "projects") {
      void loadV1Projects();
    } else if (section === "memory") {
      void loadV1Diagnostics();
    }
  }, [
    section,
    hasV1Bridge,
    effectiveV1Caps,
    loadV1ModelsSection,
    loadV1Projects,
    loadV1Diagnostics,
  ]);

  // Subscribe to Rust v1 SSE events for live settings sync
  useEffect(() => {
    if (!hasV1Bridge) return;
    const unsubscribe = desktopBridge.onV1Event((evt) => {
      if (
        evt.kind === "model.saved" ||
        evt.kind === "model.removed" ||
        evt.kind === "model.service_changed" ||
        evt.kind === "summary.settings"
      ) {
        void loadV1ModelsSection();
      } else if (evt.kind === "model.capabilities_changed") {
        const modelId = typeof evt.data?.id === "string" ? evt.data.id : null;
        if (modelId && v1OpenCapsId === modelId) {
          void v1Api
            .getModelCapabilities(modelId)
            .then((caps) => {
              setV1CapsByModel((prev) => ({ ...prev, [modelId]: caps }));
            })
            .catch(() => {});
        }
      } else if (evt.kind === "project.saved") {
        void loadV1Projects();
      } else if (evt.kind === "legacy.imported") {
        void loadV1Projects();
        void loadV1ModelsSection();
      }
    });
    return () => unsubscribe();
  }, [hasV1Bridge, v1OpenCapsId, loadV1ModelsSection, loadV1Projects]);

  // Load multi-account pool whenever Account section is opened or connections change
  useEffect(() => {
    if (section === "account") {
      void loadAccountsPool();
    }
  }, [
    section,
    nativeReady,
    connections?.chatgpt,
    connections?.models.length,
    loadAccountsPool,
  ]);

  // Poll accounts list gently while a new ChatGPT OAuth add is pending
  useEffect(() => {
    if (!accountsState?.pendingChatgptAdd || !hasDesktopBridge()) return;
    let active = true;
    const id = window.setInterval(() => {
      if (!active) return;
      void desktopBridge
        .listAccounts()
        .then((next) => {
          if (active && next) setAccountsState(next);
        })
        .catch(() => {});
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [accountsState?.pendingChatgptAdd]);

  // Refresh connections & close add panel automatically when pending ChatGPT add finishes
  const prevPendingChatgptAddRef = useRef(false);
  const prevAccountCountRef = useRef(0);
  useEffect(() => {
    const pending = Boolean(accountsState?.pendingChatgptAdd);
    const count = accountsState?.accounts.length ?? 0;
    if (prevPendingChatgptAddRef.current && !pending) {
      connectionsUpdatedRef.current();
      void loadAccountSection();
      if (count > prevAccountCountRef.current) {
        setAddAccountOpen(false);
      }
    }
    prevPendingChatgptAddRef.current = pending;
    prevAccountCountRef.current = count;
  }, [
    accountsState?.pendingChatgptAdd,
    accountsState?.accounts.length,
    loadAccountSection,
  ]);

  // Trigger section fetches on navigation or native readiness change
  useEffect(() => {
    if (!nativeReady) return;
    if (section === "account") {
      void loadAccountSection();
    } else if (section === "permissions") {
      void loadPermissionsSection();
    } else if (section === "projects") {
      void loadNativeProjects();
    } else if (section === "memory") {
      void loadMemorySection();
    }
  }, [
    section,
    nativeReady,
    connections?.chatgpt,
    loadAccountSection,
    loadPermissionsSection,
    loadNativeProjects,
    loadMemorySection,
  ]);

  // Listen for Windows Sandbox setupCompleted native notification
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    const unsubscribe = desktopBridge.onNativeEvent((event) => {
      if (
        event.kind === "notification" &&
        event.method === "windowsSandbox/setupCompleted"
      ) {
        setSandboxSettingUp(false);
        const success = Boolean(event.params?.success);
        const errText =
          typeof event.params?.error === "string" ? event.params.error : null;
        if (success) {
          notifyRef.current?.(t("settings.winSandboxReady"), "success");
        } else {
          notifyRef.current?.(
            errText || t("status.failed"),
            "error"
          );
        }
        void nativeRpc<NativeWindowsSandboxReadiness>(
          "windowsSandbox/readiness"
        )
          .then((res) => setSandboxReadiness(res))
          .catch(() => {});
      }
    });
    return () => {
      unsubscribe();
    };
  }, [t]);

  // Lazy-load raw ~/.codex/config.toml when user expands the raw editor card
  useEffect(() => {
    if (
      section === "permissions" &&
      rawConfigOpen &&
      !rawConfigLoaded &&
      !rawConfigLoading &&
      hasDesktopBridge()
    ) {
      void loadRawConfig();
    }
  }, [section, rawConfigOpen, rawConfigLoaded, rawConfigLoading, loadRawConfig]);

  useEffect(() => {
    return () => {
      if (confirmResetTimerRef.current !== null) {
        window.clearTimeout(confirmResetTimerRef.current);
      }
      if (copiedLayerTimerRef.current !== null) {
        window.clearTimeout(copiedLayerTimerRef.current);
      }
    };
  }, []);

  /* ------------------------------------------------------------------------ */
  /* Account Actions                                                          */
  /* ------------------------------------------------------------------------ */

  const handleChatGptAction = useCallback(
    async (action: "start" | "cancel") => {
      setAccountBusy(true);
      setModelsBusy(true);
      try {
        await apiRequest("/api/model-connections/chatgpt", { action });
        setLocalLoginPending(action === "start");
        connectionsUpdatedRef.current();
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
        if (action === "start") {
          setLocalLoginPending(false);
        }
      } finally {
        setAccountBusy(false);
        setModelsBusy(false);
      }
    },
    []
  );

  const handleSignOut = useCallback(async () => {
    if (!nativeReady) return;
    setAccountBusy(true);
    try {
      await nativeRpc("account/logout");
      setAccountInfo((prev) => (prev ? { ...prev, account: null } : null));
      setRateLimits(null);
      notifyRef.current?.(t("settings.accountSignedOut"), "success");
      connectionsUpdatedRef.current();
      void Promise.all([loadAccountSection(), loadAccountsPool()]);
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setAccountBusy(false);
    }
  }, [nativeReady, loadAccountSection, loadAccountsPool, t]);

  /* ------------------------------------------------------------------------ */
  /* Multi-Account Pool Actions                                               */
  /* ------------------------------------------------------------------------ */

  const resetAddApiAccountFields = useCallback(() => {
    setApiProvider("openai");
    setApiLabelInput("");
    setApiUrlInput("https://api.openai.com/v1");
    setApiKeyInput("");
    setApiProtocol("responses");
    setApiModelInput("");
    setApiContextInput("128000");
    setApiVision(false);
    setApiShowKey(false);
    setApiAdvancedOpen(false);
  }, []);

  const handleToggleAutoManage = useCallback(async () => {
    if (accountsBusy || !hasDesktopBridge()) return;
    const next = !(accountsState?.autoManage ?? true);
    setAccountsBusy(true);
    setAccountsState((prev) => (prev ? { ...prev, autoManage: next } : prev));
    try {
      const updated = await desktopBridge.setAccountsAutoManage({
        autoManage: next,
      });
      setAccountsState(updated);
    } catch (err) {
      setAccountsState((prev) => (prev ? { ...prev, autoManage: !next } : prev));
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setAccountsBusy(false);
    }
  }, [accountsBusy, accountsState?.autoManage]);

  const handleStartAddChatgptAccount = useCallback(async () => {
    if (accountsBusy || !hasDesktopBridge()) return;
    setAccountsBusy(true);
    try {
      const alias = chatgptAliasInput.trim() || undefined;
      const res = await desktopBridge.addChatgptAccount(alias);
      if (res?.state) {
        setAccountsState(res.state);
      }
      setChatgptAliasInput("");
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setAccountsBusy(false);
    }
  }, [accountsBusy, chatgptAliasInput]);

  const handleCancelAddChatgptAccount = useCallback(async () => {
    if (accountsBusy || !hasDesktopBridge()) return;
    setAccountsBusy(true);
    try {
      const res = await desktopBridge.cancelChatgptAccountAdd();
      if (res?.state) {
        setAccountsState(res.state);
      }
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setAccountsBusy(false);
    }
  }, [accountsBusy]);

  const handleSelectApiProvider = useCallback((nextProvider: ApiAccountProvider) => {
    setApiProvider(nextProvider);
    const preset = API_PROVIDER_PRESETS.find((item) => item.id === nextProvider);
    if (preset) {
      setApiUrlInput(preset.defaultUrl);
      setApiProtocol(preset.defaultProtocol);
    }
  }, []);

  const handleSubmitAddApiAccount = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (accountsBusy || !hasDesktopBridge()) return;
      const trimmedUrl = apiUrlInput.trim();
      if (!trimmedUrl) return;
      setAccountsBusy(true);
      try {
        const parsedCtx = Number(apiContextInput);
        const input: AddApiAccountInput = {
          provider: apiProvider,
          label: apiLabelInput.trim() || undefined,
          url: trimmedUrl,
          api_key: apiKeyInput.trim() || undefined,
          protocol: apiProtocol,
          model: apiModelInput.trim() || undefined,
          context_window:
            Number.isFinite(parsedCtx) && parsedCtx >= 1024 ? parsedCtx : undefined,
          vision: apiVision,
        };
        const res = await desktopBridge.addApiAccount(input);
        if (res?.state) {
          setAccountsState(res.state);
        }
        const displayName =
          res?.account?.label ||
          apiLabelInput.trim() ||
          t(getProviderLabelKey(apiProvider));
        connectionsUpdatedRef.current();
        setAddAccountOpen(false);
        resetAddApiAccountFields();
        notifyRef.current?.(
          t("settings.accountsApiAddedToast", { name: displayName }),
          "success"
        );
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setAccountsBusy(false);
      }
    },
    [
      accountsBusy,
      apiProvider,
      apiLabelInput,
      apiUrlInput,
      apiKeyInput,
      apiProtocol,
      apiModelInput,
      apiContextInput,
      apiVision,
      resetAddApiAccountFields,
      t,
    ]
  );

  const commitAccountOrder = useCallback(
    async (orderedIds: string[]) => {
      if (!accountsState || accountsBusy || !hasDesktopBridge()) return;
      const previous = accountsState.accounts;
      const byId = new Map(previous.map((item) => [item.id, item]));
      const reordered = orderedIds
        .map((id) => byId.get(id))
        .filter((item): item is ManagedAccount => Boolean(item));
      if (reordered.length !== previous.length) return;
      if (reordered.every((item, idx) => item.id === previous[idx]?.id)) return;

      setAccountsState((prev) =>
        prev ? { ...prev, accounts: reordered } : prev
      );
      setAccountsBusy(true);
      try {
        const updated = await desktopBridge.reorderAccounts(orderedIds);
        setAccountsState(updated);
        connectionsUpdatedRef.current();
        notifyRef.current?.(t("settings.accountsOrderSaved"), "success");
      } catch (err) {
        setAccountsState((prev) =>
          prev ? { ...prev, accounts: previous } : prev
        );
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setAccountsBusy(false);
      }
    },
    [accountsState, accountsBusy, t]
  );

  const handleMoveAccount = useCallback(
    (accountId: string, delta: -1 | 1) => {
      if (!accountsState || accountsBusy) return;
      const list = accountsState.accounts;
      const idx = list.findIndex((item) => item.id === accountId);
      const nextIdx = idx + delta;
      if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return;
      const orderedIds = list.map((item) => item.id);
      const [moved] = orderedIds.splice(idx, 1);
      orderedIds.splice(nextIdx, 0, moved);
      void commitAccountOrder(orderedIds);
    },
    [accountsState, accountsBusy, commitAccountOrder]
  );

  const handleAccountDragStart = useCallback(
    (event: React.DragEvent<HTMLDivElement>, accountId: string) => {
      if (accountsBusy) {
        event.preventDefault();
        return;
      }
      setDraggingAccountId(accountId);
      setDropTarget(null);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", accountId);
    },
    [accountsBusy]
  );

  const handleAccountDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>, targetId: string) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (!draggingAccountId || draggingAccountId === targetId) {
        setDropTarget((prev) => (prev ? null : prev));
        return;
      }
      const rect = event.currentTarget.getBoundingClientRect();
      const pos: "before" | "after" =
        event.clientY < rect.top + rect.height / 2 ? "before" : "after";
      setDropTarget((prev) =>
        prev && prev.id === targetId && prev.pos === pos
          ? prev
          : { id: targetId, pos }
      );
    },
    [draggingAccountId]
  );

  const handleAccountDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>, targetId: string) => {
      event.preventDefault();
      const sourceId =
        draggingAccountId || event.dataTransfer.getData("text/plain");
      const rect = event.currentTarget.getBoundingClientRect();
      const pos: "before" | "after" =
        dropTarget?.id === targetId
          ? dropTarget.pos
          : event.clientY < rect.top + rect.height / 2
            ? "before"
            : "after";
      setDraggingAccountId(null);
      setDropTarget(null);
      if (!sourceId || sourceId === targetId || !accountsState) return;
      const remaining = accountsState.accounts
        .map((item) => item.id)
        .filter((id) => id !== sourceId);
      const targetIndex = remaining.indexOf(targetId);
      if (targetIndex < 0) return;
      const insertIndex = pos === "after" ? targetIndex + 1 : targetIndex;
      remaining.splice(insertIndex, 0, sourceId);
      void commitAccountOrder(remaining);
    },
    [draggingAccountId, dropTarget, accountsState, commitAccountOrder]
  );

  const handleAccountDragEnd = useCallback(() => {
    setDraggingAccountId(null);
    setDropTarget(null);
  }, []);

  const handleActivateAccount = useCallback(
    async (account: ManagedAccount) => {
      if (accountsBusy || !hasDesktopBridge()) return;
      setAccountsBusy(true);
      setActivatingAccountId(account.id);
      try {
        const updated = await desktopBridge.activateAccount(account.id);
        setAccountsState(updated);
        connectionsUpdatedRef.current();
        void loadAccountSection();
        notifyRef.current?.(
          t("settings.accountsSwitchedToast", { name: account.label }),
          "success"
        );
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setAccountsBusy(false);
        setActivatingAccountId(null);
      }
    },
    [accountsBusy, loadAccountSection, t]
  );

  const handleToggleAccountEnabled = useCallback(
    async (account: ManagedAccount) => {
      if (accountsBusy || !hasDesktopBridge()) return;
      setAccountsBusy(true);
      try {
        const updated = await desktopBridge.updateAccount(account.id, {
          enabled: !account.enabled,
        });
        setAccountsState(updated);
        connectionsUpdatedRef.current();
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setAccountsBusy(false);
      }
    },
    [accountsBusy]
  );

  const handleRemoveAccount = useCallback(
    async (account: ManagedAccount) => {
      if (accountsBusy || !hasDesktopBridge()) return;
      setAccountsBusy(true);
      try {
        const updated = await desktopBridge.removeAccount(account.id, false);
        setAccountsState(updated);
        setRemovingAccountId(null);
        connectionsUpdatedRef.current();
        void loadAccountSection();
        notifyRef.current?.(
          t("settings.accountsRemovedToast", { name: account.label }),
          "success"
        );
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setAccountsBusy(false);
      }
    },
    [accountsBusy, loadAccountSection, t]
  );

  /* ------------------------------------------------------------------------ */
  /* Models Embedded Actions                                                  */
  /* ------------------------------------------------------------------------ */

  const customModels = connections?.models || [];
  const savedPreferences = useMemo<(string | null)[]>(
    () =>
      Array.from(
        { length: 5 },
        (_, idx) => connections?.modelPreferences?.[idx] ?? null
      ),
    [connections?.modelPreferences]
  );
  const preferenceSlots = preferenceDraft ?? savedPreferences;

  const preferenceModels = useMemo(() => {
    const available = connections?.preferenceModels || [];
    return available.filter(
      (entry) =>
        entry.source !== "api" || customModels.some((m) => m.id === entry.id)
    );
  }, [connections?.preferenceModels, customModels]);

  const preferencesChanged = useMemo(
    () => preferenceSlots.some((id, idx) => id !== savedPreferences[idx]),
    [preferenceSlots, savedPreferences]
  );

  const summaryModel = connections?.promptSummaryModel || "";

  const handleSummaryModelChange = useCallback(
    async (value: string) => {
      setModelsBusy(true);
      setSummarySaved(false);
      try {
        await apiRequest("/api/prompt-summary-settings", {
          model_id: value || null,
        });
        connectionsUpdatedRef.current();
        setSummarySaved(true);
        notifyRef.current?.(t("models.savedBadge"), "success");
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setModelsBusy(false);
      }
    },
    [t]
  );

  const updatePreferenceSlot = useCallback(
    (slotIndex: number, value: string | null) => {
      setPreferenceSaved(false);
      setPreferenceDraft((prev) =>
        (prev ?? savedPreferences).map((id, idx) =>
          idx === slotIndex ? value : id
        )
      );
    },
    [savedPreferences]
  );

  const handleSavePreferences = useCallback(async () => {
    setModelsBusy(true);
    try {
      await apiRequest("/api/model-preferences", {
        preferences: preferenceSlots,
      });
      connectionsUpdatedRef.current();
      setPreferenceDraft(null);
      setPreferenceSaved(true);
      notifyRef.current?.(t("models.savedBadge"), "success");
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setModelsBusy(false);
    }
  }, [preferenceSlots, t]);

  const handleRemoveCustomModel = useCallback(
    async (modelId: string) => {
      setModelsBusy(true);
      try {
        if (hasV1Bridge && v1ModelsList.some((m) => m.id === modelId)) {
          await v1Api.deleteModel(modelId);
          setRemovingModelId(null);
          if (v1OpenCapsId === modelId) setV1OpenCapsId(null);
          await loadV1ModelsSection();
          await onV1RefreshRef.current?.();
          connectionsUpdatedRef.current();
          notifyRef.current?.(t("models.savedBadge"), "success");
          return;
        }
        await apiRequest("/api/custom-models/remove", { id: modelId });
        await apiRequest("/api/model-connections", { apply: true }).catch(() => {});
        setRemovingModelId(null);
        connectionsUpdatedRef.current();
        notifyRef.current?.(t("models.savedBadge"), "success");
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setModelsBusy(false);
      }
    },
    [hasV1Bridge, v1ModelsList, v1OpenCapsId, loadV1ModelsSection, t]
  );

  /* ------------------------------------------------------------------------ */
  /* Rust v1 Models, Services, Summary & Capabilities Actions                 */
  /* ------------------------------------------------------------------------ */

  const v1ServicesById = useMemo(
    () => new Map(v1Services.map((s) => [s.id, s])),
    [v1Services]
  );

  const v1LinkedCountByService = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of v1ModelsList) {
      if (m.service_id) {
        counts.set(m.service_id, (counts.get(m.service_id) || 0) + 1);
      }
    }
    return counts;
  }, [v1ModelsList]);

  const handleUpdateV1Summary = useCallback(
    async (next: V1SummarySettings) => {
      setModelsBusy(true);
      setSummarySaved(false);
      const prev = v1Summary;
      setV1Summary(next);
      try {
        const saved = await v1Api.setSummarySettings(next);
        setV1Summary(saved);
        setSummarySaved(true);
        await onV1RefreshRef.current?.();
        connectionsUpdatedRef.current();
        notifyRef.current?.(t("models.savedBadge"), "success");
      } catch (err) {
        setV1Summary(prev);
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setModelsBusy(false);
      }
    },
    [v1Summary, t]
  );

  const handleProbeV1Model = useCallback(
    async (modelId: string) => {
      setV1ProbingModelId(modelId);
      try {
        await v1Api.probeModel(modelId);
        setV1ProbePassedId(modelId);
        notifyRef.current?.(t("v1.probeModelOk"), "success");
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setV1ProbingModelId(null);
      }
    },
    [t]
  );

  const handleToggleV1CapsDrawer = useCallback(
    async (modelId: string) => {
      if (v1OpenCapsId === modelId) {
        setV1OpenCapsId(null);
        return;
      }
      setV1OpenCapsId(modelId);
      setV1LoadingCapsId(modelId);
      try {
        const caps = await v1Api.getModelCapabilities(modelId);
        setV1CapsByModel((prev) => ({ ...prev, [modelId]: caps }));
      } catch (err) {
        if (isV1NotFoundError(err)) {
          setV1CapsSupported(false);
          setV1OpenCapsId(null);
        } else {
          notifyRef.current?.(errorMessage(err), "error");
        }
      } finally {
        setV1LoadingCapsId((cur) => (cur === modelId ? null : cur));
      }
    },
    [v1OpenCapsId]
  );

  const handleProbeV1Caps = useCallback(
    async (modelId: string) => {
      setV1ProbingCapsId(modelId);
      try {
        const updated = await v1Api.probeModelCapabilities(modelId);
        setV1CapsByModel((prev) => ({ ...prev, [modelId]: updated }));
        notifyRef.current?.(t("v1.probeModelOk"), "success");
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setV1ProbingCapsId((cur) => (cur === modelId ? null : cur));
      }
    },
    [t]
  );

  const handleSetV1CapOverride = useCallback(
    async (modelId: string, feature: string, value: boolean | null) => {
      const current = v1CapsByModel[modelId] || { checks: {}, overrides: {} };
      const nextOverrides: Record<string, boolean> = { ...current.overrides };
      if (value === null) {
        delete nextOverrides[feature];
      } else {
        nextOverrides[feature] = value;
      }
      const key = `${modelId}::${feature}`;
      setV1SavingOverrideKey(key);
      try {
        const updated = await v1Api.setModelCapabilityOverrides(modelId, nextOverrides);
        setV1CapsByModel((prev) => ({ ...prev, [modelId]: updated }));
        await onV1RefreshRef.current?.();
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setV1SavingOverrideKey((cur) => (cur === key ? null : cur));
      }
    },
    [v1CapsByModel]
  );

  const v1CapFeatureLabel = useCallback(
    (feature: string): string => {
      if (feature === "text") return t("v1.capText");
      if (feature === "streaming") return t("v1.capStreaming");
      if (feature === "tools") return t("v1.capTools");
      if (feature === "vision") return t("v1.capVision");
      if (feature.startsWith("effort:")) {
        return t("v1.capEffort", { level: feature.slice("effort:".length) });
      }
      return feature;
    },
    [t]
  );

  const startAddV1Service = useCallback(() => {
    setSvcEditingId(null);
    setSvcEditingHasKey(false);
    setSvcDraft(BLANK_V1_SERVICE_DRAFT);
    setSvcShowKey(false);
    setSvcAdding(true);
  }, []);

  const startEditV1Service = useCallback((svc: V1ModelService) => {
    setSvcAdding(false);
    setSvcEditingId(svc.id);
    setSvcEditingHasKey(Boolean(svc.encrypted_key));
    setSvcDraft({
      name: svc.name || "",
      url: svc.url || "",
      api_key: "",
      api_key_env: svc.api_key_env || "",
      clear_secret: false,
    });
    setSvcShowKey(false);
    setSvcRemovingId(null);
  }, []);

  const closeV1ServiceForm = useCallback(() => {
    setSvcAdding(false);
    setSvcEditingId(null);
    setSvcEditingHasKey(false);
    setSvcDraft(BLANK_V1_SERVICE_DRAFT);
    setSvcShowKey(false);
  }, []);

  const handleSubmitV1Service = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const name = svcDraft.name.trim();
      const url = svcDraft.url.trim();
      if (!name || !url) return;
      const payload: V1ServiceInput = {
        name,
        url,
        api_key_env: svcDraft.api_key_env.trim() || null,
        api_key: svcDraft.api_key.trim() || null,
        clear_secret: svcDraft.clear_secret,
      };
      setModelsBusy(true);
      try {
        if (svcEditingId) {
          await v1Api.updateModelService(svcEditingId, payload);
        } else {
          await v1Api.createModelService(payload);
        }
        await loadV1ModelsSection();
        await onV1RefreshRef.current?.();
        notifyRef.current?.(t("models.savedChanges"), "success");
        closeV1ServiceForm();
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setModelsBusy(false);
      }
    },
    [svcDraft, svcEditingId, loadV1ModelsSection, closeV1ServiceForm, t]
  );

  const handleDeleteV1Service = useCallback(
    async (serviceId: string) => {
      setModelsBusy(true);
      try {
        await v1Api.deleteModelService(serviceId);
        setSvcRemovingId(null);
        if (svcEditingId === serviceId) closeV1ServiceForm();
        if (svcExpandedDiscoverId === serviceId) setSvcExpandedDiscoverId(null);
        await loadV1ModelsSection();
        await onV1RefreshRef.current?.();
        notifyRef.current?.(t("models.savedBadge"), "success");
      } catch (err) {
        notifyRef.current?.(
          isV1ConflictError(err) ? t("v1.servicesDeleteBlocked") : errorMessage(err),
          "error"
        );
      } finally {
        setModelsBusy(false);
      }
    },
    [svcEditingId, svcExpandedDiscoverId, closeV1ServiceForm, loadV1ModelsSection, t]
  );

  const handleDiscoverV1Service = useCallback(async (svc: V1ModelService) => {
    setSvcDiscoveringId(svc.id);
    try {
      const res = await v1Api.discoverServiceModels(svc.id);
      setSvcDiscovered((prev) => ({ ...prev, [svc.id]: res }));
      setSvcExpandedDiscoverId(svc.id);
      setSvcDiscoverFilter("");
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setSvcDiscoveringId(null);
    }
  }, []);

  const handleRegisterV1Discovered = useCallback(
    async (svc: V1ModelService, upstreamId: string) => {
      const key = `${svc.id}::${upstreamId}`;
      setSvcRegisteringKey(key);
      try {
        const reg = await v1Api.registerServiceModel(svc.id, {
          spec: {
            name: upstreamId,
            model: upstreamId,
            url: svc.url,
            wire: svcDiscoverWire,
            context_tokens: 64000,
            efforts: [],
            image_input: false,
            stream: true,
          },
        });
        setSvcDiscovered((prev) => {
          const cur = prev[svc.id];
          if (!cur) return prev;
          return {
            ...prev,
            [svc.id]: {
              ...cur,
              models: cur.models.map((item) =>
                item.id === upstreamId
                  ? {
                      ...item,
                      registered_model_ids: item.registered_model_ids.includes(reg.id)
                        ? item.registered_model_ids
                        : [...item.registered_model_ids, reg.id],
                    }
                  : item
              ),
            },
          };
        });
        await loadV1ModelsSection();
        await onV1RefreshRef.current?.();
        connectionsUpdatedRef.current();
        notifyRef.current?.(t("models.savedChanges"), "success");
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setSvcRegisteringKey(null);
      }
    },
    [svcDiscoverWire, loadV1ModelsSection, t]
  );

  /* ------------------------------------------------------------------------ */
  /* General Actions                                                          */
  /* ------------------------------------------------------------------------ */

  const handleSelectUiScale = useCallback(
    (next: UiScale) => {
      setLocalUiScale(next);
      if (onChangeUiScale) {
        onChangeUiScale(next);
      } else {
        if (typeof document !== "undefined") {
          document.documentElement.dataset.scale = next;
        }
        try {
          localStorage.setItem("codey-ui-scale", next);
        } catch {
          // Ignore storage write errors
        }
      }
    },
    [onChangeUiScale]
  );

  const handleSelectChatDensity = useCallback(
    (next: ChatDensity) => {
      setLocalChatDensity(next);
      if (onChangeChatDensity) {
        onChangeChatDensity(next);
      } else {
        if (typeof document !== "undefined") {
          document.documentElement.dataset.density = next;
        }
        try {
          localStorage.setItem("codey-chat-density", next);
        } catch {
          // Ignore storage write errors
        }
      }
    },
    [onChangeChatDensity]
  );

  const handleToggleCloseToTray = useCallback(async () => {
    if (prefsBusy) return;
    const next = !closeToTray;
    setCloseToTray(next);
    setPrefsBusy(true);
    try {
      if (window.codey?.setDesktopPreferences) {
        const res = await desktopBridge.setDesktopPreferences({
          closeToTray: next,
        });
        setCloseToTray(Boolean(res?.closeToTray ?? next));
        if (typeof res?.notificationsEnabled === "boolean") {
          setNotificationsEnabled(res.notificationsEnabled);
        }
      } else {
        const res = await desktopBridge.setTraySettings({ closeToTray: next });
        setCloseToTray(Boolean(res?.closeToTray ?? next));
      }
    } catch (err) {
      setCloseToTray(!next);
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setPrefsBusy(false);
    }
  }, [closeToTray, prefsBusy]);

  const handleToggleNotifications = useCallback(async () => {
    if (prefsBusy) return;
    const next = !notificationsEnabled;
    setNotificationsEnabled(next);
    setPrefsBusy(true);
    try {
      const res = await desktopBridge.setDesktopPreferences({
        notificationsEnabled: next,
      });
      setNotificationsEnabled(
        typeof res?.notificationsEnabled === "boolean"
          ? res.notificationsEnabled
          : next
      );
      if (
        typeof res?.closeToTray === "boolean" &&
        window.codey?.setDesktopPreferences
      ) {
        setCloseToTray(res.closeToTray);
      }
    } catch (err) {
      setNotificationsEnabled(!next);
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setPrefsBusy(false);
    }
  }, [notificationsEnabled, prefsBusy]);

  /* ------------------------------------------------------------------------ */
  /* Permissions & Sandbox Actions                                            */
  /* ------------------------------------------------------------------------ */

  const handleConfigWrite = useCallback(
    async (keyPath: string, value: unknown) => {
      if (!nativeReady) return;
      setSavingConfigKey(keyPath);
      setNativeConfig((prev) => ({ ...(prev || {}), [keyPath]: value }));
      try {
        await nativeRpc("config/value/write", {
          keyPath,
          value,
          mergeStrategy: "replace",
        });
        notifyRef.current?.(t("settings.configSaved"), "success");
        const refreshed = await nativeRpc<ConfigReadRpcResponse>(
          "config/read",
          { includeLayers: true }
        );
        if (refreshed?.config) {
          setNativeConfig(refreshed.config);
        }
        if (Array.isArray(refreshed?.layers)) {
          setConfigLayers(refreshed.layers);
        }
        if (refreshed?.origins && typeof refreshed.origins === "object") {
          setConfigOrigins(refreshed.origins);
        }
        if (rawConfigLoadedRef.current && !rawConfigDirtyRef.current) {
          void loadRawConfig();
        }
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
        void loadPermissionsSection();
      } finally {
        setSavingConfigKey(null);
      }
    },
    [nativeReady, loadPermissionsSection, loadRawConfig, t]
  );

  const handleSaveRawConfig = useCallback(async () => {
    if (!hasDesktopBridge() || rawConfigSaving || rawConfigLoading) return;
    setRawConfigSaving(true);
    setRawConfigError("");
    try {
      const res = await desktopBridge.saveCodexConfig(rawConfigContent);
      if (res?.path) {
        setRawConfigPath(res.path);
      }
      setRawConfigExists(true);
      setRawConfigSavedContent(rawConfigContent);
      setRawConfigLoaded(true);
      if (nativeReady) {
        try {
          const refreshed = await nativeRpc<ConfigReadRpcResponse>(
            "config/read",
            { includeLayers: true }
          );
          if (refreshed?.config) {
            setNativeConfig(refreshed.config);
          }
          if (Array.isArray(refreshed?.layers)) {
            setConfigLayers(refreshed.layers);
          }
          if (refreshed?.origins && typeof refreshed.origins === "object") {
            setConfigOrigins(refreshed.origins);
          }
        } catch {
          // Best-effort refresh after raw TOML save
        }
      }
      notifyRef.current?.(t("settings.rawConfigSaved"), "success");
    } catch (err) {
      const msg = errorMessage(err);
      setRawConfigError(msg);
      notifyRef.current?.(msg, "error");
    } finally {
      setRawConfigSaving(false);
    }
  }, [rawConfigContent, rawConfigSaving, rawConfigLoading, nativeReady, t]);

  const handleCopyLayerJson = useCallback(async (layerKey: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLayerKey(layerKey);
      if (copiedLayerTimerRef.current !== null) {
        window.clearTimeout(copiedLayerTimerRef.current);
      }
      copiedLayerTimerRef.current = window.setTimeout(() => {
        setCopiedLayerKey((prev) => (prev === layerKey ? null : prev));
      }, 1800);
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    }
  }, []);

  const handleRevealPath = useCallback(async (targetPath: string) => {
    if (!targetPath || !hasDesktopBridge()) return;
    try {
      await desktopBridge.openPathSafe(targetPath, true);
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    }
  }, []);

  const handleStartSandboxSetup = useCallback(
    async (mode: "elevated" | "unelevated") => {
      if (!nativeReady || sandboxSettingUp) return;
      setSandboxSettingUp(true);
      try {
        const res = await nativeRpc<{ started?: boolean }>(
          "windowsSandbox/setupStart",
          { mode }
        );
        if (res && res.started === false) {
          setSandboxSettingUp(false);
        }
      } catch (err) {
        setSandboxSettingUp(false);
        notifyRef.current?.(errorMessage(err), "error");
      }
    },
    [nativeReady, sandboxSettingUp]
  );

  /* ------------------------------------------------------------------------ */
  /* Projects Actions                                                         */
  /* ------------------------------------------------------------------------ */

  const mergedProjects = useMemo<MergedProjectEntry[]>(() => {
    const map = new Map<string, MergedProjectEntry>();

    for (const vp of v1Projects) {
      if (!vp.root) continue;
      const key = normalizePath(vp.root);
      if (!key) continue;
      map.set(key, {
        key,
        path: vp.root,
        label: vp.title || basename(vp.root),
        v1Id: vp.id,
        isNative: false,
        isLocal: false,
        isV1: true,
      });
    }

    for (const np of nativeProjects) {
      const rootPath = np.roots?.[0]?.path;
      if (!rootPath) continue;
      const key = normalizePath(rootPath);
      if (!key) continue;
      const existing = map.get(key);
      if (existing) {
        existing.nativeId = np.id;
        existing.isNative = true;
      } else {
        map.set(key, {
          key,
          path: rootPath,
          label: np.name || basename(rootPath),
          nativeId: np.id,
          isNative: true,
          isLocal: false,
          isV1: false,
        });
      }
    }

    for (const lp of projects) {
      const key = normalizePath(lp.cwd);
      if (!key) continue;
      const existing = map.get(key);
      if (existing) {
        existing.localId = lp.id;
        existing.isLocal = true;
      } else {
        map.set(key, {
          key,
          path: lp.cwd,
          label: lp.label || basename(lp.cwd),
          localId: lp.id,
          isNative: false,
          isLocal: true,
          isV1: false,
        });
      }
    }

    return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [v1Projects, nativeProjects, projects]);

  const handleAddProject = useCallback(async () => {
    if (projectsBusy) return;
    setProjectsBusy(true);
    try {
      const picked = await desktopBridge.pickFolder();
      if (picked.canceled || !picked.path) return;
      const folderPath = picked.path;
      const label = picked.label || basename(folderPath);
      const normKey = normalizePath(folderPath);

      if (hasV1Bridge) {
        try {
          await v1Api.createProject(label, folderPath);
        } catch (err) {
          notifyRef.current?.(errorMessage(err), "error");
        }
      }

      if (nativeReady) {
        try {
          await nativeRpc("project/create", {
            name: label,
            roots: [{ path: folderPath }],
            idempotencyKey: makeRequestId(),
          });
        } catch (err) {
          notifyRef.current?.(errorMessage(err), "error");
        }
      }

      const alreadyLocal = projects.some((p) => normalizePath(p.cwd) === normKey);
      if (!alreadyLocal) {
        const nextLocal: LocalProject[] = [
          ...projects,
          {
            id: makeRequestId(),
            cwd: folderPath,
            label,
            createdAt: Date.now(),
          },
        ];
        const saved = await desktopBridge.saveProjects(nextLocal);
        onProjectsUpdated(saved);
      }

      await Promise.all([loadNativeProjects(), loadV1Projects()]);
      await onV1RefreshRef.current?.();
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setProjectsBusy(false);
    }
  }, [
    projectsBusy,
    hasV1Bridge,
    nativeReady,
    projects,
    onProjectsUpdated,
    loadNativeProjects,
    loadV1Projects,
  ]);

  const handleRemoveProject = useCallback(
    async (entry: MergedProjectEntry) => {
      if (projectsBusy) return;
      setProjectsBusy(true);
      try {
        if (entry.nativeId && nativeReady) {
          await nativeRpc("project/delete", { projectId: entry.nativeId });
        }
        if (entry.localId || projects.some((p) => normalizePath(p.cwd) === entry.key)) {
          const filtered = projects.filter(
            (p) => p.id !== entry.localId && normalizePath(p.cwd) !== entry.key
          );
          const saved = await desktopBridge.saveProjects(filtered);
          onProjectsUpdated(saved);
        }
        await loadNativeProjects();
      } catch (err) {
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setProjectsBusy(false);
      }
    },
    [projectsBusy, nativeReady, projects, onProjectsUpdated, loadNativeProjects]
  );

  const handleOpenFolder = useCallback(async (folderPath: string) => {
    try {
      await desktopBridge.openPathSafe(folderPath, false);
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    }
  }, []);

  /* ------------------------------------------------------------------------ */
  /* Legacy CodeY Config Import (Explicit Preview -> Commit)                  */
  /* ------------------------------------------------------------------------ */

  const runLegacyPreview = useCallback(
    async (file: string, kind: "projects" | "models", includeCreds: boolean) => {
      setLegacyBusy(true);
      setLegacyError("");
      try {
        const response = await v1Api.importLegacy({
          file,
          kind,
          preview: true,
          include_credentials: kind === "models" ? includeCreds : false,
        });
        setLegacyPreview({
          file,
          kind,
          includeCredentials: kind === "models" ? includeCreds : false,
          committed: false,
          response,
        });
      } catch (err) {
        const msg = errorMessage(err);
        setLegacyError(msg);
        notifyRef.current?.(msg, "error");
      } finally {
        setLegacyBusy(false);
      }
    },
    []
  );

  const handlePickLegacyImport = useCallback(
    async (kind: "projects" | "models") => {
      if (legacyBusy || !hasDesktopBridge()) return;
      const picked = await desktopBridge.pickSingleFile({
        title:
          kind === "projects"
            ? t("v1.legacyPickProjects")
            : t("v1.legacyPickModels"),
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (picked.canceled || !picked.path) return;
      await runLegacyPreview(picked.path, kind, legacyIncludeCreds);
    },
    [legacyBusy, legacyIncludeCreds, runLegacyPreview, t]
  );

  const handleToggleLegacyIncludeCreds = useCallback(
    (checked: boolean) => {
      setLegacyIncludeCreds(checked);
      if (
        legacyPreview &&
        legacyPreview.kind === "models" &&
        !legacyPreview.committed
      ) {
        void runLegacyPreview(legacyPreview.file, "models", checked);
      }
    },
    [legacyPreview, runLegacyPreview]
  );

  const handleCommitLegacyImport = useCallback(async () => {
    if (!legacyPreview || legacyBusy || legacyPreview.committed) return;
    setLegacyBusy(true);
    setLegacyError("");
    try {
      const response = await v1Api.importLegacy({
        file: legacyPreview.file,
        kind: legacyPreview.kind,
        preview: false,
        include_credentials:
          legacyPreview.kind === "models"
            ? legacyPreview.includeCredentials
            : false,
      });
      setLegacyPreview((prev) =>
        prev ? { ...prev, committed: true, response } : null
      );
      await Promise.all([loadV1Projects(), loadV1ModelsSection()]);
      await onV1RefreshRef.current?.();
      connectionsUpdatedRef.current();
      notifyRef.current?.(t("v1.legacyStatusImported"), "success");
    } catch (err) {
      const msg = errorMessage(err);
      setLegacyError(msg);
      notifyRef.current?.(msg, "error");
    } finally {
      setLegacyBusy(false);
    }
  }, [legacyPreview, legacyBusy, loadV1Projects, loadV1ModelsSection, t]);

  const legacyStatusMeta = useCallback(
    (status: string): { label: string; tone: "done" | "active" | "warn" | "idle" } => {
      const norm = status.trim().toLowerCase();
      if (norm === "imported" || norm === "created" || norm === "updated") {
        return { label: t("v1.legacyStatusImported"), tone: "done" };
      }
      if (norm === "reused" || norm === "existing") {
        return { label: t("v1.legacyStatusReused"), tone: "active" };
      }
      if (norm === "needs_configuration" || norm === "needs_config") {
        return { label: t("v1.legacyStatusNeedsConfig"), tone: "warn" };
      }
      if (norm === "skipped") {
        return { label: t("v1.legacyStatusSkipped"), tone: "idle" };
      }
      return { label: status, tone: "idle" };
    },
    [t]
  );

  /* ------------------------------------------------------------------------ */
  /* Memory & Experimental Feature Actions                                    */
  /* ------------------------------------------------------------------------ */

  const handleResetMemoryClick = useCallback(async () => {
    if (!nativeReady || memoryBusy) return;
    if (!confirmResetMemory) {
      setConfirmResetMemory(true);
      if (confirmResetTimerRef.current !== null) {
        window.clearTimeout(confirmResetTimerRef.current);
      }
      confirmResetTimerRef.current = window.setTimeout(() => {
        setConfirmResetMemory(false);
      }, 5000);
      return;
    }

    if (confirmResetTimerRef.current !== null) {
      window.clearTimeout(confirmResetTimerRef.current);
      confirmResetTimerRef.current = null;
    }
    setMemoryBusy(true);
    try {
      await nativeRpc("memory/reset");
      setConfirmResetMemory(false);
      notifyRef.current?.(t("settings.memoryResetDone"), "success");
      const refreshed = await nativeRpc<NativeMemoryStatus>("memory/status", {});
      setMemoryStatus(refreshed);
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setMemoryBusy(false);
    }
  }, [nativeReady, memoryBusy, confirmResetMemory, t]);

  const handleToggleFeature = useCallback(
    async (feature: NativeExperimentalFeature) => {
      if (!nativeReady || togglingFeature) return;
      const nextEnabled = !feature.enabled;
      setTogglingFeature(feature.name);
      setFeatures((prev) =>
        prev.map((f) =>
          f.name === feature.name ? { ...f, enabled: nextEnabled } : f
        )
      );
      try {
        await nativeRpc("config/value/write", {
          keyPath: `features.${feature.name}`,
          value: nextEnabled,
          mergeStrategy: "replace",
        });
        await nativeRpc("experimentalFeature/enablement/set", {
          enablement: { [feature.name]: nextEnabled },
        }).catch(() => {});
        notifyRef.current?.(t("settings.configSaved"), "success");
      } catch (err) {
        setFeatures((prev) =>
          prev.map((f) =>
            f.name === feature.name ? { ...f, enabled: feature.enabled } : f
          )
        );
        notifyRef.current?.(errorMessage(err), "error");
      } finally {
        setTogglingFeature(null);
      }
    },
    [nativeReady, togglingFeature, t]
  );

  const handleRefreshDiagnostics = useCallback(async () => {
    if (!nativeReady) return;
    setMemoryLoading(true);
    try {
      const diag = await nativeRpc<NativeServerDiagnostics>(
        "server/diagnostics",
        {}
      );
      setDiagnostics(diag);
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setMemoryLoading(false);
    }
  }, [nativeReady]);

  /* ------------------------------------------------------------------------ */
  /* Derived Render Data                                                      */
  /* ------------------------------------------------------------------------ */

  const rateLimitSnapshots = useMemo<
    Array<{ key: string; title: string | null; snapshot: NativeRateLimitSnapshot }>
  >(() => {
    if (!rateLimits) return [];
    const list: Array<{
      key: string;
      title: string | null;
      snapshot: NativeRateLimitSnapshot;
    }> = [];
    const seenIds = new Set<string>();

    const primarySnap = rateLimits.rateLimits;
    if (
      primarySnap &&
      (primarySnap.primary || primarySnap.secondary || primarySnap.credits?.hasCredits)
    ) {
      if (primarySnap.limitId) seenIds.add(primarySnap.limitId);
      list.push({
        key: primarySnap.limitId || "default",
        title: primarySnap.limitName || primarySnap.limitId || null,
        snapshot: primarySnap,
      });
    }

    if (rateLimits.rateLimitsByLimitId) {
      for (const [id, snap] of Object.entries(rateLimits.rateLimitsByLimitId)) {
        if (!snap || seenIds.has(id)) continue;
        if (!snap.primary && !snap.secondary && !snap.credits?.hasCredits) continue;
        seenIds.add(id);
        list.push({
          key: id,
          title: snap.limitName || snap.normalModelSlug || id,
          snapshot: snap,
        });
      }
    }

    return list;
  }, [rateLimits]);

  const dailyBuckets = useMemo(() => {
    const raw = usageData?.dailyUsageBuckets || [];
    return raw.slice(-30);
  }, [usageData?.dailyUsageBuckets]);

  const maxDailyTokens = useMemo(
    () => dailyBuckets.reduce((max, b) => Math.max(max, b.tokens || 0), 0),
    [dailyBuckets]
  );

  const visibleFeatures = useMemo(() => {
    const stageWeight: Record<NativeExperimentalFeature["stage"], number> = {
      beta: 0,
      stable: 1,
      underDevelopment: 2,
      deprecated: 3,
      removed: 4,
    };
    return features
      .filter((f) => f.stage !== "removed")
      .sort((a, b) => {
        const diff = stageWeight[a.stage] - stageWeight[b.stage];
        if (diff !== 0) return diff;
        return (a.displayName || a.name).localeCompare(b.displayName || b.name);
      });
  }, [features]);

  const sortedConfigLayers = useMemo(
    () =>
      configLayers
        .map((layer, index) => ({ layer, index }))
        .sort((a, b) => {
          const diff =
            getConfigLayerPrecedence(a.layer.name) -
            getConfigLayerPrecedence(b.layer.name);
          return diff !== 0 ? diff : a.index - b.index;
        })
        .map((entry) => entry.layer),
    [configLayers]
  );

  const originsByLayerId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [keyPath, meta] of Object.entries(configOrigins)) {
      if (!meta || !meta.name) continue;
      const identity = getConfigLayerIdentity(meta.name);
      const bucket = map.get(identity);
      if (bucket) {
        bucket.push(keyPath);
      } else {
        map.set(identity, [keyPath]);
      }
    }
    for (const keys of map.values()) {
      keys.sort((a, b) => a.localeCompare(b));
    }
    return map;
  }, [configOrigins]);

  const nativeStatusTone =
    nativeStatus.state === "ready"
      ? "done"
      : nativeStatus.state === "starting"
        ? "active"
        : "error";

  const nativeStatusLabel =
    nativeStatus.state === "ready"
      ? t("nav.nativeOnline")
      : nativeStatus.state === "starting"
        ? t("nav.nativeStarting")
        : t("nav.nativeOffline");

  const navItems: Array<{
    id: SettingsSectionId;
    label: string;
    icon: React.ReactNode;
  }> = [
    { id: "account", label: t("settings.navAccount"), icon: <IconUsers size={15} /> },
    { id: "models", label: t("settings.navModels"), icon: <IconCpu size={15} /> },
    { id: "general", label: t("settings.navGeneral"), icon: <IconSliders size={15} /> },
    {
      id: "permissions",
      label: t("settings.navPermissions"),
      icon: <IconShield size={15} />,
    },
    { id: "projects", label: t("settings.navProjects"), icon: <IconFolder size={15} /> },
    { id: "memory", label: t("settings.navMemory"), icon: <IconDatabase size={15} /> },
  ];

  /* ------------------------------------------------------------------------ */
  /* Render Helpers                                                           */
  /* ------------------------------------------------------------------------ */

  const renderOfflineBanner = () =>
    !nativeReady ? (
      <div className="cy-settings-offline-banner" role="status">
        <span className="cy-alert-inline">
          <IconAlert size={15} />
          <span>{t("codex.nativeOfflineHint")}</span>
        </span>
        <button
          type="button"
          className="cy-btn cy-btn-sm"
          onClick={onReconnectNative}
        >
          <IconRefresh size={12} />
          <span>{t("nav.reconnectNative")}</span>
        </button>
      </div>
    ) : null;

  const renderRateWindow = (
    label: string,
    win: NativeRateLimitWindow | null
  ) => {
    if (!win) return null;
    const pct = Math.max(0, Math.min(100, Math.round(win.usedPercent)));
    const level = meterLevel(pct);
    const durationTag = formatWindowMinutes(win.windowDurationMins);
    const resetText = formatResetTimestamp(win.resetsAt, locale);

    return (
      <div className="cy-meter-block">
        <div className="cy-meter-head">
          <span className="cy-meter-label">
            <span>{label}</span>
            {durationTag && (
              <span className="cy-meter-window-tag cy-mono">{durationTag}</span>
            )}
          </span>
          <span className="cy-meter-pct cy-tabular" data-level={level}>
            {t("settings.rateLimitsUsed", { pct })}
          </span>
        </div>
        <div
          className="cy-meter-track"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={label}
        >
          <div
            className="cy-meter-fill"
            data-level={level}
            style={{ width: `${pct}%` }}
          />
        </div>
        {resetText && (
          <div className="cy-meter-foot cy-tabular">
            <span>{t("settings.rateLimitsResets", { time: resetText })}</span>
          </div>
        )}
      </div>
    );
  };

  /* ------------------------------------------------------------------------ */
  /* Section 1: Account & Quota                                               */
  /* ------------------------------------------------------------------------ */

  const renderAccountSection = () => {
    const acct = accountInfo?.account ?? null;
    const isSignedIn = Boolean(acct);
    const managedAccounts = accountsState?.accounts ?? [];
    const autoManage = accountsState?.autoManage ?? true;
    const pendingChatgptAdd = Boolean(accountsState?.pendingChatgptAdd);
    const lastAutoSwitch = accountsState?.lastAutoSwitch ?? null;
    const hasActiveChatgptRow = managedAccounts.some(
      (item) => item.kind === "chatgpt" && item.status === "active"
    );
    const currentApiPreset =
      API_PROVIDER_PRESETS.find((item) => item.id === apiProvider) ??
      API_PROVIDER_PRESETS[0];
    const customModelsById = new Map(customModels.map((m) => [m.id, m]));
    const activeBucket =
      hoveredBucketIdx !== null ? dailyBuckets[hoveredBucketIdx] : null;
    const refreshingAccountPage = accountLoading || accountsLoading;

    return (
      <>
        <header className="cy-settings-section-header">
          <div>
            <h1 className="cy-settings-section-title">
              {t("settings.navAccount")}
            </h1>
            <p className="cy-settings-section-subtitle">
              {t("settings.subtitle")}
            </p>
          </div>
          {hasDesktopBridge() && (
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={refreshingAccountPage}
              onClick={() =>
                void Promise.all([
                  loadAccountsPool(),
                  nativeReady ? loadAccountSection() : Promise.resolve(),
                ])
              }
            >
              <IconRefresh
                size={13}
                className={refreshingAccountPage ? "cy-spin" : undefined}
              />
              <span>{t("agentsPage.refresh")}</span>
            </button>
          )}
        </header>

        {renderOfflineBanner()}

        {/* Multi-Account Pool & Dispatch Priority Card */}
        <section className="cy-page-card cy-accounts-pool-card">
          <div className="cy-page-card-head">
            <div>
              <div className="cy-page-card-title-row">
                <span className="cy-page-card-icon">
                  <IconUsers size={15} />
                </span>
                <h2 className="cy-page-card-title">
                  {t("settings.accountsPoolTitle")}
                </h2>
                <span className="cy-pill cy-tabular">
                  {managedAccounts.length}
                </span>
              </div>
              <p className="cy-page-card-desc">
                {t("settings.accountsPoolDesc")}
              </p>
            </div>

            <div className="cy-page-card-actions">
              {isSignedIn && nativeReady && !hasActiveChatgptRow && (
                <button
                  type="button"
                  className="cy-btn cy-btn-ghost cy-btn-sm"
                  disabled={accountBusy || accountsBusy}
                  onClick={() => void handleSignOut()}
                >
                  <IconLogOut size={13} />
                  <span>{t("settings.accountSignOut")}</span>
                </button>
              )}
              <button
                type="button"
                className={cn(
                  "cy-btn cy-btn-sm",
                  addAccountOpen ? "" : "cy-btn-primary"
                )}
                aria-expanded={addAccountOpen}
                onClick={() => setAddAccountOpen((open) => !open)}
              >
                {addAccountOpen ? <IconX size={13} /> : <IconPlus size={13} />}
                <span>
                  {addAccountOpen
                    ? t("app.cancel")
                    : t("settings.accountsAddBtn")}
                </span>
              </button>
            </div>
          </div>

          {/* Auto-Manage Failover Bar */}
          <div className="cy-accounts-autobar">
            <div className="cy-accounts-autobar-row">
              <div className="cy-setting-info">
                <span className="cy-setting-label">
                  {t("settings.accountsAutoManage")}
                </span>
                <span className="cy-setting-desc">
                  {t("settings.accountsAutoManageDesc")}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={autoManage}
                aria-label={t("settings.accountsAutoManage")}
                className="cy-switch"
                disabled={accountsBusy}
                onClick={() => void handleToggleAutoManage()}
              >
                <span className="cy-switch-thumb" />
              </button>
            </div>

            {lastAutoSwitch && (
              <div className="cy-accounts-autoswitch-banner" role="status">
                <IconSparkles size={13} />
                <span>
                  {t("settings.accountsAutoSwitchedBanner", {
                    from: lastAutoSwitch.fromLabel,
                    to: lastAutoSwitch.toLabel,
                    reason: lastAutoSwitch.reason,
                  })}
                </span>
              </div>
            )}
          </div>

          {/* Collapsible Inline "+ Add Account" Panel */}
          <div
            className="cy-accordion-body"
            data-open={addAccountOpen ? "true" : "false"}
          >
            <div className="cy-accordion-inner">
              <div className="cy-accounts-add-panel">
                <div className="cy-accounts-add-head">
                  <h3 className="cy-accounts-add-title">
                    {t("settings.accountsAddModalTitle")}
                  </h3>
                  <button
                    type="button"
                    className="cy-icon-btn"
                    aria-label={t("app.close")}
                    title={t("app.close")}
                    onClick={() => setAddAccountOpen(false)}
                  >
                    <IconX size={14} />
                  </button>
                </div>

                <div
                  className="cy-accounts-tabs"
                  role="tablist"
                  aria-label={t("settings.accountsAddModalTitle")}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={addAccountTab === "chatgpt"}
                    className={cn(
                      "cy-accounts-tab",
                      addAccountTab === "chatgpt" && "is-active"
                    )}
                    onClick={() => setAddAccountTab("chatgpt")}
                  >
                    <IconSparkles size={13} />
                    <span>{t("settings.accountsTabChatgpt")}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={addAccountTab === "api"}
                    className={cn(
                      "cy-accounts-tab",
                      addAccountTab === "api" && "is-active"
                    )}
                    onClick={() => setAddAccountTab("api")}
                  >
                    <IconCpu size={13} />
                    <span>{t("settings.accountsTabApi")}</span>
                  </button>
                </div>

                {addAccountTab === "chatgpt" ? (
                  <div className="cy-accounts-tab-body" role="tabpanel">
                    <div className="cy-accounts-preserve-note">
                      <IconShield size={14} />
                      <span>{t("settings.accountsChatgptPreserveNote")}</span>
                    </div>

                    <label className="cy-field">
                      <span className="cy-field-label">
                        {t("settings.accountsChatgptLabelInput")}
                      </span>
                      <input
                        type="text"
                        className="cy-input"
                        maxLength={80}
                        placeholder={t("settings.accountsChatgptLabelPlaceholder")}
                        value={chatgptAliasInput}
                        disabled={accountsBusy || pendingChatgptAdd}
                        onChange={(e) => setChatgptAliasInput(e.target.value)}
                      />
                    </label>

                    <div className="cy-accounts-add-actions">
                      {pendingChatgptAdd ? (
                        <>
                          <span
                            className="cy-accounts-pending-note"
                            role="status"
                          >
                            <IconRefresh size={13} className="cy-spin" />
                            <span>{t("settings.accountsChatgptPending")}</span>
                          </span>
                          <button
                            type="button"
                            className="cy-btn cy-btn-sm"
                            disabled={accountsBusy}
                            onClick={() => void handleCancelAddChatgptAccount()}
                          >
                            <span>{t("settings.accountsChatgptCancel")}</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="cy-btn cy-btn-ghost cy-btn-sm"
                            disabled={accountsBusy}
                            onClick={() => setAddAccountOpen(false)}
                          >
                            {t("app.cancel")}
                          </button>
                          <button
                            type="button"
                            className="cy-btn cy-btn-primary cy-btn-sm"
                            disabled={accountsBusy}
                            onClick={() => void handleStartAddChatgptAccount()}
                          >
                            {accountsBusy ? (
                              <IconRefresh size={13} className="cy-spin" />
                            ) : (
                              <IconSparkles size={13} />
                            )}
                            <span>
                              {t("settings.accountsChatgptStartOauth")}
                            </span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ) : (
                  <form
                    className="cy-accounts-tab-body"
                    role="tabpanel"
                    onSubmit={(e) => void handleSubmitAddApiAccount(e)}
                  >
                    <div className="cy-models-form-grid">
                      <label className="cy-field">
                        <span className="cy-field-label">
                          {t("settings.accountsApiProviderLabel")}
                        </span>
                        <select
                          className="cy-select"
                          value={apiProvider}
                          disabled={accountsBusy}
                          onChange={(e) =>
                            handleSelectApiProvider(
                              e.target.value as ApiAccountProvider
                            )
                          }
                        >
                          {API_PROVIDER_PRESETS.map((preset) => (
                            <option key={preset.id} value={preset.id}>
                              {t(preset.labelKey)}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="cy-field">
                        <span className="cy-field-label">
                          {t("settings.accountsApiLabelInput")}
                        </span>
                        <input
                          type="text"
                          className="cy-input"
                          maxLength={80}
                          placeholder={t("settings.accountsApiLabelPlaceholder")}
                          value={apiLabelInput}
                          disabled={accountsBusy}
                          onChange={(e) => setApiLabelInput(e.target.value)}
                        />
                      </label>
                    </div>

                    <div className="cy-models-form-grid">
                      <label className="cy-field">
                        <span className="cy-field-label">
                          {t("models.formUrl")}
                        </span>
                        <input
                          type="url"
                          className="cy-input cy-mono"
                          required
                          maxLength={2048}
                          placeholder="https://api.example.com/v1"
                          value={apiUrlInput}
                          disabled={accountsBusy}
                          onChange={(e) => setApiUrlInput(e.target.value)}
                        />
                      </label>

                      <label className="cy-field">
                        <span className="cy-field-label">
                          {t("models.formProtocol")}
                        </span>
                        <select
                          className="cy-select"
                          value={apiProtocol}
                          disabled={accountsBusy}
                          onChange={(e) =>
                            setApiProtocol(
                              e.target.value as "" | "responses" | "chat_completions"
                            )
                          }
                        >
                          <option value="">{t("models.formProtocolAuto")}</option>
                          <option value="responses">Responses</option>
                          <option value="chat_completions">
                            Chat Completions
                          </option>
                        </select>
                      </label>
                    </div>

                    <label className="cy-field">
                      <span className="cy-field-label">
                        {currentApiPreset.requiresKey
                          ? t("models.formApiKey")
                          : t("models.formApiKeyOptional")}
                      </span>
                      <div className="cy-input-secret-wrap">
                        <input
                          type={apiShowKey ? "text" : "password"}
                          className="cy-input cy-mono cy-input-secret"
                          required={currentApiPreset.requiresKey}
                          autoComplete="off"
                          spellCheck={false}
                          maxLength={4096}
                          value={apiKeyInput}
                          disabled={accountsBusy}
                          onChange={(e) => setApiKeyInput(e.target.value)}
                        />
                        <button
                          type="button"
                          className="cy-icon-btn cy-input-secret-toggle"
                          aria-label={
                            apiShowKey
                              ? t("models.formHideKey")
                              : t("models.formShowKey")
                          }
                          title={
                            apiShowKey
                              ? t("models.formHideKey")
                              : t("models.formShowKey")
                          }
                          onClick={() => setApiShowKey((visible) => !visible)}
                        >
                          {apiShowKey ? (
                            <IconEyeOff size={15} />
                          ) : (
                            <IconEye size={15} />
                          )}
                        </button>
                      </div>
                    </label>

                    {/* Collapsible Advanced API Settings */}
                    <div className="cy-models-advanced cy-accounts-advanced">
                      <button
                        type="button"
                        className="cy-models-advanced-toggle"
                        aria-expanded={apiAdvancedOpen}
                        onClick={() => setApiAdvancedOpen((prev) => !prev)}
                      >
                        <IconChevronDown
                          size={14}
                          className={cn(
                            "cy-models-advanced-chevron",
                            apiAdvancedOpen && "is-open"
                          )}
                        />
                        <span>{t("models.formAdvanced")}</span>
                      </button>

                      <div
                        className="cy-accordion-body"
                        data-open={apiAdvancedOpen ? "true" : "false"}
                      >
                        <div className="cy-accordion-inner">
                          <div className="cy-models-advanced-fields">
                            <div className="cy-models-form-grid">
                              <label className="cy-field">
                                <span className="cy-field-label">
                                  {t("models.formModelIdOptional")}
                                </span>
                                <input
                                  type="text"
                                  className="cy-input cy-mono"
                                  maxLength={240}
                                  value={apiModelInput}
                                  disabled={accountsBusy}
                                  onChange={(e) =>
                                    setApiModelInput(e.target.value)
                                  }
                                />
                              </label>

                              <label className="cy-field">
                                <span className="cy-field-label">
                                  {t("models.formContextWindow")}
                                </span>
                                <input
                                  type="number"
                                  className="cy-input cy-tabular"
                                  min={1024}
                                  max={10_000_000}
                                  value={apiContextInput}
                                  disabled={accountsBusy}
                                  onChange={(e) =>
                                    setApiContextInput(e.target.value)
                                  }
                                />
                              </label>
                            </div>

                            <label className="cy-checkbox-row">
                              <input
                                type="checkbox"
                                checked={apiVision}
                                disabled={accountsBusy}
                                onChange={(e) => setApiVision(e.target.checked)}
                              />
                              <IconImage size={14} />
                              <span>{t("models.formVision")}</span>
                            </label>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="cy-accounts-add-actions">
                      <button
                        type="button"
                        className="cy-btn cy-btn-ghost cy-btn-sm"
                        disabled={accountsBusy}
                        onClick={() => setAddAccountOpen(false)}
                      >
                        {t("app.cancel")}
                      </button>
                      <button
                        type="submit"
                        className="cy-btn cy-btn-primary cy-btn-sm"
                        disabled={accountsBusy}
                      >
                        {accountsBusy && (
                          <IconRefresh size={13} className="cy-spin" />
                        )}
                        <span>
                          {accountsBusy
                            ? t("settings.accountsApiSubmitting")
                            : t("settings.accountsApiSubmit")}
                        </span>
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </div>
          </div>

          {/* Priority Pool Drag-to-Reorder List */}
          <div className="cy-accounts-list-wrap">
            <div className="cy-accounts-drag-hint">
              <IconGripVertical size={13} />
              <span>{t("settings.accountsDragHint")}</span>
            </div>

            {managedAccounts.length === 0 ? (
              <div className="cy-page-empty-box">
                <p>{t("settings.accountsEmpty")}</p>
              </div>
            ) : (
              <div className="cy-accounts-list" role="list">
                {managedAccounts.map((account, index) => {
                  const statusMeta = getAccountStatusMeta(account.status);
                  const isRemoving = removingAccountId === account.id;
                  const isActivating = activatingAccountId === account.id;
                  const isDragging = draggingAccountId === account.id;
                  const isDropBefore =
                    dropTarget?.id === account.id &&
                    dropTarget.pos === "before";
                  const isDropAfter =
                    dropTarget?.id === account.id && dropTarget.pos === "after";
                  const rank = index + 1;
                  const resolvedModels =
                    account.kind === "api"
                      ? account.modelIds.map((mid) => {
                          const found = customModelsById.get(mid);
                          return found?.name || found?.model || mid;
                        })
                      : [];
                  const visibleModels = resolvedModels.slice(0, 3);
                  const overflowCount = Math.max(0, resolvedModels.length - 3);
                  const shortQuota = account.quota?.primaryUsedPercent ?? null;
                  const weeklyQuota =
                    account.quota?.secondaryUsedPercent ?? null;
                  const hostText = formatAccountHost(account.baseUrl);
                  const hasDetailRow =
                    (account.kind === "chatgpt" &&
                      (shortQuota !== null || weeklyQuota !== null)) ||
                    (account.kind === "api" &&
                      (visibleModels.length > 0 || Boolean(hostText)));

                  return (
                    <div
                      key={account.id}
                      role="listitem"
                      draggable={!accountsBusy}
                      className={cn(
                        "cy-account-row",
                        account.status === "active" && "is-active",
                        !account.enabled && "is-disabled",
                        isDragging && "is-dragging",
                        isDropBefore && "is-drop-before",
                        isDropAfter && "is-drop-after"
                      )}
                      onDragStart={(e) =>
                        handleAccountDragStart(e, account.id)
                      }
                      onDragOver={(e) => handleAccountDragOver(e, account.id)}
                      onDrop={(e) => handleAccountDrop(e, account.id)}
                      onDragEnd={handleAccountDragEnd}
                    >
                      {/* Left Cluster: Drag Handle + Priority Rank */}
                      <div className="cy-account-row-lead">
                        <span
                          className="cy-account-drag-handle"
                          title={t("settings.accountsDragHint")}
                          aria-hidden="true"
                        >
                          <IconGripVertical size={14} />
                        </span>
                        <span
                          className={cn(
                            "cy-account-rank cy-tabular",
                            index === 0 && "is-primary"
                          )}
                          title={t("settings.accountsPriorityTag", { rank })}
                        >
                          {`#${rank}`}
                        </span>
                      </div>

                      {/* Main Info Cluster */}
                      <div className="cy-account-row-main">
                        <div className="cy-account-row-title-line">
                          <span
                            className="cy-provider-badge"
                            data-provider={account.provider}
                          >
                            {t(getProviderLabelKey(account.provider))}
                          </span>
                          <span
                            className="cy-account-row-name"
                            title={account.label}
                          >
                            {account.label}
                          </span>
                          {account.email && account.email !== account.label && (
                            <span
                              className="cy-account-row-email"
                              title={account.email}
                            >
                              {account.email}
                            </span>
                          )}
                          {index === 0 && account.enabled && (
                            <span
                              className="cy-pill cy-account-primary-pill"
                              data-tone="done"
                            >
                              {t("settings.accountsPrimaryBadge")}
                            </span>
                          )}
                          {account.kind === "chatgpt" && account.planType && (
                            <span className="cy-account-meta-pill">
                              {account.planType}
                            </span>
                          )}
                          {account.kind === "api" && (
                            <span className="cy-account-meta-pill cy-tabular">
                              {t("settings.accountsModelsCount", {
                                count: account.modelIds.length,
                              })}
                            </span>
                          )}
                          <span className="cy-pill" data-tone={statusMeta.tone}>
                            <span
                              className="cy-status-dot"
                              data-tone={statusMeta.tone}
                            />
                            <span>{t(statusMeta.labelKey)}</span>
                          </span>
                        </div>

                        {hasDetailRow && (
                          <div className="cy-account-row-detail">
                            {account.kind === "chatgpt" ? (
                              <div className="cy-account-quota-strip">
                                {shortQuota !== null && (
                                  <div className="cy-account-mini-meter">
                                    <span className="cy-account-mini-label cy-tabular">
                                      {t("settings.accountsQuotaShort", {
                                        pct: Math.round(shortQuota),
                                      })}
                                    </span>
                                    <span className="cy-account-mini-track">
                                      <span
                                        className="cy-account-mini-fill"
                                        data-level={meterLevel(shortQuota)}
                                        style={{
                                          width: `${Math.max(0, Math.min(100, Math.round(shortQuota)))}%`,
                                        }}
                                      />
                                    </span>
                                  </div>
                                )}
                                {weeklyQuota !== null && (
                                  <div className="cy-account-mini-meter">
                                    <span className="cy-account-mini-label cy-tabular">
                                      {t("settings.accountsQuotaWeekly", {
                                        pct: Math.round(weeklyQuota),
                                      })}
                                    </span>
                                    <span className="cy-account-mini-track">
                                      <span
                                        className="cy-account-mini-fill"
                                        data-level={meterLevel(weeklyQuota)}
                                        style={{
                                          width: `${Math.max(0, Math.min(100, Math.round(weeklyQuota)))}%`,
                                        }}
                                      />
                                    </span>
                                  </div>
                                )}
                              </div>
                            ) : (
                              <div className="cy-account-api-meta">
                                {visibleModels.map((modelName, mIdx) => (
                                  <span
                                    key={`${account.id}-m-${mIdx}`}
                                    className="cy-account-model-chip cy-mono"
                                    title={modelName}
                                  >
                                    {modelName}
                                  </span>
                                ))}
                                {overflowCount > 0 && (
                                  <span
                                    className="cy-account-model-chip is-overflow cy-tabular"
                                    title={resolvedModels.slice(3).join(", ")}
                                  >
                                    {`+${overflowCount}`}
                                  </span>
                                )}
                                {hostText && (
                                  <span
                                    className="cy-account-host cy-mono"
                                    title={account.baseUrl || hostText}
                                  >
                                    {hostText}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Right Actions Cluster */}
                      <div className="cy-account-row-actions">
                        {isRemoving ? (
                          <>
                            <button
                              type="button"
                              className="cy-btn cy-btn-ghost cy-btn-sm"
                              disabled={accountsBusy}
                              onClick={() => setRemovingAccountId(null)}
                            >
                              {t("app.cancel")}
                            </button>
                            <button
                              type="button"
                              className="cy-btn cy-btn-danger cy-btn-sm"
                              disabled={accountsBusy}
                              onClick={() => void handleRemoveAccount(account)}
                            >
                              <IconTrash size={12} />
                              <span>{t("settings.accountsRemoveConfirm")}</span>
                            </button>
                          </>
                        ) : (
                          <>
                            <div className="cy-account-reorder-btns">
                              <button
                                type="button"
                                className="cy-icon-btn cy-account-order-btn"
                                disabled={accountsBusy || index === 0}
                                aria-label={t("settings.accountsMoveUp")}
                                title={t("settings.accountsMoveUp")}
                                onClick={() =>
                                  handleMoveAccount(account.id, -1)
                                }
                              >
                                <IconArrowUp size={13} />
                              </button>
                              <button
                                type="button"
                                className="cy-icon-btn cy-account-order-btn"
                                disabled={
                                  accountsBusy ||
                                  index === managedAccounts.length - 1
                                }
                                aria-label={t("settings.accountsMoveDown")}
                                title={t("settings.accountsMoveDown")}
                                onClick={() => handleMoveAccount(account.id, 1)}
                              >
                                <IconArrowDown size={13} />
                              </button>
                            </div>

                            {account.kind === "chatgpt" &&
                              account.status !== "active" &&
                              account.enabled && (
                                <button
                                  type="button"
                                  className="cy-btn cy-btn-sm cy-account-activate-btn"
                                  disabled={accountsBusy}
                                  onClick={() =>
                                    void handleActivateAccount(account)
                                  }
                                >
                                  {isActivating && (
                                    <IconRefresh size={12} className="cy-spin" />
                                  )}
                                  <span>
                                    {isActivating
                                      ? t("settings.accountsSwitching")
                                      : t("settings.accountsSwitchNow")}
                                  </span>
                                </button>
                              )}

                            {account.kind === "chatgpt" &&
                              account.status === "active" &&
                              nativeReady && (
                                <button
                                  type="button"
                                  className="cy-icon-btn cy-account-logout-btn"
                                  disabled={accountBusy || accountsBusy}
                                  aria-label={t("settings.accountSignOut")}
                                  title={t("settings.accountSignOut")}
                                  onClick={() => void handleSignOut()}
                                >
                                  <IconLogOut size={13} />
                                </button>
                              )}

                            <button
                              type="button"
                              role="switch"
                              aria-checked={account.enabled}
                              aria-label={
                                account.enabled
                                  ? t("settings.accountsDisable")
                                  : t("settings.accountsEnable")
                              }
                              title={
                                account.enabled
                                  ? t("settings.accountsDisable")
                                  : t("settings.accountsEnable")
                              }
                              className="cy-switch cy-switch-sm"
                              disabled={accountsBusy}
                              onClick={() =>
                                void handleToggleAccountEnabled(account)
                              }
                            >
                              <span className="cy-switch-thumb" />
                            </button>

                            <button
                              type="button"
                              className="cy-icon-btn cy-account-del-btn"
                              disabled={accountsBusy}
                              aria-label={t("settings.accountsRemove")}
                              title={t("settings.accountsRemove")}
                              onClick={() => setRemovingAccountId(account.id)}
                            >
                              <IconTrash size={13} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Rate Limits Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconGauge size={15} />
              </span>
              <h2 className="cy-page-card-title">
                {t("settings.rateLimitsTitle")}
              </h2>
            </div>
          </div>

          {rateLimitSnapshots.length === 0 ? (
            <div className="cy-page-empty-box">
              <p>{t("settings.rateLimitsEmpty")}</p>
            </div>
          ) : (
            <div className="cy-rate-limit-group">
              {rateLimitSnapshots.map(({ key, title, snapshot }) => (
                <div key={key} className="cy-rate-limit-bucket">
                  {(title || snapshot.planType) &&
                    rateLimitSnapshots.length > 1 && (
                      <div className="cy-rate-limit-bucket-head">
                        <span className="cy-rate-limit-bucket-title cy-mono">
                          {title || key}
                        </span>
                        {snapshot.planType && (
                          <span className="cy-pill">{snapshot.planType}</span>
                        )}
                      </div>
                    )}

                  {renderRateWindow(
                    t("settings.rateLimitsPrimary"),
                    snapshot.primary
                  )}
                  {renderRateWindow(
                    t("settings.rateLimitsSecondary"),
                    snapshot.secondary
                  )}

                  {snapshot.credits?.hasCredits && (
                    <div className="cy-credits-strip">
                      <span>{t("settings.rateLimitsCredits")}</span>
                      <span className="cy-credits-value cy-tabular">
                        {snapshot.credits.unlimited
                          ? t("settings.rateLimitsUnlimited")
                          : snapshot.credits.balance || "—"}
                      </span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Usage Stats Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconActivity size={15} />
              </span>
              <h2 className="cy-page-card-title">{t("settings.usageTitle")}</h2>
            </div>
          </div>

          <div className="cy-kpi-grid">
            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">{t("settings.usageLifetime")}</span>
              <span
                className="cy-kpi-value cy-tabular"
                title={usageData?.summary?.lifetimeTokens?.toLocaleString()}
              >
                {formatCompactCount(usageData?.summary?.lifetimeTokens)}
              </span>
            </div>

            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">{t("settings.usagePeakDaily")}</span>
              <span
                className="cy-kpi-value cy-tabular"
                title={usageData?.summary?.peakDailyTokens?.toLocaleString()}
              >
                {formatCompactCount(usageData?.summary?.peakDailyTokens)}
              </span>
            </div>

            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">{t("settings.usageStreak")}</span>
              <span className="cy-kpi-value cy-tabular">
                {usageData?.summary?.currentStreakDays != null
                  ? usageData.summary.currentStreakDays
                  : "—"}
              </span>
            </div>

            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">
                {t("settings.usageLongestTurn")}
              </span>
              <span className="cy-kpi-value cy-tabular">
                {formatDurationSeconds(
                  usageData?.summary?.longestRunningTurnSec
                )}
              </span>
            </div>
          </div>

          {dailyBuckets.length > 0 && (
            <div className="cy-sparkline-box">
              <div className="cy-sparkline-head">
                <span className="cy-sparkline-title">
                  {t("settings.usageDailyChart")}
                </span>
                <span className="cy-sparkline-readout cy-mono cy-tabular">
                  {activeBucket
                    ? `${activeBucket.startDate} · ${activeBucket.tokens.toLocaleString()}`
                    : `${dailyBuckets.length}d`}
                </span>
              </div>

              <div
                className="cy-sparkline-bars"
                role="img"
                aria-label={t("settings.usageDailyChart")}
                onMouseLeave={() => setHoveredBucketIdx(null)}
              >
                {dailyBuckets.map((bucket, idx) => {
                  const pct =
                    maxDailyTokens > 0
                      ? Math.max(4, Math.round((bucket.tokens / maxDailyTokens) * 100))
                      : 4;
                  const isZero = !bucket.tokens;
                  return (
                    <button
                      key={bucket.startDate}
                      type="button"
                      className={cn(
                        "cy-sparkline-col",
                        hoveredBucketIdx === idx && "is-active"
                      )}
                      aria-label={`${bucket.startDate}: ${bucket.tokens.toLocaleString()}`}
                      title={`${bucket.startDate} · ${bucket.tokens.toLocaleString()}`}
                      onMouseEnter={() => setHoveredBucketIdx(idx)}
                      onFocus={() => setHoveredBucketIdx(idx)}
                      onBlur={() => setHoveredBucketIdx(null)}
                    >
                      <span
                        className={cn("cy-sparkline-bar", isZero && "is-zero")}
                        style={{ height: isZero ? "3px" : `${pct}%` }}
                      />
                    </button>
                  );
                })}
              </div>

              <div className="cy-sparkline-axis cy-mono">
                <span>{dailyBuckets[0]?.startDate || ""}</span>
                <span>
                  {dailyBuckets[dailyBuckets.length - 1]?.startDate || ""}
                </span>
              </div>
            </div>
          )}
        </section>
      </>
    );
  };

  /* ------------------------------------------------------------------------ */
  /* Section 2: Models & API                                                  */
  /* ------------------------------------------------------------------------ */

  const renderModelsSection = () => (
    <>
      <header className="cy-settings-section-header">
        <div>
          <h1 className="cy-settings-section-title">{t("models.title")}</h1>
          <p className="cy-settings-section-subtitle">{t("models.subtitle")}</p>
        </div>
        <button
          type="button"
          className="cy-btn cy-btn-sm"
          onClick={() => onOpenModelsModal(false)}
        >
          <IconExternalLink size={13} />
          <span>{bi("打开完整模型编辑器", "Open Full Models Editor")}</span>
        </button>
      </header>

      {/* ChatGPT Connection Card */}
      <section
        className={cn(
          "cy-models-card cy-chatgpt-card",
          connections?.chatgpt && "is-connected",
          isLoginPending && "is-pending"
        )}
      >
        <div className="cy-chatgpt-info">
          <div className="cy-chatgpt-title-row">
            <span className="cy-chatgpt-icon">
              <IconSparkles size={15} />
            </span>
            <h2 className="cy-models-section-title">
              {t("models.chatgptTitle")}
            </h2>
            <span
              className="cy-status-dot"
              data-tone={
                connections?.chatgpt
                  ? "done"
                  : isLoginPending
                    ? "active"
                    : "idle"
              }
            />
          </div>
          <p className="cy-models-section-desc" role="status">
            {connections?.chatgpt
              ? t("models.chatgptConnected")
              : isLoginPending
                ? t("models.chatgptPending")
                : t("models.chatgptIdle")}
          </p>
        </div>

        <div className="cy-chatgpt-actions">
          {isLoginPending ? (
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={modelsBusy}
              onClick={() => void handleChatGptAction("cancel")}
            >
              <IconRefresh size={13} className="cy-spin" />
              <span>{t("models.chatgptCancel")}</span>
            </button>
          ) : !connections?.chatgpt ? (
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              disabled={modelsBusy || !connections}
              onClick={() => void handleChatGptAction("start")}
            >
              <span>{t("models.chatgptLogin")}</span>
            </button>
          ) : (
            <span className="cy-pill" data-tone="done">
              <IconCheck size={11} />
              <span>{t("models.sourceChatgpt")}</span>
            </span>
          )}
        </div>
      </section>

      {/* Rust v1 Shared Model Services Card */}
      {hasV1Bridge && v1ServicesSupported && (
        <section className="cy-page-card" aria-label={t("v1.servicesTitle")}>
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconPlug size={15} />
              </span>
              <div>
                <div className="cy-page-card-title-row">
                  <h2 className="cy-page-card-title">{t("v1.servicesTitle")}</h2>
                  <span className="cy-pill cy-tabular">{v1Services.length}</span>
                </div>
                <p className="cy-page-card-desc">{t("v1.servicesDesc")}</p>
              </div>
            </div>

            {!svcAdding && !svcEditingId && (
              <div className="cy-page-card-actions">
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={modelsBusy}
                  onClick={startAddV1Service}
                >
                  <IconPlus size={13} />
                  <span>{t("v1.servicesAdd")}</span>
                </button>
              </div>
            )}
          </div>

          {(svcAdding || svcEditingId) && (
            <form
              className="cy-models-form cy-service-form"
              onSubmit={(e) => void handleSubmitV1Service(e)}
            >
              <div className="cy-models-form-grid">
                <label className="cy-field">
                  <span className="cy-field-label">{t("v1.servicesName")}</span>
                  <input
                    type="text"
                    className="cy-input"
                    required
                    maxLength={120}
                    placeholder="OpenAI / OpenRouter / Local vLLM"
                    value={svcDraft.name}
                    disabled={modelsBusy}
                    onChange={(e) =>
                      setSvcDraft((prev) => ({ ...prev, name: e.target.value }))
                    }
                  />
                </label>

                <label className="cy-field">
                  <span className="cy-field-label">{t("v1.servicesUrl")}</span>
                  <input
                    type="url"
                    className="cy-input cy-mono"
                    required
                    maxLength={2048}
                    placeholder="https://api.openai.com/v1"
                    value={svcDraft.url}
                    disabled={modelsBusy}
                    onChange={(e) =>
                      setSvcDraft((prev) => ({ ...prev, url: e.target.value }))
                    }
                  />
                </label>
              </div>

              <div className="cy-models-form-grid">
                <label className="cy-field">
                  <span className="cy-field-label-row">
                    <span className="cy-field-label">{t("v1.servicesApiKey")}</span>
                    {svcEditingId && svcEditingHasKey && !svcDraft.clear_secret && (
                      <span className="cy-pill cy-credential-pill" data-tone="done">
                        <IconKey size={10} />
                        <span>DPAPI</span>
                      </span>
                    )}
                  </span>
                  <div className="cy-input-secret-wrap">
                    <input
                      type={svcShowKey ? "text" : "password"}
                      className="cy-input cy-mono cy-input-secret"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={4096}
                      placeholder={
                        svcEditingId && svcEditingHasKey
                          ? bi("留空以保留已加密密钥", "Leave blank to keep stored key")
                          : "sk-..."
                      }
                      value={svcDraft.api_key}
                      disabled={modelsBusy || svcDraft.clear_secret}
                      onChange={(e) =>
                        setSvcDraft((prev) => ({ ...prev, api_key: e.target.value }))
                      }
                    />
                    <button
                      type="button"
                      className="cy-icon-btn cy-input-secret-toggle"
                      aria-label={
                        svcShowKey ? t("models.formHideKey") : t("models.formShowKey")
                      }
                      onClick={() => setSvcShowKey((v) => !v)}
                    >
                      {svcShowKey ? <IconEyeOff size={15} /> : <IconEye size={15} />}
                    </button>
                  </div>
                </label>

                <label className="cy-field">
                  <span className="cy-field-label">{t("v1.servicesApiKeyEnv")}</span>
                  <input
                    type="text"
                    className="cy-input cy-mono"
                    maxLength={128}
                    placeholder="OPENAI_API_KEY"
                    value={svcDraft.api_key_env}
                    disabled={modelsBusy}
                    onChange={(e) =>
                      setSvcDraft((prev) => ({
                        ...prev,
                        api_key_env: e.target.value,
                      }))
                    }
                  />
                </label>
              </div>

              {svcEditingId && svcEditingHasKey && (
                <label className="cy-checkbox-row">
                  <input
                    type="checkbox"
                    checked={svcDraft.clear_secret}
                    disabled={modelsBusy}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setSvcDraft((prev) => ({
                        ...prev,
                        clear_secret: checked,
                        api_key: checked ? "" : prev.api_key,
                      }));
                    }}
                  />
                  <span>
                    {bi("清除已存储的加密 API Key", "Clear stored encrypted API key")}
                  </span>
                </label>
              )}

              <div className="cy-models-form-actions">
                <div className="cy-models-form-actions-right">
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost cy-btn-sm"
                    disabled={modelsBusy}
                    onClick={closeV1ServiceForm}
                  >
                    {t("app.cancel")}
                  </button>
                  <button
                    type="submit"
                    className="cy-btn cy-btn-primary cy-btn-sm"
                    disabled={modelsBusy}
                  >
                    {modelsBusy && <IconRefresh size={12} className="cy-spin" />}
                    <span>{modelsBusy ? t("app.saving") : t("app.save")}</span>
                  </button>
                </div>
              </div>
            </form>
          )}

          {v1Services.length === 0 && !svcAdding ? (
            <div className="cy-page-empty-box">
              <p>{t("v1.servicesEmpty")}</p>
            </div>
          ) : (
            <div className="cy-service-list">
              {v1Services.map((svc) => {
                const linkedCount = v1LinkedCountByService.get(svc.id) || 0;
                const isSvcRemoving = svcRemovingId === svc.id;
                const isDiscovering = svcDiscoveringId === svc.id;
                const discovered = svcDiscovered[svc.id];
                const isDiscoverOpen =
                  svcExpandedDiscoverId === svc.id && Boolean(discovered);
                const filteredDiscovered = discovered
                  ? discovered.models.filter((item) =>
                      !svcDiscoverFilter.trim()
                        ? true
                        : item.id
                            .toLowerCase()
                            .includes(svcDiscoverFilter.trim().toLowerCase())
                    )
                  : [];

                return (
                  <div
                    key={svc.id}
                    className={cn(
                      "cy-service-item",
                      svcEditingId === svc.id && "is-editing"
                    )}
                  >
                    <div className="cy-service-top">
                      <div className="cy-service-info">
                        <div className="cy-custom-model-name-row">
                          <span className="cy-custom-model-name">{svc.name}</span>
                          {svc.encrypted_key && (
                            <span className="cy-pill" data-tone="done">
                              <IconKey size={10} />
                              <span>DPAPI</span>
                            </span>
                          )}
                          {svc.api_key_env && (
                            <span className="cy-pill cy-mono" data-tone="active">
                              {svc.api_key_env}
                            </span>
                          )}
                          <span className="cy-pill cy-tabular">
                            {t("v1.servicesLinkedModels", { count: linkedCount })}
                          </span>
                        </div>
                        <div
                          className="cy-custom-model-endpoint cy-mono"
                          title={svc.url}
                        >
                          {svc.url}
                        </div>
                      </div>

                      <div className="cy-custom-model-actions">
                        {isSvcRemoving ? (
                          <>
                            <button
                              type="button"
                              className="cy-btn cy-btn-ghost cy-btn-sm"
                              disabled={modelsBusy}
                              onClick={() => setSvcRemovingId(null)}
                            >
                              {t("app.cancel")}
                            </button>
                            <button
                              type="button"
                              className="cy-btn cy-btn-danger cy-btn-sm"
                              disabled={modelsBusy}
                              onClick={() => void handleDeleteV1Service(svc.id)}
                            >
                              <IconTrash size={12} />
                              <span>{t("models.confirmDelete")}</span>
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="cy-btn cy-btn-sm"
                              disabled={modelsBusy || isDiscovering}
                              onClick={() => void handleDiscoverV1Service(svc)}
                            >
                              <IconRefresh
                                size={12}
                                className={isDiscovering ? "cy-spin" : undefined}
                              />
                              <span>
                                {isDiscovering
                                  ? t("v1.servicesDiscovering")
                                  : t("v1.servicesDiscover")}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="cy-icon-btn"
                              disabled={modelsBusy}
                              aria-label={`${t("models.editModel")} ${svc.name}`}
                              title={t("models.editModel")}
                              onClick={() => startEditV1Service(svc)}
                            >
                              <IconEdit size={13} />
                            </button>
                            <button
                              type="button"
                              className="cy-icon-btn cy-model-del-btn"
                              disabled={modelsBusy}
                              aria-label={`${t("app.delete")} ${svc.name}`}
                              title={t("app.delete")}
                              onClick={() => setSvcRemovingId(svc.id)}
                            >
                              <IconTrash size={13} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {isDiscoverOpen && discovered && (
                      <div className="cy-discover-panel">
                        <div className="cy-discover-toolbar">
                          <div className="cy-input-icon-wrap cy-discover-search">
                            <IconSearch size={13} className="cy-input-leading-icon" />
                            <input
                              type="text"
                              className="cy-input cy-input-with-icon"
                              placeholder={t("monitor.filterPlaceholder")}
                              value={svcDiscoverFilter}
                              onChange={(e) => setSvcDiscoverFilter(e.target.value)}
                            />
                            {svcDiscoverFilter && (
                              <button
                                type="button"
                                className="cy-input-clear-btn"
                                aria-label={t("app.close")}
                                onClick={() => setSvcDiscoverFilter("")}
                              >
                                <IconX size={11} />
                              </button>
                            )}
                          </div>

                          <select
                            className="cy-select cy-discover-wire-select"
                            aria-label={t("models.formProtocol")}
                            value={svcDiscoverWire}
                            onChange={(e) =>
                              setSvcDiscoverWire(e.target.value as V1Wire)
                            }
                          >
                            <option value="chat_completions">Chat Completions</option>
                            <option value="responses">Responses</option>
                          </select>

                          <button
                            type="button"
                            className="cy-icon-btn"
                            aria-label={t("app.collapse")}
                            onClick={() => setSvcExpandedDiscoverId(null)}
                          >
                            <IconX size={13} />
                          </button>
                        </div>

                        {filteredDiscovered.length === 0 ? (
                          <div className="cy-discover-empty">
                            {t("monitor.emptySearch")}
                          </div>
                        ) : (
                          <div className="cy-discover-list">
                            {filteredDiscovered.map((dm) => {
                              const regKey = `${svc.id}::${dm.id}`;
                              const isRegistering = svcRegisteringKey === regKey;
                              const isRegistered = dm.registered_model_ids.length > 0;
                              return (
                                <div key={dm.id} className="cy-discover-row">
                                  <div className="cy-discover-row-id">
                                    <span className="cy-mono" title={dm.id}>
                                      {dm.id}
                                    </span>
                                    {isRegistered && (
                                      <span className="cy-pill" data-tone="done">
                                        <IconCheck size={10} />
                                        <span>{t("v1.servicesRegistered")}</span>
                                      </span>
                                    )}
                                  </div>
                                  <button
                                    type="button"
                                    className="cy-btn cy-btn-sm"
                                    disabled={isRegistering}
                                    onClick={() =>
                                      void handleRegisterV1Discovered(svc, dm.id)
                                    }
                                  >
                                    {isRegistering ? (
                                      <IconRefresh size={11} className="cy-spin" />
                                    ) : (
                                      <IconPlus size={11} />
                                    )}
                                    <span>{t("v1.servicesRegisterModel")}</span>
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Summary Model & Auto Toggle Card */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <h2 className="cy-page-card-title">
              {t("models.summarySectionTitle")}
            </h2>
            <p className="cy-page-card-desc">{t("models.summarySectionDesc")}</p>
          </div>
          {summarySaved && (
            <span className="cy-pill" data-tone="done" role="status">
              <IconCheck size={11} />
              {t("models.savedBadge")}
            </span>
          )}
        </div>

        {hasV1Bridge ? (
          <>
            <select
              className="cy-select"
              value={v1Summary.model_id || ""}
              disabled={modelsBusy}
              aria-label={t("models.summarySectionTitle")}
              onChange={(e) =>
                void handleUpdateV1Summary({
                  model_id: e.target.value || null,
                  automatic: v1Summary.automatic,
                })
              }
            >
              <option value="">{t("models.summaryAuto")}</option>
              {v1Summary.model_id &&
                !v1ModelsList.some((m) => m.id === v1Summary.model_id) && (
                  <option value={v1Summary.model_id} disabled>
                    {t("models.unavailableModel", { id: v1Summary.model_id })}
                  </option>
                )}
              {v1ModelsList.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {`${entry.spec.name} (${entry.spec.model})`}
                </option>
              ))}
            </select>

            <div className="cy-summary-auto-row">
              <span className="cy-summary-auto-label">
                <IconSparkles size={13} />
                <span>{t("v1.summaryAutoToggle")}</span>
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={v1Summary.automatic}
                aria-label={t("v1.summaryAutoToggle")}
                className="cy-switch cy-switch-sm"
                disabled={modelsBusy}
                onClick={() =>
                  void handleUpdateV1Summary({
                    model_id: v1Summary.model_id,
                    automatic: !v1Summary.automatic,
                  })
                }
              >
                <span className="cy-switch-thumb" />
              </button>
            </div>
          </>
        ) : (
          <select
            className="cy-select"
            value={summaryModel}
            disabled={modelsBusy || !connections}
            aria-label={t("models.summarySectionTitle")}
            onChange={(e) => void handleSummaryModelChange(e.target.value)}
          >
            <option value="">{t("models.summaryAuto")}</option>
            {summaryModel &&
              !preferenceModels.some((entry) => entry.id === summaryModel) && (
                <option value={summaryModel} disabled>
                  {t("models.unavailableModel", { id: summaryModel })}
                </option>
              )}
            {preferenceModels.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        )}
      </section>

      {/* 5-Slot Model Preferences Card (shown when legacy preferenceModels exist) */}
      {preferenceModels.length > 0 && (
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div>
              <h2 className="cy-page-card-title">
                {t("models.preferencesTitle")}
              </h2>
              <p className="cy-page-card-desc">{t("models.preferencesDesc")}</p>
            </div>
          </div>

          <div className="cy-pref-slots">
            {preferenceSlots.map((id, index) => (
              <label key={index} className="cy-pref-row">
                <span
                  className={cn(
                    "cy-pref-rank",
                    index === 0 && "is-primary",
                    "cy-tabular"
                  )}
                >
                  {t("models.prioritySlot", { index: index + 1 })}
                </span>
                <select
                  className="cy-select"
                  value={id ?? ""}
                  disabled={
                    modelsBusy || !connections || (!preferenceModels.length && !id)
                  }
                  onChange={(e) =>
                    updatePreferenceSlot(index, e.target.value || null)
                  }
                >
                  <option value="">{t("models.unset")}</option>
                  {id && !preferenceModels.some((entry) => entry.id === id) && (
                    <option value={id}>
                      {t("models.unavailableModel", { id })}
                    </option>
                  )}
                  {preferenceModels.map((entry) => {
                    const sourceLabel =
                      entry.source === "openai"
                        ? connections?.chatgpt
                          ? t("models.sourceChatgpt")
                          : t("models.sourceOpenai")
                        : t("models.sourceApi");
                    return (
                      <option
                        key={entry.id}
                        value={entry.id}
                        disabled={
                          entry.id !== id && preferenceSlots.includes(entry.id)
                        }
                      >
                        {`${entry.name} · ${sourceLabel}`}
                      </option>
                    );
                  })}
                </select>
              </label>
            ))}
          </div>

          <div className="cy-models-card-footer">
            {preferenceSaved && (
              <span className="cy-pill" data-tone="done" role="status">
                <IconCheck size={11} />
                {t("models.savedBadge")}
              </span>
            )}
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              disabled={modelsBusy || !connections || !preferencesChanged}
              onClick={() => void handleSavePreferences()}
            >
              {t("models.savePreferences")}
            </button>
          </div>
        </section>
      )}

      {/* Registered Models List (Rust v1 Catalog with Test Probe, Capabilities & Overrides) */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div className="cy-page-card-title-row">
            <h2 className="cy-page-card-title">
              {t("models.customModelsTitle")}
            </h2>
            <span className="cy-pill cy-tabular">
              {hasV1Bridge ? v1ModelsList.length : customModels.length}
            </span>
          </div>

          <div className="cy-page-card-actions">
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              onClick={() => onOpenModelsModal(true)}
            >
              <IconPlus size={13} />
              <span>{t("models.addApiButton")}</span>
            </button>
          </div>
        </div>

        {hasV1Bridge ? (
          v1ModelsList.length === 0 ? (
            <div className="cy-page-empty-box">
              <p>{t("models.customModelsEmpty")}</p>
            </div>
          ) : (
            <div className="cy-custom-model-list">
              {v1ModelsList.map((model) => {
                const protocolLabel =
                  model.spec.wire === "chat_completions"
                    ? "Chat Completions"
                    : "Responses";
                const contextLabel = formatCompactTokens(model.spec.context_tokens);
                const linkedSvc = model.service_id
                  ? v1ServicesById.get(model.service_id)
                  : undefined;
                const isRemoving = removingModelId === model.id;
                const isProbing = v1ProbingModelId === model.id;
                const isCapsOpen = v1OpenCapsId === model.id;
                const caps = v1CapsByModel[model.id];
                const isLoadingCaps = v1LoadingCapsId === model.id;
                const isProbingCaps = v1ProbingCapsId === model.id;
                const features = v1ModelFeatureKeys(model);

                return (
                  <div key={model.id} className="cy-custom-model-item">
                    <div className="cy-custom-model-top">
                      <div className="cy-custom-model-info">
                        <div className="cy-custom-model-name-row">
                          <span className="cy-custom-model-name">
                            {model.spec.name}
                          </span>
                          <span className="cy-pill cy-protocol-pill">
                            {protocolLabel}
                          </span>
                          {linkedSvc && (
                            <span className="cy-pill" data-tone="active">
                              <IconPlug size={10} />
                              <span>{linkedSvc.name}</span>
                            </span>
                          )}
                          {!linkedSvc && model.encrypted_key && (
                            <span className="cy-pill" data-tone="done">
                              <IconKey size={10} />
                              <span>DPAPI</span>
                            </span>
                          )}
                          {!linkedSvc && model.spec.api_key_env && (
                            <span className="cy-pill cy-mono">
                              {model.spec.api_key_env}
                            </span>
                          )}
                          {v1ProbePassedId === model.id && (
                            <span className="cy-pill" data-tone="done" role="status">
                              <IconCheck size={10} />
                              <span>{t("v1.probeModelOk")}</span>
                            </span>
                          )}
                        </div>

                        <div className="cy-custom-model-endpoint cy-mono">
                          <span className="cy-custom-model-id">
                            {model.spec.model}
                          </span>
                          <span className="cy-meta-sep" aria-hidden="true">
                            ·
                          </span>
                          <span title={model.spec.url}>{model.spec.url}</span>
                        </div>

                        <div className="cy-custom-model-tags">
                          {contextLabel && (
                            <span className="cy-model-tag cy-tabular">
                              <IconLayers size={11} />
                              <span>{contextLabel}</span>
                            </span>
                          )}
                          {model.spec.image_input && (
                            <span className="cy-model-tag is-vision">
                              <IconImage size={11} />
                              <span>{t("models.formVision")}</span>
                            </span>
                          )}
                          {model.spec.input_price != null && (
                            <span className="cy-model-tag cy-tabular">
                              {`↓ $${formatPriceTag(model.spec.input_price)}/1M`}
                            </span>
                          )}
                          {model.spec.output_price != null && (
                            <span className="cy-model-tag cy-tabular">
                              {`↑ $${formatPriceTag(model.spec.output_price)}/1M`}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="cy-custom-model-actions">
                        {isRemoving ? (
                          <>
                            <button
                              type="button"
                              className="cy-btn cy-btn-ghost cy-btn-sm"
                              disabled={modelsBusy}
                              onClick={() => setRemovingModelId(null)}
                            >
                              {t("app.cancel")}
                            </button>
                            <button
                              type="button"
                              className="cy-btn cy-btn-danger cy-btn-sm"
                              disabled={modelsBusy}
                              onClick={() =>
                                void handleRemoveCustomModel(model.id)
                              }
                            >
                              <IconTrash size={12} />
                              <span>{t("models.confirmDelete")}</span>
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="cy-btn cy-btn-sm"
                              disabled={modelsBusy || isProbing}
                              onClick={() => void handleProbeV1Model(model.id)}
                            >
                              {isProbing ? (
                                <IconRefresh size={12} className="cy-spin" />
                              ) : (
                                <IconZap size={12} />
                              )}
                              <span>{t("v1.probeModelBtn")}</span>
                            </button>
                            {v1CapsSupported && (
                              <button
                                type="button"
                                className={cn(
                                  "cy-btn cy-btn-sm",
                                  isCapsOpen && "is-active-cap-btn"
                                )}
                                aria-expanded={isCapsOpen}
                                disabled={modelsBusy}
                                onClick={() =>
                                  void handleToggleV1CapsDrawer(model.id)
                                }
                              >
                                <IconActivity size={12} />
                                <span>{bi("能力", "Caps")}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="cy-btn cy-btn-sm"
                              disabled={modelsBusy}
                              aria-label={`${t("models.editModel")} ${model.spec.name}`}
                              onClick={() => onOpenModelsModal(false, model.id)}
                            >
                              <IconEdit size={12} />
                              <span>{t("models.editModel")}</span>
                            </button>
                            <button
                              type="button"
                              className="cy-icon-btn cy-model-del-btn"
                              disabled={modelsBusy}
                              aria-label={`${t("app.delete")} ${model.spec.name}`}
                              title={t("app.delete")}
                              onClick={() => setRemovingModelId(model.id)}
                            >
                              <IconTrash size={13} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {v1CapsSupported && (
                      <div
                        className="cy-accordion-body"
                        data-open={isCapsOpen ? "true" : "false"}
                      >
                        <div className="cy-accordion-inner">
                          {isCapsOpen && (
                            <div className="cy-cap-drawer">
                              <div className="cy-cap-drawer-head">
                                <span className="cy-cap-drawer-title">
                                  <IconShield size={13} />
                                  <span>{t("v1.capTitle")}</span>
                                </span>
                                <button
                                  type="button"
                                  className="cy-btn cy-btn-primary cy-btn-sm"
                                  disabled={isProbingCaps || isLoadingCaps}
                                  onClick={() => void handleProbeV1Caps(model.id)}
                                >
                                  <IconRefresh
                                    size={12}
                                    className={isProbingCaps ? "cy-spin" : undefined}
                                  />
                                  <span>
                                    {isProbingCaps
                                      ? t("v1.capProbing")
                                      : t("v1.capProbeAll")}
                                  </span>
                                </button>
                              </div>

                              {isLoadingCaps && !caps ? (
                                <div className="cy-cap-loading">
                                  <IconRefresh size={13} className="cy-spin" />
                                  <span>{t("app.loading")}</span>
                                </div>
                              ) : (
                                <div className="cy-cap-grid">
                                  {features.map((feat) => {
                                    const overrideVal = caps?.overrides?.[feat];
                                    const check = caps?.checks?.[feat];
                                    let stateKey:
                                      | "override-allow"
                                      | "override-deny"
                                      | "verified"
                                      | "failed"
                                      | "pending" = "pending";
                                    let statusLabel = t("v1.capStatusPending");
                                    if (overrideVal === true) {
                                      stateKey = "override-allow";
                                      statusLabel = t("v1.capStatusOverrideAllow");
                                    } else if (overrideVal === false) {
                                      stateKey = "override-deny";
                                      statusLabel = t("v1.capStatusOverrideDeny");
                                    } else if (check?.status === "verified") {
                                      stateKey = "verified";
                                      statusLabel = t("v1.capStatusVerified");
                                    } else if (check?.status === "failed") {
                                      stateKey = "failed";
                                      statusLabel = t("v1.capStatusFailed");
                                    }

                                    const isSavingThis =
                                      v1SavingOverrideKey === `${model.id}::${feat}`;
                                    const tooltip = check?.detail
                                      ? `${statusLabel} — ${check.detail}`
                                      : statusLabel;

                                    return (
                                      <div key={feat} className="cy-cap-row">
                                        <div className="cy-cap-row-left">
                                          <span className="cy-cap-feature-name">
                                            {v1CapFeatureLabel(feat)}
                                          </span>
                                          <span
                                            className="cy-cap-badge"
                                            data-cap-state={stateKey}
                                            title={tooltip}
                                          >
                                            {statusLabel}
                                          </span>
                                        </div>

                                        <div className="cy-cap-controls">
                                          <button
                                            type="button"
                                            className={cn(
                                              "cy-cap-ctrl-btn",
                                              overrideVal === true && "is-allow"
                                            )}
                                            disabled={isSavingThis || isProbingCaps}
                                            title={t("v1.capStatusOverrideAllow")}
                                            onClick={() =>
                                              void handleSetV1CapOverride(
                                                model.id,
                                                feat,
                                                overrideVal === true ? null : true
                                              )
                                            }
                                          >
                                            <IconCheck size={11} />
                                          </button>
                                          <button
                                            type="button"
                                            className={cn(
                                              "cy-cap-ctrl-btn",
                                              overrideVal === false && "is-deny"
                                            )}
                                            disabled={isSavingThis || isProbingCaps}
                                            title={t("v1.capStatusOverrideDeny")}
                                            onClick={() =>
                                              void handleSetV1CapOverride(
                                                model.id,
                                                feat,
                                                overrideVal === false ? null : false
                                              )
                                            }
                                          >
                                            <IconX size={11} />
                                          </button>
                                          {overrideVal !== undefined && (
                                            <button
                                              type="button"
                                              className="cy-cap-clear-btn"
                                              disabled={isSavingThis || isProbingCaps}
                                              title={t("v1.capClearOverride")}
                                              onClick={() =>
                                                void handleSetV1CapOverride(
                                                  model.id,
                                                  feat,
                                                  null
                                                )
                                              }
                                            >
                                              {t("v1.capClearOverride")}
                                            </button>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : customModels.length === 0 ? (
          <div className="cy-page-empty-box">
            <p>{t("models.customModelsEmpty")}</p>
          </div>
        ) : (
          <div className="cy-custom-model-list">
            {customModels.map((model) => {
              const protocolLabel =
                model.protocol === "chat_completions"
                  ? "Chat Completions"
                  : "Responses";
              const contextLabel = formatCompactTokens(model.context_window);
              const isRemoving = removingModelId === model.id;

              return (
                <div key={model.id} className="cy-custom-model-item">
                  <div className="cy-custom-model-top">
                    <div className="cy-custom-model-info">
                      <div className="cy-custom-model-name-row">
                        <span className="cy-custom-model-name">
                          {model.name}
                        </span>
                        <span className="cy-pill cy-protocol-pill">
                          {protocolLabel}
                        </span>
                      </div>

                      <div className="cy-custom-model-endpoint cy-mono">
                        <span className="cy-custom-model-id">{model.model}</span>
                        <span className="cy-meta-sep" aria-hidden="true">
                          ·
                        </span>
                        <span title={model.url}>{model.url}</span>
                      </div>

                      <div className="cy-custom-model-tags">
                        {contextLabel && (
                          <span className="cy-model-tag cy-tabular">
                            <IconLayers size={11} />
                            <span>{contextLabel}</span>
                          </span>
                        )}
                        {model.vision && (
                          <span className="cy-model-tag is-vision">
                            <IconImage size={11} />
                            <span>{t("models.formVision")}</span>
                          </span>
                        )}
                        {model.input_price != null && (
                          <span className="cy-model-tag cy-tabular">
                            {`↓ $${formatPriceTag(model.input_price)}/1M`}
                          </span>
                        )}
                        {model.output_price != null && (
                          <span className="cy-model-tag cy-tabular">
                            {`↑ $${formatPriceTag(model.output_price)}/1M`}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="cy-custom-model-actions">
                      {isRemoving ? (
                        <>
                          <button
                            type="button"
                            className="cy-btn cy-btn-ghost cy-btn-sm"
                            disabled={modelsBusy}
                            onClick={() => setRemovingModelId(null)}
                          >
                            {t("app.cancel")}
                          </button>
                          <button
                            type="button"
                            className="cy-btn cy-btn-danger cy-btn-sm"
                            disabled={modelsBusy}
                            onClick={() =>
                              void handleRemoveCustomModel(model.id)
                            }
                          >
                            <IconTrash size={12} />
                            <span>{t("models.confirmDelete")}</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="cy-btn cy-btn-sm"
                            disabled={modelsBusy}
                            aria-label={`${t("models.editModel")} ${model.name}`}
                            onClick={() => onOpenModelsModal(false, model.id)}
                          >
                            <IconEdit size={12} />
                            <span>{t("models.editModel")}</span>
                          </button>
                          <button
                            type="button"
                            className="cy-btn cy-btn-ghost cy-btn-sm cy-model-del-btn"
                            disabled={modelsBusy}
                            onClick={() => setRemovingModelId(model.id)}
                          >
                            <IconTrash size={12} />
                            <span>{t("app.delete")}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </>
  );

  /* ------------------------------------------------------------------------ */
  /* Section 3: General & Appearance                                          */
  /* ------------------------------------------------------------------------ */

  const renderGeneralSection = () => {
    const themeOptions: Array<{
      value: ThemePreference;
      label: string;
      icon: React.ReactNode;
    }> = [
      { value: "dark", label: t("app.themeDark"), icon: <IconMoon size={13} /> },
      { value: "light", label: t("app.themeLight"), icon: <IconSun size={13} /> },
      {
        value: "system",
        label: t("app.themeSystem"),
        icon: <IconSliders size={13} />,
      },
    ];

    const langOptions: Array<{ value: LocalePreference; label: string }> = [
      { value: "zh-CN", label: t("app.langZh") },
      { value: "en-US", label: t("app.langEn") },
      { value: "system", label: t("app.langSystem") },
    ];

    const scaleOptions: Array<{ value: UiScale; label: string }> = [
      { value: "compact", label: t("settings.scaleCompact") },
      { value: "default", label: t("settings.scaleDefault") },
      { value: "comfortable", label: t("settings.scaleComfortable") },
    ];

    const densityOptions: Array<{ value: ChatDensity; label: string }> = [
      { value: "compact", label: t("settings.densityCompact") },
      { value: "default", label: t("settings.densityDefault") },
      { value: "relaxed", label: t("settings.densityRelaxed") },
    ];

    const shortcuts: Array<{ label: string; keys: string[] }> = [
      { label: t("settings.shortcutCommandPalette"), keys: ["Ctrl", "K"] },
      { label: t("settings.shortcutSearchChat"), keys: ["Ctrl", "F"] },
      { label: t("settings.shortcutNewChat"), keys: ["Ctrl", "N"] },
      { label: t("settings.shortcutToggleSidebar"), keys: ["Ctrl", "B"] },
      { label: t("settings.shortcutToggleWorkspace"), keys: ["Ctrl", "J"] },
      { label: t("settings.shortcutSwitchPages"), keys: ["Ctrl", "1–8"] },
      { label: t("settings.shortcutSettings"), keys: ["Ctrl", ","] },
      { label: t("settings.shortcutSend"), keys: ["Enter"] },
      { label: t("settings.shortcutNewline"), keys: ["Shift", "Enter"] },
    ];

    return (
      <>
        <header className="cy-settings-section-header">
          <div>
            <h1 className="cy-settings-section-title">
              {t("settings.navGeneral")}
            </h1>
            <p className="cy-settings-section-subtitle">
              {t("settings.generalAppearanceTitle")}
            </p>
          </div>
        </header>

        {/* Visual Theme & Language Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconSun size={15} />
              </span>
              <h2 className="cy-page-card-title">{t("settings.themeLabel")}</h2>
            </div>
          </div>

          <div
            className="cy-theme-grid"
            role="radiogroup"
            aria-label={t("settings.themeLabel")}
          >
            {themeOptions.map((opt) => {
              const selected = themePref === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={cn("cy-theme-card", selected && "is-selected")}
                  onClick={() => onChangeTheme(opt.value)}
                >
                  {opt.value === "system" ? (
                    <div className="cy-theme-preview cy-theme-preview-system">
                      <div className="cy-theme-preview-half is-dark">
                        <span className="cy-theme-preview-dot" />
                        <span
                          className="cy-theme-preview-line"
                          style={{ background: "rgba(255,255,255,0.16)" }}
                        />
                        <span className="cy-theme-preview-line is-accent" />
                      </div>
                      <div className="cy-theme-preview-half is-light">
                        <span
                          className="cy-theme-preview-dot"
                          style={{ background: "#0ea66e" }}
                        />
                        <span
                          className="cy-theme-preview-line"
                          style={{ background: "rgba(16,22,38,0.16)" }}
                        />
                        <span className="cy-theme-preview-line is-accent" />
                      </div>
                    </div>
                  ) : (
                    <div
                      className={cn(
                        "cy-theme-preview",
                        opt.value === "dark"
                          ? "cy-theme-preview-dark"
                          : "cy-theme-preview-light"
                      )}
                    >
                      <div className="cy-theme-preview-sidebar">
                        <span className="cy-theme-preview-dot" />
                        <span className="cy-theme-preview-line" />
                        <span className="cy-theme-preview-line is-short" />
                      </div>
                      <div className="cy-theme-preview-main">
                        <span className="cy-theme-preview-line" />
                        <span className="cy-theme-preview-line is-short" />
                        <span className="cy-theme-preview-line is-accent" />
                      </div>
                    </div>
                  )}

                  <div className="cy-theme-card-foot">
                    <span className="cy-theme-card-label">
                      {opt.icon}
                      <span>{opt.label}</span>
                    </span>
                    {selected && (
                      <span className="cy-theme-check" aria-hidden="true">
                        <IconCheck size={11} />
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="cy-setting-list cy-settings-appearance-rows">
            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <span className="cy-setting-label">
                  {t("settings.languageLabel")}
                </span>
              </div>
              <div
                className="cy-lang-pills"
                role="radiogroup"
                aria-label={t("settings.languageLabel")}
              >
                {langOptions.map((opt) => {
                  const active = preference === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={cn("cy-lang-pill", active && "is-active")}
                      onClick={() => setPreference(opt.value)}
                    >
                      <IconLanguages size={13} />
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <span className="cy-setting-label">
                  {t("settings.uiScaleLabel")}
                </span>
              </div>
              <div
                className="cy-settings-segmented"
                role="radiogroup"
                aria-label={t("settings.uiScaleLabel")}
              >
                {scaleOptions.map((opt, idx) => {
                  const active = activeUiScale === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={cn(
                        "cy-settings-seg-btn",
                        active && "is-active"
                      )}
                      onClick={() => handleSelectUiScale(opt.value)}
                      onKeyDown={(e) =>
                        handleRadioKeyDown(
                          e,
                          scaleOptions,
                          idx,
                          handleSelectUiScale
                        )
                      }
                    >
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <span className="cy-setting-label">
                  {t("settings.chatDensityLabel")}
                </span>
              </div>
              <div
                className="cy-settings-segmented"
                role="radiogroup"
                aria-label={t("settings.chatDensityLabel")}
              >
                {densityOptions.map((opt, idx) => {
                  const active = activeChatDensity === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={cn(
                        "cy-settings-seg-btn",
                        active && "is-active"
                      )}
                      onClick={() => handleSelectChatDensity(opt.value)}
                      onKeyDown={(e) =>
                        handleRadioKeyDown(
                          e,
                          densityOptions,
                          idx,
                          handleSelectChatDensity
                        )
                      }
                    >
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        {/* Desktop Behavior Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconSliders size={15} />
              </span>
              <h2 className="cy-page-card-title">{t("settings.trayTitle")}</h2>
            </div>
          </div>

          <div className="cy-settings-toggle-stack">
            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <span id="cy-tray-label" className="cy-setting-label">
                  {t("settings.trayCloseToTray")}
                </span>
                <span className="cy-setting-desc">
                  {t("settings.trayCloseToTrayDesc")}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={closeToTray}
                aria-labelledby="cy-tray-label"
                className="cy-switch"
                disabled={prefsBusy}
                onClick={() => void handleToggleCloseToTray()}
              >
                <span className="cy-switch-thumb" />
              </button>
            </div>

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <span
                  id="cy-notif-label"
                  className="cy-setting-label cy-setting-label-with-icon"
                >
                  <IconBell size={14} className="cy-setting-label-icon" />
                  <span>{t("settings.notificationsEnabled")}</span>
                </span>
                <span className="cy-setting-desc">
                  {t("settings.notificationsEnabledDesc")}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={notificationsEnabled}
                aria-labelledby="cy-notif-label"
                className="cy-switch"
                disabled={prefsBusy}
                onClick={() => void handleToggleNotifications()}
              >
                <span className="cy-switch-thumb" />
              </button>
            </div>
          </div>
        </section>

        {/* Keyboard Shortcuts Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconCommand size={15} />
              </span>
              <h2 className="cy-page-card-title">
                {t("settings.shortcutsTitle")}
              </h2>
            </div>
          </div>

          <div className="cy-shortcuts-table">
            {shortcuts.map((row) => (
              <div key={row.keys.join("+")} className="cy-shortcut-row">
                <span>{row.label}</span>
                <span className="cy-kbd-group">
                  {row.keys.map((k, idx) => (
                    <React.Fragment key={`${k}-${idx}`}>
                      {idx > 0 && <span className="cy-kbd-plus">+</span>}
                      <kbd className="cy-kbd">{k}</kbd>
                    </React.Fragment>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </section>
      </>
    );
  };

  /* ------------------------------------------------------------------------ */
  /* Section 4: Sandbox & Permissions                                         */
  /* ------------------------------------------------------------------------ */

  const renderPermissionsSection = () => {
    const approvalPolicy = readStringConfig(
      nativeConfig,
      "approval_policy",
      "on-request"
    );
    const rawReviewer = readStringConfig(
      nativeConfig,
      "approvals_reviewer",
      "user"
    );
    const approvalsReviewer =
      rawReviewer === "guardian_subagent" ? "auto_review" : rawReviewer;
    const sandboxMode = readStringConfig(
      nativeConfig,
      "sandbox_mode",
      "workspace-write"
    );
    const serviceTier = readStringConfig(nativeConfig, "service_tier", "");
    const reasoningEffort = readStringConfig(
      nativeConfig,
      "model_reasoning_effort",
      ""
    );
    const reasoningSummary = readStringConfig(
      nativeConfig,
      "model_reasoning_summary",
      "auto"
    );
    const webSearch = readStringConfig(nativeConfig, "web_search", "cached");

    const disabledControls = !nativeReady || savingConfigKey !== null;

    const sandboxStatus = sandboxReadiness?.status ?? null;
    const sandboxTone =
      sandboxStatus === "ready"
        ? "done"
        : sandboxStatus === "notConfigured" || sandboxStatus === "updateRequired"
          ? "warn"
          : "idle";
    const sandboxLabel =
      sandboxStatus === "ready"
        ? t("settings.winSandboxReady")
        : sandboxStatus === "updateRequired"
          ? t("settings.winSandboxUpdateRequired")
          : sandboxStatus === "notConfigured"
            ? t("settings.winSandboxNotConfigured")
            : t("status.unknown");

    const activeRequirementEntries = configRequirements
      ? Object.entries(configRequirements).filter(
          ([, val]) => val !== null && val !== undefined
        )
      : [];

    const rawLineCount = rawConfigContent
      ? rawConfigContent.split(/\r?\n/).length
      : 0;

    return (
      <>
        <header className="cy-settings-section-header">
          <div>
            <h1 className="cy-settings-section-title">
              {t("settings.navPermissions")}
            </h1>
            <p className="cy-settings-section-subtitle">
              {t("settings.permissionsTitle")}
            </p>
          </div>
          {nativeReady && (
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={permissionsLoading}
              onClick={() => void loadPermissionsSection()}
            >
              <IconRefresh
                size={13}
                className={permissionsLoading ? "cy-spin" : undefined}
              />
              <span>{t("agentsPage.refresh")}</span>
            </button>
          )}
        </header>

        {renderOfflineBanner()}

        {/* config.toml Execution Policy Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconShield size={15} />
              </span>
              <h2 className="cy-page-card-title">
                {t("settings.permissionsTitle")}
              </h2>
            </div>
          </div>

          <div className="cy-setting-list">
            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <label
                  htmlFor="cy-cfg-approval-policy"
                  className="cy-setting-label"
                >
                  {t("settings.approvalPolicyLabel")}
                </label>
              </div>
              <div className="cy-setting-control">
                <select
                  id="cy-cfg-approval-policy"
                  className="cy-select"
                  value={approvalPolicy}
                  disabled={disabledControls}
                  onChange={(e) =>
                    void handleConfigWrite("approval_policy", e.target.value)
                  }
                >
                  <option value="untrusted">{t("chat.approvalUntrusted")}</option>
                  <option value="on-request">{t("chat.approvalOnRequest")}</option>
                  <option value="never">{t("chat.approvalNever")}</option>
                </select>
              </div>
            </div>

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <label
                  htmlFor="cy-cfg-approvals-reviewer"
                  className="cy-setting-label"
                >
                  {t("settings.approvalsReviewerLabel")}
                </label>
              </div>
              <div className="cy-setting-control">
                <select
                  id="cy-cfg-approvals-reviewer"
                  className="cy-select"
                  value={approvalsReviewer}
                  disabled={disabledControls}
                  onChange={(e) =>
                    void handleConfigWrite("approvals_reviewer", e.target.value)
                  }
                >
                  <option value="user">{t("chat.reviewerUser")}</option>
                  <option value="auto_review">{t("chat.reviewerAuto")}</option>
                </select>
              </div>
            </div>

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <label
                  htmlFor="cy-cfg-sandbox-mode"
                  className="cy-setting-label"
                >
                  {t("settings.sandboxModeLabel")}
                </label>
              </div>
              <div className="cy-setting-control">
                <select
                  id="cy-cfg-sandbox-mode"
                  className="cy-select"
                  value={sandboxMode}
                  disabled={disabledControls}
                  onChange={(e) =>
                    void handleConfigWrite("sandbox_mode", e.target.value)
                  }
                >
                  <option value="read-only">{t("chat.permReadOnly")}</option>
                  <option value="workspace-write">
                    {t("chat.permWorkspaceWrite")}
                  </option>
                  <option value="danger-full-access">
                    {t("chat.permFullAccess")}
                  </option>
                </select>
              </div>
            </div>

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <label
                  htmlFor="cy-cfg-service-tier"
                  className="cy-setting-label"
                >
                  {t("settings.serviceTierLabel")}
                </label>
              </div>
              <div className="cy-setting-control">
                <select
                  id="cy-cfg-service-tier"
                  className="cy-select"
                  value={serviceTier}
                  disabled={disabledControls}
                  onChange={(e) =>
                    void handleConfigWrite(
                      "service_tier",
                      e.target.value || null
                    )
                  }
                >
                  <option value="">{t("chat.serviceTierDefault")}</option>
                  {serviceTier &&
                    serviceTier !== "fast" &&
                    serviceTier !== "flex" && (
                      <option value={serviceTier}>{serviceTier}</option>
                    )}
                  <option value="fast">{t("chat.serviceTierFast")}</option>
                  <option value="flex">{t("chat.serviceTierFlex")}</option>
                </select>
              </div>
            </div>

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <label
                  htmlFor="cy-cfg-reasoning-effort"
                  className="cy-setting-label"
                >
                  {t("settings.reasoningEffortLabel")}
                </label>
              </div>
              <div className="cy-setting-control">
                <select
                  id="cy-cfg-reasoning-effort"
                  className="cy-select"
                  value={reasoningEffort}
                  disabled={disabledControls}
                  onChange={(e) =>
                    void handleConfigWrite(
                      "model_reasoning_effort",
                      e.target.value || null
                    )
                  }
                >
                  <option value="">{t("chat.effortDefault")}</option>
                  {reasoningEffort &&
                    !(REASONING_EFFORT_OPTIONS as readonly string[]).includes(
                      reasoningEffort
                    ) && (
                      <option value={reasoningEffort}>{reasoningEffort}</option>
                    )}
                  {REASONING_EFFORT_OPTIONS.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <label
                  htmlFor="cy-cfg-reasoning-summary"
                  className="cy-setting-label"
                >
                  {t("settings.reasoningSummaryLabel")}
                </label>
              </div>
              <div className="cy-setting-control">
                <select
                  id="cy-cfg-reasoning-summary"
                  className="cy-select"
                  value={reasoningSummary}
                  disabled={disabledControls}
                  onChange={(e) =>
                    void handleConfigWrite(
                      "model_reasoning_summary",
                      e.target.value
                    )
                  }
                >
                  <option value="auto">{t("settings.summaryAuto")}</option>
                  <option value="concise">{t("settings.summaryConcise")}</option>
                  <option value="detailed">
                    {t("settings.summaryDetailed")}
                  </option>
                  <option value="none">{t("settings.summaryNone")}</option>
                </select>
              </div>
            </div>

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <label
                  htmlFor="cy-cfg-web-search"
                  className="cy-setting-label"
                >
                  {t("settings.webSearchLabel")}
                </label>
              </div>
              <div className="cy-setting-control">
                <select
                  id="cy-cfg-web-search"
                  className="cy-select"
                  value={webSearch}
                  disabled={disabledControls}
                  onChange={(e) =>
                    void handleConfigWrite("web_search", e.target.value)
                  }
                >
                  {webSearch &&
                    webSearch !== "disabled" &&
                    webSearch !== "cached" &&
                    webSearch !== "live" && (
                      <option value={webSearch}>{webSearch}</option>
                    )}
                  <option value="disabled">
                    {t("settings.webSearchDisabled")}
                  </option>
                  <option value="cached">{t("settings.webSearchCached")}</option>
                  <option value="live">{t("settings.webSearchLive")}</option>
                </select>
              </div>
            </div>
          </div>
        </section>

        {/* Managed Requirements Summary Card (shown when configRequirements/read returns non-null requirements) */}
        {configRequirements !== null && (
          <section className="cy-page-card cy-config-reqs-card">
            <div className="cy-page-card-head">
              <div className="cy-page-card-title-row">
                <span className="cy-page-card-icon cy-config-reqs-icon">
                  <IconShield size={15} />
                </span>
                <h2 className="cy-page-card-title">
                  {t("settings.configRequirementsTitle")}
                </h2>
                <span className="cy-pill cy-tabular" data-tone="warn">
                  {activeRequirementEntries.length}
                </span>
              </div>
            </div>

            {activeRequirementEntries.length === 0 ? (
              <pre className="cy-config-layer-json cy-mono">
                {formatJsonPreview(configRequirements)}
              </pre>
            ) : (
              <div className="cy-config-reqs-list">
                {activeRequirementEntries.map(([reqKey, reqVal]) => {
                  const isPrimitive =
                    typeof reqVal === "string" ||
                    typeof reqVal === "number" ||
                    typeof reqVal === "boolean";
                  const isPrimitiveArray =
                    Array.isArray(reqVal) &&
                    reqVal.every(
                      (item) =>
                        typeof item === "string" ||
                        typeof item === "number" ||
                        typeof item === "boolean"
                    );

                  return (
                    <div key={reqKey} className="cy-config-req-row">
                      <code className="cy-config-req-key cy-mono">{reqKey}</code>
                      {isPrimitive ? (
                        <div className="cy-config-req-vals">
                          <span
                            className="cy-pill cy-mono"
                            data-tone={
                              typeof reqVal === "boolean"
                                ? reqVal
                                  ? "done"
                                  : "idle"
                                : "warn"
                            }
                          >
                            {String(reqVal)}
                          </span>
                        </div>
                      ) : isPrimitiveArray ? (
                        <div className="cy-config-req-vals">
                          {(reqVal as Array<string | number | boolean>).length ===
                          0 ? (
                            <span className="cy-pill cy-mono" data-tone="idle">
                              []
                            </span>
                          ) : (
                            (reqVal as Array<string | number | boolean>).map(
                              (item, itemIdx) => (
                                <span
                                  key={`${reqKey}-${itemIdx}`}
                                  className="cy-pill cy-mono"
                                  data-tone="warn"
                                >
                                  {String(item)}
                                </span>
                              )
                            )
                          )}
                        </div>
                      ) : (
                        <pre className="cy-config-layer-json cy-config-req-json cy-mono">
                          {formatJsonPreview(reqVal)}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Collapsible Config Layers & Origins Inspector Card */}
        <section className="cy-page-card cy-collapsible-card">
          <div className="cy-card-collapse-head">
            <button
              type="button"
              className="cy-card-collapse-trigger"
              aria-expanded={layersCardOpen}
              onClick={() => setLayersCardOpen((open) => !open)}
            >
              <span className="cy-page-card-icon">
                <IconLayers size={15} />
              </span>
              <span className="cy-card-collapse-text">
                <span className="cy-page-card-title-row">
                  <span className="cy-page-card-title">
                    {t("settings.configLayersTitle")}
                  </span>
                  <span className="cy-pill cy-tabular">
                    {sortedConfigLayers.length}
                  </span>
                </span>
                <span className="cy-page-card-desc">
                  {t("settings.configLayersDesc")}
                </span>
              </span>
              <span className="cy-card-collapse-end">
                <span className="cy-card-collapse-hint">
                  {layersCardOpen ? t("app.collapse") : t("app.expand")}
                </span>
                <IconChevronDown
                  size={15}
                  className={cn(
                    "cy-card-chevron",
                    layersCardOpen && "is-open"
                  )}
                />
              </span>
            </button>
          </div>

          <div
            className="cy-accordion-body"
            data-open={layersCardOpen ? "true" : "false"}
          >
            <div className="cy-accordion-inner">
              <div className="cy-card-collapse-content">
                {sortedConfigLayers.length === 0 ? (
                  <div className="cy-page-empty-box">
                    <p>{t("settings.configLayersEmpty")}</p>
                  </div>
                ) : (
                  <div className="cy-config-layers-list">
                    {sortedConfigLayers.map((layer, idx) => {
                      const identity = getConfigLayerIdentity(layer.name);
                      const layerKey = `${identity}#${idx}`;
                      const isExpanded = Boolean(expandedLayers[layerKey]);
                      const sourceLabel = getConfigLayerSourceLabel(layer.name);
                      const revealTarget =
                        layer.name?.file || layer.name?.dotCodexFolder || "";
                      const versionShort = formatVersionShort(layer.version);
                      const layerTone = getConfigLayerTone(
                        layer.name?.type || ""
                      );
                      const keyCount = countObjectKeys(layer.config);
                      const originKeys = originsByLayerId.get(identity) || [];
                      const jsonText = layersCardOpen
                        ? formatJsonPreview(layer.config)
                        : "";

                      return (
                        <div
                          key={layerKey}
                          className={cn(
                            "cy-config-layer-item",
                            isExpanded && "is-expanded",
                            layer.disabledReason && "is-disabled"
                          )}
                        >
                          <div className="cy-config-layer-head">
                            <button
                              type="button"
                              className="cy-config-layer-toggle"
                              aria-expanded={isExpanded}
                              onClick={() =>
                                setExpandedLayers((prev) => ({
                                  ...prev,
                                  [layerKey]: !prev[layerKey],
                                }))
                              }
                            >
                              <IconChevronRight
                                size={14}
                                className={cn(
                                  "cy-config-layer-chevron",
                                  isExpanded && "is-open"
                                )}
                              />
                              <span
                                className={cn(
                                  "cy-config-layer-rank cy-mono cy-tabular",
                                  idx === sortedConfigLayers.length - 1 &&
                                    "is-top"
                                )}
                              >
                                {`#${idx + 1}`}
                              </span>
                              <span
                                className="cy-pill cy-mono"
                                data-tone={
                                  layer.disabledReason ? "warn" : layerTone
                                }
                              >
                                {layer.name?.type || t("status.unknown")}
                              </span>
                              {layer.name?.profile && (
                                <span className="cy-pill cy-mono" data-tone="active">
                                  {layer.name.profile}
                                </span>
                              )}
                              {sourceLabel && (
                                <span
                                  className="cy-config-layer-source cy-mono"
                                  title={sourceLabel}
                                >
                                  {sourceLabel}
                                </span>
                              )}
                              <span className="cy-config-layer-meta">
                                {versionShort && (
                                  <span
                                    className="cy-config-layer-version cy-mono"
                                    title={layer.version}
                                  >
                                    {versionShort}
                                  </span>
                                )}
                                {layer.disabledReason && (
                                  <span className="cy-pill" data-tone="warn">
                                    {t("skills.disabled")}
                                  </span>
                                )}
                                <span className="cy-pill cy-tabular">
                                  {keyCount}
                                </span>
                              </span>
                            </button>

                            {revealTarget && hasDesktopBridge() && (
                              <button
                                type="button"
                                className="cy-icon-btn cy-config-layer-reveal"
                                aria-label={t("skills.revealFile")}
                                title={t("skills.revealFile")}
                                onClick={() => void handleRevealPath(revealTarget)}
                              >
                                <IconFolderOpen size={13} />
                              </button>
                            )}
                          </div>

                          {layer.disabledReason && (
                            <div
                              className="cy-config-layer-warning"
                              role="status"
                            >
                              <IconAlert size={13} />
                              <span>{layer.disabledReason}</span>
                            </div>
                          )}

                          <div
                            className="cy-accordion-body"
                            data-open={isExpanded ? "true" : "false"}
                          >
                            <div className="cy-accordion-inner">
                              <div className="cy-config-layer-body">
                                {originKeys.length > 0 && (
                                  <div className="cy-config-layer-origins">
                                    {originKeys.map((originKey) => (
                                      <span
                                        key={originKey}
                                        className="cy-config-origin-chip cy-mono"
                                      >
                                        <span
                                          className="cy-status-dot"
                                          data-tone="done"
                                          aria-hidden="true"
                                        />
                                        <span>{originKey}</span>
                                      </span>
                                    ))}
                                  </div>
                                )}

                                <div className="cy-config-layer-json-wrap">
                                  <button
                                    type="button"
                                    className="cy-btn cy-btn-ghost cy-btn-sm cy-config-layer-copy"
                                    onClick={() =>
                                      void handleCopyLayerJson(
                                        layerKey,
                                        jsonText
                                      )
                                    }
                                  >
                                    {copiedLayerKey === layerKey ? (
                                      <>
                                        <IconCheck size={12} />
                                        <span>{t("app.copied")}</span>
                                      </>
                                    ) : (
                                      <>
                                        <IconCopy size={12} />
                                        <span>{t("app.copy")}</span>
                                      </>
                                    )}
                                  </button>
                                  <pre className="cy-config-layer-json cy-mono">
                                    {jsonText}
                                  </pre>
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Collapsible Raw ~/.codex/config.toml Editor Card */}
        <section className="cy-page-card cy-collapsible-card">
          <div className="cy-card-collapse-head">
            <button
              type="button"
              className="cy-card-collapse-trigger"
              aria-expanded={rawConfigOpen}
              onClick={() => setRawConfigOpen((open) => !open)}
            >
              <span className="cy-page-card-icon">
                <IconFileCode size={15} />
              </span>
              <span className="cy-card-collapse-text">
                <span className="cy-page-card-title-row">
                  <span className="cy-page-card-title">
                    {t("settings.rawConfigTitle")}
                  </span>
                  {rawConfigDirty && (
                    <span className="cy-pill" data-tone="warn" role="status">
                      {t("svg.unsavedDot")}
                    </span>
                  )}
                </span>
                <span className="cy-page-card-desc">
                  {t("settings.rawConfigDesc")}
                </span>
              </span>
              <span className="cy-card-collapse-end">
                <span className="cy-card-collapse-hint">
                  {rawConfigOpen ? t("app.collapse") : t("app.expand")}
                </span>
                <IconChevronDown
                  size={15}
                  className={cn(
                    "cy-card-chevron",
                    rawConfigOpen && "is-open"
                  )}
                />
              </span>
            </button>
          </div>

          <div
            className="cy-accordion-body"
            data-open={rawConfigOpen ? "true" : "false"}
          >
            <div className="cy-accordion-inner">
              <div className="cy-card-collapse-content">
                <div className="cy-raw-config-editor">
                  <div className="cy-raw-config-toolbar">
                    <div className="cy-raw-config-path-group">
                      <span
                        className="cy-raw-config-path cy-mono"
                        title={rawConfigPath || "~/.codex/config.toml"}
                      >
                        {rawConfigPath || "~/.codex/config.toml"}
                      </span>
                      {rawConfigPath && rawConfigExists && hasDesktopBridge() && (
                        <button
                          type="button"
                          className="cy-icon-btn cy-raw-config-reveal"
                          aria-label={t("skills.revealFile")}
                          title={t("skills.revealFile")}
                          onClick={() => void handleRevealPath(rawConfigPath)}
                        >
                          <IconFolderOpen size={13} />
                        </button>
                      )}
                      {rawConfigLoaded && (
                        <span className="cy-pill cy-tabular">
                          {t("chat.codeLines", { count: rawLineCount })}
                        </span>
                      )}
                    </div>

                    <div className="cy-raw-config-actions">
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        disabled={
                          !hasDesktopBridge() ||
                          rawConfigLoading ||
                          rawConfigSaving
                        }
                        onClick={() => void loadRawConfig()}
                      >
                        <IconRefresh
                          size={12}
                          className={rawConfigLoading ? "cy-spin" : undefined}
                        />
                        <span>{t("settings.rawConfigReload")}</span>
                      </button>
                      <button
                        type="button"
                        className="cy-btn cy-btn-primary cy-btn-sm"
                        disabled={
                          !hasDesktopBridge() ||
                          rawConfigLoading ||
                          rawConfigSaving
                        }
                        onClick={() => void handleSaveRawConfig()}
                      >
                        {rawConfigSaving ? (
                          <IconRefresh size={12} className="cy-spin" />
                        ) : (
                          <IconSave size={12} />
                        )}
                        <span>
                          {rawConfigSaving
                            ? t("settings.rawConfigSaving")
                            : t("settings.rawConfigSave")}
                        </span>
                      </button>
                    </div>
                  </div>

                  {rawConfigError && (
                    <div className="cy-alert" role="alert">
                      <span className="cy-alert-inline">
                        <IconAlert size={14} />
                        <span>{rawConfigError}</span>
                      </span>
                    </div>
                  )}

                  <textarea
                    className="cy-raw-config-textarea cy-mono"
                    aria-label={t("settings.rawConfigTitle")}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    value={rawConfigContent}
                    disabled={rawConfigLoading || rawConfigSaving}
                    onChange={(e) => {
                      setRawConfigContent(e.target.value);
                      if (rawConfigError) setRawConfigError("");
                    }}
                    onKeyDown={(e) => {
                      if (
                        (e.ctrlKey || e.metaKey) &&
                        e.key.toLowerCase() === "s"
                      ) {
                        e.preventDefault();
                        if (!rawConfigSaving && !rawConfigLoading) {
                          void handleSaveRawConfig();
                        }
                      }
                    }}
                  />

                  <div className="cy-raw-config-footer">
                    <span className="cy-raw-config-shortcut">
                      <span className="cy-kbd-group">
                        <kbd className="cy-kbd">Ctrl</kbd>
                        <span className="cy-kbd-plus">+</span>
                        <kbd className="cy-kbd">S</kbd>
                      </span>
                      <span>{t("settings.rawConfigSave")}</span>
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Permission Profiles Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <h2 className="cy-page-card-title">
                {t("settings.profilesTitle")}
              </h2>
              <span className="cy-pill cy-tabular">{profiles.length}</span>
            </div>
          </div>

          {profiles.length === 0 ? (
            <div className="cy-page-empty-box">
              <p>{t("settings.profilesEmpty")}</p>
            </div>
          ) : (
            <div className="cy-profile-list">
              {profiles.map((prof) => (
                <div key={prof.id} className="cy-profile-item">
                  <div className="cy-setting-info">
                    <span className="cy-setting-label cy-mono">{prof.id}</span>
                    {prof.description && (
                      <span className="cy-setting-desc">{prof.description}</span>
                    )}
                  </div>
                  <span
                    className="cy-pill"
                    data-tone={prof.allowed ? "done" : "warn"}
                  >
                    {prof.allowed
                      ? t("plugins.accessible")
                      : t("skills.disabled")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Windows Native Sandbox Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <h2 className="cy-page-card-title">
                {t("settings.winSandboxTitle")}
              </h2>
              <span className="cy-pill" data-tone={sandboxTone}>
                <span className="cy-status-dot" data-tone={sandboxTone} />
                <span>{sandboxLabel}</span>
              </span>
            </div>
          </div>

          <div className="cy-sandbox-row">
            <div className="cy-setting-info">
              <span className="cy-setting-label">
                {sandboxSettingUp
                  ? t("settings.winSandboxSettingUp")
                  : sandboxLabel}
              </span>
            </div>
            <div className="cy-page-card-actions">
              <button
                type="button"
                className="cy-btn cy-btn-primary cy-btn-sm"
                disabled={!nativeReady || sandboxSettingUp}
                onClick={() => void handleStartSandboxSetup("elevated")}
              >
                {sandboxSettingUp && (
                  <IconRefresh size={12} className="cy-spin" />
                )}
                <span>{t("settings.winSandboxSetupElevated")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={!nativeReady || sandboxSettingUp}
                onClick={() => void handleStartSandboxSetup("unelevated")}
              >
                <span>{t("settings.winSandboxSetupUnelevated")}</span>
              </button>
            </div>
          </div>
        </section>
      </>
    );
  };

  /* ------------------------------------------------------------------------ */
  /* Section 5: Projects                                                      */
  /* ------------------------------------------------------------------------ */

  const renderProjectsSection = () => (
    <>
      <header className="cy-settings-section-header">
        <div>
          <h1 className="cy-settings-section-title">
            {t("settings.projectsTitle")}
          </h1>
          <p className="cy-settings-section-subtitle">
            {t("settings.projectsDesc")}
          </p>
        </div>
        <button
          type="button"
          className="cy-btn cy-btn-primary cy-btn-sm"
          disabled={projectsBusy}
          onClick={() => void handleAddProject()}
        >
          <IconFolderPlus size={14} />
          <span>{t("settings.projectsAdd")}</span>
        </button>
      </header>

      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div className="cy-page-card-title-row">
            <h2 className="cy-page-card-title">
              {t("settings.projectsTitle")}
            </h2>
            <span className="cy-pill cy-tabular">{mergedProjects.length}</span>
          </div>
        </div>

        {mergedProjects.length === 0 ? (
          <div className="cy-page-empty-box">
            <IconFolder size={22} />
            <p>{t("settings.projectsEmpty")}</p>
          </div>
        ) : (
          <div className="cy-project-list">
            {mergedProjects.map((item) => (
              <div key={item.key} className="cy-project-item">
                <div className="cy-project-info">
                  <span className="cy-project-icon" aria-hidden="true">
                    <IconFolder size={16} />
                  </span>
                  <div className="cy-project-text">
                    <div className="cy-project-title-row">
                      <span className="cy-project-name">{item.label}</span>
                      {item.isV1 && (
                        <span className="cy-pill" data-tone="active">
                          Rust v1
                        </span>
                      )}
                      {item.isNative && (
                        <span className="cy-pill" data-tone="done">
                          {t("settings.projectsNativeBadge")}
                        </span>
                      )}
                      {item.isLocal && (
                        <span className="cy-pill">
                          {t("settings.projectsLocalBadge")}
                        </span>
                      )}
                    </div>
                    <span
                      className="cy-project-path cy-mono"
                      title={item.path}
                    >
                      {item.path}
                    </span>
                  </div>
                </div>

                <div className="cy-project-actions">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    onClick={() => void handleOpenFolder(item.path)}
                  >
                    <IconFolderOpen size={13} />
                    <span>{t("settings.projectsOpenFolder")}</span>
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost cy-btn-sm cy-model-del-btn"
                    disabled={projectsBusy}
                    onClick={() => void handleRemoveProject(item)}
                  >
                    <IconTrash size={13} />
                    <span>{t("settings.projectsRemove")}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Rust v1 Legacy CodeY Config Import Card */}
      {hasV1Bridge &&
        (hasV1Feature(effectiveV1Caps, "legacy_import") || v1BackendAvailable) && (
          <section className="cy-page-card cy-legacy-import-card">
            <div className="cy-page-card-head">
              <div className="cy-page-card-title-row">
                <span className="cy-page-card-icon">
                  <IconDownload size={15} />
                </span>
                <div>
                  <h2 className="cy-page-card-title">{t("v1.legacyTitle")}</h2>
                  <p className="cy-page-card-desc">{t("v1.legacyDesc")}</p>
                </div>
              </div>
            </div>

            <label className="cy-checkbox-row cy-legacy-creds-toggle">
              <input
                type="checkbox"
                checked={legacyIncludeCreds}
                disabled={legacyBusy}
                onChange={(e) =>
                  handleToggleLegacyIncludeCreds(e.target.checked)
                }
              />
              <IconKey size={13} />
              <span>{t("v1.legacyIncludeCreds")}</span>
            </label>

            <div className="cy-legacy-actions">
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={legacyBusy}
                onClick={() => void handlePickLegacyImport("projects")}
              >
                {legacyBusy ? (
                  <IconRefresh size={13} className="cy-spin" />
                ) : (
                  <IconFolder size={13} />
                )}
                <span>{t("v1.legacyPickProjects")}</span>
              </button>

              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={legacyBusy}
                onClick={() => void handlePickLegacyImport("models")}
              >
                {legacyBusy ? (
                  <IconRefresh size={13} className="cy-spin" />
                ) : (
                  <IconCpu size={13} />
                )}
                <span>{t("v1.legacyPickModels")}</span>
              </button>
            </div>

            {legacyError && (
              <div className="cy-alert" role="alert">
                <span className="cy-alert-inline">
                  <IconAlert size={14} />
                  <span>{legacyError}</span>
                </span>
                <button
                  type="button"
                  className="cy-icon-btn"
                  aria-label={t("app.close")}
                  onClick={() => setLegacyError("")}
                >
                  <IconX size={13} />
                </button>
              </div>
            )}

            {legacyPreview && (
              <div className="cy-legacy-preview-box">
                <div className="cy-legacy-preview-head">
                  <div className="cy-legacy-preview-meta">
                    <span className="cy-legacy-preview-title">
                      {t("v1.legacyPreviewTitle")}
                    </span>
                    <span
                      className="cy-pill"
                      data-tone={legacyPreview.committed ? "done" : "active"}
                    >
                      {legacyPreview.committed
                        ? t("v1.legacyStatusImported")
                        : legacyPreview.kind === "projects"
                          ? "projects.json"
                          : "custom-models.json"}
                    </span>
                    <span className="cy-pill cy-tabular">
                      {legacyPreview.response.entries.length}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="cy-icon-btn"
                    aria-label={t("app.close")}
                    onClick={() => setLegacyPreview(null)}
                  >
                    <IconX size={13} />
                  </button>
                </div>

                <div
                  className="cy-legacy-preview-path cy-mono"
                  title={legacyPreview.file}
                >
                  {legacyPreview.file}
                </div>

                {legacyPreview.response.entries.length === 0 ? (
                  <div className="cy-page-empty-box">
                    <p>{t("agentsPage.migrationEmpty")}</p>
                  </div>
                ) : (
                  <div className="cy-legacy-table-wrap">
                    <table className="cy-legacy-table">
                      <thead>
                        <tr>
                          <th>{bi("名称", "Name")}</th>
                          <th>{bi("状态", "Status")}</th>
                          <th>{bi("说明", "Detail")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {legacyPreview.response.entries.map((entry, idx) => {
                          const meta = legacyStatusMeta(entry.status);
                          return (
                            <tr key={`${entry.name}-${idx}`}>
                              <td className="cy-legacy-cell-name cy-mono">
                                {entry.name}
                              </td>
                              <td>
                                <span className="cy-pill" data-tone={meta.tone}>
                                  {meta.label}
                                </span>
                              </td>
                              <td className="cy-legacy-cell-detail">
                                {entry.detail || "—"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {!legacyPreview.committed && (
                  <div className="cy-legacy-preview-footer">
                    <button
                      type="button"
                      className="cy-btn cy-btn-ghost cy-btn-sm"
                      disabled={legacyBusy}
                      onClick={() => setLegacyPreview(null)}
                    >
                      {t("app.cancel")}
                    </button>
                    <button
                      type="button"
                      className="cy-btn cy-btn-primary cy-btn-sm"
                      disabled={
                        legacyBusy || legacyPreview.response.entries.length === 0
                      }
                      onClick={() => void handleCommitLegacyImport()}
                    >
                      {legacyBusy ? (
                        <IconRefresh size={12} className="cy-spin" />
                      ) : (
                        <IconCheck size={12} />
                      )}
                      <span>{t("v1.legacyCommitBtn")}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        )}
    </>
  );

  /* ------------------------------------------------------------------------ */
  /* Section 6: Memory, Experimental Features & Diagnostics                   */
  /* ------------------------------------------------------------------------ */

  const stageMeta = (
    stage: NativeExperimentalFeature["stage"]
  ): { label: string; tone: "active" | "done" | "warn" | "error" | "idle" } => {
    switch (stage) {
      case "beta":
        return { label: t("settings.stageBeta"), tone: "active" };
      case "stable":
        return { label: t("settings.stageStable"), tone: "done" };
      case "underDevelopment":
        return { label: t("settings.stageDev"), tone: "warn" };
      case "deprecated":
        return { label: t("settings.stageDeprecated"), tone: "error" };
      default:
        return { label: stage, tone: "idle" };
    }
  };

  const renderMemorySection = () => (
    <>
      <header className="cy-settings-section-header">
        <div>
          <h1 className="cy-settings-section-title">
            {t("settings.navMemory")}
          </h1>
          <p className="cy-settings-section-subtitle">
            {t("settings.featuresDesc")}
          </p>
        </div>
        {nativeReady && (
          <button
            type="button"
            className="cy-btn cy-btn-sm"
            disabled={memoryLoading}
            onClick={() => void loadMemorySection()}
          >
            <IconRefresh
              size={13}
              className={memoryLoading ? "cy-spin" : undefined}
            />
            <span>{t("agentsPage.refresh")}</span>
          </button>
        )}
      </header>

      {renderOfflineBanner()}

      {/* Memory v2 Card */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div className="cy-page-card-title-row">
            <span className="cy-page-card-icon">
              <IconDatabase size={15} />
            </span>
            <div>
              <h2 className="cy-page-card-title">
                {t("settings.memoryTitle")}
              </h2>
              <p className="cy-page-card-desc cy-tabular">
                {memoryStatus
                  ? t("settings.memoryConsolidated", {
                      count: memoryStatus.v2ConsolidatedThreads,
                    })
                  : t("settings.memoryNotReady")}
              </p>
            </div>
          </div>

          <div className="cy-page-card-actions">
            {memoryStatus && (
              <span
                className="cy-pill"
                data-tone={memoryStatus.v2Ready ? "done" : "idle"}
              >
                {memoryStatus.v2Ready
                  ? t("settings.memoryReady")
                  : t("settings.memoryNotReady")}
              </span>
            )}
            {confirmResetMemory && (
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm"
                disabled={memoryBusy}
                onClick={() => setConfirmResetMemory(false)}
              >
                {t("app.cancel")}
              </button>
            )}
            <button
              type="button"
              className="cy-btn cy-btn-danger cy-btn-sm"
              disabled={!nativeReady || memoryBusy}
              onClick={() => void handleResetMemoryClick()}
            >
              <IconTrash size={13} />
              <span>
                {confirmResetMemory
                  ? t("settings.memoryResetConfirm")
                  : t("settings.memoryReset")}
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* Experimental Features Card */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div>
            <div className="cy-page-card-title-row">
              <h2 className="cy-page-card-title">
                {t("settings.featuresTitle")}
              </h2>
              <span className="cy-pill cy-tabular">{visibleFeatures.length}</span>
            </div>
            <p className="cy-page-card-desc">{t("settings.featuresDesc")}</p>
          </div>
        </div>

        {visibleFeatures.length === 0 ? (
          <div className="cy-page-empty-box">
            <p>{t("settings.featuresEmpty")}</p>
          </div>
        ) : (
          <div className="cy-feature-list">
            {visibleFeatures.map((feature) => {
              const badge = stageMeta(feature.stage);
              const busyThis = togglingFeature === feature.name;
              return (
                <div key={feature.name} className="cy-feature-item">
                  <div className="cy-feature-meta">
                    <div className="cy-feature-title-row">
                      <span className="cy-feature-name">
                        {feature.displayName || feature.name}
                      </span>
                      <code className="cy-feature-key cy-mono">
                        {feature.name}
                      </code>
                      <span className="cy-pill" data-tone={badge.tone}>
                        {badge.label}
                      </span>
                    </div>
                    {(feature.description || feature.announcement) && (
                      <p className="cy-feature-desc">
                        {feature.description || feature.announcement}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={feature.enabled}
                    aria-label={feature.displayName || feature.name}
                    className="cy-switch"
                    disabled={!nativeReady || busyThis}
                    onClick={() => void handleToggleFeature(feature)}
                  >
                    <span className="cy-switch-thumb" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Rust v1 Backend & Capabilities Card */}
      {hasV1Bridge && (
        <section className="cy-page-card cy-v1-caps-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconCpu size={15} />
              </span>
              <div>
                <h2 className="cy-page-card-title">
                  {t("v1.backendReady")}
                </h2>
                <p className="cy-page-card-desc">
                  {bi(
                    "CodeY 独立 Rust 后端协议版本、数据库 Schema 与能力清单（GET /capabilities）",
                    "CodeY Rust v1 backend protocol version, schema version, and advertised capabilities (GET /capabilities)"
                  )}
                </p>
              </div>
            </div>

            <div className="cy-page-card-actions">
              <span
                className="cy-pill"
                data-tone={
                  v1Health?.status === "ready" || effectiveV1Caps
                    ? "done"
                    : "idle"
                }
              >
                <span
                  className="cy-status-dot"
                  data-tone={
                    v1Health?.status === "ready" || effectiveV1Caps
                      ? "done"
                      : "idle"
                  }
                />
                <span>
                  {v1Health?.status === "ready" || effectiveV1Caps
                    ? t("v1.backendReady")
                    : t("status.unknown")}
                </span>
              </span>
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={v1DiagLoading}
                onClick={() => void loadV1Diagnostics()}
              >
                <IconRefresh
                  size={12}
                  className={v1DiagLoading ? "cy-spin" : undefined}
                />
                <span>{t("settings.diagnosticsRefresh")}</span>
              </button>
            </div>
          </div>

          <div className="cy-diag-metrics">
            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">API Version</span>
              <span className="cy-kpi-value cy-mono cy-tabular">
                {effectiveV1Caps?.api_version != null
                  ? `v${effectiveV1Caps.api_version}`
                  : v1Health?.api_version != null
                    ? `v${v1Health.api_version}`
                    : "—"}
              </span>
            </div>

            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">Backend Version</span>
              <span className="cy-kpi-value cy-mono cy-tabular">
                {effectiveV1Caps?.backend_version || v1Health?.version || "—"}
              </span>
            </div>

            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">Schema Version</span>
              <span className="cy-kpi-value cy-mono cy-tabular">
                {effectiveV1Caps?.schema_version != null
                  ? `v${effectiveV1Caps.schema_version}`
                  : "—"}
              </span>
            </div>
          </div>

          {effectiveV1Caps && (
            <div className="cy-v1-caps-groups">
              <div className="cy-v1-caps-group">
                <div className="cy-field-label">
                  {bi("后端能力特性（features）", "Advertised Features")}
                </div>
                {effectiveV1Caps.features.length === 0 ? (
                  <span className="cy-models-muted-hint">—</span>
                ) : (
                  <div className="cy-v1-feature-chips">
                    {effectiveV1Caps.features.map((feat) => (
                      <span
                        key={feat}
                        className="cy-pill cy-mono"
                        data-tone="done"
                      >
                        <IconCheck size={10} />
                        <span>{feat}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="cy-v1-caps-group">
                <div className="cy-field-label">
                  {bi("支持的 MCP 协议版本（mcp_versions）", "Supported MCP Protocol Versions")}
                </div>
                {effectiveV1Caps.mcp_versions.length === 0 ? (
                  <span className="cy-models-muted-hint">—</span>
                ) : (
                  <div className="cy-v1-feature-chips">
                    {effectiveV1Caps.mcp_versions.map((ver) => (
                      <span
                        key={ver}
                        className="cy-pill cy-mono"
                        data-tone="active"
                      >
                        <span>{ver}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Native Server Diagnostics Card */}
      <section className="cy-page-card">
        <div className="cy-page-card-head">
          <div className="cy-page-card-title-row">
            <span className="cy-page-card-icon">
              <IconActivity size={15} />
            </span>
            <div>
              <h2 className="cy-page-card-title">
                {t("settings.diagnosticsTitle")}
              </h2>
              <p className="cy-page-card-desc">
                {t("settings.nativeStatusTitle")}
                {nativeStatus.userAgent ? ` · ${nativeStatus.userAgent}` : ""}
              </p>
            </div>
          </div>

          <div className="cy-page-card-actions">
            <span className="cy-pill" data-tone={nativeStatusTone}>
              <span className="cy-status-dot" data-tone={nativeStatusTone} />
              <span>{nativeStatusLabel}</span>
            </span>

            {nativeReady && (
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={memoryLoading}
                onClick={() => void handleRefreshDiagnostics()}
              >
                <IconRefresh
                  size={12}
                  className={memoryLoading ? "cy-spin" : undefined}
                />
                <span>{t("settings.diagnosticsRefresh")}</span>
              </button>
            )}

            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={onReconnectNative}
            >
              <IconRefresh size={12} />
              <span>{t("settings.nativeRestart")}</span>
            </button>
          </div>
        </div>

        {nativeStatus.error && (
          <div className="cy-alert" role="alert">
            <span className="cy-alert-inline">
              <IconAlert size={14} />
              <span>{nativeStatus.error}</span>
            </span>
          </div>
        )}

        <div className="cy-diag-metrics">
          <div className="cy-kpi-tile">
            <span className="cy-kpi-label">{t("settings.diagnosticsPid")}</span>
            <span className="cy-kpi-value cy-mono cy-tabular">
              {diagnostics?.process?.id ?? nativeStatus.pid ?? "—"}
            </span>
          </div>

          <div className="cy-kpi-tile">
            <span className="cy-kpi-label">{t("settings.diagnosticsRss")}</span>
            <span className="cy-kpi-value cy-tabular">
              {diagnostics?.process?.residentMemoryBytes != null
                ? formatBytes(diagnostics.process.residentMemoryBytes)
                : "—"}
            </span>
          </div>

          <div className="cy-kpi-tile">
            <span className="cy-kpi-label">
              {t("settings.diagnosticsFootprint")}
            </span>
            <span className="cy-kpi-value cy-tabular">
              {diagnostics?.process?.physicalFootprintBytes != null
                ? formatBytes(diagnostics.process.physicalFootprintBytes)
                : "—"}
            </span>
          </div>
        </div>

        {diagnostics && diagnostics.gauges && diagnostics.gauges.length > 0 && (
          <div>
            <div className="cy-field-label" style={{ marginBottom: 8 }}>
              {t("settings.diagnosticsGauges")}
            </div>
            <div className="cy-diag-gauges-grid">
              {diagnostics.gauges.map((g) => (
                <div key={g.name} className="cy-diag-gauge-row">
                  <span className="cy-diag-gauge-name cy-mono" title={g.name}>
                    {g.name}
                  </span>
                  <span className="cy-diag-gauge-val cy-mono cy-tabular">
                    {g.value.toLocaleString()}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </>
  );

  return (
    <div className="cy-settings-page">
      {/* Left Navigation Rail (210px) */}
      <aside
        className="cy-settings-rail"
        aria-label={t("settings.title")}
      >
        <div className="cy-settings-rail-head">
          <h2 className="cy-settings-rail-title">{t("settings.title")}</h2>
        </div>

        <nav className="cy-settings-nav" role="tablist" aria-orientation="vertical">
          {navItems.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={cn("cy-settings-nav-item", active && "is-active")}
                onClick={() => setSection(item.id)}
              >
                {item.icon}
                <span className="cy-settings-nav-label">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="cy-settings-rail-footer">
          <button
            type="button"
            className="cy-settings-native-chip"
            title={nativeStatusLabel}
            onClick={() => setSection("memory")}
          >
            <span className="cy-status-dot" data-tone={nativeStatusTone} />
            <span className="cy-settings-native-chip-text">
              {nativeStatusLabel}
            </span>
          </button>
        </div>
      </aside>

      {/* Right Scrollable Settings Content Pane (max-width 820px) */}
      <main className="cy-settings-content">
        <div key={section} className="cy-settings-container">
          {section === "account" && renderAccountSection()}
          {section === "models" && renderModelsSection()}
          {section === "general" && renderGeneralSection()}
          {section === "permissions" && renderPermissionsSection()}
          {section === "projects" && renderProjectsSection()}
          {section === "memory" && renderMemorySection()}
        </div>
      </main>
    </div>
  );
}
