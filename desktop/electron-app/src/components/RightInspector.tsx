import { translate as translateUi } from "../i18n";
import React, {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  CoordinatorState,
  GitStatusResponse,
  ModelConnections,
  OpenWorkspace,
  SessionSummary,
  SvgDocumentRef,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { ACTIVE_AGENT_STATUSES, cn } from "../lib/format";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import { isV1RunActive } from "../lib/v1Adapters";
import {
  IconActivity,
  IconArrowLeft,
  IconBot,
  IconCalendar,
  IconCheck,
  IconChevronRight,
  IconCode,
  IconDatabase,
  IconFolder,
  IconFolderOpen,
  IconGitBranch,
  IconGlobe,
  IconKey,
  IconLayers,
  IconMaximize,
  IconMinimize,
  IconSummary,
  IconTerminal,
  IconX,
} from "./Icons";
import { TaskArchitecture } from "./TaskArchitecture";
import { AgentGroups } from "./AgentGroups";
import { GitChangesPanel } from "./GitChangesPanel";
import { EventTimeline } from "./EventTimeline";
import { SummaryModal } from "./SummaryModal";
import "../styles/inspector.css";
import { ExecutionPanel } from "./ExecutionPanel";

export type InspectorMode = "collapsed" | "normal" | "expanded";
export type InspectorWorkTab = "work" | "memory" | "credentials";
type InspectorSection =
  | "tasks"
  | "agents"
  | "changes"
  | "execution"
  | "events"
  | "summary"
  | InspectorWorkTab;

export interface InspectorWorkDrawer {
  showWork: boolean;
  showMemory: boolean;
  showCredentials: boolean;
  workCount: number;
  runningWorkCount: number;
  workSignature?: string;
  activeTab: InspectorWorkTab | null;
  onActiveTabChange: (tab: InspectorWorkTab | null) => void;
  renderPanel: (tab: InspectorWorkTab) => React.ReactNode;
}

export interface RightInspectorProps {
  toolsRef?: React.Ref<HTMLDivElement>;
  onToggleBrowserDock?: () => void;
  browserDockActive?: boolean;
  workerWorkspace?: ReturnType<typeof import("./useAgentWorkspace").useAgentWorkspace>;
  mode: InspectorMode;
  onChangeMode: (mode: InspectorMode) => void;
  onDetailVisible?: (visible: boolean) => void;
  state: CoordinatorState | null;
  session: SessionSummary | null;
  workspacePath: string;
  delegationEnabled?: boolean;
  preferAgentsTab?: boolean;
  connections?: ModelConnections | null;
  summaryRefreshNonce?: number;
  workDrawer?: InspectorWorkDrawer;
  onInterruptAgent: (threadId: string, turnId: string) => Promise<void>;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onOpenArtifact: (sessionId: string, path: string) => Promise<void>;
  onOpenInApp: OpenWorkspace;
  onReviewGitChanges?: (prompt: string) => void;
  onOpenChat?: (chatId: string, scrollToSeq?: number) => void;
  onOpenV1File?: (fileId: string, name?: string) => void;
  onFollowUpTask?: (taskId: string, text: string, requestId: string) => Promise<void>;
  onReviewTask?: (taskId: string, expectedRunId: string, note: string) => Promise<void>;
}

const GIT_POLL_INTERVAL_MS = 12000;
const GIT_STALE_REFRESH_MS = 4000;
const SESSION_HYDRATION_GRACE_MS = 900;

function isWorkSection(section: InspectorSection | null): section is InspectorWorkTab {
  return section === "work" || section === "memory" || section === "credentials";
}
const RUNNING_TASK_STATES = new Set([
  "running",
  "open",
  "active",
  "in_progress",
  "working",
  "review",
  "reviewing",
  "verifying",
]);
const DONE_TASK_STATES = new Set(["done", "completed", "passed", "succeeded"]);

function gitStatusFingerprint(res: GitStatusResponse | null): string {
  return JSON.stringify(res);
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function RightInspector({
  toolsRef,
  onToggleBrowserDock,
  browserDockActive = false,
  workerWorkspace,
  mode,
  onChangeMode,
  onDetailVisible,
  state,
  session,
  workspacePath,
  delegationEnabled,
  connections,
  summaryRefreshNonce = 0,
  workDrawer,
  onInterruptAgent,
  onOpenSvg,
  onOpenArtifact,
  onOpenInApp,
  onReviewGitChanges,
  onOpenChat,
  onOpenV1File,
  onFollowUpTask,
  onReviewTask,
}: RightInspectorProps) {
  const { t, locale } = useI18n();
  const [activeSection, setActiveSection] = useState<InspectorSection | null>(
    () => workDrawer?.activeTab ?? null
  );
  const detailVisible = mode !== "collapsed" && activeSection !== null;
  useLayoutEffect(() => {
    onDetailVisible?.(detailVisible);
    return () => onDetailVisible?.(false);
  }, [detailVisible, onDetailVisible]);
  const [menuEntering, setMenuEntering] = useState<boolean>(false);
  const prevModeRef = useRef<InspectorMode>(mode);
  const prevSectionRef = useRef<InspectorSection | null>(workDrawer?.activeTab ?? null);
  const [unreadSections, setUnreadSections] = useState<
    Partial<Record<InspectorSection, boolean>>
  >({});
  const [gitStatus, setGitStatus] = useState<GitStatusResponse | null>(null);
  const [gitLoading, setGitLoading] = useState<boolean>(false);
  const asideRef = useRef<HTMLElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const gitReqSeqRef = useRef<number>(0);
  const gitStatusCwdRef = useRef<string>("");
  const gitStatusFpRef = useRef<string>("null");
  const lastGitFetchAtRef = useRef<number>(0);
  const prevExternalWorkTabRef = useRef<InspectorWorkTab | null>(
    workDrawer?.activeTab ?? null
  );
  const seenSigRef = useRef<Partial<Record<InspectorSection, string>>>({});
  const baselineGraceUntilRef = useRef<number>(
    Date.now() + SESSION_HYDRATION_GRACE_MS
  );

  const sessionId = session?.id ?? state?.selected ?? null;
  const rootThreadId = session?.thread_id ?? null;

  useEffect(() => {
    setActiveSection(null);
    baselineGraceUntilRef.current = Date.now() + SESSION_HYDRATION_GRACE_MS;
    const preservedWorkSig = seenSigRef.current.work;
    seenSigRef.current = preservedWorkSig !== undefined ? { work: preservedWorkSig } : {};
    setUnreadSections((prev) => (prev.work ? { work: true } : {}));
  }, [sessionId]);

  // Synchronize external work tab selection (e.g. left sidebar or inline proposal card)
  const externalWorkTab = workDrawer?.activeTab ?? null;
  useEffect(() => {
    const prev = prevExternalWorkTabRef.current;
    prevExternalWorkTabRef.current = externalWorkTab;
    if (externalWorkTab) {
      setUnreadSections((curr) =>
        curr[externalWorkTab] ? { ...curr, [externalWorkTab]: false } : curr
      );
      startTransition(() => {
        setActiveSection(externalWorkTab);
      });
    } else if (prev) {
      startTransition(() => {
        setActiveSection((curr) => (curr === prev ? null : curr));
      });
    }
  }, [externalWorkTab]);

  // Play the menu entrance ONLY when opening collapsed -> normal or drilling back to menu,
  // and clear it immediately after so expanded -> normal or keep-alive tab restores
  // never replay row animations.
  useEffect(() => {
    const prevMode = prevModeRef.current;
    const prevSection = prevSectionRef.current;
    prevModeRef.current = mode;
    prevSectionRef.current = activeSection;
    const openingFromCollapsed = prevMode === "collapsed" && mode === "normal" && activeSection === null;
    const returningToMenu = prevSection !== null && activeSection === null && mode !== "collapsed";
    if (openingFromCollapsed || returningToMenu) {
      setMenuEntering(true);
      const timer = window.setTimeout(() => {
        setMenuEntering(false);
      }, 380);
      return () => window.clearTimeout(timer);
    }
    if (mode === "collapsed" || activeSection !== null) {
      setMenuEntering(false);
    }
    return undefined;
  }, [mode, activeSection]);

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [activeSection, sessionId]);

  const tasks = state?.tasks ?? [];
  const agents = state?.agents ?? [];
  const events = state?.events ?? [];

  const models = useMemo(() => {
    const raw = state?.models ?? [];
    const customIds = new Set<string>();
    if (connections) {
      for (const cm of connections.models || []) {
        if (cm.id) customIds.add(cm.id);
      }
      for (const pm of connections.preferenceModels || []) {
        if (pm.source === "api" && pm.id) customIds.add(pm.id);
      }
    }
    const allowOpenAi =
      !connections || Boolean(connections.openai || connections.chatgpt);

    return raw.filter((model) => {
      const id = model.id || model.model || "";
      if (
        !id ||
        id === "subwake-unconfigured" ||
        model.model === "subwake-unconfigured"
      ) {
        return false;
      }
      if (allowOpenAi) return true;
      return id.startsWith("subwake-custom-") || customIds.has(id);
    });
  }, [state?.models, connections]);

  const nonRootAgents = useMemo(
    () =>
      agents.filter(
        (agent) => agent.thread_id && agent.thread_id !== rootThreadId
      ),
    [agents, rootThreadId]
  );

  const activeSubagentCount = useMemo(
    () =>
      nonRootAgents.filter(
        (agent) =>
          isV1RunActive(agent.status) ||
          ACTIVE_AGENT_STATUSES.has(agent.status || "")
      ).length,
    [nonRootAgents]
  );

  const taskStats = useMemo(() => {
    let running = 0;
    let done = 0;
    for (const tk of tasks) {
      const state = String(tk.state || "").toLowerCase();
      if (isV1RunActive(tk.run_state) || RUNNING_TASK_STATES.has(state)) {
        running += 1;
      } else if (DONE_TASK_STATES.has(state)) {
        done += 1;
      }
    }
    return { total: tasks.length, running, done };
  }, [tasks]);

  const displayPath = workerWorkspace?.path ?? (session?.cwd || workspacePath || "");
  const isolated = workerWorkspace?.workspace?.kind === "worktree";
  const unavailable = workerWorkspace && !workerWorkspace.path;
  const isCollapsed = mode === "collapsed";
  const isExpanded = mode === "expanded";

  // Compute per-section freshness signatures so a red dot appears ONLY when new content arrives
  const sectionSignatures = useMemo<Partial<Record<InspectorSection, string>>>(() => {
    const tasksSig = tasks
      .map(
        (tk) =>
          `${tk.id}:${tk.state}:${tk.run_state || ""}:${tk.updated_at || 0}:${tk.outputs?.length || 0}`
      )
      .join("|");
    const agentsSig = nonRootAgents
      .map(
        (ag) =>
          `${ag.thread_id}:${ag.status || ""}:${ag.updated_at || 0}:${ag.steps || 0}`
      )
      .join("|");
    const eventsSig =
      events.length > 0
        ? `${events.length}:${events[0]?.seq ?? 0}:${events[events.length - 1]?.seq ?? 0}`
        : "";
    const summarySig = sessionId
      ? `${summaryRefreshNonce}:${session?.prompt_summary?.status || ""}:${session?.prompt_summary?.text?.length || 0}`
      : "";
    const changesSig =
      gitStatus && gitStatusCwdRef.current === displayPath
        ? gitStatusFingerprint(gitStatus)
        : undefined;
    const workSig = workDrawer?.workSignature;

    const sigs: Partial<Record<InspectorSection, string>> = {
      tasks: tasksSig,
      agents: agentsSig,
      events: eventsSig,
      summary: summarySig,
    };
    if (changesSig !== undefined) sigs.changes = changesSig;
    if (workSig !== undefined) sigs.work = workSig;
    return sigs;
  }, [
    tasks,
    nonRootAgents,
    events,
    sessionId,
    summaryRefreshNonce,
    session?.prompt_summary?.status,
    session?.prompt_summary?.text?.length,
    gitStatus,
    displayPath,
    workDrawer?.workSignature,
  ]);

  // Mark sections unread only when their signature genuinely changes after initial hydration
  useEffect(() => {
    const inGrace = Date.now() < baselineGraceUntilRef.current;
    const newlyUnread: InspectorSection[] = [];
    const sectionsToCheck: InspectorSection[] = [
      "tasks",
      "agents",
      "changes",
      "events",
      "summary",
      "work",
    ];

    for (const sec of sectionsToCheck) {
      const nextSig = sectionSignatures[sec];
      if (nextSig === undefined) continue;
      const prevSig = seenSigRef.current[sec];

      if (activeSection === sec) {
        seenSigRef.current[sec] = nextSig;
        continue;
      }

      if (prevSig === undefined) {
        // First observation establishes baseline (no false red dot on initial load)
        seenSigRef.current[sec] = nextSig;
        continue;
      }

      if (prevSig !== nextSig) {
        if (sec !== "work" && inGrace) {
          seenSigRef.current[sec] = nextSig;
        } else if (nextSig !== "") {
          seenSigRef.current[sec] = nextSig;
          newlyUnread.push(sec);
        } else {
          seenSigRef.current[sec] = nextSig;
        }
      }
    }

    if (newlyUnread.length > 0) {
      setUnreadSections((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const sec of newlyUnread) {
          if (!next[sec]) {
            next[sec] = true;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [sectionSignatures, activeSection]);

  const openSection = useCallback(
    (section: InspectorSection) => {
      const currSig = sectionSignatures[section];
      if (currSig !== undefined) {
        seenSigRef.current[section] = currSig;
      }
      setUnreadSections((prev) =>
        prev[section] ? { ...prev, [section]: false } : prev
      );
      if (isWorkSection(section)) {
        workDrawer?.onActiveTabChange(section);
      } else if (workDrawer?.activeTab) {
        workDrawer.onActiveTabChange(null);
      }
      startTransition(() => {
        setActiveSection(section);
      });
    },
    [sectionSignatures, workDrawer]
  );

  const backToMenu = useCallback(() => {
    if (workDrawer?.activeTab) {
      workDrawer.onActiveTabChange(null);
    }
    startTransition(() => {
      setActiveSection(null);
    });
  }, [workDrawer]);

  const applyGitStatus = useCallback((next: GitStatusResponse | null) => {
    const nextFp = gitStatusFingerprint(next);
    if (nextFp === gitStatusFpRef.current) {
      return;
    }
    gitStatusFpRef.current = nextFp;
    setGitStatus(next);
  }, []);

  const fetchGitStatus = useCallback(
    async (targetCwd: string, showSpinner: boolean) => {
      if (!targetCwd || !hasDesktopBridge()) {
        return;
      }
      const reqId = ++gitReqSeqRef.current;
      if (showSpinner) {
        setGitLoading(true);
      }
      try {
        const res = await desktopBridge.gitStatus(targetCwd);
        if (gitReqSeqRef.current !== reqId) return;
        gitStatusCwdRef.current = targetCwd;
        lastGitFetchAtRef.current = Date.now();
        applyGitStatus(res);
      } catch {
        if (gitReqSeqRef.current !== reqId) return;
        if (gitStatusCwdRef.current !== targetCwd) {
          gitStatusCwdRef.current = targetCwd;
          lastGitFetchAtRef.current = Date.now();
          applyGitStatus({
            isRepo: false,
            cwd: targetCwd,
            branch: null,
            upstream: null,
            ahead: 0,
            behind: 0,
            staged: [],
            unstaged: [],
            untracked: [],
            totalCount: 0,
          });
        }
      } finally {
        if (gitReqSeqRef.current === reqId) {
          setGitLoading(false);
        }
      }
    },
    [applyGitStatus]
  );

  // Reset git state immediately when workspace path changes
  useEffect(() => {
    gitReqSeqRef.current += 1;
    delete seenSigRef.current.changes;
    setUnreadSections((prev) =>
      prev.changes ? { ...prev, changes: false } : prev
    );
    if (!displayPath) {
      gitStatusCwdRef.current = "";
      lastGitFetchAtRef.current = 0;
      applyGitStatus(null);
      setGitLoading(false);
      return;
    }
    if (gitStatusCwdRef.current !== displayPath) {
      gitStatusCwdRef.current = "";
      lastGitFetchAtRef.current = 0;
      applyGitStatus(null);
    }
  }, [displayPath, applyGitStatus]);

  // Perform a single lightweight git summary fetch when opening the inspector for a new workspace
  useEffect(() => {
    if (!displayPath || isCollapsed || !hasDesktopBridge()) {
      return;
    }
    if (gitStatusCwdRef.current !== displayPath) {
      void fetchGitStatus(displayPath, activeSection === "changes");
    }
  }, [displayPath, isCollapsed, activeSection, fetchGitStatus]);

  // Poll git status ONLY while actively viewing the Changes detail view
  useEffect(() => {
    if (
      !displayPath ||
      isCollapsed ||
      activeSection !== "changes" ||
      !hasDesktopBridge()
    ) {
      return;
    }

    const isStale =
      gitStatusCwdRef.current !== displayPath ||
      Date.now() - lastGitFetchAtRef.current > GIT_STALE_REFRESH_MS;
    if (isStale) {
      void fetchGitStatus(displayPath, gitStatusCwdRef.current !== displayPath);
    }

    const handleFocus = () => {
      void fetchGitStatus(displayPath, false);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void fetchGitStatus(displayPath, false);
      }
    };

    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchGitStatus(displayPath, false);
      }
    }, GIT_POLL_INTERVAL_MS);

    return () => {
      gitReqSeqRef.current += 1;
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.clearInterval(timer);
    };
  }, [displayPath, isCollapsed, activeSection, fetchGitStatus]);

  const handleManualGitRefresh = useCallback(() => {
    if (!displayPath) return;
    void fetchGitStatus(displayPath, true);
  }, [displayPath, fetchGitStatus]);

  const handleOpenInApp = (action: Parameters<OpenWorkspace>[1]) => {
    if (displayPath) onOpenInApp(displayPath, action);
  };

  // In a narrow stage the detail panel floats above the composer. Track the
  // actual dock so a multiline draft or attachments can grow without hiding Send.
  useEffect(() => {
    if (mode !== "normal" || activeSection === null) return;
    const panel = asideRef.current;
    const dock = panel?.parentElement?.querySelector<HTMLElement>(".cy-chat-workspace .cy-composer-dock");
    if (!panel || !dock) return;
    const measure = () => panel.style.setProperty("--composer-height", `${dock.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    return () => {
      observer.disconnect();
      panel.style.removeProperty("--composer-height");
    };
  }, [mode, activeSection]);

  // Keep detail views open while working. Dismiss the floating menu for both
  // pointer users and people who return directly to typing from the keyboard.
  useEffect(() => {
    if (isCollapsed || activeSection !== null) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (asideRef.current?.contains(target)) return;
      if (target.closest('[data-inspector-toggle="true"]')) return;
      onChangeMode("collapsed");
    };
    const handleComposerInput = (event: Event) => {
      if (event.target instanceof Element && event.target.matches(".cy-composer-textarea")) {
        onChangeMode("collapsed");
      }
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("beforeinput", handleComposerInput, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("beforeinput", handleComposerInput, true);
    };
  }, [isCollapsed, activeSection, onChangeMode]);

  const handleAsideKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.defaultPrevented) return;
      if (activeSection === null) {
        if (event.key === "Escape" && !isCollapsed) {
          event.preventDefault();
          onChangeMode("collapsed");
        }
        return;
      }
      if (event.key === "ArrowLeft" && event.altKey) {
        event.preventDefault();
        backToMenu();
        return;
      }
      if (event.key === "Escape" && !isEditableElement(event.target)) {
        event.preventDefault();
        backToMenu();
      }
    },
    [activeSection, backToMenu, isCollapsed, onChangeMode]
  );

  const gitChangeCount = gitStatus?.isRepo ? gitStatus.totalCount : 0;

  interface InspectorMenuItem {
    id: InspectorSection;
    title: string;
    statusText: string;
    statusTone: "live" | "warn" | "muted" | "none";
    icon: React.ReactNode;
    iconAccent: "blue" | "indigo" | "emerald" | "amber" | "cyan" | "violet" | "coral" | "purple" | "gold";
  }

  const workspaceItems = useMemo<InspectorMenuItem[]>(() => {
    const tasksTitle = t(
      delegationEnabled ? "delegation.tabs.tasks" : "inspector.tabTasks"
    );
    const agentsTitle = t(
      delegationEnabled ? "delegation.tabs.agents" : "inspector.tabAgents"
    );
    const changesTitle = t(
      delegationEnabled ? "delegation.tabs.changes" : "inspector.tabChanges"
    );
    const eventsTitle = t(
      delegationEnabled ? "delegation.tabs.events" : "inspector.tabEvents"
    );

    const tasksStatus =
      taskStats.running > 0
        ? t("inspector.menuTasksRunning", {
            running: taskStats.running,
            total: taskStats.total,
          }).split(" · ")[0]
        : "";

    const agentsStatus =
      activeSubagentCount > 0
        ? t("inspector.menuAgentsRunning", {
            running: activeSubagentCount,
            total: nonRootAgents.length,
          }).split(" · ")[0]
        : "";

    const changesStatus =
      gitStatus?.isRepo && gitStatus.branch ? gitStatus.branch : "";

    const items: InspectorMenuItem[] = [
      {
        id: "tasks",
        title: tasksTitle,
        statusText: tasksStatus,
        statusTone: taskStats.running > 0 ? "live" : "none",
        icon: <IconLayers size={13.5} />,
        iconAccent: "blue",
      },
      {
        id: "agents",
        title: agentsTitle,
        statusText: agentsStatus,
        statusTone: activeSubagentCount > 0 ? "live" : "none",
        icon: <IconBot size={13.5} />,
        iconAccent: "indigo",
      },
      {
        id: "changes",
        title: changesTitle,
        statusText: changesStatus,
        statusTone: gitChangeCount > 0 ? "warn" : changesStatus ? "muted" : "none",
        icon: <IconGitBranch size={13.5} />,
        iconAccent: gitChangeCount > 0 ? "amber" : "emerald",
      },
      {
        id: "events",
        title: eventsTitle,
        statusText: "",
        statusTone: "none",
        icon: <IconActivity size={13.5} />,
        iconAccent: "cyan",
      },
    ];

    if (sessionId) {
      items.push({
        id: "execution",
        title: t("inspector.tabExecution"),
        statusText: "",
        statusTone: "none",
        icon: <IconTerminal size={13.5} />,
        iconAccent: "purple",
      });
      items.push({
        id: "summary",
        title: t("sidebar.summaryTitle"),
        statusText: "",
        statusTone: "none",
        icon: <IconSummary size={13.5} />,
        iconAccent: "violet",
      });
    }

    return items;
  }, [
    t,
    delegationEnabled,
    taskStats,
    activeSubagentCount,
    nonRootAgents.length,
    gitStatus,
    gitChangeCount,
    sessionId,
  ]);

  const showWork = Boolean(workDrawer?.showWork);
  const showMemory = Boolean(workDrawer?.showMemory);
  const showCredentials = Boolean(workDrawer?.showCredentials);
  const workCount = workDrawer?.workCount ?? 0;
  const runningWorkCount = workDrawer?.runningWorkCount ?? 0;

  const longTermItems = useMemo<InspectorMenuItem[]>(() => {
    if (!showWork && !showMemory && !showCredentials) return [];
    const list: InspectorMenuItem[] = [];
    if (showWork) {
      const workStatus =
        runningWorkCount > 0
          ? t("inspector.menuWorkRunning", {
              running: runningWorkCount,
              total: workCount,
            }).split(" · ")[0]
          : "";
      list.push({
        id: "work",
        title: t("workChat.work"),
        statusText: workStatus,
        statusTone: runningWorkCount > 0 ? "live" : "none",
        icon: <IconCalendar size={13.5} />,
        iconAccent: "coral",
      });
    }
    if (showMemory) {
      list.push({
        id: "memory",
        title: t("workChat.memory"),
        statusText: "",
        statusTone: "none",
        icon: <IconDatabase size={13.5} />,
        iconAccent: "purple",
      });
    }
    if (showCredentials) {
      list.push({
        id: "credentials",
        title: t("workChat.credentials"),
        statusText: "",
        statusTone: "none",
        icon: <IconKey size={13.5} />,
        iconAccent: "gold",
      });
    }
    return list;
  }, [showWork, showMemory, showCredentials, workCount, runningWorkCount, t]);

  const allSectionItems = useMemo(
    () => [...workspaceItems, ...longTermItems],
    [workspaceItems, longTermItems]
  );

  // The browser is a toggle in the first group, without a drill-in view.
  const workspaceOptionCount = workspaceItems.length + (onToggleBrowserDock ? 1 : 0);
  const optionCount = workspaceOptionCount + longTermItems.length;
  const handleMenuKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      const total = optionCount;
      if (total <= 0) return;
      let nextIndex: number | null = null;
      if (event.key === "ArrowDown") {
        nextIndex = (index + 1) % total;
      } else if (event.key === "ArrowUp") {
        nextIndex = (index - 1 + total) % total;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = total - 1;
      }
      if (nextIndex !== null) {
        event.preventDefault();
        optionRefs.current[nextIndex]?.focus();
      }
    },
    [optionCount]
  );

  const activeSectionMeta = useMemo(
    () => allSectionItems.find((item) => item.id === activeSection) ?? null,
    [allSectionItems, activeSection]
  );

  const windowControls = (
    <div className="cy-inspector-actions">
      <button
        type="button"
        className={cn("cy-icon-btn", isExpanded && "is-active")}
        tabIndex={isCollapsed ? -1 : 0}
        title={
          isExpanded ? t("inspector.restoreWidth") : t("inspector.expandWide")
        }
        aria-label={
          isExpanded ? t("inspector.restoreWidth") : t("inspector.expandWide")
        }
        aria-pressed={isExpanded}
        onClick={() => onChangeMode(isExpanded ? "normal" : "expanded")}
      >
        {isExpanded ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
      </button>

      <button
        type="button"
        className="cy-icon-btn"
        tabIndex={isCollapsed ? -1 : 0}
        title={t("app.close")}
        aria-label={t("app.close")}
        onClick={() => onChangeMode("collapsed")}
      >
        <IconX size={14} />
      </button>
    </div>
  );

  const showMenuHeader = activeSection === null && Boolean(displayPath);

  return (
    <aside
      ref={asideRef}
      className="cy-inspector is-floating"
      data-mode={mode}
      data-view={activeSection ?? "menu"}
      data-menu-entering={menuEntering ? "true" : undefined}
      aria-label={t("inspector.title")}
      aria-hidden={isCollapsed}
      onKeyDown={handleAsideKeyDown}
    >
      <div className="cy-inspector-inner">
        <div className="cy-inspector-tools" ref={toolsRef} role="search" aria-label={t("titlebar.commandPalette")} />
        {unavailable && !isCollapsed && (
          <div className="cy-inspector-checkout" role="status">
            <span title={workerWorkspace.error}>
              {workerWorkspace.error
                ? (translateUi(locale, "ui.CouldNotVerifyTheTaskWorkspaceFileActionsAreUnavailable"))
                : workerWorkspace.workspace?.kind === "worktree" && workerWorkspace.workspace.state === "cleaned"
                  ? (translateUi(locale, "ui.TheTaskCheckoutWasRemoved"))
                  : (translateUi(locale, "ui.CheckingTheTaskWorkspace"))}
            </span>
            {(workerWorkspace.error || workerWorkspace.workspace) &&
              <button type="button" className="cy-btn cy-btn-sm" onClick={workerWorkspace.refresh}>{t("app.retry")}</button>}
          </div>
        )}
        {(showMenuHeader || activeSection !== null) && (
          <header
            className={cn(
              "cy-inspector-header",
              activeSection !== null && "is-detail"
            )}
          >
            {activeSection === null ? (
              <div className="cy-inspector-workspace-meta">
                {isolated && <span className="cy-checkout-label">{translateUi(locale, "ui.IsolatedCheckout")}</span>}
                <div className="cy-inspector-path-row">
                  <button type="button" className="cy-inspector-path-pill" tabIndex={isCollapsed ? -1 : 0}
                    title={t("chat.cardCopyPath") + " · " + displayPath} aria-label={t("chat.cardCopyPath")}
                    onClick={() => handleOpenInApp("copy")}>
                    <IconFolder size={12} className="cy-inspector-path-icon" />
                    <span className="cy-inspector-path-text cy-mono">
                      {"\u200E" + displayPath}
                    </span>
                  </button>

                  <div className="cy-inspector-quick-apps">
                    <button
                      type="button"
                      className="cy-inspector-quick-app-btn"
                      tabIndex={isCollapsed ? -1 : 0}
                      title={t("inspector.openExplorer")}
                      aria-label={t("inspector.openExplorer")}
                      onClick={() => handleOpenInApp("explorer")}
                    >
                      <IconFolderOpen size={12.5} />
                    </button>
                    <button
                      type="button"
                      className="cy-inspector-quick-app-btn"
                      tabIndex={isCollapsed ? -1 : 0}
                      title={t("inspector.openTerminal")}
                      aria-label={t("inspector.openTerminal")}
                      onClick={() => handleOpenInApp("terminal")}
                    >
                      <IconTerminal size={12.5} />
                    </button>
                    <button
                      type="button"
                      className="cy-inspector-quick-app-btn"
                      tabIndex={isCollapsed ? -1 : 0}
                      title={t("inspector.openVscode")}
                      aria-label={t("inspector.openVscode")}
                      onClick={() => handleOpenInApp("vscode")}
                    >
                      <IconCode size={12.5} />
                    </button>
                  </div>
                </div>

                {gitStatusCwdRef.current === displayPath && gitStatus?.isRepo && gitStatus.branch && (
                  <div className="cy-inspector-git-row">
                    <button
                      type="button"
                      className={cn(
                        "cy-git-branch-chip",
                        gitStatus.totalCount > 0 && "is-dirty"
                      )}
                      tabIndex={isCollapsed ? -1 : 0}
                      aria-label={`${t("inspector.tabChanges")} · ${gitStatus.branch}`}
                      title={
                        gitStatus.upstream
                          ? `${gitStatus.branch} → ${gitStatus.upstream}`
                          : gitStatus.branch
                      }
                      onClick={() => openSection("changes")}
                    >
                      <IconGitBranch
                        size={11.5}
                        className="cy-git-branch-icon"
                      />
                      <span className="cy-git-branch-name cy-mono">
                        {gitStatus.branch}
                      </span>
                      {(gitStatus.ahead > 0 || gitStatus.behind > 0) && (
                        <span className="cy-git-sync-counts cy-mono cy-tabular">
                          {gitStatus.ahead > 0 && (
                            <span className="cy-git-ahead">
                              ↑{gitStatus.ahead}
                            </span>
                          )}
                          {gitStatus.behind > 0 && (
                            <span className="cy-git-behind">
                              ↓{gitStatus.behind}
                            </span>
                          )}
                        </span>
                      )}
                      {gitStatus.totalCount > 0 && (
                        <span className="cy-git-dirty-badge">
                          <span
                            className="cy-git-dirty-dot"
                            aria-hidden="true"
                          />
                          <span className="cy-git-dirty-count cy-tabular">
                            {gitStatus.totalCount}
                          </span>
                        </span>
                      )}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="cy-inspector-drill-bar">
                <button
                  type="button"
                  className="cy-inspector-back-btn"
                  tabIndex={isCollapsed ? -1 : 0}
                  onClick={backToMenu}
                  aria-label={t("inspector.backToMenu")}
                  title={`${t("inspector.backToMenu")} (Esc)`}
                >
                  <IconArrowLeft size={13.5} />
                  <span>{t("inspector.backToMenu")}</span>
                </button>

                {activeSectionMeta && (
                  <div className="cy-inspector-drill-title">
                    <span
                      className="cy-inspector-drill-icon"
                      data-accent={activeSectionMeta.iconAccent}
                      aria-hidden="true"
                    >
                      {activeSectionMeta.icon}
                    </span>
                    <span className="cy-inspector-drill-name">
                      {activeSectionMeta.title}
                    </span>
                  </div>
                )}

                {windowControls}
              </div>
            )}
          </header>
        )}

        <div
          ref={bodyRef}
          className={cn(
            "cy-inspector-body",
            activeSection === null && "is-menu"
          )}
          id={
            activeSection
              ? `cy-inspector-panel-${activeSection}`
              : "cy-inspector-panel-menu"
          }
        >
          {activeSection === null ? (
            <div key="menu" className="cy-inspector-menu-stage">
              <nav
                className="cy-inspector-group"
                aria-label={t("inspector.title")}
              >
                {workspaceItems.map((item, idx) => (
                  <button
                    key={item.id}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    type="button"
                    id={`cy-inspector-option-${item.id}`}
                    className="cy-inspector-option"
                    data-section={item.id}
                    style={{ "--item-idx": idx } as React.CSSProperties}
                    tabIndex={isCollapsed ? -1 : 0}
                    onClick={() => openSection(item.id)}
                    onKeyDown={(e) => handleMenuKeyDown(e, idx)}
                  >
                    <span
                      className="cy-inspector-option-icon"
                      data-accent={item.iconAccent}
                      aria-hidden="true"
                    >
                      {item.icon}
                    </span>
                    <span className="cy-inspector-option-title">
                      {item.title}
                    </span>
                    <span className="cy-inspector-option-tail">
                      {item.statusText && (
                        <span
                          className={cn(
                            "cy-inspector-option-status",
                            item.id === "changes" && "cy-mono"
                          )}
                          data-tone={item.statusTone}
                        >
                          {item.statusTone === "live" && !unreadSections[item.id] && (
                            <span
                              className="cy-inspector-live-pulse"
                              aria-hidden="true"
                            />
                          )}
                          <span>{item.statusText}</span>
                        </span>
                      )}
                      {unreadSections[item.id] && (
                        <span
                          className="cy-inspector-unread-dot"
                          aria-label={t("inspector.newUpdate")}
                          title={t("inspector.newUpdate")}
                        />
                      )}
                      <IconChevronRight
                        size={13}
                        className="cy-inspector-option-chevron"
                      />
                    </span>
                  </button>
                ))}
                {onToggleBrowserDock && (
                  <button
                    ref={(el) => { optionRefs.current[workspaceItems.length] = el; }}
                    type="button"
                    className="cy-inspector-option"
                    data-section="browser"
                    style={{ "--item-idx": workspaceItems.length } as React.CSSProperties}
                    tabIndex={isCollapsed ? -1 : 0}
                    title={t("titlebar.toggleBrowserDock")}
                    aria-pressed={browserDockActive}
                    onClick={() => {
                      onChangeMode("collapsed");
                      onToggleBrowserDock();
                      asideRef.current?.parentElement
                        ?.querySelector<HTMLButtonElement>("[data-inspector-toggle]")?.focus({ preventScroll: true });
                    }}
                    onKeyDown={(e) => handleMenuKeyDown(e, workspaceItems.length)}
                  >
                    <span className="cy-inspector-option-icon" data-accent="blue" aria-hidden="true">
                      <IconGlobe size={13.5} />
                    </span>
                    <span className="cy-inspector-option-title">{t("nav.browser")}</span>
                    <span className="cy-inspector-option-tail" aria-hidden="true">
                      {browserDockActive
                        ? <IconCheck size={14} className="cy-inspector-browser-check" />
                        : <IconChevronRight size={13} className="cy-inspector-option-chevron" />}
                    </span>
                  </button>
                )}
              </nav>

              {longTermItems.length > 0 && (
                <nav
                  className="cy-inspector-group"
                  aria-label={t("inspector.menuGroupLongTerm")}
                >
                  {longTermItems.map((item, offset) => {
                    const idx = workspaceOptionCount + offset;
                    return (
                      <button
                        key={item.id}
                        ref={(el) => {
                          optionRefs.current[idx] = el;
                        }}
                        type="button"
                        id={`cy-inspector-option-${item.id}`}
                        className="cy-inspector-option"
                        data-section={item.id}
                        style={{ "--item-idx": idx } as React.CSSProperties}
                        tabIndex={isCollapsed ? -1 : 0}
                        onClick={() => openSection(item.id)}
                        onKeyDown={(e) => handleMenuKeyDown(e, idx)}
                      >
                        <span
                          className="cy-inspector-option-icon"
                          data-accent={item.iconAccent}
                          aria-hidden="true"
                        >
                          {item.icon}
                        </span>
                        <span className="cy-inspector-option-title">
                          {item.title}
                        </span>
                        <span className="cy-inspector-option-tail">
                          {item.statusText && (
                            <span
                              className="cy-inspector-option-status"
                              data-tone={item.statusTone}
                            >
                              {item.statusTone === "live" && !unreadSections[item.id] && (
                                <span
                                  className="cy-inspector-live-pulse"
                                  aria-hidden="true"
                                />
                              )}
                              <span>{item.statusText}</span>
                            </span>
                          )}
                          {unreadSections[item.id] && (
                            <span
                              className="cy-inspector-unread-dot"
                              aria-label={t("inspector.newUpdate")}
                              title={t("inspector.newUpdate")}
                            />
                          )}
                          <IconChevronRight
                            size={13}
                            className="cy-inspector-option-chevron"
                          />
                        </span>
                      </button>
                    );
                  })}
                </nav>
              )}
            </div>
          ) : (
            <div key={activeSection} className="cy-inspector-drill-stage">
              {activeSection === "tasks" && (
                <TaskArchitecture
                  sessionId={sessionId}
                  tasks={tasks}
                  agents={agents}
                  models={models}
                  rootThreadId={rootThreadId}
                  wide={isExpanded}
                  delegationEnabled={delegationEnabled}
                  onOpenSvg={onOpenSvg}
                  onOpenArtifact={onOpenArtifact}
                  onOpenChat={onOpenChat}
                  onOpenV1File={onOpenV1File}
                  onFollowUpTask={onFollowUpTask}
                  onReviewTask={onReviewTask}
                />
              )}

              {activeSection === "agents" && (
                <AgentGroups
                  agents={agents}
                  models={models}
                  rootThreadId={rootThreadId}
                  onInterrupt={onInterruptAgent}
                  onOpenChat={onOpenChat}
                />
              )}

              {activeSection === "changes" && !unavailable && (
                <GitChangesPanel
                  key={displayPath}
                  cwd={displayPath}
                  isolated={isolated}
                  status={gitStatusCwdRef.current === displayPath ? gitStatus : null}
                  loading={gitLoading}
                  onRefresh={handleManualGitRefresh}
                  onReviewChanges={onReviewGitChanges}
                />
              )}

              {activeSection === "events" && <EventTimeline events={events} />}

              {activeSection === "execution" && sessionId && !isCollapsed && (
                <ExecutionPanel key={sessionId} chatId={sessionId} running={Boolean(session?.running)}
                  onRestored={handleManualGitRefresh} />
              )}

              {activeSection === "summary" && sessionId && (
                <SummaryModal
                  models={state?.models}
                  variant="embedded"
                  session={session}
                  chatId={sessionId}
                  summaryRefreshNonce={summaryRefreshNonce}
                  requesting={false}
                  error=""
                  onRetry={() => {}}
                  onClose={backToMenu}
                />
              )}

              {isWorkSection(activeSection) && workDrawer
                ? workDrawer.renderPanel(activeSection)
                : null}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
