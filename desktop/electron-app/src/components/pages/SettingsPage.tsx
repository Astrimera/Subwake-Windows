import type { SettingsSectionId, SettingsTarget } from "../../lib/settingsSearch";
import { measureChatTitle } from "../../lib/composerDraft";
import { revealSection } from "../../lib/smoothMotion";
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
  NativeConfigLayerInfo,
  NativeExperimentalFeature,
  NativeMemoryStatus,
  NativePermissionProfile,
  DesktopUpdateStatus,
  NativeRateLimitSnapshot,
  NativeRateLimitWindow,
  NativeRateLimitsResponse,
  NativeServerDiagnostics,
  NativeUsageResponse,
  NativeWindowsSandboxReadiness,
  ThemePreference,
  UiScale,
  V1Capabilities,
  V1ChatgptAuthStatus,
  V1CliStatusSnapshot,
  V1CoordinatorProfile,
  V1GlobalIntensitySettings,
  V1Health,
  V1LegacyImportResponse,
  V1Model,
  V1ModelCapabilities,
  V1ModelService,
  V1OrchestrationSettings,
  V1PromptInjectionSettings,
  V1GlobalPermissionPatch,
  V1GlobalPermissions,
  V1ServiceDiscoverResponse,
  V1ServiceInput,
  V1SummarySettings,
  V1Wire,
} from "../../types/protocol";
import { ModelCredentialFields } from "../ModelCredentialFields";
import type { ModelCredentialDraft } from "../../lib/modelCredentialDraft";
import { useI18n } from "../../i18n";
import { apiProviderName, modelLabel } from "../../lib/modelSelection";
import { normalizeImportedReasoningEfforts } from "../../lib/reasoningEfforts";
import { useModelFilter } from "../ModelFilter";
import { ModelProbeStatus } from "../ModelProbeStatus";
import { UpdateSettings } from "./UpdateSettings";
import {
  apiRequest,
  desktopBridge,
  hasDesktopBridge,
} from "../../lib/ipc";
import { hasV1Feature, v1Api } from "../../lib/v1Client";
import {
  formatBatchProbeError,
  runBatchModelProbe,
  type BatchModelProbeProgress,
} from "../../lib/modelBatchProbe";
import {
  filterModelEffortsByCapabilities,
  parseTopLevelTomlStrings,
  saveDefaultPolicyPrefs,
  upsertTopLevelTomlString,
} from "../../lib/v1Adapters";
import { cn, formatBytes } from "../../lib/format";
import {
  getActivePrismToneConfig,
  isDefaultPrismToneConfig,
  matchingPrismPresetId,
  PRISM_COLOR_PRESETS,
  type PrismEffectStyle,
  type PrismSettings,
  type PrismTone,
  type PrismToneConfig,
} from "../../lib/prismSettings";
import {
  ACCENT_COLOR_PRESETS,
  DEFAULT_ACCENT_COLOR,
  isDefaultAccentColor,
  matchingAccentPresetId,
} from "../../lib/appearanceSettings";
import {
  IconActivity,
  IconAlert,
  IconArrowDown,
  IconArrowUp,
  IconBell,
  IconBook,
  IconBox3d,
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
  IconTerminal,
  IconTrash,
  IconUsers,
  IconX,
  IconZap,
} from "../Icons";
import { ChatgptSubscriptionCard } from "../ChatgptSubscriptionCard";
import { CustomSelect, type CustomSelectOption } from "../CustomSelect";
import { PermissionMatrix } from "../PermissionMatrix";
import { ProjectHookPermission } from "./ProjectHookPermission";
import { AgentArchitectureSettingsSection } from "./AgentArchitectureSettingsSection";
import { CliWorkersPanel, type StartCliChatOptions } from "./CliWorkersPanel";
import type { DesktopPromptTarget } from "../../lib/desktopWorkers";
import { IntensitySettingsSection } from "./IntensitySettingsSection";
import { OrchestrationSettingsSection } from "./OrchestrationSettingsSection";
import { PromptInjectionSettingsSection } from "./PromptInjectionSettingsSection";
import "../../styles/modals.css";
import { handleRadioKeyDown } from "../../lib/radioGroup";
import { SnowControls, type SnowControlProps } from "../SnowControls";
import "../../styles/settings.css";

export interface SettingsPageProps extends SnowControlProps {
  desktopUpdate?: DesktopUpdateStatus | null;
  themePref: ThemePreference;
  onChangeTheme: (theme: ThemePreference) => void;
  accentColor?: string;
  onChangeAccentColor?: (hex: string) => void;
  ui3dMode?: boolean;
  onToggleUi3dMode?: (next?: boolean) => void;
  superSmooth: boolean;
  onToggleSuperSmooth: (enabled: boolean) => void;
  christmasMode: boolean;
  onToggleChristmasMode: (enabled: boolean) => void;
  prismSettings?: PrismSettings;
  onUpdatePrismSettings?: (patch: {
    tone?: PrismTone;
    effectStyle?: PrismEffectStyle;
    toneConfig?: Partial<PrismToneConfig>;
  }) => void;
  onResetPrismSettings?: () => void;
  requestedSection?: SettingsTarget & { nonce: number; desktop?: DesktopPromptTarget } | null;
  onDesktopTargetHandled?: () => void;
  uiScale?: UiScale;
  onChangeUiScale?: (scale: UiScale) => void;
  chatDensity?: ChatDensity;
  onChangeChatDensity?: (density: ChatDensity) => void;
  connections: ModelConnections | null;
  onConnectionsUpdated: () => void;
  projects: LocalProject[];
  onAddProject: () => Promise<unknown>;
  onRemoveProject: (project: LocalProject) => void;
  backendReady?: boolean;
  backendError?: string;
  onReconnectBackend?: () => void;
  onOpenHarnessImport?: (tab?: "chats" | "skills" | "mcp") => void;
  onOpenModelsModal: (startAdding?: boolean, editModelId?: string | null) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
  v1Capabilities?: V1Capabilities | null;
  v1Models?: V1Model[];
  capabilitiesByModel?: Record<string, V1ModelCapabilities>;
  v1ChatgptAuth?: V1ChatgptAuthStatus | null;
  summarySettings?: V1SummarySettings | null;
  globalPermissions?: V1GlobalPermissions | null;
  onChangeGlobalPermissions?: (patch: V1GlobalPermissionPatch) => void;
  v1IntensitySettings?: V1GlobalIntensitySettings | null;
  onIntensitySettingsSaved?: (settings: V1GlobalIntensitySettings) => void;
  v1CoordinatorProfile?: V1CoordinatorProfile | null;
  onCoordinatorProfileSaved?: (profile: V1CoordinatorProfile) => void;
  v1OrchestrationSettings?: V1OrchestrationSettings | null;
  onOrchestrationSettingsSaved?: (settings: V1OrchestrationSettings) => void;
  v1PromptInjectionSettings?: V1PromptInjectionSettings | null;
  onPromptInjectionSettingsSaved?: (settings: V1PromptInjectionSettings) => void;
  onModelPreferencesSaved?: (slots: (string | null)[]) => void;
  onV1Refresh?: () => Promise<void> | void;
  liveCliTurns?: Record<string, V1CliStatusSnapshot>;
  onStartCliChat?: (opts: StartCliChatOptions) => Promise<void> | void;
  onOpenChat?: (chatId: string) => void;
  onCancelRun?: (runId: string) => Promise<void> | void;
}


interface V1ServiceDraft extends ModelCredentialDraft {
  name: string;
  url: string;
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
  "max",
] as const;

function readInitialUiScale(): UiScale {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.scale;
    if (attr === "compact" || attr === "default" || attr === "comfortable") {
      return attr;
    }
  }
  try {
    const stored = localStorage.getItem("subwake-ui-scale");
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
    const stored = localStorage.getItem("subwake-chat-density");
    if (stored === "compact" || stored === "default" || stored === "relaxed") {
      return stored;
    }
  } catch {
    // Ignore storage read errors
  }
  return "default";
}


export function SettingsPage({
  desktopUpdate,
  themePref,
  onChangeTheme,
  accentColor = DEFAULT_ACCENT_COLOR,
  onChangeAccentColor,
  ui3dMode = false,
  onToggleUi3dMode,
  superSmooth,
  onToggleSuperSmooth,
  christmasMode,
  onToggleChristmasMode,
  snowPlayEnabled,
  onToggleSnowPlay,
  snowDensity,
  onChangeSnowDensity,
  onClearSnow,
  prismSettings,
  onUpdatePrismSettings,
  onResetPrismSettings,
  requestedSection = null,
  onDesktopTargetHandled,
  uiScale,
  onChangeUiScale,
  chatDensity,
  onChangeChatDensity,
  connections,
  onConnectionsUpdated,
  projects,
  onAddProject,
  onRemoveProject,
  backendReady = true,
  backendError = "",
  onReconnectBackend,
  onOpenHarnessImport,
  onOpenModelsModal,
  onNotify,
  v1Capabilities = null,
  v1Models,
  capabilitiesByModel,
  v1ChatgptAuth = null,
  summarySettings = null,
  globalPermissions,
  onChangeGlobalPermissions,
  v1IntensitySettings = null,
  onIntensitySettingsSaved,
  v1CoordinatorProfile = null,
  onCoordinatorProfileSaved,
  v1OrchestrationSettings = null,
  onOrchestrationSettingsSaved,
  v1PromptInjectionSettings = null,
  onPromptInjectionSettingsSaved,
  onModelPreferencesSaved,
  onV1Refresh,
  liveCliTurns,
  onStartCliChat,
  onOpenChat,
  onCancelRun,
}: SettingsPageProps) {
  const { t, locale, preference, setPreference } = useI18n();
  const bi = useCallback(
    (zh: string, en: string) => (locale === "zh-CN" ? zh : en),
    [locale]
  );

  const [section, setSection] = useState<SettingsSectionId>("models");
  const [edited, setEdited] = useState<Partial<Record<SettingsSectionId, boolean>>>({});
  const trackDraft = useCallback((id: SettingsSectionId, dirty: boolean) => {
    setEdited((prev) => Boolean(prev[id]) === dirty ? prev : { ...prev, [id]: dirty });
  }, []);
  const lastRequestedSectionNonceRef = useRef<number | null>(null);
  const [prismStudioExpanded, setPrismStudioExpanded] = useState<boolean>(false);

  useEffect(() => {
    if (themePref !== "prism") {
      setPrismStudioExpanded(false);
    }
  }, [themePref]);
  const [coordinatorNameDraft, setCoordinatorNameDraft] = useState<string>(
    () => v1CoordinatorProfile?.name || ""
  );
  const [coordinatorNameSaving, setCoordinatorNameSaving] = useState(false);
  const [coordinatorNameError, setCoordinatorNameError] = useState("");

  useEffect(() => {
    setCoordinatorNameDraft(v1CoordinatorProfile?.name || "");
    setCoordinatorNameError("");
  }, [v1CoordinatorProfile?.name, v1CoordinatorProfile?.revision]);

  const coordinatorTitle = measureChatTitle(coordinatorNameDraft, true);
  const coordinatorWarning = coordinatorTitle.tooLong || coordinatorTitle.invalid
    ? t("settings.coordinatorNameRequired") : coordinatorNameError;
  const handleSaveCoordinatorName = useCallback(async () => {
    const { title: trimmed, valid } = measureChatTitle(coordinatorNameDraft, true);
    if (!valid) {
      setCoordinatorNameError(t("settings.coordinatorNameRequired"));
      return;
    }
    setCoordinatorNameSaving(true);
    setCoordinatorNameError("");
    try {
      const saved = await v1Api.updateCoordinatorProfile(trimmed);
      setCoordinatorNameDraft(saved.name);
      onCoordinatorProfileSaved?.(saved);
      onNotify?.(t("settings.coordinatorNameSaved", { name: saved.name }), "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setCoordinatorNameError(msg);
      onNotify?.(msg, "error");
    } finally {
      setCoordinatorNameSaving(false);
    }
  }, [coordinatorNameDraft, onCoordinatorProfileSaved, onNotify, t]);

  useEffect(() => {
    if (!requestedSection) return;
    if (lastRequestedSectionNonceRef.current === requestedSection.nonce) return;
    lastRequestedSectionNonceRef.current = requestedSection.nonce;
    setSection(requestedSection.section);
  }, [requestedSection]);

  const paneRef = useRef<HTMLElement>(null);
  const previousSection = useRef(section);
  React.useLayoutEffect(() => {
    if (section === previousSection.current) return;
    previousSection.current = section;
    return revealSection(paneRef.current);
  }, [section]);
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const anchor = requestedSection?.section === section ? requestedSection.anchor : undefined;
    const target = anchor ? pane.querySelector<HTMLElement>(`[data-setting="${anchor}"]`) : null;
    if (!target) {
      pane.scrollTop = 0;
      return;
    }
    const frame = requestAnimationFrame(() => {
      const row = target.closest<HTMLElement>(".cy-setting-row, .cy-page-card") ?? target;
      // Only scroll the settings pane. Scrolling its ancestors can move the 3D room.
      pane.scrollTop += row.getBoundingClientRect().top - pane.getBoundingClientRect().top - 20;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      row.setAttribute("data-jump", "true");
    });
    const timer = window.setTimeout(() => pane.querySelector("[data-jump]")?.removeAttribute("data-jump"), 1800);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      pane.querySelector("[data-jump]")?.removeAttribute("data-jump");
    };
  }, [section, requestedSection]);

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
  const [notificationPreviews, setNotificationPreviews] = useState(true);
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
  const configRevision = useRef("");
  const configOperation = useRef(false);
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
  const diagnosticRequest = useRef(0);
  const [v1DiagLoading, setV1DiagLoading] = useState(false);
  const [diagnosticState, setDiagnosticState] = useState<
    "unchecked" | "ready" | "offline" | "notReady" | "missingHealth" | "missingCapabilities"
  >("unchecked");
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
  const [v1ProbingModelIds, setV1ProbingModelIds] = useState<Set<string>>(
    () => new Set()
  );
  const [v1BatchProbeRunning, setV1BatchProbeRunning] = useState(false);
  const [v1BatchProbeProgress, setV1BatchProbeProgress] =
    useState<BatchModelProbeProgress | null>(null);
  const [v1ProbeErrorsByModel, setV1ProbeErrorsByModel] = useState<
    Record<string, string>
  >({});
  const v1BatchProbeAbortRef = useRef<AbortController | null>(null);
  const [v1OpenCapsId, setV1OpenCapsId] = useState<string | null>(null);
  const [v1CapsByModel, setV1CapsByModel] = useState<Record<string, V1ModelCapabilities>>({});
  const routingModels = useMemo(() => (v1Models ?? []).map((model) => ({
    ...model,
    spec: {
      ...model.spec,
      efforts: filterModelEffortsByCapabilities(model, capabilitiesByModel?.[model.id] ?? v1CapsByModel[model.id]),
    },
  })), [v1Models, capabilitiesByModel, v1CapsByModel]);
  const [v1LoadingCapsId, setV1LoadingCapsId] = useState<string | null>(null);
  const [v1ProbingCapsId, setV1ProbingCapsId] = useState<string | null>(null);
  const [v1SavingOverrideKey, setV1SavingOverrideKey] = useState<string | null>(null);

  // V1 Legacy Subwake Config Import state
  const [legacyBusy, setLegacyBusy] = useState(false);
  const [legacyError, setLegacyError] = useState("");
  const [legacyPreview, setLegacyPreview] = useState<{
    file: string;
    kind: "projects" | "models";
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
  useEffect(() => trackDraft("permissions", rawConfigDirty), [rawConfigDirty, trackDraft]);
  const rawConfigLoadedRef = useRef(rawConfigLoaded);
  rawConfigLoadedRef.current = rawConfigLoaded;

  const nativeReady = false;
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
      if (window.subwake?.getDesktopPreferences) {
        try {
          const prefs = await desktopBridge.getDesktopPreferences();
          if (!cancelled && prefs) {
            setCloseToTray(prefs.closeToTray !== false);
            setNotificationsEnabled(prefs.notificationsEnabled !== false);
            setNotificationPreviews(prefs.notificationPreviews !== false);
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

  // Legacy Codex app-server RPC loaders removed in Subwake v0.3.0 (all Subwake state lives in Rust v1)
  const loadAccountSection = useCallback(async () => {
    setAccountLoading(false);
  }, []);

  // Load raw ~/.codex/config.toml file safely via Electron desktop bridge
  const loadRawConfig = useCallback(async (discard = false) => {
    if (!hasDesktopBridge() || configOperation.current || (rawConfigDirtyRef.current && !discard)) return;
    configOperation.current = true;
    setRawConfigLoading(true);
    setRawConfigError("");
    try {
      const file: CodexRawConfigFile = await desktopBridge.readCodexConfig();
      const resolvedPath = file?.path || "~/.codex/config.toml";
      const content = typeof file?.content === "string" ? file.content : "";
      const parsed = parseTopLevelTomlStrings(content);
      configRevision.current = file.revision;
      setRawConfigPath(resolvedPath);
      setRawConfigExists(Boolean(file?.exists));
      setRawConfigContent(content);
      setRawConfigSavedContent(content);
      setRawConfigLoaded(true);
      setNativeConfig(parsed);
      saveDefaultPolicyPrefs(parsed);
    } catch (err) {
      const msg = errorMessage(err);
      setRawConfigError(msg);
      notifyRef.current?.(msg, "error");
    } finally {
      configOperation.current = false;
      setRawConfigLoading(false);
    }
  }, []);

  const loadPermissionsSection = useCallback(async () => {
    if (!hasDesktopBridge()) {
      setPermissionsLoading(false);
      return;
    }
    setPermissionsLoading(true);
    try {
      await loadRawConfig();
    } finally {
      setPermissionsLoading(false);
    }
  }, [loadRawConfig]);

  const loadMemorySection = useCallback(async () => {
    setMemoryLoading(false);
  }, []);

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
    hasDesktopBridge() && typeof window.subwake?.v1Request === "function";

  const loadV1Diagnostics = useCallback(async () => {
    if (!hasV1Bridge) return;
    const request = ++diagnosticRequest.current;
    setV1DiagLoading(true);
    try {
      const [capsRes, healthRes] = await Promise.allSettled([
        v1Api.capabilities(),
        v1Api.health(),
      ]);
      if (request !== diagnosticRequest.current) return;
      const caps = capsRes.status === "fulfilled" ? capsRes.value : null;
      const health = healthRes.status === "fulfilled" ? healthRes.value : null;
      setV1Health(health);
      if (caps) {
        setLocalV1Caps(caps);
        if (caps.features?.length) {
          setV1ServicesSupported(hasV1Feature(caps, "model_services"));
          setV1CapsSupported(hasV1Feature(caps, "model_capabilities"));
        }
      }
      if (caps || health) setV1BackendAvailable(true);
      // Startup capabilities can still drive navigation, but cannot certify
      // the result of a later live health check.
      setDiagnosticState(!health ? (caps ? "missingHealth" : "offline")
        : health.status !== "ready" ? "notReady"
        : caps ? "ready" : "missingCapabilities");
    } finally {
      if (request === diagnosticRequest.current) setV1DiagLoading(false);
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

  // Consumers of a new capabilities object must not trigger another check.
  const haveCapabilities = Boolean(effectiveV1Caps);
  useEffect(() => {
    if (hasV1Bridge && (section === "memory" || !haveCapabilities)) void loadV1Diagnostics();
  }, [section, hasV1Bridge, haveCapabilities, loadV1Diagnostics]);

  useEffect(() => {
    if (hasV1Bridge && section === "models") void loadV1ModelsSection();
  }, [section, hasV1Bridge, loadV1ModelsSection]);

  // Subscribe to Rust v1 SSE events for live settings sync
  useEffect(() => {
    if (!hasV1Bridge) return;
    const unsubscribe = desktopBridge.onV1Event((evt) => {
      if (
        evt.kind === "model.saved" ||
        evt.kind === "model.probed" ||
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
      } else if (evt.kind === "legacy.imported") {
        void loadV1ModelsSection();
      }
    });
    return () => unsubscribe();
  }, [hasV1Bridge, v1OpenCapsId, loadV1ModelsSection]);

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

  // Load permissions config.toml when navigating to Permissions section
  useEffect(() => {
    if (section === "permissions" && hasDesktopBridge()) {
      void loadPermissionsSection();
    }
  }, [section, loadPermissionsSection]);

  // Trigger legacy section fetches on navigation or native readiness change
  useEffect(() => {
    if (!nativeReady) return;
    if (section === "account") {
      void loadAccountSection();
    } else if (section === "memory") {
      void loadMemorySection();
    }
  }, [
    section,
    nativeReady,
    connections?.chatgpt,
    loadAccountSection,
    loadMemorySection,
  ]);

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
    setAccountInfo((prev) => (prev ? { ...prev, account: null } : null));
    setRateLimits(null);
  }, []);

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
    const next = !(accountsState?.autoManage ?? false);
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

  const supportsModelPreferences = !hasV1Bridge || hasV1Feature(effectiveV1Caps, "model_preferences");
  const unavailablePreference = preferenceSlots.some(
    (id) => id !== null && !preferenceModels.some((entry) => entry.id === id)
  );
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
      if (hasV1Bridge) {
        const saved = await v1Api.setModelPreferences(preferenceSlots);
        onModelPreferencesSaved?.(saved.preferences);
      } else {
        await apiRequest("/api/model-preferences", { preferences: preferenceSlots });
        connectionsUpdatedRef.current();
      }
      setPreferenceDraft(null);
      setPreferenceSaved(true);
      notifyRef.current?.(t("models.savedBadge"), "success");
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setModelsBusy(false);
    }
  }, [hasV1Bridge, onModelPreferencesSaved, preferenceSlots, t]);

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

  const modelFilter = useModelFilter(v1ModelsList, v1ServicesById);
  const serviceNameSize = new TextEncoder().encode(svcDraft.name.trim()).byteLength;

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

  useEffect(() => {
    return () => {
      v1BatchProbeAbortRef.current?.abort();
      v1BatchProbeAbortRef.current = null;
    };
  }, []);

  const handleProbeV1Model = useCallback(
    async (modelId: string) => {
      setV1ProbingModelIds((prev) => {
        const next = new Set(prev);
        next.add(modelId);
        return next;
      });
      setV1ProbeErrorsByModel((prev) => {
        if (!(modelId in prev)) return prev;
        const next = { ...prev };
        delete next[modelId];
        return next;
      });
      try {
        await v1Api.probeModel(modelId);
        notifyRef.current?.(t("v1.probeModelOk"), "success");
      } catch (err) {
        const msg = errorMessage(err);
        setV1ProbeErrorsByModel((prev) => ({ ...prev, [modelId]: msg }));
        notifyRef.current?.(msg, "error");
      } finally {
        setV1ProbingModelIds((prev) => {
          const next = new Set(prev);
          next.delete(modelId);
          return next;
        });
        void loadV1ModelsSection();
      }
    },
    [loadV1ModelsSection, t]
  );

  const handleCancelProbeAllV1Models = useCallback(() => {
    v1BatchProbeAbortRef.current?.abort();
  }, []);

  const handleProbeAllV1Models = useCallback(async () => {
    const ids = modelFilter.visible.map((m) => m.id);
    if (ids.length === 0 || v1BatchProbeRunning) return;

    v1BatchProbeAbortRef.current?.abort();
    const controller = new AbortController();
    v1BatchProbeAbortRef.current = controller;

    setV1BatchProbeRunning(true);
    setV1BatchProbeProgress({
      total: ids.length,
      completed: 0,
      passed: 0,
      failed: 0,
      activeIds: [],
      cancelled: false,
    });
    setV1ProbeErrorsByModel((prev) => {
      const next = { ...prev };
      for (const id of ids) delete next[id];
      return next;
    });

    try {
      const result = await runBatchModelProbe({
        modelIds: ids,
        concurrency: 3,
        signal: controller.signal,
        probe: (id) => v1Api.probeModel(id),
        onProgress: (progress, latest) => {
          if (v1BatchProbeAbortRef.current !== controller) return;
          setV1BatchProbeProgress(progress);
          setV1ProbingModelIds(new Set(progress.activeIds));
          if (latest) {
            setV1ProbeErrorsByModel((prev) => {
              const next = { ...prev };
              if (latest.ok) {
                delete next[latest.modelId];
              } else {
                next[latest.modelId] =
                  latest.error || formatBatchProbeError(null);
              }
              return next;
            });
          }
        },
      });
      if (v1BatchProbeAbortRef.current !== controller) return;
      setV1BatchProbeProgress(result);
      if (result.cancelled) {
        notifyRef.current?.(
          t("v1.probeAllCancelled", {
            completed: result.completed,
            total: result.total,
            passed: result.passed,
            failed: result.failed,
          }),
          "info"
        );
      } else if (result.failed === 0) {
        notifyRef.current?.(
          t("v1.probeAllOk", { total: result.total }),
          "success"
        );
      } else {
        notifyRef.current?.(
          t("v1.probeAllPartial", {
            passed: result.passed,
            failed: result.failed,
          }),
          "error"
        );
      }
    } finally {
      if (v1BatchProbeAbortRef.current === controller) {
        v1BatchProbeAbortRef.current = null;
        setV1BatchProbeRunning(false);
        setV1ProbingModelIds(new Set());
        void loadV1ModelsSection();
        void onV1RefreshRef.current?.();
      }
    }
  }, [modelFilter.visible, v1BatchProbeRunning, loadV1ModelsSection, t]);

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
    async (modelId: string, feature?: string) => {
      setV1ProbingCapsId(modelId);
      try {
        const updated = await v1Api.probeModelCapabilities(modelId, feature ? [feature] : undefined);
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
      if (!name || !url || new TextEncoder().encode(name).byteLength > 128) return;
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
    async (svc: V1ModelService, upstreamId: string, efforts?: string[] | null) => {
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
            efforts: normalizeImportedReasoningEfforts(efforts),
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
          localStorage.setItem("subwake-ui-scale", next);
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
          localStorage.setItem("subwake-chat-density", next);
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
      if (window.subwake?.setDesktopPreferences) {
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

  const handleToggleNotifications = useCallback(async (preview = false) => {
    if (prefsBusy) return;
    const next = preview ? !notificationPreviews : !notificationsEnabled;
    const apply = preview ? setNotificationPreviews : setNotificationsEnabled;
    apply(next);
    setPrefsBusy(true);
    try {
      const res = await desktopBridge.setDesktopPreferences(preview
        ? { notificationPreviews: next } : { notificationsEnabled: next });
      setNotificationsEnabled(res.notificationsEnabled !== false);
      setNotificationPreviews(res.notificationPreviews !== false);
      if (
        typeof res?.closeToTray === "boolean" &&
        window.subwake?.setDesktopPreferences
      ) {
        setCloseToTray(res.closeToTray);
      }
    } catch (err) {
      apply(!next);
      notifyRef.current?.(errorMessage(err), "error");
    } finally {
      setPrefsBusy(false);
    }
  }, [notificationsEnabled, notificationPreviews, prefsBusy]);

  /* ------------------------------------------------------------------------ */
  /* Permissions & Sandbox Actions                                            */
  /* ------------------------------------------------------------------------ */

  const handleConfigWrite = useCallback(
    async (keyPath: string, value: unknown) => {
      if (!hasDesktopBridge() || configOperation.current || savingConfigKey !== null) return;
      configOperation.current = true;
      setSavingConfigKey(keyPath);
      setRawConfigError("");
      try {
        if (rawConfigContent !== rawConfigSavedContent) {
          throw new Error("Save or reload the raw configuration draft first.");
        }
        const current = await desktopBridge.readCodexConfig();
        const baseContent = current.content;
        if (rawConfigLoadedRef.current &&
            parseTopLevelTomlStrings(rawConfigSavedContent)[keyPath] !== parseTopLevelTomlStrings(baseContent)[keyPath]) {
          throw new Error("This setting changed on disk. Reload before editing it.");
        }
        const normalizedValue =
          typeof value === "string" && value.trim() ? value.trim() : null;
        const nextContent = upsertTopLevelTomlString(
          baseContent,
          keyPath,
          normalizedValue
        );
        const res = await desktopBridge.saveCodexConfig(nextContent, current.revision);
        configRevision.current = res.revision;
        if (res?.path) {
          setRawConfigPath(res.path);
        }
        const parsed = parseTopLevelTomlStrings(nextContent);
        setRawConfigExists(true);
        setRawConfigContent(nextContent);
        setRawConfigSavedContent(nextContent);
        setRawConfigLoaded(true);
        setNativeConfig(parsed);
        saveDefaultPolicyPrefs(parsed);
        notifyRef.current?.(t("settings.rawConfigSaved"), "success");
      } catch (err) {
        const detail = errorMessage(err);
        const msg = detail.includes("Cannot safely update this entry")
          ? t("settings.configManual") : detail;
        setRawConfigError(msg);
        notifyRef.current?.(msg, "error");
      } finally {
        configOperation.current = false;
        setSavingConfigKey(null);
      }
    },
    [rawConfigContent, rawConfigSavedContent, savingConfigKey, t]
  );

  const handleSaveRawConfig = useCallback(async () => {
    if (!hasDesktopBridge() || configOperation.current || !rawConfigDirty || rawConfigSaving || rawConfigLoading) return;
    configOperation.current = true;
    setRawConfigSaving(true);
    setRawConfigError("");
    try {
      // Textareas expose LF regardless of the file's line endings.
      const content = rawConfigSavedContent.includes("\r\n")
        ? rawConfigContent.replace(/\r?\n/g, "\r\n") : rawConfigContent;
      const res = await desktopBridge.saveCodexConfig(content, configRevision.current);
      configRevision.current = res.revision;
      if (res?.path) {
        setRawConfigPath(res.path);
      }
      const parsed = parseTopLevelTomlStrings(content);
      setRawConfigExists(true);
      setRawConfigContent(content);
      setRawConfigSavedContent(content);
      setRawConfigLoaded(true);
      setNativeConfig(parsed);
      saveDefaultPolicyPrefs(parsed);
      notifyRef.current?.(t("settings.rawConfigSaved"), "success");
    } catch (err) {
      const msg = errorMessage(err).includes("Configuration changed on disk")
        ? t("settings.configChanged") : errorMessage(err);
      setRawConfigError(msg);
      notifyRef.current?.(msg, "error");
    } finally {
      configOperation.current = false;
      setRawConfigSaving(false);
    }
  }, [rawConfigContent, rawConfigSavedContent, rawConfigDirty, rawConfigSaving, rawConfigLoading, t]);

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

  const handleStartSandboxSetup = useCallback(async (_mode: "elevated" | "unelevated") => {
    setSandboxSettingUp(false);
  }, []);

  /* ------------------------------------------------------------------------ */
  /* Projects Actions                                                         */
  /* ------------------------------------------------------------------------ */

  const sortedProjects = useMemo(
    () => [...projects].sort((a, b) => a.label.localeCompare(b.label)), [projects]
  );

  const handleAddProject = async () => {
    if (projectsBusy) return;
    setProjectsBusy(true);
    try {
      await onAddProject();
    } finally {
      setProjectsBusy(false);
    }
  };

  const handleOpenFolder = useCallback(async (folderPath: string) => {
    try {
      await desktopBridge.openPathSafe(folderPath, false);
    } catch (err) {
      notifyRef.current?.(errorMessage(err), "error");
    }
  }, []);

  /* ------------------------------------------------------------------------ */
  /* Legacy Subwake Config Import (Explicit Preview -> Commit)                  */
  /* ------------------------------------------------------------------------ */

  const runLegacyPreview = useCallback(
    async (file: string, kind: "projects" | "models") => {
      setLegacyBusy(true);
      setLegacyError("");
      try {
        const response = await v1Api.importLegacy({
          file,
          kind,
          preview: true,
        });
        setLegacyPreview({
          file,
          kind,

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
      await runLegacyPreview(picked.path, kind);
    },
    [legacyBusy, runLegacyPreview, t]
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
        expected_digest: legacyPreview.response.preview_digest,
      });
      setLegacyPreview((prev) =>
        prev ? { ...prev, committed: !response.preview, response } : null
      );
      if (response.preview) {
        setLegacyError(t("v1.configImportChanged"));
        notifyRef.current?.(t("v1.configImportChanged"), "info");
        return;
      }
      await loadV1ModelsSection();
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
  }, [legacyPreview, legacyBusy, loadV1ModelsSection, t]);

  const legacyStatusMeta = useCallback(
    (status: string): { label: string; tone: "done" | "active" | "warn" | "idle" } => {
      const norm = status.trim().toLowerCase();
      if (norm === "imported" || norm === "created" || norm === "updated") {
        return { label: t("v1.legacyStatusImported"), tone: "done" };
      }
      if (norm === "ready") {
        return { label: bi("就绪", "Ready"), tone: "active" };
      }
      if (norm === "reused" || norm === "existing" || norm === "already_imported") {
        return { label: t("v1.legacyStatusReused"), tone: "active" };
      }
      if (
        norm === "needs_configuration" ||
        norm === "needs_config" ||
        norm === "requires_configuration" ||
        norm === "requires_credential"
      ) {
        return { label: t("v1.legacyStatusNeedsConfig"), tone: "warn" };
      }
      if (norm === "skipped") {
        return { label: t("v1.legacyStatusSkipped"), tone: "idle" };
      }
      return { label: status, tone: "idle" };
    },
    [bi, t]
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
    setConfirmResetMemory(false);
    setMemoryBusy(false);
  }, []);

  const handleToggleFeature = useCallback(async (_feature: NativeExperimentalFeature) => {
    setTogglingFeature(null);
  }, []);

  const handleRefreshDiagnostics = useCallback(async () => {
    setMemoryLoading(true);
    try {
      await loadV1Diagnostics();
      await onV1RefreshRef.current?.();
    } finally {
      setMemoryLoading(false);
    }
  }, [loadV1Diagnostics]);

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


  const developerModeEnabled = Boolean(v1PromptInjectionSettings?.developer_mode);
  useEffect(() => {
    if (!developerModeEnabled) trackDraft("prompts", false);
  }, [developerModeEnabled, trackDraft]);
  const [devModeBusy, setDevModeBusy] = useState(false);

  const handleToggleDeveloperMode = useCallback(async () => {
    if (devModeBusy) return;
    const nextEnabled = !developerModeEnabled;
    setDevModeBusy(true);
    try {
      const view = await v1Api.setDeveloperMode(nextEnabled);
      onPromptInjectionSettingsSaved?.(view.settings);
      onNotify?.(
        nextEnabled
          ? t("settings.developerModeEnabledToast")
          : t("settings.developerModeDisabledToast"),
        "success"
      );
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setDevModeBusy(false);
    }
  }, [devModeBusy, developerModeEnabled, onNotify, onPromptInjectionSettingsSaved, t]);

  useEffect(() => {
    if (!developerModeEnabled && section === "prompts") {
      setSection("general");
    }
  }, [developerModeEnabled, section]);

  const navItems: Array<{
    id: SettingsSectionId;
    label: string;
    accent:
      | "blue"
      | "indigo"
      | "emerald"
      | "amber"
      | "cyan"
      | "violet"
      | "coral"
      | "purple"
      | "gold";
    icon: React.ReactNode;
  }> = [
    {
      id: "models",
      label: t("settings.navModels"),
      accent: "emerald",
      icon: <IconCpu size={14} />,
    },
    {
      id: "cli",
      label: t("settings.navCli"),
      accent: "cyan",
      icon: <IconTerminal size={14} />,
    },
    {
      id: "intensity",
      label: t("settings.navIntensity"),
      accent: "coral",
      icon: <IconGauge size={14} />,
    },
    {
      id: "orchestration",
      label: t("settings.navOrchestration"),
      accent: "indigo",
      icon: <IconUsers size={14} />,
    },
    {
      id: "architecture",
      label: t("settings.architecture.title"),
      accent: "purple",
      icon: <IconLayers size={14} />,
    },
    ...(developerModeEnabled
      ? [
          {
            id: "prompts" as const,
            label: t("settings.navPrompts"),
            accent: "violet" as const,
            icon: <IconSparkles size={14} />,
          },
        ]
      : []),
    {
      id: "general",
      label: t("settings.navGeneral"),
      accent: "blue",
      icon: <IconSliders size={14} />,
    },
    {
      id: "permissions",
      label: t("settings.navPermissions"),
      accent: "amber",
      icon: <IconShield size={14} />,
    },
    {
      id: "projects",
      label: t("settings.navProjects"),
      accent: "gold",
      icon: <IconFolder size={14} />,
    },
    {
      id: "memory",
      label: t("settings.navMemory"),
      accent: "violet",
      icon: <IconDatabase size={14} />,
    },
  ];

  /* ------------------------------------------------------------------------ */
  /* Render Helpers                                                           */
  /* ------------------------------------------------------------------------ */

  const renderOfflineBanner = () =>
    !backendReady ? (
      <div className="cy-settings-offline-banner" role="status">
        <span className="cy-alert-inline">
          <IconAlert size={15} />
          <span>{backendError || t("app.backendOffline")}</span>
        </span>
        {onReconnectBackend ? (
          <button
            type="button"
            className="cy-btn cy-btn-sm"
            onClick={onReconnectBackend}
          >
            <IconRefresh size={12} />
            <span>{t("v1.backendReconnectBtn")}</span>
          </button>
        ) : null}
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
    const autoManage = accountsState?.autoManage ?? false;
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
                        <CustomSelect
                          value={apiProvider}
                          disabled={accountsBusy}
                          ariaLabel={t("settings.accountsApiProviderLabel")}
                          options={API_PROVIDER_PRESETS.map((preset) => ({
                            value: preset.id,
                            label: t(preset.labelKey),
                          }))}
                          onChange={(val) =>
                            handleSelectApiProvider(val as ApiAccountProvider)
                          }
                        />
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
                        <CustomSelect
                          value={apiProtocol}
                          disabled={accountsBusy}
                          ariaLabel={t("models.formProtocol")}
                          options={[
                            { value: "", label: t("models.formProtocolAuto") },
                            { value: "responses", label: "Responses" },
                            { value: "chat_completions", label: "Chat Completions" },
                          ]}
                          onChange={(val) =>
                            setApiProtocol(val as "" | "responses" | "chat_completions")
                          }
                        />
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

      {/* Native ChatGPT Subscription (OAuth Login, One-Click Codex Import & Live Quota) */}
      {hasV1Bridge && (
        <ChatgptSubscriptionCard
          initialStatus={v1ChatgptAuth}
          onUpdated={async () => {
            await loadV1ModelsSection();
            await onV1RefreshRef.current?.();
            connectionsUpdatedRef.current();
          }}
          onNotify={(msg, tone) => notifyRef.current?.(msg, tone)}
        />
      )}

      {/* Legacy Subwake custom-models.json Quick-Import Card */}
      {hasV1Bridge && (
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconDownload size={15} />
              </span>
              <div>
                <h2 data-setting="subscription" className="cy-page-card-title">
                  {bi(
                    "导入旧版 Subwake 自定义 API 模型",
                    "Import Legacy Subwake Custom API Models"
                  )}
                </h2>
                <p className="cy-page-card-desc">
                  {bi(
                    "从旧版 Subwake 的 custom-models.json 导入自定义 API 模型。",
                    "Import custom API models from a legacy custom-models.json file."
                  )}
                </p>
              </div>
            </div>
            <div className="cy-page-card-actions">
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={legacyBusy}
                onClick={() => void handlePickLegacyImport("models")}
              >
                {legacyBusy ? (
                  <IconRefresh size={13} className="cy-spin" />
                ) : (
                  <IconDownload size={13} />
                )}
                <span>{t("v1.legacyPickModels")}</span>
              </button>
            </div>
          </div>

          <p className="cy-page-card-desc">{t("v1.legacyKeyNotice")}</p>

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

          {legacyPreview && legacyPreview.kind === "models" && (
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
              {legacyPreview.response.entries.length > 0 && (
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
                  <h2 data-setting="providers" className="cy-page-card-title">{t("v1.servicesTitle")}</h2>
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
                    maxLength={128}
                    placeholder="OpenAI / OpenRouter / Local vLLM"
                    value={svcDraft.name}
                    aria-invalid={serviceNameSize > 128}
                    disabled={modelsBusy}
                    onChange={(e) =>
                      setSvcDraft((prev) => ({ ...prev, name: e.target.value }))
                    }
                  />
                  {serviceNameSize > 128 && <small role="alert" className="cy-work-error">{t("v1.servicesNameSize", { n: serviceNameSize })}</small>}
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
                    readOnly={Boolean(svcEditingId)}
                    disabled={modelsBusy}
                    onChange={(e) =>
                      setSvcDraft((prev) => ({ ...prev, url: e.target.value }))
                    }
                  />
                  {svcEditingId && <small className="cy-service-help">{t("v1.servicesFixedUrl")}</small>}
                </label>
              </div>

              <ModelCredentialFields
                value={svcDraft}
                stored={Boolean(svcEditingId) && svcEditingHasKey}
                busy={modelsBusy}
                visible={svcShowKey}
                toggleVisible={() => setSvcShowKey((v) => !v)}
                onChange={(credentials) => setSvcDraft((prev) => ({ ...prev, ...credentials }))}
              />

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
                    disabled={modelsBusy || serviceNameSize > 128}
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
                              <span>{bi("已存密钥", "Key saved")}</span>
                            </span>
                          )}
                          {svc.api_key_env && (
                            <span className="cy-pill cy-mono" data-tone="active">
                              {svc.api_key_env}
                            </span>
                          )}
                          {linkedCount ? <button type="button" className="cy-pill cy-tabular cy-linked-models"
                            title={t("v1.servicesLinkedView")} onClick={() => modelFilter.showLinked(svc)}>
                            {t("v1.servicesLinkedModels", { count: linkedCount })}
                          </button> : <span className="cy-pill cy-tabular">
                            {t("v1.servicesLinkedModels", { count: linkedCount })}
                          </span>}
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
                              onClick={() => linkedCount ? modelFilter.showLinked(svc, undefined, true) : setSvcRemovingId(svc.id)}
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
                              aria-label={t("monitor.filterPlaceholder")}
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

                          <CustomSelect
                            className="cy-discover-wire-select"
                            ariaLabel={t("models.formProtocol")}
                            value={svcDiscoverWire}
                            options={[
                              { value: "chat_completions", label: "Chat Completions" },
                              { value: "responses", label: "Responses" },
                            ]}
                            onChange={(val) => setSvcDiscoverWire(val as V1Wire)}
                          />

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
                              const registered = modelFilter.registered(svc.id, dm.id, svcDiscoverWire);
                              const isRegistered = Boolean(registered);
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
                                    disabled={Boolean(svcRegisteringKey) || modelsBusy}
                                    onClick={() =>
                                      registered ? modelFilter.showLinked(svc, registered)
                                        : void handleRegisterV1Discovered(svc, dm.id, dm.efforts)
                                    }
                                  >
                                    {isRegistering ? (
                                      <IconRefresh size={11} className="cy-spin" />
                                    ) : registered ? <IconCheck size={11} /> : (
                                      <IconPlus size={11} />
                                    )}
                                    <span>{t(registered ? "v1.servicesShowModel" : "v1.servicesRegisterModel")}</span>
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
            <h2 data-setting="summary" className="cy-page-card-title">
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
            <CustomSelect
              value={v1Summary.model_id || ""}
              disabled={modelsBusy}
              ariaLabel={t("models.summarySectionTitle")}
              options={[
                { value: "", label: t("models.summaryAuto") },
                ...(v1Summary.model_id &&
                !v1ModelsList.some((m) => m.id === v1Summary.model_id)
                  ? [
                      {
                        value: v1Summary.model_id,
                        label: t("models.unavailableModel", { id: v1Summary.model_id }),
                        disabled: true,
                      },
                    ]
                  : []),
                ...v1ModelsList.map((entry) => ({
                  value: entry.id,
                  label: modelLabel(entry, true, v1ServicesById.get(entry.service_id || "")?.name),
                })),
              ]}
              onChange={(val) =>
                void handleUpdateV1Summary({
                  model_id: val || null,
                  automatic: v1Summary.automatic,
                })
              }
            />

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
          <CustomSelect
            value={summaryModel}
            disabled={modelsBusy || !connections}
            ariaLabel={t("models.summarySectionTitle")}
            options={[
              { value: "", label: t("models.summaryAuto") },
              ...(summaryModel &&
              !preferenceModels.some((entry) => entry.id === summaryModel)
                ? [
                    {
                      value: summaryModel,
                      label: t("models.unavailableModel", { id: summaryModel }),
                      disabled: true,
                    },
                  ]
                : []),
              ...preferenceModels.map((entry) => ({
                value: entry.id,
                label: [entry.name, entry.providerName].filter(Boolean).join(" · "),
              })),
            ]}
            onChange={(val) => void handleSummaryModelChange(val)}
          />
        )}
      </section>

      {/* Model preference ranking */}
      {(preferenceModels.length > 0 || preferenceSlots.some(Boolean)) && (
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div>
              <h2 data-setting="preference" className="cy-page-card-title">
                {t("models.preferencesTitle")}
              </h2>
              <p className="cy-page-card-desc">
                {!supportsModelPreferences
                  ? t("models.preferencesUpgrade")
                  : unavailablePreference
                    ? t("models.preferencesUnavailable")
                    : t("models.preferencesDesc")}
              </p>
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
                <CustomSelect
                  value={id ?? ""}
                  disabled={
                    modelsBusy || !connections || !supportsModelPreferences || (!preferenceModels.length && !id)
                  }
                  ariaLabel={t("models.prioritySlot", { index: index + 1 })}
                  options={[
                    { value: "", label: t("models.unset") },
                    ...(id && !preferenceModels.some((entry) => entry.id === id)
                      ? [
                          {
                            value: id,
                            label: t("models.unavailableModel", { id }),
                          },
                        ]
                      : []),
                    ...preferenceModels.map((entry) => {
                      const sourceLabel =
                        entry.source === "openai"
                          ? connections?.chatgpt
                            ? t("models.sourceChatgpt")
                            : t("models.sourceOpenai")
                          : [t("models.sourceApi"), entry.providerName].filter(Boolean).join(" · ");
                      return {
                        value: entry.id,
                        label: `${entry.name} · ${sourceLabel}`,
                        disabled:
                          entry.id !== id && preferenceSlots.includes(entry.id),
                      };
                    }),
                  ]}
                  onChange={(val) => updatePreferenceSlot(index, val || null)}
                />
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
              disabled={
                modelsBusy || !connections || !supportsModelPreferences ||
                !preferencesChanged || unavailablePreference
              }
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
            <h2 data-setting="api" className="cy-page-card-title">
              {t("models.customModelsTitle")}
            </h2>
            <span className="cy-pill cy-tabular">
              {hasV1Bridge ? v1ModelsList.length : customModels.length}
            </span>
          </div>

          <div className="cy-page-card-actions">
            {hasV1Bridge && v1ModelsList.length > 0 && (
              v1BatchProbeRunning ? (
                <>
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled
                  >
                    <IconRefresh size={12} className="cy-spin" />
                    <span className="cy-tabular">
                      {t("v1.probeAllProbing", {
                        completed: v1BatchProbeProgress?.completed ?? 0,
                        total: v1BatchProbeProgress?.total ?? v1ModelsList.length,
                      })}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost cy-btn-sm"
                    onClick={handleCancelProbeAllV1Models}
                  >
                    <IconX size={12} />
                    <span>{t("v1.probeAllCancel")}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={modelsBusy || v1ProbingModelIds.size > 0 || modelFilter.visible.length === 0}
                  onClick={() => void handleProbeAllV1Models()}
                >
                  <IconZap size={12} />
                  <span>{modelFilter.filtered ? t("chat.probeMatches", { n: modelFilter.visible.length }) : t("v1.probeAllModelsBtn")}</span>
                </button>
              )
            )}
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

        {hasV1Bridge && v1BatchProbeProgress && (
          <div className="cy-probe-batch-bar" role="status" aria-live="polite">
            <div className="cy-probe-batch-top">
              <span className="cy-probe-batch-title">
                {v1BatchProbeRunning ? (
                  <IconRefresh size={13} className="cy-spin" />
                ) : v1BatchProbeProgress.failed > 0 ? (
                  <IconAlert size={13} />
                ) : (
                  <IconCheck size={13} />
                )}
                <span className="cy-tabular">
                  {v1BatchProbeRunning
                    ? t("v1.probeAllSummaryRunning", {
                        completed: v1BatchProbeProgress.completed,
                        total: v1BatchProbeProgress.total,
                      })
                    : v1BatchProbeProgress.cancelled
                      ? t("v1.probeAllCancelled", {
                          completed: v1BatchProbeProgress.completed,
                          total: v1BatchProbeProgress.total,
                          passed: v1BatchProbeProgress.passed,
                          failed: v1BatchProbeProgress.failed,
                        })
                      : t("v1.probeAllSummaryDone", {
                          passed: v1BatchProbeProgress.passed,
                          total: v1BatchProbeProgress.total,
                        })}
                </span>
              </span>
              <div className="cy-probe-batch-stats">
                <span className="cy-pill cy-tabular" data-tone="done">
                  {t("v1.probeAllPassedCount", {
                    count: v1BatchProbeProgress.passed,
                  })}
                </span>
                {v1BatchProbeProgress.failed > 0 && (
                  <span className="cy-pill cy-tabular" data-tone="error">
                    {t("v1.probeAllFailedCount", {
                      count: v1BatchProbeProgress.failed,
                    })}
                  </span>
                )}
                {!v1BatchProbeRunning && (
                  <button
                    type="button"
                    className="cy-icon-btn"
                    aria-label={t("app.close")}
                    title={t("app.close")}
                    onClick={() => setV1BatchProbeProgress(null)}
                  >
                    <IconX size={12} />
                  </button>
                )}
              </div>
            </div>
            <div className="cy-probe-batch-track">
              <div
                className={cn(
                  "cy-probe-batch-fill",
                  v1BatchProbeProgress.failed > 0 &&
                    (v1BatchProbeProgress.passed === 0
                      ? "all-failed"
                      : "has-failures")
                )}
                style={{
                  width: `${
                    v1BatchProbeProgress.total > 0
                      ? Math.round(
                          (v1BatchProbeProgress.completed /
                            v1BatchProbeProgress.total) *
                            100
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
          </div>
        )}

        {hasV1Bridge ? (
          v1ModelsList.length === 0 ? (
            <div className="cy-page-empty-box">
              <p>{t("models.customModelsEmpty")}</p>
            </div>
          ) : (
            <div className="cy-custom-model-list">
              {modelFilter.filter}
              {modelFilter.visible.map((model) => {
                const protocolLabel =
                  model.spec.wire === "chat_completions"
                    ? "Chat Completions"
                    : "Responses";
                const contextLabel = formatCompactTokens(model.spec.context_tokens);
                const linkedSvc = model.service_id
                  ? v1ServicesById.get(model.service_id)
                  : undefined;
                const providerName = model.spec.auth !== "chatgpt" &&
                  apiProviderName(model.spec.url, linkedSvc?.name || model.providerName);
                const isRemoving = removingModelId === model.id;
                const isProbing = v1ProbingModelIds.has(model.id);
                const probeError = v1ProbeErrorsByModel[model.id];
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
                          {model.spec.auth === "chatgpt" && (
                            <span className="cy-pill" data-tone="done">
                              <IconSparkles size={10} />
                              <span>{t("models.sourceChatgpt")}</span>
                            </span>
                          )}
                          {providerName && (
                            <span className="cy-pill" data-tone="active">
                              <IconPlug size={10} />
                              <span>{providerName}</span>
                            </span>
                          )}
                          {!linkedSvc && model.encrypted_key && (
                            <span className="cy-pill" data-tone="done">
                              <IconKey size={10} />
                              <span>{bi("已存密钥", "Key saved")}</span>
                            </span>
                          )}
                          {!linkedSvc && model.spec.api_key_env && (
                            <span className="cy-pill cy-mono">
                              {model.spec.api_key_env}
                            </span>
                          )}
                          <ModelProbeStatus result={model.last_probe} />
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
                        {probeError && (
                          <div className="cy-model-probe-error" role="alert">
                            <IconAlert size={12} />
                            <span>{probeError}</span>
                          </div>
                        )}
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
                              disabled={modelsBusy || isProbing || v1BatchProbeRunning}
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
                                      : t("v1.capProbeAll", { count: 5 + (model.spec.efforts?.length ?? 0) })}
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
                                      statusLabel = check.rejected
                                                ? (check.fallback_to ? t("v1.capAlternative", { level: check.fallback_to }) : t("v1.capRejected"))
                                                : t("v1.capStatusFailed");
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
                                                <button type="button" className="cy-cap-ctrl-btn"
                                                  title={t("v1.capSingle")} aria-label={t("v1.capSingle") + " · " + feat}
                                                  disabled={isProbingCaps || isLoadingCaps}
                                                  onClick={() => void handleProbeV1Caps(model.id, feat)}>
                                                  <IconRefresh size={11} />
                                                </button>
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
        value: "prism",
        label: t("app.themePrism"),
        icon: (
          <IconSparkles
            size={13}
            className={
              prismSettings?.tone === "light"
                ? "cy-prism-light-accent-icon"
                : "cy-prism-accent-icon"
            }
          />
        ),
      },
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
      { label: t("command.openDrafts"), keys: ["Ctrl", "Shift", "K"] },
      { label: t("settings.shortcutSearchChat"), keys: ["Ctrl", "F"] },
      { label: t("settings.shortcutNewChat"), keys: ["Ctrl", "N"] },
      { label: t("settings.shortcutToggleSidebar"), keys: ["Ctrl", "B"] },
      { label: t("settings.shortcutToggleWorkspace"), keys: ["Ctrl", "J"] },
      { label: t("settings.shortcutSwitchPages"), keys: ["Ctrl", "1–9"] },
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

        {/* Global Coordinator Name Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconEdit size={15} />
              </span>
              <div>
                <h2 data-setting="coordinator" className="cy-page-card-title">
                  {t("settings.coordinatorNameTitle")}
                </h2>
                <p className="cy-page-card-desc">
                  {t("settings.coordinatorNameDesc")}
                </p>
              </div>
            </div>
          </div>
          <div className="cy-coord-name-form">
            <input
              type="text"
              className="cy-input cy-coord-name-input"
              aria-label={t("settings.coordinatorNameLabel")}
              value={coordinatorNameDraft}
              aria-invalid={Boolean(coordinatorWarning)}
              disabled={coordinatorNameSaving}
              placeholder={t("settings.coordinatorNamePlaceholder")}
              onChange={(e) => {
                setCoordinatorNameDraft(e.target.value);
                if (coordinatorNameError) setCoordinatorNameError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (coordinatorTitle.title !== v1CoordinatorProfile?.name) void handleSaveCoordinatorName();
                }
              }}
            />
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              disabled={
                coordinatorNameSaving ||
                !coordinatorTitle.valid ||
                coordinatorNameDraft.trim() === (v1CoordinatorProfile?.name || "").trim()
              }
              onClick={() => void handleSaveCoordinatorName()}
            >
              <IconSave size={13} />
              <span>
                {coordinatorNameSaving
                  ? t("settings.coordinatorNameSaving")
                  : t("settings.coordinatorNameSave")}
              </span>
            </button>
          </div>
          {coordinatorWarning ? (
            <div className="cy-update-callout" data-tone="error" role="alert">
              <IconAlert size={14} className="cy-update-callout-icon" />
              <span>{coordinatorWarning}</span>
            </div>
          ) : null}
        </section>

        {/* Visual Theme & Language Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconSun size={15} />
              </span>
              <h2 data-setting="theme" className="cy-page-card-title">{t("settings.themeLabel")}</h2>
            </div>
          </div>

          <div className="cy-setting-list cy-christmas-card">
            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <span data-setting="smooth" className="cy-setting-label">{t("settings.superSmoothLabel")}</span>
                <span className="cy-setting-desc" id="cy-smooth-desc">
                  {t("settings.superSmoothDesc")}
                  {superSmooth && <span className="cy-smooth-reduced"> {t("settings.superSmoothReduced")}</span>}
                </span>
              </div>
              <button
                type="button"
                className="cy-switch"
                role="switch"
                aria-label={t("settings.superSmoothLabel")}
                aria-describedby="cy-smooth-desc"
                aria-checked={superSmooth}
                onClick={() => onToggleSuperSmooth(!superSmooth)}
              >
                <span className="cy-switch-thumb" />
              </button>
            </div>
            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <span data-setting="snow" className="cy-setting-label">{t("settings.christmasModeLabel")}</span>
                <span className="cy-setting-desc" id="cy-christmas-desc">
                  {t("settings.christmasModeDesc")}
                  {christmasMode && " " + t("snowPlay.hint")}
                </span>
              </div>
              <button
                type="button"
                className="cy-switch"
                role="switch"
                aria-label={t("settings.christmasModeLabel")}
                aria-describedby="cy-christmas-desc"
                aria-checked={christmasMode}
                onClick={() => onToggleChristmasMode(!christmasMode)}
              >
                <span className="cy-switch-thumb" />
              </button>
            </div>
            {christmasMode && (
              <SnowControls
                snowDensity={snowDensity} onChangeSnowDensity={onChangeSnowDensity}
                snowPlayEnabled={snowPlayEnabled} onToggleSnowPlay={onToggleSnowPlay}
                onClearSnow={onClearSnow}
              />
            )}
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
                          : opt.value === "prism"
                            ? prismSettings?.tone === "light"
                              ? "cy-theme-preview-prism-light"
                              : "cy-theme-preview-prism"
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

          {prismSettings && onUpdatePrismSettings && (() => {
            const isPrismActive = themePref === "prism";
            const showStudio = isPrismActive || prismStudioExpanded;
            const tone = prismSettings.tone;
            const effectStyle = prismSettings.effectStyle;
            const cfg = getActivePrismToneConfig(prismSettings);
            const presets = PRISM_COLOR_PRESETS[tone];
            const isCustomColorMode = cfg.colorMode === "custom";
            const activePresetId = isCustomColorMode
              ? null
              : matchingPrismPresetId(cfg.colors, tone);
            const isDefault = isDefaultPrismToneConfig(cfg, tone);

            if (!showStudio) {
              return (
                <div className="cy-prism-studio-collapsed">
                  <button
                    type="button"
                    className="cy-prism-studio-expand-btn"
                    onClick={() => {
                      setPrismStudioExpanded(true);
                      onChangeTheme("prism");
                    }}
                  >
                    <IconSparkles size={13} className="cy-prism-accent-icon" />
                    <span>{t("settings.prismStudioExpand")}</span>
                    <IconChevronRight size={13} />
                  </button>
                </div>
              );
            }

            return (
              <div
                className="cy-prism-studio"
                data-prism-tone={tone}
                data-prism-effect={effectStyle}
              >
                <div className="cy-prism-studio-head">
                  <div className="cy-prism-studio-title-wrap">
                    <span className="cy-prism-studio-title">
                      <IconSparkles
                        size={14}
                        className={
                          tone === "light"
                            ? "cy-prism-light-accent-icon"
                            : "cy-prism-accent-icon"
                        }
                      />
                      <span>{t("settings.prismStudioTitle")}</span>
                    </span>
                    <span className="cy-prism-studio-desc">
                      {t("settings.prismStudioDesc")}
                    </span>
                  </div>
                  <div className="cy-prism-studio-head-actions">
                    {onResetPrismSettings && (
                      <button
                        type="button"
                        className="cy-btn cy-btn-ghost cy-btn-sm"
                        disabled={isDefault}
                        onClick={() => onResetPrismSettings()}
                        title={t("settings.prismReset")}
                      >
                        <IconRefresh size={12} />
                        <span>{t("settings.prismReset")}</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* 1. Background Effect Style (Fluid vs Pure Dynamic Glow) & 2. Appearance Tone (Dark vs Light) */}
                <div className="cy-prism-studio-modes">
                  <div className="cy-prism-mode-card">
                    <div className="cy-prism-mode-meta">
                      <div className="cy-prism-slider-label">
                        {t("settings.prismEffectLabel")}
                      </div>
                      <div className="cy-prism-slider-hint">
                        {t("settings.prismEffectDesc")}
                      </div>
                    </div>
                    <div
                      className="cy-settings-segmented cy-prism-mode-tabs"
                      role="radiogroup"
                      aria-label={t("settings.prismEffectLabel")}
                    >
                      {(["fluid", "glow"] as const).map((style) => {
                        const active = effectStyle === style;
                        return (
                          <button
                            key={style}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={cn("cy-settings-seg-btn", active && "is-active")}
                            onClick={() => {
                              if (!isPrismActive) onChangeTheme("prism");
                              onUpdatePrismSettings({ effectStyle: style });
                            }}
                          >
                            {style === "fluid"
                              ? t("settings.prismEffectFluid")
                              : t("settings.prismEffectGlow")}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="cy-prism-mode-card">
                    <div className="cy-prism-mode-meta">
                      <div className="cy-prism-slider-label">
                        {t("settings.prismToneLabel")}
                      </div>
                      <div className="cy-prism-slider-hint">
                        {t("settings.prismToneDesc")}
                      </div>
                    </div>
                    <div
                      className="cy-settings-segmented cy-prism-mode-tabs"
                      role="radiogroup"
                      aria-label={t("settings.prismToneLabel")}
                    >
                      {(["dark", "light"] as const).map((nextTone) => {
                        const active = tone === nextTone;
                        return (
                          <button
                            key={nextTone}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={cn("cy-settings-seg-btn", active && "is-active")}
                            onClick={() => {
                              if (!isPrismActive) onChangeTheme("prism");
                              onUpdatePrismSettings({ tone: nextTone });
                            }}
                          >
                            {nextTone === "dark" ? (
                              <IconMoon size={12} />
                            ) : (
                              <IconSun size={12} />
                            )}
                            <span>
                              {nextTone === "dark"
                                ? t("settings.prismToneDark")
                                : t("settings.prismToneLight")}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* 3. Flow Speed & Mouse Interaction Strength */}
                <div className="cy-prism-studio-sliders">
                  <div className="cy-prism-slider-card">
                    <div className="cy-prism-slider-top">
                      <div>
                        <div className="cy-prism-slider-label">
                          {t("settings.prismFlowSpeed")}
                        </div>
                        <div className="cy-prism-slider-hint">
                          {t("settings.prismFlowSpeedDesc")}
                        </div>
                      </div>
                      <span className="cy-prism-slider-value cy-tabular">
                        {cfg.flowSpeed === 0
                          ? t("settings.prismFlowPaused")
                          : `${cfg.flowSpeed}%`}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      value={cfg.flowSpeed}
                      className="cy-prism-range"
                      style={{ "--range-pct": `${cfg.flowSpeed}%` } as React.CSSProperties}
                      aria-label={t("settings.prismFlowSpeed")}
                      onChange={(e) =>
                        onUpdatePrismSettings({
                          toneConfig: { flowSpeed: Number(e.target.value) },
                        })
                      }
                    />
                  </div>

                  <div className="cy-prism-slider-card">
                    <div className="cy-prism-slider-top">
                      <div>
                        <div className="cy-prism-slider-label">
                          {t("settings.prismMouseStrength")}
                        </div>
                        <div className="cy-prism-slider-hint">
                          {t("settings.prismMouseStrengthDesc")}
                        </div>
                      </div>
                      <span className="cy-prism-slider-value cy-tabular">
                        {cfg.mouseStrength === 0
                          ? t("settings.prismMouseOff")
                          : `${cfg.mouseStrength}%`}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      value={cfg.mouseStrength}
                      className="cy-prism-range"
                      style={{ "--range-pct": `${cfg.mouseStrength}%` } as React.CSSProperties}
                      aria-label={t("settings.prismMouseStrength")}
                      onChange={(e) =>
                        onUpdatePrismSettings({
                          toneConfig: { mouseStrength: Number(e.target.value) },
                        })
                      }
                    />
                  </div>
                </div>

                {/* 4. Liquid / Glow Colors & Presets */}
                <div className="cy-prism-colors-block">
                  <div className="cy-prism-colors-head">
                    <span className="cy-prism-slider-label">
                      {effectStyle === "glow"
                        ? t("settings.prismGlowColorsLabel")
                        : t("settings.prismColorsLabel")}
                    </span>
                    <span className="cy-prism-slider-hint">
                      {t("settings.prismColorsDesc")}
                    </span>
                  </div>

                  <div
                    className="cy-prism-presets-row"
                    role="radiogroup"
                    aria-label={
                      effectStyle === "glow"
                        ? t("settings.prismGlowColorsLabel")
                        : t("settings.prismColorsLabel")
                    }
                  >
                    {presets.map((preset) => {
                      const active = !isCustomColorMode && activePresetId === preset.id;
                      const swatchBg = `linear-gradient(135deg, ${preset.colors[0]} 0%, ${preset.colors[1]} 36%, ${preset.colors[2]} 68%, ${preset.colors[3]} 100%)`;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          role="radio"
                          className={cn("cy-prism-preset-btn", active && "is-active")}
                          aria-checked={active}
                          onClick={() =>
                            onUpdatePrismSettings({
                              toneConfig: {
                                colorMode: "preset",
                                colors: [...preset.colors] as [
                                  string,
                                  string,
                                  string,
                                  string,
                                ],
                              },
                            })
                          }
                        >
                          <span
                            className="cy-prism-preset-swatch"
                            style={{ background: swatchBg }}
                            aria-hidden="true"
                          />
                          <span>{t(preset.labelKey)}</span>
                          {active && <IconCheck size={11} className="cy-prism-preset-check" />}
                        </button>
                      );
                    })}

                    <button
                      type="button"
                      role="radio"
                      className={cn(
                        "cy-prism-preset-btn cy-prism-preset-custom",
                        isCustomColorMode && "is-active"
                      )}
                      aria-checked={isCustomColorMode}
                      onClick={() => {
                        const targetCustom = [...cfg.customColors] as [
                          string,
                          string,
                          string,
                          string,
                        ];
                        onUpdatePrismSettings({
                          toneConfig: {
                            colorMode: "custom",
                            colors: targetCustom,
                            customColors: targetCustom,
                          },
                        });
                      }}
                    >
                      <span
                        className="cy-prism-preset-swatch is-custom"
                        style={{
                          background: `conic-gradient(from 0deg, ${cfg.customColors[0]}, ${cfg.customColors[1]}, ${cfg.customColors[2]}, ${cfg.customColors[3]}, ${cfg.customColors[0]})`,
                        }}
                        aria-hidden="true"
                      />
                      <span>{t("settings.prismPresetCustom")}</span>
                      {isCustomColorMode && (
                        <IconCheck size={11} className="cy-prism-preset-check" />
                      )}
                    </button>
                  </div>

                  {isCustomColorMode && (
                    <div className="cy-prism-swatches-row">
                      {cfg.colors.map((hex, idx) => {
                        const streamLabel = t(
                          effectStyle === "glow"
                            ? "settings.prismGlowStream"
                            : "settings.prismColorStream",
                          { index: idx + 1 }
                        );
                        return (
                          <label
                            key={`${tone}-color-${idx}`}
                            className="cy-prism-swatch-item"
                          >
                            <span
                              className="cy-prism-swatch-well"
                              style={{ backgroundColor: hex }}
                            >
                              <input
                                type="color"
                                value={hex}
                                className="cy-prism-color-input"
                                aria-label={streamLabel}
                                onChange={(e) => {
                                  const nextColors = [...cfg.colors] as [
                                    string,
                                    string,
                                    string,
                                    string,
                                  ];
                                  nextColors[idx] = e.target.value;
                                  onUpdatePrismSettings({
                                    toneConfig: {
                                      colorMode: "custom",
                                      colors: nextColors,
                                      customColors: [...nextColors] as [
                                        string,
                                        string,
                                        string,
                                        string,
                                      ],
                                    },
                                  });
                                }}
                              />
                            </span>
                            <span className="cy-prism-swatch-meta">
                              <span className="cy-prism-swatch-name">
                                {streamLabel}
                              </span>
                              <span className="cy-prism-swatch-hex cy-tabular">
                                {hex.toUpperCase()}
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          <div className="cy-setting-list cy-settings-appearance-rows">
            {onChangeAccentColor && (() => {
              const activePresetId = matchingAccentPresetId(accentColor);
              const isCustom = activePresetId === null;
              const isDefault = isDefaultAccentColor(accentColor);
              return (
                <div className="cy-setting-row cy-settings-accent-row">
                  <div className="cy-settings-accent-top">
                    <div className="cy-setting-info">
                      <span className="cy-setting-label">
                        {t("settings.accentColorLabel")}
                      </span>
                      <span className="cy-setting-desc">
                        {t("settings.accentColorDesc")}
                      </span>
                    </div>
                    <div className="cy-settings-accent-meta">
                      <span className="cy-settings-accent-hex-chip cy-tabular">
                        <span className="cy-settings-accent-preview-dot" />
                        <span>{accentColor.toUpperCase()}</span>
                      </span>
                      {!isDefault && (
                        <button
                          type="button"
                          className="cy-btn cy-btn-ghost cy-btn-sm"
                          onClick={() => onChangeAccentColor(DEFAULT_ACCENT_COLOR)}
                        >
                          <IconRefresh size={12} />
                          <span>{t("settings.accentReset")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div
                    className="cy-settings-accent-swatches"
                    role="radiogroup"
                    aria-label={t("settings.accentColorLabel")}
                  >
                    {ACCENT_COLOR_PRESETS.map((preset) => {
                      const active = activePresetId === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={cn("cy-accent-dot", active && "is-active")}
                          style={{ backgroundColor: preset.hex }}
                          title={t(preset.labelKey)}
                          aria-label={t(preset.labelKey)}
                          onClick={() => onChangeAccentColor(preset.hex)}
                        />
                      );
                    })}
                    <label
                      className={cn(
                        "cy-accent-dot cy-accent-dot-custom",
                        isCustom && "is-active"
                      )}
                      title={`${t("settings.accentCustom")} (${accentColor.toUpperCase()})`}
                    >
                      <input
                        type="color"
                        value={accentColor}
                        className="cy-accent-color-input"
                        aria-label={t("settings.accentCustom")}
                        onChange={(e) => onChangeAccentColor(e.target.value)}
                      />
                    </label>
                  </div>
                </div>
              );
            })()}

            {onToggleUi3dMode && (
              <div className="cy-setting-row">
                <div className="cy-setting-info">
                  <span data-setting="room" className="cy-setting-label">
                    {t("settings.ui3dModeLabel")}
                  </span>
                  <span className="cy-setting-desc">
                    {t("settings.ui3dModeDesc")}
                  </span>
                </div>
                <div className="cy-settings-3d-controls">
                  <span className={cn("cy-settings-3d-badge", ui3dMode && "is-on")}>
                    <IconBox3d size={12} />
                    <span>
                      {ui3dMode ? t("settings.ui3dModeOn") : t("settings.ui3dModeOff")}
                    </span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={ui3dMode}
                    aria-label={t("settings.ui3dModeLabel")}
                    className="cy-switch"
                    onClick={() => onToggleUi3dMode(!ui3dMode)}
                  >
                    <span className="cy-switch-thumb" />
                  </button>
                </div>
              </div>
            )}

            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <span data-setting="language" className="cy-setting-label">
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
                <span data-setting="scale" className="cy-setting-label">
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
                <span data-setting="density" className="cy-setting-label">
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
              <h2 data-setting="tray" className="cy-page-card-title">{t("settings.trayTitle")}</h2>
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
                  id="cy-notif-label" data-setting="notification"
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
            <div className="cy-setting-row">
              <div className="cy-setting-info">
                <span id="cy-notif-preview" className="cy-setting-label">{t("settings.notificationPreviews")}</span>
                <span id="cy-notif-preview-hint" className="cy-setting-desc">{t("settings.notificationPreviewsHint")}</span>
              </div>
              <button type="button" className="cy-switch" role="switch" aria-checked={notificationPreviews}
                aria-labelledby="cy-notif-preview" aria-describedby="cy-notif-preview-hint"
                disabled={prefsBusy || !notificationsEnabled} onClick={() => void handleToggleNotifications(true)}>
                <span className="cy-switch-thumb" />
              </button>
            </div>
          </div>
        </section>

        {/* Developer Mode Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon is-violet">
                <IconFileCode size={15} />
              </span>
              <div>
                <h2 data-setting="developer" className="cy-page-card-title">
                  {t("settings.developerModeTitle")}
                </h2>
                <p className="cy-page-card-desc">
                  {t("settings.developerModeSubtitle")}
                </p>
              </div>
            </div>
          </div>

          <div className="cy-setting-list">
            <div className="cy-setting-row">
              <div className="cy-setting-meta">
                <span
                  id="cy-dev-mode-label"
                  className="cy-setting-label cy-setting-label-with-icon"
                >
                  <IconSparkles size={14} className="cy-setting-label-icon" />
                  <span>{t("settings.developerModeToggle")}</span>
                </span>
                <span className="cy-setting-desc">
                  {t("settings.developerModeDesc")}
                </span>
              </div>
              <div className="cy-pi-dev-controls">
                {developerModeEnabled ? (
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost cy-btn-sm"
                    onClick={() => setSection("prompts")}
                  >
                    <span>{t("settings.developerModeOpenPrompts")}</span>
                    <IconChevronRight size={12} />
                  </button>
                ) : null}
                <button
                  type="button"
                  role="switch"
                  aria-checked={developerModeEnabled}
                  aria-labelledby="cy-dev-mode-label"
                  className="cy-switch"
                  disabled={devModeBusy || !backendReady}
                  onClick={() => void handleToggleDeveloperMode()}
                >
                  <span className="cy-switch-thumb" />
                </button>
              </div>
            </div>
          </div>
        </section>

        {desktopUpdate && <UpdateSettings status={desktopUpdate} />}

        {/* Keyboard Shortcuts Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconCommand size={15} />
              </span>
              <h2 data-setting="shortcuts" className="cy-page-card-title">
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
    const rawServiceTier = readStringConfig(nativeConfig, "service_tier", "")
      .trim()
      .toLowerCase();
    const serviceTier =
      rawServiceTier === "default" || rawServiceTier === "standard"
        ? ""
        : rawServiceTier === "priority"
          ? "fast"
          : rawServiceTier;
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

    const disabledControls =
      !hasDesktopBridge() || permissionsLoading || savingConfigKey !== null || rawConfigLoading || rawConfigDirty || rawConfigSaving;

    const serviceTierOptions: CustomSelectOption[] = [
      { value: "", label: t("chat.serviceTierDefault") },
      ...(serviceTier &&
      serviceTier !== "fast" &&
      serviceTier !== "ultrafast" &&
      serviceTier !== "flex"
        ? [{ value: serviceTier, label: serviceTier }]
        : []),
      { value: "fast", label: t("chat.serviceTierFast") },
      { value: "ultrafast", label: t("chat.serviceTierUltrafast") },
      { value: "flex", label: t("chat.serviceTierFlex") },
    ];

    const reasoningEffortOptions: CustomSelectOption[] = [
      { value: "", label: t("chat.effortDefault") },
      ...(reasoningEffort &&
      !(REASONING_EFFORT_OPTIONS as readonly string[]).includes(reasoningEffort)
        ? [{ value: reasoningEffort, label: reasoningEffort }]
        : []),
      ...REASONING_EFFORT_OPTIONS.map((opt) => ({ value: opt, label: opt })),
    ];

    const webSearchOptions: CustomSelectOption[] = [
      ...(webSearch &&
      webSearch !== "disabled" &&
      webSearch !== "cached" &&
      webSearch !== "live"
        ? [{ value: webSearch, label: webSearch }]
        : []),
      { value: "disabled", label: t("settings.webSearchDisabled") },
      { value: "cached", label: t("settings.webSearchCached") },
      { value: "live", label: t("settings.webSearchLive") },
    ];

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
              {t(globalPermissions ? "v1.permGlobalDescription" : "settings.permissionsTitle")}
            </p>
          </div>
          {hasDesktopBridge() && (
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={permissionsLoading}
              onClick={() => {
                void loadPermissionsSection();
                if (globalPermissions) void onV1Refresh?.();
              }}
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

        {globalPermissions && onChangeGlobalPermissions && (
          <section className="cy-page-card">
            <div className="cy-page-card-head">
              <div className="cy-page-card-title-row">
                <span className="cy-page-card-icon"><IconShield size={15} /></span>
                <h2 data-setting="supervision" className="cy-page-card-title">{t("v1.permGlobal")}</h2>
              </div>
            </div>
            <div className="cy-v1-perm-matrix">
              <PermissionMatrix
                permissions={globalPermissions.permissions}
                supervisorModelId={globalPermissions.supervisor_model_id}
                onSupervisorChange={(supervisor_model_id) => onChangeGlobalPermissions({ supervisor_model_id })}
                supervisorOptions={v1ModelsList.map((model) => ({
                  value: model.id,
                  label: modelLabel(model, true, v1ServicesById.get(model.service_id || "")?.name),
                  description: model.spec.auth === "chatgpt" ? t("models.sourceChatgpt") : t("models.sourceApi"),
                }))}
                fullAccess={globalPermissions.full_access}
                onFullAccessChange={(full_access) => onChangeGlobalPermissions({ full_access })}
                onChange={onChangeGlobalPermissions}
                disabled={!backendReady}
              />
            </div>
          </section>
        )}

        {/* config.toml Execution Policy Card */}
        <section className="cy-page-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconShield size={15} />
              </span>
              <h2 className="cy-page-card-title">
                {t(globalPermissions ? "v1.permLegacyTitle" : "settings.permissionsTitle")}
              </h2>
            </div>
          </div>

          {rawConfigDirty && <p className="cy-setting-desc" role="status">{t("settings.configEditHint")}</p>}
          {rawConfigError && !rawConfigOpen && <p className="cy-alert" role="alert">{rawConfigError}</p>}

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
                <CustomSelect
                  id="cy-cfg-approval-policy"
                  value={approvalPolicy}
                  disabled={disabledControls}
                  ariaLabel={t("settings.approvalPolicyLabel")}
                  options={[
                    { value: "untrusted", label: t("chat.approvalUntrusted") },
                    { value: "on-request", label: t("chat.approvalOnRequest") },
                    { value: "never", label: t("chat.approvalNever") },
                  ]}
                  onChange={(val) =>
                    void handleConfigWrite("approval_policy", val)
                  }
                />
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
                <CustomSelect
                  id="cy-cfg-approvals-reviewer"
                  value={approvalsReviewer}
                  disabled={disabledControls}
                  ariaLabel={t("settings.approvalsReviewerLabel")}
                  options={[
                    { value: "user", label: t("chat.reviewerUser") },
                    { value: "auto_review", label: t("chat.reviewerAuto") },
                  ]}
                  onChange={(val) =>
                    void handleConfigWrite("approvals_reviewer", val)
                  }
                />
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
                <CustomSelect
                  id="cy-cfg-sandbox-mode"
                  value={sandboxMode}
                  disabled={disabledControls}
                  ariaLabel={t("settings.sandboxModeLabel")}
                  options={[
                    { value: "read-only", label: t("chat.permReadOnly") },
                    {
                      value: "workspace-write",
                      label: t("chat.permWorkspaceWrite"),
                    },
                    {
                      value: "danger-full-access",
                      label: t("chat.permFullAccess"),
                    },
                  ]}
                  onChange={(val) =>
                    void handleConfigWrite("sandbox_mode", val)
                  }
                />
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
                <CustomSelect
                  id="cy-cfg-service-tier"
                  value={serviceTier}
                  disabled={disabledControls}
                  ariaLabel={t("settings.serviceTierLabel")}
                  options={serviceTierOptions}
                  onChange={(val) =>
                    void handleConfigWrite("service_tier", val || null)
                  }
                />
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
                <CustomSelect
                  id="cy-cfg-reasoning-effort"
                  value={reasoningEffort}
                  disabled={disabledControls}
                  ariaLabel={t("settings.reasoningEffortLabel")}
                  options={reasoningEffortOptions}
                  onChange={(val) =>
                    void handleConfigWrite(
                      "model_reasoning_effort",
                      val || null
                    )
                  }
                />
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
                <CustomSelect
                  id="cy-cfg-reasoning-summary"
                  value={reasoningSummary}
                  disabled={disabledControls}
                  ariaLabel={t("settings.reasoningSummaryLabel")}
                  options={[
                    { value: "auto", label: t("settings.summaryAuto") },
                    { value: "concise", label: t("settings.summaryConcise") },
                    { value: "detailed", label: t("settings.summaryDetailed") },
                    { value: "none", label: t("settings.summaryNone") },
                  ]}
                  onChange={(val) =>
                    void handleConfigWrite("model_reasoning_summary", val)
                  }
                />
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
                <CustomSelect
                  id="cy-cfg-web-search"
                  value={webSearch}
                  disabled={disabledControls}
                  ariaLabel={t("settings.webSearchLabel")}
                  options={webSearchOptions}
                  onChange={(val) => void handleConfigWrite("web_search", val)}
                />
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
                        onClick={() => void loadRawConfig(true)}
                      >
                        <IconRefresh
                          size={12}
                          className={rawConfigLoading ? "cy-spin" : undefined}
                        />
                        <span>{t(rawConfigDirty ? "settings.configDiscardReload" : "settings.rawConfigReload")}</span>
                      </button>
                      <button
                        type="button"
                        className="cy-btn cy-btn-primary cy-btn-sm"
                        disabled={
                          !hasDesktopBridge() ||
                          !rawConfigDirty ||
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
                    disabled={rawConfigLoading || rawConfigSaving || savingConfigKey !== null || !rawConfigLoaded}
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
            <span className="cy-pill cy-tabular">{sortedProjects.length}</span>
          </div>
        </div>

        {sortedProjects.length === 0 ? (
          <div className="cy-page-empty-box">
            <IconFolder size={22} />
            <p>{t("settings.projectsEmpty")}</p>
          </div>
        ) : (
          <div className="cy-project-list">
            {sortedProjects.map((item) => (
              <div key={item.id} className="cy-project-item">
                <div className="cy-project-info">
                  <span className="cy-project-icon" aria-hidden="true">
                    <IconFolder size={16} />
                  </span>
                  <div className="cy-project-text">
                    <div className="cy-project-title-row">
                      <span className="cy-project-name">{item.label}</span>
                      <span className="cy-pill" data-tone="active">Rust v1</span>
                    </div>
                    <span
                      className="cy-project-path cy-mono"
                      title={item.cwd}
                    >
                      {item.cwd}
                    </span>
                    {hasV1Feature(effectiveV1Caps, "project_hook_permissions") && (
                      <ProjectHookPermission key={item.id} projectId={item.id} />
                    )}
                  </div>
                </div>

                <div className="cy-project-actions">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    onClick={() => void handleOpenFolder(item.cwd)}
                  >
                    <IconFolderOpen size={13} />
                    <span>{t("settings.projectsOpenFolder")}</span>
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost cy-btn-sm cy-model-del-btn"
                    disabled={projectsBusy}
                    onClick={() => onRemoveProject(item)}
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

      {/* Unified Cross-Harness Import Card (Conversations, Skills, MCP) */}
      {hasV1Bridge && onOpenHarnessImport ? (
        <section className="cy-page-card cy-legacy-import-card">
          <div className="cy-page-card-head">
            <div className="cy-page-card-title-row">
              <span className="cy-page-card-icon">
                <IconDownload size={15} />
              </span>
              <div>
                <h2 data-setting="imports" className="cy-page-card-title">{t("v1.harnessImportCardTitle")}</h2>
                <p className="cy-page-card-desc">{t("v1.harnessImportCardDesc")}</p>
              </div>
            </div>
          </div>

          <div className="cy-legacy-actions">
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              onClick={() => onOpenHarnessImport("chats")}
            >
              <IconZap size={13} />
              <span>{t("v1.harnessTabChats")}</span>
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => onOpenHarnessImport("skills")}
            >
              <IconBook size={13} />
              <span>{t("v1.harnessTabSkills")}</span>
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => onOpenHarnessImport("mcp")}
            >
              <IconPlug size={13} />
              <span>{t("v1.harnessTabMcp")}</span>
            </button>
          </div>
        </section>
      ) : null}

      {/* Rust v1 Legacy Subwake Config Import Card */}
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

            <p className="cy-page-card-desc">{t("v1.legacyKeyNotice")}</p>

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

  const diagnosticIssue = {
    unchecked: "",
    ready: "",
    offline: bi("无法连接后端，请检查服务并重新刷新。", "Cannot reach the backend. Check the service and refresh."),
    missingHealth: bi("已获取能力清单，但无法确认后端状态。", "Capabilities loaded, but the health check failed."),
    missingCapabilities: bi("后端已响应，但无法获取能力清单。", "The backend responded, but capabilities could not be loaded."),
    notReady: bi("后端仍未就绪，请稍后刷新。", "The backend is not ready yet. Refresh in a moment."),
  }[diagnosticState];
  const diagnosticTone = v1DiagLoading ? "active" : diagnosticState === "ready" ? "done"
    : diagnosticState === "offline" ? "error" : diagnosticIssue ? "warn" : "idle";
  const diagnosticLabel = v1DiagLoading ? bi("正在检查", "Checking")
    : diagnosticState === "ready" ? t("v1.backendReady")
    : diagnosticState === "offline" ? bi("无法连接", "Unavailable")
    : diagnosticState === "notReady" ? bi("尚未就绪", "Starting")
    : diagnosticIssue ? bi("检查不完整", "Partial result") : t("status.unknown");
  const checkedCaps = diagnosticState === "offline" || diagnosticState === "missingCapabilities"
    ? null : localV1Caps;

  const checkingConnection = hasV1Bridge && (v1DiagLoading || !!diagnosticIssue);
  const nativeStatusTone = checkingConnection ? diagnosticTone : backendReady ? "done" : "error";
  const nativeStatusLabel = checkingConnection ? diagnosticLabel
    : backendReady ? t("nav.nativeOnline") : t("nav.nativeOffline");
  const checkedApiVersion = checkedCaps?.api_version ?? v1Health?.api_version;

  const renderMemorySection = () => (
    <>
      <header className="cy-settings-section-header">
        <div>
          <h1 className="cy-settings-section-title">
            {t("settings.navMemory")}
          </h1>
          <p className="cy-settings-section-subtitle">
            {t("settings.memorySubtitle")}
          </p>
        </div>
        {hasV1Bridge && (
          <button
            type="button"
            className="cy-btn cy-btn-sm"
            disabled={v1DiagLoading}
            onClick={() => void loadV1Diagnostics()}
          >
            <IconRefresh
              size={13}
              className={v1DiagLoading ? "cy-spin" : undefined}
            />
            <span>{t("agentsPage.refresh")}</span>
          </button>
        )}
      </header>

      {renderOfflineBanner()}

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
                  {bi("后端诊断", "Backend diagnostics")}
                </h2>
                <p className="cy-page-card-desc">
                  {bi(
                    "Subwake Rust 后端协议版本、数据库 Schema 与能力清单",
                    "Subwake Rust backend protocol version, schema version, and capabilities"
                  )}
                </p>
              </div>
            </div>

            <div className="cy-page-card-actions">
              <span className="cy-pill" role="status" data-tone={diagnosticTone}>
                <span className="cy-status-dot" data-tone={diagnosticTone} />
                <span>{diagnosticLabel}</span>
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

          {!v1DiagLoading && diagnosticIssue && (
            <div className="cy-alert cy-alert-warn" role="alert">{diagnosticIssue}</div>
          )}

          <div className="cy-diag-metrics">
            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">API Version</span>
              <span className="cy-kpi-value cy-mono cy-tabular">
                {checkedCaps?.api_version != null
                  ? `v${checkedCaps.api_version}`
                  : v1Health?.api_version != null
                    ? `v${v1Health.api_version}`
                    : "—"}
              </span>
            </div>

            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">Backend Version</span>
              <span className="cy-kpi-value cy-mono cy-tabular">
                {checkedCaps?.backend_version || v1Health?.version || "—"}
              </span>
            </div>

            <div className="cy-kpi-tile">
              <span className="cy-kpi-label">Schema Version</span>
              <span className="cy-kpi-value cy-mono cy-tabular">
                {checkedCaps?.schema_version != null
                  ? `v${checkedCaps.schema_version}`
                  : "—"}
              </span>
            </div>
          </div>

          {checkedCaps && (
            <div className="cy-v1-caps-groups">
              <div className="cy-v1-caps-group">
                <div className="cy-field-label">
                  {bi("后端能力特性（features）", "Advertised Features")}
                </div>
                {checkedCaps.features.length === 0 ? (
                  <span className="cy-models-muted-hint">—</span>
                ) : (
                  <div className="cy-v1-feature-chips">
                    {checkedCaps.features.map((feat) => (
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
                {checkedCaps.mcp_versions.length === 0 ? (
                  <span className="cy-models-muted-hint">—</span>
                ) : (
                  <div className="cy-v1-feature-chips">
                    {checkedCaps.mcp_versions.map((ver) => (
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
                {t("v1.backendStatusTitle")}
                {checkedCaps?.backend_version
                  ? ` · v${checkedCaps.backend_version}`
                  : ""}
                {checkedCaps?.schema_version
                  ? ` · Schema v${checkedCaps.schema_version}`
                  : ""}
              </p>
            </div>
          </div>

          <div className="cy-page-card-actions">
            <span className="cy-pill" data-tone={nativeStatusTone}>
              <span className="cy-status-dot" data-tone={nativeStatusTone} />
              <span>{nativeStatusLabel}</span>
            </span>

            <button
              type="button"
              className="cy-btn cy-btn-sm"
              disabled={memoryLoading}
              onClick={() => {
                void handleRefreshDiagnostics();
                onReconnectBackend?.();
              }}
            >
              <IconRefresh
                size={12}
                className={memoryLoading ? "cy-spin" : undefined}
              />
              <span>{t("v1.backendReconnectBtn")}</span>
            </button>
          </div>
        </div>

        {backendError && (
          <div className="cy-alert" role="alert">
            <span className="cy-alert-inline">
              <IconAlert size={14} />
              <span>{backendError}</span>
            </span>
          </div>
        )}

        <div className="cy-diag-metrics">
          <div className="cy-kpi-tile">
            <span className="cy-kpi-label">API Version</span>
            <span className="cy-kpi-value cy-mono cy-tabular">
              {checkedApiVersion != null ? `v${checkedApiVersion}` : "—"}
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

  const navIndex = navItems.findIndex(item => item.id === section);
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
          <div className="cy-settings-nav-group">
            {superSmooth && navIndex >= 0 && (
              <span className="cy-settings-selection" aria-hidden="true"
                style={{ transform: `translateY(${navIndex * 100}%)` }} />
            )}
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
                  <span
                    className="cy-settings-nav-icon"
                    data-accent={item.accent}
                    aria-hidden="true"
                  >
                    {item.icon}
                  </span>
                  <span className="cy-settings-nav-label">{item.label}</span>
                  {edited[item.id] && (
                    <span className="cy-settings-draft-dot" role="img"
                      title={t("settings.unsavedDraft")} aria-label={t("settings.unsavedDraft")} />
                  )}
                </button>
              );
            })}
          </div>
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

      {/* Right Scrollable Settings Content Pane */}
      <main ref={paneRef} className="cy-settings-content">
        <div
          className={cn(
            "cy-settings-container",
            section === "cli" && "is-wide"
          )}
        >
          {section === "account" && renderAccountSection()}
          {section === "models" && renderModelsSection()}
          {section === "cli" && (
            <>
              <div className="cy-settings-section-header">
                <div>
                  <h1 className="cy-settings-section-title">{t("settings.cliTitle")}</h1>
                  <p className="cy-settings-section-subtitle">
                    {t("settings.cliSubtitle")}
                  </p>
                </div>
              </div>
              <CliWorkersPanel
                showSearch
                desktopTarget={requestedSection?.desktop}
                onDesktopTargetHandled={onDesktopTargetHandled}
                onNotify={onNotify}
                projects={projects}
                liveCliTurns={liveCliTurns}
                onStartCliChat={onStartCliChat}
                onOpenChat={onOpenChat}
                onCancelRun={onCancelRun}
              />
            </>
          )}
          {/* Retain only unsaved forms when navigating between sections. */}
          {(section === "intensity" || edited.intensity) && (
            <div style={{ display: section === "intensity" ? "contents" : "none" }}>
              <IntensitySettingsSection
                onDraft={trackDraft}
                v1Capabilities={effectiveV1Caps}
                v1Models={v1Models}
                intensitySettings={v1IntensitySettings}
                onIntensitySettingsSaved={onIntensitySettingsSaved}
                onNavigateModels={() => setSection("models")}
                onNotify={onNotify}
              />
            </div>
          )}
          {(section === "orchestration" || edited.orchestration) && (
            <div style={{ display: section === "orchestration" ? "contents" : "none" }}>
              <OrchestrationSettingsSection
                onDraft={trackDraft}
                v1Capabilities={effectiveV1Caps}
                v1Models={routingModels}
                orchestrationSettings={v1OrchestrationSettings}
                onOrchestrationSettingsSaved={onOrchestrationSettingsSaved}
                onNavigateModels={() => setSection("models")}
                onNotify={onNotify}
              />
            </div>
          )}
          {(section === "architecture" || edited.architecture) && (
            <div style={{ display: section === "architecture" ? "contents" : "none" }}>
              <AgentArchitectureSettingsSection onDraft={trackDraft} />
            </div>
          )}
          {developerModeEnabled && (section === "prompts" || edited.prompts) && (
            <div style={{ display: section === "prompts" ? "contents" : "none" }}>
              <PromptInjectionSettingsSection
                onDraft={trackDraft}
                promptInjectionSettings={v1PromptInjectionSettings}
                onPromptInjectionSettingsSaved={onPromptInjectionSettingsSaved}
                onNotify={onNotify}
              />
            </div>
          )}
          {section === "general" && renderGeneralSection()}
          {section === "permissions" && renderPermissionsSection()}
          {section === "projects" && renderProjectsSection()}
          {section === "memory" && renderMemorySection()}
        </div>
      </main>
    </div>
  );
}
