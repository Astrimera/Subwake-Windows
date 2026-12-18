import type { ComposerAttachment, V1InputReceipt } from "../types/protocol";
import { makeRequestId } from "./ipc";
import { v1Api } from "./v1Client";

const PREFIX = "subwake-send-receipt:";
const validId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(id);

export type SendReceipt = {
  draft: string;
  fingerprint: string;
  requestId: string;
  createdAt: number;
  chatId?: string;
  targetRun?: string | null;
  creation?: { requestId: string; fingerprint: string };
};

const pending = new Map<string, SendReceipt>();

async function fingerprint(key: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
}

export function visibleInput(text: string, attachments: Pick<ComposerAttachment, "id" | "name">[]) {
  return JSON.stringify([text.trim() || attachments.map(f => f.name).join(", "), attachments.map(f => f.id)]);
}

export function savedSend(draft: string): SendReceipt | undefined {
  const value = pending.get(draft);
  if (value) return value;
  try {
    const raw = localStorage.getItem(PREFIX + draft);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved?.draft !== draft || !validId(saved.requestId) || !Number.isFinite(saved.createdAt) ||
        typeof saved.fingerprint !== "string" || (saved.chatId && !validId(saved.chatId)) ||
        (saved.targetRun && !validId(saved.targetRun)) ||
        (saved.creation && !validId(saved.creation.requestId))) return;
    return saved;
  } catch { return; }
}

export function awaitingSends() {
  const drafts = new Set(pending.keys());
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(PREFIX)) drafts.add(key.slice(PREFIX.length));
    }
  } catch { /* Storage is optional. */ }
  return [...drafts].map(savedSend).filter((entry): entry is SendReceipt => Boolean(entry))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function rememberSend(record: SendReceipt) {
  pending.set(record.draft, record);
  try { localStorage.setItem(PREFIX + record.draft, JSON.stringify(record)); } catch { /* In-memory fallback. */ }
}

export function forgetSend(record: SendReceipt) {
  if (pending.get(record.draft)?.requestId === record.requestId) pending.delete(record.draft);
  try {
    const key = PREFIX + record.draft;
    const raw = localStorage.getItem(key);
    if (raw && JSON.parse(raw).requestId === record.requestId) localStorage.removeItem(key);
  } catch { /* A stale record can be verified again. */ }
}

// Persist only request identifiers and content fingerprints, never raw text,
// attachment bytes, local paths, injected instructions or model credentials.
export async function prepareSend(draft: string, identity: string, initialRequestId?: string) {
  const hash = await fingerprint(identity);
  const old = savedSend(draft);
  if (old?.fingerprint === hash) return { ...old };
  return {
    draft, fingerprint: hash, requestId: initialRequestId || makeRequestId(), createdAt: Date.now(),
  } as SendReceipt;
}

export async function prepareCreation(record: SendReceipt, key: string, fallback?: string) {
  const hash = await fingerprint(key);
  if (record.creation?.fingerprint !== hash) {
    record.creation = { fingerprint: hash, requestId: fallback || makeRequestId() };
  }
  rememberSend(record);
  return record.creation.requestId;
}

export async function receiptFor(record: SendReceipt, api: Pick<typeof v1Api, "getChatInputs"> = v1Api) {
  if (!record.chatId) return;
  let before: number | undefined;
  for (let page = 0; page < 4; page++) {
    const limit = page ? 150 : 32;
    const rows: V1InputReceipt[] = (await api.getChatInputs(record.chatId, { before, limit })).inputs;
    const result = rows.find(row => row.request_id === record.requestId && row.user_authored &&
      (!record.targetRun || row.run_id === record.targetRun));
    if (result) return result;
    if (rows.length < limit || rows[0].created_at < record.createdAt - 60_000 || before === rows[0].seq) return;
    before = rows[0].seq;
  }
}

// A lost IPC reply is not proof that the backend rejected the operation.
// This reconciliation path only reads receipts and never submits a new turn.
export async function withSendReceipt<T>(record: SendReceipt, submit: () => Promise<T>,
  api: Pick<typeof v1Api, "getChatInputs"> = v1Api): Promise<T | undefined> {
  rememberSend(record);
  try {
    return await submit();
  } catch (error) {
    if (await receiptFor(record, api).catch(() => undefined)) return;
    throw error;
  }
}
