import { translate as translateUi } from "./i18n";
import { activeModal, loopDialogTab } from "./lib/dialogFocus";
import { createChatRefreshQueue, createReadReceiptQueue, createRefreshGuard, streamCursorAfterSnapshot } from "./lib/chatRefresh";
import { appendTaskHistory, refreshTaskHistory, type TaskHistory } from "./lib/v1TaskPages";
import { createTimelineCache, loadTimelinePage, mergeTimelinePage, type ChatTimeline } from "./lib/chatTimeline";
import {
  adoptProjectDraft, draftLocations, focusDraft, getComposerDraft, newDraftKey, observeDrafts, titleFromDraft,
  clearPendingPrefixes, unsentDraftKeys, type DraftLocation,
} from "./lib/composerDraft";
import { extensionDraftKeys, restoreExtensionChoices } from "./lib/chatExtensions";
import { checkAttachmentsBeforeSend } from "./lib/droppedFiles";
import { moveDraftEfforts } from "./lib/persistentMode";
import { trackWindowMotion } from "./lib/windowMotion";
import {
  applyThemeChange, canSmoothMotion, enableSmoothMotion, EXIT_HOLD_MS,
  allowPageExit, followChatCenter, SMOOTH_MOTION_KEY,
} from "./lib/smoothMotion";
import { chatModelDefault, inheritedModelEffort, withModelProviders } from "./lib/modelSelection";
import { recordContextEvent, resetContextActivity } from "./lib/contextActivity";
import { useStreamRecovery } from "./lib/useStreamRecovery";
import { usePaneResize } from "./lib/usePaneResize";
import {
  awaitingSends, forgetSend, prepareCreation, prepareSend, receiptFor, savedSend, visibleInput, withSendReceipt,
} from "./lib/sendReceipts";
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AppPageId,
  BuiltinBrowserStatus,
  ChatDensity,
  ChatMessageJump,
  ComposerAttachment,
  CoordinatorMessage,
  CoordinatorState,
  LocalProject,
  OpenWorkspace,
  MediaPreview,
  ModelIntensity,
  V1Skill,
  DesktopUpdateStatus,
  NewChatTarget,
  PermissionSelection,
  ResolvedTheme,
  SessionEvent,
  SessionSummary,
  SvgDocumentRef,
  TaskIntensity,
  TaskPrecision,
  ThemePreference,
  UiScale,
  V1AcpWorker,
  AutomationItem,
  V1Approval,
  V1Capabilities,
  V1ChatgptAuthStatus,
  V1ChatListRow,
  V1ChatSettings,
  V1CliStatusSnapshot,
  V1CliSessionOverview,
  V1CoordinatorProfile,
  V1Event,
  V1ExtensionsCatalog,
  V1File,
  V1GlobalIntensitySettings,
  V1GlobalPermissions,
  V1GlobalPermissionPatch,
  V1InputReceipt,
  V1Message,
  V1Model,
  V1ModelCapabilities,
  V1OrchestrationSettings,
  V1Permissions,
  V1Project,
  V1PromptInjectionSettings,
  V1Role,
  V1Run,
  V1RunState,
  V1StreamStatusPayload,
  V1SummarySettings,
  WindowStateInfo,
} from "./types/protocol";
import { useI18n } from "./i18n";
import {
  desktopBridge,
  hasDesktopBridge,
  makeRequestId,
} from "./lib/ipc";
import { hasV1Feature, v1Api } from "./lib/v1Client";
import { approvalReply } from "./lib/approvalReply";
import {
  normalizeModelIntensity,
  normalizeTaskPrecision,
  pairToLegacyIntensity,
  resolveChatIntensityPair,
} from "./lib/intensity";
import { normalizeOrchestrationSettings } from "./lib/orchestration";
import { normalizePromptInjectionSettings } from "./lib/promptInjection";
import {
  buildV1ConversationMessages,
  canSteerV1Run,
  classifyFileKind,
  defaultV1ChatSettings,
  appendStreamingReasoning,
  appendStreamingText,
  clearAllStreamingDeltasForRun,
  clearUnsettledStreamingDeltasForRun,
  filterModelEffortsByCapabilities,
  intensityToMaxSteps,
  isV1RunActive,
  mergeV1RunUpdates,
  legacyPermissionsToV1,
  mapV1ApprovalToPendingRequest,
  mapV1ChatToSessionSummary,
  mapV1ModelsToConnections,
  mapV1ModelsToNativeList,
  mapV1ProjectToLocal,
  mapV1RunsToAgents,
  mapV1TaskToAgentTask,
  normalizeChatgptServiceTier,
  normalizeTaskIntensity,
  pruneMaterializedStreamingDeltas,
  resolveV1ModelReference,
  saveLocalChatExtras,
  selectActiveStreamingDeltas,
  selectV1ChatRun,
  settleStreamingDeltaForRun,
  type OptimisticUserMessage,
  type StreamingDeltaMap,
} from "./lib/v1Adapters";
import { delegationRole } from "./lib/v1Delegation";
import { basename, cn, isSvgPath, normalizePath } from "./lib/format";
import { TitleBar } from "./components/TitleBar";
import { NavRail, navRailPageForKey } from "./components/NavRail";
import { DesktopConnectionPrompt } from "./components/DesktopConnectionPrompt";
import type { DesktopPromptTarget } from "./lib/desktopWorkers";
import { GoalReceipt, ProjectGoalsDialog, useProjectGoals } from "./components/ProjectGoals";
import type { LiveToolProgress } from "./types/protocol";
import { Sidebar, type ProjectSidebarActivity } from "./components/Sidebar";
import { ConnectedChatsProvider } from "./components/ConnectedChats";
import { QuickChatSidebar } from "./components/QuickChatSidebar";
import { ChatWorkspace } from "./components/ChatWorkspace";
import { createWorkDrafts, WorkPanel, type WorkPanelTab } from "./components/pages/WorkPanel";
import { useResponsibilities } from "./components/useResponsibilities";
import { useReminders } from "./components/useReminders";
import { useAgentWorkspace } from "./components/useAgentWorkspace";
import { ReminderReply, ReminderShortcut, type ReminderControls } from "./components/ReminderCards";
import { type ReminderQuote, loadReminderDraft, saveReminderDraft, usesLocalDelivery } from "./lib/commitments";
import { WorkProposalCard } from "./components/WorkProposalCard";
import { workApi, type WorkProposal } from "./lib/responsibilities";
import { ExternalChatPage, ExternalDraftContext, type ExternalDraft } from "./components/ExternalChatPage";
import { isDesktopWorker as desktopWorker, isHarnessApp as multiSessionApp, supportsWorkerPlan } from "./lib/desktopWorkers";
import { DesktopLaunchContext } from "./components/DesktopHarnessBrowser";
import type { StartCliChatOptions } from "./components/pages/CliWorkersPanel";
import { RightInspector } from "./components/RightInspector";
import { SummaryModal } from "./components/SummaryModal";
import { RenameModal } from "./components/RenameModal";
import { ExtensionUsageDialog, useExtensionReferences } from "./components/ExtensionUsageDialog";
import { RemoveProjectDialog } from "./components/RemoveProjectDialog";
import { BranchChatDialog, type BranchSource } from "./components/BranchChatDialog";
import { CommandPalette } from "./components/CommandPalette";
import type { SettingsTarget } from "./lib/settingsSearch";
import { HistoryModal } from "./components/HistoryModal";
import { updateHistoryActivity } from "./lib/historyRange";
import { ChatgptPlanWelcome } from "./components/ChatgptSubscriptionCard";
import { ModelsModal } from "./components/ModelsModal";
import {
  HarnessImportModal,
  type HarnessImportTab,
} from "./components/HarnessImportModal";
import { ArtifactPreviewModal } from "./components/ArtifactPreviewModal";
import { SvgEditorModal } from "./components/svg/SvgEditorModal";
import { BrowserPanel } from "./components/BrowserPanel";
import { ChristmasSnow } from "./components/ChristmasSnow";
import {
  DEFAULT_BROWSER_VIEWPORT,
  loadStoredBrowserViewport,
} from "./lib/browserViewport";
import { PrismAtmosphere } from "./components/PrismAtmosphere";
import { SpatialRoomStage } from "./components/SpatialRoomStage";
import { RoomStation } from "./components/room/RoomStation";
import {
  cloneDefaultPrismToneConfig,
  getActivePrismToneConfig,
  loadPrismSettings,
  sanitizePrismToneConfig,
  savePrismSettings,
  type PrismEffectStyle,
  type PrismSettings,
  type PrismTone,
  type PrismToneConfig,
} from "./lib/prismSettings";
import {
  applyAccentToRoot,
  loadAccentColor,
  loadChatStyle,
  loadUi3dMode,
  normalizeAccentHex,
  saveAccentColor,
  saveChatStyle,
  saveUi3dMode,
  type ChatStyle,
} from "./lib/appearanceSettings";
import { ErrorBoundary, ToastStack, type ToastItem, type ToastTone } from "./components/ErrorBoundary";
import { SubwakeMarkLarge, IconAlert, IconEdit, IconRefresh, IconUsers } from "./components/Icons";

// Warm the local chunk without mounting the page or starting subscriptions.
// React.lazy alone would still suspend on first render after a successful preload.
function lazyPage<T extends React.ComponentType<any>>(load: () => Promise<T>) {
  let ready: T | undefined;
  let pending: Promise<{ default: T }> | undefined;
  const request = () => pending ??= load().then(component => {
    ready = component;
    return { default: component };
  }, error => {
    pending = undefined;
    throw error;
  });
  const Lazy = React.lazy(request);
  function Page(props: React.ComponentPropsWithRef<T>) {
    // Keep the component type stable for the lifetime of this cached page.
    const [Component] = useState(() => ready ?? Lazy);
    return React.createElement(Component, props);
  }
  return Object.assign(Page, {
    preload() {
      if (!pending) void request().catch(() => {}); // The actual visit can retry.
    },
  });
}
const SkillsPage = lazyPage(() => import("./components/pages/SkillsPage").then(m => m.SkillsPage));
const PluginsPage = lazyPage(() => import("./components/pages/PluginsPage").then(m => m.PluginsPage));
const McpPage = lazyPage(() => import("./components/pages/McpPage").then(m => m.McpPage));
const AgentsHooksPage = lazyPage(() => import("./components/pages/AgentsHooksPage").then(m => m.AgentsHooksPage));
const MonitorPage = lazyPage(() => import("./components/pages/MonitorPage").then(m => m.MonitorPage));
const SettingsPage = lazyPage(() => import("./components/pages/SettingsPage").then(m => m.SettingsPage));

const lazyPages: Partial<Record<AppPageId, { preload(): void }>> = {
  skills: SkillsPage, plugins: PluginsPage, mcp: McpPage,
  agents: AgentsHooksPage, monitor: MonitorPage, settings: SettingsPage,
};
function preloadPage(page: AppPageId) {
  lazyPages[page]?.preload();
}

type AsideMode = "collapsed" | "normal" | "expanded";

const LS_CHATGPT_PLAN_NOTICE = "subwake-chatgpt-plan-notice";
const LS_SESSION = "subwake-dot-session";
const LS_QUICK_SESSION = "subwake-quick-session";
const LS_QUICK_TARGET = "subwake-quick-target";
const LS_TARGET = "subwake-dot-target";
const LS_ASIDE = "subwake-aside-mode";
const LS_QUICK_ASIDE = "subwake-quick-aside-mode";
const LS_THEME = "subwake-theme";
const LS_SIDEBAR = "subwake-sidebar-open";
const LS_PAGE = "subwake-active-page";
const LS_SIDEBAR_W = "subwake-sidebar-w";
const LS_INSPECTOR_W = "subwake-inspector-w";
const LS_BROWSER_DOCK_W = "subwake-browser-dock-w";
const LS_UI_SCALE = "subwake-ui-scale";
const LS_CHAT_DENSITY = "subwake-chat-density";

const DEFAULT_SIDEBAR_W = 268;
const DEFAULT_INSPECTOR_W = 356;
const DEFAULT_BROWSER_DOCK_W = 540;

const VALID_PAGES = new Set<AppPageId>([
  "subwake",
  "quick",
  "skills",
  "plugins",
  "mcp",
  "agents",
  "automations",
  "monitor",
  "browser",
  "settings",
]);

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const draftPreferences = [
  "model_id", "effort", "service_tier", "task_intensity", "model_intensity",
  "task_precision", "agent_mode", "acp_worker_id", "acp_model", "acp_effort", "collaboration_mode",
] as const;

function draftSettingsKey(quick: boolean, target: NewChatTarget | null) {
  return "subwake-draft-settings:" + newDraftKey(quick, target);
}

function restoreDraftSettings(quick: boolean, target: NewChatTarget | null) {
  const settings = defaultV1ChatSettings();
  adoptProjectDraft(target);
  const saved = readStorage<Partial<V1ChatSettings>>(draftSettingsKey(quick, target), {});
  Object.assign(settings, restoreExtensionChoices(saved));
  for (const key of draftPreferences) {
    const value = saved?.[key];
    if (value === null || typeof value === "string") Object.assign(settings, { [key]: value });
  }
  return settings;
}

function persistDraftSettings(quick: boolean, target: NewChatTarget | null, settings: V1ChatSettings | null) {
  try {
    const key = draftSettingsKey(quick, target);
    if (!settings) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(settings, [...draftPreferences, ...extensionDraftKeys]));
  } catch {
    // The in-memory draft remains usable when local storage is full.
  }
}

function readStringStorage(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function resolveTheme(pref: ThemePreference, prismTone: PrismTone): ResolvedTheme {
  if (pref === "prism") {
    return prismTone === "light" ? "prism-light" : "prism";
  }
  if (pref === "dark" || pref === "light") {
    return pref;
  }
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

function stripDataUrlBase64(dataUrl: string): string {
  const idx = dataUrl.indexOf(",");
  return idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
}

function formatEventText(ev: V1Event): string {
  const data = ev.data || {};
  if (typeof data.state === "string") return `${ev.kind} · ${data.state}`;
  if (typeof data.model_id === "string") return `${ev.kind} · ${data.model_id}`;
  if (typeof data.name === "string") return `${ev.kind} · ${data.name}`;
  if (typeof data.decision === "string") return `${ev.kind} · ${data.decision}`;
  if (typeof data.kind === "string") return `${ev.kind} · ${data.kind}`;
  return ev.kind;
}

export function App() {
  const { t, locale } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdateStatus | null>(null);
  const [builtinBrowserStatus, setBuiltinBrowserStatus] = useState<BuiltinBrowserStatus | null>(null);
  const browserProjectRef = useRef<string | null | undefined>(undefined);
  const [browserDockOpen, setBrowserDockOpen] = useState(false);
  const browserDockDismissedRef = useRef(false);
  const planFastNotified = useRef(false);
  const pushToastRef = useRef<((message: string, tone?: ToastTone) => void) | null>(null);
  const closeBrowserDock = useCallback(() => {
    browserDockDismissedRef.current = true;
    setBrowserDockOpen(false);
    if (hasDesktopBridge()) {
      void desktopBridge.setBuiltinBrowserViewport({ visible: false }).catch(() => {});
    }
  }, []);
  const openBrowserDock = useCallback(() => {
    browserDockDismissedRef.current = false;
    setBrowserDockOpen(true);
  }, []);
  const [browserDockWidth, setBrowserDockWidth] = useState<number>(() => {
    const n = Number(readStringStorage(LS_BROWSER_DOCK_W, String(DEFAULT_BROWSER_DOCK_W)));
    return Number.isFinite(n) && n >= 360 && n <= 1200 ? n : DEFAULT_BROWSER_DOCK_W;
  });
  const [titlebarPopoverOpen, setTitlebarPopoverOpen] = useState(false);
  const [splitOptionsHost, setSplitOptionsHost] = useState<HTMLDivElement | null>(null);
  const [chatToolsHost, setChatToolsHost] = useState<HTMLDivElement | null>(null);
  const [quickToolsHost, setQuickToolsHost] = useState<HTMLDivElement | null>(null);
  const handleChangeBrowserDockWidth = useCallback((nextWidth: number) => {
    setBrowserDockWidth(nextWidth);
    try {
      localStorage.setItem(LS_BROWSER_DOCK_W, String(nextWidth));
    } catch {
      // ignore
    }
  }, []);
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    let active = true;
    let receivedEvent = false;
    const unsubscribe = desktopBridge.onUpdateStatus((status) => {
      receivedEvent = true;
      if (active) setDesktopUpdate(status);
    });
    void desktopBridge.getUpdateStatus().then((status) => {
      if (active && !receivedEvent) setDesktopUpdate(status);
    }).catch(() => {});
    let receivedBrowserEvent = false;
    const unsubscribeBrowser = desktopBridge.onBuiltinBrowserStatus((status) => {
      receivedBrowserEvent = true;
      if (active) setBuiltinBrowserStatus(status);
    });
    const unsubscribeBrowserReveal = desktopBridge.onBuiltinBrowserReveal((req) => {
      if (!active) return;
      if (req.hide) {
        browserDockDismissedRef.current = true;
        setBrowserDockOpen(false);
        setActivePage((prev) => (prev === "browser" ? "subwake" : prev));
        void desktopBridge.setBuiltinBrowserViewport({ visible: false }).catch(() => {});
        return;
      }
      if (req.mode === "page") {
        browserDockDismissedRef.current = false;
        setBrowserDockOpen(false);
        setActivePage("browser");
        return;
      }
      // Respect the user's explicit sidebar collapse during background/automatic AI navigation.
      if (req.mode === "auto" && !req.focus && (roomEnabled.current || browserDockDismissedRef.current)) {
        return;
      }
      if (req.mode === "user" || req.focus) {
        browserDockDismissedRef.current = false;
      }
      if (req.reason === "human_verification") {
        pushToastRef.current?.(tRef.current("chat.humanVerification"), "info");
      }
      setActivePage((curr) => {
        if (curr === "browser") return curr;
        if (curr === "subwake" || curr === "quick") {
          if (req.mode === "auto" && req.project_id !== undefined && req.project_id !== browserProjectRef.current) return curr;
          setBrowserDockOpen(true);
          return curr;
        }
        setBrowserDockOpen(false);
        return "browser";
      });
    });
    void desktopBridge.getBuiltinBrowserStatus().then((status) => {
      if (active && !receivedBrowserEvent && status) setBuiltinBrowserStatus(status);
    }).catch(() => {});
    const storedViewport = loadStoredBrowserViewport();
    if (
      storedViewport.width !== DEFAULT_BROWSER_VIEWPORT.width ||
      storedViewport.height !== DEFAULT_BROWSER_VIEWPORT.height
    ) {
      void desktopBridge
        .runBuiltinBrowserAction({
          action: "set_viewport_size",
          width: storedViewport.width,
          height: storedViewport.height,
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      unsubscribe();
      unsubscribeBrowser();
      unsubscribeBrowserReveal();
    };
  }, []);
  const bridgeAvailable = hasDesktopBridge();

  // Theme, font scale & message density state (auto-migrates legacy "prism-light" into unified "prism" + light tone)
  const initialStoredThemeRef = useRef<string | null>(null);
  if (initialStoredThemeRef.current === null) {
    initialStoredThemeRef.current = readStringStorage(LS_THEME, "dark");
  }
  const [prismSettings, setPrismSettings] = useState<PrismSettings>(() =>
    loadPrismSettings(initialStoredThemeRef.current)
  );
  const [themePref, setThemePref] = useState<ThemePreference>(() => {
    const stored = initialStoredThemeRef.current || "dark";
    if (stored === "prism-light") return "prism";
    return stored === "light" ||
      stored === "dark" ||
      stored === "prism" ||
      stored === "system"
      ? stored
      : "dark";
  });
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveTheme(themePref, prismSettings.tone)
  );
  const [accentColor, setAccentColor] = useState(loadAccentColor);
  const [chatStyle, setChatStyle] = useState(loadChatStyle);
  const [ui3dMode, setUi3dMode] = useState<boolean>(() => loadUi3dMode());
  const [superSmooth, setSuperSmooth] = useState(() => readStringStorage(SMOOTH_MOTION_KEY, "0") === "1");
  const onToggleSuperSmooth = useCallback((enabled: boolean) => {
    setSuperSmooth(enabled);
    try { localStorage.setItem(SMOOTH_MOTION_KEY, enabled ? "1" : "0"); } catch { /* Session only. */ }
  }, []);
  React.useLayoutEffect(() => {
    if (superSmooth) return enableSmoothMotion();
  }, [superSmooth]);
  const [christmasMode, setChristmasMode] = useState(() => readStringStorage("subwake-christmas", "0") === "1");
  const [snowPlayEnabled, setSnowPlayEnabled] = useState(() => readStringStorage("subwake-snow-play", "1") === "1");
  const [snowDensity, setSnowDensity] = useState(() => {
    const saved = readStringStorage("subwake-snow-intensity", "1");
    return saved === "0" ? 0 : saved === "2" ? 2 : 1;
  });
  const [snowClearCount, setSnowClearCount] = useState(0);
  const onToggleChristmasMode = useCallback((enabled: boolean) => {
    setChristmasMode(enabled);
    try { localStorage.setItem("subwake-christmas", enabled ? "1" : "0"); } catch { /* session only */ }
  }, []);
  useEffect(() => {
    if (!christmasMode) return;
    try {
      localStorage.setItem("subwake-snow-play", snowPlayEnabled ? "1" : "0");
      localStorage.setItem("subwake-snow-intensity", String(snowDensity));
    } catch { /* session only */ }
  }, [christmasMode, snowDensity, snowPlayEnabled]);
  const onToggleSnowPlay = useCallback(() => setSnowPlayEnabled(enabled => !enabled), []);
  const snowControls = {
    christmasMode, snowPlayEnabled, onToggleChristmasMode, onToggleSnowPlay,
    snowDensity, onChangeSnowDensity: setSnowDensity,
    onClearSnow: () => setSnowClearCount(count => count + 1),
  };
  const [roomFocus, setRoomFocus] = useState<AppPageId | null>(null);
  const [settledStation, setSettledStation] = useState<AppPageId | null>(null);
  const [roomNavOpen, setRoomNavOpen] = useState(false);
  const returnToRoom = useCallback(() => {
    setRoomFocus(null);
    setRoomNavOpen(false);
  }, []);
  const toggleRoomNav = useCallback(() => setRoomNavOpen(open => !open), []);
  const roomEnabled = useRef(ui3dMode);
  roomEnabled.current = ui3dMode;
  const [uiScale, setUiScale] = useState<UiScale>(() => {
    const stored = readStringStorage(LS_UI_SCALE, "default");
    return stored === "compact" || stored === "comfortable" ? stored : "default";
  });
  const [chatDensity, setChatDensity] = useState<ChatDensity>(() => {
    const stored = readStringStorage(LS_CHAT_DENSITY, "default");
    return stored === "compact" || stored === "relaxed" ? stored : "default";
  });
  const [settingsSectionRequest, setSettingsSectionRequest] = useState<SettingsTarget & {
    desktop?: DesktopPromptTarget;
    nonce: number;
  } | null>(null);

  useEffect(() => {
    savePrismSettings(prismSettings);
  }, [prismSettings]);

  const handleUpdatePrismSettings = useCallback(
    (patch: {
      tone?: PrismTone;
      effectStyle?: PrismEffectStyle;
      toneConfig?: Partial<PrismToneConfig>;
    }) => {
      setPrismSettings((prev) => {
        const nextTone = patch.tone ?? prev.tone;
        const nextEffect = patch.effectStyle ?? prev.effectStyle;
        const nextToneCfg = patch.toneConfig
          ? sanitizePrismToneConfig({ ...prev[nextTone], ...patch.toneConfig }, nextTone)
          : prev[nextTone];
        return {
          ...prev,
          tone: nextTone,
          effectStyle: nextEffect,
          [nextTone]: nextToneCfg,
        };
      });
    },
    []
  );

  const handleResetPrismSettings = useCallback(() => {
    setPrismSettings((prev) => ({
      ...prev,
      [prev.tone]: cloneDefaultPrismToneConfig(prev.tone),
    }));
  }, []);

  const handleChangeChatStyle = useCallback((style: ChatStyle) => {
    setChatStyle(style);
    saveChatStyle(style);
  }, []);

  const handleChangeAccentColor = useCallback((nextHex: string | null) => {
    const normalized = nextHex === null ? null : normalizeAccentHex(nextHex);
    setAccentColor(normalized);
    saveAccentColor(normalized);
  }, []);

  const chatAppearance = useMemo(() => ({
    chatStyle, onChangeChatStyle: handleChangeChatStyle,
    accentColor, onChangeAccentColor: handleChangeAccentColor,
  }), [chatStyle, handleChangeChatStyle, accentColor, handleChangeAccentColor]);

  const handleToggleUi3dMode = useCallback((next?: boolean) => {
    const target = next ?? !roomEnabled.current;
    if (roomEnabled.current === target) return;
    roomEnabled.current = target;
    saveUi3dMode(target);
    setRoomFocus(null);
    setSettledStation(null);
    setRoomNavOpen(false);
    setUi3dMode(target);
  }, []);

  const handleOpenAppearanceSettings = useCallback(() => {
    setSettingsSectionRequest({ section: "appearance", nonce: Date.now() });
    setActivePage("settings");
  }, []);

  const handleOpenIntensitySettings = useCallback(() => {
    setSettingsSectionRequest({ section: "intensity", nonce: Date.now() });
    setActivePage("settings");
  }, []);

  const handleOpenPromptInjectionSettings = useCallback(() => {
    setSettingsSectionRequest({ section: "prompts", nonce: Date.now() });
    setActivePage("settings");
  }, []);

  const handleOpenCliSettings = useCallback(() => {
    setSettingsSectionRequest({ section: "cli", nonce: Date.now() });
    setActivePage("settings");
  }, []);

  // Layout & Navigation state
  const [{ activePage, mountedPages }, setNavigation] = useState(() => {
    const raw = readStringStorage(LS_PAGE, "subwake");
    const migrated = (raw === "codex" ? "quick" : raw) as AppPageId;
    const activePage: AppPageId = VALID_PAGES.has(migrated) ? migrated : "subwake";
    return { activePage, mountedPages: new Set<AppPageId>(["subwake", activePage]) };
  });
  const [externalDraft, setExternalDraft] = useState<(ExternalDraft & { origin: AppPageId }) | null>(null);
  const navigationVersion = useRef(0);
  const setActivePage = useCallback((next: React.SetStateAction<AppPageId>) => {
    // Browser reveal/hide uses a functional update that can keep the same
    // page. Do not discard a typed launch draft when only the dock changes.
    if (typeof next === "string") setExternalDraft(null);
    navigationVersion.current++;
    if (roomEnabled.current && typeof next === "string") {
      setRoomFocus(next);
      setRoomNavOpen(false);
    }
    // Select and mount in one commit, including the first visit to Quick Chat.
    setNavigation(prev => {
      const page = typeof next === "function" ? next(prev.activePage) : next;
      if (prev.activePage === page) return prev;
      const mountedPages = prev.mountedPages.has(page)
        ? prev.mountedPages : new Set(prev.mountedPages).add(page);
      return { activePage: page, mountedPages };
    });
  }, []);
  React.useLayoutEffect(() => {
    if (activePage !== "subwake" && externalDraft) setExternalDraft(null);
  }, [activePage, externalDraft]);
  const previousRoomPage = useRef(activePage);
  React.useLayoutEffect(() => {
    const leaving = previousRoomPage.current;
    previousRoomPage.current = activePage;
    if (leaving === activePage) return;
    if (roomEnabled.current) {
      setRoomFocus(activePage);
      setRoomNavOpen(false);
    } else {
      return allowPageExit(leaving);
    }
  }, [activePage]);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const n = Number(readStringStorage(LS_SIDEBAR_W, String(DEFAULT_SIDEBAR_W)));
    return Number.isFinite(n) && n >= 210 && n <= 420 ? n : DEFAULT_SIDEBAR_W;
  });
  const [inspectorWidth] = useState<number>(() => {
    const n = Number(readStringStorage(LS_INSPECTOR_W, String(DEFAULT_INSPECTOR_W)));
    return Number.isFinite(n) && n >= 280 && n <= 620 ? n : DEFAULT_INSPECTOR_W;
  });
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    readStorage<boolean>(LS_SIDEBAR, true)
  );
  const [asideMode, setAsideMode] = useState<AsideMode>(() => {
    // The inspector is a floating menu. Avoid covering the first conversation on a fresh install.
    const stored = readStringStorage(LS_ASIDE, "collapsed");
    return stored === "normal" || stored === "expanded" ? stored : "collapsed";
  });
  const [quickAsideMode, setQuickAsideMode] = useState<AsideMode>(() => {
    const stored = readStringStorage(LS_QUICK_ASIDE, "collapsed");
    return stored === "normal" || stored === "expanded" ? stored : "collapsed";
  });
  const [windowState, setWindowState] = useState<WindowStateInfo>({
    maximized: false,
    platform: "win32",
  });
  useEffect(() => trackWindowMotion(Boolean(windowState.hidden)), [windowState.hidden]);

  const [legacyAutomations, setLegacyAutomations] = useState<AutomationItem[]>([]);
  const runningAutomationsCount = legacyAutomations.filter((item) => item.lastStatus === "running").length;
  const [subwakePrefill, setSubwakePrefill] = useState<{ text: string; nonce: number } | null>(null);
  const [quickPrefill, setQuickPrefill] = useState<{ text: string; nonce: number } | null>(null);

  // Quick Chat state (mode="quick")
  const [selectedQuickChatId, setSelectedQuickChatId] = useState<string | null>(() => {
    const raw = readStringStorage(LS_QUICK_SESSION, "");
    return raw && raw !== "new" ? raw : null;
  });
  const [isNewQuickDraft, setIsNewQuickDraft] = useState<boolean>(() => {
    const raw = readStringStorage(LS_QUICK_SESSION, "");
    return !raw || raw === "new";
  });
  const [quickNewTarget, setQuickNewTarget] = useState<NewChatTarget | null>(() =>
    readStorage<NewChatTarget | null>(LS_QUICK_TARGET, { kind: "loose" })
  );
  const [quickDraftSettings, setQuickDraftSettings] =
    useState<V1ChatSettings>(() => restoreDraftSettings(true, quickNewTarget));
  const [quickSearchQuery, setQuickSearchQuery] = useState<string>("");
  const [quickProjectFilter, setQuickProjectFilter] = useState<string>("");
  const [quickShowArchived, setQuickShowArchived] = useState<boolean>(false);
  const quickNewChatButton = useRef<HTMLButtonElement>(null);
  const quickArchiveTarget = useRef<string | null>(null);
  quickArchiveTarget.current = isNewQuickDraft || quickShowArchived ? null : selectedQuickChatId;
  const [quickError, setQuickError] = useState<{key: string; message: string} | null>(null);
  const [quickNextCursor, setQuickNextCursor] = useState<string | null>(null);
  const quickQueryKey = JSON.stringify([quickSearchQuery.trim(), quickProjectFilter, quickShowArchived]);
  const latestQuickQuery = useRef(quickQueryKey);
  latestQuickQuery.current = quickQueryKey;
  const quickRequestSeq = useRef(0);
  const [quickMatches, setQuickMatches] = useState<{ key: string; rows: V1ChatListRow[] }>({ key: "", rows: [] });
  const [loadingMoreQuick, setLoadingMoreQuick] = useState<boolean>(false);

  // Cross-Harness Import Modal
  const [harnessImportOpen, setHarnessImportOpen] = useState<boolean>(false);
  const [harnessImportTab, setHarnessImportTab] = useState<HarnessImportTab>("chats");

  // Rust v1 Backend Readiness & Normalized Caches
  const [backendReady, setBackendReady] = useState<boolean>(false);
  const [backendBooting, setBackendBooting] = useState<boolean>(true);
  const [backendError, setBackendError] = useState<string>("");
  const [sseStatus, setSseStatus] = useState<V1StreamStatusPayload>({ state: "disconnected" });
  const [v1Capabilities, setV1Capabilities] = useState<V1Capabilities | null>(null);
  const quickSupported = hasV1Feature(v1Capabilities, "quick_chat");
  const canEditHistory = hasV1Feature(v1Capabilities, "chat_message_deletion");
  const responsibilitiesSupported = hasV1Feature(v1Capabilities, "responsibilities");
  const remindersSupported = hasV1Feature(v1Capabilities, "commitments");
  const workCommitments = hasV1Feature(v1Capabilities, "work_commitments");
  const recurringSupported = hasV1Feature(v1Capabilities, "recurring_commitments");
  const followupsReadonly = hasV1Feature(v1Capabilities, "followups_readonly");
  const memoryRevisions = hasV1Feature(v1Capabilities, "memory_revisions");
  const [quotedReminder, setQuotedReminder] = useState<ReminderQuote | null>(loadReminderDraft);
  useEffect(() => { saveReminderDraft(quotedReminder); }, [quotedReminder]);
  const longTermMemorySupported = hasV1Feature(v1Capabilities, "agent_long_term_memory");
  const credentialsSupported = hasV1Feature(v1Capabilities, "agent_credentials");
  const proposalsSupported = hasV1Feature(v1Capabilities, "responsibility_proposals");
  const delegationSupported = hasV1Feature(v1Capabilities, "three_tier_delegation");
  const [goalRevision, setGoalRevision] = useState(0);
  const goalsSupported = hasV1Feature(v1Capabilities, "project_goals") && backendReady;
  const goalFeed = useProjectGoals(goalsSupported, goalRevision);
  const [goalPanel, setGoalPanel] = useState<{ project: string; goal?: string } | null>(null);
  const openGoals = useCallback((project: string, goal?: string) => {
    setGoalPanel({project, goal});
    setGoalRevision(n => n + 1);
  }, []);
  const singleProjectManager = hasV1Feature(v1Capabilities, "project_manager_chat");
  const unlimitedRunSteps = hasV1Feature(v1Capabilities, "unlimited_run_steps");
  const [workPanel, setWorkPanel] = useState<{ tab: WorkPanelTab; proposal?: WorkProposal } | null>(null);
  const [automationsWorkTab, setAutomationsWorkTab] = useState<WorkPanelTab>("work");
  const [deliveryJump, setDeliveryJump] = useState<number | null>(null);
  const [workJump, setWorkJump] = useState<{ id: string } | null>(null);
  const openWorkItem = useCallback((id?: string) => {
    setDeliveryJump(null);
    setAutomationsWorkTab("work");
    setWorkJump(id ? { id } : null);
    setActivePage("automations");
  }, [setActivePage]);
  const clearWorkJump = useCallback((target: { id: string }) => {
    setWorkJump(current => current === target ? null : current);
  }, []);
  const [deliveryRevision, setDeliveryRevision] = useState(0);
  const clearDeliveryJump = useCallback((seq: number) => {
    setDeliveryJump(current => current === seq ? null : current);
  }, []);
  const workPanelOpener = useRef<HTMLElement | null>(null);
  const [coordinatorAsideMode, setCoordinatorAsideMode] = useState<AsideMode>("collapsed");
  const [topChatId, setTopChatId] = useState<string>("top");
  const [v1Projects, setV1Projects] = useState<V1Project[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [removingProject, setRemovingProject] = useState<LocalProject | null>(null);
  const [revealProject, setRevealProject] = useState<{ id: string }>();
  const projectsById = useMemo(() => new Map(v1Projects.map((p) => [p.id, p])), [v1Projects]);
  // A response started before a removal must not put the project back.
  const projectRevision = useRef(0);
  const reloadProjects = useCallback(async () => {
    const revision = ++projectRevision.current;
    const result = await v1Api.listProjects();
    if (revision !== projectRevision.current) return;
    setV1Projects(result.projects);
    setProjectsLoaded(true);
  }, []);
  const forgetProject = useCallback((id: string) => {
    projectRevision.current++;
    setV1Projects((prev) => prev.filter((project) => project.id !== id));
    setRemovingProject((prev) => prev?.id === id ? null : prev);
  }, []);
  const [savedChats, setV1Chats] = useState<V1ChatListRow[]>([]);
  // Keep the latest edit visible while older events and PATCH responses arrive.
  const settingsSaves = useRef(new Map<string, Promise<string | null>>());
  const [pendingSettings, setPendingSettings] = useState<Record<string, {
    settings: V1ChatSettings;
    switchingModel: boolean;
  }>>({});
  // Timeline pages merge into the cache. An old cached chat must never
  // recreate a removed project group, including pinned and quick chats.
  const v1Chats = useMemo(() => savedChats
    .filter((chat) => !chat.project_id || projectsById.has(chat.project_id))
    .map(chat => pendingSettings[chat.id]
      ? { ...chat, settings: pendingSettings[chat.id].settings }
      : chat), [pendingSettings, savedChats, projectsById]);
  const [v1Runs, setV1Runs] = useState<V1Run[]>([]);
  const [taskHistory, setTaskHistory] = useState<TaskHistory>({ tasks: [], next_cursor: null, expanded: false });
  const v1Tasks = taskHistory.tasks;
  const taskRevision = useRef(0);
  const taskPageLoading = useRef(false);
  const [loadingMoreTasks, setLoadingMoreTasks] = useState(false);
  const [v1Approvals, setV1Approvals] = useState<V1Approval[]>([]);
  const [v1GlobalPermissions, setV1GlobalPermissions] = useState<V1GlobalPermissions | null>(null);
  const applyGlobalPermissions = useCallback((policy: V1GlobalPermissions) => {
    setV1GlobalPermissions((current) => !current || policy.revision >= current.revision ? policy : current);
  }, []);
  const [v1IntensitySettings, setV1IntensitySettings] =
    useState<V1GlobalIntensitySettings | null>(null);
  const applyIntensitySettings = useCallback((next: V1GlobalIntensitySettings) => {
    setV1IntensitySettings((current) =>
      !current || next.revision >= current.revision ? next : current
    );
  }, []);
  const [v1OrchestrationSettings, setV1OrchestrationSettings] =
    useState<V1OrchestrationSettings | null>(null);
  const applyOrchestrationSettings = useCallback((next: V1OrchestrationSettings) => {
    setV1OrchestrationSettings((current) =>
      !current || next.revision >= current.revision ? next : current
    );
  }, []);
  const [v1PromptInjectionSettings, setV1PromptInjectionSettings] =
    useState<V1PromptInjectionSettings | null>(null);
  useEffect(() => {
    if (v1PromptInjectionSettings?.developer_mode === false) clearPendingPrefixes();
  }, [v1PromptInjectionSettings?.developer_mode]);
  const applyPromptInjectionSettings = useCallback((next: V1PromptInjectionSettings) => {
    setV1PromptInjectionSettings((current) =>
      !current || next.revision >= current.revision ? next : current
    );
  }, []);
  const [v1CoordinatorProfile, setV1CoordinatorProfile] =
    useState<V1CoordinatorProfile | null>(null);
  const applyCoordinatorProfile = useCallback((next: V1CoordinatorProfile) => {
    setV1CoordinatorProfile((current) =>
      !current || next.revision >= current.revision ? next : current
    );
    const trimmed = next.name?.trim();
    if (trimmed) {
      setV1Chats((prev) =>
        prev.map((c) => (c.kind === "top" ? { ...c, title: trimmed } : c))
      );
    }
  }, []);
  const coordinatorName = useMemo(() => {
    const profileName = v1CoordinatorProfile?.name?.trim();
    if (profileName) return profileName;
    const topChat = v1Chats.find((c) => c.id === topChatId || c.kind === "top");
    const topTitle = topChat?.title?.trim();
    if (topTitle === "顶层 Subwake" || topTitle === "Your Subwake") return null;
    return topTitle || null;
  }, [topChatId, v1Chats, v1CoordinatorProfile?.name]);
  const coordinatorNameRef = useRef<string | null>(null);
  coordinatorNameRef.current = coordinatorName;
  const notificationChats = useRef(v1Chats);
  notificationChats.current = v1Chats;
  const [registeredModels, setV1Models] = useState<V1Model[]>([]);
  const [serviceNames, setServiceNames] = useState<ReadonlyMap<string, string>>(new Map());
  const supportsServices = !v1Capabilities || hasV1Feature(v1Capabilities, "model_services");
  useEffect(() => {
    if (!supportsServices || !registeredModels.some((m) => m.service_id)) {
      setServiceNames((prev) => prev.size ? new Map() : prev);
      return;
    }
    // Both snapshots and model.service_changed replace the catalog. Ignore
    // stale responses when a service is renamed or rebound during a refresh.
    let stale = false;
    void v1Api.listModelServices().then(({ services }) => {
      if (!stale) setServiceNames(new Map(services.map((service) => [service.id, service.name])));
    }).catch(() => {
      if (!stale) setServiceNames(new Map());
    });
    return () => { stale = true; };
  }, [supportsServices, registeredModels]);
  const v1Models = useMemo(
    () => withModelProviders(registeredModels, serviceNames),
    [registeredModels, serviceNames]
  );
  const [v1DefaultModelId, setV1DefaultModelId] = useState<string | null>(null);
  const [v1ModelPreferences, setV1ModelPreferences] = useState<(string | null)[]>([]);
  const [v1ChatgptAuth, setV1ChatgptAuth] = useState<V1ChatgptAuthStatus | null>(null);
  const [planNoticeSeen, setPlanNoticeSeen] = useState(() => readStringStorage(LS_CHATGPT_PLAN_NOTICE, "") === "1");
  const planWelcomeOpen = !planNoticeSeen && v1ChatgptAuth?.connected === true && !v1ChatgptAuth.account?.limited;
  const dismissPlanWelcome = () => {
    setPlanNoticeSeen(true);
    try { localStorage.setItem(LS_CHATGPT_PLAN_NOTICE, "1"); } catch { /* Session only. */ }
  };
  const [v1CapabilitiesByModel, setV1CapabilitiesByModel] = useState<
    Record<string, V1ModelCapabilities>
  >({});
  const [v1SummarySettings, setV1SummarySettings] = useState<V1SummarySettings | null>(null);
  const [v1Extensions, setV1Extensions] = useState<V1ExtensionsCatalog | null>(null);
  const [v1Roles, setV1Roles] = useState<V1Role[]>([]);
  const [v1CliWorkers, setV1CliWorkers] = useState<V1AcpWorker[]>([]);
  const openExternalDraft = useCallback((selection: ExternalDraft) => {
    setActivePage("subwake");
    setExternalDraft({ ...selection, origin: activePage });
    setDrawerOpen(false);
  }, [activePage, setActivePage]);
  const newExternalDraft = useCallback(() => {
    const workers = v1CliWorkers.filter(w => w.enabled && (!desktopWorker(w) || multiSessionApp(w)));
    if (workers.length) openExternalDraft({ workerId: workers[0].id, workers });
    else handleOpenCliSettings();
  }, [handleOpenCliSettings, openExternalDraft, v1CliWorkers]);
  const [cliLinks, setCliLinks] = useState<V1CliSessionOverview[]>([]);
  const [desktopRevision, setDesktopRevision] = useState(0);
  const [liveCliTurns, setLiveCliTurns] = useState<Record<string, V1CliStatusSnapshot>>({});

  const refreshCliWorkersState = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    try {
      const res = await workApi.acpWorkers();
      if (Array.isArray(res?.items)) {
        setV1CliWorkers(res.items);
        setCliLinks(res.recent_sessions || []);
      }
      if (Array.isArray(res?.active_turns)) {
        setLiveCliTurns((prev) => {
          const next: Record<string, V1CliStatusSnapshot> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (v.state !== "running") next[k] = v;
          }
          for (const turn of res.active_turns || []) {
            next[turn.task_id] = { ...turn, state: "running" };
          }
          return next;
        });
      }
    } catch {
      // ignore if backend does not support acp-workers yet
    }
  }, []);

  useEffect(() => {
    if (!backendReady) return;
    void refreshCliWorkersState();
  }, [backendReady, refreshCliWorkersState]);

  // Per-chat caches (messages, input receipts, optimistic sends, files, streaming deltas, recent events)
  const [timelineCache] = useState(createTimelineCache);
  const [timelinesByChat, setTimelinesByChat] = useState<Record<string, ChatTimeline>>({});
  const [loadingOlderChatId, setLoadingOlderChatId] = useState<string | null>(null);
  const [optimisticMessagesByChat, setOptimisticMessagesByChat] = useState<
    Record<string, OptimisticUserMessage[]>
  >({});
  const optimisticMessagesRef = useRef<Record<string, OptimisticUserMessage[]>>({});
  optimisticMessagesRef.current = optimisticMessagesByChat;
  const prevSseStateRef = useRef<V1StreamStatusPayload["state"]>("disconnected");
  const [messageJump, setMessageJump] = useState<ChatMessageJump | null>(null);
  const messageJumpNonce = useRef(0);
  const [modelStartedByRun, setModelStartedByRun] = useState<Record<string, number>>({});
  const [toolProgress, setToolProgress] = useState<LiveToolProgress[]>([]);
  const [modelRetryingByRun, setModelRetryingByRun] = useState<
    Record<string, {
      attempt: number; maxAttempts?: number; waitMs?: number; reason?: string;
      stage?: "restoring" | "compacting";
    }>
  >({});
  const [filesById, setFilesById] = useState<Record<string, V1File>>({});
  const [streamingDeltasByRun, setStreamingDeltasByRun] = useState<StreamingDeltaMap>({});
  const streamingDeltasRef = useRef<StreamingDeltaMap>({});
  const deltaFrameRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (deltaFrameRef.current !== null) window.cancelAnimationFrame(deltaFrameRef.current);
    deltaFrameRef.current = null;
  }, []);
  const settledStreamKeysByChatRef = useRef<Map<string, Map<number, string>>>(new Map());
  const updateStreamingDeltas = useCallback(
    (updater: (prev: StreamingDeltaMap) => StreamingDeltaMap, batch = false) => {
      const next = updater(streamingDeltasRef.current);
      if (next === streamingDeltasRef.current) return;
      streamingDeltasRef.current = next;
      // Accumulate every chunk synchronously. Only render the newest snapshot
      // each frame. A reset or completion can supersede an unpublished chunk.
      if (!batch) {
        setStreamingDeltasByRun(next);
      } else if (deltaFrameRef.current === null) {
        deltaFrameRef.current = window.requestAnimationFrame(() => {
          deltaFrameRef.current = null;
          setStreamingDeltasByRun(streamingDeltasRef.current);
        });
      }
    },
    []
  );
  const recordSettledStreamKey = useCallback((chatId: string, seq: number, stableKey: string) => {
    let chatMap = settledStreamKeysByChatRef.current.get(chatId);
    if (!chatMap) {
      chatMap = new Map<number, string>();
      settledStreamKeysByChatRef.current.set(chatId, chatMap);
    }
    chatMap.set(seq, stableKey);
    if (chatMap.size > 250) {
      const oldest = chatMap.keys().next().value;
      if (oldest !== undefined) chatMap.delete(oldest);
    }
  }, []);
  const [recentEvents, setRecentEvents] = useState<SessionEvent[]>([]);

  // Refresh nonces driven by SSE events
  const [summaryRefreshNonce, setSummaryRefreshNonce] = useState<number>(0);
  const [importedSkillId, setImportedSkillId] = useState<string | null>(null);
  const [extensionsRefreshNonce, setExtensionsRefreshNonce] = useState<number>(0);
  const [qqBridgeRefreshNonce, setQqBridgeRefreshNonce] = useState<number>(0);
  const [focusPluginRequest, setFocusPluginRequest] = useState<{
    id: string;
    nonce: number;
  } | null>(null);
  const [rolesRefreshNonce, setRolesRefreshNonce] = useState<number>(0);
  const [focusRoleRequest, setFocusRoleRequest] = useState<{ id: string; nonce: number } | null>(null);
  const { usage, showReferences, closeUsage } = useExtensionReferences();
  const [v1OAuthEvent, setV1OAuthEvent] = useState<{
    serverId: string;
    status: string;
    nonce: number;
  } | null>(null);

  // Selection & draft state
  const [sidebarError, setSidebarError] = useState<string>("");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(() => {
    const raw = readStringStorage(LS_SESSION, "");
    return raw && raw !== "new" ? raw : null;
  });
  const [isNewDraft, setIsNewDraft] = useState<boolean>(() => {
    const raw = readStringStorage(LS_SESSION, "");
    return raw === "new";
  });
  const [newTarget, setNewTarget] = useState<NewChatTarget | null>(() =>
    readStorage<NewChatTarget | null>(LS_TARGET, { kind: "loose" })
  );
  const [draftSettings, setDraftSettings] = useState<V1ChatSettings>(() => restoreDraftSettings(false, newTarget));
  const [pollError, setPollError] = useState<string>("");
  const [operationError, setOperationError] = useState<string>("");

  // Modals & overlays
  const [commandOpen, setCommandOpen] = useState<boolean>(false);
  const [draftsOnly, setDraftsOnly] = useState(false);
  const draftKeys = React.useSyncExternalStore(observeDrafts, unsentDraftKeys);
  useEffect(() => { if (!commandOpen) setDraftsOnly(false); }, [commandOpen]);
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const [historySearch, setHistorySearch] = useState<{ query: string } | null>(null);
  const [modelsOpen, setModelsOpen] = useState<boolean>(false);
  const [modelsInitialAdding, setModelsInitialAdding] = useState<boolean>(false);
  const [modelsEditId, setModelsEditId] = useState<string | null>(null);
  const [summarySessionId, setSummarySessionId] = useState<string | null>(null);
  const [renameSession, setRenameSession] = useState<SessionSummary | null>(null);
  const [branchSource, setBranchSource] = useState<BranchSource | null>(null);
  const [renameSaving, setRenameSaving] = useState<boolean>(false);
  const [renameError, setRenameError] = useState<string>("");
  const [artifactPreview, setArtifactPreview] = useState<(MediaPreview & { file_id?: string }) | null>(
    null
  );
  const [svgDocument, setSvgDocument] = useState<SvgDocumentRef | null>(null);

  // Toasts
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const dismissToast = useCallback((id: string) => {
    clearTimeout(toastTimers.current.get(id));
    const remove = () => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
      toastTimers.current.delete(id);
    };
    if (!canSmoothMotion()) return remove();
    setToasts(prev => prev.map(item => item.id === id ? { ...item, closing: true } : item));
    toastTimers.current.set(id, setTimeout(remove, EXIT_HOLD_MS));
  }, []);

  const pushToast = useCallback((message: string, tone: ToastTone = "info",
    options?: { id: string; actionLabel?: string; onAction?: () => void }) => {
    // Repeated confirmations extend one toast. Keep distinct messages and
    // actions such as undo on independent timers.
    const id = options?.id ?? (tone === "done" ? "done:" + message : makeRequestId());
    const previous = toastTimers.current.get(id);
    if (previous) clearTimeout(previous);
    setToasts((prev) => [...prev.filter((item) => item.id !== id).slice(-3), { ...options, id, message, tone }]);
    const timer = setTimeout(() => dismissToast(id), options?.onAction ? 9000 : 3600);
    toastTimers.current.set(id, timer);
  }, [dismissToast]);
  pushToastRef.current = pushToast;

  const permissionWrites = useRef(Promise.resolve());
  const handleChangeGlobalPermissions = useCallback((patch: V1GlobalPermissionPatch) => {
    permissionWrites.current = permissionWrites.current.then(async () => {
      try {
        applyGlobalPermissions(await v1Api.updatePermissions(patch));
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    });
  }, [applyGlobalPermissions, pushToast]);

  const handlePageNotify = useCallback(
    (msg: string, tone: "info" | "success" | "error" = "info") => {
      // Frequent save acknowledgements share one slot. Keep actionable
      // notifications (e.g. undo) and errors independent.
      pushToast(msg, tone === "success" ? "done" : tone,
        tone === "success" ? { id: "page-success" } : undefined);
    },
    [pushToast]
  );

  useEffect(() => {
    return () => {
      for (const timer of toastTimers.current.values()) clearTimeout(timer);
      toastTimers.current.clear();
    };
  }, []);

  // Persist the page that actually became active.
  useEffect(() => {
    try {
      localStorage.setItem(LS_PAGE, activePage);
    } catch {
      // ignore
    }
  }, [activePage]);

  // Apply theme, UI scale & chat density
  useEffect(() => {
    let cancel: (() => void) | undefined;
    const apply = () => {
      cancel?.();
      const next = resolveTheme(themePref, prismSettings.tone);
      cancel = applyThemeChange(next, () => {
        setResolvedTheme(next);
        document.documentElement.dataset.theme = next;
      });
    };
    apply();
    try {
      localStorage.setItem(LS_THEME, themePref);
    } catch {
      // ignore
    }
    const mq = themePref === "system" ? window.matchMedia?.("(prefers-color-scheme: light)") : undefined;
    mq?.addEventListener("change", apply);
    return () => {
      cancel?.();
      mq?.removeEventListener("change", apply);
    };
  }, [themePref, prismSettings.tone]);

  React.useLayoutEffect(() => {
    applyAccentToRoot(accentColor, resolvedTheme);
  }, [accentColor, resolvedTheme]);

  React.useLayoutEffect(() => {
    if (ui3dMode) document.documentElement.setAttribute("data-ui-3d", "on");
    else document.documentElement.removeAttribute("data-ui-3d");
    return () => { document.documentElement.removeAttribute("data-ui-3d"); };
  }, [ui3dMode]);

  useEffect(() => {
    if (uiScale === "default") delete document.documentElement.dataset.scale;
    else document.documentElement.dataset.scale = uiScale;
    try {
      localStorage.setItem(LS_UI_SCALE, uiScale);
    } catch {
      // ignore
    }
  }, [uiScale]);

  useEffect(() => {
    if (chatDensity === "default") delete document.documentElement.dataset.density;
    else document.documentElement.dataset.density = chatDensity;
    try {
      localStorage.setItem(LS_CHAT_DENSITY, chatDensity);
    } catch {
      // ignore
    }
  }, [chatDensity]);

  const resizeSidebar = useCallback((next: number) => {
    setSidebarWidth(next);
    try { localStorage.setItem(LS_SIDEBAR_W, String(next)); } catch { /* Session only. */ }
  }, []);

  const [quickSidebarOpen, setQuickSidebarOpen] = useState(() =>
    readStorage<boolean>("subwake-quick-sidebar-open", true)
  );
  // Keep the preferred dock and sidebar widths. Window resizing only changes
  // the displayed layout, so widening the window restores the user's settings.
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const revealSidebarOnReturn = useRef(false);
  const [detailVisible, setDetailVisible] = useState(false);
  const [quickDetailVisible, setQuickDetailVisible] = useState(false);
  useEffect(() => {
    const resize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const splitChat = browserDockOpen && (activePage === "quick" || activePage === "subwake");
  const sideWidth = activePage === "quick" ? Math.min(340, Math.max(240, sidebarWidth)) : sidebarWidth + 2;
  const preferredSidebar = activePage === "quick" ? quickSidebarOpen : sidebarOpen;
  const availableWidth = windowWidth - 64; // Navigation rail and split handles
  const minChatWidth = 428;
  const detailOpen = activePage === "quick" ? quickDetailVisible : activePage === "subwake" && detailVisible;
  // Keep the user's sidebar preference. When a panel needs space, temporarily
  // offer the conversation list from the title-bar button as a drawer.
  const compactSplit = splitChat
    ? availableWidth - sideWidth < minChatWidth + 400
    : (activePage === "quick" || activePage === "subwake") &&
      availableWidth - sideWidth < (detailOpen ? 800 : minChatWidth);
  const visibleSidebar = compactSplit ? drawerOpen : preferredSidebar;
  const sidebarMax = Math.min(420, Math.max(210,
    availableWidth - 2 - (splitChat ? minChatWidth + 400 : detailOpen ? 800 : minChatWidth)));
  const sidebarResize = usePaneResize({
    enabled: activePage === "subwake" && sidebarOpen && !compactSplit && !ui3dMode,
    side: "left", width: sidebarWidth, min: 210, max: sidebarMax,
    reset: DEFAULT_SIDEBAR_W, onResize: resizeSidebar,
  });
  useEffect(() => {
    if (!sidebarResize.dragging) return;
    document.body.classList.add("cy-is-resizing");
    return () => document.body.classList.remove("cy-is-resizing");
  }, [sidebarResize.dragging]);
  const maxDockWidth = availableWidth - (splitChat && visibleSidebar && !compactSplit ? sideWidth : 0) - minChatWidth;
  const renderedDockWidth = Math.min(browserDockWidth, Math.max(360, maxDockWidth));
  useEffect(() => {
    const reveal = revealSidebarOnReturn.current && activePage === "subwake";
    revealSidebarOnReturn.current = false;
    setDrawerOpen(reveal && compactSplit);
    if (reveal && !compactSplit) {
      setSidebarOpen(true);
      try { localStorage.setItem(LS_SIDEBAR, "true"); } catch { /* session only */ }
    }
  }, [compactSplit, activePage, selectedSessionId, selectedQuickChatId, isNewDraft, isNewQuickDraft]);
  useEffect(() => {
    if (!drawerOpen) return;
    // Menus are portalled to body. Keep the drawer mounted through the
    // menu's click and let the frontmost surface consume Escape first.
    const overlay = '[data-cy-popover="sidebar"], [aria-modal="true"]';
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Element &&
          !event.target.closest(".cy-sidebar, .cy-quick-sb, .cy-tb-icon-btn, " + overlay)) setDrawerOpen(false);
    };
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing &&
          !document.querySelector(overlay)) setDrawerOpen(false);
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", close);
    };
  }, [drawerOpen]);
  const handleToggleSidebar = useCallback(() => {
    if (activePage !== "quick" && activePage !== "subwake") {
      revealSidebarOnReturn.current = true;
      setActivePage("subwake");
      return;
    }
    if (compactSplit) {
      setDrawerOpen(open => !open);
      return;
    }
    const quick = activePage === "quick";
    const toggle = quick ? setQuickSidebarOpen : setSidebarOpen;
    toggle((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(quick ? "subwake-quick-sidebar-open" : LS_SIDEBAR, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, [activePage, compactSplit, setActivePage]);

  const handleStartNewQuickChat = useCallback((target?: NewChatTarget) => {
    setOperationError("");
    setIsNewQuickDraft(true);
    setSelectedQuickChatId(null);
    setQuickNewTarget(target || { kind: "loose" });
    setQuickDraftSettings(restoreDraftSettings(true, target ?? null));
    setActivePage("quick");
    setDrawerOpen(false);
    focusDraft(newDraftKey(true, target));
  }, [setActivePage]);

  const openStandalone = useCallback(() => {
    setActivePage("subwake");
    setOperationError("");
    setIsNewDraft(true);
    setSelectedSessionId(null);
    setNewTarget({ kind: "loose" });
    setDraftSettings(restoreDraftSettings(false, null));
    focusDraft(newDraftKey(false));
  }, [setActivePage]);

  const handleChangeAsideMode = useCallback((mode: AsideMode) => {
    setAsideMode(mode);
    try {
      localStorage.setItem(LS_ASIDE, mode);
    } catch {
      // ignore
    }
  }, []);

  const handleChangeQuickAsideMode = useCallback((mode: AsideMode) => {
    setQuickAsideMode(mode);
    try {
      localStorage.setItem(LS_QUICK_ASIDE, mode);
    } catch {
      // ignore
    }
  }, []);

  // Persist selection & draft target
  useEffect(() => {
    try {
      localStorage.setItem(LS_SESSION, isNewDraft ? "new" : selectedSessionId || "");
    } catch {
      // ignore
    }
  }, [selectedSessionId, isNewDraft]);

  useEffect(() => {
    if (!newTarget) return;
    try {
      localStorage.setItem(LS_TARGET, JSON.stringify(newTarget));
    } catch {
      // ignore
    }
  }, [newTarget]);

  useEffect(() => {
    try {
      localStorage.setItem(LS_QUICK_TARGET, JSON.stringify(quickNewTarget));
    } catch { /* local storage unavailable */ }
  }, [quickNewTarget]);

  // Older desktop schedules remain managed by one scheduler. Surface the same
  // snapshot in both the work panel and the running badge.
  useEffect(() => {
    if (!bridgeAvailable) return;
    let active = true;
    let updated = false;
    const offAuto = desktopBridge.onAutomationsUpdated((list) => {
      if (active && Array.isArray(list)) {
        updated = true;
        setLegacyAutomations(list);
      }
    });
    void desktopBridge.listAutomations().then((list) => {
      if (active && !updated && Array.isArray(list)) setLegacyAutomations(list);
    }).catch(() => {});
    return () => {
      active = false;
      offAuto();
    };
  }, [bridgeAvailable]);

  // Desktop notification click deep-link handler
  const selectSessionRef = useRef<((id: string) => void) | null>(null);
  useEffect(() => {
    if (!bridgeAvailable) return;
    return desktopBridge.onNotificationClick((payload) => {
      if (payload.sessionId) {
        selectSessionRef.current?.(payload.sessionId);
      } else if (payload.page) {
        const target = ((payload.page as string) === "codex" ? "quick" : payload.page) as AppPageId;
        if (VALID_PAGES.has(target)) {
          if (target === "automations") {
            setAutomationsWorkTab("work");
            setWorkJump(null);
            setDeliveryJump(payload.deliverySeq ?? null);
            if (payload.deliverySeq) setDeliveryRevision(n => n + 1);
          }
          setActivePage(target);
        }
      }
    });
  }, [bridgeAvailable]);

  // Window state & native Electron menu subscriptions
  const createProjectRef = useRef<(() => Promise<void>) | null>(null);
  const toggleInspectorRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!bridgeAvailable) return;
    let active = true;
    void desktopBridge
      .windowAction("getState")
      .then((info) => {
        if (active && info) setWindowState(info);
      })
      .catch(() => {});
    const offWindow = desktopBridge.onWindowState((info) => setWindowState(info));
    const offMenu = desktopBridge.onMenuCommand((cmd) => {
      if (cmd === "open-monitor") setActivePage("monitor");
      else if (cmd === "open-quick" || cmd === "open-codex") setActivePage("quick");
      else if (cmd === "open-skills") setActivePage("skills");
      else if (cmd === "open-plugins") setActivePage("plugins");
      else if (cmd === "open-mcp") setActivePage("mcp");
      else if (cmd === "open-agents") setActivePage("agents");
      else if (cmd === "open-automations") openWorkItem();
      else if (cmd === "open-settings") setActivePage("settings");
      else if (cmd === "open-models") {
        setModelsInitialAdding(false);
        setModelsEditId(null);
        setModelsOpen(true);
      } else if (cmd === "open-history") setHistoryOpen(true);
      else if (cmd === "command-palette") setCommandOpen((v) => !v);
      else if (cmd === "toggle-sidebar") handleToggleSidebar();
      else if (cmd === "toggle-workspace") toggleInspectorRef.current?.();
      else if (cmd === "new-project") {
        setActivePage("subwake");
        void createProjectRef.current?.();
      } else if (cmd === "new-chat") openStandalone();
    });
    return () => {
      active = false;
      offWindow();
      offMenu();
    };
  }, [bridgeAvailable, handleToggleSidebar, openStandalone, openWorkItem]);

  /* ============================================================================
   * Rust v1 Backend Bootstrap, Snapshot Sync & SSE Event Engine
   * ========================================================================== */

  const lastSeqRef = useRef<number>(0);
  const streamStarted = useRef(false);
  const streamRequested = useRef(false);
  const refreshGuard = useMemo(() => createRefreshGuard(), []);
  const refreshApprovals = useCallback(() => {
    void refreshGuard.load("approvals", v1Api.listApprovals, (r) => setV1Approvals(r.approvals || []));
  }, [refreshGuard]);
  const defaultModelSeqRef = useRef(0);
  const modelPreferenceSeqRef = useRef(0);
  const activeChatIdRef = useRef<string | null>(null);
  const v1CapabilitiesRef = useRef<V1Capabilities | null>(null);
  v1CapabilitiesRef.current = v1Capabilities;

  const loadModelCapabilities = useCallback(
    async (models: V1Model[], caps: V1Capabilities | null) => {
      const current = refreshGuard.begin("modelCapabilities");
      if (!models.length) {
        setV1CapabilitiesByModel({});
        return;
      }
      if (caps && !hasV1Feature(caps, "model_capabilities")) {
        return;
      }
      const entries = await Promise.all(
        models.map(async (m) => {
          try {
            const c = await v1Api.getModelCapabilities(m.id);
            return [m.id, c] as const;
          } catch {
            return null;
          }
        })
      );
      const next: Record<string, V1ModelCapabilities> = {};
      for (const entry of entries) {
        if (entry) next[entry[0]] = entry[1];
      }
      if (current()) setV1CapabilitiesByModel(next);
    },
    [refreshGuard]
  );

  const refreshModelCatalog = useCallback(async () => {
    const current = refreshGuard.begin("models");
    const { models = [] } = await v1Api.listModels();
    if (current()) {
      setV1Models(models);
      void loadModelCapabilities(models, v1CapabilitiesRef.current);
    }
    return models;
  }, [loadModelCapabilities, refreshGuard]);

  const mergeV1ChatRows = useCallback((incoming: V1ChatListRow[]) => {
    setV1Chats((prev) => {
      const map = new Map(prev.map((c) => [c.id, c]));
      for (const row of incoming) {
        const prior = map.get(row.id);
        if (!prior || row.updated_at >= prior.updated_at) {
          map.set(row.id, prior && (prior.history_revision ?? 0) > (row.history_revision ?? 0)
            ? { ...row, history_revision: prior.history_revision } : row);
        } else if ((row.history_revision ?? 0) > (prior.history_revision ?? 0)) {
          map.set(row.id, { ...prior, history_revision: row.history_revision });
        }
      }
      return [...map.values()].sort((a, b) => b.updated_at - a.updated_at);
    });
  }, []);

  const pruneConfirmedOptimistic = useCallback(
    (chatId: string, messages: V1Message[], inputs: V1InputReceipt[]) => {
      if (!optimisticMessagesRef.current[chatId]?.length) return;
      const confirmedReqIds = new Set<string>();
      for (const inp of inputs) {
        if (inp.request_id) confirmedReqIds.add(inp.request_id);
      }
      const nowMs = Date.now();
      setOptimisticMessagesByChat((prev) => {
        const list = prev[chatId];
        if (!list || list.length === 0) return prev;
        const remaining = list.filter((opt) => {
          if (confirmedReqIds.has(opt.request_id)) return false;
          // Also clear if a persisted user message with matching text & close timestamp arrived
          const matchedPersisted = messages.some(
            (m) =>
              m.item.type === "user" &&
              (m.item.text || "") === opt.text &&
              Math.abs(m.created_at - opt.created_at) <= 15_000
          );
          if (matchedPersisted) return false;
          // Drop stale entries older than 5 minutes so nothing lingers forever
          return nowMs - opt.created_at < 300_000;
        });
        if (remaining.length === list.length) return prev;
        const next = { ...prev };
        if (remaining.length === 0) {
          delete next[chatId];
        } else {
          next[chatId] = remaining;
        }
        return next;
      });
    },
    []
  );

  const pruneSettledStreamingDeltas = useCallback(
    (chatId: string, incomingMessages: V1Message[]) => {
      const nowMs = Date.now();
      updateStreamingDeltas((prev) =>
        pruneMaterializedStreamingDeltas(prev, chatId, incomingMessages, nowMs)
      );
    },
    [updateStreamingDeltas]
  );

  const refreshQueue = useMemo(() => createChatRefreshQueue(80, (err) =>
    setPollError(err instanceof Error ? err.message : String(err))
  ), []);
  const refreshTasks = useCallback(() => {
    const revision = ++taskRevision.current;
    refreshQueue.add("tasks", async () => {
      try {
        const head = await v1Api.listTasks({ limit: 200, include_active: true });
        if (revision === taskRevision.current) setTaskHistory(prev => refreshTaskHistory(prev, head));
      } catch {
        // Keep the last known list during a disconnect. Resync reloads it.
      }
    });
  }, [refreshQueue]);

  const loadMoreTasks = useCallback(async () => {
    const cursor = taskHistory.next_cursor;
    if (!cursor || taskPageLoading.current) return;
    taskPageLoading.current = true;
    setLoadingMoreTasks(true);
    try {
      const page = await v1Api.listTasks({ cursor, limit: 200 });
      setTaskHistory(prev => appendTaskHistory(prev, cursor, page));
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      taskPageLoading.current = false;
      setLoadingMoreTasks(false);
    }
  }, [taskHistory.next_cursor, pushToast]);
  const readReceipts = useMemo(() => createReadReceiptQueue(
    (id, through) => v1Api.patchChat(id, { read_through: through }),
    (id, updated) => setV1Chats(prev => prev.map(c =>
      c.id === id && updated.read_seq >= c.read_seq && updated.updated_at >= c.updated_at
        ? { ...c, read_seq: updated.read_seq, unread: 0 }
        : c
    )),
  ), []);
  useEffect(() => () => {
    refreshQueue.clear();
    readReceipts.clear();
    timelineCache.clear();
  }, [refreshQueue, readReceipts, timelineCache]);

  const refreshChatRow = useCallback((chatId?: string | null) => {
    if (!chatId) return;
    refreshQueue.add("row:" + chatId, async () => {
      const result = await v1Api.listChats({ chat_id: chatId, archived: true, limit: 1 }).catch(() => null);
      if (result?.chats?.length) mergeV1ChatRows(result.chats);
    });
  }, [refreshQueue, mergeV1ChatRows]);

  const publishTimeline = useCallback((
    chatId: string, page: Awaited<ReturnType<typeof loadTimelinePage>>, extraFiles: V1File[] = []
  ) => {
    const entry = timelineCache.get(chatId);
    const data = mergeTimelinePage(entry.data, page);
    entry.data = data;
    setTimelinesByChat(prev => ({ ...prev, [chatId]: data }));
    if (extraFiles.length || page.files.length) {
      setFilesById(prev => {
        const next = { ...prev };
        for (const file of [...extraFiles, ...page.files]) next[file.id] = file;
        return next;
      });
    }
    if (page.direction !== "older") {
      pruneConfirmedOptimistic(chatId, page.messages, page.inputs);
      pruneSettledStreamingDeltas(chatId, page.messages);
    }
  }, [timelineCache, pruneConfirmedOptimistic, pruneSettledStreamingDeltas]);

  const syncChatTimeline = useCallback(
    (chatId: string) => {
      if (!chatId) return;
      refreshQueue.add("timeline:" + chatId, async () => {
        const entry = timelineCache.get(chatId);
        if (entry.loading) {
          entry.dirty = true;
          return;
        }
        const { signal } = entry.controller;
        try {
          const page = await loadTimelinePage(v1Api, chatId, "tail", entry.data, signal);
          if (!signal.aborted) publishTimeline(chatId, page);
        } catch {
          // A later stream event or reconnect will reconcile a transient error.
        }
      });
    },
    [timelineCache, publishTimeline, refreshQueue]
  );

  const loadChatDetails = useCallback(
    async (chatId: string) => {
      if (!chatId) return;
      const entry = timelineCache.refresh(chatId);
      const { signal } = entry.controller;
      entry.loading = true;
      setLoadingOlderChatId(prev => prev === chatId ? null : prev);
      try {
        const [page, fileRes, runRes] = await Promise.all([
          loadTimelinePage(v1Api, chatId, "head", entry.data, signal),
          // The message details do not include files on pending inputs.
          v1Api.listChatFiles(chatId, { limit: 200 }, signal),
          v1Api.getChatRuns(chatId, { limit: 30 }),
        ]);
        if (signal.aborted) return;
        publishTimeline(chatId, page, fileRes.files);
        if (runRes.runs?.length) {
          setV1Runs((prev) => mergeV1RunUpdates(prev, runRes.runs));
        }
        if (activeChatIdRef.current === chatId) setPollError("");
      } catch (err) {
        if (signal.aborted || activeChatIdRef.current !== chatId) return;
        const message = err instanceof Error ? err.message : String(err);
        if (/chat not found/i.test(message) && chatId !== "top" && chatId !== topChatId) {
          setSelectedSessionId((prev) => (prev === chatId ? topChatId || "top" : prev));
          setSelectedQuickChatId((prev) => (prev === chatId ? null : prev));
          setPollError("");
          return;
        }
        setPollError(message);
      } finally {
        if (!signal.aborted) {
          entry.loading = false;
          if (entry.dirty) {
            entry.dirty = false;
            syncChatTimeline(chatId);
          }
        }
      }
    },
    [timelineCache, publishTimeline, topChatId, syncChatTimeline]
  );

  const handleLoadOlderMessages = useCallback(async (chatId: string) => {
    if (!chatId || activeChatIdRef.current !== chatId) return;
    const entry = timelineCache.get(chatId);
    if (entry.paging || entry.loading || !entry.data.hasOlder) return;
    const { signal } = entry.controller;
    entry.paging = true;
    setLoadingOlderChatId(chatId);
    try {
      const page = await loadTimelinePage(v1Api, chatId, "older", entry.data, signal);
      if (!signal.aborted) publishTimeline(chatId, page);
    } catch (err) {
      if (!signal.aborted && activeChatIdRef.current === chatId) {
        setPollError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!signal.aborted) {
        entry.paging = false;
        setLoadingOlderChatId(prev => prev === chatId ? null : prev);
      }
    }
  }, [timelineCache, publishTimeline]);

  const refreshV1Snapshot = useCallback(
    async (options?: { startStream?: boolean }) => {
      if (!bridgeAvailable) return;
      const projectVersion = projectRevision.current;
      const taskVersion = taskRevision.current;
      if (options?.startStream) streamRequested.current = true;
      const current = refreshGuard.begin("snapshot");
      const modelsCurrent = refreshGuard.begin("models");
      const approvalsCurrent = refreshGuard.begin("approvals");
      const summaryCurrent = refreshGuard.begin("summary");
      // Loading extensions may scan the filesystem. Chat and SSE do not depend on it.
      void refreshGuard.load("extensions", v1Api.getExtensions, setV1Extensions);
      void refreshGuard.load("roles", v1Api.listRoles, (r) => setV1Roles(r.roles || []));
      try {
        const [capsRes, snapRes] = await Promise.allSettled([
          v1Api.capabilities(),
          v1Api.state(),
        ]);
        if (!current()) return;

        let resolvedCaps = v1CapabilitiesRef.current;
        if (capsRes.status === "fulfilled") {
          resolvedCaps = capsRes.value;
          setV1Capabilities(capsRes.value);
          setGoalRevision(n => n + 1);
        }

        if (hasV1Feature(resolvedCaps, "chatgpt_auth")) {
          void refreshGuard.load("auth", v1Api.getChatgptAuth, setV1ChatgptAuth);
        } else {
          refreshGuard.begin("auth");
          setV1ChatgptAuth(null);
        }

        if (snapRes.status === "fulfilled") {
          const snap = snapRes.value;
          const prevSeq = lastSeqRef.current;
          const snapCursor = snap.cursor || 0;
          lastSeqRef.current = streamCursorAfterSnapshot(streamStarted.current, prevSeq, snapCursor);
          setTopChatId(snap.top_chat_id || "top");
          if (projectVersion === projectRevision.current) {
            setV1Projects(snap.projects || []);
            setProjectsLoaded(true);
          }
          mergeV1ChatRows(snap.chats || []);
          if (taskVersion === taskRevision.current) {
            setTaskHistory(prev => refreshTaskHistory(prev, {
              tasks: snap.tasks || [], next_cursor: snap.tasks_next_cursor ?? null,
            }));
          }
          // A run can finish or an approval can be resolved while /state is in flight.
          if (snapCursor >= prevSeq) setV1Runs(snap.runs || []);
          if (approvalsCurrent()) setV1Approvals(snap.approvals || []);
          if (snap.global_permissions) {
            applyGlobalPermissions(snap.global_permissions);
          }
          if (snap.intensity_settings) {
            applyIntensitySettings(snap.intensity_settings);
          }
          if (snap.orchestration_settings) {
            applyOrchestrationSettings(
              normalizeOrchestrationSettings(snap.orchestration_settings)
            );
          }
          if (snap.prompt_injection_settings) {
            applyPromptInjectionSettings(
              normalizePromptInjectionSettings(snap.prompt_injection_settings)
            );
          }
          if (snap.coordinator_profile && typeof snap.coordinator_profile.name === "string") {
            applyCoordinatorProfile(snap.coordinator_profile);
          } else if (typeof snap.coordinator_name === "string" && snap.coordinator_name.trim()) {
            applyCoordinatorProfile({
              name: snap.coordinator_name.trim(),
              configured_at: 0,
              revision: 0,
            });
          }
          if (modelsCurrent()) {
            setV1Models(snap.models || []);
            void loadModelCapabilities(snap.models || [], resolvedCaps);
          }
          if (summaryCurrent()) setV1SummarySettings(snap.summary_settings || null);
          if (snap.cursor >= defaultModelSeqRef.current) {
            defaultModelSeqRef.current = snap.cursor;
            setV1DefaultModelId(snap.default_model_id ?? null);
          }
          if (snap.cursor >= modelPreferenceSeqRef.current) {
            modelPreferenceSeqRef.current = snap.cursor;
            setV1ModelPreferences(snap.model_preferences ?? []);
          }
          setSidebarError("");
          setPollError("");

          setSelectedSessionId((prev) => prev || snap.top_chat_id || null);
          // Show the latest timeline immediately, even while the stream catches up.
          if (snapCursor > prevSeq && activeChatIdRef.current) {
            void syncChatTimeline(activeChatIdRef.current);
          }

          if (streamRequested.current) {
            streamRequested.current = false;
            streamStarted.current = true;
            try {
              const stream = await desktopBridge.v1StreamStart(lastSeqRef.current);
              if (!stream.ok) throw new Error(tRef.current("app.syncUnavailable"));
            } catch {
              if (prevSseStateRef.current === "disconnected") {
                streamRequested.current = true;
                setPollError(tRef.current("app.syncUnavailable"));
              }
            }
          }
        } else {
          const msg =
            snapRes.reason instanceof Error
              ? snapRes.reason.message
              : String(snapRes.reason);
          setSidebarError(msg);
          setPollError(msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSidebarError(msg);
      }
    },
    [applyCoordinatorProfile, applyGlobalPermissions, applyIntensitySettings, applyOrchestrationSettings, applyPromptInjectionSettings, bridgeAvailable, loadModelCapabilities, mergeV1ChatRows, refreshGuard, syncChatTimeline]
  );

  const bootstrapBackend = useCallback(async () => {
    if (!bridgeAvailable) {
      setBackendBooting(false);
      setBackendError(tRef.current("app.noBridge"));
      return;
    }
    setBackendBooting(true);
    setBackendError("");
    try {
      const result = await desktopBridge.ensureBackend();
      if (result.ok) {
        setBackendReady(true);
        setBackendError("");
        await refreshV1Snapshot({ startStream: true });
      } else {
        setBackendReady(false);
        setBackendError(result.error || tRef.current("app.backendOffline"));
      }
    } catch (error) {
      setBackendReady(false);
      setBackendError(error instanceof Error ? error.message : String(error));
    } finally {
      setBackendBooting(false);
    }
  }, [bridgeAvailable, refreshV1Snapshot]);

  useEffect(() => {
    void bootstrapBackend();
  }, [bootstrapBackend]);

  const retryStream = useCallback(async () => {
    if (sseStatus.state === "reconnecting") await bootstrapBackend();
    else await refreshV1Snapshot({ startStream: true });
  }, [bootstrapBackend, refreshV1Snapshot, sseStatus.state]);
  const streamRecovery = useStreamRecovery(backendReady && !backendBooting, sseStatus.state, retryStream);

  // Fetch Quick Chat list via GET /chats?mode=quick
  const fetchQuickChats = useCallback(
    async (opts?: { cursor?: string | null; append?: boolean }) => {
      if (!bridgeAvailable || !backendReady || !hasV1Feature(v1CapabilitiesRef.current, "quick_chat")) return;
      const request = ++quickRequestSeq.current;
      setQuickError(null);
      const isAppend = Boolean(opts?.append && opts?.cursor);
      if (isAppend) setLoadingMoreQuick(true);
      try {
        const res = await v1Api.listChats({
          mode: "quick",
          project:
            quickProjectFilter && quickProjectFilter !== "__standalone__"
              ? quickProjectFilter
              : undefined,
          unassigned: quickProjectFilter === "__standalone__" || undefined,
          search: quickSearchQuery.trim() || undefined,
          archived: quickShowArchived ? true : undefined,
          cursor: opts?.cursor || undefined,
          limit: 100,
        });
        if (request !== quickRequestSeq.current || latestQuickQuery.current !== quickQueryKey) return;
        const rows = Array.isArray(res.chats) ? res.chats : [];
        setQuickMatches((prev) => ({
          key: quickQueryKey,
          rows: isAppend && prev.key === quickQueryKey
            ? [...new Map([...prev.rows, ...rows].map((chat) => [chat.id, chat])).values()]
            : rows,
        }));
        mergeV1ChatRows(rows);
        setQuickNextCursor(res.next_cursor ?? null);
      } catch (error) {
        if (request === quickRequestSeq.current && latestQuickQuery.current === quickQueryKey) {
          setQuickError({ key: quickQueryKey, message: error instanceof Error ? error.message : String(error) });
        }
      } finally {
        if (request === quickRequestSeq.current) setLoadingMoreQuick(false);
      }
    },
    [
      backendReady,
      bridgeAvailable,
      mergeV1ChatRows,
      quickProjectFilter,
      quickQueryKey,
      quickSearchQuery,
      quickShowArchived,
    ]
  );

  const quickPageVisible = activePage === "quick" || ui3dMode;
  useEffect(() => {
    if (!backendReady || !quickPageVisible) return;
    setQuickNextCursor(null);
    setLoadingMoreQuick(false);
    const timer = window.setTimeout(() => {
      void fetchQuickChats();
    }, quickSearchQuery.trim() ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [quickPageVisible, backendReady, fetchQuickChats, quickSearchQuery, v1Capabilities]);

  // Persist selected quick chat
  useEffect(() => {
    try {
      localStorage.setItem(
        LS_QUICK_SESSION,
        isNewQuickDraft ? "new" : selectedQuickChatId || ""
      );
    } catch {
      // ignore
    }
  }, [isNewQuickDraft, selectedQuickChatId]);

  // Derived active chat & workspace (mode-aware for Your Subwake vs Quick Chat)
  const isQuickView = activePage === "quick";
  const activeChat = useMemo(() => {
    if (isQuickView) {
      if (isNewQuickDraft || !selectedQuickChatId) return null;
      return v1Chats.find((c) => c.id === selectedQuickChatId) || null;
    }
    if (isNewDraft) return null;
    const id = selectedSessionId || topChatId;
    return v1Chats.find((c) => c.id === id) || null;
  }, [
    isNewDraft,
    isNewQuickDraft,
    isQuickView,
    selectedQuickChatId,
    selectedSessionId,
    topChatId,
    v1Chats,
  ]);

  const activeNewTarget = isQuickView
    ? (isNewQuickDraft ? quickNewTarget : null)
    : (isNewDraft ? newTarget : null);
  const activeDraftSettings = isQuickView ? quickDraftSettings : draftSettings;
  const defaultFor = useCallback(
    (settings: V1ChatSettings, top: boolean) => chatModelDefault(settings, top, v1Roles, v1OrchestrationSettings, v1DefaultModelId),
    [v1Roles, v1OrchestrationSettings, v1DefaultModelId]
  );
  const modelDefault = useMemo(
    () => defaultFor(activeChat?.settings ?? activeDraftSettings, activeChat?.kind === "top"),
    [activeChat, activeDraftSettings, defaultFor]
  );

  activeChatIdRef.current = activeChat?.id || null;

  useEffect(() => {
    if (!projectsLoaded) return;
    const removed = (target: NewChatTarget | null) =>
      target?.kind === "project" && target.projectId && !projectsById.has(target.projectId);
    if (removed(newTarget)) {
      setNewTarget({ kind: "loose" });
      setDraftSettings(restoreDraftSettings(false, null));
      setIsNewDraft(false);
      if (isNewDraft) setSelectedSessionId(topChatId);
    }
    if (removed(quickNewTarget)) {
      setQuickNewTarget({ kind: "loose" });
      setQuickDraftSettings(restoreDraftSettings(true, null));
    }
    if (quickProjectFilter && quickProjectFilter !== "__standalone__" && !projectsById.has(quickProjectFilter)) {
      setQuickProjectFilter("");
    }
  }, [projectsLoaded, projectsById, newTarget, quickNewTarget, quickProjectFilter, isNewDraft, topChatId, v1IntensitySettings]);

  const restoredSelection = isQuickView
    ? (isNewQuickDraft ? null : selectedQuickChatId)
    : (isNewDraft ? null : selectedSessionId);
  useEffect(() => {
    if (!backendReady || !v1Capabilities || !projectsLoaded || !restoredSelection || activeChat?.id) return;
    let current = true;
    void v1Api.getChat(restoredSelection).then(chat => {
      if (!current) return;
      if (chat.project_id && !projectsById.has(chat.project_id)) {
        if (isQuickView) setSelectedQuickChatId(null);
        else setSelectedSessionId(topChatId);
        return;
      }
      mergeV1ChatRows([{ ...chat, unread: 0, run_state: null }]);
    }).catch(error => {
      if (!current) return;
      const message = error instanceof Error ? error.message : String(error);
      if (/chat not found/i.test(message)) {
        if (isQuickView) {
          setSelectedQuickChatId(null);
        } else {
          setSelectedSessionId(topChatId || "top");
        }
        setPollError("");
        return;
      }
      setPollError(message);
    });
    return () => { current = false; };
  }, [backendReady, v1Capabilities, projectsLoaded, projectsById, restoredSelection, activeChat?.id, isQuickView, topChatId, mergeV1ChatRows]);

  // A range edit can remove old, already paged-in rows or insert them below the
  // incremental cursor. Replace the timeline and reject every pre-edit response.
  // HTTP and SSE may arrive in either order. Apply each revision only once.
  const quickHistoryRefresh = useRef<() => void>(() => {});
  quickHistoryRefresh.current = () => {
    if (quickPageVisible && quickSearchQuery.trim()) void fetchQuickChats();
  };
  const handleHistoryChange = useCallback((id: string, revision?: number, activity?: unknown) => {
    if (!timelineCache.invalidate(id, revision)) return;
    if (revision !== undefined) {
      setV1Chats(prev => prev.map(chat => chat.id === id && (chat.history_revision ?? 0) < revision
        ? { ...chat, history_revision: revision } : chat));
    }
    readReceipts.cancel(id);
    setLoadingOlderChatId(prev => prev === id ? null : prev);
    settledStreamKeysByChatRef.current.delete(id);
    updateStreamingDeltas(prev => Object.fromEntries(
      Object.entries(prev).filter(([, delta]) => delta.chatId !== id)
    ));
    const cleared = timelineCache.get(id).data;
    setTimelinesByChat(prev => ({ ...prev, [id]: cleared }));
    setOptimisticMessagesByChat(prev => ({ ...prev, [id]: [] }));
    setMessageJump(prev => prev?.chatId === id ? null : prev);
    if (id === topChatId) setQuotedReminder(null);
    setRecentEvents(prev => updateHistoryActivity(prev, id, activity));
    setSummaryRefreshNonce(n => n + 1);
    // Result excerpts reference messages. Drop the old excerpt immediately
    // and reload the task whether the result was deleted or restored.
    setTaskHistory(prev => ({
      expanded: false,
      next_cursor: null,
      tasks: prev.tasks.map(task => task.target_chat_id === id && task.result_excerpt
        ? { ...task, result_excerpt: null } : task),
    }));
    refreshTasks();
    refreshChatRow(id);
    quickHistoryRefresh.current();
    if (id === activeChatIdRef.current) void loadChatDetails(id);
  }, [timelineCache, loadChatDetails, readReceipts, refreshChatRow, refreshTasks, topChatId, updateStreamingDeltas]);

  // A snapshot or a refreshed sidebar row can be the first evidence of a
  // missed delete/undo. Invalidate inactive chats too, before a later switch.
  React.useLayoutEffect(() => {
    for (const chat of savedChats) {
      const revision = chat.history_revision ?? 0;
      if (revision > 0 && revision > timelineCache.get(chat.id, revision).revision) {
        handleHistoryChange(chat.id, revision);
      }
    }
  }, [savedChats, timelineCache, handleHistoryChange]);

  // Load messages/inputs/files whenever selected chat changes
  useEffect(() => {
    if (!backendReady || !activeChat?.id) return;
    void loadChatDetails(activeChat.id);
  }, [backendReady, activeChat?.id, loadChatDetails]);

  // SSE Real-Time Event Loop (all documented v1 event kinds + resync)
  useEffect(() => {
    if (!bridgeAvailable) return;

    const offStatus = desktopBridge.onV1StreamStatus((status) => {
      const prevState = prevSseStateRef.current;
      prevSseStateRef.current = status.state;
      setSseStatus(status);
      if (status.state !== "connected") resetContextActivity();
      if (status.state === "resync") {
        // Clear stale streaming buffers and recover from fresh snapshot
        updateStreamingDeltas(() => ({}));
        setModelStartedByRun({});
        setModelRetryingByRun({});
        setToolProgress([]);
        void refreshV1Snapshot({ startStream: false }).then(() => {
          if (activeChatIdRef.current) {
            void loadChatDetails(activeChatIdRef.current);
          }
        });
      } else if (
        status.state === "connected" &&
        prevState === "reconnecting" &&
        activeChatIdRef.current
      ) {
        void loadChatDetails(activeChatIdRef.current);
      }
    });

    const offEvent = desktopBridge.onV1Event((ev: V1Event) => {
      if (typeof ev.seq === "number" && ev.seq <= lastSeqRef.current) {
        return;
      }
      if (typeof ev.seq === "number") {
        lastSeqRef.current = ev.seq;
      }

      if (ev.kind === "tool.progress" && ev.run_id && typeof ev.data?.call_id === "string") {
        const d = ev.data;
        const change: LiveToolProgress = {
          id: String(d.call_id), runId: ev.run_id,
          name: typeof d.name === "string" ? d.name : "MCP",
          phase: String(d.phase ?? "working"),
          message: typeof d.message === "string" ? d.message : "",
          progress: typeof d.progress === "number" ? d.progress : undefined,
          total: typeof d.total === "number" ? d.total : undefined,
        };
        setToolProgress((prev) => [...prev.filter((v) => v.id !== change.id), change].slice(-128));
        return;
      }
      if (ev.kind === "tool.completed" || ev.kind === "model.started" ||
          (ev.kind === "run.state" && ev.data?.state !== "running")) {
        setToolProgress((prev) => {
          const next = prev.filter((v) => ev.kind === "tool.completed" ? v.id !== ev.data?.call_id : v.runId !== ev.run_id);
          return next.length === prev.length ? prev : next;
        });
      }
      recordContextEvent(ev);
      // Track recent timeline events (skip high-frequency ephemeral streaming chunks)
      const isEphemeral =
        (ev as unknown as { ephemeral?: boolean }).ephemeral === true ||
        ev.kind === "model.delta" ||
        ev.kind === "model.reasoning" ||
        ev.kind === "model.retrying" ||
        ev.kind === "turn.diff" ||
        ev.kind === "model.preempted" ||
        ev.kind === "tool.progress" ||
        ev.kind === "cli.status";
      if (!isEphemeral) {
        setRecentEvents((prev) => [
          ...prev.slice(-119),
          {
            seq: ev.seq,
            session_id: ev.chat_id || topChatId,
            kind: ev.kind,
            text: ev.kind === "chat.messages_deleted" ? t("historyRange.deleted")
              : ev.kind === "chat.messages_restored" ? t("historyRange.restored")
              : ev.kind === "delegation.reported" ? t("delegation.reported")
              : ev.kind === "delegation.delivered"
                ? t(ev.data.wake_run_id ? "delegation.queued" : "delegation.recorded")
                : formatEventText(ev),
            created: ev.created_at / 1000,
          },
        ]);
      }

      const activeId = activeChatIdRef.current;

      switch (ev.kind) {
        case "context.compacted": {
          if (ev.chat_id === activeId && ev.data?.mode === "codex_recovery") {
            pushToast(t("v1.localContextRecovery"), "info");
          }
          break;
        }

        case "context.restoring":
        case "context.compacting":
        case "model.retrying": {
          const runId = ev.run_id;
          if (runId) {
            const attempt = typeof ev.data?.attempt === "number" ? ev.data.attempt : 1;
            const maxAttempts =
              typeof ev.data?.max_attempts === "number" ? ev.data.max_attempts : undefined;
            const waitMs = typeof ev.data?.wait_ms === "number" ? ev.data.wait_ms : undefined;
            const reason = typeof ev.data?.reason === "string" ? ev.data.reason : undefined;
            setModelRetryingByRun((prev) => ({
              ...prev,
              [runId]: {
                attempt, maxAttempts, waitMs, reason,
                stage: ev.kind === "context.restoring"
                  ? "restoring" : ev.kind === "context.compacting" ? "compacting" : undefined,
              },
            }));
          }
          break;
        }

        case "model.reasoning": {
          const runId = ev.run_id;
          const chatId = ev.chat_id;
          const step = typeof ev.data?.step === "number" ? ev.data.step : 0;
          const summaryText =
            typeof ev.data?.text === "string"
              ? ev.data.text
              : typeof ev.data?.delta === "string"
                ? ev.data.delta
                : "";
          if (runId && chatId && summaryText) {
            setModelRetryingByRun((prev) => {
              if (!prev[runId]) return prev;
              const next = { ...prev };
              delete next[runId];
              return next;
            });
            updateStreamingDeltas((prev) =>
              appendStreamingReasoning(prev, {
                runId,
                chatId,
                step,
                text: summaryText,
                updatedAt: ev.created_at || Date.now(),
              }), true
            );
          }
          break;
        }

        case "model.delta": {
          const runId = ev.run_id;
          const chatId = ev.chat_id;
          if (runId && ev.data?.reset === true) {
            updateStreamingDeltas((prev) => clearUnsettledStreamingDeltasForRun(prev, runId));
            break;
          }
          const step = typeof ev.data?.step === "number" ? ev.data.step : 0;
          const deltaText =
            typeof ev.data?.text === "string"
              ? ev.data.text
              : typeof ev.data?.delta === "string"
                ? ev.data.delta
                : "";
          if (runId && chatId && deltaText) {
            setModelRetryingByRun((prev) => {
              if (!prev[runId]) return prev;
              const next = { ...prev };
              delete next[runId];
              return next;
            });
            updateStreamingDeltas((prev) =>
              appendStreamingText(prev, {
                runId,
                chatId,
                step,
                text: deltaText,
                updatedAt: ev.created_at || Date.now(),
              }), true
            );
          }
          break;
        }

        case "model.preempted": {
          if (ev.run_id) {
            const runId = ev.run_id;
            setModelRetryingByRun((prev) => {
              if (!prev[runId]) return prev;
              const next = { ...prev };
              delete next[runId];
              return next;
            });
            updateStreamingDeltas((prev) => clearUnsettledStreamingDeltasForRun(prev, runId));
          }
          break;
        }

        case "model.started": {
          if (ev.run_id) {
            const runId = ev.run_id;
            setModelStartedByRun((prev) => ({ ...prev, [runId]: ev.created_at || Date.now() }));
            setModelRetryingByRun((prev) => {
              if (!prev[runId]) return prev;
              const next = { ...prev };
              delete next[runId];
              return next;
            });
            // Only clear unsettled buffers from prior steps; keep settled-but-unmaterialized
            // bubbles visible until syncChatTimeline delivers their persisted msg:seq.
            updateStreamingDeltas((prev) => clearUnsettledStreamingDeltasForRun(prev, runId));
          }
          break;
        }

        case "run.silent": {
          if (ev.run_id) {
            const runId = ev.run_id;
            updateStreamingDeltas((prev) => clearUnsettledStreamingDeltasForRun(prev, runId));
          }
          if (ev.chat_id && ev.chat_id === activeId) {
            void syncChatTimeline(ev.chat_id);
          }
          break;
        }

        case "model.completed": {
          const runId = ev.run_id;
          // One notice per window, even for a long run with many tool steps.
          if (!planFastNotified.current && ev.chat_id && ev.chat_id === activeId) {
            const usage = ev.data?.usage as { subwake_plan_tier?: { requested?: string; actual?: string } } | undefined;
            const tier = usage?.subwake_plan_tier;
            if (tier?.requested === "priority" && (tier.actual === "default" || tier.actual === "standard")) {
              planFastNotified.current = true;
              pushToast(t("models.planFastStandard"), "info");
            }
          }
          const isSilent = ev.data?.silent === true;
          const messageSeq =
            typeof ev.data?.message_seq === "number" ? ev.data.message_seq : null;
          const step = typeof ev.data?.step === "number" ? ev.data.step : null;
          if (runId) {
            setModelRetryingByRun((prev) => {
              if (!prev[runId]) return prev;
              const next = { ...prev };
              delete next[runId];
              return next;
            });
            const { next, settled } = settleStreamingDeltaForRun(streamingDeltasRef.current, {
              runId,
              step,
              messageSeq,
              isSilent,
              nowMs: Date.now(),
            });
            if (settled) {
              recordSettledStreamKey(settled.chatId, settled.messageSeq, settled.stableKey);
            }
            if (next !== streamingDeltasRef.current) {
              streamingDeltasRef.current = next;
              setStreamingDeltasByRun(next);
            }
          }
          if (ev.chat_id && ev.chat_id === activeId) {
            void syncChatTimeline(ev.chat_id);
          }
          refreshChatRow(ev.chat_id);
          break;
        }

        case "message.appended": {
          if (ev.chat_id && ev.chat_id === activeId) {
            void syncChatTimeline(ev.chat_id);
          }
          refreshChatRow(ev.chat_id);
          break;
        }

        case "input.accepted":
        case "input.applied": {
          if (ev.chat_id && ev.chat_id === activeId) {
            void syncChatTimeline(ev.chat_id);
          }
          break;
        }

        case "run.up_next":
        case "run.resting":
        case "run.woke":
        case "run.queued":
        case "run.steered":
        case "run.state":
        case "run.model_selected":
        case "run.recovered":
        case "run.recovery_resolved":
        case "tool.started":
        case "tool.completed": {
          if (
            ev.kind === "run.model_selected" && ev.chat_id === activeId &&
            typeof ev.data?.fallback_from === "string" && typeof ev.data?.effort === "string"
          ) {
            pushToast(t("v1.reasoningFallback", { from: ev.data.fallback_from, to: ev.data.effort }), "info");
          }
          if (
            (ev.kind === "tool.started" || ev.kind === "tool.completed") &&
            ev.run_id
          ) {
            setModelStartedByRun((prev) => ({
              ...prev,
              [ev.run_id!]: ev.created_at || Date.now(),
            }));
          }
          if (ev.kind === "run.state" && ev.run_id) {
            const eventState = typeof ev.data?.state === "string" ? (ev.data.state as V1RunState) : null;
            if (eventState) {
              const targetRunId = ev.run_id;
              // Optimistically patch run state immediately on the SSE frame (preserving updated_at
              // so the authoritative getRun() response always overwrites cleanly) to avoid a
              // 50-150ms stale "running" window that flashes WaitingBubble right as a reply ends.
              setV1Runs((prev) => {
                let changed = false;
                const next = prev.map((r) => {
                  if (r.id === targetRunId && r.state !== eventState) {
                    changed = true;
                    return { ...r, state: eventState, error: isV1RunActive(eventState) ? null : r.error };
                  }
                  return r;
                });
                return changed ? next : prev;
              });
            }
            if (ev.data.state !== "running") {
              const stoppedId = ev.run_id;
              setModelStartedByRun((prev) => {
                if (prev[stoppedId] == null) return prev;
                const next = { ...prev };
                delete next[stoppedId];
                return next;
              });
              setModelRetryingByRun((prev) => {
                if (!prev[stoppedId]) return prev;
                const next = { ...prev };
                delete next[stoppedId];
                return next;
              });
            }
          }
          if (ev.run_id) {
            const runId = ev.run_id;
            refreshQueue.add("run:" + runId, () => v1Api
              .getRun(runId)
              .then((run) => {
                setV1Runs((prev) => mergeV1RunUpdates(prev, [run]));
                if (run.state === "failed" || run.state === "cancelled") {
                  updateStreamingDeltas((prev) => clearAllStreamingDeltasForRun(prev, run.id));
                } else if (run.state !== "running") {
                  updateStreamingDeltas((prev) => clearUnsettledStreamingDeltasForRun(prev, run.id));
                  if (run.state === "succeeded" && run.chat_id === activeChatIdRef.current) {
                    void syncChatTimeline(run.chat_id);
                  }
                }
                if (!isV1RunActive(run.state)) {
                  // A bound recurring run has its own durable delivery, including failures.
                  if ((!document.hasFocus() || document.hidden) && ev.data.local_delivery !== true && !usesLocalDelivery(run.wakeup_cause)) {
                    const coordDisplay = coordinatorNameRef.current;
                    if (run.state === "failed" && run.error && ev.kind === "run.state" && ev.data.state === "failed") {
                      void desktopBridge
                        .sendNotification({
                          title: coordDisplay
                            ? t("notifications.errorTitleNamed", { name: coordDisplay })
                            : t("notifications.errorTitle"),
                          body: t("notifications.errorBody", {
                            title: run.chat_id === topChatId ? coordDisplay || "Subwake"
                              : notificationChats.current.find(chat => chat.id === run.chat_id)?.title || t("chat.defaultTitle"),
                          }),
                          terminalRunId: run.id,
                          sessionId: run.chat_id,
                          page: "subwake",
                          urgent: true,
                        })
                        .catch(() => {});
                    } else if (
                      run.state === "succeeded" &&
                      !run.silent &&
                      ev.kind === "run.state" &&
                      ev.data.state === "succeeded"
                    ) {
                      void v1Api.getChat(run.chat_id).then((chat) => {
                        if (chat.kind === "agent" || chat.is_responsibility) return;
                        const notifyTitle =
                          chat.kind === "top" && coordDisplay
                            ? t("notifications.completedTitleNamed", { name: coordDisplay })
                            : t("notifications.completedTitle");
                        return desktopBridge.sendNotification({
                          title: notifyTitle,
                          body: t("notifications.completedBody", {
                            title:
                              chat.kind === "top" && coordDisplay
                                ? coordDisplay
                                : chat.title,
                          }),
                          terminalRunId: run.id,
                          sessionId: run.chat_id,
                          page: "subwake",
                        });
                      })
                        .catch(() => {});
                    }
                  }
                }
              })
              .catch(() => {}));
          }
          if (
            ev.chat_id &&
            ev.chat_id === activeId &&
            (ev.kind === "tool.completed" || ev.kind === "run.steered" || ev.kind === "run.queued")
          ) {
            void syncChatTimeline(ev.chat_id);
          }
          refreshChatRow(ev.chat_id);
          break;
        }

        case "permissions.changed": {
          const { permissions, revision, full_access, supervisor_model_id } = ev.data;
          if (permissions && typeof revision === "number") {
            applyGlobalPermissions({ permissions: permissions as V1Permissions, revision,
              supervisor_model_id: typeof supervisor_model_id === "string" || supervisor_model_id === null
                ? supervisor_model_id : undefined,
              full_access: typeof full_access === "boolean" ? full_access : undefined });
          }
          break;
        }

        case "approval.requested":
        case "approval.resolved": {
          refreshApprovals();
          if (ev.kind === "approval.requested" && ev.data.local_delivery !== true && (!document.hasFocus() || document.hidden)) {
            const coordDisplay = coordinatorNameRef.current;
            void desktopBridge
              .sendNotification({
                title: coordDisplay
                  ? t("notifications.approvalTitleNamed", { name: coordDisplay })
                  : t("notifications.approvalTitle"),
                body: t("notifications.approvalBody", {
                  title: ev.chat_id === topChatId ? coordDisplay || "Subwake"
                    : notificationChats.current.find(chat => chat.id === ev.chat_id)?.title || t("chat.defaultTitle"),
                }),
                sessionId: ev.chat_id || undefined,
                page: "subwake",
                urgent: true,
              })
              .catch(() => {});
          }
          break;
        }

        case "project_goal.changed": {
          setGoalRevision(n => n + 1);
          const id = ev.data?.goal_id;
          const state = ev.data?.state;
          if (typeof id !== "string" || !ev.data?.notify) break;
          const zh = locale === "zh-CN";
          const prefix = state === "done" ? (zh ? "跟进已完成" : "Goal completed")
            : state === "needs_review" ? (zh ? "等待验收" : "Ready for review")
            : (zh ? "跟进需要处理" : "Goal needs attention");
          pushToast(prefix + " · " + String(ev.data.title ?? ""), state === "done" ? "done" : "info", {
            id: "goal-" + id,
            actionLabel: zh ? "查看详情" : "Details",
            onAction: () => openGoals("", id),
          });
          break;
        }
        case "project.removed": {
          if (typeof ev.data?.project_id === "string") forgetProject(ev.data.project_id);
          break;
        }
        case "project.saved": {
          if (ev.data?.restored) {
            projectRevision.current++;
            void refreshV1Snapshot({ startStream: false });
          } else {
            void reloadProjects().catch(() => {});
          }
          break;
        }

        case "chat.created":
        case "chat.updated": {
          // A list row includes authoritative unread/run state after a read receipt.
          // Only project.saved carries the manager assignment.
          refreshChatRow(ev.chat_id);
          break;
        }

        case "chat.messages_deleted":
        case "chat.messages_restored":
        case "chat.rewound": {
          if (ev.chat_id && ev.data?.mode !== "files") {
            handleHistoryChange(ev.chat_id, typeof ev.data?.history_revision === "number" ? ev.data.history_revision : undefined, ev.data?.activity);
          }
          break;
        }

        case "chat.imported": {
          void v1Api
            .listChats({ mode: "quick", limit: 200 })
            .then((r) => mergeV1ChatRows(r.chats || []))
            .catch(() => {});
          if (ev.chat_id && ev.chat_id === activeId) {
            void loadChatDetails(ev.chat_id);
          }
          break;
        }

        case "delegation.delivered": {
          if (ev.chat_id && ev.chat_id === activeId && !ev.data.wake_run_id) void loadChatDetails(ev.chat_id);
          break;
        }

        case "task.dispatched":
        case "task.state":
        case "task.stalled":
        case "task.review_cap_reached":
        case "task.continued":
        case "task.completed": {
          if (ev.kind === "task.review_cap_reached") {
            const title = typeof ev.data?.title === "string" ? ev.data.title : ev.task_id || "";
            const max = typeof ev.data?.max_rounds === "number" ? ev.data.max_rounds : 2;
            pushToast(t("orchestration.reviewCapReachedToast", { max, title }), "info");
          }
          refreshTasks();
          if (ev.chat_id && ev.chat_id === activeId) {
            void syncChatTimeline(ev.chat_id);
          }
          break;
        }

        case "file.available": {
          const fid = typeof ev.data?.file_id === "string" ? ev.data.file_id : null;
          if (fid) {
            void v1Api
              .getFileMeta(fid)
              .then((file) => setFilesById((prev) => ({ ...prev, [file.id]: file })))
              .catch(() => {});
          } else if (ev.chat_id && ev.chat_id === activeId) {
            void v1Api
              .listChatFiles(ev.chat_id, { limit: 200 })
              .then((r) => {
                setFilesById((prev) => {
                  const next = { ...prev };
                  for (const f of r.files || []) next[f.id] = f;
                  return next;
                });
              })
              .catch(() => {});
          }
          break;
        }

        case "summary.updated": {
          setSummaryRefreshNonce((n) => n + 1);
          break;
        }

        case "model.default_changed": {
          const id = ev.data?.model_id;
          if (ev.seq >= defaultModelSeqRef.current && (typeof id === "string" || id === null)) {
            defaultModelSeqRef.current = ev.seq;
            setV1DefaultModelId(id);
          }
          break;
        }

        case "model.preferences_changed": {
          const slots = ev.data?.preferences;
          if (
            Array.isArray(slots) &&
            slots.length === 5 &&
            slots.every((id) => id === null || typeof id === "string")
          ) {
            modelPreferenceSeqRef.current = ev.seq;
            setV1ModelPreferences(slots);
          }
          break;
        }

        case "intensity.settings_changed": {
          const data = ev.data as Partial<V1GlobalIntensitySettings> | undefined;
          if (data && typeof data.revision === "number") {
            applyIntensitySettings({
              default_model_intensity: normalizeModelIntensity(data.default_model_intensity),
              default_task_precision: normalizeTaskPrecision(data.default_task_precision),
              model_prompt_overrides:
                data.model_prompt_overrides && typeof data.model_prompt_overrides === "object"
                  ? (data.model_prompt_overrides as Record<string, string>)
                  : {},
              precision_prompt_overrides:
                data.precision_prompt_overrides &&
                typeof data.precision_prompt_overrides === "object"
                  ? (data.precision_prompt_overrides as Record<string, string>)
                  : {},
              revision: data.revision,
            });
          } else {
            void v1Api
              .getIntensitySettings()
              .then((res) => applyIntensitySettings(res.settings))
              .catch(() => {});
          }
          break;
        }

        case "orchestration.settings_changed": {
          const data = ev.data as Partial<V1OrchestrationSettings> | undefined;
          if (data && typeof data.revision === "number") {
            applyOrchestrationSettings(normalizeOrchestrationSettings(data));
          } else {
            void v1Api
              .getOrchestrationSettings()
              .then((res) => applyOrchestrationSettings(normalizeOrchestrationSettings(res)))
              .catch(() => {});
          }
          break;
        }

        case "prompt_injection.changed": {
          const data = ev.data as Partial<V1PromptInjectionSettings> | undefined;
          if (data && typeof data.revision === "number") {
            applyPromptInjectionSettings(normalizePromptInjectionSettings(data));
          } else {
            void v1Api
              .getPromptInjection()
              .then((res) => applyPromptInjectionSettings(normalizePromptInjectionSettings(res.settings)))
              .catch(() => {});
          }
          break;
        }

        case "coordinator.profile_changed": {
          const data = ev.data as Partial<V1CoordinatorProfile> | undefined;
          if (
            data &&
            typeof data.name === "string" &&
            typeof data.revision === "number"
          ) {
            applyCoordinatorProfile({
              name: data.name,
              configured_at: typeof data.configured_at === "number" ? data.configured_at : 0,
              revision: data.revision,
            });
          } else {
            void v1Api
              .getCoordinatorProfile()
              .then((profile) => applyCoordinatorProfile(profile))
              .catch(() => {});
          }
          break;
        }

        case "cli.status": {
          const data = ev.data as Record<string, unknown> | undefined;
          const taskId = typeof data?.task_id === "string" ? data.task_id : null;
          if (taskId) {
            const snap: V1CliStatusSnapshot = {
              task_id: taskId,
              worker_id: typeof data?.worker_id === "string" ? data.worker_id : "",
              worker_name: typeof data?.worker_name === "string" ? data.worker_name : "CLI",
              worker_kind: typeof data?.worker_kind === "string" ? data.worker_kind : "custom",
              protocol: typeof data?.protocol === "string" ? data.protocol : "cli",
              run_id: typeof data?.run_id === "string" ? data.run_id : ev.run_id ?? null,
              chat_id: typeof data?.chat_id === "string" ? data.chat_id : ev.chat_id ?? null,
              project_id: typeof data?.project_id === "string" ? data.project_id : null,
              external_session_id:
                typeof data?.external_session_id === "string" ? data.external_session_id : null,
              started_at:
                typeof data?.started_at === "number" ? data.started_at : ev.created_at || Date.now(),
              last_activity_at:
                typeof data?.last_activity_at === "number"
                  ? data.last_activity_at
                  : ev.created_at || Date.now(),
              idle_timeout_secs:
                typeof data?.idle_timeout_secs === "number" ? data.idle_timeout_secs : 600,
              max_timeout_secs:
                typeof data?.max_timeout_secs === "number" ? data.max_timeout_secs : 3600,
              activity: typeof data?.activity === "string" ? data.activity : "",
              step_count: typeof data?.step_count === "number" ? data.step_count : 0,
              output_chars: typeof data?.output_chars === "number" ? data.output_chars : 0,
              recent_steps: Array.isArray(data?.recent_steps)
                ? data.recent_steps.filter((s): s is string => typeof s === "string")
                : [],
              state: typeof data?.state === "string" ? data.state : "running",
              elapsed_secs: typeof data?.elapsed_secs === "number" ? data.elapsed_secs : undefined,
              idle_secs: typeof data?.idle_secs === "number" ? data.idle_secs : undefined,
              error: typeof data?.error === "string" ? data.error : null,
            };
            setLiveCliTurns((prev) => ({ ...prev, [taskId]: snap }));
          }
          break;
        }

        case "acp_workers.changed": {
          setDesktopRevision((n) => n + 1);
          setRolesRefreshNonce((n) => n + 1);
          void refreshCliWorkersState();
          break;
        }

        case "summary.settings": {
          void refreshGuard.load("summary", v1Api.getSummarySettings, setV1SummarySettings);
          break;
        }

        case "auth.chatgpt_changed": {
          void refreshGuard.load("auth", v1Api.getChatgptAuth, setV1ChatgptAuth);
          void refreshModelCatalog().catch(() => {});
          break;
        }

        case "model.saved":
        case "model.probed":
        case "model.removed":
        case "model.service_changed": {
          void refreshModelCatalog().catch(() => {});
          break;
        }

        case "model.capabilities_changed": {
          const modelId = typeof ev.data?.id === "string" ? ev.data.id : null;
          if (modelId) {
            void v1Api
              .getModelCapabilities(modelId)
              .then((c) => setV1CapabilitiesByModel((prev) => ({ ...prev, [modelId]: c })))
              .catch(() => {});
          }
          break;
        }

        case "qq_bridge.changed": {
          setQqBridgeRefreshNonce((n) => n + 1);
          break;
        }

        case "extensions.changed": {
          void refreshGuard.load("extensions", v1Api.getExtensions, setV1Extensions);
          setExtensionsRefreshNonce((n) => n + 1);
          break;
        }

        case "extensions.authenticated":
        case "extensions.disconnected": {
          const serverId = typeof ev.data?.id === "string" ? ev.data.id : "";
          setV1OAuthEvent({
            serverId,
            status: ev.kind === "extensions.authenticated" ? "connected" : "disconnected",
            nonce: Date.now(),
          });
          setExtensionsRefreshNonce((n) => n + 1);
          break;
        }

        case "roles.changed": {
          void refreshGuard.load("roles", v1Api.listRoles, (r) => setV1Roles(r.roles || []));
          setRolesRefreshNonce((n) => n + 1);
          break;
        }

        case "legacy.imported": {
          const kind = typeof ev.data?.kind === "string" ? ev.data.kind : "";
          if (kind === "projects" || !kind) {
            void reloadProjects().catch(() => {});
          }
          if (kind === "models" || !kind) {
            void refreshModelCatalog().catch(() => {});
          }
          break;
        }

        default:
          // Allow unknown future event kinds cleanly
          break;
      }
    });

    return () => {
      offStatus();
      offEvent();
    };
  }, [applyCoordinatorProfile, applyGlobalPermissions, applyIntensitySettings, applyOrchestrationSettings, applyPromptInjectionSettings, bridgeAvailable, forgetProject, reloadProjects, handleHistoryChange, loadChatDetails, mergeV1ChatRows, pushToast, recordSettledStreamKey, refreshApprovals, refreshChatRow, refreshGuard, refreshQueue, readReceipts, refreshModelCatalog, refreshV1Snapshot, refreshTasks, syncChatTimeline, t, topChatId, updateStreamingDeltas]);

  /* ============================================================================
   * Derived View Models (Projects, Sessions, Connections, Active CoordState)
   * ========================================================================== */

  const chatsById = useMemo(() => new Map(v1Chats.map((c) => [c.id, c])), [v1Chats]);
  // Keep the originating conversation when expanding the dock or visiting another workspace page.
  const browserChatPage = useRef<"subwake" | "quick">("subwake");
  if (activePage === "subwake" || activePage === "quick") browserChatPage.current = activePage;
  const browserQuick = browserChatPage.current === "quick";
  const browserDraft = browserQuick ? isNewQuickDraft : isNewDraft;
  const browserTarget = browserQuick ? quickNewTarget : newTarget;
  const browserChatId = browserQuick ? selectedQuickChatId : selectedSessionId || topChatId;
  let browserProjectId: string | null | undefined = null;
  if (!browserDraft && browserChatId) {
    browserProjectId = chatsById.get(browserChatId)?.project_id;
  } else if (browserDraft && browserTarget?.kind === "project") {
    browserProjectId = browserTarget.projectId ??
      v1Projects.find(p => normalizePath(p.root) === normalizePath(browserTarget.cwd))?.id ?? null;
  }
  browserProjectRef.current = browserProjectId;
  const tasksById = useMemo(() => new Map(v1Tasks.map((t) => [t.id, t])), [v1Tasks]);
  const runsById = useMemo(() => new Map(v1Runs.map((run) => [run.id, run])), [v1Runs]);

  const runsByChatId = useMemo(() => {
    const map = new Map<string, V1Run[]>();
    for (const r of v1Runs) {
      const list = map.get(r.chat_id) || [];
      list.push(r);
      map.set(r.chat_id, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => b.seq - a.seq);
    }
    return map;
  }, [v1Runs]);

  const projects = useMemo<LocalProject[]>(
    () => v1Projects.map(mapV1ProjectToLocal),
    [v1Projects]
  );

  const allSessions = useMemo<SessionSummary[]>(
    () =>
      v1Chats.map((c) =>
        mapV1ChatToSessionSummary(c.kind === "top" && !coordinatorName ? { ...c, title: "Subwake" } : c,
          projectsById, runsByChatId, v1Tasks, v1IntensitySettings, {
          defaultModelId: defaultFor(c.settings, c.kind === "top").id || v1Models[0]?.id,
          switchingModel: pendingSettings[c.id]?.switchingModel,
        })
      ),
    [v1Chats, projectsById, runsByChatId, v1Tasks, v1IntensitySettings, v1Models, pendingSettings, defaultFor, coordinatorName]
  );

  const drafts = useMemo(() => draftLocations(draftKeys, projects, allSessions), [draftKeys, projects, allSessions]);

  // Look up uncached owners once per visit. Never send draft text to the
  // backend. The normal list route preserves unread counts and project scope.
  const lookedUpDrafts = useRef(new Set<string>());
  const missingOwners = commandOpen && draftsOnly && backendReady
    ? [...draftKeys].filter(key => /^[0-9a-f]{32}$/i.test(key) && !chatsById.has(key)).join(",")
    : "";
  useEffect(() => {
    if (!commandOpen || !draftsOnly) lookedUpDrafts.current.clear();
    if (!missingOwners) return;
    const missing = missingOwners.split(",").filter(key => !lookedUpDrafts.current.has(key));
    let active = true;
    const resolve = async () => {
      const fetched: V1ChatListRow[] = [];
      while (active && missing.length) {
        await Promise.all(missing.splice(0, 3).map(async key => {
          const rows = await v1Api.listChats({ chat_id: key, limit: 1 }).catch(() => null);
          if (rows?.chats[0]?.id === key) fetched.push(rows.chats[0]);
        }));
      }
      if (!active) return;
      for (const key of missingOwners.split(",")) lookedUpDrafts.current.add(key);
      if (fetched.length) mergeV1ChatRows(fetched);
    };
    void resolve();
    return () => { active = false; };
  }, [commandOpen, draftsOnly, missingOwners, mergeV1ChatRows]);

  // Workspace chats (mode="workspace" or omitted on 0.2.x backends)
  const sessions = useMemo<SessionSummary[]>(
    () =>
      allSessions.filter((s) =>
        ((s.mode || "workspace") !== "quick" || Boolean(s.acp_worker_id)) && !s.archived &&
        chatsById.get(s.id)?.kind !== "agent" &&
        !chatsById.get(s.id)?.is_responsibility &&
        !s.is_responsibility &&
        (!singleProjectManager ||
          !s.project_id ||
          projectsById.get(s.project_id)?.manager_chat_id === s.id ||
          Boolean(s.acp_worker_id))
      ),
    [allSessions, chatsById, projectsById, singleProjectManager]
  );

  // Quick chats (mode="quick", excluding spawned sub-agent and background responsibility chats)
  const quickSessions = useMemo<SessionSummary[]>(
    () =>
      allSessions.filter(
        (s) => (s.mode === "quick" || Boolean(s.acp_worker_id)) && s.chat_kind !== "agent" && !s.is_responsibility
      ),
    [allSessions]
  );

  // Full-text hits augment the local + connected index. Searching a title
  // must also find workspace CLI sessions that the quick endpoint omits.
  const quickSearchMatches = useMemo(() => {
    if (!quickSearchQuery.trim() || quickMatches.key !== quickQueryKey) return undefined;
    return new Set(quickMatches.rows.filter(row => !row.project_id || projectsById.has(row.project_id)).map(row => row.id));
  }, [quickSearchQuery, quickMatches, quickQueryKey, projectsById]);

  const projectRoot = activeChat?.project_id ? projectsById.get(activeChat.project_id)?.root || "" : "";
  const workerWorkspace = useAgentWorkspace(activeChat, projectRoot, activePage === "subwake" || isQuickView);
  const activeSession = useMemo(() => {
    if (!activeChat) return null;
    if (isQuickView && isNewQuickDraft) return null;
    if (!isQuickView && isNewDraft) return null;
    const session = allSessions.find((s) => s.id === activeChat.id) || null;
    return session && workerWorkspace !== null ? { ...session, cwd: workerWorkspace.path } : session;
  }, [isQuickView, isNewQuickDraft, isNewDraft, activeChat, allSessions, workerWorkspace?.path]);

  const inspectorWorkDrafts = useMemo(() => createWorkDrafts(), [activeSession?.id]);
  const coordinatorSelected = !isQuickView && activeSession?.id === topChatId;
  const globalChatActive = activePage === "subwake" && coordinatorSelected;
  const isCoordinatorChat = (responsibilitiesSupported || remindersSupported) && globalChatActive;
  const managerMemory = (longTermMemorySupported || credentialsSupported) && activePage === "subwake" && !globalChatActive &&
    activeSession && activeChat && activeChat.mode !== "quick" && activeChat.kind !== "agent"
    ? activeChat : null;
  const openWorkPanel =
    activePage === "subwake" &&
    (isCoordinatorChat || Boolean(managerMemory) || responsibilitiesSupported || longTermMemorySupported || credentialsSupported)
      ? workPanel
      : null;
  const workOverview = useResponsibilities(responsibilitiesSupported && backendReady);
  const runningResponsibilitiesCount = useMemo(
    () =>
      workOverview.items.filter((item) => {
        const st = item.runs[0]?.run_state;
        return st === "queued" || st === "running" || st === "waiting_approval" || st === "waiting_answer";
      }).length,
    [workOverview.items]
  );
  const activeAsideMode = coordinatorSelected ? coordinatorAsideMode : asideMode;
  const workspaceHost = ui3dMode && !roomFocus ? null
    : isQuickView ? quickToolsHost : activePage === "subwake" ? chatToolsHost : null;
  const chatOptionsHost = splitChat && workspaceHost ? splitOptionsHost : null;
  const workspaceOpen = Boolean(workspaceHost) && (isQuickView ? quickAsideMode : activeAsideMode) !== "collapsed";
  const reminderOverview = useReminders(
    backendReady && remindersSupported,
    (activePage === "automations" && automationsWorkTab === "work") ||
    (openWorkPanel?.tab === "work" && activeAsideMode !== "collapsed"),
    workCommitments, recurringSupported, deliveryRevision
  );

  useEffect(() => {
    setWorkPanel(null);
    if (!globalChatActive) setCoordinatorAsideMode("collapsed");
  }, [globalChatActive, activeSession?.id]);

  const changeActiveAside = useCallback((mode: AsideMode) => {
    if (mode === "collapsed") {
      setWorkPanel(null);
    }
    if (coordinatorSelected) {
      setCoordinatorAsideMode(mode);
    } else {
      handleChangeAsideMode(mode);
    }
  }, [coordinatorSelected, handleChangeAsideMode]);

  const toggleInspector = useCallback(() => {
    if (isQuickView) {
      handleChangeQuickAsideMode(quickAsideMode === "collapsed" ? "normal" : "collapsed");
      return;
    }
    if (activePage !== "subwake") setActivePage("subwake");
    changeActiveAside(activePage !== "subwake" || activeAsideMode === "collapsed" ? "normal" : "collapsed");
  }, [activePage, activeAsideMode, changeActiveAside, handleChangeQuickAsideMode, isQuickView, quickAsideMode, setActivePage]);
  toggleInspectorRef.current = toggleInspector;

  function showWorkPanel(tab: WorkPanelTab, proposal?: WorkProposal) {
    if (!proposal && openWorkPanel?.tab === tab && activeAsideMode !== "collapsed") {
      setWorkPanel(null);
      return;
    }
    workPanelOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setWorkPanel({ tab, proposal });
    if (activeAsideMode === "collapsed") {
      changeActiveAside("normal");
    }
  }

  function closeWorkPanel() {
    setWorkPanel(null);
    workPanelOpener.current?.focus();
  }

  function planWorkInChat() {
    setWorkPanel(null);
    setQuotedReminder(null);
    setSubwakePrefill({ text: t("workChat.beginPrompt"), nonce: Date.now() });
  }

  const activeChatRun = useMemo<V1Run | null>(() => {
    if (!activeChat) return null;
    return selectV1ChatRun(runsByChatId.get(activeChat.id) || []);
  }, [activeChat, runsByChatId]);


  const connections = useMemo(
    () =>
      mapV1ModelsToConnections(
        v1Models,
        v1SummarySettings,
        v1CapabilitiesByModel,
        v1ChatgptAuth,
        v1ModelPreferences
      ),
    [v1Models, v1SummarySettings, v1CapabilitiesByModel, v1ChatgptAuth, v1ModelPreferences]
  );

  const nativeModelsList = useMemo(
    () => mapV1ModelsToNativeList(v1Models, v1CapabilitiesByModel),
    [v1Models, v1CapabilitiesByModel]
  );

  const filesMap = useMemo(() => new Map(Object.entries(filesById)), [filesById]);
  const activeRole = delegationRole(activeChat, activeChat?.project_id
    ? projectsById.get(activeChat.project_id)?.manager_chat_id
    : null);
  const supervisor = delegationSupported && (activeRole === "coordinator" || activeRole === "manager");

  const coordState = useMemo<CoordinatorState | null>(() => {
    if (!backendReady) return null;
    const cid = activeChat?.id || null;
    const activeDeltas = selectActiveStreamingDeltas(streamingDeltasByRun, activeChatRun, cid);
    const settledKeys = cid ? settledStreamKeysByChatRef.current.get(cid) ?? null : null;
    const history = cid ? timelinesByChat[cid]?.messages || [] : [];

    const messages = cid
      ? buildV1ConversationMessages({
          chatId: cid,
          messages: history,
          inputs: timelinesByChat[cid]?.inputs || [],
          optimisticMessages: optimisticMessagesByChat[cid],
          filesById: filesMap,
          streamingDeltas: activeDeltas,
          settledStreamKeysBySeq: settledKeys,
          activeRun: activeChatRun,
          supervisor,
        })
      : [];

    const scopedTasks = cid
      ? v1Tasks
          .filter((tk) => {
            const target = chatsById.get(tk.target_chat_id);
            const projectId = target?.project_id || tk.spec.project_id;
            const worker = target?.kind === "agent" || tk.spec.target_tier === "worker";
            if (tk.source_chat_id === topChatId && projectId && worker && singleProjectManager) {
              return cid !== topChatId && (
                tk.target_chat_id === cid || projectsById.get(projectId)?.manager_chat_id === cid
              );
            }
            return tk.source_chat_id === cid || tk.target_chat_id === cid;
          })
          .map((tk) => {
            const run = tk.active_run_id ? runsById.get(tk.active_run_id) : undefined;
            return mapV1TaskToAgentTask(run ? { ...tk, run_state: run.state } : tk, projectsById, chatsById);
          })
      : [];

    const scopedTaskById = new Map(scopedTasks.map((task) => [task.id, task]));
    const agentScopeParentId =
      isQuickView && activeChat?.kind === "agent" && activeChat.parent_id
        ? activeChat.parent_id
        : cid;
    const childChats = agentScopeParentId
      ? v1Chats.filter(
          (ch) => ch.parent_id === agentScopeParentId && ch.id !== agentScopeParentId
        )
      : [];
    const childChatIds = new Set(childChats.map((ch) => ch.id));
    const visibleChatIds = new Set([
      cid,
      ...scopedTasks.map((task) => task.target_chat_id),
      ...childChatIds,
    ]);
    const scopedRuns = cid
      ? v1Runs.filter((r) => {
          if (r.chat_id === cid) return true;
          if (childChatIds.has(r.chat_id)) return true;
          if (delegationSupported) return r.task_id != null && scopedTaskById.has(r.task_id);
          if (cid === topChatId) return true;
          const chat = chatsById.get(r.chat_id);
          return chat?.parent_id === cid;
        })
      : [];

    const agents = mapV1RunsToAgents(scopedRuns, chatsById, projectsById, tasksById);
    const agentChatIds = new Set(agents.map((a) => a.chat_id || a.thread_id));
    for (const ch of childChats) {
      if (agentChatIds.has(ch.id)) continue;
      const project = ch.project_id ? projectsById.get(ch.project_id) : undefined;
      agents.push({
        thread_id: ch.id,
        chat_id: ch.id,
        name: ch.title || ch.id,
        cwd: project?.root || "",
        model: ch.settings?.model_id || undefined,
        effort: ch.settings?.effort || undefined,
        reasoningEffort: ch.settings?.effort || undefined,
        parentThreadId: ch.parent_id ?? undefined,
        agentRole: ch.settings?.role_id ?? undefined,
        status: ch.run_state || "succeeded",
        activity: isV1RunActive(ch.run_state) ? ch.run_state : null,
        started_at: ch.created_at / 1000,
        updated_at: ch.updated_at / 1000,
      });
    }
    agents.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));

    const scopedApprovals = cid
      ? v1Approvals
          .flatMap((approval) => {
            if (approval.state !== "pending") return [];
            const request = mapV1ApprovalToPendingRequest(approval);
            if (approval.chat_id === cid) return [request];
            if (cid === topChatId && approval.task_id) {
              const task = tasksById.get(approval.task_id);
              return task?.target_chat_id === approval.chat_id
                ? [{ ...request, delegated_task_title: task.spec.title }]
                : [];
            }
            const task = supervisor && approval.task_id ? scopedTaskById.get(approval.task_id) : null;
            return task?.target_chat_id === approval.chat_id
              ? [{ ...request, delegated_task_title: task.title }]
              : [];
          })
      : [];

    const scopedEvents = cid
      ? recentEvents.filter((e) => !e.hidden_by_history && visibleChatIds.has(e.session_id))
      : [];

    return {
      runtime: "running",
      revision: lastSeqRef.current,
      stateToken: String(lastSeqRef.current),
      full: true,
      selected: cid,
      sessions,
      messages,
      tasks: scopedTasks,
      agents,
      requests: scopedApprovals,
      inbox: [],
      events: scopedEvents,
      models: nativeModelsList,
      activity:
        activeChatRun && isV1RunActive(activeChatRun.state)
          ? {
              id: activeChatRun.id,
              status: activeChatRun.state,
              activity: activeChatRun.state,
              tool_progress: toolProgress.filter((p) => p.runId === activeChatRun.id),
              context_stage: modelRetryingByRun[activeChatRun.id]?.stage,
              retrying: Boolean(modelRetryingByRun[activeChatRun.id] && !modelRetryingByRun[activeChatRun.id].stage),
              retries: modelRetryingByRun[activeChatRun.id]?.attempt,
              retry_max_attempts: modelRetryingByRun[activeChatRun.id]?.maxAttempts,
              retry_wait_ms: modelRetryingByRun[activeChatRun.id]?.waitMs,
              retry_error: modelRetryingByRun[activeChatRun.id]?.reason,
              started_at:
                (modelStartedByRun[activeChatRun.id] ??
                  (activeChatRun.steps > 0 ? activeChatRun.updated_at : null) ??
                  activeChatRun.started_at ??
                  activeChatRun.created_at) / 1000,
              updated_at: activeChatRun.updated_at / 1000,
            }
          : {},
      awaitingReplySince:
        canSteerV1Run(activeChatRun)
          ? (modelStartedByRun[activeChatRun.id] ??
              (activeChatRun.steps > 0 ? activeChatRun.updated_at : null) ??
              activeChatRun.started_at ??
              activeChatRun.created_at) / 1000
          : null,
    };
  }, [
    backendReady,
    activeChat,
    activeChatRun,
    isQuickView,
    delegationSupported,
    supervisor,
    singleProjectManager,
    modelStartedByRun,
    modelRetryingByRun,
    toolProgress,
    streamingDeltasByRun,
    timelinesByChat,
    optimisticMessagesByChat,
    filesMap,
    v1Chats,
    v1Tasks,
    v1Runs,
    runsById,
    v1Approvals,
    topChatId,
    projectsById,
    chatsById,
    tasksById,
    sessions,
    recentEvents,
    nativeModelsList,
  ]);

  const effectiveWorkspacePath = useMemo(() => {
    if (activeChat?.project_id) return workerWorkspace?.path ?? projectRoot;
    if (activeNewTarget?.kind === "project") return activeNewTarget.cwd;
    return "";
  }, [activeChat, projectRoot, activeNewTarget, workerWorkspace?.path]);

  const installedPluginsForComposer = useMemo(
    () =>
      (v1Extensions?.plugins || []).map((p) => ({
        id: p.id,
        name: p.name,
        displayName: p.name,
      })),
    [v1Extensions]
  );

  const readOwner = externalDraft ? undefined : activeChat?.id;
  const readThrough = activeChat?.read_seq ?? 0;
  const timeline = readOwner && timelinesByChat[readOwner]?.messages;
  const pendingRead = useMemo(() => {
    if (!readOwner || !timeline || drawerOpen || !backendReady) return;
    const through = timeline.reduce((max, message) => Math.max(max, message.seq ?? 0), 0);
    if (through > readThrough) return { chatId: readOwner, through, add: readReceipts.add };
  }, [readOwner, readThrough, timeline, drawerOpen, backendReady, readReceipts]);

  const selectRailPage = useCallback((page: AppPageId) => {
    if (page === "quick" && !quickSupported) return;
    if (page === "browser") browserDockDismissedRef.current = false;
    setActivePage(page);
  }, [quickSupported, setActivePage]);

  const modalOpen =
    planWelcomeOpen || harnessImportOpen || historyOpen || modelsOpen ||
    Boolean(summarySessionId || renameSession || branchSource || removingProject ||
      artifactPreview || svgDocument || goalPanel || usage);

  const appOverlayOpen = modalOpen || titlebarPopoverOpen;

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Tab") return loopDialogTab(e);
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || e.altKey || e.defaultPrevented || appOverlayOpen || e.isComposing || e.keyCode === 229) return;
      const key = e.key.toLowerCase();
      if (commandOpen && key !== "k") return;
      const modal = activeModal();
      if (modal && !(commandOpen && modal.matches(".cy-cmd-backdrop"))) return;
      const railPage = !e.shiftKey && !e.altKey ? navRailPageForKey(key) : undefined;
      if (key === "k") {
        e.preventDefault();
        if (e.shiftKey && !commandOpen) setDraftsOnly(true);
        setCommandOpen((prev) => !prev);
      } else if (key === ",") {
        e.preventDefault();
        if (!e.repeat) setActivePage(activePage === "settings" ? browserChatPage.current : "settings");
      } else if (railPage) {
        e.preventDefault();
        selectRailPage(railPage);
      } else if (key === "f" && e.shiftKey && (isQuickView || activePage === "subwake")) {
        e.preventDefault();
        if (e.repeat) return;
        const focusSearch = () => {
          const scope = isQuickView ? "quick" : "workspace";
          const input = document.querySelector<HTMLInputElement>('.cy-sidebar-search[data-scope="' + scope + '"] input');
          input?.focus({ preventScroll: true });
          input?.select();
        };
        if (visibleSidebar) focusSearch();
        else {
          handleToggleSidebar();
          requestAnimationFrame(focusSearch);
        }
      } else if (key === "f" && !e.shiftKey && !isQuickView && activePage !== "subwake") {
        const search = Array.from(document.querySelectorAll<HTMLInputElement>(".cy-page-stage input[data-page-search]"))
          .find(input => input.checkVisibility() && !input.closest("[inert]"));
        if (search) {
          e.preventDefault();
          search.focus();
          search.select();
        }
      } else if (key === "b") {
        e.preventDefault();
        handleToggleSidebar();
      } else if (key === "n" && !e.shiftKey) {
        const editor = document.activeElement;
        if (!editor?.matches("input,textarea,[contenteditable=true]") || editor.matches(".cy-composer-textarea, .cy-sidebar-search input")) {
          e.preventDefault();
          if (!e.repeat) {
            if (isQuickView) quickNewChatButton.current?.click();
            else openStandalone();
          }
        }
      } else if (key === "j" || (key === "e" && e.shiftKey)) {
        e.preventDefault();
        if (!e.repeat) toggleInspector();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    toggleInspector,
    handleToggleSidebar,
    openStandalone, isQuickView, activePage, visibleSidebar,
    selectRailPage,
    commandOpen,
    appOverlayOpen,
  ]);

  /* ============================================================================
   * User Actions (Rust v1 Native Operations)
   * ========================================================================== */

  const handleSelectSession = useCallback(
    (id: string) => {
      const version = ++navigationVersion.current;
      setOperationError("");
      setMessageJump(null);
      const cached = chatsById.get(id);
      if (cached) {
        if (cached.mode === "quick") {
          setIsNewQuickDraft(false);
          setSelectedQuickChatId(id);
          setActivePage("quick");
        } else {
          setIsNewDraft(false);
          setSelectedSessionId(id);
          setActivePage("subwake");
        }
        return;
      }
      // If chat is not in current cache (e.g. archived or deep link), fetch metadata to route by mode
      void v1Api
        .getChat(id)
        .then((chat) => {
          if (version !== navigationVersion.current) return;
          mergeV1ChatRows([{ ...chat, unread: 0, run_state: null }]);
          if (chat.mode === "quick") {
            setIsNewQuickDraft(false);
            setSelectedQuickChatId(chat.id);
            setActivePage("quick");
          } else {
            setIsNewDraft(false);
            setSelectedSessionId(chat.id);
            setActivePage("subwake");
          }
          void loadChatDetails(chat.id);
        })
        .catch((error: unknown) => {
          if (version !== navigationVersion.current) return;
          setMessageJump(null);
          pushToast(error instanceof Error ? error.message : String(error), "error");
        });
    },
    [chatsById, loadChatDetails, mergeV1ChatRows, pushToast, setActivePage]
  );

  selectSessionRef.current = handleSelectSession;

  const openBranch = useCallback((message: CoordinatorMessage) => {
    const source = chatsById.get(message.session_id);
    if (!source || !message.seq || !message.branchable) return;
    setBranchSource({
      id: source.id,
      revision: source.history_revision || 0,
      seq: message.seq,
      title: source.title,
      preview: message.text.trim().slice(0, 500) || message.attachments?.map(a => a.name).join(", ") || "",
      sharedFolder: Boolean(source.project_id),
    });
  }, [chatsById]);
  const canBranch = quickSupported && hasV1Feature(v1Capabilities, "quick_chat_branch") && activeChat &&
    !activeChat.is_responsibility && !activeChat.settings.acp_worker_id && activeChat.kind !== "agent";

  const handleOpenChatMessage = useCallback((chatId: string, seq?: number) => {
    handleSelectSession(chatId);
    if (seq == null) return;
    const nonce = ++messageJumpNonce.current;
    setMessageJump({ chatId, seq, nonce });
  }, [handleSelectSession]);

  const openSource = (chatId: string, seq?: number) => {
    setWorkPanel(null);
    handleOpenChatMessage(chatId, seq);
  };
  const reminders: ReminderControls | undefined = remindersSupported ? {
    overview: reminderOverview,
    workCommitments, recurringSupported, followupsReadonly,
    onInspect: openSource,
    onPreview: fileId => void handleOpenV1File(fileId, undefined, true),
    projectName: id => projectsById.get(id)?.title ?? id,
    responsibility: id => workOverview.items.find(entry => entry.id === id),
    onSubscriptionChange: workOverview.refresh,
    onCreateWork: () => {
      setWorkPanel(null);
      setQuotedReminder(null);
      handleSelectSession(topChatId);
      setSubwakePrefill({ text: translateUi(locale, "ui.PleaseFollowUpOn"), nonce: Date.now() });
    },
    onCreate: () => {
      setWorkPanel(null);
      setQuotedReminder(null);
      handleSelectSession(topChatId);
      setSubwakePrefill({ text: translateUi(locale, "ui.OnThisComputerRemindMeTo"), nonce: Date.now() });
    },
    onSource: seq => openSource(topChatId, seq),
    onReply: quote => {
      setWorkPanel(null);
      handleSelectSession(topChatId);
      setQuotedReminder(quote);
    },
  } : undefined;

  const handleStartNewChat = useCallback((target: NewChatTarget) => {
    setExternalDraft(null);
    setOperationError("");
    if (target.kind === "project") {
      const matchedProject =
        (target.projectId ? projectsById.get(target.projectId) : undefined) ||
        v1Projects.find((p) => normalizePath(p.root) === normalizePath(target.cwd));
      const manager = matchedProject?.manager_chat_id;
      if (manager && !chatsById.get(manager)?.archived) {
        handleSelectSession(manager);
        return;
      }
    }
    setIsNewDraft(true);
    setSelectedSessionId(null);
    setNewTarget(target);
    setDraftSettings(restoreDraftSettings(false, target));
  }, [chatsById, projectsById, v1Projects, handleSelectSession]);

  // Keep the handoff in the chosen chat, even if its metadata is still loading.
  const [goalDraft, setGoalDraft] = useState<{ chatId?: string; projectId?: string } | null>(null);
  const goalPrompt = translateUi(locale, "ui.PleaseAskTheProjectManagerToFollowUpOn");
  const beginGoalChat = (projectId: string) => {
    const p = projects.find(p => p.id === projectId);
    setGoalPanel(null);
    setQuotedReminder(null);
    setActivePage("subwake");
    if (p) {
      const manager = projectsById.get(p.id)?.manager_chat_id;
      setGoalDraft(manager && !chatsById.get(manager)?.archived ? {chatId: manager} : {projectId:p.id});
      handleStartNewChat({kind:"project",projectId:p.id,cwd:p.cwd,label:p.label});
    } else {
      setGoalDraft({chatId:topChatId});
      handleSelectSession(topChatId);
    }
  };
  useEffect(() => {
    if (!goalDraft || activePage !== "subwake") return;
    if (goalDraft.chatId ? activeChat?.id !== goalDraft.chatId
        : !isNewDraft || newTarget?.kind !== "project" || newTarget.projectId !== goalDraft.projectId) return;
    setSubwakePrefill({text:goalPrompt,nonce:Date.now()});
    setGoalDraft(null);
  },[goalDraft,activeChat?.id,activePage,isNewDraft,newTarget,goalPrompt]);
  const goalsByMessage = useMemo(() => {
    const map = new Map<number, typeof goalFeed.goals>();
    for (const goal of goalFeed.goals) {
      if (!goal.origin_message || goal.origin_chat !== activeChat?.id) continue;
      const group = map.get(goal.origin_message) ?? [];
      group.push(goal);
      map.set(goal.origin_message,group);
    }
    return map;
  }, [goalFeed.goals,activeChat?.id]);
  const renderGoalReceipt = (seq:number) => goalsByMessage.get(seq)?.map(goal =>
    <GoalReceipt key={goal.id} goal={goal} project={projectsById.get(goal.project_id)?.title ?? goal.title}
      onOpen={()=>openGoals(goal.project_id, goal.id)} />
  );
  const goalChatAction = goalsSupported && goalFeed.enabled && activeChat?.project_id &&
    activeChat.kind !== "agent" && !activeChat.archived && !activeChat.is_responsibility &&
    !activeChat.settings.acp_worker_id ? (
      <button type="button" className="cy-btn cy-btn-sm cy-goal-chat-action"
        aria-label={translateUi(locale, "ui.AssignInChat")}
        title={translateUi(locale, "ui.AskTheProjectManagerToFollowThisWork")}
        onClick={() => (isQuickView ? setQuickPrefill : setSubwakePrefill)({text:goalPrompt,nonce:Date.now()})}>
        <IconUsers size={16} /><span>{translateUi(locale, "ui.AssignInChat")}</span>
      </button>
    ) : null;

  const resumeDraft = (draft: DraftLocation) => {
    setDrawerOpen(false);
    if (draft.session) {
      handleSelectSession(draft.session.id);
    } else if (draft.target) {
      if (draft.quick) handleStartNewQuickChat(draft.target);
      else {
        setActivePage("subwake");
        setOperationError("");
        setIsNewDraft(true);
        setSelectedSessionId(null);
        setNewTarget(draft.target);
        setDraftSettings(restoreDraftSettings(false, draft.target));
      }
    }
    focusDraft(draft.key);
  };
  const draftButton = draftKeys.size > 0 && (
    <button type="button" className="cy-icon-btn cy-open-drafts"
      title={t("command.openDrafts") + " · Ctrl+Shift+K"} aria-label={t("command.openDrafts")}
      onClick={() => { setDraftsOnly(true); setCommandOpen(true); }}>
      <IconEdit size={16} />
      {drafts.length > 0 && <span className="cy-tabular">{drafts.length > 99 ? "99+" : drafts.length}</span>}
    </button>
  );

  const handleOpenHarnessImport = useCallback((initialTab: HarnessImportTab = "chats") => {
    setHarnessImportTab(initialTab);
    setHarnessImportOpen(true);
  }, []);

  const handleCreateProject = useCallback(async (
    mode: "workspace" | "quick" | "work" | "settings" = "workspace",
    restore?: LocalProject,
  ) => {
    if (!bridgeAvailable) return;
    try {
      let saved: V1Project;
      if (restore) {
        saved = await v1Api.restoreProject(restore.id, restore.cwd);
      } else {
        const picked = await desktopBridge.pickFolder();
        if (picked.canceled || !picked.path) return;
        const title = hasV1Feature(v1CapabilitiesRef.current, "project_folder_picker")
          ? undefined : picked.label || basename(picked.path);
        saved = await v1Api.createProject(title, picked.path);
      }
      projectRevision.current++;
      setV1Projects((prev) => {
        const exists = prev.some((p) => p.id === saved.id);
        return exists ? prev.map((p) => (p.id === saved.id ? saved : p)) : [...prev, saved];
      });
      const target: NewChatTarget = { kind: "project", projectId: saved.id, cwd: saved.root, label: saved.title };
      setRevealProject({ id: saved.id });
      if (restore || saved.manager_chat_id) {
        pushToast(t(restore ? "sidebar.projectRestored" : "sidebar.projectOpened", { name: saved.title }),
          "done", { id: `project:${saved.id}` });
      } else {
        dismissToast(`project:${saved.id}`);
      }
      if (mode === "settings") {
        void refreshV1Snapshot({ startStream: false });
        return saved;
      }
      if (mode === "work") return saved;
      if (mode === "quick") handleStartNewQuickChat(target);
      else {
        setActivePage("subwake");
        // The project map still reflects the pre-picker render on restore.
        const manager = saved.manager_chat_id;
        if (manager && !chatsById.get(manager)?.archived) handleSelectSession(manager);
        else handleStartNewChat(target);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushToast(restore ? t("sidebar.projectRestoreFailed", { name: restore.label }) : message, "error");
    }
  }, [bridgeAvailable, chatsById, dismissToast, handleSelectSession, handleStartNewChat, handleStartNewQuickChat, pushToast, refreshV1Snapshot, t]);

  const handleRemoveProject = async (project: LocalProject) => {
    if (!hasV1Feature(v1Capabilities, "project_removal")) {
      throw new Error(t("sidebar.projectRemoveUnsupported"));
    }
    await v1Api.removeProject(project.id, project.cwd);
    forgetProject(project.id);
    const id = `project:${project.id}`;
    pushToast(t("sidebar.projectRemoved", { name: project.label }), "done", {
      id,
      ...(hasV1Feature(v1Capabilities, "project_restore") ? {
        actionLabel: t("sidebar.projectRestore"),
        onAction: () => {
          dismissToast(id);
          void handleCreateProject(activePage === "settings" ? "settings" : "workspace", project);
        },
      } : {}),
    });
  };

  const handleRelocateProject = useCallback(async (project: LocalProject) => {
    if (!bridgeAvailable) return;
    try {
      const picked = await desktopBridge.pickFolder();
      if (picked.canceled || !picked.path || normalizePath(picked.path) === normalizePath(project.cwd)) return;
      if (!window.confirm(t("sidebar.projectRelocateConfirm", {
        name: project.label, from: project.cwd, to: picked.path,
      }))) return;
      const saved = await v1Api.relocateProject(project.id, project.cwd, picked.path);
      adoptProjectDraft({ kind: "project", projectId: project.id, cwd: project.cwd, label: project.label });
      setV1Projects((prev) => prev.map((p) => p.id === saved.id ? saved : p));
      const update = (target: NewChatTarget | null): NewChatTarget | null => {
        if (target?.kind !== "project") return target;
        if (target.projectId ? target.projectId !== saved.id : normalizePath(target.cwd) !== normalizePath(project.cwd)) return target;
        return { ...target, projectId: saved.id, cwd: saved.root, label: saved.title };
      };
      setNewTarget(update);
      setQuickNewTarget(update);
      pushToast(t("sidebar.projectRelocated", { name: saved.title }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushToast(message.includes("folder belongs to another project") ? t("sidebar.projectTaken")
        : message.includes("finish active project work") ? t("sidebar.projectBusy")
        : message.includes("project folder changed") ? t("sidebar.projectChanged") : message, "error");
    }
  }, [bridgeAvailable, pushToast, t]);

  const openingWorkspaces = useRef(new Set<string>());
  const handleOpenWorkspace = useCallback<OpenWorkspace>(async (cwd, action) => {
    if (!cwd) return;
    const id = "workspace:" + action + ":" + cwd;
    const copyPath = async () => {
      try {
        await navigator.clipboard.writeText(cwd);
        pushToast(t("chat.cardCopied"), "done", { id });
      } catch {
        pushToast(t("sidebar.copyPathFailed"), "error", { id });
      }
    };
    if (action === "copy") return copyPath();
    if (openingWorkspaces.current.has(id)) return;
    openingWorkspaces.current.add(id);
    try {
      const result = hasDesktopBridge() ? await desktopBridge.openInApp(cwd, action).catch(() => undefined) : undefined;
      if (result?.ok) {
        if (toastTimers.current.has(id)) dismissToast(id);
        return;
      }
      const project = result?.reason === "missing"
        ? projects.find(entry => normalizePath(entry.cwd) === normalizePath(cwd)) : undefined;
      const message = result?.reason === "missing" ? t("sidebar.folderUnavailable")
        : result?.reason === "denied" ? t("sidebar.folderDenied")
        : result?.reason === "not_installed" ? t("sidebar.editorNotFound")
        : action === "explorer" ? t("sidebar.folderOpenFailed")
        : action === "terminal" ? t("sidebar.terminalOpenFailed") : t("sidebar.editorOpenFailed");
      pushToast(message, "error", {
        id,
        actionLabel: project ? t("sidebar.projectRelocate") : t("chat.cardCopyPath"),
        onAction: project ? () => { dismissToast(id); void handleRelocateProject(project); } : copyPath,
      });
    } finally {
      openingWorkspaces.current.delete(id);
    }
  }, [dismissToast, handleRelocateProject, projects, pushToast, t]);

  createProjectRef.current = async () => { await handleCreateProject(); };

  const handleReviewGitChanges = useCallback((prompt: string) => {
    // The paths in the review prompt are relative to the initiating chat.
    const prefill = { text: prompt, nonce: Date.now() };
    if (isQuickView) setQuickPrefill(prefill);
    else {
      setWorkPanel(null);
      setSubwakePrefill(prefill);
    }
  }, [isQuickView]);

  const handleQuickPin = useCallback(
    async (chatId: string, pinned: boolean) => {
      setV1Chats((prev) =>
        prev.map((c) => (c.id === chatId ? { ...c, pinned } : c))
      );
      try {
        await v1Api.patchChat(chatId, { pinned });
      } catch (error) {
        setV1Chats((prev) =>
          prev.map((c) => (c.id === chatId ? { ...c, pinned: !pinned } : c))
        );
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [pushToast]
  );

  const handleQuickArchive = useCallback(
    async (chatId: string, archived: boolean) => {
      const version = navigationVersion.current;
      setV1Chats((prev) =>
        prev.map((c) => (c.id === chatId ? { ...c, archived } : c))
      );
      try {
        await v1Api.patchChat(chatId, { archived });
        if (archived && version === navigationVersion.current && quickArchiveTarget.current === chatId) {
          setIsNewQuickDraft(true);
          setSelectedQuickChatId(null);
        }
      } catch (error) {
        setV1Chats((prev) =>
          prev.map((c) => (c.id === chatId ? { ...c, archived: !archived } : c))
        );
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [pushToast]
  );

  const handleQuickRename = useCallback(
    async (chatId: string, title: string) => {
      const updated = await v1Api.patchChat(chatId, { title });
      setV1Chats((prev) =>
        prev.map((c) => (c.id === chatId ? { ...c, title: updated.title } : c))
      );
    },
    []
  );

  const handleOpenGlobal = useCallback(() => {
    setWorkPanel(null);
    setCoordinatorAsideMode("collapsed");
    handleSelectSession(topChatId);
  }, [handleSelectSession, topChatId]);

  const handleTogglePin = useCallback(
    async (session: SessionSummary) => {
      const nextPinned = !session.pinned;
      setV1Chats((prev) =>
        prev.map((c) => (c.id === session.id ? { ...c, pinned: nextPinned } : c))
      );
      try {
        await v1Api.patchChat(session.id, { pinned: nextPinned });
      } catch (error) {
        setV1Chats((prev) =>
          prev.map((c) => (c.id === session.id ? { ...c, pinned: Boolean(session.pinned) } : c))
        );
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [pushToast]
  );

  const handleCancelRun = useCallback(
    async (runId: string) => {
      try {
        const updated = await v1Api.cancelRun(runId);
        setV1Runs((prev) => mergeV1RunUpdates(prev, [updated]));
        pushToast(t("v1.cancellingRun"), "info");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [pushToast, t]
  );

  const handleSaveRename = useCallback(async (sessionId: string, title: string) => {
    setRenameSaving(true);
    setRenameError("");
    try {
      if (sessionId === topChatId) {
        const profile = await v1Api.updateCoordinatorProfile(title);
        applyCoordinatorProfile(profile);
      } else {
        const updated = await v1Api.patchChat(sessionId, { title });
        setV1Chats((prev) =>
          prev.map((c) => (c.id === sessionId ? { ...c, title: updated.title } : c))
        );
      }
      setRenameSession(null);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      setRenameSaving(false);
    }
  }, [applyCoordinatorProfile, topChatId]);

  const handleOpenSummary = useCallback((session: SessionSummary) => {
    setSummarySessionId(session.id);
  }, []);

  const handleReplyRequest = useCallback(
    async (body: Record<string, unknown>) => {
      setOperationError("");
      try {
        const reply = approvalReply(body);
        if (!reply) throw new Error(t("approval.invalidReply"));
        const run = await v1Api.resolveApproval(reply.id, reply.payload);
        setV1Approvals((prev) => prev.filter((a) => a.id !== reply.id));
        // A second prompt can be pending before the first POST returns. A
        // fresh read supersedes old results without losing that new prompt.
        refreshApprovals();
        setV1Runs((prev) => mergeV1RunUpdates(prev, [run]));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setOperationError(msg);
        pushToast(msg, "error");
        throw error;
      }
    },
    [pushToast, refreshApprovals, t]
  );

  const handleRecoveredRun = useCallback((run: V1Run) => {
    setV1Runs(prev => mergeV1RunUpdates(prev, [run]));
  }, []);

  const handleInterruptAgent = useCallback(
    async (_threadId: string, turnId: string) => {
      if (turnId) {
        await handleCancelRun(turnId);
      }
    },
    [handleCancelRun]
  );

  const handleOpenV1File = useCallback(
    async (fileId: string, fallbackName?: string, previewOnly = false) => {
      try {
        let meta = filesById[fileId];
        if (!meta) {
          meta = await v1Api.getFileMeta(fileId);
          setFilesById((prev) => ({ ...prev, [meta.id]: meta }));
        }
        const workspaceRoot = !previewOnly && meta.chat_id === activeSession?.id ? effectiveWorkspacePath : undefined;
        const kind = classifyFileKind(meta);
        if (kind === "svg" && !previewOnly) {
          setSvgDocument({
            file_id: meta.id,
            session_id: meta.chat_id,
            name: meta.name || fallbackName,
            workspace_path: meta.workspace_path,
          });
          return;
        }
        const content = await v1Api.readFileContent(meta.id, true);
        if (content.dataUrl || content.text !== undefined) {
          setArtifactPreview({
            file_id: meta.id,
            workspaceRoot,
            name: meta.name || fallbackName || meta.id,
            path: meta.workspace_path || undefined,
            mime: meta.media_type,
            size: meta.bytes,
            image_url: content.dataUrl,
            text: content.text,
            truncated: content.truncated,
          });
          return;
        }
        if (previewOnly) {
          pushToast(translateUi(locale, "ui.ThisFileCannotBePreviewedHereOpenItFromTheOriginalChat"), "error");
          return;
        }
        await v1Api.openFile(meta.id, false, workspaceRoot || null);
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [activeSession?.id, effectiveWorkspacePath, filesById, pushToast, locale]
  );

  const handleOpenArtifact = useCallback(
    async (sessionId: string, filePath: string) => {
      try {
        const registered = await v1Api.registerWorkspaceFile(sessionId, filePath);
        setFilesById((prev) => ({ ...prev, [registered.id]: registered }));
        await handleOpenV1File(registered.id, registered.name);
      } catch (error) {
        if (isSvgPath(filePath)) {
          setSvgDocument({ session_id: sessionId, path: filePath });
        } else {
          pushToast(error instanceof Error ? error.message : String(error), "error");
        }
      }
    },
    [handleOpenV1File, pushToast]
  );

  const handleFollowUpTask = useCallback(
    async (taskId: string, text: string, requestId: string) => {
      const run = await v1Api.followUpTask(taskId, {
        request_id: requestId,
        input: { text, files: [] },
      });
      setV1Runs((prev) => mergeV1RunUpdates(prev, [run]));
      pushToast(t("v1.taskFollowUpSend"), "done");
    },
    [pushToast, t]
  );

  const handleReviewTask = useCallback(
    async (taskId: string, expectedRunId: string, note: string) => {
      const updated = await v1Api.reviewTask(taskId, expectedRunId, note);
      taskRevision.current++;
      setTaskHistory(prev => ({ ...prev, tasks: prev.tasks.map(tk => tk.id === updated.id ? updated : tk) }));
      pushToast(t("v1.taskReviewComplete"), "done");
    },
    [pushToast, t]
  );

  const prepareV1SettingsForWire = useCallback(
    (settings: V1ChatSettings): V1ChatSettings => {
      const supportsExtended = hasV1Feature(
        v1CapabilitiesRef.current,
        "chatgpt_service_tier"
      );
      const supportsPromptIntensity = hasV1Feature(
        v1CapabilitiesRef.current,
        "prompt_driven_intensity"
      );
      const out: V1ChatSettings = { ...settings };
      if (!supportsExtended) {
        delete out.service_tier;
        delete out.task_intensity;
      }
      if (!supportsPromptIntensity) {
        delete out.model_intensity;
        delete out.task_precision;
      }
      return out;
    },
    []
  );

  const sendView = useMemo(() => ({}), [
    activePage, externalDraft, isNewDraft, isNewQuickDraft, selectedSessionId, selectedQuickChatId, newTarget, quickNewTarget,
  ]);
  const currentSendView = useRef(sendView);
  currentSendView.current = sendView;

  const handleStartCliChat = useCallback(
    async (opts: StartCliChatOptions) => {
      setOperationError("");
      const promptTrimmed = opts.prompt?.trim() || "";
      const suppliedTitle = opts.title?.trim();
      const encoder = new TextEncoder();
      if (encoder.encode(promptTrimmed).length > 128 * 1024) throw new Error(t("chat.inputTooLong"));
      if (!opts.desktopCommand && suppliedTitle && encoder.encode(suppliedTitle).length > 256) throw new Error(t("chat.titleTooLong"));
      const workers = opts.readOnly ? (await workApi.acpWorkers()).items : v1CliWorkers;
      const worker = workers.find(w => w.id === opts.workerId);
      if (opts.readOnly && (opts.desktopCommand || !supportsWorkerPlan(worker))) {
        throw new Error(t("cli.planUnsupported"));
      }
      let projectId: string | null = opts.projectId ?? null;
      if (!projectId && opts.projectRoot) {
        const matched = v1Projects.find(
          (p) => normalizePath(p.root) === normalizePath(opts.projectRoot!)
        );
        if (matched) {
          projectId = matched.id;
        } else {
          const createdProj = await v1Api.createProject(
            opts.projectLabel || basename(opts.projectRoot),
            opts.projectRoot
          );
          setV1Projects((prev) => [...prev, createdProj]);
          projectId = createdProj.id;
        }
      }

      const workerLabel = opts.workerName || worker?.name || t("cli.external");
      const projLabel =
        opts.projectLabel ||
        (projectId ? projectsById.get(projectId)?.title : null) ||
        null;
      const subject = promptTrimmed || projLabel;
      const defaultTitle = suppliedTitle || titleFromDraft(
        subject ? `${workerLabel} · ${subject}` : t("cli.workerChat", { name: workerLabel })
      );

      const initialSettings: V1ChatSettings = {
        ...defaultV1ChatSettings(v1IntensitySettings),
        agent_mode: "subwake",
        acp_worker_id: opts.workerId,
        acp_model: opts.model || null,
        acp_effort: opts.effort || null,
        ...(opts.readOnly ? { collaboration_mode: "plan" as const } : {}),
      };
      const settings = prepareV1SettingsForWire(initialSettings);
      const savedChat = opts.desktopCommand
        ? await workApi.openDesktopChat(opts.workerId, opts.desktopCommand, defaultTitle || workerLabel)
        : await v1Api.createChat({
        request_id: opts.requestId,
        title: defaultTitle,
        project_id: projectId,
        settings,
        mode: isQuickView ? "quick" : "workspace",
      });

      mergeV1ChatRows([
        {
          ...savedChat,
          unread: 0,
          run_state: null,
        },
      ]);
      if (promptTrimmed) {
        const reqId = opts.requestId || makeRequestId();
        const optimisticEntry: OptimisticUserMessage = {
          request_id: reqId,
          chat_id: savedChat.id,
          text: promptTrimmed,
          created_at: Date.now(),
        };
        setOptimisticMessagesByChat((prev) => ({
          ...prev,
          [savedChat.id]: [...(prev[savedChat.id] || []), optimisticEntry],
        }));
        try {
          const run = await v1Api.submitRun(savedChat.id, {
            request_id: reqId,
            input: { text: promptTrimmed, files: [] },
          });
          setV1Runs((prev) => mergeV1RunUpdates(prev, [run]));
        } catch (err) {
          setOptimisticMessagesByChat((prev) => {
            const list = prev[savedChat.id];
            if (!list) return prev;
            const nextList = list.filter((item) => item.request_id !== reqId);
            const next = { ...prev };
            if (nextList.length === 0) delete next[savedChat.id];
            else next[savedChat.id] = nextList;
            return next;
          });
          // A lost IPC response does not imply the external task failed.
          // Read its receipt without launching the same command a second time.
          const receipts = await v1Api.getChatInputs(savedChat.id, { limit: 20 }).catch(() => undefined);
          if (!receipts?.inputs.some((entry) => entry.request_id === reqId)) throw err;
        }
      }
      opts.onOpened?.(savedChat.id);
      if (currentSendView.current === sendView) {
        if (isQuickView) {
          setIsNewQuickDraft(false);
          setSelectedQuickChatId(savedChat.id);
          setActivePage("quick");
        } else {
          setIsNewDraft(false);
          setSelectedSessionId(savedChat.id);
          setActivePage("subwake");
        }
      }
      void loadChatDetails(savedChat.id);
      pushToast(
        t(promptTrimmed ? "cli.startedTask" : "cli.openedWorker", { name: workerLabel }),
        "done"
      );
    },
    [
      loadChatDetails,
      mergeV1ChatRows,
      prepareV1SettingsForWire,
      projectsById,
      pushToast,
      sendView,
      isQuickView,
      t,
      v1CliWorkers,
      v1IntensitySettings,
      v1Projects,
    ]
  );

  // Persist complete V1ChatSettings object (always preserving role_id!)
  const handleChangeV1Settings = useCallback(
    async (nextSettings: V1ChatSettings, selectingModel = false) => {
      // Null intensity fields mean "inherit". A change to another setting must
      // not freeze the global defaults into a conversation or its local cache.
      const normalizedSettings: V1ChatSettings = { ...nextSettings };
      if (nextSettings.model_id) {
        normalizedSettings.model_id = resolveV1ModelReference(v1Models, nextSettings.model_id)?.id ?? nextSettings.model_id;
      }
      if (nextSettings.service_tier != null) {
        normalizedSettings.service_tier = normalizeChatgptServiceTier(nextSettings.service_tier);
      }
      if (!activeChat) {
        persistDraftSettings(isQuickView, activeNewTarget, normalizedSettings);
        if (isQuickView) {
          setQuickDraftSettings(normalizedSettings);
        } else {
          setDraftSettings(normalizedSettings);
        }
        return;
      }
      const id = activeChat.id;
      const prevSettings = activeChat.settings;
      setPendingSettings((prev) => ({
        ...prev,
        [id]: {
          settings: normalizedSettings,
          switchingModel: selectingModel || Boolean(prev[id]?.switchingModel),
        },
      }));
      // Serialize per conversation, including live model changes. Other chats remain independent.
      const previous = settingsSaves.current.get(id) ?? Promise.resolve(null);
      const saving = previous.then(async () => {
        const wireSettings = prepareV1SettingsForWire(normalizedSettings);
        const updated = await v1Api.patchChat(activeChat.id, { settings: wireSettings });
        const mergedSettings: V1ChatSettings = { ...normalizedSettings, ...updated.settings };
        saveLocalChatExtras(activeChat.id, {
          service_tier: mergedSettings.service_tier,
          task_intensity: mergedSettings.task_intensity,
          model_intensity: mergedSettings.model_intensity,
          task_precision: mergedSettings.task_precision,
        });
        setV1Chats((prev) =>
          prev.map((c) => (c.id === activeChat.id ? { ...c, updated_at: Math.max(c.updated_at, updated.updated_at), settings: mergedSettings } : c))
        );
        // A live run can differ from the saved preference. Re-selecting that
        // preference (including Default) must switch the run as well.
        if (
          !normalizedSettings.acp_worker_id && !prevSettings.acp_worker_id &&
          canSteerV1Run(activeChatRun) &&
          (selectingModel || normalizedSettings.model_id !== prevSettings.model_id ||
            normalizedSettings.effort !== prevSettings.effort)
        ) {
          const effortOnly = !selectingModel && normalizedSettings.model_id === prevSettings.model_id;
          // A second click may adjust effort while the previous switch is
          // still pending. Follow the visible model, not an older run snapshot.
          const inherited = defaultFor(normalizedSettings, activeChat.kind === "top");
          const liveModelId = (effortOnly && activeSession ? activeSession.model : normalizedSettings.model_id)
            || inherited.id || (!inherited.unresolved ? v1Models[0]?.id : null);
          if (!liveModelId) throw new Error(t("chat.noConfiguredModelError"));
          const liveModel = v1Models.find((item) => item.id === liveModelId);
          const supported = liveModel
            ? filterModelEffortsByCapabilities(liveModel, v1CapabilitiesByModel[liveModelId]) : [];
          const updatedRun = await v1Api.setRunModel(
            activeChatRun.id,
            liveModelId,
            normalizedSettings.effort ?? inheritedModelEffort(inherited, liveModelId, supported)
          );
          setV1Runs((prev) => mergeV1RunUpdates(prev, [updatedRun]));
        }
        return null;
      }).catch((error: unknown) => error instanceof Error ? error.message : String(error));
      settingsSaves.current.set(id, saving);
      const error = await saving;
      if (settingsSaves.current.get(id) !== saving) return;
      settingsSaves.current.delete(id);
      setPendingSettings((prev) => {
        if (prev[id]?.settings !== normalizedSettings) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      if (error) {
        setOperationError(error);
        pushToast(error, "error");
      }
    },
    [
      activeChat,
      activeChatRun,
      activeSession,
      activeNewTarget,
      defaultFor,
      isQuickView,
      prepareV1SettingsForWire,
      pushToast,
      t,
      v1CapabilitiesByModel,
      v1Models,
    ]
  );

  // Backwards-compatible settings bridge from ChatWorkspace (model/effort/intensity/speed/permissions)
  const handleChangeSettings = useCallback(
    async (patch: Record<string, unknown>) => {
      const base = activeChat?.settings || activeDraftSettings;
      const basePair = resolveChatIntensityPair(base, v1IntensitySettings);
      const next: V1ChatSettings = {
        ...base,
        role_id: base.role_id ?? null,
        permissions: { ...base.permissions },
        skills: [...(base.skills || [])],
        mcp_servers: [...(base.mcp_servers || [])],
        plugins: [...(base.plugins || [])],
      };
      if (typeof patch.model === "string") {
        // Changing the destination is one write, including the default model.
        next.acp_worker_id = null;
        next.acp_model = null;
        next.acp_effort = null;
        next.model_id = patch.model || null;
        const targetId = next.model_id || modelDefault.id;
        const targetModel = targetId ? resolveV1ModelReference(v1Models, targetId) : v1Models[0];
        if (!targetModel || targetModel.spec.auth !== "chatgpt") {
          next.service_tier = null;
        }
      }
      if ("effort" in patch) {
        next.effort = typeof patch.effort === "string" && patch.effort ? patch.effort : null;
      }
      if (typeof patch.model_intensity === "string" || typeof patch.task_precision === "string") {
        next.model_intensity = basePair.modelIntensity;
        next.task_precision = basePair.taskPrecision;
      }
      if (typeof patch.model_intensity === "string") {
        next.model_intensity = normalizeModelIntensity(patch.model_intensity);
      }
      if (typeof patch.task_precision === "string") {
        next.task_precision = normalizeTaskPrecision(patch.task_precision);
      }
      if (typeof patch.task_intensity === "string") {
        next.task_intensity = normalizeTaskIntensity(patch.task_intensity);
      } else if (
        typeof patch.model_intensity === "string" ||
        typeof patch.task_precision === "string"
      ) {
        next.task_intensity = pairToLegacyIntensity(
          next.model_intensity || basePair.modelIntensity,
          next.task_precision || basePair.taskPrecision
        );
      }
      if ("serviceTier" in patch || "service_tier" in patch) {
        const rawTier = "serviceTier" in patch ? patch.serviceTier : patch.service_tier;
        next.service_tier =
          typeof rawTier === "string" ? normalizeChatgptServiceTier(rawTier) : null;
      }
      if (patch.sandboxPolicy || patch.approvalPolicy) {
        const sandboxType =
          typeof patch.sandboxPolicy === "object" && patch.sandboxPolicy
            ? ((patch.sandboxPolicy as { type?: string }).type as PermissionSelection["sandboxMode"])
            : "workspaceWrite";
        const approvalPolicy =
          typeof patch.approvalPolicy === "string"
            ? (patch.approvalPolicy as PermissionSelection["approvalPolicy"])
            : "on-request";
        next.permissions = legacyPermissionsToV1({
          sandboxMode: sandboxType || "workspaceWrite",
          approvalPolicy,
        });
      }
      await handleChangeV1Settings(next, typeof patch.model === "string");
    },
    [activeChat, activeDraftSettings, handleChangeV1Settings, modelDefault, v1IntensitySettings, v1Models]
  );

  const useSkillInChat = useCallback(async (mode: "workspace" | "quick", skill: V1Skill, project?: V1Project) => {
    // Codex loads the document for explicit $skill mentions, while plain
    // names remain useful for skills outside its mention grammar.
    const name = /^[A-Za-z0-9_:-]+$/.test(skill.name) ? `$${skill.name}` : skill.name;
    const prompt = { text: t("skills.usePrompt", { name }), nonce: Date.now() };
    const target: NewChatTarget = project
      ? { kind: "project", projectId: project.id, cwd: project.root, label: project.title }
      : { kind: "loose" };
    const withSkill = (settings: V1ChatSettings) => project ? settings : {
      ...settings, skills: [...new Set([...settings.skills, skill.id])],
    };
    if (mode === "quick") {
      handleStartNewQuickChat(target);
      if (!project) {
        const next = withSkill(restoreDraftSettings(true, target));
        persistDraftSettings(true, target, next);
        setQuickDraftSettings(next);
      }
      setQuickPrefill(prompt);
    } else {
      if (project && activeChat?.project_id !== project.id) {
        handleStartNewChat(target);
      } else if (!project) {
        await handleChangeV1Settings(withSkill(activeChat?.settings || draftSettings));
      }
      setWorkPanel(null);
      setSubwakePrefill(prompt);
      setActivePage("subwake");
    }
  }, [activeChat, draftSettings, handleChangeV1Settings, handleStartNewChat, handleStartNewQuickChat, t]);

  const resolveSendModel = useCallback(
    async (reference: string | null | undefined) => {
      const explicit = reference === "subwake-unconfigured" ? null : reference;
      if (!explicit && modelDefault.unresolved) throw new Error(t("chat.roleModelUnmapped"));
      const selected = explicit || modelDefault.id;
      // Check the current catalog before translating an older slug or rejecting a missing ID.
      const catalog =
        !v1Models.length || (selected && !v1Models.some((model) => model.id === selected))
          ? await refreshModelCatalog()
          : v1Models;
      const model = explicit ? resolveV1ModelReference(catalog, explicit)
        : selected ? catalog.find((entry) => entry.id === selected) : catalog[0];
      if (!model) {
        throw new Error(t(selected ? "chat.modelReselectError" : "chat.noConfiguredModelError"));
      }
      return model;
    },
    [modelDefault, refreshModelCatalog, t, v1Models]
  );

  const handleRetryModel = useCallback(
    async (run: V1Run, failureSeq: number, modelId: string, effort: string) => {
      const inFlight = settingsSaves.current.get(run.chat_id);
      if (inFlight) {
        const error = await inFlight;
        if (error) throw new Error(error);
        if (settingsSaves.current.has(run.chat_id)) throw new Error(t("chat.settingsChangedDuringSend"));
      }
      const model = await resolveSendModel(modelId);
      const supported = filterModelEffortsByCapabilities(model, v1CapabilitiesByModel[model.id]);
      const updated = await v1Api.retryModelStep(run.id, failureSeq, model.id, supported.includes(effort) ? effort : null);
      // A retry can reopen this specific failed attempt. Never replace a newer
      // terminal notification that arrived before the POST returned.
      setV1Runs((prev) => mergeV1RunUpdates(prev.filter((row) => row !== run), [updated]));
      void syncChatTimeline(run.chat_id);
    },
    [resolveSendModel, syncChatTimeline, t, v1CapabilitiesByModel]
  );
  const retryModel = hasV1Feature(v1Capabilities, "model_step_retry") ? handleRetryModel : undefined;

  // Idempotent message submission (upload files -> steer active run OR submit new run)
  const pendingDrafts = useRef(new Map<string, string>());
  const pendingCreations = useRef(new Map<string, { key: string; requestId: string }>());
  const pendingMessages = useRef(new Map<string, {
    identity: string;
    selectedModel: string;
    selectedEffort: string;
    requestId: string;
    targetRun: string | null;
    uploads: Map<string, V1File>;
    model: string | null;
    effort: string | null;
    maxSteps?: number;
    modelRejected?: boolean;
  }>());
  const confirmDelivery = useCallback((draft: string, chatId: string, requestId: string) => {
    if (pendingMessages.current.get(chatId)?.requestId === requestId) pendingMessages.current.delete(chatId);
    if (pendingDrafts.current.get(draft) === chatId) pendingDrafts.current.delete(draft);
    pendingCreations.current.delete(draft);
    void syncChatTimeline(chatId);
    pushToast(tRef.current("chat.recoveredSend"), "done", {
      id: "received:" + chatId, actionLabel: tRef.current("chat.openReceived"),
      onAction: () => selectSessionRef.current?.(chatId),
    });
  }, [pushToast, syncChatTimeline]);

  useEffect(() => {
    if (!backendReady || sseStatus.state !== "connected") return;
    let cancelled = false;
    // At startup and after reconnect, reconcile only the exact, still-unchanged
    // draft. No background resend, and never clear edits made while looking up.
    void (async () => {
      for (const record of awaitingSends()) {
        if (cancelled) return;
        if (!record.chatId) continue;
        const draft = getComposerDraft(record.draft);
        const snapshot = draft.snapshot();
        if (snapshot.sending || snapshot.reading) continue;
        const { text, attachments } = snapshot.content;
        if (!text && !attachments.length) {
          forgetSend(record);
          continue;
        }
        try {
          const check = await prepareSend(record.draft, visibleInput(text, attachments));
          if (record.requestId !== check.requestId || !await receiptFor(record)) continue;
          if (cancelled || snapshot !== draft.snapshot() || savedSend(record.draft)?.requestId !== record.requestId) continue;
          draft.finishSend(snapshot.content, true);
          forgetSend(record);
          confirmDelivery(record.draft, record.chatId, record.requestId);
        } catch { /* Retry on reconnect or the next explicit send. */ }
      }
    })();
    return () => { cancelled = true; };
  }, [backendReady, sseStatus.state, confirmDelivery]);

  const handleSendMessage = useCallback(
    async (payload: {
      text: string;
      attachments: ComposerAttachment[];
      input: Array<Record<string, unknown>>;
      injectedPrefix?: string;
      model: string;
      effort: string;
      taskIntensity: TaskIntensity;
      modelIntensity: ModelIntensity;
      taskPrecision: TaskPrecision;
      permissions: PermissionSelection;
    }) => {
      setOperationError("");
      if (restoredSelection && !activeChat) throw new Error(t("app.loading"));
      if (new TextEncoder().encode(payload.text).length > 128 * 1024) throw new Error(t("chat.inputTooLong"));
      let chatId = activeChat?.id || null;
      if (chatId) {
        const inFlight = settingsSaves.current.get(chatId);
        if (inFlight) {
          const error = await inFlight;
          if (error) throw new Error(error);
          if (settingsSaves.current.has(chatId)) throw new Error(t("chat.settingsChangedDuringSend"));
        }
      }
      const targetForDraft = isQuickView ? quickNewTarget : newTarget;
      const settingsForDraft = isQuickView ? quickDraftSettings : draftSettings;
      const quote = globalChatActive && remindersSupported && chatId === topChatId ? quotedReminder : null;
      const identity = JSON.stringify([
        payload.text,
        payload.attachments.map((a) => a.id),
        payload.injectedPrefix || "",
        quote?.ref,
      ]);
      const draftKey = activeChat ? null : newDraftKey(isQuickView, targetForDraft);
      const owner = activeChat?.id ?? draftKey!;
      const ticket = await prepareSend(owner, visibleInput(payload.text, payload.attachments));
      if (ticket.chatId && (!activeChat || ticket.chatId === activeChat.id)) {
        const accepted = await receiptFor(ticket).catch(() => { throw new Error(t("chat.receiptPending")); });
        if (accepted) {
          forgetSend(ticket);
          confirmDelivery(owner, ticket.chatId, ticket.requestId);
          if (quote) setQuotedReminder(current => current === quote ? null : current);
          if (draftKey) {
            persistDraftSettings(isQuickView, targetForDraft, null);
            if (currentSendView.current === sendView) selectSessionRef.current?.(ticket.chatId);
          }
          return;
        }
      }
      if (!chatId && draftKey) chatId = pendingDrafts.current.get(draftKey) ?? null;

      let pending = chatId ? pendingMessages.current.get(chatId) : undefined;
      const previousUploads = pending?.uploads;
      if (payload.attachments.length) await checkAttachmentsBeforeSend(payload.attachments, previousUploads, t);
      if (pending?.identity !== identity) pending = undefined;
      const retrying = !!pending && !pending.modelRejected;
      const changedSelection = retrying && pending && !pending.targetRun &&
        (pending.selectedModel !== payload.model || pending.selectedEffort !== payload.effort);
      // After a restart a pending steer stays attached to its original run.
      // Never use a persisted target before checking its current owner.
      let targetRun = activeChat && canSteerV1Run(activeChatRun) ? activeChatRun.id : null;
      if (ticket.chatId && ticket.chatId === chatId && ticket.targetRun !== undefined) {
        if (ticket.targetRun && (await v1Api.getRun(ticket.targetRun)).chat_id !== chatId) {
          throw new Error(t("chat.receiptPending"));
        }
        targetRun = ticket.targetRun;
      }
      const boundCliWorkerId =
        (activeChat?.settings ?? settingsForDraft).acp_worker_id || null;
      const resolvedModel = !changedSelection && (retrying || targetRun)
        ? undefined
        : boundCliWorkerId
          ? undefined
          : await resolveSendModel(payload.model);
      const resolvedEffort =
        resolvedModel && filterModelEffortsByCapabilities(
          resolvedModel, v1CapabilitiesByModel[resolvedModel.id]
        ).includes(payload.effort)
          ? payload.effort
          : null;

      const handleModelRejection = (error: unknown): never => {
        // Electron forwards the backend error message, but drops the HTTP status.
        if (!(error instanceof Error) || !error.message.endsWith("choose a configured Subwake model")) {
          throw error;
        }
        if (pending) pending.modelRejected = true;
        void refreshModelCatalog().catch(() => {});
        throw new Error(t("chat.modelReselectError"));
      };

      if (!chatId || (!activeChat && (!retrying || changedSelection))) {
        // Resolve project_id if drafting inside a project
        let projectId: string | null = null;
        if (!chatId && targetForDraft?.kind === "project") {
          const byId = targetForDraft.projectId
            ? v1Projects.find((p) => p.id === targetForDraft.projectId)
            : null;
          const byRoot = v1Projects.find(
            (p) => normalizePath(p.root) === normalizePath(targetForDraft.cwd)
          );
          if (targetForDraft.projectId && !byId) throw new Error(t("chat.draftProjectMissing"));
          if (byId) {
            projectId = byId.id;
          } else if (byRoot) {
            projectId = byRoot.id;
          } else if (targetForDraft.cwd) {
            const createdProj = await v1Api.createProject(
              targetForDraft.label || basename(targetForDraft.cwd),
              targetForDraft.cwd
            );
            setV1Projects((prev) => [...prev, createdProj]);
            projectId = createdProj.id;
          }
        }
        const resolvedTier =
          resolvedModel?.spec.auth === "chatgpt"
            ? normalizeChatgptServiceTier(
                payload.permissions.serviceTier ?? settingsForDraft.service_tier ?? null
              )
            : null;
        // The displayed tiers include global defaults. Only store tiers the
        // user selected in this draft, so a new chat can keep inheriting.
        const initialSettings: V1ChatSettings = {
          ...settingsForDraft,
          model_id: payload.model && payload.model !== "subwake-unconfigured" ? resolvedModel?.id ?? null : null,
          effort: resolvedEffort,
          service_tier: resolvedTier,
        };
        const settings = prepareV1SettingsForWire(initialSettings);
        const creationKey = JSON.stringify([projectId, settings, titleFromDraft(payload.text), isQuickView]);
        let creation = draftKey ? pendingCreations.current.get(draftKey) : undefined;
        if (!chatId && draftKey && creation?.key !== creationKey) {
          creation = { key: creationKey, requestId: await prepareCreation(ticket, creationKey) };
          pendingCreations.current.set(draftKey, creation);
        }
        const savedChat = await (chatId
          ? v1Api.patchChat(chatId, { settings })
          : v1Api.createChat({
              request_id: creation?.requestId,
              title: titleFromDraft(payload.text),
              project_id: projectId,
              settings,
              mode: isQuickView ? "quick" : "workspace",
            })
        ).catch(handleModelRejection);
        chatId = savedChat.id;
        if (draftKey) moveDraftEfforts(draftKey, chatId);
        const extras = {
          service_tier: resolvedTier,
          task_intensity: initialSettings.task_intensity,
          model_intensity: initialSettings.model_intensity,
          task_precision: initialSettings.task_precision,
        };
        saveLocalChatExtras(chatId, extras);
        mergeV1ChatRows([
          {
            ...savedChat,
            settings: { ...extras, ...savedChat.settings },
            unread: 0,
            run_state: null,
          },
        ]);
        if (projectId && !isQuickView && savedChat.kind === "project") {
          void reloadProjects().catch(() => {});
        }
        if (draftKey) {
          pendingCreations.current.delete(draftKey);
          pendingDrafts.current.set(draftKey, chatId);
        }
      }

      if (!pending || pending.modelRejected || changedSelection) {
        pending = {
          identity,
          selectedModel: payload.model,
          selectedEffort: payload.effort,
          // Retain the idempotency key after an uncertain submission. If
          // already accepted, the backend rejects a changed request safely.
          requestId: changedSelection && pending ? pending.requestId : ticket.requestId,
          uploads: previousUploads ?? new Map(),
          model: resolvedModel?.id ?? null,
          effort: resolvedEffort,
          maxSteps: unlimitedRunSteps ? undefined : intensityToMaxSteps(payload.taskIntensity),
          targetRun: changedSelection ? null : targetRun,
        };
        pendingMessages.current.set(chatId, pending);
      }

      const targetChatId = chatId;
      ticket.chatId = targetChatId;
      ticket.requestId = pending.requestId;
      ticket.targetRun = pending.targetRun;
      const optimisticEntry: OptimisticUserMessage = {
        request_id: pending.requestId,
        chat_id: targetChatId,
        text: payload.text,
        injected_prefix: payload.injectedPrefix || null,
        ...(quote && { commitment_ref: quote.ref }),
        attachments:
          payload.attachments.length > 0
            ? payload.attachments.map((att, idx) => ({
                index: idx,
                name: att.name,
                kind: classifyFileKind({ name: att.name, media_type: att.kind === "image" ? "image/*" : undefined }),
                bytes: att.size,
                workspace_path: att.path ?? null,
                pending_upload: true,
              }))
            : undefined,
        created_at: Date.now(),
      };
      setOptimisticMessagesByChat((prev) => {
        const list = prev[targetChatId] || [];
        if (list.some((item) => item.request_id === optimisticEntry.request_id)) return prev;
        return { ...prev, [targetChatId]: [...list, optimisticEntry] };
      });

      const removeOptimistic = () => {
        setOptimisticMessagesByChat((prev) => {
          const list = prev[targetChatId];
          if (!list) return prev;
          const nextList = list.filter((item) => item.request_id !== optimisticEntry.request_id);
          if (nextList.length === list.length) return prev;
          const next = { ...prev };
          if (nextList.length === 0) delete next[targetChatId];
          else next[targetChatId] = nextList;
          return next;
        });
      };

      let run: V1Run | undefined;
      try {
        const fileIds: string[] = [];
        for (const attachment of payload.attachments) {
          let fileId = pending.uploads.get(attachment.id)?.id;
          if (!fileId) {
            const uploaded = attachment.path
              ? await v1Api.uploadLocalFile(targetChatId, attachment.path)
              : attachment.dataUrl
                ? await v1Api.uploadChatFile(targetChatId, attachment.name || "attachment.png", stripDataUrlBase64(attachment.dataUrl))
                : null;
            if (!uploaded) throw new Error("Attachment contents are unavailable");
            fileId = uploaded.id;
            pending.uploads.set(attachment.id, uploaded);
            setFilesById((prev) => ({ ...prev, [uploaded.id]: uploaded }));
          }
          fileIds.push(fileId);
          const index = fileIds.length - 1;
          setOptimisticMessagesByChat((prev) => {
            const list = prev[targetChatId];
            if (!list?.some((entry) => entry.request_id === optimisticEntry.request_id)) return prev;
            return { ...prev, [targetChatId]: list.map((entry) =>
              entry.request_id === optimisticEntry.request_id ? {
                ...entry,
                attachments: entry.attachments?.map((file) => file.index === index
                  ? { ...file, file_id: fileId, pending_upload: false } : file),
              } : entry
            ) };
          });
        }
        const input = {
          text: payload.text,
          files: fileIds,
          ...(payload.injectedPrefix ? { injected_prefix: payload.injectedPrefix } : {}),
          ...(quote && { commitment_ref: quote.ref }),
        };
        const submission = pending;
        const submitNewTurn = () => {
          ticket.targetRun = null;
          return withSendReceipt(ticket, () => v1Api.submitRun(targetChatId, {
            request_id: submission.requestId, input, model_id: submission.model,
            effort: submission.effort, max_steps: submission.maxSteps,
          }).catch(handleModelRejection));
        };
        if (pending.targetRun) {
          try {
            const id = pending.targetRun;
            run = await withSendReceipt(ticket, () => v1Api.steerRun(id, submission.requestId, input));
          } catch (error) {
            // This conflict is returned only after checking for an accepted request ID.
            // Transport errors must retry the original steer, never create a second turn.
            if (!(error instanceof Error) || !error.message.endsWith("submit a new turn for a finished run")) throw error;
            const model = boundCliWorkerId
              ? undefined
              : await resolveSendModel(payload.model);
            pending.model = model?.id ?? null;
            pending.effort = model && filterModelEffortsByCapabilities(
              model, v1CapabilitiesByModel[model.id]
            ).includes(payload.effort) ? payload.effort : null;
            pending.targetRun = null;
            run = await submitNewTurn();
          }
        } else {
          run = await submitNewTurn();
        }
      } catch (err) {
        removeOptimistic();
        throw err;
      }

      forgetSend(ticket);
      if (pendingMessages.current.get(targetChatId) === pending) pendingMessages.current.delete(targetChatId);
      if (quote) setQuotedReminder(current => current === quote ? null : current);
      if (draftKey && pendingDrafts.current.get(draftKey) === targetChatId) {
        pendingDrafts.current.delete(draftKey);
        persistDraftSettings(isQuickView, targetForDraft, null);
        if (currentSendView.current === sendView && isQuickView) {
          setIsNewQuickDraft(false);
          setSelectedQuickChatId(targetChatId);
        } else if (currentSendView.current === sendView) {
          setIsNewDraft(false);
          setSelectedSessionId(targetChatId);
        }
      }
      if (run) setV1Runs((prev) => mergeV1RunUpdates(prev, [run]));
      else {
        confirmDelivery(owner, targetChatId, ticket.requestId);
        void loadChatDetails(targetChatId);
      }
      void syncChatTimeline(targetChatId);
      // Safety reconciliation if initial sync or SSE lagged behind input acceptance
      const sentRequestId = optimisticEntry.request_id;
      window.setTimeout(() => {
        if (optimisticMessagesRef.current[targetChatId]?.some((item) => item.request_id === sentRequestId)) {
          void syncChatTimeline(targetChatId);
        }
      }, 450);
    },
    [
      activeChat,
      activeChatRun,
      draftSettings,
      isQuickView,
      loadChatDetails,
      mergeV1ChatRows,
      newTarget,
      prepareV1SettingsForWire,
      quickDraftSettings,
      quickNewTarget,
      refreshModelCatalog,
      reloadProjects,
      resolveSendModel,
      restoredSelection,
      confirmDelivery,
      sendView,
      globalChatActive,
      remindersSupported,
      quotedReminder,
      topChatId,
      syncChatTimeline,
      t,
      unlimitedRunSteps,
      v1CapabilitiesByModel,
      v1Projects,
    ]
  );

  const handleSvgAnnotationSent = useCallback((chatId: string) => {
    void loadChatDetails(chatId);
  }, [loadChatDetails]);

  const handleWindowAction = useCallback(
    (action: "minimize" | "maximize" | "close") => {
      if (!bridgeAvailable) return;
      void desktopBridge.windowAction(action).then((info) => {
        if (info) setWindowState(info);
      });
    },
    [bridgeAvailable]
  );

  // Sync dynamic tray tooltip with active runs, unread messages & pending approvals
  const unreadSubwakeCount = useMemo(
    () => sessions.reduce((sum, s) => sum + (s.unread_count || 0), 0),
    [sessions]
  );
  const unreadQuickCount = useMemo(
    () =>
      quickSessions
        .filter((s) => !s.archived)
        .reduce((sum, s) => sum + (s.unread_count || 0), 0),
    [quickSessions]
  );
  const activeAgentsCount = useMemo(
    () => v1Runs.filter((r) => isV1RunActive(r.state)).length,
    [v1Runs]
  );
  const totalPendingApprovals = useMemo(
    () => v1Approvals.filter((a) => a.state === "pending").length,
    [v1Approvals]
  );
  const scheduledCount = useMemo(
    () => workOverview.items.filter(item => !item.paused && item.next_at != null).length,
    [workOverview.items]
  );

  useEffect(() => {
    if (!bridgeAvailable) return;
    void desktopBridge
      .setTrayStatus({
        locale,
        scheduled: scheduledCount,
        running: activeAgentsCount + runningAutomationsCount,
        unread: unreadSubwakeCount + unreadQuickCount,
        approvals: totalPendingApprovals,
      })
      .catch(() => {});
  }, [
    bridgeAvailable,
    activeAgentsCount,
    runningAutomationsCount,
    unreadSubwakeCount,
    unreadQuickCount,
    totalPendingApprovals,
    scheduledCount,
    locale,
  ]);

  const projectActivityById = useMemo<Record<string, ProjectSidebarActivity>>(() => {
    const map: Record<string, ProjectSidebarActivity> = {};
    for (const p of v1Projects) {
      map[p.id] = {
        managerSessionId: p.manager_chat_id ?? null,
        activeWorkers: 0,
        pendingApprovals: 0,
      };
    }
    const activeWorkerChatsByProject = new Map<string, Set<string>>();
    for (const run of v1Runs) {
      if (!isV1RunActive(run.state)) continue;
      const chat = chatsById.get(run.chat_id);
      if (chat?.kind !== "agent") continue;
      const task = run.task_id ? tasksById.get(run.task_id) : undefined;
      const pid = chat.project_id || task?.spec.project_id || null;
      if (!pid || !map[pid]) continue;
      let set = activeWorkerChatsByProject.get(pid);
      if (!set) {
        set = new Set<string>();
        activeWorkerChatsByProject.set(pid, set);
      }
      set.add(chat.id);
    }
    for (const [pid, set] of activeWorkerChatsByProject.entries()) {
      if (map[pid]) map[pid].activeWorkers = set.size;
    }
    for (const approval of v1Approvals) {
      if (approval.state !== "pending") continue;
      const chat = chatsById.get(approval.chat_id);
      const task = approval.task_id ? tasksById.get(approval.task_id) : undefined;
      const pid = chat?.project_id || task?.spec.project_id || null;
      if (pid && map[pid]) {
        map[pid].pendingApprovals += 1;
      }
    }
    return map;
  }, [chatsById, tasksById, v1Approvals, v1Projects, v1Runs]);

  const activeHierarchyNav = useMemo(() => {
    if ((isQuickView ? isNewQuickDraft : isNewDraft) || !activeChat) return null;
    if (isQuickView && activeChat.kind !== "agent") return null;
    const role = delegationRole(activeChat, activeChat?.project_id
      ? projectsById.get(activeChat.project_id)?.manager_chat_id
      : null);
    if (!role) return null;
    const projectLabel = activeChat.project_id
      ? projectsById.get(activeChat.project_id)?.title || null
      : null;
    if (role !== "worker") {
      return {
        role,
        parentChatId: null as string | null,
        parentLabel: null as string | null,
        projectLabel,
      };
    }
    const matchingTasks = v1Tasks
      .filter((tk) => tk.target_chat_id === activeChat.id && tk.source_chat_id !== activeChat.id)
      .sort((a, b) => b.updated_at - a.updated_at);
    const rawParentId =
      matchingTasks[0]?.source_chat_id ||
      (activeChat.parent_id && activeChat.parent_id !== activeChat.id
        ? activeChat.parent_id
        : null) ||
      (activeChat.project_id
        ? projectsById.get(activeChat.project_id)?.manager_chat_id || null
        : null) ||
      topChatId;
    const parentChatId = rawParentId === activeChat.id ? topChatId : rawParentId;
    const parentChat = chatsById.get(parentChatId);
    const parentLabel =
      parentChatId === topChatId
        ? coordinatorName || parentChat?.title || t("sidebar.globalSubwake")
        : parentChat?.project_id
          ? projectsById.get(parentChat.project_id)?.title || parentChat.title
          : parentChat?.title || coordinatorName || t("sidebar.globalSubwake");
    return {
      role,
      parentChatId,
      parentLabel,
      projectLabel,
      onNavigateParent: () => handleSelectSession(parentChatId),
    };
  }, [
    activeChat,
    chatsById,
    coordinatorName,
    handleSelectSession,
    isNewDraft,
    isNewQuickDraft,
    isQuickView,
    projectsById,
    t,
    topChatId,
    v1Tasks,
  ]);

  const activeParentProjectId =
    activeHierarchyNav?.role === "worker" ? activeChat?.project_id || null : null;
  const activeParentSessionId =
    activeHierarchyNav?.role === "worker" ? activeHierarchyNav.parentChatId || null : null;

  const summarySession = useMemo(
    () => (summarySessionId ? allSessions.find((s) => s.id === summarySessionId) || null : null),
    [summarySessionId, allSessions]
  );

  const backendStatus = !backendReady
    ? backendBooting
      ? "starting"
      : "offline"
    : sseStatus.state === "connected" ? "running"
      : backendBooting ? "starting" : "recovering";

  const isPrismTheme = resolvedTheme === "prism" || resolvedTheme === "prism-light";

  // A menu anchored inside the chat cannot cover the native browser pane.
  const browserOccluded =
    modalOpen || (titlebarPopoverOpen && !chatOptionsHost) ||
    !backendReady ||
    commandOpen ||
    (ui3dMode && (!roomFocus || settledStation !== roomFocus || roomNavOpen));

  const chatShortcutsEnabled = !browserOccluded && !titlebarPopoverOpen;
  const browserPaneMounted = backendReady && (activePage === "browser" || browserDockOpen);
  React.useLayoutEffect(() => {
    if (!superSmooth || ui3dMode || !backendReady || (activePage !== "quick" && activePage !== "subwake")) return;
    const pane = document.querySelector<HTMLElement>(`[data-room-screen="${activePage}"] .cy-chat-workspace`);
    if (pane) return followChatCenter(pane);
  }, [superSmooth, ui3dMode, backendReady, activePage, quickSupported, mountedPages]);
  useEffect(() => {
    if (!deliveryJump) return;
    if (activePage !== "automations" || automationsWorkTab !== "work") {
      setDeliveryJump(null);
      return;
    }
    if (reminderOverview.revision !== deliveryRevision) return;
    const delivery = reminderOverview.deliveries.find(card => card.seq === deliveryJump);
    const item = delivery && reminderOverview.items.get(delivery.cid);
    if (!item || item.source_removed) {
      setDeliveryJump(null);
      pushToast(t("notifications.deliveryUnavailable"), "info");
    }
  }, [activePage, automationsWorkTab, deliveryJump, deliveryRevision, reminderOverview.revision,
    reminderOverview.deliveries, reminderOverview.items, pushToast, t]);
  useEffect(() => {
    if (!bridgeAvailable) return;
    if (!browserPaneMounted) {
      void desktopBridge.setBuiltinBrowserViewport({ visible: false }).catch(() => {});
    }
  }, [bridgeAvailable, browserPaneMounted]);

  return (
    <ExternalDraftContext.Provider value={openExternalDraft}>
    <DesktopLaunchContext.Provider value={handleStartCliChat}>
    <ConnectedChatsProvider workers={v1CliWorkers} links={cliLinks} visible={backendReady && (activePage === "subwake" || isQuickView)}>
    <div className="cy-app-root" data-workspace-page={activePage} data-room-mode={ui3dMode || undefined}
      data-sidebar-visible={visibleSidebar ? "yes" : "no"} data-browser-split={splitChat ? "yes" : "no"}>
      {isPrismTheme && !ui3dMode ? (
        <PrismAtmosphere
          tone={prismSettings.tone}
          effectStyle={prismSettings.effectStyle}
          config={getActivePrismToneConfig(prismSettings)}
        />
      ) : null}
      <TitleBar
        workspaceHost={workspaceHost}
        chatOptionsHost={chatOptionsHost}
        onDismissWorkspace={workspaceOpen && !detailOpen ? toggleInspector : undefined}
        desktopPrompt={
          <DesktopConnectionPrompt
            active={backendReady && (activePage === "subwake" || activePage === "quick" || (ui3dMode && !roomFocus))}
            revision={desktopRevision}
            onChoose={(desktop) => {
              setSettingsSectionRequest({ section: "cli", nonce: Date.now(), desktop });
              setActivePage("settings");
            }}
          />
        }
        {...snowControls}
        sidebarOpen={visibleSidebar}
        onToggleSidebar={isQuickView || activePage === "subwake" ? handleToggleSidebar : undefined}
        onOpenCommandPalette={() => setCommandOpen(true)}
        onToggleBrowserDock={() => {
          if (activePage === "browser") {
            browserDockDismissedRef.current = false;
            setActivePage(browserChatPage.current);
            setBrowserDockOpen(true);
          } else if (browserDockOpen) {
            closeBrowserDock();
          } else {
            if (ui3dMode && !roomFocus) setActivePage(activePage === "quick" ? "quick" : "subwake");
            openBrowserDock();
          }
        }}
        browserDockActive={activePage === "browser" || browserDockOpen}
        onPopoverOpenChange={setTitlebarPopoverOpen}
        onOpenMonitor={() =>
          setActivePage((prev) => (prev === "monitor" ? "subwake" : "monitor"))
        }
        onOpenModels={() => {
          setModelsInitialAdding(false);
          setModelsEditId(null);
          setModelsOpen(true);
        }}
        connections={connections}
        themePref={themePref}
        resolvedTheme={resolvedTheme}
        onChangeTheme={setThemePref}
        chatAppearance={chatAppearance}
        ui3dMode={ui3dMode}
        onToggleUi3dMode={handleToggleUi3dMode}
        prismSettings={prismSettings}
        onUpdatePrismSettings={handleUpdatePrismSettings}
        onResetPrismSettings={handleResetPrismSettings}
        onOpenAppearanceSettings={handleOpenAppearanceSettings}
        windowState={windowState}
        onWindowAction={handleWindowAction}
        backendStatus={backendStatus}
        syncRetry={streamRecovery.showRetry ? streamRecovery : undefined}
      />

      <div className="cy-spatial-viewport">
      {!backendReady ? (
        <main className="cy-boot-screen">
          <div className="cy-boot-card">
            <div className="cy-boot-logo-wrap">
              <SubwakeMarkLarge size={56} />
            </div>
            <h1 className="cy-boot-title">{t("app.name")}</h1>
            <p className="cy-boot-sub">
              {backendBooting ? t("app.backendStarting") : t("app.backendOffline")}
            </p>
            {backendBooting ? (
              <div className="cy-waiting-dots" aria-label={t("app.loading")}>
                <span />
                <span />
                <span />
              </div>
            ) : (
              <>
                {backendError && (
                  <div className="cy-alert" role="alert">
                    <span className="cy-boot-err-inner">
                      <IconAlert size={15} />
                      <span>{backendError}</span>
                    </span>
                  </div>
                )}
                <button
                  type="button"
                  className="cy-btn cy-btn-primary"
                  onClick={() => void bootstrapBackend()}
                >
                  <IconRefresh size={14} />
                  <span>{t("app.retryConnect")}</span>
                </button>
              </>
            )}
          </div>
        </main>
      ) : (
        <div
          className={cn("cy-workspace-shell", splitChat && "is-chat-split", compactSplit && "is-compact-split")}
          data-room-open={ui3dMode || undefined}
          data-room-nav={ui3dMode && roomNavOpen || undefined}
          style={
            {
              "--sidebar-w": `${sidebarWidth}px`,
              "--inspector-w": `${inspectorWidth}px`,
            } as React.CSSProperties
          }
        >
          <NavRail
            desktopUpdate={desktopUpdate}
            quickSupported={quickSupported}
            coordinatorName={coordinatorName}
            activePage={activePage}
            onSelectPage={selectRailPage}
            onPageIntent={preloadPage}
            nativeStatus={{
              state: backendStatus === "running"
                ? "ready"
                : backendStatus === "starting" || backendStatus === "recovering"
                  ? "starting"
                  : backendError
                    ? "error"
                    : "stopped",
              pid: null,
              error: backendError || null,
            }}
            onReconnectNative={() => void bootstrapBackend()}
            activeAgentsCount={activeAgentsCount}
            pendingApprovalsCount={totalPendingApprovals}
            runningAutomationsCount={runningAutomationsCount + runningResponsibilitiesCount}
            unreadSubwakeCount={unreadSubwakeCount}
            unreadQuickCount={unreadQuickCount}
            builtinBrowserStatus={builtinBrowserStatus}
          />

          <SpatialRoomStage enabled={ui3dMode} focus={roomFocus} settled={settledStation}
            onSettle={setSettledStation} onSelect={setActivePage}
            onOverview={returnToRoom} navOpen={roomNavOpen} onToggleNav={toggleRoomNav}>
          {/* Keep-Alive: Your Subwake Rust v1 workspace */}
          <RoomStation page="subwake" selected={activePage === "subwake"}>
            <ErrorBoundary label="Sidebar">
              <Sidebar
                onToggleSidebar={handleToggleSidebar}
                draftButton={draftButton}
                open={activePage === "subwake" ? visibleSidebar : sidebarOpen}
                sessions={sessions}
                projects={projects}
                looseRoots={[]}
                selectedSessionId={isNewDraft ? null : activeSession?.id || null}
                newTarget={isNewDraft ? newTarget : null}
                connections={connections}
                error={sidebarError}
                coordinatorName={coordinatorName}
                singleProjectManager={singleProjectManager}
                activeParentProjectId={activeParentProjectId}
                activeParentSessionId={activeParentSessionId}
                projectActivityById={projectActivityById}
                goals={goalFeed.goals}
                onOpenGoals={goalsSupported ? openGoals : undefined}
                onGoalChat={goalsSupported && goalFeed.enabled ? beginGoalChat : undefined}
                onSelectSession={handleSelectSession}
                onStartNewChat={handleStartNewChat}
                onCreateProject={() => void handleCreateProject()}
                revealProject={revealProject}
                onRelocateProject={(project) => void handleRelocateProject(project)}
                onOpenInApp={handleOpenWorkspace}
                onRemoveProject={setRemovingProject}
                onOpenGlobal={handleOpenGlobal}
                onOpenHistory={() => setHistoryOpen(true)}
                onOpenModels={() => {
                  setModelsInitialAdding(false);
                  setModelsEditId(null);
                  setModelsOpen(true);
                }}
                onTogglePin={(s) => void handleTogglePin(s)}
                onCancelSessionRun={(s) => { if (s.turn_id) void handleCancelRun(s.turn_id); }}
                onOpenRename={(s) => {
                  setRenameError("");
                  setRenameSession(s);
                }}
                onOpenSummary={handleOpenSummary}
                cliWorkers={v1CliWorkers}
                liveCliTurns={liveCliTurns}
                onOpenCliWorkers={newExternalDraft}
              />
            </ErrorBoundary>

            {sidebarOpen && !compactSplit ? (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label={t("titlebar.resizeSidebar")}
                title={t("titlebar.resizeSidebar")}
                tabIndex={0}
                aria-valuemin={210}
                aria-valuemax={sidebarMax}
                aria-valuenow={sidebarWidth}
                className={cn("cy-resize-handle", sidebarResize.dragging && "is-dragging")}
                onPointerDown={sidebarResize.start}
                onKeyDown={sidebarResize.keyDown}
                onDoubleClick={() => resizeSidebar(Math.min(sidebarMax, DEFAULT_SIDEBAR_W))}
              />
            ) : null}

            <div className="cy-thread-stage">
              {externalDraft ? (
                <ExternalChatPage key={externalDraft.workerId} draft={externalDraft} projects={projects}
                  onStart={handleStartCliChat} onBack={() => setActivePage(externalDraft.origin)} />
              ) : <>
              <ErrorBoundary label="ChatWorkspace">
                <ChatWorkspace
                  chatStyle={activePage === "subwake" || ui3dMode ? chatStyle : undefined}
                  historyRevision={activeChat?.history_revision ?? 0}
                  supervisor={supervisor}
                  onBranch={canBranch && !isQuickView ? openBranch : undefined}
                  onHistoryChange={canEditHistory ? handleHistoryChange : undefined}
                  onRetryModel={retryModel}
                  shortcutsEnabled={activePage === "subwake" && chatShortcutsEnabled}
                  pendingRead={pendingRead}
                  state={isQuickView ? null : coordState}
                  coordinatorName={coordinatorName}
                  showTaskIntensity={true}
                  hierarchyNav={activeHierarchyNav}
                  onOpenChat={handleOpenChatMessage}
                  session={isQuickView ? null : activeSession}
                  selectedSessionId={isNewDraft || isQuickView ? null : activeSession?.id || null}
                  newTarget={isNewDraft ? newTarget : null}
                  projects={projects}
                  workspacePath={effectiveWorkspacePath}
                  connections={connections}
                  installedPlugins={installedPluginsForComposer}
                  asideMode={activeAsideMode}
                  pollError={pollError}
                  operationError={operationError}
                  prefill={subwakePrefill}
                  renderGoalReceipt={!isQuickView ? renderGoalReceipt : undefined}
                  headerActions={!isQuickView ? goalChatAction : null}
                  splitOptionsRef={splitChat && !isQuickView ? setSplitOptionsHost : undefined}
                  activeRun={activeChatRun}
                  messageJump={messageJump}
                  settledStreamKeys={!isQuickView && activeChat ? settledStreamKeysByChatRef.current.get(activeChat.id) : undefined}
                  v1ChatSettings={activeChat?.settings || draftSettings}
                  globalPermissions={v1GlobalPermissions}
                  onChangeGlobalPermissions={handleChangeGlobalPermissions}
                  globalIntensitySettings={v1IntensitySettings}
                  onOpenIntensitySettings={handleOpenIntensitySettings}
                  promptInjectionSettings={v1PromptInjectionSettings}
                  onOpenPromptInjectionSettings={handleOpenPromptInjectionSettings}
                  v1Roles={v1Roles}
                  modelDefault={modelDefault}
                  v1Extensions={v1Extensions}
                  supportsProjectHooks={hasV1Feature(v1Capabilities, "project_hook_permissions")}
                  onCancelRun={handleCancelRun}
                  onRecoveredRun={handleRecoveredRun}
                  onChangeV1Settings={handleChangeV1Settings}
                  onConsumePrefill={() => setSubwakePrefill(null)}
                  onToast={pushToast}
                  onClearError={() => setOperationError("")}
                  onShowAside={() => changeActiveAside("normal")}
                  onToggleAside={toggleInspector}
                  onOpenSummary={handleOpenSummary}
                  onChangeNewChatTarget={handleStartNewChat}
                  onPickNewChatProject={() => void handleCreateProject()}
                  onOpenModels={() => {
                    setModelsInitialAdding(false);
                    setModelsEditId(null);
                    setModelsOpen(true);
                  }}
                  onOpenCliWorkers={handleOpenCliSettings}
                  onOpenQqBridgeSettings={() => {
                    setFocusPluginRequest({ id: "qq-bridge", nonce: Date.now() });
                    setActivePage("plugins");
                  }}
                  qqBridgeRefreshNonce={qqBridgeRefreshNonce}
                  cliWorkers={v1CliWorkers}
                  liveCliTurns={liveCliTurns}
                  onOpenSvg={setSvgDocument}
                  onOpenArtifactPreview={setArtifactPreview}
                  onRetryMessage={async () => {
                    if (activeChat?.id) await loadChatDetails(activeChat.id);
                  }}
                  hasOlderMessages={Boolean(activeChat?.id && timelinesByChat[activeChat.id]?.hasOlder)}
                  loadingOlderMessages={Boolean(activeChat?.id && loadingOlderChatId === activeChat.id)}
                  onLoadOlderMessages={
                    activeChat?.id ? () => handleLoadOlderMessages(activeChat.id) : undefined
                  }
                  onReplyRequest={handleReplyRequest}
                  onChangeSettings={handleChangeSettings}
                  workConversation={isCoordinatorChat ? {
                    reminders,
                    actions: reminders && <ReminderShortcut count={reminderOverview.unread.length}
                      includeWork={workCommitments || recurringSupported}
                      open={() => showWorkPanel("work")} />,
                    replyBanner: reminders && quotedReminder &&
                      <ReminderReply quote={quotedReminder} current={reminderOverview.items.get(quotedReminder.ref.cid)}
                        clear={() => setQuotedReminder(null)} />,
                    onPlanInChat: proposalsSupported ? planWorkInChat : undefined,
                    renderProposal: (proposal, messageTimeMs) => {
                      const created = workOverview.items.find((item) => proposal.receipt
                        ? item.id === proposal.receipt.id
                        : item.request_id === proposal.request_id);
                      const projectId = created ? created.project_id : proposal.project_id;
                      const project = projectId ? projectsById.get(projectId) : undefined;
                      return (
                        <WorkProposalCard proposal={proposal} project={project} created={created}
                          listedAfterReceipt={messageTimeMs > 0 && workOverview.listedAt > messageTimeMs}
                          recurringSupported={recurringSupported && !followupsReadonly}
                          onReview={(draft) => showWorkPanel("work", draft)}
                          onManage={() => openWorkItem(created?.id)}
                          onCreated={workOverview.created} onOpenChat={handleSelectSession} />
                      );
                    },
                  } : undefined}
                  onSendMessage={handleSendMessage}
                />
              </ErrorBoundary>

              <ErrorBoundary label="RightInspector">
                <RightInspector
                  toolsRef={setChatToolsHost}
                  browserDockActive={browserDockOpen}
                  onToggleBrowserDock={browserDockOpen ? closeBrowserDock : openBrowserDock}
                  mode={activeAsideMode}
                  onDetailVisible={setDetailVisible}
                  workerWorkspace={workerWorkspace}
                  onChangeMode={changeActiveAside}
                  state={coordState}
                  session={activeSession}
                  connections={connections}
                  workspacePath={effectiveWorkspacePath}
                  delegationEnabled={delegationSupported}
                  summaryRefreshNonce={summaryRefreshNonce}
                  workDrawer={{
                    showWork: responsibilitiesSupported || remindersSupported,
                    showMemory: longTermMemorySupported,
                    showCredentials: credentialsSupported,
                    workCount: workOverview.items.length,
                    runningWorkCount: runningResponsibilitiesCount,
                    workSignature: workOverview.loading
                      ? undefined
                      : workOverview.items
                          .map(
                            (item) =>
                              `${item.id}:${item.paused ? 1 : 0}:${item.runs[0]?.seq ?? 0}:${item.runs[0]?.run_state ?? ""}:${item.updated_at ?? 0}`
                          )
                          .join("|"),
                    activeTab: openWorkPanel?.tab ?? null,
                    onActiveTabChange: (tab) => {
                      if (tab) {
                        setWorkPanel((prev) => (prev?.tab === tab ? prev : { tab }));
                      } else {
                        setWorkPanel(null);
                      }
                    },
                    renderPanel: (tab) => (
                      <ErrorBoundary label="WorkPanel">
                        <WorkPanel
                          key={
                            (openWorkPanel?.tab === tab ? openWorkPanel.proposal?.request_id : undefined) ||
                            `${activeSession?.id || "global"}-${tab}`
                          }
                          variant="embedded"
                          reminders={reminders}
                          recurringSupported={recurringSupported}
                          memoryRevisions={memoryRevisions} onOpenMemorySource={openSource}
                          tab={tab}
                          coordinatorName={coordinatorName}
                          memoryChat={managerMemory || undefined}
                          drafts={openWorkPanel?.tab === tab && openWorkPanel.proposal ? undefined : inspectorWorkDrafts}
                          active={activePage === "subwake" && activeAsideMode !== "collapsed" && !browserOccluded}
                          proposal={openWorkPanel?.tab === tab ? openWorkPanel.proposal : undefined}
                          items={workOverview.items}
                          legacyAutomations={legacyAutomations}
                          workLoading={workOverview.loading}
                          workError={workOverview.error}
                          projects={v1Projects}
                          models={v1Models}
                          approvals={v1Approvals}
                          chats={v1Chats}
                          onPickProject={async () => (await handleCreateProject("work"))?.id}
                          onOpenChat={openSource}
                          onClose={closeWorkPanel}
                          onPlanInChat={proposalsSupported ? planWorkInChat : undefined}
                          onCreated={workOverview.created}
                          onRefreshWork={workOverview.refresh}
                        />
                      </ErrorBoundary>
                    ),
                  }}
                  onInterruptAgent={handleInterruptAgent}
                  onOpenSvg={setSvgDocument}
                  onOpenInApp={handleOpenWorkspace}
                  onOpenArtifact={handleOpenArtifact}
                  onOpenChat={handleOpenChatMessage}
                  onOpenV1File={(fileId, name) => void handleOpenV1File(fileId, name)}
                  onFollowUpTask={handleFollowUpTask}
                  onReviewTask={handleReviewTask}
                  onReviewGitChanges={handleReviewGitChanges}
                />
              </ErrorBoundary>
              </>}
            </div>
          </RoomStation>

          {/* Keep-Alive: Quick Chat (mode="quick") reusing ChatWorkspace & Composer */}
          {(ui3dMode || activePage === "quick") && v1Capabilities && !quickSupported && (
            <RoomStation page="quick" selected={activePage === "quick"} disabled>
              <p role="status">{t("v1.quickBackendUpgrade")}</p>
            </RoomStation>
          )}
          {(ui3dMode || mountedPages.has("quick")) && quickSupported ? (
            <RoomStation page="quick" selected={activePage === "quick"} className={cn("cy-quick-shell", !(isQuickView ? visibleSidebar : quickSidebarOpen) && "is-sidebar-closed")}>
              <ErrorBoundary label="QuickChatSidebar">
                <QuickChatSidebar
                  newChatButtonRef={quickNewChatButton}
                  onToggleSidebar={handleToggleSidebar}
                  draftButton={draftButton}
                  sessions={quickSessions}
                  searchMatches={quickSearchMatches}
                  projects={projects}
                  selectedSessionId={
                    isNewQuickDraft
                      ? null
                      : activeChat?.kind === "agent" && activeChat.parent_id
                        ? activeChat.parent_id
                        : selectedQuickChatId
                  }
                  isNewDraft={isNewQuickDraft}
                  searchQuery={quickSearchQuery}
                  onSearchQueryChange={setQuickSearchQuery}
                  projectFilter={quickProjectFilter}
                  onProjectFilterChange={setQuickProjectFilter}
                  showArchived={quickShowArchived}
                  onToggleArchived={() => setQuickShowArchived((v) => !v)}
                  searching={Boolean(quickSearchQuery.trim() && quickMatches.key !== quickQueryKey && quickError?.key !== quickQueryKey)}
                  searchError={quickError?.key === quickQueryKey ? quickError.message : ""}
                  onRetry={() => void fetchQuickChats()}
                  hasMore={Boolean(quickNextCursor)}
                  loadingMore={loadingMoreQuick}
                  onLoadMore={() => {
                    if (quickNextCursor) {
                      void fetchQuickChats({ cursor: quickNextCursor, append: true });
                    }
                  }}
                  onSelectSession={(id) => {
                    const chat = chatsById.get(id);
                    if (chat?.settings.acp_worker_id) {
                      navigationVersion.current++;
                      setIsNewQuickDraft(false);
                      setSelectedQuickChatId(id);
                      void loadChatDetails(id);
                    } else handleSelectSession(id);
                  }}
                  onNewQuickChat={(project) => handleStartNewQuickChat(project
                    ? { kind: "project", projectId: project.id, cwd: project.cwd, label: project.label || basename(project.cwd) }
                    : { kind: "loose" })}
                  onOpenImportChats={() => handleOpenHarnessImport("chats")}
                  onPinSession={handleQuickPin}
                  onArchiveSession={handleQuickArchive}
                  onRenameSession={handleQuickRename}
                />
              </ErrorBoundary>

              <div className="cy-quick-stage">
                <ErrorBoundary label="QuickChatWorkspace">
                  <ChatWorkspace
                    chatStyle={quickPageVisible ? chatStyle : undefined}
                    historyRevision={activeChat?.history_revision ?? 0}
                    supervisor={supervisor}
                    onBranch={canBranch && isQuickView ? openBranch : undefined}
                    onHistoryChange={canEditHistory ? handleHistoryChange : undefined}
                    onRetryModel={retryModel}
                    chatMode="quick"
                    showTaskIntensity={true}
                    hierarchyNav={isQuickView ? activeHierarchyNav : null}
                    onOpenChat={handleOpenChatMessage}
                    shortcutsEnabled={isQuickView && chatShortcutsEnabled}
                    pendingRead={pendingRead}
                    state={isQuickView ? coordState : null}
                    onUnarchive={id => handleQuickArchive(id, false)}
                    session={isQuickView ? activeSession : null}
                    selectedSessionId={
                      isQuickView && !isNewQuickDraft ? activeSession?.id || null : null
                    }
                    newTarget={isNewQuickDraft ? quickNewTarget : null}
                    projects={projects}
                    workspacePath={effectiveWorkspacePath}
                    connections={connections}
                    installedPlugins={installedPluginsForComposer}
                    asideMode={quickAsideMode}
                    pollError={pollError}
                    operationError={operationError}
                    prefill={quickPrefill}
                    renderGoalReceipt={isQuickView ? renderGoalReceipt : undefined}
                    headerActions={isQuickView ? goalChatAction : null}
                    splitOptionsRef={splitChat && isQuickView ? setSplitOptionsHost : undefined}
                    activeRun={isQuickView ? activeChatRun : null}
                    messageJump={isQuickView ? messageJump : null}
                    settledStreamKeys={isQuickView && activeChat ? settledStreamKeysByChatRef.current.get(activeChat.id) : undefined}
                    v1ChatSettings={
                      (isQuickView ? activeChat?.settings : null) || quickDraftSettings
                    }
                    globalPermissions={v1GlobalPermissions}
                    onChangeGlobalPermissions={handleChangeGlobalPermissions}
                    globalIntensitySettings={v1IntensitySettings}
                    onOpenIntensitySettings={handleOpenIntensitySettings}
                    promptInjectionSettings={v1PromptInjectionSettings}
                    onOpenPromptInjectionSettings={handleOpenPromptInjectionSettings}
                    v1Roles={v1Roles}
                    modelDefault={modelDefault}
                    v1Extensions={v1Extensions}
                    supportsProjectHooks={hasV1Feature(v1Capabilities, "project_hook_permissions")}
                    onCancelRun={handleCancelRun}
                    onRecoveredRun={handleRecoveredRun}
                    onChangeV1Settings={handleChangeV1Settings}
                    onConsumePrefill={() => setQuickPrefill(null)}
                    onToast={pushToast}
                    onClearError={() => setOperationError("")}
                    onShowAside={() => handleChangeQuickAsideMode("normal")}
                    onToggleAside={toggleInspector}
                    onOpenSummary={handleOpenSummary}
                    onChangeNewChatTarget={(target) => {
                      const previous = quickNewTarget;
                      const from = newDraftKey(true, previous);
                      const toastId = "quick-project-draft";
                      dismissToast(toastId);
                      handleStartNewQuickChat(target);
                      if (previous && from !== newDraftKey(true, target) && unsentDraftKeys().has(from)) {
                        // Never carry attachments or project-specific instructions across scopes.
                        const name = previous.kind === "project" ? previous.label : t("workChat.noProject");
                        pushToast(t("chat.draftKeptAt", { name }), "info", {
                          id: toastId,
                          actionLabel: t("chat.returnToDraft"),
                          onAction: () => {
                            dismissToast(toastId);
                            handleStartNewQuickChat(previous);
                          },
                        });
                      }
                    }}
                    onPickNewChatProject={() => void handleCreateProject("quick")}
                    onOpenModels={() => {
                      setModelsInitialAdding(false);
                      setModelsEditId(null);
                      setModelsOpen(true);
                    }}
                    onOpenCliWorkers={handleOpenCliSettings}
                  onOpenQqBridgeSettings={() => {
                    setFocusPluginRequest({ id: "qq-bridge", nonce: Date.now() });
                    setActivePage("plugins");
                  }}
                  qqBridgeRefreshNonce={qqBridgeRefreshNonce}
                    cliWorkers={v1CliWorkers}
                    liveCliTurns={liveCliTurns}
                    onOpenSvg={setSvgDocument}
                    onOpenArtifactPreview={setArtifactPreview}
                    onRetryMessage={async () => {
                      if (activeChat?.id) await loadChatDetails(activeChat.id);
                    }}
                    hasOlderMessages={Boolean(isQuickView && activeChat?.id && timelinesByChat[activeChat.id]?.hasOlder)}
                    loadingOlderMessages={Boolean(isQuickView && activeChat?.id && loadingOlderChatId === activeChat.id)}
                    onLoadOlderMessages={
                      isQuickView && activeChat?.id
                        ? () => handleLoadOlderMessages(activeChat.id)
                        : undefined
                    }
                    onReplyRequest={handleReplyRequest}
                    onChangeSettings={handleChangeSettings}
                    onSendMessage={handleSendMessage}
                  />
                </ErrorBoundary>

                <ErrorBoundary label="QuickRightInspector">
                  <RightInspector
                    toolsRef={setQuickToolsHost}
                    browserDockActive={browserDockOpen}
                    onToggleBrowserDock={browserDockOpen ? closeBrowserDock : openBrowserDock}
                    mode={quickAsideMode}
                    onDetailVisible={setQuickDetailVisible}
                    workerWorkspace={isQuickView ? workerWorkspace : null}
                    onChangeMode={handleChangeQuickAsideMode}
                    state={isQuickView ? coordState : null}
                    session={isQuickView ? activeSession : null}
                    connections={connections}
                    workspacePath={effectiveWorkspacePath}
                    delegationEnabled={delegationSupported}
                    summaryRefreshNonce={summaryRefreshNonce}
                    preferAgentsTab={true}
                    onInterruptAgent={handleInterruptAgent}
                    onOpenSvg={setSvgDocument}
                    onOpenInApp={handleOpenWorkspace}
                    onOpenArtifact={handleOpenArtifact}
                    onOpenChat={handleOpenChatMessage}
                    onOpenV1File={(fileId, name) => void handleOpenV1File(fileId, name)}
                    onFollowUpTask={handleFollowUpTask}
                    onReviewTask={handleReviewTask}
                    onReviewGitChanges={handleReviewGitChanges}
                  />
                </ErrorBoundary>
              </div>
            </RoomStation>
          ) : null}

          {/* Keep-Alive Secondary Pages */}
          <Suspense
            fallback={
              activePage !== "subwake" && activePage !== "quick" ? (
                <div className="cy-page-stage">
                  <div className="cy-boot-screen">
                    <div className="cy-waiting-dots" aria-label={t("app.loading")}>
                      <span />
                      <span />
                      <span />
                    </div>
                  </div>
                </div>
              ) : null
            }
          >
            {ui3dMode || mountedPages.has("skills") ? (
              <RoomStation page="skills" selected={activePage === "skills"} className="cy-page-stage">
                <ErrorBoundary label="SkillsPage">
                  <SkillsPage
                    onShowReferences={showReferences}
                    projects={projects}
                    activeWorkspace={effectiveWorkspacePath}
                    v1Capabilities={v1Capabilities}
                    v1RefreshNonce={extensionsRefreshNonce}
                    importedSkillId={importedSkillId}
                    onSkillLocated={() => setImportedSkillId(null)}
                    onUseSkillInSubwake={(skill, project) => void useSkillInChat("workspace", skill, project)}
                    onUseSkillInQuick={(skill, project) => void useSkillInChat("quick", skill, project)}
                    onOpenSkillImport={() => handleOpenHarnessImport("skills")}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </RoomStation>
            ) : null}

            {ui3dMode || mountedPages.has("plugins") ? (
              <RoomStation page="plugins" selected={activePage === "plugins"} className="cy-page-stage">
                <ErrorBoundary label="PluginsPage">
                  <PluginsPage
                    onShowReferences={showReferences}
                    active={activePage === "plugins"}
                    developerMode={v1PromptInjectionSettings?.developer_mode === true}
                    projects={projects}
                    activeWorkspace={effectiveWorkspacePath}
                    v1RefreshNonce={extensionsRefreshNonce}
                    focusPluginRequest={focusPluginRequest}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </RoomStation>
            ) : null}

            {ui3dMode || mountedPages.has("mcp") ? (
              <RoomStation page="mcp" selected={activePage === "mcp"} className="cy-page-stage">
                <ErrorBoundary label="McpPage">
                  <McpPage
                    onShowReferences={showReferences}
                    v1Capabilities={v1Capabilities}
                    v1RefreshNonce={extensionsRefreshNonce}
                    v1OAuthEvent={v1OAuthEvent}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </RoomStation>
            ) : null}

            {ui3dMode || mountedPages.has("agents") ? (
              <RoomStation page="agents" selected={activePage === "agents"} className="cy-page-stage">
                <ErrorBoundary label="AgentsHooksPage">
                  <AgentsHooksPage
                    onShowReferences={showReferences}
                    focusRoleRequest={focusRoleRequest}
                    projects={projects}
                    activeWorkspace={effectiveWorkspacePath}
                    v1Models={v1Models}
                    v1RefreshNonce={rolesRefreshNonce}
                    onNotify={handlePageNotify}
                    liveCliTurns={liveCliTurns}
                    onStartCliChat={handleStartCliChat}
                    onOpenChat={handleSelectSession}
                    onCancelRun={handleCancelRun}
                  />
                </ErrorBoundary>
              </RoomStation>
            ) : null}

            {ui3dMode || mountedPages.has("automations") ? (
              <RoomStation page="automations" selected={activePage === "automations"} className="cy-page-stage">
                <ErrorBoundary label="ScheduledWorkPage">
                  <WorkPanel
                    variant="page"
                    tab={automationsWorkTab}
                    focusItem={workJump}
                    onFocused={clearWorkJump}
                    active={activePage === "automations" && !browserOccluded}
                    reminders={reminders && activePage === "automations" && !browserOccluded && deliveryJump &&
                      reminderOverview.revision === deliveryRevision
                      ? { ...reminders, deliveryJump, onDeliveryFocused: clearDeliveryJump } : reminders}
                    recurringSupported={recurringSupported}
                    memoryRevisions={memoryRevisions} onOpenMemorySource={openSource}
                    onSelectTab={setAutomationsWorkTab}
                    coordinatorName={coordinatorName}
                    items={workOverview.items}
                    legacyAutomations={legacyAutomations}
                    workLoading={workOverview.loading}
                    workError={workOverview.error}
                    projects={v1Projects}
                    models={v1Models}
                    approvals={v1Approvals}
                    chats={v1Chats}
                    onPickProject={async () => (await handleCreateProject("work"))?.id}
                    onOpenChat={openSource}
                    onClose={() => setActivePage("subwake")}
                    onPlanInChat={
                      proposalsSupported
                        ? () => {
                            handleSelectSession(topChatId);
                            setActivePage("subwake");
                            planWorkInChat();
                          }
                        : undefined
                    }
                    onCreated={workOverview.created}
                    onRefreshWork={workOverview.refresh}
                  />
                </ErrorBoundary>
              </RoomStation>
            ) : null}

            {ui3dMode || mountedPages.has("monitor") ? (
              <RoomStation page="monitor" selected={activePage === "monitor"} className="cy-page-stage">
                <ErrorBoundary label="MonitorPage">
                  <MonitorPage
                    visible={activePage === "monitor"}
                    connected={backendStatus === "running"}
                    sessions={allSessions}
                    connections={connections}
                    v1Runs={v1Runs}
                    v1Tasks={v1Tasks}
                    onLoadMoreTasks={taskHistory.next_cursor ? loadMoreTasks : undefined}
                    loadingMoreTasks={loadingMoreTasks}
                    v1Chats={v1Chats}
                    v1Models={v1Models}
                    capabilitiesByModel={v1CapabilitiesByModel}
                    onSelectSession={handleSelectSession}
                    onOpenChat={handleOpenChatMessage}
                    onOpenModels={() => {
                      setModelsInitialAdding(false);
                      setModelsEditId(null);
                      setModelsOpen(true);
                    }}
                    onV1Refresh={() => refreshV1Snapshot({ startStream: false })}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </RoomStation>
            ) : null}

            {ui3dMode || mountedPages.has("settings") ? (
              <RoomStation page="settings" selected={activePage === "settings"} className="cy-page-stage">
                <ErrorBoundary label="SettingsPage">
                  <SettingsPage
                    returnToQuick={browserQuick}
                    onReturnToChat={() => setActivePage(browserChatPage.current)}
                    {...snowControls}
                    superSmooth={superSmooth}
                    onToggleSuperSmooth={onToggleSuperSmooth}
                    desktopUpdate={desktopUpdate}
                    themePref={themePref}
                    onChangeTheme={setThemePref}
                    chatAppearance={chatAppearance}
                    ui3dMode={ui3dMode}
                    onToggleUi3dMode={handleToggleUi3dMode}
                    prismSettings={prismSettings}
                    onUpdatePrismSettings={handleUpdatePrismSettings}
                    onResetPrismSettings={handleResetPrismSettings}
                    requestedSection={settingsSectionRequest}
                    onDesktopTargetHandled={() => setSettingsSectionRequest(null)}
                    uiScale={uiScale}
                    onChangeUiScale={setUiScale}
                    chatDensity={chatDensity}
                    onChangeChatDensity={setChatDensity}
                    connections={connections}
                    onConnectionsUpdated={() => void refreshV1Snapshot({ startStream: false })}
                    projects={projects}
                    onAddProject={() => handleCreateProject("settings")}
                    onRemoveProject={setRemovingProject}
                    backendReady={backendReady && !streamRecovery.showRetry}
                    backendError={streamRecovery.showRetry ? t("nav.nativeStarting") : backendError}
                    onReconnectBackend={() => void bootstrapBackend()}
                    v1Capabilities={v1Capabilities}
                    v1Models={v1Models}
                    capabilitiesByModel={v1CapabilitiesByModel}
                    v1ChatgptAuth={v1ChatgptAuth}
                    summarySettings={v1SummarySettings}
                    globalPermissions={v1GlobalPermissions}
                    onChangeGlobalPermissions={handleChangeGlobalPermissions}
                    v1IntensitySettings={v1IntensitySettings}
                    onIntensitySettingsSaved={applyIntensitySettings}
                    v1CoordinatorProfile={v1CoordinatorProfile}
                    onCoordinatorProfileSaved={applyCoordinatorProfile}
                    v1OrchestrationSettings={v1OrchestrationSettings}
                    onOrchestrationSettingsSaved={applyOrchestrationSettings}
                    v1PromptInjectionSettings={v1PromptInjectionSettings}
                    onPromptInjectionSettingsSaved={applyPromptInjectionSettings}
                    defaultModelId={v1DefaultModelId}
                    onDefaultModelSaved={setV1DefaultModelId}
                    onModelPreferencesSaved={setV1ModelPreferences}
                    onV1Refresh={() => refreshV1Snapshot({ startStream: false })}
                    onOpenHarnessImport={(tab) => handleOpenHarnessImport(tab || "chats")}
                    onOpenModelsModal={(startAdding, editModelId) => {
                      setModelsInitialAdding(Boolean(startAdding));
                      setModelsEditId(editModelId ?? null);
                      setModelsOpen(true);
                    }}
                    onNotify={handlePageNotify}
                    liveCliTurns={liveCliTurns}
                    onStartCliChat={handleStartCliChat}
                    onOpenChat={handleSelectSession}
                    onCancelRun={handleCancelRun}
                  />
                </ErrorBoundary>
              </RoomStation>
            ) : null}
          </Suspense>

          {ui3dMode || activePage === "browser" ? (
            <RoomStation page="browser" selected={activePage === "browser"} className="cy-page-stage">
              <ErrorBoundary label="BrowserPanel">
                <BrowserPanel
                  active={activePage === "browser"}
                  roomPlacement={ui3dMode ? (roomFocus === "browser" && settledStation === "browser" ? "focused" : "wall") : undefined}
                  occluded={browserOccluded}
                  mode="page"
                  projectId={browserProjectId}
                  projects={projectsById}
                  coordinatorName={coordinatorName}
                  status={builtinBrowserStatus}
                  onStatusChange={setBuiltinBrowserStatus}
                  onSwitchMode={() => {
                    setActivePage(browserChatPage.current);
                    setBrowserDockOpen(true);
                  }}
                />
              </ErrorBoundary>
            </RoomStation>
          ) : null}
          </SpatialRoomStage>

          {activePage !== "browser" && browserDockOpen && (!ui3dMode || roomFocus !== null) ? (
            <ErrorBoundary label="BrowserDock">
              <BrowserPanel
                active={true}
                occluded={browserOccluded}
                mode="dock"
                projectId={browserProjectId}
                projects={projectsById}
                coordinatorName={coordinatorName}
                dockWidth={renderedDockWidth}
                maxDockWidth={Math.max(360, maxDockWidth)}
                onChangeDockWidth={handleChangeBrowserDockWidth}
                status={builtinBrowserStatus}
                onStatusChange={setBuiltinBrowserStatus}
                onSwitchMode={() => {
                  browserDockDismissedRef.current = false;
                  setBrowserDockOpen(false);
                  setActivePage("browser");
                }}
                onCloseDock={closeBrowserDock}
              />
            </ErrorBoundary>
          ) : null}
        </div>
      )}
      </div>

      {christmasMode && (
        <ChristmasSnow
          interactive={snowPlayEnabled}
          density={snowDensity}
          clearCount={snowClearCount}
          light={resolvedTheme === "light" || resolvedTheme === "prism-light"}
          blocked={browserOccluded}
        />
      )}

      {/* Modals */}
      {planWelcomeOpen && <ChatgptPlanWelcome onDismiss={dismissPlanWelcome} />}
      <SummaryModal
        models={nativeModelsList}
        session={summarySession}
        chatId={summarySessionId}
        summaryRefreshNonce={summaryRefreshNonce}
        requesting={false}
        error=""
        onRetry={() => {}}
        onClose={() => setSummarySessionId(null)}
      />

      {branchSource && (
        <BranchChatDialog source={branchSource} onClose={() => setBranchSource(null)}
          onCreated={chat => {
            const original = branchSource.id;
            setBranchSource(null);
            mergeV1ChatRows([{ ...chat, unread: 0, run_state: null }]);
            setQuickSearchQuery("");
            setQuickProjectFilter("");
            setQuickShowArchived(false);
            setOperationError("");
            setMessageJump(null);
            setIsNewQuickDraft(false);
            setSelectedQuickChatId(chat.id);
            setActivePage("quick");
            const id = `branch:${chat.id}`;
            pushToast(t("chat.branchCreated"), "done", {
              id, actionLabel: t("chat.branchReturn"), onAction: () => {
                dismissToast(id);
                handleSelectSession(original);
              },
            });
          }} />
      )}
      {removingProject && (
        <RemoveProjectDialog
          project={removingProject}
          onRemove={handleRemoveProject}
          onCancel={() => setRemovingProject(null)}
        />
      )}
      {usage && (
        <ExtensionUsageDialog usage={usage} onClose={closeUsage} onOpen={({ kind, id }) => {
          if (kind === "chat") {
            setWorkPanel(null);
            handleSelectSession(id);
          } else if (kind === "role") {
            setFocusRoleRequest({ id, nonce: Date.now() });
            setActivePage("agents");
          } else {
            setFocusPluginRequest({ id, nonce: Date.now() });
            setActivePage("plugins");
          }
        }} />
      )}

      <RenameModal
        session={renameSession}
        saving={renameSaving}
        error={renameError}
        onSave={handleSaveRename}
        onClose={() => {
          setRenameSession(null);
          setRenameError("");
        }}
      />

      <CommandPalette
        open={commandOpen}
        drafts={drafts}
        draftsOnly={draftsOnly}
        onChangeDraftsOnly={setDraftsOnly}
        onResumeDraft={resumeDraft}
        plans={workOverview.items}
        projects={projectsById}
        onOpenPlan={openWorkItem}
        sessions={allSessions.filter((s) => !s.archived)}
        coordinatorName={coordinatorName}
        onClose={() => setCommandOpen(false)}
        onSelectSession={handleSelectSession}
        onNavigatePage={selectRailPage}
        developerMode={v1PromptInjectionSettings?.developer_mode}
        onOpenSetting={(target) => {
          setSettingsSectionRequest({ ...target, nonce: Date.now() });
          setActivePage("settings");
        }}
        onSearchHistory={(query) => {
          setHistorySearch({ query });
          setHistoryOpen(true);
        }}
        onNewChat={openStandalone}
        quickActive={isQuickView}
        onNewQuickChat={quickSupported ? handleStartNewQuickChat : undefined}
        onNewProject={() => void handleCreateProject()}
        onOpenGlobal={handleOpenGlobal}
        onOpenHistory={() => setHistoryOpen(true)}
        onOpenModels={() => {
          setModelsInitialAdding(false);
          setModelsEditId(null);
          setModelsOpen(true);
        }}
        onOpenCliWorkers={handleOpenCliSettings}
        onOpenMonitor={() => setActivePage("monitor")}
        onOpenHarnessImport={() => handleOpenHarnessImport("chats")}
        onToggleSidebar={handleToggleSidebar}
        onToggleInspector={toggleInspector}
        onChangeTheme={setThemePref}
      />

      <ErrorBoundary
        label="HarnessImportModal"
        onReset={() => setHarnessImportOpen(false)}
      >
        <HarnessImportModal
          open={harnessImportOpen}
          initialTab={harnessImportTab}
          projects={projects}
          v1Capabilities={v1Capabilities}
          onClose={() => setHarnessImportOpen(false)}
          onImportedChats={(chatIds) => {
            void fetchQuickChats();
            if (chatIds.length > 0) {
              const firstId = chatIds[0];
              setIsNewQuickDraft(false);
              setSelectedQuickChatId(firstId);
              setActivePage("quick");
              void loadChatDetails(firstId);
            }
          }}
          onOpenImportedChat={(chatId) => {
            setIsNewQuickDraft(false);
            setSelectedQuickChatId(chatId);
            setActivePage("quick");
            void loadChatDetails(chatId);
          }}
          onExtensionsImported={(skillId) => {
            if (skillId) setImportedSkillId(skillId);
            void refreshGuard.load("extensions", v1Api.getExtensions, setV1Extensions);
            setExtensionsRefreshNonce((n) => n + 1);
          }}
          onOpenMcpPage={() => setActivePage("mcp")}
          onNotify={handlePageNotify}
        />
      </ErrorBoundary>

      <ErrorBoundary label="HistoryModal" onReset={() => setHistoryOpen(false)}>
        <HistoryModal
          open={historyOpen}
          covered={Boolean(svgDocument || artifactPreview)}
          defaultFor={defaultFor}
          searchRequest={historySearch}
          onOpenSvg={setSvgDocument}
          onOpenPreview={setArtifactPreview}
          onClose={() => setHistoryOpen(false)}
          models={nativeModelsList}
          connections={connections}
          onOpenChat={(chatId, seq) => {
            setHistoryOpen(false);
            handleOpenChatMessage(chatId, seq);
          }}
          onToast={pushToast}
        />
      </ErrorBoundary>

      <ErrorBoundary
        label="ModelsModal"
        onReset={() => {
          setModelsOpen(false);
          setModelsEditId(null);
        }}
      >
        <ModelsModal
          open={modelsOpen}
          initialAdding={modelsInitialAdding}
          initialEditModelId={modelsEditId}
          connections={connections}
          v1Models={v1Models}
          v1ChatgptAuth={v1ChatgptAuth}
          v1Capabilities={v1Capabilities}
          summarySettings={v1SummarySettings}
          onV1Updated={() => refreshV1Snapshot({ startStream: false })}
          onRefreshConnections={() => refreshV1Snapshot({ startStream: false })}
          onClose={() => {
            setModelsOpen(false);
            setModelsEditId(null);
          }}
          onToast={pushToast}
        />
      </ErrorBoundary>

      <ErrorBoundary label="SvgEditorModal" onReset={() => setSvgDocument(null)}>
        <SvgEditorModal
          document={svgDocument}
          onAnnotationSent={handleSvgAnnotationSent}
          onClose={() => setSvgDocument(null)}
          onToast={pushToast}
        />
      </ErrorBoundary>

      <ArtifactPreviewModal
        preview={artifactPreview}
        onClose={() => setArtifactPreview(null)}
      />

      {goalPanel && <ProjectGoalsDialog
        key={goalPanel.goal ?? goalPanel.project}
        feed={goalFeed}
        projects={projects}
        sessions={allSessions.filter(s => !s.archived && s.chat_kind !== "agent" && !s.is_responsibility)}
        selectedSessionId={activeSession?.id ?? null}
        initial={goalPanel.project}
        initialGoal={goalPanel.goal}
        beginChat={beginGoalChat}
        close={() => setGoalPanel(null)}
        openChat={handleSelectSession}
      />}
      <ToastStack
        toasts={toasts}
        onDismiss={dismissToast}
        className={activePage === "quick" ? "in-quick" : activePage === "subwake" ? "in-thread" : undefined}
      />
    </div>
    </ConnectedChatsProvider>
    </DesktopLaunchContext.Provider>
    </ExternalDraftContext.Provider>
  );
}

export default App;
