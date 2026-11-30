import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentTask,
  CoordinatorAgent,
  NativeModel,
  StatusTone,
  SvgDocumentRef,
  V1TaskDetail,
} from "../types/protocol";
import { useI18n } from "../i18n";
import {
  ACTIVE_AGENT_STATUSES,
  basename,
  buildTaskPlans,
  cn,
  formatBytes,
  isSvgPath,
  resolveModelDisplayName,
  statusTone,
} from "../lib/format";
import type { TaskPlanNode } from "../lib/format";
import { hasDesktopBridge, makeRequestId } from "../lib/ipc";
import { isV1RunActive } from "../lib/v1Adapters";
import { taskKindI18nKey } from "../lib/orchestration";
import { v1Api } from "../lib/v1Client";
import { DelegationTree } from "./DelegationTree";
import { TaskReports } from "./TaskReports";
import {
  IconAlert,
  IconBot,
  IconCheck,
  IconChevronDown,
  IconExternalLink,
  IconFile,
  IconLayers,
  IconRefresh,
  IconSend,
  IconSvgFile,
  IconTerminal,
} from "./Icons";

export interface TaskArchitectureProps {
  sessionId: string | null;
  tasks: AgentTask[];
  agents: CoordinatorAgent[];
  models: NativeModel[];
  rootThreadId: string | null | undefined;
  wide: boolean;
  delegationEnabled?: boolean;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onOpenArtifact: (sessionId: string, path: string) => Promise<void>;
  onOpenChat?: (chatId: string, scrollToSeq?: number) => void;
  onOpenV1File?: (fileId: string, name?: string) => void;
  onFollowUpTask?: (taskId: string, text: string) => Promise<void>;
  onReviewTask?: (taskId: string, expectedRunId: string, note: string) => Promise<void>;
}

function resolveTaskTone(state: string | undefined | null): StatusTone {
  switch (state) {
    case "review":
    case "waiting_approval":
    case "needs_recovery":
      return "warn";
    case "open":
      return "active";
    case "succeeded":
    case "completed":
    case "ready":
      return "done";
    case "failed":
      return "error";
    case "cancelled":
      return "idle";
    default:
      return statusTone(state);
  }
}

function translateStatus(
  value: string | undefined | null,
  t: (key: string) => string
): string {
  if (!value) return t("status.unknown");
  if (value === "open") return t("v1.taskStateOpen");
  if (value === "review") return t("v1.taskStateReview");
  if (value === "succeeded") return t("status.completed");
  if (value === "waiting_approval") return t("status.waiting_user");
  if (value === "waiting_workers") return t("status.waiting_agents");
  if (value === "needs_recovery") return t("v1.recoveryTitle");
  const key = `status.${value}`;
  const label = t(key);
  return label === key ? value : label;
}

function isV1TaskLike(task: AgentTask): boolean {
  return Boolean(
    task.target_chat_id ||
      task.source_chat_id ||
      task.active_run_id !== undefined ||
      task.run_state !== undefined
  );
}

export function TaskArchitecture({
  sessionId,
  tasks,
  agents,
  models,
  rootThreadId,
  wide,
  delegationEnabled = false,
  onOpenSvg,
  onOpenArtifact,
  onOpenChat,
  onOpenV1File,
  onFollowUpTask,
  onReviewTask,
}: TaskArchitectureProps) {
  const { t, locale } = useI18n();
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [openingPaths, setOpeningPaths] = useState<Record<string, boolean>>({});
  const [detailsByTaskId, setDetailsByTaskId] = useState<Record<string, V1TaskDetail>>({});
  const [detailLoadingIds, setDetailLoadingIds] = useState<Record<string, boolean>>({});
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const [followUpDrafts, setFollowUpDrafts] = useState<Record<string, string>>({});
  const [followUpBusyIds, setFollowUpBusyIds] = useState<Record<string, boolean>>({});
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [reviewBusyIds, setReviewBusyIds] = useState<Record<string, boolean>>({});
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const detailRequestIds = useRef(new Map<string, number>());

  useEffect(() => {
    setFocusedId(null);
    setOpeningPaths({});
  }, [sessionId]);

  const plans = useMemo(
    () => delegationEnabled ? [] : buildTaskPlans(tasks, agents, rootThreadId),
    [tasks, agents, rootThreadId, delegationEnabled]
  );
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  const listSeparator = locale === "zh-CN" ? "、" : ", ";

  const fetchTaskDetail = useCallback(async (taskId: string) => {
    if (!hasDesktopBridge() || !window.subwake?.v1Request) return;
    const requestId = (detailRequestIds.current.get(taskId) ?? 0) + 1;
    detailRequestIds.current.set(taskId, requestId);
    const isCurrent = () => detailRequestIds.current.get(taskId) === requestId;
    setDetailLoadingIds((prev) => ({ ...prev, [taskId]: true }));
    setDetailErrors((prev) => {
      if (!prev[taskId]) return prev;
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
    try {
      const detail = await v1Api.getTaskDetail(taskId);
      if (isCurrent()) setDetailsByTaskId((prev) => ({ ...prev, [taskId]: detail }));
    } catch (err) {
      if (isCurrent()) setDetailErrors((prev) => ({
        ...prev,
        [taskId]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      if (isCurrent()) setDetailLoadingIds((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    }
  }, []);

  const focusedTask = focusedId ? tasksById.get(focusedId) : undefined;
  const focusedTaskId = focusedTask && isV1TaskLike(focusedTask) ? focusedTask.id : null;
  useEffect(() => {
    if (focusedTaskId) void fetchTaskDetail(focusedTaskId);
  }, [fetchTaskDetail, focusedTaskId, focusedTask?.active_run_id, focusedTask?.state, focusedTask?.updated_at]);

  const handleOpenDeliverable = async (path: string, fileId?: string) => {
    if (fileId) {
      if (isSvgPath(path)) {
        onOpenSvg({
          file_id: fileId,
          session_id: sessionId || undefined,
          name: basename(path),
          workspace_path: path,
        });
        return;
      }
      if (onOpenV1File) {
        onOpenV1File(fileId, basename(path));
        return;
      }
      try {
        await v1Api.openFile(fileId, false);
      } catch {
        // ignore open errors
      }
      return;
    }

    if (!sessionId) return;
    if (isSvgPath(path)) {
      onOpenSvg({ session_id: sessionId, path });
      return;
    }
    if (openingPaths[path]) return;
    setOpeningPaths((prev) => ({ ...prev, [path]: true }));
    try {
      await onOpenArtifact(sessionId, path);
    } catch {
      // Upstream handler reports error via toast/banner
    } finally {
      setOpeningPaths((prev) => {
        const next = { ...prev };
        delete next[path];
        return next;
      });
    }
  };

  const handleSendFollowUp = useCallback(
    async (task: AgentTask) => {
      const text = (followUpDrafts[task.id] || "").trim();
      if (!text || followUpBusyIds[task.id]) return;
      setFollowUpBusyIds((prev) => ({ ...prev, [task.id]: true }));
      setActionErrors((prev) => {
        const next = { ...prev };
        delete next[task.id];
        return next;
      });
      try {
        if (onFollowUpTask) {
          await onFollowUpTask(task.id, text);
        } else {
          await v1Api.followUpTask(task.id, {
            request_id: makeRequestId(),
            input: { text, files: [] },
          });
        }
        setFollowUpDrafts((prev) => ({ ...prev, [task.id]: "" }));
        void fetchTaskDetail(task.id);
      } catch (err) {
        setActionErrors((prev) => ({
          ...prev,
          [task.id]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        setFollowUpBusyIds((prev) => {
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
      }
    },
    [fetchTaskDetail, followUpBusyIds, followUpDrafts, onFollowUpTask]
  );

  const handleCompleteReview = useCallback(
    async (task: AgentTask, expectedRunId: string) => {
      if (!expectedRunId || reviewBusyIds[task.id]) return;
      const note = (reviewNotes[task.id] || "").trim();
      setReviewBusyIds((prev) => ({ ...prev, [task.id]: true }));
      setActionErrors((prev) => {
        const next = { ...prev };
        delete next[task.id];
        return next;
      });
      try {
        if (onReviewTask) {
          await onReviewTask(task.id, expectedRunId, note);
        } else {
          await v1Api.reviewTask(task.id, expectedRunId, note);
        }
        setReviewNotes((prev) => ({ ...prev, [task.id]: "" }));
        void fetchTaskDetail(task.id);
      } catch (err) {
        setActionErrors((prev) => ({
          ...prev,
          [task.id]: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        setReviewBusyIds((prev) => {
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
      }
    },
    [fetchTaskDetail, onReviewTask, reviewBusyIds, reviewNotes]
  );

  const renderTaskCard = (node: TaskPlanNode, planId: string) => {
    const { task, subagent, dependencyTitles } = node;
    const identity = `${planId}:${task.id}`;
    const isOpen = focusedId === task.id;
    const cachedDetail = detailsByTaskId[task.id];
    const detail = cachedDetail && cachedDetail.task.active_run_id === task.active_run_id &&
      cachedDetail.task.updated_at >= Math.round(task.updated_at * 1000) ? cachedDetail : undefined;
    const effectiveState = detail?.task.state ?? task.state;
    const effectiveRunState = task.run_state ?? detail?.task.run_state ?? null;
    const effectiveRunId = detail?.task.active_run_id ?? task.active_run_id ?? null;
    const effectiveTargetChat = detail?.task.target_chat_id ?? task.target_chat_id ?? null;
    const effectiveResultSeq = detail?.task.result_message_seq ?? task.result_message_seq ?? null;
    const blockedDeps = detail?.task.blocked_dependencies ?? task.blocked_dependencies ?? 0;

    const displayState = delegationEnabled && !blockedDeps &&
      (effectiveState === "open" || effectiveState === "running") &&
      isV1RunActive(effectiveRunState) ? effectiveRunState : effectiveState;
    const tone = resolveTaskTone(displayState);
    const stateLabel = delegationEnabled && displayState === "waiting_workers"
      ? t("delegation.waiting")
      : delegationEnabled && displayState === "waiting_approval"
        ? t("delegation.awaitingApproval")
        : translateStatus(displayState, t);
    const detailId = `cy-task-detail-${identity.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

    const summaryText = (task.result || task.instructions || "")
      .replace(/\s+/g, " ")
      .trim();

    const effectiveModelId =
      detail?.task.run_model_id || task.run_model_id || subagent?.model || "";
    const matchedModel = effectiveModelId
      ? models.find((m) => m.id === effectiveModelId || m.model === effectiveModelId)
      : undefined;
    const modelLabel = effectiveModelId
      ? resolveModelDisplayName(models, effectiveModelId) || effectiveModelId
      : "";
    const effortValue =
      detail?.task.run_effort ||
      task.run_effort ||
      subagent?.reasoningEffort ||
      subagent?.effort ||
      matchedModel?.defaultReasoningEffort ||
      "";
    const subagentModelSummary = [modelLabel, effortValue]
      .filter(Boolean)
      .join(" · ");
    const subagentTone = subagent ? resolveTaskTone(subagent.status) : "idle";
    const requiredCaps = task.required_capabilities || [];
    const evidence = detail?.evidence;
    const acceptedWorkers = evidence?.accepted_worker_tasks ?? [];
    const detailLoading = Boolean(detailLoadingIds[task.id]);
    const detailError = detailErrors[task.id];
    const actionError = actionErrors[task.id];
    const isV1 = isV1TaskLike(task);
    const canReview = effectiveState === "review" && Boolean(effectiveRunId);
    const canQuickOpenChat = Boolean(
      onOpenChat && effectiveTargetChat && effectiveTargetChat !== rootThreadId
    );

    return (
      <article
        key={task.id}
        className="cy-task-card"
        data-tone={tone}
        data-open={isOpen ? "true" : "false"}
        data-subwake-task={task.id}
      >
        <div className="cy-task-trigger-row">
          <button
            type="button"
            className="cy-task-trigger"
            aria-expanded={isOpen}
            aria-controls={detailId}
            onClick={() => setFocusedId(isOpen ? null : task.id)}
          >
            <span className="cy-task-head">
              <span className="cy-status-dot" data-tone={tone} />
              <span className="cy-task-title">
                {task.title || t("inspector.unnamedTask")}
              </span>
              <span className="cy-pill" data-tone={tone}>
                {stateLabel}
              </span>
              <IconChevronDown size={14} className="cy-task-chevron" />
            </span>

            {summaryText && (
              <span className="cy-task-summary">{summaryText}</span>
            )}

            <span className="cy-task-meta-row">
              <span
                className="cy-task-agent-badge"
                data-subagent={subagent || subagentModelSummary ? "true" : "false"}
              >
                <IconBot size={11} />
                <span>
                  {delegationEnabled && task.target_kind
                    ? [t(task.target_kind === "agent" ? "delegation.worker" : "delegation.manager"),
                        subagentModelSummary].filter(Boolean).join(" · ")
                    : subagentModelSummary
                      ? t("inspector.subagentBadge", { model: subagentModelSummary })
                      : t("inspector.subagentNoModel")}
                </span>
              </span>

              {!delegationEnabled && effectiveRunState && (
                <span
                  className="cy-pill"
                  data-tone={resolveTaskTone(effectiveRunState)}
                >
                  {translateStatus(effectiveRunState, t)}
                </span>
              )}

              {task.task_kind && taskKindI18nKey(task.task_kind) && (
                <span className="cy-pill" data-tone="active">
                  {t(taskKindI18nKey(task.task_kind)!)}
                  {task.task_kind === "code_review" && task.review_round
                    ? ` · R${task.review_round}`
                    : ""}
                </span>
              )}

              {task.read_only && (
                <span className="cy-pill" data-tone="idle">
                  {t("orchestration.readOnlyBadge")}
                </span>
              )}

              {blockedDeps > 0 && (
                <span className="cy-pill cy-task-blocked-pill" data-tone="warn">
                  <IconAlert size={10} />
                  <span>{t("v1.taskBlockedDeps", { count: blockedDeps })}</span>
                </span>
              )}

              {dependencyTitles.length > 0 && (
                <span className="cy-task-depends-pill">
                  {t("inspector.dependsOn", {
                    names: dependencyTitles.join(listSeparator),
                  })}
                </span>
              )}
            </span>

            {requiredCaps.length > 0 && (
              <span className="cy-task-caps-row">
                {requiredCaps.map((cap) => (
                  <span key={cap} className="cy-task-cap-tag cy-mono">
                    {cap}
                  </span>
                ))}
              </span>
            )}
          </button>
          {canQuickOpenChat && onOpenChat && effectiveTargetChat ? (
            <button
              type="button"
              className="cy-task-quick-open"
              title={t("v1.taskOpenChat")}
              aria-label={t("v1.taskOpenChat")}
              onClick={() =>
                onOpenChat(effectiveTargetChat, effectiveResultSeq ?? undefined)
              }
            >
              <IconExternalLink size={13} />
            </button>
          ) : null}
        </div>

        <div
          id={detailId}
          className="cy-accordion-body"
          data-open={isOpen ? "true" : "false"}
          aria-hidden={!isOpen}
        >
          <div className="cy-accordion-inner">
            <div className="cy-task-detail">
              <div className="cy-task-field">
                <div className="cy-field-label">
                  {t("inspector.taskInstructions")}
                </div>
                <p className="cy-field-value">
                  {task.instructions?.trim() || t("inspector.notRecorded")}
                </p>
              </div>

              {task.criteria && task.criteria.length > 0 && (
                <div className="cy-task-field">
                  <div className="cy-field-label">
                    {t("inspector.taskCriteria")}
                  </div>
                  <p className="cy-field-value">
                    {task.criteria.join("\n")}
                  </p>
                </div>
              )}

              {task.checks && task.checks.length > 0 && (
                <div className="cy-task-field">
                  <div className="cy-field-label">
                    {t("inspector.taskChecks")}
                  </div>
                  <pre className="cy-task-pre cy-mono">
                    {task.checks.join("\n")}
                  </pre>
                </div>
              )}

              {task.result && task.result.trim() && (
                <div className="cy-task-field">
                  <div className="cy-field-label">
                    {t("inspector.taskResult")}
                  </div>
                  <p className="cy-field-value cy-task-result">{task.result}</p>
                </div>
              )}

              {isOpen && delegationEnabled && task.source_chat_id && (
                <TaskReports taskId={task.id} sourceChatId={task.source_chat_id} onOpenChat={onOpenChat} />
              )}

              {subagent && (
                <div className="cy-task-subagent-line">
                  <span
                    className="cy-status-dot"
                    data-tone={subagentTone}
                  />
                  <span className="cy-task-subagent-name">
                    {subagent.name ||
                      subagent.agentPath ||
                      t("inspector.defaultAgentName")}
                  </span>
                  <span className="cy-task-subagent-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="cy-task-subagent-status">
                    {translateStatus(subagent.status, t)}
                  </span>
                  {subagent.activity && (
                    <span className="cy-task-subagent-activity">
                      — {translateStatus(subagent.activity, t)}
                    </span>
                  )}
                </div>
              )}

              {/* Legacy task.outputs deliverables */}
              {task.outputs && task.outputs.length > 0 && (
                <div className="cy-task-field">
                  <div className="cy-field-label">
                    {t("inspector.taskDeliverables")}
                  </div>
                  <div className="cy-deliverable-list">
                    {task.outputs.map((output) => {
                      const svg = isSvgPath(output.path);
                      const busy = Boolean(openingPaths[output.path]);
                      const sizeText = formatBytes(output.bytes);
                      const actionHint = svg
                        ? t("chat.attachmentOpenSvg")
                        : t("chat.attachmentOpenFile");
                      return (
                        <button
                          key={output.path}
                          type="button"
                          className={cn(
                            "cy-deliverable-chip",
                            svg && "is-svg",
                            busy && "is-busy"
                          )}
                          disabled={(!sessionId && !output.file_id) || busy}
                          tabIndex={isOpen ? 0 : -1}
                          title={`${actionHint} · ${output.path}`}
                          onClick={() =>
                            void handleOpenDeliverable(output.path, output.file_id)
                          }
                        >
                          {svg ? (
                            <IconSvgFile size={13} />
                          ) : (
                            <IconFile size={13} />
                          )}
                          <span className="cy-deliverable-name">
                            {basename(output.path)}
                          </span>
                          {sizeText && (
                            <span className="cy-deliverable-size cy-tabular">
                              {sizeText}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Rust v1 Task Evidence Panel */}
              {isV1 && detailLoading && !detail && (
                <div className="cy-task-evidence-loading">
                  <IconRefresh size={12} className="cy-spin" />
                  <span>{t("v1.taskReviewTitle")}</span>
                </div>
              )}

              {detailError && (
                <div className="cy-alert" role="alert">
                  <span className="cy-alert-inline">
                    <IconAlert size={13} />
                    <span>{detailError}</span>
                  </span>
                </div>
              )}

              {evidence && (
                <div className="cy-task-evidence">
                  {acceptedWorkers.length > 0 && (
                    <div className="cy-task-field">
                      <div className="cy-field-label">
                        {t("delegation.acceptedWorkers", { count: acceptedWorkers.length })}
                      </div>
                      {onOpenChat && acceptedWorkers.map((id) => {
                        const worker = tasksById.get(id);
                        return worker?.target_chat_id ? (
                          <button key={id} type="button" className="cy-btn cy-btn-ghost cy-btn-sm"
                            tabIndex={isOpen ? 0 : -1}
                            onClick={() => onOpenChat(worker.target_chat_id!, worker.result_message_seq ?? undefined)}>
                            <IconExternalLink size={12} /><span>{worker.title}</span>
                          </button>
                        ) : null;
                      })}
                    </div>
                  )}
                  {evidence.command_results.length > 0 && (
                    <div className="cy-task-field">
                      <div className="cy-field-label">
                        {t("v1.taskEvidenceCommands")}
                      </div>
                      <div className="cy-evidence-cmd-list">
                        {evidence.command_results.map((cmd) => {
                          const passed = cmd.exit_code === 0 && !cmd.error;
                          const hasOutput = Boolean(
                            cmd.stdout?.trim() || cmd.stderr?.trim() || cmd.error?.trim()
                          );
                          return (
                            <div
                              key={cmd.call_id}
                              className={cn(
                                "cy-evidence-cmd",
                                passed ? "is-ok" : "is-fail"
                              )}
                            >
                              <div className="cy-evidence-cmd-head">
                                <IconTerminal size={12} />
                                {cmd.check_id ? (
                                  <span className="cy-pill cy-mono" data-tone={passed ? "done" : "warn"}>
                                    {cmd.check_id}
                                  </span>
                                ) : null}
                                <span
                                  className="cy-evidence-cmd-text cy-mono"
                                  title={cmd.command}
                                >
                                  {cmd.command}
                                </span>
                                <span
                                  className="cy-pill cy-tabular"
                                  data-tone={
                                    passed
                                      ? "done"
                                      : cmd.outcome_unknown
                                        ? "warn"
                                        : "error"
                                  }
                                >
                                  {cmd.exit_code !== null && cmd.exit_code !== undefined
                                    ? t("codex.exitCode", { code: cmd.exit_code })
                                    : t("status.unknown")}
                                </span>
                              </div>
                              {hasOutput && (
                                <details className="cy-evidence-cmd-details">
                                  <summary>{t("app.expand")}</summary>
                                  <pre className="cy-evidence-cmd-output cy-mono">
                                    {[
                                      cmd.error ? `[error] ${cmd.error}` : "",
                                      cmd.stdout || "",
                                      cmd.stderr ? `[stderr]\n${cmd.stderr}` : "",
                                    ]
                                      .filter(Boolean)
                                      .join("\n")}
                                  </pre>
                                </details>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {evidence.artifacts.length > 0 && (
                    <div className="cy-task-field">
                      <div className="cy-field-label">
                        {t("v1.taskEvidenceArtifacts")}
                      </div>
                      <div className="cy-deliverable-list">
                        {evidence.artifacts.map((art) => {
                          const svg = isSvgPath(art.path);
                          return (
                            <button
                              key={art.id}
                              type="button"
                              className={cn("cy-deliverable-chip", svg && "is-svg")}
                              tabIndex={isOpen ? 0 : -1}
                              title={`${art.path} (${art.sha256.slice(0, 10)})`}
                              onClick={() =>
                                void handleOpenDeliverable(art.path, art.id)
                              }
                            >
                              {svg ? (
                                <IconSvgFile size={13} />
                              ) : (
                                <IconFile size={13} />
                              )}
                              <span className="cy-deliverable-name">
                                {basename(art.path)}
                              </span>
                              <span className="cy-deliverable-size cy-mono">
                                {art.sha256.slice(0, 7)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {evidence.prerequisites.length > 0 && (
                    <div className="cy-task-field">
                      <div className="cy-field-label">
                        {t("v1.taskEvidencePrereqs")}
                      </div>
                      <div className="cy-evidence-prereqs">
                        {evidence.prerequisites.map((pre) => (
                          <span key={pre.id} className="cy-evidence-prereq-pill">
                            <span
                              className="cy-status-dot"
                              data-tone={resolveTaskTone(pre.state)}
                            />
                            <span>{pre.title}</span>
                            <span className="cy-evidence-prereq-state">
                              {translateStatus(pre.state, t)}
                            </span>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {evidence.missing_checks.length > 0 && (
                    <div className="cy-task-field">
                      <div className="cy-field-label cy-field-label-warn">
                        {t("v1.taskMissingChecks")}
                      </div>
                      <pre className="cy-task-pre cy-task-pre-warn cy-mono">
                        {evidence.missing_checks.join("\n")}
                      </pre>
                    </div>
                  )}

                  {evidence.missing_artifacts.length > 0 && (
                    <div className="cy-task-field">
                      <div className="cy-field-label cy-field-label-warn">
                        {t("v1.taskMissingArtifacts")}
                      </div>
                      <pre className="cy-task-pre cy-task-pre-warn cy-mono">
                        {evidence.missing_artifacts.join("\n")}
                      </pre>
                    </div>
                  )}
                </div>
              )}

              {/* V1 Task Action Bar: Open Chat, Follow-Up, Review */}
              {isV1 && (
                <div className="cy-task-v1-actions">
                  {actionError && (
                    <div className="cy-alert" role="alert">
                      <span className="cy-alert-inline">
                        <IconAlert size={13} />
                        <span>{actionError}</span>
                      </span>
                    </div>
                  )}

                  {onOpenChat && effectiveTargetChat && (
                    <div className="cy-task-action-row">
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        tabIndex={isOpen ? 0 : -1}
                        onClick={() =>
                          onOpenChat(
                            effectiveTargetChat,
                            effectiveResultSeq ?? undefined
                          )
                        }
                      >
                        <IconExternalLink size={12} />
                        <span>{t("v1.taskOpenChat")}</span>
                      </button>
                      <button
                        type="button"
                        className="cy-icon-btn"
                        tabIndex={isOpen ? 0 : -1}
                        disabled={detailLoading}
                        title={t("app.retry")}
                        aria-label={t("app.retry")}
                        onClick={() => void fetchTaskDetail(task.id)}
                      >
                        <IconRefresh
                          size={12}
                          className={cn(detailLoading && "cy-spin")}
                        />
                      </button>
                    </div>
                  )}

                  {/* Inline Follow-Up */}
                  <form
                    className="cy-task-inline-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleSendFollowUp(task);
                    }}
                  >
                    <input
                      type="text"
                      className="cy-input cy-task-inline-input"
                      tabIndex={isOpen ? 0 : -1}
                      value={followUpDrafts[task.id] || ""}
                      disabled={Boolean(followUpBusyIds[task.id])}
                      placeholder={t("v1.taskFollowUpPlaceholder")}
                      aria-label={t("v1.taskFollowUp")}
                      onChange={(e) =>
                        setFollowUpDrafts((prev) => ({
                          ...prev,
                          [task.id]: e.target.value,
                        }))
                      }
                    />
                    <button
                      type="submit"
                      className="cy-btn cy-btn-sm"
                      tabIndex={isOpen ? 0 : -1}
                      disabled={
                        Boolean(followUpBusyIds[task.id]) ||
                        !(followUpDrafts[task.id] || "").trim()
                      }
                    >
                      <IconSend size={12} />
                      <span>{t("v1.taskFollowUpSend")}</span>
                    </button>
                  </form>

                  {/* Review Acceptance Bar (only when task is in review state) */}
                  {canReview && effectiveRunId && (
                    <form
                      className="cy-task-inline-form cy-task-review-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleCompleteReview(task, effectiveRunId);
                      }}
                    >
                      <input
                        type="text"
                        className="cy-input cy-task-inline-input"
                        tabIndex={isOpen ? 0 : -1}
                        value={reviewNotes[task.id] || ""}
                        disabled={Boolean(reviewBusyIds[task.id])}
                        placeholder={t("v1.taskReviewNotePlaceholder")}
                        aria-label={t("v1.taskReviewTitle")}
                        onChange={(e) =>
                          setReviewNotes((prev) => ({
                            ...prev,
                            [task.id]: e.target.value,
                          }))
                        }
                      />
                      <button
                        type="submit"
                        className="cy-btn cy-btn-primary cy-btn-sm"
                        tabIndex={isOpen ? 0 : -1}
                        disabled={Boolean(reviewBusyIds[task.id])}
                      >
                        <IconCheck size={12} />
                        <span>{t("v1.taskReviewComplete")}</span>
                      </button>
                    </form>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </article>
    );
  };

  if (tasks.length === 0) {
    return (
      <div className="cy-inspector-empty">
        <div className="cy-inspector-empty-icon">
          <IconLayers size={20} />
        </div>
        <p className="cy-inspector-empty-text">{t("inspector.emptyTasks")}</p>
      </div>
    );
  }

  if (delegationEnabled) {
    return <DelegationTree tasks={tasks} agents={agents} rootChatId={rootThreadId}
      renderTask={(node) => renderTaskCard(node, "delegation")} />;
  }

  return (
    <div
      key={sessionId || "no-session"}
      className="cy-architecture"
      data-wide={wide ? "true" : "false"}
    >
      {plans.map((plan, planIndex) => {
        const progressPct =
          plan.total > 0 ? Math.round((plan.done / plan.total) * 100) : 0;
        const planComplete = plan.total > 0 && plan.done === plan.total;
        const planTitle =
          plans.length > 1
            ? t("inspector.planNumbered", { index: planIndex + 1 })
            : t("inspector.planHeader");

        return (
          <section
            key={plan.id}
            className="cy-plan"
            data-subwake-plan={plan.id}
          >
            <div className="cy-plan-header">
              <div className="cy-plan-title-row">
                <h3 className="cy-plan-title">{planTitle}</h3>
                <span
                  className={cn(
                    "cy-plan-counter cy-tabular",
                    planComplete && "is-complete"
                  )}
                >
                  {plan.done} / {plan.total}
                </span>
              </div>
              <div
                className="cy-plan-progress-track"
                role="progressbar"
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={planTitle}
              >
                <div
                  className={cn(
                    "cy-plan-progress-fill",
                    planComplete && "is-complete"
                  )}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>

            <div className="cy-dag-steps">
              {plan.steps.map((stepGroup, idx) => {
                const isLast = idx === plan.steps.length - 1;
                const allDone =
                  stepGroup.nodes.length > 0 &&
                  stepGroup.nodes.every((n) => n.task.state === "completed");
                const anyError = stepGroup.nodes.some(
                  (n) => n.task.state === "failed"
                );
                const anyActive = stepGroup.nodes.some(
                  (n) =>
                    ACTIVE_AGENT_STATUSES.has(n.task.state) ||
                    n.task.state === "open" ||
                    isV1RunActive(n.task.run_state)
                );
                const stepTone = anyError
                  ? "error"
                  : anyActive
                    ? "active"
                    : allDone
                      ? "done"
                      : "idle";
                const stepNumber = stepGroup.step + 1;
                const isParallel = stepGroup.nodes.length > 1;

                return (
                  <div
                    key={stepGroup.step}
                    className="cy-dag-step"
                    data-subwake-step={stepGroup.step}
                    data-tone={stepTone}
                    data-last={isLast ? "true" : "false"}
                  >
                    <div className="cy-dag-rail" aria-hidden="true">
                      <span className="cy-dag-marker cy-tabular">
                        {stepNumber}
                      </span>
                      {!isLast && <span className="cy-dag-connector" />}
                    </div>

                    <div className="cy-dag-step-content">
                      <div className="cy-dag-step-header">
                        <span className="cy-dag-step-label">
                          {t("inspector.stepLabel", { step: stepNumber })}
                        </span>
                        {isParallel && (
                          <span className="cy-dag-parallel-badge cy-tabular">
                            {t("inspector.parallelBadge", {
                              count: stepGroup.nodes.length,
                            })}
                          </span>
                        )}
                      </div>

                      <div
                        className="cy-dag-step-cards"
                        data-parallel={isParallel ? "true" : "false"}
                      >
                        {stepGroup.nodes.map((node) =>
                          renderTaskCard(node, plan.id)
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
