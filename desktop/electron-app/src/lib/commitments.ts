import type { V1CommitmentRef } from "../types/protocol";
import { makeRequestId } from "./ipc";
import { v1Call } from "./v1Client";

export type CommitmentKind = "reminder" | "work" | "recurring";

export interface Dispatch {
  dispatch_id: string;
  required: boolean;
  target_chat_id?: string | null;
  target_run_id?: string | null;
  task_id?: string | null;
  observed_at?: number | null;
  evidence_kind?: string | null;
  evidence_id?: string | null;
  evidence_file_id?: string | null;
  summary?: string;
  version?: string | null;
  verdict?: string | null;
}

export interface ExecutionReceipt {
  requested: string[];
  stopped: string[];
  shared: string[];
  finished: string[];
  uncertain: string[];
}

export interface Commitment {
  id: string;
  title: string;
  kind: CommitmentKind;
  state: "waiting" | "posted" | "closed" | "active" | "needs_user" | "paused" | "expired" | "done";
  rev: number;
  change_seq: number;
  origin_input_seq: number;
  origin_message_seq: number | null;
  source_removed?: boolean;
  due_at: number;
  muted: boolean;
  created_at: number;
  updated_at: number;
  scope_id?: string | null;
  criteria?: string;
  criteria_mode?: "verified" | "same_version" | "user_accept";
  notify_policy?: "changes" | "exceptions" | "each" | "completion";
  valid_until?: number | null;
  next_check_at?: number | null;
  responsibility_id?: string | null;
  cycle_key?: string;
  summary?: string;
  sealed?: boolean;
  required_count?: number;
  dispatches?: Dispatch[];
  execution?: ExecutionReceipt;
}

export interface ReminderDelivery extends V1CommitmentRef {
  kind?: CommitmentKind;
  payload?: {
    summary?: string;
    outcome?: string;
    cycle_key?: string;
    run_id?: string | null;
    observed_at?: number;
    source?: string;
  };
  seq: number;
  title: string;
  due_at: number;
  visible_at: number;
  acked_at: number | null;
  popup_claimed_at: number | null;
  superseded_at: number | null;
  muted: boolean;
}

export interface ReminderQuote {
  ref: V1CommitmentRef;
  title: string;
  dueAt: number;
  kind?: CommitmentKind;
}

// Keep only the address with the coordinator's draft. A reminder can be
// edited or its source removed while the window is closed.
const QUOTED_REMINDER = "subwake-draft-reminder:top";

export function saveReminderDraft(quote: ReminderQuote | null) {
  try {
    if (!quote) localStorage.removeItem(QUOTED_REMINDER);
    else {
      const { cid, bound_rev, change_seq } = quote.ref;
      localStorage.setItem(QUOTED_REMINDER, JSON.stringify({ cid, bound_rev, change_seq, kind: quote.kind }));
    }
  } catch { /* The in-memory draft still works. */ }
}

export function loadReminderDraft(): ReminderQuote | null {
  try {
    const stored = JSON.parse(localStorage.getItem(QUOTED_REMINDER) || "null");
    if (!stored) return null;
    const { cid, bound_rev, change_seq, kind } = stored;
    if (typeof cid !== "string" || !/^[a-zA-Z0-9_-]{1,160}$/.test(cid) ||
        !Number.isSafeInteger(bound_rev) || bound_rev < 1 ||
        !Number.isSafeInteger(change_seq) || change_seq < 1 ||
        (kind !== undefined && !["reminder", "work", "recurring"].includes(kind))) return null;
    return { ref: { cid, bound_rev, change_seq }, kind, title: "", dueAt: 0 };
  } catch {
    return null;
  }
}

export type ReminderAction = "reschedule" | "snooze" | "stop" | "mute" | "unmute";
export type FollowupAction = "accept" | "stop" | "stop_execution" | "mute" | "unmute";

export function reminderQuote(item: Commitment | ReminderDelivery): ReminderQuote {
  const ref = {
    cid: "cid" in item ? item.cid : item.id,
    bound_rev: "bound_rev" in item ? item.bound_rev : item.rev,
    change_seq: item.change_seq,
  };
  if (item.kind && item.kind !== "reminder") {
    return { ref, title: item.title, kind: item.kind, dueAt: "visible_at" in item ? item.visible_at : item.updated_at };
  }
  return { ref, title: item.title, dueAt: item.due_at };
}

export function asLocalDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function reminderPresetAt(now: number, when: 10 | 60 | "tomorrow"): number {
  if (when === "tomorrow") {
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(9, 0, 0, 0);
    return tomorrow.getTime();
  }
  // The picker only displays minutes. Round up to avoid an early reminder.
  return (Math.ceil(now / 60_000) + when) * 60_000;
}

export function reminderPreset(now: number, when: 10 | 60 | "tomorrow"): string {
  return asLocalDateTime(reminderPresetAt(now, when));
}

export function reminderTimeChoices(local: string): number[] {
  // Date.parse chooses the earlier occurrence in a fold and normalizes gaps.
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(local)) return [];
  const first = Date.parse(local);
  if (!Number.isFinite(first) || asLocalDateTime(first) !== local) return [];
  const shift = new Date(first + 86_400_000).getTimezoneOffset() - new Date(first).getTimezoneOffset();
  const second = first + shift * 60_000;
  return shift > 0 && asLocalDateTime(second) === local ? [first, second] : [first];
}

export function parseReminderTime(value: string | number, now: number): number | null {
  // Presets and explicit offset choices already identify an exact instant.
  const choices = typeof value === "number" ? [value] : reminderTimeChoices(value);
  return choices.find(at => Number.isSafeInteger(at) && at > now && at <= now + 30 * 86_400_000) ?? null;
}

export function reminderActionBody(item: Commitment, action: ReminderAction | FollowupAction, at?: number) {
  return {
    request_id: makeRequestId(),
    action,
    expected_rev: item.rev,
    expected_change_seq: item.change_seq,
    ...(at == null ? {} : { run_at_ms: at, offset_minutes: -new Date(at).getTimezoneOffset() }),
  };
}

const PAGE = 100;
export async function listReminders(history: boolean, signal?: AbortSignal): Promise<Commitment[]> {
  const rows = new Map<string, Commitment>();
  for (let offset = 0; ; offset += PAGE) {
    const { commitments } = await v1Call<{ commitments: Commitment[] }>(
      "GET", `/commitments?filter=${history ? "all" : "active"}&limit=${PAGE}&offset=${offset}`, undefined, { signal }
    );
    const size = rows.size;
    for (const item of commitments) rows.set(item.id, item);
    if (commitments.length < PAGE || size === rows.size) return Array.from(rows.values());
  }
}

export async function listDeliveries(history: boolean, signal?: AbortSignal): Promise<ReminderDelivery[]> {
  const rows: ReminderDelivery[] = [];
  let after = 0;
  for (;;) {
    const { deliveries } = await v1Call<{ deliveries: ReminderDelivery[] }>(
      "GET", `/commitment-deliveries?after=${after}&limit=${PAGE}${history ? "" : "&unread_only=true"}`, undefined, { signal }
    );
    rows.push(...deliveries);
    const next = deliveries.at(-1)?.seq;
    if (deliveries.length < PAGE || !next || next <= after) return rows;
    after = next;
  }
}

function deliveryPath(delivery: ReminderDelivery) {
  return `/commitment-deliveries/${encodeURIComponent(delivery.cid)}/${delivery.change_seq}`;
}

export const reminderApi = {
  detail: (id: string, signal?: AbortSignal) =>
    v1Call<Commitment>("GET", `/commitments/${encodeURIComponent(id)}`, undefined, { signal }),
  change: (id: string, body: ReturnType<typeof reminderActionBody>) =>
    v1Call<Commitment>("POST", `/commitments/${encodeURIComponent(id)}/actions`, body),
  ack: (delivery: ReminderDelivery) =>
    v1Call<{ ok: boolean }>("POST", `${deliveryPath(delivery)}/ack`, {}),
  claim: (delivery: ReminderDelivery) =>
    v1Call<{ claimed: boolean }>("POST", `${deliveryPath(delivery)}/claim-popup`, {}),
};

export function unreadDelivery(card: ReminderDelivery): boolean {
  return card.acked_at == null && card.superseded_at == null;
}

export function isReminder(value: { kind?: CommitmentKind }) {
  return !value.kind || value.kind === "reminder";
}

export function usesLocalDelivery(cause?: string | null): boolean {
  if (!cause) return false;
  try {
    const cid = JSON.parse(cause)?.local_cid;
    return typeof cid === "string" && cid.length > 0;
  } catch {
    return false;
  }
}

export function isOpenFollowup(item: Commitment) {
  return !isReminder(item) && !item.source_removed && ["waiting", "active", "needs_user", "paused"].includes(item.state);
}

export type ExportScope = "current" | "all";

// Export only the public projections. Do not fetch attachment bodies, raw
// conversations or internal work records. Skipped tombstones stay omitted.
export function followupSnapshot(items: Commitment[], deliveries: ReminderDelivery[], scope: ExportScope) {
  const unread = new Set(deliveries.filter(unreadDelivery).map(card => card.cid));
  const included = items.filter(item => !item.source_removed && (scope === "all" || unread.has(item.id)
    || isOpenFollowup(item) || (isReminder(item) && item.state === "waiting")));
  const ids = new Set(included.map(item => item.id));
  return {
    format: "subwake.followups.v1",
    exported_at: new Date().toISOString(),
    scope,
    commitments: included,
    deliveries: deliveries.filter(card => ids.has(card.cid) && (scope === "all" || unreadDelivery(card))),
  };
}

// Only the desktop can offer manual acceptance. The service revalidates the
// evidence, source bindings, deadline and item version in the write transaction.
export function canAcceptFollowup(item: Commitment, now = Date.now()) {
  const slots = item.dispatches?.filter(entry => entry.required) ?? [];
  return item.kind === "work" && item.state === "needs_user" && item.criteria_mode === "user_accept" &&
    !item.source_removed && !!item.sealed && (!item.valid_until || item.valid_until > now) &&
    slots.length > 0 && slots.length === item.required_count &&
    slots.every(entry => entry.verdict === "verified" && !!entry.evidence_id &&
      ["file", "tool", "review"].includes(entry.evidence_kind ?? ""));
}

export interface FollowupRow {
  item: Commitment;
  delivery?: ReminderDelivery;
}

// Keep every receipt addressable (including multiple cycles of one subscription).
// Merge only the receipt that represents the exact current snapshot.
export function followupRows(items: Map<string, Commitment>, deliveries: ReminderDelivery[], history: boolean) {
  const rows: FollowupRow[] = [];
  const represented = new Set<string>();
  for (const card of deliveries) {
    const item = items.get(card.cid);
    if (!item || isReminder(item) || item.source_removed || history === unreadDelivery(card)) continue;
    rows.push({ item, delivery: card });
    if (item.rev === card.bound_rev && item.change_seq === card.change_seq) represented.add(item.id);
  }
  for (const item of items.values()) {
    if (item.source_removed || isReminder(item) || represented.has(item.id) || history === isOpenFollowup(item)) continue;
    rows.push({ item });
  }
  return rows.sort((a, b) => {
    if (!history) {
      const priority = (row: FollowupRow) => row.item.state === "needs_user" ? 0 : row.delivery ? 1 : 2;
      const delta = priority(a) - priority(b);
      if (delta) return delta;
    }
    return (b.delivery?.visible_at ?? b.item.updated_at) - (a.delivery?.visible_at ?? a.item.updated_at);
  });
}

export function reminderError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']+': Error: /, "");
}
