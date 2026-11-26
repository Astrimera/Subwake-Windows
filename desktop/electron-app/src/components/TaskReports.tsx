import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import { collectDelegationReports, type DelegationReport } from "../lib/v1Delegation";
import { IconChevronDown, IconExternalLink } from "./Icons";

interface TaskReportsProps {
  taskId: string;
  sourceChatId: string;
  onOpenChat?: (chatId: string, messageSeq?: number) => void;
}

export function TaskReports({ taskId, sourceChatId, onOpenChat }: TaskReportsProps) {
  const { t, locale } = useI18n();
  const [reports, setReports] = useState<DelegationReport[]>([]);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let request = 0;
    let timer: number | undefined;
    const load = async () => {
      const generation = ++request;
      try {
        const [history, inbox] = await Promise.all([
          v1Api.getChatMessages(sourceChatId, { limit: 200 }),
          v1Api.getChatInputs(sourceChatId, { limit: 200 }),
        ]);
        if (active && request === generation) {
          setReports(collectDelegationReports(history.messages, inbox.inputs, taskId));
          setFailed(false);
        }
      } catch {
        if (active && request === generation) setFailed(true);
      }
    };
    const refresh = () => {
      if (timer != null) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void load();
      }, 40);
    };
    void load();
    const dispose = desktopBridge.onV1Event((event) => {
      if (event.chat_id !== sourceChatId) return;
      if ((event.kind === "delegation.reported" && event.task_id === taskId) ||
          event.kind === "delegation.delivered" ||
          event.kind === "input.applied") refresh();
    });
    const disposeStatus = desktopBridge.onV1StreamStatus((status) => {
      if (status.state === "resync") refresh();
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
      dispose();
      disposeStatus();
    };
  }, [sourceChatId, taskId]);

  if (failed) return <p className="cy-task-report-error" role="status">{t("delegation.reportsUnavailable")}</p>;
  if (!reports.length) return null;

  return (
    <details className="cy-task-reports">
      <summary>
        <span>{t("delegation.reports")}</span>
        <span className="cy-tabular">{reports.length}</span>
        <IconChevronDown size={12} className="cy-disclosure-chevron" />
      </summary>
      <ul className="cy-task-report-list">
        {reports.map((report) => (
          <li key={report.id} className="cy-task-report">
            <div className="cy-task-report-meta">
              <span>{t(`delegation.kind.${report.kind}`)}</span>
              <time dateTime={new Date(report.createdAt).toISOString()}>
                {new Date(report.createdAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}
              </time>
              {report.pending ? <span>{t("delegation.queued")}</span> : null}
            </div>
            {report.text ? <p>{report.text}</p> : null}
            {onOpenChat && report.childMessageSeq != null && (
              <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm"
                onClick={() => onOpenChat(report.childChatId, report.childMessageSeq)}>
                <IconExternalLink size={12} /><span>{t("delegation.openReply")}</span>
              </button>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
