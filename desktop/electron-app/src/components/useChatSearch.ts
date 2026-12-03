import { useEffect, useMemo, useState } from "react";
import { chatBlockId, matchingChatBlocks, olderConversationBlocks } from "../lib/chatSearch";
import { type ConversationBlock } from "../lib/format";
import { buildV1ConversationMessages } from "../lib/v1Adapters";
import { loadChatExport } from "../lib/v1Client";
import type { CoordinatorMessage } from "../types/protocol";

const emptyMessages: CoordinatorMessage[] = [];

export function useChatSearch(
  chatId: string | null,
  query: string,
  index: number,
  liveMessages: CoordinatorMessage[] | undefined,
  liveBlocks: ConversationBlock[],
  supervisor: boolean,
) {
  const [history, setHistory] = useState<{
    chatId: string;
    supervisor: boolean;
    messages: CoordinatorMessage[];
    error: string;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const searchingChat = query ? chatId : null;
  useEffect(() => {
    setHistory(null);
    if (!searchingChat) return;
    const controller = new AbortController();
    void loadChatExport(searchingChat, controller.signal).then((page) => {
      if (!controller.signal.aborted) {
        setHistory({
          chatId: searchingChat, supervisor, error: "",
          messages: buildV1ConversationMessages({ ...page, supervisor }),
        });
      }
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) {
        setHistory({ chatId: searchingChat, supervisor, messages: [], error: String(err) });
      }
    });
    return () => controller.abort();
  }, [searchingChat, supervisor, attempt]);

  const snapshot = history?.chatId === searchingChat && history.supervisor === supervisor ? history : null;
  const messages = snapshot?.messages || emptyMessages;
  const older = useMemo(
    () => olderConversationBlocks(messages, liveMessages || emptyMessages),
    [messages, liveMessages]
  );
  const matches = useMemo(
    () => [...matchingChatBlocks(older, query), ...matchingChatBlocks(liveBlocks, query)],
    [older, liveBlocks, query]
  );
  const safeIndex = matches.length ? ((index % matches.length) + matches.length) % matches.length : 0;
  const activeId = matches[safeIndex] ?? null;
  const displayedBlocks = useMemo(() => {
    const position = activeId ? older.findIndex((block) => chatBlockId(block) === activeId) : -1;
    if (position < 0) return liveBlocks;
    // Keep DOM size bounded even for very long histories, with surrounding text for the match.
    return [...older.slice(Math.max(0, position - 1), position + 2), ...liveBlocks];
  }, [activeId, liveBlocks, older]);
  return {
    matches, activeId, safeIndex, displayedBlocks,
    loading: Boolean(searchingChat && !snapshot),
    error: snapshot?.error,
    retry: () => setAttempt((value) => value + 1),
  };
}
