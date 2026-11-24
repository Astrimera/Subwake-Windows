import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ComposerAttachment,
  HistoryReadResponse,
  HistorySearchResponse,
  HistoryThread,
  HistoryTurn,
  ModelConnections,
  NativeModel,
  PermissionSelection,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { apiRequest } from "../lib/ipc";
import { cn, mergeHistoryResults, modelEfforts } from "../lib/format";
import {
  CodeYMarkSmall,
  IconAlert,
  IconArrowLeft,
  IconCheck,
  IconClock,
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
}

interface HistorySendReceipt {
  id?: string;
  thread_id?: string;
  status?: string;
}

const DEFAULT_HISTORY_PERMISSIONS: PermissionSelection = {
  approvalPolicy: "on-request",
  sandboxMode: "workspaceWrite",
};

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

function generateUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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

export function HistoryModal({
  open,
  onClose,
  models,
  connections,
  onToast,
}: HistoryModalProps) {
  const { t, locale } = useI18n();

  // Search view state
  const [project, setProject] = useState("");
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [results, setResults] = useState<HistorySearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState("");

  // Thread detail view state
  const [target, setTarget] = useState<HistoryThread | null>(null);
  const [detail, setDetail] = useState<HistoryReadResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [olderTurns, setOlderTurns] = useState<HistoryTurn[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [replyBusyId, setReplyBusyId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [receipt, setReceipt] = useState<HistorySendReceipt | null>(null);
  const [detailError, setDetailError] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedEffort, setSelectedEffort] = useState("");

  // Concurrency guards & refs
  const queryInputRef = useRef<HTMLInputElement | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const searchVersionRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchFollowupTimerRef = useRef<number | undefined>(undefined);
  const targetIdRef = useRef<string | null>(null);
  const olderAbortRef = useRef<AbortController | null>(null);
  const manualRefreshRef = useRef<(() => void) | null>(null);
  const pendingSendRef = useRef<{ identity: string; id: string } | null>(null);
  const lastAutoScrollCountRef = useRef(0);

  targetIdRef.current = target?.id ?? null;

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

  // Abort everything cleanly when modal closes
  useEffect(() => {
    if (open) return;
    searchVersionRef.current += 1;
    window.clearTimeout(searchFollowupTimerRef.current);
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
    pendingSendRef.current = null;
    setTarget(null);
    setDetail(null);
    setOlderTurns([]);
    setOlderCursor(undefined);
    setSearchError("");
    setDetailError("");
    setReceipt(null);
    setReplyBusyId(null);
    setSending(false);
    setLoadingMore(false);
    setLoadingOlder(false);
  }, [open]);

  // Debounced search (250ms) + monotonic version + AbortController + pending content follow-up
  useEffect(() => {
    if (!open) return;
    const version = ++searchVersionRef.current;
    window.clearTimeout(searchFollowupTimerRef.current);
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    setLoadingMore(false);
    setSearching(true);
    setSearchError("");

    let active = true;

    async function runSearch(cursor?: string) {
      if (!active || searchVersionRef.current !== version) return;
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;

      try {
        const value = await apiRequest<HistorySearchResponse>(
          "/api/history/search",
          { query, project, archived, cursor },
          { signal: controller.signal }
        );
        if (!active || searchVersionRef.current !== version || controller.signal.aborted) {
          return;
        }
        const incoming = Array.isArray(value.data) ? value.data : [];
        setResults((previous) => ({
          ...value,
          data: cursor ? mergeHistoryResults(previous?.data || [], incoming) : incoming,
        }));
        setSearchError("");
        setSearching(false);

        if (value.pending && value.nextCursor) {
          const nextCursor = value.nextCursor;
          searchFollowupTimerRef.current = window.setTimeout(() => {
            void runSearch(nextCursor);
          }, value.retryAfterMs || 1000);
        }
      } catch (err) {
        if (!active || searchVersionRef.current !== version || isAbortError(err)) {
          return;
        }
        setSearchError(errorMessage(err));
        setSearching(false);
      }
    }

    const debounceTimer = window.setTimeout(() => {
      void runSearch();
    }, 250);

    return () => {
      active = false;
      window.clearTimeout(debounceTimer);
      window.clearTimeout(searchFollowupTimerRef.current);
      searchVersionRef.current += 1;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
    };
  }, [open, query, project, archived]);

  const handleLoadMore = useCallback(async () => {
    if (!results?.nextCursor || results.pending || loadingMore) return;
    const version = searchVersionRef.current;
    const cursor = results.nextCursor;
    setLoadingMore(true);
    setSearchError("");
    window.clearTimeout(searchFollowupTimerRef.current);
    searchAbortRef.current?.abort();

    const controller = new AbortController();
    searchAbortRef.current = controller;

    async function fetchPage(pageCursor: string) {
      try {
        const next = await apiRequest<HistorySearchResponse>(
          "/api/history/search",
          { query, project, archived, cursor: pageCursor },
          { signal: controller.signal }
        );
        if (searchVersionRef.current !== version || controller.signal.aborted) return;
        const incoming = Array.isArray(next.data) ? next.data : [];
        setResults((current) => ({
          ...next,
          data: mergeHistoryResults(current?.data || [], incoming),
        }));
        setLoadingMore(false);

        if (next.pending && next.nextCursor) {
          const followCursor = next.nextCursor;
          searchFollowupTimerRef.current = window.setTimeout(() => {
            if (searchVersionRef.current === version) {
              void fetchPage(followCursor);
            }
          }, next.retryAfterMs || 1000);
        }
      } catch (err) {
        if (searchVersionRef.current !== version || isAbortError(err)) return;
        setSearchError(errorMessage(err));
        setLoadingMore(false);
      }
    }

    await fetchPage(cursor);
  }, [results, loadingMore, query, project, archived]);

  // Thread detail polling (2000ms, pauses when tab hidden, AbortController on switch/close)
  useEffect(() => {
    if (!open || !target) {
      manualRefreshRef.current = null;
      return;
    }

    const threadId = target.id;
    let active = true;
    let timer: number | undefined;
    let controller: AbortController | null = null;

    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
    pendingSendRef.current = null;
    lastAutoScrollCountRef.current = 0;

    setDetail(null);
    setDetailLoading(true);
    setOlderTurns([]);
    setOlderCursor(undefined);
    setLoadingOlder(false);
    setReceipt(null);
    setDetailError("");
    setReplyBusyId(null);

    const scheduleNext = () => {
      if (!active || document.hidden) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void pollRead();
      }, 2000);
    };

    const pollRead = async () => {
      if (!active || document.hidden) return;
      controller?.abort();
      const nextController = new AbortController();
      controller = nextController;

      try {
        const value = await apiRequest<HistoryReadResponse>(
          "/api/history/read",
          { thread_id: threadId },
          { signal: nextController.signal }
        );
        if (!active || nextController.signal.aborted || targetIdRef.current !== threadId) {
          return;
        }
        setDetail(value);
        setDetailLoading(false);
        setDetailError("");
      } catch (err) {
        if (!active || nextController.signal.aborted || isAbortError(err)) {
          return;
        }
        if (targetIdRef.current === threadId) {
          setDetailLoading(false);
          setDetailError(errorMessage(err));
        }
      } finally {
        scheduleNext();
      }
    };

    manualRefreshRef.current = () => {
      window.clearTimeout(timer);
      void pollRead();
    };

    const onVisibilityChange = () => {
      if (!active) return;
      if (document.hidden) {
        window.clearTimeout(timer);
        controller?.abort();
      } else {
        window.clearTimeout(timer);
        void pollRead();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    void pollRead();

    return () => {
      active = false;
      manualRefreshRef.current = null;
      window.clearTimeout(timer);
      controller?.abort();
      olderAbortRef.current?.abort();
      olderAbortRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [open, target?.id]);

  const effectiveOlderCursor =
    olderCursor === undefined ? (detail?.nextCursor ?? null) : olderCursor;

  const handleLoadOlder = useCallback(async () => {
    if (!target || !effectiveOlderCursor || loadingOlder) return;
    const threadId = target.id;
    const cursor = effectiveOlderCursor;

    olderAbortRef.current?.abort();
    const controller = new AbortController();
    olderAbortRef.current = controller;
    setLoadingOlder(true);
    setDetailError("");

    try {
      const page = await apiRequest<HistoryReadResponse>(
        "/api/history/read",
        { thread_id: threadId, cursor },
        { signal: controller.signal }
      );
      if (controller.signal.aborted || targetIdRef.current !== threadId) return;
      setOlderTurns((previous) => [...(page.turns || []), ...previous]);
      setOlderCursor(page.nextCursor ?? null);
    } catch (err) {
      if (isAbortError(err) || targetIdRef.current !== threadId) return;
      const msg = errorMessage(err);
      setDetailError(msg);
      onToast(msg, "error");
    } finally {
      if (targetIdRef.current === threadId) {
        setLoadingOlder(false);
      }
    }
  }, [target, effectiveOlderCursor, loadingOlder, onToast]);

  const mergedTurns = useMemo(() => {
    const map = new Map<string, HistoryTurn>();
    for (const turn of olderTurns) map.set(turn.id, turn);
    for (const turn of detail?.turns || []) map.set(turn.id, turn);
    return [...map.values()];
  }, [olderTurns, detail?.turns]);

  const transcriptMessages = useMemo(() => {
    const items: Array<{ id: string; user: boolean; text: string }> = [];
    let fallbackIndex = 0;
    for (const turn of mergedTurns) {
      for (const item of turn.items || []) {
        if (item.type !== "userMessage" && item.type !== "agentMessage") continue;
        const text =
          item.text ||
          (item.content || [])
            .map((part) =>
              typeof part.text === "string" && part.text.length > 0
                ? part.text
                : t("history.attachmentBadge")
            )
            .join("\n");
        items.push({
          id: item.id || `${turn.id}-${fallbackIndex++}`,
          user: item.type === "userMessage",
          text,
        });
      }
    }
    return items;
  }, [mergedTurns, t]);

  const isReplying =
    mergedTurns.length > 0 &&
    mergedTurns[mergedTurns.length - 1]?.status === "inProgress";

  // Smoothly scroll to bottom when initial detail loads or new messages arrive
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
      const threadId = target.id;
      setReplyBusyId(requestId);
      setDetailError("");
      try {
        await apiRequest("/api/history/reply", { ...body, thread_id: threadId });
        if (targetIdRef.current !== threadId) return;
        setDetail((current) =>
          current
            ? {
                ...current,
                requests: (current.requests || []).filter((r) => r.id !== requestId),
              }
            : current
        );
        manualRefreshRef.current?.();
      } catch (err) {
        if (targetIdRef.current === threadId) {
          const msg = errorMessage(err);
          setDetailError(msg);
          onToast(msg, "error");
        }
        throw err;
      } finally {
        setReplyBusyId((current) => (current === requestId ? null : current));
      }
    },
    [target, onToast]
  );

  const handleChangeModel = useCallback(
    (nextModel: string) => {
      setSelectedModel(nextModel);
      if (!nextModel) {
        setSelectedEffort("");
        return;
      }
      if (selectedEffort) {
        const prefMatch = connections?.preferenceModels?.find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const nativeMatch = models.find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const supported =
          prefMatch?.efforts && prefMatch.efforts.length > 0
            ? prefMatch.efforts
            : modelEfforts(nativeMatch);
        if (supported.length > 0 && !supported.includes(selectedEffort)) {
          setSelectedEffort("");
        }
      }
    },
    [connections?.preferenceModels, models, selectedEffort]
  );

  const handleSendMessage = useCallback(
    async (payload: {
      text: string;
      attachments: ComposerAttachment[];
      input: Array<Record<string, unknown>>;
    }) => {
      if (!target) return;
      const threadId = target.id;
      const text = payload.text.trim() || t("history.attachmentBadge");
      const input =
        payload.input && payload.input.length > 0
          ? payload.input
          : [{ type: "text", text, text_elements: [] }];
      const fileAttachments = (payload.attachments || [])
        .filter((a) => Boolean(a.path))
        .map((a) => ({ path: a.path, label: a.name }));

      const body = {
        thread_id: threadId,
        text,
        model: selectedModel || null,
        effort: selectedEffort || null,
        options: {},
        context: {
          input,
          attachments: fileAttachments,
        },
      };

      const identity = JSON.stringify(body);
      if (!pendingSendRef.current || pendingSendRef.current.identity !== identity) {
        pendingSendRef.current = { identity, id: generateUuid() };
      }

      setSending(true);
      setDetailError("");
      setReceipt(null);

      try {
        const result = await apiRequest<HistorySendReceipt>("/api/history/send", {
          ...body,
          id: pendingSendRef.current.id,
        });
        if (targetIdRef.current !== threadId) return;
        setReceipt(result);
        if (result?.status !== "delivered") {
          const uncertainMsg = t("history.uncertainSend");
          setDetailError(uncertainMsg);
          onToast(uncertainMsg, "error");
          throw new Error(uncertainMsg);
        }
        pendingSendRef.current = null;
        setDetailError("");
        onToast(t("history.sentSuccess"), "done");
        manualRefreshRef.current?.();
        window.requestAnimationFrame(() => {
          transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
        });
      } catch (err) {
        const msg = errorMessage(err);
        if (targetIdRef.current === threadId) {
          setDetailError(msg);
          if (msg !== t("history.uncertainSend")) {
            onToast(msg, "error");
          }
        }
        throw err;
      } finally {
        setSending(false);
      }
    },
    [target, selectedModel, selectedEffort, t, onToast]
  );

  const handleOpenThread = useCallback((thread: HistoryThread) => {
    setTarget(thread);
  }, []);

  const handleBackToSearch = useCallback(() => {
    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
    pendingSendRef.current = null;
    setTarget(null);
    setDetail(null);
    setOlderTurns([]);
    setOlderCursor(undefined);
    setDetailError("");
    setReceipt(null);
  }, []);

  if (!open) return null;

  const activeThread = detail?.thread || target;
  const threadTitle =
    activeThread?.name || activeThread?.preview || activeThread?.id || "";
  const threadSubtitle = activeThread
    ? activeThread.cwd
      ? `${activeThread.cwd} · ${activeThread.id}`
      : activeThread.id
    : "";
  const canAcceptDirectInput =
    (detail?.thread?.canAcceptDirectInput ?? target?.canAcceptDirectInput) !== false;
  const searchEntries = results?.data || [];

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

                {results?.pending ? (
                  <span className="cy-history-status-note" role="status">
                    <span className="cy-status-dot" data-tone="active" />
                    <span>{t("history.searchingContent")}</span>
                  </span>
                ) : searching ? (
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
              {searching && searchEntries.length === 0 ? (
                <div className="cy-history-skeleton-list" aria-busy="true">
                  {[0, 1, 2, 3].map((idx) => (
                    <div key={idx} className="cy-history-skeleton-card">
                      <div className="cy-skeleton" style={{ height: 15, width: "52%" }} />
                      <div className="cy-skeleton" style={{ height: 12, width: "78%" }} />
                      <div className="cy-skeleton" style={{ height: 12, width: "38%" }} />
                    </div>
                  ))}
                </div>
              ) : searchEntries.length === 0 && !results?.pending ? (
                <div className="cy-history-empty">
                  <span className="cy-history-empty-icon">
                    <IconHistory size={22} />
                  </span>
                  <p>{t("history.empty")}</p>
                </div>
              ) : (
                <div className="cy-history-list">
                  {searchEntries.map((entry) => {
                    const thread = entry.thread;
                    const title = thread.name || thread.preview || thread.id;
                    const ts = formatHistoryTimestamp(thread.updatedAt, locale);
                    return (
                      <button
                        key={thread.id}
                        type="button"
                        className="cy-history-card"
                        onClick={() => handleOpenThread(thread)}
                      >
                        <div className="cy-history-card-top">
                          <span className="cy-history-card-title">{title}</span>
                          <div className="cy-history-card-badges">
                            {thread.running && (
                              <span className="cy-pill" data-tone="active">
                                <span className="cy-status-dot" data-tone="active" />
                                {t("status.running")}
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

                        {thread.cwd && (
                          <div
                            className="cy-history-card-path cy-mono"
                            title={thread.cwd}
                          >
                            {thread.cwd}
                          </div>
                        )}

                        {entry.snippet && (
                          <p className="cy-history-card-snippet">{entry.snippet}</p>
                        )}
                      </button>
                    );
                  })}

                  {results?.nextCursor && !results.pending && (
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
              {effectiveOlderCursor && (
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
                        msg.user ? "is-user" : "is-agent"
                      )}
                    >
                      {msg.user ? (
                        <div className="cy-history-user-bubble">{msg.text}</div>
                      ) : (
                        <div className="cy-msg-assistant">
                          <div className="cy-msg-avatar" aria-hidden="true">
                            <CodeYMarkSmall size={17} />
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

                  {detail?.requests && detail.requests.length > 0 && (
                    <div className="cy-history-requests">
                      {detail.requests.map((request) => (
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

            {/* Detail Footer: Receipt, Error & Composer / Read-only Notice */}
            <div className="cy-history-composer-dock">
              {receipt?.status === "delivered" && !detailError && (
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

              {!canAcceptDirectInput ? (
                <div className="cy-history-readonly" role="status">
                  <IconAlert size={14} />
                  <span>{t("history.readOnlyAgent")}</span>
                </div>
              ) : (
                <Composer
                  key={target.id}
                  mode="history"
                  draftKey={`codey-history:${target.id}`}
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
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
