import { useChatSearch } from "./useChatSearch";
import { createTailFollower } from "../lib/chatMotion";
import { useSmoothPresence } from "../lib/useRoomDisclosure";
import type { ChatModelDefault, ComposerModel } from "../lib/modelSelection";
import { ReminderCard, type ReminderControls } from "./ReminderCards";
import { isDesktopWorker, isHarnessApp, isHarnessWorker, requiresReadOnly } from "../lib/desktopWorkers";
import { HistoryBar, RangeRow, useHistoryRange } from "./HistoryRange";
import type { HistoryChange } from "../lib/historyRange";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useI18n } from "../i18n";
import {
  ACTIVE_AGENT_STATUSES,
  basename,
  cn,
  computeReplyActivity,
  modelProgressText,
  formatCliElapsed,
  formatRunError,
  formatTimeDivider,
  groupConversationMessages,
  messageDisplayText,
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
import { loadChatExport, v1Api } from "../lib/v1Client";
import { PersistentStatus } from "./PersistentMode";
import type { LightboxImage } from "../types/protocol";
import { SaveAttachmentButton } from "./SaveAttachmentButton";
import { readWorkProposal, workApi, type WorkProposal } from "../lib/responsibilities";
import type { StartCliChatOptions } from "./pages/CliWorkersPanel";
import { normalizePresentedPathKey, readPresentedChatFiles } from "../lib/chatFiles";
import {
  attachDroppedFiles,
  isExternalFileDrag,
} from "../lib/droppedFiles";
import { focusDraft, newDraftKey } from "../lib/composerDraft";
import {
  buildV1ConversationMessages,
  readCommitmentCard,
  canSteerV1Run,
  isV1RunActive,
  v1PermissionsToLegacy,
  V1_TERMINAL_RUN_STATES,
} from "../lib/v1Adapters";
import type {
  ChatMessageJump,
  ComposerAttachment,
  CoordinatorState,
  CoordinatorMessage,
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
  V1AcpWorker,
  V1ChatSettings,
  V1CliStatusSnapshot,
  V1ExtensionsCatalog,
  V1GlobalIntensitySettings,
  V1GlobalPermissionPatch,
  V1GlobalPermissions,
  V1PromptInjectionSettings,
  V1Role,
  V1Run,
} from "../types/protocol";
import { ApprovalCard } from "./ApprovalCard";
import { ChatQqBridgePopover } from "./ChatQqBridgePopover";
import { Composer } from "./Composer";
import { ModelRetryButton } from "./ModelRetryButton";
import { ToolRecoveryCard } from "./ToolRecoveryCard";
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
  IconMore,
  IconPlay,
  IconRefresh,
  IconSearch,
  IconShare,
  IconGitBranch,
  IconSidebarRight,
  IconStop,
  IconSummary,
  IconTrash,
  IconUndo,
  IconTerminal,
  IconMonitor,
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
  shortcutsEnabled?: boolean;
  pendingRead?: { chatId: string; through: number; add: (id: string, through: number) => void };
  onBranch?: (message: CoordinatorMessage) => void;
  onHistoryChange?: HistoryChange;
  onRetryModel?: (run: V1Run, failureSeq: number, modelId: string, effort: string) => Promise<void>;
  historyRevision?: number;
  onUnarchive?: (id: string) => Promise<void>;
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
  onToggleAside?: () => void;
  onOpenSummary: (session: SessionSummary) => void;
  onOpenModels: () => void;
  onOpenCliWorkers?: () => void;
  onOpenQqBridgeSettings?: () => void;
  qqBridgeRefreshNonce?: number;
  cliWorkers?: V1AcpWorker[];
  liveCliTurns?: Record<string, V1CliStatusSnapshot>;
  onStartCliChat?: (opts: StartCliChatOptions) => Promise<void> | void;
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
  settledStreamKeys?: ReadonlyMap<number, string>;
  v1ChatSettings?: V1ChatSettings | null;
  globalPermissions?: V1GlobalPermissions | null;
  onChangeGlobalPermissions?: (patch: V1GlobalPermissionPatch) => void;
  globalIntensitySettings?: V1GlobalIntensitySettings | null;
  onOpenIntensitySettings?: () => void;
  promptInjectionSettings?: V1PromptInjectionSettings | null;
  onOpenPromptInjectionSettings?: () => void;
  v1Roles?: V1Role[];
  v1Extensions?: V1ExtensionsCatalog | null;
  supportsProjectHooks?: boolean;
  modelDefault?: ChatModelDefault;
  onCancelRun?: (runId: string) => Promise<void>;
  onRecoveredRun: (run: V1Run) => void;
  onChangeV1Settings?: (settings: V1ChatSettings) => Promise<void>;
  chatMode?: "workspace" | "quick";
  coordinatorName?: string | null;
  showTaskIntensity?: boolean;
  hierarchyNav?: ChatHierarchyNav | null;
  onOpenChat?: (chatId: string, scrollToSeq?: number) => void;
  onOpenImportChats?: () => void;
  headerActions?: React.ReactNode;
  renderGoalReceipt?: (messageSeq:number)=>React.ReactNode;
  workConversation?: {
    actions?: React.ReactNode;
    reminders?: ReminderControls;
    replyBanner?: React.ReactNode;
    onPlanInChat?: () => void;
    renderProposal: (proposal: WorkProposal, messageTimeMs: number) => React.ReactNode;
  };
  onSendMessage: (payload: {
    text: string;
    attachments: ComposerAttachment[];
    input: Array<Record<string, unknown>>;
    injectedPrefix?: string;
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

const MessageReceiptRow = React.memo(function MessageReceiptRow({
  inputState: receipt,
  status,
  isNew,
}: {
  inputState: "pending" | "applied" | "closed";
  status: CoordinatorMessage["status"];
  isNew: boolean;
}) {
  const { t } = useI18n();
  const inputState = status === "failed" || status === "error" ? "closed" : receipt;
  const sending = status === "queued" || status === "dispatching" || status === "uncertain";
  const label = inputState === "applied" ? t("v1.inputApplied")
    : inputState === "closed" ? t("v1.inputClosed")
    : sending ? t("chat.pendingStatus") : t("v1.inputAccepted");
  const [entering, setEntering] = useState(isNew);

  useEffect(() => {
    if (!isNew) {
      setEntering(false);
      return;
    }
    setEntering(true);
    const timer = window.setTimeout(() => setEntering(false), 320);
    return () => window.clearTimeout(timer);
  }, [isNew]);

  return (
    <div className={cn("cy-msg-receipt-row", `is-${inputState}`)}>
      <span
        className={cn(
          "cy-msg-receipt-pill",
          `is-${inputState}`,
          entering && "is-entering"
        )}
        onAnimationEnd={
          entering
            ? (e) => {
                if (e.target === e.currentTarget) setEntering(false);
              }
            : undefined
        }
      >
        {inputState === "applied" ? (
          <IconCheck size={10} />
        ) : inputState === "closed" ? (
          <IconAlert size={10} />
        ) : (
          <IconClock size={10} />
        )}
        <span>{label}</span>
      </span>
    </div>
  );
});

export function ChatWorkspace({
  shortcutsEnabled = true,
  pendingRead,
  onBranch,
  onHistoryChange,
  onRetryModel,
  historyRevision = 0,
  onUnarchive,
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
  onToggleAside,
  onOpenSummary,
  onOpenModels,
  onOpenCliWorkers,
  cliWorkers,
  liveCliTurns,
  onStartCliChat,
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
  settledStreamKeys,
  v1ChatSettings,
  globalPermissions,
  onChangeGlobalPermissions,
  globalIntensitySettings,
  onOpenIntensitySettings,
  promptInjectionSettings = null,
  onOpenPromptInjectionSettings,
  v1Roles,
  v1Extensions,
  supportsProjectHooks,
  modelDefault,
  onCancelRun,
  onRecoveredRun,
  onChangeV1Settings,
  chatMode = "workspace",
  coordinatorName = null,
  showTaskIntensity,
  hierarchyNav,
  onOpenChat,
  onOpenImportChats,
  onOpenQqBridgeSettings,
  qqBridgeRefreshNonce = 0,
  workConversation,
  headerActions,
  renderGoalReceipt,
  onSendMessage,
}: ChatWorkspaceProps) {
  const { locale, t } = useI18n();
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
  const [exporting, setExporting] = useState(false);
  const [headerMoreOpen, setHeaderMoreOpen] = useState(false);
  const moreMenu = useSmoothPresence(headerMoreOpen || null);
  const headerMoreRef = useRef<HTMLDivElement>(null);
  const [retryingIds, setRetryingIds] = useState<Record<string, boolean>>({});
  const [cancellingRun, setCancellingRun] = useState(false);
  const [localError, setLocalError] = useState("");
  const [paneDragging, setPaneDragging] = useState(false);
  const [dropNotice, setDropNotice] = useState("");
  const [resettingCliSession, setResettingCliSession] = useState(false);
  const paneDragDepthRef = useRef(0);
  const dropNoticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!headerMoreOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (headerMoreRef.current && !headerMoreRef.current.contains(e.target as Node)) {
        setHeaderMoreOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setHeaderMoreOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [headerMoreOpen]);

  useEffect(() => {
    setHeaderMoreOpen(false);
  }, [session?.id]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null);
  const [lightboxZoomed, setLightboxZoomed] = useState(false);
  const [lightboxError, setLightboxError] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchIndex, setSearchIndex] = useState(0);
  const [forwardedPrefill, setForwardedPrefill] = useState<{
    text: string;
    nonce: number;
  } | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const loadingOlderRef = useRef(Boolean(loadingOlderMessages));
  loadingOlderRef.current = Boolean(loadingOlderMessages);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchOpener = useRef<HTMLElement | null>(null);
  const searchJump = useRef<number>();
  const prefillSeqRef = useRef(0);
  const lastExternalNonceRef = useRef<number | null>(null);
  const forwardedSourceRef = useRef<"external" | "quote" | null>(null);
  const seenBlocksByStreamRef = useRef<Map<string, Set<string>>>(new Map());
  const maxSeenSeqByStreamRef = useRef<Map<string, number>>(new Map());
  const primedStreamsRef = useRef<Set<string>>(new Set());
  const enteredAnimRef = useRef<Map<string, "send" | "receive" | "process">>(new Map());
  const lastUserSubmitAtRef = useRef<number>(0);

  const isDraftingNew = Boolean(newTarget) || !selectedSessionId;
  const streamKey = isDraftingNew
    ? newTarget?.kind === "project"
      ? `draft:project:${newTarget.cwd}`
      : "draft:loose"
    : session?.id || selectedSessionId || "none";
  const prevStreamKeyRef = useRef(streamKey);
  const [streamSwitching, setStreamSwitching] = useState(false);

  useEffect(() => {
    if (prevStreamKeyRef.current !== streamKey) {
      prevStreamKeyRef.current = streamKey;
      setStreamSwitching(true);
      const timer = window.setTimeout(() => setStreamSwitching(false), 260);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [streamKey]);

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
  // App already tracks pending saves. Mirroring these in local state can
  // retain a rejected selection or flash a previous chat's model.
  const selectedModel = (isDraftingNew ? draftComposerSettings?.model_id : session?.model) ?? "";
  const selectedEffort = (isDraftingNew ? draftComposerSettings?.effort : session?.effort) ?? "";
  useEffect(() => {
    if (isDraftingNew) {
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

  const enabledCliWorkers = useMemo(
    () => (cliWorkers || []).filter((w) => w.enabled),
    [cliWorkers]
  );

  const boundCliWorker = useMemo(() => {
    const wid = v1ChatSettings?.acp_worker_id;
    if (!wid) return null;
    return (cliWorkers || []).find((w) => w.id === wid) || null;
  }, [cliWorkers, v1ChatSettings?.acp_worker_id]);

  const activeCliTurn = useMemo<V1CliStatusSnapshot | null>(() => {
    if (!liveCliTurns || isDraftingNew) return null;
    const chatId = session?.id || selectedSessionId;
    const runId = activeRun?.id;
    const taskId = activeRun?.task_id;
    const candidates = Object.values(liveCliTurns);
    const matched = candidates.find(
      (t) =>
        t.state === "running" &&
        ((runId && t.run_id === runId) ||
          (taskId && t.task_id === taskId) ||
          (chatId && (t.chat_id === chatId || t.task_id === `chat:${chatId}`)))
    );
    return matched || null;
  }, [activeRun?.id, activeRun?.task_id, isDraftingNew, liveCliTurns, selectedSessionId, session?.id]);

  const handleResetBoundCliSession = useCallback(async () => {
    const chatId = session?.id || selectedSessionId;
    if (!chatId || resettingCliSession) return;
    const targetTaskId = activeRun?.task_id || `chat:${chatId}`;
    setResettingCliSession(true);
    try {
      await workApi.resetAcpSession(targetTaskId);
      onToast?.(t(isDesktopWorker(boundCliWorker) && !isHarnessApp(boundCliWorker) ? "cli.peerReleased" : "cli.resetDone"), "done");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setResettingCliSession(false);
    }
  }, [activeRun?.task_id, boundCliWorker, onToast, resettingCliSession, selectedSessionId, session?.id, t]);

  const replyActivity = useMemo(() => {
    if (isDraftingNew || isV1Terminal || waitingForReports) return null;
    if (activeCliTurn && activeCliTurn.state === "running") {
      const elapsed = Math.max(0, Math.floor((nowMs - activeCliTurn.started_at) / 1000));
      const elapsedLabel = formatCliElapsed(t, elapsed);
      const act = activeCliTurn.activity?.trim() || t("cli.executing");
      return `${activeCliTurn.worker_name} · ${act} (${elapsedLabel})`;
    }
    if (activeRun) {
      if (
        hasOwnApproval ||
        activeRun.state === "waiting_approval" ||
        activeRun.state === "needs_recovery"
      ) {
        return null;
      }
      if (activeRun.rest_until) return null;
      if (activeRun.state === "queued") {
        return t("activity.waitingReply");
      }
      if (activeRun.state === "waiting_workers") {
        return t("activity.waitingAgents");
      }
      if (activeRun.state === "running") {
        const progress = modelProgressText(state?.activity, t);
        if (progress) return progress;
        const startedAt = modelStartedAt ?? activeRun.started_at ?? activeRun.created_at;
        if (startedAt) {
          const startedSec = startedAt > 1_000_000_000_000 ? startedAt / 1000 : startedAt;
          const seconds = Math.max(0, Math.floor(nowMs / 1000 - startedSec));
          if (boundCliWorker) {
            return `${t("cli.workerRunning", { name: boundCliWorker.name })} (${seconds}s)`;
          }
          return seconds >= 15
            ? t("activity.thinkingElapsed", { seconds })
            : t("activity.thinking");
        }
        return boundCliWorker ? t("cli.workerRunning", { name: boundCliWorker.name }) : t("activity.thinking");
      }
      return null;
    }
    return computeReplyActivity(state, session, nowMs, t);
  }, [activeCliTurn, activeRun, boundCliWorker, isDraftingNew, isV1Terminal, waitingForReports, nowMs, hasOwnApproval, modelStartedAt, session, state, t]);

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

  const rawShowWaitingBubble = Boolean(
    !isV1Terminal &&
      replyActivity &&
      (!hasVisibleStreamingFinal || state?.activity?.context_stage || state?.activity?.retrying || state?.activity?.stalled)
  );
  const prevHadStreamingFinalRef = useRef(hasVisibleStreamingFinal);
  const [showWaitingBubble, setShowWaitingBubble] = useState(rawShowWaitingBubble);

  useEffect(() => {
    const hadStreaming = prevHadStreamingFinalRef.current;
    prevHadStreamingFinalRef.current = hasVisibleStreamingFinal;
    if (!rawShowWaitingBubble) {
      setShowWaitingBubble(false);
      return;
    }
    // Brief grace period right after a streaming bubble settles so normal turn completion
    // or rapid back-to-back streaming steps never flash a ghost WaitingBubble.
    const urgent = Boolean(state?.activity?.retrying || state?.activity?.stalled);
    if (hadStreaming && !hasVisibleStreamingFinal && !urgent) {
      const timer = window.setTimeout(() => {
        setShowWaitingBubble(true);
      }, 220);
      return () => window.clearTimeout(timer);
    }
    setShowWaitingBubble(true);
    return undefined;
  }, [
    hasVisibleStreamingFinal,
    rawShowWaitingBubble,
    state?.activity?.retrying,
    state?.activity?.stalled,
    streamKey,
  ]);

  const showRecoveryCard = !isDraftingNew && activeRun?.state === "needs_recovery";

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
    if (!searchOpen && document.activeElement instanceof HTMLElement) {
      searchOpener.current = document.activeElement;
    }
    searchJump.current = messageJump?.nonce;
    setSearchOpen(true);
    focusSearchInput();
  }, [focusSearchInput, searchOpen, messageJump?.nonce]);

  const closeSearchBar = useCallback(() => {
    setSearchOpen(false);
    const previous = searchOpener.current;
    searchOpener.current = null;
    if (previous?.isConnected && previous.getClientRects().length) previous.focus({ preventScroll: true });
  }, []);

  const toggleSearchBar = searchOpen ? closeSearchBar : openSearchBar;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!shortcutsEnabled || lightbox || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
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
        closeSearchBar();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [shortcutsEnabled, lightbox, openSearchBar, closeSearchBar, searchOpen]);

  // A deep link into this same conversation takes precedence over an old Find.
  const interruptedSearch = searchOpen && searchJump.current !== messageJump?.nonce;
  useLayoutEffect(() => {
    if (interruptedSearch) {
      setSearchOpen(false);
      setSearchQuery("");
      searchOpener.current = null;
    }
  }, [interruptedSearch]);
  const trimmedSearch = searchQuery.trim().toLowerCase();

  const { matches: matchedBlockIds, activeId: activeMatchBlockId, safeIndex: safeSearchIndex,
    displayedBlocks, excerpt, loading: searchLoading, error: searchError, retry: retrySearch,
    leaveExcerpt, locating, unavailable, paging } = useChatSearch(
    isDraftingNew ? null : selectedSessionId, searchOpen && !interruptedSearch ? trimmedSearch : "", searchIndex,
    state?.messages, conversationBlocks, hierarchyNav?.role === "coordinator" || hierarchyNav?.role === "manager",
    messageJump, historyRevision
  );

  const rangeBlocked = Boolean(session?.archived || isV1Active);
  const history = useHistoryRange({
    chatId: isDraftingNew ? null : selectedSessionId,
    historyRevision,
    onChange: onHistoryChange,
    blocked: rangeBlocked,
    escapeEnabled: shortcutsEnabled && !lightbox && !searchOpen && !headerMoreOpen,
    reportError: setLocalError,
  });
  const blockedHint = rangeBlocked
    ? session?.archived ? t("historyRange.archived") : t("historyRange.busy")
    : undefined;

  const branch = !history.active && !history.busy && !session?.acp_worker_id ? onBranch : undefined;

  const matchedBlockIdSet = useMemo(
    () => new Set(matchedBlockIds),
    [matchedBlockIds]
  );

  useEffect(() => {
    setSearchIndex(0);
  }, [trimmedSearch]);

  const [tailFollower] = useState(() => createTailFollower(
    () => {
      const el = scrollRef.current;
      if (!el || el.classList.contains("is-empty") || !stickToBottomRef.current || loadingOlderRef.current) return null;
      return el;
    },
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  ));
  const cancelAutoScrollGuard = tailFollower.cancel;

  useEffect(() => cancelAutoScrollGuard, [cancelAutoScrollGuard]);

  const scrollToBlock = useCallback((blockId: string, focus = false) => {
    const container = scrollRef.current;
    if (!container) return false;
    const nodes = container.querySelectorAll<HTMLElement>("[data-block-id]");
    for (const node of nodes) {
      if (node.getAttribute("data-block-id") === blockId) {
        cancelAutoScrollGuard();
        stickToBottomRef.current = false;
        const distance = Math.abs(node.getBoundingClientRect().top - container.getBoundingClientRect().top);
        node.scrollIntoView({
          behavior: focus || distance > container.clientHeight * 2 ||
            window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
          block: "center",
        });
        if (focus) {
          node.tabIndex = -1;
          node.focus({ preventScroll: true });
          if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            node.animate(
              [{ backgroundColor: "var(--brand-mint-dim)" }, { backgroundColor: "transparent" }],
              { duration: 1800, easing: "ease-out" }
            );
          }
        }
        return true;
      }
    }
    return false;
  }, [cancelAutoScrollGuard]);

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

  const showingWelcome = isEmptyView && displayedBlocks.length === 0;
  // A mounted chat can be behind a modal, showing a history excerpt or
  // miniature on the room wall. A receipt belongs to the actual scrollport.
  const markLatest = shortcutsEnabled && !showingWelcome && !searchOpen && !excerpt && !locating && !unavailable && !searchError &&
    !lightbox && !history.active && !headerMoreOpen && pendingRead?.chatId === selectedSessionId
    ? pendingRead : undefined;
  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !markLatest) return;
    let frame = 0, acknowledged = false;
    const check = () => {
      frame = 0;
      if (document.visibilityState !== "visible" || !document.hasFocus() ||
          viewport.clientHeight < 54 || viewport.closest("[inert], [hidden], .is-hidden") ||
          viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 8) return;
      const bounds = viewport.getBoundingClientRect();
      const lastLine = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.bottom - 20);
      if (!lastLine || !viewport.contains(lastLine)) return;
      acknowledged = true;
      markLatest.add(markLatest.chatId, markLatest.through);
    };
    const schedule = () => {
      if (!acknowledged && !frame) frame = requestAnimationFrame(check);
    };
    schedule();
    const observer = new ResizeObserver(schedule);
    observer.observe(viewport);
    viewport.addEventListener("scroll", schedule, { passive: true });
    viewport.addEventListener("scrollend", schedule);
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("focus", schedule);
    document.addEventListener("transitionend", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      viewport.removeEventListener("scroll", schedule);
      viewport.removeEventListener("scrollend", schedule);
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("focus", schedule);
      document.removeEventListener("transitionend", schedule);
    };
  }, [markLatest]);

  useLayoutEffect(() => {
    if (showingWelcome && scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [showingWelcome, selectedSessionId]);

  const scrollToBottom = useCallback((smooth = true) => {
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
    setHasNewBelow(false);
    tailFollower.follow(!smooth);
  }, [tailFollower]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.classList.contains("is-empty") || tailFollower.owns(el.scrollTop)) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    // A small deliberate upward scroll must also suspend following.
    const nearBottom = distance <= 8;
    if (!nearBottom) cancelAutoScrollGuard();
    stickToBottomRef.current = nearBottom;
    if (nearBottom) setHasNewBelow(false);
    setShowScrollBtn(!nearBottom && distance > 96);
  }, [cancelAutoScrollGuard, tailFollower]);

  // Never animate through old history, including when a chat finishes loading.
  useLayoutEffect(() => {
    cancelAutoScrollGuard();
    scrollToBottom(false);
    setSearchOpen(false);
    setSearchQuery("");
    setSearchIndex(0);
  }, [selectedSessionId, isDraftingNew, cancelAutoScrollGuard, scrollToBottom]);


  // Stick to bottom as messages stream or arrive, and flag new replies when scrolled up
  const lastMsg = state?.messages?.[state.messages.length - 1];
  const lastMsgStableId =
    lastMsg?.stable_key ||
    (lastMsg?.role === "user" && lastMsg.request_id
      ? `user-req:${lastMsg.request_id}`
      : lastMsg?.id || "");
  const replySignature = `${state?.messages?.length || 0}:${lastMsgStableId}:${lastMsg?.text?.length || 0}`;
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

  // React, Markdown, attachments and composer resizing can all move the bottom.
  // Observe actual geometry, not every text delta. The first page always snaps.
  useLayoutEffect(() => {
    const node = streamRef.current;
    const viewport = scrollRef.current;
    if (!node || !viewport || showingWelcome) return;
    tailFollower.follow(true);
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current && !loadingOlderRef.current) tailFollower.follow();
    });
    observer.observe(node);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [streamKey, showingWelcome, tailFollower]);


  const jumpedNonce = useRef(0);
  function jumpToLatest() {
    if (excerpt || locating || unavailable || searchError) {
      if (messageJump) jumpedNonce.current = messageJump.nonce;
      if (searchOpen) closeSearchBar();
      leaveExcerpt();
      scrollToBottom(false);
    } else {
      scrollToBottom(true);
    }
  }
  useEffect(() => {
    if (!messageJump || selectedSessionId !== messageJump.chatId ||
        jumpedNonce.current === messageJump.nonce) return;
    const frame = window.requestAnimationFrame(() => {
      if (scrollToBlock(`msg:${messageJump.seq}`, true)) jumpedNonce.current = messageJump.nonce;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [displayedBlocks, messageJump, scrollToBlock, selectedSessionId]);

  // Explicit user setting handlers
  const handleChangeModel = useCallback(
    (nextModel: string, option?: ComposerModel) => {
      // Use the clicked row's capability-filtered metadata, including for Default.
      const effort = option?.efforts.includes(selectedEffort) ? selectedEffort : "";
      const tier = v1ChatSettings?.service_tier ?? permissions.serviceTier ?? null;
      const serviceTier = option?.isChatgpt && tier && (
        !option.serviceTiers.length ||
        option.serviceTiers.some((item) => item.id.toLowerCase() === tier.toLowerCase())
      ) ? tier : null;

      void onChangeSettings({ model: nextModel, effort, serviceTier }).catch((err) => {
        setLocalError(err instanceof Error ? err.message : String(err));
      });
    },
    [onChangeSettings, permissions.serviceTier, selectedEffort, v1ChatSettings?.service_tier]
  );

  const handleChangeEffort = useCallback(
    (nextEffort: string) => {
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


  const handleSubmit = useCallback(
    async (payload: {
      text: string;
      attachments: ComposerAttachment[];
      input: Array<Record<string, unknown>>;
      injectedPrefix?: string;
      effortOverride?: string;
    }) => {
      if (isDraftingNew && !newTarget && !workspacePath) {
        const msg = t("chat.noWorkspaceError");
        setLocalError(msg);
        throw new Error(msg);
      }
      setLocalError("");
      scrollToBottom();
      lastUserSubmitAtRef.current = Date.now();
      primedStreamsRef.current.add(streamKey);
      try {
        await onSendMessage({
          ...payload,
          model: selectedModel,
          effort: payload.effortOverride ?? selectedEffort,
          taskIntensity,
          modelIntensity: modelIntensity || DEFAULT_MODEL_INTENSITY,
          taskPrecision: taskPrecision || DEFAULT_TASK_PRECISION,
          permissions,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (prevStreamKeyRef.current === streamKey) setLocalError(msg);
        throw err;
      }
    },
    [
      isDraftingNew,
      modelIntensity,
      newTarget,
      onSendMessage,
      permissions,
      scrollToBottom,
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
    if ((!onLoadOlderMessages && !excerpt) || loadingOlderMessages) return;
    const el = scrollRef.current;
    const prevHeight = el?.scrollHeight ?? 0;
    const prevTop = el?.scrollTop ?? 0;
    cancelAutoScrollGuard();
    stickToBottomRef.current = false;
    if (excerpt) await excerpt.earlier();
    else await onLoadOlderMessages?.();
    window.requestAnimationFrame(() => {
      const node = scrollRef.current;
      if (!node || prevHeight <= 0) return;
      const delta = node.scrollHeight - prevHeight;
      if (delta > 0) {
        node.scrollTop = prevTop + delta;
      }
    });
  }, [cancelAutoScrollGuard, loadingOlderMessages, onLoadOlderMessages, excerpt]);

  const handleOpenLightbox = useCallback((img: LightboxImage) => {
    setLightboxZoomed(false);
    setLightboxError("");
    setLightbox(img);
  }, []);

  const headerTitle = useMemo(() => {
    if (isDraftingNew) {
      if (newTarget?.kind === "project") return newTarget.label;
      return t(chatMode === "quick" ? "v1.quickTitle" : "chat.defaultTitle");
    }
    if (session?.scope === "global") {
      return coordinatorName?.trim() || session.title || t("sidebar.globalSubwake");
    }
    return session?.title || t("chat.defaultTitle");
  }, [chatMode, coordinatorName, isDraftingNew, newTarget, session?.scope, session?.title, t]);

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
      if (activeRun.rest_until && isV1RunActive(activeRun.state)) return t("chat.persistentResting");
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
    return newDraftKey(chatMode === "quick", newTarget);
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

  const exportRequest = useRef<AbortController | null>(null);
  useEffect(() => () => { exportRequest.current?.abort(); }, [session?.id, historyRevision]);
  const handleExportMarkdown = useCallback(async () => {
    if (exporting || !session?.id) return;
    const controller = new AbortController();
    exportRequest.current = controller;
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

      const history = await loadChatExport(session.id, controller.signal);
      if (controller.signal.aborted) return;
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
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      setLocalError(msg);
      onToast?.(msg, "error");
    } finally {
      if (exportRequest.current === controller) {
        exportRequest.current = null;
        setExporting(false);
      }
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
  const sessionError = !isDraftingNew && !(showRecoveryCard &&
    session?.error === "backend stopped during a tool call; confirm its effects before retrying")
    ? session?.error : null;

  // Stable visual key for user (optimistic -> input -> persisted) and assistant
  // (live stream -> persisted msg) promotions so React keeps the exact same DOM node
  // and plays the entrance animation only once.
  const getBlockStableKey = useCallback(
    (block: (typeof conversationBlocks)[number]): string => {
      if (block.kind === "process") return block.id;
      if (block.message.stable_key) {
        return block.message.stable_key;
      }
      // An excerpt can render before the normal page. Give both the
      // committed stream's key so exchanging them preserves the focused row.
      if (block.message.role === "assistant" && block.message.seq != null) {
        return settledStreamKeys?.get(block.message.seq) ?? block.message.id;
      }
      if (block.message.role === "user" && block.message.request_id) {
        return `user-req:${block.message.request_id}`;
      }
      return block.message.id;
    },
    [settledStreamKeys]
  );

  const getBlockMaxSeq = useCallback(
    (block: (typeof conversationBlocks)[number]): number | null => {
      if (block.kind === "message") {
        return typeof block.message.seq === "number" ? block.message.seq : null;
      }
      let maxSeq: number | null = null;
      for (const msg of block.messages) {
        if (typeof msg.seq === "number" && (maxSeq === null || msg.seq > maxSeq)) {
          maxSeq = msg.seq;
        }
      }
      return maxSeq;
    },
    []
  );

  // Track newly sent / received message blocks per session so live messages animate
  // smoothly without replaying animations when switching chats or loading older history.
  const blockEnterAnims = useMemo(() => {
    const result = new Map<string, "send" | "receive" | "process">();
    const seen = seenBlocksByStreamRef.current.get(streamKey);
    const maxSeenSeq = maxSeenSeqByStreamRef.current.get(streamKey);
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
      const blockSeq = getBlockMaxSeq(block);
      const isOlderPrepended =
        blockSeq !== null && maxSeenSeq !== undefined && blockSeq <= maxSeenSeq;
      const isNewLive =
        (isPrimed || recentFirstSend) &&
        !isOlderPrepended &&
        (!seen || !seen.has(stableKey));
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
  }, [conversationBlocks, getBlockMaxSeq, getBlockStableKey, streamKey]);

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
    let nextMaxSeq = maxSeenSeqByStreamRef.current.get(streamKey);
    for (const block of conversationBlocks) {
      const stableKey = getBlockStableKey(block);
      seen.add(stableKey);
      const seq = getBlockMaxSeq(block);
      if (seq !== null && (nextMaxSeq === undefined || seq > nextMaxSeq)) {
        nextMaxSeq = seq;
      }
    }
    if (nextMaxSeq !== undefined) {
      maxSeenSeqByStreamRef.current.set(streamKey, nextMaxSeq);
    }
    if (conversationBlocks.length > 0) {
      primedStreamsRef.current.add(streamKey);
    }
  }, [blockEnterAnims, conversationBlocks, getBlockMaxSeq, getBlockStableKey, streamKey]);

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
    if (!onBack || !shortcutsEnabled || lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === "ArrowLeft") {
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        onBack();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hierarchyNav?.onNavigateParent, shortcutsEnabled, lightbox]);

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

      void attachDroppedFiles(draftKey, files, t)
        .then((applied) => {
          if (applied.notice) {
            flashDropNotice(applied.notice);
          }
        })
        .catch(() => {
          setLocalError(t("chat.attachmentReadError"));
        });
    },
    [draftKey, flashDropNotice, t]
  );

  return (
    <main
      className={cn(
        "cy-chat-workspace",
        "cy-chat-bubbles",
        "has-codex-header",
        paneDragging && "is-file-dragging",
        workConversation && "cy-coordinator-conversation"
      )}
      onDragEnter={session?.archived || history.active ? undefined : handlePaneDragEnter}
      onDragOver={session?.archived || history.active ? undefined : handlePaneDragOver}
      onDragLeave={handlePaneDragLeave}
      onDrop={session?.archived || history.active ? undefined : handlePaneDrop}
    >
      <header className="cy-chat-header cy-chat-header-codex">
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
          {boundCliWorker || activeCliTurn ? (
            <button
              type="button"
              className={cn(
                "cy-pill cy-chat-cli-pill",
                activeCliTurn?.state === "running" && "is-running"
              )}
              onClick={() => onOpenCliWorkers?.()}
              title={t("cli.manageWorker", { name: boundCliWorker?.name || activeCliTurn?.worker_name })}
            >
              {activeCliTurn?.state === "running" ? (
                <span className="cy-status-dot is-breathing" data-tone="done" aria-hidden="true" />
              ) : (
                isDesktopWorker(boundCliWorker) ? <IconMonitor size={11} /> : <IconTerminal size={11} />
              )}
              <span>{boundCliWorker?.name || activeCliTurn?.worker_name}</span>
            </button>
          ) : null}
          {headerStatusText &&
          effectiveStatusTone !== "done" &&
          effectiveStatusTone !== "idle" ? (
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
                    (workspaceActivity.runningCount > 0 || effectiveStatusTone === "active") &&
                      "is-breathing"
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

        <div className="cy-chat-header-actions cy-chat-header-actions-codex">
          {workConversation?.actions}
          {headerActions}
          {!isDraftingNew &&
          session &&
          session.id !== "top" && !session.archived && !session.is_responsibility &&
          session.scope !== "global" &&
          hierarchyNav?.role !== "worker" ? (
            <ChatQqBridgePopover
              key={session.id}
              chatId={session.id}
              projectId={session.project_id}
              isManager={Boolean(session.project_id && hierarchyNav?.role === "manager")}
              chatTitle={
                hierarchyNav?.projectLabel &&
                session.title &&
                session.title !== hierarchyNav.projectLabel
                  ? `${hierarchyNav.projectLabel} · ${session.title}`
                  : session.title || hierarchyNav?.projectLabel || t("chat.projectChat")
              }
              refreshNonce={qqBridgeRefreshNonce}
              onOpenQqSettings={onOpenQqBridgeSettings}
              onToast={onToast}
            />
          ) : null}
          {!isDraftingNew && session ? (
            <>
              <div className="cy-chat-more-wrap" ref={headerMoreRef}>
                <button
                  type="button"
                  className={cn(
                    "cy-chat-hdr-btn",
                    headerMoreOpen && "is-active"
                  )}
                  onClick={() => {
                    if (!headerMoreOpen && history.available) void history.reload();
                    setHeaderMoreOpen((v) => !v);
                  }}
                  title={t("chat.moreActions")}
                  aria-label={t("chat.moreActions")}
                  aria-haspopup="menu"
                  aria-expanded={headerMoreOpen}
                >
                  <IconMore size={16} />
                </button>
                {moreMenu.shown && (
                  <div className="cy-chat-more-menu" role="menu" {...moreMenu.closingProps}>
                    <button
                      type="button"
                      className="cy-chat-more-item"
                      role="menuitem"
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        toggleSearchBar();
                      }}
                    >
                      <IconSearch size={14} />
                      <span>{t("chat.searchInChat")}</span>
                      <kbd className="cy-chat-more-kbd">Ctrl+F</kbd>
                    </button>
                    <button
                      type="button"
                      className="cy-chat-more-item"
                      role="menuitem"
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        onOpenSummary(session);
                      }}
                    >
                      <IconSummary size={14} />
                      <span>{t("sidebar.summaryTitle")}</span>
                    </button>
                    <button
                      type="button"
                      className="cy-chat-more-item"
                      role="menuitem"
                      disabled={exporting}
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        void handleExportMarkdown();
                      }}
                    >
                      <IconShare size={14} />
                      <span>{t("chat.exportMarkdown")}</span>
                    </button>
                    {branch && lastMsg?.branchable && lastMsg.seq && (
                      <button type="button" className="cy-chat-more-item" role="menuitem"
                        onClick={() => { setHeaderMoreOpen(false); branch(lastMsg); }}>
                        <IconGitBranch size={14} />
                        <span>{t("chat.branchFromHere")}</span>
                      </button>
                    )}
                    {history.available && !history.active && <>
                      <button type="button" className="cy-chat-more-item" role="menuitem"
                        disabled={rangeBlocked || history.busy}
                        title={blockedHint}
                        onClick={() => { setHeaderMoreOpen(false); history.begin(); }}>
                        <IconTrash size={14} />
                        <span>{t("historyRange.menu")}</span>
                      </button>
                      {history.undo && (
                        <button type="button" className="cy-chat-more-item" role="menuitem"
                          title={blockedHint || t("historyRange.summary", { messages: history.undo.message_count, tools: history.undo.tool_count })}
                          disabled={rangeBlocked || history.busy}
                          onClick={() => { setHeaderMoreOpen(false); void history.submit("undo"); }}>
                          <IconUndo size={14} />
                          <span>{t("historyRange.undoMenu")}</span>
                        </button>
                      )}
                    </>}
                    <div className="cy-chat-more-sep" role="separator" />
                    <button
                      type="button"
                      className="cy-chat-more-item"
                      role="menuitem"
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        onOpenModels();
                      }}
                    >
                      <IconCpu size={14} />
                      <span>{t("sidebar.modelsAndConnections")}</span>
                    </button>
                  </div>
                )}
              </div>

              <button
                type="button"
                className="cy-chat-hdr-btn"
                disabled={exporting}
                onClick={() => void handleExportMarkdown()}
                title={t("chat.exportMarkdown")}
                aria-label={t("chat.exportMarkdown")}
              >
                <IconShare size={15.5} />
              </button>
            </>
          ) : null}

          <button
            type="button"
            data-inspector-toggle="true"
            className={cn(
              "cy-chat-hdr-btn",
              asideMode !== "collapsed" && "is-active",
              workspaceActivity.runningCount > 0 && "has-live"
            )}
            onClick={() =>
              onToggleAside ? onToggleAside() : onShowAside()
            }
            title={
              asideMode === "collapsed"
                ? t("chat.showWorkspace")
                : t("chat.hideWorkspace")
            }
            aria-label={t("chat.toggleWorkspace")}
            aria-pressed={asideMode !== "collapsed"}
          >
            <IconSidebarRight size={15.5} />
            {workspaceActivity.runningCount > 0 && (
              <span
                className="cy-chat-hdr-live-dot"
                aria-hidden="true"
              />
            )}
          </button>
        </div>
      </header>

      {activeError || sessionError ? (
        <div className="cy-chat-banners">
          {activeError && sessionError !== activeError ? (
            <div className="cy-alert" role="alert">
              <div className="cy-alert-content">
                <IconAlert size={15} />
                <span>{formatRunError(t, activeError)}</span>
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
          {session && sessionError ? (
            <div className="cy-alert cy-alert-warn" role="status">
              <div className="cy-alert-content">
                <IconAlert size={15} />
                <span>{formatRunError(t, sessionError)}</span>
              </div>
              {boundCliWorker ? (
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={resettingCliSession}
                  onClick={() => void handleResetBoundCliSession()}
                  title={t(isDesktopWorker(boundCliWorker) && !isHarnessApp(boundCliWorker) ? "cli.releaseHelp" : "cli.resetHint")}
                >
                  <IconRefresh size={12} className={cn(resettingCliSession && "cy-spin")} />
                  <span>{t(isDesktopWorker(boundCliWorker) && !isHarnessApp(boundCliWorker) ? "cli.releasePeer" : "cli.resetSession")}</span>
                </button>
              ) : onRetryModel && activeRun?.state === "failed" && activeRun.chat_id === session.id ? (
                <ModelRetryButton
                  key={`${activeRun.id}:${activeRun.updated_at}:${historyRevision}`}
                  runId={activeRun.id}
                  onRetry={async (seq) => {
                    setLocalError("");
                    onClearError();
                    await onRetryModel(activeRun, seq, selectedModel, selectedEffort);
                  }}
                  onError={setLocalError}
                />
              ) : null}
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
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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

        {!searchOpen && (locating || unavailable || searchError) && (
          <div className="cy-chat-search-bar cy-chat-jump-state" role="status">
            <span>{t(locating ? "history.locating" : unavailable ? "history.sourceUnavailable" : "history.sourceError")}</span>
            {searchError && <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" onClick={retrySearch}>
              {t("common.retry")}
            </button>}
            <button type="button" className="cy-chat-search-btn" onClick={jumpToLatest} aria-label={t("app.close")}>
              <IconX size={13}/>
            </button>
          </div>
        )}
        <div
          ref={scrollRef}
          className={cn("cy-chat-scroll", showingWelcome && "is-empty")}
          onScroll={handleScroll}
          onWheel={(event) => {
            if (!event.deltaY || event.ctrlKey) return;
            cancelAutoScrollGuard();
            if (event.deltaY < 0 && event.currentTarget.scrollTop > 0) stickToBottomRef.current = false;
          }}
          onTouchStart={cancelAutoScrollGuard}
          onPointerDown={cancelAutoScrollGuard}
        >
          {showingWelcome ? (
            workConversation ? (
              <section className="cy-coordinator-welcome">
                <h2>
                  {coordinatorName?.trim()
                    ? t("chat.emptyTitleNamed", { name: coordinatorName.trim() })
                    : t("workChat.welcome")}
                </h2>
                <div className="cy-coordinator-actions">
                  {!projects?.length && onPickNewChatProject && (
                    <button type="button" className="cy-btn cy-btn-sm" onClick={onPickNewChatProject}>
                      <IconFolder size={14} />{t("chat.addProject")}
                    </button>
                  )}
                  {workConversation.onPlanInChat && (
                    <button type="button" className="cy-btn cy-btn-sm" onClick={workConversation.onPlanInChat}>
                      <IconCalendar size={14} />{t("workChat.begin")}
                    </button>
                  )}
                </div>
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
              {isDraftingNew && enabledCliWorkers.length > 0 && (onChangeV1Settings || onStartCliChat) ? (
                <div className="cy-empty-cli-bar">
                  <span className="cy-empty-cli-label">
                    <IconTerminal size={12} />
                    <span>{t("cli.quickStart")}</span>
                  </span>
                  <div className="cy-empty-cli-pills">
                    {enabledCliWorkers.slice(0, 6).map((worker) => {
                      const selected = v1ChatSettings?.acp_worker_id === worker.id;
                      const blocked = isDesktopWorker(worker) && !selected && requiresReadOnly(v1ChatSettings);
                      return (
                        <button
                          key={worker.id}
                          type="button"
                          className={cn("cy-empty-cli-pill", selected && "is-selected")}
                          disabled={blocked}
                          title={blocked ? t("cli.desktopReadOnly") : isDesktopWorker(worker)
                            ? t(isHarnessApp(worker) ? "cli.appLaunch" : isHarnessWorker(worker) ? "cli.directLaunch" : "cli.desktopLaunch") : undefined}
                          onClick={() => {
                            if (onChangeV1Settings && v1ChatSettings) {
                              void onChangeV1Settings({
                                ...v1ChatSettings,
                                agent_mode: "subwake",
                                acp_worker_id: selected ? null : worker.id,
                                acp_model: null, acp_effort: null,
                              });
                            } else if (onStartCliChat) {
                              void onStartCliChat({
                                workerId: worker.id,
                                workerName: worker.name,
                                projectId: newTarget?.kind === "project" ? newTarget.projectId ?? null : null,
                                projectRoot: newTarget?.kind === "project" ? newTarget.cwd ?? null : null,
                                projectLabel: newTarget?.kind === "project" ? newTarget.label ?? null : null,
                              });
                            }
                          }}
                        >
                          <IconPlay size={10} />
                          <span>{worker.name}</span>
                        </button>
                      );
                    })}
                    {onOpenCliWorkers ? (
                      <button
                        type="button"
                        className="cy-empty-cli-pill is-manage"
                        onClick={onOpenCliWorkers}
                      >
                        <span>{t("cli.manageTasks")}</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}
              <div className="cy-empty-tips">
                <button type="button" className="cy-empty-tip-card" onClick={onOpenModels}>
                  <span className="cy-empty-tip-icon" aria-hidden="true"><IconCpu size={16} /></span>
                  <span className="cy-empty-tip-title">{t("chat.emptyTip1Title")}</span>
                  <span className="cy-empty-tip-desc">{t("chat.emptyTip1Desc")}</span>
                </button>
                {onOpenCliWorkers && <button type="button" className="cy-empty-tip-card" onClick={onOpenCliWorkers}>
                  <span className="cy-empty-tip-icon" aria-hidden="true"><IconTerminal size={16} /></span>
                  <span className="cy-empty-tip-title">{t("chat.emptyTip2Title")}</span>
                  <span className="cy-empty-tip-desc">{t("chat.emptyTip2Desc")}</span>
                </button>}
                {chatMode === "quick" && onOpenImportChats ? (
                  <button type="button" className="cy-empty-tip-card" onClick={onOpenImportChats}>
                    <span className="cy-empty-tip-icon is-mint" aria-hidden="true"><IconDownload size={16} /></span>
                    <span className="cy-empty-tip-title">{t("v1.harnessTabChats")}</span>
                    <span className="cy-empty-tip-desc">{t("chat.importFromDisk")}</span>
                  </button>
                ) : (
                  <button type="button" className="cy-empty-tip-card" onClick={onShowAside}>
                    <span className="cy-empty-tip-icon is-mint" aria-hidden="true"><IconLayers size={16} /></span>
                    <span className="cy-empty-tip-title">{t("chat.emptyTip3Title")}</span>
                    <span className="cy-empty-tip-desc">{t("chat.emptyTip3Desc")}</span>
                  </button>
                )}
              </div>
            </section>
          ) : (
            <div
              key={streamKey}
              ref={streamRef}
              className={cn("cy-chat-stream", streamSwitching && "is-switching")}
              onAnimationEnd={
                streamSwitching
                  ? (e) => {
                      if (e.target === e.currentTarget) setStreamSwitching(false);
                    }
                  : undefined
              }
            >
              {!isDraftingNew && (excerpt ? excerpt.hasEarlier : hasOlderMessages && onLoadOlderMessages && !(searchOpen && trimmedSearch)) ? (
                <div style={{ display: "flex", justifyContent: "center", padding: "6px 0 12px" }}>
                  <button
                    type="button"
                    className="cy-btn cy-btn-ghost cy-btn-sm"
                    disabled={loadingOlderMessages || paging}
                    onClick={() => void handleLoadOlderClick()}
                  >
                    {loadingOlderMessages || paging ? <IconRefresh size={12} className="cy-spin" /> : null}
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
                return displayedBlocks.map((block, index) => {
                  const gap = excerpt && excerpt.hasGap && index === excerpt.gapIndex ? excerpt : null;
                  if (gap) lastDividerTimestamp = null;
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
                  const reminder = workConversation?.reminders && block.kind === "message"
                    && block.message.tool_name === "manage_commitment"
                    ? readCommitmentCard(block.message.tool_output) : null;
                  const content = block.kind === "process" ? (
                    <ProcessGroupItem
                      blockId={block.id}
                      onPreviewArtifact={onOpenArtifactPreview}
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
                  ) : reminder && workConversation?.reminders ? (
                    <div data-block-id={key} className={cn(isSearchMatch && "cy-proposal-search-match", isSearchActive && "is-active")}>
                      <ReminderCard initial={reminder} controls={workConversation.reminders} inline />
                    </div>
                  ) : proposal && workConversation ? (
                    <div data-block-id={key} className={cn(isSearchMatch && "cy-proposal-search-match", isSearchActive && "is-active")}>
                      {workConversation.renderProposal(proposal, Math.round(block.message.created * 1000))}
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
                        onBranch={branch}
                        onSelectRange={history.available && !rangeBlocked && !history.active ? history.begin : undefined}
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
                        <MessageReceiptRow
                          inputState={block.message.input_state}
                          status={block.message.status}
                          isNew={enterAnim === "send"}
                        />
                      ) : null}
                      {block.message.role === "user" && typeof block.message.seq === "number"
                        ? renderGoalReceipt?.(block.message.seq)
                        : null}
                    </>
                  );
                  return (
                    <React.Fragment key={stableKey}>
                      {gap && (
                        <div className="cy-history-gap" role="group" aria-label={t("history.skippedContext")}>
                          <span>{gap.gap === null ? t("history.skippedContext") : t("history.skippedBlocks", { count: gap.gap })}</span>
                          <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm" disabled={paging} onClick={gap.later}>
                            {t("history.showNext")}
                          </button>
                        </div>
                      )}
                      {showDivider && typeof blockTimestamp === "number" ? (
                        <TimeDivider timestamp={blockTimestamp} />
                      ) : null}
                      {history.active
                        ? <RangeRow control={history} block={block}>{content}</RangeRow>
                        : content}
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

              {rawShowWaitingBubble && showWaitingBubble && replyActivity ? (
                <WaitingBubble label={replyActivity} />
              ) : null}
            </div>
          )}
        </div>

        {showScrollBtn || hasNewBelow || excerpt ? (
          <button
            type="button"
            className={cn("cy-scroll-bottom-btn", hasNewBelow && "has-new")}
            onClick={jumpToLatest}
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
        <div className={cn("cy-composer-dock-inner", history.active && "is-selecting-history")}>
          <HistoryBar control={history} />
          {showRecoveryCard && (
            <ToolRecoveryCard key={activeRun.id} runId={activeRun.id} onRun={onRecoveredRun} />
          )}

          {state?.activity?.tool_progress?.length ? (
            <div className="cy-live-tools" role="status" aria-live="polite">
              {state.activity.tool_progress.map((item) => {
                const phase = item.phase === "reconnecting" ? t("activity.toolReconnecting")
                  : item.phase === "input_required" ? t("activity.toolInput")
                  : item.phase === "timeout" ? t("activity.toolTimeout")
                  : t("cli.executing");
                const reading = item.progress !== undefined && item.total && item.total > 0
                  ? Math.round(Math.max(0, Math.min(1, item.progress / item.total)) * 100) : null;
                return (
                  <div className="cy-chat-cli-live-bar" key={item.id}>
                    <span className="cy-status-dot is-breathing" data-tone={item.phase === "input_required" ? "warn" : "active"} />
                    <strong className="cy-chat-cli-live-name" title={item.name}>{item.name}</strong>
                    <span className="cy-chat-cli-live-step" title={item.message}>
                      {phase}{item.message ? ` · ${item.message}` : ""}
                    </span>
                    {reading !== null && <span>{reading}%</span>}
                  </div>
                );
              })}
            </div>
          ) : null}
          {activeCliTurn && activeCliTurn.state === "running" ? (
            <div className="cy-chat-cli-live-bar" role="status" aria-live="polite">
              <span className="cy-status-dot is-breathing" data-tone="done" aria-hidden="true" />
              <div className="cy-chat-cli-live-copy">
                <div className="cy-chat-cli-live-top">
                  <strong className="cy-chat-cli-live-name">{activeCliTurn.worker_name}</strong>
                  <span className="cy-chat-cli-live-step">{activeCliTurn.activity || t("cli.executing")}</span>
                </div>
                <div className="cy-chat-cli-live-meta">
                  <span>
                    {t("cli.elapsed", { duration: formatCliElapsed(t, (nowMs - activeCliTurn.started_at) / 1000) })}
                  </span>
                  <span>·</span>
                  <span>
                    {(() => {
                      const idle = Math.max(0, Math.floor((nowMs - activeCliTurn.last_activity_at) / 1000));
                      return idle < 5 ? t("cli.fresh") : t("cli.lastOutput", { duration: formatCliElapsed(t, idle) });
                    })()}
                  </span>
                  {activeCliTurn.step_count > 0 ? (
                    <>
                      <span>·</span>
                      <span>{t("cli.steps", { n: activeCliTurn.step_count })}</span>
                    </>
                  ) : null}
                </div>
              </div>
              {activeRun && onCancelRun ? (
                <button
                  type="button"
                  className="cy-btn cy-btn-sm cy-btn-danger"
                  onClick={() => void handleCancelRun(activeRun.id)}
                >
                  <IconStop size={11} />
                  <span>{t("cli.cancel")}</span>
                </button>
              ) : null}
            </div>
          ) : null}

          {dropNotice ? (
            <div className="cy-chat-drop-toast" role="status">
              <IconCheck size={13} />
              <span>{dropNotice}</span>
            </div>
          ) : null}

          {!isDraftingNew && isV1Active && activeRun && activeRun.chat_id === session?.id &&
            !activeRun.cancel_requested && <PersistentStatus key={activeRun.id} run={activeRun} onError={setLocalError} />}
          {workConversation?.replyBanner}
          {session?.archived && !isDraftingNew ? (
            <div className="cy-composer-gate">
              <p className="cy-composer-gate-text" role="status">{t("chat.archivedReadOnly")}</p>
              {onUnarchive && (
                <button type="button" className="cy-btn cy-btn-primary"
                  onClick={() => void onUnarchive(session.id)}>
                  {t("v1.quickUnarchive")}
                </button>
              )}
            </div>
          ) : <Composer
            mode="coordinator"
            interactionActive={shortcutsEnabled && !lightbox && !searchOpen && !headerMoreOpen}
            onOpenPreview={onOpenArtifactPreview}
            variant="dot"
            isTopCoordinator={
              !isDraftingNew &&
              (session?.id === "top" ||
                selectedSessionId === "top" ||
                session?.scope === "global")
            }
            historyRevision={historyRevision}
            contextChatId={isDraftingNew ? undefined : session?.id || selectedSessionId || undefined}
            contextProjectId={isDraftingNew ? undefined : session?.project_id ?? undefined}
            draftKey={draftKey}
            connections={connections}
            models={state?.models || []}
            selectedModel={selectedModel}
            modelDefault={modelDefault}
            selectedEffort={selectedEffort}
            taskIntensity={taskIntensity}
            modelIntensity={modelIntensity}
            taskPrecision={taskPrecision}
            showTaskIntensity={showTaskIntensity}
            permissions={permissions}
            newChatTarget={newTarget}
            showNewChatBanner={Boolean(newTarget)}
            projects={projects}
            onChangeNewChatTarget={onChangeNewChatTarget && ((target) => {
              onChangeNewChatTarget(target);
              focusDraft(newDraftKey(chatMode === "quick", target));
            })}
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
            queuedBehindDecision={showRecoveryCard || activeRun?.state === "waiting_approval"}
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
            supportsProjectHooks={supportsProjectHooks}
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
            promptInjectionSettings={promptInjectionSettings}
            onOpenPromptInjectionSettings={onOpenPromptInjectionSettings}
            onChangePermissions={handleChangePermissions}
            onOpenModels={onOpenModels}
            onOpenCliWorkers={onOpenCliWorkers}
            onSubmit={handleSubmit}
          />}
        </div>
      </div>

      {paneDragging ? (
        <div className="cy-chat-drop-overlay" aria-hidden="true">
          <div className="cy-chat-drop-card">
            <span className="cy-chat-drop-icon">
              <IconFolderOpen size={26} />
            </span>
            <div className="cy-chat-drop-title">{t("chat.dropFilesHere")}</div>
            <div className="cy-chat-drop-sub">{t("chat.dropFileTypes")}</div>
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
                <SaveAttachmentButton fileId={lightbox.fileId} name={lightbox.name} variant="preview"
                  onError={setLightboxError} onSaved={() => setLightboxError("")} />
                {(lightbox.path || lightbox.fileId) && [false, true].map(reveal => {
                  const label = t(reveal ? "chat.attachmentRevealFile" : "chat.attachmentOpenFile");
                  return (
                    <button key={String(reveal)} type="button" className="cy-icon-btn"
                      title={label} aria-label={label} onClick={async () => {
                        setLightboxError("");
                        try {
                          if (lightbox.fileId) await v1Api.openFile(lightbox.fileId, reveal);
                          else if (lightbox.path) await desktopBridge.openPathSafe(lightbox.path, reveal);
                        } catch (error) {
                          setLightboxError(error instanceof Error ? error.message : String(error));
                        }
                      }}>
                      {reveal ? <IconFolderOpen size={16}/> : <IconExternalLink size={16}/>}
                    </button>
                  );
                })}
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
            {lightboxError && <div role="alert" className="cy-alert">{lightboxError}</div>}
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
