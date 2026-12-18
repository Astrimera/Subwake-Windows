import type { V1File, V1InputReceipt, V1Message } from "../types/protocol";
import { v1Api } from "./v1Client";
import { buildV1ConversationMessages } from "./v1Adapters";

type Api = Pick<typeof v1Api, "getChatMessages" | "getChatInputs">;
type Side = "earlier" | "later";

export interface ExcerptWindow {
  first: number;
  last: number;
  earlier: boolean;
  later: boolean;
  receipts: V1InputReceipt[];
}

type Page = { messages: V1Message[]; files?: V1File[] };

// Manager views must hide system-authored inputs, including those from an
// older page. Keep their authorship receipts separate from the transcript.
async function inputAuthors(chatId: string, signal: AbortSignal, api: Api) {
  const receipts: V1InputReceipt[] = [];
  let before: number | undefined;
  while (!signal.aborted) {
    const { inputs } = await api.getChatInputs(chatId, { before, limit: 200 }, signal);
    receipts.push(...inputs.filter(row => row.message_seq != null && !row.user_authored));
    if (inputs.length < 200) break;
    const cursor = inputs[0].seq;
    if (before !== undefined && cursor >= before) throw new Error("Invalid input cursor");
    before = cursor;
  }
  return receipts;
}

function render(chatId: string, pages: Page[], supervisor: boolean, receipts: V1InputReceipt[]) {
  const messages = pages.flatMap(page => page.messages);
  const seqs = new Set(messages.map(message => message.seq));
  return buildV1ConversationMessages({
    chatId, messages, supervisor,
    inputs: receipts.filter(row => row.message_seq != null && seqs.has(row.message_seq)),
    filesById: new Map(pages.flatMap(page => page.files ?? []).map(file => [file.id, file])),
  });
}

// Message sequence numbers are shared by all chats. Use exclusive cursors on
// each side of the hit, never arithmetic offsets or an estimated gap count.
export async function loadExcerpt(chatId: string, seq: number, supervisor: boolean, signal: AbortSignal, api: Api = v1Api) {
  const limit = 80;
  const [left, right, receipts] = await Promise.all([
    api.getChatMessages(chatId, { before: seq + 1, limit, include_detail: true }, signal),
    api.getChatMessages(chatId, { after: seq, limit, include_detail: true }, signal),
    supervisor ? inputAuthors(chatId, signal, api) : [],
  ]);
  const window: ExcerptWindow = {
    first: left.messages[0]?.seq ?? seq,
    last: right.messages.at(-1)?.seq ?? seq,
    earlier: left.messages.length === limit,
    later: right.messages.length === limit,
    receipts,
  };
  return { window, messages: render(chatId, [left, right], supervisor, receipts) };
}

export async function extendExcerpt(chatId: string, current: ExcerptWindow, side: Side, supervisor: boolean,
  signal: AbortSignal, api: Api = v1Api) {
  const limit = 160;
  const earlier = side === "earlier";
  const cursor = earlier ? { before: current.first } : { after: current.last };
  const page = await api.getChatMessages(chatId, { ...cursor, limit, include_detail: true }, signal);
  const rows = page.messages;
  if (rows.some(m => earlier ? m.seq >= current.first : m.seq <= current.last)) {
    throw new Error("Invalid history cursor");
  }
  const window: ExcerptWindow = {
    ...current,
    [side]: rows.length === limit,
    first: earlier && rows.length ? rows[0].seq : current.first,
    last: !earlier && rows.length ? rows[rows.length - 1].seq : current.last,
  };
  return { window, messages: render(chatId, [page], supervisor, current.receipts) };
}
