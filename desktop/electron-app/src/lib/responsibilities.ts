import { v1Call } from "./v1Client";

export type WorkTrigger =
  | { kind: "manual" }
  | { kind: "interval"; minutes: number }
  | { kind: "calendar"; days: number[]; hour: number; minute: number; offset_minutes: number }
  | { kind: "github"; owner: string; repo: string; branch: string; minutes: number };

export interface WorkPlan {
  title: string;
  objective: string;
  deliverable: string;
  trigger: WorkTrigger;
  model_id: string | null;
  effort: string | null;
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
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface WorkRun {
  seq: number;
  responsibility_id: string;
  cause: "manual" | "schedule" | "github";
  source_url: string | null;
  run_id: string | null;
  run_state: string | null;
  error: string | null;
  result: string | null;
  result_seq: number | null;
  created_at: number;
}

export interface ResponsibilityView extends Responsibility {
  runs: WorkRun[];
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

const responsibility = (id: string) => `/responsibilities/${encodeURIComponent(id)}`;
export const workApi = {
  list: () => v1Call<{ items: ResponsibilityView[] }>("GET", "/responsibilities"),
  create: (requestId: string, projectId: string | null, plan: WorkPlan) =>
    v1Call<Responsibility>("POST", "/responsibilities", { request_id: requestId, project_id: projectId, plan }),
  update: (item: Responsibility, change: { plan?: WorkPlan; paused?: boolean }) =>
    v1Call<Responsibility>("PUT", responsibility(item.id), { revision: item.revision, ...change }),
  run: (id: string, requestId: string) =>
    v1Call<WorkRun>("POST", `${responsibility(id)}/runs`, { request_id: requestId }),
  note: (id: string, requestId: string, text: string, expiresAt: number | null) =>
    v1Call<WorkMemory>("POST", `${responsibility(id)}/notes`, {
      request_id: requestId,
      text,
      expires_at: expiresAt,
    }),
  saveSkill: (id: string, draft: WorkSkillDraft) =>
    v1Call<{ id: string }>("POST", `${responsibility(id)}/skill`, draft),
  memories: (chatId?: string) => v1Call<{ items: WorkMemory[] }>("GET",
    chatId ? `/work-memories?chat_id=${encodeURIComponent(chatId)}` : "/work-memories"),
  remember: (requestId: string, memory: MemoryDraft) =>
    v1Call<WorkMemory>("POST", "/work-memories", { request_id: requestId, memory }),
  editMemory: (id: string, draft: MemoryDraft) =>
    v1Call<WorkMemory>("PUT", `/work-memories/${encodeURIComponent(id)}`, draft),
  forget: (id: string) => v1Call<{ ok: boolean }>("DELETE", `/work-memories/${encodeURIComponent(id)}`),
};

export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
export const WORK_DAYS = [1, 2, 3, 4, 5];

export function initialWorkTrigger(kind: WorkTrigger["kind"]): WorkTrigger {
  switch (kind) {
    case "manual": return { kind };
    case "interval": return { kind, minutes: 60 };
    case "calendar":
      return { kind, days: [...WORK_DAYS], hour: 9, minute: 0, offset_minutes: -new Date().getTimezoneOffset() };
    case "github":
      return { kind, owner: "", repo: "", branch: "main", minutes: 15 };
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
  return draft.local_time && plan.trigger.kind === "calendar"
    ? { ...plan, trigger: { ...plan.trigger, offset_minutes: -new Date().getTimezoneOffset() } }
    : plan;
}
