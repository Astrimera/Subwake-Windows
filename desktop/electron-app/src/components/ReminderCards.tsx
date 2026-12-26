import { translate as translateUi } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import {
  type Commitment, type ReminderAction, type ReminderDelivery, type ReminderQuote,
  asLocalDateTime, parseReminderTime, reminderActionBody, reminderApi, reminderPresetAt, reminderTimeChoices,
  isReminder, reminderError, reminderQuote, unreadDelivery,
} from "../lib/commitments";
import { useDeliveryFocus, type ReminderOverview } from "./useReminders";
import type { ResponsibilityView } from "../lib/responsibilities";
import { IconBell, IconChat, IconCheck, IconClock, IconX } from "./Icons";
import { FollowupCard, FollowupSection } from "./FollowupCards";
import "../styles/reminders.css";

export interface ReminderControls {
  overview: ReminderOverview;
  deliveryJump?: number;
  onDeliveryFocused?: (seq: number) => void;
  workCommitments: boolean;
  recurringSupported: boolean;
  followupsReadonly: boolean;
  onCreateWork: () => void;
  onInspect: (chatId: string, seq?: number) => void;
  onPreview: (fileId: string) => void;
  projectName: (scope: string) => string;
  responsibility: (id: string) => ResponsibilityView | undefined;
  onSubscriptionChange: () => void;
  onCreate: () => void;
  onReply: (quote: ReminderQuote) => void;
  onSource: (seq: number) => void;
}

function clock(locale: string, value: number) {
  return new Date(value).toLocaleString(locale, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    year: new Date(value).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
}

export function ReminderShortcut({ count, open, includeWork }: { count: number; open: () => void; includeWork?: boolean }) {
  const { locale } = useI18n();
  const label = includeWork ? (translateUi(locale, "ui.FollowUpsAndReminders"))
    : translateUi(locale, "ui.LocalReminders");
  return (
    <button type="button" className="cy-icon-btn cy-reminder-shortcut" title={label}
      aria-label={count ? `${label} (${count})` : label} onClick={open}>
      <IconBell size={16} />
      {count > 0 && <span>{count > 99 ? "99+" : count}</span>}
    </button>
  );
}

export function ReminderReply({ quote, current, clear }: {
  quote: ReminderQuote; current?: Commitment; clear: () => void;
}) {
  const { locale } = useI18n();
  const cn = locale === "zh-CN";
  const banner = useRef<HTMLDivElement>(null);
  const [lookup, setLookup] = useState<{ id: string; item?: Commitment }>();
  const { cid, bound_rev, change_seq } = quote.ref;
  useEffect(() => {
    if (!quote.title) return;
    banner.current?.parentElement?.querySelector<HTMLTextAreaElement>(".cy-composer-textarea")?.focus();
  }, [quote]);
  useEffect(() => {
    if (current || quote.title) return;
    const ticket = new AbortController();
    void reminderApi.detail(cid, ticket.signal).then(item => {
      if (!ticket.signal.aborted) setLookup({ id: cid, item });
    }).catch(() => {
      if (!ticket.signal.aborted) setLookup({ id: cid });
    });
    return () => ticket.abort();
  }, [cid, current, quote.title]);
  const fetched = lookup?.id === cid ? lookup : undefined;
  const latest = current ?? fetched?.item;
  const older = latest && (bound_rev !== latest.rev || change_seq !== latest.change_seq);
  const missing = latest?.source_removed || (!quote.title && !latest && fetched);
  const title = missing ? (cn ? "原记录不可用，可取消引用" : "Original unavailable. Remove reference to continue.")
    : quote.title || latest?.title || (cn ? "正在读取原记录…" : "Loading reference…");
  const at = missing ? 0 : quote.dueAt || (latest && !older ? reminderQuote(latest).dueAt : 0);
  return (
    <div ref={banner} className="cy-reminder-quote" role="status">
      <IconBell size={14} />
      <span>{isReminder(quote) ? (cn ? "回复提醒" : "Replying to reminder") : (cn ? "回复跟进" : "Replying to follow-up")}
        {older && !missing && (cn ? " · 旧版本" : " · Earlier version")}
        {at > 0 && <> · {clock(locale, at)}</>}</span>
      <strong title={title}>{title}</strong>
      <button type="button" className="cy-icon-btn" onClick={clear}
        aria-label={cn ? "取消引用" : "Remove reference"}><IconX size={14} /></button>
    </div>
  );
}

interface CardProps {
  controls: ReminderControls;
  initial: Commitment;
  delivery?: ReminderDelivery;
  inline?: boolean;
}

export function ReminderCard(props: CardProps) {
  if (isReminder(props.initial)) return <LocalReminderCard {...props} />;
  const supported = props.initial.kind === "work" ? props.controls.workCommitments : props.controls.recurringSupported;
  return supported ? <FollowupCard {...props} /> : <p>{props.initial.title}</p>;
}

function LocalReminderCard({ controls, initial, delivery, inline = false }: CardProps) {
  const focus = useDeliveryFocus(delivery?.seq, controls.deliveryJump, controls.onDeliveryFocused);
  const { locale } = useI18n();
  const cn = locale === "zh-CN";
  const { overview, onReply, onSource } = controls;
  const [updated, setUpdated] = useState<Commitment | null>(null);
  const current = overview.items.get(initial.id);
  const loaded = current && current.change_seq >= initial.change_seq ? current : initial;
  const item = updated && updated.change_seq >= loaded.change_seq ? updated : loaded;
  const [editing, setEditing] = useState<{ kind: "time" | "stop"; item: Commitment } | null>(null);
  const [date, setDate] = useState<string | number>("");
  const localDate = typeof date === "number" ? asLocalDateTime(date) : date;
  const times = editing?.kind === "time" ? reminderTimeChoices(localDate) : [];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<ReturnType<typeof reminderActionBody> | null>(null);
  const closed = item.state === "closed";
  const posted = item.state === "posted";
  // A chat card represents the original tool result. It can outlive the active
  // list. Resolve its current state before allowing edits on that snapshot.
  const absent = inline && !current && !overview.loading;
  useEffect(() => {
    if (!absent) return;
    const request = new AbortController();
    void reminderApi.detail(initial.id, request.signal).then(result => {
      if (!request.signal.aborted) setUpdated(result);
    }).catch(error => {
      if (!request.signal.aborted) setError(reminderError(error));
    });
    return () => request.abort();
  }, [absent, initial.id]);
  const oldCard = delivery ? delivery.superseded_at != null || delivery.bound_rev !== item.rev
    : inline && initial.rev !== item.rev;
  const obsoleteEdit = editing && editing.item.change_seq !== item.change_seq;
  const time = delivery?.due_at ?? (oldCard ? initial.due_at : item.due_at);
  const display = (zh: string, en: string) => cn ? zh : en;
  const staleMessage = display("这条提醒已更新。请核对最新时间后再操作。", "This reminder changed. Check its current time before trying again.");
  const cancel = () => { setEditing(null); setError(""); pending.current = null; };

  async function perform(action: ReminderAction | "ack", at?: number) {
    if (busy) return;
    if (obsoleteEdit) { setError(staleMessage); return; }
    setBusy(true);
    setError("");
    try {
      if (action === "ack") {
        if (delivery) await reminderApi.ack(delivery);
      } else {
        const original = editing?.item ?? item;
        const prior = pending.current;
        const body = prior?.action === action && prior.run_at_ms === at &&
          prior.expected_change_seq === original.change_seq && prior.expected_rev === original.rev
          ? prior : reminderActionBody(original, action, at);
        pending.current = body;
        setUpdated(await reminderApi.change(item.id, body));
      }
      cancel();
    } catch (reason) {
      const message = reminderError(reason);
      if (/\b409\b|conflict|reminder changed to revision|reload before editing|the reminder is closed/i.test(message)) {
        cancel();
        setError(staleMessage);
        await reminderApi.detail(item.id).then(setUpdated).catch(() => undefined);
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
      void overview.refresh();
    }
  }

  if (item.source_removed) {
    return <p className="cy-work-muted">{display("提醒来源已删除", "Reminder source removed")}</p>;
  }
  const unread = delivery && unreadDelivery(delivery);
  const status = closed ? display("已停止", "Stopped")
    : oldCard ? display("已改期", "Rescheduled")
    : unread ? display("未读", "Unread")
    : posted ? display("已提醒", "Posted") : display("已安排", "Scheduled");
  const more = !closed && !oldCard && (!inline || !!current || !!updated);

  return (
    <article ref={focus} tabIndex={-1} data-id={item.id} data-reminder-delivery={delivery?.seq}
      className={`cy-reminder-card${inline ? " is-inline" : ""}${unread ? " is-unread" : ""}`}>
      <header>
        {delivery ? <IconBell size={15} /> : <IconClock size={15} />}
        <time dateTime={new Date(time).toISOString()}>{clock(locale, time)}</time>
        <span className="cy-reminder-state">{status}{item.muted && !closed && !oldCard ? display(" · 静音", " · Muted") : ""}</span>
      </header>
      <h3>{delivery?.title ?? item.title}</h3>
      {delivery && delivery.visible_at - time >= 60_000 && <p className="cy-work-muted">
        {display("实际提醒", "Posted")} · {clock(locale, delivery.visible_at)}
      </p>}
      {oldCard && !closed && <p className="cy-work-muted">
        {display("当前提醒时间", "Current reminder")} · {clock(locale, item.due_at)}
      </p>}
      {editing ? <form className="cy-reminder-date" onSubmit={(event) => {
        event.preventDefault();
        if (obsoleteEdit) return;
        if (editing.kind === "stop") { void perform("stop"); return; }
        const at = parseReminderTime(date, Date.now());
        if (at == null) {
          setError(display("请选择未来 30 天内有效的本机时间。", "Choose a valid local time in the next 30 days."));
          return;
        }
        void perform(posted ? "snooze" : "reschedule", at);
      }}>
        {editing.kind === "stop"
          ? <p>{display("停止这条提醒？项目中的工作会继续。", "Stop this reminder? Project work will continue.")}</p>
          : <>
            <label>{display("新的本机时间", "New local time")}
              <input type="datetime-local" value={localDate} required disabled={busy || !!obsoleteEdit}
                onChange={event => {
                  const value = event.currentTarget.value;
                  setDate(parseReminderTime(value, Date.now()) ?? value);
                  setError("");
                }} />
            </label>
            {times.length > 1 && <label>{display("此时间出现两次，请核对时区偏移", "This time occurs twice. Check the UTC offset.")}
              <select value={typeof date === "number" ? date : times[0]} disabled={busy || !!obsoleteEdit}
                onChange={event => { setDate(Number(event.currentTarget.value)); setError(""); }}>
                {times.map(at => <option key={at} value={at} disabled={parseReminderTime(at, Date.now()) == null}>
                  {new Date(at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset" })}
                </option>)}
              </select>
            </label>}
            <div className="cy-work-actions">
              {([10, 60, "tomorrow"] as const).map(when => (
                <button key={when} type="button" className="cy-btn cy-btn-sm cy-btn-ghost"
                  disabled={busy || !!obsoleteEdit}
                  onClick={() => { setDate(reminderPresetAt(Date.now(), when)); setError(""); }}>
                  {when === "tomorrow" ? display("明早 9 点", "Tomorrow 9 AM")
                    : when === 10 ? display("10 分钟后", "In 10 min") : display("1 小时后", "In 1 hour")}
                </button>
              ))}
            </div>
          </>}
        <div className="cy-work-actions">
          <button type="submit" className={`cy-btn cy-btn-sm ${editing.kind === "stop" ? "cy-work-btn-danger" : "cy-btn-primary"}`}
            disabled={busy || !!obsoleteEdit}>{editing.kind === "stop" ? display("确认停止", "Confirm stop") : display("保存", "Save")}</button>
          <button type="button" className="cy-btn cy-btn-sm" onClick={cancel} disabled={busy}>{display("取消", "Cancel")}</button>
        </div>
      </form> : <div className="cy-work-actions">
        {unread && <button type="button" className="cy-btn cy-btn-sm" onClick={() => void perform("ack")} disabled={busy}>
          <IconCheck size={12}/>{display("已读", "Mark read")}
        </button>}
        <button type="button" className="cy-btn cy-btn-sm" onClick={() => onReply(reminderQuote(delivery ?? (oldCard ? initial : item)))} disabled={busy}>
          <IconChat size={12}/>{display("回复", "Reply")}
        </button>
        {more && !controls.followupsReadonly && <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => {
          cancel();
          setEditing({ kind: "time", item });
          setDate(Math.ceil(Math.max(item.due_at, Date.now() + 30 * 60_000) / 60_000) * 60_000);
        }}>{posted ? display("再提醒", "Remind again") : display("改期", "Reschedule")}</button>}
        {more && <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
          onClick={() => void perform(item.muted ? "unmute" : "mute")}>
          {item.muted ? display("恢复弹窗", "Unmute") : display("静音", "Mute")}
        </button>}
        {item.origin_message_seq != null && !inline && <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm"
          onClick={() => onSource(item.origin_message_seq!)}>{display("原话", "Source")}</button>}
        {more && <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={busy}
          onClick={() => { cancel(); setEditing({ kind: "stop", item }); }}>
          {display("停止提醒", "Stop reminder")}
        </button>}
      </div>}
      {(error || obsoleteEdit) && <p className="cy-work-error" role="alert">{error || staleMessage}</p>}
    </article>
  );
}

export function ReminderSection({ controls }: { controls: ReminderControls }) {
  const cn = useI18n().locale === "zh-CN";
  const { items, unread, deliveries, loading, error, refresh } = controls.overview;
  const [archive, setArchive] = useState(false);
  const [limit, setLimit] = useState(8);
  const reminders = Array.from(items.values()).filter(isReminder);
  const pending = reminders.filter(item => item.state === "waiting").sort((a,b) => a.due_at-b.due_at);
  const archived = deliveries.filter(card => isReminder(card) && !unreadDelivery(card));
  const delivered = new Set(deliveries.map(card => card.cid));
  const closed = reminders.filter(item => item.state !== "waiting" && !delivered.has(item.id));
  const cards = archive ? archived : unread.filter(isReminder);
  const rows = archive ? closed : pending;
  const count = rows.length + cards.length;
  const requested = controls.deliveryJump;
  const currentIndex = requested ? unread.filter(isReminder).findIndex(c => c.seq === requested) : -1;
  const historyIndex = requested ? archived.findIndex(c => c.seq === requested) : -1;
  useEffect(() => {
    if (currentIndex < 0 && historyIndex < 0) return;
    setArchive(historyIndex >= 0);
    setLimit(n => Math.max(n, currentIndex + 1, historyIndex + 1));
  }, [requested, currentIndex, historyIndex]);

  return <>
    {(controls.workCommitments || controls.recurringSupported) && <FollowupSection controls={controls} />}
    <section className="cy-reminders" aria-label={cn ? "本机提醒" : "Local reminders"}>
      <header>
        <h2><IconBell size={15} />{cn ? "本机提醒" : "Local reminders"}</h2>
        {!controls.followupsReadonly && <button type="button" className="cy-btn cy-btn-sm cy-reminder-create" onClick={controls.onCreate}>
          <IconChat size={12}/>{cn ? "安排提醒" : "New reminder"}
        </button>}
        <button type="button" className="cy-btn cy-btn-sm cy-btn-ghost" aria-pressed={archive}
          onClick={() => { setArchive(!archive); setLimit(8); }}>
          {archive ? (cn ? "返回待办" : "Back to pending") : (cn ? "提醒历史" : "History")}
        </button>
      </header>
      {error && <div className="cy-work-banner cy-work-error" role="alert">
        <span>{error}</span><button type="button" className="cy-btn cy-btn-sm" onClick={() => void refresh()}>
          {cn ? "重试" : "Retry"}
        </button>
      </div>}
      {count === 0 && !error && <p className="cy-work-muted">{loading ? (cn ? "加载中…" : "Loading…")
        : archive ? (cn ? "暂无历史提醒。" : "No past reminders.")
        : controls.followupsReadonly ? (cn ? "暂无待办提醒。" : "No pending reminders.")
        : cn ? "可在总控说「明天下午三点提醒我看报告」。" : "Try asking the coordinator to remind you tomorrow at 3 PM."}</p>}
      <div className="cy-reminders-grid">
        {cards.slice(0,limit).map(card => {
          const item = items.get(card.cid);
          return item && <ReminderCard key={`d${card.seq}`} initial={item} delivery={card} controls={controls} />;
        })}
        {rows.slice(0,Math.max(0,limit - cards.length)).map(item =>
          <ReminderCard key={item.id} initial={item} controls={controls} />)}
      </div>
      {count > limit && <button type="button" className="cy-btn cy-btn-sm" onClick={() => setLimit(n => n + 12)}>
        {cn ? "显示更多提醒" : "Show more reminders"}
      </button>}
    </section>
  </>;
}
