import React, { useMemo, useState } from "react";
import type { CoordinatorAgent, NativeModel, StatusTone } from "../types/protocol";
import { useI18n } from "../i18n";
import {
  ACTIVE_AGENT_STATUSES,
  cn,
  resolveModelDisplayName,
  statusTone,
} from "../lib/format";
import { isV1RunActive } from "../lib/v1Adapters";
import {
  IconActivity,
  IconAlert,
  IconBot,
  IconChevronDown,
  IconCpu,
  IconExternalLink,
  IconSparkles,
  IconStop,
} from "./Icons";

export interface AgentGroupsProps {
  agents: CoordinatorAgent[];
  models: NativeModel[];
  rootThreadId: string | null | undefined;
  onInterrupt: (threadId: string, turnId: string) => Promise<void>;
  onOpenChat?: (chatId: string) => void;
}

function isAgentActive(status: string | undefined | null): boolean {
  if (!status) return false;
  return isV1RunActive(status) || ACTIVE_AGENT_STATUSES.has(status);
}

function resolveAgentTone(status: string | undefined | null): StatusTone {
  switch (status) {
    case "succeeded":
      return "done";
    case "waiting_approval":
    case "needs_recovery":
      return "warn";
    case "waiting_workers":
    case "queued":
      return "active";
    case "failed":
      return "error";
    case "cancelled":
      return "idle";
    default:
      return statusTone(status);
  }
}

function translateStatus(
  value: string | undefined | null,
  t: (key: string) => string
): string {
  if (!value) return t("status.unknown");
  if (value === "succeeded") return t("status.completed");
  if (value === "waiting_approval") return t("status.waiting_user");
  if (value === "waiting_workers") return t("status.waiting_agents");
  if (value === "needs_recovery") return t("v1.recoveryTitle");
  const key = `status.${value}`;
  const label = t(key);
  return label === key ? value : label;
}

export function AgentGroups({
  agents,
  models,
  rootThreadId,
  onInterrupt,
  onOpenChat,
}: AgentGroupsProps) {
  const { t } = useI18n();
  const [openCards, setOpenCards] = useState<Record<string, boolean>>({});
  const [endedExpanded, setEndedExpanded] = useState<boolean | null>(null);
  const [interrupting, setInterrupting] = useState<Record<string, boolean>>({});

  const { running, ended } = useMemo(() => {
    const subagents = agents.filter(
      (agent) => agent.thread_id && agent.thread_id !== rootThreadId
    );
    const activeList: CoordinatorAgent[] = [];
    const endedList: CoordinatorAgent[] = [];
    for (const agent of subagents) {
      if (isAgentActive(agent.status)) {
        activeList.push(agent);
      } else {
        endedList.push(agent);
      }
    }
    return { running: activeList, ended: endedList };
  }, [agents, rootThreadId]);

  const toggleCard = (threadId: string) => {
    setOpenCards((prev) => ({ ...prev, [threadId]: !prev[threadId] }));
  };

  const handleInterrupt = async (agent: CoordinatorAgent) => {
    const turnOrRunId = agent.turn_id || agent.run_id;
    if (!turnOrRunId || interrupting[agent.thread_id]) return;
    setInterrupting((prev) => ({ ...prev, [agent.thread_id]: true }));
    try {
      await onInterrupt(agent.thread_id, turnOrRunId);
    } catch {
      // Upstream callback surfaces errors
    } finally {
      setInterrupting((prev) => {
        const next = { ...prev };
        delete next[agent.thread_id];
        return next;
      });
    }
  };

  const renderAgentCard = (
    agent: CoordinatorAgent,
    groupVisible: boolean,
    isActiveGroup: boolean
  ) => {
    const isOpen = Boolean(openCards[agent.thread_id]);
    const tone = resolveAgentTone(agent.status);
    const statusText = translateStatus(agent.status, t);
    const displayName =
      agent.name || agent.agentPath || t("inspector.defaultAgentName");
    const showSecondaryPath =
      !isActiveGroup &&
      Boolean(agent.agentPath) &&
      agent.agentPath !== displayName;

    const matchedModel = agent.model
      ? models.find((m) => m.id === agent.model || m.model === agent.model)
      : undefined;
    const modelDisplayName =
      resolveModelDisplayName(models, agent.model) ||
      t("inspector.notRecorded");

    const explicitEffort = agent.reasoningEffort || agent.effort || null;
    const effortInfo = explicitEffort
      ? { value: explicitEffort, isDefault: false }
      : matchedModel?.defaultReasoningEffort
        ? { value: matchedModel.defaultReasoningEffort, isDefault: true }
        : null;

    const derivedTaskName = (agent.name || agent.agentPath || "")
      .split("/")
      .filter(Boolean)
      .at(-1);
    const canInterrupt =
      Boolean(agent.turn_id || agent.run_id) && isAgentActive(agent.status);
    const targetChatId = agent.chat_id || agent.thread_id;
    const isBusy = Boolean(interrupting[agent.thread_id]);
    const detailId = `cy-agent-detail-${agent.thread_id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

    return (
      <article
        key={agent.thread_id}
        className="cy-agent-card"
        data-subwake-agent={agent.thread_id}
        data-tone={tone}
        data-open={isOpen ? "true" : "false"}
      >
        <div className="cy-agent-trigger-row">
          <button
            type="button"
            className="cy-agent-trigger"
            aria-expanded={isOpen}
            aria-controls={detailId}
            tabIndex={groupVisible ? 0 : -1}
            onClick={() => toggleCard(agent.thread_id)}
          >
            <span className="cy-status-dot" data-tone={tone} />
            <span className="cy-agent-title-block">
              <span className="cy-agent-name">{displayName}</span>
              {showSecondaryPath && (
                <span className="cy-agent-subpath cy-mono">
                  {agent.agentPath}
                </span>
              )}
            </span>
            {/* Per HANDOFF #4: active agents show ONLY their name + breathing dot by default */}
            {(!isActiveGroup || isOpen) && (
              <span className="cy-pill" data-tone={tone}>
                {statusText}
              </span>
            )}
            <IconChevronDown size={14} className="cy-agent-chevron" />
          </button>
          {onOpenChat && targetChatId ? (
            <button
              type="button"
              className={cn(
                "cy-agent-quick-open",
                isActiveGroup && !isOpen && "is-hover-reveal"
              )}
              tabIndex={groupVisible ? 0 : -1}
              title={t("v1.taskOpenChat")}
              aria-label={t("v1.taskOpenChat")}
              onClick={() => onOpenChat(targetChatId)}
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
            <div className="cy-agent-detail">
              <div className="cy-agent-telemetry">
                <div
                  className="cy-agent-model-row"
                  data-subwake-agent-model="true"
                  title={agent.model || modelDisplayName}
                >
                  <IconCpu size={12} className="cy-agent-model-icon" />
                  <span className="cy-agent-model-text">
                    <span className="cy-agent-model-label">
                      {t("inspector.modelLabel")}
                    </span>
                    <span className="cy-agent-model-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="cy-agent-model-value">
                      {modelDisplayName}
                    </span>
                  </span>
                </div>

                {effortInfo && (
                  <span
                    className="cy-agent-effort-pill"
                    data-subwake-agent-effort="true"
                    data-effort-source={
                      effortInfo.isDefault ? "default" : "recorded"
                    }
                  >
                    <IconSparkles size={11} />
                    <span>
                      {t("inspector.effortLabel")} · {effortInfo.value}
                      {effortInfo.isDefault
                        ? t("inspector.effortDefaultSuffix")
                        : ""}
                    </span>
                  </span>
                )}

                {typeof agent.steps === "number" && (
                    <span className="cy-pill cy-tabular">
                      {t("activity.modelStepCount", { count: agent.steps })}
                    </span>
                  )}
              </div>

              <div className="cy-agent-field">
                <div className="cy-field-label">
                  {agent.task_summary
                    ? t("inspector.taskSummaryLabel")
                    : t("inspector.taskNameLabel")}
                </div>
                <p className="cy-field-value">
                  {agent.task_summary ||
                    derivedTaskName ||
                    t("inspector.notRecorded")}
                </p>
              </div>

              {agent.reasoning_summary && agent.reasoning_summary.trim() && (
                <div className="cy-agent-field">
                  <div className="cy-field-label">
                    {t("inspector.reasoningSummaryLabel")}
                  </div>
                  <div className="cy-agent-reasoning-box">
                    {agent.reasoning_summary}
                  </div>
                </div>
              )}

              {agent.latest_reply && agent.latest_reply.trim() && (
                <div className="cy-agent-field">
                  <div className="cy-field-label">
                    {t("inspector.latestReplyLabel")}
                  </div>
                  <div className="cy-agent-reply-box">{agent.latest_reply}</div>
                </div>
              )}

              {agent.activity && agent.activity.trim() && (
                <div className="cy-agent-activity-line">
                  <IconActivity size={12} />
                  <span>{translateStatus(agent.activity, t)}</span>
                </div>
              )}

              {agent.error && agent.error.trim() && (
                <div className="cy-alert cy-agent-error" role="alert">
                  <span className="cy-agent-error-inner">
                    <IconAlert size={14} />
                    <span>{agent.error}</span>
                  </span>
                </div>
              )}

              {(canInterrupt || (onOpenChat && targetChatId)) && (
                <div className="cy-agent-actions">
                  {onOpenChat && targetChatId && (
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      tabIndex={groupVisible && isOpen ? 0 : -1}
                      onClick={() => onOpenChat(targetChatId)}
                    >
                      <IconExternalLink size={12} />
                      <span>{t("v1.taskOpenChat")}</span>
                    </button>
                  )}
                  {canInterrupt && (
                    <button
                      type="button"
                      className="cy-btn cy-btn-danger cy-btn-sm"
                      disabled={isBusy}
                      tabIndex={groupVisible && isOpen ? 0 : -1}
                      onClick={() => void handleInterrupt(agent)}
                    >
                      <IconStop size={12} />
                      <span>{t("inspector.interruptAgent")}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </article>
    );
  };

  const isEndedOpen = endedExpanded ?? running.length === 0;

  if (running.length === 0 && ended.length === 0) {
    return (
      <div className="cy-inspector-empty">
        <div className="cy-inspector-empty-icon">
          <IconBot size={20} />
        </div>
        <p className="cy-inspector-empty-text">{t("inspector.emptyAgents")}</p>
      </div>
    );
  }

  return (
    <div className="cy-agent-groups">
      {running.length > 0 && (
        <section className="cy-agent-group" data-subwake-agent-group="running">
          <div className="cy-agent-group-header">
            <span className="cy-status-dot" data-tone="active" />
            <h3 className="cy-agent-group-title">
              {t("v1.agentsActiveGroup")}
            </h3>
            <span className="cy-agent-group-count cy-tabular">
              {running.length}
            </span>
          </div>
          <div className="cy-agent-card-list">
            {running.map((agent) => renderAgentCard(agent, true, true))}
          </div>
        </section>
      )}

      {ended.length > 0 && (
        <section
          className="cy-agent-group"
          data-subwake-agent-group="ended"
          data-open={isEndedOpen ? "true" : "false"}
        >
          <button
            type="button"
            className="cy-agent-group-toggle"
            aria-expanded={isEndedOpen}
            aria-controls="cy-ended-agents-list"
            onClick={() => setEndedExpanded(!isEndedOpen)}
          >
            <IconChevronDown
              size={13}
              className="cy-agent-group-chevron"
            />
            <span className="cy-agent-group-title">
              {t("v1.agentsFinishedGroup")}
            </span>
            <span className="cy-agent-group-count cy-tabular">
              {ended.length}
            </span>
          </button>

          <div
            id="cy-ended-agents-list"
            className="cy-accordion-body"
            data-open={isEndedOpen ? "true" : "false"}
            aria-hidden={!isEndedOpen}
          >
            <div className="cy-accordion-inner">
              <div className="cy-agent-card-list cy-agent-card-list-ended">
                {ended.map((agent) =>
                  renderAgentCard(agent, isEndedOpen, false)
                )}
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
