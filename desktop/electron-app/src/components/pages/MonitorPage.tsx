import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentTask,
  DiskAgentSnapshot,
  ModelConnections,
  NativeModel,
  SessionSummary,
  StatusTone,
  SupervisorState,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import { apiRequest } from "../../lib/ipc";
import {
  ACTIVE_AGENT_STATUSES,
  cn,
  formatBytes,
  formatTimeShort,
  modelEfforts,
  resolveModelDisplayName,
  statusTone,
} from "../../lib/format";
import {
  IconActivity,
  IconAlert,
  IconBot,
  IconCheck,
  IconChevronDown,
  IconClock,
  IconCopy,
  IconCpu,
  IconExternalLink,
  IconFolder,
  IconLayers,
  IconRefresh,
  IconSearch,
  IconStop,
  IconX,
  IconZap,
} from "../Icons";
import "../../styles/inspector.css";
import "../../styles/settings.css";

export interface MonitorPageProps {
  sessions?: SessionSummary[];
  connections?: ModelConnections | null;
  onSelectSession?: (sessionId: string) => void;
  onOpenCodexThread?: (threadId: string) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

type MonitorRuntimeSource = "coordinator" | "runtime";
type MonitorSectionTab = "agents" | "tasks";

interface AgentDraft {
  model?: string;
  effort?: string;
}

interface MergedMonitorAgent {
  threadId: string;
  name?: string;
  agentPath?: string | null;
  agentRole?: string;
  cwd?: string;
  model?: string;
  effort?: string | null;
  reasoningEffort?: string | null;
  status?: string;
  turnId?: string;
  turnStatus?: string;
  tool?: string;
  error?: string | null;
  updatedAt?: number;
  silentSeconds?: number;
  stalled?: boolean;
  isLive: boolean;
  hasDiskSnapshot: boolean;
  diskFresh: boolean;
}

const POLL_INTERVAL_MS = 1800;

const LIVE_TURN_STATUSES = new Set([
  "model",
  "tool",
  "tool_running",
  "waiting_user",
  "waiting_agents",
  "inProgress",
  "running",
]);

function modelIdentifier(model: NativeModel): string {
  return model.id || model.model || "";
}

function isUnconfiguredModelId(value: string | undefined | null): boolean {
  return !value || value === "codey-unconfigured";
}

function translateStatus(
  value: string | undefined | null,
  fallbackKey: string,
  t: (key: string) => string
): string {
  if (!value) return t(fallbackKey);
  const key = `status.${value}`;
  const label = t(key);
  return label === key ? value : label;
}

function isAgentActive(agent: MergedMonitorAgent): boolean {
  return Boolean(
    (agent.status && ACTIVE_AGENT_STATUSES.has(agent.status)) ||
      agent.turnStatus === "inProgress"
  );
}

export function MonitorPage({
  sessions,
  connections,
  onSelectSession,
  onOpenCodexThread,
  onNotify,
}: MonitorPageProps) {
  const { t, locale } = useI18n();

  // Default to CodeY Coordinator runtime so all Coordinator sessions, subagents & tasks show immediately
  const [source, setSource] = useState<MonitorRuntimeSource>("coordinator");
  const [state, setState] = useState<SupervisorState | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [lastUpdatedSec, setLastUpdatedSec] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState<MonitorSectionTab>("agents");
  const [query, setQuery] = useState("");
  const [drafts, setDrafts] = useState<Record<string, AgentDraft>>({});
  const [applyingIds, setApplyingIds] = useState<Record<string, boolean>>({});
  const [interruptingIds, setInterruptingIds] = useState<Record<string, boolean>>({});
  const [expandedTasks, setExpandedTasks] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [rebuilding, setRebuilding] = useState(false);

  const sourceGenRef = useRef(0);
  const pendingRestartRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const pendingRefetchRef = useRef(false);
  const mountedRef = useRef(true);
  const activeAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;

  const fetchState = useCallback(
    async (opts?: { forceQueue?: boolean; manual?: boolean }) => {
      if (inFlightRef.current) {
        if (opts?.forceQueue) {
          pendingRefetchRef.current = true;
        }
        return;
      }
      inFlightRef.current = true;
      if (opts?.manual) setRefreshing(true);

      const reqGen = sourceGenRef.current;
      const controller = new AbortController();
      activeAbortRef.current = controller;

      try {
        const next = await apiRequest<SupervisorState>("/api/state", undefined, {
          target: source,
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          reqGen !== sourceGenRef.current
        ) {
          return;
        }

        setState(next);
        setPollError(null);
        setLastUpdatedSec(Math.floor(Date.now() / 1000));

        if (pendingRestartRef.current !== null) {
          if (
            next.status === "running" &&
            next.restarts > pendingRestartRef.current
          ) {
            pendingRestartRef.current = null;
            setRebuilding(false);
            notifyRef.current?.(t("monitor.rebuildSuccess"), "success");
          } else if (next.status === "recovery_failed") {
            pendingRestartRef.current = null;
            setRebuilding(false);
            notifyRef.current?.(
              next.error || t("monitor.rebuildFailed"),
              "error"
            );
          }
        }
      } catch (error) {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          reqGen !== sourceGenRef.current
        ) {
          return;
        }
        if (error instanceof DOMException && error.name === "AbortError") return;
        const msg = error instanceof Error ? error.message : String(error);
        setPollError(msg);
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
        inFlightRef.current = false;
        if (mountedRef.current && opts?.manual) {
          setRefreshing(false);
        }
        if (
          pendingRefetchRef.current &&
          mountedRef.current &&
          reqGen === sourceGenRef.current &&
          !controller.signal.aborted &&
          !document.hidden
        ) {
          pendingRefetchRef.current = false;
          void fetchState();
        }
      }
    },
    [source, t]
  );

  const handleChangeSource = useCallback((nextSource: MonitorRuntimeSource) => {
    setSource((prev) => {
      if (prev === nextSource) return prev;
      sourceGenRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      inFlightRef.current = false;
      pendingRefetchRef.current = false;
      pendingRestartRef.current = null;
      setRebuilding(false);
      setRefreshing(false);
      setState(null);
      setPollError(null);
      setLastUpdatedSec(null);
      setDrafts({});
      setApplyingIds({});
      setInterruptingIds({});
      setExpandedTasks({});
      return nextSource;
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let timerId: number | null = null;

    const clearTimer = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const startPolling = () => {
      clearTimer();
      if (document.hidden) return;
      void fetchState();
      timerId = window.setInterval(() => {
        if (!document.hidden) {
          void fetchState();
        }
      }, POLL_INTERVAL_MS);
    };

    const handleVisibility = () => {
      if (document.hidden) {
        clearTimer();
      } else {
        startPolling();
      }
    };

    startPolling();
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      mountedRef.current = false;
      clearTimer();
      document.removeEventListener("visibilitychange", handleVisibility);
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      inFlightRef.current = false;
      pendingRefetchRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [fetchState]);

  // Filter models for the live switcher: exclude hidden, codey-unconfigured, and unconnected OpenAI models
  const visibleModels = useMemo(() => {
    const raw = state?.models || [];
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

    return raw.filter((m) => {
      if (m.hidden) return false;
      const id = modelIdentifier(m);
      if (isUnconfiguredModelId(id) || isUnconfiguredModelId(m.model || id)) {
        return false;
      }
      if (allowOpenAi) return true;
      return id.startsWith("codey-custom-") || customIds.has(id);
    });
  }, [state?.models, connections]);

  // Map Coordinator thread_id -> SessionSummary for accurate navigation
  const sessionByThreadId = useMemo(() => {
    const map = new Map<string, SessionSummary>();
    for (const s of sessions || []) {
      if (s.thread_id && !map.has(s.thread_id)) {
        map.set(s.thread_id, s);
      }
    }
    return map;
  }, [sessions]);

  // Unify live runtime threads + disk-recorded agent snapshots (matching original agents.html / AgentsMonitorModal)
  const mergedAgents = useMemo<MergedMonitorAgent[]>(() => {
    if (!state) return [];
    const rows = new Map<string, MergedMonitorAgent>();

    for (const thread of state.threads || []) {
      rows.set(thread.id, {
        threadId: thread.id,
        name: thread.name,
        agentPath: thread.agentPath ?? null,
        agentRole: thread.agentRole,
        cwd: thread.cwd,
        model: thread.model,
        effort: thread.effort ?? thread.reasoningEffort ?? null,
        reasoningEffort: thread.reasoningEffort ?? thread.effort ?? null,
        status: thread.status,
        turnId: thread.turn?.id,
        turnStatus: thread.turn?.status,
        tool: thread.tool,
        error: thread.error ?? null,
        updatedAt: thread.updated_at,
        silentSeconds: thread.silent_seconds,
        stalled: thread.stalled,
        isLive: true,
        hasDiskSnapshot: false,
        diskFresh: true,
      });
    }

    for (const agent of state.agents || []) {
      const current = rows.get(agent.thread_id);
      const fresh = Boolean(state.run_id && agent.run_id === state.run_id);
      const diskName = (agent as DiskAgentSnapshot & { name?: string }).name;
      rows.set(agent.thread_id, {
        ...current,
        threadId: agent.thread_id,
        name: current?.name || diskName,
        agentPath: agent.agent_path ?? current?.agentPath ?? null,
        agentRole: current?.agentRole,
        cwd: current?.cwd || agent.cwd,
        model: current?.model || agent.model,
        effort:
          current?.effort || current?.reasoningEffort || agent.effort || null,
        reasoningEffort:
          current?.reasoningEffort || current?.effort || agent.effort || null,
        status: current?.status || (fresh ? agent.status : "interrupted"),
        turnId: current?.turnId || agent.turn_id,
        turnStatus: current?.turnStatus,
        tool: current?.tool || agent.tool,
        error: current?.error ?? null,
        updatedAt: current?.updatedAt || agent.updated_at,
        silentSeconds: current?.silentSeconds,
        stalled: current?.stalled,
        isLive: Boolean(current?.isLive),
        hasDiskSnapshot: true,
        diskFresh: fresh,
      });
    }

    return [...rows.values()].sort((a, b) => {
      const aActive = isAgentActive(a) ? 1 : 0;
      const bActive = isAgentActive(b) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const aStalled = a.stalled ? 1 : 0;
      const bStalled = b.stalled ? 1 : 0;
      if (aStalled !== bStalled) return bStalled - aStalled;
      const aLive = a.isLive ? 1 : 0;
      const bLive = b.isLive ? 1 : 0;
      if (aLive !== bLive) return bLive - aLive;
      const aUp = a.updatedAt || 0;
      const bUp = b.updatedAt || 0;
      if (aUp !== bUp) return bUp - aUp;
      return (a.agentPath || a.name || a.threadId).localeCompare(
        b.agentPath || b.name || b.threadId
      );
    });
  }, [state]);

  const tasks = state?.tasks ?? [];

  const activeAgentsCount = useMemo(
    () => mergedAgents.filter(isAgentActive).length,
    [mergedAgents]
  );

  const stalledAgents = useMemo(
    () => mergedAgents.filter((a) => Boolean(a.stalled)),
    [mergedAgents]
  );

  const maxStalledSeconds = useMemo(
    () =>
      stalledAgents.reduce(
        (max, item) => Math.max(max, item.silentSeconds || 60),
        0
      ),
    [stalledAgents]
  );

  const endedAgentsCount = mergedAgents.length - activeAgentsCount;

  const activeTasksCount = useMemo(
    () =>
      tasks.filter(
        (task) =>
          task.state === "running" ||
          task.state === "ready" ||
          task.state === "pending"
      ).length,
    [tasks]
  );

  const completedTasksCount = useMemo(
    () => tasks.filter((task) => task.state === "completed").length,
    [tasks]
  );

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of mergedAgents) {
      const sessionTitle =
        source === "coordinator"
          ? sessionByThreadId.get(agent.threadId)?.title
          : undefined;
      const label = agent.name || sessionTitle || agent.agentPath;
      if (label) map.set(agent.threadId, label);
    }
    return map;
  }, [mergedAgents, sessionByThreadId, source]);

  const taskTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of tasks) {
      if (item.title) map.set(item.id, item.title);
    }
    return map;
  }, [tasks]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredAgents = useMemo(() => {
    if (!normalizedQuery) return mergedAgents;
    return mergedAgents.filter((agent) => {
      const resolvedModel = resolveModelDisplayName(visibleModels, agent.model);
      const translated = translateStatus(agent.status, "status.idle", t);
      const sessionTitle =
        source === "coordinator"
          ? sessionByThreadId.get(agent.threadId)?.title
          : undefined;
      const haystack = [
        agent.name,
        sessionTitle,
        agent.agentPath,
        agent.agentRole,
        agent.threadId,
        agent.cwd,
        agent.model,
        resolvedModel,
        agent.effort,
        agent.reasoningEffort,
        agent.status,
        translated,
        agent.tool,
        agent.error,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [mergedAgents, normalizedQuery, visibleModels, sessionByThreadId, source, t]);

  const filteredTasks = useMemo(() => {
    if (!normalizedQuery) return tasks;
    return tasks.filter((task) => {
      const ownerName = task.owner ? agentNameById.get(task.owner) : "";
      const translated = translateStatus(task.state, "status.unknown", t);
      const depTitles = (task.depends_on || [])
        .map((id) => taskTitleById.get(id) || id)
        .join(" ");
      const outputPaths = (task.outputs || []).map((o) => o.path).join(" ");
      const haystack = [
        task.title,
        task.id,
        task.state,
        translated,
        task.owner,
        ownerName,
        task.cwd,
        task.instructions,
        task.result,
        depTitles,
        outputPaths,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [tasks, normalizedQuery, agentNameById, taskTitleById, t]);

  const handleRebuildBackend = async () => {
    if (rebuilding) return;
    pendingRestartRef.current = state?.restarts ?? 0;
    setRebuilding(true);
    try {
      await apiRequest("/api/restart", {}, { target: source });
      notifyRef.current?.(t("monitor.rebuildStarted"), "info");
      void fetchState({ forceQueue: true });
    } catch (error) {
      pendingRestartRef.current = null;
      setRebuilding(false);
      notifyRef.current?.(
        error instanceof Error ? error.message : t("monitor.rebuildFailed"),
        "error"
      );
    }
  };

  const resolveAgentSelection = (agent: MergedMonitorAgent) => {
    const draft = drafts[agent.threadId];
    const cleanAgentModel = isUnconfiguredModelId(agent.model)
      ? ""
      : agent.model || "";
    const defaultModelId =
      cleanAgentModel ||
      (visibleModels[0] ? modelIdentifier(visibleModels[0]) : "");
    const selectedModelId =
      draft?.model !== undefined ? draft.model : defaultModelId;
    const selectedModelObj = visibleModels.find(
      (m) => modelIdentifier(m) === selectedModelId
    );
    const efforts = modelEfforts(selectedModelObj);

    const serverEffort =
      agent.effort ||
      agent.reasoningEffort ||
      selectedModelObj?.defaultReasoningEffort ||
      "";
    const normalizedServerEffort = efforts.includes(serverEffort)
      ? serverEffort
      : "";
    const selectedEffort =
      draft?.effort !== undefined
        ? efforts.includes(draft.effort) || draft.effort === ""
          ? draft.effort
          : ""
        : normalizedServerEffort;

    const isDirty =
      draft !== undefined &&
      (selectedModelId !== defaultModelId ||
        selectedEffort !== normalizedServerEffort);

    return { selectedModelId, selectedEffort, efforts, isDirty };
  };

  const handleModelChange = (
    agent: MergedMonitorAgent,
    nextModelId: string
  ) => {
    const nextModelObj = visibleModels.find(
      (m) => modelIdentifier(m) === nextModelId
    );
    const nextEfforts = modelEfforts(nextModelObj);
    const current = resolveAgentSelection(agent);
    const explicitDraftEffort = drafts[agent.threadId]?.effort;
    let nextEffort = current.selectedEffort;
    if (nextEffort && !nextEfforts.includes(nextEffort)) {
      const fallback = nextModelObj?.defaultReasoningEffort || "";
      nextEffort = nextEfforts.includes(fallback) ? fallback : "";
    } else if (!nextEffort && explicitDraftEffort === undefined) {
      const fallback = nextModelObj?.defaultReasoningEffort || "";
      nextEffort = nextEfforts.includes(fallback) ? fallback : "";
    }
    setDrafts((prev) => ({
      ...prev,
      [agent.threadId]: { model: nextModelId, effort: nextEffort },
    }));
  };

  const handleEffortChange = (
    agent: MergedMonitorAgent,
    nextEffort: string
  ) => {
    const current = resolveAgentSelection(agent);
    setDrafts((prev) => ({
      ...prev,
      [agent.threadId]: { model: current.selectedModelId, effort: nextEffort },
    }));
  };

  const handleApplyAgent = async (agent: MergedMonitorAgent) => {
    if (applyingIds[agent.threadId]) return;
    const { selectedModelId, selectedEffort } = resolveAgentSelection(agent);
    if (!selectedModelId) return;

    const targetSource = source;
    setApplyingIds((prev) => ({ ...prev, [agent.threadId]: true }));
    try {
      const settings: { threadId: string; model: string; effort?: string } = {
        threadId: agent.threadId,
        model: selectedModelId,
      };
      if (selectedEffort) {
        settings.effort = selectedEffort;
      }

      await apiRequest(
        "/api/rpc",
        {
          method: "thread/settings/update",
          params: settings,
        },
        { target: targetSource }
      );

      let feedback = t("monitor.appliedNextTurn");
      if (agent.turnId && LIVE_TURN_STATUSES.has(agent.status || "")) {
        const result = await apiRequest<{ status?: string; reason?: string }>(
          "/api/rpc",
          {
            method: "turn/settings/update",
            params: { ...settings, turnId: agent.turnId },
          },
          { target: targetSource }
        );
        if (result?.status === "rejected") {
          throw new Error(result.reason || t("status.failed"));
        }
        if (result?.status === "applied") {
          feedback = t("monitor.appliedLiveStep");
        }
      }

      setDrafts((prev) => {
        const next = { ...prev };
        delete next[agent.threadId];
        return next;
      });
      notifyRef.current?.(feedback, "success");
      void fetchState({ forceQueue: true });
    } catch (error) {
      notifyRef.current?.(
        error instanceof Error ? error.message : String(error),
        "error"
      );
    } finally {
      setApplyingIds((prev) => {
        const next = { ...prev };
        delete next[agent.threadId];
        return next;
      });
    }
  };

  const handleInterruptAgent = async (agent: MergedMonitorAgent) => {
    if (!agent.turnId || interruptingIds[agent.threadId]) return;
    const targetSource = source;
    setInterruptingIds((prev) => ({ ...prev, [agent.threadId]: true }));
    try {
      await apiRequest(
        "/api/rpc",
        {
          method: "turn/interrupt",
          params: { threadId: agent.threadId, turnId: agent.turnId },
        },
        { target: targetSource }
      );
      notifyRef.current?.(t("monitor.interruptRequested"), "info");
      void fetchState({ forceQueue: true });
    } catch (error) {
      notifyRef.current?.(
        error instanceof Error ? error.message : String(error),
        "error"
      );
    } finally {
      setInterruptingIds((prev) => {
        const next = { ...prev };
        delete next[agent.threadId];
        return next;
      });
    }
  };

  const handleCopyText = async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const healthTone: StatusTone = pollError
    ? "error"
    : !state
      ? "warn"
      : state.status === "running"
        ? "done"
        : state.status === "starting" || state.status === "recovering"
          ? "warn"
          : "error";

  const healthText = pollError
    ? t("app.backendOffline")
    : !state
      ? t("app.loading")
      : state.error
        ? state.error
        : translateStatus(state.status, "status.unknown", t);

  const listSeparator = locale === "zh-CN" ? "、" : ", ";
  const tabIndex = tab === "agents" ? 0 : 1;

  const renderAgentRow = (agent: MergedMonitorAgent) => {
    const tone = statusTone(agent.status);
    const statusText = translateStatus(agent.status, "status.idle", t);
    const matchedSession =
      source === "coordinator"
        ? sessionByThreadId.get(agent.threadId) || null
        : null;
    const title =
      agent.name ||
      matchedSession?.title ||
      agent.agentPath ||
      agent.threadId.slice(0, 12);
    const { selectedModelId, selectedEffort, efforts, isDirty } =
      resolveAgentSelection(agent);
    const hasSelectedInList = visibleModels.some(
      (m) => modelIdentifier(m) === selectedModelId
    );
    const canInterrupt =
      Boolean(agent.turnId) &&
      (LIVE_TURN_STATUSES.has(agent.status || "") ||
        agent.turnStatus === "inProgress");
    const isApplying = Boolean(applyingIds[agent.threadId]);
    const isStopping = Boolean(interruptingIds[agent.threadId]);
    const showSilent =
      !agent.stalled &&
      isAgentActive(agent) &&
      typeof agent.silentSeconds === "number" &&
      agent.silentSeconds >= 10;

    const canOpenCoordinatorSession = Boolean(
      source === "coordinator" && matchedSession && onSelectSession
    );
    const canOpenCodexThread = Boolean(
      source === "runtime" && onOpenCodexThread
    );

    return (
      <div
        key={agent.threadId}
        className="cy-mp-thread-row"
        data-tone={tone}
      >
        <div className="cy-mp-thread-identity">
          <div className="cy-mp-thread-name-row">
            <span className="cy-status-dot" data-tone={tone} />
            <span className="cy-mp-thread-name" title={agent.threadId}>
              {title}
            </span>
            {agent.agentRole && (
              <span className="cy-mp-role-badge">{agent.agentRole}</span>
            )}
            {canOpenCoordinatorSession && matchedSession && (
              <button
                type="button"
                className="cy-icon-btn"
                title={t("command.groupSessions")}
                aria-label={t("command.groupSessions")}
                onClick={() => onSelectSession?.(matchedSession.id)}
              >
                <IconExternalLink size={13} />
              </button>
            )}
            {canOpenCodexThread && (
              <button
                type="button"
                className="cy-icon-btn"
                title={t("monitor.openInCodex")}
                aria-label={t("monitor.openInCodex")}
                onClick={() => onOpenCodexThread?.(agent.threadId)}
              >
                <IconExternalLink size={13} />
              </button>
            )}
          </div>

          {(agent.cwd || agent.agentPath) && (
            <div
              className="cy-mp-cwd-row cy-mono"
              title={agent.cwd || agent.agentPath || undefined}
            >
              <IconFolder size={12} />
              <span className="cy-mp-cwd-text">
                {agent.cwd || agent.agentPath}
              </span>
            </div>
          )}
        </div>

        <div className="cy-mp-thread-telemetry">
          <div className="cy-mp-telemetry-pills">
            <span className="cy-pill" data-tone={tone}>
              {statusText}
            </span>

            {agent.stalled && (
              <span
                className="cy-mp-silent-badge is-stalled cy-tabular"
                title={t("activity.stalled", {
                  seconds: agent.silentSeconds || 60,
                })}
              >
                <IconAlert size={11} />
                <span>
                  {t("activity.stalled", {
                    seconds: agent.silentSeconds || 60,
                  })}
                </span>
              </span>
            )}

            {showSilent && (
              <span className="cy-mp-silent-badge cy-tabular">
                <IconClock size={11} />
                <span>
                  {t("activity.thinkingElapsed", {
                    seconds: agent.silentSeconds,
                  })}
                </span>
              </span>
            )}

            {agent.updatedAt && !showSilent && !agent.stalled && (
              <span className="cy-mp-silent-badge cy-tabular">
                <IconClock size={11} />
                <span>{formatTimeShort(agent.updatedAt, locale)}</span>
              </span>
            )}
          </div>

          {agent.tool && (
            <div className="cy-monitor-tool-line">
              <IconActivity size={12} />
              <span>{t("monitor.recentTool", { tool: agent.tool })}</span>
            </div>
          )}
        </div>

        <div className="cy-mp-thread-controls">
          <select
            className="cy-select cy-monitor-select cy-monitor-model-select"
            aria-label={t("inspector.modelLabel")}
            value={selectedModelId}
            disabled={visibleModels.length === 0 && !selectedModelId}
            onChange={(e) => handleModelChange(agent, e.target.value)}
          >
            {selectedModelId && !hasSelectedInList && (
              <option value={selectedModelId}>{selectedModelId}</option>
            )}
            {visibleModels.map((item) => {
              const id = modelIdentifier(item);
              return (
                <option key={id} value={id}>
                  {item.displayName || id}
                </option>
              );
            })}
          </select>

          <select
            className="cy-select cy-monitor-select cy-monitor-effort-select"
            aria-label={t("inspector.effortLabel")}
            value={selectedEffort}
            onChange={(e) => handleEffortChange(agent, e.target.value)}
          >
            <option value="">{t("monitor.inheritEffort")}</option>
            {efforts.map((effortValue) => (
              <option key={effortValue} value={effortValue}>
                {effortValue}
              </option>
            ))}
          </select>

          <button
            type="button"
            className={cn(
              "cy-btn cy-btn-sm",
              isDirty ? "cy-btn-primary" : ""
            )}
            disabled={isApplying || !selectedModelId}
            onClick={() => void handleApplyAgent(agent)}
          >
            <IconCheck size={12} />
            <span>{t("monitor.applySettings")}</span>
          </button>

          {canInterrupt && (
            <button
              type="button"
              className="cy-btn cy-btn-danger cy-btn-sm"
              disabled={isStopping}
              onClick={() => void handleInterruptAgent(agent)}
            >
              <IconStop size={12} />
              <span>{t("inspector.interruptAgent")}</span>
            </button>
          )}
        </div>

        {agent.error && (
          <div
            className="cy-alert cy-monitor-card-error cy-mp-thread-error-span"
            role="alert"
          >
            <span className="cy-agent-error-inner">
              <IconAlert size={13} />
              <span>{agent.error}</span>
            </span>
          </div>
        )}
      </div>
    );
  };

  const renderTaskCard = (task: AgentTask) => {
    const tone = statusTone(task.state);
    const stateLabel = translateStatus(task.state, "status.unknown", t);
    const isOpen = Boolean(expandedTasks[task.id]);
    const ownerDisplay = task.owner
      ? agentNameById.get(task.owner) || task.owner
      : null;
    const depNames = (task.depends_on || []).map(
      (id) => taskTitleById.get(id) || id.slice(0, 8)
    );
    const detailId = `cy-mp-task-${task.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

    return (
      <article
        key={task.id}
        className="cy-monitor-card cy-monitor-task-card"
        data-tone={tone}
        data-open={isOpen ? "true" : "false"}
      >
        <div className="cy-monitor-card-head">
          <div className="cy-monitor-card-identity">
            <span className="cy-status-dot" data-tone={tone} />
            <h4 className="cy-monitor-card-title">
              {task.title || t("inspector.unnamedTask")}
            </h4>
          </div>
          <span className="cy-pill" data-tone={tone}>
            {stateLabel}
          </span>
        </div>

        {(ownerDisplay || depNames.length > 0 || task.cwd) && (
          <div className="cy-monitor-task-meta">
            {ownerDisplay && (
              <span
                className="cy-monitor-task-chip"
                title={task.owner || undefined}
              >
                {t("monitor.ownerLabel", { owner: ownerDisplay })}
              </span>
            )}
            {depNames.length > 0 && (
              <span className="cy-monitor-task-chip">
                {t("inspector.dependsOn", {
                  names: depNames.join(listSeparator),
                })}
              </span>
            )}
            {task.cwd && (
              <span
                className="cy-monitor-task-chip cy-mono"
                title={task.cwd}
              >
                {task.cwd}
              </span>
            )}
          </div>
        )}

        <button
          type="button"
          className="cy-monitor-details-trigger"
          aria-expanded={isOpen}
          aria-controls={detailId}
          onClick={() =>
            setExpandedTasks((prev) => ({ ...prev, [task.id]: !prev[task.id] }))
          }
        >
          <IconChevronDown size={13} className="cy-monitor-details-chevron" />
          <span>{t("monitor.inspectDetails")}</span>
        </button>

        <div
          id={detailId}
          className="cy-accordion-body"
          data-open={isOpen ? "true" : "false"}
          aria-hidden={!isOpen}
        >
          <div className="cy-accordion-inner">
            <div className="cy-monitor-task-details">
              <div className="cy-task-field">
                <div className="cy-field-label">
                  {t("inspector.taskInstructions")}
                </div>
                <pre className="cy-monitor-pre">
                  {task.instructions?.trim() || t("inspector.notRecorded")}
                </pre>
              </div>

              {task.checks && task.checks.length > 0 && (
                <div className="cy-task-field">
                  <div className="cy-field-label">
                    {t("inspector.taskChecks")}
                  </div>
                  <pre className="cy-monitor-pre cy-mono">
                    {task.checks.join("\n")}
                  </pre>
                </div>
              )}

              {task.result && task.result.trim() && (
                <div className="cy-task-field">
                  <div className="cy-field-label">
                    {t("inspector.taskResult")}
                  </div>
                  <pre className="cy-monitor-pre">{task.result}</pre>
                </div>
              )}

              {task.outputs && task.outputs.length > 0 && (
                <div className="cy-task-field">
                  <div className="cy-field-label">
                    {t("inspector.taskDeliverables")}
                  </div>
                  <div className="cy-monitor-output-list">
                    {task.outputs.map((output) => {
                      const shaKey = `sha:${output.sha1}`;
                      const isCopied = copiedKey === shaKey;
                      const sizeStr = formatBytes(output.bytes);
                      return (
                        <div
                          key={`${output.path}:${output.sha1}`}
                          className="cy-monitor-output-item"
                        >
                          <div className="cy-monitor-output-head">
                            <span className="cy-monitor-output-path cy-mono">
                              {output.path}
                            </span>
                            {sizeStr && (
                              <span className="cy-monitor-output-size cy-tabular">
                                {sizeStr}
                              </span>
                            )}
                          </div>
                          <div className="cy-monitor-output-hash-row">
                            <code className="cy-monitor-output-sha cy-mono">
                              SHA-1 {output.sha1}
                            </code>
                            <button
                              type="button"
                              className="cy-icon-btn cy-monitor-copy-btn"
                              tabIndex={isOpen ? 0 : -1}
                              title={
                                isCopied ? t("app.copied") : t("app.copy")
                              }
                              aria-label={
                                isCopied ? t("app.copied") : t("app.copy")
                              }
                              onClick={() =>
                                void handleCopyText(output.sha1, shaKey)
                              }
                            >
                              {isCopied ? (
                                <IconCheck size={12} />
                              ) : (
                                <IconCopy size={12} />
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </article>
    );
  };

  return (
    <div className="cy-mp-page">
      {/* Runtime Status Header Strip */}
      <header className="cy-mp-header">
        <div className="cy-mp-header-top">
          <div className="cy-mp-title-block">
            <span className="cy-mp-title-icon" aria-hidden="true">
              <IconActivity size={18} />
            </span>
            <div>
              <h1 className="cy-mp-title">{t("monitor.title")}</h1>
              <p className="cy-mp-subtitle">{t("monitor.subtitle")}</p>
            </div>
          </div>

          <div className="cy-mp-header-right">
            {/* 2-Pill Runtime Source Switcher */}
            <div
              className="cy-mp-source-switch"
              role="group"
              aria-label={t("monitor.title")}
            >
              <button
                type="button"
                className={cn(
                  "cy-mp-source-pill",
                  source === "coordinator" && "is-active"
                )}
                aria-pressed={source === "coordinator"}
                onClick={() => handleChangeSource("coordinator")}
              >
                <span className="cy-mp-source-dot" aria-hidden="true" />
                <span>{t("monitor.sourceCoordinator")}</span>
              </button>
              <button
                type="button"
                className={cn(
                  "cy-mp-source-pill",
                  source === "runtime" && "is-active"
                )}
                aria-pressed={source === "runtime"}
                onClick={() => handleChangeSource("runtime")}
              >
                <span className="cy-mp-source-dot" aria-hidden="true" />
                <span>{t("monitor.sourceNative")}</span>
              </button>
            </div>

            <div className="cy-monitor-header-actions">
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={refreshing}
                onClick={() =>
                  void fetchState({ forceQueue: true, manual: true })
                }
              >
                <IconRefresh
                  size={13}
                  className={refreshing ? "cy-spin" : undefined}
                />
                <span>{t("agentsPage.refresh")}</span>
              </button>

              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={rebuilding}
                onClick={() => void handleRebuildBackend()}
              >
                <IconRefresh
                  size={13}
                  className={rebuilding ? "cy-spin" : undefined}
                />
                <span>
                  {rebuilding
                    ? t("monitor.rebuilding")
                    : t("monitor.rebuildBackend")}
                </span>
              </button>
            </div>
          </div>
        </div>

        <div className="cy-mp-status-strip" role="status">
          <span className="cy-monitor-health-pill" data-tone={healthTone}>
            <span className="cy-status-dot" data-tone={healthTone} />
            <span>{healthText}</span>
          </span>

          {state?.pid != null && (
            <span className="cy-mp-meta-chip cy-mono cy-tabular">
              {t("monitor.pid", { pid: state.pid })}
            </span>
          )}

          {state?.run_id && (
            <button
              type="button"
              className="cy-mp-meta-chip is-clickable cy-mono"
              title={`${state.run_id} · ${t("app.copy")}`}
              aria-label={t("app.copy")}
              onClick={() => void handleCopyText(state.run_id!, "run_id")}
            >
              <IconZap size={11} />
              <span>
                {copiedKey === "run_id"
                  ? t("app.copied")
                  : state.run_id.slice(0, 10)}
              </span>
            </button>
          )}

          <span className="cy-mp-meta-chip cy-tabular">
            {t("monitor.restarts", { count: state?.restarts ?? 0 })}
          </span>

          {lastUpdatedSec !== null && (
            <span className="cy-mp-meta-chip cy-tabular">
              <IconClock size={11} />
              <span>{formatTimeShort(lastUpdatedSec, locale)}</span>
            </span>
          )}
        </div>
      </header>

      {/* Main Scrollable Monitor Dashboard */}
      <div className="cy-mp-body">
        <div className="cy-mp-inner">
          {pollError && (
            <div className="cy-alert" role="alert">
              <span className="cy-agent-error-inner">
                <IconAlert size={14} />
                <span>{pollError}</span>
              </span>
            </div>
          )}

          {/* KPI Summary Cards */}
          <section
            className="cy-mp-kpi-grid"
            aria-label={t("monitor.title")}
          >
            <button
              type="button"
              className={cn(
                "cy-mp-kpi-card",
                activeAgentsCount > 0 && "is-live"
              )}
              onClick={() => setTab("agents")}
            >
              <div className="cy-mp-kpi-head">
                <span>{t("inspector.agentsRunning")}</span>
                <IconActivity size={14} />
              </div>
              <div className="cy-mp-kpi-num-row">
                <span className="cy-mp-kpi-num cy-tabular">
                  {activeAgentsCount}
                </span>
                {stalledAgents.length > 0 && (
                  <span
                    className="cy-pill"
                    data-tone="warn"
                    title={t("activity.stalled", {
                      seconds: maxStalledSeconds || 60,
                    })}
                  >
                    <IconAlert size={10.5} />
                    <span>{stalledAgents.length}</span>
                  </span>
                )}
              </div>
            </button>

            <button
              type="button"
              className="cy-mp-kpi-card"
              onClick={() => setTab("agents")}
            >
              <div className="cy-mp-kpi-head">
                <span>{t("monitor.tabAgents")}</span>
                <IconBot size={14} />
              </div>
              <div className="cy-mp-kpi-num-row">
                <span className="cy-mp-kpi-num cy-tabular">
                  {mergedAgents.length}
                </span>
                {endedAgentsCount > 0 && (
                  <span className="cy-mp-kpi-sub cy-tabular">
                    {`${endedAgentsCount} ${t("inspector.agentsEnded")}`}
                  </span>
                )}
              </div>
            </button>

            <button
              type="button"
              className="cy-mp-kpi-card"
              onClick={() => setTab("tasks")}
            >
              <div className="cy-mp-kpi-head">
                <span>{t("monitor.tabTasks")}</span>
                <IconLayers size={14} />
              </div>
              <div className="cy-mp-kpi-num-row">
                <span className="cy-mp-kpi-num cy-tabular">
                  {activeTasksCount}
                </span>
                <span className="cy-mp-kpi-sub cy-tabular">
                  {`/ ${tasks.length} (${completedTasksCount} ${t("status.completed")})`}
                </span>
              </div>
            </button>

            <button
              type="button"
              className="cy-mp-kpi-card"
              onClick={() => setTab("agents")}
            >
              <div className="cy-mp-kpi-head">
                <span>{t("inspector.modelLabel")}</span>
                <IconCpu size={14} />
              </div>
              <div className="cy-mp-kpi-num-row">
                <span className="cy-mp-kpi-num cy-tabular">
                  {visibleModels.length}
                </span>
                {visibleModels.length > 0 && (
                  <span className="cy-mp-kpi-sub cy-tabular">
                    {t("titlebar.modelsStatusConnected", {
                      count: visibleModels.length,
                    })}
                  </span>
                )}
              </div>
            </button>
          </section>

          {/* Unified 2-Tab Bar + Search Filter */}
          <div className="cy-mp-toolbar">
            <div
              className="cy-monitor-tabs"
              role="tablist"
              aria-label={t("monitor.title")}
              style={{ "--monitor-tab-index": tabIndex } as React.CSSProperties}
            >
              <span className="cy-monitor-tab-indicator" aria-hidden="true" />
              <button
                type="button"
                role="tab"
                aria-selected={tab === "agents"}
                className={cn(
                  "cy-monitor-tab",
                  tab === "agents" && "is-active"
                )}
                onClick={() => setTab("agents")}
              >
                <IconBot size={13} />
                <span>{t("monitor.tabAgents")}</span>
                <span className="cy-monitor-tab-count cy-tabular">
                  {mergedAgents.length}
                </span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={tab === "tasks"}
                className={cn(
                  "cy-monitor-tab",
                  tab === "tasks" && "is-active"
                )}
                onClick={() => setTab("tasks")}
              >
                <IconLayers size={13} />
                <span>{t("monitor.tabTasks")}</span>
                <span className="cy-monitor-tab-count cy-tabular">
                  {tasks.length}
                </span>
              </button>
            </div>

            <div className="cy-monitor-search">
              <IconSearch size={14} className="cy-monitor-search-icon" />
              <input
                type="search"
                className="cy-input cy-monitor-search-input"
                value={query}
                placeholder={t("monitor.filterPlaceholder")}
                aria-label={t("monitor.filterPlaceholder")}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  className="cy-monitor-search-clear"
                  aria-label={t("app.close")}
                  onClick={() => setQuery("")}
                >
                  <IconX size={12} />
                </button>
              )}
            </div>
          </div>

          {/* Active Tab View */}
          {tab === "agents" &&
            (filteredAgents.length > 0 ? (
              <div className="cy-mp-table-wrap">
                {filteredAgents.map(renderAgentRow)}
              </div>
            ) : (
              <div className="cy-monitor-empty">
                <div className="cy-inspector-empty-icon">
                  <IconBot size={20} />
                </div>
                <p className="cy-inspector-empty-text">
                  {normalizedQuery
                    ? t("monitor.emptySearch")
                    : t("monitor.emptyAgents")}
                </p>
              </div>
            ))}

          {tab === "tasks" &&
            (filteredTasks.length > 0 ? (
              <div className="cy-monitor-grid">
                {filteredTasks.map(renderTaskCard)}
              </div>
            ) : (
              <div className="cy-monitor-empty">
                <div className="cy-inspector-empty-icon">
                  <IconLayers size={20} />
                </div>
                <p className="cy-inspector-empty-text">
                  {normalizedQuery
                    ? t("monitor.emptySearch")
                    : t("monitor.emptyTasks")}
                </p>
              </div>
            ))}
        </div>
      </div>
    </div>
  );
}
