import type { V1File, V1InputReceipt, V1Message } from "../types/protocol";
import { mergeV1InputsMonotonic, mergeV1MessagesMonotonic } from "./v1Adapters";
import type { v1Api } from "./v1Client";

type Api = Pick<typeof v1Api, "getChatMessages" | "getChatInputs">;
type Direction = "head" | "older" | "tail";
export interface ChatTimeline {
  messages: V1Message[];
  inputs: V1InputReceipt[];
  hasOlder: boolean;
  hasOlderInputs: boolean;
}

interface TimelinePage extends ChatTimeline {
  direction: Direction;
  files: V1File[];
}

function newTimeline(revision: number, data: ChatTimeline = {
  messages: [], inputs: [], hasOlder: false, hasOlderInputs: true,
}) {
  return {
    revision,
    controller: new AbortController(),
    data,
    loading: false, dirty: false, paging: false,
  };
}

// The revision belongs to the cached messages, independently of the latest
// sidebar row. A snapshot may advance that row before the undo status arrives.
export function createTimelineCache() {
  const chats = new Map<string, ReturnType<typeof newTimeline>>();
  function get(id: string, initialRevision = 0) {
    let entry = chats.get(id);
    if (!entry) {
      entry = newTimeline(initialRevision);
      chats.set(id, entry);
    }
    return entry;
  }
  return {
    get,
    refresh(id: string) {
      const old = get(id);
      old.controller.abort();
      const entry = newTimeline(old.revision, old.data);
      entry.dirty = old.dirty;
      chats.set(id, entry);
      return entry;
    },
    invalidate(id: string, revision?: number) {
      const old = get(id);
      if (revision !== undefined && revision <= old.revision) return false;
      old.controller.abort();
      chats.set(id, newTimeline(revision ?? old.revision));
      return true;
    },
    clear() {
      for (const entry of chats.values()) entry.controller.abort();
      chats.clear();
    },
  };
}

const inputLimit = 200;

// Message and input sequences are independent. Page by the input cursor until
// every materialized user row has its author, or there are no more receipts
// (e.g. imported history). Keep the loaded receipt window contiguous.
async function loadReceipts(api: Api, chatId: string, direction: Direction, messages: V1Message[],
  previous: ChatTimeline, signal: AbortSignal) {
  const needed = new Set(messages.filter(m => m.item.type === "user").map(m => m.seq));
  const match = (rows: V1InputReceipt[]) => {
    for (const input of rows) if (input.message_seq != null) needed.delete(input.message_seq);
  };
  match(previous.inputs);
  const pages: V1InputReceipt[][] = [];
  const pending = previous.inputs.find(input => input.state === "pending");
  const through = pending?.seq ?? previous.inputs.at(-1)?.seq;
  if (direction === "tail") {
    const inputs: V1InputReceipt[] = [];
    let after = pending ? pending.seq - 1 : through ?? 0;
    while (true) {
      const page = await api.getChatInputs(chatId, { after, limit: inputLimit }, signal);
      signal.throwIfAborted();
      if (page.inputs.some(row => row.seq <= after)) throw new Error("Invalid input cursor");
      inputs.push(...page.inputs);
      if (page.inputs.length < inputLimit) break;
      after = page.inputs[page.inputs.length - 1].seq;
    }
    match(inputs);
    if (!needed.size || !previous.inputs.length) return { inputs, hasOlderInputs: previous.hasOlderInputs };
    // An old, queued input can materialize beyond the live cursor even if
    // the original receipt predates the oldest loaded receipt.
    pages.push(inputs);
  }

  let before = direction === "head" ? undefined : previous.inputs[0]?.seq;
  let hasOlderInputs = direction === "head" || previous.hasOlderInputs;
  while (hasOlderInputs && (needed.size || before == null || (through != null && before > through))) {
    const { inputs } = await api.getChatInputs(chatId, { before, limit: inputLimit }, signal);
    signal.throwIfAborted();
    const boundary = before;
    if (boundary != null && inputs.some(row => row.seq >= boundary)) throw new Error("Invalid input cursor");
    pages.push(inputs);
    match(inputs);
    before = inputs[0]?.seq;
    hasOlderInputs = inputs.length === inputLimit;
    // Jump over the contiguous part that was already read on earlier requests.
    if (before != null && through != null && before <= through && previous.inputs[0].seq <= before) {
      before = previous.inputs[0].seq;
      hasOlderInputs = hasOlderInputs && previous.hasOlderInputs;
    }
  }
  return { inputs: pages.reverse().flat(), hasOlderInputs };
}

export async function loadTimelinePage(api: Api, chatId: string, direction: Direction,
  previous: ChatTimeline, signal: AbortSignal): Promise<TimelinePage> {
  if (direction === "tail" && !previous.messages.length) direction = "head";
  const forward = direction === "tail";
  const limit = forward ? 200 : 300;
  const pages: V1Message[][] = [];
  const files: V1File[] = [];
  let cursor = forward ? previous.messages.at(-1)?.seq
    : direction === "older" ? previous.messages[0]?.seq : undefined;
  let visible = 0;
  let hasOlder = previous.hasOlder;
  while (true) {
    const params = forward ? { after: cursor } : { before: cursor };
    const page = await api.getChatMessages(chatId, { ...params, limit, include_detail: true }, signal);
    signal.throwIfAborted();
    const boundary = cursor;
    if (boundary != null && page.messages.some(row => forward ? row.seq <= boundary : row.seq >= boundary)) {
      throw new Error("Invalid history cursor");
    }
    pages.push(page.messages);
    if (page.files) files.push(...page.files);
    if (forward) {
      if (page.messages.length < limit) break;
      cursor = page.messages[page.messages.length - 1].seq;
      continue;
    }
    // Dense tool logs may consume a whole page. Prefetch up to two more.
    cursor = page.messages[0]?.seq;
    hasOlder = page.messages.length === limit && cursor != null && cursor > 1;
    visible += page.messages.filter(({ item }) => item.type === "user" ||
      (item.type === "assistant" && item.text?.trim())).length;
    if (!hasOlder || pages.length >= 3 || visible >= (direction === "head" ? 40 : 20)) break;
  }
  const messages = (forward ? pages : pages.reverse()).flat();
  // Read receipts after the messages so newly materialized rows are included.
  const receipts = await loadReceipts(api, chatId, direction, messages, previous, signal);
  return { direction, messages, files, hasOlder, ...receipts };
}

// Merge against the cache at completion, not the copy at request start. Older
// pages and live updates can finish in either order within one revision.
export function mergeTimelinePage(current: ChatTimeline, page: TimelinePage): ChatTimeline {
  const { direction, messages, inputs, hasOlder, hasOlderInputs } = page;
  const retainingPrefix = direction === "head" && hasOlder && current.messages.length > 0 &&
    current.messages[0].seq <= messages[0].seq && current.messages[current.messages.length - 1].seq >= messages[0].seq;
  return {
    messages: direction === "head" && !retainingPrefix ? messages : mergeV1MessagesMonotonic(current.messages, messages),
    inputs: mergeV1InputsMonotonic(current.inputs, inputs),
    hasOlder: direction === "tail" || retainingPrefix ? current.hasOlder : hasOlder,
    hasOlderInputs: current.hasOlderInputs && hasOlderInputs,
  };
}
