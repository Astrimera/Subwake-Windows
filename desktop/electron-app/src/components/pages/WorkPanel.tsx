import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { desktopBridge, makeRequestId } from "../../lib/ipc";
import {
  initialWorkTrigger, planWithLocalTime, workApi,
  type AgentCredential, type CredentialKind, type DreamSettings, type MemoryDraft,
  type MemoryHealthCounts, type MemoryKind, type PersonalEpisode, type Responsibility,
  type ResponsibilityView, type WorkMemory, type WorkPlan, type WorkProposal, type WorkRun,
  type WorkSkillDraft, type WorkTrigger,
} from "../../lib/responsibilities";
import { WORK_RECIPES, type WorkRecipe } from "../../lib/workRecipes";
import { eligibleCredentials, resolveTypedCredentials, toggleCredential, unresolvedKeys } from "../../lib/workCredentialBindings";
import type {
  V1AgentNotice,
  V1Approval,
  V1Chat,
  V1ImChannelSummary,
  V1Model,
  V1Project,
} from "../../types/protocol";
import { CustomSelect } from "../CustomSelect";
import { IconCalendar, IconChat, IconDatabase, IconEye, IconEyeOff, IconKey, IconPlus, IconShield, IconTrash, IconX } from "../Icons";

const en = {
  work: "Responsibilities", memory: "Long-term memory", credentials: "Credentials",
  throughChat: "Plan in chat", manualCreate: "Create manually",
  plan: "Confirm the responsibility", editPlan: "Edit responsibility", name: "Name",
  objective: "Objective", deliverable: "Expected deliverable", deliverableDefault: "Report the conclusion, supporting evidence, and any decisions I need to make.",
  project: "Project", pickProject: "Choose folder", noProject: "No project", trigger: "Trigger",
  manual: "Run manually", interval: "Repeat at an interval", calendar: "On selected days", github: "GitHub branch changes",
  webhook: "Inbound Webhook", httpProbe: "HTTP endpoint probe", commandProbe: "Workspace command probe",
  webhookDesc: "Webhook description", webhookHelp: 'Authenticate with X-Subwake-Signature (HMAC-SHA256) or a Bearer secret. Include "subwake_delivery": {"id":"event-123","timestamp":<Unix seconds>} in the body. Use a unique ID per event and a timestamp within five minutes. For legacy bodies, identical bytes count as one event. Payloads are stored as read-only files.',
  probeUrl: "Endpoint URL", probeUrlHelp: "Zero-token fingerprint polling; wakes Coordinator only when response changes.",
  probeCommand: "Command", probeCommandHelp: "Runs in the linked project workspace; wakes Coordinator only when stdout/exit code changes.",
  approveProbe: "Approve once", skipProbe: "Skip this check", probeDue: "Scheduled for",
  silentWhenIdle: "Stay silent when nothing important changed (no clutter in Coordinator or IM)",
  silentBadge: "Silent when idle", directTopBadge: "Direct to Coordinator", silentRun: "Silent",
  trialRun: "Trial run", replayRun: "Replay", rotateWebhook: "Rotate webhook secret",
  limitedUntil: "Rate-limited until", coalescedEvents: "Coalesced events", followupsTitle: "Scheduled follow-ups",
  recipesTitle: "Starter recipes", recipesHide: "Hide recipes", useRecipe: "Use template",
  imChannelsTitle: "IM notification channels", imAdd: "Add channel", imTest: "Test", imDelete: "Delete",
  imName: "Channel name", imKind: "Platform", imEndpoint: "Webhook URL", imSecret: "Signing secret (optional)",
  imEmpty: "No external IM channels configured yet (Feishu, DingTalk, WeCom, Slack, Discord, Webhook).",
  ackNotice: "Acknowledge", noticesTitle: "Agent alerts & updates",
  minutes: "Minutes between runs", time: "Time", days: "Days", timezone: "UTC offset", owner: "Repository owner", repository: "Repository name",
  branch: "Branch", poll: "Minutes between checks", githubHelp: "Subwake records the current commit on the first check. A new branch head starts a run.",
  model: "Model", defaultModel: "Backend default", effort: "Reasoning effort", defaultEffort: "Model default",
  accept: "Create responsibility", save: "Save changes", cancel: "Cancel", dismiss: "Dismiss",
  ongoing: "In progress", waiting: "Needs your attention", delivered: "Delivered", empty: "None",
  paused: "Paused", planned: "Scheduled", ready: "Ready", active: "Running", failed: "Failed", stopped: "Stopped",
  next: "Next check", open: "Open conversation", openResult: "Open result", openSource: "Open source",
  run: "Run once", pause: "Pause", resume: "Resume", edit: "Edit", note: "Update instructions",
  removeWork: "Delete", confirmDeleteWork: "Delete this scheduled task? Its future triggers and scoped patrol memories will be removed.", deletedWork: "Deleted",
  pageTitle: "Scheduled tasks & responsibilities",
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
  addCredential: "Add credential", editCredential: "Edit credential",
  credBanner: "Passwords and tokens are stored with Windows DPAPI encryption. Responsibilities reference the credentials you select.",
  credKey: "Credential key", credKeyPlaceholder: "e.g. canvas-school",
  credLabel: "Display name", credLabelPlaceholder: "e.g. University Canvas",
  credKind: "Type", credKindLogin: "Login", credKindApiToken: "API Token", credKindCookie: "Cookie", credKindEnv: "Env Var", credKindOther: "Other",
  credUrl: "Login / service URL", credUsername: "Username / email",
  credSecret: "Password / token", credSecretPlaceholder: "Encrypted via Windows DPAPI",
  credSecretKeepPlaceholder: "Leave blank to keep existing encrypted secret",
  credClearSecret: "Clear stored secret", credNotes: "Usage notes (non-secret)",
  credNotesPlaceholder: "e.g. SSO login page, 2FA hint",
  credEncrypted: "Secret encrypted", credNoSecret: "No secret stored",
  credLastUsed: "Last used", credRemove: "Delete", confirmDeleteCred: "Delete this credential?",
  boundCredentials: "Bound credentials (optional)",
  boundCredentialsHint: "Select a global credential or one from this project. You can also enter unique keys separated by commas.",
  unresolvedKey: "Unresolved key", missingRecord: "Unavailable credential",
  chooseMatchingCredential: "Choose a specific stored credential for this key",
  extraCredKeysPlaceholder: "Optional extra keys, e.g. canvas-school, github-bot",
  dreamTitle: "Sleep-time dreaming",
  dreamSubtitle: "Automatically distills idle conversations into episodic topic digests and durable user preferences.",
  dreamEnabled: "Auto-dream when idle",
  dreamIdleLabel: "Idle threshold",
  dreamIdleMinutes: "min",
  dreamNow: "Dream now",
  reconcileNow: "Reconcile & merge",
  dreamRunning: "Running…",
  dreamStatusOn: "Enabled",
  dreamStatusOff: "Paused",
  dreamWatermark: "Watermark",
  dreamPending: "Unprocessed turns",
  dreamLastRun: "Last run",
  dreamNever: "Never",
  coreMemoriesTitle: "Core preferences & notes",
  episodesTitle: "Episodic memories",
  episodeAll: "All",
  episodeActive: "Active",
  episodeResolved: "Resolved",
  episodeSearchPlaceholder: "Filter topics, entities, or summaries…",
  episodeEmpty: "No episodic memories yet.",
  episodeMarkResolved: "Mark resolved",
  episodeReopen: "Reopen",
  episodeDelete: "Delete",
  confirmDeleteEpisode: "Delete this episodic memory?",
  episodeMessages: "Msgs",
};
type Copy = typeof en;
const zh: Copy = {
  work: "长期事项", memory: "长期记忆", credentials: "凭据",
  throughChat: "在对话中安排", manualCreate: "手动新建",
  plan: "确认长期事项", editPlan: "编辑长期事项", name: "名称",
  objective: "目标", deliverable: "交付要求", deliverableDefault: "给出结论、支持证据和需要我决定的事项。",
  project: "项目", pickProject: "选择文件夹", noProject: "不关联项目", trigger: "触发方式",
  manual: "手动运行", interval: "按间隔重复", calendar: "按星期和时间", github: "GitHub 分支更新",
  webhook: "Webhook 回调触发", httpProbe: "HTTP 接口指纹探针", commandProbe: "项目命令输出探针",
  webhookDesc: "Webhook 用途说明", webhookHelp: '使用 X-Subwake-Signature（HMAC-SHA256）或 Bearer 密钥鉴权。在正文中添加 "subwake_delivery": {"id":"event-123","timestamp":<Unix 秒>}，每个事件使用独立 ID，时间与服务端相差最多五分钟。旧格式中完全相同的正文算作同一事件。载荷隔离为只读文件。',
  probeUrl: "监测地址 (URL)", probeUrlHelp: "零 Token 轮询响应指纹，仅在内容变化时唤醒主控。",
  probeCommand: "巡检命令", probeCommandHelp: "在关联项目目录中执行轻量命令，仅在输出或退出码变化时唤醒主控。",
  approveProbe: "批准本次", skipProbe: "跳过本次", probeDue: "计划时间",
  silentWhenIdle: "无重要变化时保持静默（不打扰主控对话、QQ 与外部通知渠道）",
  silentBadge: "无事静默", directTopBadge: "直达主控", silentRun: "静默",
  trialRun: "试跑", replayRun: "精准补跑", rotateWebhook: "轮换 Webhook 密钥",
  limitedUntil: "限流暂停至", coalescedEvents: "待合并事件", followupsTitle: "动态延后复查",
  recipesTitle: "精选配方模板", recipesHide: "收起模板", useRecipe: "套用此模板",
  imChannelsTitle: "外部通知渠道 (IM)", imAdd: "添加渠道", imTest: "测试", imDelete: "删除",
  imName: "渠道名称", imKind: "平台类型", imEndpoint: "Webhook 地址", imSecret: "签名密钥（可选）",
  imEmpty: "尚未配置外部通知渠道（支持飞书、钉钉、企业微信、Slack、Discord、通用 Webhook）。",
  ackNotice: "确认已读", noticesTitle: "助手提醒与状态更新",
  minutes: "运行间隔（分钟）", time: "时间", days: "每周运行日", timezone: "UTC 偏移", owner: "仓库所有者", repository: "仓库名",
  branch: "分支", poll: "检查间隔（分钟）", githubHelp: "首次检查记录当前提交，分支出现新提交时才开始运行。",
  model: "模型", defaultModel: "后端默认模型", effort: "思考等级", defaultEffort: "模型默认",
  accept: "创建事项", save: "保存修改", cancel: "取消", dismiss: "关闭",
  ongoing: "进行中", waiting: "等你确认", delivered: "已交付", empty: "暂无",
  paused: "已暂停", planned: "已安排", ready: "待运行", active: "正在运行", failed: "失败", stopped: "已停止",
  next: "下次检查", open: "打开会话", openResult: "打开结果", openSource: "查看来源",
  run: "运行一次", pause: "暂停", resume: "恢复", edit: "编辑", note: "补充要求",
  removeWork: "删除", confirmDeleteWork: "确定删除该定时任务？其后续触发计划及专属巡检记忆将被一并清除。", deletedWork: "已删除",
  pageTitle: "定时任务与长期事项",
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
  addCredential: "添加凭据", editCredential: "编辑凭据",
  credBanner: "密码和令牌通过 Windows DPAPI 加密保存。长期事项引用你选定的凭据记录。",
  credKey: "凭据键名", credKeyPlaceholder: "例如 canvas-school",
  credLabel: "显示名称", credLabelPlaceholder: "例如 学校 Canvas 账号",
  credKind: "类型", credKindLogin: "账号密码", credKindApiToken: "API 令牌", credKindCookie: "Cookie", credKindEnv: "环境变量", credKindOther: "其他",
  credUrl: "登录或服务网址", credUsername: "账号 / 邮箱",
  credSecret: "密码 / 密钥", credSecretPlaceholder: "将通过 Windows DPAPI 加密保存",
  credSecretKeepPlaceholder: "留空则保留原加密密钥不变",
  credClearSecret: "清除已保存的密钥", credNotes: "非敏感使用备注",
  credNotesPlaceholder: "例如 统一身份认证入口、登录方式说明",
  credEncrypted: "密钥已加密", credNoSecret: "未保存密钥",
  credLastUsed: "最近使用", credRemove: "删除", confirmDeleteCred: "确定删除这条凭据？",
  boundCredentials: "绑定凭据（可选）",
  boundCredentialsHint: "可选择全局或本项目的凭据。也可输入范围内唯一的键名，多个键名用逗号分隔。",
  unresolvedKey: "尚未匹配的键名", missingRecord: "凭据不可用",
  chooseMatchingCredential: "请为这个键名选择一条已存凭据",
  extraCredKeysPlaceholder: "额外键名，如 canvas-school, github-bot",
  dreamTitle: "睡眠做梦整合 (Sleep-Time Dreaming)",
  dreamSubtitle: "在主控会话空闲时自动将近期对话提炼为情节记忆与长期偏好，并支持一键整理碎片与去重。",
  dreamEnabled: "空闲时自动做梦",
  dreamIdleLabel: "空闲阈值",
  dreamIdleMinutes: "分钟",
  dreamNow: "立即做梦",
  reconcileNow: "整理合并",
  dreamRunning: "整理中…",
  dreamStatusOn: "已启用",
  dreamStatusOff: "已暂停",
  dreamWatermark: "已整理至",
  dreamPending: "待整理消息",
  dreamLastRun: "上次运行",
  dreamNever: "尚未运行",
  coreMemoriesTitle: "核心偏好与规则",
  episodesTitle: "情节记忆",
  episodeAll: "全部",
  episodeActive: "进行中",
  episodeResolved: "已完结",
  episodeSearchPlaceholder: "搜索主题、实体或摘要…",
  episodeEmpty: "暂无情节记忆。",
  episodeMarkResolved: "标为已完结",
  episodeReopen: "重新激活",
  episodeDelete: "删除",
  confirmDeleteEpisode: "确定删除这条情节记忆？",
  episodeMessages: "消息",
};

interface CredentialFormDraft {
  key: string;
  label: string;
  kind: CredentialKind;
  service_url: string;
  username: string;
  secret: string;
  clear_secret: boolean;
  has_existing_secret: boolean;
  notes: string;
  project_id: string | null;
  scope_chat_id: string | null;
}

type Editor =
  | { type: "plan"; item?: ResponsibilityView; key: string; projectId: string; plan: WorkPlan; extraKeysText: string }
  | { type: "note"; item: ResponsibilityView; key: string; text: string; expiry: "auto" | "week" | "ongoing" }
  | { type: "skill"; itemId: string; result: string | null; draft: WorkSkillDraft }
  | { type: "memory"; id?: string; key: string; draft: MemoryDraft }
  | { type: "credential"; id?: string; draft: CredentialFormDraft };

export type WorkPanelTab = "work" | "memory" | "credentials";

interface Props {
  tab: WorkPanelTab;
  variant?: "panel" | "page" | "embedded";
  onSelectTab?: (tab: WorkPanelTab) => void;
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
  const display: Record<WorkTrigger["kind"], string> = {
    manual: copy.manual,
    interval: copy.interval,
    calendar: copy.calendar,
    github: copy.github,
    webhook: copy.webhook,
    http_probe: copy.httpProbe,
    command_probe: copy.commandProbe,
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
      {value.kind === "webhook" && (
        <>
          <Field label={copy.webhookDesc} wide>
            <input value={value.description || ""} maxLength={240}
              onChange={(e) => change({ ...value, description: e.target.value })} />
          </Field>
          <p className="cy-work-muted is-wide">{copy.webhookHelp}</p>
        </>
      )}
      {value.kind === "http_probe" && (
        <>
          <Field label={copy.probeUrl} wide>
            <input required type="url" placeholder="https://example.com/health" value={value.url}
              onChange={(e) => change({ ...value, url: e.target.value.trim() })} />
          </Field>
          <Field label={copy.poll}>
            <input required type="number" min={5} max={1440} value={value.minutes}
              onChange={(e) => change({ ...value, minutes: Number(e.target.value) })} />
          </Field>
          <p className="cy-work-muted is-wide">{copy.probeUrlHelp}</p>
        </>
      )}
      {value.kind === "command_probe" && (
        <>
          <Field label={copy.probeCommand} wide>
            <input required placeholder="git status --short" maxLength={512} value={value.command}
              onChange={(e) => change({ ...value, command: e.target.value })} />
          </Field>
          <Field label={copy.poll}>
            <input required type="number" min={5} max={1440} value={value.minutes}
              onChange={(e) => change({ ...value, minutes: Number(e.target.value) })} />
          </Field>
          <p className="cy-work-muted is-wide">{copy.probeCommandHelp}</p>
        </>
      )}
    </>
  );
}

const liveStates = new Set(["queued", "running", "waiting_approval", "waiting_workers", "needs_recovery"]);
const attentionStates = new Set(["waiting_approval", "needs_recovery", "failed"]);

function statusOf(item: ResponsibilityView, copy: Copy) {
  const latest = item.runs[0];
  if (item.pending_probe_approval) return copy.pendingApproval;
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
  tab, variant = "panel", onSelectTab, coordinatorName = null, memoryChat, proposal, items, workLoading, workError, projects, models, approvals, chats,
  onPickProject, onOpenChat, onClose, onPlanInChat, onCreated, onRefreshWork,
}: Props) {
  const isPage = variant === "page";
  const isEmbedded = variant === "embedded";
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
  const [episodes, setEpisodes] = useState<PersonalEpisode[]>([]);
  const [dreamSettings, setDreamSettings] = useState<DreamSettings | null>(null);
  const [memoryHealth, setMemoryHealth] = useState<MemoryHealthCounts | null>(null);
  const [episodeFilter, setEpisodeFilter] = useState<"all" | "active" | "resolved">("all");
  const [episodeQuery, setEpisodeQuery] = useState("");
  const [credentials, setCredentials] = useState<AgentCredential[]>([]);
  const [notices, setNotices] = useState<V1AgentNotice[]>([]);
  const [imChannels, setImChannels] = useState<V1ImChannelSummary[]>([]);
  const [showRecipes, setShowRecipes] = useState(false);
  const [showImChannels, setShowImChannels] = useState(false);
  const [imDraft, setImDraft] = useState({ kind: "feishu", name: "", endpoint_url: "", secret: "" });
  const [rotatedSecretInfo, setRotatedSecretInfo] = useState<{
    responsibilityId: string;
    secret: string;
    webhookPath: string;
  } | null>(null);
  const [showSecretInput, setShowSecretInput] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(() => proposal ? {
    type: "plan", key: proposal.request_id, projectId: proposal.project_id || "", plan: planWithLocalTime(proposal), extraKeysText: "",
  } : null);
  const [busy, setBusy] = useState(false);
  const [memoryLoading, setMemoryLoading] = useState(tab === "memory");
  const [credLoading, setCredLoading] = useState(tab !== "memory");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const requestSeq = useRef(0);
  const credRequestSeq = useRef(0);
  const editorRef = useRef<HTMLFormElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const activeEditor = editor?.type;
  const manualKeys = useRef(new Map<string, string>());
  const clock = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const projectTitle = (id: string | null) => projects.find((project) => project.id === id)?.title || copy.allProjects;
  const pickerCredentials = editor?.type === "plan" ? eligibleCredentials(credentials, editor.projectId) : [];
  const credentialCaption = (entry: AgentCredential) =>
    `${entry.cred_key} · ${entry.project_id ? projects.find((p) => p.id === entry.project_id)?.title || entry.project_id : copy.allProjects}`;
  const memoryChatId = memoryChat?.id;
  const showPersonalDreaming = !memoryChatId || memoryChatId === "top";

  const refreshMemory = useCallback(async () => {
    const seq = ++requestSeq.current;
    try {
      if (showPersonalDreaming) {
        const [memoryRes, episodesRes] = await Promise.all([
          workApi.memories(memoryChatId),
          workApi.episodes("top", 100),
        ]);
        if (seq === requestSeq.current) {
          setMemories(memoryRes.items);
          setEpisodes(episodesRes.episodes || []);
          setDreamSettings(episodesRes.dream_settings || null);
          setMemoryHealth(episodesRes.health || null);
        }
      } else {
        const memory = await workApi.memories(memoryChatId);
        if (seq === requestSeq.current) setMemories(memory.items);
      }
    } catch (failure) {
      if (seq === requestSeq.current) setError(displayError(failure));
    } finally {
      if (seq === requestSeq.current) setMemoryLoading(false);
    }
  }, [memoryChatId, showPersonalDreaming]);

  const refreshCredentials = useCallback(async () => {
    const seq = ++credRequestSeq.current;
    try {
      const res = await workApi.credentials(tab === "work" ? undefined : memoryChatId);
      if (seq === credRequestSeq.current) setCredentials(res.items);
    } catch (failure) {
      if (seq === credRequestSeq.current) setError(displayError(failure));
    } finally {
      if (seq === credRequestSeq.current) setCredLoading(false);
    }
  }, [memoryChatId, tab]);

  const refreshWorkExtras = useCallback(async () => {
    try {
      const [noticeRes, imRes] = await Promise.allSettled([
        workApi.notices(true),
        workApi.imChannels(),
      ]);
      if (noticeRes.status === "fulfilled") setNotices(noticeRes.value.items || []);
      if (imRes.status === "fulfilled") setImChannels(imRes.value.items || []);
    } catch {
      // ignore optional extras errors
    }
  }, []);

  useEffect(() => {
    if (!isPage) headingRef.current?.focus();
    if (tab === "memory") {
      void refreshMemory();
    } else {
      void refreshCredentials();
      if (tab === "work") void refreshWorkExtras();
    }
    const off = desktopBridge.onV1Event((event) => {
      if (event.kind === "work.memory_changed" && tab === "memory") void refreshMemory();
      if (event.kind === "credentials.changed" && (tab === "credentials" || tab === "work")) {
        void refreshCredentials();
      }
      if (
        (event.kind === "notice.updated" || event.kind === "im_channels.changed") &&
        tab === "work"
      ) {
        void refreshWorkExtras();
      }
    });
    return () => {
      requestSeq.current += 1;
      credRequestSeq.current += 1;
      off();
    };
  }, [refreshCredentials, refreshMemory, refreshWorkExtras, tab]);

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
      else if (tab === "credentials") void refreshCredentials();
      else {
        onRefreshWork();
        void refreshCredentials();
      }
    }
  }

  function beginManualPlan() {
    setShowRecipes(false);
    setEditor({
      type: "plan", key: makeRequestId(),
      projectId: "",
      plan: { title: "", objective: "", deliverable: copy.deliverableDefault,
        trigger: { kind: "manual" }, model_id: null, effort: null, credential_keys: [], silent_when_idle: true },
      extraKeysText: "",
    });
  }

  function applyRecipe(recipe: WorkRecipe) {
    setShowRecipes(false);
    setEditor({
      type: "plan",
      key: makeRequestId(),
      projectId: recipe.needsProject && projects[0] ? projects[0].id : "",
      plan: recipe.buildPlan(chinese),
      extraKeysText: "",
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

  function addCredential() {
    setShowSecretInput(false);
    setEditor({
      type: "credential",
      draft: {
        key: "",
        label: "",
        kind: "login",
        service_url: "",
        username: "",
        secret: "",
        clear_secret: false,
        has_existing_secret: false,
        notes: "",
        project_id: memoryChat?.project_id || null,
        scope_chat_id: memoryChat?.project_id ? null : memoryChatId || null,
      },
    });
  }

  function editCredential(entry: AgentCredential) {
    setShowSecretInput(false);
    setEditor({
      type: "credential",
      id: entry.id,
      draft: {
        key: entry.cred_key,
        label: entry.label,
        kind: entry.kind,
        service_url: entry.service_url || "",
        username: entry.username || "",
        secret: "",
        clear_secret: false,
        has_existing_secret: entry.has_secret,
        notes: entry.notes || "",
        project_id: entry.project_id,
        scope_chat_id: entry.scope_chat_id,
      },
    });
  }

  function credKindLabel(kind: CredentialKind): string {
    switch (kind) {
      case "login": return copy.credKindLogin;
      case "api_token": return copy.credKindApiToken;
      case "cookie": return copy.credKindCookie;
      case "env": return copy.credKindEnv;
      default: return copy.credKindOther;
    }
  }

  function changePlanProject(projectId: string) {
    setEditor((current) => {
      if (current?.type !== "plan" || current.projectId === projectId) return current;
      const eligible = new Set(eligibleCredentials(credentials, projectId).map((entry) => entry.id));
      return { ...current, projectId, plan: {
        ...current.plan,
        credential_ids: current.plan.credential_ids?.filter((id) => eligible.has(id)),
        credential_keys: unresolvedKeys(current.plan, credentials),
      }};
    });
  }

  async function saveEditor() {
    if (!editor) return;
    const form = editor;
    await perform(async () => {
      switch (form.type) {
        case "plan": {
          const extra = form.extraKeysText
            .split(/[,\s]+/)
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
          const available = eligibleCredentials(credentials, form.projectId);
          const toResolve = form.item ? extra : [...unresolvedKeys(form.plan, available), ...extra];
          const resolved = resolveTypedCredentials(toResolve, available);
          if ("invalidKey" in resolved) throw new Error(`${copy.chooseMatchingCredential} · ${resolved.invalidKey}`);
          const planToSave: WorkPlan = {
            ...form.plan,
            credential_ids: [...new Set([...(form.plan.credential_ids || []), ...resolved.ids])],
            credential_keys: form.item ? form.plan.credential_keys?.filter((key) => !extra.includes(key)) : [],
          };
          if (form.item) await workApi.update(form.item, { plan: planToSave });
          else {
            onCreated(await workApi.create(form.key, form.projectId || null, planToSave));
          }
          break;
        }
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
        case "credential": {
          const d = form.draft;
          if (form.id) {
            await workApi.updateCredential(form.id, {
              key: d.key.trim().toLowerCase(),
              label: d.label.trim() || d.key.trim().toLowerCase(),
              kind: d.kind,
              service_url: d.service_url.trim(),
              username: d.username.trim(),
              ...(d.secret ? { secret: d.secret } : {}),
              clear_secret: d.clear_secret,
              notes: d.notes.trim(),
              project_id: d.project_id ?? "",
              scope_chat_id: d.scope_chat_id ?? "",
            });
          } else {
            await workApi.upsertCredential({
              key: d.key.trim().toLowerCase(),
              label: d.label.trim() || d.key.trim().toLowerCase(),
              kind: d.kind,
              service_url: d.service_url.trim() || null,
              username: d.username.trim() || null,
              ...(d.secret ? { secret: d.secret } : {}),
              notes: d.notes.trim(),
              project_id: d.project_id,
              scope_chat_id: d.scope_chat_id,
              source: copy.manualSource,
            });
          }
          break;
        }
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
    if (item.pending_probe_approval || item.last_error || latest?.error || (latest?.run_state && attentionStates.has(latest.run_state))) grouped.waiting.push(item);
    else if (latest?.run_state === "succeeded") grouped.delivered.push(item);
    else grouped.ongoing.push(item);
  }

  function card(item: ResponsibilityView) {
    const available = eligibleCredentials(credentials, item.project_id);
    const bindings = [
      ...(item.plan.credential_ids ?? []).map((id) => {
        const entry = available.find((row) => row.id === id);
        return { id, label: entry ? credentialCaption(entry) : credLoading ? id : `${copy.missingRecord} · ${id}` };
      }),
      ...unresolvedKeys(item.plan, available).map((key) => ({ id: `key:${key}`, label: `${copy.unresolvedKey} · ${key}` })),
    ];
    const latest = item.runs[0];
    const dueAt = item.next_at;
    const project = projects.find((entry) => entry.id === item.project_id);
    const successful = item.runs.find((entry) => entry.run_state === "succeeded" && entry.run_id);
    const isLimited = Boolean(item.limited_until && item.limited_until > Date.now());
    const pendingFollowups = (item.followups || []).filter((f) => f.status === "pending");
    const isSilentMode = item.plan.silent_when_idle !== false;
    const isRunning = Boolean(latest?.run_state && liveStates.has(latest.run_state));
    return (
      <article className="cy-work-card" key={item.id}>
        <header>
          <h3>{item.plan.title}</h3>
          <span className="cy-work-status">{statusOf(item, copy)}</span>
        </header>
        <p className="cy-work-muted">
          {project?.title || item.project_id || copy.noProject}
          {dueAt != null ? ` · ${item.pending_probe_approval ? copy.probeDue : copy.next} ${clock.format(dueAt)}` : ""}
        </p>
        {item.pending_probe_approval && item.plan.trigger.kind === "command_probe" && dueAt != null && (
          <section className="cy-work-probe-review" aria-label={copy.pendingApproval}>
            {project?.root && <p className="cy-work-muted">{project.root}</p>}
            <pre><code>{item.plan.trigger.command}</code></pre>
            <div className="cy-work-actions">
              <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
                onClick={() => void perform(async () => { await workApi.decideProbe(item.id, item.revision, dueAt, true); })}>
                {copy.approveProbe}
              </button>
              <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
                onClick={() => void perform(async () => { await workApi.decideProbe(item.id, item.revision, dueAt, false); })}>
                {copy.skipProbe}
              </button>
            </div>
          </section>
        )}
        <div className="cy-work-badges-row">
          {item.chat_id === "top" && <span className="cy-work-mini-badge is-accent">{copy.directTopBadge}</span>}
          {isSilentMode && <span className="cy-work-mini-badge is-mint">{copy.silentBadge}</span>}
          {isLimited && item.limited_until && (
            <span className="cy-work-mini-badge is-warn">
              {copy.limitedUntil} {clock.format(item.limited_until)}
            </span>
          )}
          {(item.pending_event_count ?? 0) > 0 && (
            <span className="cy-work-mini-badge is-warn">
              {copy.coalescedEvents}: {item.pending_event_count}
            </span>
          )}
        </div>
        {(item.last_error || latest?.error) && <p className="cy-work-error">{item.last_error || latest?.error}</p>}
        {latest?.silent ? (
          <p className="cy-work-result cy-work-muted">
            [{copy.silentRun}] {latest.payload_summary || (chinese ? "最近一次巡检无重要变动，已静默完成。" : "No material changes; completed silently.")}
          </p>
        ) : latest?.result ? (
          <p className="cy-work-result">{latest.result}</p>
        ) : (
          <p className="cy-work-result">{item.plan.objective}</p>
        )}
        {bindings.length > 0 && (
          <div className="cy-work-cred-chips" aria-label={copy.credentials}>
            {bindings.map(({ id, label }) => (
              <span key={id} className="cy-work-cred-chip cy-mono">
                <IconKey size={11} />
                <span>{label}</span>
              </span>
            ))}
          </div>
        )}
        <div className="cy-work-actions">
          <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(item.chat_id)}>
            {latest?.result ? copy.openResult : copy.open}
          </button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy || isRunning}
            onClick={() => void perform(async () => {
              const key = manualKeys.current.get(item.id) || makeRequestId();
              manualKeys.current.set(item.id, key);
              await workApi.run(item.id, key);
              manualKeys.current.delete(item.id);
            })}>{copy.run}</button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
            onClick={() => void perform(async () => { await workApi.update(item, { paused: !item.paused }); }, copy.saved)}>
            {item.paused ? copy.resume : copy.pause}
          </button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() =>
            setEditor({ type: "plan", item, key: makeRequestId(), projectId: item.project_id || "", plan: item.plan, extraKeysText: "" })}>{copy.edit}</button>
          <button
            type="button"
            className="cy-btn cy-btn-sm cy-work-btn-danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm(`${copy.confirmDeleteWork}\n\n${item.plan.title}`)) {
                void perform(async () => {
                  await workApi.remove(item.id);
                }, copy.deletedWork);
              }
            }}
          >
            <IconTrash size={12} />{copy.removeWork}
          </button>
        </div>
        {rotatedSecretInfo?.responsibilityId === item.id && (
          <div className="cy-work-secret-box">
            <p className="cy-work-muted">
              {chinese ? "新 Webhook 密钥（仅本次展示，请妥善保存）：" : "New webhook secret (shown once):"}
            </p>
            <code className="cy-mono">{rotatedSecretInfo.webhookPath}</code>
            <code className="cy-mono">{rotatedSecretInfo.secret}</code>
          </div>
        )}
        <details className="cy-work-details">
          <summary>{copy.more}</summary>
          <div className="cy-work-actions">
            <button type="button" className="cy-btn cy-btn-sm" disabled={busy || isRunning}
              onClick={() => void perform(async () => {
                await workApi.trial(item.id, makeRequestId());
              }, chinese ? "试跑已开始" : "Trial run started")}>{copy.trialRun}</button>
            <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() =>
              setEditor({ type: "note", item, key: makeRequestId(), text: "", expiry: "auto" })}>{copy.note}</button>
            {item.plan.trigger.kind === "webhook" && (
              <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => void perform(async () => {
                const res = await workApi.rotateWebhookSecret(item.id);
                setRotatedSecretInfo({
                  responsibilityId: item.id,
                  secret: res.secret,
                  webhookPath: res.webhook_path,
                });
              }, chinese ? "已轮换 Webhook 密钥" : "Webhook secret rotated")}>
                {copy.rotateWebhook}
              </button>
            )}
            {successful?.run_id && <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
              onClick={() => startSkill(item, successful)}>{copy.saveSkill}</button>}
          </div>
          {pendingFollowups.length > 0 && (
            <div className="cy-work-followups">
              <p className="cy-work-muted">{copy.followupsTitle}</p>
              <ul className="cy-work-history">
                {pendingFollowups.map((fu) => (
                  <li key={fu.id}>
                    <span>{clock.format(fu.due_at)} · H{fu.hop_count} · {fu.reason}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {item.runs.length > 0 && <ul className="cy-work-history" aria-label={copy.history}>
            {item.runs.map((entry) => <li key={entry.seq}>
              <span>
                {clock.format(entry.created_at)} · {entry.silent ? copy.silentRun
                  : entry.run_state === "succeeded" ? copy.delivered
                    : entry.error ? copy.failed : entry.run_state === "cancelled" ? copy.stopped : copy.active}
                {entry.cause ? ` (${entry.cause})` : ""}
              </span>
              <span className="cy-work-history-links">
                <button
                  type="button"
                  className="cy-work-inline-btn"
                  disabled={busy || isRunning || entry.can_replay === false}
                  title={entry.can_replay === false ? (chinese ? "该历史记录缺少原始输入" : "Original input unavailable for this run") : undefined}
                  onClick={() => void perform(async () => {
                    await workApi.replayRun(item.id, entry.seq, makeRequestId());
                  }, chinese ? "已发起精准补跑" : "Replay started")}
                >
                  {copy.replayRun}
                </button>
                {entry.source_url && <a href={entry.source_url} onClick={(event) => {
                  event.preventDefault();
                  void desktopBridge.openExternal(entry.source_url!).catch((failure) => setError(displayError(failure)));
                }}>{copy.openSource}</a>}
              </span>
            </li>)}
          </ul>}
        </details>
      </article>
    );
  }

  return (
    <aside
      className={isEmbedded ? "cy-work-panel is-embedded" : isPage ? "cy-work-panel is-page" : "cy-work-panel"}
      id={isPage ? "cy-automations-work-page" : "cy-coordinator-work-panel"}
      aria-labelledby={isEmbedded ? undefined : isPage ? "cy-work-page-heading" : "cy-work-heading"}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (isEmbedded) {
          if (editor) {
            event.preventDefault();
            event.stopPropagation();
            setEditor(null);
          }
          return;
        }
        if (!isPage) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      {!isEmbedded && (
        <header className="cy-work-header">
          <div className="cy-work-header-title">
            <h2 ref={headingRef} id={isPage ? "cy-work-page-heading" : "cy-work-heading"} tabIndex={-1}>
              {isPage ? copy.pageTitle : copy[tab]}
            </h2>
            {isPage && onSelectTab && (
              <div className="cy-coordinator-tools cy-work-page-tabs" role="tablist" aria-label={copy.pageTitle}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "work"}
                  className={tab === "work" ? "cy-btn cy-btn-ghost cy-btn-sm is-active" : "cy-btn cy-btn-ghost cy-btn-sm"}
                  onClick={() => { setEditor(null); onSelectTab("work"); }}
                >
                  <IconCalendar size={14} /><span>{copy.work} ({items.length})</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "memory"}
                  className={tab === "memory" ? "cy-btn cy-btn-ghost cy-btn-sm is-active" : "cy-btn cy-btn-ghost cy-btn-sm"}
                  onClick={() => { setEditor(null); onSelectTab("memory"); }}
                >
                  <IconDatabase size={14} /><span>{copy.memory}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "credentials"}
                  className={tab === "credentials" ? "cy-btn cy-btn-ghost cy-btn-sm is-active" : "cy-btn cy-btn-ghost cy-btn-sm"}
                  onClick={() => { setEditor(null); onSelectTab("credentials"); }}
                >
                  <IconKey size={14} /><span>{copy.credentials}</span>
                </button>
              </div>
            )}
          </div>
          {!isPage && (
            <button type="button" className="cy-icon-btn" onClick={onClose} aria-label={copy.dismiss} title={copy.dismiss}>
              <IconX size={16} />
            </button>
          )}
        </header>
      )}
      <div className={isEmbedded ? "cy-work-inner is-embedded" : "cy-work-inner"}>
        {(error || (tab === "work" && workError)) && <div className="cy-work-banner cy-work-error" role="alert">
          <span>{error || workError}</span>
          {error && <button type="button" className="cy-btn cy-btn-sm" onClick={() => setError("")}>{copy.dismiss}</button>}
        </div>}
        {feedback && <p className="cy-work-feedback" role="status">{feedback}</p>}
        {(tab === "work" ? workLoading : tab === "memory" ? memoryLoading : credLoading) && <p role="status" className="cy-work-muted">{copy.loading}</p>}

        {tab === "work" && !editor && <>
          <div className="cy-work-actions cy-work-panel-actions">
            {onPlanInChat && <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" onClick={onPlanInChat}>
              <IconChat size={14} />{copy.throughChat}
            </button>}
            <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={beginManualPlan}>
              <IconPlus size={14} />{copy.manualCreate}
            </button>
            <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
              onClick={() => setShowRecipes((v) => !v)}>
              {showRecipes ? copy.recipesHide : copy.recipesTitle}
            </button>
            <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
              onClick={() => setShowImChannels((v) => !v)}>
              {copy.imChannelsTitle} ({imChannels.length})
            </button>
          </div>
          {showRecipes && (
            <section className="cy-work-recipes" aria-label={copy.recipesTitle}>
              {WORK_RECIPES.map((recipe) => (
                <article key={recipe.id} className="cy-work-recipe-card">
                  <div className="cy-work-recipe-head">
                    <strong>{chinese ? recipe.titleZh : recipe.titleEn}</strong>
                    <span className="cy-work-mini-badge is-accent">
                      {chinese ? recipe.tagZh : recipe.tagEn}
                    </span>
                  </div>
                  <p className="cy-work-muted">{chinese ? recipe.summaryZh : recipe.summaryEn}</p>
                  <button type="button" className="cy-btn cy-btn-sm" onClick={() => applyRecipe(recipe)}>
                    {copy.useRecipe}
                  </button>
                </article>
              ))}
            </section>
          )}
          {showImChannels && (
            <section className="cy-work-im-section" aria-label={copy.imChannelsTitle}>
              <div className="cy-work-im-list">
                {imChannels.length === 0 && <p className="cy-work-muted">{copy.imEmpty}</p>}
                {imChannels.map((ch) => (
                  <div key={ch.id} className="cy-work-im-row">
                    <div>
                      <strong>{ch.name}</strong>{" "}
                      <span className="cy-work-mini-badge">{ch.kind}</span>
                      {ch.has_secret && <span className="cy-work-mini-badge is-mint">HMAC</span>}
                      <p className="cy-work-muted cy-mono">{ch.endpoint_url}</p>
                    </div>
                    <div className="cy-work-actions">
                      <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
                        onClick={() => void perform(async () => {
                          await workApi.testImChannel(ch.id);
                        }, chinese ? "测试消息已发送" : "Test card sent")}>
                        {copy.imTest}
                      </button>
                      <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
                        onClick={() => void perform(async () => {
                          await workApi.deleteImChannel(ch.id);
                          await refreshWorkExtras();
                        })}>
                        {copy.imDelete}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              <form className="cy-work-im-form" onSubmit={(e) => {
                e.preventDefault();
                if (!imDraft.name.trim() || !imDraft.endpoint_url.trim()) return;
                void perform(async () => {
                  await workApi.createImChannel({
                    kind: imDraft.kind,
                    name: imDraft.name.trim(),
                    endpoint_url: imDraft.endpoint_url.trim(),
                    secret: imDraft.secret.trim() || null,
                    notify_kinds: ["ask", "notice"],
                  });
                  setImDraft({ kind: "feishu", name: "", endpoint_url: "", secret: "" });
                  await refreshWorkExtras();
                }, copy.saved);
              }}>
                <Field label={copy.imKind}>
                  <CustomSelect
                    value={imDraft.kind}
                    ariaLabel={copy.imKind}
                    options={[
                      { value: "feishu", label: chinese ? "飞书 (Feishu/Lark)" : "Feishu / Lark" },
                      { value: "dingtalk", label: chinese ? "钉钉 (DingTalk)" : "DingTalk" },
                      { value: "wecom", label: chinese ? "企业微信 (WeCom)" : "WeCom" },
                      { value: "slack", label: "Slack" },
                      { value: "discord", label: "Discord" },
                      { value: "webhook", label: chinese ? "通用 Webhook" : "Generic Webhook" },
                    ]}
                    onChange={(val) => setImDraft((prev) => ({ ...prev, kind: val }))}
                  />
                </Field>
                <Field label={copy.imName}>
                  <input required maxLength={120} value={imDraft.name}
                    onChange={(e) => setImDraft((prev) => ({ ...prev, name: e.target.value }))} />
                </Field>
                <Field label={copy.imEndpoint} wide>
                  <input required type="url" placeholder="https://..." value={imDraft.endpoint_url}
                    onChange={(e) => setImDraft((prev) => ({ ...prev, endpoint_url: e.target.value }))} />
                </Field>
                <Field label={copy.imSecret} wide>
                  <input type="password" value={imDraft.secret}
                    onChange={(e) => setImDraft((prev) => ({ ...prev, secret: e.target.value }))} />
                </Field>
                <div className="cy-work-actions is-wide">
                  <button type="submit" className="cy-btn cy-btn-primary cy-btn-sm" disabled={busy}>
                    <IconPlus size={13} />{copy.imAdd}
                  </button>
                </div>
              </form>
            </section>
          )}
        </>}
        {tab === "memory" && !editor && <div className="cy-work-actions cy-work-panel-actions">
          <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" disabled={busy} onClick={addMemory}>
            <IconPlus size={14} />{copy.addMemory}
          </button>
        </div>}
        {tab === "credentials" && !editor && <>
          <div className="cy-work-cred-banner">
            <IconShield size={14} />
            <span>{copy.credBanner}</span>
          </div>
          <div className="cy-work-actions cy-work-panel-actions">
            <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" disabled={busy} onClick={addCredential}>
              <IconPlus size={14} />{copy.addCredential}
            </button>
          </div>
        </>}

        {editor && <form ref={editorRef} className="cy-work-editor" onSubmit={(e) => { e.preventDefault(); void saveEditor(); }}>
          <h2>{editor.type === "plan" ? (editor.item ? copy.editPlan : copy.plan)
            : editor.type === "note" ? copy.noteTitle
              : editor.type === "skill" ? copy.skillTitle
                : editor.type === "credential" ? (editor.id ? copy.editCredential : copy.addCredential)
                  : copy.memory}</h2>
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
                onChange={changePlanProject} /></Field>
              {!editor.item && <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
                onClick={() => void perform(async () => {
                  const projectId = await onPickProject();
                  if (projectId) changePlanProject(projectId);
                })}>{copy.pickProject}</button>}
            </div>
            <Field label={copy.objective} wide><textarea required rows={4} maxLength={1400} value={editor.plan.objective}
              onChange={(e) => setEditor({ ...editor, plan: { ...editor.plan, objective: e.target.value } })} /></Field>
            <Field label={copy.deliverable} wide><textarea required rows={2} maxLength={600} value={editor.plan.deliverable}
              onChange={(e) => setEditor({ ...editor, plan: { ...editor.plan, deliverable: e.target.value } })} /></Field>
            <TriggerEditor value={editor.plan.trigger} copy={copy} chinese={chinese}
              change={(trigger) => setEditor({ ...editor, plan: { ...editor.plan, trigger } })} />
            <label className="cy-work-clear-secret is-wide">
              <input
                type="checkbox"
                checked={editor.plan.silent_when_idle !== false}
                onChange={(e) =>
                  setEditor({
                    ...editor,
                    plan: { ...editor.plan, silent_when_idle: e.target.checked },
                  })
                }
              />
              <span>{copy.silentWhenIdle}</span>
            </label>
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
            <fieldset className="cy-work-days cy-work-cred-picker is-wide">
              <legend>{copy.boundCredentials}</legend>
              <p className="cy-work-muted is-wide">{copy.boundCredentialsHint}</p>
              {pickerCredentials.length > 0 && (
                <div className="cy-work-cred-picker-list">
                  {pickerCredentials.map((cred) => {
                    const checked = editor.plan.credential_ids?.includes(cred.id) ?? false;
                    return (
                      <label key={cred.id} title={cred.label}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setEditor({ ...editor, plan: toggleCredential(editor.plan, cred, e.target.checked) });
                          }}
                        />
                        <IconKey size={11} />
                        <span className="cy-mono">{credentialCaption(cred)}</span>
                      </label>
                    );
                  })}
                </div>
              )}
              {unresolvedKeys(editor.plan, pickerCredentials).map((key) => (
                <button key={key} type="button" className="cy-work-cred-chip" title={copy.credRemove}
                  onClick={() => setEditor({ ...editor, plan: { ...editor.plan,
                    credential_keys: editor.plan.credential_keys?.filter((value) => value !== key),
                  } })}>
                  {copy.unresolvedKey} · {key} <IconX size={11} />
                </button>
              ))}
              {!credLoading && editor.plan.credential_ids?.filter((id) => !pickerCredentials.some((entry) => entry.id === id)).map((id) => (
                <button key={id} type="button" className="cy-work-cred-chip" title={copy.credRemove}
                  onClick={() => setEditor({ ...editor, plan: { ...editor.plan,
                    credential_ids: editor.plan.credential_ids?.filter((value) => value !== id),
                  } })}>
                  {copy.missingRecord} · {id} <IconX size={11} />
                </button>
              ))}
              <input
                type="text"
                placeholder={copy.extraCredKeysPlaceholder}
                value={editor.extraKeysText}
                onChange={(e) => setEditor({ ...editor, extraKeysText: e.target.value })}
              />
            </fieldset>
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
          {editor.type === "credential" && <>
            <Field label={copy.credKey}>
              <input
                required
                maxLength={80}
                pattern="[a-zA-Z0-9._-]+"
                placeholder={copy.credKeyPlaceholder}
                value={editor.draft.key}
                onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, key: e.target.value } })}
              />
            </Field>
            <Field label={copy.credKind}>
              <CustomSelect
                value={editor.draft.kind}
                ariaLabel={copy.credKind}
                options={(["login", "api_token", "cookie", "env", "other"] as CredentialKind[]).map((kind) => ({
                  value: kind,
                  label: credKindLabel(kind),
                }))}
                onChange={(val) => setEditor({ ...editor, draft: { ...editor.draft, kind: val as CredentialKind } })}
              />
            </Field>
            <Field label={copy.credLabel}>
              <input
                maxLength={160}
                placeholder={copy.credLabelPlaceholder}
                value={editor.draft.label}
                onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, label: e.target.value } })}
              />
            </Field>
            <Field label={copy.project}>
              <CustomSelect
                value={editor.draft.scope_chat_id ? "@chat" : editor.draft.project_id || ""}
                ariaLabel={copy.project}
                options={[
                  ...(!memoryChat || (!editor.draft.project_id && !editor.draft.scope_chat_id)
                    ? [{ value: "", label: copy.allProjects }] : []),
                  ...(memoryChat || editor.draft.scope_chat_id ? [{ value: "@chat", label: copy.thisChat }] : []),
                  ...projects.filter((project) => !memoryChat || project.id === memoryChat.project_id)
                    .map((project) => ({ value: project.id, label: project.title })),
                ]}
                onChange={(val) => setEditor({
                  ...editor,
                  draft: {
                    ...editor.draft,
                    project_id: val === "@chat" ? memoryChat?.project_id || null : val || null,
                    scope_chat_id: val === "@chat" ? memoryChatId || null : null,
                  },
                })}
              />
            </Field>
            <Field label={copy.credUrl} wide>
              <input
                type="text"
                maxLength={512}
                placeholder="https://..."
                value={editor.draft.service_url}
                onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, service_url: e.target.value } })}
              />
            </Field>
            <Field label={copy.credUsername}>
              <input
                type="text"
                maxLength={256}
                autoComplete="off"
                value={editor.draft.username}
                onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, username: e.target.value } })}
              />
            </Field>
            <Field label={copy.credSecret}>
              <div className="cy-work-secret-input">
                <input
                  type={showSecretInput ? "text" : "password"}
                  autoComplete="new-password"
                  disabled={editor.draft.clear_secret}
                  placeholder={editor.id && editor.draft.has_existing_secret ? copy.credSecretKeepPlaceholder : copy.credSecretPlaceholder}
                  value={editor.draft.secret}
                  onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, secret: e.target.value } })}
                />
                <button
                  type="button"
                  className="cy-icon-btn"
                  aria-label={showSecretInput ? "Hide secret" : "Show secret"}
                  onClick={() => setShowSecretInput((v) => !v)}
                >
                  {showSecretInput ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                </button>
              </div>
            </Field>
            {editor.id && editor.draft.has_existing_secret && (
              <label className="cy-work-clear-secret is-wide">
                <input
                  type="checkbox"
                  checked={editor.draft.clear_secret}
                  onChange={(e) => setEditor({
                    ...editor,
                    draft: {
                      ...editor.draft,
                      clear_secret: e.target.checked,
                      ...(e.target.checked ? { secret: "" } : {}),
                    },
                  })}
                />
                <span>{copy.credClearSecret}</span>
              </label>
            )}
            <Field label={copy.credNotes} wide>
              <textarea
                rows={2}
                maxLength={1200}
                placeholder={copy.credNotesPlaceholder}
                value={editor.draft.notes}
                onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, notes: e.target.value } })}
              />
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
                <div className={isPage ? "cy-work-group-grid" : "cy-work-group-stack"}>
                  {group === "waiting" && approvals.filter((approval) => approval.state === "pending").map((approval) =>
                    <article className="cy-work-card cy-work-approval" key={approval.id}>
                      <h3>{approval.detail?.title || (approval.detail?.kind === "question" ? copy.pendingQuestion : copy.pendingApproval)}</h3>
                      <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(approval.chat_id)}>{copy.open}</button>
                    </article>)}
                  {group === "waiting" && notices.map((notice) =>
                    <article className="cy-work-card cy-work-notice" key={notice.id}>
                      <header>
                        <h3>{notice.title}</h3>
                        <span className="cy-work-mini-badge is-accent">{notice.kind}</span>
                      </header>
                      <p className="cy-work-result">{notice.text}</p>
                      <div className="cy-work-actions">
                        {notice.chat_id && (
                          <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(notice.chat_id!)}>
                            {copy.open}
                          </button>
                        )}
                        <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
                          onClick={() => void perform(async () => {
                            await workApi.ackNotice(notice.id);
                            await refreshWorkExtras();
                          })}>
                          {copy.ackNotice}
                        </button>
                      </div>
                    </article>)}
                  {grouped[group].map(card)}
                </div>
                {grouped[group].length === 0 && !(group === "waiting" && (approvals.some((a) => a.state === "pending") || notices.length > 0))
                  && <p className="cy-work-empty">{copy.empty}</p>}
              </section>
            ))}
          </div>
        ) : tab === "memory" ? <div className="cy-work-memory-sections">
          {showPersonalDreaming && dreamSettings && (
            <section className="cy-work-card cy-dream-card" aria-label={copy.dreamTitle}>
              <header className="cy-work-memory-head">
                <div className="cy-dream-title-wrap">
                  <h3>{copy.dreamTitle}</h3>
                  <span className={`cy-work-mini-badge ${dreamSettings.enabled ? "is-accent" : ""}`}>
                    {dreamSettings.enabled ? copy.dreamStatusOn : copy.dreamStatusOff}
                  </span>
                </div>
                <div className="cy-dream-stats cy-work-muted">
                  <span>{copy.dreamWatermark} #{dreamSettings.last_processed_seq}</span>
                  {memoryHealth && (
                    <span>{copy.dreamPending} {memoryHealth.unprocessed_top_messages}</span>
                  )}
                  <span>
                    {copy.dreamLastRun} {dreamSettings.last_run_at > 0 ? clock.format(dreamSettings.last_run_at) : copy.dreamNever}
                  </span>
                </div>
              </header>
              <p className="cy-work-muted cy-dream-desc">{copy.dreamSubtitle}</p>
              <div className="cy-dream-controls">
                <label className="cy-dream-toggle">
                  <input
                    type="checkbox"
                    checked={dreamSettings.enabled}
                    disabled={busy}
                    onChange={(e) => {
                      const nextEnabled = e.target.checked;
                      void perform(async () => {
                        const updated = await workApi.updateDreamSettings({ enabled: nextEnabled });
                        setDreamSettings(updated);
                      }, copy.saved);
                    }}
                  />
                  <span>{copy.dreamEnabled}</span>
                </label>
                <label className="cy-dream-idle">
                  <span>{copy.dreamIdleLabel}</span>
                  <CustomSelect
                    value={String(dreamSettings.idle_minutes)}
                    disabled={busy}
                    ariaLabel={copy.dreamIdleLabel}
                    options={[5, 10, 15, 30, 60].map((m) => ({
                      value: String(m),
                      label: `${m} ${copy.dreamIdleMinutes}`,
                    })).concat(
                      [5, 10, 15, 30, 60].includes(dreamSettings.idle_minutes)
                        ? []
                        : [{ value: String(dreamSettings.idle_minutes), label: `${dreamSettings.idle_minutes} ${copy.dreamIdleMinutes}` }]
                    )}
                    onChange={(val) => {
                      const mins = Number(val);
                      if (!Number.isFinite(mins) || mins < 1) return;
                      void perform(async () => {
                        const updated = await workApi.updateDreamSettings({ idle_minutes: mins });
                        setDreamSettings(updated);
                      }, copy.saved);
                    }}
                  />
                </label>
                <div className="cy-dream-actions">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={busy}
                    onClick={() => void perform(async () => {
                      const res = await workApi.consolidateMemory();
                      setFeedback(
                        res.ran
                          ? (chinese
                              ? `做梦完成：更新 ${res.episodes_saved} 条情节、完结 ${res.episodes_resolved} 条、偏好 ${res.preferences_saved} 条（已处理至 #${res.processed_through_seq}）。`
                              : `Dream completed: ${res.episodes_saved} episodes updated, ${res.episodes_resolved} resolved, ${res.preferences_saved} preferences saved (through #${res.processed_through_seq}).`)
                          : (chinese
                              ? `暂未执行做梦：${res.reason}`
                              : `Dream skipped: ${res.reason}`)
                      );
                    })}
                  >
                    {busy ? copy.dreamRunning : copy.dreamNow}
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm cy-btn-primary"
                    disabled={busy}
                    onClick={() => void perform(async () => {
                      const res = await workApi.reconcileMemory();
                      setFeedback(
                        chinese
                          ? `整理合并完成：合并 ${res.episodes_merged} 条碎片情节、完结 ${res.episodes_resolved} 条、去重 ${res.preferences_deduped} 条偏好、清理 ${res.fts_orphans_pruned} 条孤儿索引。`
                          : `Reconciled: merged ${res.episodes_merged} fragmented episodes, resolved ${res.episodes_resolved}, deduped ${res.preferences_deduped} preferences, pruned ${res.fts_orphans_pruned} FTS orphans.`
                      );
                    })}
                  >
                    {busy ? copy.dreamRunning : copy.reconcileNow}
                  </button>
                </div>
              </div>
            </section>
          )}

          <section className="cy-work-group" aria-label={copy.coreMemoriesTitle}>
            {showPersonalDreaming && <h2>{copy.coreMemoriesTitle} ({memories.length})</h2>}
            <div className="cy-work-memory-list">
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
            </div>
          </section>

          {showPersonalDreaming && (() => {
            const activeCount = episodes.filter((ep) => ep.status === "active").length;
            const resolvedCount = episodes.length - activeCount;
            const needle = episodeQuery.trim().toLowerCase();
            const filteredEpisodes = episodes.filter((ep) => {
              if (episodeFilter !== "all" && ep.status !== episodeFilter) return false;
              if (!needle) return true;
              return (
                ep.topic.toLowerCase().includes(needle) ||
                ep.summary.toLowerCase().includes(needle) ||
                ep.entities.some((ent) => ent.toLowerCase().includes(needle))
              );
            });
            return (
              <section className="cy-work-group" aria-label={copy.episodesTitle}>
                <div className="cy-episode-toolbar">
                  <h2>
                    {copy.episodesTitle} ({episodes.length} · {copy.episodeActive} {activeCount} / {copy.episodeResolved} {resolvedCount})
                  </h2>
                  <div className="cy-episode-controls">
                    <div className="cy-episode-filters" role="group" aria-label={copy.episodesTitle}>
                      {(["all", "active", "resolved"] as const).map((statusKey) => (
                        <button
                          key={statusKey}
                          type="button"
                          className={`cy-btn cy-btn-sm ${episodeFilter === statusKey ? "is-active" : ""}`}
                          onClick={() => setEpisodeFilter(statusKey)}
                        >
                          {statusKey === "all"
                            ? copy.episodeAll
                            : statusKey === "active"
                              ? copy.episodeActive
                              : copy.episodeResolved}
                        </button>
                      ))}
                    </div>
                    <input
                      type="search"
                      className="cy-episode-search"
                      placeholder={copy.episodeSearchPlaceholder}
                      value={episodeQuery}
                      onChange={(e) => setEpisodeQuery(e.target.value)}
                    />
                  </div>
                </div>
                <div className="cy-work-memory-list">
                  {filteredEpisodes.length === 0 && <p className="cy-work-empty">{copy.episodeEmpty}</p>}
                  {filteredEpisodes.map((ep) => (
                    <article key={ep.id} className={`cy-work-card is-episode is-${ep.status}`}>
                      <header className="cy-work-memory-head">
                        <h3 className="cy-episode-topic">{ep.topic}</h3>
                        <span className={`cy-work-mini-badge ${ep.status === "active" ? "is-accent" : ""}`}>
                          {ep.status === "active" ? copy.episodeActive : copy.episodeResolved}
                        </span>
                      </header>
                      {ep.entities.length > 0 && (
                        <div className="cy-episode-entities">
                          {ep.entities.map((ent) => (
                            <span key={ent} className="cy-episode-entity">{ent}</span>
                          ))}
                        </div>
                      )}
                      <p className="cy-work-result">{ep.summary}</p>
                      <p className="cy-work-muted cy-work-memory-meta">
                        <span className="cy-mono">{copy.episodeMessages} #{ep.seq_start}..#{ep.seq_end}</span>
                        <span>{clock.format(ep.updated_at)}</span>
                      </p>
                      <div className="cy-work-actions">
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm"
                          disabled={busy}
                          onClick={() => void perform(async () => {
                            await workApi.updateEpisode(ep.id, {
                              status: ep.status === "active" ? "resolved" : "active",
                            });
                          }, copy.saved)}
                        >
                          {ep.status === "active" ? copy.episodeMarkResolved : copy.episodeReopen}
                        </button>
                        <button
                          type="button"
                          className="cy-btn cy-btn-sm cy-work-btn-danger"
                          disabled={busy}
                          onClick={() => {
                            if (window.confirm(copy.confirmDeleteEpisode)) {
                              void perform(async () => {
                                await workApi.deleteEpisode(ep.id);
                              });
                            }
                          }}
                        >
                          {copy.episodeDelete}
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            );
          })()}
        </div> : <div className="cy-work-memory-list">
          {credentials.length === 0 && <p className="cy-work-empty">{copy.empty}</p>}
          {credentials.map((cred) => {
            const scopeTone = cred.scope_chat_id
              ? "chat"
              : cred.project_id
                ? "project"
                : "global";
            const scopeLabel = cred.scope_chat_id
              ? chats.find((chat) => chat.id === cred.scope_chat_id)?.title || copy.thisChat
              : projectTitle(cred.project_id);
            return <article key={cred.id} className="cy-work-card is-credential">
              <header className="cy-work-memory-head">
                <div className="cy-work-cred-title">
                  <h3>{cred.label}</h3>
                  <span className="cy-work-cred-chip cy-mono">
                    <IconKey size={11} />
                    <span>{cred.cred_key}</span>
                  </span>
                </div>
                <div className="cy-work-cred-badges">
                  <span className="cy-work-scope-pill" data-scope={scopeTone} title={scopeLabel}>
                    {scopeLabel}
                  </span>
                  <span className="cy-work-expiry-pill">{credKindLabel(cred.kind)}</span>
                </div>
              </header>
              <div className="cy-work-cred-fields">
                {cred.service_url && (
                  <p className="cy-work-muted cy-work-cred-line">
                    <span>{copy.credUrl} · </span>
                    <span className="cy-mono">{cred.service_url}</span>
                  </p>
                )}
                {cred.username && (
                  <p className="cy-work-muted cy-work-cred-line">
                    <span>{copy.credUsername} · </span>
                    <span className="cy-mono">{cred.username}</span>
                  </p>
                )}
                <p className="cy-work-cred-secret-row">
                  <span className={cred.has_secret ? "cy-work-cred-secret-badge is-protected" : "cy-work-cred-secret-badge"}>
                    <IconShield size={11} />
                    <span>{cred.has_secret ? `${copy.credEncrypted} · ••••••••` : copy.credNoSecret}</span>
                  </span>
                </p>
                {cred.notes && <p className="cy-work-result">{cred.notes}</p>}
              </div>
              <p className="cy-work-muted cy-work-memory-meta">
                <span>{copy.source} · {cred.source}</span>
                {cred.last_used_at && (
                  <span className="cy-work-expiry-pill">
                    {copy.credLastUsed} {clock.format(cred.last_used_at)}
                  </span>
                )}
              </p>
              <div className="cy-work-actions">
                {cred.source_chat_id && <button type="button" className="cy-btn cy-btn-sm"
                  onClick={() => onOpenChat(cred.source_chat_id!)}>{copy.sourceConversation}</button>}
                <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => editCredential(cred)}>
                  {copy.edit}
                </button>
                <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => {
                  if (window.confirm(copy.confirmDeleteCred)) {
                    void perform(async () => { await workApi.deleteCredential(cred.id); });
                  }
                }}>{copy.credRemove}</button>
              </div>
            </article>;
          })}
        </div>}
      </div>
    </aside>
  );
}
