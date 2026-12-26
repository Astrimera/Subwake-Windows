import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../i18n";
import { modelLabel } from "../../lib/modelSelection";
import { activeModal } from "../../lib/dialogFocus";
import { desktopBridge, makeRequestId } from "../../lib/ipc";
import { awaitingWorkReceipt, submitWorkRequest } from "../../lib/workRequests";
import { nextWorkCalendar, workPlanIssue, workScheduleLabel, zoneName } from "../../lib/workSchedule";
import {
  initialWorkTrigger, planWithLocalTime, workApi,
  type AgentCredential, type CredentialKind, type DreamSettings,
  type MemoryHealthCounts, type PersonalEpisode, type Responsibility,
  type ResponsibilityView, type WorkMemory, type WorkPlan, type WorkProposal, type WorkRun,
  type LocalDelivery, type WorkSkillDraft, type WorkTrigger,
} from "../../lib/responsibilities";
import { formatScheduleSummary } from "../../lib/automationSchedule";
import { WORK_RECIPES, type WorkRecipe } from "../../lib/workRecipes";
import { eligibleCredentials, resolveTypedCredentials, toggleCredential, unresolvedKeys } from "../../lib/workCredentialBindings";
import type {
  AutomationItem,
  V1Approval,
  V1Chat,
  V1ImChannelSummary,
  V1Model,
  V1Project,
} from "../../types/protocol";
import { CustomSelect } from "../CustomSelect";
import { MemoryLibrary, type MemoryEditor } from "./MemoryLibrary";
import { draftField, useDraftField } from "../../lib/workDrafts";
import { legacyGroup, workGroup, workGroups, workNeedsResume, workQueue, workRunning, type WorkFilter } from "../../lib/workQueue";
import { NotificationChannels } from "./NotificationChannels";
import { NoticeInbox } from "./NoticeInbox";
import { WebhookSecret, WorkActionDialog, type WorkDecision } from "./WorkActionDialog";
import { EpisodeCard } from "./EpisodeCard";
import { episodeArchive } from "../../lib/memoryPreferences";
import { LocalDeliveryBadge, LocalDeliveryField } from "../LocalDeliveryField";
import { ReminderSection, type ReminderControls } from "../ReminderCards";
import { IconCalendar, IconChat, IconDatabase, IconEye, IconEyeOff, IconKey, IconPlus, IconSearch, IconShield, IconTrash, IconX } from "../Icons";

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
  noticesTitle: "Recent alerts",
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
  credKeyInvalid: "Use 1–80 letters (A–Z), digits, dots, underscores or hyphens. The key cannot be . or ..",
  credKeyTaken: "That key is in use here. Edit the existing credential or choose another key or scope.",
  credChanged: "This credential changed elsewhere. Cancel and reopen it to see the latest version.",
  credShow: "Show secret", credHide: "Hide secret",
  credSearch: "Search key, name, service or scope", credNoMatch: "No credentials match this search.",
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
export type WorkCopy = typeof en;
type Copy = WorkCopy;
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
  noticesTitle: "最近提醒",
  minutes: "运行间隔（分钟）", time: "时间", days: "每周运行日", timezone: "UTC 偏移", owner: "仓库所有者", repository: "仓库名",
  branch: "分支", poll: "检查间隔（分钟）", githubHelp: "首次检查记录当前提交，分支出现新提交时才开始运行。",
  model: "模型", defaultModel: "后端默认模型", effort: "思考等级", defaultEffort: "模型默认",
  accept: "创建事项", save: "保存修改", cancel: "取消", dismiss: "关闭",
  ongoing: "进行中", waiting: "待处理", delivered: "已交付", empty: "暂无",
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
  credKeyInvalid: "键名限 1–80 个英文字母、数字、点、下划线或连字符，不能是 . 或 ..",
  credKeyTaken: "这个范围内已有同名凭据。请编辑原记录，或换一个键名或范围。",
  credChanged: "这条凭据已在别处修改。请取消本次编辑，重新打开查看最新内容。",
  credShow: "显示密钥", credHide: "隐藏密钥",
  credSearch: "搜索键名、名称、服务或范围", credNoMatch: "没有匹配的凭据。",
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
  dreamTitle: "记忆整理",
  dreamSubtitle: "从总控的近期对话中整理出话题和长期偏好。你也可以手动合并相近记录，清理重复内容。",
  dreamEnabled: "空闲时自动整理",
  dreamIdleLabel: "等待时间",
  dreamIdleMinutes: "分钟",
  dreamNow: "立即整理",
  reconcileNow: "合并与去重",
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
  | { type: "plan"; item?: ResponsibilityView; key: string; projectId: string; plan: WorkPlan; extraKeysText: string; delivery?: LocalDelivery; triggers?: Partial<Record<WorkTrigger["kind"], WorkTrigger>> }
  | { type: "note"; item: ResponsibilityView; key: string; text: string; expiry: "auto" | "week" | "ongoing" }
  | { type: "skill"; itemId: string; result: string | null; draft: WorkSkillDraft }
  | { type: "credential"; id?: string; expectedUpdatedAt?: number; draft: CredentialFormDraft };

export type WorkPanelTab = "work" | "memory" | "credentials";

export function createWorkDrafts(proposal?: WorkProposal) {
  return {
    work: draftField<Editor | null>(proposal ? {
      type: "plan", key: proposal.request_id, projectId: proposal.project_id || "",
      plan: planWithLocalTime(proposal), extraKeysText: "", delivery: proposal.reviewedDelivery,
    } : null),
    credentials: draftField<Editor | null>(null),
    memory: draftField<MemoryEditor | null>(null),
    busy: draftField(false),
  };
}

interface Props {
  tab: WorkPanelTab;
  drafts?: ReturnType<typeof createWorkDrafts>;
  active?: boolean;
  focusItem?: { id: string } | null;
  onFocused?: (target: { id: string }) => void;
  variant?: "panel" | "page" | "embedded";
  onSelectTab?: (tab: WorkPanelTab) => void;
  coordinatorName?: string | null;
  memoryChat?: Pick<V1Chat, "id" | "project_id">;
  memoryRevisions?: boolean;
  onOpenMemorySource?: (chatId: string, seq: number) => void;
  proposal?: WorkProposal;
  reminders?: ReminderControls;
  recurringSupported?: boolean;
  items: ResponsibilityView[];
  legacyAutomations?: AutomationItem[];
  workLoading: boolean;
  workError: string;
  projects: V1Project[];
  models: V1Model[];
  approvals: V1Approval[];
  chats: V1Chat[];
  onPickProject: () => Promise<string | undefined>;
  onOpenChat: (id: string, seq?: number) => void;
  onClose: () => void;
  onPlanInChat?: () => void;
  onCreated: (item: Responsibility) => void;
  onRefreshWork: () => void;
}

function skippedDream(reason: string, chinese: boolean) {
  switch (reason) {
    case "insufficient unprocessed messages":
      return chinese ? "总控没有需要整理的新消息。" : "No new coordinator messages to consolidate.";
    case "top chat has an active run":
      return chinese ? "总控正在执行任务，请等任务结束后再整理。" : "The coordinator is busy. Try again when the task finishes.";
    case "consolidation already running":
      return chinese ? "记忆正在整理中，完成后会自动更新。" : "Memory consolidation is already in progress.";
    case "no summary model available":
      return chinese ? "暂无可用的摘要模型，请在设置中检查模型连接。" : "Check the summary model connection in Settings.";
    default:
      return chinese ? `本次未整理（${reason}）` : `Skipped this pass (${reason})`;
  }
}

function reconcileNote(reason: string, chinese: boolean) {
  if (!reason?.startsWith("reconciled (mechanical")) return "";
  if (reason.includes("no model")) return chinese ? " 未配置摘要模型，本次仅按规则合并。" : " No summary model configured. Used rule-based matching only.";
  if (reason.includes("timeout")) return chinese ? " 摘要模型超时，本次仅按规则合并。" : " The summary model timed out. Used rule-based matching only.";
  return chinese ? " 未取得有效模型结果，本次仅按规则合并。" : " No usable model response. Used rule-based matching only.";
}

function Field({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return <label className={wide ? "cy-work-field is-wide" : "cy-work-field"}><span>{label}</span>{children}</label>;
}

function CalendarPreview({ trigger, chinese, paused }: {
  trigger: Extract<WorkTrigger, { kind: "calendar" }>; chinese: boolean; paused: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setTimeout(() => setNow(Date.now()), 60_010 - now % 60_000);
    return () => clearTimeout(timer);
  }, [now]);
  const at = nextWorkCalendar(trigger, now);
  if (at == null) return null;
  const when = new Date(at).toLocaleString(chinese ? "zh-CN" : "en-US", {
    month: "short", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit",
  });
  return <p className="cy-work-muted cy-work-calendar-preview is-wide" role="status">
    {workScheduleLabel(trigger, chinese)}
    <br />
    {paused ? (chinese ? "已暂停，恢复后才会运行" : "Paused until resumed")
      : (chinese ? "下次运行（本机时间）" : "Next run (local time) ") }
    {!paused && <time dateTime={new Date(at).toISOString()}>{when}</time>}
  </p>;
}

function TriggerEditor({ value, triggers, change, copy, chinese, paused }: {
  value: WorkTrigger;
  triggers?: Partial<Record<WorkTrigger["kind"], WorkTrigger>>;
  change: (trigger: WorkTrigger) => void;
  copy: Copy;
  chinese: boolean;
  paused: boolean;
}) {
  const localOffset = -new Date().getTimezoneOffset();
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
          onChange={(val) => {
            const kind = val as WorkTrigger["kind"];
            change(triggers?.[kind] ?? initialWorkTrigger(kind));
          }}
        />
      </Field>
      {value.kind === "interval" && (
        <Field label={copy.minutes}><input required type="number" min={1} max={1440}
          value={Number.isFinite(value.minutes) ? value.minutes : ""} onChange={(e) => change({ ...value, minutes: e.currentTarget.valueAsNumber })} /></Field>
      )}
      {value.kind === "calendar" && (
        <>
          <Field label={copy.time}>
            <input required type="time" value={Number.isFinite(value.hour) && Number.isFinite(value.minute)
              ? `${String(value.hour).padStart(2,"0")}:${String(value.minute).padStart(2,"0")}` : ""}
              onChange={(e) => {
                const [hour, minute] = e.currentTarget.value ? e.currentTarget.value.split(":").map(Number) : [NaN, NaN];
                change({ ...value, hour, minute });
              }} />
          </Field>
          <div className="cy-work-offset">
            <Field label={`${copy.timezone} (${chinese ? "分钟" : "minutes"})`}>
              <input required type="number" min={-840} max={840} value={Number.isFinite(value.offset_minutes) ? value.offset_minutes : ""}
                onChange={(e) => change({ ...value, offset_minutes: e.currentTarget.valueAsNumber })} />
            </Field>
            <button type="button" className="cy-work-inline-btn" disabled={value.offset_minutes === localOffset}
              onClick={() => change({ ...value, offset_minutes: localOffset })}>
              {chinese ? "使用本机 " : "Use local "}{zoneName(localOffset)}
            </button>
          </div>
          <fieldset className="cy-work-days is-wide">
            <legend>{copy.days}</legend>
            <div className="cy-work-actions cy-work-day-presets">
              {[
                { label: chinese ? "每天" : "Daily", days: [0,1,2,3,4,5,6] },
                { label: chinese ? "周一至周五" : "Mon–Fri", days: [1,2,3,4,5] },
                { label: chinese ? "周末" : "Weekends", days: [0,6] },
              ].map(option => <button key={option.label} type="button" className="cy-btn cy-btn-ghost cy-btn-sm"
                aria-pressed={option.days.length === value.days.length && option.days.every(d => value.days.includes(d))}
                onClick={() => change({ ...value, days: option.days })}>{option.label}</button>)}
            </div>
            {(chinese ? ["周日","周一","周二","周三","周四","周五","周六"] : ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"]).map((day, idx) => (
              <label key={day}><input type="checkbox" checked={value.days.includes(idx)} onChange={(e) => change({
                ...value,
                days: e.target.checked ? [...value.days, idx].sort() : value.days.filter((d) => d !== idx),
              })} />{day}</label>
            ))}
          </fieldset>
        </>
      )}
      {value.kind === "calendar" && <CalendarPreview trigger={value} chinese={chinese} paused={paused} />}
      {value.kind === "github" && (
        <>
          <Field label={copy.owner}>
            <input required value={value.owner} onChange={(e) => change({ ...value, owner: e.target.value.trim() })} />
          </Field>
          <Field label={copy.repository}>
            <input required value={value.repo} onChange={(e) => change({ ...value, repo: e.target.value.trim() })} />
          </Field>
          <Field label={copy.branch}><input required value={value.branch} onChange={(e) => change({ ...value, branch: e.target.value })} /></Field>
          <Field label={copy.poll}><input required type="number" min={5} max={1440} value={Number.isFinite(value.minutes) ? value.minutes : ""}
            onChange={(e) => change({ ...value, minutes: e.currentTarget.valueAsNumber })} /></Field>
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
            <input required type="number" min={1} max={1440} value={Number.isFinite(value.minutes) ? value.minutes : ""}
              onChange={(e) => change({ ...value, minutes: e.currentTarget.valueAsNumber })} />
          </Field>
          <p className="cy-work-muted is-wide">{copy.probeUrlHelp}</p>
        </>
      )}
      {value.kind === "command_probe" && (
        <>
          <Field label={copy.probeCommand} wide>
            <input required placeholder="git status --short" maxLength={2000} value={value.command}
              onChange={(e) => change({ ...value, command: e.target.value })} />
          </Field>
          <Field label={copy.poll}>
            <input required type="number" min={1} max={1440} value={Number.isFinite(value.minutes) ? value.minutes : ""}
              onChange={(e) => change({ ...value, minutes: e.currentTarget.valueAsNumber })} />
          </Field>
          <p className="cy-work-muted is-wide">{copy.probeCommandHelp}</p>
        </>
      )}
    </>
  );
}

function statusOf(item: ResponsibilityView, copy: Copy) {
  const group = workGroup(item);
  if (group === "waiting") {
    if (item.pending_probe_approval || item.runs.some(run => run.run_state === "waiting_approval")) return copy.pendingApproval;
    return item.model_unavailable || item.runs.some(run => run.run_state === "needs_recovery") ? copy.waiting : copy.failed;
  }
  if (group === "ready" && item.runs[0]?.run_state === "cancelled") return copy.stopped;
  return copy[group];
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


export function WorkPanel({
  memoryRevisions = false, onOpenMemorySource,
  tab, variant = "panel", active = true, drafts, focusItem, onFocused, onSelectTab, coordinatorName = null, memoryChat, proposal, items, legacyAutomations = [], workLoading, workError, projects, models, approvals, chats,
  onPickProject, onOpenChat, onClose, onPlanInChat, onCreated, onRefreshWork, reminders, recurringSupported,
}: Props) {
  const isPage = variant === "page";
  const isEmbedded = variant === "embedded";
  const { locale, t } = useI18n();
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
  const episodePages = useRef(1);
  const [dreamSettings, setDreamSettings] = useState<DreamSettings | null>(null);
  const [memoryHealth, setMemoryHealth] = useState<MemoryHealthCounts | null>(null);
  const lastFailure = memoryHealth?.last_failure;
  const [episodeFilter, setEpisodeFilter] = useState<"all" | "active" | "resolved">("all");
  const [episodeQuery, setEpisodeQuery] = useState("");
  const [credentials, setCredentials] = useState<AgentCredential[]>([]);
  const [credentialQuery, setCredentialQuery] = useState("");
  const [noticeHistory, setNoticeHistory] = useState(false);
  const [imChannels, setImChannels] = useState<V1ImChannelSummary[]>([]);
  const [showRecipes, setShowRecipes] = useState(false);
  const [showImChannels, setShowImChannels] = useState(false);
  const [decision, setDecision] = useState<WorkDecision | null>(null);
  const [channelError, setChannelError] = useState(false);
  const extrasRequest = useRef(0);
  const [rotatedSecretInfo, setRotatedSecretInfo] = useState<{
    responsibilityId: string;
    secret: string;
    webhookPath: string;
  } | null>(null);
  const [showSecretInput, setShowSecretInput] = useState(false);
  const [localDrafts] = useState(() => createWorkDrafts(proposal));
  const fields = drafts ?? localDrafts;
  const [workEditor, setWorkEditor] = useDraftField(fields.work);
  const [credentialEditor, setCredentialEditor] = useDraftField(fields.credentials);
  const [memoryEditor, setMemoryEditor] = useDraftField(fields.memory);
  const [busy, setBusy] = useDraftField(fields.busy);
  const editor = tab === "credentials" ? credentialEditor : tab === "work" ? workEditor : null;
  const setEditor = tab === "credentials" ? setCredentialEditor : setWorkEditor;
  const draftLabel = chinese ? "有未保存的编辑" : "Unsaved changes";
  const [showRemindersInEditor, setShowRemindersInEditor] = useState(false);
  const editingDelivery = recurringSupported && editor?.type === "plan"
    ? editor.delivery ?? editor.item?.local_delivery ?? "off" : "off";
  const [memoryLoading, setMemoryLoading] = useState(tab === "memory");
  const [credLoading, setCredLoading] = useState(tab !== "memory");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const requestSeq = useRef(0);
  const credRequestSeq = useRef(0);
  const editorRef = useRef<HTMLFormElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const activeEditor = editor?.type;
  const credentialForm = editor?.type === "credential" ? editor : null;
  const credentialKey = credentialForm?.draft.key.trim().toLowerCase() || "";
  const credentialKeyError = !credentialForm || !credentialKey ? "" :
    !/^[a-zA-Z0-9._-]{1,80}$/.test(credentialForm.draft.key.trim()) || credentialKey === "." || credentialKey === ".."
      ? copy.credKeyInvalid
      : credentials.some((entry) => entry.id !== credentialForm.id && entry.cred_key === credentialKey &&
          entry.project_id === credentialForm.draft.project_id && entry.scope_chat_id === credentialForm.draft.scope_chat_id)
        ? copy.credKeyTaken : "";
  const staleCredential = credentialForm?.id && !credLoading &&
    credentials.find((entry) => entry.id === credentialForm.id)?.updated_at !== credentialForm.expectedUpdatedAt;
  const credentialBlocked = Boolean(credentialForm && (!credentialKey || credentialKeyError || staleCredential));
  const expandedCards = useRef(new Set<string>());
  const planIssue = editor?.type === "plan" ? workPlanIssue(editor.plan, editor.projectId, chinese) : "";
  const clock = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const credentialScope = (entry: AgentCredential) => entry.scope_chat_id
    ? chats.find((chat) => chat.id === entry.scope_chat_id)?.title || copy.thisChat
    : entry.project_id
      ? projects.find((project) => project.id === entry.project_id)?.title || (chinese ? "项目不可用" : "Unavailable project")
      : copy.allProjects;
  const credentialTerms = credentialQuery.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const visibleCredentials = !credentialTerms.length || tab !== "credentials" ? credentials : credentials.filter(entry => {
    const text = [entry.cred_key, entry.label, entry.service_url, credentialScope(entry), credKindLabel(entry.kind)]
      .join(" ").toLowerCase();
    return credentialTerms.every(term => text.includes(term));
  });
  const pickerCredentials = editor?.type === "plan" ? eligibleCredentials(credentials, editor.projectId) : [];
  const credentialCaption = (entry: AgentCredential) =>
    `${entry.cred_key} · ${entry.project_id ? projects.find((p) => p.id === entry.project_id)?.title || entry.project_id : copy.allProjects}`;
  const memoryChatId = memoryChat?.id;
  const showPersonalDreaming = !memoryChatId || memoryChatId === "top";

  const refreshMemory = useCallback(async () => {
    const seq = ++requestSeq.current;
    try {
      if (showPersonalDreaming) {
        const [memoryRes, episodesRes] = await Promise.allSettled([
          workApi.memories(memoryChatId),
          episodeArchive(memoryRevisions ? episodePages.current : 1, () => seq === requestSeq.current),
        ]);
        if (seq === requestSeq.current) {
          if (memoryRes.status === "fulfilled") setMemories(memoryRes.value.items);
          if (episodesRes.status === "fulfilled") {
            setEpisodes(episodesRes.value.episodes || []);
            setDreamSettings(episodesRes.value.dream_settings || null);
            setMemoryHealth(episodesRes.value.health || null);
          }
          if (memoryRes.status === "rejected") throw memoryRes.reason;
          if (episodesRes.status === "rejected") throw episodesRes.reason;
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
  }, [memoryChatId, showPersonalDreaming, memoryRevisions]);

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
    const ticket = ++extrasRequest.current;
    try {
      const result = await workApi.imChannels();
      if (ticket !== extrasRequest.current) return;
      setImChannels(result.items || []);
      setChannelError(false);
    } catch {
      if (ticket === extrasRequest.current) setChannelError(true);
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
    const offStream = desktopBridge.onV1StreamStatus(({ state }) => {
      if (state !== "resync" && state !== "connected") return;
      if (tab === "memory") void refreshMemory();
      else {
        void refreshCredentials();
        if (tab === "work") void refreshWorkExtras();
      }
    });
    const off = desktopBridge.onV1Event((event) => {
      if (event.kind === "work.memory_changed" && tab === "memory") void refreshMemory();
      if (event.kind === "credentials.changed" && (tab === "credentials" || tab === "work")) {
        void refreshCredentials();
      }
      if (event.kind === "im_channels.changed" && tab === "work") {
        void refreshWorkExtras();
      }
    });
    return () => {
      requestSeq.current += 1;
      credRequestSeq.current += 1;
      extrasRequest.current += 1;
      offStream();
      off();
    };
  }, [refreshCredentials, refreshMemory, refreshWorkExtras, tab]);

  useEffect(() => {
    if (!activeEditor) return;
    setFeedback("");
    editorRef.current?.scrollIntoView({ block: "nearest" });
    if (activeEditor === "credential") editorRef.current?.querySelector("input")?.focus({ preventScroll: true });
  }, [activeEditor]);

  useEffect(() => {
    if (!showSecretInput) return;
    const hide = () => setShowSecretInput(false);
    if (!active || activeEditor !== "credential" || tab !== "credentials") hide();
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("blur", hide);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [showSecretInput, active, activeEditor, tab]);

  useEffect(() => {
    if (!editor || tab !== "work") setShowRemindersInEditor(false);
    else if (reminders?.deliveryJump) setShowRemindersInEditor(true);
  }, [activeEditor, tab, reminders?.deliveryJump]);

  async function perform(action: () => Promise<void>, message = "") {
    setBusy(true);
    setFeedback("");
    setError("");
    try {
      await action();
      if (message) setFeedback(message);
    } catch (failure) {
      const message = displayError(failure);
      setError(message.includes("another credential in this scope") ? copy.credKeyTaken :
        message.includes("credential changed") ? copy.credChanged :
        message.includes("resume this responsibility before running it")
          ? (chinese ? "此事项已暂停，请先恢复再运行。" : "This item is paused. Resume it before running.") :
        message.includes("responsibility changed") || message.includes("notification channel changed")
          ? (chinese ? "信息已更新，请核对后重试。" : "This item changed. Check the latest details and try again.") : message);
    } finally {
      setBusy(false);
      if (tab === "memory") void refreshMemory();
      else if (tab === "credentials") void refreshCredentials();
      else {
        onRefreshWork();
        void refreshCredentials();
        if (showImChannels) void refreshWorkExtras();
      }
    }
  }

  function submitRun(id: string, action: "manual" | "trial" | number) {
    void perform(async () => {
      await submitWorkRequest(id, action, key => {
        if (typeof action === "number") return workApi.replayRun(id, action, key);
        return action === "trial" ? workApi.trial(id, key) : workApi.run(id, key);
      });
      // A retry may be the first request that actually reached the scheduler.
      setFeedback(chinese ? "请求已受理，可在执行记录查看进度。" : "Request accepted. Check run history for progress.");
    });
  }

  function selectTab(next: WorkPanelTab) {
    if (next === tab || busy) return;
    setFeedback("");
    setError("");
    setShowSecretInput(false);
    onSelectTab?.(next);
  }

  function beginWorkEdit(next: Editor) {
    if (!workEditor) return setWorkEditor(next);
    setDecision({
      title: chinese ? "切换编辑内容？" : "Switch editors?",
      detail: chinese ? "切换会放弃当前事项中尚未保存的内容。" : "You’ll lose the unsaved changes in this schedule.",
      label: chinese ? "放弃并切换" : "Discard and switch",
      action: () => {
        setError("");
        setWorkEditor(next);
        editorRef.current?.scrollIntoView({ block: "nearest" });
      },
    });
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


  function addCredential() {
    setError("");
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
    setError("");
    setShowSecretInput(false);
    setEditor({
      type: "credential",
      id: entry.id,
      expectedUpdatedAt: entry.updated_at,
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
    if (!editor || busy || credentialBlocked || planIssue) return;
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
          const delivery = recurringSupported && !reminders?.followupsReadonly ? form.delivery : undefined;
          if (form.item) await workApi.update(form.item, { plan: planToSave, local_delivery: delivery });
          else {
            onCreated(await workApi.create(form.key, form.projectId || null, planToSave, delivery));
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
        case "credential": {
          const d = form.draft;
          if (form.id) {
            await workApi.updateCredential(form.id, {
              expected_updated_at: form.expectedUpdatedAt,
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
              create_only: true,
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
          setCredentialQuery("");
          break;
        }
      }
      if (form.type === "plan") clearFilter();
      setEditor(null);
      headingRef.current?.focus();
    }, form.type === "skill" ? copy.skillSaved : form.type === "note" ? copy.noteSaved : copy.saved);
  }

  function startSkill(item: ResponsibilityView, run: WorkRun) {
    if (!run.run_id) return;
    beginWorkEdit({
      type: "skill", itemId: item.id, result: run.result,
      draft: {
        run_id: run.run_id,
        name: `subwake-work-${item.id.slice(0, 8)}`,
        description: item.plan.title,
        instructions: `# ${item.plan.title}\n\n${item.plan.objective}\n\n## ${copy.deliverable}\n\n${item.plan.deliverable}`,
      },
    });
  }

  const deliveryOf = (item: ResponsibilityView) => recurringSupported ? item.local_delivery ?? "off" : "off";
  const showFollowups = reminders?.workCommitments || reminders?.recurringSupported;
  const focusCard = useRef<HTMLElement>(null);
  const [filter, setFilter] = useState<WorkFilter>("all");
  const [search, setSearch] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const scope = tab === "work" && !editor;
  const queue = useMemo(() => workQueue(items, legacyAutomations, projects,
    scope ? search : "", scope ? filter : "all", chinese),
    [items, legacyAutomations, projects, scope, search, filter, chinese]);
  const { grouped, counts, older } = queue;
  const labels = {
    all: chinese ? "全部" : "All", waiting: copy.waiting, active: copy.active, planned: copy.planned,
    ready: chinese ? "手动事项" : "Manual", paused: copy.paused, delivered: copy.delivered,
  };
  const filterActive = !!search || filter !== "all";
  const showFilter = items.length + legacyAutomations.length > 1 || filterActive;
  const clearFilter = () => { setSearch(""); setFilter("all"); };

  useEffect(() => {
    if (!active || !focusItem || tab !== "work") return;
    if (filterActive) {
      clearFilter();
      return;
    }
    const timer = requestAnimationFrame(() => {
      const row = focusCard.current;
      if (row) {
        row.scrollIntoView({ block: "center" });
        row.focus({ preventScroll: true });
      } else if (workLoading) return;
      else setFeedback(chinese ? "未找到这项计划，请检查是否已删除。" : "This plan may have been removed.");
      onFocused?.(focusItem);
    });
    return () => cancelAnimationFrame(timer);
  }, [active, focusItem, filterActive, onFocused, tab, workLoading, chinese]);

  useEffect(() => {
    if (!active || !isPage || !scope || !showFilter) return;
    const find = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "f"
          || event.isComposing || event.defaultPrevented || activeModal()) return;
      const field = inputRef.current;
      if (!field || !field.getClientRects().length || field.closest("[inert]")) return;
      event.preventDefault();
      field.scrollIntoView({ block: "center" });
      field.focus({ preventScroll: true });
      field.select();
    };
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, [active, isPage, scope, showFilter]);

  const filterHint = chinese ? "搜索事项、项目或触发方式" : "Search plans, projects or triggers";
  const filterBar = showFilter && scope && (
    <div className="cy-work-filter" role="search" aria-label={filterHint}>
      <label className="cy-memory-search">
        <IconSearch size={14} />
        <input ref={inputRef} type="search" placeholder={filterHint} aria-label={filterHint}
          autoComplete="off" spellCheck={false} value={search}
          aria-keyshortcuts={isPage ? "Control+f Meta+f" : undefined}
          onChange={event => setSearch(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || !filterActive) return;
            event.stopPropagation();
            event.preventDefault();
            clearFilter();
          }} />
      </label>
      <div className="cy-work-choices" role="group" aria-label={chinese ? "按状态筛选" : "Filter by status"}>
        {(["all", ...workGroups] as const).map(key => (
          (counts[key] > 0 || key === "all" || filter === key) && (
            <button type="button" key={key} data-filter={key} aria-pressed={filter === key}
              onClick={() => setFilter(filter === key ? "all" : key)}>
              {labels[key]} <span className="cy-tabular">{counts[key]}</span>
            </button>
          )
        ))}
      </div>
      {filterActive && (!queue.visible || (search && filter !== "all")) && (
        <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" onClick={clearFilter}>
          {chinese ? "清除筛选" : "Clear filters"}
        </button>
      )}
    </div>
  );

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
    const dueAt = item.paused && !item.pending_probe_approval ? null : item.next_at;
    const project = projects.find((entry) => entry.id === item.project_id);
    const successful = item.runs.find((entry) => entry.run_state === "succeeded" && entry.run_id);
    const isLimited = Boolean(item.limited_until && item.limited_until > Date.now());
    const pendingFollowups = (item.followups || []).filter((f) => f.status === "pending");
    const delivery = deliveryOf(item);
    const isSilentMode = delivery === "off" && item.plan.silent_when_idle !== false;
    const isRunning = workRunning(item);
    const needsResume = workNeedsResume(item);
    const runDisabled = busy || isRunning || item.model_unavailable || needsResume;
    const resumeHint = needsResume
      ? (chinese ? "请先恢复此事项，再运行、试跑或补跑。" : "Resume this item before starting a run, trial, or replay.")
      : undefined;
    const runLabel = (label: string, action: "manual" | "trial" | number) =>
      awaitingWorkReceipt(item.id, action) ? (chinese ? "重试上次" : "Retry ") + label : label;
    return (
      <article className="cy-work-card" key={item.id} tabIndex={-1} data-work-id={item.id}
        ref={focusItem?.id === item.id ? focusCard : undefined}>
        <header>
          <h3>{item.plan.title}</h3>
          <span className="cy-work-status">
            {statusOf(item, copy)}
            {item.paused && workGroup(item) !== "paused" && (chinese ? " · 后续已暂停" : " · Schedule paused")}
          </span>
        </header>
        <p className="cy-work-muted">
          {project?.title || item.project_id || copy.noProject}
          {" · "}{workScheduleLabel(item.plan.trigger, chinese)}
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
          {delivery !== "off" && <LocalDeliveryBadge mode={delivery} />}
          {delivery === "off" && item.chat_id === "top" && <span className="cy-work-mini-badge is-accent">{copy.directTopBadge}</span>}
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
        {item.model_unavailable && <p className="cy-work-error">{chinese
          ? "订阅模型暂不可用，已保留任务设置。模型恢复后将按原计划调度，也可编辑任务更换模型。"
          : "The subscription model is unavailable. Your settings are saved. Scheduling resumes when the model returns, or you can edit the task to choose another model."}</p>}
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
          <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(item.chat_id, latest?.result_seq ?? undefined)}>
            {latest?.result_seq ? copy.openResult : copy.open}
          </button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={runDisabled} title={resumeHint}
            onClick={() => submitRun(item.id, "manual")}>{runLabel(copy.run, "manual")}</button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
            onClick={() => void perform(async () => { await workApi.update(item, { paused: !item.paused }); }, copy.saved)}>
            {item.paused ? copy.resume : copy.pause}
          </button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() =>
            beginWorkEdit({ type: "plan", item, key: makeRequestId(), projectId: item.project_id || "", plan: item.plan, extraKeysText: "" })}>{copy.edit}</button>
          <button
            type="button"
            className="cy-btn cy-btn-sm cy-work-btn-danger"
            disabled={busy}
            onClick={() => setDecision({
              title: item.plan.title,
              detail: copy.confirmDeleteWork + (isRunning
                ? (chinese ? " 运行中的任务也将停止。" : " Work in progress will also stop.") : ""),
              label: copy.removeWork,
              action: () => void perform(async () => {
                await workApi.remove(item);
                expandedCards.current.delete(item.id);
                setRotatedSecretInfo(current => current?.responsibilityId === item.id ? null : current);
              }, copy.deletedWork),
            })}
          >
            <IconTrash size={12} />{copy.removeWork}
          </button>
        </div>
        {rotatedSecretInfo?.responsibilityId === item.id && item.plan.trigger.kind === "webhook" && (
          <WebhookSecret key={item.id} secret={rotatedSecretInfo.secret}
            path={rotatedSecretInfo.webhookPath} clear={() => setRotatedSecretInfo(null)} />
        )}
        <details className="cy-work-details" open={expandedCards.current.has(item.id)} onToggle={event => {
          if (event.currentTarget.open) expandedCards.current.add(item.id);
          else expandedCards.current.delete(item.id);
        }}>
          <summary>{copy.more}</summary>
          <p className="cy-work-muted">
            {chinese ? "试跑和补跑会实际执行任务。补跑沿用所选记录当时的输入。"
              : "Trial runs and replays execute the task. Replays use the selected run’s original input."}
          </p>
          <div className="cy-work-actions">
            <button type="button" className="cy-btn cy-btn-sm" disabled={runDisabled} title={resumeHint}
              onClick={() => submitRun(item.id, "trial")}>{runLabel(copy.trialRun, "trial")}</button>
            <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() =>
              beginWorkEdit({ type: "note", item, key: makeRequestId(), text: "", expiry: "auto" })}>{copy.note}</button>
            {item.plan.trigger.kind === "webhook" && (
              <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => setDecision({
                title: item.plan.title,
                detail: chinese
                  ? "新密钥生成后，旧密钥立即失效。请在关闭面板前保存新密钥并更新发送端。"
                  : "The old secret will stop working immediately. Save the new one and update the sender before closing this panel.",
                label: copy.rotateWebhook,
                action: () => void perform(async () => {
                  const res = await workApi.rotateWebhookSecret(item);
                  setRotatedSecretInfo({ responsibilityId: item.id, secret: res.secret, webhookPath: res.webhook_path });
                }, chinese ? "已轮换 Webhook 密钥" : "Webhook secret rotated"),
              })}>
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
                {entry.result_seq != null && <button type="button" className="cy-work-inline-btn"
                  title={entry.result || copy.openResult} onClick={() => onOpenChat(item.chat_id, entry.result_seq!)}>
                  {copy.openResult}
                </button>}
                <button
                  type="button"
                  className="cy-work-inline-btn"
                  disabled={runDisabled || entry.can_replay === false}
                  title={entry.can_replay === false ? (chinese ? "该历史记录缺少原始输入" : "Original input unavailable for this run") : resumeHint}
                  onClick={() => submitRun(item.id, entry.seq)}
                >
                  {runLabel(copy.replayRun, entry.seq)}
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
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        if (showSecretInput) {
          event.preventDefault();
          event.stopPropagation();
          setShowSecretInput(false);
          return;
        }
        if (isEmbedded) {
          if (editor) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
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
      {decision && <WorkActionDialog decision={decision} close={() => setDecision(null)} />}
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
                  data-draft={workEditor ? "" : undefined} title={workEditor ? draftLabel : undefined}
                  className={tab === "work" ? "cy-btn cy-btn-ghost cy-btn-sm is-active" : "cy-btn cy-btn-ghost cy-btn-sm"}
                  disabled={busy}
                  onClick={() => selectTab("work")}
                >
                  <IconCalendar size={14} /><span>{showFollowups
                    ? (chinese ? "跟进与事项" : "Follow-ups & schedules")
                    : `${copy.work} (${items.length + legacyAutomations.length})`}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "memory"}
                  data-draft={memoryEditor ? "" : undefined} title={memoryEditor ? draftLabel : undefined}
                  className={tab === "memory" ? "cy-btn cy-btn-ghost cy-btn-sm is-active" : "cy-btn cy-btn-ghost cy-btn-sm"}
                  disabled={busy}
                  onClick={() => selectTab("memory")}
                >
                  <IconDatabase size={14} /><span>{copy.memory}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "credentials"}
                  data-draft={credentialEditor ? "" : undefined} title={credentialEditor ? draftLabel : undefined}
                  className={tab === "credentials" ? "cy-btn cy-btn-ghost cy-btn-sm is-active" : "cy-btn cy-btn-ghost cy-btn-sm"}
                  disabled={busy}
                  onClick={() => selectTab("credentials")}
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
        {tab === "work" && reminders && (!editor || showRemindersInEditor || reminders.deliveryJump) &&
          <ReminderSection controls={reminders} />}
        {(tab === "work" ? workLoading : tab === "memory" ? memoryLoading : credLoading) && <p role="status" className="cy-work-muted">{copy.loading}</p>}

        {tab === "work" && !editor && <>
          <div className="cy-work-actions cy-work-panel-actions">
            {showFollowups && <h2 className="cy-followup-plans">
              <IconCalendar size={15}/>{copy.work} ({items.length + legacyAutomations.length})
            </h2>}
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
              {copy.imChannelsTitle} ({channelError ? "!" : imChannels.length})
            </button>
            <button type="button" className={noticeHistory ? "cy-btn cy-btn-primary cy-btn-sm" : "cy-btn cy-btn-sm"}
              aria-pressed={noticeHistory} onClick={() => setNoticeHistory(v => !v)}>
              {noticeHistory ? (chinese ? "只看未读" : "Unread only") : copy.noticesTitle}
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
          {showImChannels && <NotificationChannels channels={imChannels} busy={busy} copy={copy}
            failed={channelError} refresh={refreshWorkExtras} perform={perform} decide={setDecision} />}
        </>}
        {tab === "credentials" && !editor && <>
          {workEditor && onSelectTab && (
            <div className="cy-work-actions">
              <button className="cy-btn cy-btn-sm" type="button" disabled={busy} onClick={() => selectTab("work")}>
                <IconCalendar size={14} />{chinese ? "返回继续编辑" : "Resume editing"}
                {workEditor.type === "plan" && workEditor.plan.title.trim() &&
                  <span className="cy-work-resume-title">{workEditor.plan.title.trim()}</span>}
              </button>
            </div>
          )}
          <div className="cy-work-cred-banner">
            <IconShield size={14} />
            <span>{copy.credBanner}</span>
          </div>
          <div className="cy-work-actions cy-work-panel-actions">
            {credentials.length > 0 && <>
              <label className="cy-memory-search">
                <IconSearch size={16} />
                <input type="search" aria-label={copy.credSearch} placeholder={copy.credSearch}
                  autoComplete="off" spellCheck={false} value={credentialQuery}
                  onChange={e => setCredentialQuery(e.target.value)} />
              </label>
              <span className="cy-work-muted" role="status">{visibleCredentials.length} / {credentials.length}</span>
            </>}
            <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" disabled={busy} onClick={addCredential}>
              <IconPlus size={14} />{copy.addCredential}
            </button>
          </div>
        </>}

        {editor && <form ref={editorRef} className="cy-work-editor" data-editor={editor.type} onSubmit={(e) => { e.preventDefault(); void saveEditor(); }}>
          <h2>{editor.type === "plan" ? (editor.item ? copy.editPlan : copy.plan)
            : editor.type === "note" ? copy.noteTitle
              : editor.type === "skill" ? copy.skillTitle
                : (editor.id ? copy.editCredential : copy.addCredential)}</h2>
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
            <Field label={copy.objective}><textarea required rows={3} maxLength={6000} value={editor.plan.objective}
              onChange={(e) => setEditor({ ...editor, plan: { ...editor.plan, objective: e.target.value } })} /></Field>
            <Field label={copy.deliverable}><textarea required rows={3} maxLength={2500} value={editor.plan.deliverable}
              onChange={(e) => setEditor({ ...editor, plan: { ...editor.plan, deliverable: e.target.value } })} /></Field>
            <div className="cy-work-timing is-wide" data-trigger={editor.plan.trigger.kind}>
              <TriggerEditor key={editor.key} value={editor.plan.trigger} triggers={editor.triggers} copy={copy} chinese={chinese} paused={!!editor.item?.paused}
                change={(trigger) => setEditor({ ...editor, plan: { ...editor.plan, trigger },
                  triggers: trigger.kind === editor.plan.trigger.kind ? editor.triggers :
                    { ...editor.triggers, [editor.plan.trigger.kind]: editor.plan.trigger },
                })} />
            </div>
            {recurringSupported && !reminders?.followupsReadonly && <LocalDeliveryField current={editor.item?.local_delivery}
              chosen={editor.delivery} disabled={busy} onChoose={delivery => setEditor({ ...editor, delivery })} />}
            {editingDelivery === "off" && <label className="cy-work-clear-secret is-wide">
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
            </label>}
            <Field label={copy.model}><CustomSelect value={editor.plan.model_id || ""}
              ariaLabel={copy.model}
              options={[
                { value: "", label: copy.defaultModel },
                ...models.map((model) => ({ value: model.id, label: modelLabel(model) })),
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
              {isPage && onSelectTab && (
                <button className="cy-btn cy-btn-sm" type="button" disabled={busy} onClick={() => selectTab("credentials")}>
                  <IconKey size={12}/>{chinese ? "管理凭据" : "Manage credentials"}
                </button>
              )}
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
          {editor.type === "credential" && <>
            {staleCredential && <p className="cy-work-error is-wide" role="alert">{copy.credChanged}</p>}
            <Field label={copy.credKey}>
              <input
                required
                maxLength={80}
                aria-invalid={Boolean(credentialKeyError)}
                autoCapitalize="none"
                spellCheck={false}
                placeholder={copy.credKeyPlaceholder}
                value={editor.draft.key}
                onChange={(e) => setEditor({ ...editor, draft: { ...editor.draft, key: e.target.value } })}
              />
              {credentialKeyError && <small className="cy-work-error" role="alert">{credentialKeyError}</small>}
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
                  ...(memoryChat || editor.draft.scope_chat_id ? [{ value: "@chat", label: memoryChat ? copy.thisChat :
                    chats.find((chat) => chat.id === editor.draft.scope_chat_id)?.title || copy.thisChat }] : []),
                  ...projects.filter((project) => !memoryChat || project.id === memoryChat.project_id)
                    .map((project) => ({ value: project.id, label: project.title })),
                ]}
                onChange={(val) => setEditor({
                  ...editor,
                  draft: {
                    ...editor.draft,
                    project_id: val === "@chat" ? (memoryChat ? memoryChat.project_id : editor.draft.project_id) || null : val || null,
                    scope_chat_id: val === "@chat" ? memoryChatId || editor.draft.scope_chat_id : null,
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
                  aria-label={showSecretInput ? copy.credHide : copy.credShow}
                  title={showSecretInput ? copy.credHide : copy.credShow}
                  disabled={editor.draft.clear_secret}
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
                  onChange={(e) => {
                    setShowSecretInput(false);
                    setEditor({ ...editor, draft: { ...editor.draft,
                      clear_secret: e.target.checked,
                      ...(e.target.checked ? { secret: "" } : {}),
                    } });
                  }}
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
          {planIssue && <p className="cy-work-muted is-wide" role="status">{planIssue}</p>}
          <div className="cy-work-actions is-wide">
            <button type="submit" className="cy-btn cy-btn-primary" disabled={busy || credentialBlocked || !!planIssue}>
              {editor.type === "plan" && !editor.item ? copy.accept : editor.type === "skill" ? copy.saveSkill : copy.save}
            </button>
            <button type="button" className="cy-btn" disabled={busy} onClick={() => {
              setEditor(null);
              setError("");
              headingRef.current?.focus();
            }}>{copy.cancel}</button>
          </div>
        </form>}

        {tab === "work" ? (
          <div className="cy-work-groups">
            <NoticeInbox chats={chats} isPage={isPage} history={noticeHistory} onOpenChat={onOpenChat} />
            {filterBar}
            {scope && filterActive && queue.visible === 0 && (
              <p className="cy-work-empty" role="status">{chinese ? "没有符合筛选条件的事项。" : "No plans match these filters."}</p>
            )}
            {workGroups.filter(group =>
              grouped[group].length > 0 || (group === "waiting" && approvals.some(a => a.state === "pending"))
            ).map((group) => (
              <section key={group} className="cy-work-group" data-group={group} aria-label={labels[group]}>
                <h2>{labels[group]}</h2>
                <div className={isPage ? "cy-work-group-grid" : "cy-work-group-stack"}>
                  {group === "waiting" && approvals.filter((approval) => approval.state === "pending").map((approval) =>
                    <article className="cy-work-card cy-work-approval" key={approval.id}>
                      <h3>{approval.detail?.title || (approval.detail?.kind === "question" ? copy.pendingQuestion : copy.pendingApproval)}</h3>
                      <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(approval.chat_id)}>{copy.open}</button>
                    </article>)}
                  {grouped[group].map(card)}
                </div>
              </section>
            ))}
            {!editor && older.length > 0 && (
              <section className="cy-work-group cy-legacy-work">
                <h2>{chinese ? "旧版定时任务" : "Legacy desktop schedules"} ({older.length})</h2>
                <p className="cy-work-muted">{chinese
                  ? "这些任务由桌面端调度。暂停只影响后续执行，已开始的任务可在对话中停止。"
                  : "These schedules run in the desktop app. Pausing affects future runs. Stop an active run in its chat."}</p>
                <div className={isPage ? "cy-work-group-grid" : "cy-work-group-stack"}>
                  {older.map((item) => {
                    const running = item.lastStatus === "running";
                    const chatId = item.runs[0]?.threadId;
                    return (
                      <article key={item.id} className="cy-work-card">
                        <header>
                          <h3>{item.name}</h3>
                          <span className="cy-work-mini-badge">
                            {labels[legacyGroup(item)]}{running && !item.enabled ? " · " + copy.paused : ""}
                          </span>
                        </header>
                        <p className="cy-work-muted">{formatScheduleSummary(item.schedule, locale, t)}
                          {item.nextRunAt != null && ` · ${copy.next} ${clock.format(item.nextRunAt)}`}</p>
                        <p className="cy-work-result">{item.cwd}</p>
                        {item.lastError && <p className="cy-work-error">{item.lastError}</p>}
                        <div className="cy-work-actions">
                          {chatId && <button type="button" className="cy-btn cy-btn-sm" onClick={() => onOpenChat(chatId)}>{copy.open}</button>}
                          <button type="button" className="cy-btn cy-btn-sm cy-legacy-toggle" disabled={busy}
                            onClick={() => void perform(async () => {
                              await desktopBridge.setAutomationEnabled(item.id, !item.enabled);
                            }, copy.saved)}>{item.enabled ? copy.pause : copy.resume}</button>
                          <button type="button" className="cy-btn cy-btn-sm cy-work-btn-danger" disabled={busy || running}
                            onClick={() => setDecision({
                              title: item.name, detail: copy.confirmDeleteWork, label: copy.removeWork,
                              action: () => void perform(async () => {
                                const result = await desktopBridge.deleteAutomation(item.id);
                                if (!result.ok) throw new Error(chinese ? "任务正在运行或已被删除。" : "This schedule is running or has already been removed.");
                              }, copy.deletedWork),
                            })}><IconTrash size={12} />{copy.removeWork}</button>
                        </div>
                        <details className="cy-work-details">
                          <summary>{copy.more}</summary>
                          <p className="cy-work-result">{item.prompt}</p>
                          {item.runs.length > 0 && <ul className="cy-work-history" aria-label={copy.history}>
                            {item.runs.map((run) => <li key={run.id}>
                              <span>{clock.format(run.startedAt)} · {run.status === "running" ? copy.active : run.status === "failed" ? copy.failed : copy.delivered}</span>
                              {run.threadId && <button type="button" className="cy-work-inline-btn" onClick={() => onOpenChat(run.threadId!)}>{copy.open}</button>}
                            </li>)}
                          </ul>}
                        </details>
                      </article>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        ) : tab === "memory" ? <div className="cy-work-memory-sections">
          <MemoryLibrary copy={copy} memories={memories} revisions={memoryRevisions} busy={busy || memoryLoading}
            editor={memoryEditor} setEditor={setMemoryEditor} setSaving={setBusy}
            refresh={refreshMemory} projects={projects} chats={chats} items={items} memoryChat={memoryChat}
            onOpenChat={onOpenChat} onOpenSource={onOpenMemorySource} />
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
              {lastFailure && <p className="cy-work-banner cy-work-error" role="status">
                {chinese
                  ? `上次整理失败于 ${clock.format(lastFailure.at)}。连续失败 ${lastFailure.count} 次，已保留消息 #${lastFailure.after_seq} 之后的待整理内容。`
                  : `Last attempt failed at ${clock.format(lastFailure.at)}. ${lastFailure.count} consecutive failures. Messages after #${lastFailure.after_seq} remain pending.`}
                <code>{lastFailure.code}</code>
              </p>}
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
                              ? `已更新 ${res.episodes_saved} 条情节、完结 ${res.episodes_resolved} 条、保存 ${res.preferences_saved} 条偏好，已整理至 #${res.processed_through_seq}。`
                              : `Updated ${res.episodes_saved} episodes, resolved ${res.episodes_resolved} and saved ${res.preferences_saved} preferences through #${res.processed_through_seq}.`)
                          : skippedDream(res.reason, chinese)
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
                        (chinese
                          ? `已合并 ${res.episodes_merged} 条情节、完结 ${res.episodes_resolved} 条、移除 ${res.preferences_deduped} 条重复偏好，清理了 ${res.fts_orphans_pruned} 条失效索引。`
                          : `Merged ${res.episodes_merged} episodes, resolved ${res.episodes_resolved}, removed ${res.preferences_deduped} duplicate preferences and cleared ${res.fts_orphans_pruned} outdated index entries.`) + reconcileNote(res.reason, chinese)
                      );
                    })}
                  >
                    {busy ? copy.dreamRunning : copy.reconcileNow}
                  </button>
                </div>
              </div>
            </section>
          )}


          {showPersonalDreaming && (() => {
            const activeCount = episodes.filter((ep) => ep.status === "active").length;
            const resolvedCount = episodes.length - activeCount;
            const total = memoryHealth ? memoryHealth.active_episodes + memoryHealth.resolved_episodes : episodes.length;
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
                          aria-pressed={episodeFilter === statusKey}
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
                      aria-label={copy.episodeSearchPlaceholder}
                      placeholder={copy.episodeSearchPlaceholder}
                      value={episodeQuery}
                      onChange={(e) => setEpisodeQuery(e.target.value)}
                    />
                  </div>
                </div>
                <div className="cy-work-memory-list">
                  {filteredEpisodes.length === 0 && <p className="cy-work-empty">{copy.episodeEmpty}</p>}
                  {filteredEpisodes.map((ep) => (
                    <EpisodeCard key={ep.id} ep={ep} copy={copy} clock={clock} busy={busy} refresh={refreshMemory}
                      revisions={memoryRevisions} onOpenSource={onOpenMemorySource} />
                  ))}
                </div>
                {total > episodes.length && <div className="cy-work-actions">
                  <span className="cy-work-muted">
                    {chinese ? `已加载 ${episodes.length} / ${total} 条，搜索仅覆盖已加载的内容。`
                      : `Loaded ${episodes.length} of ${total}. Search covers loaded episodes.`}
                  </span>
                  {memoryRevisions && <button className="cy-btn cy-btn-sm" type="button" disabled={memoryLoading || busy}
                    onClick={() => {
                      episodePages.current += 1;
                      setMemoryLoading(true);
                      void refreshMemory();
                    }}>{memoryLoading ? copy.loading : chinese ? "加载更早的记忆" : "Load older memories"}</button>}
                </div>}
              </section>
            );
          })()}
        </div> : <div className="cy-work-memory-list">
          {!credLoading && !editor && visibleCredentials.length === 0 &&
            <p className="cy-work-empty">{credentials.length ? copy.credNoMatch : copy.empty}</p>}
          {!editor && visibleCredentials.map((cred) => {
            const scopeTone = cred.scope_chat_id
              ? "chat"
              : cred.project_id
                ? "project"
                : "global";
            const scopeLabel = credentialScope(cred);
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
                  if (window.confirm(`${copy.confirmDeleteCred}\n${cred.label} · ${cred.cred_key} · ${scopeLabel}`)) {
                    void perform(async () => { await workApi.deleteCredential(cred.id, cred.updated_at); });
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
