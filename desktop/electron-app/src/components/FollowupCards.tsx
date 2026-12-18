import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import {
  type Commitment, type Dispatch, type ExecutionReceipt, type ExportScope, type FollowupAction, type ReminderDelivery,
  canAcceptFollowup, followupRows, followupSnapshot, isOpenFollowup, listDeliveries, listReminders,
  reminderActionBody, reminderApi, reminderError, reminderQuote, unreadDelivery,
} from "../lib/commitments";
import type { ReminderControls } from "./ReminderCards";
import { useDeliveryFocus } from "./useReminders";
import {
  IconActivity, IconCalendar, IconChat, IconCheck, IconChevronDown, IconChevronUp, IconClock,
  IconDownload, IconExternalLink, IconHistory, IconLayers, IconSearch, IconX,
} from "./Icons";
import "../styles/followups.css";

type T = (zh: string, en: string) => string;

function formatTime(locale: string, value: number) {
  return new Date(value).toLocaleString(locale, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    year: new Date(value).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
}

function stateLabel(item: Commitment, t: T) {
  switch (item.state) {
    case "active": return t("进行中", "In progress");
    case "waiting": return item.kind === "recurring" ? t("等下次运行", "Scheduled") : t("等待结果", "Waiting");
    case "needs_user": return t("等我决定", "Needs you");
    case "paused": return t("已暂停", "Paused");
    case "expired": return t("已到期", "Expired");
    case "done": return t("已验收", "Accepted");
    case "closed": return t("已停止跟进", "Stopped");
    default: return t("待核查", "Pending");
  }
}

function verdict(entry: Dispatch, t: T) {
  switch (entry.verdict) {
    case "verified": return t("已核实", "Verified");
    case "mismatch": return t("不一致", "Mismatch");
    case "reported": return t("已回报，待核实", "Reported, not verified");
    case "failed": return t("失败", "Failed");
    case "uncertain": return t("结果未知", "Unknown outcome");
    default: return t("等待证据", "Awaiting evidence");
  }
}

function executionText(execution: ExecutionReceipt | undefined, t: T) {
  if (!execution) return "";
  const parts: string[] = [];
  const labels = {
    requested: t("已请求停止", "Stop requested"),
    stopped: t("已停止", "Stopped"),
    shared: t("共享运行保留", "Shared, still running"),
    finished: t("已结束", "Already finished"),
    uncertain: t("结果未知", "Unknown outcome"),
  };
  for (const key of Object.keys(labels) as (keyof ExecutionReceipt)[]) {
    const count = execution[key]?.length;
    if (count) parts.push(labels[key] + " " + count);
  }
  return parts.join(" · ") || t("没有可单独停止的执行。", "No separate execution to stop.");
}

function Evidence({ item, delivery, controls, locale, t }: {
  item: Commitment; delivery?: ReminderDelivery; controls: ReminderControls; locale: string; t: T;
}) {
  const policies = {
    exceptions: t("只报异常", "Exceptions only"),
    completion: t("完成时提醒", "Notify on completion"),
    changes: t("有变化时", "On change"),
    each: t("每期交付", "Every cycle"),
  };
  const recurring = item.kind === "recurring";
  const responsibility = item.responsibility_id && controls.responsibility(item.responsibility_id);
  const run = responsibility && delivery?.payload?.run_id
    ? responsibility.runs?.find(row => row.run_id === delivery.payload?.run_id) : undefined;
  const cycle = delivery?.payload?.cycle_key || item.cycle_key;
  const sourceKinds: Record<string, string> = {
    tool: t("工具记录", "Tool receipt"), file: t("文件", "File"),
    review: t("项目验收", "Project review"), report: t("项目回报", "Report"),
  };
  return (
    <div className="cy-followup-evidence">
      <div className="cy-followup-meta">
        <strong>{recurring ? t("周期要求", "Recurring objective") : t("验收要求", "Acceptance criteria")}</strong>
        <span>{t("版本", "Revision")} {item.rev}</span>
        {item.notify_policy && <span>{policies[item.notify_policy]}</span>}
        {item.scope_id && <span>{controls.projectName(item.scope_id)}</span>}
      </div>
      {item.criteria && <p>{item.criteria}</p>}
      {item.criteria_mode === "same_version" && <p>{t("需要所有成果的版本一致。", "All artifacts must match the same version.")}</p>}
      {item.criteria_mode === "user_accept" && <p>{t("需要你验收。", "Your acceptance is required.")}</p>}
      {item.dispatches?.length ? <ul>
        {item.dispatches.map(entry => (
          <li key={entry.dispatch_id} data-verdict={entry.verdict || "pending"}>
            <div className="cy-followup-meta">
              <strong>{entry.dispatch_id}</strong>
              <span className="cy-followup-verdict">{verdict(entry, t)}</span>
              {entry.version && <code>{entry.version}</code>}
            </div>
            {entry.summary && <p>{entry.summary}</p>}
            <div className="cy-followup-meta">
              {entry.observed_at && entry.observed_at > 0 ? <time>{formatTime(locale, entry.observed_at)}</time> : null}
              {entry.evidence_id && <code title={entry.evidence_id}>
                {sourceKinds[entry.evidence_kind || ""] || t("记录", "Receipt")} #{entry.evidence_id.length > 16
                  ? entry.evidence_id.slice(0, 12) + "…" : entry.evidence_id}
              </code>}
              {entry.evidence_file_id && <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm"
                onClick={() => controls.onPreview(entry.evidence_file_id!)}>
                {t("预览附件", "Preview file")}
              </button>}
              {entry.target_chat_id && <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm"
                onClick={() => controls.onInspect(entry.target_chat_id!)}>
                <IconExternalLink size={12}/>{t("查看来源", "View source")}
              </button>}
            </div>
          </li>
        ))}
      </ul> : !recurring && <p>{t("暂未收到可核实的证据。", "No verifiable evidence yet.")}</p>}
      {recurring && cycle && cycle !== "once" &&
        <p>{delivery ? t("本期", "Cycle") : t("最近一期", "Latest cycle")} · {cycle}</p>}
      {responsibility && <button type="button" className="cy-btn cy-btn-sm cy-btn-ghost"
        onClick={() => controls.onInspect(responsibility.chat_id, run?.result_seq ?? undefined)}>
        <IconExternalLink size={13}/>{run?.result_seq ? t("查看本期结果", "Cycle result") : t("打开职责对话", "Open responsibility chat")}
      </button>}
      {!!item.origin_message_seq && item.origin_message_seq > 0 &&
        <button type="button" className="cy-btn cy-btn-sm cy-btn-ghost" onClick={() => controls.onSource(item.origin_message_seq!)}>
          <IconExternalLink size={13}/>{t("查看原话", "Original request")}
        </button>}
    </div>
  );
}

interface CardProps {
  controls: ReminderControls;
  initial: Commitment;
  delivery?: ReminderDelivery;
  inline?: boolean;
  onNotice?: (message: string) => void;
}

export function FollowupCard({ controls, initial, delivery, inline = false, onNotice }: CardProps) {
  const focus = useDeliveryFocus(delivery?.seq, controls.deliveryJump, controls.onDeliveryFocused);
  const { locale } = useI18n();
  const t: T = (zh, en) => locale === "zh-CN" ? zh : en;
  const [detail, setDetail] = useState<Commitment | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const [confirm, setConfirm] = useState<{ type: "accept" | "stop"; seq: number; stopRun: boolean } | null>(null);
  const pending = useRef<ReturnType<typeof reminderActionBody> | null>(null);
  const { overview } = controls;
  const current = overview.items.get(initial.id);
  const loaded = current && current.change_seq >= initial.change_seq ? current : initial;
  const item = detail && detail.id === loaded.id && detail.change_seq >= loaded.change_seq ? detail : loaded;
  const stale = delivery ? delivery.superseded_at != null || delivery.bound_rev !== item.rev || delivery.change_seq !== item.change_seq
    : inline && (initial.rev !== item.rev || initial.change_seq !== item.change_seq);
  const unread = !!delivery && unreadDelivery(delivery);
  const recurring = item.kind === "recurring";
  const active = isOpenFollowup(item);
  const canEdit = active && !stale && !!(current || detail);
  const canAccept = canEdit && canAcceptFollowup(item);
  const displayed = delivery?.payload?.summary || (inline && stale ? initial.summary : "") || item.summary || item.criteria;
  const date = delivery?.visible_at || item.updated_at;
  const deadline = item.valid_until || item.due_at;
  const required = item.dispatches?.filter(entry => entry.required) ?? [];
  const verified = required.filter(entry => entry.verdict === "verified").length;
  const count = item.required_count ?? required.length;
  const staleMessage = t("事项已更新。请核对最新状态后再操作。", "This follow-up changed. Review its latest state before continuing.");
  const outdated = !!confirm && confirm.seq !== item.change_seq;

  // Inline receipts can leave the active list after the panel is closed.
  // Never authorize an action solely from a persisted tool message.
  const needsDetail = (inline && !current && !overview.loading) || (open && !recurring && !loaded.dispatches);
  useEffect(() => {
    if (!needsDetail) return;
    const controller = new AbortController();
    void reminderApi.detail(initial.id, controller.signal).then(result => {
      if (!controller.signal.aborted) setDetail(result);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reminderError(reason));
    });
    return () => controller.abort();
  }, [needsDetail, initial.id, loaded.change_seq]);

  function begin(type: "accept" | "stop") {
    setError("");
    setConfirm({ type, seq: item.change_seq, stopRun: false });
    if (type === "accept") setOpen(true);
  }

  async function perform(action: FollowupAction | "ack") {
    if (busy) return;
    if (action !== "ack" && (!canEdit || outdated)) { setError(staleMessage); return; }
    setBusy(true);
    setError("");
    try {
      if (action === "ack") {
        if (delivery) await reminderApi.ack(delivery);
      } else {
        const last = pending.current;
        const body = last?.action === action && last.expected_rev === item.rev && last.expected_change_seq === item.change_seq
          ? last : reminderActionBody(item, action);
        pending.current = body;
        const result = await reminderApi.change(item.id, body);
        setDetail(result);
        if (recurring && action === "stop") controls.onSubscriptionChange();
        if (action === "stop" || action === "stop_execution" || action === "accept") {
          const label = action === "accept" ? t("已验收", "Accepted") :
            recurring ? t("已停止跟进，原职责保留。", "Follow-up stopped. The responsibility is unchanged.")
            : t("已停止跟进", "Follow-up stopped");
          const text = [item.title, label, executionText(result.execution, t)].filter(Boolean).join(" · ");
          if (onNotice) onNotice(text);
          else setReceipt(text);
        }
      }
      pending.current = null;
      setConfirm(null);
    } catch (reason) {
      const message = reminderError(reason);
      if (/\b409\b|conflict|changed to revision|reload before/i.test(message)) {
        pending.current = null;
        setConfirm(null);
        setError(staleMessage);
        await reminderApi.detail(item.id).then(setDetail).catch(() => undefined);
      } else setError(message);
    } finally {
      setBusy(false);
      void overview.refresh();
    }
  }

  if (item.source_removed) return <p className="cy-work-muted">{t("事项来源已删除", "Source removed")}</p>;
  return (
    <article ref={focus} tabIndex={-1} data-id={item.id} data-reminder-delivery={delivery?.seq} data-state={item.state}
      className={`cy-followup-card${inline ? " is-inline" : ""}${unread ? " is-unread" : ""}`}>
      <header>
        {recurring ? <IconCalendar size={14}/> : <IconActivity size={14}/>}
        <span>{recurring ? t("周期跟进", "Recurring") : t("工作跟进", "Work")}</span>
        {date > 0 && <time>{formatTime(locale, date)}</time>}
        {unread && <strong>{t("未读", "Unread")}</strong>}
        {item.muted && active && <span>{t("静音", "Muted")}</span>}
        <span className="cy-followup-state">{stateLabel(item, t)}</span>
      </header>
      <h3>{delivery?.title ?? (stale ? initial.title : item.title)}</h3>
      {displayed && <p className="cy-followup-result">{displayed}</p>}
      {stale && <div className="cy-followup-diff">
        <strong>{t("旧卡片", "Older card")} · {t("当前版本", "Current revision")} {item.rev}</strong>
        <p>{item.title}{item.summary && item.summary !== displayed ? " · " + item.summary : ""}</p>
      </div>}
      {!stale && active && <div className="cy-followup-meta">
        {count > 0 && <span>{t("已核对来源", "Sources verified")} {verified} / {count}</span>}
        {item.next_check_at && item.next_check_at > 0 ? <span>
          <IconClock size={12}/>{t("下次复查", "Recheck")} {formatTime(locale, item.next_check_at)}
        </span> : null}
        {deadline > 0 && <span><IconClock size={12}/> {recurring ? t("下次", "Next") : t("截止", "Due")} {formatTime(locale, deadline)}</span>}
      </div>}
      {open && <Evidence item={item} delivery={delivery} controls={controls} locale={locale} t={t}/>}
      {confirm ? <div className="cy-followup-confirm" onKeyDown={e => {
        if (e.key === "Escape" && !busy) { e.stopPropagation(); setConfirm(null); }
      }}>
        {confirm.type === "accept" ?
          <p>{t("已检查上述成果，并确认满足本次要求？", "Have you checked the results and confirmed they meet this request?")}</p> :
          recurring ? <p>{t("只停止本机跟进，原周期职责继续。暂停执行请在长期事项中操作。", "Stops local updates only. Pause the recurring responsibility separately to stop runs.")}</p> :
          <>
            <p>{t("停止后不再跟进这件事，项目中的工作默认继续。", "Stop tracking this item. Project work continues by default.")}</p>
            <label>
              <input type="checkbox" checked={confirm.stopRun} disabled={busy || outdated}
                onChange={event => setConfirm({ ...confirm, stopRun: event.target.checked })}/>
              {t("同时请求停止独立执行，保留共享运行", "Also request a stop for separate runs. Shared runs continue.")}
            </label>
          </>}
        <div className="cy-work-actions">
          <button type="button" disabled={busy || outdated || !canEdit || (confirm.type === "accept" && !canAccept)}
            className={`cy-btn cy-btn-sm ${confirm.type === "accept" ? "cy-btn-primary" : "cy-work-btn-danger"}`}
            onClick={() => void perform(confirm.type === "accept" ? "accept" : confirm.stopRun ? "stop_execution" : "stop")}>
            {confirm.type === "accept" ? t("确认通过", "Accept results") : t("确认停止", "Confirm stop")}
          </button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => setConfirm(null)}>
            {t("取消", "Cancel")}
          </button>
        </div>
      </div> : <div className="cy-work-actions">
        {unread && <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => void perform("ack")}>
          <IconCheck size={12}/>{t("已读", "Mark read")}
        </button>}
        {canAccept && <button type="button" className="cy-btn cy-btn-sm cy-btn-primary" disabled={busy}
          onClick={() => begin("accept")}>{t("确认验收", "Review results")}</button>}
        <button type="button" className="cy-btn cy-btn-sm" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <IconChevronUp size={12}/> : <IconChevronDown size={12}/>}{open ? t("收起", "Collapse") : t("详情", "Details")}
        </button>
        <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
          onClick={() => controls.onReply(reminderQuote(delivery ?? (stale ? initial : item)))}>
          <IconChat size={12}/>{t("回复", "Reply")}
        </button>
        {canEdit && <>
          <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={busy}
            onClick={() => void perform(item.muted ? "unmute" : "mute")}>
            {item.muted ? t("恢复弹窗", "Unmute") : t("静音", "Mute")}
          </button>
          <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={busy}
            onClick={() => begin("stop")}>{t("停止跟进", "Stop following")}</button>
        </>}
      </div>}
      {(error || outdated) && <p className="cy-work-error" role="alert">{error || staleMessage}</p>}
      {(receipt || (inline && initial.execution)) && <p role="status">{receipt || executionText(initial.execution, t)}</p>}
    </article>
  );
}

type Tab = "all" | "needs_user" | "unread" | "recurring" | "history";

export function FollowupSection({ controls }: { controls: ReminderControls }) {
  const { locale } = useI18n();
  const t: T = (zh, en) => locale === "zh-CN" ? zh : en;
  const [tab, setTab] = useState<Tab>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(6);
  const [notice, setNotice] = useState("");
  const [scope, setScope] = useState<ExportScope | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  async function saveSnapshot() {
    if (!scope || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      const [all, cards] = await Promise.all([listReminders(true), listDeliveries(true)]);
      const snapshot = followupSnapshot(all, cards, scope);
      const result = await desktopBridge.saveFollowupsFile(
        "Subwake-" + scope + "-" + snapshot.exported_at.slice(0, 10) + ".json", JSON.stringify(snapshot, null, 2)
      );
      if (!result.canceled) {
        setScope(null);
        setNotice(t("已导出", "Exported") + " " + snapshot.commitments.length + " " + t("项跟进与提醒。", "follow-ups and reminders."));
      }
    } catch (reason) {
      setSaveError(reminderError(reason));
    } finally {
      setSaving(false);
    }
  }
  const { items, deliveries, loading } = controls.overview;
  const active = useMemo(() => followupRows(items, deliveries, false), [items, deliveries]);
  const history = useMemo(() => followupRows(items, deliveries, true), [items, deliveries]);
  const requested = controls.deliveryJump;
  const currentIndex = requested ? active.findIndex(row => row.delivery?.seq === requested) : -1;
  const historyIndex = requested ? history.findIndex(row => row.delivery?.seq === requested) : -1;
  useEffect(() => {
    if (currentIndex < 0 && historyIndex < 0) return;
    setTab(historyIndex >= 0 ? "history" : "all");
    setQuery("");
    setLimit(n => Math.max(n, currentIndex + 1, historyIndex + 1));
  }, [requested, currentIndex, historyIndex]);
  const q = query.trim().toLocaleLowerCase();
  const filters = {
    all: active,
    unread: active.filter(row => row.delivery),
    needs_user: active.filter(row => row.item.state === "needs_user" && row.item.change_seq === (row.delivery?.change_seq ?? row.item.change_seq)),
    recurring: active.filter(row => row.item.kind === "recurring"),
    history,
  };
  const rows = filters[tab].filter(({ item, delivery }) => !q || [
    item.title, item.criteria, item.summary, item.scope_id, delivery?.title, delivery?.payload?.summary,
    item.scope_id && controls.projectName(item.scope_id),
    ...(item.dispatches?.map(entry => [entry.dispatch_id, entry.summary, entry.version].join(" ")) ?? []),
  ].some(text => text?.toLocaleLowerCase().includes(q)));
  const tabs: [Tab, string][] = [
    ["all", t("当前", "Current")],
    ["needs_user", t("等我决定", "Needs you")],
    ["unread", t("未读", "Unread")],
    ["recurring", t("周期", "Recurring")],
  ];
  const changeTab = (next: Tab) => { setTab(next); setLimit(6); setQuery(""); };
  return (
    <section className="cy-followups" aria-label={t("跟进", "Follow-ups")}>
      <header>
        <h2><IconLayers size={16}/>{t("跟进", "Follow-ups")}</h2>
        {controls.workCommitments && !controls.followupsReadonly && <button type="button" className="cy-btn cy-btn-sm" onClick={controls.onCreateWork}>
          <IconChat size={13}/>{t("交代工作", "New follow-up")}
        </button>}
        <button type="button" className="cy-btn cy-btn-sm cy-btn-ghost" aria-pressed={tab === "history"}
          onClick={() => changeTab(tab === "history" ? "all" : "history")}>
          <IconHistory size={13}/>{tab === "history" ? t("返回当前", "Current") : t("历史", "History")}
        </button>
        <button type="button" className="cy-icon-btn" title={t("导出跟进与提醒", "Export follow-ups and reminders")}
          aria-label={t("导出跟进与提醒", "Export follow-ups and reminders")} aria-expanded={scope != null}
          disabled={saving} onClick={() => { setScope(scope ? null : "current"); setSaveError(""); }}>
          <IconDownload size={16}/>
        </button>
      </header>
      {controls.followupsReadonly && <p className="cy-followup-note">
        {t("新增和改期已关闭。既有预约继续生效，可在这里查看、验收、停止或导出。",
          "New follow-ups and scheduling changes are disabled. Existing schedules still run. You can review, accept, stop or export them.")}
      </p>}
      {scope && <fieldset className="cy-followup-export" disabled={saving}>
        <legend>{t("导出跟进与提醒", "Export follow-ups and reminders")}</legend>
        <label><input type="radio" checked={scope === "current"} onChange={() => setScope("current")}/>
          {t("进行中、待决定和未读", "Open, pending decisions and unread")}
        </label>
        <label><input type="radio" checked={scope === "all"} onChange={() => setScope("all")}/>
          {t("全部，含历史", "All, including history")}
        </label>
        <p>{t("包含所有项目的标题、要求、状态和证据摘要。当前搜索不影响导出范围。",
          "Includes titles, criteria, status and evidence summaries across projects. Search filters do not apply.")}</p>
        <div className="cy-work-actions">
          <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" onClick={() => void saveSnapshot()}>
            {saving ? t("准备中…", "Preparing…") : t("保存 JSON", "Save JSON")}
          </button>
          <button type="button" className="cy-btn cy-btn-sm" onClick={() => setScope(null)}>{t("取消", "Cancel")}</button>
        </div>
        {saveError && <p className="cy-work-error" role="alert">{saveError}</p>}
      </fieldset>}
      {notice && <div className="cy-followup-note" role="status">
        <span>{notice}</span>
        <button type="button" className="cy-icon-btn" onClick={() => setNotice("")} aria-label={t("关闭提示", "Dismiss")}>
          <IconX size={14}/>
        </button>
      </div>}
      {(active.length > 1 || tab !== "all" || query) && <div className="cy-followup-filter">
        {tab !== "history" && <div role="group" aria-label={t("按状态筛选", "Filter by status")}>
          {tabs.map(([key, title]) => key === "all" || filters[key].length > 0 || tab === key ?
            <button type="button" key={key} aria-pressed={tab === key} onClick={() => changeTab(key)}>
              {title} <span>{filters[key].length}</span>
            </button> : null)}
        </div>}
        <label><IconSearch size={14}/><input type="search" value={query} aria-label={t("查找跟进", "Find follow-ups")}
          placeholder={t("标题、项目或版本", "Title, project or version")}
          onChange={event => { setQuery(event.target.value); setLimit(6); }}/></label>
      </div>}
      {!loading && rows.length === 0 && !controls.followupsReadonly && <p className="cy-work-muted">
        {q || (tab !== "all" && tab !== "history") ? t("没有匹配的事项。", "No matching items.")
          : tab === "history" ? t("暂无跟进历史。", "No follow-up history.")
          : t("可在总控说「等桌面包和报告都出来，帮我核对版本」。",
            "Try asking the coordinator to compare the build and report versions once both are ready.")}
      </p>}
      <div className="cy-followup-list">
        {rows.slice(0, limit).map(({ item, delivery }) =>
          <FollowupCard key={delivery ? "delivery-" + delivery.seq : item.id} controls={controls}
            initial={item} delivery={delivery} onNotice={setNotice}/>)}
      </div>
      {rows.length > limit && <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" onClick={() => setLimit(n => n + 12)}>
        {t("显示更多跟进", "Show more follow-ups")}
      </button>}
    </section>
  );
}
