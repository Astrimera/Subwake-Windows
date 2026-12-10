import { v1Call } from "./v1Client";
import type {
  V1AcpWorker,
  V1AcpWorkersResponse,
  V1AgentNotice,
  V1CachedCliProbe,
  V1CliProbeResult,
  V1DetectedCliAgent,
  V1ImChannelSummary,
  V1ImChannelUpsert,
  V1ReviewFinding,
  V1WakeupAudit,
} from "../types/protocol";

export type WorkTrigger =
  | { kind: "manual" }
  | { kind: "interval"; minutes: number }
  | { kind: "calendar"; days: number[]; hour: number; minute: number; offset_minutes: number }
  | { kind: "github"; owner: string; repo: string; branch: string; minutes: number }
  | { kind: "webhook"; description?: string | null }
  | { kind: "http_probe"; url: string; minutes: number }
  | { kind: "command_probe"; command: string; minutes: number };

export interface WorkPlan {
  title: string;
  objective: string;
  deliverable: string;
  trigger: WorkTrigger;
  model_id: string | null;
  effort: string | null;
  credential_keys?: string[];
  credential_ids?: string[];
  silent_when_idle?: boolean;
}

export interface WorkProposal {
  request_id: string;
  project_id: string | null;
  project_hint: string | null;
  local_time: boolean;
  plan: WorkPlan;
}

export interface Responsibility {
  id: string;
  request_id?: string;
  project_id: string | null;
  chat_id: string;
  plan: WorkPlan;
  paused: boolean;
  revision: number;
  next_at: number | null;
  github_head: string | null;
  probe_fingerprint?: string | null;
  limited_until?: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface WorkRun {
  seq: number;
  responsibility_id: string;
  cause: string;
  source_url: string | null;
  run_id: string | null;
  run_state: string | null;
  error: string | null;
  result: string | null;
  result_seq: number | null;
  hop_count?: number;
  silent?: boolean;
  payload_summary?: string | null;
  can_replay?: boolean;
  created_at: number;
}

export interface ResponsibilityFollowup {
  id: string;
  responsibility_id: string | null;
  created_run_id: string | null;
  due_at: number;
  reason: string;
  hop_count: number;
  status: "pending" | "fired" | "cancelled" | "blocked" | "failed" | string;
  fired_run_id: string | null;
  error?: string | null;
  created_at: number;
}

export interface ResponsibilityView extends Responsibility {
  has_webhook_secret?: boolean;
  pending_event_count?: number;
  pending_probe_approval?: boolean;
  runs: WorkRun[];
  followups?: ResponsibilityFollowup[];
}

export type MemoryKind = "preference" | "decision" | "procedure" | "adjustment";
export interface MemoryDraft {
  kind: MemoryKind;
  text: string;
  project_id: string | null;
  responsibility_id: string | null;
  source: string;
  source_chat_id: string | null;
  source_run_id: string | null;
  expires_at: number | null;
  scope_chat_id?: string | null;
}

export interface WorkMemory extends MemoryDraft {
  id: string;
  created_at: number;
  updated_at: number;
  agent_key?: string | null;
}

export interface WorkSkillDraft {
  run_id: string;
  name: string;
  description: string;
  instructions: string;
}

export type CredentialKind = "login" | "api_token" | "cookie" | "env" | "other";

export interface AgentCredential {
  id: string;
  cred_key: string;
  label: string;
  kind: CredentialKind;
  service_url: string | null;
  username: string | null;
  has_secret: boolean;
  notes: string;
  project_id: string | null;
  scope_chat_id: string | null;
  source: string;
  source_chat_id: string | null;
  source_run_id: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

export interface CredentialUpsertInput {
  key: string;
  label?: string;
  kind?: CredentialKind;
  service_url?: string | null;
  username?: string | null;
  secret?: string | null;
  clear_secret?: boolean;
  notes?: string;
  project_id?: string | null;
  scope_chat_id?: string | null;
  source?: string;
}

export interface PersonalEpisode {
  id: string;
  chat_id: string;
  topic: string;
  entities: string[];
  summary: string;
  status: "active" | "resolved";
  seq_start: number;
  seq_end: number;
  created_at: number;
  updated_at: number;
}

export interface DreamSettings {
  enabled: boolean;
  idle_minutes: number;
  last_processed_seq: number;
  last_run_at: number;
}

export interface MemoryHealthCounts {
  active_episodes: number;
  resolved_episodes: number;
  work_memories_fts_orphans: number;
  personal_episodes_fts_orphans: number;
  unprocessed_top_messages: number;
}

export interface PersonalEpisodesResponse {
  episodes: PersonalEpisode[];
  dream_settings: DreamSettings;
  health?: MemoryHealthCounts;
}

export interface DreamOutcome {
  ran: boolean;
  reason: string;
  episodes_saved: number;
  episodes_resolved: number;
  preferences_saved: number;
  processed_through_seq: number;
}

export interface ReconcileOutcome {
  ran: boolean;
  reason: string;
  fts_orphans_pruned: number;
  preferences_deduped: number;
  episodes_merged: number;
  episodes_resolved: number;
  used_llm: boolean;
}

export interface CredentialPatchInput {
  key?: string;
  label?: string;
  kind?: CredentialKind;
  service_url?: string | null;
  username?: string | null;
  secret?: string | null;
  clear_secret?: boolean;
  notes?: string;
  project_id?: string | null;
  scope_chat_id?: string | null;
}

const responsibility = (id: string) => `/responsibilities/${encodeURIComponent(id)}`;

export const workApi = {
  list: () => v1Call<{ items: ResponsibilityView[] }>("GET", "/responsibilities"),
  create: (requestId: string, projectId: string | null, plan: WorkPlan) =>
    v1Call<Responsibility>("POST", "/responsibilities", { request_id: requestId, project_id: projectId, plan }),
  update: (item: Responsibility, change: { plan?: WorkPlan; paused?: boolean }) =>
    v1Call<Responsibility>("PUT", responsibility(item.id), { revision: item.revision, ...change }),
  remove: (id: string) =>
    v1Call<{ ok: boolean }>("DELETE", responsibility(id)),
  decideProbe: (id: string, revision: number, dueAt: number, allow: boolean) =>
    v1Call<unknown>("POST", `${responsibility(id)}/probe-decision`, { revision, due_at: dueAt, allow }),
  run: (id: string, requestId: string) =>
    v1Call<WorkRun>("POST", `${responsibility(id)}/runs`, { request_id: requestId }),
  trial: (id: string, requestId: string) =>
    v1Call<WorkRun>("POST", `${responsibility(id)}/trial`, { request_id: requestId }),
  replayRun: (id: string, seq: number, requestId: string) =>
    v1Call<WorkRun>("POST", `${responsibility(id)}/runs/${encodeURIComponent(String(seq))}/replay`, {
      request_id: requestId,
    }),
  rotateWebhookSecret: (id: string) =>
    v1Call<{ ok: boolean; responsibility_id: string; secret: string; webhook_path: string }>(
      "POST",
      `${responsibility(id)}/webhook-secret`,
      {}
    ),
  note: (id: string, requestId: string, text: string, expiresAt: number | null) =>
    v1Call<WorkMemory>("POST", `${responsibility(id)}/notes`, {
      request_id: requestId,
      text,
      expires_at: expiresAt,
    }),
  saveSkill: (id: string, draft: WorkSkillDraft) =>
    v1Call<{ id: string }>("POST", `${responsibility(id)}/skill`, draft),
  memories: (chatId?: string) =>
    v1Call<{ items: WorkMemory[] }>(
      "GET",
      chatId ? `/work-memories?chat_id=${encodeURIComponent(chatId)}` : "/work-memories"
    ),
  remember: (requestId: string, memory: MemoryDraft) =>
    v1Call<WorkMemory>("POST", "/work-memories", { request_id: requestId, memory }),
  editMemory: (id: string, draft: MemoryDraft) =>
    v1Call<WorkMemory>("PUT", `/work-memories/${encodeURIComponent(id)}`, draft),
  forget: (id: string) => v1Call<{ ok: boolean }>("DELETE", `/work-memories/${encodeURIComponent(id)}`),
  episodes: (chatId = "top", limit = 100) =>
    v1Call<PersonalEpisodesResponse>(
      "GET",
      `/memory/episodes?chat_id=${encodeURIComponent(chatId)}&limit=${encodeURIComponent(String(limit))}`
    ),
  updateEpisode: (
    id: string,
    patch: { topic?: string; entities?: string[]; summary?: string; status?: "active" | "resolved" }
  ) => v1Call<PersonalEpisode>("PATCH", `/memory/episodes/${encodeURIComponent(id)}`, patch),
  deleteEpisode: (id: string) =>
    v1Call<{ ok: boolean; id: string }>("DELETE", `/memory/episodes/${encodeURIComponent(id)}`),
  dreamSettings: () => v1Call<DreamSettings>("GET", "/memory/dream-settings"),
  updateDreamSettings: (patch: { enabled?: boolean; idle_minutes?: number }) =>
    v1Call<DreamSettings>("PUT", "/memory/dream-settings", patch),
  consolidateMemory: () =>
    v1Call<DreamOutcome>("POST", "/memory/consolidate", {}, { timeout: 120_000 }),
  reconcileMemory: () =>
    v1Call<ReconcileOutcome>("POST", "/memory/reconcile", {}, { timeout: 150_000 }),
  credentials: (chatId?: string) =>
    v1Call<{ items: AgentCredential[] }>(
      "GET",
      chatId ? `/credentials?chat_id=${encodeURIComponent(chatId)}` : "/credentials"
    ),
  upsertCredential: (input: CredentialUpsertInput) =>
    v1Call<AgentCredential>("POST", "/credentials", input),
  updateCredential: (id: string, patch: CredentialPatchInput) =>
    v1Call<AgentCredential>("PUT", `/credentials/${encodeURIComponent(id)}`, patch),
  deleteCredential: (id: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/credentials/${encodeURIComponent(id)}`),
  notices: (unreadOnly = false) =>
    v1Call<{ items: V1AgentNotice[] }>(
      "GET",
      unreadOnly ? "/notices?unread_only=true&limit=60" : "/notices?limit=60"
    ),
  ackNotice: (id: string) =>
    v1Call<V1AgentNotice>("POST", `/notices/${encodeURIComponent(id)}/ack`, {}),
  imChannels: () => v1Call<{ items: V1ImChannelSummary[] }>("GET", "/im-channels"),
  createImChannel: (input: V1ImChannelUpsert) =>
    v1Call<V1ImChannelSummary>("POST", "/im-channels", input),
  updateImChannel: (id: string, input: V1ImChannelUpsert) =>
    v1Call<V1ImChannelSummary>("PUT", `/im-channels/${encodeURIComponent(id)}`, input),
  deleteImChannel: (id: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/im-channels/${encodeURIComponent(id)}`),
  testImChannel: (id: string) =>
    v1Call<{ ok: boolean; channel_id: string }>("POST", `/im-channels/${encodeURIComponent(id)}/test`, {}),
  wakeups: (limit = 120) =>
    v1Call<V1WakeupAudit>("GET", `/wakeups?limit=${encodeURIComponent(String(limit))}`),
  acpWorkers: () =>
    v1Call<V1AcpWorkersResponse>("GET", "/acp-workers"),
  createAcpWorker: (input: {
    name: string;
    kind: string;
    command?: string;
    args?: string[];
    protocol?: "auto" | "cli" | "acp" | string;
    model?: string;
    env?: Record<string, string>;
    enabled?: boolean;
  }) => v1Call<V1AcpWorker>("POST", "/acp-workers", input),
  updateAcpWorker: (
    id: string,
    patch: {
      name?: string;
      kind?: string;
      command?: string;
      args?: string[];
      protocol?: "auto" | "cli" | "acp" | string;
      model?: string;
      env?: Record<string, string>;
      enabled?: boolean;
    }
  ) => v1Call<V1AcpWorker>("PUT", `/acp-workers/${encodeURIComponent(id)}`, patch),
  deleteAcpWorker: (id: string) =>
    v1Call<{ ok: boolean }>("DELETE", `/acp-workers/${encodeURIComponent(id)}`),
  probeAcpWorker: (id: string) =>
    v1Call<{ worker_id: string; probe: V1CliProbeResult }>(
      "POST",
      `/acp-workers/${encodeURIComponent(id)}/probe`,
      {},
      { timeout: 25_000 }
    ),
  probeAllAcpWorkers: () =>
    v1Call<{ ok: boolean; probes: Record<string, V1CachedCliProbe> }>(
      "POST",
      "/acp-workers/probe-all",
      {},
      { timeout: 45_000 }
    ),
  resetAcpSession: (taskId: string) =>
    v1Call<{ ok: boolean; deleted: boolean; task_id: string }>(
      "DELETE",
      `/acp-workers/sessions/${encodeURIComponent(taskId)}`
    ),
  syncDetectedAcpWorkers: () =>
    v1Call<
      V1AcpWorkersResponse & {
        ok: boolean;
        added_count: number;
        added: V1AcpWorker[];
      }
    >("POST", "/acp-workers/sync-detected", {}),
  runAcpWorker: (
    id: string,
    input: {
      project_id: string;
      task_id?: string;
      prompt: string;
      timeout_seconds?: number;
      idle_timeout_seconds?: number;
      resume_after_interruption?: boolean;
      read_only?: boolean;
      model_override?: string;
    }
  ) =>
    v1Call<{
      ok: boolean;
      worker_id: string;
      task_id: string;
      outcome: {
        external_session_id: string;
        resumed_existing_session: boolean;
        output_text: string;
        protocol_used: string;
      };
    }>("POST", `/acp-workers/${encodeURIComponent(id)}/run`, input),
  taskFindings: (taskId: string) =>
    v1Call<{ items: V1ReviewFinding[] }>("GET", `/tasks/${encodeURIComponent(taskId)}/findings`),
};

export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
export const WORK_DAYS = [1, 2, 3, 4, 5];

export function initialWorkTrigger(kind: WorkTrigger["kind"]): WorkTrigger {
  switch (kind) {
    case "manual":
      return { kind };
    case "interval":
      return { kind, minutes: 60 };
    case "calendar":
      return {
        kind,
        days: [...WORK_DAYS],
        hour: 9,
        minute: 0,
        offset_minutes: -new Date().getTimezoneOffset(),
      };
    case "github":
      return { kind, owner: "", repo: "", branch: "main", minutes: 15 };
    case "webhook":
      return { kind, description: "" };
    case "http_probe":
      return { kind, url: "https://", minutes: 30 };
    case "command_probe":
      return { kind, command: "", minutes: 30 };
  }
}

export function readWorkProposal(output: unknown): WorkProposal | null {
  const result = output as { status?: string; draft?: WorkProposal } | null;
  if (result?.status !== "awaiting_user_confirmation") return null;
  const draft = result.draft;
  if (!draft || !/^chat-plan-[a-f0-9]{64}$/.test(draft.request_id) || typeof draft.plan?.title !== "string") {
    return null;
  }
  return draft;
}

export function planWithLocalTime(draft: WorkProposal): WorkPlan {
  const { plan } = draft;
  const normalized: WorkPlan = {
    ...plan,
    silent_when_idle: plan.silent_when_idle ?? true,
  };
  return draft.local_time && normalized.trigger.kind === "calendar"
    ? {
        ...normalized,
        trigger: { ...normalized.trigger, offset_minutes: -new Date().getTimezoneOffset() },
      }
    : normalized;
}
