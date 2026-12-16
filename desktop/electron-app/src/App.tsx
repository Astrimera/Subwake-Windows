import { RemoveProjectDialog, type ProjectRemovalTarget } from "./components/RemoveProjectDialog";
import { removeLocalProject } from "./lib/localProjects";
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AppPageId,
  BuiltinBrowserStatus,
  ChatDensity,
  ChatMessageJump,
  ComposerAttachment,
  CoordinatorState,
  LocalProject,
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
  V1Approval,
  V1Capabilities,
  V1ChatgptAuthStatus,
  V1ChatListRow,
  V1ChatSettings,
  V1CliStatusSnapshot,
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
  V1Role,
  V1Run,
  V1RunState,
  V1StreamStatusPayload,
  V1SummarySettings,
  V1Task,
  V1UncertainCall,
  WindowStateInfo,
} from "./types/protocol";
import { useI18n } from "./i18n";
import {
  desktopBridge,
  hasDesktopBridge,
  makeRequestId,
} from "./lib/ipc";
import { hasV1Feature, v1Api } from "./lib/v1Client";
import {
  normalizeModelIntensity,
  normalizeTaskPrecision,
  pairToLegacyIntensity,
  resolveChatIntensityPair,
} from "./lib/intensity";
import { normalizeOrchestrationSettings } from "./lib/orchestration";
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
  legacyPermissionsToV1,
  mapV1ApprovalToPendingRequest,
  mapV1ChatToSessionSummary,
  mapV1ModelsToConnections,
  mapV1ModelsToNativeList,
  mapV1ProjectToLocal,
  mapV1RunsToAgents,
  mapV1TaskToAgentTask,
  mergeV1InputsMonotonic,
  mergeV1MessagesMonotonic,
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
import { NavRail } from "./components/NavRail";
import { Sidebar, type ProjectSidebarActivity } from "./components/Sidebar";
import { QuickChatSidebar } from "./components/QuickChatSidebar";
import { ChatWorkspace } from "./components/ChatWorkspace";
import { WorkPanel, type WorkPanelTab } from "./components/pages/WorkPanel";
import { useResponsibilities } from "./components/useResponsibilities";
import { WorkProposalCard } from "./components/WorkProposalCard";
import { workApi, type WorkProposal } from "./lib/responsibilities";
import type { StartCliChatOptions } from "./components/pages/CliWorkersPanel";
import { RightInspector } from "./components/RightInspector";
import { SummaryModal } from "./components/SummaryModal";
import { RenameModal } from "./components/RenameModal";
import { CommandPalette } from "./components/CommandPalette";
import { HistoryModal } from "./components/HistoryModal";
import { ModelsModal } from "./components/ModelsModal";
import {
  HarnessImportModal,
  type HarnessImportTab,
} from "./components/HarnessImportModal";
import { ArtifactPreviewModal } from "./components/ArtifactPreviewModal";
import { SvgEditorModal } from "./components/svg/SvgEditorModal";
import { BrowserPanel } from "./components/BrowserPanel";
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
  loadUi3dMode,
  normalizeAccentHex,
  saveAccentColor,
  saveUi3dMode,
} from "./lib/appearanceSettings";
import { ErrorBoundary, ToastStack, type ToastItem, type ToastTone } from "./components/ErrorBoundary";
import { SubwakeMarkLarge, IconAlert, IconRefresh } from "./components/Icons";

const SkillsPage = React.lazy(() =>
  import("./components/pages/SkillsPage").then((m) => ({ default: m.SkillsPage }))
);
const PluginsPage = React.lazy(() =>
  import("./components/pages/PluginsPage").then((m) => ({ default: m.PluginsPage }))
);
const McpPage = React.lazy(() =>
  import("./components/pages/McpPage").then((m) => ({ default: m.McpPage }))
);
const AgentsHooksPage = React.lazy(() =>
  import("./components/pages/AgentsHooksPage").then((m) => ({ default: m.AgentsHooksPage }))
);
const MonitorPage = React.lazy(() =>
  import("./components/pages/MonitorPage").then((m) => ({ default: m.MonitorPage }))
);
const SettingsPage = React.lazy(() =>
  import("./components/pages/SettingsPage").then((m) => ({ default: m.SettingsPage }))
);

type AsideMode = "collapsed" | "normal" | "expanded";

const LS_SESSION = "subwake-dot-session";
const LS_QUICK_SESSION = "subwake-quick-session";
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

const NUMBER_SHORTCUT_PAGES: AppPageId[] = [
  "subwake",
  "quick",
  "skills",
  "plugins",
  "mcp",
  "agents",
  "automations",
  "monitor",
  "browser",
];

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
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
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdateStatus | null>(null);
  const [builtinBrowserStatus, setBuiltinBrowserStatus] = useState<BuiltinBrowserStatus | null>(null);
  const browserProjectRef = useRef<string | null | undefined>(undefined);
  const [browserDockOpen, setBrowserDockOpen] = useState(false);
  const browserDockDismissedRef = useRef(false);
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
        pushToastRef.current?.("检测到网页需要人工验证，已为你打开内置浏览器，请手动完成验证", "info");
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
  const { t } = useI18n();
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
  const [accentColor, setAccentColor] = useState<string>(() => loadAccentColor());
  const [ui3dMode, setUi3dMode] = useState<boolean>(() => loadUi3dMode());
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
  const [settingsSectionRequest, setSettingsSectionRequest] = useState<{
    section:
      | "account"
      | "models"
      | "cli"
      | "intensity"
      | "orchestration"
      | "architecture"
      | "general"
      | "permissions"
      | "projects"
      | "memory";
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

  const handleChangeAccentColor = useCallback((nextHex: string) => {
    const normalized = normalizeAccentHex(nextHex);
    setAccentColor(normalized);
    saveAccentColor(normalized);
  }, []);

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
    setSettingsSectionRequest({ section: "general", nonce: Date.now() });
    setActivePage("settings");
  }, []);

  const handleOpenIntensitySettings = useCallback(() => {
    setSettingsSectionRequest({ section: "intensity", nonce: Date.now() });
    setActivePage("settings");
  }, []);

  const handleOpenCliSettings = useCallback(() => {
    setSettingsSectionRequest({ section: "cli", nonce: Date.now() });
    setActivePage("settings");
  }, []);

  // Layout & Navigation state
  const [activePage, storeActivePage] = useState<AppPageId>(() => {
    const raw = readStringStorage(LS_PAGE, "subwake");
    const migrated = (raw === "codex" ? "quick" : raw) as AppPageId;
    return VALID_PAGES.has(migrated) ? migrated : "subwake";
  });
  const setActivePage = useCallback((next: React.SetStateAction<AppPageId>) => {
    if (roomEnabled.current && typeof next === "string") {
      setRoomFocus(next);
      setRoomNavOpen(false);
    }
    storeActivePage(next);
  }, []);
  const previousRoomPage = useRef(activePage);
  React.useLayoutEffect(() => {
    if (roomEnabled.current && previousRoomPage.current !== activePage) {
      setRoomFocus(activePage);
      setRoomNavOpen(false);
    }
    previousRoomPage.current = activePage;
  }, [activePage]);
  const [mountedPages, setMountedPages] = useState<Set<AppPageId>>(
    () => new Set<AppPageId>(["subwake", activePage])
  );
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const n = Number(readStringStorage(LS_SIDEBAR_W, String(DEFAULT_SIDEBAR_W)));
    return Number.isFinite(n) && n >= 210 && n <= 420 ? n : DEFAULT_SIDEBAR_W;
  });
  const [inspectorWidth, setInspectorWidth] = useState<number>(() => {
    const n = Number(readStringStorage(LS_INSPECTOR_W, String(DEFAULT_INSPECTOR_W)));
    return Number.isFinite(n) && n >= 280 && n <= 620 ? n : DEFAULT_INSPECTOR_W;
  });
  const [draggingHandle, setDraggingHandle] = useState<"sidebar" | "inspector" | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    readStorage<boolean>(LS_SIDEBAR, true)
  );
  const [asideMode, setAsideMode] = useState<AsideMode>(() => {
    const stored = readStringStorage(LS_ASIDE, "normal");
    return stored === "collapsed" || stored === "expanded" ? stored : "normal";
  });
  const [quickAsideMode, setQuickAsideMode] = useState<AsideMode>(() => {
    const stored = readStringStorage(LS_QUICK_ASIDE, "collapsed");
    return stored === "normal" || stored === "expanded" ? stored : "collapsed";
  });
  const [windowState, setWindowState] = useState<WindowStateInfo>({
    maximized: false,
    platform: "win32",
  });

  const [runningAutomationsCount, setRunningAutomationsCount] = useState<number>(0);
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
  const [quickNewTarget, setQuickNewTarget] = useState<NewChatTarget | null>({ kind: "loose" });
  const [quickDraftSettings, setQuickDraftSettings] =
    useState<V1ChatSettings>(defaultV1ChatSettings);
  const [quickSearchQuery, setQuickSearchQuery] = useState<string>("");
  const [quickProjectFilter, setQuickProjectFilter] = useState<string>("");
  const [quickShowArchived, setQuickShowArchived] = useState<boolean>(false);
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
  const responsibilitiesSupported = hasV1Feature(v1Capabilities, "responsibilities");
  const longTermMemorySupported = hasV1Feature(v1Capabilities, "agent_long_term_memory");
  const credentialsSupported = hasV1Feature(v1Capabilities, "agent_credentials");
  const proposalsSupported = hasV1Feature(v1Capabilities, "responsibility_proposals");
  const delegationSupported = hasV1Feature(v1Capabilities, "three_tier_delegation");
  const singleProjectManager = hasV1Feature(v1Capabilities, "project_manager_chat");
  const unlimitedRunSteps = hasV1Feature(v1Capabilities, "unlimited_run_steps");
  const [workPanel, setWorkPanel] = useState<{ tab: WorkPanelTab; proposal?: WorkProposal } | null>(null);
  const [automationsWorkTab, setAutomationsWorkTab] = useState<WorkPanelTab>("work");
  const workPanelOpener = useRef<HTMLElement | null>(null);
  const [coordinatorAsideMode, setCoordinatorAsideMode] = useState<AsideMode>("collapsed");
  const [topChatId, setTopChatId] = useState<string>("top");
  const [v1Projects, setV1Projects] = useState<V1Project[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [removingProject, setRemovingProject] = useState<ProjectRemovalTarget | null>(null);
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
  }, []);
  const [localProjects, setLocalProjects] = useState<LocalProject[]>([]);
  const [savedChats, setV1Chats] = useState<V1ChatListRow[]>([]);
  // Cached pages and late chat events can outlive a project registration.
  const v1Chats = useMemo(() => savedChats.filter((chat) =>
    !chat.project_id || projectsById.has(chat.project_id)
  ), [savedChats, projectsById]);
  const [v1Runs, setV1Runs] = useState<V1Run[]>([]);
  const [v1Tasks, setV1Tasks] = useState<V1Task[]>([]);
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
    if (topTitle && topTitle !== "Your Subwake") {
      return topTitle;
    }
    return null;
  }, [topChatId, v1Chats, v1CoordinatorProfile?.name]);
  const coordinatorNameRef = useRef<string | null>(null);
  coordinatorNameRef.current = coordinatorName;
  const [v1Models, setV1Models] = useState<V1Model[]>([]);
  const [v1ModelPreferences, setV1ModelPreferences] = useState<(string | null)[]>([]);
  const [v1ChatgptAuth, setV1ChatgptAuth] = useState<V1ChatgptAuthStatus | null>(null);
  const [v1CapabilitiesByModel, setV1CapabilitiesByModel] = useState<
    Record<string, V1ModelCapabilities>
  >({});
  const [v1SummarySettings, setV1SummarySettings] = useState<V1SummarySettings | null>(null);
  const [v1Extensions, setV1Extensions] = useState<V1ExtensionsCatalog | null>(null);
  const [v1Roles, setV1Roles] = useState<V1Role[]>([]);
  const [v1CliWorkers, setV1CliWorkers] = useState<V1AcpWorker[]>([]);
  const [liveCliTurns, setLiveCliTurns] = useState<Record<string, V1CliStatusSnapshot>>({});

  const refreshCliWorkersState = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    try {
      const res = await workApi.acpWorkers();
      if (Array.isArray(res?.items)) {
        setV1CliWorkers(res.items);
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

  // Per-chat caches (messages, input receipts, optimistic sends, files, streaming deltas, recovery calls, recent events)
  const [messagesByChat, setMessagesByChat] = useState<Record<string, V1Message[]>>({});
  const messagesByChatRef = useRef<Record<string, V1Message[]>>({});
  messagesByChatRef.current = messagesByChat;
  const [hasOlderMessagesByChat, setHasOlderMessagesByChat] = useState<Record<string, boolean>>({});
  const [loadingOlderChatId, setLoadingOlderChatId] = useState<string | null>(null);
  const [inputsByChat, setInputsByChat] = useState<Record<string, V1InputReceipt[]>>({});
  const [optimisticMessagesByChat, setOptimisticMessagesByChat] = useState<
    Record<string, OptimisticUserMessage[]>
  >({});
  const optimisticMessagesRef = useRef<Record<string, OptimisticUserMessage[]>>({});
  optimisticMessagesRef.current = optimisticMessagesByChat;
  const chatTimelineGenRef = useRef<Map<string, number>>(new Map());
  const prevSseStateRef = useRef<V1StreamStatusPayload["state"]>("disconnected");
  const [messageJump, setMessageJump] = useState<ChatMessageJump | null>(null);
  const messageJumpNonce = useRef(0);
  const [modelStartedByRun, setModelStartedByRun] = useState<Record<string, number>>({});
  const [modelRetryingByRun, setModelRetryingByRun] = useState<
    Record<string, { attempt: number; maxAttempts?: number; waitMs?: number; reason?: string }>
  >({});
  const [filesById, setFilesById] = useState<Record<string, V1File>>({});
  const [streamingDeltasByRun, setStreamingDeltasByRun] = useState<StreamingDeltaMap>({});
  const streamingDeltasRef = useRef<StreamingDeltaMap>({});
  const settledStreamKeysByChatRef = useRef<Map<string, Map<number, string>>>(new Map());
  const updateStreamingDeltas = useCallback(
    (updater: (prev: StreamingDeltaMap) => StreamingDeltaMap) => {
      const next = updater(streamingDeltasRef.current);
      if (next === streamingDeltasRef.current) return;
      streamingDeltasRef.current = next;
      setStreamingDeltasByRun(next);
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
  const [recoveryCallsByRun, setRecoveryCallsByRun] = useState<Record<string, V1UncertainCall[]>>(
    {}
  );
  const [recentEvents, setRecentEvents] = useState<SessionEvent[]>([]);

  // Refresh nonces driven by SSE events
  const [summaryRefreshNonce, setSummaryRefreshNonce] = useState<number>(0);
  const [extensionsRefreshNonce, setExtensionsRefreshNonce] = useState<number>(0);
  const [qqBridgeRefreshNonce, setQqBridgeRefreshNonce] = useState<number>(0);
  const [focusPluginRequest, setFocusPluginRequest] = useState<{
    id: string;
    nonce: number;
  } | null>(null);
  const [rolesRefreshNonce, setRolesRefreshNonce] = useState<number>(0);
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
  const [draftSettings, setDraftSettings] = useState<V1ChatSettings>(defaultV1ChatSettings);
  const [pollError, setPollError] = useState<string>("");
  const [operationError, setOperationError] = useState<string>("");

  // Modals & overlays
  const [commandOpen, setCommandOpen] = useState<boolean>(false);
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const [modelsOpen, setModelsOpen] = useState<boolean>(false);
  const [modelsInitialAdding, setModelsInitialAdding] = useState<boolean>(false);
  const [modelsEditId, setModelsEditId] = useState<string | null>(null);
  const [summarySessionId, setSummarySessionId] = useState<string | null>(null);
  const [renameSession, setRenameSession] = useState<SessionSummary | null>(null);
  const [renameSaving, setRenameSaving] = useState<boolean>(false);
  const [renameError, setRenameError] = useState<string>("");
  const [artifactPreview, setArtifactPreview] = useState<(MediaPreview & { file_id?: string }) | null>(
    null
  );
  const [svgDocument, setSvgDocument] = useState<SvgDocumentRef | null>(null);

  // Toasts
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const pushToast = useCallback((message: string, tone: ToastTone = "info") => {
    const id = makeRequestId();
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    const timer = setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
      toastTimers.current.delete(id);
    }, 3600);
    toastTimers.current.set(id, timer);
  }, []);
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
      pushToast(msg, tone === "success" ? "done" : tone);
    },
    [pushToast]
  );

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimers.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    return () => {
      for (const timer of toastTimers.current.values()) clearTimeout(timer);
      toastTimers.current.clear();
    };
  }, []);

  // Persist active page & Keep-Alive mount
  useEffect(() => {
    setMountedPages((prev) => {
      if (prev.has(activePage)) return prev;
      const next = new Set(prev);
      next.add(activePage);
      return next;
    });
    try {
      localStorage.setItem(LS_PAGE, activePage);
    } catch {
      // ignore
    }
  }, [activePage]);

  // Apply theme, UI scale & chat density
  useEffect(() => {
    const apply = () => {
      const next = resolveTheme(themePref, prismSettings.tone);
      setResolvedTheme(next);
      document.documentElement.dataset.theme = next;
    };
    apply();
    try {
      localStorage.setItem(LS_THEME, themePref);
    } catch {
      // ignore
    }
    if (themePref !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themePref, prismSettings.tone]);

  useEffect(() => {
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

  // Resizable split-pane drag controller
  const startPaneResize = useCallback(
    (which: "sidebar" | "inspector", event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startX = event.clientX;
      const initialW = which === "sidebar" ? sidebarWidth : inspectorWidth;
      setDraggingHandle(which);
      document.body.classList.add("cy-is-resizing");

      const onMove = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX;
        if (which === "sidebar") {
          const next = Math.max(210, Math.min(420, Math.round(initialW + dx)));
          setSidebarWidth(next);
          try {
            localStorage.setItem(LS_SIDEBAR_W, String(next));
          } catch {
            // ignore
          }
        } else {
          const next = Math.max(280, Math.min(620, Math.round(initialW - dx)));
          setInspectorWidth(next);
          try {
            localStorage.setItem(LS_INSPECTOR_W, String(next));
          } catch {
            // ignore
          }
        }
      };

      const onUp = () => {
        setDraggingHandle(null);
        document.body.classList.remove("cy-is-resizing");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [sidebarWidth, inspectorWidth]
  );

  const handleToggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LS_SIDEBAR, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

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

  // Automations running badge subscription
  useEffect(() => {
    if (!bridgeAvailable) return;
    let active = true;
    const countRunning = (list: Array<{ lastStatus?: string }>) =>
      list.filter((item) => item.lastStatus === "running").length;
    void desktopBridge
      .listAutomations()
      .then((list) => {
        if (active && Array.isArray(list)) {
          setRunningAutomationsCount(countRunning(list));
        }
      })
      .catch(() => {});
    const offAuto = desktopBridge.onAutomationsUpdated((list) => {
      if (Array.isArray(list)) {
        setRunningAutomationsCount(countRunning(list));
      }
    });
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
          setActivePage(target);
        }
      }
    });
  }, [bridgeAvailable]);

  // Window state & native Electron menu subscriptions
  const createProjectRef = useRef<(() => Promise<void>) | null>(null);
  const activePageRef = useRef<AppPageId>(activePage);
  activePageRef.current = activePage;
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
      else if (cmd === "open-automations") setActivePage("automations");
      else if (cmd === "open-settings") setActivePage("settings");
      else if (cmd === "open-models") {
        setModelsInitialAdding(false);
        setModelsEditId(null);
        setModelsOpen(true);
      } else if (cmd === "open-history") setHistoryOpen(true);
      else if (cmd === "command-palette") setCommandOpen((v) => !v);
      else if (cmd === "toggle-sidebar") handleToggleSidebar();
      else if (cmd === "toggle-workspace") {
        if (activePageRef.current === "quick") {
          setQuickAsideMode((prev) => {
            const next: AsideMode = prev === "collapsed" ? "normal" : "collapsed";
            try {
              localStorage.setItem(LS_QUICK_ASIDE, next);
            } catch {
              // ignore
            }
            return next;
          });
        } else {
          setAsideMode((prev) => {
            const next: AsideMode = prev === "collapsed" ? "normal" : "collapsed";
            try {
              localStorage.setItem(LS_ASIDE, next);
            } catch {
              // ignore
            }
            return next;
          });
        }
      } else if (cmd === "new-project") {
        setActivePage("subwake");
        void createProjectRef.current?.();
      } else if (cmd === "new-chat") {
        setActivePage("subwake");
        setIsNewDraft(true);
        setSelectedSessionId(null);
        setNewTarget({ kind: "loose" });
      }
    });
    return () => {
      active = false;
      offWindow();
      offMenu();
    };
  }, [bridgeAvailable, handleToggleSidebar]);

  /* ============================================================================
   * Rust v1 Backend Bootstrap, Snapshot Sync & SSE Event Engine
   * ========================================================================== */

  const lastSeqRef = useRef<number>(0);
  const modelPreferenceSeqRef = useRef(0);
  const activeChatIdRef = useRef<string | null>(null);
  const v1CapabilitiesRef = useRef<V1Capabilities | null>(null);
  v1CapabilitiesRef.current = v1Capabilities;

  const loadModelCapabilities = useCallback(
    async (models: V1Model[], caps: V1Capabilities | null) => {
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
      setV1CapabilitiesByModel(next);
    },
    []
  );

  const refreshModelCatalog = useCallback(async () => {
    const { models = [] } = await v1Api.listModels();
    setV1Models(models);
    void loadModelCapabilities(models, v1CapabilitiesRef.current);
    return models;
  }, [loadModelCapabilities]);

  const mergeV1ChatRows = useCallback((incoming: V1ChatListRow[]) => {
    setV1Chats((prev) => {
      const map = new Map(prev.map((c) => [c.id, c]));
      for (const row of incoming) map.set(row.id, row);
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

  const syncChatTimeline = useCallback(
    async (chatId: string) => {
      if (!chatId) return;
      const gen = (chatTimelineGenRef.current.get(chatId) || 0) + 1;
      chatTimelineGenRef.current.set(chatId, gen);
      try {
        const [msgRes, inpRes] = await Promise.all([
          v1Api.getChatMessages(chatId, { limit: 200 }),
          v1Api.getChatInputs(chatId, { limit: 200 }),
        ]);
        const incomingMessages = msgRes.messages || [];
        const incomingInputs = inpRes.inputs || [];
        setMessagesByChat((prev) => ({
          ...prev,
          [chatId]: mergeV1MessagesMonotonic(prev[chatId], incomingMessages),
        }));
        setInputsByChat((prev) => ({
          ...prev,
          [chatId]: mergeV1InputsMonotonic(prev[chatId], incomingInputs),
        }));
        pruneConfirmedOptimistic(chatId, incomingMessages, incomingInputs);
        pruneSettledStreamingDeltas(chatId, incomingMessages);
      } catch {
        // Ignore transient background refresh failures; next event or retry will resync
      }
    },
    [pruneConfirmedOptimistic, pruneSettledStreamingDeltas]
  );

  const loadChatDetails = useCallback(
    async (chatId: string) => {
      if (!chatId) return;
      const gen = (chatTimelineGenRef.current.get(chatId) || 0) + 1;
      chatTimelineGenRef.current.set(chatId, gen);
      const PAGE_SIZE = 300;
      const countVisible = (list: V1Message[]) =>
        list.reduce((acc, m) => {
          if (m.item.type === "user") return acc + 1;
          if (m.item.type === "assistant" && (m.item.text || "").trim().length > 0) return acc + 1;
          return acc;
        }, 0);
      try {
        const [msgRes, inpRes, fileRes, runRes] = await Promise.all([
          v1Api.getChatMessages(chatId, { limit: PAGE_SIZE }),
          v1Api.getChatInputs(chatId, { limit: 200 }),
          v1Api.listChatFiles(chatId, { limit: 200 }),
          v1Api.getChatRuns(chatId, { limit: 30 }),
        ]);
        let collected = msgRes.messages || [];
        let lastBatch = collected;
        let visibleCount = countVisible(collected);
        let pagesFetched = 1;
        // Chats with dense tool/notice logs (e.g. Coordinator) can spend most of a 300-row
        // page on invisible rows; prefetch up to 2 older pages so recent dialogue is rich.
        while (
          lastBatch.length >= PAGE_SIZE &&
          visibleCount < 40 &&
          pagesFetched < 3 &&
          chatTimelineGenRef.current.get(chatId) === gen
        ) {
          const oldestSeq = collected[0]?.seq;
          if (typeof oldestSeq !== "number" || oldestSeq <= 1) break;
          const olderRes = await v1Api.getChatMessages(chatId, {
            before: oldestSeq,
            limit: PAGE_SIZE,
          });
          lastBatch = olderRes.messages || [];
          if (lastBatch.length === 0) break;
          collected = mergeV1MessagesMonotonic(collected, lastBatch);
          visibleCount = countVisible(collected);
          pagesFetched += 1;
        }
        const incomingMessages = collected;
        const incomingInputs = inpRes.inputs || [];
        const prevOldest = messagesByChatRef.current[chatId]?.[0]?.seq;
        const newOldest = incomingMessages[0]?.seq;
        const hasMore = lastBatch.length >= PAGE_SIZE;
        setMessagesByChat((prev) => ({
          ...prev,
          [chatId]: mergeV1MessagesMonotonic(prev[chatId], incomingMessages),
        }));
        setHasOlderMessagesByChat((prev) => {
          if (prev[chatId] === false && typeof prevOldest === "number" && (typeof newOldest !== "number" || newOldest >= prevOldest)) {
            return prev;
          }
          return { ...prev, [chatId]: hasMore };
        });
        setInputsByChat((prev) => ({
          ...prev,
          [chatId]: mergeV1InputsMonotonic(prev[chatId], incomingInputs),
        }));
        pruneConfirmedOptimistic(chatId, incomingMessages, incomingInputs);
        pruneSettledStreamingDeltas(chatId, incomingMessages);
        if (fileRes.files?.length) {
          setFilesById((prev) => {
            const next = { ...prev };
            for (const f of fileRes.files) next[f.id] = f;
            return next;
          });
        }
        if (runRes.runs?.length) {
          setV1Runs((prev) => {
            const map = new Map(prev.map((r) => [r.id, r]));
            for (const r of runRes.runs) map.set(r.id, r);
            return [...map.values()].sort((a, b) => b.updated_at - a.updated_at);
          });
          const needsRec = runRes.runs.find((r) => r.state === "needs_recovery");
          if (needsRec) {
            void v1Api
              .getRunRecovery(needsRec.id)
              .then((rec) =>
                setRecoveryCallsByRun((prev) => ({ ...prev, [needsRec.id]: rec.calls || [] }))
              )
              .catch(() => {});
          }
        }
        setPollError("");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/chat not found/i.test(message) && chatId !== "top" && chatId !== topChatId) {
          setSelectedSessionId((prev) => (prev === chatId ? topChatId || "top" : prev));
          setSelectedQuickChatId((prev) => (prev === chatId ? null : prev));
          setPollError("");
          return;
        }
        setPollError(message);
      }
    },
    [pruneConfirmedOptimistic, pruneSettledStreamingDeltas, topChatId]
  );

  const handleLoadOlderMessages = useCallback(async (chatId: string) => {
    if (!chatId || loadingOlderChatId === chatId) return;
    const existing = messagesByChatRef.current[chatId] || [];
    let cursor = existing[0]?.seq;
    if (typeof cursor !== "number" || cursor <= 1) {
      setHasOlderMessagesByChat((prev) => ({ ...prev, [chatId]: false }));
      return;
    }
    setLoadingOlderChatId(chatId);
    const PAGE_SIZE = 300;
    try {
      let added: V1Message[] = [];
      let visibleAdded = 0;
      let hasMore = false;
      for (let page = 0; page < 3; page += 1) {
        const res = await v1Api.getChatMessages(chatId, { before: cursor, limit: PAGE_SIZE });
        const batch = res.messages || [];
        hasMore = batch.length >= PAGE_SIZE;
        if (batch.length === 0) {
          hasMore = false;
          break;
        }
        added = mergeV1MessagesMonotonic(added, batch);
        visibleAdded += batch.filter(
          (m) =>
            m.item.type === "user" ||
            (m.item.type === "assistant" && (m.item.text || "").trim().length > 0)
        ).length;
        const nextCursor = batch[0]?.seq;
        if (typeof nextCursor !== "number" || nextCursor >= cursor || nextCursor <= 1) {
          hasMore = false;
          break;
        }
        cursor = nextCursor;
        if (!hasMore || visibleAdded >= 20) break;
      }
      if (added.length > 0) {
        setMessagesByChat((prev) => ({
          ...prev,
          [chatId]: mergeV1MessagesMonotonic(prev[chatId], added),
        }));
      }
      setHasOlderMessagesByChat((prev) => ({ ...prev, [chatId]: hasMore }));
    } catch (err) {
      setPollError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlderChatId((prev) => (prev === chatId ? null : prev));
    }
  }, [loadingOlderChatId]);

  const refreshV1Snapshot = useCallback(
    async (options?: { startStream?: boolean }) => {
      if (!bridgeAvailable) return;
      try {
        const revision = projectRevision.current;
        const [capsRes, snapRes, extRes, rolesRes] = await Promise.allSettled([
          v1Api.capabilities(),
          v1Api.state(),
          v1Api.getExtensions(),
          v1Api.listRoles(),
        ]);

        let resolvedCaps = v1CapabilitiesRef.current;
        if (capsRes.status === "fulfilled") {
          resolvedCaps = capsRes.value;
          setV1Capabilities(capsRes.value);
        }

        if (extRes.status === "fulfilled") {
          setV1Extensions(extRes.value);
        }
        if (rolesRes.status === "fulfilled") {
          setV1Roles(rolesRes.value.roles || []);
        }
        if (hasV1Feature(resolvedCaps, "chatgpt_auth")) {
          void v1Api.getChatgptAuth().then(setV1ChatgptAuth).catch(() => {});
        } else {
          setV1ChatgptAuth(null);
        }

        if (snapRes.status === "fulfilled") {
          const snap = snapRes.value;
          const prevSeq = lastSeqRef.current;
          const snapCursor = snap.cursor || 0;
          lastSeqRef.current = Math.max(prevSeq, snapCursor);
          setTopChatId(snap.top_chat_id || "top");
          if (revision === projectRevision.current) {
            setV1Projects(snap.projects || []);
            setProjectsLoaded(true);
          }
          mergeV1ChatRows(snap.chats || []);
          setV1Tasks(snap.tasks || []);
          setV1Runs(snap.runs || []);
          setV1Approvals(snap.approvals || []);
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
          if (snap.coordinator_profile && typeof snap.coordinator_profile.name === "string") {
            applyCoordinatorProfile(snap.coordinator_profile);
          } else if (typeof snap.coordinator_name === "string" && snap.coordinator_name.trim()) {
            applyCoordinatorProfile({
              name: snap.coordinator_name.trim(),
              configured_at: 0,
              revision: 0,
            });
          }
          setV1Models(snap.models || []);
          setV1SummarySettings(snap.summary_settings || null);
          if (snap.cursor >= modelPreferenceSeqRef.current) {
            modelPreferenceSeqRef.current = snap.cursor;
            setV1ModelPreferences(snap.model_preferences ?? []);
          }
          setSidebarError("");
          setPollError("");

          void loadModelCapabilities(snap.models || [], resolvedCaps);

          setSelectedSessionId((prev) => prev || snap.top_chat_id || null);
          // If snapshot advanced past our SSE cursor, reconcile active chat so skipped SSE events never drop messages
          if (snapCursor > prevSeq && activeChatIdRef.current) {
            void syncChatTimeline(activeChatIdRef.current);
          }
          // Load recovery calls for any run currently in needs_recovery
          for (const run of snap.runs || []) {
            if (run.state === "needs_recovery") {
              void v1Api
                .getRunRecovery(run.id)
                .then((rec) =>
                  setRecoveryCallsByRun((prev) => ({ ...prev, [run.id]: rec.calls || [] }))
                )
                .catch(() => {});
            }
          }

          if (options?.startStream) {
            void desktopBridge.v1StreamStart(snap.cursor || 0).catch(() => {});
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
    [applyCoordinatorProfile, applyGlobalPermissions, applyIntensitySettings, applyOrchestrationSettings, bridgeAvailable, loadModelCapabilities, mergeV1ChatRows, syncChatTimeline]
  );

  const bootstrapBackend = useCallback(async () => {
    if (!bridgeAvailable) {
      setBackendBooting(false);
      setBackendError(t("app.noBridge"));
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
        setBackendError(result.error || t("app.backendOffline"));
      }
    } catch (error) {
      setBackendReady(false);
      setBackendError(error instanceof Error ? error.message : String(error));
    } finally {
      setBackendBooting(false);
    }
  }, [bridgeAvailable, refreshV1Snapshot, t]);

  useEffect(() => {
    void bootstrapBackend();
  }, [bootstrapBackend]);

  // Fetch Quick Chat list via GET /chats?mode=quick
  const fetchQuickChats = useCallback(
    async (opts?: { cursor?: string | null; append?: boolean }) => {
      if (!bridgeAvailable || !backendReady || !hasV1Feature(v1CapabilitiesRef.current, "quick_chat")) return;
      const request = ++quickRequestSeq.current;
      const isAppend = Boolean(opts?.append && opts?.cursor);
      if (isAppend) setLoadingMoreQuick(true);
      try {
        const res = await v1Api.listChats({
          mode: "quick",
          project:
            quickProjectFilter && quickProjectFilter !== "__standalone__"
              ? quickProjectFilter
              : undefined,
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
          setSidebarError(error instanceof Error ? error.message : String(error));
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

  activeChatIdRef.current = activeChat?.id || null;

  useEffect(() => {
    if (!projectsLoaded) return;
    const removed = (target: NewChatTarget | null) =>
      target?.kind === "project" && target.projectId && !projectsById.has(target.projectId);
    if (removed(newTarget)) {
      setNewTarget({ kind: "loose" });
      setDraftSettings(defaultV1ChatSettings(v1IntensitySettings));
      setIsNewDraft(false);
      if (isNewDraft) setSelectedSessionId(topChatId);
    }
    if (removed(quickNewTarget)) {
      setQuickNewTarget({ kind: "loose" });
      setQuickDraftSettings(defaultV1ChatSettings(v1IntensitySettings));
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

  // Load messages/inputs/files whenever selected chat changes
  useEffect(() => {
    if (!backendReady || !activeChat?.id) return;
    void loadChatDetails(activeChat.id);
  }, [backendReady, activeChat?.id, loadChatDetails]);

  // SSE Real-Time Event Loop (all documented v1 event kinds + resync)
  useEffect(() => {
    if (!bridgeAvailable || !backendReady) return;

    const offStatus = desktopBridge.onV1StreamStatus((status) => {
      const prevState = prevSseStateRef.current;
      prevSseStateRef.current = status.state;
      setSseStatus(status);
      if (status.state === "resync") {
        // Clear stale streaming buffers and recover from fresh snapshot
        updateStreamingDeltas(() => ({}));
        setModelStartedByRun({});
        setModelRetryingByRun({});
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
        void syncChatTimeline(activeChatIdRef.current);
      }
    });

    const offEvent = desktopBridge.onV1Event((ev: V1Event) => {
      if (typeof ev.seq === "number" && ev.seq <= lastSeqRef.current) {
        return;
      }
      if (typeof ev.seq === "number") {
        lastSeqRef.current = ev.seq;
      }

      // Track recent timeline events (skip high-frequency ephemeral streaming chunks)
      const isEphemeral =
        (ev as unknown as { ephemeral?: boolean }).ephemeral === true ||
        ev.kind === "model.delta" ||
        ev.kind === "model.reasoning" ||
        ev.kind === "model.retrying" ||
        ev.kind === "turn.diff" ||
        ev.kind === "model.preempted" ||
        ev.kind === "cli.status";
      if (!isEphemeral) {
        setRecentEvents((prev) => [
          ...prev.slice(-119),
          {
            seq: ev.seq,
            session_id: ev.chat_id || topChatId,
            kind: ev.kind,
            text: ev.kind === "delegation.reported"
              ? t("delegation.reported")
              : ev.kind === "delegation.delivered"
                ? t(ev.data.wake_run_id ? "delegation.queued" : "delegation.recorded")
                : formatEventText(ev),
            created: ev.created_at / 1000,
          },
        ]);
      }

      const activeId = activeChatIdRef.current;

      switch (ev.kind) {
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
              [runId]: { attempt, maxAttempts, waitMs, reason },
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
              })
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
              })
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
          void v1Api
            .listChats({ limit: 200 })
            .then((r) => mergeV1ChatRows(r.chats || []))
            .catch(() => {});
          break;
        }

        case "message.appended": {
          if (ev.chat_id && ev.chat_id === activeId) {
            void syncChatTimeline(ev.chat_id);
          }
          void v1Api
            .listChats({ limit: 200 })
            .then((r) => mergeV1ChatRows(r.chats || []))
            .catch(() => {});
          break;
        }

        case "input.accepted":
        case "input.applied": {
          if (ev.chat_id && ev.chat_id === activeId) {
            void syncChatTimeline(ev.chat_id);
          }
          break;
        }

        case "run.queued":
        case "run.steered":
        case "run.state":
        case "run.model_selected":
        case "run.recovered":
        case "run.recovery_resolved":
        case "tool.started":
        case "tool.completed": {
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
                    return { ...r, state: eventState };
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
            void v1Api
              .getRun(ev.run_id)
              .then((run) => {
                setV1Runs((prev) => {
                  const map = new Map(prev.map((r) => [r.id, r]));
                  if ((map.get(run.id)?.updated_at ?? 0) <= run.updated_at) map.set(run.id, run);
                  return [...map.values()].sort((a, b) => b.updated_at - a.updated_at);
                });
                if (run.state === "failed" || run.state === "cancelled") {
                  updateStreamingDeltas((prev) => clearAllStreamingDeltasForRun(prev, run.id));
                } else if (run.state !== "running") {
                  updateStreamingDeltas((prev) => clearUnsettledStreamingDeltasForRun(prev, run.id));
                  if (run.state === "succeeded" && run.chat_id === activeChatIdRef.current) {
                    void syncChatTimeline(run.chat_id);
                  }
                }
                if (!isV1RunActive(run.state)) {
                  setRecoveryCallsByRun((prev) => {
                    if (!prev[run.id]) return prev;
                    const next = { ...prev };
                    delete next[run.id];
                    return next;
                  });
                  // Background desktop notifications on completion or failure
                  if (!document.hasFocus() || document.hidden) {
                    const coordDisplay = coordinatorNameRef.current;
                    if (run.state === "failed" && run.error) {
                      void desktopBridge
                        .sendNotification({
                          title: coordDisplay
                            ? t("notifications.errorTitleNamed", { name: coordDisplay })
                            : t("notifications.errorTitle"),
                          body: t("notifications.errorBody", {
                            title:
                              run.chat_id === topChatId && coordDisplay
                                ? coordDisplay
                                : run.chat_id,
                            error: run.error,
                          }),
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
                          sessionId: run.chat_id,
                          page: "subwake",
                        });
                      })
                        .catch(() => {});
                    }
                  }
                } else if (run.state === "needs_recovery") {
                  void v1Api
                    .getRunRecovery(run.id)
                    .then((rec) =>
                      setRecoveryCallsByRun((prev) => ({ ...prev, [run.id]: rec.calls || [] }))
                    )
                    .catch(() => {});
                } else if (ev.kind === "run.recovery_resolved") {
                  setRecoveryCallsByRun((prev) => {
                    const next = { ...prev };
                    delete next[run.id];
                    return next;
                  });
                }
              })
              .catch(() => {});
          }
          if (
            ev.chat_id &&
            ev.chat_id === activeId &&
            (ev.kind === "tool.completed" || ev.kind === "run.steered" || ev.kind === "run.queued")
          ) {
            void syncChatTimeline(ev.chat_id);
          }
          void v1Api
            .listChats({ limit: 200 })
            .then((r) => mergeV1ChatRows(r.chats || []))
            .catch(() => {});
          break;
        }

        case "permissions.changed": {
          const { permissions, revision, full_access } = ev.data;
          if (permissions && typeof revision === "number") {
            applyGlobalPermissions({ permissions: permissions as V1Permissions, revision,
              full_access: typeof full_access === "boolean" ? full_access : undefined });
          }
          break;
        }

        case "approval.requested":
        case "approval.resolved": {
          void v1Api
            .listApprovals(true)
            .then((res) => setV1Approvals(res.approvals || []))
            .catch(() => {});
          if (ev.kind === "approval.requested" && (!document.hasFocus() || document.hidden)) {
            const coordDisplay = coordinatorNameRef.current;
            void desktopBridge
              .sendNotification({
                title: coordDisplay
                  ? t("notifications.approvalTitleNamed", { name: coordDisplay })
                  : t("notifications.approvalTitle"),
                body: t("notifications.approvalBody", {
                  title:
                    (ev.chat_id === topChatId && coordDisplay) ||
                    ev.chat_id ||
                    coordDisplay ||
                    "Subwake",
                }),
                sessionId: ev.chat_id || undefined,
                page: "subwake",
                urgent: true,
              })
              .catch(() => {});
          }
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
          const id = ev.chat_id;
          if (id) {
            void v1Api.getChat(id).then((chat) => {
              setV1Chats(prev => {
                const prior = prev.find(c => c.id === id);
                const row = { unread: prior?.unread ?? 0, run_state: prior?.run_state ?? null, ...chat };
                return [...prev.filter(c => c.id !== id), row].sort((a, b) => b.updated_at - a.updated_at);
              });
              if (ev.kind === "chat.created" && chat.kind === "project" && chat.project_id) {
                setV1Projects((prev) =>
                  prev.map((p) =>
                    p.id === chat.project_id && !p.manager_chat_id
                      ? { ...p, manager_chat_id: chat.id }
                      : p
                  )
                );
              }
            }).catch(() => {});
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
          void v1Api
            .listTasks({ limit: 200 })
            .then((r) => setV1Tasks(r.tasks || []))
            .catch(() => {});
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
          setRolesRefreshNonce((n) => n + 1);
          void refreshCliWorkersState();
          break;
        }

        case "summary.settings": {
          void v1Api
            .getSummarySettings()
            .then((s) => setV1SummarySettings(s))
            .catch(() => {});
          break;
        }

        case "auth.chatgpt_changed": {
          void v1Api
            .getChatgptAuth()
            .then((auth) => setV1ChatgptAuth(auth))
            .catch(() => {});
          const quotaOnly =
            ev.data?.quota_updated_at != null &&
            ev.data?.model_count == null &&
            ev.data?.account_id == null &&
            ev.data?.active_account_id == null &&
            ev.data?.status !== "disconnected";
          if (!quotaOnly) {
            void refreshModelCatalog().catch(() => {});
          }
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
          void v1Api
            .getExtensions()
            .then((ext) => setV1Extensions(ext))
            .catch(() => {});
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
          void v1Api
            .listRoles()
            .then((r) => setV1Roles(r.roles || []))
            .catch(() => {});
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
  }, [applyCoordinatorProfile, applyGlobalPermissions, applyIntensitySettings, applyOrchestrationSettings, bridgeAvailable, backendReady, forgetProject, reloadProjects, loadChatDetails, mergeV1ChatRows, pushToast, recordSettledStreamKey, refreshModelCatalog, refreshV1Snapshot, syncChatTimeline, t, topChatId, updateStreamingDeltas]);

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
        mapV1ChatToSessionSummary(c, projectsById, runsByChatId, v1Tasks, v1IntensitySettings)
      ),
    [v1Chats, projectsById, runsByChatId, v1Tasks, v1IntensitySettings]
  );

  // Workspace chats (mode="workspace" or omitted on 0.2.x backends)
  const sessions = useMemo<SessionSummary[]>(
    () =>
      allSessions.filter((s) =>
        (s.mode || "workspace") !== "quick" && !s.archived &&
        (!s.project_id || projectsById.has(s.project_id)) &&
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
        (s) => s.mode === "quick" && s.chat_kind !== "agent" && !s.is_responsibility
      ),
    [allSessions]
  );

  const activeSession = useMemo(() => {
    if (!activeChat) return null;
    if (isQuickView && isNewQuickDraft) return null;
    if (!isQuickView && isNewDraft) return null;
    return allSessions.find((s) => s.id === activeChat.id) || null;
  }, [isQuickView, isNewQuickDraft, isNewDraft, activeChat, allSessions]);

  const globalChatActive = activePage === "subwake" && activeSession?.id === topChatId;
  const isCoordinatorChat = responsibilitiesSupported && globalChatActive;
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
  const activeAsideMode = globalChatActive ? coordinatorAsideMode : asideMode;

  useEffect(() => {
    setWorkPanel(null);
    if (!globalChatActive) setCoordinatorAsideMode("collapsed");
  }, [globalChatActive, activeSession?.id]);

  const changeActiveAside = useCallback((mode: AsideMode) => {
    if (mode === "collapsed") {
      setWorkPanel(null);
    }
    if (globalChatActive) {
      setCoordinatorAsideMode(mode);
    } else {
      handleChangeAsideMode(mode);
    }
  }, [globalChatActive, handleChangeAsideMode]);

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
    setSubwakePrefill({ text: t("workChat.beginPrompt"), nonce: Date.now() });
  }

  const activeChatRun = useMemo<V1Run | null>(() => {
    if (!activeChat) return null;
    return selectV1ChatRun(runsByChatId.get(activeChat.id) || []);
  }, [activeChat, runsByChatId]);

  const activeRecoveryCalls = useMemo<V1UncertainCall[]>(() => {
    if (!activeChatRun || activeChatRun.state !== "needs_recovery") return [];
    return recoveryCallsByRun[activeChatRun.id] || [];
  }, [activeChatRun, recoveryCallsByRun]);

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

  const coordState = useMemo<CoordinatorState | null>(() => {
    if (!backendReady) return null;
    const cid = activeChat?.id || null;
    const activeDeltas = selectActiveStreamingDeltas(streamingDeltasByRun, activeChatRun, cid);
    const settledKeys = cid ? settledStreamKeysByChatRef.current.get(cid) ?? null : null;
    const role = delegationRole(activeChat);
    const supervisor = delegationSupported && (role === "coordinator" || role === "manager");
    const history = cid ? messagesByChat[cid] || [] : [];
    const targetMessage = messageJump?.chatId === cid ? messageJump.message : undefined;

    const messages = cid
      ? buildV1ConversationMessages({
          chatId: cid,
          messages: targetMessage && !history.some((message) => message.seq === targetMessage.seq)
            ? [targetMessage, ...history] : history,
          inputs: inputsByChat[cid] || [],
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
      ? recentEvents.filter((e) => visibleChatIds.has(e.session_id))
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
              retrying: Boolean(modelRetryingByRun[activeChatRun.id]),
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
    singleProjectManager,
    messageJump,
    modelStartedByRun,
    modelRetryingByRun,
    streamingDeltasByRun,
    messagesByChat,
    inputsByChat,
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
    if (activeChat?.project_id) {
      return projectsById.get(activeChat.project_id)?.root || "";
    }
    if (activeNewTarget?.kind === "project") return activeNewTarget.cwd;
    return "";
  }, [activeChat, projectsById, activeNewTarget]);

  const installedPluginsForComposer = useMemo(
    () =>
      (v1Extensions?.plugins || []).map((p) => ({
        id: p.id,
        name: p.name,
        displayName: p.name,
      })),
    [v1Extensions]
  );

  // Visibility-aware read receipt tracking (`PATCH /chats/{id} { read_through }`)
  const readAckRef = useRef<{ chatId: string; seq: number; pending: boolean }>({
    chatId: "",
    seq: 0,
    pending: false,
  });

  useEffect(() => {
    const hasBlockingModal =
      commandOpen ||
      historyOpen ||
      modelsOpen ||
      harnessImportOpen ||
      Boolean(summarySessionId) ||
      Boolean(renameSession) ||
      Boolean(artifactPreview) ||
      Boolean(svgDocument);

    if (
      !backendReady ||
      (activePage !== "subwake" && activePage !== "quick") ||
      !activeChat ||
      hasBlockingModal
    ) {
      return;
    }

    const chatMsgs = messagesByChat[activeChat.id] || [];
    const maxMsgSeq = chatMsgs.reduce((max, m) => (m.seq > max ? m.seq : max), 0);
    if (maxMsgSeq <= activeChat.read_seq) return;

    const cid = activeChat.id;
    let cancelled = false;
    const tryAck = async () => {
      if (cancelled || document.visibilityState !== "visible" || !document.hasFocus()) return;
      if (
        readAckRef.current.pending ||
        (readAckRef.current.chatId === cid && readAckRef.current.seq >= maxMsgSeq)
      ) {
        return;
      }
      readAckRef.current = { chatId: cid, seq: maxMsgSeq, pending: true };
      try {
        const updated = await v1Api.patchChat(cid, { read_through: maxMsgSeq });
        readAckRef.current.pending = false;
        setV1Chats((prev) =>
          prev.map((c) =>
            c.id === cid ? { ...c, read_seq: updated.read_seq, unread: 0 } : c
          )
        );
      } catch {
        readAckRef.current.pending = false;
      }
    };

    void tryAck();
    const onVisible = () => void tryAck();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [
    backendReady,
    activePage,
    activeChat,
    messagesByChat,
    commandOpen,
    historyOpen,
    modelsOpen,
    harnessImportOpen,
    summarySessionId,
    renameSession,
    artifactPreview,
    svgDocument,
  ]);

  // Global keyboard shortcuts
  useEffect(() => {
    const hasOpenModal =
      historyOpen ||
      modelsOpen ||
      Boolean(summarySessionId) ||
      Boolean(renameSession) ||
      Boolean(artifactPreview) ||
      Boolean(svgDocument);

    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || hasOpenModal) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        setCommandOpen((prev) => !prev);
      } else if (key === ",") {
        e.preventDefault();
        setActivePage("settings");
      } else if (!e.shiftKey && !e.altKey && key >= "1" && key <= "8") {
        const target = NUMBER_SHORTCUT_PAGES[Number(key) - 1];
        if (target) {
          e.preventDefault();
          setActivePage(target);
        }
      } else if (key === "b") {
        e.preventDefault();
        handleToggleSidebar();
      } else if (key === "n" && !e.shiftKey) {
        const tag = (document.activeElement as HTMLElement | null)?.tagName;
        if (tag !== "INPUT" && tag !== "TEXTAREA") {
          e.preventDefault();
          setActivePage("subwake");
          setIsNewDraft(true);
          setSelectedSessionId(null);
          setNewTarget({ kind: "loose" });
        }
      } else if (key === "j" || (key === "e" && e.shiftKey)) {
        e.preventDefault();
        changeActiveAside(activeAsideMode === "collapsed" ? "normal" : "collapsed");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeAsideMode,
    changeActiveAside,
    handleToggleSidebar,
    historyOpen,
    modelsOpen,
    harnessImportOpen,
    summarySessionId,
    renameSession,
    artifactPreview,
    svgDocument,
  ]);

  /* ============================================================================
   * User Actions (Rust v1 Native Operations)
   * ========================================================================== */

  const handleSelectSession = useCallback(
    (id: string) => {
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
        .catch(() => {
          setIsNewDraft(false);
          setSelectedSessionId(id);
          setActivePage("subwake");
        });
    },
    [chatsById, loadChatDetails, mergeV1ChatRows]
  );

  selectSessionRef.current = handleSelectSession;

  const handleOpenChatMessage = useCallback((chatId: string, seq?: number) => {
    handleSelectSession(chatId);
    if (seq == null) return;
    const nonce = ++messageJumpNonce.current;
    setMessageJump({ chatId, seq, nonce });
    void v1Api.getChatMessages(chatId, { before: seq + 1, limit: 1 })
      .then(({ messages }) => {
        const message = messages.find((entry) => entry.seq === seq);
        setMessageJump((current) => current?.nonce === nonce ? { ...current, message } : current);
      })
      .catch(() => {});
  }, [handleSelectSession]);

  const handleStartNewChat = useCallback((target: NewChatTarget) => {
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
  }, [chatsById, projectsById, v1Projects, handleSelectSession]);

  const handleStartNewQuickChat = useCallback((target?: NewChatTarget) => {
    setOperationError("");
    setIsNewQuickDraft(true);
    setSelectedQuickChatId(null);
    setQuickNewTarget(target || { kind: "loose" });
    setActivePage("quick");
  }, []);

  const handleOpenHarnessImport = useCallback((initialTab: HarnessImportTab = "chats") => {
    setHarnessImportTab(initialTab);
    setHarnessImportOpen(true);
  }, []);

  const handleCreateProject = useCallback(async (mode: "workspace" | "quick" | "work" = "workspace") => {
    if (!bridgeAvailable) return;
    try {
      const picked = await desktopBridge.pickFolder();
      if (picked.canceled || !picked.path) return;
      const cwd = picked.path;
      const label = picked.label || basename(cwd);
      const saved = await v1Api.createProject(label, cwd);
      projectRevision.current++;
      setV1Projects((prev) => {
        const exists = prev.some((p) => p.id === saved.id);
        return exists ? prev.map((p) => (p.id === saved.id ? saved : p)) : [...prev, saved];
      });
      const target: NewChatTarget = { kind: "project", projectId: saved.id, cwd: saved.root, label: saved.title };
      if (mode === "work") return saved;
      if (mode === "quick") handleStartNewQuickChat(target);
      else {
        setActivePage("subwake");
        handleStartNewChat(target);
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
  }, [bridgeAvailable, handleStartNewChat, handleStartNewQuickChat, pushToast]);

  createProjectRef.current = async () => { await handleCreateProject(); };

  const handleRemoveProject = async (project: ProjectRemovalTarget) => {
    if (project.id) {
      if (!hasV1Feature(v1Capabilities, "project_removal")) {
        throw new Error(t("sidebar.projectRemoveUnsupported"));
      }
      // A rejected removal must leave both the server and local list intact.
      await v1Api.removeProject(project.id, project.cwd);
      forgetProject(project.id);
    }
    setLocalProjects(await removeLocalProject(project.cwd));
    setRemovingProject(null);
    pushToast(t("sidebar.projectRemoved", { name: project.label }), "done");
  };

  const handleReviewGitChanges = useCallback((prompt: string) => {
    setWorkPanel(null);
    setSubwakePrefill({ text: prompt, nonce: Date.now() });
    setActivePage("subwake");
  }, []);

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
      setV1Chats((prev) =>
        prev.map((c) => (c.id === chatId ? { ...c, archived } : c))
      );
      try {
        await v1Api.patchChat(chatId, { archived });
        if (archived && selectedQuickChatId === chatId && !quickShowArchived) {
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
    [pushToast, quickShowArchived, selectedQuickChatId]
  );

  const handleQuickRename = useCallback(
    async (chatId: string, title: string) => {
      try {
        const updated = await v1Api.patchChat(chatId, { title });
        setV1Chats((prev) =>
          prev.map((c) => (c.id === chatId ? { ...c, title: updated.title } : c))
        );
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [pushToast]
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
        setV1Runs((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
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
        const approvalId =
          typeof body.approval_id === "string"
            ? body.approval_id
            : typeof body.id === "string"
              ? body.id
              : "";
        if (!approvalId) {
          throw new Error("Missing approval ID");
        }
        const decision = body.decision;
        let payload:
          | { decision: "approve" }
          | { decision: "deny" }
          | { decision: "answer"; answer: string };
        if (decision === "answer" || typeof body.answer === "string") {
          payload = { decision: "answer", answer: String(body.answer || "") };
        } else if (decision === "deny") {
          payload = { decision: "deny" };
        } else if (decision === "approve") {
          payload = { decision: "approve" };
        } else if (body.answers && typeof body.answers === "object") {
          const vals = Object.values(body.answers as Record<string, unknown>)
            .map((v) => String(v || "").trim())
            .filter(Boolean);
          payload = { decision: "answer", answer: vals.join("\n") };
        } else {
          payload = { decision: "approve" };
        }

        const run = await v1Api.resolveApproval(approvalId, payload);
        setV1Approvals((prev) => prev.filter((a) => a.id !== approvalId));
        setV1Runs((prev) => {
          const map = new Map(prev.map((r) => [r.id, r]));
          map.set(run.id, run);
          return [...map.values()].sort((a, b) => b.updated_at - a.updated_at);
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setOperationError(msg);
        pushToast(msg, "error");
        throw error;
      }
    },
    [pushToast]
  );

  const handleResolveRecovery = useCallback(
    async (runId: string, callId: string, action: "skip" | "retry") => {
      try {
        const run = await v1Api.resolveRunRecovery(runId, callId, action);
        setV1Runs((prev) => prev.map((r) => (r.id === run.id ? run : r)));
        const remaining = await v1Api.getRunRecovery(runId).catch(() => ({ calls: [] }));
        setRecoveryCallsByRun((prev) => ({ ...prev, [runId]: remaining.calls || [] }));
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [pushToast]
  );

  const handleInterruptAgent = useCallback(
    async (_threadId: string, turnId: string) => {
      if (turnId) {
        await handleCancelRun(turnId);
      }
    },
    [handleCancelRun]
  );

  const handleOpenV1File = useCallback(
    async (fileId: string, fallbackName?: string) => {
      try {
        let meta = filesById[fileId];
        if (!meta) {
          meta = await v1Api.getFileMeta(fileId);
          setFilesById((prev) => ({ ...prev, [meta.id]: meta }));
        }
        const kind = classifyFileKind(meta);
        if (kind === "svg") {
          setSvgDocument({
            file_id: meta.id,
            session_id: meta.chat_id,
            name: meta.name || fallbackName,
            workspace_path: meta.workspace_path,
          });
          return;
        }
        const content = await v1Api.readFileContent(meta.id);
        if (content.dataUrl || content.text !== undefined) {
          setArtifactPreview({
            file_id: meta.id,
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
        await v1Api.openFile(meta.id, false, effectiveWorkspacePath || null);
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [effectiveWorkspacePath, filesById, pushToast]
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
    async (taskId: string, text: string) => {
      const run = await v1Api.followUpTask(taskId, {
        request_id: makeRequestId(),
        input: { text, files: [] },
      });
      setV1Runs((prev) => {
        const map = new Map(prev.map((r) => [r.id, r]));
        map.set(run.id, run);
        return [...map.values()].sort((a, b) => b.updated_at - a.updated_at);
      });
      pushToast(t("v1.taskFollowUpSend"), "done");
    },
    [pushToast, t]
  );

  const handleReviewTask = useCallback(
    async (taskId: string, expectedRunId: string, note: string) => {
      const updated = await v1Api.reviewTask(taskId, expectedRunId, note);
      setV1Tasks((prev) => prev.map((tk) => (tk.id === updated.id ? updated : tk)));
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

  const handleStartCliChat = useCallback(
    async (opts: StartCliChatOptions) => {
      setOperationError("");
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

      const worker = v1CliWorkers.find((w) => w.id === opts.workerId);
      const workerLabel = opts.workerName || worker?.name || "外部 CLI";
      const projLabel =
        opts.projectLabel ||
        (projectId ? projectsById.get(projectId)?.title : null) ||
        null;
      const promptTrimmed = opts.prompt?.trim() || "";
      const defaultTitle =
        opts.title?.trim() ||
        (promptTrimmed
          ? `${workerLabel} · ${promptTrimmed.slice(0, 36)}`
          : projLabel
            ? `${workerLabel} · ${projLabel}`
            : `${workerLabel} 对话`);

      const initialSettings: V1ChatSettings = {
        ...defaultV1ChatSettings(v1IntensitySettings),
        agent_mode: "subwake",
        acp_worker_id: opts.workerId,
        ...(opts.readOnly ? { collaboration_mode: "plan" as const } : {}),
      };
      const settings = prepareV1SettingsForWire(initialSettings);
      const savedChat = await v1Api.createChat({
        title: defaultTitle,
        project_id: projectId,
        settings,
        mode: "workspace",
      });

      mergeV1ChatRows([
        {
          ...savedChat,
          unread: 0,
          run_state: null,
        },
      ]);
      setIsNewDraft(false);
      setSelectedSessionId(savedChat.id);
      setActivePage("subwake");

      if (promptTrimmed) {
        const reqId = makeRequestId();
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
          setV1Runs((prev) => {
            const map = new Map(prev.map((r) => [r.id, r]));
            map.set(run.id, run);
            return [...map.values()].sort((a, b) => b.updated_at - a.updated_at);
          });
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
          throw err;
        }
      }
      void loadChatDetails(savedChat.id);
      pushToast(
        promptTrimmed ? `已通过 ${workerLabel} 启动任务` : `已打开 ${workerLabel} 对话`,
        "done"
      );
    },
    [
      loadChatDetails,
      mergeV1ChatRows,
      prepareV1SettingsForWire,
      projectsById,
      pushToast,
      v1CliWorkers,
      v1IntensitySettings,
      v1Projects,
    ]
  );

  // Persist complete V1ChatSettings object (always preserving role_id!)
  const handleChangeV1Settings = useCallback(
    async (nextSettings: V1ChatSettings) => {
      const resolvedPair = resolveChatIntensityPair(nextSettings, v1IntensitySettings);
      const normalizedSettings: V1ChatSettings = {
        ...nextSettings,
        model_id:
          resolveV1ModelReference(v1Models, nextSettings.model_id)?.id ?? nextSettings.model_id,
        service_tier: normalizeChatgptServiceTier(nextSettings.service_tier ?? null),
        task_intensity: normalizeTaskIntensity(
          nextSettings.task_intensity ??
            pairToLegacyIntensity(resolvedPair.modelIntensity, resolvedPair.taskPrecision)
        ),
        model_intensity: resolvedPair.modelIntensity,
        task_precision: resolvedPair.taskPrecision,
      };
      if (!activeChat) {
        if (isQuickView) {
          setQuickDraftSettings(normalizedSettings);
        } else {
          setDraftSettings(normalizedSettings);
        }
        return;
      }
      saveLocalChatExtras(activeChat.id, {
        service_tier: normalizedSettings.service_tier ?? null,
        task_intensity: normalizedSettings.task_intensity ?? "standard",
        model_intensity: normalizedSettings.model_intensity ?? resolvedPair.modelIntensity,
        task_precision: normalizedSettings.task_precision ?? resolvedPair.taskPrecision,
      });
      const prevSettings = activeChat.settings;
      setV1Chats((prev) =>
        prev.map((c) =>
          c.id === activeChat.id ? { ...c, settings: normalizedSettings } : c
        )
      );
      try {
        const wireSettings = prepareV1SettingsForWire(normalizedSettings);
        const updated = await v1Api.patchChat(activeChat.id, { settings: wireSettings });
        const mergedPair = resolveChatIntensityPair(
          {
            model_intensity:
              updated.settings.model_intensity ?? normalizedSettings.model_intensity ?? null,
            task_precision:
              updated.settings.task_precision ?? normalizedSettings.task_precision ?? null,
            task_intensity:
              updated.settings.task_intensity ?? normalizedSettings.task_intensity ?? null,
          },
          v1IntensitySettings
        );
        const mergedSettings: V1ChatSettings = {
          ...updated.settings,
          service_tier:
            updated.settings.service_tier !== undefined
              ? normalizeChatgptServiceTier(updated.settings.service_tier)
              : normalizedSettings.service_tier ?? null,
          task_intensity: normalizeTaskIntensity(
            updated.settings.task_intensity ??
              normalizedSettings.task_intensity ??
              pairToLegacyIntensity(mergedPair.modelIntensity, mergedPair.taskPrecision)
          ),
          model_intensity: mergedPair.modelIntensity,
          task_precision: mergedPair.taskPrecision,
        };
        setV1Chats((prev) =>
          prev.map((c) => (c.id === activeChat.id ? { ...c, settings: mergedSettings } : c))
        );
        // If a run is active and model/effort changed, live-switch the run too!
        if (
          canSteerV1Run(activeChatRun) &&
          normalizedSettings.model_id &&
          (normalizedSettings.model_id !== prevSettings.model_id ||
            normalizedSettings.effort !== prevSettings.effort)
        ) {
          const updatedRun = await v1Api.setRunModel(
            activeChatRun.id,
            normalizedSettings.model_id,
            normalizedSettings.effort
          );
          setV1Runs((prev) => prev.map((r) => (r.id === updatedRun.id ? updatedRun : r)));
        }
      } catch (error) {
        setV1Chats((prev) =>
          prev.map((c) => (c.id === activeChat.id ? { ...c, settings: prevSettings } : c))
        );
        const msg = error instanceof Error ? error.message : String(error);
        setOperationError(msg);
        pushToast(msg, "error");
      }
    },
    [
      activeChat,
      activeChatRun,
      isQuickView,
      prepareV1SettingsForWire,
      pushToast,
      v1IntensitySettings,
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
        service_tier: normalizeChatgptServiceTier(base.service_tier ?? null),
        task_intensity: normalizeTaskIntensity(base.task_intensity ?? "standard"),
        model_intensity: basePair.modelIntensity,
        task_precision: basePair.taskPrecision,
        permissions: { ...base.permissions },
        skills: [...(base.skills || [])],
        mcp_servers: [...(base.mcp_servers || [])],
        plugins: [...(base.plugins || [])],
      };
      if (typeof patch.model === "string") {
        next.model_id = patch.model || null;
        const targetModel =
          (next.model_id ? resolveV1ModelReference(v1Models, next.model_id) : v1Models[0]) || null;
        if (!targetModel || targetModel.spec.auth !== "chatgpt") {
          next.service_tier = null;
        }
      }
      if ("effort" in patch) {
        next.effort = typeof patch.effort === "string" && patch.effort ? patch.effort : null;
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
      await handleChangeV1Settings(next);
    },
    [activeChat, activeDraftSettings, handleChangeV1Settings, v1IntensitySettings, v1Models]
  );

  const useSkillInChat = useCallback(async (mode: "workspace" | "quick", skill: V1Skill, project?: V1Project) => {
    const prompt = { text: `Use skill "${skill.name}": `, nonce: Date.now() };
    const target: NewChatTarget = project
      ? { kind: "project", projectId: project.id, cwd: project.root, label: project.title }
      : { kind: "loose" };
    const withSkill = (settings: V1ChatSettings) => project ? settings : {
      ...settings, skills: [...new Set([...settings.skills, skill.id])],
    };
    if (mode === "quick") {
      handleStartNewQuickChat(target);
      setQuickDraftSettings(withSkill(defaultV1ChatSettings(v1IntensitySettings)));
      setQuickPrefill(prompt);
    } else {
      if (project && activeChat?.project_id !== project.id) {
        handleStartNewChat(target);
        setDraftSettings(defaultV1ChatSettings(v1IntensitySettings));
      } else if (!project) {
        await handleChangeV1Settings(withSkill(activeChat?.settings || draftSettings));
      }
      setWorkPanel(null);
      setSubwakePrefill(prompt);
      setActivePage("subwake");
    }
  }, [activeChat, draftSettings, handleChangeV1Settings, handleStartNewChat, handleStartNewQuickChat, v1IntensitySettings]);

  const resolveSendModel = useCallback(
    async (reference: string | null | undefined) => {
      const selected = reference === "subwake-unconfigured" ? null : reference;
      // Check the current catalog before translating an older slug or rejecting a missing ID.
      const catalog =
        !v1Models.length || (selected && !v1Models.some((model) => model.id === selected))
          ? await refreshModelCatalog()
          : v1Models;
      const model = selected ? resolveV1ModelReference(catalog, selected) : catalog[0];
      if (!model) {
        throw new Error(t(selected ? "chat.modelReselectError" : "chat.noConfiguredModelError"));
      }
      return model;
    },
    [refreshModelCatalog, t, v1Models]
  );

  // Idempotent message submission (upload files -> steer active run OR submit new run)
  const pendingDraft = useRef<{ key: string; chatId: string } | null>(null);
  const pendingMessages = useRef(new Map<string, {
    identity: string;
    requestId: string;
    targetRun: string | null;
    uploads: Map<string, string>;
    model: string | null;
    effort: string | null;
    maxSteps?: number;
    modelRejected?: boolean;
  }>());
  const handleSendMessage = useCallback(
    async (payload: {
      text: string;
      attachments: ComposerAttachment[];
      input: Array<Record<string, unknown>>;
      model: string;
      effort: string;
      taskIntensity: TaskIntensity;
      modelIntensity: ModelIntensity;
      taskPrecision: TaskPrecision;
      permissions: PermissionSelection;
    }) => {
      setOperationError("");
      if (restoredSelection && !activeChat) throw new Error(t("app.loading"));
      let chatId = activeChat?.id || null;
      const targetForDraft = isQuickView ? quickNewTarget : newTarget;
      const settingsForDraft = isQuickView ? quickDraftSettings : draftSettings;
      const identity = JSON.stringify([payload.text, payload.attachments.map((a) => a.id)]);
      const draftKey = activeChat ? null : JSON.stringify([isQuickView, targetForDraft, identity]);
      if (!chatId && draftKey && pendingDraft.current?.key === draftKey) {
        chatId = pendingDraft.current.chatId;
      }

      let pending = chatId ? pendingMessages.current.get(chatId) : undefined;
      if (pending?.identity !== identity) pending = undefined;
      const retrying = !!pending && !pending.modelRejected;
      const targetRun = activeChat && canSteerV1Run(activeChatRun)
        ? activeChatRun.id
        : null;
      const boundCliWorkerId =
        activeChat?.settings?.acp_worker_id || settingsForDraft.acp_worker_id || null;
      const resolvedModel = retrying || targetRun
        ? undefined
        : boundCliWorkerId
          ? await resolveSendModel(payload.model).catch(() => undefined)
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

      if (!chatId || (!activeChat && pending?.modelRejected)) {
        // Resolve project_id if drafting inside a project
        let projectId: string | null = null;
        if (!chatId && targetForDraft?.kind === "project") {
          const byId = targetForDraft.projectId
            ? v1Projects.find((p) => p.id === targetForDraft.projectId)
            : null;
          const byRoot = v1Projects.find(
            (p) => normalizePath(p.root) === normalizePath(targetForDraft.cwd)
          );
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
        const resolvedModelIntensity = normalizeModelIntensity(payload.modelIntensity);
        const resolvedTaskPrecision = normalizeTaskPrecision(payload.taskPrecision);
        const initialSettings: V1ChatSettings = {
          ...settingsForDraft,
          model_id: resolvedModel?.id ?? null,
          effort: resolvedEffort,
          service_tier: resolvedTier,
          task_intensity: normalizeTaskIntensity(
            payload.taskIntensity ??
              pairToLegacyIntensity(resolvedModelIntensity, resolvedTaskPrecision)
          ),
          model_intensity: resolvedModelIntensity,
          task_precision: resolvedTaskPrecision,
        };
        const settings = prepareV1SettingsForWire(initialSettings);
        const savedChat = await (chatId
          ? v1Api.patchChat(chatId, { settings })
          : v1Api.createChat({
              title: payload.text.trim().slice(0, 60) || undefined,
              project_id: projectId,
              settings,
              mode: isQuickView ? "quick" : "workspace",
            })
        ).catch(handleModelRejection);
        chatId = savedChat.id;
        saveLocalChatExtras(chatId, {
          service_tier: resolvedTier,
          task_intensity: normalizeTaskIntensity(payload.taskIntensity),
          model_intensity: resolvedModelIntensity,
          task_precision: resolvedTaskPrecision,
        });
        mergeV1ChatRows([
          {
            ...savedChat,
            settings: {
              ...savedChat.settings,
              service_tier: savedChat.settings.service_tier ?? resolvedTier,
              task_intensity:
                savedChat.settings.task_intensity ??
                normalizeTaskIntensity(payload.taskIntensity),
              model_intensity:
                savedChat.settings.model_intensity ?? resolvedModelIntensity,
              task_precision:
                savedChat.settings.task_precision ?? resolvedTaskPrecision,
            },
            unread: 0,
            run_state: null,
          },
        ]);
        if (projectId && !isQuickView && savedChat.kind === "project") {
          setV1Projects((prev) =>
            prev.map((p) =>
              p.id === projectId && !p.manager_chat_id
                ? { ...p, manager_chat_id: savedChat.id }
                : p
            )
          );
        }
        if (draftKey) pendingDraft.current = { key: draftKey, chatId };
      }

      if (!pending || pending.modelRejected) {
        pending = {
          identity,
          requestId: makeRequestId(),
          uploads: pending?.uploads ?? new Map(),
          model: resolvedModel?.id ?? null,
          effort: resolvedEffort,
          maxSteps: unlimitedRunSteps ? undefined : intensityToMaxSteps(payload.taskIntensity),
          targetRun,
        };
        pendingMessages.current.set(chatId, pending);
      }

      const targetChatId = chatId;
      const optimisticEntry: OptimisticUserMessage = {
        request_id: pending.requestId,
        chat_id: targetChatId,
        text: payload.text,
        attachments:
          payload.attachments.length > 0
            ? payload.attachments.map((att, idx) => ({
                index: idx,
                name: att.name,
                kind: classifyFileKind({ name: att.name, media_type: att.kind === "image" ? "image/*" : undefined }),
                bytes: att.size,
                workspace_path: att.path ?? null,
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

      let run: V1Run;
      try {
        const fileIds: string[] = [];
        for (const attachment of payload.attachments) {
          let fileId = pending.uploads.get(attachment.id);
          if (!fileId) {
            const uploaded = attachment.path
              ? await v1Api.uploadLocalFile(targetChatId, attachment.path)
              : attachment.dataUrl
                ? await v1Api.uploadChatFile(targetChatId, attachment.name || "attachment.png", stripDataUrlBase64(attachment.dataUrl))
                : null;
            if (!uploaded) throw new Error("Attachment contents are unavailable");
            fileId = uploaded.id;
            pending.uploads.set(attachment.id, fileId);
            setFilesById((prev) => ({ ...prev, [uploaded.id]: uploaded }));
          }
          fileIds.push(fileId);
        }
        const input = { text: payload.text, files: fileIds };
        run = pending.targetRun
          ? await v1Api.steerRun(pending.targetRun, pending.requestId, input)
          : await v1Api.submitRun(targetChatId, {
              request_id: pending.requestId,
              input,
              model_id: pending.model,
              effort: pending.effort,
              max_steps: pending.maxSteps,
            }).catch(handleModelRejection);
      } catch (err) {
        removeOptimistic();
        throw err;
      }

      if (pendingMessages.current.get(targetChatId) === pending) pendingMessages.current.delete(targetChatId);
      if (draftKey && pendingDraft.current?.key === draftKey) {
        pendingDraft.current = null;
        if (isQuickView) {
          setIsNewQuickDraft(false);
          setSelectedQuickChatId(targetChatId);
        } else {
          setIsNewDraft(false);
          setSelectedSessionId(targetChatId);
        }
      }
      setV1Runs((prev) => {
        const map = new Map(prev.map((r) => [r.id, r]));
        map.set(run.id, run);
        return [...map.values()].sort((a, b) => b.updated_at - a.updated_at);
      });
      void loadChatDetails(targetChatId);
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
      resolveSendModel,
      restoredSelection,
      syncChatTimeline,
      t,
      unlimitedRunSteps,
      v1CapabilitiesByModel,
      v1Projects,
    ]
  );

  const handleSendSvgAnnotation = useCallback(
    async (text: string) => {
      const chatId = activeChat?.id || topChatId;
      const runs = runsByChatId.get(chatId) || [];
      const running = selectV1ChatRun(runs);
      const reqId = makeRequestId();
      const optimisticEntry: OptimisticUserMessage = {
        request_id: reqId,
        chat_id: chatId,
        text,
        created_at: Date.now(),
      };
      setOptimisticMessagesByChat((prev) => ({
        ...prev,
        [chatId]: [...(prev[chatId] || []), optimisticEntry],
      }));
      try {
        if (canSteerV1Run(running)) {
          await v1Api.steerRun(running.id, reqId, { text, files: [] });
        } else {
          const boundCliWorkerId = activeChat?.settings?.acp_worker_id || null;
          const model = boundCliWorkerId
            ? await resolveSendModel(activeChat?.settings?.model_id).catch(() => undefined)
            : await resolveSendModel(activeChat?.settings?.model_id);
          await v1Api.submitRun(chatId, {
            request_id: reqId,
            input: { text, files: [] },
            ...(model ? { model_id: model.id } : {}),
            effort: activeChat?.settings?.effort || null,
          });
        }
      } catch (err) {
        setOptimisticMessagesByChat((prev) => {
          const list = prev[chatId];
          if (!list) return prev;
          const nextList = list.filter((item) => item.request_id !== reqId);
          const next = { ...prev };
          if (nextList.length === 0) delete next[chatId];
          else next[chatId] = nextList;
          return next;
        });
        throw err;
      }
      void loadChatDetails(chatId);
      window.setTimeout(() => {
        if (optimisticMessagesRef.current[chatId]?.some((item) => item.request_id === reqId)) {
          void syncChatTimeline(chatId);
        }
      }, 450);
    },
    [activeChat, loadChatDetails, resolveSendModel, runsByChatId, syncChatTimeline, topChatId]
  );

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

  useEffect(() => {
    if (!bridgeAvailable) return;
    void desktopBridge
      .setTrayStatus({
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
    const role = delegationRole(activeChat);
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
    : sseStatus.state === "reconnecting"
      ? "recovering"
      : "running";

  const isPrismTheme = resolvedTheme === "prism" || resolvedTheme === "prism-light";

  const browserOccluded =
    !backendReady ||
    commandOpen ||
    modelsOpen ||
    historyOpen ||
    harnessImportOpen ||
    Boolean(summarySessionId) ||
    Boolean(renameSession) ||
    Boolean(svgDocument) ||
    Boolean(artifactPreview) ||
    titlebarPopoverOpen ||
    (ui3dMode && (!roomFocus || settledStation !== roomFocus || roomNavOpen));

  const browserPaneMounted = backendReady && (activePage === "browser" || browserDockOpen);
  useEffect(() => {
    if (!bridgeAvailable) return;
    if (!browserPaneMounted) {
      void desktopBridge.setBuiltinBrowserViewport({ visible: false }).catch(() => {});
    }
  }, [bridgeAvailable, browserPaneMounted]);

  return (
    <div className="cy-app-root">
      {isPrismTheme && !ui3dMode ? (
        <PrismAtmosphere
          tone={prismSettings.tone}
          effectStyle={prismSettings.effectStyle}
          config={getActivePrismToneConfig(prismSettings)}
        />
      ) : null}
      <TitleBar
        sidebarOpen={activePage === "subwake" ? sidebarOpen : false}
        onToggleSidebar={() => {
          if (activePage !== "subwake") {
            setActivePage("subwake");
            if (!sidebarOpen) handleToggleSidebar();
          } else {
            handleToggleSidebar();
          }
        }}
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
        accentColor={accentColor}
        onChangeAccentColor={handleChangeAccentColor}
        ui3dMode={ui3dMode}
        onToggleUi3dMode={handleToggleUi3dMode}
        prismSettings={prismSettings}
        onUpdatePrismSettings={handleUpdatePrismSettings}
        onResetPrismSettings={handleResetPrismSettings}
        onOpenAppearanceSettings={handleOpenAppearanceSettings}
        windowState={windowState}
        onWindowAction={handleWindowAction}
        backendStatus={backendStatus}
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
          className="cy-workspace-shell"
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
            onSelectPage={(page) => {
              if (page === "browser") {
                browserDockDismissedRef.current = false;
              }
              setActivePage(page);
            }}
            nativeStatus={{
              state: backendReady
                ? "ready"
                : backendBooting
                  ? "starting"
                  : backendError
                    ? "error"
                    : "stopped",
              pid: null,
              error: backendError || null,
            }}
            onReconnectNative={() => void refreshV1Snapshot({ startStream: true })}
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
                open={sidebarOpen}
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
                onSelectSession={handleSelectSession}
                onStartNewChat={handleStartNewChat}
                onCreateProject={() => void handleCreateProject()}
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
                onOpenCliWorkers={handleOpenCliSettings}
              />
            </ErrorBoundary>

            {sidebarOpen ? (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label={t("titlebar.toggleSidebar")}
                className={cn(
                  "cy-resize-handle",
                  draggingHandle === "sidebar" && "is-dragging"
                )}
                onPointerDown={(e) => startPaneResize("sidebar", e)}
                onDoubleClick={() => {
                  setSidebarWidth(DEFAULT_SIDEBAR_W);
                  try {
                    localStorage.setItem(LS_SIDEBAR_W, String(DEFAULT_SIDEBAR_W));
                  } catch {
                    // ignore
                  }
                }}
              />
            ) : null}

            <div className="cy-thread-stage">
              <ErrorBoundary label="ChatWorkspace">
                <ChatWorkspace
                  state={coordState}
                  coordinatorName={coordinatorName}
                  showTaskIntensity={true}
                  hierarchyNav={activeHierarchyNav}
                  onOpenChat={handleOpenChatMessage}
                  session={activeSession}
                  selectedSessionId={isNewDraft ? null : activeSession?.id || null}
                  newTarget={isNewDraft ? newTarget : null}
                  projects={projects}
                  workspacePath={effectiveWorkspacePath}
                  connections={connections}
                  installedPlugins={installedPluginsForComposer}
                  asideMode={activeAsideMode}
                  pollError={pollError}
                  operationError={operationError}
                  prefill={subwakePrefill}
                  activeRun={activeChatRun}
                  messageJump={messageJump}
                  recoveryCalls={activeRecoveryCalls}
                  v1ChatSettings={activeChat?.settings || draftSettings}
                  globalPermissions={v1GlobalPermissions}
                  onChangeGlobalPermissions={handleChangeGlobalPermissions}
                  globalIntensitySettings={v1IntensitySettings}
                  onOpenIntensitySettings={handleOpenIntensitySettings}
                  v1Roles={v1Roles}
                  v1Extensions={v1Extensions}
                  v1CapabilitiesByModel={v1CapabilitiesByModel}
                  onCancelRun={handleCancelRun}
                  onResolveRecovery={handleResolveRecovery}
                  onChangeV1Settings={handleChangeV1Settings}
                  onConsumePrefill={() => setSubwakePrefill(null)}
                  onToast={pushToast}
                  onClearError={() => setOperationError("")}
                  onShowAside={() => changeActiveAside("normal")}
                  onToggleAside={() =>
                    changeActiveAside(activeAsideMode === "collapsed" ? "normal" : "collapsed")
                  }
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
                  onStartCliChat={handleStartCliChat}
                  onOpenSvg={setSvgDocument}
                  onOpenArtifactPreview={setArtifactPreview}
                  onRetryMessage={async () => {
                    if (activeChat?.id) await loadChatDetails(activeChat.id);
                  }}
                  hasOlderMessages={Boolean(activeChat?.id && hasOlderMessagesByChat[activeChat.id])}
                  loadingOlderMessages={Boolean(activeChat?.id && loadingOlderChatId === activeChat.id)}
                  onLoadOlderMessages={
                    activeChat?.id ? () => void handleLoadOlderMessages(activeChat.id) : undefined
                  }
                  onReplyRequest={handleReplyRequest}
                  onChangeSettings={handleChangeSettings}
                  workConversation={isCoordinatorChat ? {
                    onPlanInChat: proposalsSupported ? planWorkInChat : undefined,
                    renderProposal: (proposal) => {
                      const created = workOverview.items.find((item) => item.request_id === proposal.request_id);
                      const projectId = created ? created.project_id : proposal.project_id;
                      const project = projectId ? projectsById.get(projectId) : undefined;
                      return (
                        <WorkProposalCard proposal={proposal} project={project} created={created}
                          onReview={(draft) => showWorkPanel("work", draft)}
                          onCreated={workOverview.created} onOpenChat={handleSelectSession} />
                      );
                    },
                  } : undefined}
                  onSendMessage={handleSendMessage}
                />
              </ErrorBoundary>

              <ErrorBoundary label="RightInspector">
                <RightInspector
                  mode={activeAsideMode}
                  onChangeMode={changeActiveAside}
                  state={coordState}
                  session={activeSession}
                  connections={connections}
                  workspacePath={effectiveWorkspacePath}
                  delegationEnabled={delegationSupported}
                  summaryRefreshNonce={summaryRefreshNonce}
                  workDrawer={{
                    showWork: responsibilitiesSupported,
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
                          tab={tab}
                          coordinatorName={coordinatorName}
                          memoryChat={managerMemory || undefined}
                          proposal={openWorkPanel?.tab === tab ? openWorkPanel.proposal : undefined}
                          items={workOverview.items}
                          workLoading={workOverview.loading}
                          workError={workOverview.error}
                          projects={v1Projects}
                          models={v1Models}
                          approvals={v1Approvals}
                          chats={v1Chats}
                          onPickProject={async () => (await handleCreateProject("work"))?.id}
                          onOpenChat={(id) => {
                            setWorkPanel(null);
                            handleSelectSession(id);
                          }}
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

          {/* Keep-Alive: Quick Chat (mode="quick") reusing ChatWorkspace & Composer */}
          {(ui3dMode || activePage === "quick") && v1Capabilities && !quickSupported && (
            <RoomStation page="quick" selected={activePage === "quick"} disabled>
              <p role="status">{t("v1.quickBackendUpgrade")}</p>
            </RoomStation>
          )}
          {(ui3dMode || mountedPages.has("quick")) && quickSupported ? (
            <RoomStation page="quick" selected={activePage === "quick"} className="cy-quick-shell">
              <ErrorBoundary label="QuickChatSidebar">
                <QuickChatSidebar
                  sessions={quickSearchQuery.trim()
                    ? (quickMatches.key === quickQueryKey
                      ? quickMatches.rows
                          .filter((row) => row.kind !== "agent" && !row.is_responsibility &&
                            (!row.project_id || projectsById.has(row.project_id)))
                          .map((row) =>
                            mapV1ChatToSessionSummary(chatsById.get(row.id) || row, projectsById, runsByChatId, v1Tasks)
                          )
                      : [])
                    : quickSessions}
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
                  hasMore={Boolean(quickNextCursor)}
                  loadingMore={loadingMoreQuick}
                  onLoadMore={() => {
                    if (quickNextCursor) {
                      void fetchQuickChats({ cursor: quickNextCursor, append: true });
                    }
                  }}
                  onSelectSession={handleSelectSession}
                  onNewQuickChat={() => {
                    setQuickDraftSettings(defaultV1ChatSettings(v1IntensitySettings));
                    handleStartNewQuickChat({ kind: "loose" });
                  }}
                  onOpenImportChats={() => handleOpenHarnessImport("chats")}
                  onPinSession={handleQuickPin}
                  onArchiveSession={handleQuickArchive}
                  onRenameSession={handleQuickRename}
                />
              </ErrorBoundary>

              <div className="cy-quick-stage">
                <ErrorBoundary label="QuickChatWorkspace">
                  <ChatWorkspace
                    chatMode="quick"
                    showTaskIntensity={true}
                    hierarchyNav={isQuickView ? activeHierarchyNav : null}
                    onOpenChat={handleOpenChatMessage}
                    state={coordState}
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
                    activeRun={isQuickView ? activeChatRun : null}
                    recoveryCalls={isQuickView ? activeRecoveryCalls : []}
                    v1ChatSettings={
                      (isQuickView ? activeChat?.settings : null) || quickDraftSettings
                    }
                    globalPermissions={v1GlobalPermissions}
                    onChangeGlobalPermissions={handleChangeGlobalPermissions}
                    globalIntensitySettings={v1IntensitySettings}
                    onOpenIntensitySettings={handleOpenIntensitySettings}
                    v1Roles={v1Roles}
                    v1Extensions={v1Extensions}
                    v1CapabilitiesByModel={v1CapabilitiesByModel}
                    onCancelRun={handleCancelRun}
                    onResolveRecovery={handleResolveRecovery}
                    onChangeV1Settings={handleChangeV1Settings}
                    onConsumePrefill={() => setQuickPrefill(null)}
                    onToast={pushToast}
                    onClearError={() => setOperationError("")}
                    onShowAside={() => handleChangeQuickAsideMode("normal")}
                    onToggleAside={() =>
                      handleChangeQuickAsideMode(
                        quickAsideMode === "collapsed" ? "normal" : "collapsed"
                      )
                    }
                    onOpenSummary={handleOpenSummary}
                    onOpenImportChats={() => handleOpenHarnessImport("chats")}
                    onChangeNewChatTarget={(target) => handleStartNewQuickChat(target)}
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
                    onStartCliChat={handleStartCliChat}
                    onOpenSvg={setSvgDocument}
                    onOpenArtifactPreview={setArtifactPreview}
                    onRetryMessage={async () => {
                      if (activeChat?.id) await loadChatDetails(activeChat.id);
                    }}
                    hasOlderMessages={Boolean(isQuickView && activeChat?.id && hasOlderMessagesByChat[activeChat.id])}
                    loadingOlderMessages={Boolean(isQuickView && activeChat?.id && loadingOlderChatId === activeChat.id)}
                    onLoadOlderMessages={
                      isQuickView && activeChat?.id
                        ? () => void handleLoadOlderMessages(activeChat.id)
                        : undefined
                    }
                    onReplyRequest={handleReplyRequest}
                    onChangeSettings={handleChangeSettings}
                    onSendMessage={handleSendMessage}
                  />
                </ErrorBoundary>

                <ErrorBoundary label="QuickRightInspector">
                  <RightInspector
                    mode={quickAsideMode}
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
                    projects={projects}
                    activeWorkspace={effectiveWorkspacePath}
                    v1Capabilities={v1Capabilities}
                    v1RefreshNonce={extensionsRefreshNonce}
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
                    onSelectTab={setAutomationsWorkTab}
                    coordinatorName={coordinatorName}
                    items={workOverview.items}
                    workLoading={workOverview.loading}
                    workError={workOverview.error}
                    projects={v1Projects}
                    models={v1Models}
                    approvals={v1Approvals}
                    chats={v1Chats}
                    onPickProject={async () => (await handleCreateProject("work"))?.id}
                    onOpenChat={(id) => {
                      handleSelectSession(id);
                      setActivePage("subwake");
                    }}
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
                    sessions={allSessions}
                    connections={connections}
                    v1Runs={v1Runs}
                    v1Tasks={v1Tasks}
                    v1Chats={v1Chats}
                    v1Models={v1Models}
                    onSelectSession={handleSelectSession}
                    onOpenChat={handleSelectSession}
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
                    v1Projects={v1Projects}
                    projects={localProjects}
                    onProjectsUpdated={setLocalProjects}
                    onRemoveProject={setRemovingProject}
                    desktopUpdate={desktopUpdate}
                    themePref={themePref}
                    onChangeTheme={setThemePref}
                    accentColor={accentColor}
                    onChangeAccentColor={handleChangeAccentColor}
                    ui3dMode={ui3dMode}
                    onToggleUi3dMode={handleToggleUi3dMode}
                    prismSettings={prismSettings}
                    onUpdatePrismSettings={handleUpdatePrismSettings}
                    onResetPrismSettings={handleResetPrismSettings}
                    requestedSection={settingsSectionRequest}
                    uiScale={uiScale}
                    onChangeUiScale={setUiScale}
                    chatDensity={chatDensity}
                    onChangeChatDensity={setChatDensity}
                    connections={connections}
                    onConnectionsUpdated={() => void refreshV1Snapshot({ startStream: false })}
                    backendReady={backendReady}
                    backendError={backendError}
                    onReconnectBackend={() => void refreshV1Snapshot({ startStream: true })}
                    v1Capabilities={v1Capabilities}
                    v1Models={v1Models}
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
                dockWidth={browserDockWidth}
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

      {/* Modals */}
      <SummaryModal
        session={summarySession}
        chatId={summarySessionId}
        summaryRefreshNonce={summaryRefreshNonce}
        requesting={false}
        error=""
        onRetry={() => {}}
        onClose={() => setSummarySessionId(null)}
      />

      {removingProject && (
        <RemoveProjectDialog
          project={removingProject}
          onRemove={handleRemoveProject}
          onCancel={() => setRemovingProject(null)}
        />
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
        sessions={allSessions.filter((s) => !s.archived)}
        coordinatorName={coordinatorName}
        onClose={() => setCommandOpen(false)}
        onSelectSession={handleSelectSession}
        onNavigatePage={setActivePage}
        onNewChat={() => {
          setActivePage("subwake");
          handleStartNewChat({ kind: "loose" });
        }}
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
        onToggleInspector={() => {
          if (isQuickView) {
            handleChangeQuickAsideMode(quickAsideMode === "collapsed" ? "normal" : "collapsed");
          } else {
            changeActiveAside(activeAsideMode === "collapsed" ? "normal" : "collapsed");
          }
        }}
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
          onExtensionsImported={() => {
            void v1Api
              .getExtensions()
              .then((ext) => setV1Extensions(ext))
              .catch(() => {});
            setExtensionsRefreshNonce((n) => n + 1);
          }}
          onOpenMcpPage={() => setActivePage("mcp")}
          onNotify={handlePageNotify}
        />
      </ErrorBoundary>

      <ErrorBoundary label="HistoryModal" onReset={() => setHistoryOpen(false)}>
        <HistoryModal
          open={historyOpen}
          onOpenSvg={setSvgDocument}
          onOpenPreview={setArtifactPreview}
          onClose={() => setHistoryOpen(false)}
          models={nativeModelsList}
          connections={connections}
          onOpenChat={(chatId) => {
            setHistoryOpen(false);
            handleSelectSession(chatId);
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
          onSendAnnotation={handleSendSvgAnnotation}
          onClose={() => setSvgDocument(null)}
          onToast={pushToast}
        />
      </ErrorBoundary>

      <ArtifactPreviewModal
        preview={artifactPreview}
        workspacePath={effectiveWorkspacePath}
        onClose={() => setArtifactPreview(null)}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default App;
