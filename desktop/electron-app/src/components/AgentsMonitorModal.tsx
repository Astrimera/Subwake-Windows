import { useSmoothPresence } from "../lib/useRoomDisclosure";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentTask,
  DiskAgentSnapshot,
  NativeModel,
  StatusTone,
  SupervisorState,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { apiRequest } from "../lib/ipc";
import {
  cn,
  formatBytes,
  modelEfforts,
  resolveModelDisplayName,
  statusTone,
} from "../lib/format";
import {
  IconActivity,
  IconAlert,
  IconBot,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconFolder,
  IconLayers,
  IconRefresh,
  IconSearch,
  IconStop,
  IconX,
} from "./Icons";
import { CustomSelect } from "./CustomSelect";
import "../styles/inspector.css";

export interface AgentsMonitorModalProps {
  open: boolean;
  onClose: () => void;
  onToast: (msg: string, tone?: "info" | "done" | "error") => void;
}

type MonitorTab = "agents" | "tasks";

interface AgentDraft {
  model?: string;
  effort?: string;
}

interface MergedMonitorAgent {
  thread_id: string;
  name?: string;
  agent_path?: string | null;
  agentRole?: string;
  cwd?: string;
  model?: string;
  effort?: string | null;
  reasoningEffort?: string | null;
  status?: string;
  turn_id?: string;
  tool?: string;
  error?: string | null;
  updated_at?: number;
  silent_seconds?: number;
  stalled?: boolean;
}

const LIVE_TURN_STATUSES = new Set([
  "model",
  "tool",
  "tool_running",
  "waiting_user",
  "waiting_agents",
  "inProgress",
]);

function modelIdentifier(model: NativeModel): string {
  return model.id || model.model || "";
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

export function AgentsMonitorModal({
  open,
  onClose,
  onToast,
}: AgentsMonitorModalProps) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<SupervisorState | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [tab, setTab] = useState<MonitorTab>("agents");
  const [query, setQuery] = useState("");
  const [drafts, setDrafts] = useState<Record<string, AgentDraft>>({});
  const [applyingIds, setApplyingIds] = useState<Record<string, boolean>>({});
  const [interruptingIds, setInterruptingIds] = useState<Record<string, boolean>>({});
  const [expandedTasks, setExpandedTasks] = useState<Record<string, boolean>>({});
  const [copiedSha, setCopiedSha] = useState<string | null>(null);
  const [rebuilding, setRebuilding] = useState(false);

  const pendingRestartRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const pendingRefetchRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const activeAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const fetchState = useCallback(
    async (forceQueue = false) => {
      if (inFlightRef.current) {
        if (forceQueue) {
          pendingRefetchRef.current = true;
        }
        return;
      }
      inFlightRef.current = true;
      const controller = new AbortController();
      activeAbortRef.current = controller;

      try {
        const next = await apiRequest<SupervisorState>("/api/state", undefined, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        setState(next);
        setPollError(null);

        if (pendingRestartRef.current !== null) {
          if (
            next.status === "running" &&
            next.restarts > pendingRestartRef.current
          ) {
            pendingRestartRef.current = null;
            setRebuilding(false);
            onToast(t("monitor.rebuildSuccess"), "done");
          } else if (next.status === "recovery_failed") {
            pendingRestartRef.current = null;
            setRebuilding(false);
            onToast(next.error || t("monitor.rebuildFailed"), "error");
          }
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        const msg = error instanceof Error ? error.message : String(error);
        setPollError(msg);
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
        inFlightRef.current = false;
        if (
          pendingRefetchRef.current &&
          openRef.current &&
          !controller.signal.aborted &&
          !document.hidden
        ) {
          pendingRefetchRef.current = false;
          void fetchState(false);
        }
      }
    },
    [onToast, t]
  );

  useEffect(() => {
    if (!open) {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      inFlightRef.current = false;
      pendingRefetchRef.current = false;
      return;
    }

    setPollError(null);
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
      void fetchState(false);
      timerId = window.setInterval(() => {
        if (!document.hidden) {
          void fetchState(false);
        }
      }, 2000);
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
      clearTimer();
      document.removeEventListener("visibilitychange", handleVisibility);
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      inFlightRef.current = false;
      pendingRefetchRef.current = false;
    };
  }, [open, fetchState]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const visibleModels = useMemo(
    () => (state?.models || []).filter((m) => !m.hidden),
    [state?.models]
  );

  const mergedAgents = useMemo<MergedMonitorAgent[]>(() => {
    if (!state) return [];
    const rows = new Map<string, MergedMonitorAgent>();

    for (const thread of state.threads || []) {
      rows.set(thread.id, {
        thread_id: thread.id,
        name: thread.name,
        agent_path: thread.agentPath ?? null,
        agentRole: thread.agentRole,
        cwd: thread.cwd,
        model: thread.model,
        effort: thread.effort ?? thread.reasoningEffort ?? null,
        reasoningEffort: thread.reasoningEffort ?? thread.effort ?? null,
        status: thread.status,
        turn_id: thread.turn?.id,
        tool: thread.tool,
        error: thread.error ?? null,
        updated_at: thread.updated_at,
        silent_seconds: thread.silent_seconds,
        stalled: thread.stalled,
      });
    }

    for (const agent of state.agents || []) {
      const current = rows.get(agent.thread_id);
      const fresh = Boolean(state.run_id && agent.run_id === state.run_id);
      const diskName = (agent as DiskAgentSnapshot & { name?: string }).name;
      rows.set(agent.thread_id, {
        ...current,
        thread_id: agent.thread_id,
        name: current?.name || diskName,
        agent_path: agent.agent_path ?? current?.agent_path ?? null,
        cwd: current?.cwd || agent.cwd,
        model: current?.model || agent.model,
        effort:
          current?.effort || current?.reasoningEffort || agent.effort || null,
        reasoningEffort:
          current?.reasoningEffort || current?.effort || agent.effort || null,
        status: current?.status || (fresh ? agent.status : "interrupted"),
        turn_id: current?.turn_id || agent.turn_id,
        tool: current?.tool || agent.tool,
        error: current?.error ?? null,
        updated_at: current?.updated_at || agent.updated_at,
      });
    }

    return [...rows.values()].sort((a, b) =>
      (a.agent_path || a.name || a.thread_id).localeCompare(
        b.agent_path || b.name || b.thread_id
      )
    );
  }, [state]);

  const tasks = state?.tasks ?? [];

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of mergedAgents) {
      const label = a.name || a.agent_path;
      if (label) map.set(a.thread_id, label);
    }
    return map;
  }, [mergedAgents]);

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
      const haystack = [
        agent.name,
        agent.agent_path,
        agent.thread_id,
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
  }, [mergedAgents, normalizedQuery, visibleModels, t]);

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
      await apiRequest("/api/restart", {});
      onToast(t("monitor.rebuildStarted"), "info");
      void fetchState(true);
    } catch (error) {
      pendingRestartRef.current = null;
      setRebuilding(false);
      onToast(
        error instanceof Error ? error.message : t("monitor.rebuildFailed"),
        "error"
      );
    }
  };

  const resolveAgentSelection = (agent: MergedMonitorAgent) => {
    const draft = drafts[agent.thread_id];
    const defaultModelId =
      agent.model || (visibleModels[0] ? modelIdentifier(visibleModels[0]) : "");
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

    return {
      selectedModelId,
      selectedEffort,
      efforts,
      isDirty,
    };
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
    const explicitDraftEffort = drafts[agent.thread_id]?.effort;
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
      [agent.thread_id]: {
        model: nextModelId,
        effort: nextEffort,
      },
    }));
  };

  const handleEffortChange = (
    agent: MergedMonitorAgent,
    nextEffort: string
  ) => {
    const current = resolveAgentSelection(agent);
    setDrafts((prev) => ({
      ...prev,
      [agent.thread_id]: {
        model: current.selectedModelId,
        effort: nextEffort,
      },
    }));
  };

  const handleApplyAgent = async (agent: MergedMonitorAgent) => {
    if (applyingIds[agent.thread_id]) return;
    const { selectedModelId, selectedEffort } = resolveAgentSelection(agent);
    if (!selectedModelId) return;

    setApplyingIds((prev) => ({ ...prev, [agent.thread_id]: true }));
    try {
      const settings: { threadId: string; model: string; effort?: string } = {
        threadId: agent.thread_id,
        model: selectedModelId,
      };
      if (selectedEffort) {
        settings.effort = selectedEffort;
      }

      await apiRequest("/api/rpc", {
        method: "thread/settings/update",
        params: settings,
      });

      let feedback = t("monitor.appliedNextTurn");
      if (agent.turn_id && LIVE_TURN_STATUSES.has(agent.status || "")) {
        const result = await apiRequest<{ status?: string; reason?: string }>(
          "/api/rpc",
          {
            method: "turn/settings/update",
            params: { ...settings, turnId: agent.turn_id },
          }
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
        delete next[agent.thread_id];
        return next;
      });
      onToast(feedback, "done");
      void fetchState(true);
    } catch (error) {
      onToast(
        error instanceof Error ? error.message : String(error),
        "error"
      );
    } finally {
      setApplyingIds((prev) => {
        const next = { ...prev };
        delete next[agent.thread_id];
        return next;
      });
    }
  };

  const handleInterruptAgent = async (agent: MergedMonitorAgent) => {
    if (!agent.turn_id || interruptingIds[agent.thread_id]) return;
    setInterruptingIds((prev) => ({ ...prev, [agent.thread_id]: true }));
    try {
      await apiRequest("/api/rpc", {
        method: "turn/interrupt",
        params: {
          threadId: agent.thread_id,
          turnId: agent.turn_id,
        },
      });
      onToast(t("monitor.interruptRequested"), "info");
      void fetchState(true);
    } catch (error) {
      onToast(
        error instanceof Error ? error.message : String(error),
        "error"
      );
    } finally {
      setInterruptingIds((prev) => {
        const next = { ...prev };
        delete next[agent.thread_id];
        return next;
      });
    }
  };

  const handleCopySha = async (sha: string) => {
    try {
      await navigator.clipboard.writeText(sha);
      setCopiedSha(sha);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedSha((curr) => (curr === sha ? null : curr));
      }, 1500);
    } catch {
      // ignore clipboard denial
    }
  };

  const { shown, closingProps } = useSmoothPresence(open || null);
  if (!shown) return null;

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

  const renderAgentCard = (agent: MergedMonitorAgent) => {
    const tone = statusTone(agent.status);
    const statusText = translateStatus(agent.status, "status.idle", t);
    const title =
      agent.name || agent.agent_path || agent.thread_id.slice(0, 12);
    const { selectedModelId, selectedEffort, efforts, isDirty } =
      resolveAgentSelection(agent);
    const hasSelectedInList = visibleModels.some(
      (m) => modelIdentifier(m) === selectedModelId
    );
    const canInterrupt =
      Boolean(agent.turn_id) && LIVE_TURN_STATUSES.has(agent.status || "");
    const isApplying = Boolean(applyingIds[agent.thread_id]);
    const isStopping = Boolean(interruptingIds[agent.thread_id]);

    return (
      <article
        key={agent.thread_id}
        className="cy-monitor-card"
        data-tone={tone}
      >
        <div className="cy-monitor-card-head">
          <div className="cy-monitor-card-identity">
            <span className="cy-status-dot" data-tone={tone} />
            <h4 className="cy-monitor-card-title" title={agent.thread_id}>
              {title}
            </h4>
          </div>
          <span className="cy-pill" data-tone={tone}>
            {statusText}
          </span>
        </div>

        {(agent.cwd || agent.agent_path) && (
          <div className="cy-monitor-card-path cy-mono" title={agent.cwd || agent.agent_path || undefined}>
            <IconFolder size={11} />
            <span>{agent.cwd || agent.agent_path}</span>
          </div>
        )}

        <div className="cy-monitor-controls">
          <CustomSelect
            className="cy-monitor-select cy-monitor-model-select"
            ariaLabel={t("inspector.modelLabel")}
            value={selectedModelId}
            disabled={visibleModels.length === 0 && !selectedModelId}
            options={[
              ...(selectedModelId && !hasSelectedInList
                ? [{ value: selectedModelId, label: selectedModelId }]
                : []),
              ...visibleModels.map((item) => {
                const id = modelIdentifier(item);
                return { value: id, label: resolveModelDisplayName(visibleModels, id) };
              }),
            ]}
            onChange={(val) => handleModelChange(agent, val)}
          />

          <CustomSelect
            className="cy-monitor-select cy-monitor-effort-select"
            ariaLabel={t("inspector.effortLabel")}
            value={selectedEffort}
            options={[
              { value: "", label: t("monitor.inheritEffort") },
              ...efforts.map((effortValue) => ({
                value: effortValue,
                label: effortValue,
              })),
            ]}
            onChange={(val) => handleEffortChange(agent, val)}
          />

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

        {agent.tool && (
          <div className="cy-monitor-tool-line">
            <IconActivity size={12} />
            <span>{t("monitor.recentTool", { tool: agent.tool })}</span>
          </div>
        )}

        {agent.error && (
          <div className="cy-alert cy-monitor-card-error" role="alert">
            <span className="cy-agent-error-inner">
              <IconAlert size={13} />
              <span>{agent.error}</span>
            </span>
          </div>
        )}
      </article>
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
    const detailId = `cy-monitor-task-${task.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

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

        {(ownerDisplay || depNames.length > 0) && (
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
                      const isCopied = copiedSha === output.sha1;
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
                              onClick={() => void handleCopySha(output.sha1)}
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
    <div
      className="cy-modal-backdrop"
      {...closingProps}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="cy-modal cy-modal-lg cy-monitor-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cy-monitor-modal-title"
      >
        <header className="cy-modal-header cy-monitor-header">
          <div className="cy-monitor-header-left">
            <div className="cy-monitor-title-row">
              <span className="cy-monitor-title-icon" aria-hidden="true">
                <IconActivity size={15} />
              </span>
              <div>
                <h2 id="cy-monitor-modal-title" className="cy-modal-title">
                  {t("monitor.title")}
                </h2>
                <p className="cy-modal-subtitle">{t("monitor.subtitle")}</p>
              </div>
            </div>

            <div className="cy-monitor-health-bar" role="status">
              <span className="cy-monitor-health-pill" data-tone={healthTone}>
                <span className="cy-status-dot" data-tone={healthTone} />
                <span>{healthText}</span>
              </span>

              {state?.pid != null && (
                <span className="cy-monitor-meta-pill cy-mono cy-tabular">
                  {t("monitor.pid", { pid: state.pid })}
                </span>
              )}

              {(state?.restarts ?? 0) > 0 && (
                <span className="cy-monitor-meta-pill cy-tabular">
                  {t("monitor.restarts", { count: state!.restarts })}
                </span>
              )}
            </div>
          </div>

          <div className="cy-monitor-header-actions">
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

            <button
              type="button"
              className="cy-icon-btn"
              title={t("app.close")}
              aria-label={t("app.close")}
              onClick={onClose}
            >
              <IconX size={16} />
            </button>
          </div>
        </header>

        <div className="cy-monitor-toolbar">
          <div
            className="cy-monitor-tabs"
            role="tablist"
            aria-label={t("monitor.title")}
            style={
              {
                "--monitor-tab-index": tab === "agents" ? 0 : 1,
              } as React.CSSProperties
            }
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

        <div className="cy-modal-body cy-monitor-body">
          {pollError && (
            <div className="cy-alert cy-monitor-poll-error" role="alert">
              <span className="cy-agent-error-inner">
                <IconAlert size={14} />
                <span>{pollError}</span>
              </span>
            </div>
          )}

          {tab === "agents" ? (
            filteredAgents.length > 0 ? (
              <div className="cy-monitor-grid">
                {filteredAgents.map(renderAgentCard)}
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
            )
          ) : filteredTasks.length > 0 ? (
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
          )}
        </div>
      </div>
    </div>
  );
}
