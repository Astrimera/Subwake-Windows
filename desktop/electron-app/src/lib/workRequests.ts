import { makeRequestId } from "./ipc";

type Action = "manual" | "trial" | number;
const pending = new Map<string, string>();

function address(id: string, action: Action) {
  return "subwake-work-request:" + id + ":" + (typeof action === "number" ? "replay:" + action : action);
}

function lookup(key: string) {
  const cached = pending.get(key);
  if (cached) return cached;
  try {
    const value = localStorage.getItem(key);
    return value && /^[a-z0-9_-]{1,120}$/i.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function awaitingWorkReceipt(id: string, action: Action) {
  return Boolean(lookup(address(id, action)));
}

// The backend has separate idempotency scopes for manual, trial, and each
// historical run. Keep an unresolved ticket across navigation and restarts.
export async function submitWorkRequest(
  id: string, action: Action, submit: (requestId: string) => Promise<unknown>,
) {
  const key = address(id, action);
  const previous = lookup(key);
  const ticket = previous || makeRequestId();
  pending.set(key, ticket);
  try { localStorage.setItem(key, ticket); } catch { /* The in-memory ticket remains usable. */ }
  await submit(ticket);
  if (pending.get(key) === ticket) pending.delete(key);
  try {
    if (localStorage.getItem(key) === ticket) localStorage.removeItem(key);
  } catch { /* A stale receipt is safe to fetch again. */ }
  return Boolean(previous);
}
