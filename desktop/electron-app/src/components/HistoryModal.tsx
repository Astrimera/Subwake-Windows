import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttachmentMeta, V1File, SvgDocumentRef, MediaPreview,
  ComposerAttachment,
  ModelConnections,
  NativeModel,
  PendingRequest,
  PermissionSelection,
  V1ChatListRow,
  V1Message,
  V1Project,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { hasDesktopBridge, makeRequestId } from "../lib/ipc";
import { cn, modelEfforts } from "../lib/format";
import { MediaAttachments } from "./MediaAttachments";
import { buildAttachmentsFromFileIds, isV1RunActive, mapV1ApprovalToPendingRequest } from "../lib/v1Adapters";
import { v1Api } from "../lib/v1Client";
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
  onClose: () => void;
  models: NativeModel[];
  connections: ModelConnections | null;
  onToast: (msg: string, tone?: "info" | "done" | "error") => void;
  onOpenSvg: (ref: SvgDocumentRef) => void;
  onOpenPreview: (preview: MediaPreview) => void;
  onOpenChat?: (chatId: string) => void;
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

function mergeChatRows(existing: V1ChatListRow[], incoming: V1ChatListRow[]): V1ChatListRow[] {
  const map = new Map<string, V1ChatListRow>();
  for (const row of existing) map.set(row.id, row);
  for (const row of incoming) map.set(row.id, row);
  return [...map.values()].sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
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
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedEffort, setSelectedEffort] = useState("");

  // Concurrency guards & refs
  const queryInputRef = useRef<HTMLInputElement | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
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
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  // Focus query input when search view is visible
  useEffect(() => {
    if (!open || target) return;
    const id = window.requestAnimationFrame(() => {
      queryInputRef.current?.focus();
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

  // Abort everything cleanly when modal closes
  useEffect(() => {
    if (open) return;
    searchVersionRef.current += 1;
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
    setSearchError("");
    setDetailError("");
    setSentOk(false);
    setReplyBusyId(null);
    setSending(false);
    setLoadingMore(false);
    setLoadingOlder(false);
  }, [open]);

  // Resolve project filter query -> matching project_id if user typed a project name/path
  const resolvedProjectParam = useMemo(() => {
    const trimmed = project.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    const matched = projects.find(
      (p) =>
        p.id === trimmed ||
        p.title.toLowerCase().includes(lower) ||
        p.root.toLowerCase().includes(lower)
    );
    return matched ? matched.id : trimmed;
  }, [project, projects]);

  // Debounced v1 listChats search (250ms)
  useEffect(() => {
    if (!open) return;
    const version = ++searchVersionRef.current;
    setLoadingMore(false);
    setSearching(true);
    setSearchError("");

    let active = true;

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await v1Api.listChats({
            project: resolvedProjectParam,
            search: query.trim() || undefined,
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
  }, [open, query, resolvedProjectParam, archived]);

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
        archived,
        cursor,
        limit: PAGE_LIMIT,
      });
      if (searchVersionRef.current !== version) return;
      setChats((prev) => mergeChatRows(prev, Array.isArray(res.chats) ? res.chats : []));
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

  const transcriptMessages = useMemo(() => {
    const items: Array<{ id: string; role: "user" | "assistant" | "meta"; text: string; attachments: AttachmentMeta[] }> = [];
    for (const msg of messages) {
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
  }, [messages, detailFiles]);

  const isReplying = Boolean(target && isV1RunActive(runStatus?.chatId === target.id ? runStatus.state : target.run_state));

  // Scroll to bottom when initial transcript loads
  useEffect(() => {
    if (!target || loadingOlder) return;
    if (
      transcriptMessages.length > lastAutoScrollCountRef.current &&
      lastAutoScrollCountRef.current === 0
    ) {
      transcriptEndRef.current?.scrollIntoView({ behavior: "auto" });
    }
    lastAutoScrollCountRef.current = transcriptMessages.length;
  }, [target, transcriptMessages.length, loadingOlder]);

  const handleReplyRequest = useCallback(
    async (requestId: string, body: Record<string, unknown>) => {
      if (!target) return;
      const chatId = target.id;
      const approvalId = String(body.approval_id || requestId);
      const decision = String(body.decision || "");
      setReplyBusyId(requestId);
      setDetailError("");
      try {
        if (decision === "answer") {
          await v1Api.resolveApproval(approvalId, {
            decision: "answer",
            answer: String(body.answer || ""),
          });
        } else if (decision === "deny" || decision === "decline") {
          await v1Api.resolveApproval(approvalId, { decision: "deny" });
        } else {
          await v1Api.resolveApproval(approvalId, { decision: "approve" });
        }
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
    [target, onToast, refreshDetailMessages]
  );

  const handleChangeModel = useCallback(
    (nextModel: string) => {
      setSelectedModel(nextModel);
      if (!nextModel) {
        setSelectedEffort("");
        return;
      }
      if (selectedEffort) {
        const customMatch = connections?.models?.find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const prefMatch = connections?.preferenceModels?.find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const nativeMatch = models.find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const supported =
          customMatch && customMatch.efforts.length > 0
            ? customMatch.efforts
            : prefMatch?.efforts && prefMatch.efforts.length > 0
              ? prefMatch.efforts
              : modelEfforts(nativeMatch);
        if (supported.length > 0 && !supported.includes(selectedEffort)) {
          setSelectedEffort("");
        }
      }
    },
    [connections?.models, connections?.preferenceModels, models, selectedEffort]
  );

  const handleSendMessage = useCallback(
    async (payload: {
      text: string;
      attachments: ComposerAttachment[];
      input: Array<Record<string, unknown>>;
    }) => {
      if (!target) return;
      const chatId = target.id;
      const text = payload.text.trim() || t("history.attachmentBadge");

      setSending(true);
      setDetailError("");
      setSentOk(false);

      try {
        const uploadedIds: string[] = [];
        for (const att of payload.attachments || []) {
          if (att.path) {
            const uploaded = await v1Api.uploadLocalFile(chatId, att.path);
            uploadedIds.push(uploaded.id);
          } else if (att.dataUrl) {
            const commaIdx = att.dataUrl.indexOf(",");
            const base64 = commaIdx >= 0 ? att.dataUrl.slice(commaIdx + 1) : att.dataUrl;
            const uploaded = await v1Api.uploadChatFile(chatId, att.name, base64);
            uploadedIds.push(uploaded.id);
          }
        }

        await v1Api.submitRun(chatId, {
          request_id: makeRequestId(),
          input: { text, files: uploadedIds },
          model_id: selectedModel || null,
          effort: selectedEffort || null,
        });

        if (targetIdRef.current !== chatId) return;
        setSentOk(true);
        setDetailError("");
        onToast(t("history.sentSuccess"), "done");
        void refreshDetailMessages(chatId, false);
        window.requestAnimationFrame(() => {
          transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
        });
      } catch (err) {
        const msg = errorMessage(err);
        if (targetIdRef.current === chatId) {
          setDetailError(msg);
          onToast(msg, "error");
        }
        throw err;
      } finally {
        setSending(false);
      }
    },
    [target, selectedModel, selectedEffort, t, onToast, refreshDetailMessages]
  );

  const handleOpenThread = useCallback((chat: V1ChatListRow) => {
    setTarget(chat);
  }, []);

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

  if (!open) return null;

  const activeProject = target?.project_id ? projectsById.get(target.project_id) : undefined;
  const threadTitle = target?.title || target?.id || "";
  const threadSubtitle = target
    ? activeProject?.root
      ? `${activeProject.root} · ${target.id}`
      : target.id
    : "";

  return (
    <div
      className="cy-modal-backdrop"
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
                  title={threadSubtitle}
                >
                  {threadSubtitle}
                </p>
              </div>
              {onOpenChat && (
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  onClick={() => {
                    onOpenChat(target.id);
                    onClose();
                  }}
                >
                  <IconExternalLink size={13} />
                  <span>{t("v1.taskOpenChat")}</span>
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
                    value={project}
                    onChange={(event) => setProject(event.target.value)}
                    placeholder={t("history.projectPlaceholder")}
                    aria-label={t("history.projectPlaceholder")}
                  />
                  {project && (
                    <button
                      type="button"
                      className="cy-input-clear-btn"
                      onClick={() => setProject("")}
                      aria-label={t("app.close")}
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
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t("history.queryPlaceholder")}
                    aria-label={t("history.queryPlaceholder")}
                  />
                  {query && (
                    <button
                      type="button"
                      className="cy-input-clear-btn"
                      onClick={() => setQuery("")}
                      aria-label={t("app.close")}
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
            <div className="cy-modal-body cy-history-results-scroll">
              {searching && chats.length === 0 ? (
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
                <div className="cy-history-list">
                  {chats.map((chat) => {
                    const proj = chat.project_id ? projectsById.get(chat.project_id) : undefined;
                    const title = chat.title || chat.id;
                    const ts = formatHistoryTimestamp(chat.updated_at, locale);
                    const running = isV1RunActive(chat.run_state);
                    return (
                      <button
                        key={chat.id}
                        type="button"
                        className="cy-history-card"
                        onClick={() => handleOpenThread(chat)}
                      >
                        <div className="cy-history-card-top">
                          <span className="cy-history-card-title">{title}</span>
                          <div className="cy-history-card-badges">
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
                      className={cn(
                        "cy-history-msg",
                        msg.role === "user" ? "is-user" : "is-agent"
                      )}
                    >
                      {msg.role === "user" ? (
                        <div className="cy-history-user-bubble">
                          {msg.text}
                          {target && msg.attachments.length > 0 && <MediaAttachments sessionId={target.id}
                            messageId={msg.id} attachments={msg.attachments} onOpenSvg={onOpenSvg}
                            onOpenImageLightbox={(img) => onOpenPreview({name:img.name, image_url:img.src, path:img.path})}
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

              {detailError && (
                <div className="cy-alert" role="alert">
                  <span className="cy-alert-inline">
                    <IconAlert size={14} />
                    <span>{detailError}</span>
                  </span>
                </div>
              )}

              <Composer
                key={target.id}
                mode="history"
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
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
