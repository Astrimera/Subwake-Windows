import React, { useEffect, useMemo, useState } from "react";
import type {
  AgentTask,
  CoordinatorAgent,
  NativeModel,
  SvgDocumentRef,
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
import {
  IconBot,
  IconChevronDown,
  IconFile,
  IconLayers,
  IconSvgFile,
} from "./Icons";

export interface TaskArchitectureProps {
  sessionId: string | null;
  tasks: AgentTask[];
  agents: CoordinatorAgent[];
  models: NativeModel[];
  rootThreadId: string | null | undefined;
  wide: boolean;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onOpenArtifact: (sessionId: string, path: string) => Promise<void>;
}

function translateStatus(
  value: string | undefined | null,
  t: (key: string) => string
): string {
  if (!value) return t("status.unknown");
  const key = `status.${value}`;
  const label = t(key);
  return label === key ? value : label;
}

export function TaskArchitecture({
  sessionId,
  tasks,
  agents,
  models,
  rootThreadId,
  wide,
  onOpenSvg,
  onOpenArtifact,
}: TaskArchitectureProps) {
  const { t, locale } = useI18n();
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [openingPaths, setOpeningPaths] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setFocusedId(null);
    setOpeningPaths({});
  }, [sessionId]);

  const plans = useMemo(
    () => buildTaskPlans(tasks, agents, rootThreadId),
    [tasks, agents, rootThreadId]
  );

  const listSeparator = locale === "zh-CN" ? "、" : ", ";

  const handleOpenDeliverable = async (path: string) => {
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

  const renderTaskCard = (node: TaskPlanNode, planId: string) => {
    const { task, subagent, dependencyTitles } = node;
    const identity = `${planId}:${task.id}`;
    const isOpen = focusedId === identity;
    const tone = statusTone(task.state);
    const stateLabel = translateStatus(task.state, t);
    const detailId = `cy-task-detail-${identity.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

    const summaryText = (task.result || task.instructions || "")
      .replace(/\s+/g, " ")
      .trim();

    const matchedModel = subagent?.model
      ? models.find((m) => m.id === subagent.model || m.model === subagent.model)
      : undefined;
    const modelLabel = subagent
      ? resolveModelDisplayName(models, subagent.model) || t("inspector.notRecorded")
      : "";
    const effortValue = subagent
      ? subagent.reasoningEffort ||
        subagent.effort ||
        matchedModel?.defaultReasoningEffort ||
        ""
      : "";
    const subagentModelSummary = [modelLabel, effortValue]
      .filter(Boolean)
      .join(" · ");
    const subagentTone = subagent ? statusTone(subagent.status) : "idle";

    return (
      <article
        key={task.id}
        className="cy-task-card"
        data-tone={tone}
        data-open={isOpen ? "true" : "false"}
        data-codey-task={task.id}
      >
        <button
          type="button"
          className="cy-task-trigger"
          aria-expanded={isOpen}
          aria-controls={detailId}
          onClick={() => setFocusedId(isOpen ? null : identity)}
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
              data-subagent={subagent ? "true" : "false"}
            >
              <IconBot size={11} />
              <span>
                {subagent
                  ? t("inspector.subagentBadge", { model: subagentModelSummary })
                  : t("inspector.subagentNoModel")}
              </span>
            </span>

            {dependencyTitles.length > 0 && (
              <span className="cy-task-depends-pill">
                {t("inspector.dependsOn", {
                  names: dependencyTitles.join(listSeparator),
                })}
              </span>
            )}
          </span>
        </button>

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
                      — {subagent.activity}
                    </span>
                  )}
                </div>
              )}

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
                          disabled={!sessionId || busy}
                          tabIndex={isOpen ? 0 : -1}
                          title={`${actionHint} · ${output.path}`}
                          onClick={() => void handleOpenDeliverable(output.path)}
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
            </div>
          </div>
        </div>
      </article>
    );
  };

  if (plans.length === 0) {
    return (
      <div className="cy-inspector-empty">
        <div className="cy-inspector-empty-icon">
          <IconLayers size={20} />
        </div>
        <p className="cy-inspector-empty-text">{t("inspector.emptyTasks")}</p>
      </div>
    );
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
            data-codey-plan={plan.id}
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
                const anyActive = stepGroup.nodes.some((n) =>
                  ACTIVE_AGENT_STATUSES.has(n.task.state)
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
                    data-codey-step={stepGroup.step}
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
