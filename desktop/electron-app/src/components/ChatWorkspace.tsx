import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import {
  ACTIVE_AGENT_STATUSES,
  basename,
  cn,
  computeReplyActivity,
  formatTimeDivider,
  groupConversationMessages,
  messageDisplayText,
  modelEfforts,
  parseSessionOptions,
  sessionActivityKey,
  shouldShowTimeDivider,
  statusTone,
} from "../lib/format";
import { desktopBridge } from "../lib/ipc";
import type {
  ComposerAttachment,
  CoordinatorState,
  LocalProject,
  MediaPreview,
  ModelConnections,
  NewChatTarget,
  PermissionSelection,
  SessionSummary,
  SvgDocumentRef,
  TaskIntensity,
} from "../types/protocol";
import { ApprovalCard } from "./ApprovalCard";
import { Composer } from "./Composer";
import {
  CodeYMarkLarge,
  CodeYMarkSmall,
  IconAlert,
  IconArrowDown,
  IconChevronDown,
  IconChevronUp,
  IconCpu,
  IconDownload,
  IconExternalLink,
  IconFolder,
  IconFolderOpen,
  IconGlobe,
  IconLayers,
  IconPause,
  IconPlay,
  IconRefresh,
  IconSearch,
  IconSidebarRight,
  IconSummary,
  IconSvgFile,
  IconX,
} from "./Icons";
import { MessageItem, ProcessGroupItem, TimeDivider, WaitingBubble } from "./MessageItem";

export interface ChatWorkspaceProps {
  state: CoordinatorState | null;
  session: SessionSummary | null;
  selectedSessionId: string | null;
  newTarget: NewChatTarget | null;
  projects?: LocalProject[];
  onChangeNewChatTarget?: (target: NewChatTarget) => void;
  onPickNewChatProject?: () => Promise<void> | void;
  workspacePath: string;
  connections: ModelConnections | null;
  asideMode: "collapsed" | "normal" | "expanded";
  pollError: string;
  operationError: string;
  installedPlugins?: Array<{ id: string; name: string; displayName?: string }>;
  prefill?: { text: string; nonce: number } | null;
  onConsumePrefill?: () => void;
  onToast?: (msg: string, tone?: "info" | "done" | "error") => void;
  onClearError: () => void;
  onShowAside: () => void;
  onTogglePause: (session: SessionSummary) => Promise<void>;
  onOpenSummary: (session: SessionSummary) => void;
  onOpenModels: () => void;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onOpenArtifactPreview: (preview: MediaPreview) => void;
  onRetryMessage: (sessionId: string, messageId: string) => Promise<void>;
  onReplyRequest: (body: Record<string, unknown>) => Promise<void>;
  onChangeSettings: (patch: Record<string, unknown>) => Promise<void>;
  onSendMessage: (payload: {
    text: string;
    attachments: ComposerAttachment[];
    input: Array<Record<string, unknown>>;
    model: string;
    effort: string;
    taskIntensity: TaskIntensity;
    permissions: PermissionSelection;
  }) => Promise<void>;
}

const DEFAULT_PERMISSIONS: PermissionSelection = {
  approvalPolicy: "on-request",
  sandboxMode: "workspaceWrite",
  serviceTier: null,
};

function extractPermissions(rawOptions: string | undefined | null): PermissionSelection {
  const parsed = parseSessionOptions(rawOptions);
  const rawApproval = parsed.approvalPolicy;
  const approvalPolicy: PermissionSelection["approvalPolicy"] =
    rawApproval === "untrusted" || rawApproval === "on-request" || rawApproval === "never"
      ? rawApproval
      : DEFAULT_PERMISSIONS.approvalPolicy;

  let sandboxMode: PermissionSelection["sandboxMode"] = DEFAULT_PERMISSIONS.sandboxMode;
  const rawSandbox = parsed.sandboxPolicy;
  if (typeof rawSandbox === "string") {
    if (
      rawSandbox === "readOnly" ||
      rawSandbox === "workspaceWrite" ||
      rawSandbox === "dangerFullAccess"
    ) {
      sandboxMode = rawSandbox;
    }
  } else if (rawSandbox && typeof rawSandbox === "object") {
    const t = (rawSandbox as Record<string, unknown>).type;
    if (t === "readOnly" || t === "workspaceWrite" || t === "dangerFullAccess") {
      sandboxMode = t;
    }
  }

  const rawReviewer = parsed.approvalsReviewer;
  const approvalsReviewer: PermissionSelection["approvalsReviewer"] =
    rawReviewer === "user" ||
    rawReviewer === "auto_review" ||
    rawReviewer === "guardian_subagent"
      ? rawReviewer
      : undefined;

  const serviceTier: PermissionSelection["serviceTier"] =
    typeof parsed.serviceTier === "string" && parsed.serviceTier
      ? parsed.serviceTier
      : null;

  const disabledPluginIds: PermissionSelection["disabledPluginIds"] = Array.isArray(
    parsed.disabledPluginIds
  )
    ? parsed.disabledPluginIds.filter((x): x is string => typeof x === "string")
    : undefined;

  return {
    approvalPolicy,
    sandboxMode,
    ...(approvalsReviewer ? { approvalsReviewer } : {}),
    serviceTier,
    ...(disabledPluginIds !== undefined ? { disabledPluginIds } : {}),
  };
}

function sanitizeExportFilename(title: string): string {
  const cleaned = title
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 64);
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("");
  return `${cleaned || "codey-conversation"}-${stamp}.md`;
}

interface LightboxImage {
  src: string;
  name: string;
  path?: string;
}

export function ChatWorkspace({
  state,
  session,
  selectedSessionId,
  newTarget,
  projects,
  onChangeNewChatTarget,
  onPickNewChatProject,
  workspacePath,
  connections,
  asideMode,
  pollError,
  operationError,
  installedPlugins,
  prefill,
  onConsumePrefill,
  onToast,
  onClearError,
  onShowAside,
  onTogglePause,
  onOpenSummary,
  onOpenModels,
  onOpenSvg,
  onOpenArtifactPreview: _onOpenArtifactPreview,
  onRetryMessage,
  onReplyRequest,
  onChangeSettings,
  onSendMessage,
}: ChatWorkspaceProps) {
  const { locale, t } = useI18n();
  const [selectedModel, setSelectedModel] = useState<string>(() => session?.model || "");
  const [selectedEffort, setSelectedEffort] = useState<string>(() => session?.effort || "");
  const [taskIntensity, setTaskIntensity] = useState<TaskIntensity>(
    () => session?.task_intensity || "standard"
  );
  const [permissions, setPermissions] = useState<PermissionSelection>(() =>
    extractPermissions(session?.options)
  );
  const [sending, setSending] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [retryingIds, setRetryingIds] = useState<Record<string, boolean>>({});
  const [localError, setLocalError] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null);
  const [lightboxZoomed, setLightboxZoomed] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchIndex, setSearchIndex] = useState(0);
  const [forwardedPrefill, setForwardedPrefill] = useState<{
    text: string;
    nonce: number;
  } | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const prefillSeqRef = useRef(0);
  const lastExternalNonceRef = useRef<number | null>(null);
  const forwardedSourceRef = useRef<"external" | "quote" | null>(null);

  const isDraftingNew = Boolean(newTarget) || !selectedSessionId;

  // Forward external prefill with a unified monotonically increasing nonce
  useEffect(() => {
    if (!prefill) {
      lastExternalNonceRef.current = null;
      return;
    }
    if (lastExternalNonceRef.current === prefill.nonce) return;
    lastExternalNonceRef.current = prefill.nonce;
    prefillSeqRef.current += 1;
    forwardedSourceRef.current = "external";
    setForwardedPrefill({
      text: prefill.text,
      nonce: prefillSeqRef.current,
    });
  }, [prefill]);

  const handleQuoteMessage = useCallback((rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const clipped =
      trimmed.length > 800 ? `${trimmed.slice(0, 800).trimEnd()}…` : trimmed;
    const quoted = clipped
      .split(/\r?\n/)
      .map((line) => (line.trim() ? `> ${line}` : ">"))
      .join("\n");
    prefillSeqRef.current += 1;
    forwardedSourceRef.current = "quote";
    setForwardedPrefill({
      text: `${quoted}\n\n`,
      nonce: prefillSeqRef.current,
    });
  }, []);

  const handleConsumePrefill = useCallback(() => {
    const source = forwardedSourceRef.current;
    forwardedSourceRef.current = null;
    setForwardedPrefill(null);
    if (source === "external") {
      onConsumePrefill?.();
    }
  }, [onConsumePrefill]);

  // Sync local composer settings from session without firing onChangeSettings
  useEffect(() => {
    if (!session || isDraftingNew) return;
    setSelectedModel(session.model || "");
    setSelectedEffort(session.effort || "");
    setTaskIntensity(session.task_intensity || "standard");
    setPermissions(extractPermissions(session.options));
  }, [
    isDraftingNew,
    session?.id,
    session?.model,
    session?.effort,
    session?.task_intensity,
    session?.options,
  ]);

  // Live 1-second timer while awaiting reply or actively running
  const shouldTickTimer = Boolean(
    !isDraftingNew &&
      session &&
      !session.paused &&
      !session.error &&
      (state?.awaitingReplySince ||
        ACTIVE_AGENT_STATUSES.has(session.status) ||
        state?.activity?.retrying ||
        state?.activity?.stalled)
  );

  useEffect(() => {
    if (!shouldTickTimer) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [shouldTickTimer]);

  // Close image lightbox on Escape
  useEffect(() => {
    if (!lightbox) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setLightbox(null);
        setLightboxZoomed(false);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [lightbox]);

  const replyActivity = useMemo(
    () => (isDraftingNew ? null : computeReplyActivity(state, session, nowMs, t)),
    [isDraftingNew, nowMs, session, state, t]
  );

  const conversationBlocks = useMemo(
    () => (isDraftingNew ? [] : groupConversationMessages(state?.messages || [])),
    [isDraftingNew, state?.messages]
  );

  const failedInboxItems = useMemo(
    () =>
      isDraftingNew
        ? []
        : (state?.inbox || []).filter(
            (item) => item.status === "error" && item.kind === "user"
          ),
    [isDraftingNew, state?.inbox]
  );

  const pendingRequests = useMemo(
    () => (isDraftingNew ? [] : state?.requests || []),
    [isDraftingNew, state?.requests]
  );

  const hasVisibleStreamingFinal = useMemo(
    () =>
      !isDraftingNew &&
      conversationBlocks.some(
        (block) =>
          block.kind === "message" &&
          block.message.role === "assistant" &&
          block.message.status === "streaming"
      ),
    [conversationBlocks, isDraftingNew]
  );

  const showWaitingBubble = Boolean(
    replyActivity &&
      (!hasVisibleStreamingFinal || state?.activity?.retrying || state?.activity?.stalled)
  );

  const isEmptyView =
    isDraftingNew ||
    (conversationBlocks.length === 0 &&
      pendingRequests.length === 0 &&
      failedInboxItems.length === 0 &&
      !showWaitingBubble);

  // In-chat search (Ctrl+F)
  const focusSearchInput = useCallback(() => {
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const openSearchBar = useCallback(() => {
    setSearchOpen(true);
    focusSearchInput();
  }, [focusSearchInput]);

  const closeSearchBar = useCallback(() => {
    setSearchOpen(false);
  }, []);

  const toggleSearchBar = useCallback(() => {
    setSearchOpen((prev) => {
      const next = !prev;
      if (next) {
        focusSearchInput();
      }
      return next;
    });
  }, [focusSearchInput]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (lightbox) return;
      const scrollEl = scrollRef.current;
      if (!scrollEl || scrollEl.offsetParent === null) return;

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        event.stopPropagation();
        openSearchBar();
        return;
      }

      if (event.key === "Escape" && searchOpen) {
        event.preventDefault();
        setSearchOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [lightbox, openSearchBar, searchOpen]);

  const trimmedSearch = searchQuery.trim().toLowerCase();

  const matchedBlockIds = useMemo(() => {
    if (!searchOpen || !trimmedSearch) return [];
    const hits: string[] = [];
    for (const block of conversationBlocks) {
      if (block.kind === "message") {
        const text = messageDisplayText(block.message.text || "");
        if (text.toLowerCase().includes(trimmedSearch)) {
          hits.push(block.message.id);
        }
      } else {
        const combined = [
          block.summary || "",
          ...block.messages.map((m) => messageDisplayText(m.text || "")),
        ]
          .join("\n")
          .toLowerCase();
        if (combined.includes(trimmedSearch)) {
          hits.push(block.id);
        }
      }
    }
    return hits;
  }, [conversationBlocks, searchOpen, trimmedSearch]);

  const matchedBlockIdSet = useMemo(
    () => new Set(matchedBlockIds),
    [matchedBlockIds]
  );

  useEffect(() => {
    setSearchIndex(0);
  }, [trimmedSearch]);

  const safeSearchIndex =
    matchedBlockIds.length === 0
      ? 0
      : ((searchIndex % matchedBlockIds.length) + matchedBlockIds.length) %
        matchedBlockIds.length;

  const activeMatchBlockId =
    searchOpen && matchedBlockIds.length > 0
      ? matchedBlockIds[safeSearchIndex]
      : null;

  const scrollToBlock = useCallback((blockId: string) => {
    const container = scrollRef.current;
    if (!container) return;
    const nodes = container.querySelectorAll<HTMLElement>("[data-block-id]");
    for (const node of nodes) {
      if (node.getAttribute("data-block-id") === blockId) {
        stickToBottomRef.current = false;
        node.scrollIntoView({ behavior: "smooth", block: "center" });
        break;
      }
    }
  }, []);

  useEffect(() => {
    if (!activeMatchBlockId) return;
    scrollToBlock(activeMatchBlockId);
  }, [activeMatchBlockId, safeSearchIndex, scrollToBlock]);

  const handleSearchPrev = useCallback(() => {
    if (matchedBlockIds.length === 0) return;
    const nextIdx =
      (safeSearchIndex - 1 + matchedBlockIds.length) % matchedBlockIds.length;
    setSearchIndex(nextIdx);
    const targetId = matchedBlockIds[nextIdx];
    if (targetId) scrollToBlock(targetId);
  }, [matchedBlockIds, safeSearchIndex, scrollToBlock]);

  const handleSearchNext = useCallback(() => {
    if (matchedBlockIds.length === 0) return;
    const nextIdx = (safeSearchIndex + 1) % matchedBlockIds.length;
    setSearchIndex(nextIdx);
    const targetId = matchedBlockIds[nextIdx];
    if (targetId) scrollToBlock(targetId);
  }, [matchedBlockIds, safeSearchIndex, scrollToBlock]);

  // Scroll management
  const scrollToBottom = useCallback((smooth = true) => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    setHasNewBelow(false);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < 96;
    stickToBottomRef.current = nearBottom;
    if (nearBottom) {
      setHasNewBelow(false);
    }
    setShowScrollBtn(!nearBottom && el.scrollHeight > el.clientHeight + 120);
  }, []);

  // Snap to bottom & reset search/unread state when switching sessions
  useEffect(() => {
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    setHasNewBelow(false);
    setSearchOpen(false);
    setSearchQuery("");
    setSearchIndex(0);
    const frame = window.requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedSessionId, isDraftingNew]);

  // Stick to bottom as messages stream or arrive, and flag new replies when scrolled up
  const lastMsg = state?.messages?.[state.messages.length - 1];
  const replySignature = `${state?.messages?.length || 0}:${lastMsg?.id || ""}:${lastMsg?.text?.length || 0}`;
  const streamSignature = `${conversationBlocks.length}:${lastMsg?.id || ""}:${lastMsg?.text?.length || 0}:${pendingRequests.length}:${showWaitingBubble ? 1 : 0}`;

  const lastSessionForNewRef = useRef<string | null>(selectedSessionId);
  const prevReplySigRef = useRef<string>(replySignature);

  useEffect(() => {
    if (lastSessionForNewRef.current !== selectedSessionId || isDraftingNew) {
      lastSessionForNewRef.current = selectedSessionId;
      prevReplySigRef.current = replySignature;
      setHasNewBelow(false);
      return;
    }
    if (prevReplySigRef.current !== replySignature) {
      const prevSig = prevReplySigRef.current;
      prevReplySigRef.current = replySignature;
      if (prevSig !== "0::0" && !stickToBottomRef.current) {
        setHasNewBelow(true);
        setShowScrollBtn(true);
      }
    }
  }, [isDraftingNew, replySignature, selectedSessionId]);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [streamSignature]);

  // Explicit user setting handlers
  const handleChangeModel = useCallback(
    (nextModel: string) => {
      setSelectedModel(nextModel);

      // Reset effort if unsupported by newly selected model
      let nextEffort = selectedEffort;
      if (nextEffort) {
        const prefMatch = connections?.preferenceModels?.find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const nativeMatch = (state?.models || []).find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const supported =
          prefMatch?.efforts && prefMatch.efforts.length > 0
            ? prefMatch.efforts
            : modelEfforts(nativeMatch);
        if (supported.length > 0 && !supported.includes(nextEffort)) {
          nextEffort = "";
          setSelectedEffort("");
        }
      }

      if (session && !isDraftingNew) {
        void onChangeSettings({ model: nextModel, effort: nextEffort }).catch((err) => {
          setLocalError(err instanceof Error ? err.message : String(err));
        });
      }
    },
    [
      connections?.preferenceModels,
      isDraftingNew,
      onChangeSettings,
      selectedEffort,
      session,
      state?.models,
    ]
  );

  const handleChangeEffort = useCallback(
    (nextEffort: string) => {
      setSelectedEffort(nextEffort);
      if (session && !isDraftingNew) {
        void onChangeSettings({ effort: nextEffort }).catch((err) => {
          setLocalError(err instanceof Error ? err.message : String(err));
        });
      }
    },
    [isDraftingNew, onChangeSettings, session]
  );

  const handleChangeIntensity = useCallback(
    (nextIntensity: TaskIntensity) => {
      setTaskIntensity(nextIntensity);
      if (session && !isDraftingNew) {
        void onChangeSettings({ task_intensity: nextIntensity }).catch((err) => {
          setLocalError(err instanceof Error ? err.message : String(err));
        });
      }
    },
    [isDraftingNew, onChangeSettings, session]
  );

  const handleChangePermissions = useCallback(
    (nextPermissions: PermissionSelection) => {
      setPermissions(nextPermissions);
      if (session && !isDraftingNew) {
        const patch: Record<string, unknown> = {
          approvalPolicy: nextPermissions.approvalPolicy,
          sandboxPolicy: { type: nextPermissions.sandboxMode },
          serviceTier: nextPermissions.serviceTier ?? null,
          disabledPluginIds: nextPermissions.disabledPluginIds ?? [],
        };
        if (nextPermissions.approvalsReviewer) {
          patch.approvalsReviewer = nextPermissions.approvalsReviewer;
        }
        void onChangeSettings(patch).catch((err) => {
          setLocalError(err instanceof Error ? err.message : String(err));
        });
      }
    },
    [isDraftingNew, onChangeSettings, session]
  );

  const handlePauseClick = useCallback(async () => {
    if (!session || pauseBusy) return;
    setPauseBusy(true);
    setLocalError("");
    try {
      await onTogglePause(session);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setPauseBusy(false);
    }
  }, [onTogglePause, pauseBusy, session]);

  const handleRetryClick = useCallback(
    async (messageId: string) => {
      if (!session || retryingIds[messageId]) return;
      setRetryingIds((prev) => ({ ...prev, [messageId]: true }));
      setLocalError("");
      try {
        await onRetryMessage(session.id, messageId);
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : String(err));
      } finally {
        setRetryingIds((prev) => ({ ...prev, [messageId]: false }));
      }
    },
    [onRetryMessage, retryingIds, session]
  );

  const handleSubmit = useCallback(
    async (payload: {
      text: string;
      attachments: ComposerAttachment[];
      input: Array<Record<string, unknown>>;
    }) => {
      if (isDraftingNew && !newTarget && !workspacePath) {
        const msg = t("chat.noWorkspaceError");
        setLocalError(msg);
        throw new Error(msg);
      }
      setSending(true);
      setLocalError("");
      stickToBottomRef.current = true;
      setHasNewBelow(false);
      try {
        await onSendMessage({
          ...payload,
          model: selectedModel,
          effort: selectedEffort,
          taskIntensity,
          permissions,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setLocalError(msg);
        throw err;
      } finally {
        setSending(false);
      }
    },
    [
      isDraftingNew,
      newTarget,
      onSendMessage,
      permissions,
      selectedEffort,
      selectedModel,
      t,
      taskIntensity,
      workspacePath,
    ]
  );

  const handleOpenLightbox = useCallback((img: LightboxImage) => {
    setLightboxZoomed(false);
    setLightbox(img);
  }, []);

  const headerTitle = useMemo(() => {
    if (isDraftingNew) {
      if (newTarget?.kind === "project") return newTarget.label;
      return t("chat.defaultTitle");
    }
    return session?.title || t("chat.defaultTitle");
  }, [isDraftingNew, newTarget, session?.title, t]);

  const headerTone = useMemo(() => {
    if (isDraftingNew || !session) return "idle";
    if (session.paused) return session.running ? "active" : "warn";
    if (session.error) return "error";
    if (pendingRequests.length > 0 || session.status === "waiting_user") return "warn";
    if (replyActivity || session.running) return "active";
    return statusTone(session.status);
  }, [isDraftingNew, pendingRequests.length, replyActivity, session]);

  const headerStatusText = useMemo(() => {
    if (isDraftingNew || !session) return null;
    if (replyActivity) return replyActivity;
    return t(sessionActivityKey(session));
  }, [isDraftingNew, replyActivity, session, t]);

  const draftKey = useMemo(() => {
    if (!isDraftingNew && selectedSessionId) return selectedSessionId;
    if (newTarget?.kind === "project") return `new:project:${newTarget.cwd}`;
    return "new:loose";
  }, [isDraftingNew, newTarget, selectedSessionId]);

  const effectiveWorkspacePath = useMemo(() => {
    if (!isDraftingNew && session?.cwd) return session.cwd;
    if (newTarget?.kind === "project" && newTarget.cwd) return newTarget.cwd;
    return workspacePath || "";
  }, [isDraftingNew, newTarget, session?.cwd, workspacePath]);

  const effectiveWorkspaceLabel = useMemo(() => {
    if (newTarget?.kind === "project") return newTarget.label;
    if (!isDraftingNew && session?.cwd) return basename(session.cwd);
    if (workspacePath) return basename(workspacePath);
    return "";
  }, [isDraftingNew, newTarget, session?.cwd, workspacePath]);

  const handleExportMarkdown = useCallback(async () => {
    if (exporting || conversationBlocks.length === 0) return;
    setExporting(true);
    setLocalError("");
    try {
      const lines: string[] = [];
      lines.push(`# ${headerTitle}`);
      lines.push("");

      const metaParts: string[] = [];
      if (effectiveWorkspacePath) {
        metaParts.push(`\`${effectiveWorkspacePath}\``);
      }
      metaParts.push(new Date().toLocaleString(locale));
      lines.push(`> ${metaParts.join(" · ")}`);
      lines.push("");
      lines.push("---");

      for (const block of conversationBlocks) {
        if (block.kind !== "message") continue;
        const msg = block.message;
        const body = messageDisplayText(msg.text || "");
        const attachments = msg.attachments || [];
        if (!body && attachments.length === 0) continue;

        const speaker = msg.role === "user" ? t("chat.you") : t("app.name");
        const stamp = msg.created ? formatTimeDivider(msg.created, locale) : "";
        lines.push("");
        lines.push(stamp ? `## ${speaker} · ${stamp}` : `## ${speaker}`);
        lines.push("");
        if (body) {
          lines.push(body);
        }
        if (attachments.length > 0) {
          if (body) lines.push("");
          for (const att of attachments) {
            lines.push(`- [${att.kind}] ${att.name}`);
          }
        }
      }

      lines.push("");
      const markdown = lines.join("\n");
      const filename = sanitizeExportFilename(headerTitle);
      const result = await desktopBridge.saveMarkdownFile(filename, markdown);
      if (!result.canceled && result.path) {
        onToast?.(t("chat.exportedSuccess", { path: result.path }), "done");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLocalError(msg);
      onToast?.(msg, "error");
    } finally {
      setExporting(false);
    }
  }, [
    conversationBlocks,
    effectiveWorkspacePath,
    exporting,
    headerTitle,
    locale,
    onToast,
    t,
  ]);

  const activeError = operationError || localError || pollError;

  return (
    <main className="cy-chat-workspace">
      <header className="cy-chat-header">
        <div className="cy-chat-header-left">
          <span className="cy-chat-header-icon" aria-hidden="true">
            {!isDraftingNew && session?.scope === "global" ? (
              <IconGlobe size={16} />
            ) : newTarget?.kind === "project" || (!isDraftingNew && session?.cwd) ? (
              <IconFolder size={16} />
            ) : (
              <CodeYMarkSmall size={16} />
            )}
          </span>
          <h1 className="cy-chat-title" title={headerTitle}>
            {headerTitle}
          </h1>
          {headerStatusText ? (
            <span className="cy-pill cy-chat-status-pill" data-tone={headerTone}>
              <span className="cy-status-dot" data-tone={headerTone} />
              <span>{headerStatusText}</span>
            </span>
          ) : null}
        </div>

        <div className="cy-chat-header-actions">
          {!isDraftingNew && session ? (
            <>
              {conversationBlocks.length > 0 ? (
                <>
                  <button
                    type="button"
                    className={cn("cy-icon-btn", searchOpen && "is-active")}
                    onClick={toggleSearchBar}
                    title={t("chat.searchInChat")}
                    aria-label={t("chat.searchInChat")}
                  >
                    <IconSearch size={14} />
                  </button>
                  <button
                    type="button"
                    className="cy-icon-btn"
                    disabled={exporting}
                    onClick={() => void handleExportMarkdown()}
                    title={t("chat.exportMarkdown")}
                    aria-label={t("chat.exportMarkdown")}
                  >
                    <IconDownload size={14} />
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm"
                onClick={() => onOpenSummary(session)}
                title={t("sidebar.summaryTitle")}
              >
                <IconSummary size={14} />
                <span>{t("chat.openSummary")}</span>
              </button>
              <button
                type="button"
                className={cn(
                  "cy-btn cy-btn-sm",
                  session.paused ? "cy-btn-primary" : "cy-btn-ghost"
                )}
                disabled={pauseBusy}
                onClick={() => void handlePauseClick()}
                title={
                  session.paused
                    ? t("chat.resumeCoordinator")
                    : t("chat.pauseCoordinator")
                }
              >
                {session.paused ? <IconPlay size={13} /> : <IconPause size={13} />}
                <span>
                  {session.paused
                    ? t("chat.resumeCoordinator")
                    : t("chat.pauseCoordinator")}
                </span>
              </button>
            </>
          ) : null}

          {asideMode === "collapsed" ? (
            <button
              type="button"
              className="cy-btn cy-btn-ghost cy-btn-sm"
              onClick={onShowAside}
              title={t("chat.showWorkspace")}
            >
              <IconSidebarRight size={14} />
              <span>{t("chat.showWorkspace")}</span>
            </button>
          ) : null}
        </div>
      </header>

      {activeError || (!isDraftingNew && session?.error) ? (
        <div className="cy-chat-banners">
          {activeError ? (
            <div className="cy-alert" role="alert">
              <div className="cy-alert-content">
                <IconAlert size={15} />
                <span>{activeError}</span>
              </div>
              <button
                type="button"
                className="cy-icon-btn"
                onClick={() => {
                  setLocalError("");
                  onClearError();
                }}
                aria-label={t("app.close")}
                title={t("app.close")}
              >
                <IconX size={14} />
              </button>
            </div>
          ) : null}
          {!isDraftingNew && session?.error && session.error !== activeError ? (
            <div className="cy-alert cy-alert-warn" role="status">
              <div className="cy-alert-content">
                <IconAlert size={15} />
                <span>{session.error}</span>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="cy-chat-scroll-wrap">
        {searchOpen ? (
          <div
            className="cy-chat-search-bar"
            role="search"
            aria-label={t("chat.searchInChat")}
          >
            <IconSearch size={14} className="cy-chat-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              className="cy-chat-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  closeSearchBar();
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (e.shiftKey) {
                    handleSearchPrev();
                  } else {
                    handleSearchNext();
                  }
                }
              }}
              placeholder={t("chat.searchPlaceholder")}
              aria-label={t("chat.searchInChat")}
            />
            {trimmedSearch ? (
              <span
                className={cn(
                  "cy-chat-search-count cy-tabular",
                  matchedBlockIds.length === 0 && "is-empty"
                )}
              >
                {matchedBlockIds.length > 0
                  ? t("chat.searchCount", {
                      current: safeSearchIndex + 1,
                      total: matchedBlockIds.length,
                    })
                  : t("chat.searchNoMatches")}
              </span>
            ) : null}
            <span className="cy-chat-search-sep" aria-hidden="true" />
            <button
              type="button"
              className="cy-chat-search-btn"
              disabled={matchedBlockIds.length === 0}
              onClick={handleSearchPrev}
              title={t("chat.searchPrev")}
              aria-label={t("chat.searchPrev")}
            >
              <IconChevronUp size={14} />
            </button>
            <button
              type="button"
              className="cy-chat-search-btn"
              disabled={matchedBlockIds.length === 0}
              onClick={handleSearchNext}
              title={t("chat.searchNext")}
              aria-label={t("chat.searchNext")}
            >
              <IconChevronDown size={14} />
            </button>
            <button
              type="button"
              className="cy-chat-search-btn"
              onClick={closeSearchBar}
              title={t("app.close")}
              aria-label={t("app.close")}
            >
              <IconX size={13} />
            </button>
          </div>
        ) : null}

        <div
          ref={scrollRef}
          className="cy-chat-scroll"
          onScroll={handleScroll}
        >
          {isEmptyView ? (
            <section className="cy-empty-state" aria-label={t("chat.emptyTitle")}>
              <div className="cy-empty-emblem">
                <div className="cy-empty-halo" aria-hidden="true" />
                <CodeYMarkLarge size={74} className="cy-empty-mark" />
              </div>
              <h2 className="cy-empty-title">{t("chat.emptyTitle")}</h2>
              <p className="cy-empty-subtitle">{t("chat.emptySubtitle")}</p>
              <div className="cy-empty-tips">
                <div className="cy-empty-tip-card">
                  <span className="cy-empty-tip-icon" aria-hidden="true">
                    <IconCpu size={16} />
                  </span>
                  <h3 className="cy-empty-tip-title">{t("chat.emptyTip1Title")}</h3>
                  <p className="cy-empty-tip-desc">{t("chat.emptyTip1Desc")}</p>
                </div>
                <div className="cy-empty-tip-card">
                  <span className="cy-empty-tip-icon" aria-hidden="true">
                    <IconLayers size={16} />
                  </span>
                  <h3 className="cy-empty-tip-title">{t("chat.emptyTip2Title")}</h3>
                  <p className="cy-empty-tip-desc">{t("chat.emptyTip2Desc")}</p>
                </div>
                <div className="cy-empty-tip-card">
                  <span className="cy-empty-tip-icon is-mint" aria-hidden="true">
                    <IconSvgFile size={16} />
                  </span>
                  <h3 className="cy-empty-tip-title">{t("chat.emptyTip3Title")}</h3>
                  <p className="cy-empty-tip-desc">{t("chat.emptyTip3Desc")}</p>
                </div>
              </div>
            </section>
          ) : (
            <div className="cy-chat-stream">
              {(() => {
                let lastDividerTimestamp: number | null = null;
                return conversationBlocks.map((block) => {
                  const blockTimestamp =
                    block.kind === "process"
                      ? block.messages[0]?.created ?? null
                      : block.message.created ?? null;
                  const showDivider = shouldShowTimeDivider(lastDividerTimestamp, blockTimestamp);
                  if (showDivider && typeof blockTimestamp === "number" && blockTimestamp > 0) {
                    lastDividerTimestamp = blockTimestamp;
                  }
                  const key = block.kind === "process" ? block.id : block.message.id;
                  const isSearchMatch = matchedBlockIdSet.has(key);
                  const isSearchActive = activeMatchBlockId === key;
                  return (
                    <React.Fragment key={key}>
                      {showDivider && typeof blockTimestamp === "number" ? (
                        <TimeDivider timestamp={blockTimestamp} />
                      ) : null}
                      {block.kind === "process" ? (
                        <ProcessGroupItem
                          blockId={block.id}
                          summary={block.summary}
                          messages={block.messages}
                          sessionId={session?.id || selectedSessionId || ""}
                          isStreaming={block.messages.some((m) => m.status === "streaming")}
                          workspacePath={effectiveWorkspacePath}
                          searchHighlight={isSearchMatch}
                          searchActive={isSearchActive}
                          onOpenSvg={onOpenSvg}
                          onOpenImageLightbox={handleOpenLightbox}
                          onError={setLocalError}
                        />
                      ) : (
                        <MessageItem
                          message={block.message}
                          sessionId={session?.id || selectedSessionId || ""}
                          isStreaming={block.message.status === "streaming"}
                          workspacePath={effectiveWorkspacePath}
                          onQuote={handleQuoteMessage}
                          searchHighlight={isSearchMatch}
                          searchActive={isSearchActive}
                          onOpenSvg={onOpenSvg}
                          onOpenImageLightbox={handleOpenLightbox}
                          onError={setLocalError}
                        />
                      )}
                    </React.Fragment>
                  );
                });
              })()}

              {failedInboxItems.map((item) => (
                <div key={item.id} className="cy-failed-banner" role="alert">
                  <div className="cy-failed-banner-copy">
                    <IconAlert size={15} />
                    <span>
                      {t("chat.failedSendBanner", {
                        error: item.error || t("status.failed"),
                      })}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm cy-btn-danger"
                    disabled={Boolean(retryingIds[item.id])}
                    onClick={() => void handleRetryClick(item.id)}
                  >
                    <IconRefresh
                      size={13}
                      className={cn(retryingIds[item.id] && "cy-spin")}
                    />
                    <span>{t("chat.retrySend")}</span>
                  </button>
                </div>
              ))}

              {pendingRequests.map((req) => (
                <ApprovalCard
                  key={req.id}
                  request={req}
                  onReply={onReplyRequest}
                />
              ))}

              {showWaitingBubble && replyActivity ? (
                <WaitingBubble label={replyActivity} />
              ) : null}
            </div>
          )}
        </div>

        {showScrollBtn || hasNewBelow ? (
          <button
            type="button"
            className={cn("cy-scroll-bottom-btn", hasNewBelow && "has-new")}
            onClick={() => scrollToBottom(true)}
            aria-label={
              hasNewBelow ? t("chat.newMessagesBelow") : t("chat.scrollToBottom")
            }
          >
            {hasNewBelow ? (
              <span className="cy-scroll-new-dot" aria-hidden="true" />
            ) : null}
            <IconArrowDown size={14} />
            <span>
              {hasNewBelow ? t("chat.newMessagesBelow") : t("chat.scrollToBottom")}
            </span>
          </button>
        ) : null}
      </div>

      <div className="cy-composer-dock">
        <div className="cy-composer-dock-inner">
          <Composer
            mode="coordinator"
            draftKey={draftKey}
            sending={sending}
            connections={connections}
            models={state?.models || []}
            selectedModel={selectedModel}
            selectedEffort={selectedEffort}
            taskIntensity={taskIntensity}
            permissions={permissions}
            newChatTarget={newTarget}
            showNewChatBanner={Boolean(newTarget)}
            projects={projects}
            onChangeNewChatTarget={onChangeNewChatTarget}
            onPickNewChatProject={onPickNewChatProject}
            workspaceLabel={effectiveWorkspaceLabel}
            workspaceRoot={effectiveWorkspacePath}
            installedPlugins={installedPlugins}
            prefill={forwardedPrefill}
            onConsumePrefill={handleConsumePrefill}
            onChangeModel={handleChangeModel}
            onChangeEffort={handleChangeEffort}
            onChangeIntensity={handleChangeIntensity}
            onChangePermissions={handleChangePermissions}
            onOpenModels={onOpenModels}
            onSubmit={handleSubmit}
          />
        </div>
      </div>

      {lightbox ? (
        <div
          className="cy-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={lightbox.name}
          onClick={() => {
            setLightbox(null);
            setLightboxZoomed(false);
          }}
        >
          <div
            className="cy-lightbox-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cy-lightbox-toolbar">
              <span className="cy-lightbox-name" title={lightbox.path || lightbox.name}>
                {lightbox.name}
              </span>
              <div className="cy-lightbox-actions">
                {lightbox.path ? (
                  <>
                    <button
                      type="button"
                      className="cy-btn cy-btn-ghost cy-btn-sm"
                      onClick={() =>
                        void desktopBridge
                          .openPathSafe(lightbox.path!, false)
                          .catch((err) =>
                            setLocalError(err instanceof Error ? err.message : String(err))
                          )
                      }
                    >
                      <IconExternalLink size={13} />
                      <span>{t("chat.attachmentOpenFile")}</span>
                    </button>
                    <button
                      type="button"
                      className="cy-btn cy-btn-ghost cy-btn-sm"
                      onClick={() =>
                        void desktopBridge
                          .openPathSafe(lightbox.path!, true)
                          .catch((err) =>
                            setLocalError(err instanceof Error ? err.message : String(err))
                          )
                      }
                    >
                      <IconFolderOpen size={13} />
                      <span>{t("chat.attachmentRevealFile")}</span>
                    </button>
                  </>
                ) : null}
                <button
                  type="button"
                  className="cy-icon-btn"
                  onClick={() => {
                    setLightbox(null);
                    setLightboxZoomed(false);
                  }}
                  aria-label={t("chat.lightboxClose")}
                  title={t("chat.lightboxClose")}
                >
                  <IconX size={16} />
                </button>
              </div>
            </div>
            <div
              className={cn("cy-lightbox-stage", lightboxZoomed && "is-zoomed")}
              onClick={() => setLightboxZoomed((prev) => !prev)}
            >
              <img
                src={lightbox.src}
                alt={lightbox.name}
                className="cy-lightbox-img"
              />
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}
