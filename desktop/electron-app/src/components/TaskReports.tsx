import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import { collectDelegationReports, mapTaskReports, type DelegationReport } from "../lib/v1Delegation";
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
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const request = useRef<(more?: boolean) => void>(() => {});

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let loading = false;
    let dirty = false;
    let cursor: number | null = null;
    let visible: DelegationReport[] = [];
    setReports([]);
    setFailed(false);
    setHasMore(false);

    const load = async (more = false) => {
      if (loading) {
        dirty = true;
        return;
      }
      loading = true;
      setLoading(true);
      try {
        const { features } = await v1Api.capabilities();
        let rows: DelegationReport[] = [];
        let next: number | null = null;
        if (features.includes("task_reports")) {
          // A refresh revalidates the visible pages, including deletions on
          // older pages. A load-more click only fetches the next page.
          let before = more ? cursor : null;
          if (more) rows = visible.slice();
          do {
            const page = await v1Api.getTaskReports(taskId, { before: before ?? undefined, limit: 50 }, signal);
            rows.push(...mapTaskReports(page.reports, taskId));
            next = page.next_before;
            if (next == null || more || rows.length >= visible.length || (before != null && next >= before)) break;
            before = next;
          } while (!signal.aborted);
        } else {
          const [history, inbox] = await Promise.all([
            v1Api.getChatMessages(sourceChatId, { limit: 200 }, signal),
            v1Api.getChatInputs(sourceChatId, { limit: 200 }, signal),
          ]);
          rows = collectDelegationReports(history.messages, inbox.inputs, taskId);
        }
        if (signal.aborted) return;
        visible = rows;
        cursor = next;
        setReports(rows);
        setHasMore(next != null);
        setFailed(false);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        loading = false;
        if (!signal.aborted) {
          setLoading(false);
          if (dirty) {
            dirty = false;
            refresh();
          }
        }
      }
    };
    request.current = load;
    const refresh = () => {
      if (timer != null) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void load();
      }, 120);
    };
    void load();
    const dispose = desktopBridge.onV1Event((event) => {
      if (event.chat_id !== sourceChatId) return;
      if ((event.kind === "delegation.reported" && event.task_id === taskId) ||
          event.kind === "delegation.delivered" ||
          event.kind === "chat.messages_deleted" ||
          event.kind === "chat.messages_restored" ||
          event.kind === "chat.rewound" ||
          event.kind === "input.applied") refresh();
    });
    const disposeStatus = desktopBridge.onV1StreamStatus((status) => {
      if (status.state === "resync") refresh();
    });
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      dispose();
      disposeStatus();
    };
  }, [sourceChatId, taskId]);

  if (failed) return (
    <p className="cy-task-report-error" role="status">
      {t("delegation.reportsUnavailable")}{" "}
      <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={loading}
        onClick={() => request.current()}>{t("common.retry")}</button>
    </p>
  );
  if (!reports.length && !hasMore) return null;

  return (
    <details className="cy-task-reports">
      <summary>
        <span>{t("delegation.reports")}</span>
        <span className="cy-tabular">{reports.length}{hasMore ? "+" : ""}</span>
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
      {hasMore && (
        <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={loading}
          onClick={() => request.current(true)}>
          {t(loading ? "common.loading" : "history.loadMore")}
        </button>
      )}
    </details>
  );
}
