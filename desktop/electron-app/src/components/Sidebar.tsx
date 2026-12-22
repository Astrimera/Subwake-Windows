import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type {
  LocalProject,
  ModelConnections,
  NewChatTarget,
  SessionSummary,
  StatusTone,
  V1AcpWorker,
  V1CliStatusSnapshot,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { goalCounts, type Goal } from "./ProjectGoals";
import { isDesktopWorker, desktopProduct } from "../lib/desktopWorkers";
import {
  ACTIVE_AGENT_STATUSES,
  cn,
  groupSessions,
  normalizePath,
  sessionActivityKey,
  statusTone,
  type ProjectGroup,
} from "../lib/format";
import type { OpenWorkspace } from "../types/protocol";
import {
  IconActivity,
  IconAlert,
  IconChat,
  IconChevronRight,
  IconCode,
  IconCompose,
  IconCopy,
  IconCpu,
  IconEdit,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconGlobe,
  IconHistory,
  IconMore,
  IconPin,
  IconPlus,
  IconSearch,
  IconSummary,
  IconTerminal,
  IconMonitor,
  IconTrash,
  IconX,
} from "./Icons";

export interface ProjectSidebarActivity {
  managerSessionId?: string | null;
  activeWorkers: number;
  pendingApprovals: number;
}

export interface SidebarProps {
  goals?: Goal[];
  onOpenGoals?: (projectId: string) => void;
  onGoalChat?: (projectId: string) => void;
  open: boolean;
  sessions: SessionSummary[];
  projects: LocalProject[];
  looseRoots: string[];
  selectedSessionId: string | null;
  newTarget: NewChatTarget | null;
  connections: ModelConnections | null;
  error: string;
  coordinatorName?: string | null;
  singleProjectManager?: boolean;
  activeParentProjectId?: string | null;
  activeParentSessionId?: string | null;
  projectActivityById?: Record<string, ProjectSidebarActivity>;
  onSelectSession: (id: string) => void;
  onStartNewChat: (target: NewChatTarget) => void;
  onCreateProject: () => void;
  revealProject?: { id: string };
  onRelocateProject?: (project: LocalProject) => void;
  onRemoveProject?: (project: LocalProject) => void;
  onOpenGlobal: () => void;
  onOpenInApp: OpenWorkspace;
  onOpenHistory: () => void;
  draftButton?: React.ReactNode;
  onOpenModels: () => void;
  onTogglePin: (session: SessionSummary) => void;
  onCancelSessionRun: (session: SessionSummary) => void;
  onOpenRename: (session: SessionSummary) => void;
  onOpenSummary: (session: SessionSummary) => void;
  cliWorkers?: V1AcpWorker[];
  liveCliTurns?: Record<string, V1CliStatusSnapshot>;
  onOpenCliWorkers?: () => void;
}

const COLLAPSED_STORAGE_KEY = "subwake-sidebar-collapsed";
const PROJECT_CHAT_LIMIT = 5;
const LOOSE_CHAT_LIMIT = 8;

type CollapsedMap = Record<string, boolean>;
type StatusFilter = "all" | "running" | "unread" | "error";

const STATUS_FILTER_OPTIONS: Array<{
  id: StatusFilter;
  labelKey: string;
  tone: "mint" | "active" | "accent" | "error";
}> = [
  { id: "all", labelKey: "sidebar.filterAll", tone: "mint" },
  { id: "running", labelKey: "sidebar.filterRunning", tone: "active" },
  { id: "unread", labelKey: "sidebar.filterUnread", tone: "accent" },
  { id: "error", labelKey: "sidebar.filterError", tone: "error" },
];

interface ContextMenuState {
  sessionId: string;
  fallbackSession: SessionSummary;
  x: number;
  y: number;
  alignRight?: boolean;
}

interface ProjectContextMenuState {
  group: ProjectGroup;
  x: number;
  y: number;
  alignRight?: boolean;
}

function matchesStatusFilter(
  session: SessionSummary,
  filter: StatusFilter
): boolean {
  switch (filter) {
    case "running":
      return Boolean(
        session.running ||
          ACTIVE_AGENT_STATUSES.has(session.status) ||
          session.pending_count > 0
      );
    case "unread":
      return (session.unread_count || 0) > 0;
    case "error":
      return Boolean(session.error) || statusTone(session.status) === "error";
    case "all":
    default:
      return true;
  }
}

function readCollapsedMap(): CollapsedMap {
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: CollapsedMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeCollapsedMap(map: CollapsedMap): void {
  try {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function getSessionStatusDisplay(session: SessionSummary): {
  visible: boolean;
  running: boolean;
  tone: StatusTone;
  key: string;
} {
  const running = Boolean(
    session.running || ACTIVE_AGENT_STATUSES.has(session.status)
  );
  const isError =
    Boolean(session.error) || statusTone(session.status) === "error";
  const isPaused = Boolean(session.paused);
  const isWaitingUser = session.status === "waiting_user";
  const isQueued = session.pending_count > 0;
  const visible = running || isError || isPaused || isWaitingUser || isQueued
    || session.status === "waiting_reports";

  let tone: StatusTone = statusTone(session.status);
  if (isError) {
    tone = "error";
  } else if (isWaitingUser) {
    tone = "warn";
  } else if (isPaused) {
    tone = session.running ? "active" : "warn";
  } else if (running) {
    tone = "active";
  } else if (isQueued) {
    tone = "warn";
  }

  return {
    visible,
    running,
    tone,
    key: sessionActivityKey(session),
  };
}

interface SessionContextMenuProps {
  session: SessionSummary;
  x: number;
  y: number;
  alignRight?: boolean;
  onClose: () => void;
  onTogglePin: (session: SessionSummary) => void;
  onOpenRename: (session: SessionSummary) => void;
  onOpenSummary: (session: SessionSummary) => void;
  onCancelSessionRun: (session: SessionSummary) => void;
}

function SessionContextMenu({
  session,
  x,
  y,
  alignRight,
  onClose,
  onTogglePin,
  onOpenRename,
  onOpenSummary,
  onCancelSessionRun,
}: SessionContextMenuProps) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; ready: boolean }>({
    left: x,
    top: y,
    ready: false,
  });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = alignRight ? x - rect.width : x;
    if (left + rect.width > vw - pad) {
      left = vw - rect.width - pad;
    }
    if (left < pad) left = pad;

    let top = y;
    if (top + rect.height > vh - pad) {
      top = Math.max(pad, y - rect.height - 4);
    }
    if (top < pad) top = pad;

    setCoords({ left, top, ready: true });
  }, [x, y, alignRight, session.id]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = menuRef.current?.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]'
        );
        if (!items || items.length === 0) return;
        e.preventDefault();
        const list = Array.from(items);
        const current = list.indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          current === -1
            ? delta > 0
              ? 0
              : list.length - 1
            : (current + delta + list.length) % list.length;
        list[nextIdx]?.focus();
      }
    };
    const onResize = () => onClose();
    const onBlur = () => onClose();
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      onClose();
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
    };
  }, [onClose]);

  const canPin = session.scope !== "global";

  const actions = [
    ...(canPin
      ? [
          {
            id: "pin",
            icon: <IconPin size={14} />,
            label: session.pinned ? t("sidebar.menuUnpin") : t("sidebar.menuPin"),
            run: () => onTogglePin(session),
          },
        ]
      : []),
    {
      id: "rename",
      icon: <IconEdit size={14} />,
      label: t("sidebar.menuRename"),
      run: () => onOpenRename(session),
    },
    {
      id: "summary",
      icon: <IconSummary size={14} />,
      label: t("sidebar.menuSummary"),
      run: () => onOpenSummary(session),
    },
    ...(session.running && session.turn_id ? [{
      id: "cancel-run",
      icon: <IconX size={14} />,
      label: t("v1.cancelRun"),
      run: () => onCancelSessionRun(session),
      dividerBefore: true,
    }] : []),
  ];

  return createPortal(
    <div
      ref={menuRef}
      className={cn("cy-ctx-menu cy-context-menu", coords.ready && "is-ready")}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      role="menu"
      aria-label={t("sidebar.chatActions")}
    >
      {actions.map((action) => (
        <React.Fragment key={action.id}>
          {action.dividerBefore && <div className="cy-ctx-divider" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className="cy-ctx-item"
            onClick={() => {
              onClose();
              action.run();
            }}
          >
            <span className="cy-ctx-icon" aria-hidden="true">
              {action.icon}
            </span>
            <span className="cy-ctx-label">{action.label}</span>
          </button>
        </React.Fragment>
      ))}
    </div>,
    document.body
  );
}

interface ProjectContextMenuProps {
  onOpenGoals?: (projectId: string) => void;
  onGoalChat?: (projectId: string) => void;
  group: ProjectGroup;
  project: LocalProject | null;
  managerSession?: SessionSummary | null;
  singleProjectManager?: boolean;
  x: number;
  y: number;
  alignRight?: boolean;
  onClose: () => void;
  onStartNewChat: (group: ProjectGroup) => void;
  onHideProject: (project: LocalProject) => void;
  hidden: boolean;
  onOpenInApp: OpenWorkspace;
  onRelocateProject?: (project: LocalProject) => void;
  onRemoveProject?: (project: LocalProject) => void;
  onTogglePin?: (session: SessionSummary) => void;
  onOpenRename?: (session: SessionSummary) => void;
  onOpenSummary?: (session: SessionSummary) => void;
  onCancelSessionRun?: (session: SessionSummary) => void;
}

function ProjectContextMenu({
  onOpenGoals,
  onGoalChat,
  group,
  project,
  managerSession,
  singleProjectManager,
  x,
  y,
  alignRight,
  onClose,
  onStartNewChat,
  onOpenInApp,
  onHideProject,
  hidden,
  onRelocateProject,
  onRemoveProject,
  onTogglePin,
  onOpenRename,
  onOpenSummary,
  onCancelSessionRun,
}: ProjectContextMenuProps) {
  const { t, locale } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; ready: boolean }>({
    left: x,
    top: y,
    ready: false,
  });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = alignRight ? x - rect.width : x;
    if (left + rect.width > vw - pad) {
      left = vw - rect.width - pad;
    }
    if (left < pad) left = pad;

    let top = y;
    if (top + rect.height > vh - pad) {
      top = Math.max(pad, y - rect.height - 4);
    }
    if (top < pad) top = pad;

    setCoords({ left, top, ready: true });
  }, [x, y, alignRight, group.id]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = menuRef.current?.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]'
        );
        if (!items || items.length === 0) return;
        e.preventDefault();
        const list = Array.from(items);
        const current = list.indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          current === -1
            ? delta > 0
              ? 0
              : list.length - 1
            : (current + delta + list.length) % list.length;
        list[nextIdx]?.focus();
      }
    };
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      onClose();
    };
    const onResize = () => onClose();
    const onBlur = () => onClose();

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
    };
  }, [onClose]);

  const managerActions: Array<{
    id: string;
    icon: React.ReactNode;
    label: string;
    run: () => void;
    dividerBefore?: boolean;
    danger?: boolean;
  }> =
    singleProjectManager && managerSession
      ? [
          ...(onTogglePin
            ? [
                {
                  id: "pin",
                  icon: <IconPin size={14} />,
                  label: managerSession.pinned
                    ? t("sidebar.menuUnpin")
                    : t("sidebar.menuPin"),
                  run: () => onTogglePin(managerSession),
                },
              ]
            : []),
          ...(onOpenRename
            ? [
                {
                  id: "rename",
                  icon: <IconEdit size={14} />,
                  label: t("sidebar.menuRename"),
                  run: () => onOpenRename(managerSession),
                },
              ]
            : []),
          ...(onOpenSummary
            ? [
                {
                  id: "summary",
                  icon: <IconSummary size={14} />,
                  label: t("sidebar.menuSummary"),
                  run: () => onOpenSummary(managerSession),
                },
              ]
            : []),
          ...(managerSession.running && managerSession.turn_id && onCancelSessionRun
            ? [
                {
                  id: "cancel-run",
                  icon: <IconX size={14} />,
                  label: t("v1.cancelRun"),
                  run: () => onCancelSessionRun(managerSession),
                },
              ]
            : []),
        ]
      : [
          {
            id: "new-chat",
            icon: <IconCompose size={14} />,
            label: singleProjectManager
              ? t("sidebar.openProjectManager", { name: group.label })
              : t("sidebar.newChatInProject", { name: group.label }),
            run: () => onStartNewChat(group),
          },
        ];

  const actions: Array<{
    id: string;
    icon: React.ReactNode;
    label: string;
    run: () => void;
    dividerBefore?: boolean;
    danger?: boolean;
  }> = [
    ...managerActions,
    ...(project && onGoalChat ? [{
      id: "project-goal-chat",
      icon: <IconChat size={14} />,
      label: locale === "zh-CN" ? "让负责人跟进" : "Assign in chat",
      run: () => onGoalChat(project.id),
    }] : []),
    ...(project && onOpenGoals ? [{
      id: "project-goals",
      icon: <IconActivity size={14} />,
      label: locale === "zh-CN" ? "项目跟进" : "Project goals",
      run: () => onOpenGoals(project.id),
    }] : []),
    ...(group.cwd
      ? [
          {
            id: "open-folder",
            icon: <IconFolderOpen size={14} />,
            label: t("sidebar.projectOpenFolder"),
            run: () => onOpenInApp(group.cwd, "explorer"),
            dividerBefore: singleProjectManager && Boolean(managerSession),
          },
          {
            id: "open-terminal",
            icon: <IconTerminal size={14} />,
            label: t("sidebar.projectOpenTerminal"),
            run: () => onOpenInApp(group.cwd, "terminal"),
          },
          {
            id: "open-vscode",
            icon: <IconCode size={14} />,
            label: t("sidebar.projectOpenVscode"),
            run: () => onOpenInApp(group.cwd, "vscode"),
          },
          {
            id: "copy-path",
            icon: <IconCopy size={14} />,
            label: t("chat.cardCopyPath"),
            run: () => onOpenInApp(group.cwd, "copy"),
          },
        ]
      : []),
    ...(project && onRelocateProject ? [{
      id: "relocate-project",
      icon: <IconFolderOpen size={14} />,
      label: t("sidebar.projectRelocate"),
      run: () => onRelocateProject(project),
    }] : []),
    ...(project ? [{
      id: "hide-project",
      icon: <IconChevronRight size={14} />,
      label: hidden ? t("sidebar.projectShow", { name: project.label }) : t("sidebar.projectHide"),
      run: () => onHideProject(project),
    }] : []),
    ...(project && onRemoveProject
      ? [
          {
            id: "remove-project",
            icon: <IconTrash size={14} />,
            label: t("sidebar.projectRemove"),
            run: () => onRemoveProject(project),
            dividerBefore: true,
            danger: true,
          },
        ]
      : []),
  ];

  return createPortal(
    <div
      ref={menuRef}
      className={cn("cy-ctx-menu cy-context-menu", coords.ready && "is-ready")}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      role="menu"
      aria-label={t("sidebar.projectActions")}
    >
      {actions.map((action) => (
        <React.Fragment key={action.id}>
          {action.dividerBefore && <div className="cy-ctx-divider" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={cn("cy-ctx-item", action.danger && "is-danger")}
            onClick={() => {
              onClose();
              action.run();
            }}
          >
            <span className="cy-ctx-icon" aria-hidden="true">
              {action.icon}
            </span>
            <span className="cy-ctx-label">{action.label}</span>
          </button>
        </React.Fragment>
      ))}
    </div>,
    document.body
  );
}

export function Sidebar({
  open,
  sessions,
  projects,
  looseRoots,
  selectedSessionId,
  newTarget,
  connections,
  error,
  coordinatorName = null,
  singleProjectManager = false,
  activeParentProjectId = null,
  activeParentSessionId = null,
  projectActivityById,
  onSelectSession,
  onStartNewChat,
  onCreateProject,
  revealProject,
  onRelocateProject,
  onRemoveProject,
  onOpenGlobal,
  onOpenInApp,
  onOpenHistory,
  draftButton,
  onOpenModels,
  onTogglePin,
  onCancelSessionRun,
  onOpenRename,
  onOpenSummary,
  cliWorkers,
  liveCliTurns,
  onOpenCliWorkers,
  goals = [],
  onOpenGoals,
  onGoalChat,
}: SidebarProps) {
  const { t, locale } = useI18n();
  const counts = goalCounts(goals);
  const goalLabel = locale === "zh-CN" ? "项目跟进" : "Project goals";
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [collapsed, setCollapsed] = useState<CollapsedMap>(readCollapsedMap);
  const [expandedLists, setExpandedLists] = useState<Record<string, boolean>>({});
  const [menuState, setMenuState] = useState<ContextMenuState | null>(null);
  const [projectMenuState, setProjectMenuState] =
    useState<ProjectContextMenuState | null>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);

  const hasActiveFilter =
    filterQuery.trim().length > 0 || statusFilter !== "all";
  const isFiltering = hasActiveFilter;

  useEffect(() => {
    if (!filterOpen) return;
    const frame = window.requestAnimationFrame(() => {
      filterInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [filterOpen]);

  useEffect(() => {
    if (!open) {
      if (menuState) setMenuState(null);
      if (projectMenuState) setProjectMenuState(null);
    }
  }, [open, menuState, projectMenuState]);

  const toggleCollapsed = useCallback((key: string) => {
    setCollapsed((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      writeCollapsedMap(next);
      return next;
    });
  }, []);

  const ensureExpanded = useCallback((key: string) => {
    setCollapsed((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev, [key]: false };
      writeCollapsedMap(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!revealProject) return;
    ensureExpanded(`hidden:${revealProject.id}`);
    ensureExpanded("section:projects");
    setFilterQuery("");
    setStatusFilter("all");
  }, [revealProject, ensureExpanded]);

  const toggleListLimit = useCallback((key: string) => {
    setExpandedLists((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const statusCounts = useMemo(() => {
    let running = 0;
    let unread = 0;
    let errorCount = 0;
    const countedRunningProjectIds = new Set<string>();
    for (const s of sessions) {
      if (s.scope === "global") continue;
      if (matchesStatusFilter(s, "running")) {
        running += 1;
        if (s.project_id) countedRunningProjectIds.add(s.project_id);
      }
      if (matchesStatusFilter(s, "unread")) unread += 1;
      if (matchesStatusFilter(s, "error")) errorCount += 1;
    }
    if (singleProjectManager && projectActivityById) {
      for (const [projectId, activity] of Object.entries(projectActivityById)) {
        if (
          !countedRunningProjectIds.has(projectId) &&
          (activity.activeWorkers > 0 || activity.pendingApprovals > 0)
        ) {
          running += 1;
        }
      }
    }
    return {
      running,
      unread,
      error: errorCount,
    };
  }, [projectActivityById, sessions, singleProjectManager]);

  const filteredSessions = useMemo(() => {
    if (statusFilter === "all") return sessions;
    return sessions.filter(
      (s) => s.scope === "global" || matchesStatusFilter(s, statusFilter)
    );
  }, [sessions, statusFilter]);

  const isDraftingProject = useCallback(
    (group: ProjectGroup): boolean =>
      newTarget?.kind === "project" &&
      ((group.projectId !== undefined &&
        newTarget.projectId === group.projectId) ||
        normalizePath(newTarget.cwd) === group.key),
    [newTarget]
  );

  const sessionsById = useMemo(
    () => new Map(sessions.map((s) => [s.id, s])),
    [sessions]
  );

  const resolveProjectManagerSession = useCallback(
    (group: ProjectGroup): SessionSummary | null => {
      if (group.projectId) {
        const managerId = projectActivityById?.[group.projectId]?.managerSessionId;
        return managerId ? sessionsById.get(managerId) ?? null : null;
      }
      return group.sessions[0] || null;
    },
    [projectActivityById, sessionsById]
  );

  const cliWorkersById = useMemo(
    () => new Map((cliWorkers || []).map((w) => [w.id, w])),
    [cliWorkers]
  );

  const isDedicatedCliSession = useCallback(
    (s: SessionSummary) => {
      if (!s.acp_worker_id || s.scope === "global") return false;
      if (s.project_id && projectActivityById?.[s.project_id]?.managerSessionId === s.id) {
        return false;
      }
      return true;
    },
    [projectActivityById]
  );

  const cliSessions = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    return filteredSessions
      .filter((s) => {
        if (!isDedicatedCliSession(s)) return false;
        if (!q) return true;
        const worker = s.acp_worker_id ? cliWorkersById.get(s.acp_worker_id) : undefined;
        return [s.title, worker?.name || "", worker?.kind || "", s.cwd || ""]
          .join(" ")
          .toLowerCase()
          .includes(q);
      })
      .sort((a, b) => b.updated - a.updated);
  }, [cliWorkersById, filterQuery, filteredSessions, isDedicatedCliSession]);

  const activeCliCount = useMemo(() => {
    let count = 0;
    if (liveCliTurns) {
      for (const turn of Object.values(liveCliTurns)) {
        if (turn.state === "running") count += 1;
      }
    }
    return Math.max(count, cliSessions.filter((s) => s.running).length);
  }, [cliSessions, liveCliTurns]);

  const nonCliFilteredSessions = useMemo(
    () => filteredSessions.filter((s) => !isDedicatedCliSession(s)),
    [filteredSessions, isDedicatedCliSession]
  );

  const groups = useMemo(() => {
    const grouped = groupSessions(
      nonCliFilteredSessions,
      projects,
      looseRoots,
      filterQuery
    );
    if (statusFilter === "all") return grouped;
    return {
      ...grouped,
      projects: grouped.projects.filter((g) => {
        if (g.sessions.length > 0 || isDraftingProject(g)) return true;
        if (!singleProjectManager) return false;
        const manager = resolveProjectManagerSession(g);
        if (manager && matchesStatusFilter(manager, statusFilter)) return true;
        const activity = g.projectId ? projectActivityById?.[g.projectId] : undefined;
        if (statusFilter === "running" && activity && (activity.activeWorkers > 0 || activity.pendingApprovals > 0)) {
          return true;
        }
        return false;
      }),
    };
  }, [
    nonCliFilteredSessions,
    projects,
    looseRoots,
    filterQuery,
    statusFilter,
    isDraftingProject,
    singleProjectManager,
    resolveProjectManagerSession,
    projectActivityById,
  ]);

  const findRegisteredProject = useCallback(
    (group: ProjectGroup): LocalProject | null => {
      if (group.projectId) {
        const byId = projects.find((p) => p.id === group.projectId);
        if (byId) return byId;
      }
      return projects.find((p) => normalizePath(p.cwd) === group.key) || null;
    },
    [projects]
  );

  const openMenuAtPoint = useCallback(
    (session: SessionSummary, x: number, y: number, alignRight = false) => {
      setProjectMenuState(null);
      setMenuState({
        sessionId: session.id,
        fallbackSession: session,
        x,
        y,
        alignRight,
      });
    },
    []
  );

  const openMenuFromButton = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>, session: SessionSummary) => {
      e.stopPropagation();
      if (menuState?.sessionId === session.id) {
        setMenuState(null);
        return;
      }
      const rect = e.currentTarget.getBoundingClientRect();
      openMenuAtPoint(session, rect.right, rect.bottom + 4, true);
    },
    [menuState?.sessionId, openMenuAtPoint]
  );

  const openMenuFromContext = useCallback(
    (e: React.MouseEvent, session: SessionSummary) => {
      e.preventDefault();
      e.stopPropagation();
      openMenuAtPoint(session, e.clientX, e.clientY, false);
    },
    [openMenuAtPoint]
  );

  const openProjectMenuAtPoint = useCallback(
    (group: ProjectGroup, x: number, y: number, alignRight = false) => {
      setMenuState(null);
      setProjectMenuState({
        group,
        x,
        y,
        alignRight,
      });
    },
    []
  );

  const openProjectMenuFromButton = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>, group: ProjectGroup) => {
      e.stopPropagation();
      if (projectMenuState?.group.id === group.id) {
        setProjectMenuState(null);
        return;
      }
      const rect = e.currentTarget.getBoundingClientRect();
      openProjectMenuAtPoint(group, rect.right, rect.bottom + 4, true);
    },
    [openProjectMenuAtPoint, projectMenuState?.group.id]
  );

  const openProjectMenuFromContext = useCallback(
    (e: React.MouseEvent, group: ProjectGroup) => {
      e.preventDefault();
      e.stopPropagation();
      openProjectMenuAtPoint(group, e.clientX, e.clientY, false);
    },
    [openProjectMenuAtPoint]
  );


  const handleStartNewChatInGroup = useCallback(
    (group: ProjectGroup) => {
      ensureExpanded(group.id);
      onStartNewChat({
        kind: "project",
        projectId: group.projectId,
        cwd: group.cwd,
        label: group.label,
      });
    },
    [ensureExpanded, onStartNewChat]
  );

  const activeMenuSession = useMemo(() => {
    if (!menuState) return null;
    return (
      sessions.find((s) => s.id === menuState.sessionId) ||
      menuState.fallbackSession
    );
  }, [menuState, sessions]);

  const activeProjectMenu = useMemo(() => {
    if (!projectMenuState) return null;
    const liveGroup =
      groups.projects.find((g) => g.id === projectMenuState.group.id) ||
      projectMenuState.group;
    return {
      ...projectMenuState,
      group: liveGroup,
      project: findRegisteredProject(liveGroup),
      managerSession: resolveProjectManagerSession(liveGroup),
    };
  }, [findRegisteredProject, groups.projects, projectMenuState, resolveProjectManagerSession]);

  const handleOpenProjectManager = useCallback(
    (group: ProjectGroup, managerSession: SessionSummary | null) => {
      if (managerSession) {
        onSelectSession(managerSession.id);
        return;
      }
      onStartNewChat({
        kind: "project",
        projectId: group.projectId,
        cwd: group.cwd,
        label: group.label,
      });
    },
    [onSelectSession, onStartNewChat]
  );

  const hiddenProjects = projects.filter((p) => collapsed[`hidden:${p.id}`]);
  const visibleProjects = isFiltering ? groups.projects
    : groups.projects.filter((g) => !g.projectId || !collapsed[`hidden:${g.projectId}`]);
  const globalSession = groups.global;
  const globalStatus = globalSession
    ? getSessionStatusDisplay(globalSession)
    : null;
  const isGlobalActive = Boolean(
    globalSession && selectedSessionId === globalSession.id && !newTarget
  );

  const pinnedOpen = isFiltering || !collapsed["section:pinned"];
  const projectsOpen = isFiltering || !collapsed["section:projects"];
  const cliOpen = isFiltering || !collapsed["section:cli"];
  const looseOpen = isFiltering || !collapsed["section:loose"];

  const enabledCliCount = (cliWorkers || []).filter((w) => w.enabled).length;
  const showCliSection = cliSessions.length > 0 || (enabledCliCount > 0 && !isFiltering);
  const showLooseSection =
    groups.loose.length > 0 || newTarget?.kind === "loose";
  const hasAnyFilteredResults =
    groups.pinned.length > 0 ||
    groups.projects.length > 0 ||
    cliSessions.length > 0 ||
    groups.loose.length > 0;

  const customApiCount = connections?.models?.length ?? 0;
  const hasChatGPT = Boolean(connections?.chatgpt);
  const hasOpenAI = Boolean(connections?.openai);
  const isUnconfigured =
    connections !== null && !hasChatGPT && !hasOpenAI && customApiCount === 0;

  const renderSessionRow = (session: SessionSummary, nested = false) => {
    const isActive = selectedSessionId === session.id && !newTarget;
    const isMenuOpen = menuState?.sessionId === session.id;
    const statusInfo = getSessionStatusDisplay(session);
    const title = session.title || t("chat.defaultTitle");
    const boundWorker = session.acp_worker_id ? cliWorkersById.get(session.acp_worker_id) : undefined;
    const liveTurn = liveCliTurns
      ? Object.values(liveCliTurns).find(
          (turn) =>
            turn.state === "running" &&
            (turn.chat_id === session.id || turn.task_id === `chat:${session.id}`)
        )
      : undefined;

    return (
      <div
        key={session.id}
        className={cn(
          "cy-sb-row",
          nested && "is-nested",
          isActive && "is-active",
          isMenuOpen && "is-menu-open"
        )}
        onContextMenu={(e) => openMenuFromContext(e, session)}
      >
        <button
          type="button"
          className="cy-sb-row-btn"
          onClick={() => onSelectSession(session.id)}
          title={liveTurn ? `${title} — ${liveTurn.activity}` : title}
          aria-current={isActive ? "page" : undefined}
        >
          <div className="cy-sb-row-main">
            <span className="cy-sb-row-title-line">
              {session.acp_worker_id ? (
                <span className={cn("cy-sb-cli-tag", isDesktopWorker(boundWorker) && "is-desktop")}
                  title={boundWorker?.name || t("cli.external")}>
                  {boundWorker && isDesktopWorker(boundWorker) ? <>
                    <IconMonitor size={11} />
                    <span>{desktopProduct(boundWorker.kind)}</span>
                  </> : <>
                    <IconTerminal size={10} />
                    <span>{boundWorker?.kind || "cli"}</span>
                  </>}
                </span>
              ) : null}
              <span className="cy-sb-row-title">{title}</span>
            </span>
            {liveTurn ? (
              <span className="cy-sb-row-status" data-tone="done">
                <span className="cy-status-dot cy-sb-row-dot is-breathing" data-tone="done" aria-hidden="true" />
                <span className="cy-sb-row-status-text">{liveTurn.activity}</span>
              </span>
            ) : statusInfo.visible ? (
              <span className="cy-sb-row-status" data-tone={statusInfo.tone}>
                <span
                  className={cn(
                    "cy-status-dot cy-sb-row-dot",
                    statusInfo.running && "is-breathing"
                  )}
                  data-tone={statusInfo.tone}
                  aria-hidden="true"
                />
                <span className="cy-sb-row-status-text">
                  {t(statusInfo.key)}
                </span>
              </span>
            ) : null}
          </div>
          {session.unread_count > 0 && (
            <span
              className="cy-sb-unread cy-tabular"
              aria-label={t("sidebar.unreadLabel", {
                count: session.unread_count,
              })}
            >
              {session.unread_count > 99 ? "99+" : session.unread_count}
            </span>
          )}
        </button>

        <button
          type="button"
          className="cy-sb-row-more"
          onClick={(e) => openMenuFromButton(e, session)}
          title={t("sidebar.chatActions")}
          aria-label={t("sidebar.chatActions")}
          aria-haspopup="menu"
          aria-expanded={isMenuOpen}
        >
          <IconMore size={14} />
        </button>
      </div>
    );
  };

  const renderDraftRow = (nested = false) => (
    <div className={cn("cy-sb-row cy-sb-draft-row is-active", nested && "is-nested")}>
      <div className="cy-sb-row-btn cy-sb-draft-inner">
        <IconCompose size={13} className="cy-sb-draft-icon" />
        <span className="cy-sb-row-title">{t("sidebar.draftNewChat")}</span>
      </div>
    </div>
  );

  return (
    <aside
      className={cn("cy-sidebar", !open && "is-collapsed")}
      aria-hidden={!open}
    >
      <div className="cy-sidebar-inner">
        <div className="cy-sb-actions">
          <button
            type="button"
            className={cn(
              "cy-sb-action-btn",
              newTarget?.kind === "loose" && "is-active"
            )}
            onClick={() => onStartNewChat({ kind: "loose" })}
            title={t("sidebar.newChatTip")}
            aria-label={t("sidebar.newChat")}
          >
            <IconCompose size={18} />
          </button>

          <button
            type="button"
            className="cy-sb-action-btn"
            onClick={onCreateProject}
            title={t("sidebar.newProjectTip")}
            aria-label={t("sidebar.newProject")}
          >
            <IconFolderPlus size={18} />
          </button>

          <button
            type="button"
            className={cn(
              "cy-sb-action-btn",
              (filterOpen || hasActiveFilter) && "is-active"
            )}
            onClick={() => setFilterOpen((prev) => !prev)}
            title={t("sidebar.searchTip")}
            aria-label={t("sidebar.search")}
            aria-pressed={filterOpen}
          >
            <span className="cy-sb-action-icon-wrap">
              <IconSearch size={18} />
              {hasActiveFilter && (
                <span className="cy-sb-filter-dot" aria-hidden="true" />
              )}
            </span>
          </button>

          <button
            type="button"
            className="cy-sb-action-btn"
            onClick={onOpenHistory}
            title={t("sidebar.historyTip")}
            aria-label={t("sidebar.history")}
          >
            <IconHistory size={18} />
          </button>
          {draftButton}
        </div>

        {/* Smooth animated inline filter input & quick status pills */}
        <div className="cy-accordion-body cy-sb-filter-wrap" data-open={filterOpen}>
          <div className="cy-accordion-inner">
            <div className="cy-sb-filter-box">
              <IconSearch size={13} className="cy-sb-filter-icon" />
              <input
                ref={filterInputRef}
                type="text"
                className="cy-sb-filter-input"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setFilterQuery("");
                    setStatusFilter("all");
                    setFilterOpen(false);
                  }
                }}
                placeholder={t("sidebar.searchInputPlaceholder")}
                aria-label={t("sidebar.searchInputPlaceholder")}
                tabIndex={filterOpen && open ? 0 : -1}
              />
              {filterQuery && (
                <button
                  type="button"
                  className="cy-sb-filter-clear"
                  onClick={() => {
                    setFilterQuery("");
                    filterInputRef.current?.focus();
                  }}
                  title={t("app.close")}
                  aria-label={t("app.close")}
                  tabIndex={filterOpen && open ? 0 : -1}
                >
                  <IconX size={12} />
                </button>
              )}
            </div>

            <div
              className="cy-sb-status-pills"
              role="group"
              aria-label={t("sidebar.search")}
            >
              {STATUS_FILTER_OPTIONS.map((opt) => {
                const isSelected = statusFilter === opt.id;
                const count =
                  opt.id === "running"
                    ? statusCounts.running
                    : opt.id === "unread"
                      ? statusCounts.unread
                      : opt.id === "error"
                        ? statusCounts.error
                        : 0;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={cn(
                      "cy-sb-status-pill",
                      isSelected && "is-active",
                      count > 0 && "has-count"
                    )}
                    data-tone={opt.tone}
                    aria-pressed={isSelected}
                    tabIndex={filterOpen && open ? 0 : -1}
                    onClick={() =>
                      setStatusFilter((prev) =>
                        prev === opt.id && opt.id !== "all" ? "all" : opt.id
                      )
                    }
                  >
                    <span className="cy-sb-status-pill-label">
                      {t(opt.labelKey)}
                    </span>
                    {count > 0 && (
                      <span className="cy-sb-status-pill-count cy-tabular">
                        {count > 99 ? "99+" : count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Optional sidebar error */}
        {error && (
          <div className="cy-sb-error-wrap">
            <div className="cy-alert cy-sb-alert" role="alert">
              <IconAlert size={14} className="cy-sb-alert-icon" />
              <span>{error}</span>
            </div>
          </div>
        )}

        {/* Pinned Top-level Global Hub Card (never scrolled away or flex-squished) */}
        <div className="cy-sb-global-wrap">
          <div
            className={cn(
              "cy-sb-global-card",
              isGlobalActive && "is-active",
              !isGlobalActive &&
                Boolean(globalSession && activeParentSessionId === globalSession.id) &&
                "is-child-active",
              globalSession && menuState?.sessionId === globalSession.id && "is-menu-open"
            )}
            onContextMenu={(e) => {
              if (globalSession) openMenuFromContext(e, globalSession);
            }}
          >
            <button
              type="button"
              className="cy-sb-global-btn"
              onClick={onOpenGlobal}
              aria-current={isGlobalActive ? "page" : undefined}
            >
              <span
                className="cy-sb-global-icon"
                data-accent="indigo"
                aria-hidden="true"
              >
                <IconGlobe size={15} />
              </span>
              <span className="cy-sb-global-text">
                <span className="cy-sb-global-title-row">
                  <span className="cy-sb-global-title">
                    {coordinatorName?.trim() || globalSession?.title || t("sidebar.globalSubwake")}
                  </span>
                  <span className="cy-sb-global-badge">
                    {t("sidebar.coordinatorBadge")}
                  </span>
                </span>
                {globalStatus && globalStatus.visible ? (
                  <span
                    className="cy-sb-global-status"
                    data-tone={globalStatus.tone}
                  >
                    <span
                      className={cn(
                        "cy-status-dot cy-sb-row-dot",
                        globalStatus.running && "is-breathing"
                      )}
                      data-tone={globalStatus.tone}
                      aria-hidden="true"
                    />
                    <span className="cy-sb-row-status-text">
                      {t(globalStatus.key)}
                    </span>
                  </span>
                ) : null}
              </span>
              {globalSession && globalSession.unread_count > 0 && (
                <span
                  className="cy-sb-unread cy-tabular"
                  aria-label={t("sidebar.unreadLabel", {
                    count: globalSession.unread_count,
                  })}
                >
                  {globalSession.unread_count > 99 ? "99+" : globalSession.unread_count}
                </span>
              )}
            </button>

            {globalSession && (
              <button
                type="button"
                className="cy-sb-row-more cy-sb-global-more"
                onClick={(e) => openMenuFromButton(e, globalSession)}
                title={t("sidebar.chatActions")}
                aria-label={t("sidebar.chatActions")}
                aria-haspopup="menu"
                aria-expanded={menuState?.sessionId === globalSession.id}
              >
                <IconMore size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Scrollable Workspace Tree */}
        <div
          className="cy-sb-scroll"
          onScroll={() => {
            if (menuState) setMenuState(null);
            if (projectMenuState) setProjectMenuState(null);
          }}
        >
          {/* Empty filter matches state */}
          {isFiltering && !hasAnyFilteredResults && (
            <div className="cy-sb-empty-state">{t("sidebar.emptyMatches")}</div>
          )}

          {/* Pinned Section (hidden when empty) */}
          {groups.pinned.length > 0 && (
            <section className="cy-sb-section">
              <button
                type="button"
                className="cy-sb-section-header"
                onClick={() => toggleCollapsed("section:pinned")}
                aria-expanded={pinnedOpen}
              >
                <IconChevronRight
                  size={12}
                  className={cn("cy-sb-chevron", pinnedOpen && "is-open")}
                />
                <IconPin size={11} className="cy-sb-section-icon" />
                <span className="cy-sb-section-title">{t("sidebar.pinned")}</span>
                <span className="cy-sb-section-count cy-tabular">
                  {groups.pinned.length}
                </span>
              </button>

              <div className="cy-accordion-body" data-open={pinnedOpen}>
                <div className="cy-accordion-inner">
                  <div className="cy-sb-list">
                    {groups.pinned.map((s) => renderSessionRow(s, false))}
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* Projects Section (always shown unless filtering yielded nothing) */}
          {(!isFiltering || groups.projects.length > 0) && (
            <section className="cy-sb-section">
              <div className="cy-sb-section-header-row">
              <button
                type="button"
                className="cy-sb-section-header"
                onClick={() => toggleCollapsed("section:projects")}
                aria-expanded={projectsOpen}
              >
                <IconChevronRight
                  size={12}
                  className={cn("cy-sb-chevron", projectsOpen && "is-open")}
                />
                <span className="cy-sb-section-title">{t("sidebar.projects")}</span>
                {visibleProjects.length > 0 && (
                  <span className="cy-sb-section-count cy-tabular">
                    {visibleProjects.length}
                  </span>
                )}
              </button>
              {onOpenGoals && projects.length > 0 && (
                <button type="button" className="cy-goal-launch" data-attention={counts.pending > 0}
                  aria-label={goalLabel} title={goalLabel} onClick={() => onOpenGoals("")}>
                  {locale === "zh-CN" ? "跟进" : "Goals"} {counts.pending ? (locale === "zh-CN" ? counts.pending + " 待处理" : counts.pending + " pending") : counts.open || ""}
                </button>
              )}
              </div>

              <div className="cy-accordion-body" data-open={projectsOpen}>
                <div className="cy-accordion-inner">
                  {visibleProjects.length === 0 && !hiddenProjects.length ? (
                    <button
                      type="button"
                      className="cy-sb-empty-btn"
                      onClick={onCreateProject}
                    >
                      <IconFolderPlus size={14} />
                      <span>{t("sidebar.emptyProjects")}</span>
                    </button>
                  ) : (
                    <div className="cy-sb-projects-list">
                      {visibleProjects.map((group) => {
                        const isDraftingHere = isDraftingProject(group);
                        const isProjectMenuOpen =
                          projectMenuState?.group.id === group.id;

                        if (singleProjectManager) {
                          const count = goalCounts(goals, group.projectId ?? undefined);
                          const managerSession = resolveProjectManagerSession(group);
                          const managerStatus = managerSession
                            ? getSessionStatusDisplay(managerSession)
                            : null;
                          const activity = group.projectId
                            ? projectActivityById?.[group.projectId]
                            : undefined;
                          const activeWorkers = activity?.activeWorkers ?? 0;
                          const pendingApprovals = activity?.pendingApprovals ?? 0;
                          const isProjectActive = Boolean(
                            isDraftingHere ||
                              (managerSession &&
                                selectedSessionId === managerSession.id &&
                                !newTarget)
                          );
                          const isChildActive = Boolean(
                            !isProjectActive &&
                              group.projectId &&
                              activeParentProjectId === group.projectId
                          );
                          const unreadCount = managerSession?.unread_count ?? 0;
                          const managerTitle = (managerSession?.title || "").trim();
                          const showTopicSubtitle =
                            Boolean(managerTitle) &&
                            managerTitle.toLowerCase() !== group.label.trim().toLowerCase();

                          return (
                            <div
                              key={group.id}
                              className={cn(
                                "cy-sb-project-card",
                                isProjectActive && "is-active",
                                isChildActive && "is-child-active",
                                isProjectMenuOpen && "is-menu-open"
                              )}
                              onContextMenu={(e) =>
                                openProjectMenuFromContext(e, group)
                              }
                            >
                              <button
                                type="button"
                                className="cy-sb-project-card-btn"
                                onClick={() =>
                                  handleOpenProjectManager(group, managerSession)
                                }
                                title={
                                  managerTitle && showTopicSubtitle
                                    ? `${group.label} · ${managerTitle}\n${group.cwd}`
                                    : group.cwd || group.label
                                }
                                aria-current={isProjectActive ? "page" : undefined}
                              >
                                <span
                                  className="cy-sb-project-card-icon"
                                  data-accent="blue"
                                  aria-hidden="true"
                                >
                                  {isProjectActive || isChildActive ? (
                                    <IconFolderOpen size={14} />
                                  ) : (
                                    <IconFolder size={14} />
                                  )}
                                </span>

                                <span className="cy-sb-project-card-main">
                                  <span className="cy-sb-project-card-name">
                                    {group.label}
                                  </span>
                                  {pendingApprovals > 0 ? (
                                    <span
                                      className="cy-sb-row-status"
                                      data-tone="warn"
                                    >
                                      <span
                                        className="cy-status-dot cy-sb-row-dot is-breathing"
                                        data-tone="warn"
                                        aria-hidden="true"
                                      />
                                      <span className="cy-sb-row-status-text">
                                        {t("sidebar.projectNeedsApproval", {
                                          count: pendingApprovals,
                                        })}
                                      </span>
                                    </span>
                                  ) : managerStatus?.visible && managerStatus.running ? (
                                    <span
                                      className="cy-sb-row-status"
                                      data-tone={managerStatus.tone}
                                    >
                                      <span
                                        className="cy-status-dot cy-sb-row-dot is-breathing"
                                        data-tone={managerStatus.tone}
                                        aria-hidden="true"
                                      />
                                      <span className="cy-sb-row-status-text">
                                        {t(managerStatus.key)}
                                      </span>
                                    </span>
                                  ) : activeWorkers > 0 ? (
                                    <span
                                      className="cy-sb-row-status"
                                      data-tone="active"
                                    >
                                      <span
                                        className="cy-status-dot cy-sb-row-dot is-breathing"
                                        data-tone="active"
                                        aria-hidden="true"
                                      />
                                      <span className="cy-sb-row-status-text">
                                        {t("sidebar.projectWorkersRunning", {
                                          count: activeWorkers,
                                        })}
                                      </span>
                                    </span>
                                  ) : managerStatus?.visible ? (
                                    <span
                                      className="cy-sb-row-status"
                                      data-tone={managerStatus.tone}
                                    >
                                      <span
                                        className="cy-status-dot cy-sb-row-dot"
                                        data-tone={managerStatus.tone}
                                        aria-hidden="true"
                                      />
                                      <span className="cy-sb-row-status-text">
                                        {t(managerStatus.key)}
                                      </span>
                                    </span>
                                  ) : isDraftingHere ? (
                                    <span className="cy-sb-project-card-sub">
                                      {t("sidebar.draftNewChat")}
                                    </span>
                                  ) : showTopicSubtitle ? (
                                    <span className="cy-sb-project-card-sub">
                                      {managerTitle}
                                    </span>
                                  ) : null}
                                </span>

                                {pendingApprovals > 0 ? (
                                  <span
                                    className="cy-sb-approval-badge cy-tabular"
                                    aria-label={t("sidebar.projectNeedsApproval", {
                                      count: pendingApprovals,
                                    })}
                                  >
                                    {pendingApprovals > 99 ? "99+" : pendingApprovals}
                                  </span>
                                ) : unreadCount > 0 ? (
                                  <span
                                    className="cy-sb-unread cy-tabular"
                                    aria-label={t("sidebar.unreadLabel", {
                                      count: unreadCount,
                                    })}
                                  >
                                    {unreadCount > 99 ? "99+" : unreadCount}
                                  </span>
                                ) : !managerSession && !isDraftingHere ? (
                                  <span
                                    className="cy-sb-project-idle-icon"
                                    title={t("sidebar.projectManagerEmpty")}
                                    aria-label={t("sidebar.projectManagerEmpty")}
                                  >
                                    <IconChat size={13} />
                                  </span>
                                ) : null}
                              </button>

                              {group.projectId && onOpenGoals && count.open > 0 && (
                                <button type="button" className="cy-goal-launch cy-goal-count" data-attention={count.pending > 0}
                                  aria-label={group.label + " · " + goalLabel} title={goalLabel}
                                  onClick={() => onOpenGoals(group.projectId || "")}>{count.open}</button>
                              )}
                              <button
                                type="button"
                                className="cy-sb-row-more cy-sb-project-card-more"
                                onClick={(e) => openProjectMenuFromButton(e, group)}
                                title={t("sidebar.projectActions")}
                                aria-label={t("sidebar.projectActions")}
                                aria-haspopup="menu"
                                aria-expanded={isProjectMenuOpen}
                              >
                                <IconMore size={14} />
                              </button>
                            </div>
                          );
                        }

                        const isGroupOpen =
                          isFiltering || isDraftingHere || !collapsed[group.id];
                        const isListExpanded =
                          isFiltering || Boolean(expandedLists[group.id]);
                        const visibleSessions = isListExpanded
                          ? group.sessions
                          : group.sessions.slice(0, PROJECT_CHAT_LIMIT);
                        const hiddenCount =
                          group.sessions.length - visibleSessions.length;

                        return (
                          <div key={group.id} className="cy-sb-project">
                            <div
                              className={cn(
                                "cy-sb-project-row",
                                isProjectMenuOpen && "is-menu-open"
                              )}
                              onContextMenu={(e) =>
                                openProjectMenuFromContext(e, group)
                              }
                            >
                              <button
                                type="button"
                                className="cy-sb-project-toggle"
                                onClick={() => toggleCollapsed(group.id)}
                                title={group.cwd}
                                aria-expanded={isGroupOpen}
                              >
                                <IconChevronRight
                                  size={12}
                                  className={cn(
                                    "cy-sb-chevron",
                                    isGroupOpen && "is-open"
                                  )}
                                />
                                {isGroupOpen ? (
                                  <IconFolderOpen
                                    size={14}
                                    className="cy-sb-project-icon"
                                  />
                                ) : (
                                  <IconFolder
                                    size={14}
                                    className="cy-sb-project-icon"
                                  />
                                )}
                                <span className="cy-sb-project-label">
                                  {group.label}
                                </span>
                                {group.sessions.length > 0 && (
                                  <span className="cy-sb-project-count cy-tabular">
                                    {group.sessions.length}
                                  </span>
                                )}
                              </button>

                              <div className="cy-sb-project-actions">
                                <button
                                  type="button"
                                  className="cy-sb-project-add"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleStartNewChatInGroup(group);
                                  }}
                                  title={t("sidebar.newChatInProject", {
                                    name: group.label,
                                  })}
                                  aria-label={t("sidebar.newChatInProject", {
                                    name: group.label,
                                  })}
                                >
                                  <IconPlus size={13} />
                                </button>

                                <button
                                  type="button"
                                  className="cy-sb-project-more"
                                  onClick={(e) =>
                                    openProjectMenuFromButton(e, group)
                                  }
                                  title={t("sidebar.projectActions")}
                                  aria-label={t("sidebar.projectActions")}
                                  aria-haspopup="menu"
                                  aria-expanded={isProjectMenuOpen}
                                >
                                  <IconMore size={13} />
                                </button>
                              </div>
                            </div>

                            <div
                              className="cy-accordion-body"
                              data-open={isGroupOpen}
                            >
                              <div className="cy-accordion-inner">
                                <div className="cy-sb-project-children">
                                  {isDraftingHere && renderDraftRow(true)}
                                  {visibleSessions.map((s) =>
                                    renderSessionRow(s, true)
                                  )}
                                  {group.sessions.length === 0 &&
                                    !isDraftingHere && (
                                      <button
                                        type="button"
                                        className="cy-sb-project-empty"
                                        onClick={() =>
                                          onStartNewChat({
                                            kind: "project",
                                            projectId: group.projectId,
                                            cwd: group.cwd,
                                            label: group.label,
                                          })
                                        }
                                      >
                                        {t("sidebar.emptyProjectChats")}
                                      </button>
                                    )}
                                  {!isFiltering &&
                                    group.sessions.length > PROJECT_CHAT_LIMIT && (
                                      <button
                                        type="button"
                                        className="cy-sb-show-more is-nested"
                                        onClick={() => toggleListLimit(group.id)}
                                      >
                                        {isListExpanded
                                          ? t("sidebar.showLess")
                                          : t("sidebar.showMore", {
                                              count: hiddenCount,
                                            })}
                                      </button>
                                    )}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {!isFiltering && hiddenProjects.length > 0 && (
                    <details className="cy-sb-hidden-projects">
                      <summary className="cy-sb-show-more">{t("sidebar.hiddenProjects", { n: hiddenProjects.length })}</summary>
                      {hiddenProjects.map((p) => (
                        <button key={p.id} type="button" className="cy-sb-show-more" title={p.cwd}
                          onClick={() => ensureExpanded(`hidden:${p.id}`)}>
                          {t("sidebar.projectShow", { name: p.label })}
                        </button>
                      ))}
                    </details>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* Dedicated External CLI Chats & Tasks Section */}
          {showCliSection && (
            <section className="cy-sb-section">
              <div className="cy-sb-section-header-row">
                <button
                  type="button"
                  className="cy-sb-section-header"
                  onClick={() => toggleCollapsed("section:cli")}
                  aria-expanded={cliOpen}
                >
                  <IconChevronRight
                    size={12}
                    className={cn("cy-sb-chevron", cliOpen && "is-open")}
                  />
                  <IconTerminal size={11} className="cy-sb-section-icon" />
                  <span className="cy-sb-section-title">{t("cli.external")}</span>
                  {activeCliCount > 0 ? (
                    <span className="cy-sb-cli-running-badge" title={t("cli.activeWorkers", { n: activeCliCount })}>
                      <span className="cy-status-dot is-breathing" data-tone="done" aria-hidden="true" />
                      <span>{activeCliCount}</span>
                    </span>
                  ) : cliSessions.length > 0 ? (
                    <span className="cy-sb-section-count cy-tabular">
                      {cliSessions.length}
                    </span>
                  ) : null}
                </button>
                {onOpenCliWorkers ? (
                  <button
                    type="button"
                    className="cy-sb-section-add"
                    onClick={onOpenCliWorkers}
                    title={t("cli.openHub")}
                    aria-label={t("cli.launchTask")}
                  >
                    <IconPlus size={12} />
                  </button>
                ) : null}
              </div>

              <div className="cy-accordion-body" data-open={cliOpen}>
                <div className="cy-accordion-inner">
                  <div className="cy-sb-list">
                    {cliSessions.length === 0 && onOpenCliWorkers ? (
                      <button
                        type="button"
                        className="cy-sb-project-empty"
                        onClick={onOpenCliWorkers}
                      >
                        {t("cli.startChat")}
                      </button>
                    ) : (
                      (isFiltering || expandedLists["cli"]
                        ? cliSessions
                        : cliSessions.slice(0, LOOSE_CHAT_LIMIT)
                      ).map((s) => renderSessionRow(s, false))
                    )}
                    {!isFiltering && cliSessions.length > LOOSE_CHAT_LIMIT && (
                      <button
                        type="button"
                        className="cy-sb-show-more"
                        onClick={() => toggleListLimit("cli")}
                      >
                        {expandedLists["cli"]
                          ? t("sidebar.showLess")
                          : t("sidebar.showMore", {
                              count: cliSessions.length - LOOSE_CHAT_LIMIT,
                            })}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* Loose Chats Section (shown if non-empty or drafting loose chat) */}
          {showLooseSection && (
            <section className="cy-sb-section">
              <button
                type="button"
                className="cy-sb-section-header"
                onClick={() => toggleCollapsed("section:loose")}
                aria-expanded={looseOpen}
              >
                <IconChevronRight
                  size={12}
                  className={cn("cy-sb-chevron", looseOpen && "is-open")}
                />
                <span className="cy-sb-section-title">{t("sidebar.loose")}</span>
                {groups.loose.length > 0 && (
                  <span className="cy-sb-section-count cy-tabular">
                    {groups.loose.length}
                  </span>
                )}
              </button>

              <div className="cy-accordion-body" data-open={looseOpen}>
                <div className="cy-accordion-inner">
                  <div className="cy-sb-list">
                    {newTarget?.kind === "loose" && renderDraftRow(false)}
                    {(isFiltering || expandedLists["loose"]
                      ? groups.loose
                      : groups.loose.slice(0, LOOSE_CHAT_LIMIT)
                    ).map((s) => renderSessionRow(s, false))}
                    {!isFiltering && groups.loose.length > LOOSE_CHAT_LIMIT && (
                      <button
                        type="button"
                        className="cy-sb-show-more"
                        onClick={() => toggleListLimit("loose")}
                      >
                        {expandedLists["loose"]
                          ? t("sidebar.showLess")
                          : t("sidebar.showMore", {
                              count: groups.loose.length - LOOSE_CHAT_LIMIT,
                            })}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </section>
          )}
        </div>

        {/* Footer: Models & Connections Card */}
        <div className="cy-sb-footer">
          <button
            type="button"
            className="cy-sb-models-card"
            onClick={onOpenModels}
          >
            <span
              className="cy-sb-models-icon"
              data-accent="emerald"
              aria-hidden="true"
            >
              <IconCpu size={15} />
            </span>
            <span className="cy-sb-models-main">
              <span className="cy-sb-models-title">
                {t("sidebar.modelsAndConnections")}
              </span>
              <span className="cy-sb-models-badges">
                {hasChatGPT && (
                  <span className="cy-pill cy-sb-mini-pill" data-tone="done">
                    {t("models.sourceChatgpt")}
                  </span>
                )}
                {!hasChatGPT && hasOpenAI && (
                  <span className="cy-pill cy-sb-mini-pill" data-tone="done">
                    {t("models.sourceOpenai")}
                  </span>
                )}
                {customApiCount > 0 && (
                  <span className="cy-pill cy-sb-mini-pill" data-tone="active">
                    {t("models.sourceApi")} · {customApiCount}
                  </span>
                )}
                {isUnconfigured && (
                  <span className="cy-pill cy-sb-mini-pill" data-tone="warn">
                    {t("titlebar.modelsStatusUnconfigured")}
                  </span>
                )}
              </span>
            </span>
            <IconChevronRight size={14} className="cy-sb-models-chevron" />
          </button>
        </div>
      </div>

      {/* Portal Context Menus (immune to sidebar scroll clipping) */}
      {menuState && activeMenuSession && (
        <SessionContextMenu
          session={activeMenuSession}
          x={menuState.x}
          y={menuState.y}
          alignRight={menuState.alignRight}
          onClose={() => setMenuState(null)}
          onTogglePin={onTogglePin}
          onOpenRename={onOpenRename}
          onOpenSummary={onOpenSummary}
          onCancelSessionRun={onCancelSessionRun}
        />
      )}

      {activeProjectMenu && (
        <ProjectContextMenu
          onOpenGoals={onOpenGoals}
          onGoalChat={onGoalChat}
          group={activeProjectMenu.group}
          project={activeProjectMenu.project}
          managerSession={activeProjectMenu.managerSession}
          singleProjectManager={singleProjectManager}
          x={activeProjectMenu.x}
          y={activeProjectMenu.y}
          alignRight={activeProjectMenu.alignRight}
          onClose={() => setProjectMenuState(null)}
          onStartNewChat={handleStartNewChatInGroup}
          onOpenInApp={onOpenInApp}
          onRelocateProject={onRelocateProject}
          onHideProject={(project) => toggleCollapsed(`hidden:${project.id}`)}
          hidden={Boolean(activeProjectMenu.project && collapsed[`hidden:${activeProjectMenu.project.id}`])}
          onRemoveProject={onRemoveProject}
          onTogglePin={onTogglePin}
          onOpenRename={onOpenRename}
          onOpenSummary={onOpenSummary}
          onCancelSessionRun={onCancelSessionRun}
        />
      )}
    </aside>
  );
}
