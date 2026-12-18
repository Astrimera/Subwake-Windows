import type { V1Event } from "../types/protocol";

type RestoreKind = "exact" | "portable" | "recovery" | "history";
type CompactKind = "codex_local" | "codex_remote_v2" | "codex_recovery" | "codex_history";

interface ContextActivity {
  pending?: { run: string; since: number; attempt: number };
  restored?: { source: RestoreKind; at: number };
  saved?: { mode: CompactKind; at: number; model: string; before: number; after: number; elapsed?: number };
}

const modes = new Set(["codex_local", "codex_remote_v2", "codex_recovery", "codex_history"]);
const sources = new Set(["exact", "portable", "recovery", "history"]);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

// Live observations only. An available checkpoint is not evidence that a
// particular run used it. Never retain prompts, responses or provider items.
const latest = new Map<string, ContextActivity>();
const listeners = new Set<() => void>();
export function observeContext(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function activityForChat(id: string) { return latest.get(id); }

function update(id: string, value?: ContextActivity) {
  latest.delete(id);
  if (value) latest.set(id, value);
  if (latest.size > 128) latest.delete(latest.keys().next().value!);
  for (const listener of listeners) listener();
}

export function resetContextActivity() {
  latest.clear();
  for (const listener of listeners) listener();
}

export function recordContextEvent(event: V1Event) {
  const { chat_id: id, run_id: run, kind, created_at: at, data } = event;
  if (!id) return;
  const previous = latest.get(id);
  const pending = previous?.pending?.run === run ? previous?.pending : undefined;
  if ((kind === "chat.rewound" && data.mode !== "files") || kind === "chat.messages_deleted" ||
      kind === "chat.messages_restored" || kind === "chat.deleted") {
    if (previous) update(id);
  } else if (kind === "context.restoring") {
    const source = data.checkpoint;
    if (typeof source === "string" && sources.has(source)) {
      update(id, { ...previous, restored: { source: source as RestoreKind, at } });
    } else if (previous) {
      // Rebuilt from scratch, e.g. after changing the history revision.
      update(id);
    }
  } else if (kind === "context.compacting" && run) {
    const attempt = count(data.attempt) ? data.attempt : 1;
    update(id, { ...previous, pending: { run, attempt, since: attempt > 1 && pending ? pending.since : at } });
  } else if (kind === "context.compacted" && typeof data.mode === "string" && modes.has(data.mode)
    && typeof data.model_id === "string" && count(data.tokens_before) && count(data.tokens_after)) {
    if (previous?.saved && previous.saved.at > at) return;
    update(id, {
      restored: previous?.restored, pending: pending ? undefined : previous?.pending,
      saved: {
        mode: data.mode as CompactKind, at, model: data.model_id, before: data.tokens_before, after: data.tokens_after,
        elapsed: pending && at >= pending.since ? at - pending.since : undefined,
      },
    });
  } else if (pending && (kind === "model.started" || kind === "model.completed" ||
    kind === "context.estimated" || (kind === "run.state" && data.state !== "running"))) {
    update(id, { ...previous, pending: undefined });
  }
}

export function contextPercent(used: number, window: number): string {
  if (used > 0 && used < window / 100) return "<1%";
  return Math.round(100 * used / window) + "%";
}
