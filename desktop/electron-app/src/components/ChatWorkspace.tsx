import { useChatSearch } from "./useChatSearch";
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
import {
  DEFAULT_MODEL_INTENSITY,
  DEFAULT_TASK_PRECISION,
  pairToLegacyIntensity,
  resolveChatIntensityPair,
} from "../lib/intensity";
import { loadChatExport } from "../lib/v1Client";
import { readWorkProposal, type WorkProposal } from "../lib/responsibilities";
import { normalizePresentedPathKey, readPresentedChatFiles } from "../lib/chatFiles";
import {
  applyDroppedFilesToDraft,
  isExternalFileDrag,
  resolveDroppedFiles,
} from "../lib/droppedFiles";
import {
  buildV1ConversationMessages,
  canSteerV1Run,
  isV1RunActive,
  v1PermissionsToLegacy,
  V1_TERMINAL_RUN_STATES,
} from "../lib/v1Adapters";
import type {
  ChatMessageJump,
  ComposerAttachment,
  CoordinatorState,
  LocalProject,
  MediaPreview,
  ModelConnections,
  ModelIntensity,
  NewChatTarget,
  PendingRequest,
  PermissionSelection,
  SessionSummary,
  SvgDocumentRef,
  TaskIntensity,
  TaskPrecision,
  V1ChatSettings,
  V1ExtensionsCatalog,
  V1GlobalIntensitySettings,
  V1ModelCapabilities,
  V1GlobalPermissionPatch,
  V1GlobalPermissions,
  V1Role,
  V1Run,
  V1UncertainCall,
} from "../types/protocol";
import { ApprovalCard } from "./ApprovalCard";
import { Composer } from "./Composer";
import {
  SubwakeMarkLarge,
  SubwakeMarkSmall,
  IconAlert,
  IconArrowDown,
  IconArrowLeft,
  IconBot,
  IconCalendar,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconClock,
  IconCpu,
  IconDownload,
  IconExternalLink,
  IconFolder,
  IconFolderOpen,
  IconGlobe,
  IconLayers,
  IconRefresh,
  IconSearch,
  IconSidebarRight,
  IconSummary,
  IconSvgFile,
  IconWrench,
  IconX,
} from "./Icons";
import { MessageItem, ProcessGroupItem, TimeDivider, WaitingBubble } from "./MessageItem";

export interface ChatHierarchyNav {
  role: "coordinator" | "manager" | "worker";
  parentChatId?: string | null;
  parentLabel?: string | null;
  projectLabel?: string | null;
  onNavigateParent?: () => void;
}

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
  onOpenSummary: (session: SessionSummary) => void;
  onOpenModels: () => void;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onOpenArtifactPreview: (preview: MediaPreview) => void;
  onRetryMessage: (sessionId: string, messageId: string) => Promise<void>;
  hasOlderMessages?: boolean;
  loadingOlderMessages?: boolean;
  onLoadOlderMessages?: () => Promise<void> | void;
  onReplyRequest: (body: Record<string, unknown>) => Promise<void>;
  onChangeSettings: (patch: Record<string, unknown>) => Promise<void>;
  activeRun?: V1Run | null;
  messageJump?: ChatMessageJump | null;
  recoveryCalls?: V1UncertainCall[];
  v1ChatSettings?: V1ChatSettings | null;
  globalPermissions?: V1GlobalPermissions | null;
  onChangeGlobalPermissions?: (patch: V1GlobalPermissionPatch) => void;
  globalIntensitySettings?: V1GlobalIntensitySettings | null;
  onOpenIntensitySettings?: () => void;
  v1Roles?: V1Role[];
  v1Extensions?: V1ExtensionsCatalog | null;
  v1CapabilitiesByModel?: Record<string, V1ModelCapabilities>;
  onCancelRun?: (runId: string) => Promise<void>;
  onResolveRecovery?: (
    runId: string,
    callId: string,
    action: "skip" | "retry"
  ) => Promise<void>;
  onChangeV1Settings?: (settings: V1ChatSettings) => Promise<void>;
  chatMode?: "workspace" | "quick";
  coordinatorName?: string | null;
  showTaskIntensity?: boolean;
  hierarchyNav?: ChatHierarchyNav | null;
  onOpenChat?: (chatId: string, scrollToSeq?: number) => void;
  onOpenImportChats?: () => void;
  headerActions?: React.ReactNode;
  workConversation?: {
    actions: React.ReactNode;
    onPlanInChat?: () => void;
    renderProposal: (proposal: WorkProposal) => React.ReactNode;
  };
  onSendMessage: (payload: {
    text: string;
    attachments: ComposerAttachment[];
    input: Array<Record<string, unknown>>;
    model: string;
    effort: string;
    taskIntensity: TaskIntensity;
    modelIntensity: ModelIntensity;
    taskPrecision: TaskPrecision;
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
  return `${cleaned || "subwake-conversation"}-${stamp}.md`;
}

function formatCallArguments(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "{}";
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return trimmed;
  }
}

interface LightboxImage {
  src: string;
  name: string;
  path?: string;
}

function DelegatedApprovalDisclosure({
  request,
  defaultOpen,
  onReply,
  onOpenChat,
}: {
  request: PendingRequest;
  defaultOpen: boolean;
  onReply: (body: Record<string, unknown>) => Promise<void>;
  onOpenChat?: (chatId: string, scrollToSeq?: number) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultOpen);
  const targetChatId = request.chat_id || request.thread_id || null;

  return (
    <div
      className="cy-delegated-approval"
      data-open={expanded ? "true" : "false"}
    >
      <div className="cy-delegated-approval-head">
        <button
          type="button"
          className="cy-delegated-approval-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <IconAlert size={14} />
          <span>{t("delegation.approval")}</span>
          <span
            className="cy-delegated-approval-title"
            title={request.delegated_task_title}
          >
            {request.delegated_task_title}
          </span>
          <IconChevronDown size={13} className="cy-disclosure-chevron" />
        </button>
        {onOpenChat && targetChatId ? (
          <button
            type="button"
            className="cy-delegated-approval-jump"
            onClick={() => onOpenChat(targetChatId)}
            title={t("delegation.openApprovalChat")}
          >
            <IconExternalLink size={11.5} />
            <span>{t("delegation.openApprovalChat")}</span>
          </button>
        ) : null}
      </div>
      <div
        className="cy-accordion-body"
        data-open={expanded ? "true" : "false"}
        aria-hidden={!expanded}
      >
        <div className="cy-accordion-inner">
          <div className="cy-delegated-approval-body">
            <ApprovalCard request={request} onReply={onReply} />
          </div>
        </div>
      </div>
    </div>
  );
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
  onOpenSummary,
  onOpenModels,
  onOpenSvg,
  onOpenArtifactPreview,
  onRetryMessage,
  hasOlderMessages,
  loadingOlderMessages,
  onLoadOlderMessages,
  onReplyRequest,
  onChangeSettings,
  activeRun,
  messageJump,
  recoveryCalls,
  v1ChatSettings,
  globalPermissions,
  onChangeGlobalPermissions,
  globalIntensitySettings,
  onOpenIntensitySettings,
  v1Roles,
  v1Extensions,
  v1CapabilitiesByModel,
  onCancelRun,
  onResolveRecovery,
  onChangeV1Settings,
  chatMode = "workspace",
  coordinatorName = null,
  showTaskIntensity,
  hierarchyNav,
  onOpenChat,
  onOpenImportChats,
  workConversation,
  headerActions,
  onSendMessage,
}: ChatWorkspaceProps) {
  const { locale, t } = useI18n();
  const [selectedModel, setSelectedModel] = useState<string>(() => session?.model || "");
  const [selectedEffort, setSelectedEffort] = useState<string>(() => session?.effort || "");
  const [taskIntensity, setTaskIntensity] = useState<TaskIntensity>(
    () => session?.task_intensity || "standard"
  );
  const [modelIntensity, setModelIntensity] = useState<ModelIntensity>(
    () =>
      resolveChatIntensityPair(
        {
          model_intensity: session?.model_intensity ?? v1ChatSettings?.model_intensity,
          task_precision: session?.task_precision ?? v1ChatSettings?.task_precision,
          task_intensity: session?.task_intensity ?? v1ChatSettings?.task_intensity,
        },
        globalIntensitySettings
      ).modelIntensity
  );
  const [taskPrecision, setTaskPrecision] = useState<TaskPrecision>(
    () =>
      resolveChatIntensityPair(
        {
          model_intensity: session?.model_intensity ?? v1ChatSettings?.model_intensity,
          task_precision: session?.task_precision ?? v1ChatSettings?.task_precision,
          task_intensity: session?.task_intensity ?? v1ChatSettings?.task_intensity,
        },
        globalIntensitySettings
      ).taskPrecision
  );
  const [permissions, setPermissions] = useState<PermissionSelection>(() =>
    extractPermissions(session?.options)
  );
  const [sending, setSending] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [retryingIds, setRetryingIds] = useState<Record<string, boolean>>({});
  const [resolvingRecoveryIds, setResolvingRecoveryIds] = useState<Record<string, boolean>>({});
  const [cancellingRun, setCancellingRun] = useState(false);
  const [localError, setLocalError] = useState("");
  const [paneDragging, setPaneDragging] = useState(false);
  const [dropNotice, setDropNotice] = useState("");
  const paneDragDepthRef = useRef(0);
  const dropNoticeTimerRef = useRef<number | null>(null);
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
  const seenBlocksByStreamRef = useRef<Map<string, Set<string>>>(new Map());
  const primedStreamsRef = useRef<Set<string>>(new Set());
  const enteredAnimRef = useRef<Map<string, "send" | "receive" | "process">>(new Map());
  const lastUserSubmitAtRef = useRef<number>(0);

  const isDraftingNew = Boolean(newTarget) || !selectedSessionId;
  const streamKey = isDraftingNew
    ? newTarget?.kind === "project"
      ? `draft:project:${newTarget.cwd}`
      : "draft:loose"
    : session?.id || selectedSessionId || "none";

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

  // The workspace stays mounted when the user moves from a chat to a draft.
  const draftComposerSettings = isDraftingNew ? v1ChatSettings : null;
  useEffect(() => {
    if (isDraftingNew) {
      setSelectedModel(draftComposerSettings?.model_id ?? "");
      setSelectedEffort(draftComposerSettings?.effort ?? "");
      const resolvedDraft = resolveChatIntensityPair(draftComposerSettings, globalIntensitySettings);
      setModelIntensity(resolvedDraft.modelIntensity);
      setTaskPrecision(resolvedDraft.taskPrecision);
      setTaskIntensity(
        draftComposerSettings?.task_intensity ??
          pairToLegacyIntensity(resolvedDraft.modelIntensity, resolvedDraft.taskPrecision)
      );
      setPermissions({
        ...v1PermissionsToLegacy(draftComposerSettings?.permissions),
        serviceTier: draftComposerSettings?.service_tier ?? null,
      });
      return;
    }
    if (!session) return;
    setSelectedModel(session.model || "");
    setSelectedEffort(session.effort || "");
    const resolvedSession = resolveChatIntensityPair(
      {
        model_intensity: session.model_intensity ?? v1ChatSettings?.model_intensity,
        task_precision: session.task_precision ?? v1ChatSettings?.task_precision,
        task_intensity: session.task_intensity ?? v1ChatSettings?.task_intensity,
      },
      globalIntensitySettings
    );
    setModelIntensity(resolvedSession.modelIntensity);
    setTaskPrecision(resolvedSession.taskPrecision);
    setTaskIntensity(
      session.task_intensity ||
        pairToLegacyIntensity(resolvedSession.modelIntensity, resolvedSession.taskPrecision)
    );
    setPermissions(extractPermissions(session.options));
  }, [
    draftComposerSettings,
    globalIntensitySettings,
    isDraftingNew,
    session?.id,
    session?.model,
    session?.effort,
    session?.task_intensity,
    session?.model_intensity,
    session?.task_precision,
    session?.options,
    v1ChatSettings?.model_intensity,
    v1ChatSettings?.task_precision,
    v1ChatSettings?.task_intensity,
  ]);

  // Live 1-second timer while awaiting reply or actively running
  const isV1Terminal = Boolean(activeRun && V1_TERMINAL_RUN_STATES.has(activeRun.state));
  const isV1Active = Boolean(activeRun && isV1RunActive(activeRun.state));
  const isSteering = canSteerV1Run(activeRun);
  const waitingForReports = Boolean(isV1Active && activeRun?.awaiting_reports);

  const shouldTickTimer = Boolean(
    !isDraftingNew &&
      !isV1Terminal &&
      !waitingForReports &&
      (activeRun
        ? activeRun.state === "running" ||
          activeRun.state === "queued" ||
          activeRun.state === "waiting_workers"
        : session &&
          !session.paused &&
          !session.error &&
          (state?.awaitingReplySince ||
            ACTIVE_AGENT_STATUSES.has(session.status) ||
            state?.activity?.retrying ||
            state?.activity?.stalled))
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

  const pendingRequests = useMemo(
    () => (isDraftingNew ? [] : state?.requests || []),
    [isDraftingNew, state?.requests]
  );
  const hasOwnApproval = pendingRequests.some((request) => !request.delegated_task_title);
  const modelStartedAt = state?.activity?.started_at;

  const replyActivity = useMemo(() => {
    if (isDraftingNew || isV1Terminal || waitingForReports) return null;
    if (activeRun) {
      if (
        hasOwnApproval ||
        activeRun.state === "waiting_approval" ||
        activeRun.state === "needs_recovery"
      ) {
        return null;
      }
      if (activeRun.state === "queued") {
        return t("activity.waitingReply");
      }
      if (activeRun.state === "waiting_workers") {
        return t("activity.waitingAgents");
      }
      if (activeRun.state === "running") {
        const startedAt = modelStartedAt ?? activeRun.started_at ?? activeRun.created_at;
        if (startedAt) {
          const startedSec = startedAt > 1_000_000_000_000 ? startedAt / 1000 : startedAt;
          const seconds = Math.max(0, Math.floor(nowMs / 1000 - startedSec));
          return seconds >= 15
            ? t("activity.thinkingElapsed", { seconds })
            : t("activity.thinking");
        }
        return t("activity.thinking");
      }
      return null;
    }
    return computeReplyActivity(state, session, nowMs, t);
  }, [activeRun, isDraftingNew, isV1Terminal, waitingForReports, nowMs, hasOwnApproval, modelStartedAt, session, state, t]);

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

  const hasVisibleStreamingFinal = useMemo(
    () =>
      !isDraftingNew &&
      !isV1Terminal &&
      conversationBlocks.some(
        (block) =>
          block.kind === "message" &&
          block.message.role === "assistant" &&
          block.message.status === "streaming"
      ),
    [conversationBlocks, isDraftingNew, isV1Terminal]
  );

  const showWaitingBubble = Boolean(
    !isV1Terminal &&
      replyActivity &&
      (!hasVisibleStreamingFinal || state?.activity?.retrying || state?.activity?.stalled)
  );

  const showRecoveryCard = Boolean(
    !isDraftingNew &&
      activeRun?.state === "needs_recovery" &&
      recoveryCalls &&
      recoveryCalls.length > 0
  );

  const isEmptyView =
    isDraftingNew ||
    (conversationBlocks.length === 0 &&
      pendingRequests.length === 0 &&
      failedInboxItems.length === 0 &&
      !showRecoveryCard &&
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

  const { matches: matchedBlockIds, activeId: activeMatchBlockId, safeIndex: safeSearchIndex,
    displayedBlocks, loading: searchLoading, error: searchError, retry: retrySearch } = useChatSearch(
    isDraftingNew ? null : selectedSessionId, searchOpen ? trimmedSearch : "", searchIndex,
    state?.messages, conversationBlocks, hierarchyNav?.role === "coordinator" || hierarchyNav?.role === "manager"
  );

  const matchedBlockIdSet = useMemo(
    () => new Set(matchedBlockIds),
    [matchedBlockIds]
  );

  useEffect(() => {
    setSearchIndex(0);
  }, [trimmedSearch]);

  const scrollToBlock = useCallback((blockId: string, focus = false) => {
    const container = scrollRef.current;
    if (!container) return false;
    const nodes = container.querySelectorAll<HTMLElement>("[data-block-id]");
    for (const node of nodes) {
      if (node.getAttribute("data-block-id") === blockId) {
        stickToBottomRef.current = false;
        node.scrollIntoView({
          behavior: focus || window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          block: "center",
        });
        if (focus) {
          node.tabIndex = -1;
          node.focus({ preventScroll: true });
        }
        return true;
      }
    }
    return false;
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
  const lastMsgStableId =
    lastMsg?.role === "user" && lastMsg.request_id
      ? `user-req:${lastMsg.request_id}`
      : lastMsg?.id || "";
  const replySignature = `${state?.messages?.length || 0}:${lastMsgStableId}:${lastMsg?.text?.length || 0}`;
  const streamSignature = `${conversationBlocks.length}:${lastMsgStableId}:${lastMsg?.text?.length || 0}:${pendingRequests.length}:${showWaitingBubble ? 1 : 0}`;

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

  const jumpedNonce = useRef(0);
  useEffect(() => {
    if (!messageJump || selectedSessionId !== messageJump.chatId ||
        jumpedNonce.current === messageJump.nonce) return;
    const frame = window.requestAnimationFrame(() => {
      if (scrollToBlock(`msg:${messageJump.seq}`, true)) jumpedNonce.current = messageJump.nonce;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [conversationBlocks, messageJump, scrollToBlock, selectedSessionId]);

  // Explicit user setting handlers
  const handleChangeModel = useCallback(
    (nextModel: string) => {
      setSelectedModel(nextModel);

      // Reset effort if unsupported by newly selected model
      let nextEffort = selectedEffort;
      if (nextEffort) {
        const customMatch = connections?.models?.find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const prefMatch = connections?.preferenceModels?.find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const nativeMatch = (state?.models || []).find(
          (m) => m.id === nextModel || m.model === nextModel
        );
        const baseSupported =
          customMatch && customMatch.efforts.length > 0
            ? customMatch.efforts
            : prefMatch?.efforts && prefMatch.efforts.length > 0
              ? prefMatch.efforts
              : modelEfforts(nativeMatch);
        const caps = v1CapabilitiesByModel?.[nextModel];
        const supported = caps?.overrides
          ? baseSupported.filter((lvl) => caps.overrides[`effort:${lvl}`] !== false)
          : baseSupported;
        if (supported.length > 0 && !supported.includes(nextEffort)) {
          nextEffort = "";
          setSelectedEffort("");
        }
      }

      // Reset service tier if newly selected model is not ChatGPT or does not support current tier
      const resolvedTargetId =
        nextModel ||
        connections?.preferenceModels?.[0]?.id ||
        state?.models?.[0]?.id ||
        "";
      const targetPref = connections?.preferenceModels?.find(
        (m) => m.id === resolvedTargetId || m.model === resolvedTargetId
      );
      const targetNative = (state?.models || []).find(
        (m) => m.id === resolvedTargetId || m.model === resolvedTargetId
      );
      const isTargetChatgpt = Boolean(
        targetPref
          ? targetPref.auth === "chatgpt" || targetPref.source === "openai"
          : targetNative?.auth === "chatgpt"
      );
      const targetTiers = targetPref?.serviceTiers || targetNative?.serviceTiers || [];
      let nextServiceTier =
        v1ChatSettings?.service_tier ?? permissions.serviceTier ?? null;
      if (!isTargetChatgpt) {
        nextServiceTier = null;
      } else if (
        nextServiceTier &&
        targetTiers.length > 0 &&
        !targetTiers.some(
          (tier) => tier.id.toLowerCase() === nextServiceTier!.toLowerCase()
        )
      ) {
        nextServiceTier = null;
      }
      if (nextServiceTier !== (permissions.serviceTier ?? null)) {
        setPermissions((prev) => ({ ...prev, serviceTier: nextServiceTier }));
      }

      void onChangeSettings({
        model: nextModel,
        effort: nextEffort,
        serviceTier: nextServiceTier,
      }).catch((err) => {
        setLocalError(err instanceof Error ? err.message : String(err));
      });
    },
    [
      connections?.models,
      connections?.preferenceModels,
      onChangeSettings,
      permissions.serviceTier,
      selectedEffort,
      state?.models,
      v1CapabilitiesByModel,
      v1ChatSettings?.service_tier,
    ]
  );

  const handleChangeEffort = useCallback(
    (nextEffort: string) => {
      setSelectedEffort(nextEffort);
      void onChangeSettings({ effort: nextEffort }).catch((err) => {
        setLocalError(err instanceof Error ? err.message : String(err));
      });
    },
    [onChangeSettings]
  );

  const handleChangeIntensity = useCallback(
    (nextIntensity: TaskIntensity) => {
      setTaskIntensity(nextIntensity);
      void onChangeSettings({ task_intensity: nextIntensity }).catch((err) => {
        setLocalError(err instanceof Error ? err.message : String(err));
      });
    },
    [onChangeSettings]
  );

  const handleChangeModelIntensity = useCallback(
    (nextModel: ModelIntensity) => {
      setModelIntensity(nextModel);
      const nextLegacy = pairToLegacyIntensity(nextModel, taskPrecision);
      setTaskIntensity(nextLegacy);
      void onChangeSettings({
        model_intensity: nextModel,
        task_precision: taskPrecision,
        task_intensity: nextLegacy,
      }).catch((err) => {
        setLocalError(err instanceof Error ? err.message : String(err));
      });
    },
    [onChangeSettings, taskPrecision]
  );

  const handleChangeTaskPrecision = useCallback(
    (nextPrecision: TaskPrecision) => {
      setTaskPrecision(nextPrecision);
      const nextLegacy = pairToLegacyIntensity(modelIntensity, nextPrecision);
      setTaskIntensity(nextLegacy);
      void onChangeSettings({
        model_intensity: modelIntensity,
        task_precision: nextPrecision,
        task_intensity: nextLegacy,
      }).catch((err) => {
        setLocalError(err instanceof Error ? err.message : String(err));
      });
    },
    [modelIntensity, onChangeSettings]
  );

  const handleChangeIntensityPair = useCallback(
    (nextModel: ModelIntensity, nextPrecision: TaskPrecision) => {
      setModelIntensity(nextModel);
      setTaskPrecision(nextPrecision);
      const nextLegacy = pairToLegacyIntensity(nextModel, nextPrecision);
      setTaskIntensity(nextLegacy);
      void onChangeSettings({
        model_intensity: nextModel,
        task_precision: nextPrecision,
        task_intensity: nextLegacy,
      }).catch((err) => {
        setLocalError(err instanceof Error ? err.message : String(err));
      });
    },
    [onChangeSettings]
  );

  const handleChangeServiceTier = useCallback(
    (nextTier: string | null) => {
      setPermissions((prev) => ({ ...prev, serviceTier: nextTier }));
      void onChangeSettings({ serviceTier: nextTier }).catch((err) => {
        setLocalError(err instanceof Error ? err.message : String(err));
      });
    },
    [onChangeSettings]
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

  const handleCancelRun = useCallback(
    async (runId: string) => {
      if (!onCancelRun || cancellingRun) return;
      setCancellingRun(true);
      setLocalError("");
      try {
        await onCancelRun(runId);
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : String(err));
      } finally {
        setCancellingRun(false);
      }
    },
    [cancellingRun, onCancelRun]
  );

  const handleResolveRecoveryClick = useCallback(
    async (runId: string, callId: string, action: "skip" | "retry") => {
      if (!onResolveRecovery || resolvingRecoveryIds[callId]) return;
      setResolvingRecoveryIds((prev) => ({ ...prev, [callId]: true }));
      setLocalError("");
      try {
        await onResolveRecovery(runId, callId, action);
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : String(err));
      } finally {
        setResolvingRecoveryIds((prev) => {
          const next = { ...prev };
          delete next[callId];
          return next;
        });
      }
    },
    [onResolveRecovery, resolvingRecoveryIds]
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
      lastUserSubmitAtRef.current = Date.now();
      primedStreamsRef.current.add(streamKey);
      try {
        await onSendMessage({
          ...payload,
          model: selectedModel,
          effort: selectedEffort,
          taskIntensity,
          modelIntensity: modelIntensity || DEFAULT_MODEL_INTENSITY,
          taskPrecision: taskPrecision || DEFAULT_TASK_PRECISION,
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
      modelIntensity,
      newTarget,
      onSendMessage,
      permissions,
      selectedEffort,
      selectedModel,
      streamKey,
      t,
      taskIntensity,
      taskPrecision,
      workspacePath,
    ]
  );

  const handleLoadOlderClick = useCallback(async () => {
    if (!onLoadOlderMessages || loadingOlderMessages) return;
    const el = scrollRef.current;
    const prevHeight = el?.scrollHeight ?? 0;
    const prevTop = el?.scrollTop ?? 0;
    stickToBottomRef.current = false;
    await onLoadOlderMessages();
    window.requestAnimationFrame(() => {
      const node = scrollRef.current;
      if (!node || prevHeight <= 0) return;
      const delta = node.scrollHeight - prevHeight;
      if (delta > 0) {
        node.scrollTop = prevTop + delta;
      }
    });
  }, [loadingOlderMessages, onLoadOlderMessages]);

  const handleOpenLightbox = useCallback((img: LightboxImage) => {
    setLightboxZoomed(false);
    setLightbox(img);
  }, []);

  const headerTitle = useMemo(() => {
    if (isDraftingNew) {
      if (newTarget?.kind === "project") return newTarget.label;
      return t("chat.defaultTitle");
    }
    if (session?.scope === "global") {
      return coordinatorName?.trim() || session.title || t("sidebar.globalSubwake");
    }
    return session?.title || t("chat.defaultTitle");
  }, [coordinatorName, isDraftingNew, newTarget, session?.scope, session?.title, t]);

  const headerTone = useMemo(() => {
    if (isDraftingNew || !session) return "idle";
    if (waitingForReports) return "idle";
    if (activeRun) {
      switch (activeRun.state) {
        case "waiting_approval":
        case "needs_recovery":
          return "warn";
        case "queued":
        case "running":
        case "waiting_workers":
          return "active";
        case "succeeded":
          return "done";
        case "failed":
          return "error";
        case "cancelled":
          return "idle";
        default:
          break;
      }
    }
    if (session.paused) return session.running ? "active" : "warn";
    if (session.error) return "error";
    if (pendingRequests.length > 0 || session.status === "waiting_user") return "warn";
    if (replyActivity || session.running) return "active";
    return statusTone(session.status);
  }, [activeRun, isDraftingNew, pendingRequests.length, replyActivity, session, waitingForReports]);

  const headerStatusText = useMemo(() => {
    if (isDraftingNew || !session) return null;
    if (waitingForReports) return t("delegation.waiting");
    if (activeRun) {
      if (activeRun.state === "needs_recovery") return t("v1.recoveryTitle");
      if (activeRun.state === "waiting_approval") return t("status.waiting_user");
      if (activeRun.state === "succeeded") return t("status.completed");
      if (activeRun.state === "failed") return t("status.failed");
      if (activeRun.state === "cancelled") return t("status.cancelled");
      if (replyActivity) return replyActivity;
    }
    if (replyActivity) return replyActivity;
    return t(sessionActivityKey(session));
  }, [activeRun, isDraftingNew, replyActivity, session, t, waitingForReports]);

  const draftKey = useMemo(() => {
    if (!isDraftingNew && selectedSessionId) return selectedSessionId;
    if (chatMode === "quick") return "new:quick";
    if (newTarget?.kind === "project") return `new:project:${newTarget.cwd}`;
    return "new:loose";
  }, [chatMode, isDraftingNew, newTarget, selectedSessionId]);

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
    if (exporting || !session?.id) return;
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

      const history = await loadChatExport(session.id);
      const blocks = groupConversationMessages(buildV1ConversationMessages(history));
      for (const block of blocks) {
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
    session?.id,
    effectiveWorkspacePath,
    exporting,
    headerTitle,
    locale,
    onToast,
    t,
  ]);

  const activeError = operationError || localError || pollError;

  // Stable visual key for user messages so optimistic -> input -> persisted msg
  // promotions keep the same DOM element and play the send animation only once.
  const getBlockStableKey = useCallback(
    (block: (typeof conversationBlocks)[number]): string => {
      if (block.kind === "process") return block.id;
      if (block.message.role === "user" && block.message.request_id) {
        return `user-req:${block.message.request_id}`;
      }
      return block.message.id;
    },
    []
  );

  // Track newly sent / received message blocks per session so live messages animate
  // smoothly without replaying animations when switching chats or loading history.
  const blockEnterAnims = useMemo(() => {
    const result = new Map<string, "send" | "receive" | "process">();
    const seen = seenBlocksByStreamRef.current.get(streamKey);
    const isPrimed = primedStreamsRef.current.has(streamKey);
    const recentFirstSend =
      !isPrimed &&
      Date.now() - lastUserSubmitAtRef.current < 3500 &&
      conversationBlocks.length <= 3;

    for (const block of conversationBlocks) {
      const stableKey = getBlockStableKey(block);
      const persisted = enteredAnimRef.current.get(stableKey);
      if (persisted) {
        result.set(stableKey, persisted);
        continue;
      }
      const isNewLive = (isPrimed || recentFirstSend) && (!seen || !seen.has(stableKey));
      if (isNewLive) {
        const anim: "send" | "receive" | "process" =
          block.kind === "process"
            ? "process"
            : block.message.role === "user"
              ? "send"
              : "receive";
        result.set(stableKey, anim);
      }
    }
    return result;
  }, [conversationBlocks, getBlockStableKey, streamKey]);

  useEffect(() => {
    enteredAnimRef.current.clear();
  }, [streamKey]);

  useEffect(() => {
    let seen = seenBlocksByStreamRef.current.get(streamKey);
    if (!seen) {
      seen = new Set<string>();
      seenBlocksByStreamRef.current.set(streamKey, seen);
    }
    for (const [key, anim] of blockEnterAnims.entries()) {
      enteredAnimRef.current.set(key, anim);
    }
    for (const block of conversationBlocks) {
      const stableKey = getBlockStableKey(block);
      seen.add(stableKey);
    }
    if (conversationBlocks.length > 0) {
      primedStreamsRef.current.add(streamKey);
    }
  }, [blockEnterAnims, conversationBlocks, getBlockStableKey, streamKey]);

  const workspaceActivity = useMemo(() => {
    const tasks = state?.tasks ?? [];
    const agents = state?.agents ?? [];
    const rootId = session?.thread_id ?? session?.id ?? null;
    const subagents = agents.filter(
      (a) => a.thread_id && a.thread_id !== rootId
    );
    const activeAgents = subagents.filter(
      (a) => isV1RunActive(a.status) || ACTIVE_AGENT_STATUSES.has(a.status || "")
    ).length;
    const activeTasks = tasks.filter(
      (tk) =>
        tk.state === "open" ||
        tk.state === "running" ||
        isV1RunActive(tk.run_state)
    ).length;
    return {
      runningCount: Math.max(activeAgents, activeTasks),
      totalTasks: Math.max(tasks.length, subagents.length),
    };
  }, [session?.id, session?.thread_id, state?.agents, state?.tasks]);

  useEffect(() => {
    const onBack = hierarchyNav?.onNavigateParent;
    if (!onBack) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === "ArrowLeft") {
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        onBack();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hierarchyNav?.onNavigateParent]);

  const showWorkerBack = Boolean(
    !isDraftingNew &&
      hierarchyNav?.role === "worker" &&
      hierarchyNav.onNavigateParent
  );
  const showManagerProjectTag = Boolean(
    !isDraftingNew &&
      chatMode !== "quick" &&
      hierarchyNav?.role === "manager" &&
      hierarchyNav.projectLabel &&
      hierarchyNav.projectLabel.trim().toLowerCase() !== headerTitle.trim().toLowerCase()
  );
  const statusPillInteractive = Boolean(
    waitingForReports && asideMode === "collapsed"
  );
  const effectiveStatusTone =
    waitingForReports && workspaceActivity.runningCount > 0 ? "active" : headerTone;

  const flashDropNotice = useCallback((message: string) => {
    if (!message) return;
    setDropNotice(message);
    if (dropNoticeTimerRef.current !== null) {
      window.clearTimeout(dropNoticeTimerRef.current);
    }
    dropNoticeTimerRef.current = window.setTimeout(() => {
      setDropNotice("");
      dropNoticeTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    const resetPaneDrag = () => {
      paneDragDepthRef.current = 0;
      setPaneDragging(false);
    };
    window.addEventListener("drop", resetPaneDrag, true);
    window.addEventListener("dragend", resetPaneDrag, true);
    window.addEventListener("blur", resetPaneDrag);
    return () => {
      window.removeEventListener("drop", resetPaneDrag, true);
      window.removeEventListener("dragend", resetPaneDrag, true);
      window.removeEventListener("blur", resetPaneDrag);
      if (dropNoticeTimerRef.current !== null) {
        window.clearTimeout(dropNoticeTimerRef.current);
      }
    };
  }, []);

  const handlePaneDragEnter = useCallback((event: React.DragEvent<HTMLElement>) => {
    if (!isExternalFileDrag(event)) return;
    event.preventDefault();
    paneDragDepthRef.current += 1;
    setPaneDragging(true);
  }, []);

  const handlePaneDragOver = useCallback((event: React.DragEvent<HTMLElement>) => {
    if (!isExternalFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);

  const handlePaneDragLeave = useCallback((event: React.DragEvent<HTMLElement>) => {
    if (!isExternalFileDrag(event)) return;
    event.preventDefault();
    paneDragDepthRef.current = Math.max(0, paneDragDepthRef.current - 1);
    if (paneDragDepthRef.current === 0) {
      setPaneDragging(false);
    }
  }, []);

  const handlePaneDrop = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      paneDragDepthRef.current = 0;
      setPaneDragging(false);
      const files = Array.from(event.dataTransfer?.files || []);
      if (files.length === 0) return;

      void resolveDroppedFiles(files)
        .then((outcome) => {
          const applied = applyDroppedFilesToDraft(draftKey, outcome);
          if (applied.notice) {
            flashDropNotice(applied.notice);
          }
        })
        .catch(() => {
          setLocalError("读取拖入的文件失败，请重试或点击输入框 + 号选择");
        });
    },
    [draftKey, flashDropNotice]
  );

  return (
    <main
      className={cn(
        "cy-chat-workspace",
        "cy-chat-bubbles",
        paneDragging && "is-file-dragging",
        workConversation && "cy-coordinator-conversation"
      )}
      onDragEnter={handlePaneDragEnter}
      onDragOver={handlePaneDragOver}
      onDragLeave={handlePaneDragLeave}
      onDrop={handlePaneDrop}
    >
      <header className="cy-chat-header">
        <div className="cy-chat-header-left">
          {showWorkerBack && hierarchyNav?.onNavigateParent ? (
            <>
              <button
                type="button"
                className="cy-chat-back-btn"
                onClick={hierarchyNav.onNavigateParent}
                title={`${t("delegation.backToParent", {
                  name: hierarchyNav.parentLabel || coordinatorName?.trim() || t("sidebar.globalSubwake"),
                })} (Alt+←)`}
              >
                <IconArrowLeft size={13} />
                <span className="cy-chat-back-label">
                  {hierarchyNav.parentLabel || coordinatorName?.trim() || t("sidebar.globalSubwake")}
                </span>
              </button>
              <span className="cy-chat-breadcrumb-sep" aria-hidden="true">
                /
              </span>
            </>
          ) : null}
          <span className="cy-chat-header-icon" aria-hidden="true">
            {!isDraftingNew && session?.scope === "global" ? (
              <IconGlobe size={16} />
            ) : !isDraftingNew && session?.chat_kind === "agent" ? (
              <IconBot size={16} />
            ) : newTarget?.kind === "project" || (!isDraftingNew && session?.cwd) ? (
              <IconFolder size={16} />
            ) : (
              <SubwakeMarkSmall size={16} />
            )}
          </span>
          <h1 className="cy-chat-title" title={headerTitle}>
            {headerTitle}
          </h1>
          {showManagerProjectTag && hierarchyNav?.projectLabel ? (
            <span
              className="cy-chat-project-tag"
              title={effectiveWorkspacePath || hierarchyNav.projectLabel}
            >
              {hierarchyNav.projectLabel}
            </span>
          ) : null}
          {!isDraftingNew &&
          chatMode !== "quick" &&
          hierarchyNav &&
          hierarchyNav.role !== "coordinator" ? (
            <span className="cy-chat-role-tag" data-role={hierarchyNav.role}>
              {hierarchyNav.role === "worker"
                ? t("delegation.roleWorker")
                : t("delegation.roleManager")}
            </span>
          ) : null}
          {headerStatusText ? (
            statusPillInteractive ? (
              <button
                type="button"
                className="cy-pill cy-chat-status-pill is-interactive"
                data-tone={effectiveStatusTone}
                onClick={onShowAside}
                title={t("delegation.clickToInspect")}
              >
                <span
                  className={cn(
                    "cy-status-dot",
                    workspaceActivity.runningCount > 0 && "is-breathing"
                  )}
                  data-tone={effectiveStatusTone}
                />
                <span>{headerStatusText}</span>
              </button>
            ) : (
              <span className="cy-pill cy-chat-status-pill" data-tone={effectiveStatusTone}>
                <span
                  className={cn(
                    "cy-status-dot",
                    effectiveStatusTone === "active" && "is-breathing"
                  )}
                  data-tone={effectiveStatusTone}
                />
                <span>{headerStatusText}</span>
              </span>
            )
          ) : null}
        </div>

        <div className="cy-chat-header-actions">
          {workConversation?.actions}
          {headerActions}
          {!isDraftingNew && session ? (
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
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm"
                onClick={() => onOpenSummary(session)}
                title={t("sidebar.summaryTitle")}
                aria-label={t("sidebar.summaryTitle")}
              >
                <IconSummary size={14} />
                <span>{t("chat.openSummary")}</span>
              </button>
            </>
          ) : null}

          {asideMode === "collapsed" ? (
            <>
              {!isDraftingNew && session ? (
                <span className="cy-chat-header-sep" aria-hidden="true" />
              ) : null}
              <button
                type="button"
                className={cn(
                  "cy-btn cy-btn-ghost cy-btn-sm cy-workspace-toggle-btn",
                  workspaceActivity.runningCount > 0 && "has-live"
                )}
                onClick={onShowAside}
                title={t("chat.showWorkspace")}
                aria-label={t("chat.showWorkspace")}
              >
                <IconSidebarRight size={15} />
                {workspaceActivity.runningCount > 0 ? (
                  <span
                    className="cy-workspace-live-pill cy-tabular"
                    aria-label={t("delegation.workspaceRunning", {
                      count: workspaceActivity.runningCount,
                    })}
                  >
                    <span
                      className="cy-status-dot is-breathing"
                      data-tone="active"
                      aria-hidden="true"
                    />
                    <span>{workspaceActivity.runningCount}</span>
                  </span>
                ) : workspaceActivity.totalTasks > 0 ? (
                  <span className="cy-workspace-count-pill cy-tabular">
                    {workspaceActivity.totalTasks}
                  </span>
                ) : null}
              </button>
            </>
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
                  : searchLoading ? t("history.searching") : searchError ? <button type="button" title={searchError} onClick={retrySearch}>{t("common.retry")}</button> : t("chat.searchNoMatches")}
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
          {isEmptyView && displayedBlocks.length === 0 ? (
            workConversation ? (
              <section className="cy-coordinator-welcome">
                <h2>
                  {coordinatorName?.trim()
                    ? t("chat.emptyTitleNamed", { name: coordinatorName.trim() })
                    : t("workChat.welcome")}
                </h2>
                {workConversation.onPlanInChat && (
                  <button type="button" className="cy-btn cy-btn-sm" onClick={workConversation.onPlanInChat}>
                    <IconCalendar size={14} />{t("workChat.begin")}
                  </button>
                )}
              </section>
            ) : <section
              className="cy-empty-state"
              aria-label={
                chatMode === "quick"
                  ? t("v1.quickEmptyHeroTitle")
                  : session?.scope === "global" && coordinatorName?.trim()
                    ? t("chat.emptyTitleNamed", { name: coordinatorName.trim() })
                    : t("chat.emptyTitle")
              }
            >
              <div className="cy-empty-emblem">
                <div className="cy-empty-halo" aria-hidden="true" />
                <SubwakeMarkLarge size={54} className="cy-empty-mark" />
              </div>
              <h2 className="cy-empty-title">
                {chatMode === "quick"
                  ? t("v1.quickEmptyHeroTitle")
                  : session?.scope === "global" && coordinatorName?.trim()
                    ? t("chat.emptyTitleNamed", { name: coordinatorName.trim() })
                    : t("chat.emptyTitle")}
              </h2>
              <p className="cy-empty-subtitle">
                {chatMode === "quick" ? t("v1.quickEmptyHeroSubtitle") : t("chat.emptySubtitle")}
              </p>
              {chatMode === "quick" && onOpenImportChats ? (
                <div style={{ marginTop: 4 }}>
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    onClick={onOpenImportChats}
                  >
                    <IconDownload size={13} />
                    <span>{t("v1.harnessImportTitle")}</span>
                  </button>
                </div>
              ) : null}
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
            <div key={streamKey} className="cy-chat-stream">
              {hasOlderMessages && onLoadOlderMessages && !isDraftingNew && !trimmedSearch ? (
                <div style={{ display: "flex", justifyContent: "center", padding: "6px 0 12px" }}>
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost cy-btn-sm"
                    disabled={loadingOlderMessages}
                    onClick={() => void handleLoadOlderClick()}
                  >
                    {loadingOlderMessages ? <IconRefresh size={12} className="cy-spin" /> : null}
                    <span>{t("history.loadOlder")}</span>
                  </button>
                </div>
              ) : null}
              {(() => {
                let lastDividerTimestamp: number | null = null;
                const presentedPathsByRun = new Map<string, Set<string>>();
                for (const blk of displayedBlocks) {
                  if (blk.kind !== "message" || blk.message.tool_name !== "present_files") continue;
                  const payload = readPresentedChatFiles(blk.message.tool_output);
                  if (!payload) continue;
                  const runKey = blk.message.run_id || "__global__";
                  let set = presentedPathsByRun.get(runKey);
                  if (!set) {
                    set = new Set<string>();
                    presentedPathsByRun.set(runKey, set);
                  }
                  for (const item of payload.items) {
                    set.add(normalizePresentedPathKey(item.path));
                  }
                }
                return displayedBlocks.map((block) => {
                  const blockTimestamp =
                    block.kind === "process"
                      ? block.messages[0]?.created ?? null
                      : block.message.created ?? null;
                  const showDivider = shouldShowTimeDivider(lastDividerTimestamp, blockTimestamp);
                  if (showDivider && typeof blockTimestamp === "number" && blockTimestamp > 0) {
                    lastDividerTimestamp = blockTimestamp;
                  }
                  const key = block.kind === "process" ? block.id : block.message.id;
                  const stableKey = getBlockStableKey(block);
                  const enterAnim = blockEnterAnims.get(stableKey) ?? null;
                  const isSearchMatch = matchedBlockIdSet.has(key);
                  const isSearchActive = activeMatchBlockId === key;
                  const proposal = workConversation && block.kind === "message"
                    && block.message.tool_name === "propose_responsibility"
                    ? readWorkProposal(block.message.tool_output) : null;
                  return (
                    <React.Fragment key={stableKey}>
                      {showDivider && typeof blockTimestamp === "number" ? (
                        <TimeDivider timestamp={blockTimestamp} />
                      ) : null}
                      {block.kind === "process" ? (
                        <ProcessGroupItem
                          blockId={block.id}
                          summary={block.summary}
                          messages={block.messages}
                          sessionId={session?.id || selectedSessionId || ""}
                          isStreaming={
                            !isV1Terminal &&
                            block.messages.some((m) => m.status === "streaming")
                          }
                          isNew={enterAnim === "process"}
                          workspacePath={effectiveWorkspacePath}
                          searchHighlight={isSearchMatch}
                          searchActive={isSearchActive}
                          onOpenSvg={onOpenSvg}
                          onOpenImageLightbox={handleOpenLightbox}
                          onError={setLocalError}
                        />
                      ) : proposal && workConversation ? (
                        <div data-block-id={key} className={cn(isSearchMatch && "cy-proposal-search-match", isSearchActive && "is-active")}>
                          {workConversation.renderProposal(proposal)}
                        </div>
                      ) : (
                        <>
                          <MessageItem
                            message={block.message}
                            sessionId={session?.id || selectedSessionId || ""}
                            assistantName={
                              session?.scope === "global" ? coordinatorName : undefined
                            }
                            isStreaming={
                              !isV1Terminal && block.message.status === "streaming"
                            }
                            enterAnimation={
                              enterAnim === "send" || enterAnim === "receive"
                                ? enterAnim
                                : null
                            }
                            workspacePath={effectiveWorkspacePath}
                            onQuote={handleQuoteMessage}
                            searchHighlight={isSearchMatch}
                            searchActive={isSearchActive}
                            onOpenSvg={onOpenSvg}
                            onOpenImageLightbox={handleOpenLightbox}
                            onPreviewArtifact={onOpenArtifactPreview}
                            excludeAutoPaths={
                              block.message.role === "assistant" &&
                              block.message.tool_name !== "present_files"
                                ? presentedPathsByRun.get(block.message.run_id || "__global__")
                                : undefined
                            }
                            onError={setLocalError}
                          />
                          {block.message.role === "user" && block.message.input_state ? (
                            <div
                              className={cn(
                                "cy-msg-receipt-row",
                                `is-${block.message.input_state}`
                              )}
                            >
                              <span
                                className={cn(
                                  "cy-msg-receipt-pill",
                                  `is-${block.message.input_state}`
                                )}
                              >
                                {block.message.input_state === "applied" ? (
                                  <IconCheck size={10} />
                                ) : block.message.input_state === "closed" ? (
                                  <IconAlert size={10} />
                                ) : (
                                  <IconClock size={10} />
                                )}
                                <span>
                                  {block.message.input_state === "applied"
                                    ? t("v1.inputApplied")
                                    : block.message.input_state === "closed"
                                      ? t("v1.inputClosed")
                                      : t("v1.inputAccepted")}
                                </span>
                              </span>
                            </div>
                          ) : null}
                        </>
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

              {pendingRequests.map((req, idx) => req.delegated_task_title ? (
                <DelegatedApprovalDisclosure
                  key={req.id}
                  request={req}
                  defaultOpen={pendingRequests.length === 1 || idx === 0}
                  onReply={onReplyRequest}
                  onOpenChat={onOpenChat}
                />
              ) : <ApprovalCard key={req.id} request={req} onReply={onReplyRequest} />)}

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
          {showRecoveryCard && activeRun && recoveryCalls ? (
            <section
              className="cy-recovery-card"
              role="region"
              aria-label={t("v1.recoveryTitle")}
            >
              <div className="cy-recovery-header">
                <span className="cy-recovery-icon" aria-hidden="true">
                  <IconWrench size={14} />
                </span>
                <div className="cy-recovery-titles">
                  <h3 className="cy-recovery-title">{t("v1.recoveryTitle")}</h3>
                  <p className="cy-recovery-desc">{t("v1.recoveryDesc")}</p>
                </div>
              </div>
              <div className="cy-recovery-list">
                {recoveryCalls.map((item) => {
                  const busy = Boolean(resolvingRecoveryIds[item.id]);
                  const formattedArgs = formatCallArguments(item.call.arguments);
                  return (
                    <div key={item.id} className="cy-recovery-item">
                      <div className="cy-recovery-item-head">
                        <span className="cy-recovery-call-name cy-mono">
                          {item.call.name}
                        </span>
                        <div className="cy-recovery-item-actions">
                          <button
                            type="button"
                            className="cy-btn cy-btn-sm"
                            disabled={busy || !onResolveRecovery}
                            onClick={() =>
                              void handleResolveRecoveryClick(activeRun.id, item.id, "skip")
                            }
                          >
                            <IconX size={12} />
                            <span>
                              {busy ? t("v1.recoveryResolving") : t("v1.recoverySkip")}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="cy-btn cy-btn-primary cy-btn-sm"
                            disabled={busy || !onResolveRecovery}
                            onClick={() =>
                              void handleResolveRecoveryClick(activeRun.id, item.id, "retry")
                            }
                          >
                            <IconRefresh size={12} className={cn(busy && "cy-spin")} />
                            <span>
                              {busy ? t("v1.recoveryResolving") : t("v1.recoveryRetry")}
                            </span>
                          </button>
                        </div>
                      </div>
                      <pre className="cy-recovery-call-args cy-mono">{formattedArgs}</pre>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : null}

          {dropNotice ? (
            <div className="cy-chat-drop-toast" role="status">
              <IconCheck size={13} />
              <span>{dropNotice}</span>
            </div>
          ) : null}

          <Composer
            mode="coordinator"
            variant="dot"
            draftKey={draftKey}
            sending={sending}
            connections={connections}
            models={state?.models || []}
            selectedModel={selectedModel}
            selectedEffort={selectedEffort}
            taskIntensity={taskIntensity}
            modelIntensity={modelIntensity}
            taskPrecision={taskPrecision}
            showTaskIntensity={showTaskIntensity}
            permissions={permissions}
            newChatTarget={newTarget}
            showNewChatBanner={Boolean(newTarget)}
            projects={projects}
            onChangeNewChatTarget={onChangeNewChatTarget}
            onPickNewChatProject={onPickNewChatProject}
            workspaceLabel={effectiveWorkspaceLabel}
            workspaceRoot={effectiveWorkspacePath}
            installedPlugins={installedPlugins}
            placeholderOverride={
              !isDraftingNew && session?.scope === "global" && coordinatorName?.trim()
                ? t("chat.composerPlaceholderNamed", { name: coordinatorName.trim() })
                : undefined
            }
            isRunning={isSteering}
            onInterrupt={
              isSteering && activeRun && onCancelRun
                ? () => void handleCancelRun(activeRun.id)
                : undefined
            }
            v1ChatSettings={v1ChatSettings}
            globalPermissions={globalPermissions}
            onChangeGlobalPermissions={onChangeGlobalPermissions}
            v1Roles={v1Roles}
            v1Extensions={v1Extensions}
            globalCoordinator={hierarchyNav?.role === "coordinator"}
            onChangeV1Settings={onChangeV1Settings}
            prefill={forwardedPrefill}
            onConsumePrefill={handleConsumePrefill}
            onChangeModel={handleChangeModel}
            onChangeEffort={handleChangeEffort}
            onChangeServiceTier={handleChangeServiceTier}
            onChangeIntensity={handleChangeIntensity}
            onChangeModelIntensity={handleChangeModelIntensity}
            onChangeTaskPrecision={handleChangeTaskPrecision}
            onChangeIntensityPair={handleChangeIntensityPair}
            onOpenIntensitySettings={onOpenIntensitySettings}
            onChangePermissions={handleChangePermissions}
            onOpenModels={onOpenModels}
            onSubmit={handleSubmit}
          />
        </div>
      </div>

      {paneDragging ? (
        <div className="cy-chat-drop-overlay" aria-hidden="true">
          <div className="cy-chat-drop-card">
            <span className="cy-chat-drop-icon">
              <IconFolderOpen size={26} />
            </span>
            <div className="cy-chat-drop-title">松开鼠标添加附件</div>
            <div className="cy-chat-drop-sub">支持图片、文档、压缩包、代码或文件夹</div>
          </div>
        </div>
      ) : null}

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
