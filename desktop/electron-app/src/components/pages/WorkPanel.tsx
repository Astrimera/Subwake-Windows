import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { desktopBridge, makeRequestId } from "../../lib/ipc";
import {
  initialWorkTrigger, planWithLocalTime, workApi,
  type MemoryDraft, type MemoryKind, type Responsibility, type ResponsibilityView,
  type WorkMemory, type WorkPlan, type WorkProposal, type WorkRun, type WorkSkillDraft, type WorkTrigger,
} from "../../lib/responsibilities";
import type { V1Approval, V1Chat, V1Model, V1Project } from "../../types/protocol";
import { CustomSelect } from "../CustomSelect";
import { IconChat, IconPlus, IconX } from "../Icons";

const en = {
  work: "Responsibilities", memory: "Long-term memory",
  throughChat: "Plan in chat", manualCreate: "Create manually",
  plan: "Confirm the responsibility", editPlan: "Edit responsibility", name: "Name",
  objective: "Objective", deliverable: "Expected deliverable", deliverableDefault: "Report the conclusion, supporting evidence, and any decisions I need to make.",
  project: "Project", pickProject: "Choose folder", noProject: "No project", trigger: "Trigger",
  manual: "Run manually", interval: "Repeat at an interval", calendar: "On selected days", github: "GitHub branch changes",
  minutes: "Minutes between runs", time: "Time", days: "Days", timezone: "UTC offset", owner: "Repository owner", repository: "Repository name",
  branch: "Branch", poll: "Minutes between checks", githubHelp: "Subwake records the current commit on the first check. A new branch head starts a run.",
  model: "Model", defaultModel: "Backend default", effort: "Reasoning effort", defaultEffort: "Model default",
  accept: "Create responsibility", save: "Save changes", cancel: "Cancel", dismiss: "Dismiss",
  ongoing: "In progress", waiting: "Needs your attention", delivered: "Delivered", empty: "None",
  paused: "Paused", planned: "Scheduled", ready: "Ready", active: "Running", failed: "Failed", stopped: "Stopped",
  next: "Next check", open: "Open conversation", openResult: "Open result", openSource: "Open source",
  run: "Run once", pause: "Pause triggers", resume: "Resume triggers", edit: "Edit", note: "Update instructions",
  more: "More", history: "Recent runs", pendingApproval: "Approval requested", pendingQuestion: "Question from Subwake",
  noteTitle: "Update this responsibility", noteHint: "Applies to upcoming model steps and runs for this responsibility.",
  notePlaceholder: "This week, follow backend changes only.", noteExpiry: "Apply until", autoExpiry: "Use the time in the instruction",
  weekExpiry: "End of this week", permanent: "Until I change it", noteSaved: "Instructions saved",
  saveSkill: "Save as Skill", skillTitle: "Save the completed workflow as a Skill",
  skillName: "Skill name", skillDescription: "Description", skillSteps: "Reusable steps and checks", skillSaved: "Skill added to the catalog",
  addMemory: "Add memory", memoryType: "Type", preference: "Preference", decision: "Project decision",
  procedure: "Verified workflow", adjustment: "Responsibility instruction", memoryText: "What should Subwake remember?",
  source: "Source", manualSource: "Entered by the user", allProjects: "Global", thisChat: "This conversation",
  expires: "Expires", removeMemory: "Forget", confirmForget: "Forget this memory?", expired: "Expired",
  saved: "Saved", loading: "Loading…",
  sourceConversation: "Source conversation", noSourceConversation: "No conversation linked",
  completedResult: "Completed run",
};
type Copy = typeof en;
const zh: Copy = {
  work: "长期事项", memory: "长期记忆",
  throughChat: "在对话中安排", manualCreate: "手动新建",
  plan: "确认长期事项", editPlan: "编辑长期事项", name: "名称",
  objective: "目标", deliverable: "交付要求", deliverableDefault: "给出结论、支持证据和需要我决定的事项。",
  project: "项目", pickProject: "选择文件夹", noProject: "不关联项目", trigger: "触发方式",
  manual: "手动运行", interval: "按间隔重复", calendar: "按星期和时间", github: "GitHub 分支更新",
  minutes: "运行间隔（分钟）", time: "时间", days: "每周运行日", timezone: "UTC 偏移", owner: "仓库所有者", repository: "仓库名",
  branch: "分支", poll: "检查间隔（分钟）", githubHelp: "首次检查记录当前提交，分支出现新提交时才开始运行。",
  model: "模型", defaultModel: "后端默认模型", effort: "思考等级", defaultEffort: "模型默认",
  accept: "创建事项", save: "保存修改", cancel: "取消", dismiss: "关闭",
  ongoing: "进行中", waiting: "等你确认", delivered: "已交付", empty: "暂无",
  paused: "已暂停", planned: "已安排", ready: "待运行", active: "正在运行", failed: "失败", stopped: "已停止",
  next: "下次检查", open: "打开会话", openResult: "打开结果", openSource: "查看来源",
  run: "运行一次", pause: "暂停后续触发", resume: "恢复触发", edit: "编辑", note: "补充要求",
  more: "更多", history: "最近的运行", pendingApproval: "需要批准", pendingQuestion: "Subwake 有问题要问",
  noteTitle: "补充这个事项的要求", noteHint: "新要求会用于这个事项接下来的模型步骤和运行。",
  notePlaceholder: "这周只看后端。", noteExpiry: "生效期限", autoExpiry: "按这句话里的期限",
  weekExpiry: "仅本周", permanent: "持续到我修改", noteSaved: "已保存补充要求",
  saveSkill: "存为 Skill", skillTitle: "将完成的流程存为 Skill",
  skillName: "Skill 名称", skillDescription: "描述", skillSteps: "可复用的步骤和检查", skillSaved: "已加入技能目录",
  addMemory: "添加记忆", memoryType: "类型", preference: "个人偏好", decision: "项目决策",
  procedure: "已验证流程", adjustment: "事项要求", memoryText: "希望 Subwake 记住什么？",
  source: "来源", manualSource: "用户手动录入", allProjects: "全局", thisChat: "当前对话",
  expires: "到期时间", removeMemory: "忘记", confirmForget: "忘记这条记忆？", expired: "已过期",
  saved: "已保存", loading: "正在加载…",
  sourceConversation: "来源会话", noSourceConversation: "未关联会话",
  completedResult: "已完成的运行",
};

type Editor =
  | { type: "plan"; item?: ResponsibilityView; key: string; projectId: string; plan: WorkPlan }
  | { type: "note"; item: ResponsibilityView; key: string; text: string; expiry: "auto" | "week" | "ongoing" }
  | { type: "skill"; itemId: string; result: string | null; draft: WorkSkillDraft }
  | { type: "memory"; id?: string; key: string; draft: MemoryDraft };

export type WorkPanelTab = "work" | "memory";

interface Props {
  tab: WorkPanelTab;
  coordinatorName?: string | null;
  memoryChat?: Pick<V1Chat, "id" | "project_id">;
  proposal?: WorkProposal;
  items: ResponsibilityView[];
  workLoading: boolean;
  workError: string;
  projects: V1Project[];
  models: V1Model[];
  approvals: V1Approval[];
  chats: V1Chat[];
  onPickProject: () => Promise<string | undefined>;
  onOpenChat: (id: string) => void;
  onClose: () => void;
  onPlanInChat?: () => void;
  onCreated: (item: Responsibility) => void;
  onRefreshWork: () => void;
}

function Field({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return <label className={wide ? "cy-work-field is-wide" : "cy-work-field"}><span>{label}</span>{children}</label>;
}

function TriggerEditor({ value, change, copy, chinese }: {
  value: WorkTrigger;
  change: (trigger: WorkTrigger) => void;
  copy: Copy;
  chinese: boolean;
}) {
  const display = {
    manual: copy.manual, interval: copy.interval, calendar: copy.calendar, github: copy.github,
  };
  return (
    <>
      <Field label={copy.trigger}>
        <CustomSelect
          value={value.kind}
          ariaLabel={copy.trigger}
          options={Object.entries(display).map(([kind, label]) => ({ value: kind, label }))}
          onChange={(val) => change(initialWorkTrigger(val as WorkTrigger["kind"]))}
        />
      </Field>
      {value.kind === "interval" && (
        <Field label={copy.minutes}><input required type="number" min={1} max={1440}
          value={value.minutes} onChange={(e) => change({ ...value, minutes: Number(e.target.value) })} /></Field>
      )}
      {value.kind === "calendar" && (
        <>
          <Field label={copy.time}>
            <input required type="time" value={`${String(value.hour).padStart(2,"0")}:${String(value.minute).padStart(2,"0")}`}
              onChange={(e) => {
                const [hour, minute] = e.target.value.split(":").map(Number);
                if (Number.isFinite(hour) && Number.isFinite(minute)) change({ ...value, hour, minute });
              }} />
          </Field>
          <Field label={`${copy.timezone} (${chinese ? "分钟" : "minutes"})`}>
            <input required type="number" min={-840} max={840} value={value.offset_minutes}
              onChange={(e) => change({ ...value, offset_minutes: Number(e.target.value) })} />
          </Field>
          <fieldset className="cy-work-days is-wide">
            <legend>{copy.days}</legend>
            {(chinese ? ["周日","周一","周二","周三","周四","周五","周六"] : ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"]).map((day, idx) => (
              <label key={day}><input type="checkbox" checked={value.days.includes(idx)} onChange={(e) => change({
                ...value,
                days: e.target.checked ? [...value.days, idx].sort() : value.days.filter((d) => d !== idx),
              })} />{day}</label>
            ))}
          </fieldset>
        </>
      )}
      {value.kind === "github" && (
        <>
          <Field label={copy.owner}>
            <input required value={value.owner} onChange={(e) => change({ ...value, owner: e.target.value.trim() })} />
          </Field>
          <Field label={copy.repository}>
            <input required value={value.repo} onChange={(e) => change({ ...value, repo: e.target.value.trim() })} />
          </Field>
          <Field label={copy.branch}><input required value={value.branch} onChange={(e) => change({ ...value, branch: e.target.value })} /></Field>
          <Field label={copy.poll}><input required type="number" min={5} max={1440} value={value.minutes}
            onChange={(e) => change({ ...value, minutes: Number(e.target.value) })} /></Field>
          <p className="cy-work-muted is-wide">{copy.githubHelp}</p>
        </>
      )}
    </>
  );
}

const liveStates = new Set(["queued", "running", "waiting_approval", "waiting_workers", "needs_recovery"]);
const attentionStates = new Set(["waiting_approval", "needs_recovery", "failed"]);

function statusOf(item: ResponsibilityView, copy: Copy) {
  const latest = item.runs[0];
  if (latest?.run_state === "waiting_approval" || latest?.run_state === "needs_recovery") return copy.waiting;
  if (latest?.run_state && liveStates.has(latest.run_state)) return copy.active;
  if (item.last_error || latest?.error || latest?.run_state === "failed") return copy.failed;
  if (item.paused) return copy.paused;
  if (latest?.run_state === "succeeded") return copy.delivered;
  if (latest?.run_state === "cancelled") return copy.stopped;
  return item.next_at ? copy.planned : copy.ready;
}

function endOfWeek() {
  const date = new Date();
  date.setDate(date.getDate() + 7 - ((date.getDay() + 6) % 7));
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function displayError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': Error: /, "");
}

function localDateInput(milliseconds: number | null) {
  if (milliseconds === null) return "";
  const date = new Date(milliseconds);
  if (!Number.isFinite(date.getTime())) return "";
  const local = new Date(milliseconds - date.getTimezoneOffset() * 60_000);
  return Number.isFinite(local.getTime()) ? local.toISOString().slice(0, 16) : "";
}

export function WorkPanel({
  tab, coordinatorName = null, memoryChat, proposal, items, workLoading, workError, projects, models, approvals, chats,
  onPickProject, onOpenChat, onClose, onPlanInChat, onCreated, onRefreshWork,
}: Props) {
  const { locale } = useI18n();
  const chinese = locale === "zh-CN";
  const displayName = coordinatorName?.trim() || "Subwake";
  const baseCopy = chinese ? zh : en;
  const copy: Copy =
    displayName === "Subwake"
      ? baseCopy
      : {
          ...baseCopy,
          pendingQuestion: chinese
            ? `${displayName} 有问题要问`
            : `Question from ${displayName}`,
          memoryText: chinese
            ? `希望 ${displayName} 记住什么？`
            : `What should ${displayName} remember?`,
          githubHelp: chinese
            ? baseCopy.githubHelp
            : `${displayName} records the current commit on the first check. A new branch head starts a run.`,
        };
  const [memories, setMemories] = useState<WorkMemory[]>([]);
  const [editor, setEditor] = useState<Editor | null>(() => proposal ? {
    type: "plan", key: proposal.request_id, projectId: proposal.project_id || "", plan: planWithLocalTime(proposal),
  } : null);
  const [busy, setBusy] = useState(false);
  const [memoryLoading, setMemoryLoading] = useState(tab === "memory");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const requestSeq = useRef(0);
  const editorRef = useRef<HTMLFormElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const activeEditor = editor?.type;
  const manualKeys = useRef(new Map<string, string>());
  const clock = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const projectTitle = (id: string | null) => projects.find((project) => project.id === id)?.title || copy.allProjects;
  const memoryChatId = memoryChat?.id;

  const refreshMemory = useCallback(async () => {
    const seq = ++requestSeq.current;
    try {
      const memory = await workApi.memories(memoryChatId);
      if (seq === requestSeq.current) setMemories(memory.items);
    } catch (failure) {
      if (seq === requestSeq.current) setError(displayError(failure));
    } finally {
      if (seq === requestSeq.current) setMemoryLoading(false);
    }
  }, [memoryChatId]);

  useEffect(() => {
    headingRef.current?.focus();
    if (tab !== "memory") return;
    void refreshMemory();
    const off = desktopBridge.onV1Event((event) => {
      if (event.kind === "work.memory_changed") void refreshMemory();
    });
    return () => {
      requestSeq.current += 1;
      off();
    };
  }, [refreshMemory, tab]);

  useEffect(() => {
    if (activeEditor) editorRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeEditor]);

  async function perform(action: () => Promise<void>, message = "") {
    setBusy(true);
    setFeedback("");
    setError("");
    try {
      await action();
      if (message) setFeedback(message);
    } catch (failure) {
      setError(displayError(failure));
    } finally {
      setBusy(false);
      if (tab === "memory") void refreshMemory();
      else onRefreshWork();
    }
  }

  function beginManualPlan() {
    setEditor({
      type: "plan", key: makeRequestId(),
      projectId: "",
      plan: { title: "", objective: "", deliverable: copy.deliverableDefault,
        trigger: { kind: "manual" }, model_id: null, effort: null },
    });
  }

  function addMemory() {
    setEditor({
      type: "memory", key: makeRequestId(),
      draft: { kind: "preference", text: "", source: copy.manualSource, project_id: memoryChat?.project_id || null,
        responsibility_id: null, source_chat_id: memoryChatId || null, source_run_id: null, expires_at: null,
        scope_chat_id: memoryChat?.project_id ? null : memoryChatId || null },
    });
  }

  async function saveEditor() {
    if (!editor) return;
    const form = editor;
    await perform(async () => {
      switch (form.type) {
        case "plan":
          if (form.item) await workApi.update(form.item, { plan: form.plan });
          else {
            onCreated(await workApi.create(form.key, form.projectId || null, form.plan));
          }
          break;
        case "note": {
          const isWeek = form.expiry === "week" ||
            (form.expiry === "auto" && /本周|这周|this week/i.test(form.text));
          await workApi.note(form.item.id, form.key, form.text.trim(), isWeek ? endOfWeek() : null);
          break;
        }
        case "skill":
          await workApi.saveSkill(form.itemId, form.draft);
          break;
        case "memory":
          if (form.id) await workApi.editMemory(form.id, form.draft);
          else await workApi.remember(form.key, form.draft);
          break;
      }
      setEditor(null);
      headingRef.current?.focus();
    }, form.type === "skill" ? copy.skillSaved : form.type === "note" ? copy.noteSaved : copy.saved);
  }

  function startSkill(item: ResponsibilityView, run: WorkRun) {
    if (!run.run_id) return;
    setEditor({
      type: "skill", itemId: item.id, result: run.result,
      draft: {
        run_id: run.run_id,
        name: `subwake-work-${item.id.slice(0, 8)}`,
        description: item.plan.title,
        instructions: `# ${item.plan.title}\n\n${item.plan.objective}\n\n## ${copy.deliverable}\n\n${item.plan.deliverable}`,
      },
    });
  }

  const grouped = { ongoing: [] as ResponsibilityView[], waiting: [] as ResponsibilityView[], delivered: [] as ResponsibilityView[] };
  for (const item of items) {
    const latest = item.runs[0];
    if (item.last_error || latest?.error || (latest?.run_state && attentionStates.has(latest.run_state))) grouped.waiting.push(item);
    else if (latest?.run_state === "succeeded") grouped.delivered.push(item);
    else grouped.ongoing.push(item);
  }

  function card(item: ResponsibilityView) {
    const latest = item.runs[0];
    const successful = item.runs.find((entry) => entry.run_state === "succeeded" && entry.run_id);
    return (
      <article className="cy-work-card" key={item.id}>
        <header>
          <h3>{item.plan.title}</h3>
          <span className="cy-work-status">{statusOf(item, copy)}</span>
        </header>
        <p className="cy-work-muted">{item.project_id ? projectTitle(item.project_id) : copy.noProject}{item.next_at ? ` · ${copy.next} ${clock.format(item.next_at)}` : ""}</p>
        {(item.last_error || latest?.error) && <p className="cy-work-error">{item.last_error || latest?.error}</p>}
        {latest?.result ? <p className="cy-work-result">{latest.result}</p> : <p className="cy-work-result">{item.plan.objective}</p>}
        <div className="cy-work-actions">
          <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(item.chat_id)}>
            {latest?.result ? copy.openResult : copy.open}
          </button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy || Boolean(latest?.run_state && liveStates.has(latest.run_state))}
            onClick={() => void perform(async () => {
              const key = manualKeys.current.get(item.id) || makeRequestId();
              manualKeys.current.set(item.id, key);
              await workApi.run(item.id, key);
              manualKeys.current.delete(item.id);
            })}>{copy.run}</button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() =>
            setEditor({ type: "note", item, key: makeRequestId(), text: "", expiry: "auto" })}>{copy.note}</button>
        </div>
        <details className="cy-work-details">
          <summary>{copy.more}</summary>
          <div className="cy-work-actions">
            <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
              onClick={() => void perform(async () => { await workApi.update(item, { paused: !item.paused }); }, copy.saved)}>
              {item.paused ? copy.resume : copy.pause}
            </button>
            <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() =>
              setEditor({ type: "plan", item, key: makeRequestId(), projectId: item.project_id || "", plan: item.plan })}>{copy.edit}</button>
            {successful?.run_id && <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
              onClick={() => startSkill(item, successful)}>{copy.saveSkill}</button>}
          </div>
          {item.runs.length > 0 && <ul className="cy-work-history" aria-label={copy.history}>
            {item.runs.map((entry) => <li key={entry.seq}>
              <span>{clock.format(entry.created_at)} · {entry.run_state === "succeeded" ? copy.delivered
                : entry.error ? copy.failed : entry.run_state === "cancelled" ? copy.stopped : copy.active}</span>
              {entry.source_url && <a href={entry.source_url} onClick={(event) => {
                event.preventDefault();
                void desktopBridge.openExternal(entry.source_url!).catch((failure) => setError(displayError(failure)));
              }}>{copy.openSource}</a>}
            </li>)}
          </ul>}
        </details>
      </article>
    );
  }

  return (
    <aside className="cy-work-panel" id="cy-coordinator-work-panel" aria-labelledby="cy-work-heading"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}>
      <header className="cy-work-header">
        <h2 ref={headingRef} id="cy-work-heading" tabIndex={-1}>{copy[tab]}</h2>
        <button type="button" className="cy-icon-btn" onClick={onClose} aria-label={copy.dismiss} title={copy.dismiss}>
          <IconX size={16} />
        </button>
      </header>
      <div className="cy-work-inner">
        {(error || (tab === "work" && workError)) && <div className="cy-work-banner cy-work-error" role="alert">
          <span>{error || workError}</span>
          {error && <button type="button" className="cy-btn cy-btn-sm" onClick={() => setError("")}>{copy.dismiss}</button>}
        </div>}
        {feedback && <p className="cy-work-feedback" role="status">{feedback}</p>}
        {(tab === "work" ? workLoading : memoryLoading) && <p role="status" className="cy-work-muted">{copy.loading}</p>}

        {tab === "work" && !editor && <div className="cy-work-actions cy-work-panel-actions">
          {onPlanInChat && <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" onClick={onPlanInChat}>
            <IconChat size={14} />{copy.throughChat}
          </button>}
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={beginManualPlan}>
            <IconPlus size={14} />{copy.manualCreate}
          </button>
        </div>}
        {tab === "memory" && !editor && <div className="cy-work-actions cy-work-panel-actions">
          <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" disabled={busy} onClick={addMemory}>
            <IconPlus size={14} />{copy.addMemory}
          </button>
        </div>}

        {editor && <form ref={editorRef} className="cy-work-editor" onSubmit={(e) => { e.preventDefault(); void saveEditor(); }}>
          <h2>{editor.type === "plan" ? (editor.item ? copy.editPlan : copy.plan)
            : editor.type === "note" ? copy.noteTitle : editor.type === "skill" ? copy.skillTitle : copy.memory}</h2>
          {editor.type === "plan" && <>
            <Field label={copy.name}><input required maxLength={180} value={editor.plan.title}
              onChange={(e) => setEditor({ ...editor, plan: { ...editor.plan, title: e.target.value } })} /></Field>
            <div className="cy-work-project-picker">
              <Field label={copy.project}><CustomSelect value={editor.projectId} disabled={Boolean(editor.item)}
                ariaLabel={copy.project}
                options={[
                  { value: "", label: copy.noProject },
                  ...projects.map((project) => ({ value: project.id, label: project.title })),
                ]}
                onChange={(val) => setEditor({ ...editor, projectId: val })} /></Field>
              {!editor.item && <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
                onClick={() => void perform(async () => {
                  const projectId = await onPickProject();
                  if (projectId) setEditor((current) => current?.type === "plan" ? { ...current, projectId } : current);
                })}>{copy.pickProject}</button>}
            </div>
            <Field label={copy.objective} wide><textarea required rows={4} maxLength={1400} value={editor.plan.objective}
              onChange={(e) => setEditor({ ...editor, plan: { ...editor.plan, objective: e.target.value } })} /></Field>
            <Field label={copy.deliverable} wide><textarea required rows={2} maxLength={600} value={editor.plan.deliverable}
              onChange={(e) => setEditor({ ...editor, plan: { ...editor.plan, deliverable: e.target.value } })} /></Field>
            <TriggerEditor value={editor.plan.trigger} copy={copy} chinese={chinese}
              change={(trigger) => setEditor({ ...editor, plan: { ...editor.plan, trigger } })} />
            <Field label={copy.model}><CustomSelect value={editor.plan.model_id || ""}
              ariaLabel={copy.model}
              options={[
                { value: "", label: copy.defaultModel },
                ...models.map((model) => ({ value: model.id, label: model.spec.name })),
              ]}
              onChange={(val) => setEditor({ ...editor, plan: { ...editor.plan, model_id: val || null, effort: null } })} /></Field>
            {editor.plan.model_id && <Field label={copy.effort}><CustomSelect value={editor.plan.effort || ""}
              ariaLabel={copy.effort}
              options={[
                { value: "", label: copy.defaultEffort },
                ...(models.find((model) => model.id === editor.plan.model_id)?.spec.efforts.map((effort) => ({ value: effort, label: effort })) ?? []),
              ]}
              onChange={(val) => setEditor({ ...editor, plan: { ...editor.plan, effort: val || null } })} /></Field>}
          </>}
          {editor.type === "note" && <>
            <p className="cy-work-muted is-wide">{editor.item.plan.title} · {copy.noteHint}</p>
            <Field label={copy.note} wide><textarea required rows={3} maxLength={440}
              placeholder={copy.notePlaceholder} value={editor.text}
              onChange={(e) => setEditor({ ...editor, text: e.target.value })} /></Field>
            <Field label={copy.noteExpiry}><CustomSelect value={editor.expiry}
              ariaLabel={copy.noteExpiry}
              options={[
                { value: "auto", label: copy.autoExpiry },
                { value: "week", label: copy.weekExpiry },
                { value: "ongoing", label: copy.permanent },
              ]}
              onChange={(val) => setEditor({ ...editor, expiry: val as typeof editor.expiry })} /></Field>
          </>}
          {editor.type === "skill" && <>
            {editor.result && (
              <details className="cy-work-details is-wide" open>
                <summary>{copy.completedResult}</summary>
                <p className="cy-work-result">{editor.result}</p>
              </details>
            )}
            <Field label={copy.skillName}><input required maxLength={64} pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
              value={editor.draft.name} onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, name: e.target.value } })} /></Field>
            <Field label={copy.skillDescription}><input required maxLength={220} value={editor.draft.description}
              onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, description: e.target.value } })} /></Field>
            <Field label={copy.skillSteps} wide><textarea required rows={6} maxLength={5900} value={editor.draft.instructions}
              onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, instructions: e.target.value } })} /></Field>
          </>}
          {editor.type === "memory" && <>
            <Field label={copy.memoryType}><CustomSelect value={editor.draft.kind}
              disabled={Boolean(editor.draft.responsibility_id)}
              ariaLabel={copy.memoryType}
              options={(["preference", "decision", "procedure", ...(editor.draft.responsibility_id ? ["adjustment"] : [])] as MemoryKind[])
                .map((kind) => ({ value: kind, label: copy[kind] }))}
              onChange={(val) => setEditor({ ...editor, draft: { ...editor.draft, kind: val as MemoryKind } })} /></Field>
            <Field label={copy.project}><CustomSelect value={editor.draft.scope_chat_id ? "@chat" : editor.draft.project_id || ""}
              disabled={Boolean(editor.draft.responsibility_id || (editor.id && editor.draft.scope_chat_id))}
              ariaLabel={copy.project}
              options={[
                ...(!memoryChat || (editor.id && !editor.draft.project_id && !editor.draft.scope_chat_id)
                  ? [{ value: "", label: copy.allProjects }] : []),
                ...(memoryChat || editor.draft.scope_chat_id ? [{ value: "@chat", label: copy.thisChat }] : []),
                ...projects.filter((project) => !memoryChat || project.id === memoryChat.project_id)
                  .map((project) => ({ value: project.id, label: project.title })),
              ]}
              onChange={(val) => setEditor({ ...editor, draft: {
                ...editor.draft, project_id: val === "@chat" ? memoryChat?.project_id || null : val || null,
                scope_chat_id: val === "@chat" ? memoryChatId || null : null, source_chat_id: null, source_run_id: null,
              } })} /></Field>
            <Field label={copy.memoryText} wide><textarea required rows={3} maxLength={440} value={editor.draft.text}
              onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, text: e.target.value } })} /></Field>
            <Field label={copy.source}><input required maxLength={85} value={editor.draft.source}
              onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, source: e.target.value } })} /></Field>
            <Field label={copy.sourceConversation}>
              <CustomSelect value={editor.draft.source_chat_id || ""} disabled={Boolean(editor.draft.responsibility_id)}
                ariaLabel={copy.sourceConversation}
                options={[
                  { value: "", label: copy.noSourceConversation },
                  ...(editor.draft.source_chat_id && !chats.some((chat) => chat.id === editor.draft.source_chat_id)
                    ? [{ value: editor.draft.source_chat_id, label: copy.sourceConversation }]
                    : []),
                  ...chats.filter((chat) => !editor.draft.project_id || chat.kind === "top" || chat.project_id === editor.draft.project_id)
                    .map((chat) => ({ value: chat.id, label: chat.title })),
                ]}
                onChange={(val) => setEditor({ ...editor, draft: {
                  ...editor.draft, source_chat_id: val || null, source_run_id: null,
                } })} />
            </Field>
            <Field label={copy.expires}>
              <input type="datetime-local" value={localDateInput(editor.draft.expires_at)}
                onChange={(e) => setEditor({ ...editor, draft: {
                  ...editor.draft, expires_at: e.target.value ? new Date(e.target.value).getTime() : null,
                } })} />
            </Field>
          </>}
          <div className="cy-work-actions is-wide">
            <button type="submit" className="cy-btn cy-btn-primary" disabled={busy || (editor.type === "plan" &&
              editor.plan.trigger.kind === "calendar" && editor.plan.trigger.days.length === 0)}>
              {editor.type === "plan" && !editor.item ? copy.accept : editor.type === "skill" ? copy.saveSkill : copy.save}
            </button>
            <button type="button" className="cy-btn" disabled={busy} onClick={() => {
              setEditor(null);
              headingRef.current?.focus();
            }}>{copy.cancel}</button>
          </div>
        </form>}

        {tab === "work" ? (
          <div className="cy-work-groups">
            {(["ongoing", "waiting", "delivered"] as const).map((group) => (
              <section key={group} className="cy-work-group" aria-label={copy[group]}>
                <h2>{copy[group]}</h2>
                {group === "waiting" && approvals.filter((approval) => approval.state === "pending").map((approval) =>
                  <article className="cy-work-card cy-work-approval" key={approval.id}>
                    <h3>{approval.detail?.kind === "question" ? copy.pendingQuestion : copy.pendingApproval}</h3>
                    <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(approval.chat_id)}>{copy.open}</button>
                  </article>)}
                {grouped[group].map(card)}
                {grouped[group].length === 0 && !(group === "waiting" && approvals.some((a) => a.state === "pending"))
                  && <p className="cy-work-empty">{copy.empty}</p>}
              </section>
            ))}
          </div>
        ) : <div className="cy-work-memory-list">
          {memories.length === 0 && <p className="cy-work-empty">{copy.empty}</p>}
          {memories.map((memory) => {
            const scopeTone = memory.responsibility_id
              ? "responsibility"
              : memory.scope_chat_id
                ? "chat"
                : memory.project_id
                  ? "project"
                  : "global";
            const scopeLabel = memory.responsibility_id
              ? items.find((item) => item.id === memory.responsibility_id)?.plan.title
              : memory.scope_chat_id
                ? chats.find((chat) => chat.id === memory.scope_chat_id)?.title || copy.thisChat
                : projectTitle(memory.project_id);
            const isExpired = Boolean(memory.expires_at && memory.expires_at <= Date.now());
            return <article key={memory.id} className="cy-work-card is-memory">
              <header className="cy-work-memory-head">
                <h3 className="cy-work-memory-kind" data-kind={memory.kind}>{copy[memory.kind]}</h3>
                {scopeLabel && (
                  <span className="cy-work-scope-pill" data-scope={scopeTone} title={scopeLabel}>
                    {scopeLabel}
                  </span>
                )}
              </header>
              <p className="cy-work-result">{memory.text}</p>
              <p className="cy-work-muted cy-work-memory-meta">
                <span>{copy.source} · {memory.source === "Responsibility follow-up" && chinese ? "事项补充要求" : memory.source}</span>
                {memory.expires_at && (
                  <span className={isExpired ? "cy-work-expiry-pill is-expired" : "cy-work-expiry-pill"}>
                    {isExpired ? copy.expired : copy.expires} {clock.format(memory.expires_at)}
                  </span>
                )}
              </p>
              <div className="cy-work-actions">
                {memory.source_chat_id && <button type="button" className="cy-btn cy-btn-sm"
                  onClick={() => onOpenChat(memory.source_chat_id!)}>{copy.sourceConversation}</button>}
                <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => {
                  const { id, created_at: _created, updated_at: _updated, agent_key: _key, ...draft } = memory;
                  setEditor({ type: "memory", id, key: makeRequestId(), draft });
                }}>{copy.edit}</button>
                <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => {
                  if (window.confirm(copy.confirmForget)) void perform(async () => { await workApi.forget(memory.id); });
                }}>{copy.removeMemory}</button>
              </div>
            </article>;
          })}
        </div>}
      </div>
    </aside>
  );
}
