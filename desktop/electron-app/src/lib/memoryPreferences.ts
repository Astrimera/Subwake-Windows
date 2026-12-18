import { workApi, type MemoryDraft, type WorkMemory } from "./responsibilities";

export type MemoryFilter = "all" | "active" | "expired";

// Re-read the visible range on refresh. A concurrent edit can move a row to
// the front, so never append a new page to a stale snapshot by position.
export async function episodeArchive(pages: number, current: () => boolean) {
  const limit = 100;
  const first = await workApi.episodes("top", limit);
  const total = first.health ? first.health.active_episodes + first.health.resolved_episodes : 0;
  const entries = new Map((first.episodes || []).map(ep => [ep.id, ep]));
  for (let page = 1; page < pages && entries.size < total && current(); page++) {
    const next = await workApi.episodes("top", limit, page * limit);
    const before = entries.size;
    for (const ep of next.episodes) {
      if ((entries.get(ep.id)?.updated_at ?? -1) < ep.updated_at) entries.set(ep.id, ep);
    }
    if (next.episodes.length < limit || before === entries.size) break;
  }
  return { ...first, episodes: [...entries.values()] };
}

export function memoryExpired(memory: MemoryDraft, now: number): boolean {
  return memory.expires_at != null && memory.expires_at <= now;
}

export function visibleMemory(memory: WorkMemory, filter: MemoryFilter, query: string, scope: string, now: number) {
  const expired = memoryExpired(memory, now);
  if (filter === "expired" && !expired || filter === "active" && expired) return false;
  const needle = query.trim().toLowerCase();
  return !needle || [memory.text, memory.source, memory.agent_key, scope].some(value => value?.toLowerCase().includes(needle));
}

// WorkMemory also includes provenance and version fields. Only writable fields
// belong in a draft. Old backends reject unknown keys even when they are null.
export function memoryDraft(memory: MemoryDraft, revisions: boolean): MemoryDraft {
  const {
    kind, text, project_id, responsibility_id, source, source_chat_id, source_run_id, expires_at, scope_chat_id,
  } = memory;
  return {
    kind, text, project_id, responsibility_id, source, source_chat_id, source_run_id, expires_at, scope_chat_id,
    ...(revisions && kind === "preference" ? { agent_key: memory.agent_key?.trim() || null } : {}),
  };
}

// A background refresh must never advance the revision the user saw.
export function memoryChanged(original: WorkMemory, latest: WorkMemory | undefined, revisions: boolean): boolean {
  if (!latest || latest.id !== original.id) return true;
  return revisions
    ? !Number.isSafeInteger(original.revision) || original.revision !== latest.revision
    : original.updated_at !== latest.updated_at;
}

export function memoryDateTime(ms: number | null): string {
  if (ms == null) return "";
  const local = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return Number.isFinite(local.getTime()) ? local.toISOString().slice(0, 16) : "";
}

export function memoryConflict(message: string): "key" | "revision" | undefined {
  if (/memory key already exists|duplicate .*memory key/i.test(message)) return "key";
  if (/memory revision changed|reload before editing|\b409\b|\bconflict\b/i.test(message)) return "revision";
}
