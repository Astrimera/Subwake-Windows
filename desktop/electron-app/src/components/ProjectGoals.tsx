import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { makeRequestId } from "../lib/ipc";
import { v1Call } from "../lib/v1Client";
import type { LocalProject, SessionSummary } from "../types/protocol";
import { IconActivity, IconChevronRight, IconPlus, IconX } from "./Icons";
import "../styles/project-goals.css";

export type Goal = {
  id: string;
  project_id: string;
  manager: string;
  title: string;
  objective: string;
  scope: string;
  acceptance: string;
  checks: string[];
  artifacts: string[];
  source_chat?: string;
  origin_chat?: string | null;
  origin_message?: number | null;
  state: string;
  reason: string;
  summary: string;
  version: number;
  rev: number;
  epoch: number;
  priority: number;
  budget: number;
  rounds: number;
  token_budget: number;
  tokens_used: number;
  depth: number;
  due_at?: number;
  updated_at: number;
};
type Overview = { enabled: boolean; goals: Goal[] };
type Detail = {
  goal: Goal;
  tasks: [string, string, string, number, string][];
  events: [number, string, string, number][];
  evidence?: {
    check_results: { command: string; status: string }[];
    artifacts: { path: string; sha256: string }[];
  };
};
const closed = (g: Goal) => ["done", "stopped"].includes(g.state);
const overdue = (g: Goal) => !!g.due_at && g.due_at <= Date.now();
const scheduled = (g: Goal) => g.state === "waiting" || g.state === "deferred";
const attention = (g: Goal) =>
  overdue(g) ||
  ["dirty", "blocked", "needs_review", "deferred"].includes(g.state) ||
  (g.state === "working" && g.reason.includes("审批"));
const labels: Record<string, [string, string]> = {
  ready: ["待推进", "Queued"],
  deciding: ["核对进度", "Planning"],
  working: ["执行中", "Working"],
  checking: ["核验证据", "Verifying"],
  blocked: ["待处理", "Blocked"],
  dirty: ["结果待核对", "Reconcile"],
  needs_review: ["待验收", "Review"],
  deferred: ["复查未排入", "Not scheduled"],
  waiting: ["等候复查", "Scheduled"],
  decision: ["负责人安排", "Decision"],
  result: ["执行结果", "Result"],
  progress: ["进展", "Progress"],
  conflict: ["新指令", "New input"],
  failed: ["执行失败", "Failed"],
  cancelled: ["已取消", "Cancelled"],
  draining: ["等待旧任务停止", "Draining"],
  paused: ["已暂停", "Paused"],
  taken_over: ["已接管", "Taken over"],
  stopped: ["已停止", "Stopped"],
  done: ["已完成", "Complete"],
};
// Some state transitions persist the same note as the reason and summary.
// Keep the status badge, and surface only additional information below it.
function progressText(g: Goal, status: string, due: string, details = false) {
  const reason = g.reason.trim();
  const summary = g.summary?.trim();
  const repeated = (s: string) =>
    s === status || (status === labels[g.state]?.[1] && s === labels[g.state]?.[0]);
  const line = [repeated(reason) ? "" : reason, due].filter(Boolean).join(" · ");
  if (details && summary && summary !== reason && !repeated(summary)) {
    return <>{line}{line ? <p>{summary}</p> : summary}</>;
  }
  return line;
}

const lines = (s: string) =>
  s
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function useProjectGoals(supported: boolean, revision: number) {
  const [data, setData] = useState<Overview>({ enabled: false, goals: [] });
  const [error, setError] = useState("");
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const n = ++latest.current;
    try {
      const result = await v1Call<Overview>("GET", "/project-goals");
      if (latest.current === n) {
        setData(result);
        setError("");
      }
    } catch (e) {
      if (latest.current === n) setError(message(e));
    }
  }, []);
  useEffect(() => {
    if (!supported) {
      setData({ enabled: false, goals: [] });
      return;
    }
    const timer = setTimeout(() => void refresh(), 90);
    return () => {
      clearTimeout(timer);
      latest.current++;
    };
  }, [supported, revision, refresh]);
  return { ...data, error, refresh };
}

export function GoalReceipt({ goal, project, onOpen }: { goal: Goal; project: string; onOpen: () => void }) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const status = labels[goal.state]?.[zh ? 0 : 1] ?? goal.state;
  const count = goal.checks.length + goal.artifacts.length;
  const criteria =
    goal.acceptance ||
    (count ? (zh ? count + " 项客观检查" : count + " objective checks") : zh ? "由你验收" : "Manual review");
  return (
    <button type="button" className="cy-goal-receipt" onClick={onOpen}>
      <span className="cy-goal-receipt-meta">
        <IconActivity size={14} />
        {zh ? "项目跟进" : "Project goal"} · {project}
        <span className="cy-goal-state" data-attention={attention(goal)}>
          {status}
        </span>
      </span>
      <strong>{goal.title}</strong>
      <span>
        {progressText(goal, status, goal.due_at ? new Date(goal.due_at).toLocaleString(locale) : "")}
      </span>
      <small>
        {zh ? "验收" : "Acceptance"} · {criteria} · {zh ? "决策" : "Rounds"} {goal.rounds}/{goal.budget}
      </small>
      <span className="cy-goal-receipt-link">
        {zh ? "查看进度与证据" : "View progress and evidence"}
        <IconChevronRight size={14} />
      </span>
    </button>
  );
}

type Props = {
  feed: ReturnType<typeof useProjectGoals>;
  projects: LocalProject[];
  sessions: SessionSummary[];
  selectedSessionId: string | null;
  initial: string;
  initialGoal?: string;
  close: () => void;
  openChat: (id: string) => void;
  beginChat: (projectId: string) => void;
};

export function ProjectGoalsDialog({
  feed,
  projects,
  sessions,
  selectedSessionId,
  initial,
  initialGoal,
  beginChat,
  close,
  openChat,
}: Props) {
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const l = (a: string, b: string) => (zh ? a : b);
  const dialog = useRef<HTMLDialogElement>(null);
  const [pid, setPid] = useState(initial);
  const [selected, select] = useState(initialGoal ?? "");
  const [view, setView] = useState<"list" | "edit" | "details">(initialGoal ? "details" : "list");
  const [detail, setDetail] = useState<Detail>();
  const [editBase, setBase] = useState<Goal>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [stop, setStop] = useState(false);
  const [project, setProject] = useState("");
  const [filter, setFilter] = useState("open");
  const pendingRequest = useRef({ body: "", key: "" });
  const current =
    feed.goals.find((g) => g.id === selected) ?? (detail?.goal.id === selected ? detail.goal : undefined);
  const scoped = feed.goals.filter((g) => !pid || g.project_id === pid);
  const views: Record<string, (g: Goal) => boolean> = {
    open: (g) => !closed(g),
    attention,
    scheduled,
    overdue,
    closed,
  };
  const shown = scoped.filter(views[filter]);
  const taskStatus: Record<string, string> = {
    succeeded: "执行成功",
    failed: "执行失败",
    queued: "已排队",
    running: "执行中",
    cancelled: "已取消",
    waiting_approval: "等待审批",
    needs_recovery: "等待恢复",
    waiting_workers: "等待执行代理",
    passed: "通过",
    missing: "未执行",
    stale: "已过期",
  };
  const taskLabel = (s: string) => (zh ? (taskStatus[s] ?? s) : s);
  const projectName = (id: string) => projects.find((p) => p.id === id)?.label || "—";
  const status = (g: Goal) =>
    overdue(g) ? l("复查已到期", "Overdue") : (labels[g.state]?.[zh ? 0 : 1] ?? g.state);
  const time = (ms: number) =>
    new Date(ms).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (view !== "details" || !selected) return;
    const c = new AbortController();
    v1Call<Detail>("GET", "/project-goals/" + encodeURIComponent(selected), undefined, { signal: c.signal })
      .then((v) => {
        if (!c.signal.aborted) setDetail(v);
      })
      .catch((e) => {
        if (!c.signal.aborted) setError(message(e));
      });
    return () => c.abort();
  }, [view, selected, current?.rev, current?.summary]);
  function edit(g?: Goal) {
    setError("");
    setStop(false);
    setBase(g);
    setProject(
      g?.project_id ||
        pid ||
        sessions.find((s) => s.id === selectedSessionId)?.project_id ||
        projects[0]?.id ||
        "",
    );
    setView("edit");
  }
  function show(id: string) {
    setStop(false);
    setError("");
    select(id);
    setDetail(undefined);
    setView("details");
  }
  async function send(action: string, g?: Goal, fields: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(true);
    setError("");
    const args = { action, goal_id: g?.id, expected_rev: g?.rev, expected_epoch: g?.epoch, ...fields };
    const body = JSON.stringify(args);
    if (pendingRequest.current.body !== body) pendingRequest.current = { body, key: makeRequestId() };
    try {
      const res = await v1Call<{ goal: Goal }>("POST", "/project-goals", {
        ...args,
        request_id: pendingRequest.current.key,
      });
      pendingRequest.current = { body: "", key: "" };
      await feed.refresh();
      if (action === "priority") return;
      if (pid && pid !== res.goal.project_id) setPid(res.goal.project_id);
      setFilter(closed(res.goal) ? "closed" : "open");
      show(res.goal.id);
    } catch (e) {
      setError(message(e));
      void feed.refresh();
    } finally {
      setBusy(false);
    }
  }
  const go = (id: string) => {
    close();
    openChat(id);
  };
  const openCount = scoped.filter((g) => !closed(g)).length;
  const linked = sessions.filter((s) => s.project_id === project && !s.archived);
  return createPortal(
    <dialog
      ref={dialog}
      className="cy-modal cy-goals"
      aria-labelledby="goal-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header className="cy-modal-header">
        <h2 className="cy-modal-title" id="goal-title">
          <IconActivity size={18} />
          {l("项目跟进", "Project goals")}
        </h2>
        <button
          type="button"
          className="cy-btn cy-btn-icon"
          onClick={close}
          disabled={busy}
          aria-label={l("关闭", "Close")}
        >
          <IconX size={16} />
        </button>
      </header>
      {(error || feed.error) && <div role="alert">{error || feed.error}</div>}
      {!feed.enabled && !feed.error && (
        <div role="status">
          {l("自动跟进已关闭，已有记录仍可查看。", "Automation is off. Existing records remain available.")}
        </div>
      )}
      {view === "list" && (
        <>
          <div className="cy-goal-toolbar">
            <select aria-label={l("项目", "Project")} value={pid} onChange={(e) => setPid(e.target.value)}>
              <option value="">{l("全部项目", "All projects")}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => edit()}
              disabled={!feed.enabled || !projects.length}
            >
              <IconPlus size={14} />
              {l("填写表单", "Use form")}
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-primary cy-btn-sm"
              disabled={!feed.enabled || !projects.length}
              title={
                pid
                  ? l("在项目负责人对话中交办", "Open the project manager")
                  : l("在总控中交办一个或多个项目", "Ask the coordinator about one or more projects")
              }
              onClick={() => beginChat(pid)}
            >
              {l("聊天交办", "Assign in chat")}
            </button>
          </div>
          <div className="cy-goal-tabs">
            {[
              ["open", l("跟进中", "Open"), openCount],
              ["attention", l("待处理", "Needs attention"), scoped.filter(attention).length],
              ["scheduled", l("等复查", "Scheduled"), scoped.filter(scheduled).length],
              ["overdue", l("已到期", "Overdue"), scoped.filter(overdue).length],
              ["closed", l("已结束", "Closed"), scoped.length - openCount],
            ].map(([value, label, count]) => (
              <button
                type="button"
                key={value}
                aria-pressed={filter === value}
                onClick={() => setFilter(String(value))}
              >
                {label} <span>{count}</span>
              </button>
            ))}
          </div>
          <div className="cy-modal-body">
            {shown.map((g) => (
              <button type="button" className="cy-goal-row" key={g.id} onClick={() => show(g.id)}>
                <span className="cy-goal-project">{projectName(g.project_id)}</span>
                <span className="cy-goal-brief">
                  <strong>{g.title}</strong>
                  <small>
                    {progressText(g, status(g), g.due_at ? time(g.due_at) : "")}
                  </small>
                </span>
                <span className="cy-goal-state" data-attention={attention(g)}>
                  {status(g)}
                </span>
                <IconChevronRight size={14} />
              </button>
            ))}
            {!shown.length && (
              <div className="cy-goal-empty">
                {filter === "open"
                  ? l("交代一次目标，负责人会跟进到验收。", "Assign a goal to follow through to review.")
                  : l("暂无记录", "No entries")}
              </div>
            )}
          </div>
        </>
      )}
      {view === "edit" && (
        <form
          className="cy-goal-form"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const field = (name: string) => String(data.get(name) || "").trim();
            void send(editBase ? "revise" : "create", editBase, {
              project_id: project,
              title: field("title"),
              objective: field("objective"),
              scope: field("scope"),
              source_chat: editBase?.source_chat || field("source_chat") || undefined,
              checks: lines(field("checks")),
              artifacts: lines(field("artifacts")),
              acceptance: field("acceptance"),
              priority: Number(field("priority")),
              budget: Number(field("budget")),
              token_budget: Number(field("token_budget")),
            });
          }}
        >
          <div className="cy-modal-body">
            <label>
              {l("负责项目", "Project")}
              <select
                required
                disabled={!!editBase}
                value={project}
                onChange={(e) => setProject(e.target.value)}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {l("目标名称", "Goal")}
              <input
                name="title"
                autoFocus
                maxLength={160}
                required
                defaultValue={editBase?.title}
                placeholder={l("例如，修复升级后无法启动的问题", "Fix launch after upgrade")}
              />
            </label>
            <label>
              {l("希望负责人跟进到哪一步？", "What should the manager deliver?")}
              <textarea
                name="objective"
                defaultValue={editBase?.objective}
                required
                maxLength={12000}
                rows={3}
                placeholder={l("写清期望结果和需要遵守的限制", "Describe the outcome and constraints")}
              />
            </label>
            <label>
              {l("工作范围", "Scope")}
              <input
                name="scope"
                maxLength={1000}
                defaultValue={editBase?.scope}
                placeholder={l(
                  "涉及的目录或模块，用逗号分隔",
                  "Relevant folders or modules, separated by commas",
                )}
              />
            </label>
            {!editBase && linked.length > 0 && (
              <label>
                {l("参考对话", "Reference chat")}
                <select key={project} name="source_chat">
                  <option value="">{l("不关联", "None")}</option>
                  {linked.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              {l("人工验收要求", "Manual acceptance")}
              <input
                name="acceptance"
                defaultValue={editBase?.acceptance}
                maxLength={3000}
                placeholder={l("填写后交给你验收", "Enter a condition for manual review")}
              />
            </label>
            <details open={!!(editBase?.checks.length || editBase?.artifacts.length)}>
              <summary>{l("自动验收与运行预算", "Automatic checks and budget")}</summary>
              <p>
                {l(
                  "未填人工要求时，只有下列检查及交付物全部通过才能自动完成。全部留空则交给你验收。",
                  "Without manual requirements, all registered checks and files must pass. Leave everything blank for manual review.",
                )}
              </p>
              <label>
                {l("验收命令，每行一条", "Acceptance commands, one per line")}
                <textarea name="checks" defaultValue={editBase?.checks.join("\n")} rows={2} />
              </label>
              <label>
                {l("交付物相对路径，每行一个", "Deliverable paths, one per line")}
                <textarea name="artifacts" defaultValue={editBase?.artifacts.join("\n")} rows={2} />
              </label>
              <label>
                {l("负责人决策轮数上限", "Decision limit")}
                <input
                  name="budget"
                  type="number"
                  defaultValue={editBase?.budget ?? 12}
                  min={1}
                  max={64}
                  required
                />
              </label>
              <label>
                {l("模型用量上限（Token）", "Model token limit")}
                <input
                  name="token_budget"
                  type="number"
                  defaultValue={editBase?.token_budget ?? 1000000}
                  min={1000}
                  max={100000000}
                  required
                />
              </label>
              <p>
                {l(
                  "合计负责人和执行任务的用量。每次模型返回后按其报告结算，达到上限后停止续办。",
                  "Includes manager and worker usage. The limit is checked after each model response, using reported usage.",
                )}
              </p>
              <label>
                {l("优先级", "Priority")}
                <select name="priority" defaultValue={editBase?.priority ?? 0}>
                  <option value="2">{l("高", "High")}</option>
                  <option value="1">{l("较高", "Above normal")}</option>
                  <option value="0">{l("普通", "Normal")}</option>
                  <option value="-1">{l("较低", "Below normal")}</option>
                  <option value="-2">{l("低", "Low")}</option>
                </select>
              </label>
            </details>
          </div>
          <footer className="cy-modal-footer">
            <button
              type="button"
              className="cy-btn"
              disabled={busy}
              onClick={() => setView(editBase ? "details" : "list")}
            >
              {l("取消", "Cancel")}
            </button>
            <button className="cy-btn cy-btn-primary" disabled={busy || !feed.enabled}>
              {editBase ? l("保存并重新核对", "Save and reassess") : l("开始跟进", "Start tracking")}
            </button>
          </footer>
        </form>
      )}
      {view === "details" && (
        <>
          <div className="cy-goal-toolbar">
            <button
              className="cy-btn cy-btn-sm"
              type="button"
              disabled={busy}
              onClick={() => {
                if (current && closed(current)) setFilter("closed");
                setView("list");
                setError("");
              }}
            >
              {l("返回总览", "Back to overview")}
            </button>
            {current && (
              <button className="cy-btn cy-btn-sm" type="button" onClick={() => go(current.manager)}>
                {l("打开负责人对话", "Open manager")}
              </button>
            )}
          </div>
          {!current && !error && (
            <div className="cy-modal-body" role="status">
              {l("正在读取跟进记录…", "Loading goal…")}
            </div>
          )}
          {current && (
            <div className="cy-modal-body cy-goal-detail">
              <div className="cy-goal-heading">
                <h3>{current.title}</h3>
                {!closed(current) && feed.enabled && !["draining", "dirty"].includes(current.state) && (
                  <select
                    className="cy-goal-priority"
                    aria-label={l("调整优先级", "Change priority")}
                    disabled={busy}
                    value={current.priority}
                    onChange={(e) => void send("priority", current, { priority: Number(e.target.value) })}
                  >
                    <option value="2">{l("高优先级", "High priority")}</option>
                    <option value="1">{l("较高优先级", "Above normal")}</option>
                    <option value="0">{l("普通优先级", "Normal priority")}</option>
                    <option value="-1">{l("较低优先级", "Below normal")}</option>
                    <option value="-2">{l("低优先级", "Low priority")}</option>
                  </select>
                )}
                <span className="cy-goal-state" data-attention={attention(current)}>
                  {status(current)}
                </span>
              </div>
              <small>
                {projectName(current.project_id)} · v{current.version} · {l("决策", "Rounds")}{" "}
                {current.rounds}/{current.budget} · {current.tokens_used.toLocaleString(locale)}/
                {current.token_budget.toLocaleString(locale)} Token · {time(current.updated_at)}
              </small>
              <p>{current.objective}</p>
              {current.scope && (
                <p>
                  {l("范围", "Scope")} · {current.scope}
                </p>
              )}
              <div className="cy-goal-next">
                {progressText(current, status(current), current.due_at ? time(current.due_at) : "", true)}
              </div>
              {current.acceptance && (
                <p>
                  {l("验收", "Acceptance")} · {current.acceptance}
                </p>
              )}
              {!detail?.evidence &&
                current.checks.map((command, i) => (
                  <code key={i}>
                    {l("验收命令", "Check")} · {command}
                  </code>
                ))}
              {current.artifacts
                .filter((path) => !detail?.evidence?.artifacts.some((a) => a.path === path))
                .map((path, i) => (
                  <code key={i}>
                    {l("待交付", "Expected")} · {path}
                  </code>
                ))}
              {detail?.goal.id === current.id && detail.goal.epoch === current.epoch && (
                <>
                  {detail.tasks.length > 0 && <h4>{l("执行与证据", "Work and evidence")}</h4>}
                  {detail.tasks.map(([id, , chat, epoch, state]) => (
                    <button type="button" className="cy-btn cy-btn-sm" key={id} onClick={() => go(chat)}>
                      {l("查看任务", "Inspect task")} {id.slice(0, 7)} · {taskLabel(state)}
                      {epoch !== current.epoch && l(" · 历史", " · Previous")}
                    </button>
                  ))}
                  {detail.evidence?.check_results.map((r, i) => (
                    <code key={i}>
                      {taskLabel(r.status)} · {r.command}
                    </code>
                  ))}
                  {detail.evidence?.artifacts.map((a) => (
                    <code key={a.sha256 + a.path}>
                      {a.path} · {a.sha256.slice(0, 12)}
                    </code>
                  ))}
                  <details>
                    <summary>{l("跟进记录", "Timeline")}</summary>
                    {detail.events.map(([epoch, kind, text, ts], i) => (
                      <p key={i}>
                        <small>
                          {time(ts)} · {labels[kind]?.[zh ? 0 : 1] ?? kind}{" "}
                          {epoch !== current.epoch && l(" · 历史", " · Previous")}
                        </small>
                        <br />
                        {text}
                      </p>
                    ))}
                  </details>
                </>
              )}
            </div>
          )}
          {current && !closed(current) && (
            <footer className="cy-modal-footer">
              {stop ? (
                <>
                  <button type="button" className="cy-btn" disabled={busy} onClick={() => setStop(false)}>
                    {l("返回", "Back")}
                  </button>
                  <button
                    type="button"
                    className="cy-btn"
                    disabled={busy}
                    onClick={() => void send("stop", current)}
                  >
                    {l("只停止跟进", "Stop tracking only")}
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-danger"
                    disabled={busy}
                    onClick={() => void send("stop", current, { cancel_running: true })}
                  >
                    {l("同时取消在途任务", "Cancel running work too")}
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="cy-btn" disabled={busy} onClick={() => setStop(true)}>
                    {l("停止跟进", "Stop")}
                  </button>
                  {current.state !== "draining" && (
                    <>
                      {current.state === "dirty" ? (
                        <button
                          type="button"
                          className="cy-btn cy-btn-primary"
                          disabled={busy}
                          onClick={() => void send("reconciled", current)}
                        >
                          {l("已核对结果，继续", "Reconciled, continue")}
                        </button>
                      ) : current.state === "taken_over" ? (
                        <button
                          type="button"
                          className="cy-btn cy-btn-primary"
                          disabled={busy}
                          onClick={() => void send("resume", current)}
                        >
                          {l("交回负责人", "Hand back")}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="cy-btn"
                            disabled={busy}
                            onClick={() => edit(current)}
                          >
                            {l("改目标", "Edit goal")}
                          </button>
                          <button
                            type="button"
                            className="cy-btn"
                            disabled={busy}
                            onClick={() => void send("take_over", current)}
                          >
                            {l("我接管", "Take over")}
                          </button>
                          {current.state === "needs_review" ? (
                            <button
                              type="button"
                              className="cy-btn cy-btn-primary"
                              disabled={busy}
                              onClick={() => void send("accept", current)}
                            >
                              {l("验收通过", "Accept")}
                            </button>
                          ) : ["paused", "blocked"].includes(current.state) ? (
                            <button
                              type="button"
                              className="cy-btn cy-btn-primary"
                              disabled={busy}
                              onClick={() => void send("resume", current)}
                            >
                              {l("恢复跟进", "Resume")}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="cy-btn"
                              disabled={busy}
                              onClick={() => void send("pause", current)}
                            >
                              {l("暂停", "Pause")}
                            </button>
                          )}
                        </>
                      )}
                    </>
                  )}
                </>
              )}
            </footer>
          )}
        </>
      )}
    </dialog>,
    document.body,
  );
}
export const goalCounts = (goals: Goal[], projectId?: string) => {
  const relevant = goals.filter((g) => !closed(g) && (!projectId || projectId === g.project_id));
  return { open: relevant.length, pending: relevant.filter(attention).length };
};
