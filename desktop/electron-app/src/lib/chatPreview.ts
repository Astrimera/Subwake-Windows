import type { V1Message } from "../types/protocol";

// Only show text that would be visible in the chat. Tool outputs, injected
// prefixes, file paths and provider metadata do not belong in a hover card.
export function latestPreview(messages: readonly V1Message[], chatId: string): string {
  let latest: V1Message | undefined;
  for (const message of messages) {
    if (message.chat_id !== chatId || (latest && message.seq <= latest.seq)) continue;
    const item = message.item;
    if ((item.type === "assistant" || item.type === "user") && item.text?.trim()) latest = message;
  }
  if (!latest || !("text" in latest.item)) return "";
  const text = latest.item.text.trim().slice(0, 1024)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/\*\*|~~|\x60+/g, "")
    .replace(/\s+/g, " ").trim();
  return text.length > 240 ? text.slice(0, 239).trimEnd() + "…" : text;
}

export function previewTimestamp(value: number) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const ms = value < 1e12 ? value * 1000 : value;
  return Number.isFinite(new Date(ms).getTime()) ? ms : 0;
}
