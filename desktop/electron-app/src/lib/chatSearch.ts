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

export function matchingChatBlocks(blocks: ConversationBlock[], query: string) {
  if (!query) return [];
  return blocks.filter((block) => {
    const texts = block.kind === "message" ? [block.message.text] : block.messages.map((m) => m.text);
    return texts.some((text) => messageDisplayText(text || "").toLowerCase().includes(query));
  }).map(chatBlockId);
}
