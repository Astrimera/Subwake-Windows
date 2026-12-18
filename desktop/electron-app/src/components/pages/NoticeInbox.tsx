import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { desktopBridge } from "../../lib/ipc";
import { workApi } from "../../lib/responsibilities";
import type { V1AgentNotice, V1Chat } from "../../types/protocol";

interface Props {
  chats: V1Chat[];
  history: boolean;
  isPage: boolean;
  onOpenChat: (id: string) => void;
}

export function NoticeInbox({ chats, history, isPage, onOpenChat }: Props) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const [items, setItems] = useState<V1AgentNotice[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const request = useRef(0);
  const recent = useRef(history);
  const refresh = useCallback(async () => {
    const seq = ++request.current;
    try {
      const result = await workApi.notices(!recent.current);
      if (seq !== request.current) return;
      setItems(result.items);
      setFailed(false);
    } catch {
      if (seq === request.current) setFailed(true);
    } finally {
      if (seq === request.current) setLoaded(true);
    }
  }, []);

  useEffect(() => {
    recent.current = history;
    setLoaded(false);
    setFeedback("");
    void refresh();
    const offStream = desktopBridge.onV1StreamStatus(({ state }) => {
      if (state === "resync" || state === "connected") void refresh();
    });
    const off = desktopBridge.onV1Event(event => {
      if (event.kind === "notice.updated") void refresh();
    });
    return () => { request.current++; offStream(); off(); };
  }, [history, refresh]);

  const acknowledge = async (notice: V1AgentNotice) => {
    if (busy) return;
    setBusy(notice.id);
    setFeedback("");
    try {
      await workApi.ackNotice(notice);
    } catch (reason) {
      setFeedback(String(reason).includes("notice changed")
        ? (zh ? "提醒有新内容，仍保留为未读。请核对后再确认。" : "This alert was updated. Check the latest message before acknowledging it.")
        : (zh ? "未能确认已读，请重试。" : "Could not acknowledge this alert. Try again."));
    } finally {
      await refresh();
      setBusy(null);
    }
  };

  const rows = history ? items : items.filter(item => !item.acknowledged);
  if (!history && !rows.length && !failed && !feedback) return null;
  const heading = history ? (zh ? "最近提醒（含已读）" : "Recent alerts including read")
    : (zh ? "未读提醒与进展" : "Unread alerts & updates");
  const clock = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return (
    <section className="cy-work-group" aria-label={heading}>
      <h2>{heading}{rows.length > 0 && ` · ${rows.length}`}</h2>
      {failed && <div role="alert" className="cy-work-banner cy-work-error">
        {zh ? "提醒刷新失败，显示的内容可能已过期。" : "Couldn't refresh alerts. The list may be out of date."}
        <button type="button" className="cy-btn cy-btn-sm" onClick={() => void refresh()}>{zh ? "重试" : "Retry"}</button>
      </div>}
      {feedback && <p role="status" className="cy-work-feedback">{feedback}</p>}
      {history && !failed && !rows.length && <span className="cy-work-muted">
        {loaded ? (zh ? "暂无近期提醒" : "No recent alerts") : (zh ? "加载中…" : "Loading…")}
      </span>}
      <div className={isPage ? "cy-work-group-grid" : "cy-work-group-stack"}>
        {rows.map(notice => {
          const chat = chats.find(item => item.id === notice.chat_id);
          const important = notice.kind === "notice";
          const read = notice.acknowledged;
          return (
            <article key={notice.id} className="cy-work-card cy-work-notice">
              <header>
                <h3>{notice.title}</h3>
                <span className={"cy-work-mini-badge" + (read ? "" : important ? " is-warn" : " is-accent")}>
                  {read ? (zh ? "已读" : "Read") : important ? (zh ? "提醒" : "Alert") : (zh ? "进展" : "Progress")}
                </span>
              </header>
              <span className="cy-work-muted">{[clock.format(notice.updated_at), chat?.title, notice.about].filter(Boolean).join(" · ")}</span>
              <p className="cy-work-result" tabIndex={notice.text.length > 400 || notice.text.split("\n").length > 8 ? 0 : undefined}>{notice.text}</p>
              <div className="cy-work-actions">
                {notice.chat_id && <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(notice.chat_id!)}>
                  {zh ? "打开会话" : "Open conversation"}
                </button>}
                {!read && <button type="button" className="cy-btn cy-btn-sm" disabled={!!busy}
                  onClick={() => void acknowledge(notice)}>
                  {busy === notice.id ? (zh ? "确认中…" : "Saving…") : (zh ? "确认已读" : "Acknowledge")}
                </button>}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
