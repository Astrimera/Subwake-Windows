import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ModelConnections,
  SessionSummary,
  StatusTone,
  V1ChatListRow,
  V1Model,
  V1Run,
  V1RunState,
  V1Snapshot,
  V1Task,
  V1TaskDetail,
  V1TaskState,
  V1WakeupAudit,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import { hasDesktopBridge, makeRequestId } from "../../lib/ipc";
import { taskKindI18nKey } from "../../lib/orchestration";
import { workApi } from "../../lib/responsibilities";
import { v1Api } from "../../lib/v1Client";
import { countModelProbes } from "../../lib/v1Adapters";
import { cn } from "../../lib/format";
import { CustomSelect } from "../CustomSelect";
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
  IconFile,
  IconLayers,
  IconRefresh,
  IconSearch,
  IconSend,
  IconShield,
  IconStop,
  IconTerminal,
  IconX,
} from "../Icons";
import "../../styles/inspector.css";
import "../../styles/settings.css";

export interface MonitorPageProps {
  sessions?: SessionSummary[];
  connections?: ModelConnections | null;
  onSelectSession?: (sessionId: string) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
  v1Runs?: V1Run[];
  v1Tasks?: V1Task[];
  v1Chats?: V1ChatListRow[];
  v1Models?: V1Model[];
  onOpenChat?: (chatId: string, scrollToSeq?: number) => void;
  onV1Refresh?: () => Promise<void> | void;
}

type MonitorSectionTab = "agents" | "tasks" | "wakeups";

interface RunModelDraft {
  modelId: string;
  effort: string;
}

const ACTIVE_RUN_STATES = new Set<V1RunState>([
  "queued",
  "running",
  "waiting_approval",
  "waiting_workers",
  "needs_recovery",
]);

function isActiveRunState(state: V1RunState | null | undefined): boolean {
  return Boolean(state && ACTIVE_RUN_STATES.has(state));
}

function runStateTone(state: V1RunState | null | undefined): StatusTone {
  switch (state) {
    case "running":
    case "queued":
      return "active";
    case "waiting_approval":
    case "waiting_workers":
    case "needs_recovery":
      return "warn";
    case "succeeded":
      return "done";
    case "failed":
      return "error";
    case "cancelled":
    default:
      return "idle";
  }
}

function taskStateTone(state: V1TaskState | string): StatusTone {
  switch (state) {
    case "open":
      return "active";
    case "review":
      return "warn";
    case "completed":
      return "done";
    case "failed":
      return "error";
    case "cancelled":
    default:
      return "idle";
  }
}

function formatV1Time(ts: number | null | undefined, locale: string): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const ms = ts > 1e12 ? ts : ts * 1000;
  try {
    return new Date(ms).toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err || "");
}

export function MonitorPage({
  sessions,
  onSelectSession,
  onNotify,
  v1Runs,
  v1Tasks,
  v1Chats,
  v1Models,
  onOpenChat,
  onV1Refresh,
}: MonitorPageProps) {
  const { t, locale } = useI18n();

  const [snapshot, setSnapshot] = useState<V1Snapshot | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdatedMs, setLastUpdatedMs] = useState<number | null>(null);

  const [tab, setTab] = useState<MonitorSectionTab>("agents");
  const [query, setQuery] = useState("");
  const [wakeupAudit, setWakeupAudit] = useState<V1WakeupAudit | null>(null);
  const [wakeupLoading, setWakeupLoading] = useState(false);

  // Live run model & effort switcher drafts
  const [runDrafts, setRunDrafts] = useState<Record<string, RunModelDraft>>({});
  const [applyingRunIds, setApplyingRunIds] = useState<Record<string, boolean>>({});
  const [cancellingRunIds, setCancellingRunIds] = useState<Record<string, boolean>>({});

  // Task detail expansion, evidence cache, follow-up & review state
  const [expandedTasks, setExpandedTasks] = useState<Record<string, boolean>>({});
  const [taskDetails, setTaskDetails] = useState<Record<string, V1TaskDetail>>({});
  const [taskDetailLoading, setTaskDetailLoading] = useState<Record<string, boolean>>({});
  const [taskDetailError, setTaskDetailError] = useState<Record<string, string>>({});

  const [followUpTextMap, setFollowUpTextMap] = useState<Record<string, string>>({});
  const [followUpSending, setFollowUpSending] = useState<Record<string, boolean>>({});

  const [reviewNoteMap, setReviewNoteMap] = useState<Record<string, string>>({});
  const [reviewSending, setReviewSending] = useState<Record<string, boolean>>({});

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyTimerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const fetchSnapshot = useCallback(async (manual = false) => {
    if (!hasDesktopBridge()) return;
    if (manual) setRefreshing(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const next = await v1Api.state(controller.signal);
      if (controller.signal.aborted) return;
      setSnapshot(next);
      setFetchError(null);
      setLastUpdatedMs(Date.now());
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      setFetchError(formatError(err));
    } finally {
      if (manual) setRefreshing(false);
    }
  }, []);

  const fetchWakeups = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    setWakeupLoading(true);
    try {
      const audit = await workApi.wakeups(120);
      setWakeupAudit(audit);
    } catch {
      // ignore if backend does not support wakeups yet
    } finally {
      setWakeupLoading(false);
    }
  }, []);

  // Load snapshot initially so page works both standalone and alongside App SSE props
  useEffect(() => {
    void fetchSnapshot(false);
    void fetchWakeups();
  }, [fetchSnapshot, fetchWakeups]);

  // Prefer live App-provided v1 props when supplied, falling back to self-fetched snapshot
  const runs = useMemo<V1Run[]>(() => {
    const raw = v1Runs !== undefined ? v1Runs : snapshot?.runs ?? [];
    return [...raw].sort((a, b) => {
      const aAct = isActiveRunState(a.state) ? 1 : 0;
      const bAct = isActiveRunState(b.state) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return (b.updated_at || b.created_at) - (a.updated_at || a.created_at);
    });
  }, [v1Runs, snapshot?.runs]);

  const tasks = useMemo<V1Task[]>(() => {
    const raw = v1Tasks !== undefined ? v1Tasks : snapshot?.tasks ?? [];
    return [...raw].sort(
      (a, b) => (b.updated_at || b.created_at) - (a.updated_at || a.created_at)
    );
  }, [v1Tasks, snapshot?.tasks]);

  const chats = useMemo<V1ChatListRow[]>(
    () => (v1Chats !== undefined ? v1Chats : snapshot?.chats ?? []),
    [v1Chats, snapshot?.chats]
  );

  const models = useMemo<V1Model[]>(
    () => (v1Models !== undefined ? v1Models : snapshot?.models ?? []),
    [v1Models, snapshot?.models]
  );

  const chatById = useMemo(() => {
    const map = new Map<string, V1ChatListRow>();
    for (const c of chats) map.set(c.id, c);
    return map;
  }, [chats]);

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sessions || []) map.set(s.id, s.title);
    return map;
  }, [sessions]);

  const modelById = useMemo(() => {
    const map = new Map<string, V1Model>();
    for (const m of models) map.set(m.id, m);
    return map;
  }, [models]);

  const resolveModelLabel = useCallback(
    (modelId: string | null | undefined): string => {
      if (!modelId) return "";
      const found = modelById.get(modelId);
      return found ? found.spec.name || found.spec.model : modelId;
    },
    [modelById]
  );

  const resolveChatTitle = useCallback(
    (chatId: string): string => {
      return (
        chatById.get(chatId)?.title ||
        sessionTitleById.get(chatId) ||
        chatId.slice(0, 12)
      );
    },
    [chatById, sessionTitleById]
  );

  const openChatTarget = useCallback(
    (chatId: string, scrollToSeq?: number) => {
      if (onOpenChat) {
        onOpenChat(chatId, scrollToSeq);
      } else if (onSelectSession) {
        onSelectSession(chatId);
      }
    },
    [onOpenChat, onSelectSession]
  );

  const canNavigateChat = Boolean(onOpenChat || onSelectSession);

  const handleRefreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.allSettled([
        onV1Refresh ? Promise.resolve(onV1Refresh()) : Promise.resolve(),
        fetchSnapshot(false),
        fetchWakeups(),
      ]);
      setLastUpdatedMs(Date.now());
    } finally {
      setRefreshing(false);
    }
  }, [fetchSnapshot, fetchWakeups, onV1Refresh]);

  const runStateLabel = useCallback(
    (state: V1RunState): string => {
      switch (state) {
        case "queued":
          return t("status.queued");
        case "running":
          return t("status.running");
        case "waiting_approval":
          return t("status.waiting_user");
        case "waiting_workers":
          return t("status.waiting_agents");
        case "needs_recovery":
          return t("v1.recoveryTitle");
        case "succeeded":
          return t("status.completed");
        case "failed":
          return t("status.failed");
        case "cancelled":
          return t("status.cancelled");
        default:
          return state;
      }
    },
    [t]
  );

  const taskStateLabel = useCallback(
    (state: V1TaskState | string): string => {
      switch (state) {
        case "open":
          return t("v1.taskStateOpen");
        case "review":
          return t("v1.taskStateReview");
        case "completed":
          return t("status.completed");
        case "failed":
          return t("status.failed");
        case "cancelled":
          return t("status.cancelled");
        default:
          return state;
      }
    },
    [t]
  );

  const activeRunsCount = useMemo(
    () => runs.filter((r) => isActiveRunState(r.state)).length,
    [runs]
  );
  const finishedRunsCount = runs.length - activeRunsCount;

  const openTasksCount = useMemo(
    () => tasks.filter((tItem) => tItem.state === "open" || tItem.state === "review").length,
    [tasks]
  );
  const completedTasksCount = useMemo(
    () => tasks.filter((tItem) => tItem.state === "completed").length,
    [tasks]
  );

  const normalizedQuery = query.trim().toLowerCase();

  const filteredRuns = useMemo(() => {
    if (!normalizedQuery) return runs;
    return runs.filter((run) => {
      const hay = [
        run.id,
        run.chat_id,
        resolveChatTitle(run.chat_id),
        run.task_id || "",
        run.model_id,
        resolveModelLabel(run.model_id),
        run.effort || "",
        run.state,
        runStateLabel(run.state),
        run.error || "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [runs, normalizedQuery, resolveChatTitle, resolveModelLabel, runStateLabel]);

  const filteredTasks = useMemo(() => {
    if (!normalizedQuery) return tasks;
    return tasks.filter((task) => {
      const hay = [
        task.id,
        task.spec.title,
        task.spec.brief,
        task.state,
        taskStateLabel(task.state),
        task.run_state || "",
        task.run_model_id || "",
        resolveModelLabel(task.run_model_id),
        task.run_effort || "",
        task.spec.role_id || "",
        ...(task.spec.required_capabilities || []),
        task.result_excerpt || "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [tasks, normalizedQuery, taskStateLabel, resolveModelLabel]);

  /* ---------------------------------------------------------------------- */
  /* Run Controls: Live Model Switch & Cancel Run                           */
  /* ---------------------------------------------------------------------- */

  const resolveRunDraft = useCallback(
    (run: V1Run) => {
      const draft = runDrafts[run.id];
      const selectedModelId = draft ? draft.modelId : run.model_id;
      const modelObj = modelById.get(selectedModelId);
      const efforts = modelObj?.spec?.efforts || [];
      const serverEffort = run.effort || "";
      const selectedEffort = draft ? draft.effort : serverEffort;
      const isDirty =
        Boolean(draft) &&
        (selectedModelId !== run.model_id || selectedEffort !== serverEffort);
      return { selectedModelId, selectedEffort, efforts, isDirty };
    },
    [runDrafts, modelById]
  );

  const handleRunModelChange = useCallback(
    (run: V1Run, nextModelId: string) => {
      const nextModel = modelById.get(nextModelId);
      const nextEfforts = nextModel?.spec?.efforts || [];
      const current = resolveRunDraft(run);
      const nextEffort =
        current.selectedEffort && nextEfforts.includes(current.selectedEffort)
          ? current.selectedEffort
          : "";
      setRunDrafts((prev) => ({
        ...prev,
        [run.id]: { modelId: nextModelId, effort: nextEffort },
      }));
    },
    [modelById, resolveRunDraft]
  );

  const handleRunEffortChange = useCallback(
    (run: V1Run, nextEffort: string) => {
      const current = resolveRunDraft(run);
      setRunDrafts((prev) => ({
        ...prev,
        [run.id]: { modelId: current.selectedModelId, effort: nextEffort },
      }));
    },
    [resolveRunDraft]
  );

  const handleApplyRunModel = useCallback(
    async (run: V1Run) => {
      if (applyingRunIds[run.id]) return;
      const { selectedModelId, selectedEffort } = resolveRunDraft(run);
      if (!selectedModelId) return;

      setApplyingRunIds((prev) => ({ ...prev, [run.id]: true }));
      try {
        await v1Api.setRunModel(run.id, selectedModelId, selectedEffort || null);
        setRunDrafts((prev) => {
          const next = { ...prev };
          delete next[run.id];
          return next;
        });
        onNotify?.(t("monitor.appliedLiveStep"), "success");
        await handleRefreshAll();
      } catch (err) {
        onNotify?.(formatError(err), "error");
      } finally {
        setApplyingRunIds((prev) => {
          const next = { ...prev };
          delete next[run.id];
          return next;
        });
      }
    },
    [applyingRunIds, handleRefreshAll, onNotify, resolveRunDraft, t]
  );

  const handleCancelRun = useCallback(
    async (run: V1Run) => {
      if (cancellingRunIds[run.id] || run.cancel_requested) return;
      setCancellingRunIds((prev) => ({ ...prev, [run.id]: true }));
      try {
        await v1Api.cancelRun(run.id);
        onNotify?.(t("monitor.interruptRequested"), "info");
        await handleRefreshAll();
      } catch (err) {
        onNotify?.(formatError(err), "error");
      } finally {
        setCancellingRunIds((prev) => {
          const next = { ...prev };
          delete next[run.id];
          return next;
        });
      }
    },
    [cancellingRunIds, handleRefreshAll, onNotify, t]
  );

  /* ---------------------------------------------------------------------- */
  /* Task Controls: Load Detail/Evidence, Follow-Up & Review Complete       */
  /* ---------------------------------------------------------------------- */

  const loadTaskDetail = useCallback(async (taskId: string) => {
    setTaskDetailLoading((prev) => ({ ...prev, [taskId]: true }));
    setTaskDetailError((prev) => {
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
    try {
      const detail = await v1Api.getTaskDetail(taskId);
      setTaskDetails((prev) => ({ ...prev, [taskId]: detail }));
    } catch (err) {
      setTaskDetailError((prev) => ({ ...prev, [taskId]: formatError(err) }));
    } finally {
      setTaskDetailLoading((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    }
  }, []);

  const handleToggleTaskExpand = useCallback(
    (taskId: string) => {
      setExpandedTasks((prev) => {
        const nextOpen = !prev[taskId];
        if (nextOpen) {
          void loadTaskDetail(taskId);
        }
        return { ...prev, [taskId]: nextOpen };
      });
    },
    [loadTaskDetail]
  );

  const handleFollowUpTask = useCallback(
    async (task: V1Task) => {
      const text = (followUpTextMap[task.id] || "").trim();
      if (!text || followUpSending[task.id]) return;
      setFollowUpSending((prev) => ({ ...prev, [task.id]: true }));
      try {
        await v1Api.followUpTask(task.id, {
          request_id: makeRequestId(),
          input: { text, files: [] },
        });
        setFollowUpTextMap((prev) => ({ ...prev, [task.id]: "" }));
        onNotify?.(t("v1.taskFollowUp"), "success");
        await Promise.allSettled([handleRefreshAll(), loadTaskDetail(task.id)]);
      } catch (err) {
        onNotify?.(formatError(err), "error");
      } finally {
        setFollowUpSending((prev) => {
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
      }
    },
    [followUpSending, followUpTextMap, handleRefreshAll, loadTaskDetail, onNotify, t]
  );

  const handleReviewTaskComplete = useCallback(
    async (task: V1Task) => {
      if (!task.active_run_id || reviewSending[task.id]) return;
      const note = (reviewNoteMap[task.id] || "").trim();
      setReviewSending((prev) => ({ ...prev, [task.id]: true }));
      try {
        await v1Api.reviewTask(task.id, task.active_run_id, note);
        setReviewNoteMap((prev) => ({ ...prev, [task.id]: "" }));
        onNotify?.(t("v1.taskReviewComplete"), "success");
        await Promise.allSettled([handleRefreshAll(), loadTaskDetail(task.id)]);
      } catch (err) {
        onNotify?.(formatError(err), "error");
      } finally {
        setReviewSending((prev) => {
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
      }
    },
    [handleRefreshAll, loadTaskDetail, onNotify, reviewNoteMap, reviewSending, t]
  );

  const handleCopyText = useCallback(async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  }, []);

  const healthTone: StatusTone = fetchError ? "error" : "done";
  const healthText = fetchError ? t("app.backendOffline") : t("v1.backendReady");
  const tabIndex = tab === "agents" ? 0 : tab === "tasks" ? 1 : 2;
  const isZh = locale === "zh-CN";

  const filteredWakeups = useMemo(() => {
    const list = wakeupAudit?.items || [];
    if (!normalizedQuery) return list;
    return list.filter((w) => {
      const hay = [
        w.run_id,
        w.chat_id,
        resolveChatTitle(w.chat_id),
        w.trigger_rule,
        w.cause,
        w.state,
        w.model_id,
        w.error || "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [wakeupAudit?.items, normalizedQuery, resolveChatTitle]);

  const renderRunRow = (run: V1Run) => {
    const tone = runStateTone(run.state);
    const active = isActiveRunState(run.state);
    const chatTitle = resolveChatTitle(run.chat_id);
    const { selectedModelId, selectedEffort, efforts, isDirty } = resolveRunDraft(run);
    const hasSelectedInList = models.some((m) => m.id === selectedModelId);
    const isApplying = Boolean(applyingRunIds[run.id]);
    const isCancelling = Boolean(cancellingRunIds[run.id] || run.cancel_requested);

    return (
      <div key={run.id} className="cy-mp-thread-row" data-tone={tone}>
        <div className="cy-mp-thread-identity">
          <div className="cy-mp-thread-name-row">
            <span className="cy-status-dot" data-tone={tone} />
            <span className="cy-mp-thread-name" title={`${chatTitle} (${run.id})`}>
              {chatTitle}
            </span>
            <span className="cy-tag cy-mono">{run.id.slice(0, 8)}</span>
            {run.task_id ? (
              <span className="cy-tag cy-mono" data-tone="accent" title={run.task_id}>
                task:{run.task_id.slice(0, 8)}
              </span>
            ) : null}
          </div>

          <div className="cy-mp-cwd-row">
            <span className="cy-tag cy-tabular">
              {t("activity.modelStepCount", { count: run.steps })}
            </span>
            <span className="cy-tag" data-tone="mint">
              <IconCpu size={10} />
              <span>{resolveModelLabel(run.model_id)}</span>
            </span>
            {run.effort ? (
              <span className="cy-tag" data-tone="accent">
                {run.effort}
              </span>
            ) : null}
          </div>
        </div>

        <div className="cy-mp-thread-telemetry">
          <div className="cy-mp-telemetry-pills">
            <span className="cy-pill" data-tone={tone}>
              {runStateLabel(run.state)}
            </span>
            <span className="cy-mp-silent-badge cy-tabular">
              <IconClock size={11} />
              <span>{formatV1Time(run.updated_at || run.created_at, locale)}</span>
            </span>
          </div>
        </div>

        <div className="cy-mp-thread-controls">
          {active ? (
            <>
              <CustomSelect
                className="cy-monitor-select cy-monitor-model-select"
                ariaLabel={t("inspector.modelLabel")}
                value={selectedModelId}
                disabled={models.length === 0 && !selectedModelId}
                options={[
                  ...(selectedModelId && !hasSelectedInList
                    ? [{ value: selectedModelId, label: selectedModelId }]
                    : []),
                  ...models.map((item) => ({
                    value: item.id,
                    label: item.spec.name || item.spec.model,
                  })),
                ]}
                onChange={(val) => handleRunModelChange(run, val)}
              />

              <CustomSelect
                className="cy-monitor-select cy-monitor-effort-select"
                ariaLabel={t("inspector.effortLabel")}
                value={selectedEffort}
                options={[
                  { value: "", label: t("monitor.inheritEffort") },
                  ...efforts.map((eff) => ({ value: eff, label: eff })),
                ]}
                onChange={(val) => handleRunEffortChange(run, val)}
              />

              <button
                type="button"
                className={cn("cy-btn cy-btn-sm", isDirty ? "cy-btn-primary" : "")}
                disabled={isApplying || !selectedModelId}
                onClick={() => void handleApplyRunModel(run)}
              >
                <IconCheck size={12} />
                <span>{t("monitor.applySettings")}</span>
              </button>

              <button
                type="button"
                className="cy-btn cy-btn-danger cy-btn-sm"
                disabled={isCancelling}
                onClick={() => void handleCancelRun(run)}
              >
                <IconStop size={12} />
                <span>
                  {isCancelling ? t("v1.cancellingRun") : t("v1.cancelRun")}
                </span>
              </button>
            </>
          ) : null}

          {canNavigateChat ? (
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => openChatTarget(run.chat_id)}
            >
              <IconExternalLink size={12} />
              <span>{t("v1.taskOpenChat")}</span>
            </button>
          ) : null}
        </div>

        {run.error ? (
          <div
            className="cy-alert cy-monitor-card-error cy-mp-thread-error-span"
            role="alert"
          >
            <span className="cy-agent-error-inner">
              <IconAlert size={13} />
              <span>{run.error}</span>
            </span>
          </div>
        ) : null}
      </div>
    );
  };

  const renderTaskCard = (task: V1Task) => {
    const tone = taskStateTone(task.state);
    const isOpen = Boolean(expandedTasks[task.id]);
    const detail = taskDetails[task.id];
    const isLoadingDetail = Boolean(taskDetailLoading[task.id]);
    const detailErr = taskDetailError[task.id];
    const detailId = `cy-mp-v1-task-${task.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const canReview = task.state === "review" && Boolean(task.active_run_id);
    const canFollowUp = task.state !== "completed" && task.state !== "cancelled";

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
              {task.spec.title || t("inspector.unnamedTask")}
            </h4>
          </div>
          <div className="cy-v1-task-head-right">
            <span className="cy-pill" data-tone={tone}>
              {taskStateLabel(task.state)}
            </span>
            {canNavigateChat ? (
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                onClick={() =>
                  openChatTarget(
                    task.target_chat_id,
                    task.result_message_seq ?? undefined
                  )
                }
              >
                <IconExternalLink size={12} />
                <span>{t("v1.taskOpenChat")}</span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Metadata Chips */}
        <div className="cy-monitor-task-meta">
          {task.blocked_dependencies > 0 ? (
            <span className="cy-tag" data-tone="warn">
              <IconAlert size={10} />
              <span>
                {t("v1.taskBlockedDeps", { count: task.blocked_dependencies })}
              </span>
            </span>
          ) : null}
          {task.run_state ? (
            <span className="cy-tag" data-tone={runStateTone(task.run_state)}>
              {runStateLabel(task.run_state)}
            </span>
          ) : null}
          {task.run_model_id ? (
            <span className="cy-tag" data-tone="mint">
              <IconCpu size={10} />
              <span>
                {resolveModelLabel(task.run_model_id)}
                {task.run_effort ? ` · ${task.run_effort}` : ""}
              </span>
            </span>
          ) : null}
          {task.spec.task_kind && taskKindI18nKey(task.spec.task_kind) ? (
            <span className="cy-tag" data-tone="accent">
              {t(taskKindI18nKey(task.spec.task_kind)!)}
              {task.spec.task_kind === "code_review" && task.spec.review_round
                ? ` · R${task.spec.review_round}`
                : ""}
            </span>
          ) : null}
          {task.spec.read_only ? (
            <span className="cy-tag" data-tone="idle">
              {t("orchestration.readOnlyBadge")}
            </span>
          ) : null}
          {task.spec.role_id ? (
            <span className="cy-tag cy-mono" data-tone="accent">
              role:{task.spec.role_id}
            </span>
          ) : null}
          {(task.spec.required_capabilities || []).map((cap) => (
            <span key={cap} className="cy-tag cy-mono">
              {cap}
            </span>
          ))}
        </div>

        <button
          type="button"
          className="cy-monitor-details-trigger"
          aria-expanded={isOpen}
          aria-controls={detailId}
          onClick={() => handleToggleTaskExpand(task.id)}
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
              {/* Task Brief */}
              <div className="cy-task-field">
                <div className="cy-field-label">{t("inspector.taskInstructions")}</div>
                <pre className="cy-monitor-pre">
                  {task.spec.brief?.trim() || t("inspector.notRecorded")}
                </pre>
              </div>

              {task.result_excerpt ? (
                <div className="cy-task-field">
                  <div className="cy-field-label">{t("inspector.taskResult")}</div>
                  <pre className="cy-monitor-pre">{task.result_excerpt}</pre>
                </div>
              ) : null}

              {/* Task Evidence loaded from GET /tasks/{id} */}
              {isLoadingDetail && !detail ? (
                <div className="cy-skeleton-stack">
                  <div className="cy-skeleton" style={{ height: 26, borderRadius: 6 }} />
                  <div className="cy-skeleton" style={{ height: 26, borderRadius: 6 }} />
                </div>
              ) : null}

              {detailErr ? (
                <div className="cy-alert" role="alert">
                  <span className="cy-alert-inline">
                    <IconAlert size={13} />
                    <span>{detailErr}</span>
                  </span>
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    onClick={() => void loadTaskDetail(task.id)}
                  >
                    {t("app.retry")}
                  </button>
                </div>
              ) : null}

              {detail?.evidence ? (
                <div className="cy-v1-evidence-stack">
                  {/* Missing Checks & Missing Artifacts */}
                  {detail.evidence.missing_checks.length > 0 ? (
                    <div className="cy-task-field">
                      <div className="cy-field-label">{t("v1.taskMissingChecks")}</div>
                      <div className="cy-v1-env-list">
                        {detail.evidence.missing_checks.map((chk, idx) => (
                          <span key={`${chk}-${idx}`} className="cy-tag cy-mono" data-tone="warn">
                            <IconAlert size={10} />
                            <span>{chk}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {detail.evidence.missing_artifacts.length > 0 ? (
                    <div className="cy-task-field">
                      <div className="cy-field-label">{t("v1.taskMissingArtifacts")}</div>
                      <div className="cy-v1-env-list">
                        {detail.evidence.missing_artifacts.map((art, idx) => (
                          <span key={`${art}-${idx}`} className="cy-tag cy-mono" data-tone="warn">
                            <IconFile size={10} />
                            <span>{art}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {/* Command Evidence */}
                  {detail.evidence.command_results.length > 0 ? (
                    <div className="cy-task-field">
                      <div className="cy-field-label">{t("v1.taskEvidenceCommands")}</div>
                      <div className="cy-v1-evidence-list">
                        {detail.evidence.command_results.map((cmd, idx) => {
                          const ok = cmd.exit_code === 0 && !cmd.outcome_unknown && !cmd.error;
                          const cmdTone: StatusTone = ok
                            ? "done"
                            : cmd.outcome_unknown
                              ? "warn"
                              : "error";
                          return (
                            <div
                              key={`${cmd.call_id}-${idx}`}
                              className="cy-v1-evidence-cmd-item"
                            >
                              <div className="cy-v1-evidence-cmd-head">
                                <span className="cy-mono cy-v1-evidence-cmd-text">
                                  <IconTerminal size={11} />
                                  {cmd.check_id ? (
                                    <span className="cy-tag cy-mono" data-tone={cmdTone}>
                                      {cmd.check_id}
                                    </span>
                                  ) : null}
                                  <span>{cmd.command}</span>
                                </span>
                                <span className="cy-tag cy-tabular" data-tone={cmdTone}>
                                  {cmd.exit_code !== null && cmd.exit_code !== undefined
                                    ? t("codex.exitCode", { code: cmd.exit_code })
                                    : t("status.unknown")}
                                </span>
                              </div>
                              {cmd.error ? (
                                <p className="cy-v1-evidence-err">{cmd.error}</p>
                              ) : null}
                              {cmd.stdout ? (
                                <pre className="cy-v1-evidence-out">{cmd.stdout}</pre>
                              ) : null}
                              {cmd.stderr ? (
                                <pre className="cy-v1-evidence-out is-stderr">
                                  {cmd.stderr}
                                </pre>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  {/* Published Artifacts */}
                  {detail.evidence.artifacts.length > 0 ? (
                    <div className="cy-task-field">
                      <div className="cy-field-label">{t("v1.taskEvidenceArtifacts")}</div>
                      <div className="cy-monitor-output-list">
                        {detail.evidence.artifacts.map((art) => {
                          const shaKey = `sha256:${art.id}`;
                          const isCopied = copiedKey === shaKey;
                          return (
                            <div key={art.id} className="cy-monitor-output-item">
                              <div className="cy-monitor-output-head">
                                <span className="cy-monitor-output-path cy-mono">
                                  {art.path}
                                </span>
                              </div>
                              <div className="cy-monitor-output-hash-row">
                                <code className="cy-monitor-output-sha cy-mono">
                                  SHA-256 {art.sha256}
                                </code>
                                <button
                                  type="button"
                                  className="cy-icon-btn cy-monitor-copy-btn"
                                  title={isCopied ? t("app.copied") : t("app.copy")}
                                  aria-label={isCopied ? t("app.copied") : t("app.copy")}
                                  onClick={() => void handleCopyText(art.sha256, shaKey)}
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
                  ) : null}

                  {/* Review Finding Ledger & Verified Commit */}
                  {((detail.evidence.findings && detail.evidence.findings.length > 0) ||
                    detail.evidence.verified_commit) ? (
                    <div className="cy-task-field">
                      <div className="cy-field-label">
                        {isZh ? "审查发现台账 (Finding Ledger)" : "Review Finding Ledger"}
                        {detail.evidence.verified_commit ? (
                          <code className="cy-tag cy-mono" style={{ marginLeft: 8 }}>
                            HEAD {detail.evidence.verified_commit.slice(0, 10)}
                          </code>
                        ) : null}
                      </div>
                      {detail.evidence.findings && detail.evidence.findings.length > 0 ? (
                        <div className="cy-v1-evidence-list">
                          {detail.evidence.findings.map((finding) => (
                            <div key={finding.id} className="cy-v1-prereq-row">
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <span
                                  className="cy-tag cy-mono"
                                  data-tone={
                                    finding.severity === "blocking"
                                      ? finding.status === "open"
                                        ? "error"
                                        : "done"
                                      : "idle"
                                  }
                                  style={{ marginRight: 6 }}
                                >
                                  {finding.finding_code} · {finding.severity}
                                </span>
                                <span>{finding.summary}</span>
                                {finding.location ? (
                                  <span className="cy-mono" style={{ marginLeft: 6, opacity: 0.75 }}>
                                    ({finding.location})
                                  </span>
                                ) : null}
                                {finding.resolution_note ? (
                                  <div style={{ fontSize: 11.5, opacity: 0.85, marginTop: 2 }}>
                                    {isZh ? "处理：" : "Resolution: "}
                                    {finding.resolution_note}
                                  </div>
                                ) : null}
                              </div>
                              <span
                                className="cy-tag"
                                data-tone={finding.status === "open" ? "warn" : "done"}
                              >
                                {finding.status}
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Prerequisites */}
                  {detail.evidence.prerequisites.length > 0 ? (
                    <div className="cy-task-field">
                      <div className="cy-field-label">{t("v1.taskEvidencePrereqs")}</div>
                      <div className="cy-v1-evidence-list">
                        {detail.evidence.prerequisites.map((pre) => (
                          <div key={pre.id} className="cy-v1-prereq-row">
                            <span className="cy-truncate">{pre.title || pre.id}</span>
                            <div className="cy-v1-env-list">
                              <span
                                className="cy-tag"
                                data-tone={taskStateTone(pre.state)}
                              >
                                {taskStateLabel(pre.state)}
                              </span>
                              {pre.run_state ? (
                                <span
                                  className="cy-tag"
                                  data-tone={runStateTone(pre.run_state)}
                                >
                                  {runStateLabel(pre.run_state)}
                                </span>
                              ) : null}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Quick Follow-Up Bar */}
              {canFollowUp ? (
                <div className="cy-v1-task-action-box">
                  <div className="cy-field-label">{t("v1.taskFollowUp")}</div>
                  <div className="cy-v1-task-action-row">
                    <input
                      type="text"
                      className="cy-input"
                      value={followUpTextMap[task.id] || ""}
                      onChange={(e) =>
                        setFollowUpTextMap((prev) => ({
                          ...prev,
                          [task.id]: e.target.value,
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void handleFollowUpTask(task);
                        }
                      }}
                      placeholder={t("v1.taskFollowUpPlaceholder")}
                      aria-label={t("v1.taskFollowUp")}
                    />
                    <button
                      type="button"
                      className="cy-btn cy-btn-primary cy-btn-sm"
                      disabled={
                        Boolean(followUpSending[task.id]) ||
                        !(followUpTextMap[task.id] || "").trim()
                      }
                      onClick={() => void handleFollowUpTask(task)}
                    >
                      {followUpSending[task.id] ? (
                        <IconRefresh size={12} className="cy-spin" />
                      ) : (
                        <IconSend size={12} />
                      )}
                      <span>{t("v1.taskFollowUpSend")}</span>
                    </button>
                  </div>
                </div>
              ) : null}

              {/* Review & Complete Action (state === "review" && active_run_id) */}
              {canReview ? (
                <div className="cy-v1-task-action-box is-review">
                  <div className="cy-field-label">
                    <IconShield size={12} />
                    <span>{t("v1.taskReviewTitle")}</span>
                  </div>
                  <div className="cy-v1-task-action-row">
                    <input
                      type="text"
                      className="cy-input"
                      value={reviewNoteMap[task.id] || ""}
                      onChange={(e) =>
                        setReviewNoteMap((prev) => ({
                          ...prev,
                          [task.id]: e.target.value,
                        }))
                      }
                      placeholder={t("v1.taskReviewNotePlaceholder")}
                      aria-label={t("v1.taskReviewTitle")}
                    />
                    <button
                      type="button"
                      className="cy-btn cy-btn-mint cy-btn-sm"
                      disabled={Boolean(reviewSending[task.id])}
                      onClick={() => void handleReviewTaskComplete(task)}
                    >
                      {reviewSending[task.id] ? (
                        <IconRefresh size={12} className="cy-spin" />
                      ) : (
                        <IconCheck size={12} />
                      )}
                      <span>{t("v1.taskReviewComplete")}</span>
                    </button>
                  </div>
                </div>
              ) : null}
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
            <div className="cy-monitor-header-actions">
              <button
                type="button"
                className="cy-btn cy-btn-sm cy-btn-icon"
                disabled={refreshing}
                title={t("agentsPage.refresh")}
                aria-label={t("agentsPage.refresh")}
                onClick={() => void handleRefreshAll()}
              >
                <IconRefresh
                  size={13}
                  className={refreshing ? "cy-spin" : undefined}
                />
              </button>
            </div>
          </div>
        </div>

        <div className="cy-mp-status-strip" role="status">
          <span className="cy-monitor-health-pill" data-tone={healthTone}>
            <span className="cy-status-dot" data-tone={healthTone} />
            <span>{healthText}</span>
          </span>

          {lastUpdatedMs !== null ? (
            <span className="cy-mp-meta-chip cy-tabular">
              <IconClock size={11} />
              <span>{formatV1Time(lastUpdatedMs, locale)}</span>
            </span>
          ) : null}
        </div>
      </header>

      {/* Main Scrollable Monitor Dashboard */}
      <div className="cy-mp-body">
        <div className="cy-mp-inner">
          {fetchError ? (
            <div className="cy-alert" role="alert">
              <span className="cy-agent-error-inner">
                <IconAlert size={14} />
                <span>{fetchError}</span>
              </span>
            </div>
          ) : null}

          {/* KPI Summary Cards */}
          <section className="cy-mp-kpi-grid" aria-label={t("monitor.title")}>
            <button
              type="button"
              className={cn("cy-mp-kpi-card", activeRunsCount > 0 && "is-live")}
              onClick={() => setTab("agents")}
            >
              <div className="cy-mp-kpi-head">
                <span>{t("v1.agentsActiveGroup")}</span>
                <IconActivity size={14} />
              </div>
              <div className="cy-mp-kpi-num-row">
                <span className="cy-mp-kpi-num cy-tabular">{activeRunsCount}</span>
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
                <span className="cy-mp-kpi-num cy-tabular">{runs.length}</span>
                {finishedRunsCount > 0 ? (
                  <span className="cy-mp-kpi-sub cy-tabular">
                    {`${finishedRunsCount} ${t("inspector.agentsEnded")}`}
                  </span>
                ) : null}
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
                <span className="cy-mp-kpi-num cy-tabular">{openTasksCount}</span>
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
                <span className="cy-mp-kpi-num cy-tabular">{models.length}</span>
                {models.length > 0 ? (
                  <span className="cy-mp-kpi-sub cy-tabular">
                    {t("titlebar.modelsVerified", { count: models.length, verified: countModelProbes(models).verified })}
                  </span>
                ) : null}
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
                className={cn("cy-monitor-tab", tab === "agents" && "is-active")}
                onClick={() => setTab("agents")}
              >
                <IconBot size={13} />
                <span>{t("monitor.tabAgents")}</span>
                <span className="cy-monitor-tab-count cy-tabular">{runs.length}</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={tab === "tasks"}
                className={cn("cy-monitor-tab", tab === "tasks" && "is-active")}
                onClick={() => setTab("tasks")}
              >
                <IconLayers size={13} />
                <span>{t("monitor.tabTasks")}</span>
                <span className="cy-monitor-tab-count cy-tabular">{tasks.length}</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={tab === "wakeups"}
                className={cn("cy-monitor-tab", tab === "wakeups" && "is-active")}
                onClick={() => {
                  setTab("wakeups");
                  void fetchWakeups();
                }}
              >
                <IconClock size={13} />
                <span>{isZh ? "唤醒审计" : "Wakeup Audit"}</span>
                <span className="cy-monitor-tab-count cy-tabular">
                  {wakeupAudit?.items.length ?? 0}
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
              {query ? (
                <button
                  type="button"
                  className="cy-monitor-search-clear"
                  aria-label={t("app.close")}
                  onClick={() => setQuery("")}
                >
                  <IconX size={12} />
                </button>
              ) : null}
            </div>
          </div>

          {/* Active Tab View: Agents / Runs */}
          {tab === "agents" ? (
            filteredRuns.length > 0 ? (
              <div className="cy-mp-table-wrap">{filteredRuns.map(renderRunRow)}</div>
            ) : (
              <div className="cy-monitor-empty">
                <div className="cy-inspector-empty-icon">
                  <IconBot size={20} />
                </div>
                <p className="cy-inspector-empty-text">
                  {normalizedQuery ? t("monitor.emptySearch") : t("monitor.emptyAgents")}
                </p>
              </div>
            )
          ) : null}

          {/* Active Tab View: Tasks */}
          {tab === "tasks" ? (
            filteredTasks.length > 0 ? (
              <div className="cy-monitor-grid">{filteredTasks.map(renderTaskCard)}</div>
            ) : (
              <div className="cy-monitor-empty">
                <div className="cy-inspector-empty-icon">
                  <IconLayers size={20} />
                </div>
                <p className="cy-inspector-empty-text">
                  {normalizedQuery ? t("monitor.emptySearch") : t("monitor.emptyTasks")}
                </p>
              </div>
            )
          ) : null}

          {/* Active Tab View: Wakeup Attribution & Hop TTL Audit */}
          {tab === "wakeups" ? (
            <div className="cy-wakeup-audit">
              {wakeupAudit && wakeupAudit.rollup.length > 0 ? (
                <section className="cy-wakeup-rollup-card">
                  <div className="cy-wakeup-rollup-head">
                    <h3>{isZh ? "唤醒归因汇总（规则 × 原因）" : "Wakeup Attribution Rollup"}</h3>
                    <span className="cy-tag cy-mono">
                      {isZh
                        ? `跳数熔断上限 H${wakeupAudit.max_hop_limit}`
                        : `Hop TTL Cap H${wakeupAudit.max_hop_limit}`}
                    </span>
                  </div>
                  <div className="cy-wakeup-table-scroll">
                    <table className="cy-wakeup-table">
                      <thead>
                        <tr>
                          <th>{isZh ? "触发规则" : "Trigger"}</th>
                          <th>{isZh ? "原因" : "Cause"}</th>
                          <th>{isZh ? "唤醒数" : "Runs"}</th>
                          <th>{isZh ? "静默免打扰" : "Silent"}</th>
                          <th>{isZh ? "失败" : "Failed"}</th>
                          <th>{isZh ? "最高跳数" : "Max Hop"}</th>
                          <th>{isZh ? "总步数" : "Steps"}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {wakeupAudit.rollup.map((row) => (
                          <tr key={`${row.trigger_rule}:${row.cause}`}>
                            <td className="cy-mono">{row.trigger_rule}</td>
                            <td className="cy-mono">{row.cause}</td>
                            <td className="cy-tabular">{row.runs}</td>
                            <td className="cy-tabular">{row.silent_runs}</td>
                            <td className="cy-tabular">{row.failed_runs}</td>
                            <td className="cy-mono">H{row.max_hop}</td>
                            <td className="cy-tabular">{row.total_steps}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              ) : null}

              {filteredWakeups.length > 0 ? (
                <div className="cy-mp-table-wrap">
                  {filteredWakeups.map((item) => {
                    const tone = runStateTone(item.state as V1RunState);
                    return (
                      <div key={item.run_id} className="cy-mp-thread-row" data-tone={tone}>
                        <div className="cy-mp-thread-identity">
                          <div className="cy-mp-thread-name-row">
                            <span className="cy-status-dot" data-tone={tone} />
                            <span className="cy-mp-thread-name">
                              {resolveChatTitle(item.chat_id)}
                            </span>
                            <span className="cy-tag cy-mono" data-tone="accent">
                              {item.trigger_rule}:{item.cause}
                            </span>
                            <span
                              className="cy-tag cy-mono"
                              data-tone={
                                item.hop_count >= (wakeupAudit?.max_hop_limit ?? 8) - 2
                                  ? "warn"
                                  : "idle"
                              }
                            >
                              H{item.hop_count}
                            </span>
                            {item.silent ? (
                              <span className="cy-tag" data-tone="mint">
                                {isZh ? "静默" : "Silent"}
                              </span>
                            ) : null}
                          </div>
                          <div className="cy-mp-cwd-row">
                            <span className="cy-tag cy-mono">{item.run_id.slice(0, 8)}</span>
                            <span className="cy-tag cy-tabular">
                              {t("activity.modelStepCount", { count: item.steps })}
                            </span>
                            <span className="cy-tag" data-tone="mint">
                              {resolveModelLabel(item.model_id)}
                            </span>
                            <span className="cy-tag cy-tabular">
                              {formatV1Time(item.created_at, locale)}
                            </span>
                          </div>
                          {item.error ? (
                            <p className="cy-work-error" style={{ marginTop: 4 }}>
                              {item.error}
                            </p>
                          ) : null}
                        </div>
                        <div className="cy-mp-thread-telemetry">
                          <div className="cy-mp-telemetry-pills">
                            <span className="cy-pill" data-tone={tone}>
                              {runStateLabel(item.state as V1RunState)}
                            </span>
                            {canNavigateChat ? (
                              <button
                                type="button"
                                className="cy-btn cy-btn-sm"
                                onClick={() => openChatTarget(item.chat_id)}
                              >
                                <IconExternalLink size={12} />
                                <span>{isZh ? "打开会话" : "Open"}</span>
                              </button>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="cy-monitor-empty">
                  <div className="cy-inspector-empty-icon">
                    <IconClock size={20} />
                  </div>
                  <p className="cy-inspector-empty-text">
                    {wakeupLoading
                      ? isZh
                        ? "正在加载唤醒审计…"
                        : "Loading wakeup audit…"
                      : isZh
                        ? "暂无唤醒审计记录"
                        : "No wakeup audit records yet"}
                  </p>
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
