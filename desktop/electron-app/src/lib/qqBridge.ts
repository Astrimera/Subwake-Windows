import { v1Call } from "./v1Client";

export const QQ_STATUS_ENDPOINT = "/extensions/qq-bridge/status";
export const QQ_CONFIG_ENDPOINT = "/extensions/qq-bridge/config";
export const QQ_CONTROL_ENDPOINT = "/extensions/qq-bridge/control";
export const QQ_IMPORT_ENDPOINT = "/extensions/qq-bridge/import";
export const QQ_BINDINGS_ENDPOINT = "/extensions/qq-bridge/bindings";

export interface QqChatBindingView {
  qq_user: string;
  chat_id: string;
  chat_title: string;
  chat_kind: string;
  project_id?: string | null;
  project_name?: string | null;
  is_manager: boolean;
  label: string;
  archived?: boolean;
  forward_approvals: boolean;
  sync_all_replies: boolean;
  watermark_seq: number;
  created_at: number;
  updated_at: number;
}

export interface QqBindableChatView {
  chat_id: string;
  chat_title: string;
  chat_kind: string;
  project_id?: string | null;
  project_name?: string | null;
  is_manager: boolean;
  updated_at: number;
}

export interface QqBridgeProbeSnapshot {
  checked_at: number;
  reachable: boolean;
  online: boolean;
  good: boolean;
  login_user_id?: string | null;
  login_nickname?: string | null;
  error?: string | null;
}

export interface QqBridgeSummaryStatus {
  id: string;
  ready: boolean;
  running: boolean;
  last_error?: string | null;
  probe?: QqBridgeProbeSnapshot | null;
  config: {
    enabled: boolean;
    qq_account: string;
    allowed_users: string[];
  };
  chat_bindings?: QqChatBindingView[];
  bindable_chats?: QqBindableChatView[];
  binding?: QqChatBindingView;
  removed?: boolean;
  test_result?: { ok: boolean; user_id: string; message_id?: string | null };
}

export interface QqChatBindingUpsert {
  qq_user: string;
  chat_id: string;
  label?: string;
  expected_chat_id?: string;
  forward_approvals?: boolean;
  sync_all_replies?: boolean;
}

export function getQqBridgeStatus(signal?: AbortSignal) {
  return v1Call<QqBridgeSummaryStatus>("GET", QQ_STATUS_ENDPOINT, undefined, { signal });
}

export function upsertQqChatBinding(input: QqChatBindingUpsert) {
  return v1Call<QqBridgeSummaryStatus>("PUT", QQ_BINDINGS_ENDPOINT, input);
}

export function deleteQqChatBinding(qqUser: string, chatId: string) {
  return v1Call<QqBridgeSummaryStatus>(
    "DELETE",
    `${QQ_BINDINGS_ENDPOINT}/${encodeURIComponent(qqUser)}?chat_id=${encodeURIComponent(chatId)}`
  );
}

export function controlQqBridge(body: Record<string, unknown>) {
  return v1Call<QqBridgeSummaryStatus>("POST", QQ_CONTROL_ENDPOINT, body);
}

type ChatLabel = Pick<QqBindableChatView, "chat_id" | "chat_title" | "project_id" | "project_name" | "is_manager"> & { archived?: boolean };

export function qqChatKind(chat: Pick<ChatLabel, "project_id" | "is_manager">, zh: boolean): string {
  return chat.is_manager ? (zh ? "项目负责人" : "Project manager")
    : chat.project_id ? (zh ? "项目对话" : "Project chat") : (zh ? "独立对话" : "Standalone chat");
}

export function formatBindableChatOption(
  chat: ChatLabel,
  zh: boolean
): string {
  const base =
    chat.project_name && chat.project_name.trim() && chat.project_name !== chat.chat_title
      ? `${chat.project_name} · ${chat.chat_title}`
      : chat.chat_title || chat.project_name || (zh ? "项目对话" : "Project chat");
  const role = qqChatKind(chat, zh);
  const state = chat.archived ? (zh ? " · 已归档" : " · Archived") : "";
  return `${base} · ${role}${state} · #${chat.chat_id.slice(-6)}`;
}

export function qqRebindWarning(
  existing: QqChatBindingView | undefined, target: ChatLabel | undefined, zh: boolean
): string {
  if (!existing || !target || existing.chat_id === target.chat_id) return "";
  const from = formatBindableChatOption(existing, zh);
  const to = formatBindableChatOption(target, zh);
  const opts = zh
    ? `同步全部回复${existing.sync_all_replies ? "开启" : "关闭"}，转发审批${existing.forward_approvals ? "开启" : "关闭"}`
    : `Sync all replies ${existing.sync_all_replies ? "on" : "off"}, forward approvals ${existing.forward_approvals ? "on" : "off"}`;
  return zh
    ? `已绑定「${from}」。要改绑到「${to}」吗？原对话将停止同步。保留现有设置（${opts}）。`
    : `Move this contact from “${from}” to “${to}”? Sync to the original chat will stop. Settings will be kept (${opts}).`;
}

export function qqBindingError(failure: unknown, zh: boolean): string {
  const message = failure instanceof Error ? failure.message : String(failure);
  return /QQ binding changed|confirm the existing QQ binding/.test(message)
    ? (zh ? "绑定已变更，请核对最新对话后重试。" : "This binding changed. Check the current chat and try again.")
    : message;
}

export interface QqGroupAgent {
  id: string;
  revision: number;
  account: string;
  group_id: string;
  label: string;
  instructions?: string;
  enabled: boolean;
  trigger_mode: "mention" | "all";
  members: string[];
}

export type QqGroupEdit = Omit<QqGroupAgent, "id" | "revision"> & Partial<Pick<QqGroupAgent, "id" | "revision">>;

export type QqGroupDraft = Omit<QqGroupEdit, "members"> & { members: { all: boolean; text: string } };

export function qqGroupDraft(account: string, agent?: QqGroupAgent): QqGroupDraft {
  return agent
    ? { ...agent, members: { all: agent.members.length === 0, text: agent.members.join(", ") } }
    : {
        account,
        group_id: "",
        label: "",
        enabled: true,
        trigger_mode: "mention",
        members: { all: true, text: "" },
      };
}

// [] grants access to the whole group. Never turn an invalid restricted draft into [].
export function qqGroupMemberList({ members, account }: QqGroupDraft): string[] | null {
  if (members.all) return [];
  const ids = [...new Set(members.text.split(/[\s,，、;；]+/).filter(Boolean))];
  if (ids.length === 0 || ids.length > 100) return null;
  return ids.every((id) => /^[1-9]\d{4,15}$/.test(id) && id !== account) ? ids : null;
}

export interface QqGroupDetail {
  agent: QqGroupAgent;
  plan: Array<{ step: string; status: "pending" | "in_progress" | "completed" }>;
  memory: string;
  turns: Array<{
    seq: number;
    sender: string;
    nickname: string;
    text: string;
    reply?: string;
    state: "queued" | "running" | "sending" | "cancelled" | "failed" | "uncertain" | "sent";
    created_at: number;
    error?: string;
  }>;
}

const QQ_GROUPS = "/extensions/qq-bridge/groups";
type GroupList = {
  groups: QqGroupAgent[];
  coordinator: { model: string; effort?: string | null } | null;
};

export const qqGroups = {
  list: (signal: AbortSignal) => v1Call<GroupList>("GET", QQ_GROUPS, undefined, { signal }),
  detail: (key: string, signal: AbortSignal) =>
    v1Call<QqGroupDetail>("GET", QQ_GROUPS + "/" + encodeURIComponent(key), undefined, { signal }),
  save: (input: QqGroupEdit) => v1Call<GroupList>("PUT", QQ_GROUPS, input),
  remove: (key: string) => v1Call<GroupList>("DELETE", QQ_GROUPS + "/" + encodeURIComponent(key)),
};
