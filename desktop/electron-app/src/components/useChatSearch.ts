import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { chatBlockId, matchingChatBlocks, olderConversationBlocks } from "../lib/chatSearch";
import { extendExcerpt, loadExcerpt, type ExcerptWindow } from "../lib/chatExcerpt";
import { type ConversationBlock } from "../lib/format";
import { buildV1ConversationMessages } from "../lib/v1Adapters";
import { loadChatExport } from "../lib/v1Client";
import { desktopBridge } from "../lib/ipc";
import type { ChatMessageJump, CoordinatorMessage } from "../types/protocol";

const emptyMessages: CoordinatorMessage[] = [];

export function useChatSearch(
  chatId: string | null,
  query: string,
  index: number,
  liveMessages: CoordinatorMessage[] | undefined,
  liveBlocks: ConversationBlock[],
  supervisor: boolean,
  jump?: ChatMessageJump | null,
  historyRevision = 0,
) {
  const [history, setHistory] = useState<{
    chatId: string;
    revision: number;
    supervisor: boolean;
    seq?: number;
    window?: ExcerptWindow;
    messages: CoordinatorMessage[];
    error: string;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [dismissed, setDismissed] = useState<number>();
  const [pinned, setPinned] = useState<{ chatId: string; revision: number; id: string; nonce?: number } | null>(null);
  const [range, setRange] = useState({ anchor: "", above: 12, below: 12 });
  const retained = pinned?.chatId === chatId && pinned.revision === historyRevision && pinned.nonce === jump?.nonce ? pinned.id : null;
  const jumpId = jump?.chatId === chatId && jump.nonce !== dismissed ? `msg:${jump.seq}` : null;
  const remoteJump = jumpId && !liveMessages?.some(message => message.id === jumpId) ? jumpId : null;
  const searchingChat = query || retained || remoteJump ? chatId : null;
  const seq = remoteJump && !query && !retained ? jump?.seq : undefined;
  const extending = useRef<AbortController | null>(null);
  const [paging, setPaging] = useState(false);

  useEffect(() => {
    setPinned(null);
    setRange({ anchor: "", above: 12, below: 12 });
    if (!chatId) return;
    return desktopBridge.onV1Event(event => {
      if (event.chat_id === chatId && event.kind === "chat.rewound" && event.data?.mode !== "files") {
        setPinned(null);
        setHistory(null);
        setAttempt(n => n + 1);
      }
    });
  }, [chatId, historyRevision]);

  useEffect(() => {
    setHistory(null);
    setPaging(false);
    if (!searchingChat) return;
    const controller = new AbortController();
    const meta = { chatId: searchingChat, revision: historyRevision, supervisor, seq };
    const fetch = async () => {
      if (seq != null) return loadExcerpt(searchingChat, seq, supervisor, controller.signal);
      const page = await loadChatExport(searchingChat, controller.signal);
      return { messages: buildV1ConversationMessages({ ...page, supervisor }) };
    };
    void fetch().then(result => {
      if (!controller.signal.aborted) setHistory({ ...meta, ...result, error: "" });
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setHistory({ ...meta, messages: [], error: String(err) });
    });
    return () => {
      controller.abort();
      extending.current?.abort();
      extending.current = null;
    };
  }, [searchingChat, supervisor, seq, attempt, historyRevision]);

  const snapshot = history?.chatId === searchingChat && history.revision === historyRevision
    && history.supervisor === supervisor && history.seq === seq ? history : null;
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
  const anchor = (query ? activeId : retained ?? remoteJump) ?? "";
  const position = useMemo(() => anchor ? older.findIndex(block => chatBlockId(block) === anchor) : -1,
    [anchor, older]);
  // Closing Find must leave the reader at the match. A new external jump or
  // explicit return to the bottom releases the historical window.
  useLayoutEffect(() => {
    if (!chatId || !query) return;
    setDismissed(jump?.nonce);
    if (position >= 0 && activeId && activeId !== retained) {
      setPinned({ chatId, revision: historyRevision, id: activeId, nonce: jump?.nonce });
    } else if (position < 0 && snapshot && retained) setPinned(null);
  }, [chatId, historyRevision, query, position, activeId, retained, snapshot, jump?.nonce]);

  const above = range.anchor === anchor ? range.above : 12;
  const below = range.anchor === anchor ? range.below : 12;
  const start = Math.max(0, position - above);
  const end = Math.min(older.length, position + below + 1);
  const displayedBlocks = useMemo(() => position < 0
    ? liveBlocks
    : [...older.slice(start, end), ...liveBlocks], [position, start, end, liveBlocks, older]);
  const liveStart = liveMessages?.find(m => m.seq != null)?.seq;
  const moreLater = !!snapshot?.window?.later && (liveStart == null || snapshot.window.last < liveStart);
  const extend = async (side: "earlier" | "later") => {
    if (extending.current) return;
    const earlier = side === "earlier";
    const local = earlier ? start : older.length - end;
    if (snapshot?.window && local < 40 && (earlier ? snapshot.window.earlier : moreLater)) {
      const controller = new AbortController();
      extending.current = controller;
      setPaging(true);
      try {
        const chunk = await extendExcerpt(snapshot.chatId, snapshot.window, side, supervisor, controller.signal);
        if (controller.signal.aborted) return;
        setHistory({ ...snapshot, error: "", window: chunk.window, messages: earlier
          ? [...chunk.messages, ...messages] : [...messages, ...chunk.messages] });
      } catch (error) {
        if (!controller.signal.aborted) setHistory({ ...snapshot, error: String(error) });
        return;
      } finally {
        if (extending.current === controller) {
          extending.current = null;
          setPaging(false);
        }
      }
    }
    setRange({ anchor, above: above + (earlier ? 40 : 0), below: below + (earlier ? 0 : 40) });
  };
  return {
    matches, activeId, safeIndex, displayedBlocks, paging,
    excerpt: position >= 0 ? {
      hasEarlier: start > 0 || !!snapshot?.window?.earlier,
      hasGap: end < older.length || moreLater,
      gap: moreLater ? null : older.length - end,
      gapIndex: end - start,
      earlier: () => extend("earlier"),
      later: () => extend("later"),
    } : null,
    loading: Boolean(searchingChat && !snapshot),
    locating: seq != null && !snapshot,
    unavailable: seq != null && !!snapshot && !snapshot.error && position < 0,
    error: snapshot?.error,
    retry: () => setAttempt((value) => value + 1),
    leaveExcerpt: () => { setPinned(null); setDismissed(jump?.nonce); },
  };
}
