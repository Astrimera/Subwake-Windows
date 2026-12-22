import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttachmentMeta, V1File, SvgDocumentRef, MediaPreview,
  ComposerAttachment,
  ModelConnections,
  NativeModel,
  PendingRequest,
  PermissionSelection,
  V1ChatListRow,
  V1ChatSettings,
  V1Message,
  V1Project,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { hasDesktopBridge } from "../lib/ipc";
import { useSmoothPresence } from "../lib/useRoomDisclosure";
import { forgetSend, prepareSend, receiptFor, visibleInput, withSendReceipt } from "../lib/sendReceipts";
import { cn, resolveModelReference } from "../lib/format";
import type { ChatModelDefault, ComposerModel } from "../lib/modelSelection";
import { checkAttachmentsBeforeSend } from "../lib/droppedFiles";
import { type ChatDelivery, deliverChatInput, planChatDelivery } from "../lib/chatDelivery";
import { MediaAttachments } from "./MediaAttachments";
import { buildAttachmentsFromFileIds, isV1RunActive, mapV1ApprovalToPendingRequest } from "../lib/v1Adapters";
import { v1Api } from "../lib/v1Client";
import { appendHistoryPage, historyProjectFilter } from "../lib/historySearch";
import { approvalReply } from "../lib/approvalReply";
import {
  SubwakeMarkSmall,
  IconAlert,
  IconArrowLeft,
  IconCheck,
  IconClock,
  IconExternalLink,
  IconFolder,
  IconHistory,
  IconRefresh,
  IconSearch,
  IconX,
} from "./Icons";
import { MarkdownContent } from "./MarkdownContent";
import { ApprovalCard } from "./ApprovalCard";
import { Composer } from "./Composer";

export interface HistoryModalProps {
  open: boolean;
  covered?: boolean;
  defaultFor: (settings: V1ChatSettings, top: boolean) => ChatModelDefault;
  searchRequest?: { query: string } | null;
  onClose: () => void;
  models: NativeModel[];
  connections: ModelConnections | null;
  onToast: (msg: string, tone?: "info" | "done" | "error") => void;
  onOpenSvg: (ref: SvgDocumentRef) => void;
  onOpenPreview: (preview: MediaPreview) => void;
  onOpenChat?: (chatId: string, seq?: number) => void;
}

const DEFAULT_HISTORY_PERMISSIONS: PermissionSelection = {
  approvalPolicy: "on-request",
  sandboxMode: "workspaceWrite",
};

const PAGE_LIMIT = 30;
const MESSAGES_PAGE_LIMIT = 100;

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown error");
}

function formatHistoryTimestamp(value: number | undefined, locale: string): string {
  if (!value || !Number.isFinite(value)) return "";
  try {
    const ms = value < 1_000_000_000_000 ? value * 1000 : value;
    const date = new Date(ms);
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return date.toLocaleString(locale, {
      ...(sameYear ? {} : { year: "numeric" }),
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}


function mergeMessagesBySeq(older: V1Message[], newer: V1Message[]): V1Message[] {
  const map = new Map<number, V1Message>();
  for (const m of older) map.set(m.seq, m);
  for (const m of newer) map.set(m.seq, m);
  return [...map.values()].sort((a, b) => a.seq - b.seq);
}

function formatMessageText(msg: V1Message): string {
  const item = msg.item;
  if (item.type === "user") return item.text || "";
  if (item.type === "assistant") {
    if (item.text?.trim()) return item.text;
    if (Array.isArray(item.calls) && item.calls.length > 0) {
      return item.calls.map((c) => `\`${c.name}()\``).join(" · ");
    }
    return "";
  }
  if (item.type === "tool") {
    return `\`${item.name}\``;
  }
  if (item.type === "notice") {
    return item.text || "";
  }
  return "";
}

export function HistoryModal({
  open,
  covered,
  defaultFor,
  searchRequest,
  onClose,
  models,
  connections,
  onToast,
  onOpenChat, onOpenSvg, onOpenPreview,
}: HistoryModalProps) {
  const { t, locale } = useI18n();

  // Search view state
  const [project, setProject] = useState("");
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [projects, setProjects] = useState<V1Project[]>([]);
  const [chats, setChats] = useState<V1ChatListRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState("");

  // Chat detail view state
  const [target, setTarget] = useState<V1ChatListRow | null>(null);
  const [detailFiles, setDetailFiles] = useState<Map<string, V1File>>(new Map());
  const [runStatus, setRunStatus] = useState<{chatId: string; state: V1ChatListRow["run_state"]} | null>(null);
  const [messages, setMessages] = useState<V1Message[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pendingRequests, setPendingRequests] = useState<PendingRequest[]>([]);
  const [replyBusyId, setReplyBusyId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sentOk, setSentOk] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [sendError, setSendError] = useState("");
  const [restoring, setRestoring] = useState(false);
  const [focusedResult, setFocusedResult] = useState(-1);
  const pendingReplies = useRef(new Map<string, {
    key: string; uploads: Map<string, V1File>; route?: ChatDelivery;
  }>());
  const [olderMatch, setOlderMatch] = useState<V1Message | null>(null);
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedEffort, setSelectedEffort] = useState("");

  // Concurrency guards & refs
  const projectInputRef = useRef<HTMLInputElement | null>(null);
  const searchScrollTop = useRef(0);
  const queryInputRef = useRef<HTMLInputElement | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const hitRef = useRef<HTMLDivElement | null>(null);
  const searchResultsRef = useRef<HTMLDivElement | null>(null);
  const searchVersionRef = useRef(0);
  const targetIdRef = useRef<string | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const olderAbortRef = useRef<AbortController | null>(null);
  const lastAutoScrollCountRef = useRef(0);

  targetIdRef.current = target?.id ?? null;

  const projectsById = useMemo(
    () => new Map<string, V1Project>(projects.map((p) => [p.id, p])),
    [projects]
  );

  // Escape key closes modal
  useEffect(() => {
    if (!open || covered) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented &&
        !document.querySelector(".cy-history-modal .cy-popover-menu")) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, covered, onClose]);

  useEffect(() => {
    if (!searchRequest) return;
    setTarget(null);
    setArchived(false);
    setProject("");
    setQuery(searchRequest.query);
  }, [searchRequest]);

  // Focus query input when search view is visible
  useEffect(() => {
    if (!open || target) return;
    const id = window.requestAnimationFrame(() => {
      queryInputRef.current?.focus({ preventScroll: true });
      if (searchResultsRef.current) searchResultsRef.current.scrollTop = searchScrollTop.current;
    });
    return () => window.cancelAnimationFrame(id);
  }, [open, target]);

  // Load projects list once when opening modal
  useEffect(() => {
    if (!open || !hasDesktopBridge() || !window.subwake?.v1Request) return;
    let active = true;
    void v1Api
      .listProjects()
      .then((res) => {
        if (active && Array.isArray(res.projects)) {
          setProjects(res.projects);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open]);

  const { shown, closingProps } = useSmoothPresence(open || null);
  // Stop requests immediately. Keep the current detail painted during its exit.
  useEffect(() => {
    if (open) return;
    searchVersionRef.current += 1;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
  }, [open]);
  useEffect(() => {
    if (shown) return;
    setTarget(null);
    setMessages([]);
    setDetailFiles(new Map());
    setRunStatus(null);
    setHasMoreOlder(false);
    setPendingRequests([]);
    setSearchError("");
    setDetailError("");
    setSentOk(false);
    setReplyBusyId(null);
    setSending(false);
    setLoadingMore(false);
    setLoadingOlder(false);
  }, [shown]);

  const { param: resolvedProjectParam, choices: projectChoices } = useMemo(
    () => historyProjectFilter(project, projects),
    [project, projects]
  );

  // Debounced v1 listChats search (250ms)
  useEffect(() => {
    if (!open) return;
    const version = ++searchVersionRef.current;
    searchScrollTop.current = 0;
    setFocusedResult(-1);
    setLoadingMore(false);
    setSearching(!projectChoices);
    setSearchError("");
    setChats([]);
    setNextCursor(null);
    if (projectChoices) return;

    let active = true;

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await v1Api.listChats({
            project: resolvedProjectParam,
            search: query.trim() || undefined,
            include_matches: query.trim() ? true : undefined,
            archived,
            limit: PAGE_LIMIT,
          });
          if (!active || searchVersionRef.current !== version) return;
          setChats(Array.isArray(res.chats) ? res.chats : []);
          setNextCursor(res.next_cursor ?? null);
          setSearchError("");
        } catch (err) {
          if (!active || searchVersionRef.current !== version || isAbortError(err)) return;
          setSearchError(errorMessage(err));
        } finally {
          if (active && searchVersionRef.current === version) {
            setSearching(false);
          }
        }
      })();
    }, 250);

    return () => {
      active = false;
      window.clearTimeout(timer);
      searchVersionRef.current += 1;
    };
  }, [open, query, resolvedProjectParam, archived, projectChoices]);

  const handleLoadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    const version = searchVersionRef.current;
    const cursor = nextCursor;
    setLoadingMore(true);
    setSearchError("");
    try {
      const res = await v1Api.listChats({
        project: resolvedProjectParam,
        search: query.trim() || undefined,
        include_matches: query.trim() ? true : undefined,
        archived,
        cursor,
        limit: PAGE_LIMIT,
      });
      if (searchVersionRef.current !== version) return;
      setChats((prev) => appendHistoryPage(prev, Array.isArray(res.chats) ? res.chats : []));
      setNextCursor(res.next_cursor ?? null);
    } catch (err) {
      if (searchVersionRef.current !== version || isAbortError(err)) return;
      setSearchError(errorMessage(err));
    } finally {
      if (searchVersionRef.current === version) {
        setLoadingMore(false);
      }
    }
  }, [archived, loadingMore, nextCursor, query, resolvedProjectParam]);

  const refreshDetailMessages = useCallback(async (chatId: string, resetScroll = false) => {
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;

    try {
      const [msgRes, approvalRes] = await Promise.all([
        v1Api.getChatMessages(chatId, { limit: MESSAGES_PAGE_LIMIT, include_detail: true }, controller.signal),
        v1Api.listApprovals(true).catch(() => ({ approvals: [] })),
      ]);
      if (controller.signal.aborted || targetIdRef.current !== chatId) return;
      if (msgRes.run_state !== undefined) setRunStatus({ chatId, state: msgRes.run_state });
      setDetailFiles((prev) => new Map([...prev, ...(msgRes.files ?? []).map((f) => [f.id, f] as const)]));
      const incoming = Array.isArray(msgRes.messages) ? msgRes.messages : [];
      setMessages((prev) => (resetScroll ? incoming : mergeMessagesBySeq(prev, incoming)));
      setHasMoreOlder((prev) =>
        resetScroll ? incoming.length >= MESSAGES_PAGE_LIMIT : prev
      );
      const chatApprovals = (approvalRes.approvals || [])
        .filter((a) => a.chat_id === chatId && a.state === "pending")
        .map(mapV1ApprovalToPendingRequest);
      setPendingRequests(chatApprovals);
      setDetailError("");
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err) || targetIdRef.current !== chatId) {
        return;
      }
      setDetailError(errorMessage(err));
    } finally {
      if (targetIdRef.current === chatId) {
        setDetailLoading(false);
      }
    }
  }, []);

  // Load & poll selected chat messages
  useEffect(() => {
    if (!open || !target) return;
    const chatId = target.id;
    let active = true;
    let timer: number | undefined;

    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
    lastAutoScrollCountRef.current = 0;

    setMessages([]);
    setDetailFiles(new Map());
    setRunStatus(null);
    setHasMoreOlder(false);
    setPendingRequests([]);
    setDetailLoading(true);
    setSendError("");
    setOlderMatch(null);
    setLoadingOlder(false);
    setSentOk(false);
    setDetailError("");
    setReplyBusyId(null);

    let flight = 0;
    const tick = async (initial: boolean) => {
      if (!active) return;
      const current = ++flight;
      if (!document.hidden) await refreshDetailMessages(chatId, initial);
      if (active && current === flight && targetIdRef.current === chatId) {
        timer = window.setTimeout(() => {
          void tick(false);
        }, 2500);
      }
    };

    const onVisibility = () => {
      if (document.hidden) return;
      window.clearTimeout(timer);
      void tick(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    void tick(true);

    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearTimeout(timer);
      detailAbortRef.current?.abort();
      detailAbortRef.current = null;
      olderAbortRef.current?.abort();
      olderAbortRef.current = null;
    };
  }, [open, target?.id, refreshDetailMessages]);

  const handleLoadOlder = useCallback(async () => {
    if (!target || !hasMoreOlder || loadingOlder || messages.length === 0) return;
    const chatId = target.id;
    const oldestSeq = messages[0]?.seq;
    if (typeof oldestSeq !== "number") return;

    olderAbortRef.current?.abort();
    const controller = new AbortController();
    olderAbortRef.current = controller;
    setLoadingOlder(true);
    setDetailError("");

    try {
      const res = await v1Api.getChatMessages(
        chatId,
        { before: oldestSeq, limit: MESSAGES_PAGE_LIMIT, include_detail: true },
        controller.signal
      );
      if (controller.signal.aborted || targetIdRef.current !== chatId) return;
      setDetailFiles((prev) => new Map([...prev, ...(res.files ?? []).map((f) => [f.id, f] as const)]));
      const older = Array.isArray(res.messages) ? res.messages : [];
      setMessages((prev) => mergeMessagesBySeq(older, prev));
      setHasMoreOlder(older.length >= MESSAGES_PAGE_LIMIT);
    } catch (err) {
      if (isAbortError(err) || targetIdRef.current !== chatId) return;
      const msg = errorMessage(err);
      setDetailError(msg);
      onToast(msg, "error");
    } finally {
      if (targetIdRef.current === chatId) {
        setLoadingOlder(false);
      }
    }
  }, [hasMoreOlder, loadingOlder, messages, onToast, target]);

  const selectedSeq = target?.search_match?.seq;
  const earlierHit = selectedSeq != null && messages.length > 0 && selectedSeq < messages[0].seq;
  useEffect(() => {
    if (!open || !earlierHit || !target || !selectedSeq || olderMatch?.seq === selectedSeq) return;
    const controller = new AbortController();
    void v1Api.getChatMessages(target.id, { before: selectedSeq + 1, limit: 1, include_detail: true }, controller.signal)
      .then(({ messages: found, files }) => {
        if (controller.signal.aborted || target.id !== targetIdRef.current) return;
        const match = found.find((msg) => msg.seq === selectedSeq);
        if (!match) return;
        setOlderMatch(match);
        setDetailFiles((prev) => new Map([...prev, ...(files ?? []).map((file) => [file.id, file] as const)]));
      }).catch((error) => { if (!controller.signal.aborted) setDetailError(errorMessage(error)); });
    return () => controller.abort();
  }, [open, earlierHit, target, selectedSeq, olderMatch]);

  const pinnedHit = earlierHit && olderMatch?.seq === selectedSeq ? olderMatch : null;
  const transcriptMessages = useMemo(() => {
    const items: Array<{ id: string; role: "user" | "assistant" | "meta"; text: string; attachments: AttachmentMeta[] }> = [];
    for (const msg of pinnedHit ? [pinnedHit, ...messages] : messages) {
      const text = formatMessageText(msg);
      const attachments = msg.item.type === "user"
        ? buildAttachmentsFromFileIds(msg.item.files ?? [], detailFiles) : [];
      if (!text.trim() && !attachments.length) continue;
      const role =
        msg.item.type === "user"
          ? "user"
          : msg.item.type === "assistant"
            ? "assistant"
            : "meta";
      items.push({
        id: `v1-msg-${msg.seq}`,
        role,
        text, attachments,
      });
    }
    return items;
  }, [messages, detailFiles, pinnedHit]);

  const isReplying = Boolean(target && isV1RunActive(runStatus?.chatId === target.id ? runStatus.state : target.run_state));

  // Show the exact search hit, even when it predates the most recent page.
  useEffect(() => {
    if (!target || loadingOlder || (earlierHit && !pinnedHit)) return;
    if (
      transcriptMessages.length > lastAutoScrollCountRef.current &&
      lastAutoScrollCountRef.current === 0
    ) {
      if (hitRef.current) hitRef.current.scrollIntoView({ block: "center" });
      else transcriptEndRef.current?.scrollIntoView({ behavior: "auto" });
    }
    lastAutoScrollCountRef.current = transcriptMessages.length;
  }, [target, transcriptMessages.length, loadingOlder, earlierHit, pinnedHit]);

  const handleReplyRequest = useCallback(
    async (requestId: string, body: Record<string, unknown>) => {
      if (!target) return;
      const chatId = target.id;
      setReplyBusyId(requestId);
      setDetailError("");
      try {
        const reply = approvalReply(body, requestId);
        if (!reply) throw new Error(t("approval.invalidReply"));
        await v1Api.resolveApproval(reply.id, reply.payload);
        if (targetIdRef.current !== chatId) return;
        setPendingRequests((prev) => prev.filter((r) => r.id !== requestId));
        void refreshDetailMessages(chatId, false);
      } catch (err) {
        if (targetIdRef.current === chatId) {
          const msg = errorMessage(err);
          setDetailError(msg);
          onToast(msg, "error");
        }
        throw err;
      } finally {
        setReplyBusyId((current) => (current === requestId ? null : current));
      }
    },
    [target, onToast, refreshDetailMessages, t]
  );

  const handleChangeModel = useCallback(
    (nextModel: string, option?: ComposerModel) => {
      setSelectedModel(nextModel);
      if (!nextModel || !option?.efforts.includes(selectedEffort)) setSelectedEffort("");
    },
    [selectedEffort]
  );

  const inherited = target ? defaultFor(target.settings, target.kind === "top") : undefined;
  const handleSendMessage = useCallback(
    async (payload: { text: string; attachments: ComposerAttachment[] }) => {
      if (!target || target.archived) throw new Error(t("chat.archivedReadOnly"));
      const chatId = target.id;
      const text = payload.text.trim() || t("history.attachmentBadge");
      setSending(true);
      setSendError("");
      setSentOk(false);
      try {
        const linked = Boolean(target.settings?.acp_worker_id);
        if (!linked && !selectedModel && inherited?.unresolved) throw new Error(t("chat.roleModelUnmapped"));
        const ref = selectedModel || inherited?.id;
        const model = ref ? resolveModelReference(models, ref) : models[0];
        if (!linked && !model) throw new Error(t(ref ? "chat.modelReselectError" : "chat.noConfiguredModelError"));
        const modelId = linked ? null : model?.id ?? null;
        const draft = "subwake-history:" + chatId;
        const ticket = await prepareSend(draft, visibleInput(text, payload.attachments));
        const confirmed = ticket.chatId === chatId &&
          await receiptFor(ticket).catch(() => { throw new Error(t("chat.receiptPending")); });
        if (!confirmed) {
          const key = JSON.stringify([text, payload.attachments.map((file) => file.id), modelId, selectedEffort]);
          let pending = pendingReplies.current.get(chatId);
          if (!pending || pending.key !== key || (pending.route && pending.route.requestId !== ticket.requestId)) {
            pending = { key, uploads: new Map() };
            pendingReplies.current.set(chatId, pending);
          }
          await checkAttachmentsBeforeSend(payload.attachments, pending.uploads, t);
          const files: string[] = [];
          for (const att of payload.attachments) {
            let file = pending.uploads.get(att.id);
            if (!file) {
              file = att.path
                ? await v1Api.uploadLocalFile(chatId, att.path)
                : await v1Api.uploadChatFile(chatId, att.name, att.dataUrl!.slice(att.dataUrl!.indexOf(",") + 1));
              pending.uploads.set(att.id, file);
            }
            files.push(file.id);
          }
          const route = pending.route ??= ticket.chatId === chatId && ticket.targetRun !== undefined
            ? { chatId, requestId: ticket.requestId, targetRun: ticket.targetRun }
            : await planChatDelivery(chatId, ticket.requestId);
          ticket.chatId = chatId;
          ticket.targetRun = route.targetRun;
          await withSendReceipt(ticket, () => deliverChatInput(route, { text, files }, {
            model_id: modelId, effort: linked ? null : selectedEffort || null,
          }));
        }
        pendingReplies.current.delete(chatId);
        forgetSend(ticket);
        if (targetIdRef.current !== chatId) return;
        setSentOk(true);
        onToast(t("history.sentSuccess"), "done");
        void refreshDetailMessages(chatId, false);
        window.requestAnimationFrame(() => {
          transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
        });
      } catch (err) {
        const msg = errorMessage(err);
        if (targetIdRef.current === chatId) {
          setSendError(msg);
          onToast(msg, "error");
        }
        throw err;
      } finally {
        setSending(false);
      }
    },
    [target, models, selectedModel, selectedEffort, inherited, t, onToast, refreshDetailMessages]
  );

  const restoreChat = async (chat: V1ChatListRow) => {
    if (restoring) return;
    setRestoring(true);
    try {
      const updated = await v1Api.patchChat(chat.id, { archived: false });
      setTarget((prev) => prev?.id === chat.id ? { ...prev, ...updated } : prev);
      setChats((prev) => prev.map((row) => row.id === chat.id ? { ...row, ...updated } : row));
      setSendError("");
    } catch (error) {
      if (targetIdRef.current === chat.id) setSendError(errorMessage(error));
    } finally {
      setRestoring(false);
    }
  };

  const handleOpenThread = useCallback((chat: V1ChatListRow) => {
    setSelectedModel(chat.settings?.model_id || "");
    setSelectedEffort(chat.settings?.effort || "");
    searchScrollTop.current = searchResultsRef.current?.scrollTop ?? 0;
    setFocusedResult(chats.findIndex((item) => item.id === chat.id));
    setTarget(chat);
  }, [chats]);

  const navigateResults = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || searching || !chats.length) return;
    if (event.key === "Enter") {
      event.preventDefault();
      handleOpenThread(chats[Math.max(0, focusedResult)] || chats[0]);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const next = focusedResult < 0 ? (direction > 0 ? 0 : chats.length - 1)
        : (focusedResult + direction + chats.length) % chats.length;
      setFocusedResult(next);
      searchResultsRef.current?.querySelectorAll(".cy-history-card")[next]?.scrollIntoView({ block: "nearest" });
    }
  };

  const handleBackToSearch = useCallback(() => {
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
    setTarget(null);
    setMessages([]);
    setDetailFiles(new Map());
    setRunStatus(null);
    setHasMoreOlder(false);
    setPendingRequests([]);
    setDetailError("");
    setSentOk(false);
  }, []);

  if (!shown) return null;

  const activeProject = target?.project_id ? projectsById.get(target.project_id) : undefined;
  const threadTitle = target?.title || target?.id || "";
  const threadSubtitle = target ? [activeProject?.title, activeProject?.root,
    target.archived ? t("history.archivedBadge") : formatHistoryTimestamp(target.updated_at, locale),
  ].filter(Boolean).join(" · ") : "";

  return (
    <div
      className="cy-modal-backdrop"
      {...closingProps}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="cy-modal cy-modal-lg cy-history-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cy-history-modal-title"
      >
        {/* Header */}
        <header className="cy-modal-header">
          {target ? (
            <div className="cy-history-detail-head">
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm cy-history-back-btn"
                onClick={handleBackToSearch}
                aria-label={t("history.backToSearch")}
              >
                <IconArrowLeft size={14} />
                <span>{t("history.backToSearch")}</span>
              </button>
              <div className="cy-history-head-titles">
                <h2 id="cy-history-modal-title" className="cy-modal-title cy-truncate">
                  {threadTitle}
                </h2>
                <p
                  className="cy-modal-subtitle cy-mono cy-truncate"
                  title={target.id}
                >
                  {threadSubtitle}
                </p>
              </div>
              {onOpenChat && (
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  onClick={() => {
                    onOpenChat(target.id, selectedSeq);
                    onClose();
                  }}
                >
                  <IconExternalLink size={13} />
                  <span>{t(selectedSeq ? "history.showMatch" : "history.openOriginal")}</span>
                </button>
              )}
            </div>
          ) : (
            <div className="cy-modal-head-brand">
              <span className="cy-modal-head-icon">
                <IconHistory size={16} />
              </span>
              <div>
                <h2 id="cy-history-modal-title" className="cy-modal-title">
                  {t("history.title")}
                </h2>
                <p className="cy-modal-subtitle">{t("history.subtitle")}</p>
              </div>
            </div>
          )}

          <button
            type="button"
            className="cy-icon-btn"
            onClick={onClose}
            aria-label={t("app.close")}
            title={t("app.close")}
          >
            <IconX size={16} />
          </button>
        </header>

        {/* Body */}
        {!target ? (
          <div key="history-search" className="cy-history-view cy-history-search-view">
            {/* Search & Filter Controls */}
            <div className="cy-history-filters">
              <div className="cy-history-filter-row">
                <div className="cy-input-icon-wrap cy-history-project-wrap">
                  <IconFolder size={14} className="cy-input-leading-icon" />
                  <input
                    type="text"
                    className="cy-input cy-input-with-icon"
                    ref={projectInputRef}
                    value={project}
                    onChange={(event) => setProject(event.target.value)}
                    placeholder={t("history.projectPlaceholder")}
                    aria-label={t("history.projectPlaceholder")}
                  />
                  {project && (
                    <button
                      type="button"
                      className="cy-input-clear-btn"
                      onClick={() => {
                        setProject("");
                        projectInputRef.current?.focus();
                      }}
                      aria-label={t("history.clearProject")}
                    >
                      <IconX size={12} />
                    </button>
                  )}
                </div>

                <div className="cy-input-icon-wrap cy-history-query-wrap">
                  <IconSearch size={14} className="cy-input-leading-icon" />
                  <input
                    ref={queryInputRef}
                    type="text"
                    autoFocus
                    className="cy-input cy-input-with-icon"
                    value={query}
                    onKeyDown={navigateResults}
                    role="combobox"
                    aria-autocomplete="list"
                    aria-controls="cy-history-results"
                    aria-expanded={chats.length > 0}
                    aria-activedescendant={focusedResult < 0 ? undefined : "cy-history-result-" + focusedResult}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t("history.queryPlaceholder")}
                    aria-label={t("history.queryPlaceholder")}
                  />
                  {query && (
                    <button
                      type="button"
                      className="cy-input-clear-btn"
                      onClick={() => {
                        setQuery("");
                        queryInputRef.current?.focus();
                      }}
                      aria-label={t("history.clearQuery")}
                    >
                      <IconX size={12} />
                    </button>
                  )}
                </div>
              </div>

              <div className="cy-history-filter-meta">
                <label className="cy-checkbox-row">
                  <input
                    type="checkbox"
                    checked={archived}
                    onChange={(event) => setArchived(event.target.checked)}
                  />
                  <span>{t("history.archivedToggle")}</span>
                </label>

                {searching ? (
                  <span className="cy-history-status-note" role="status">
                    <IconRefresh size={12} className="cy-spin" />
                    <span>{t("history.searching")}</span>
                  </span>
                ) : null}
              </div>
            </div>

            {searchError && (
              <div className="cy-history-alert-slot">
                <div className="cy-alert" role="alert">
                  <span className="cy-alert-inline">
                    <IconAlert size={14} />
                    <span>{searchError}</span>
                  </span>
                </div>
              </div>
            )}

            {/* Search Results */}
            <div ref={searchResultsRef} className="cy-modal-body cy-history-results-scroll">
              {projectChoices ? (
                <div className="cy-history-list">
                  <p className="cy-history-status-note" role="status">{t("history.chooseProject")}</p>
                  <ProjectChoices projects={projectChoices} onChoose={(root) => {
                    setProject(root);
                    queryInputRef.current?.focus();
                  }} />
                </div>
              ) : searching && chats.length === 0 ? (
                <div className="cy-history-skeleton-list" aria-busy="true">
                  {[0, 1, 2, 3].map((idx) => (
                    <div key={idx} className="cy-history-skeleton-card">
                      <div className="cy-skeleton" style={{ height: 15, width: "52%" }} />
                      <div className="cy-skeleton" style={{ height: 12, width: "78%" }} />
                      <div className="cy-skeleton" style={{ height: 12, width: "38%" }} />
                    </div>
                  ))}
                </div>
              ) : chats.length === 0 ? (
                <div className="cy-history-empty">
                  <span className="cy-history-empty-icon">
                    <IconHistory size={22} />
                  </span>
                  <p>{t("history.empty")}</p>
                </div>
              ) : (
                <div className="cy-history-list" role="listbox" id="cy-history-results" aria-label={t("history.title")}>
                  {chats.map((chat, index) => {
                    const proj = chat.project_id ? projectsById.get(chat.project_id) : undefined;
                    const title = chat.title || chat.id;
                    const ts = formatHistoryTimestamp(chat.updated_at, locale);
                    const running = isV1RunActive(chat.run_state);
                    return (
                      <button
                        key={chat.id}
                        type="button"
                        id={"cy-history-result-" + index}
                        className={cn("cy-history-card", focusedResult === index && "is-focused")}
                        role="option"
                        aria-selected={focusedResult === index}
                        disabled={searching}
                        onClick={() => handleOpenThread(chat)}
                      >
                        <div className="cy-history-card-top">
                          <span className="cy-history-card-title">{title}</span>
                          <div className="cy-history-card-badges">
                            {chat.archived && <span className="cy-pill">{t("history.archivedBadge")}</span>}
                            {running && (
                              <span className="cy-pill" data-tone="active">
                                <span className="cy-status-dot" data-tone="active" />
                                {t("status.running")}
                              </span>
                            )}
                            {chat.unread > 0 && (
                              <span className="cy-pill cy-tabular" data-tone="warn">
                                {chat.unread}
                              </span>
                            )}
                            {ts && (
                              <span className="cy-history-card-time cy-tabular">
                                <IconClock size={11} />
                                {ts}
                              </span>
                            )}
                          </div>
                        </div>

                        {chat.search_match && (
                          <p className="cy-history-card-snippet">
                            {chat.search_match.before}<mark>{chat.search_match.matched}</mark>{chat.search_match.after}
                          </p>
                        )}
                        {proj?.root && (
                          <div
                            className="cy-history-card-path cy-mono"
                            title={proj.root}
                          >
                            {proj.title ? `${proj.title} · ${proj.root}` : proj.root}
                          </div>
                        )}
                      </button>
                    );
                  })}

                  {nextCursor && (
                    <div className="cy-history-load-more">
                      <button
                        type="button"
                        className="cy-btn"
                        disabled={loadingMore}
                        onClick={() => void handleLoadMore()}
                      >
                        {loadingMore && <IconRefresh size={13} className="cy-spin" />}
                        <span>{t("history.loadMore")}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div key={`history-detail-${target.id}`} className="cy-history-view cy-history-detail-view">
            {/* Message Transcript */}
            <div className="cy-modal-body cy-history-transcript">
              {hasMoreOlder && (
                <div className="cy-history-older-bar">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={loadingOlder}
                    onClick={() => void handleLoadOlder()}
                  >
                    {loadingOlder && <IconRefresh size={12} className="cy-spin" />}
                    <span>{t("history.loadOlder")}</span>
                  </button>
                </div>
              )}

              {detailLoading && transcriptMessages.length === 0 ? (
                <div className="cy-history-skeleton-list" aria-busy="true">
                  <div className="cy-history-skeleton-card">
                    <div className="cy-skeleton" style={{ height: 14, width: "64%" }} />
                    <div className="cy-skeleton" style={{ height: 14, width: "86%" }} />
                  </div>
                  <div className="cy-history-skeleton-card">
                    <div className="cy-skeleton" style={{ height: 14, width: "48%" }} />
                    <div className="cy-skeleton" style={{ height: 14, width: "74%" }} />
                  </div>
                </div>
              ) : (
                <div className="cy-history-messages">
                  {transcriptMessages.map((msg) => (
                    <div
                      key={msg.id}
                      ref={msg.id === "v1-msg-" + selectedSeq ? hitRef : undefined}
                      className={cn(
                        "cy-history-msg",
                        msg.id === "v1-msg-" + selectedSeq && "is-match",
                        msg.id === "v1-msg-" + pinnedHit?.seq && "is-isolated",
                        msg.role === "user" ? "is-user" : "is-agent"
                      )}
                    >
                      {msg.id === "v1-msg-" + pinnedHit?.seq && (
                        <span className="cy-history-snippet-gap">{t("history.earlierMatch")}</span>
                      )}
                      {msg.role === "user" ? (
                        <div className="cy-history-user-bubble">
                          {msg.text}
                          {target && msg.attachments.length > 0 && <MediaAttachments sessionId={target.id}
                            messageId={msg.id} attachments={msg.attachments} onOpenSvg={onOpenSvg}
                            onPreviewArtifact={onOpenPreview}
                            onOpenImageLightbox={(img) => onOpenPreview({ name: img.name, file_id: img.fileId, image_url: img.src, path: img.path })}
                            onError={(err) => onToast(err, "error")} />}
                        </div>
                      ) : msg.role === "meta" ? (
                        <div className="cy-history-meta-line cy-mono">{msg.text}</div>
                      ) : (
                        <div className="cy-msg-assistant">
                          <div className="cy-msg-avatar" aria-hidden="true">
                            <SubwakeMarkSmall size={17} />
                          </div>
                          <div className="cy-msg-assistant-col">
                            <MarkdownContent content={msg.text} className="cy-msg-markdown" />
                          </div>
                        </div>
                      )}
                    </div>
                  ))}

                  {isReplying && (
                    <div className="cy-history-replying" role="status">
                      <span className="cy-waiting-dots" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                      </span>
                      <span>{t("history.replying")}</span>
                    </div>
                  )}

                  {pendingRequests.length > 0 && (
                    <div className="cy-history-requests">
                      {pendingRequests.map((request) => (
                        <ApprovalCard
                          key={request.id}
                          request={request}
                          busy={replyBusyId === request.id}
                          onReply={(body) => handleReplyRequest(request.id, body)}
                        />
                      ))}
                    </div>
                  )}

                  <div ref={transcriptEndRef} />
                </div>
              )}
            </div>

            {/* Detail Footer: Receipt, Error & Quick Reply Composer */}
            <div className="cy-history-composer-dock">
              {sentOk && !detailError && (
                <div className="cy-history-receipt" role="status">
                  <IconCheck size={13} />
                  <span>{t("history.sentSuccess")}</span>
                </div>
              )}

              {(sendError || detailError) && (
                <div className="cy-alert" role="alert">
                  <span className="cy-alert-inline">
                    <IconAlert size={14} />
                    <span>{sendError || detailError}</span>
                  </span>
                </div>
              )}

              {isReplying && !target.archived && <p className="cy-history-status-note">{t("history.replyToRun")}</p>}
              {target.archived ? (
                <div className="cy-history-archived-bar">
                  <span>{t("chat.archivedReadOnly")}</span>
                  <button type="button" className="cy-btn cy-btn-sm" disabled={restoring}
                    onClick={() => void restoreChat(target)}>{t("history.restoreChat")}</button>
                </div>
              ) : <Composer
                key={target.id}
                modelDefault={inherited}
                v1ChatSettings={target.settings}
                mode="history"
                onOpenPreview={onOpenPreview}
                draftKey={`subwake-history:${target.id}`}
                disabled={sending}
                sending={sending}
                connections={connections}
                models={models}
                selectedModel={selectedModel}
                selectedEffort={selectedEffort}
                taskIntensity="standard"
                permissions={DEFAULT_HISTORY_PERMISSIONS}
                onChangeModel={handleChangeModel}
                onChangeEffort={setSelectedEffort}
                onSubmit={handleSendMessage}
              />}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ProjectChoices({ projects, onChoose }: {
  projects: Array<Pick<V1Project, "id" | "root" | "title">>;
  onChoose: (root: string) => void;
}) {
  return projects.map(({ id, title, root }) => (
    <button key={id} type="button" className="cy-history-project-choice" onClick={() => onChoose(root)}>
      <span className="cy-history-card-title">{title}</span>
      <span className="cy-history-card-path cy-mono" title={root}>{root}</span>
    </button>
  ));
}
