import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AppPageId,
  ChatDensity,
  ComposerAttachment,
  CoordinatorState,
  LocalProject,
  MediaPreview,
  ModelConnections,
  NativeBackendStatus,
  NativeProject,
  NativeSkillMetadata,
  NewChatTarget,
  PermissionSelection,
  ResolvedTheme,
  SessionSummary,
  SessionsResponse,
  SvgDocumentRef,
  TaskIntensity,
  ThemePreference,
  UiScale,
  WindowStateInfo,
} from "./types/protocol";
import { useI18n } from "./i18n";
import {
  apiRequest,
  desktopBridge,
  hasDesktopBridge,
  makeRequestId,
  nativeRpc,
} from "./lib/ipc";
import { basename, cn, isSvgPath, mergeCoordinatorState, normalizePath } from "./lib/format";
import { TitleBar } from "./components/TitleBar";
import { NavRail } from "./components/NavRail";
import { Sidebar } from "./components/Sidebar";
import { ChatWorkspace } from "./components/ChatWorkspace";
import { RightInspector } from "./components/RightInspector";
import { SummaryModal } from "./components/SummaryModal";
import { RenameModal } from "./components/RenameModal";
import { CommandPalette } from "./components/CommandPalette";
import { HistoryModal } from "./components/HistoryModal";
import { ModelsModal } from "./components/ModelsModal";
import { ArtifactPreviewModal } from "./components/ArtifactPreviewModal";
import { SvgEditorModal } from "./components/svg/SvgEditorModal";
import { ErrorBoundary, ToastStack, type ToastItem, type ToastTone } from "./components/ErrorBoundary";
import { CodeYMarkLarge, IconAlert, IconRefresh } from "./components/Icons";

const CodexWorkspace = React.lazy(() =>
  import("./components/pages/CodexWorkspace").then((m) => ({ default: m.CodexWorkspace }))
);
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
const AutomationsPage = React.lazy(() =>
  import("./components/pages/AutomationsPage").then((m) => ({ default: m.AutomationsPage }))
);
const MonitorPage = React.lazy(() =>
  import("./components/pages/MonitorPage").then((m) => ({ default: m.MonitorPage }))
);
const SettingsPage = React.lazy(() =>
  import("./components/pages/SettingsPage").then((m) => ({ default: m.SettingsPage }))
);

type AsideMode = "collapsed" | "normal" | "expanded";

const LS_SESSION = "codey-dot-session";
const LS_TARGET = "codey-dot-target";
const LS_ASIDE = "codey-aside-mode";
const LS_THEME = "codey-theme";
const LS_SIDEBAR = "codey-sidebar-open";
const LS_PAGE = "codey-active-page";
const LS_SIDEBAR_W = "codey-sidebar-w";
const LS_INSPECTOR_W = "codey-inspector-w";
const LS_UI_SCALE = "codey-ui-scale";
const LS_CHAT_DENSITY = "codey-chat-density";

const DEFAULT_SIDEBAR_W = 268;
const DEFAULT_INSPECTOR_W = 356;

const VALID_PAGES = new Set<AppPageId>([
  "codey",
  "codex",
  "skills",
  "plugins",
  "mcp",
  "agents",
  "automations",
  "monitor",
  "settings",
]);

const NUMBER_SHORTCUT_PAGES: AppPageId[] = [
  "codey",
  "codex",
  "skills",
  "plugins",
  "mcp",
  "agents",
  "automations",
  "monitor",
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

function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === "dark" || pref === "light") return pref;
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

function buildSandboxPolicy(mode: PermissionSelection["sandboxMode"]): Record<string, unknown> {
  if (mode === "readOnly") return { type: "readOnly" };
  if (mode === "dangerFullAccess") return { type: "dangerFullAccess" };
  return { type: "workspaceWrite" };
}

function isAbortError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error) {
    return error.name === "AbortError" || /aborted/i.test(error.message);
  }
  return false;
}

export function App() {
  const { t } = useI18n();
  const bridgeAvailable = hasDesktopBridge();

  // Theme, font scale & message density state
  const [themePref, setThemePref] = useState<ThemePreference>(() => {
    const stored = readStringStorage(LS_THEME, "dark");
    return stored === "light" || stored === "dark" || stored === "system" ? stored : "dark";
  });
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() => resolveTheme(themePref));
  const [uiScale, setUiScale] = useState<UiScale>(() => {
    const stored = readStringStorage(LS_UI_SCALE, "default");
    return stored === "compact" || stored === "comfortable" ? stored : "default";
  });
  const [chatDensity, setChatDensity] = useState<ChatDensity>(() => {
    const stored = readStringStorage(LS_CHAT_DENSITY, "default");
    return stored === "compact" || stored === "relaxed" ? stored : "default";
  });

  // Layout & Navigation state (Keep-Alive visited pages + Resizable panes)
  const [activePage, setActivePage] = useState<AppPageId>(() => {
    const stored = readStringStorage(LS_PAGE, "codey") as AppPageId;
    return VALID_PAGES.has(stored) ? stored : "codey";
  });
  const [mountedPages, setMountedPages] = useState<Set<AppPageId>>(
    () => new Set<AppPageId>(["codey", activePage])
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
  const [nativeStatus, setNativeStatus] = useState<NativeBackendStatus>({
    state: "stopped",
    pid: null,
    error: null,
  });
  const [pendingNativeApprovals, setPendingNativeApprovals] = useState<number>(0);
  const [runningAutomationsCount, setRunningAutomationsCount] = useState<number>(0);
  const [codeyPrefill, setCodeyPrefill] = useState<{ text: string; nonce: number } | null>(null);
  const [codexInitialPrompt, setCodexInitialPrompt] = useState<{
    text: string;
    skillName?: string;
    skillPath?: string;
    nonce: number;
  } | null>(null);
  const [codexInitialThreadId, setCodexInitialThreadId] = useState<{
    id: string;
    nonce: number;
  } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    readStorage<boolean>(LS_SIDEBAR, true)
  );
  const [asideMode, setAsideMode] = useState<AsideMode>(() => {
    const stored = readStringStorage(LS_ASIDE, "normal");
    return stored === "collapsed" || stored === "expanded" ? stored : "normal";
  });
  const [windowState, setWindowState] = useState<WindowStateInfo>({
    maximized: false,
    platform: "win32",
  });

  // Backend readiness & connections
  const [backendReady, setBackendReady] = useState<boolean>(false);
  const [backendBooting, setBackendBooting] = useState<boolean>(true);
  const [backendError, setBackendError] = useState<string>("");
  const [connections, setConnections] = useState<ModelConnections | null>(null);
  const [projects, setProjects] = useState<LocalProject[]>([]);

  // Sessions & active chat state
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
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
  const [coordState, setCoordState] = useState<CoordinatorState | null>(null);
  const [pollError, setPollError] = useState<string>("");
  const [operationError, setOperationError] = useState<string>("");

  // Modals & overlays
  const [commandOpen, setCommandOpen] = useState<boolean>(false);
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const [modelsOpen, setModelsOpen] = useState<boolean>(false);
  const [modelsInitialAdding, setModelsInitialAdding] = useState<boolean>(false);
  const [modelsEditId, setModelsEditId] = useState<string | null>(null);
  const [installedPlugins, setInstalledPlugins] = useState<
    Array<{ id: string; name: string; displayName?: string }>
  >([]);
  const [summarySessionId, setSummarySessionId] = useState<string | null>(null);
  const [summaryRequesting, setSummaryRequesting] = useState<boolean>(false);
  const [summaryError, setSummaryError] = useState<string>("");
  const [renameSession, setRenameSession] = useState<SessionSummary | null>(null);
  const [renameSaving, setRenameSaving] = useState<boolean>(false);
  const [renameError, setRenameError] = useState<string>("");
  const [artifactPreview, setArtifactPreview] = useState<MediaPreview | null>(null);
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

  const handlePageNotify = useCallback(
    (msg: string, tone: "info" | "success" | "error" = "info") => {
      pushToast(msg, tone === "success" ? "done" : tone);
    },
    [pushToast]
  );

  // Persist active page & mark page as mounted (Keep-Alive)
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

  // Apply UI font scale & chat message density tokens
  useEffect(() => {
    if (uiScale === "default") {
      delete document.documentElement.dataset.scale;
    } else {
      document.documentElement.dataset.scale = uiScale;
    }
    try {
      localStorage.setItem(LS_UI_SCALE, uiScale);
    } catch {
      // ignore
    }
  }, [uiScale]);

  useEffect(() => {
    if (chatDensity === "default") {
      delete document.documentElement.dataset.density;
    } else {
      document.documentElement.dataset.density = chatDensity;
    }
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
  useEffect(() => {
    if (!bridgeAvailable) return;
    return desktopBridge.onNotificationClick((payload) => {
      if (payload.threadId) {
        setCodexInitialThreadId({ id: payload.threadId, nonce: Date.now() });
        setActivePage("codex");
      } else if (payload.sessionId) {
        setOperationError("");
        setIsNewDraft(false);
        setSelectedSessionId(payload.sessionId);
        setActivePage("codey");
      } else if (payload.page && VALID_PAGES.has(payload.page)) {
        setActivePage(payload.page);
      }
    });
  }, [bridgeAvailable]);

  // Native Codex app-server status & approval badge subscription
  const createProjectRef = useRef<(() => Promise<void>) | null>(null);
  const refreshConnectionsRef = useRef<(() => Promise<void>) | null>(null);
  const pendingApprovalIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!bridgeAvailable) return;
    let active = true;
    void desktopBridge
      .getNativeStatus()
      .then((status) => {
        if (active && status) setNativeStatus(status);
      })
      .catch(() => {});
    const offNative = desktopBridge.onNativeEvent((ev) => {
      if (ev.kind === "status" && ev.status) {
        setNativeStatus(ev.status);
      } else if (ev.kind === "serverRequest" && ev.requestId !== undefined) {
        pendingApprovalIdsRef.current.add(String(ev.requestId));
        setPendingNativeApprovals(pendingApprovalIdsRef.current.size);
        if (!document.hasFocus() || document.hidden) {
          const reqThreadId =
            ev.params && typeof ev.params.threadId === "string"
              ? ev.params.threadId
              : undefined;
          void desktopBridge
            .sendNotification({
              title: t("notifications.approvalTitle"),
              body: t("notifications.approvalBody", { title: "Codex" }),
              threadId: reqThreadId,
              page: "codex",
              urgent: true,
            })
            .catch(() => {});
        }
      } else if (
        ev.kind === "notification" &&
        ev.method === "serverRequest/resolved" &&
        ev.params &&
        ev.params.requestId !== undefined
      ) {
        pendingApprovalIdsRef.current.delete(String(ev.params.requestId));
        setPendingNativeApprovals(pendingApprovalIdsRef.current.size);
      } else if (ev.kind === "notification" && ev.method === "account/updated") {
        void refreshConnectionsRef.current?.();
      }
    });
    return () => {
      active = false;
      offNative();
    };
  }, [bridgeAvailable]);

  // Fetch installed plugins list lazily once native engine is ready (for per-turn Composer plugin toggles)
  useEffect(() => {
    if (!bridgeAvailable || nativeStatus.state !== "ready") return;
    let active = true;
    void nativeRpc<{
      marketplaces?: Array<{
        plugins?: Array<{
          id: string;
          name: string;
          installed?: boolean;
          enabled?: boolean;
          interface?: { displayName?: string | null } | null;
        }>;
      }>;
    }>("plugin/installed", {})
      .then((res) => {
        if (!active) return;
        const list: Array<{ id: string; name: string; displayName?: string }> = [];
        const seen = new Set<string>();
        for (const mp of res?.marketplaces || []) {
          for (const p of mp.plugins || []) {
            if (!p.id || seen.has(p.id)) continue;
            seen.add(p.id);
            list.push({
              id: p.id,
              name: p.name,
              displayName: p.interface?.displayName || undefined,
            });
          }
        }
        setInstalledPlugins(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [bridgeAvailable, nativeStatus.state]);

  const handleReconnectNative = useCallback(() => {
    if (!bridgeAvailable) return;
    setNativeStatus((prev) => ({ ...prev, state: "starting", error: null }));
    void desktopBridge
      .restartNative()
      .then((status) => {
        if (status) setNativeStatus(status);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setNativeStatus({ state: "error", pid: null, error: msg });
        pushToast(msg, "error");
      });
  }, [bridgeAvailable, pushToast]);

  // Warm up native Codex app-server lazily when user enters native-backed pages or once backend is ready
  const nativeBootTriggeredRef = useRef(false);
  useEffect(() => {
    if (!bridgeAvailable || !backendReady) return;
    if (nativeBootTriggeredRef.current) return;
    nativeBootTriggeredRef.current = true;
    void nativeRpc("account/read", { refreshToken: false }, { timeout: 12000 }).catch(() => {
      // Status updates arrive via onNativeEvent
    });
  }, [bridgeAvailable, backendReady]);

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

  // Theme application
  useEffect(() => {
    const apply = () => {
      const next = resolveTheme(themePref);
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
  }, [themePref]);

  // Persist sidebar & aside preferences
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

  // Window state & native Electron menu subscriptions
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
      else if (cmd === "open-codex") setActivePage("codex");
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
        setAsideMode((prev) => {
          const next: AsideMode = prev === "collapsed" ? "normal" : "collapsed";
          try {
            localStorage.setItem(LS_ASIDE, next);
          } catch {
            // ignore
          }
          return next;
        });
      } else if (cmd === "new-project") {
        setActivePage("codey");
        void createProjectRef.current?.();
      } else if (cmd === "new-chat") {
        setActivePage("codey");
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

  // Load saved local projects and sync with native Codex project/list when available
  useEffect(() => {
    if (!bridgeAvailable) return;
    void desktopBridge
      .listProjects()
      .then((list) => setProjects(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, [bridgeAvailable]);

  const syncedNativeProjectsRef = useRef(false);
  useEffect(() => {
    if (!bridgeAvailable || nativeStatus.state !== "ready" || syncedNativeProjectsRef.current) {
      return;
    }
    syncedNativeProjectsRef.current = true;
    void nativeRpc<{ data?: NativeProject[] }>("project/list", { limit: 100 })
      .then((res) => {
        const nativeList = Array.isArray(res?.data) ? res.data : [];
        if (nativeList.length === 0) return;
        setProjects((prev) => {
          const seen = new Set(prev.map((p) => normalizePath(p.cwd)));
          const merged = [...prev];
          let changed = false;
          for (const np of nativeList) {
            const rootPath = np.roots?.[0]?.path;
            if (!rootPath) continue;
            const norm = normalizePath(rootPath);
            if (!seen.has(norm)) {
              seen.add(norm);
              merged.push({
                id: np.id || makeRequestId(),
                cwd: rootPath,
                label: np.name || basename(rootPath),
                createdAt: (np.createdAt || Math.floor(Date.now() / 1000)) * 1000,
              });
              changed = true;
            }
          }
          if (changed) {
            void desktopBridge.saveProjects(merged).catch(() => {});
            return merged;
          }
          return prev;
        });
      })
      .catch(() => {});
  }, [bridgeAvailable, nativeStatus.state]);

  // Ensure Rust codey-runtime backend is alive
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
  }, [bridgeAvailable, t]);

  useEffect(() => {
    void bootstrapBackend();
  }, [bootstrapBackend]);

  // Load model connections
  const refreshConnections = useCallback(async () => {
    if (!bridgeAvailable) return;
    try {
      const data = await apiRequest<ModelConnections>("/api/model-connections", undefined, {
        timeout: 8000,
      });
      setConnections(data);
    } catch {
      // Keep last known connections; poll errors surface separately
    }
  }, [bridgeAvailable]);

  refreshConnectionsRef.current = refreshConnections;

  useEffect(() => {
    if (!backendReady) return;
    void refreshConnections();
    const onFocus = () => void refreshConnections();
    window.addEventListener("focus", onFocus);
    const offAccounts = bridgeAvailable
      ? desktopBridge.onAccountsUpdated(() => {
          void refreshConnections();
        })
      : () => {};
    return () => {
      window.removeEventListener("focus", onFocus);
      offAccounts();
    };
  }, [backendReady, bridgeAvailable, refreshConnections]);

  // Long-poll sessions list (cancellable on unmount)
  useEffect(() => {
    if (!backendReady || !bridgeAvailable) return;
    let cancelled = false;
    let revision = -1;
    let activeController: AbortController | null = null;
    let backoffTimer: ReturnType<typeof setTimeout> | null = null;

    const loop = async () => {
      while (!cancelled) {
        activeController = new AbortController();
        try {
          const res = await apiRequest<SessionsResponse>(
            `/api/coordinator/sessions?after=${revision}`,
            undefined,
            { signal: activeController.signal, timeout: 25000 }
          );
          if (cancelled) return;
          revision = res.revision;
          setSessions(res.sessions || []);
          setSidebarError("");
        } catch (error) {
          if (cancelled || isAbortError(error)) return;
          setSidebarError(error instanceof Error ? error.message : String(error));
          await new Promise<void>((resolve) => {
            backoffTimer = setTimeout(resolve, 1500);
          });
        }
      }
    };

    void loop();
    return () => {
      cancelled = true;
      activeController?.abort();
      if (backoffTimer) clearTimeout(backoffTimer);
    };
  }, [backendReady, bridgeAvailable]);

  // Long-poll active session state (cancels cleanly on session switch!)
  const activeSessionQuery = isNewDraft ? null : selectedSessionId;
  useEffect(() => {
    if (!backendReady || !bridgeAvailable) return;
    if (isNewDraft) {
      setCoordState((prev) =>
        prev ? { ...prev, selected: null, messages: [], tasks: [], agents: [], requests: [], inbox: [], events: [], awaitingReplySince: null } : null
      );
      setPollError("");
      return;
    }

    let cancelled = false;
    let revision = -1;
    let stateToken = "";
    let activeController: AbortController | null = null;
    let backoffTimer: ReturnType<typeof setTimeout> | null = null;

    const loop = async () => {
      while (!cancelled) {
        activeController = new AbortController();
        const params = new URLSearchParams();
        if (activeSessionQuery) params.set("session", activeSessionQuery);
        params.set("after", String(revision));
        if (stateToken) params.set("base", stateToken);
        try {
          const snapshot = await apiRequest<CoordinatorState>(
            `/api/coordinator/state?${params.toString()}`,
            undefined,
            { signal: activeController.signal, timeout: 25000 }
          );
          if (cancelled) return;
          revision = snapshot.revision;
          stateToken = snapshot.stateToken || String(snapshot.revision);
          setPollError("");
          setCoordState((prev) => mergeCoordinatorState(prev, snapshot));
          if (snapshot.sessions) {
            setSessions(snapshot.sessions);
          }
          if (!activeSessionQuery && snapshot.selected) {
            setSelectedSessionId(snapshot.selected);
          }
        } catch (error) {
          if (cancelled || isAbortError(error)) return;
          setPollError(error instanceof Error ? error.message : String(error));
          await new Promise<void>((resolve) => {
            backoffTimer = setTimeout(resolve, 1500);
          });
        }
      }
    };

    void loop();
    return () => {
      cancelled = true;
      activeController?.abort();
      if (backoffTimer) clearTimeout(backoffTimer);
    };
  }, [backendReady, bridgeAvailable, activeSessionQuery, isNewDraft]);

  // Derived active session & workspace
  const activeSession = useMemo(() => {
    if (isNewDraft) return null;
    const id = selectedSessionId || coordState?.selected || null;
    if (!id) return null;
    return (
      sessions.find((s) => s.id === id) ||
      coordState?.sessions.find((s) => s.id === id) ||
      null
    );
  }, [isNewDraft, selectedSessionId, coordState, sessions]);

  const looseRoots = useMemo(() => {
    const roots: string[] = [];
    if (connections?.looseWorkspace) roots.push(connections.looseWorkspace);
    if (connections?.workspace) roots.push(connections.workspace);
    return roots;
  }, [connections]);

  const effectiveWorkspacePath = useMemo(() => {
    if (activeSession) return activeSession.cwd;
    if (newTarget?.kind === "project") return newTarget.cwd;
    return connections?.looseWorkspace || connections?.workspace || "";
  }, [activeSession, newTarget, connections]);

  // Visibility-aware monotonic read receipt tracking
  const readAckRef = useRef<{ sessionId: string; seq: number; pending: boolean }>({
    sessionId: "",
    seq: 0,
    pending: false,
  });

  useEffect(() => {
    const hasBlockingModal =
      commandOpen ||
      historyOpen ||
      modelsOpen ||
      Boolean(summarySessionId) ||
      Boolean(renameSession) ||
      Boolean(artifactPreview) ||
      Boolean(svgDocument);

    if (
      !backendReady ||
      activePage !== "codey" ||
      !activeSession ||
      coordState?.selected !== activeSession.id ||
      hasBlockingModal ||
      activeSession.message_sequence <= activeSession.last_read_sequence
    ) {
      return;
    }

    const sid = activeSession.id;
    const targetSeq = activeSession.message_sequence;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const tryAck = async () => {
      if (cancelled) return;
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      if (
        readAckRef.current.pending ||
        (readAckRef.current.sessionId === sid && readAckRef.current.seq >= targetSeq)
      ) {
        return;
      }
      readAckRef.current = { sessionId: sid, seq: targetSeq, pending: true };
      try {
        await apiRequest("/api/coordinator/read", {
          session_id: sid,
          through_sequence: targetSeq,
        });
        readAckRef.current.pending = false;
      } catch {
        readAckRef.current = { sessionId: sid, seq: activeSession.last_read_sequence, pending: false };
        if (!cancelled) {
          timer = setTimeout(() => void tryAck(), 1500);
        }
      }
    };

    void tryAck();
    const onVisible = () => void tryAck();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [
    backendReady,
    activePage,
    activeSession,
    coordState?.selected,
    commandOpen,
    historyOpen,
    modelsOpen,
    summarySessionId,
    renameSession,
    artifactPreview,
    svgDocument,
  ]);

  // Background desktop notifications for coordinator approvals, completions & errors
  const seenRequestIdsRef = useRef<Set<string>>(new Set());
  const prevSessionSnapRef = useRef<Map<string, { running: boolean; error: string | null }>>(
    new Map()
  );

  useEffect(() => {
    if (!bridgeAvailable || !coordState) return;
    const currentRequests = coordState.requests || [];
    const unfocused = !document.hasFocus() || document.hidden;
    for (const req of currentRequests) {
      if (!seenRequestIdsRef.current.has(req.id)) {
        seenRequestIdsRef.current.add(req.id);
        if (unfocused) {
          const title = activeSession?.title || t("app.name");
          void desktopBridge
            .sendNotification({
              title: t("notifications.approvalTitle"),
              body: t("notifications.approvalBody", { title }),
              sessionId: activeSession?.id,
              page: "codey",
              urgent: true,
            })
            .catch(() => {});
        }
      }
    }
    const activeIds = new Set(currentRequests.map((r) => r.id));
    for (const id of [...seenRequestIdsRef.current]) {
      if (!activeIds.has(id)) seenRequestIdsRef.current.delete(id);
    }
  }, [bridgeAvailable, coordState, activeSession, t]);

  useEffect(() => {
    if (!bridgeAvailable) return;
    const prevMap = prevSessionSnapRef.current;
    const unfocused = !document.hasFocus() || document.hidden;
    for (const s of sessions) {
      const prev = prevMap.get(s.id);
      if (prev && unfocused) {
        if (!prev.error && s.error) {
          void desktopBridge
            .sendNotification({
              title: t("notifications.errorTitle"),
              body: t("notifications.errorBody", {
                title: s.title || t("chat.defaultTitle"),
                error: s.error,
              }),
              sessionId: s.id,
              page: "codey",
              urgent: true,
            })
            .catch(() => {});
        } else if (prev.running && !s.running && !s.error && !s.paused) {
          void desktopBridge
            .sendNotification({
              title: t("notifications.completedTitle"),
              body: t("notifications.completedBody", {
                title: s.title || t("chat.defaultTitle"),
              }),
              sessionId: s.id,
              page: "codey",
            })
            .catch(() => {});
        }
      }
      prevMap.set(s.id, { running: Boolean(s.running), error: s.error || null });
    }
  }, [bridgeAvailable, sessions, t]);

  // Global keyboard shortcuts (guarded when any modal dialog/SVG editor is open)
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
        const idx = Number(key) - 1;
        const target = NUMBER_SHORTCUT_PAGES[idx];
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
          setActivePage("codey");
          setIsNewDraft(true);
          setSelectedSessionId(null);
          setNewTarget({ kind: "loose" });
        }
      } else if (key === "j" || (key === "e" && e.shiftKey)) {
        e.preventDefault();
        handleChangeAsideMode(asideMode === "collapsed" ? "normal" : "collapsed");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    asideMode,
    handleChangeAsideMode,
    handleToggleSidebar,
    historyOpen,
    modelsOpen,
    summarySessionId,
    renameSession,
    artifactPreview,
    svgDocument,
  ]);

  // Actions
  const handleSelectSession = useCallback((id: string) => {
    setOperationError("");
    setIsNewDraft(false);
    setSelectedSessionId(id);
  }, []);

  const handleStartNewChat = useCallback((target: NewChatTarget) => {
    setOperationError("");
    setIsNewDraft(true);
    setSelectedSessionId(null);
    setNewTarget(target);
  }, []);

  const handleCreateProject = useCallback(async () => {
    if (!bridgeAvailable) return;
    try {
      const picked = await desktopBridge.pickFolder();
      if (picked.canceled || !picked.path) return;
      const cwd = picked.path;
      const label = picked.label || basename(cwd);
      const norm = normalizePath(cwd);
      let existing = projects.find((p) => normalizePath(p.cwd) === norm);
      if (!existing) {
        existing = {
          id: makeRequestId(),
          cwd,
          label,
          createdAt: Date.now(),
        };
        const updated = await desktopBridge.saveProjects([existing, ...projects]);
        setProjects(updated);
        if (nativeStatus.state === "ready") {
          void nativeRpc("project/create", {
            name: label,
            roots: [{ path: cwd }],
            idempotencyKey: makeRequestId(),
          }).catch(() => {});
        }
      }
      setActivePage("codey");
      handleStartNewChat({
        kind: "project",
        projectId: existing.id,
        cwd: existing.cwd,
        label: existing.label,
      });
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
  }, [bridgeAvailable, projects, nativeStatus.state, handleStartNewChat, pushToast]);

  createProjectRef.current = handleCreateProject;

  const handleRemoveProject = useCallback(
    async (project: LocalProject) => {
      if (!bridgeAvailable) return;
      try {
        const norm = normalizePath(project.cwd);
        const remaining = projects.filter((p) => normalizePath(p.cwd) !== norm);
        const saved = await desktopBridge.saveProjects(remaining);
        setProjects(saved);
        if (nativeStatus.state === "ready" && project.id) {
          void nativeRpc("project/delete", { projectId: project.id }).catch(() => {});
        }
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [bridgeAvailable, projects, nativeStatus.state, pushToast]
  );

  const handleUseSkillInCodey = useCallback(
    (skill: NativeSkillMetadata) => {
      const prompt =
        skill.interface?.defaultPrompt?.trim() ||
        `Use skill "${skill.name}" (${skill.path}): `;
      setCodeyPrefill({ text: prompt, nonce: Date.now() });
      setActivePage("codey");
      pushToast(`${t("skills.useInCodey")}: ${skill.interface?.displayName || skill.name}`, "done");
    },
    [pushToast, t]
  );

  const handleReviewGitChanges = useCallback((prompt: string) => {
    setCodeyPrefill({ text: prompt, nonce: Date.now() });
    setActivePage("codey");
  }, []);

  const handleOpenCodexThread = useCallback((threadId: string) => {
    setCodexInitialThreadId({ id: threadId, nonce: Date.now() });
    setActivePage("codex");
  }, []);

  const handleUseSkillInCodex = useCallback(
    (skill: NativeSkillMetadata) => {
      const prompt =
        skill.interface?.defaultPrompt?.trim() ||
        `Use skill "${skill.name}": `;
      setCodexInitialPrompt({
        text: prompt,
        skillName: skill.name,
        skillPath: skill.path,
        nonce: Date.now(),
      });
      setActivePage("codex");
    },
    []
  );

  const handleOpenGlobal = useCallback(async () => {
    const existing = sessions.find((s) => s.scope === "global");
    if (existing) {
      handleSelectSession(existing.id);
      return;
    }
    try {
      const result = await apiRequest<{ id: string }>("/api/coordinator/global", {});
      handleSelectSession(result.id);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setOperationError(msg);
      pushToast(msg, "error");
    }
  }, [sessions, handleSelectSession, pushToast]);

  const handleTogglePin = useCallback(
    async (session: SessionSummary) => {
      const nextPinned = !session.pinned;
      setSessions((prev) =>
        prev.map((s) => (s.id === session.id ? { ...s, pinned: nextPinned ? 1 : 0 } : s))
      );
      try {
        await apiRequest("/api/coordinator/settings", {
          session_id: session.id,
          pinned: nextPinned,
        });
      } catch (error) {
        setSessions((prev) =>
          prev.map((s) => (s.id === session.id ? { ...s, pinned: session.pinned } : s))
        );
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [pushToast]
  );

  const handleTogglePause = useCallback(
    async (session: SessionSummary) => {
      const nextPaused = !session.paused;
      try {
        await apiRequest("/api/coordinator/settings", {
          session_id: session.id,
          paused: nextPaused,
        });
        setSessions((prev) =>
          prev.map((s) => (s.id === session.id ? { ...s, paused: nextPaused ? 1 : 0 } : s))
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setOperationError(msg);
        pushToast(msg, "error");
      }
    },
    [pushToast]
  );

  const handleSaveRename = useCallback(async (sessionId: string, title: string) => {
    setRenameSaving(true);
    setRenameError("");
    try {
      await apiRequest("/api/coordinator/settings", { session_id: sessionId, title });
      setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, title } : s)));
      setRenameSession(null);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      setRenameSaving(false);
    }
  }, []);

  const requestSummary = useCallback(async (sessionId: string, retry: boolean) => {
    setSummarySessionId(sessionId);
    setSummaryRequesting(true);
    setSummaryError("");
    try {
      await apiRequest("/api/coordinator/summary", { session_id: sessionId, retry });
    } catch (error) {
      setSummaryError(error instanceof Error ? error.message : String(error));
    } finally {
      setSummaryRequesting(false);
    }
  }, []);

  const handleOpenSummary = useCallback(
    (session: SessionSummary) => {
      void requestSummary(session.id, false);
    },
    [requestSummary]
  );

  const handleRetryMessage = useCallback(
    async (sessionId: string, messageId: string) => {
      setOperationError("");
      try {
        await apiRequest("/api/coordinator/retry", { session_id: sessionId, id: messageId });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setOperationError(msg);
        pushToast(msg, "error");
      }
    },
    [pushToast]
  );

  const handleReplyRequest = useCallback(
    async (body: Record<string, unknown>) => {
      setOperationError("");
      try {
        await apiRequest("/api/coordinator/reply", body);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setOperationError(msg);
        pushToast(msg, "error");
        throw error;
      }
    },
    [pushToast]
  );

  const handleInterruptAgent = useCallback(
    async (threadId: string, turnId: string) => {
      try {
        await apiRequest("/api/rpc", {
          method: "turn/interrupt",
          params: { threadId, turnId },
        });
        pushToast(t("monitor.interruptRequested"), "info");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [pushToast, t]
  );

  const handleOpenArtifact = useCallback(
    async (sessionId: string, filePath: string) => {
      if (isSvgPath(filePath)) {
        setSvgDocument({ session_id: sessionId, path: filePath });
        return;
      }
      try {
        const params = new URLSearchParams({ session: sessionId, path: filePath });
        const preview = await apiRequest<MediaPreview>(
          `/api/coordinator/artifact?${params.toString()}`
        );
        if (preview.opened) {
          return;
        }
        setArtifactPreview(preview);
      } catch (error) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [pushToast]
  );

  // Serialized session settings update queue
  const settingsQueueRef = useRef<Promise<void>>(Promise.resolve());
  const handleChangeSettings = useCallback(
    async (patch: Record<string, unknown>) => {
      if (!activeSession) return;
      const sid = activeSession.id;
      const task = settingsQueueRef.current
        .catch(() => {})
        .then(async () => {
          await apiRequest("/api/coordinator/settings", { session_id: sid, ...patch });
        });
      settingsQueueRef.current = task;
      try {
        await task;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setOperationError(msg);
      }
    },
    [activeSession]
  );

  // Idempotent message submission
  const pendingMsgRef = useRef<{ identity: string; id: string } | null>(null);
  const handleSendMessage = useCallback(
    async (payload: {
      text: string;
      attachments: ComposerAttachment[];
      input: Array<Record<string, unknown>>;
      model: string;
      effort: string;
      taskIntensity: TaskIntensity;
      permissions: PermissionSelection;
    }) => {
      setOperationError("");
      await settingsQueueRef.current.catch(() => {});

      let sid = activeSession?.id || null;
      const cwd = effectiveWorkspacePath;
      if (!sid) {
        if (!cwd) {
          const err = t("chat.noWorkspaceError");
          setOperationError(err);
          throw new Error(err);
        }
        const created = await apiRequest<{ id: string }>("/api/coordinator/session", {
          cwd,
          ...(payload.model ? { model: payload.model } : {}),
          ...(payload.effort ? { effort: payload.effort } : {}),
        });
        sid = created.id;
        setIsNewDraft(false);
        setSelectedSessionId(sid);
      }

      const settingsBody: Record<string, unknown> = {
        session_id: sid,
        task_intensity: payload.taskIntensity,
        approvalPolicy: payload.permissions.approvalPolicy,
        sandboxPolicy: buildSandboxPolicy(payload.permissions.sandboxMode),
        serviceTier: payload.permissions.serviceTier ?? null,
        disabledPluginIds: payload.permissions.disabledPluginIds ?? [],
      };
      if (payload.permissions.approvalsReviewer) {
        settingsBody.approvalsReviewer = payload.permissions.approvalsReviewer;
      }
      if (payload.model) settingsBody.model = payload.model;
      if (payload.effort) settingsBody.effort = payload.effort;

      await apiRequest("/api/coordinator/settings", settingsBody);

      const fileAttachments = payload.attachments
        .filter((a) => Boolean(a.path))
        .map((a) => ({ path: a.path, label: a.name }));

      const context: Record<string, unknown> = {
        taskIntensity: payload.taskIntensity,
      };
      if (payload.input.length > 0) context.input = payload.input;
      if (fileAttachments.length > 0) context.attachments = fileAttachments;
      if (
        payload.permissions.disabledPluginIds &&
        payload.permissions.disabledPluginIds.length > 0
      ) {
        context.disabledPluginIds = payload.permissions.disabledPluginIds;
      }

      const identity = JSON.stringify([sid, payload.text, context]);
      let msgId: string;
      if (pendingMsgRef.current && pendingMsgRef.current.identity === identity) {
        msgId = pendingMsgRef.current.id;
      } else {
        msgId = makeRequestId();
        pendingMsgRef.current = { identity, id: msgId };
      }

      await apiRequest(
        "/api/coordinator/message",
        {
          session_id: sid,
          id: msgId,
          text: payload.text,
          context,
        },
        { timeout: 45000 }
      );
      pendingMsgRef.current = null;
    },
    [activeSession, effectiveWorkspacePath, t]
  );

  const summarySession = useMemo(
    () => (summarySessionId ? sessions.find((s) => s.id === summarySessionId) || null : null),
    [summarySessionId, sessions]
  );

  const backendStatus = !backendReady
    ? backendBooting
      ? "starting"
      : "offline"
    : coordState?.runtime || "running";

  const handleWindowAction = useCallback((action: "minimize" | "maximize" | "close") => {
    if (!bridgeAvailable) return;
    void desktopBridge.windowAction(action).then((info) => {
      if (info) setWindowState(info);
    });
  }, [bridgeAvailable]);

  const unreadCodeyCount = useMemo(
    () => sessions.reduce((sum, s) => sum + (s.unread_count || 0), 0),
    [sessions]
  );
  const activeAgentsCount = useMemo(
    () =>
      sessions.reduce(
        (sum, s) => sum + (s.active_agent_count || (s.running ? 1 : 0)),
        0
      ),
    [sessions]
  );

  // Sync dynamic tray tooltip with active agents, unread messages & pending approvals
  const totalPendingApprovals = pendingNativeApprovals + (coordState?.requests?.length || 0);
  useEffect(() => {
    if (!bridgeAvailable) return;
    void desktopBridge
      .setTrayStatus({
        running: activeAgentsCount + runningAutomationsCount,
        unread: unreadCodeyCount,
        approvals: totalPendingApprovals,
      })
      .catch(() => {});
  }, [
    bridgeAvailable,
    activeAgentsCount,
    runningAutomationsCount,
    unreadCodeyCount,
    totalPendingApprovals,
  ]);

  return (
    <div className="cy-app-root">
      <TitleBar
        sidebarOpen={activePage === "codey" ? sidebarOpen : false}
        onToggleSidebar={() => {
          if (activePage !== "codey") {
            setActivePage("codey");
            if (!sidebarOpen) handleToggleSidebar();
          } else {
            handleToggleSidebar();
          }
        }}
        onOpenCommandPalette={() => setCommandOpen(true)}
        onOpenMonitor={() =>
          setActivePage((prev) => (prev === "monitor" ? "codey" : "monitor"))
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
        windowState={windowState}
        onWindowAction={handleWindowAction}
        backendStatus={backendStatus}
      />

      {!backendReady ? (
        <main className="cy-boot-screen">
          <div className="cy-boot-card">
            <div className="cy-boot-logo-wrap">
              <CodeYMarkLarge size={56} />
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
          style={
            {
              "--sidebar-w": `${sidebarWidth}px`,
              "--inspector-w": `${inspectorWidth}px`,
            } as React.CSSProperties
          }
        >
          <NavRail
            activePage={activePage}
            onSelectPage={setActivePage}
            nativeStatus={nativeStatus}
            onReconnectNative={handleReconnectNative}
            activeAgentsCount={activeAgentsCount}
            pendingApprovalsCount={pendingNativeApprovals}
            runningAutomationsCount={runningAutomationsCount}
            unreadCodeyCount={unreadCodeyCount}
          />

          {/* Keep-Alive: Your CodeY multi-agent workspace */}
          <div className={cn("cy-keepalive-pane", activePage !== "codey" && "is-hidden")}>
            <ErrorBoundary label="Sidebar">
              <Sidebar
                open={sidebarOpen}
                sessions={sessions}
                projects={projects}
                looseRoots={looseRoots}
                selectedSessionId={isNewDraft ? null : activeSession?.id || null}
                newTarget={isNewDraft ? newTarget : null}
                connections={connections}
                error={sidebarError}
                onSelectSession={handleSelectSession}
                onStartNewChat={handleStartNewChat}
                onCreateProject={() => void handleCreateProject()}
                onRemoveProject={(p) => void handleRemoveProject(p)}
                onOpenGlobal={() => void handleOpenGlobal()}
                onOpenHistory={() => setHistoryOpen(true)}
                onOpenModels={() => {
                  setModelsInitialAdding(false);
                  setModelsEditId(null);
                  setModelsOpen(true);
                }}
                onTogglePin={(s) => void handleTogglePin(s)}
                onTogglePause={(s) => void handleTogglePause(s)}
                onOpenRename={(s) => {
                  setRenameError("");
                  setRenameSession(s);
                }}
                onOpenSummary={handleOpenSummary}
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

            <ErrorBoundary label="ChatWorkspace">
              <ChatWorkspace
                state={coordState}
                session={activeSession}
                selectedSessionId={isNewDraft ? null : activeSession?.id || null}
                newTarget={isNewDraft ? newTarget : null}
                projects={projects}
                workspacePath={effectiveWorkspacePath}
                connections={connections}
                installedPlugins={installedPlugins}
                asideMode={asideMode}
                pollError={pollError}
                operationError={operationError}
                prefill={codeyPrefill}
                onConsumePrefill={() => setCodeyPrefill(null)}
                onToast={pushToast}
                onClearError={() => setOperationError("")}
                onShowAside={() => handleChangeAsideMode("normal")}
                onTogglePause={handleTogglePause}
                onOpenSummary={handleOpenSummary}
                onChangeNewChatTarget={handleStartNewChat}
                onPickNewChatProject={() => void handleCreateProject()}
                onOpenModels={() => {
                  setModelsInitialAdding(false);
                  setModelsEditId(null);
                  setModelsOpen(true);
                }}
                onOpenSvg={setSvgDocument}
                onOpenArtifactPreview={setArtifactPreview}
                onRetryMessage={handleRetryMessage}
                onReplyRequest={handleReplyRequest}
                onChangeSettings={handleChangeSettings}
                onSendMessage={handleSendMessage}
              />
            </ErrorBoundary>

            {asideMode === "normal" ? (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label={t("inspector.title")}
                className={cn(
                  "cy-resize-handle",
                  draggingHandle === "inspector" && "is-dragging"
                )}
                onPointerDown={(e) => startPaneResize("inspector", e)}
                onDoubleClick={() => {
                  setInspectorWidth(DEFAULT_INSPECTOR_W);
                  try {
                    localStorage.setItem(LS_INSPECTOR_W, String(DEFAULT_INSPECTOR_W));
                  } catch {
                    // ignore
                  }
                }}
              />
            ) : null}

            <ErrorBoundary label="RightInspector">
              <RightInspector
                mode={asideMode}
                onChangeMode={handleChangeAsideMode}
                state={coordState}
                session={activeSession}
                connections={connections}
                workspacePath={effectiveWorkspacePath}
                onInterruptAgent={handleInterruptAgent}
                onOpenSvg={setSvgDocument}
                onOpenArtifact={handleOpenArtifact}
                onReviewGitChanges={handleReviewGitChanges}
              />
            </ErrorBoundary>
          </div>

          {/* Keep-Alive: Mounted secondary pages stay alive across tab switches */}
          <Suspense
            fallback={
              activePage !== "codey" ? (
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
            {mountedPages.has("codex") ? (
              <div className={cn("cy-keepalive-pane cy-page-stage", activePage !== "codex" && "is-hidden")}>
                <ErrorBoundary label="CodexWorkspace">
                  <CodexWorkspace
                    projects={projects}
                    connections={connections}
                    models={coordState?.models || []}
                    defaultWorkspace={effectiveWorkspacePath}
                    nativeStatus={nativeStatus}
                    onReconnectNative={handleReconnectNative}
                    initialPrompt={codexInitialPrompt}
                    onConsumeInitialPrompt={() => setCodexInitialPrompt(null)}
                    initialThreadId={codexInitialThreadId}
                    onConsumeInitialThreadId={() => setCodexInitialThreadId(null)}
                  />
                </ErrorBoundary>
              </div>
            ) : null}

            {mountedPages.has("skills") ? (
              <div className={cn("cy-keepalive-pane cy-page-stage", activePage !== "skills" && "is-hidden")}>
                <ErrorBoundary label="SkillsPage">
                  <SkillsPage
                    projects={projects}
                    activeWorkspace={effectiveWorkspacePath}
                    onUseSkillInCodey={handleUseSkillInCodey}
                    onUseSkillInCodex={handleUseSkillInCodex}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </div>
            ) : null}

            {mountedPages.has("plugins") ? (
              <div className={cn("cy-keepalive-pane cy-page-stage", activePage !== "plugins" && "is-hidden")}>
                <ErrorBoundary label="PluginsPage">
                  <PluginsPage
                    projects={projects}
                    activeWorkspace={effectiveWorkspacePath}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </div>
            ) : null}

            {mountedPages.has("mcp") ? (
              <div className={cn("cy-keepalive-pane cy-page-stage", activePage !== "mcp" && "is-hidden")}>
                <ErrorBoundary label="McpPage">
                  <McpPage onNotify={handlePageNotify} />
                </ErrorBoundary>
              </div>
            ) : null}

            {mountedPages.has("agents") ? (
              <div className={cn("cy-keepalive-pane cy-page-stage", activePage !== "agents" && "is-hidden")}>
                <ErrorBoundary label="AgentsHooksPage">
                  <AgentsHooksPage
                    projects={projects}
                    activeWorkspace={effectiveWorkspacePath}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </div>
            ) : null}

            {mountedPages.has("automations") ? (
              <div className={cn("cy-keepalive-pane cy-page-stage", activePage !== "automations" && "is-hidden")}>
                <ErrorBoundary label="AutomationsPage">
                  <AutomationsPage
                    projects={projects}
                    defaultWorkspace={effectiveWorkspacePath}
                    onOpenThreadInCodex={handleOpenCodexThread}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </div>
            ) : null}

            {mountedPages.has("monitor") ? (
              <div className={cn("cy-keepalive-pane cy-page-stage", activePage !== "monitor" && "is-hidden")}>
                <ErrorBoundary label="MonitorPage">
                  <MonitorPage
                    sessions={sessions}
                    connections={connections}
                    onSelectSession={(sid) => {
                      handleSelectSession(sid);
                      setActivePage("codey");
                    }}
                    onOpenCodexThread={handleOpenCodexThread}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </div>
            ) : null}

            {mountedPages.has("settings") ? (
              <div className={cn("cy-keepalive-pane cy-page-stage", activePage !== "settings" && "is-hidden")}>
                <ErrorBoundary label="SettingsPage">
                  <SettingsPage
                    themePref={themePref}
                    onChangeTheme={setThemePref}
                    uiScale={uiScale}
                    onChangeUiScale={setUiScale}
                    chatDensity={chatDensity}
                    onChangeChatDensity={setChatDensity}
                    connections={connections}
                    onConnectionsUpdated={() => void refreshConnections()}
                    projects={projects}
                    onProjectsUpdated={setProjects}
                    nativeStatus={nativeStatus}
                    onReconnectNative={handleReconnectNative}
                    onOpenModelsModal={(startAdding, editModelId) => {
                      setModelsInitialAdding(Boolean(startAdding));
                      setModelsEditId(editModelId ?? null);
                      setModelsOpen(true);
                    }}
                    onNotify={handlePageNotify}
                  />
                </ErrorBoundary>
              </div>
            ) : null}
          </Suspense>
        </div>
      )}

      {/* Modals */}
      <SummaryModal
        session={summarySession}
        requesting={summaryRequesting}
        error={summaryError}
        onRetry={(sid) => void requestSummary(sid, true)}
        onClose={() => {
          setSummarySessionId(null);
          setSummaryError("");
        }}
      />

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
        sessions={sessions}
        onClose={() => setCommandOpen(false)}
        onSelectSession={(id) => {
          handleSelectSession(id);
          setActivePage("codey");
        }}
        onNavigatePage={setActivePage}
        onNewChat={() => {
          setActivePage("codey");
          handleStartNewChat({ kind: "loose" });
        }}
        onNewProject={() => void handleCreateProject()}
        onOpenGlobal={() => {
          setActivePage("codey");
          void handleOpenGlobal();
        }}
        onOpenHistory={() => setHistoryOpen(true)}
        onOpenModels={() => {
          setModelsInitialAdding(false);
          setModelsEditId(null);
          setModelsOpen(true);
        }}
        onOpenMonitor={() => setActivePage("monitor")}
        onToggleSidebar={handleToggleSidebar}
        onToggleInspector={() =>
          handleChangeAsideMode(asideMode === "collapsed" ? "normal" : "collapsed")
        }
        onChangeTheme={setThemePref}
      />

      <ErrorBoundary label="HistoryModal" onReset={() => setHistoryOpen(false)}>
        <HistoryModal
          open={historyOpen}
          onClose={() => setHistoryOpen(false)}
          models={coordState?.models || []}
          connections={connections}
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
          onRefreshConnections={refreshConnections}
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
          onClose={() => setSvgDocument(null)}
          onToast={pushToast}
        />
      </ErrorBoundary>

      <ArtifactPreviewModal
        preview={artifactPreview}
        onClose={() => setArtifactPreview(null)}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default App;
