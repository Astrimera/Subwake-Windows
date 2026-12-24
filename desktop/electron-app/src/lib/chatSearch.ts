import { groupConversationMessages, messageDisplayText, type ConversationBlock } from "./format";
import type { CoordinatorMessage } from "../types/protocol";

export function olderConversationBlocks(history: CoordinatorMessage[], latest: CoordinatorMessage[]) {
  const ids = new Set(latest.map((message) => message.id));
  return groupConversationMessages(history.filter((message) =>
    !ids.has(message.id)
  ));
}

export function chatBlockId(block: ConversationBlock) {
  return block.kind === "message" ? block.message.id : block.id;
}

// Index blocks, not individual characters. A one-letter query in a long
// transcript can have many more occurrences than there are messages.
export function indexChatMatches(pages: ConversationBlock[][], query: string) {
  const ids = new Set<string>();
  const blocks: { id: string; start: number }[] = [];
  let total = 0;
  if (query) for (const page of pages) {
    for (const block of page) {
      let count = 0;
      if (block.kind === "process") {
        // Folded tool groups are one searchable destination.
        if (block.messages.some((m) => messageDisplayText(m.text || "").toLowerCase().includes(query))) count = 1;
      } else {
        const text = messageDisplayText(block.message.text || "").toLowerCase();
        for (let i = text.indexOf(query); i >= 0; i = text.indexOf(query, i + query.length)) count++;
      }
      if (!count) continue;
      const id = chatBlockId(block);
      ids.add(id);
      blocks.push({ id, start: total });
      total += count;
    }
  }
  function at(index: number) {
    if (!total) return { activeId: null, safeIndex: 0, occurrence: 0 };
    const safeIndex = ((index % total) + total) % total;
    let lo = 0, hi = blocks.length;
    while (lo + 1 < hi) {
      const mid = Math.floor((hi + lo) / 2);
      if (blocks[mid].start <= safeIndex) lo = mid;
      else hi = mid;
    }
    return { activeId: blocks[lo].id, safeIndex, occurrence: safeIndex - blocks[lo].start };
  }
  return { ids, total, at };
}

// Locate the visible phrase even when inline Markdown splits it across text
// nodes. Do not insert marks into the React tree or disturb the text selection.
export function chatMatchRange(block: HTMLElement, query: string, occurrence: number) {
  const content = block.querySelector(".cy-msg-user-bubble, .cy-msg-markdown");
  if (!content || !query) return null;
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const pieces: { node: Text; start: number; end: number }[] = [];
  let text = "";
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (!node.length || node.parentElement?.closest("button, [aria-hidden=true], [hidden]")) continue;
    const start = text.length;
    text += node.data;
    pieces.push({ node, start, end: text.length });
  }
  // Use match offsets into the original text (some Unicode folds change length).
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(literal, "giu");
  let match: RegExpExecArray | null;
  do {
    match = pattern.exec(text);
    if (!match) return null;
  } while (occurrence-- > 0);
  const start = match.index;
  const end = pattern.lastIndex;
  const first = pieces.find((p) => p.end > start);
  const last = pieces.find((p) => p.end >= end);
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}
