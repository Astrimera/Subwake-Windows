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
  forward_approvals?: boolean;
  sync_all_replies?: boolean;
}

export function getQqBridgeStatus(signal?: AbortSignal) {
  return v1Call<QqBridgeSummaryStatus>("GET", QQ_STATUS_ENDPOINT, undefined, { signal });
}

export function upsertQqChatBinding(input: QqChatBindingUpsert) {
  return v1Call<QqBridgeSummaryStatus>("PUT", QQ_BINDINGS_ENDPOINT, input);
}

export function deleteQqChatBinding(qqUser: string) {
  return v1Call<QqBridgeSummaryStatus>(
    "DELETE",
    `${QQ_BINDINGS_ENDPOINT}/${encodeURIComponent(qqUser)}`
  );
}

export function controlQqBridge(body: Record<string, unknown>) {
  return v1Call<QqBridgeSummaryStatus>("POST", QQ_CONTROL_ENDPOINT, body);
}

export function formatBindableChatOption(
  chat: Pick<QqBindableChatView, "chat_title" | "project_name" | "is_manager">,
  zh: boolean
): string {
  const base =
    chat.project_name && chat.project_name.trim() && chat.project_name !== chat.chat_title
      ? `${chat.project_name} · ${chat.chat_title}`
      : chat.chat_title || chat.project_name || (zh ? "项目对话" : "Project chat");
  if (chat.is_manager) {
    return zh ? `${base}（项目经理）` : `${base} (Manager)`;
  }
  return base;
}
