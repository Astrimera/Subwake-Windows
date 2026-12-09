import { useMemo, type ReactNode } from "react";
import { useI18n } from "../i18n";
import type { AgentTask, CoordinatorAgent } from "../types/protocol";
import { buildDelegationTree, type DelegationBranch } from "../lib/v1Delegation";

interface DelegationTreeProps {
  tasks: AgentTask[];
  agents: CoordinatorAgent[];
  rootChatId?: string | null;
  renderTask: (node: DelegationBranch) => ReactNode;
}

export function DelegationTree({ tasks, agents, rootChatId, renderTask }: DelegationTreeProps) {
  const { t } = useI18n();
  const tree = useMemo(() => buildDelegationTree(tasks, agents, rootChatId), [tasks, agents, rootChatId]);
  const done = tasks.filter((task) => task.state === "completed").length;

  function renderLevel(branches: DelegationBranch[]) {
    return (
      <ul className="cy-delegation-tree">
        {branches.map((node) => (
          <li key={node.task.id}>
            {renderTask(node)}
            {node.children.length > 0 ? renderLevel(node.children) : null}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section className="cy-architecture cy-delegation-architecture">
      <div className="cy-plan-header">
        <div className="cy-plan-title-row">
          <h3 className="cy-plan-title">{t("inspector.planHeader")}</h3>
          <span className="cy-plan-counter cy-tabular"
            aria-label={t("delegation.taskCount", { done, total: tasks.length })}>
            {done} / {tasks.length}
          </span>
        </div>
      </div>
      {renderLevel(tree)}
    </section>
  );
}
