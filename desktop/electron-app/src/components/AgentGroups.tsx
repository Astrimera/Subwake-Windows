import React, { useMemo, useState } from "react";
import type { CoordinatorAgent, NativeModel } from "../types/protocol";
import { useI18n } from "../i18n";
import {
  ACTIVE_AGENT_STATUSES,
  resolveModelDisplayName,
  statusTone,
} from "../lib/format";
import {
  IconActivity,
  IconAlert,
  IconBot,
  IconChevronDown,
  IconCpu,
  IconSparkles,
  IconStop,
} from "./Icons";

export interface AgentGroupsProps {
  agents: CoordinatorAgent[];
  models: NativeModel[];
  rootThreadId: string | null | undefined;
  onInterrupt: (threadId: string, turnId: string) => Promise<void>;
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

export function AgentGroups({
  agents,
  models,
  rootThreadId,
  onInterrupt,
}: AgentGroupsProps) {
  const { t } = useI18n();
  const [openCards, setOpenCards] = useState<Record<string, boolean>>({});
  const [endedExpanded, setEndedExpanded] = useState(false);
  const [interrupting, setInterrupting] = useState<Record<string, boolean>>({});

  const { running, ended } = useMemo(() => {
    const subagents = agents.filter(
      (agent) => agent.thread_id && agent.thread_id !== rootThreadId
    );
    const activeList: CoordinatorAgent[] = [];
    const endedList: CoordinatorAgent[] = [];
    for (const agent of subagents) {
      if (ACTIVE_AGENT_STATUSES.has(agent.status || "")) {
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
    if (!agent.turn_id || interrupting[agent.thread_id]) return;
    setInterrupting((prev) => ({ ...prev, [agent.thread_id]: true }));
    try {
      await onInterrupt(agent.thread_id, agent.turn_id);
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

  const renderAgentCard = (agent: CoordinatorAgent, groupVisible: boolean) => {
    const isOpen = Boolean(openCards[agent.thread_id]);
    const tone = statusTone(agent.status);
    const statusText = translateStatus(agent.status, t);
    const displayName =
      agent.name || agent.agentPath || t("inspector.defaultAgentName");
    const showSecondaryPath =
      Boolean(agent.agentPath) && agent.agentPath !== displayName;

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
      Boolean(agent.turn_id) && ACTIVE_AGENT_STATUSES.has(agent.status || "");
    const isBusy = Boolean(interrupting[agent.thread_id]);
    const detailId = `cy-agent-detail-${agent.thread_id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

    return (
      <article
        key={agent.thread_id}
        className="cy-agent-card"
        data-codey-agent={agent.thread_id}
        data-tone={tone}
        data-open={isOpen ? "true" : "false"}
      >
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
          <span className="cy-pill" data-tone={tone}>
            {statusText}
          </span>
          <IconChevronDown size={14} className="cy-agent-chevron" />
        </button>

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
                  data-codey-agent-model="true"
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
                    data-codey-agent-effort="true"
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
                  <span>{agent.activity}</span>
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

              {canInterrupt && (
                <div className="cy-agent-actions">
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
                </div>
              )}
            </div>
          </div>
        </div>
      </article>
    );
  };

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
        <section className="cy-agent-group" data-codey-agent-group="running">
          <div className="cy-agent-group-header">
            <span className="cy-status-dot" data-tone="active" />
            <h3 className="cy-agent-group-title">
              {t("inspector.agentsRunning")}
            </h3>
            <span className="cy-agent-group-count cy-tabular">
              {running.length}
            </span>
          </div>
          <div className="cy-agent-card-list">
            {running.map((agent) => renderAgentCard(agent, true))}
          </div>
        </section>
      )}

      {ended.length > 0 && (
        <section
          className="cy-agent-group"
          data-codey-agent-group="ended"
          data-open={endedExpanded ? "true" : "false"}
        >
          <button
            type="button"
            className="cy-agent-group-toggle"
            aria-expanded={endedExpanded}
            aria-controls="cy-ended-agents-list"
            onClick={() => setEndedExpanded((v) => !v)}
          >
            <IconChevronDown
              size={13}
              className="cy-agent-group-chevron"
            />
            <span className="cy-agent-group-title">
              {t("inspector.agentsEnded")}
            </span>
            <span className="cy-agent-group-count cy-tabular">
              {ended.length}
            </span>
          </button>

          <div
            id="cy-ended-agents-list"
            className="cy-accordion-body"
            data-open={endedExpanded ? "true" : "false"}
            aria-hidden={!endedExpanded}
          >
            <div className="cy-accordion-inner">
              <div className="cy-agent-card-list cy-agent-card-list-ended">
                {ended.map((agent) => renderAgentCard(agent, endedExpanded))}
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
