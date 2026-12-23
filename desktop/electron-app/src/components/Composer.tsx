import { useRoomDisclosure, useSmoothPresence } from "../lib/useRoomDisclosure";
import { useDictation } from "../lib/useDictation";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useI18n } from "../i18n";
import { ContextMeter } from "./ContextMeter";
import { DraftAttachments } from "./DraftAttachments";
import { getComposerDraft } from "../lib/composerDraft";
import { positionComposerPopup } from "../lib/composerPopup";
import {
  applyDroppedFilesToDraft,
  MAX_ATTACHMENTS_PER_MESSAGE,
  isExternalFileDrag,
  attachDroppedFiles,
} from "../lib/droppedFiles";
import {
  basename,
  cn,
  normalizePath,
} from "../lib/format";
import { desktopBridge, hasDesktopBridge, makeRequestId } from "../lib/ipc";
import {
  INTENSITY_PRESETS,
  getModelIntensityMeta,
  getTaskPrecisionMeta,
  normalizeModelIntensity,
  normalizeTaskPrecision,
  pairToLegacyIntensity,
} from "../lib/intensity";
import { normalizeChatgptServiceTier } from "../lib/v1Adapters";
import { ModelFilter } from "./ModelFilter";
import { catalogSearch } from "../lib/catalogSearch";
import { composerModelCatalog, inheritedModelEffort, type ChatModelDefault, type ComposerModel } from "../lib/modelSelection";
import { workApi } from "../lib/responsibilities";
import { v1Api } from "../lib/v1Client";
import { detectMentionAtCursor, insertFileMention, matchedPathIndices, type MentionTrigger } from "../lib/projectMentions";
import { ExternalModelControls } from "./ExternalModelControls";
import { InfinityMark, PersistentToggle } from "./PersistentMode";
import { persistentCommand, previousEffort, rememberEffort } from "../lib/persistentMode";
import { desktopPeers, desktopTextValid, isDesktopWorker, isHarnessApp, isHarnessWorker, requiresReadOnly } from "../lib/desktopWorkers";
import { DesktopHistoryButton } from "./DesktopHarnessBrowser";
import { CustomSelect } from "./CustomSelect";
import { ComposerPromptInjectionPopover } from "./ComposerPromptInjectionPopover";
import { ChatExtensions } from "./ChatExtensions";
import { ProjectHookPermission } from "./pages/ProjectHookPermission";
import { IntensitySliders } from "./IntensitySliders";
import { PermissionMatrix } from "./PermissionMatrix";
import { summarizeActivePromptInjection } from "../lib/promptInjection";
import type {
  ComposerAttachment,
  MediaPreview,
  LocalProject,
  ModelConnections,
  ModelIntensity,
  NativeFuzzyFileMatch,
  NativeModel,
  NewChatTarget,
  PermissionSelection,
  TaskIntensity,
  TaskPrecision,
  V1AcpWorker,
  V1ChatPromptInjection,
  V1ChatSettings,
  V1ExtensionsCatalog,
  V1GlobalPermissionPatch,
  V1GlobalPermissions,
  V1PromptInjectionSettings,
  V1Role,
  V1ServiceTierOption,
} from "../types/protocol";
import {
  IconBot,
  IconChat,
  IconCheck,
  IconChevronDown,
  IconCpu,
  IconFile,
  IconFileCode,
  IconFolder,
  IconFolderPlus,
  IconGauge,
  IconMic,
  IconMicOff,
  IconMonitor,
  IconPaperclip,
  IconPlus,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconSend,
  IconShield,
  IconSliders,
  IconSparkles,
  IconStop,
  IconTerminal,
  IconX,
  IconZap,
} from "./Icons";

export interface ComposerInstalledPlugin {
  id: string;
  name: string;
  displayName?: string;
}

export interface ComposerPrefill {
  text: string;
  nonce: number;
}

export interface ComposerProps {
  mode: "coordinator" | "history" | "codex";
  interactionActive?: boolean;
  variant?: "default" | "dot";
  isTopCoordinator?: boolean;
  draftKey: string;
  onOpenPreview: (preview: MediaPreview) => void;
  contextChatId?: string;
  contextProjectId?: string;
  historyRevision?: number;
  disabled?: boolean;
  sending?: boolean;
  connections: ModelConnections | null;
  models: NativeModel[];
  selectedModel: string;
  modelDefault?: ChatModelDefault;
  selectedEffort: string;
  taskIntensity: TaskIntensity;
  modelIntensity?: ModelIntensity;
  taskPrecision?: TaskPrecision;
  showTaskIntensity?: boolean;
  permissions: PermissionSelection;
  newChatTarget?: NewChatTarget | null;
  showNewChatBanner?: boolean;
  projects?: LocalProject[];
  onChangeNewChatTarget?: (target: NewChatTarget) => void;
  onPickNewChatProject?: () => Promise<void> | void;
  workspaceLabel?: string;
  workspaceRoot?: string;
  installedPlugins?: ComposerInstalledPlugin[];
  placeholderOverride?: string;
  isRunning?: boolean;
  queuedBehindDecision?: boolean;
  prefill?: ComposerPrefill | null;
  onConsumePrefill?: () => void;
  onInterrupt?: () => void;
  onChangeModel: (model: string, option?: ComposerModel) => void;
  onChangeEffort: (effort: string) => void;
  onChangeServiceTier?: (tier: string | null) => void;
  onChangeIntensity?: (intensity: TaskIntensity) => void;
  onChangeModelIntensity?: (intensity: ModelIntensity) => void;
  onChangeTaskPrecision?: (precision: TaskPrecision) => void;
  onChangeIntensityPair?: (modelIntensity: ModelIntensity, taskPrecision: TaskPrecision) => void;
  onOpenIntensitySettings?: () => void;
  promptInjectionSettings?: V1PromptInjectionSettings | null;
  onOpenPromptInjectionSettings?: () => void;
  onChangePermissions?: (perm: PermissionSelection) => void;
  onOpenModels?: () => void;
  onOpenCliWorkers?: () => void;
  v1ChatSettings?: V1ChatSettings | null;
  globalPermissions?: V1GlobalPermissions | null;
  onChangeGlobalPermissions?: (patch: V1GlobalPermissionPatch) => void;
  v1Roles?: V1Role[];
  v1Extensions?: V1ExtensionsCatalog | null;
  supportsProjectHooks?: boolean;
  globalCoordinator?: boolean;
  onChangeV1Settings?: (settings: V1ChatSettings) => Promise<void> | void;
  onSubmit: (payload: {
    text: string;
    attachments: ComposerAttachment[];
    input: Array<Record<string, unknown>>;
    injectedPrefix?: string;
    effortOverride?: string;
  }) => Promise<void>;
}

type PopoverKind =
  | "harness"
  | "model"
  | "effort"
  | "speed"
  | "intensity"
  | "permissions"
  | "target"
  | "promptInjection"
  | null;


// Require an explicit selection when several projects or providers match.
function pickListOption(
  event: React.KeyboardEvent<HTMLInputElement>, list: HTMLElement | null,
  activeId: string | undefined, highlight: (id: string) => void, filtering: boolean,
): boolean {
  if (event.nativeEvent.isComposing || event.keyCode === 229 ||
      !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return false;
  event.preventDefault();
  event.stopPropagation();
  const options = Array.from(list?.querySelectorAll<HTMLButtonElement>(
    'button[role="option"]:enabled'
  ) ?? []);
  if (!options.length) return false;
  const active = options.findIndex((option) => option.id === activeId);
  if (event.key === "Enter") {
    const option = active >= 0 ? options[active] : filtering && options.length === 1 ? options[0] : null;
    option?.click();
    return !!option;
  }
  const next = event.key === "ArrowDown" ? (active + 1) % options.length
    : active <= 0 ? options.length - 1 : active - 1;
  highlight(options[next].id);
  options[next].scrollIntoView({ block: "nearest" });
  return false;
}


const CODE_EXT_RE =
  /\.(tsx?|jsx?|mjs|cjs|rs|py|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|css|scss|less|html?|vue|svelte|json|toml|ya?ml|sql|sh|ps1|bat|md|mdx)$/i;
const MENTION_DEBOUNCE_MS = 140;

const CANONICAL_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

const SANDBOX_MODES: Array<{
  value: PermissionSelection["sandboxMode"];
  labelKey: string;
}> = [
  { value: "readOnly", labelKey: "chat.permReadOnly" },
  { value: "workspaceWrite", labelKey: "chat.permWorkspaceWrite" },
  { value: "dangerFullAccess", labelKey: "chat.permFullAccess" },
];

const APPROVAL_POLICIES: Array<{
  value: PermissionSelection["approvalPolicy"];
  labelKey: string;
}> = [
  { value: "untrusted", labelKey: "chat.approvalUntrusted" },
  { value: "on-request", labelKey: "chat.approvalOnRequest" },
  { value: "never", labelKey: "chat.approvalNever" },
];

const APPROVAL_REVIEWERS: Array<{
  value: NonNullable<PermissionSelection["approvalsReviewer"]>;
  labelKey: string;
}> = [
  { value: "user", labelKey: "chat.reviewerUser" },
  { value: "guardian_subagent", labelKey: "chat.reviewerGuardian" },
  { value: "auto_review", labelKey: "chat.reviewerAuto" },
];

const SERVICE_TIERS: Array<{
  value: "" | "fast" | "flex";
  labelKey: string;
}> = [
  { value: "", labelKey: "chat.serviceTierDefault" },
  { value: "fast", labelKey: "chat.serviceTierFast" },
  { value: "flex", labelKey: "chat.serviceTierFlex" },
];


function mergePrefillText(current: string, incoming: string): string {
  if (!current.trim()) {
    return incoming;
  }
  const cleanCurrent = current.replace(/\n+$/, "");
  const cleanIncoming = incoming.replace(/^\n+/, "");
  if (cleanIncoming.startsWith("> ") && !cleanCurrent.trimStart().startsWith("> ")) {
    return `${cleanIncoming.replace(/\n+$/, "")}\n\n${cleanCurrent.replace(/^\n+/, "")}`;
  }
  return `${cleanCurrent}\n\n${cleanIncoming}`;
}


function isAbsoluteFilePath(p: string): boolean {
  return /^(?:[a-zA-Z]:[\\/]|\/|\\\\)/.test(p);
}

function normalizeMentionPaths(
  match: NativeFuzzyFileMatch,
  fallbackRoot?: string
): { relativePath: string; resolvedPath: string; indicesUsable: boolean } {
  const rawPath = (match.path || "").trim();
  const root = (match.root || fallbackRoot || "").trim();
  const normalizedRoot = root.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  let normalizedPath = rawPath.replace(/\\/g, "/");
  let strippedPrefix = false;

  if (normalizedRoot && normalizedPath.toLowerCase().startsWith(normalizedRoot.toLowerCase() + "/")) {
    normalizedPath = normalizedPath.slice(normalizedRoot.length + 1);
    strippedPrefix = true;
  }

  const relativePath = normalizedPath.replace(/^\.\//, "") || match.file_name || rawPath;
  let resolvedPath = rawPath || relativePath;
  if (root && !isAbsoluteFilePath(resolvedPath)) {
    const sep = root.includes("\\") ? "\\" : "/";
    const cleanRoot = root.replace(/[\\/]+$/, "");
    const cleanRel = relativePath.replace(/^[\\/]+/, "").replace(/\//g, sep);
    resolvedPath = `${cleanRoot}${sep}${cleanRel}`;
  }

  return {
    relativePath,
    resolvedPath,
    indicesUsable: !strippedPrefix && normalizedPath === rawPath.replace(/\\/g, "/"),
  };
}

function renderHighlightedPath(
  displayPath: string,
  indices: number[] | null | undefined,
  usable: boolean
): React.ReactNode {
  if (!usable || !indices || indices.length === 0) {
    return displayPath;
  }
  const chars = Array.from(displayPath);
  const hitSet = new Set<number>();
  for (const idx of indices) {
    if (idx >= 0 && idx < chars.length) {
      hitSet.add(idx);
    }
  }
  if (hitSet.size === 0) return displayPath;

  const nodes: React.ReactNode[] = [];
  let buffer = "";
  let inHit = false;
  let segmentKey = 0;

  for (let i = 0; i < chars.length; i += 1) {
    const isHit = hitSet.has(i);
    if (isHit !== inHit) {
      if (buffer) {
        nodes.push(
          inHit ? (
            <mark key={segmentKey++} className="cy-mention-highlight">
              {buffer}
            </mark>
          ) : (
            <React.Fragment key={segmentKey++}>{buffer}</React.Fragment>
          )
        );
      }
      buffer = chars[i];
      inHit = isHit;
    } else {
      buffer += chars[i];
    }
  }
  if (buffer) {
    nodes.push(
      inHit ? (
        <mark key={segmentKey++} className="cy-mention-highlight">
          {buffer}
        </mark>
      ) : (
        <React.Fragment key={segmentKey++}>{buffer}</React.Fragment>
      )
    );
  }
  return nodes;
}

export function Composer(props: ComposerProps) {
  return <DraftComposer key={props.draftKey} {...props} />;
}

function DraftComposer({
  mode,
  interactionActive = true,
  variant = "default",
  isTopCoordinator = false,
  draftKey,
  onOpenPreview,
  contextChatId,
  contextProjectId,
  historyRevision,
  disabled = false,
  sending = false,
  connections,
  models,
  selectedModel,
  modelDefault,
  selectedEffort,
  taskIntensity,
  modelIntensity,
  taskPrecision,
  showTaskIntensity = true,
  permissions,
  newChatTarget,
  showNewChatBanner = false,
  projects,
  onChangeNewChatTarget,
  onPickNewChatProject,
  workspaceLabel,
  workspaceRoot,
  installedPlugins,
  placeholderOverride,
  isRunning = false,
  queuedBehindDecision = false,
  prefill,
  onConsumePrefill,
  onInterrupt,
  onChangeModel,
  onChangeEffort,
  onChangeServiceTier,
  onChangeIntensity,
  onChangeModelIntensity,
  onChangeTaskPrecision,
  onChangeIntensityPair,
  onOpenIntensitySettings,
  promptInjectionSettings = null,
  onOpenPromptInjectionSettings,
  onChangePermissions,
  onOpenModels,
  onOpenCliWorkers,
  v1ChatSettings,
  globalPermissions,
  onChangeGlobalPermissions,
  v1Roles,
  v1Extensions,
  supportsProjectHooks,
  globalCoordinator = false,
  onChangeV1Settings,
  onSubmit,
}: ComposerProps) {
  const { t, locale } = useI18n();
  const store = getComposerDraft(draftKey);
  const { content, sending: localSending, reading, storageError, oneShotPrefix } = useSyncExternalStore(store.subscribe, store.snapshot);
  const { text, attachments, mentions } = content;
  const { setText, setAttachments, setOneShotPrefix } = store;
  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const { shown: paintedMenu, closingProps } = useRoomDisclosure(openMenu);
  const isDot = variant === "dot";
  const [dotToolsOpen, setDotToolsOpen] = useState(false);
  const dotTools = useSmoothPresence(isDot && dotToolsOpen ? true : null);
  const [targetSearch, setTargetSearch] = useState("");
  const [focused, setFocused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dropHint, setDropHint] = useState("");
  const devModeEnabled = Boolean(promptInjectionSettings?.developer_mode);
  const prefixPreview = useMemo(() => {
    if (!devModeEnabled) return "";
    const text = oneShotPrefix.trim();
    return text.length > 240 ? text.slice(0, 240) + "…" : text;
  }, [devModeEnabled, oneShotPrefix]);

  const injectionSummary = useMemo(
    () =>
      summarizeActivePromptInjection(
        promptInjectionSettings,
        v1ChatSettings?.prompt_injection,
        oneShotPrefix
      ),
    [oneShotPrefix, promptInjectionSettings, v1ChatSettings?.prompt_injection]
  );

  useEffect(() => {
    if (!devModeEnabled && openMenu === "promptInjection") {
      setOpenMenu(null);
    }
  }, [devModeEnabled, openMenu]);

  // @file mention autocomplete state
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null);
  const [mentionDismissedKey, setMentionDismissedKey] = useState<string | null>(null);
  const [mentionMatches, setMentionMatches] = useState<NativeFuzzyFileMatch[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionHasResult, setMentionHasResult] = useState(false);
  const [mentionError, setMentionError] = useState(false);
  const [mentionTruncated, setMentionTruncated] = useState(false);
  const mentionListId = React.useId();
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0);

  const {
    supported: voiceSupported, listening: isListening, hint: voiceHint,
    status: voiceStatus, toggle: toggleVoice, stop: stopVoice,
  } = useDictation(store, interactionActive && !disabled && !sending && !localSending);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mentionListRef = useRef<HTMLDivElement | null>(null);
  const targetSearchInputRef = useRef<HTMLInputElement | null>(null);
  const targetListRef = useRef<HTMLDivElement | null>(null);
  const targetListId = React.useId();
  const [highlightedTarget, setHighlightedTarget] = useState<string>();
  const composingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const textRef = useRef<string>(text);
  textRef.current = text;
  const lastPrefillNonceRef = useRef<number | null>(null);
  const prefillRafRef = useRef<number | null>(null);
  const dropHintTimerRef = useRef<number | null>(null);

  const effectiveWorkspaceRoot = useMemo(() => {
    const direct = workspaceRoot?.trim();
    if (direct) return direct;
    if (newChatTarget?.kind === "project" && newChatTarget.cwd?.trim()) {
      return newChatTarget.cwd.trim();
    }
    return "";
  }, [newChatTarget, workspaceRoot]);

  const mentionProjectId = newChatTarget?.kind === "project" && newChatTarget.projectId
    ? newChatTarget.projectId
    : contextProjectId && effectiveWorkspaceRoot ? contextProjectId
    : projects?.find((p) => effectiveWorkspaceRoot && normalizePath(p.cwd) === normalizePath(effectiveWorkspaceRoot))?.id;
  const mentionQuery = mentionTrigger?.query ?? "";
  const mentionKey = mentionTrigger ? `${mentionTrigger.start}:${mentionTrigger.query}` : null;
  const mentionActive = Boolean(
    mentionProjectId &&
      mentionTrigger &&
      mentionKey !== mentionDismissedKey &&
      !disabled
  );
  const showMentionPopover = Boolean(
    mentionActive && (mentionLoading || mentionHasResult || mentionError)
  );


  const flashDropHint = useCallback((message: string) => {
    if (!message) return;
    setDropHint(message);
    if (dropHintTimerRef.current !== null) {
      window.clearTimeout(dropHintTimerRef.current);
    }
    dropHintTimerRef.current = window.setTimeout(() => {
      setDropHint("");
      dropHintTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (dropHintTimerRef.current !== null) {
        window.clearTimeout(dropHintTimerRef.current);
      }
      if (prefillRafRef.current !== null) {
        window.cancelAnimationFrame(prefillRafRef.current);
      }
    };
  }, []);

  // Apply explicit prefill payloads (Skill handoff, Quote Message, Review Git Changes)
  useEffect(() => {
    if (!prefill || !prefill.text) return;
    if (prefill.nonce === lastPrefillNonceRef.current) return;

    lastPrefillNonceRef.current = prefill.nonce;
    const nextText = mergePrefillText(textRef.current, prefill.text);
    textRef.current = nextText;
    setText(nextText);
    setOpenMenu(null);
    setMentionTrigger(null);
    onConsumePrefill?.();

    if (prefillRafRef.current !== null) {
      window.cancelAnimationFrame(prefillRafRef.current);
    }
    prefillRafRef.current = window.requestAnimationFrame(() => {
      prefillRafRef.current = null;
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const end = nextText.length;
      el.setSelectionRange(end, end);
      el.scrollTop = el.scrollHeight;
    });
  }, [setText, onConsumePrefill, prefill]);

  // Auto-grow textarea height smoothly without spurious single-line scrollbars
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const minHeight = isDot ? 34 : 42;
    const workspace = el.closest<HTMLElement>(".cy-chat-workspace");
    let width = -1;
    let height = -1;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const available = workspace?.clientHeight || window.innerHeight;
      if (el.offsetWidth === width && available === height) return;
      width = el.offsetWidth;
      height = available;
      const maxHeight = Math.min(220, Math.max(78, Math.floor(available * 0.32)));
      el.style.overflowY = "hidden";
      el.style.height = `${minHeight}px`;
      if (!text) return;
      const measured = el.scrollHeight;
      el.style.height = `${Math.max(minHeight, Math.min(measured, maxHeight))}px`;
      el.style.overflowY = measured > maxHeight ? "auto" : "hidden";
    };
    measure();
    // Measure after layout. Resizing the textarea synchronously in its own
    // observer also invalidates the parent message stream in the same frame.
    const observer = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(measure);
    });
    observer.observe(el);
    if (workspace) observer.observe(workspace);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [text, draftKey, isDot]);

  useEffect(() => {
    setDotToolsOpen(false);
  }, [draftKey]);

  // Deduplicate & sort registered projects for target project switcher
  const sortedProjects = useMemo(() => {
    if (!projects || projects.length === 0) return [];
    const seen = new Set<string>();
    const unique: LocalProject[] = [];
    for (const p of projects) {
      const key = normalizePath(p.cwd);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      unique.push(p);
    }
    unique.sort((a, b) => {
      const aName = (a.label || basename(a.cwd) || a.cwd).toLowerCase();
      const bName = (b.label || basename(b.cwd) || b.cwd).toLowerCase();
      return aName.localeCompare(bName);
    });
    return unique;
  }, [projects]);

  const showTargetSearch = sortedProjects.length > 5;
  const filteringTarget = showTargetSearch && Boolean(targetSearch.trim());
  const filterTargets = (query: string) => {
    setHighlightedTarget(undefined);
    setTargetSearch(query);
    if (targetListRef.current) targetListRef.current.scrollTop = 0;
  };

  const filteredProjects = useMemo(() => {
    const q = showTargetSearch ? targetSearch.trim().toLowerCase() : "";
    if (!q) return sortedProjects;
    return sortedProjects.filter((p) => {
      const label = (p.label || basename(p.cwd)).toLowerCase();
      return label.includes(q) || p.cwd.toLowerCase().includes(q);
    });
  }, [sortedProjects, targetSearch, showTargetSearch]);

  // Reset target search whenever target popover closes, and auto-focus search input when opened
  useEffect(() => {
    if (openMenu !== "target") {
      setTargetSearch("");
      setHighlightedTarget(undefined);
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      targetSearchInputRef.current?.focus({ preventScroll: true });
      targetListRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [openMenu, showTargetSearch]);

  useLayoutEffect(() => {
    if (!shellRef.current || !paintedMenu) return;
    return positionComposerPopup(shellRef.current,
      `[data-cy-popover="${paintedMenu}"] > :is(.cy-target-popover, .cy-popover-menu)`);
  }, [paintedMenu]);
  useLayoutEffect(() => {
    if (!shellRef.current || !showMentionPopover) return;
    return positionComposerPopup(shellRef.current, ".cy-mention-popover");
  }, [showMentionPopover]);

  // Close popovers, dot tools tray & mention menu on outside click, Escape, or window blur
  useEffect(() => {
    if (!openMenu && !showMentionPopover && !dotToolsOpen) return;
    if (!interactionActive) {
      setOpenMenu(null);
      setDotToolsOpen(false);
      if (showMentionPopover && mentionKey) setMentionDismissedKey(mentionKey);
      return;
    }
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      const el = target instanceof Element ? target : target?.parentElement ?? null;
      if (openMenu) {
        const insideActive = el?.closest(`[data-cy-popover="${openMenu}"]`);
        if (!insideActive) {
          setOpenMenu(null);
        }
      } else if (dotToolsOpen) {
        const insidePopover = Boolean(el?.closest("[data-cy-popover]"));
        if (!insidePopover && shellRef.current && target && !shellRef.current.contains(target)) {
          setDotToolsOpen(false);
        }
      }
      if (showMentionPopover && mentionKey) {
        if (shellRef.current && target && !shellRef.current.contains(target)) {
          setMentionDismissedKey(mentionKey);
        }
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (composingRef.current || event.isComposing || event.defaultPrevented || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        if (showMentionPopover && mentionKey) {
          setMentionDismissedKey(mentionKey);
        } else if (openMenu) {
          shellRef.current?.querySelector<HTMLButtonElement>(
            `[data-cy-popover="${openMenu}"] > button`
          )?.focus({ preventScroll: true });
          setOpenMenu(null);
        } else if (dotToolsOpen) {
          shellRef.current?.querySelector<HTMLButtonElement>(".cy-composer-dot-tune")?.focus({ preventScroll: true });
          setDotToolsOpen(false);
        }
      }
    };
    const handleWindowBlur = () => {
      setOpenMenu(null);
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [dotToolsOpen, interactionActive, mentionKey, openMenu, showMentionPopover]);

  // A stale response must never select a path for a different cursor or workspace.
  useEffect(() => {
    setMentionMatches([]);
    setMentionHasResult(false);
    setMentionTruncated(false);
    setMentionError(false);
    setMentionActiveIndex(0);
    if (!mentionActive || !mentionProjectId || !hasDesktopBridge()) {
      setMentionLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setMentionLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const { files, truncated } = await v1Api.projectFileMatches(mentionProjectId, mentionQuery, contextChatId, signal);
        if (signal.aborted) return;
        setMentionMatches(files.map((file) => ({
          path: file, root: effectiveWorkspaceRoot, match_type: "file",
          score: 0, file_name: basename(file), indices: matchedPathIndices(file, mentionQuery),
        })));
        setMentionTruncated(truncated);
        setMentionHasResult(true);
      } catch {
        if (!signal.aborted) setMentionError(true);
      } finally {
        if (!signal.aborted) setMentionLoading(false);
      }
    }, MENTION_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [contextChatId, effectiveWorkspaceRoot, mentionActive, mentionProjectId, mentionQuery]);

  // Keep active mention item scrolled into view during keyboard navigation
  useEffect(() => {
    if (!showMentionPopover || !mentionListRef.current) return;
    const activeEl = mentionListRef.current.querySelector<HTMLElement>(
      `[data-mention-index="${mentionActiveIndex}"]`
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [mentionActiveIndex, showMentionPopover]);

  const syncMentionFromElement = useCallback(
    (value: string, cursorPos: number | null | undefined) => {
      if (!effectiveWorkspaceRoot || typeof cursorPos !== "number") {
        setMentionTrigger(null);
        return;
      }
      const detected = detectMentionAtCursor(value, cursorPos);
      setMentionTrigger(detected);
      if (!detected) {
        setMentionDismissedKey(null);
      }
    },
    [effectiveWorkspaceRoot]
  );

  const handleSelectMention = useCallback(
    (match: NativeFuzzyFileMatch) => {
      if (!mentionTrigger) return;
      const { relativePath, resolvedPath } = normalizeMentionPaths(
        match,
        effectiveWorkspaceRoot
      );
      const { text: nextText, cursor: nextCursor } = insertFileMention(text, mentionTrigger, relativePath);

      store.addMention({
        name: match.file_name || relativePath.split("/").pop() || relativePath,
        path: resolvedPath,
        relativePath,
      });

      setText(nextText);
      setMentionTrigger(null);
      setMentionDismissedKey(null);
      setMentionMatches([]);
      setMentionHasResult(false);
      setMentionActiveIndex(0);

      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCursor, nextCursor);
        }
      });
    },
    [effectiveWorkspaceRoot, mentionTrigger, text]
  );

  const catalog = useMemo(() => composerModelCatalog(models, connections), [models, connections]);
  const modelOptions = catalog.options;
  const modelReference = selectedModel && selectedModel !== "subwake-unconfigured" ? selectedModel : null;
  const defaultModelOption = modelDefault?.unresolved ? undefined
    : modelDefault?.id ? modelOptions.find((entry) => entry.id === modelDefault.id) : catalog.resolve(null);
  const defaultSource = modelDefault?.unresolved ? t("chat.roleModelUnmapped")
    : modelDefault?.source === "role" ? t("chat.modelRoleDefault")
    : modelDefault?.source === "lead" ? t("chat.modelLeadDefault") : t("chat.modelDefault");
  const activeModelOption = modelReference ? catalog.resolve(modelReference) : defaultModelOption;
  const inheritedEffort = inheritedModelEffort(modelDefault, activeModelOption?.id, activeModelOption?.efforts ?? []);
  const displayedEffort = selectedEffort || inheritedEffort;
  const persistentMode = displayedEffort === "persistent";
  const persistentLevels = activeModelOption?.efforts ?? [];
  const persistentKey = (contextChatId || draftKey) + "|native|" + activeModelOption?.id;
  const sourceLabel = (option: ComposerModel) => option.isChatgpt
    ? t("models.sourceChatgpt")
    : [t("models.sourceApi"), option.providerName].filter(Boolean).join(" · ");
  const modelTitle = (option: ComposerModel) => [
    option.label, option.model !== option.label && option.model, sourceLabel(option),
  ].filter(Boolean).join(" · ");

  const contextModel = models.find((m) => m.id === activeModelOption?.id);
  const contextMeter = !v1ChatSettings?.acp_worker_id && contextChatId && contextModel?.contextTokens ? (
    <ContextMeter key={`${contextChatId}:${v1ChatSettings?.agent_mode || ""}:${historyRevision ?? 0}`} chatId={contextChatId} modelId={contextModel.id}
      windowTokens={contextModel.contextTokens} />
  ) : null;
  const defaultLabel = [defaultSource, defaultModelOption?.label].filter(Boolean).join(" · ");
  const activeModelLabel = modelReference
    ? activeModelOption?.label || t("models.unavailableModel", { id: modelReference })
    : defaultLabel;

  // Dynamically compute supported reasoning efforts for current model
  const supportedEfforts = useMemo(() => {
    const raw = new Set<string>(activeModelOption?.efforts || []);
    if (selectedEffort) raw.add(selectedEffort);
    raw.delete("persistent");
    const ordered: string[] = [];
    for (const level of CANONICAL_EFFORTS) {
      if (raw.has(level)) {
        ordered.push(level);
        raw.delete(level);
      }
    }
    for (const extra of raw) {
      ordered.push(extra);
    }
    return ordered;
  }, [activeModelOption, selectedEffort]);

  const activeModelIntensity = useMemo(
    () => normalizeModelIntensity(modelIntensity ?? v1ChatSettings?.model_intensity),
    [modelIntensity, v1ChatSettings?.model_intensity]
  );

  const activeTaskPrecision = useMemo(
    () => normalizeTaskPrecision(taskPrecision ?? v1ChatSettings?.task_precision),
    [taskPrecision, v1ChatSettings?.task_precision]
  );

  const activeModelIntensityMeta = useMemo(
    () => getModelIntensityMeta(activeModelIntensity),
    [activeModelIntensity]
  );

  const activeTaskPrecisionMeta = useMemo(
    () => getTaskPrecisionMeta(activeTaskPrecision),
    [activeTaskPrecision]
  );

  const handleSelectModelIntensity = useCallback(
    (next: ModelIntensity) => {
      if (onChangeModelIntensity) {
        onChangeModelIntensity(next);
      } else if (onChangeIntensityPair) {
        onChangeIntensityPair(next, activeTaskPrecision);
      } else {
        onChangeIntensity?.(pairToLegacyIntensity(next, activeTaskPrecision));
      }
    },
    [activeTaskPrecision, onChangeIntensity, onChangeIntensityPair, onChangeModelIntensity]
  );

  const handleSelectTaskPrecision = useCallback(
    (next: TaskPrecision) => {
      if (onChangeTaskPrecision) {
        onChangeTaskPrecision(next);
      } else if (onChangeIntensityPair) {
        onChangeIntensityPair(activeModelIntensity, next);
      } else {
        onChangeIntensity?.(pairToLegacyIntensity(activeModelIntensity, next));
      }
    },
    [activeModelIntensity, onChangeIntensity, onChangeIntensityPair, onChangeTaskPrecision]
  );

  const handleSelectIntensityPreset = useCallback(
    (nextModel: ModelIntensity, nextPrecision: TaskPrecision) => {
      if (onChangeIntensityPair) {
        onChangeIntensityPair(nextModel, nextPrecision);
      } else {
        onChangeModelIntensity?.(nextModel);
        onChangeTaskPrecision?.(nextPrecision);
        if (!onChangeModelIntensity && !onChangeTaskPrecision) {
          onChangeIntensity?.(pairToLegacyIntensity(nextModel, nextPrecision));
        }
      }
    },
    [onChangeIntensity, onChangeIntensityPair, onChangeModelIntensity, onChangeTaskPrecision]
  );

  // ChatGPT speed tier selector: shown and active ONLY when a ChatGPT model is selected/active
  const isChatgptModelActive = Boolean(activeModelOption?.isChatgpt);
  const chatgptSpeedTiers = useMemo<V1ServiceTierOption[]>(() => {
    if (!isChatgptModelActive) return [];
    const fromModel = activeModelOption?.serviceTiers || [];
    if (fromModel.length > 0) return fromModel;
    return [{ id: "priority", name: "Fast", description: null }];
  }, [activeModelOption, isChatgptModelActive]);

  const activeChatgptSpeedTier = useMemo(() => {
    if (!isChatgptModelActive) return "";
    const raw =
      v1ChatSettings?.service_tier !== undefined
        ? v1ChatSettings.service_tier
        : permissions.serviceTier ?? null;
    const norm = normalizeChatgptServiceTier(raw);
    if (!norm) return "";
    const matched = chatgptSpeedTiers.find(
      (tier) => tier.id.toLowerCase() === norm.toLowerCase()
    );
    return matched ? matched.id : "";
  }, [
    chatgptSpeedTiers,
    isChatgptModelActive,
    permissions.serviceTier,
    v1ChatSettings?.service_tier,
  ]);

  const activeSpeedTierLabel = useMemo(() => {
    if (!activeChatgptSpeedTier) return t("chat.speedTierStandard");
    const lower = activeChatgptSpeedTier.toLowerCase();
    if (lower === "priority" || lower === "fast") return t("chat.speedTierFastShort");
    if (lower === "ultrafast") return t("chat.speedTierUltrafastShort");
    const matched = chatgptSpeedTiers.find((tier) => tier.id === activeChatgptSpeedTier);
    return matched?.name || activeChatgptSpeedTier;
  }, [activeChatgptSpeedTier, chatgptSpeedTiers, t]);

  const handleSelectChatgptSpeedTier = useCallback(
    (nextTier: string | null) => {
      const normalized = normalizeChatgptServiceTier(nextTier);
      if (onChangeServiceTier) {
        onChangeServiceTier(normalized);
      } else if (v1ChatSettings && onChangeV1Settings) {
        void onChangeV1Settings({
          ...v1ChatSettings,
          service_tier: normalized,
        });
      } else {
        onChangePermissions?.({
          ...permissions,
          serviceTier: normalized,
        });
      }
      setOpenMenu(null);
    },
    [onChangePermissions, onChangeServiceTier, onChangeV1Settings, permissions, v1ChatSettings]
  );

  const isV1PermMode = Boolean(v1ChatSettings && onChangeV1Settings);
  const v1Permissions = globalPermissions?.permissions ?? v1ChatSettings?.permissions;
  const fullAccess = globalPermissions?.full_access;
  const supervisorId = globalPermissions?.supervisor_model_id;
  const permissionLabel = t(globalPermissions ? "v1.permGlobal" : "chat.permissionsLabel");

  const [cliWorkers, setCliWorkers] = useState<V1AcpWorker[]>([]);
  const [desktopTargets, setDesktopTargets] = useState<Map<string, string>>(new Map());
  const [peerOwners, setPeerOwners] = useState<Map<string, string>>(new Map());
  const [detectedCliCount, setDetectedCliCount] = useState(0);
  const historyCli = mode === "history" && Boolean(v1ChatSettings?.acp_worker_id);
  const loadCliWorkers = useCallback(() => {
    if ((!isV1PermMode && !historyCli) || !hasDesktopBridge()) return;
    void workApi
      .acpWorkers()
      .then((res) => {
        setCliWorkers((res?.items || []).filter((w) => w.enabled));
        setDesktopTargets(new Map((res?.detected || []).flatMap((d) =>
          desktopPeers(d).map((w) => [w.command, w.title || d.name] as const)
        )));
        setPeerOwners(new Map((res?.recent_sessions || []).map((s) => [s.worker_id, s.task_id])));
        setDetectedCliCount(
          (res?.detected || []).filter((d) => d.available).length
        );
      })
      .catch(() => {});
  }, [isV1PermMode, historyCli]);

  useEffect(() => {
    loadCliWorkers();
  }, [loadCliWorkers, v1ChatSettings?.acp_worker_id]);

  useEffect(() => {
    if (openMenu === "harness" && !isTopCoordinator) {
      loadCliWorkers();
    }
  }, [isTopCoordinator, loadCliWorkers, openMenu]);

  const activeCliWorker = useMemo(() => {
    const boundId = v1ChatSettings?.acp_worker_id;
    if (!boundId) return null;
    return cliWorkers.find((w) => w.id === boundId) || null;
  }, [cliWorkers, v1ChatSettings?.acp_worker_id]);
  const desktopBound = isDesktopWorker(activeCliWorker);
  const showChatRuntimeControls = !isTopCoordinator && isV1PermMode;
  const boundCliId = showChatRuntimeControls || historyCli ? v1ChatSettings?.acp_worker_id || null : null;
  const persistentSelected = boundCliId ? v1ChatSettings?.acp_effort === "persistent" : persistentMode;
  const [modelQuery, setModelQuery] = useState("");
  const [highlightedModel, setHighlightedModel] = useState<string>();
  const modelListId = React.useId();
  const modelListRef = useRef<HTMLDivElement>(null);
  const modelCount = modelOptions.length;
  const showModelFilter = modelCount >= 5 || Boolean(modelQuery);
  const filteringModels = Boolean(modelQuery.trim());
  const matchesModel = catalogSearch(modelQuery);
  const shownModels = filteringModels
    ? modelOptions.filter((option) => matchesModel(modelTitle(option)))
    : modelOptions;

  const filterModels = (query: string) => {
    setModelQuery(query);
    setHighlightedModel(undefined);
    const menu = modelListRef.current?.parentElement;
    if (menu) menu.scrollTop = 0;
  };
  useLayoutEffect(() => {
    if (openMenu !== "model") {
      setModelQuery("");
      setHighlightedModel(undefined);
    }
  }, [openMenu]);

  const onModelKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (pickListOption(event, modelListRef.current, highlightedModel, setHighlightedModel, filteringModels)) {
      textareaRef.current?.focus();
    }
  };

  const explicitArchBadge = showChatRuntimeControls && !boundCliId
    ? v1ChatSettings?.agent_mode === "codex" ? "Codex"
      : v1ChatSettings?.agent_mode === "subwake" ? "Subwake" : null
    : null;
  const selectionTitle = boundCliId
    ? t("cli.bound", { name: activeCliWorker?.name || boundCliId })
    : [
        !modelReference && defaultSource,
        activeModelOption ? modelTitle(activeModelOption) : modelReference && activeModelLabel,
        explicitArchBadge && `${t("cli.architecture")} · ${explicitArchBadge}`,
      ].filter(Boolean).join("  /  ");
  const stopLabel = desktopBound ? t("cli.stopWaiting") : mode === "coordinator" ? t("v1.cancelRun") : t("codex.stopTurn");

  const emitV1Settings = useCallback(
    (updater: (current: V1ChatSettings) => V1ChatSettings) => {
      if (!v1ChatSettings || !onChangeV1Settings) return;
      const base: V1ChatSettings = {
        ...v1ChatSettings,
        permissions: {
          ...v1ChatSettings.permissions,
          write: v1ChatSettings.permissions?.write ?? "ask",
          shell: v1ChatSettings.permissions?.shell ?? "ask",
          mcp: v1ChatSettings.permissions?.mcp ?? "ask",
        },
        skills: [...(v1ChatSettings.skills || [])],
        mcp_servers: [...(v1ChatSettings.mcp_servers || [])],
        plugins: [...(v1ChatSettings.plugins || [])],
      };
      void onChangeV1Settings(updater(base));
    },
    [onChangeV1Settings, v1ChatSettings]
  );

  const handleSaveChatPromptInjection = useCallback(
    (next: V1ChatPromptInjection) => {
      emitV1Settings((curr) => ({
        ...curr,
        prompt_injection: next,
      }));
    },
    [emitV1Settings]
  );


  const activeV1Role = useMemo(() => {
    if (!v1ChatSettings?.role_id || !v1Roles) return null;
    return v1Roles.find((r) => r.id === v1ChatSettings.role_id) || null;
  }, [v1ChatSettings?.role_id, v1Roles]);

  const v1ExtCount = useMemo(() => {
    if (!v1ChatSettings) return 0;
    return (
      (v1ChatSettings.skills?.length || 0) +
      (v1ChatSettings.mcp_servers?.length || 0) +
      (v1ChatSettings.plugins?.length || 0)
    );
  }, [v1ChatSettings]);

  const v1PermSummaryLabel = useMemo(() => {
    if (supervisorId) return t("v1.supervision");
    if (fullAccess) return t("chat.permFullAccess");
    if (!v1Permissions) return "";
    const p = v1Permissions;
    if (p.write === "allow" && p.shell === "allow" && p.mcp === "allow") {
      return t("v1.permAllow");
    }
    if (p.write === "deny" && p.shell === "deny" && p.mcp === "deny") {
      return t("v1.permDeny");
    }
    if (p.write === "ask" && p.shell === "ask" && p.mcp === "ask") {
      return t("v1.permAsk");
    }
    return permissionLabel;
  }, [fullAccess, permissionLabel, supervisorId, t, v1Permissions]);

  const activeSandboxLabel = useMemo(() => {
    if (isV1PermMode) return v1PermSummaryLabel;
    const match = SANDBOX_MODES.find((s) => s.value === permissions.sandboxMode);
    return match ? t(match.labelKey) : t("chat.permWorkspaceWrite");
  }, [isV1PermMode, permissions.sandboxMode, t, v1PermSummaryLabel]);

  const activeReviewer: NonNullable<PermissionSelection["approvalsReviewer"]> =
    permissions.approvalsReviewer || "user";
  const activeServiceTier: "" | "fast" | "flex" =
    permissions.serviceTier === "fast" || permissions.serviceTier === "flex"
      ? permissions.serviceTier
      : "";
  const disabledPluginSet = useMemo(
    () => new Set(permissions.disabledPluginIds || []),
    [permissions.disabledPluginIds]
  );
  const activeDisabledPluginCount = useMemo(() => {
    if (!installedPlugins || installedPlugins.length === 0) return 0;
    return installedPlugins.reduce(
      (count, plugin) => (disabledPluginSet.has(plugin.id) ? count + 1 : count),
      0
    );
  }, [disabledPluginSet, installedPlugins]);

  const isGuardianActive = !isV1PermMode && activeReviewer === "guardian_subagent";
  const isFastTierActive = !isV1PermMode && activeServiceTier === "fast";
  const hasPermBadges = isV1PermMode
    ? Boolean(activeV1Role) || v1ExtCount > 0
    : isGuardianActive || isFastTierActive || activeDisabledPluginCount > 0;

  const permTriggerTooltip = useMemo(() => {
    if (isV1PermMode && v1Permissions) {
      if (supervisorId) return [t("v1.supervision"), catalog.resolve(supervisorId)?.label, t("v1.supervisionHint")].filter(Boolean).join(" · ");
      if (fullAccess) return t("v1.fullAccessDescription");
      const p = v1Permissions;
      const parts = [
        permissionLabel,
        `${t("v1.permWrite")}: ${t(`v1.perm${p.write[0].toUpperCase()}${p.write.slice(1)}`)}`,
        `${t("v1.permShell")}: ${t(`v1.perm${p.shell[0].toUpperCase()}${p.shell.slice(1)}`)}`,
        `${t("v1.permMcp")}: ${t(`v1.perm${p.mcp[0].toUpperCase()}${p.mcp.slice(1)}`)}`,
      ];
      if (activeV1Role) {
        parts.push(`${t("v1.chatRoleLabel")}: ${activeV1Role.name}`);
      }
      return parts.join(" · ");
    }
    const parts = [t("chat.permissionsLabel"), activeSandboxLabel];
    const reviewerEntry = APPROVAL_REVIEWERS.find((r) => r.value === activeReviewer);
    if (reviewerEntry && activeReviewer !== "user") {
      parts.push(t(reviewerEntry.labelKey));
    }
    const tierEntry = SERVICE_TIERS.find((s) => s.value === activeServiceTier);
    if (tierEntry && activeServiceTier) {
      parts.push(t(tierEntry.labelKey));
    }
    if (activeDisabledPluginCount > 0) {
      parts.push(t("chat.pluginsDisabledCount", { count: activeDisabledPluginCount }));
    }
    return parts.join(" · ");
  }, [
    activeDisabledPluginCount,
    activeReviewer,
    activeSandboxLabel,
    activeServiceTier,
    activeV1Role,
    catalog,
    supervisorId,
    fullAccess,
    isV1PermMode,
    permissionLabel,
    t,
    v1Permissions,
  ]);

  const isBusy = sending || localSending;
  const isUnconfigured = mode === "coordinator" && !v1ChatSettings?.acp_worker_id && Boolean(connections &&
    (connections.probeCounts ? connections.probeCounts.configured === 0 : !connections.ready));
  const canSend =
    !disabled && !isListening &&
    !isBusy &&
    !isUnconfigured &&
    !reading &&
    attachments.length <= MAX_ATTACHMENTS_PER_MESSAGE &&
    attachments.every((item) => item.path || item.dataUrl) &&
    (text.trim().length > 0 || attachments.length > 0);

  const handlePickFiles = useCallback(async (replaceId?: string) => {
    if (disabled || isBusy) return;
    try {
      const result = await desktopBridge.pickFiles(replaceId ? {
        multiple: false, title: t("chat.attachmentReselect"),
      } : undefined);
      if (result.canceled || !result.files.length) return;
      const mapped: ComposerAttachment[] = result.files.map((file) => ({
        id: makeRequestId(),
        path: file.path,
        name: file.name,
        size: file.size,
        kind: file.isImage ? "image" : "file",
      }));
      const { notice } = applyDroppedFilesToDraft(draftKey, { attachments: mapped }, t, false, replaceId);
      if (notice) flashDropHint(notice);
      textareaRef.current?.focus();
    } catch {
      flashDropHint(t("chat.attachmentReadError"));
    }
  }, [disabled, draftKey, flashDropHint, isBusy, t]);

  const handleToggleVoice = () => {
    toggleVoice();
    if (isListening) textareaRef.current?.focus();
  };

  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) return;

      const files: File[] = [];
      let hasPlainText = false;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        } else if (item.kind === "string" && item.type === "text/plain") {
          hasPlainText = true;
        }
      }

      if (files.length === 0) return;
      if (!hasPlainText) {
        event.preventDefault();
      }

      void attachDroppedFiles(draftKey, files, t, true)
        .then(({ notice }) => {
          if (notice) flashDropHint(notice);
        })
        .catch(() => flashDropHint(t("chat.attachmentReadError")));
    },
    [draftKey, flashDropHint, t]
  );

  const handleDragEnter = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (disabled) return;
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setDragging(true);
    },
    [disabled]
  );

  const handleDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (disabled) return;
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    [disabled]
  );

  const handleDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (!isExternalFileDrag(event)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragging(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepthRef.current = 0;
      setDragging(false);
      if (disabled) return;

      const files = Array.from(event.dataTransfer?.files || []);
      if (files.length === 0) return;

      void attachDroppedFiles(draftKey, files, t)
        .then((applied) => {
          if (applied.notice) {
            flashDropHint(applied.notice);
          }
          textareaRef.current?.focus();
        })
        .catch(() => {
          flashDropHint(t("chat.attachmentReadError"));
        });
    },
    [disabled, draftKey, flashDropHint, t]
  );

  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const handleTogglePluginForTurn = useCallback(
    (pluginId: string) => {
      const nextDisabled = new Set(permissions.disabledPluginIds || []);
      if (nextDisabled.has(pluginId)) {
        nextDisabled.delete(pluginId);
      } else {
        nextDisabled.add(pluginId);
      }
      onChangePermissions?.({
        ...permissions,
        disabledPluginIds: Array.from(nextDisabled),
      });
    },
    [onChangePermissions, permissions]
  );

  const doSubmit = useCallback(async () => {
    if (stopVoice()) return;
    if (isUnconfigured && !disabled && !isBusy && (text.trim() || attachments.length)) {
      onOpenModels?.();
      return;
    }
    if (!canSend) return;
    if (desktopBound && (attachments.length || requiresReadOnly(v1ChatSettings))) {
      flashDropHint(t(attachments.length ? "cli.desktopTextOnly" : "cli.desktopReadOnly"));
      return;
    }
    if (desktopBound && !desktopTextValid(text)) {
      flashDropHint(t("cli.desktopPromptLimit"));
      return;
    }
    if (attachments.length && v1ChatSettings?.acp_worker_id) {
      if (!activeCliWorker?.enabled) {
        flashDropHint(t("chat.cliAttachmentsDisabled"));
        loadCliWorkers();
        return;
      }
      if (!window.confirm(t("chat.cliFilePrompt"))) return;
    } else if (contextModel?.imageInput === false && attachments.some((a) => a.kind === "image")) {
      if (!window.confirm(t("chat.imageAsFilePrompt"))) return;
    }

    const command = mode === "coordinator" && !v1ChatSettings?.acp_worker_id ? persistentCommand(text) : null;
    if (command) {
      if (command.enabled && !persistentLevels.includes("persistent")) {
        flashDropHint(t("chat.persistentUnsupported"));
        return;
      }
      if (command.enabled !== persistentMode) {
        if (command.enabled) rememberEffort(persistentKey, selectedEffort);
        onChangeEffort(command.enabled ? "persistent" : previousEffort(persistentKey, persistentLevels, inheritedEffort));
      }
      // A mode-only command never sends a message or consumes a draft attachment.
      if (!command.task) { setText(""); return; }
    }
    const trimmed = command?.task ?? text.trim();
    const effectiveText =
      trimmed || attachments.map((att) => att.name).join(", ");
    if (!effectiveText) return;

    const input: Array<Record<string, unknown>> = [
      { type: "text", text: effectiveText, text_elements: [] },
    ];

    if (mentions.size > 0) {
      const seenMentionPaths = new Set<string>();
      for (const [relPath, entry] of mentions) {
        if ((effectiveText.includes(`@${relPath}`) || effectiveText.includes(`@"${relPath}"`)) && !seenMentionPaths.has(entry.path)) {
          seenMentionPaths.add(entry.path);
          input.push({
            type: "mention",
            name: entry.name,
            path: entry.path,
          });
        }
      }
    }

    for (const att of attachments) {
      if (att.kind === "image" && att.path) {
        input.push({ type: "localImage", path: att.path });
      } else if (att.kind === "image" && att.dataUrl) {
        input.push({ type: "image", url: att.dataUrl });
      }
    }

    const currentAttachments = [...attachments];
    const activeOneShot = devModeEnabled ? oneShotPrefix.trim() : "";
    setOpenMenu(null);
    setMentionTrigger(null);
    setMentionDismissedKey(null);
    setMentionMatches([]);
    setMentionHasResult(false);
    if (!store.beginSend(content)) return;
    try {
      await onSubmit({
        text: effectiveText,
        attachments: currentAttachments,
        input,
        injectedPrefix: activeOneShot || undefined,
        effortOverride: command?.enabled ? "persistent" : undefined,
      });
      store.finishSend(content, true, devModeEnabled ? oneShotPrefix : undefined);
    } catch {
      store.finishSend(content, false);
    }
  }, [activeCliWorker, attachments, canSend, content, contextModel?.imageInput, devModeEnabled, flashDropHint,
    desktopBound, disabled, isBusy, isUnconfigured, loadCliWorkers, mentions, onOpenModels,
    mode, onChangeEffort, persistentKey, persistentLevels, persistentMode, inheritedEffort, selectedEffort, setText,
    onSubmit, oneShotPrefix, stopVoice, store, t, text, v1ChatSettings]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const isComposing =
        composingRef.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229;

      if (showMentionPopover && !isComposing) {
        if (mentionLoading && (event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
          event.preventDefault();
          return;
        }
        if (event.key === "ArrowDown" && mentionMatches.length > 0) {
          event.preventDefault();
          setMentionActiveIndex((prev) => (prev + 1) % mentionMatches.length);
          return;
        }
        if (event.key === "ArrowUp" && mentionMatches.length > 0) {
          event.preventDefault();
          setMentionActiveIndex(
            (prev) => (prev - 1 + mentionMatches.length) % mentionMatches.length
          );
          return;
        }
        if (
          ((event.key === "Tab" && !event.shiftKey) ||
            (event.key === "Enter" &&
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey)) &&
          mentionMatches.length > 0
        ) {
          event.preventDefault();
          const chosen = mentionMatches[mentionActiveIndex] || mentionMatches[0];
          if (chosen) {
            handleSelectMention(chosen);
          }
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (mentionKey) {
            setMentionDismissedKey(mentionKey);
          }
          return;
        }
      }

      if (
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey
      ) {
        if (isComposing) {
          return;
        }
        event.preventDefault();
        if (!event.repeat) void doSubmit();
      }
    },
    [
      doSubmit,
      handleSelectMention,
      mentionLoading,
      mentionActiveIndex,
      mentionKey,
      mentionMatches,
      showMentionPopover,
    ]
  );

  const toggleMenu = useCallback(
    (kind: Exclude<PopoverKind, null>) => {
      if (mentionKey) {
        setMentionDismissedKey(mentionKey);
      }
      setOpenMenu((prev) => (prev === kind ? null : kind));
    },
    [mentionKey]
  );

  const resolvedPlaceholder = useMemo(() => {
    if (isRunning && queuedBehindDecision) return t("v1.steerPending");
    if (placeholderOverride) return placeholderOverride;
    if (mode === "history") return t("chat.historyComposerPlaceholder");
    if (mode === "codex") return t("codex.placeholder");
    return t("chat.composerPlaceholder");
  }, [isRunning, queuedBehindDecision, mode, placeholderOverride, t]);

  const sendLabel = isBusy ? t("chat.sending") : t("chat.sendButton");
  const sendHint = !isRunning || isBusy ? undefined : queuedBehindDecision
    ? t("v1.steerPending")
    : mode === "coordinator" ? t("v1.steerHint") : t("codex.steerHint");

  return (
    <div
      ref={shellRef}
      className={cn(
        "cy-composer-shell",
        isDot && "is-dot",
        isDot && dotToolsOpen && "is-dot-tools-open",
        focused && "is-focused",
        dragging && "is-dragging",
        disabled && "is-disabled",
        mode === "history" && "is-history",
        isRunning && "is-running"
      )}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Floating @file fuzzy mention autocomplete popover */}
      {showMentionPopover && mentionTrigger ? (
        <div
          className="cy-mention-popover"
          id={mentionListId}
          role="listbox"
          aria-label={t("chat.mentionTitle")}
        >
          <div className="cy-mention-header">
            <div className="cy-mention-header-left">
              <span className="cy-mention-at" aria-hidden="true">
                @
              </span>
              <span className="cy-mention-title">{t("chat.mentionTitle")}</span>
              <span className="cy-mention-query cy-mono">@{mentionTrigger.query}</span>
            </div>
            <div className="cy-mention-header-right">
              {mentionLoading ? (
                <span className="cy-mention-status">
                  <IconRefresh size={11} className="cy-spin" />
                  <span>{t("chat.mentionSearching")}</span>
                </span>
              ) : (
                <span className="cy-mention-count cy-tabular">{mentionMatches.length}{mentionTruncated ? "+" : ""}</span>
              )}
            </div>
          </div>

          <div ref={mentionListRef} className="cy-mention-list">
            {mentionMatches.length > 0 ? (
              mentionMatches.map((item, idx) => {
                const isActive = idx === mentionActiveIndex;
                const isDir = item.match_type === "directory";
                const { relativePath, indicesUsable } = normalizeMentionPaths(
                  item,
                  effectiveWorkspaceRoot
                );
                const displayName =
                  item.file_name || relativePath.split("/").pop() || relativePath;
                const isCode = !isDir && CODE_EXT_RE.test(displayName);
                return (
                  <button
                    key={`${item.root}:${item.path}:${item.match_type}`}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    id={`${mentionListId}-${idx}`}
                    data-mention-index={idx}
                    className={cn("cy-mention-item", isActive && "is-active")}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setMentionActiveIndex(idx)}
                    onClick={() => handleSelectMention(item)}
                  >
                    <span
                      className={cn("cy-mention-icon", isDir && "is-dir")}
                      aria-hidden="true"
                    >
                      {isDir ? (
                        <IconFolder size={14} />
                      ) : isCode ? (
                        <IconFileCode size={14} />
                      ) : (
                        <IconFile size={14} />
                      )}
                    </span>
                    <span className="cy-mention-copy">
                      <span className="cy-mention-name">{displayName}</span>
                      <span className="cy-mention-path cy-mono">
                        {renderHighlightedPath(relativePath, item.indices, indicesUsable)}
                      </span>
                    </span>
                    {isActive ? (
                      <span className="cy-mention-enter-hint cy-mono" aria-hidden="true">
                        ↵
                      </span>
                    ) : null}
                  </button>
                );
              })
            ) : !mentionLoading ? (
              <div className="cy-mention-empty" role="status">{t(mentionError ? "chat.mentionFailed" : mentionTruncated ? "chat.mentionLimited" : "chat.mentionEmpty")}</div>
            ) : null}
          </div>
          {mentionMatches.length > 0 && <div className="cy-mention-footer">{t("chat.mentionHint")}</div>}
        </div>
      ) : null}

      {prefixPreview ? (
        <div className="cy-composer-pi-armed-bar" role="status">
          <button
            type="button"
            className="cy-composer-pi-armed-main"
            onClick={() => setOpenMenu("promptInjection")}
            title={prefixPreview}
          >
            <IconSparkles size={12} />
            <span className="cy-composer-pi-armed-label">
              {t("promptInjection.armedPrefixLabel")}
            </span>
            <span className="cy-composer-pi-armed-snippet">
              {prefixPreview}
            </span>
          </button>
          <button
            type="button"
            className="cy-composer-pi-armed-clear"
            onClick={() => setOneShotPrefix("")}
            aria-label={t("common.clear")}
            title={t("common.clear")}
          >
            <IconX size={12} />
          </button>
        </div>
      ) : null}

      {dragging ? (
        <div className="cy-composer-dropzone" aria-hidden="true">
          <IconPaperclip size={18} />
          <span>{t("chat.dropFilesHere")}</span>
        </div>
      ) : null}

      {showNewChatBanner && newChatTarget ? (
        onChangeNewChatTarget ? (
          <div className="cy-composer-banner cy-composer-banner-wrap" data-cy-popover="target">
            <button
              type="button"
              className={cn(
                "cy-composer-banner-trigger",
                openMenu === "target" && "is-open"
              )}
              disabled={disabled || isBusy}
              onClick={() => toggleMenu("target")}
              aria-haspopup="listbox"
              aria-expanded={openMenu === "target"}
              title={t("chat.changeTargetProject")}
            >
              <span className="cy-composer-banner-main">
                {newChatTarget.kind === "project" ? (
                  <>
                    <IconFolder size={13} className="cy-composer-banner-icon" />
                    <span className="cy-composer-banner-label" title={newChatTarget.label}>
                      {t("chat.newChatProjectBanner", { label: newChatTarget.label })}
                    </span>
                    <span
                      className="cy-composer-banner-path cy-mono"
                      title={newChatTarget.cwd}
                    >
                      {newChatTarget.cwd}
                    </span>
                  </>
                ) : (
                  <>
                    <IconChat size={13} className="cy-composer-banner-icon" />
                    <span className="cy-composer-banner-label">
                      {t("chat.newChatLooseBanner")}
                    </span>
                  </>
                )}
              </span>
              <span className="cy-composer-banner-right">
                <span className="cy-composer-banner-hint">
                  {t("chat.changeTargetProject")}
                </span>
                <IconChevronDown size={13} className="cy-composer-banner-chevron" />
              </span>
            </button>

            {paintedMenu === "target" ? (
              <div
                {...closingProps}
                className="cy-target-popover"
              >
                <div className="cy-target-header">
                  <span className="cy-target-header-title">
                    {t("chat.changeTargetProject")}
                  </span>
                </div>

                {showTargetSearch ? (
                  <div className="cy-target-search">
                    <IconSearch size={13} className="cy-target-search-icon" />
                    <input
                      ref={targetSearchInputRef}
                      type="text"
                      className="cy-target-search-input"
                      value={targetSearch}
                      role="combobox"
                      aria-expanded="true"
                      aria-controls={targetListId}
                      aria-activedescendant={highlightedTarget}
                      aria-autocomplete="list"
                      onChange={(e) => filterTargets(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Escape" && targetSearch) {
                          e.preventDefault();
                          e.stopPropagation();
                          filterTargets("");
                        } else if (pickListOption(e, targetListRef.current, highlightedTarget, setHighlightedTarget, filteringTarget)) {
                          textareaRef.current?.focus();
                        }
                      }}
                      placeholder={t("chat.targetSearchPlaceholder")}
                      aria-label={t("chat.targetSearchPlaceholder")}
                    />
                    {targetSearch ? (
                      <button
                        type="button"
                        className="cy-target-search-clear"
                        onClick={() => {
                          filterTargets("");
                          targetSearchInputRef.current?.focus();
                        }}
                        title={t("common.clear")}
                        aria-label={t("common.clear")}
                      >
                        <IconX size={12} />
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <div ref={targetListRef} id={targetListId} className="cy-target-list" role="listbox"
                  aria-label={t("chat.changeTargetProject")}>
                  {!filteringTarget && <>
                    <button
                      type="button"
                      id={targetListId + "-loose"}
                      data-highlighted={highlightedTarget === targetListId + "-loose" || undefined}
                      role="option"
                      aria-selected={newChatTarget.kind === "loose"}
                      className={cn(
                        "cy-target-option",
                        newChatTarget.kind === "loose" && "is-selected"
                      )}
                      onClick={() => {
                        onChangeNewChatTarget({ kind: "loose" });
                        setOpenMenu(null);
                      }}
                    >
                      <span className="cy-target-option-icon" aria-hidden="true">
                        <IconChat size={14} />
                      </span>
                      <span className="cy-target-option-main">
                        <span className="cy-target-option-title">
                          {t("chat.targetLooseOption")}
                        </span>
                        <span className="cy-target-option-sub">
                          {t("chat.targetLooseDesc")}
                        </span>
                      </span>
                      {newChatTarget.kind === "loose" ? (
                        <IconCheck size={14} className="cy-target-option-check" />
                      ) : null}
                    </button>

                    <div className="cy-target-divider" role="separator" />

                    <div className="cy-target-section">
                      <span className="cy-target-section-title">
                        {t("chat.targetProjectsHeader")}
                      </span>
                      <span className="cy-target-section-count cy-tabular">
                        {filteredProjects.length}
                      </span>
                    </div>
                  </>}

                  {filteredProjects.length > 0 ? (
                    filteredProjects.map((project) => {
                      const projectNorm = normalizePath(project.cwd);
                      const isSelected =
                        newChatTarget.kind === "project" &&
                        (newChatTarget.projectId === project.id ||
                          (Boolean(projectNorm) &&
                            normalizePath(newChatTarget.cwd) === projectNorm));
                      const projectLabel =
                        project.label || basename(project.cwd) || project.cwd;
                      return (
                        <button
                          key={project.id}
                          id={targetListId + "-" + project.id}
                          data-highlighted={highlightedTarget === targetListId + "-" + project.id || undefined}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={cn(
                            "cy-target-option",
                            isSelected && "is-selected"
                          )}
                          title={project.cwd}
                          onClick={() => {
                            onChangeNewChatTarget({
                              kind: "project",
                              projectId: project.id,
                              cwd: project.cwd,
                              label: projectLabel,
                            });
                            setOpenMenu(null);
                          }}
                        >
                          <span className="cy-target-option-icon" aria-hidden="true">
                            <IconFolder size={14} />
                          </span>
                          <span className="cy-target-option-main">
                            <span className="cy-target-option-title">
                              {projectLabel}
                            </span>
                            <span className="cy-target-option-sub cy-mono" dir="rtl">
                              <bdi dir="ltr">{project.cwd}</bdi>
                            </span>
                          </span>
                          {isSelected ? (
                            <IconCheck size={14} className="cy-target-option-check" />
                          ) : null}
                        </button>
                      );
                    })
                  ) : (
                    <div className="cy-target-empty">{t("chat.targetNoProjects")}</div>
                  )}
                </div>

                {onPickNewChatProject ? (
                  <div className="cy-target-footer">
                    <button
                      type="button"
                      className="cy-target-footer-btn"
                      onClick={() => {
                        setOpenMenu(null);
                        void onPickNewChatProject();
                      }}
                    >
                      <IconFolderPlus size={14} />
                      <span>{t("chat.targetPickFolder")}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="cy-composer-banner">
            {newChatTarget.kind === "project" ? (
              <>
                <IconFolder size={13} className="cy-composer-banner-icon" />
                <span className="cy-composer-banner-label">
                  {t("chat.newChatProjectBanner", { label: newChatTarget.label })}
                </span>
                <span className="cy-composer-banner-path cy-mono" title={newChatTarget.cwd}>
                  {newChatTarget.cwd}
                </span>
              </>
            ) : (
              <>
                <IconChat size={13} className="cy-composer-banner-icon" />
                <span className="cy-composer-banner-label">
                  {t("chat.newChatLooseBanner")}
                </span>
              </>
            )}
          </div>
        )
      ) : null}

      {dragging ? (
        <div className="cy-composer-drop-cue" role="status">
          <IconPaperclip size={13} />
          <span>{t("chat.dropFilesHere")}</span>
        </div>
      ) : reading > 0 ? (
        <div className="cy-composer-drop-hint" role="status">
          <IconRefresh size={12} className="cy-spin" />
          <span>{t("chat.attachmentReading")}</span>
        </div>
      ) : dropHint ? (
        <div className="cy-composer-drop-hint" role="status">
          <IconPaperclip size={12} />
          <span>{dropHint}</span>
        </div>
      ) : null}

      {attachments.length > 0 ? (
        <DraftAttachments
          files={attachments}
          disabled={!!disabled || !!isBusy}
          onReplace={handlePickFiles}
          onRemove={handleRemoveAttachment}
          onPreview={onOpenPreview}
          onNotice={flashDropHint}
        />
      ) : null}

      {storageError && (
        <div className="cy-composer-setup cy-draft-save-error" role="alert">
          <span>{t("chat.draftStorageError")}</span>
          <button type="button" className="cy-btn cy-btn-sm" onClick={store.retrySave}>{t("common.retry")}</button>
        </div>
      )}
      {isUnconfigured && (
        <div className="cy-composer-setup">
          <span>{t("chat.unconfiguredHint")}</span>
          {onOpenModels && <button type="button" className="cy-btn cy-btn-sm cy-btn-primary" onClick={onOpenModels}>
            <IconCpu size={14} />{t("chat.configureModels")}
          </button>}
        </div>
      )}
      <div className={cn("cy-composer-input-row", isDot && "is-dot-row")}>
        {isDot ? (
          <button
            type="button"
            className="cy-composer-dot-plus"
            disabled={disabled || isBusy}
            onClick={() => void handlePickFiles()}
            title={t("chat.attachFiles")}
            aria-label={t("chat.attachFiles")}
          >
            <IconPlus size={19} strokeWidth={1.85} />
          </button>
        ) : null}

        <textarea
          ref={textareaRef}
          data-draft-key={draftKey}
          className={cn("cy-composer-textarea", isDot && "is-dot-textarea")}
          rows={1}
          value={text}
          disabled={disabled || isBusy}
          placeholder={resolvedPlaceholder}
          aria-label={resolvedPlaceholder}
          aria-autocomplete={mentionProjectId ? "list" : undefined}
          aria-controls={showMentionPopover ? mentionListId : undefined}
          aria-activedescendant={showMentionPopover && mentionMatches.length ? `${mentionListId}-${mentionActiveIndex}` : undefined}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => {
            const nextVal = e.target.value;
            setText(nextVal);
            syncMentionFromElement(nextVal, e.target.selectionStart);
          }}
          onClick={(e) => {
            syncMentionFromElement(e.currentTarget.value, e.currentTarget.selectionStart);
          }}
          onKeyUp={(e) => {
            if (
              e.key === "ArrowLeft" ||
              e.key === "ArrowRight" ||
              e.key === "Home" ||
              e.key === "End"
            ) {
              syncMentionFromElement(e.currentTarget.value, e.currentTarget.selectionStart);
            }
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            syncMentionFromElement(e.currentTarget.value, e.currentTarget.selectionStart);
          }}
        />

        {isDot ? (
          <div className="cy-composer-dot-actions">
            {contextMeter}
            {desktopBound && activeCliWorker && (
              <DesktopHistoryButton compact worker={activeCliWorker}
                key={activeCliWorker.id + ":" + activeCliWorker.command + ":" + contextChatId} />
            )}
            {devModeEnabled ? (
              <div className="cy-popover-anchor" data-cy-popover="promptInjection">
                <button
                  type="button"
                  className={cn(
                    "cy-composer-dot-tune cy-composer-dot-pi",
                    (openMenu === "promptInjection" || injectionSummary.activeCount > 0) &&
                      "is-active"
                  )}
                  disabled={disabled}
                  aria-haspopup="dialog"
                  aria-expanded={openMenu === "promptInjection"}
                  onClick={() => toggleMenu("promptInjection")}
                  title={
                    injectionSummary.activeCount > 0
                      ? `${t("promptInjection.popoverTitle")} (${t("promptInjection.activeCount", {
                          count: injectionSummary.activeCount,
                        })})`
                      : t("promptInjection.popoverTitle")
                  }
                  aria-label={t("promptInjection.popoverTitle")}
                >
                  <IconSparkles size={15} />
                  {injectionSummary.activeCount > 0 ? (
                    <span className="cy-composer-pi-dot-badge cy-tabular">
                      {injectionSummary.activeCount}
                    </span>
                  ) : null}
                </button>
                {paintedMenu === "promptInjection" ? (
                  <ComposerPromptInjectionPopover
                    globalSettings={promptInjectionSettings}
                    chatInjection={v1ChatSettings?.prompt_injection}
                    canEditChatSettings={Boolean(v1ChatSettings && onChangeV1Settings)}
                    oneShotPrefix={oneShotPrefix}
                    onChangeOneShotPrefix={setOneShotPrefix}
                    onSaveChatInjection={handleSaveChatPromptInjection}
                    onOpenSettings={onOpenPromptInjectionSettings}
                    onClose={() => setOpenMenu(null)}
                    closingProps={closingProps}
                  />
                ) : null}
              </div>
            ) : null}
            <button
              type="button"
              className={cn(
                "cy-composer-dot-tune",
                (dotToolsOpen || persistentSelected || Boolean(openMenu && openMenu !== "promptInjection")) && "is-active"
              )}
              disabled={disabled}
              aria-expanded={dotToolsOpen}
              onClick={() => {
                setDotToolsOpen((prev) => {
                  if (prev) setOpenMenu(null);
                  return !prev;
                });
              }}
              title={`${selectionTitle}${persistentSelected ? " · " + t("chat.persistentMode") : !boundCliId && displayedEffort ? ` · ${displayedEffort}` : ""} · ${activeSandboxLabel}`}
              aria-label={`${selectionTitle} · ${activeSandboxLabel}`}
            >
              {persistentSelected && !dotToolsOpen ? <InfinityMark /> : <IconSliders size={15} />}
            </button>

            <button
              type="button"
              className={cn(
                "cy-composer-dot-mic",
                isListening && "is-listening",
                !voiceSupported && "is-unsupported"
              )}
              disabled={disabled || isBusy}
              aria-pressed={isListening}
              onClick={handleToggleVoice}
              title={
                !voiceSupported
                  ? t("chat.voiceUnsupported")
                  : isListening
                    ? t("chat.voiceStop")
                    : t("chat.voiceStart")
              }
              aria-label={
                !voiceSupported
                  ? t("chat.voiceUnsupported")
                  : isListening
                    ? t("chat.voiceStop")
                    : t("chat.voiceStart")
              }
            >
              {voiceSupported ? <IconMic size={17} /> : <IconMicOff size={17} />}
            </button>

            {isRunning && onInterrupt ? (
              <button
                type="button"
                className="cy-composer-dot-stop"
                disabled={disabled}
                onClick={onInterrupt}
                title={stopLabel}
                aria-label={stopLabel}
              >
                <IconStop size={11} />
              </button>
            ) : null}

            <button
              type="button"
              className={cn(
                "cy-composer-send cy-composer-dot-send",
                canSend && "is-ready"
              )}
              disabled={!canSend}
              onClick={() => void doSubmit()}
              title={sendHint ?? sendLabel}
              aria-label={sendLabel}
              aria-description={sendHint}
            >
              {isBusy ? (
                <IconRefresh size={15} className="cy-spin" />
              ) : (
                <IconSend size={16} strokeWidth={2.05} />
              )}
            </button>
          </div>
        ) : null}
      </div>

      {isListening || voiceHint ? (
        <div
          className={cn(
            "cy-composer-voice-bar",
            isListening ? "is-listening" : "is-hint"
          )}
          role="status"
          aria-live="polite"
        >
          {isListening ? (
            <>
              <span className="cy-composer-voice-dot" aria-hidden="true" />
              <span className="cy-composer-voice-text">
                {voiceStatus}
              </span>
            </>
          ) : (
            <span className="cy-composer-voice-text">{voiceHint}</span>
          )}
        </div>
      ) : null}

      {!isDot || dotTools.shown ? (
      <div className={cn("cy-composer-toolbar", isDot && "is-dot-tray")} {...(isDot ? dotTools.closingProps : {})}>
        <div className="cy-composer-tools-left">
          {!isDot ? (
            <>
              <button
                type="button"
                className="cy-icon-btn cy-composer-attach-btn"
                disabled={disabled || isBusy}
                onClick={() => void handlePickFiles()}
                title={t("chat.attachFiles")}
                aria-label={t("chat.attachFiles")}
              >
                <IconPaperclip size={15} />
              </button>

              <button
                type="button"
                className={cn(
                  "cy-icon-btn cy-composer-mic-btn",
                  isListening && "is-listening",
                  !voiceSupported && "is-unsupported"
                )}
                disabled={disabled || isBusy}
                aria-pressed={isListening}
                onClick={handleToggleVoice}
                title={
                  !voiceSupported
                    ? t("chat.voiceUnsupported")
                    : isListening
                      ? t("chat.voiceStop")
                      : t("chat.voiceStart")
                }
                aria-label={
                  !voiceSupported
                    ? t("chat.voiceUnsupported")
                    : isListening
                      ? t("chat.voiceStop")
                      : t("chat.voiceStart")
                }
              >
                {voiceSupported ? <IconMic size={15} /> : <IconMicOff size={15} />}
              </button>

              <span className="cy-composer-tool-sep" aria-hidden="true" />
            </>
          ) : null}

          {showChatRuntimeControls && (
            <div className="cy-popover-anchor" data-cy-popover="harness">
              <button type="button" className={cn("cy-composer-trigger cy-harness-trigger", openMenu === "harness" && "is-open")}
                disabled={disabled || historyCli || isRunning} onClick={() => toggleMenu("harness")}
                title={t("cli.harness")} aria-label={t("cli.harness")} aria-haspopup="listbox" aria-expanded={openMenu === "harness"}>
                {desktopBound ? <IconMonitor size={13} /> : <IconTerminal size={13} />}
                <span className="cy-composer-trigger-label">{boundCliId ? activeCliWorker?.name || "Harness" : explicitArchBadge || "Subwake"}</span>
                <IconChevronDown size={12} />
              </button>
              {paintedMenu === "harness" && (
                <div {...closingProps} className="cy-popover-menu cy-popover-models cy-harness-menu">
                  <div className="cy-popover-section-label">Harness</div>
                  <button type="button" className={cn("cy-popover-item", !boundCliId && "is-selected")}
                    onClick={() => {
                      emitV1Settings((prev) => ({...prev, acp_worker_id: null, acp_model: null, acp_effort: null, agent_mode: "subwake"}));
                      setOpenMenu(null);
                    }}>
                    <IconCpu size={13} /> <span className="cy-popover-item-title">Subwake</span>
                    {!boundCliId && <IconCheck size={13} className="cy-popover-check" />}
                  </button>
                {showChatRuntimeControls && v1ChatSettings ? (
                  <>
                    <div className="cy-model-arch-box">
                      <div className="cy-model-arch-head">
                        <span className="cy-popover-section-label cy-model-arch-label">
                          {t("cli.architecture")}
                        </span>
                        <span className="cy-model-arch-hint">
                          {v1ChatSettings.agent_mode === "codex"
                            ? t("cli.codexRuntime")
                            : v1ChatSettings.agent_mode === "subwake"
                              ? t("cli.subwakeRuntime")
                              : t("cli.followDefault")}
                        </span>
                      </div>
                      <div className="cy-model-arch-seg" role="group" aria-label={t("cli.architecture")}>
                        {(
                          [
                            { value: null, label: t("cli.auto") },
                            { value: "codex" as const, label: "Codex" },
                            { value: "subwake" as const, label: "Subwake" },
                          ] as const
                        ).map((opt) => {
                          const currentArch = v1ChatSettings.agent_mode || null;
                          const active = !boundCliId && currentArch === opt.value;
                          return (
                            <button
                              key={opt.value ?? "auto"}
                              type="button"
                              aria-pressed={active}
                              className={cn(
                                "cy-model-arch-btn",
                                active && "is-active"
                              )}
                              onClick={() => {
                                emitV1Settings((prev) => {
                                  const next: V1ChatSettings = { ...prev };
                                  delete next.acp_worker_id;
                                  delete next.acp_model;
                                  delete next.acp_effort;
                                  setOpenMenu(null);
                                  if (opt.value) {
                                    next.agent_mode = opt.value;
                                  } else {
                                    delete next.agent_mode;
                                  }
                                  return next;
                                });
                              }}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="cy-popover-divider" />
                  </>
                ) : null}
                  <div role="listbox" aria-label={t("cli.harness")}>
                  {showChatRuntimeControls ? (
                    <>
                      <div className="cy-popover-divider" />
                      <div className="cy-popover-section-label">
                        {t("cli.workers", { n: cliWorkers.length })}
                      </div>
                      {cliWorkers.length === 0 ? (
                        <div className="cy-model-cli-empty">
                          {detectedCliCount > 0
                            ? t("cli.found", { n: detectedCliCount })
                            : t("cli.none")}
                        </div>
                      ) : (
                        cliWorkers.map((worker) => {
                          const isSelected = boundCliId === worker.id;
                          const desktop = isDesktopWorker(worker);
                          const direct = isHarnessWorker(worker);
                          const owner = peerOwners.get(worker.id);
                          const blocked = !desktop ? "" : requiresReadOnly(v1ChatSettings)
                            ? t("cli.desktopReadOnly") : !direct && !desktopTargets.has(worker.command)
                              ? t("cli.peerMissing") : !isHarnessApp(worker) && owner && owner !== `chat:${contextChatId}` && !isSelected
                                ? t("cli.peerInUse") : "";
                          const protoTag = (worker.protocol || "cli").toUpperCase();
                          const descParts = [worker.kind, protoTag];
                          if (worker.model) descParts.push(worker.model);
                          return (
                            <button
                              key={worker.id}
                              id={modelListId + "-cli-" + worker.id}
                              data-highlighted={highlightedModel === modelListId + "-cli-" + worker.id || undefined}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              disabled={Boolean(blocked)}
                              title={desktop ? blocked || t(isHarnessApp(worker) ? "cli.appLaunch" : direct ? "cli.directLaunch" : "cli.desktopLaunch") : undefined}
                              className={cn("cy-popover-item", isSelected && "is-selected")}
                              onClick={() => {
                                emitV1Settings((prev) => {
                                  const next: V1ChatSettings = { ...prev };
                                  if (prev.acp_worker_id !== worker.id) {
                                    next.acp_model = null;
                                    next.acp_effort = null;
                                  }
                                  next.acp_worker_id = worker.id;
                                  next.agent_mode = "subwake";
                                  return next;
                                });
                                setOpenMenu(null);
                              }}
                            >
                              <div className="cy-popover-item-main">
                                <span className="cy-popover-item-title cy-model-cli-title">
                                  {desktop ? <IconMonitor size={12} /> : <IconTerminal size={12} />}
                                  <span>{worker.name}</span>
                                </span>
                                <span className="cy-popover-item-desc">
                                  {desktop ? blocked || (isHarnessApp(worker) ? t("cli.appConnected") : direct
                                    ? t("cli.directBound", { id: worker.command.split(":")[2].slice(-6) })
                                    : desktopTargets.get(worker.command)) : descParts.join(" · ")}
                                </span>
                              </div>
                              {isSelected ? (
                                <IconCheck size={13} className="cy-popover-check" />
                              ) : null}
                            </button>
                          );
                        })
                      )}
                    </>
                  ) : null}
                  </div>
                    {showChatRuntimeControls && onOpenCliWorkers ? (
                      <button
                        type="button"
                        className="cy-popover-item cy-popover-footer-action"
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenCliWorkers();
                        }}
                      >
                        <IconTerminal size={13} />
                        <span>
                          {detectedCliCount > cliWorkers.length
                            ? t("cli.manageDetected", { n: detectedCliCount })
                            : t("cli.manage")}
                        </span>
                      </button>
                    ) : null}
                </div>
              )}
            </div>
          )}
          {boundCliId && v1ChatSettings ? (
            <ExternalModelControls key={boundCliId} workerId={boundCliId} worker={activeCliWorker}
              chatId={contextChatId || draftKey}
              settings={v1ChatSettings} disabled={disabled || historyCli}
              open={openMenu} onToggle={(key) => key ? toggleMenu(key) : setOpenMenu(null)}
              onChange={(patch) => emitV1Settings((prev) => ({ ...prev, ...patch }))} />
          ) : (
          <div className="cy-popover-anchor" data-cy-popover="model">
            <button
              type="button"
              className={cn(
                "cy-composer-trigger",
                "cy-model-trigger",
                openMenu === "model" && "is-open",
                Boolean(boundCliId) && "is-accent"
              )}
              disabled={disabled || historyCli}
              aria-haspopup="listbox"
              aria-expanded={openMenu === "model"}
              onClick={() => toggleMenu("model")}
              title={selectionTitle}
            >
              <IconCpu size={13} />
              <span className="cy-composer-trigger-label">
                {activeModelLabel}
              </span>
              {!boundCliId && activeModelOption ? (
                <span className="cy-model-source">{sourceLabel(activeModelOption)}</span>
              ) : null}
              <IconChevronDown size={12} className="cy-composer-trigger-caret" />
            </button>

            {paintedMenu === "model" ? (
              <div
                {...closingProps}
                className="cy-popover-menu cy-popover-models"
              >
                {showModelFilter && (
                  <ModelFilter
                    query={modelQuery}
                    onQuery={filterModels}
                    count={shownModels.length}
                    total={modelCount}
                    picker={showChatRuntimeControls}
                    listId={modelListId}
                    activeId={highlightedModel}
                    onKeyDown={onModelKey}
                  />
                )}


                <div ref={modelListRef} id={modelListId} role="listbox" aria-label={t("inspector.modelLabel")}>
                  {!filteringModels && (
                    <>
                      <div className="cy-popover-section-label">{t("inspector.modelLabel")}</div>
                      <button
                        type="button"
                        role="option"
                        id={modelListId + "-default"}
                        data-highlighted={highlightedModel === modelListId + "-default" || undefined}
                        aria-selected={!boundCliId && !modelReference}
                        disabled={!!modelDefault?.unresolved}
                        title={defaultModelOption ? modelTitle(defaultModelOption) : undefined}
                        className={cn(
                          "cy-popover-item",
                          !boundCliId && !modelReference && "is-selected"
                        )}
                        onClick={() => {
                          onChangeModel("", defaultModelOption);
                          setOpenMenu(null);
                        }}
                      >
                        <div className="cy-popover-item-main">
                          <span className="cy-popover-item-title">{defaultSource}</span>
                          {defaultModelOption ? (
                            <span className="cy-popover-item-desc cy-model-detail">
                              {defaultModelOption.label} · {sourceLabel(defaultModelOption)}
                            </span>
                          ) : null}
                        </div>
                        {!boundCliId && !modelReference ? (
                          <IconCheck size={13} className="cy-popover-check" />
                        ) : null}
                      </button>

                      {modelOptions.length > 0 ? (
                        <div className="cy-popover-divider" />
                      ) : (
                        <div className="cy-popover-empty">
                          {mode === "coordinator" && !connections
                            ? t("chat.loadingConnections")
                            : t("chat.noOtherModels")}
                        </div>
                      )}
                    </>
                  )}
                  {shownModels.map((opt) => {
                    const isSelected = Boolean(
                      !boundCliId && modelReference && activeModelOption?.id === opt.id
                    );
                    return (
                      <button
                        key={opt.id}
                        id={modelListId + "-model-" + opt.id}
                        data-highlighted={highlightedModel === modelListId + "-model-" + opt.id || undefined}
                        type="button"
                        role="option"
                        title={modelTitle(opt)}
                        aria-selected={isSelected}
                        className={cn("cy-popover-item", isSelected && "is-selected")}
                        onClick={() => {
                          onChangeModel(opt.id, opt);
                          setOpenMenu(null);
                        }}
                      >
                        <div className="cy-popover-item-main">
                          <div className="cy-popover-item-head">
                            <span className="cy-popover-item-title">{opt.label}</span>
                            <span
                              className={cn(
                                "cy-source-pill",
                                opt.isChatgpt ? "is-openai" : "is-api"
                              )}
                            >
                              {sourceLabel(opt)}
                            </span>
                          </div>
                          {opt.model && opt.model !== opt.label ? (
                            <span className="cy-popover-item-desc cy-model-detail cy-mono">{opt.model}</span>
                          ) : null}
                        </div>
                        {isSelected ? (
                          <IconCheck size={13} className="cy-popover-check" />
                        ) : null}
                      </button>
                    );
                  })}

                </div>

              {mode === "coordinator" && onOpenModels ? (
                  <>
                    <div className="cy-popover-divider" />
                    {mode === "coordinator" && onOpenModels ? (
                      <button
                        type="button"
                        className="cy-popover-item cy-popover-footer-action"
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenModels();
                        }}
                      >
                        <IconSparkles size={13} />
                        <span>{t("chat.configureModels")}</span>
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
          )}

          {desktopBound && activeCliWorker ? (
            isDot ? <span className="cy-composer-workspace-pill" title={t("cli.desktopLimits")}>
              <span>{t("cli.desktopSettings")}</span>
            </span> : <DesktopHistoryButton worker={activeCliWorker}
              key={activeCliWorker.id + ":" + activeCliWorker.command + ":" + contextChatId} />
          ) : <>
          {!boundCliId && <>
          {/* Persistent fixes effort until the user exits the mode. */}
          {!persistentMode && <div className="cy-popover-anchor" data-cy-popover="effort">
            <button
              type="button"
              className={cn("cy-composer-trigger", openMenu === "effort" && "is-open")}
              disabled={disabled}
              aria-haspopup="listbox"
              aria-expanded={openMenu === "effort"}
              onClick={() => toggleMenu("effort")}
              title={t("chat.effortLabel")}
            >
              <IconSparkles size={13} />
              <span className="cy-composer-trigger-label">
                {displayedEffort || t("chat.effortDefault")}
              </span>
              <IconChevronDown size={12} className="cy-composer-trigger-caret" />
            </button>

            {paintedMenu === "effort" ? (
              <div
                {...closingProps}
                className="cy-popover-menu cy-popover-compact"
                role="listbox"
                aria-label={t("chat.effortLabel")}
              >
                <div className="cy-popover-section-label">{t("chat.effortLabel")}</div>
                <button
                  type="button"
                  role="option"
                  aria-selected={!selectedEffort}
                  className={cn("cy-popover-item", !selectedEffort && "is-selected")}
                  onClick={() => {
                    onChangeEffort("");
                    setOpenMenu(null);
                  }}
                >
                  <div className="cy-popover-item-main">
                    <span className="cy-popover-item-title">
                      {t("chat.effortDefault")}
                      {inheritedEffort || activeModelOption?.defaultEffort
                        ? ` · ${inheritedEffort || activeModelOption?.defaultEffort}`
                        : ""}
                    </span>
                  </div>
                  {!selectedEffort ? (
                    <IconCheck size={13} className="cy-popover-check" />
                  ) : null}
                </button>
                {supportedEfforts.map((effort) => {
                  const isSelected = selectedEffort === effort;
                  return (
                    <button
                      key={effort}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={cn("cy-popover-item", isSelected && "is-selected")}
                      onClick={() => {
                        onChangeEffort(effort);
                        setOpenMenu(null);
                      }}
                    >
                      <div className="cy-popover-item-main">
                        <span className="cy-popover-item-title">{effort}</span>
                      </div>
                      {isSelected ? <IconCheck size={13} className="cy-popover-check" /> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>}
          <PersistentToggle identity={persistentKey}
            selected={selectedEffort} inherited={inheritedEffort} levels={persistentLevels}
            disabled={disabled || historyCli} onSelect={level => { setOpenMenu(null); onChangeEffort(level); }} />

          {/* ChatGPT speed tier selector — shown & active ONLY when a ChatGPT model is selected */}
          {isChatgptModelActive ? (
            <div className="cy-popover-anchor" data-cy-popover="speed">
              <button
                type="button"
                className={cn(
                  "cy-composer-trigger",
                  openMenu === "speed" && "is-open",
                  activeChatgptSpeedTier && "is-accent"
                )}
                disabled={disabled}
                aria-haspopup="listbox"
                aria-expanded={openMenu === "speed"}
                onClick={() => toggleMenu("speed")}
                title={t("chat.speedTierLabel")}
              >
                <IconZap size={13} />
                <span className="cy-composer-trigger-label">{activeSpeedTierLabel}</span>
                <IconChevronDown size={12} className="cy-composer-trigger-caret" />
              </button>

              {paintedMenu === "speed" ? (
                <div
                  {...closingProps}
                  className="cy-popover-menu cy-popover-speed"
                  role="listbox"
                  aria-label={t("chat.speedTierLabel")}
                >
                  <div className="cy-popover-section-label">{t("chat.speedTierLabel")}</div>
                  <button
                    type="button"
                    role="option"
                    aria-selected={!activeChatgptSpeedTier}
                    className={cn("cy-popover-item", !activeChatgptSpeedTier && "is-selected")}
                    onClick={() => handleSelectChatgptSpeedTier(null)}
                  >
                    <div className="cy-popover-item-main">
                      <span className="cy-popover-item-title">{t("chat.speedTierStandard")}</span>
                      <span className="cy-popover-item-desc">
                        {t("chat.speedTierStandardDesc")}
                      </span>
                    </div>
                    {!activeChatgptSpeedTier ? (
                      <IconCheck size={13} className="cy-popover-check" />
                    ) : null}
                  </button>
                  {chatgptSpeedTiers.map((tier) => {
                    const isSelected = activeChatgptSpeedTier === tier.id;
                    const lower = tier.id.toLowerCase();
                    const tierLabel =
                      lower === "priority" || lower === "fast"
                        ? t("chat.serviceTierFast")
                        : lower === "ultrafast"
                          ? t("chat.serviceTierUltrafast")
                          : tier.name || tier.id;
                    return (
                      <button
                        key={tier.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={cn("cy-popover-item", isSelected && "is-selected")}
                        onClick={() => handleSelectChatgptSpeedTier(tier.id)}
                      >
                        <div className="cy-popover-item-main">
                          <span className="cy-popover-item-title">{tierLabel}</span>
                          {tier.description ? (
                            <span className="cy-popover-item-desc">{tier.description}</span>
                          ) : null}
                        </div>
                        {isSelected ? (
                          <IconCheck size={13} className="cy-popover-check" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Dual-track prompt-driven task intensity selector */}
          {mode === "coordinator" && showTaskIntensity ? (
            <div className="cy-popover-anchor" data-cy-popover="intensity">
              <button
                type="button"
                className={cn(
                  "cy-composer-trigger cy-composer-intensity-trigger",
                  openMenu === "intensity" && "is-open"
                )}
                disabled={disabled}
                aria-haspopup="dialog"
                aria-expanded={openMenu === "intensity"}
                onClick={() => toggleMenu("intensity")}
                title={t("intensity.triggerTitle", {
                  model: t(activeModelIntensityMeta.labelKey),
                  precision: t(activeTaskPrecisionMeta.labelKey),
                })}
              >
                <IconGauge size={13} />
                <span className="cy-composer-trigger-label">
                  {t(activeModelIntensityMeta.labelKey)} · {t(activeTaskPrecisionMeta.labelKey)}
                </span>
                <span className="cy-composer-intensity-dots" aria-hidden="true">
                  <span
                    className="cy-intensity-dot is-model"
                    style={{ opacity: 0.35 + (activeModelIntensityMeta.level / 7) * 0.65 }}
                  />
                  <span
                    className="cy-intensity-dot is-precision"
                    style={{ opacity: 0.35 + (activeTaskPrecisionMeta.level / 7) * 0.65 }}
                  />
                </span>
                <IconChevronDown size={12} className="cy-composer-trigger-caret" />
              </button>

              {paintedMenu === "intensity" ? (
                <div
                  {...closingProps}
                  className="cy-popover-menu cy-popover-intensity cy-popover-intensity-dual"
                  role="dialog"
                  aria-label={t("intensity.popoverTitle")}
                >
                  <div className="cy-intensity-pop-head">
                    <span className="cy-intensity-pop-title">{t("intensity.popoverTitle")}</span>
                    {onOpenIntensitySettings ? (
                      <button
                        type="button"
                        className="cy-intensity-pop-settings-btn"
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenIntensitySettings();
                        }}
                      >
                        <IconSliders size={11} />
                        <span>{t("intensity.customizePrompts")}</span>
                      </button>
                    ) : null}
                  </div>

                  {/* Quick combination presets */}
                  {v1ChatSettings && onChangeV1Settings && (
                    <button
                      type="button"
                      className="cy-intensity-pop-settings-btn cy-intensity-inherit"
                      disabled={disabled || !(v1ChatSettings.model_intensity || v1ChatSettings.task_precision || v1ChatSettings.task_intensity)}
                      onClick={() => emitV1Settings((prev) => ({
                        ...prev, task_intensity: null, task_precision: null, model_intensity: null,
                      }))}
                    >
                      {v1ChatSettings.model_intensity || v1ChatSettings.task_precision || v1ChatSettings.task_intensity
                        ? t("intensity.resetToDefaults") : t("intensity.followDefaults")}
                    </button>
                  )}
                  <div
                    className="cy-intensity-pop-presets"
                    role="group"
                    aria-label={t("intensity.presetsLabel")}
                  >
                    {INTENSITY_PRESETS.map((preset) => {
                      const isActive =
                        activeModelIntensity === preset.modelIntensity &&
                        activeTaskPrecision === preset.taskPrecision;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          className={cn("cy-intensity-preset-pill", isActive && "is-selected")}
                          title={t(preset.descKey)}
                          onClick={() =>
                            handleSelectIntensityPreset(preset.modelIntensity, preset.taskPrecision)
                          }
                        >
                          {t(preset.labelKey)}
                        </button>
                      );
                    })}
                  </div>

                  {/* Two discrete 7-step sliders with active level & description above each bar */}
                  <IntensitySliders
                    compact
                    disabled={disabled}
                    modelIntensity={activeModelIntensity}
                    taskPrecision={activeTaskPrecision}
                    onChangeModelIntensity={handleSelectModelIntensity}
                    onChangeTaskPrecision={handleSelectTaskPrecision}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          </>}
          {/* Permissions & execution options popover (coordinator & codex modes) */}
          {mode !== "history" ? (
            <div className="cy-popover-anchor" data-cy-popover="permissions">
              <button
                type="button"
                className={cn(
                  "cy-composer-trigger",
                  openMenu === "permissions" && "is-open",
                  (!isV1PermMode && permissions.sandboxMode === "dangerFullAccess") ||
                    (isV1PermMode && !supervisorId && (fullAccess ||
                      (v1Permissions?.write === "allow" && v1Permissions?.shell === "allow")))
                    ? "is-warn"
                    : false,
                  hasPermBadges && "has-perm-badges"
                )}
                disabled={disabled}
                aria-haspopup="menu"
                aria-expanded={openMenu === "permissions"}
                onClick={() => toggleMenu("permissions")}
                title={permTriggerTooltip}
              >
                <IconShield size={13} />
                <span className="cy-composer-trigger-label">{activeSandboxLabel}</span>
                {isV1PermMode && activeV1Role ? (
                  <span
                    className="cy-perm-mini-badge is-guardian"
                    title={`${t("v1.chatRoleLabel")}: ${activeV1Role.name}`}
                    aria-label={activeV1Role.name}
                  >
                    <IconBot size={10} />
                  </span>
                ) : null}
                {isV1PermMode && v1ExtCount > 0 ? (
                  <span
                    className="cy-perm-mini-badge is-plugins cy-tabular"
                    title={`${t("v1.extPinned")} (${v1ExtCount})`}
                    aria-label={`${t("v1.extPinned")} (${v1ExtCount})`}
                  >
                    <IconPuzzle size={10} />
                  </span>
                ) : null}
                {isGuardianActive ? (
                  <span
                    className="cy-perm-mini-badge is-guardian"
                    title={t("chat.reviewerGuardian")}
                    aria-label={t("chat.reviewerGuardian")}
                  >
                    <IconBot size={10} />
                  </span>
                ) : null}
                {isFastTierActive ? (
                  <span
                    className="cy-perm-mini-badge is-fast"
                    title={t("chat.serviceTierFast")}
                    aria-label={t("chat.serviceTierFast")}
                  >
                    <IconZap size={10} />
                  </span>
                ) : null}
                {!isV1PermMode && activeDisabledPluginCount > 0 ? (
                  <span
                    className="cy-perm-mini-badge is-plugins cy-tabular"
                    title={t("chat.pluginsDisabledCount", {
                      count: activeDisabledPluginCount,
                    })}
                    aria-label={t("chat.pluginsDisabledCount", {
                      count: activeDisabledPluginCount,
                    })}
                  >
                    <IconPuzzle size={10} />
                  </span>
                ) : null}
                <IconChevronDown size={12} className="cy-composer-trigger-caret" />
              </button>

              {paintedMenu === "permissions" ? (
                <div
                  {...closingProps}
                  className="cy-popover-menu cy-popover-permissions cy-perm-popover"
                  role="menu"
                  aria-label={permissionLabel}
                >
                  {isV1PermMode && v1ChatSettings && v1Permissions ? (
                    <div className="cy-v1-perm-matrix">
                      <div className="cy-popover-section-label">
                        {permissionLabel}
                      </div>
                      <PermissionMatrix
                        permissions={v1Permissions}
                        supervisorModelId={supervisorId}
                        onSupervisorChange={onChangeGlobalPermissions && ((supervisor_model_id) => onChangeGlobalPermissions({ supervisor_model_id }))}
                        supervisorOptions={modelOptions.map((option) => ({
                          value: option.id, label: option.label, description: sourceLabel(option),
                          disabled: option.id === activeModelOption?.id ||
                            (!!option.model && option.model.toLowerCase() === activeModelOption?.model?.toLowerCase()),
                        }))}
                        inComposer
                        fullAccess={fullAccess}
                        onFullAccessChange={onChangeGlobalPermissions && ((full_access) => onChangeGlobalPermissions({ full_access }))}
                        disabled={disabled}
                        onChange={(patch) => {
                          if (globalPermissions && onChangeGlobalPermissions) {
                            onChangeGlobalPermissions(patch);
                          } else {
                            emitV1Settings((current) => ({
                              ...current,
                              permissions: { ...current.permissions, ...patch },
                            }));
                          }
                        }}
                      />

                      {mentionProjectId && supportsProjectHooks && !boundCliId && (
                        <ProjectHookPermission key={mentionProjectId} projectId={mentionProjectId} />
                      )}

                      {v1Roles && (v1Roles.length > 0 || v1ChatSettings.role_id) ? (
                        <>
                          <div className="cy-popover-divider" />
                          <div className="cy-v1-role-section">
                            <label
                              className="cy-popover-section-label"
                              htmlFor="cy-v1-chat-role-select"
                            >
                              {t("v1.chatRoleLabel")}
                            </label>
                            <CustomSelect
                              id="cy-v1-chat-role-select"
                              className="cy-v1-role-select"
                              popoverOwner="permissions"
                              ariaLabel={t("v1.chatRoleLabel")}
                              value={v1ChatSettings.role_id || ""}
                              options={[
                                { value: "", label: t("v1.chatRoleNone") },
                                ...(v1ChatSettings.role_id && !activeV1Role ? [
                                  { value: v1ChatSettings.role_id, label: t("v1.extMissingRole"), disabled: true },
                                ] : []),
                                ...v1Roles.map((role) => ({
                                  value: role.id,
                                  label: role.name,
                                })),
                              ]}
                              onChange={(val) => {
                                const nextRoleId = val || null;
                                emitV1Settings((curr) => ({
                                  ...curr,
                                  role_id: nextRoleId,
                                  ...(v1Extensions?.manual_selection && curr.role_id && {
                                    manual_skills: curr.manual_skills || !activeV1Role || !!activeV1Role.skills?.length,
                                    manual_mcp_servers: curr.manual_mcp_servers || !activeV1Role || !!activeV1Role.mcp_servers?.length,
                                  }),
                                }));
                              }}
                            />
                          </div>
                        </>
                      ) : null}

                      {v1Extensions &&
                      (v1ExtCount > 0 || v1Extensions.skills.length > 0 ||
                        v1Extensions.mcp_servers.length > 0 ||
                        v1Extensions.plugins.length > 0) ? (
                        <>
                          <div className="cy-popover-divider" />
                          <ChatExtensions
                            catalog={v1Extensions}
                            settings={v1ChatSettings}
                            role={activeV1Role}
                            coordinator={globalCoordinator}
                            onChange={emitV1Settings}
                          />
                        </>
                      ) : null}
                    </div>
                  ) : (
                    <>
                      <div className="cy-popover-section-label">
                        {t("chat.permissionsLabel")}
                      </div>
                      {SANDBOX_MODES.map((item) => {
                        const isSelected = permissions.sandboxMode === item.value;
                        return (
                          <button
                            key={item.value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isSelected}
                            className={cn("cy-popover-item", isSelected && "is-selected")}
                            onClick={() => {
                              onChangePermissions?.({
                                ...permissions,
                                sandboxMode: item.value,
                              });
                            }}
                          >
                            <div className="cy-popover-item-main">
                              <span className="cy-popover-item-title">{t(item.labelKey)}</span>
                            </div>
                            {isSelected ? (
                              <IconCheck size={13} className="cy-popover-check" />
                            ) : null}
                          </button>
                        );
                      })}

                      <div className="cy-popover-divider" />

                      {APPROVAL_POLICIES.map((item) => {
                        const isSelected = permissions.approvalPolicy === item.value;
                        return (
                          <button
                            key={item.value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isSelected}
                            className={cn("cy-popover-item", isSelected && "is-selected")}
                            onClick={() => {
                              onChangePermissions?.({
                                ...permissions,
                                approvalPolicy: item.value,
                              });
                            }}
                          >
                            <div className="cy-popover-item-main">
                              <span className="cy-popover-item-title">{t(item.labelKey)}</span>
                            </div>
                            {isSelected ? (
                              <IconCheck size={13} className="cy-popover-check" />
                            ) : null}
                          </button>
                        );
                      })}

                      <div className="cy-popover-divider" />

                      {/* Approval Reviewer segmented control */}
                      <div className="cy-perm-seg-section">
                        <div className="cy-popover-section-label">{t("chat.reviewerLabel")}</div>
                        <div
                          className="cy-perm-seg-group"
                          role="radiogroup"
                          aria-label={t("chat.reviewerLabel")}
                        >
                          {APPROVAL_REVIEWERS.map((opt) => {
                            const isActive = activeReviewer === opt.value;
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                role="radio"
                                aria-checked={isActive}
                                className={cn(
                                  "cy-perm-seg-btn",
                                  isActive && "is-active",
                                  opt.value === "guardian_subagent" && isActive && "is-mint"
                                )}
                                title={t(opt.labelKey)}
                                onClick={() => {
                                  onChangePermissions?.({
                                    ...permissions,
                                    approvalsReviewer: opt.value,
                                  });
                                }}
                              >
                                <span>{t(opt.labelKey)}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Service Tier segmented control */}
                      <div className="cy-perm-seg-section">
                        <div className="cy-popover-section-label">
                          {t("chat.serviceTierLabel")}
                        </div>
                        <div
                          className="cy-perm-seg-group"
                          role="radiogroup"
                          aria-label={t("chat.serviceTierLabel")}
                        >
                          {SERVICE_TIERS.map((opt) => {
                            const isActive = activeServiceTier === opt.value;
                            return (
                              <button
                                key={opt.value || "default"}
                                type="button"
                                role="radio"
                                aria-checked={isActive}
                                className={cn(
                                  "cy-perm-seg-btn",
                                  isActive && "is-active",
                                  opt.value === "fast" && isActive && "is-mint"
                                )}
                                title={t(opt.labelKey)}
                                onClick={() => {
                                  onChangePermissions?.({
                                    ...permissions,
                                    serviceTier: opt.value || null,
                                  });
                                }}
                              >
                                <span>{t(opt.labelKey)}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Optional per-turn plugin toggles */}
                      {installedPlugins && installedPlugins.length > 0 ? (
                        <>
                          <div className="cy-popover-divider" />
                          <div className="cy-perm-plugins-section">
                            <div className="cy-perm-plugins-header">
                              <span className="cy-popover-section-label">
                                {t("chat.pluginsScopeLabel")}
                              </span>
                              <span className="cy-perm-plugins-meta cy-tabular">
                                {activeDisabledPluginCount === 0
                                  ? t("chat.pluginsAllEnabled")
                                  : t("chat.pluginsDisabledCount", {
                                      count: activeDisabledPluginCount,
                                    })}
                              </span>
                            </div>
                            <div className="cy-perm-plugins-list">
                              {installedPlugins.map((plugin) => {
                                const isEnabled = !disabledPluginSet.has(plugin.id);
                                const label = plugin.displayName || plugin.name;
                                return (
                                  <button
                                    key={plugin.id}
                                    type="button"
                                    role="switch"
                                    aria-checked={isEnabled}
                                    className={cn(
                                      "cy-perm-plugin-row",
                                      !isEnabled && "is-off"
                                    )}
                                    onClick={() => handleTogglePluginForTurn(plugin.id)}
                                    title={label}
                                  >
                                    <span className="cy-perm-plugin-name">{label}</span>
                                    <span
                                      className={cn("cy-perm-switch", isEnabled && "is-on")}
                                      aria-hidden="true"
                                    >
                                      <span className="cy-perm-switch-thumb" />
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        </>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
          {!isDot && devModeEnabled ? (
            <div className="cy-popover-anchor" data-cy-popover="promptInjection">
              <button
                type="button"
                className={cn(
                  "cy-composer-trigger",
                  openMenu === "promptInjection" && "is-open",
                  injectionSummary.activeCount > 0 && "is-accent"
                )}
                disabled={disabled}
                aria-haspopup="dialog"
                aria-expanded={openMenu === "promptInjection"}
                onClick={() => toggleMenu("promptInjection")}
                title={t("promptInjection.popoverTitle")}
              >
                <IconSparkles size={13} />
                <span className="cy-composer-trigger-label">
                  {t("promptInjection.triggerLabel")}
                </span>
                {injectionSummary.activeCount > 0 ? (
                  <span className="cy-composer-mode-badge cy-tabular">
                    {injectionSummary.activeCount}
                  </span>
                ) : null}
                <IconChevronDown size={12} className="cy-composer-trigger-caret" />
              </button>
              {paintedMenu === "promptInjection" ? (
                <ComposerPromptInjectionPopover
                  globalSettings={promptInjectionSettings}
                  chatInjection={v1ChatSettings?.prompt_injection}
                  canEditChatSettings={Boolean(v1ChatSettings && onChangeV1Settings)}
                  oneShotPrefix={oneShotPrefix}
                  onChangeOneShotPrefix={setOneShotPrefix}
                  onSaveChatInjection={handleSaveChatPromptInjection}
                  onOpenSettings={onOpenPromptInjectionSettings}
                  onClose={() => setOpenMenu(null)}
                  closingProps={closingProps}
                />
              ) : null}
            </div>
          ) : null}
          </>}
        </div>

        <div className="cy-composer-tools-right">
          {!isDot && contextMeter}
          {workspaceLabel && !showNewChatBanner ? (
            <span className="cy-composer-workspace-pill" title={workspaceLabel}>
              <IconFolder size={11} />
              <span>{workspaceLabel}</span>
            </span>
          ) : null}

          {!isDot && isRunning && onInterrupt ? (
            <button
              type="button"
              className="cy-composer-interrupt-btn"
              disabled={disabled}
              onClick={onInterrupt}
              title={stopLabel}
              aria-label={stopLabel}
            >
              <IconStop size={12} />
              <span>{stopLabel}</span>
            </button>
          ) : null}

          {!isDot ? (
            <button
              type="button"
              className={cn(
                "cy-composer-send",
                canSend && "is-ready"
              )}
              disabled={!canSend}
              onClick={() => void doSubmit()}
              title={sendHint ?? sendLabel}
              aria-label={sendLabel}
              aria-description={sendHint}
            >
              {isBusy ? (
                <IconRefresh size={15} className="cy-spin" />
              ) : (
                <IconSend size={15} />
              )}
            </button>
          ) : null}
        </div>
      </div>
      ) : null}
    </div>
  );
}
