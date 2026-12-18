import type { HistoryPoint, HistoryRange, HistoryStatus, CoordinatorMessage, SessionEvent } from "../types/protocol";
import type { ConversationBlock } from "./format";

export type HistoryChange = (id: string, revision: number, activity?: HistoryStatus["activity"]) => void;

// Only toggle related entries already buffered by this Inspector. Replaying a
// restored approval through the live event stream could notify the user again.
export function updateHistoryActivity(rows: SessionEvent[], chatId: string, delta: unknown): SessionEvent[] {
  if (!delta || typeof delta !== "object" || !("hidden" in delta) || typeof delta.hidden !== "boolean"
    || !("seqs" in delta) || !Array.isArray(delta.seqs)) {
    // A resync or a full rewind has no trustworthy delta.
    return rows.filter(row => row.session_id !== chatId);
  }
  const hidden = delta.hidden;
  const affected = new Set(delta.seqs);
  if (!affected.size) return rows;
  return rows.map(row => row.session_id === chatId && affected.has(row.seq)
    ? { ...row, hidden_by_history: hidden } : row);
}

export interface HistorySpan {
  start: HistoryPoint;
  end: HistoryPoint;
}

export type HistorySelection = "all" | { anchor: HistorySpan; other?: HistorySpan };

function compare(a: HistoryPoint, b: HistoryPoint): number {
  const x = "message" in a ? a.message : a.input.after;
  const y = "message" in b ? b.message : b.input.after;
  return x - y || ("input" in a ? a.input.seq : 0) - ("input" in b ? b.input.seq : 0);
}

// A pending send or a stream is not a persisted endpoint. An applied user
// receipt and the corresponding bubble always identify just one message.
export function messagePoint(m: CoordinatorMessage): HistoryPoint | null {
  if (m.streaming) return null;
  if (m.seq && Number.isSafeInteger(m.seq) && m.seq > 0) return { message: m.seq };
  if (m.input_state === "closed" && m.input_seq && Number.isSafeInteger(m.input_seq) && m.input_seq > 0
    && m.accepted_after != null && Number.isSafeInteger(m.accepted_after) && m.accepted_after >= 0) {
    return { input: { seq: m.input_seq, after: m.accepted_after } };
  }
  return null;
}

export function blockSpan(block: ConversationBlock): HistorySpan | null {
  const rows = block.kind === "message" ? [block.message] : block.messages;
  let start: HistoryPoint | null = null;
  let end: HistoryPoint | null = null;
  for (const row of rows) {
    // When the triggering assistant also wrote prose, prefer its result as
    // the boundary. Removing the result can then retain the outside prose.
    if (row.id.endsWith(":calls") && rows.length > 1 && row === rows[0]) continue;
    const point = messagePoint(row);
    if (!point) continue;
    if (!start || compare(point, start) < 0) start = point;
    if (!end || compare(point, end) > 0) end = point;
  }
  return start && end ? { start, end } : null;
}

export function pickEndpoint(prev: HistorySelection | null, span: HistorySpan): HistorySelection {
  if (!prev || prev === "all" || prev.other) return { anchor: span };
  return { anchor: prev.anchor, other: span };
}

export function selectedRange(selection: HistorySelection): HistoryRange {
  if (selection === "all") return "all";
  const { anchor, other = anchor } = selection;
  return { between: {
    start: compare(anchor.start, other.start) <= 0 ? anchor.start : other.start,
    end: compare(anchor.end, other.end) >= 0 ? anchor.end : other.end,
  } };
}

export function positionInRange(span: HistorySpan, range: HistoryRange | null) {
  if (!range) return null;
  if (range === "all") return "inside";
  const { start, end } = range.between;
  if (compare(span.end, start) < 0 || compare(span.start, end) > 0) return null;
  if (compare(span.start, start) === 0) return compare(span.end, end) === 0 ? "single" : "first";
  return compare(span.end, end) === 0 ? "last" : "inside";
}
