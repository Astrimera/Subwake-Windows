import { useRoomDisclosure } from "../lib/useRoomDisclosure";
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
import { getComposerDraft } from "../lib/composerDraft";
import {
  applyDroppedFilesToDraft,
  isExternalFileDrag,
  resolveDroppedFiles,
} from "../lib/droppedFiles";
import {
  basename,
  cn,
  formatBytes,
  modelEfforts,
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
import { workApi } from "../lib/responsibilities";
import { CustomSelect } from "./CustomSelect";
import { IntensitySliders } from "./IntensitySliders";
import { PermissionMatrix } from "./PermissionMatrix";
import type {
  ComposerAttachment,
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
  V1ChatSettings,
  V1ExtensionsCatalog,
  V1GlobalPermissionPatch,
  V1GlobalPermissions,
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
  IconImage,
  IconMic,
  IconMicOff,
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
  variant?: "default" | "dot";
  isTopCoordinator?: boolean;
  draftKey: string;
  contextChatId?: string;
  disabled?: boolean;
  sending?: boolean;
  connections: ModelConnections | null;
  models: NativeModel[];
  selectedModel: string;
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
  prefill?: ComposerPrefill | null;
  onConsumePrefill?: () => void;
  onInterrupt?: () => void;
  onChangeModel: (model: string) => void;
  onChangeEffort: (effort: string) => void;
  onChangeServiceTier?: (tier: string | null) => void;
  onChangeIntensity?: (intensity: TaskIntensity) => void;
  onChangeModelIntensity?: (intensity: ModelIntensity) => void;
  onChangeTaskPrecision?: (precision: TaskPrecision) => void;
  onChangeIntensityPair?: (modelIntensity: ModelIntensity, taskPrecision: TaskPrecision) => void;
  onOpenIntensitySettings?: () => void;
  onChangePermissions?: (perm: PermissionSelection) => void;
  onOpenModels?: () => void;
  onOpenCliWorkers?: () => void;
  v1ChatSettings?: V1ChatSettings | null;
  globalPermissions?: V1GlobalPermissions | null;
  onChangeGlobalPermissions?: (patch: V1GlobalPermissionPatch) => void;
  v1Roles?: V1Role[];
  v1Extensions?: V1ExtensionsCatalog | null;
  globalCoordinator?: boolean;
  onChangeV1Settings?: (settings: V1ChatSettings) => Promise<void> | void;
  onSubmit: (payload: {
    text: string;
    attachments: ComposerAttachment[];
    input: Array<Record<string, unknown>>;
  }) => Promise<void>;
}

type PopoverKind = "model" | "effort" | "speed" | "intensity" | "permissions" | "target" | null;

interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
  readonly confidence: number;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionResultListLike {
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResultLike;
}

interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionErrorEventLike extends Event {
  readonly error: string;
  readonly message?: string;
}

interface SpeechRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: ((this: SpeechRecognitionLike, ev: Event) => void) | null;
  onend: ((this: SpeechRecognitionLike, ev: Event) => void) | null;
  onerror: ((this: SpeechRecognitionLike, ev: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((this: SpeechRecognitionLike, ev: SpeechRecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const CODE_EXT_RE =
  /\.(tsx?|jsx?|mjs|cjs|rs|py|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|css|scss|less|html?|vue|svelte|json|toml|ya?ml|sql|sh|ps1|bat|md|mdx)$/i;
const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const MENTION_DEBOUNCE_MS = 140;
const MENTION_LIMIT = 8;
const MENTION_CANCEL_TOKEN = "composer-mention";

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

interface UnifiedModelOption {
  id: string;
  label: string;
  sublabel: string;
  source: "api" | "openai";
  isChatgpt: boolean;
  efforts: string[];
  serviceTiers: V1ServiceTierOption[];
  defaultEffort?: string | null;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Could not read image data"));
      }
    };
    reader.onerror = () => reject(reader.error || new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_EXT_RE.test(file.name);
}

function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function appendTranscript(base: string, addition: string): string {
  const clean = addition.trim();
  if (!clean) return base;
  if (!base) return clean;
  if (/[\s\n]$/.test(base)) return `${base}${clean}`;
  const lastChar = base.charAt(base.length - 1);
  const firstChar = clean.charAt(0);
  if (CJK_RE.test(lastChar) && CJK_RE.test(firstChar)) {
    return `${base}${clean}`;
  }
  return `${base} ${clean}`;
}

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

function detectMentionAtCursor(value: string, cursor: number): MentionTrigger | null {
  if (cursor <= 0 || cursor > value.length) return null;
  const before = value.slice(0, cursor);
  const match = /(?:^|\s)@([^\s@]+)$/.exec(before);
  if (!match) return null;
  const query = match[1];
  if (!query) return null;
  const atIndex = cursor - query.length - 1;
  if (atIndex < 0 || value.charAt(atIndex) !== "@") return null;
  return {
    start: atIndex,
    end: cursor,
    query,
  };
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
  variant = "default",
  isTopCoordinator = false,
  draftKey,
  contextChatId,
  disabled = false,
  sending = false,
  connections,
  models,
  selectedModel,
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
  onChangePermissions,
  onOpenModels,
  onOpenCliWorkers,
  v1ChatSettings,
  globalPermissions,
  onChangeGlobalPermissions,
  v1Roles,
  v1Extensions,
  globalCoordinator = false,
  onChangeV1Settings,
  onSubmit,
}: ComposerProps) {
  const { t, locale } = useI18n();
  const store = getComposerDraft(draftKey);
  const { content, sending: localSending } = useSyncExternalStore(store.subscribe, store.snapshot);
  const { text, attachments, mentions } = content;
  const { setText, setAttachments } = store;
  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const { shown: paintedMenu, closingProps } = useRoomDisclosure(openMenu);
  const isDot = variant === "dot";
  const [dotToolsOpen, setDotToolsOpen] = useState(false);
  const [targetSearch, setTargetSearch] = useState("");
  const [focused, setFocused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dropHint, setDropHint] = useState("");
  const [sendLaunching, setSendLaunching] = useState(false);

  // @file mention autocomplete state
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null);
  const [mentionDismissedKey, setMentionDismissedKey] = useState<string | null>(null);
  const [mentionMatches, setMentionMatches] = useState<NativeFuzzyFileMatch[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionHasResult, setMentionHasResult] = useState(false);
  const [mentionOffline, setMentionOffline] = useState(false);
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0);

  // Voice dictation state
  const voiceSupported = useMemo(() => Boolean(getSpeechRecognitionCtor()), []);
  const [isListening, setIsListening] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState("");
  const [voiceHint, setVoiceHint] = useState("");

  const shellRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mentionListRef = useRef<HTMLDivElement | null>(null);
  const targetSearchInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const textRef = useRef<string>(text);
  textRef.current = text;
  const lastPrefillNonceRef = useRef<number | null>(null);
  const prefillRafRef = useRef<number | null>(null);
  const mentionReqSeqRef = useRef(0);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const voiceHintTimerRef = useRef<number | null>(null);
  const dropHintTimerRef = useRef<number | null>(null);
  const sendLaunchTimerRef = useRef<number | null>(null);

  const effectiveWorkspaceRoot = useMemo(() => {
    const direct = workspaceRoot?.trim();
    if (direct) return direct;
    if (newChatTarget?.kind === "project" && newChatTarget.cwd?.trim()) {
      return newChatTarget.cwd.trim();
    }
    return "";
  }, [newChatTarget, workspaceRoot]);

  const mentionKey = mentionTrigger ? `${mentionTrigger.start}:${mentionTrigger.query}` : null;
  const mentionActive = Boolean(
    effectiveWorkspaceRoot &&
      mentionTrigger &&
      mentionTrigger.query.length >= 1 &&
      mentionKey !== mentionDismissedKey &&
      !disabled
  );
  const showMentionPopover = Boolean(
    mentionActive && !mentionOffline && (mentionLoading || mentionHasResult)
  );

  const stopVoiceRecognition = useCallback((abort = false) => {
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onstart = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        if (abort) {
          rec.abort();
        } else {
          rec.stop();
        }
      } catch {
        // ignore recognition stop errors
      }
    }
    setIsListening(false);
    setInterimTranscript("");
  }, []);

  const flashVoiceHint = useCallback((message: string) => {
    setVoiceHint(message);
    if (voiceHintTimerRef.current !== null) {
      window.clearTimeout(voiceHintTimerRef.current);
    }
    voiceHintTimerRef.current = window.setTimeout(() => {
      setVoiceHint("");
      voiceHintTimerRef.current = null;
    }, 4200);
  }, []);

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

  // Cleanup voice recognition & timers on unmount
  useEffect(() => {
    return () => {
      stopVoiceRecognition(true);
      if (voiceHintTimerRef.current !== null) {
        window.clearTimeout(voiceHintTimerRef.current);
      }
      if (dropHintTimerRef.current !== null) {
        window.clearTimeout(dropHintTimerRef.current);
      }
      if (sendLaunchTimerRef.current !== null) {
        window.clearTimeout(sendLaunchTimerRef.current);
      }
      if (prefillRafRef.current !== null) {
        window.cancelAnimationFrame(prefillRafRef.current);
      }
    };
  }, [stopVoiceRecognition]);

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
    const maxHeight = 220;
    if (!text) {
      el.style.height = `${minHeight}px`;
      el.style.overflowY = "hidden";
      return;
    }
    el.style.overflowY = "hidden";
    el.style.height = `${minHeight}px`;
    const measured = el.scrollHeight;
    const nextHeight = Math.max(minHeight, Math.min(measured, maxHeight));
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = measured > maxHeight ? "auto" : "hidden";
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

  const filteredProjects = useMemo(() => {
    const q = targetSearch.trim().toLowerCase();
    if (!q) return sortedProjects;
    return sortedProjects.filter((p) => {
      const label = (p.label || basename(p.cwd)).toLowerCase();
      return label.includes(q) || p.cwd.toLowerCase().includes(q);
    });
  }, [sortedProjects, targetSearch]);

  // Reset target search whenever target popover closes, and auto-focus search input when opened
  useEffect(() => {
    if (openMenu !== "target") {
      setTargetSearch("");
      return;
    }
    if (!showTargetSearch) return;
    const frame = window.requestAnimationFrame(() => {
      targetSearchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [openMenu, showTargetSearch]);

  // Close popovers, dot tools tray & mention menu on outside click, Escape, or window blur
  useEffect(() => {
    if (!openMenu && !showMentionPopover && !dotToolsOpen) return;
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
        if (composingRef.current || event.isComposing) return;
        event.stopPropagation();
        if (showMentionPopover && mentionKey) {
          setMentionDismissedKey(mentionKey);
        } else if (openMenu) {
          setOpenMenu(null);
        } else if (dotToolsOpen) {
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
  }, [dotToolsOpen, mentionKey, openMenu, showMentionPopover]);

  // Debounced fuzzyFileSearch RPC for @file mentions
  useEffect(() => {
    if (!mentionActive || !mentionTrigger || !effectiveWorkspaceRoot) {
      setMentionLoading(false);
      if (!mentionTrigger) {
        setMentionMatches([]);
        setMentionHasResult(false);
        setMentionOffline(false);
      }
      return;
    }

    if (!hasDesktopBridge()) {
      setMentionLoading(false);
      setMentionOffline(true);
      setMentionMatches([]);
      return;
    }

    // Legacy Codex app-server fuzzyFileSearch RPC removed in Subwake v0.3.0
    setMentionMatches([]);
    setMentionHasResult(false);
    setMentionLoading(false);
    setMentionOffline(true);
    return undefined;
  }, [effectiveWorkspaceRoot, mentionActive, mentionTrigger]);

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
      const before = text.slice(0, mentionTrigger.start);
      const after = text.slice(mentionTrigger.end);
      const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
      const inserted = `@${relativePath}${needsTrailingSpace ? " " : ""}`;
      const nextText = `${before}${inserted}${after}`;
      const nextCursor =
        before.length + inserted.length + (!needsTrailingSpace && after.startsWith(" ") ? 1 : 0);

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

  // Build unified model options from connections.preferenceModels + gated native OpenAI models
  const modelOptions = useMemo<UnifiedModelOption[]>(() => {
    const list: UnifiedModelOption[] = [];
    const seenIds = new Set<string>();
    const seenOpenaiSlugs = new Set<string>();
    const allowNativeOpenAI = Boolean(connections?.openai || connections?.chatgpt);
    const customModelById = new Map((connections?.models || []).map((m) => [m.id, m]));
    const customModelIds = new Set(customModelById.keys());

    const isPlaceholderModel = (id: string | undefined | null, model?: string | null): boolean =>
      !id || id === "subwake-unconfigured" || model === "subwake-unconfigured";

    const nativeById = new Map<string, NativeModel>();
    for (const m of models) {
      if (isPlaceholderModel(m.id, m.model)) continue;
      nativeById.set(m.id, m);
      if (m.model) nativeById.set(m.model, m);
    }

    for (const pref of connections?.preferenceModels || []) {
      if (isPlaceholderModel(pref.id, pref.model)) continue;
      if (pref.source === "openai" && !allowNativeOpenAI) continue;
      if (seenIds.has(pref.id)) continue;
      const customMatch = customModelById.get(pref.id);
      const nativeMatch = nativeById.get(pref.id) || nativeById.get(pref.model);
      const efforts = customMatch
        ? customMatch.efforts || []
        : pref.efforts && pref.efforts.length > 0
          ? pref.efforts
          : modelEfforts(nativeMatch);
      list.push({
        id: pref.id,
        label: pref.name || pref.model || pref.id,
        sublabel: pref.model && pref.model !== pref.name ? pref.model : "",
        source: pref.source,
        isChatgpt: pref.auth === "chatgpt" || pref.source === "openai",
        efforts,
        serviceTiers: pref.serviceTiers || nativeMatch?.serviceTiers || [],
        defaultEffort: nativeMatch?.defaultReasoningEffort ?? null,
      });
      seenIds.add(pref.id);
      if (pref.source === "openai") {
        seenOpenaiSlugs.add(pref.id);
        if (pref.model) seenOpenaiSlugs.add(pref.model);
      }
    }

    for (const custom of connections?.models || []) {
      if (isPlaceholderModel(custom.id, custom.model)) continue;
      if (seenIds.has(custom.id)) continue;
      const nativeMatch = nativeById.get(custom.id) || nativeById.get(custom.model);
      const efforts =
        custom.efforts && custom.efforts.length > 0
          ? custom.efforts
          : modelEfforts(nativeMatch);
      list.push({
        id: custom.id,
        label: custom.name || custom.model || custom.id,
        sublabel: custom.model && custom.model !== custom.name ? custom.model : "",
        source: "api",
        isChatgpt: false,
        efforts,
        serviceTiers: [],
        defaultEffort: nativeMatch?.defaultReasoningEffort ?? null,
      });
      seenIds.add(custom.id);
    }

    if (allowNativeOpenAI) {
      for (const native of models) {
        if (
          native.hidden ||
          isPlaceholderModel(native.id, native.model) ||
          native.id.startsWith("subwake-custom-") ||
          customModelIds.has(native.id)
        ) {
          continue;
        }
        if (
          seenIds.has(native.id) ||
          seenOpenaiSlugs.has(native.id) ||
          (native.model && seenOpenaiSlugs.has(native.model))
        ) {
          continue;
        }
        list.push({
          id: native.id,
          label: native.displayName || native.model || native.id,
          sublabel:
            native.model && native.model !== native.displayName ? native.model : "",
          source: "openai",
          isChatgpt: native.auth !== "api",
          efforts: modelEfforts(native),
          serviceTiers: native.serviceTiers || [],
          defaultEffort: native.defaultReasoningEffort ?? null,
        });
        seenIds.add(native.id);
        seenOpenaiSlugs.add(native.id);
        if (native.model) seenOpenaiSlugs.add(native.model);
      }
    }

    return list;
  }, [connections, models]);

  const modelReference = selectedModel && selectedModel !== "subwake-unconfigured" ? selectedModel : null;
  const activeModelOption = useMemo(() => {
    if (modelReference) {
      const exact = modelOptions.find((model) => model.id === modelReference);
      if (exact) return exact;
      const aliases = modelOptions.filter((model) => (model.sublabel || model.label) === modelReference);
      return aliases.length === 1 ? aliases[0] : null;
    }
    const defaultNative = models.find(
      (m) => m.isDefault && m.id !== "subwake-unconfigured" && m.model !== "subwake-unconfigured"
    );
    if (defaultNative) {
      return modelOptions.find((m) => m.id === defaultNative.id) || null;
    }
    return modelOptions[0] || null;
  }, [modelOptions, models, modelReference]);

  const contextModel = models.find((m) => m.id === activeModelOption?.id);
  const contextMeter = !v1ChatSettings?.acp_worker_id && contextChatId && contextModel?.contextTokens ? (
    <ContextMeter key={contextChatId} chatId={contextChatId} modelId={contextModel.id}
      windowTokens={contextModel.contextTokens} />
  ) : null;
  const activeModelLabel = !modelReference
    ? t("chat.modelDefault")
    : activeModelOption?.label || t("models.unavailableModel", { id: modelReference });

  // Dynamically compute supported reasoning efforts for current model
  const supportedEfforts = useMemo(() => {
    const raw = new Set<string>(activeModelOption?.efforts || []);
    if (selectedEffort) raw.add(selectedEffort);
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
  const permissionLabel = t(globalPermissions ? "v1.permGlobal" : "chat.permissionsLabel");

  const [cliWorkers, setCliWorkers] = useState<V1AcpWorker[]>([]);
  const [detectedCliCount, setDetectedCliCount] = useState(0);
  const loadCliWorkers = useCallback(() => {
    if (!isV1PermMode || !hasDesktopBridge()) return;
    void workApi
      .acpWorkers()
      .then((res) => {
        setCliWorkers((res?.items || []).filter((w) => w.enabled));
        setDetectedCliCount(
          (res?.detected || []).filter((d) => d.available).length
        );
      })
      .catch(() => {});
  }, [isV1PermMode]);

  useEffect(() => {
    loadCliWorkers();
  }, [loadCliWorkers, v1ChatSettings?.acp_worker_id]);

  useEffect(() => {
    if (openMenu === "model" && !isTopCoordinator) {
      loadCliWorkers();
    }
  }, [isTopCoordinator, loadCliWorkers, openMenu]);

  const activeCliWorker = useMemo(() => {
    const boundId = v1ChatSettings?.acp_worker_id;
    if (!boundId) return null;
    return cliWorkers.find((w) => w.id === boundId) || null;
  }, [cliWorkers, v1ChatSettings?.acp_worker_id]);

  const emitV1Settings = useCallback(
    (updater: (current: V1ChatSettings) => V1ChatSettings) => {
      if (!v1ChatSettings || !onChangeV1Settings) return;
      const base: V1ChatSettings = {
        role_id: v1ChatSettings.role_id ?? null,
        model_id: v1ChatSettings.model_id ?? null,
        effort: v1ChatSettings.effort ?? null,
        service_tier: v1ChatSettings.service_tier ?? null,
        task_intensity: v1ChatSettings.task_intensity ?? taskIntensity,
        model_intensity: v1ChatSettings.model_intensity ?? activeModelIntensity,
        task_precision: v1ChatSettings.task_precision ?? activeTaskPrecision,
        permission_ceiling: v1ChatSettings.permission_ceiling,
        agent_mode: v1ChatSettings.agent_mode ?? null,
        acp_worker_id: v1ChatSettings.acp_worker_id ?? null,
        permissions: {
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
    [activeModelIntensity, activeTaskPrecision, onChangeV1Settings, taskIntensity, v1ChatSettings]
  );

  const handleToggleV1Extension = useCallback(
    (kind: "skills" | "mcp_servers" | "plugins", id: string) => {
      emitV1Settings((curr) => {
        const list = curr[kind];
        const exists = list.includes(id);
        return {
          ...curr,
          [kind]: exists ? list.filter((item) => item !== id) : [...list, id],
        };
      });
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
  }, [fullAccess, permissionLabel, t, v1Permissions]);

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
    fullAccess,
    isV1PermMode,
    permissionLabel,
    t,
    v1Permissions,
  ]);

  const isBusy = sending || localSending;
  const isUnconfigured = mode === "coordinator" && Boolean(connections &&
    (connections.probeCounts ? connections.probeCounts.configured === 0 : !connections.ready));
  const canSend =
    !disabled &&
    !isBusy &&
    !isUnconfigured &&
    attachments.every((item) => item.path || item.dataUrl) &&
    (text.trim().length > 0 || attachments.length > 0);

  const appendAttachments = useCallback((incoming: ComposerAttachment[]) => {
    if (incoming.length === 0) return;
    setAttachments((prev) => {
      const existingPaths = new Set(prev.map((item) => item.path).filter(Boolean));
      const next = [...prev];
      for (const item of incoming) {
        if (item.path && existingPaths.has(item.path)) continue;
        if (item.path) existingPaths.add(item.path);
        next.push(item);
      }
      return next;
    });
  }, []);

  const handlePickFiles = useCallback(async () => {
    if (disabled || isBusy) return;
    try {
      const result = await desktopBridge.pickFiles();
      if (result.canceled || !result.files.length) return;
      const mapped: ComposerAttachment[] = result.files.map((file) => ({
        id: makeRequestId(),
        path: file.path,
        name: file.name,
        size: file.size,
        kind: file.isImage ? "image" : "file",
      }));
      appendAttachments(mapped);
      textareaRef.current?.focus();
    } catch {
      // ignore picker errors
    }
  }, [appendAttachments, disabled, isBusy]);

  const handleToggleVoice = useCallback(() => {
    if (disabled || isBusy) return;
    if (isListening) {
      stopVoiceRecognition(false);
      textareaRef.current?.focus();
      return;
    }

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      flashVoiceHint(t("chat.voiceUnsupported"));
      return;
    }

    try {
      const recognition = new Ctor();
      recognition.lang = locale;
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;

      recognition.onstart = () => {
        setIsListening(true);
        setVoiceHint("");
        setInterimTranscript("");
      };

      recognition.onresult = (event) => {
        let finalChunk = "";
        let interimChunk = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          const piece = result?.[0]?.transcript || "";
          if (!piece) continue;
          if (result.isFinal) {
            finalChunk += piece;
          } else {
            interimChunk += piece;
          }
        }
        if (finalChunk.trim()) {
          setText((prev) => appendTranscript(prev, finalChunk));
        }
        setInterimTranscript(interimChunk.trim());
      };

      recognition.onerror = (event) => {
        const code = event.error || "";
        stopVoiceRecognition(true);
        if (
          code === "not-allowed" ||
          code === "service-not-allowed" ||
          code === "audio-capture" ||
          code === "language-not-supported"
        ) {
          flashVoiceHint(t("chat.voiceUnsupported"));
        }
      };

      recognition.onend = () => {
        if (recognitionRef.current === recognition) {
          recognitionRef.current = null;
        }
        setIsListening(false);
        setInterimTranscript("");
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch {
      stopVoiceRecognition(true);
      flashVoiceHint(t("chat.voiceUnsupported"));
    }
  }, [disabled, flashVoiceHint, isBusy, isListening, locale, stopVoiceRecognition, t]);

  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) return;

      const imageFiles: File[] = [];
      let hasPlainText = false;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        } else if (item.kind === "string" && item.type === "text/plain") {
          hasPlainText = true;
        }
      }

      if (imageFiles.length === 0) return;
      if (!hasPlainText) {
        event.preventDefault();
      }

      void Promise.all(
        imageFiles.map(async (file, idx) => {
          const dataUrl = await readFileAsDataUrl(file);
          const ext = (file.type.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "");
          const att: ComposerAttachment = {
            id: makeRequestId(),
            name: file.name || `image-${Date.now()}-${idx + 1}.${ext}`,
            kind: "image",
            size: file.size,
            dataUrl,
          };
          return att;
        })
      )
        .then((created) => appendAttachments(created))
        .catch(() => {});
    },
    [appendAttachments]
  );

  const handleDragEnter = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (disabled || isUnconfigured) return;
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setDragging(true);
    },
    [disabled, isUnconfigured]
  );

  const handleDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (disabled || isUnconfigured) return;
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    [disabled, isUnconfigured]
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
      if (disabled || isUnconfigured) return;

      const files = Array.from(event.dataTransfer?.files || []);
      if (files.length === 0) return;

      void resolveDroppedFiles(files)
        .then((outcome) => {
          const applied = applyDroppedFilesToDraft(draftKey, outcome);
          if (applied.notice) {
            flashDropHint(applied.notice);
          }
          textareaRef.current?.focus();
        })
        .catch(() => {
          flashDropHint("读取拖入的文件失败，请重试或点击 + 号选择");
        });
    },
    [disabled, draftKey, flashDropHint, isUnconfigured]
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
    if (!canSend) return;
    if (isListening) {
      stopVoiceRecognition(false);
    }

    const trimmed = text.trim();
    const effectiveText =
      trimmed || attachments.map((att) => att.name).join(", ");
    if (!effectiveText) return;

    const input: Array<Record<string, unknown>> = [
      { type: "text", text: effectiveText, text_elements: [] },
    ];

    if (mentions.size > 0) {
      const seenMentionPaths = new Set<string>();
      for (const [relPath, entry] of mentions) {
        if (effectiveText.includes(`@${relPath}`) && !seenMentionPaths.has(entry.path)) {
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
    setOpenMenu(null);
    setMentionTrigger(null);
    setMentionDismissedKey(null);
    setMentionMatches([]);
    setMentionHasResult(false);
    if (!store.beginSend(content)) return;
    setSendLaunching(true);
    if (sendLaunchTimerRef.current !== null) {
      window.clearTimeout(sendLaunchTimerRef.current);
    }
    sendLaunchTimerRef.current = window.setTimeout(() => {
      setSendLaunching(false);
      sendLaunchTimerRef.current = null;
    }, 460);
    try {
      await onSubmit({
        text: effectiveText,
        attachments: currentAttachments,
        input,
      });
      store.finishSend(content, true);
    } catch {
      store.finishSend(content, false);
    }
  }, [attachments, canSend, content, isListening, mentions, onSubmit, stopVoiceRecognition, store, text]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const isComposing =
        composingRef.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229;

      if (showMentionPopover && !isComposing) {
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
          (event.key === "Tab" ||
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
        void doSubmit();
      }
    },
    [
      doSubmit,
      handleSelectMention,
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
    if (placeholderOverride) return placeholderOverride;
    if (mode === "history") return t("chat.historyComposerPlaceholder");
    if (mode === "codex") return t("codex.placeholder");
    return t("chat.composerPlaceholder");
  }, [mode, placeholderOverride, t]);

  if (isUnconfigured) {
    return (
      <div className="cy-composer-gate" role="region" aria-label={t("chat.configureModels")}>
        <div className="cy-composer-gate-copy">
          <span className="cy-composer-gate-icon" aria-hidden="true">
            <IconCpu size={18} />
          </span>
          <p className="cy-composer-gate-text">{t("chat.unconfiguredHint")}</p>
        </div>
        {onOpenModels ? (
          <button
            type="button"
            className="cy-btn cy-btn-primary"
            onClick={onOpenModels}
          >
            <IconSparkles size={14} />
            <span>{t("chat.configureModels")}</span>
          </button>
        ) : null}
      </div>
    );
  }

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
        isRunning && "is-running",
        sendLaunching && "is-sent-pulse"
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
                <span className="cy-mention-count cy-tabular">{mentionMatches.length}</span>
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
              <div className="cy-mention-empty">{t("chat.mentionEmpty")}</div>
            ) : null}
          </div>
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
                    <span className="cy-composer-banner-label">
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
                role="listbox"
                aria-label={t("chat.changeTargetProject")}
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
                      onChange={(e) => setTargetSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter" && filteredProjects.length === 1) {
                          e.preventDefault();
                          const only = filteredProjects[0];
                          onChangeNewChatTarget({
                            kind: "project",
                            projectId: only.id,
                            cwd: only.cwd,
                            label: only.label || basename(only.cwd) || only.cwd,
                          });
                          setOpenMenu(null);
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
                          setTargetSearch("");
                          targetSearchInputRef.current?.focus();
                        }}
                        title={t("app.close")}
                        aria-label={t("app.close")}
                      >
                        <IconX size={12} />
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <div className="cy-target-list">
                  <button
                    type="button"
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
                            <span className="cy-target-option-sub cy-mono">
                              {project.cwd}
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

      {isRunning ? (
        <div className="cy-composer-steer-bar" role="status">
          <span className="cy-status-dot" data-tone="active" aria-hidden="true" />
          <span className="cy-composer-steer-text">
            {mode === "coordinator" ? t("v1.steerHint") : t("codex.steerHint")}
          </span>
        </div>
      ) : null}

      {dragging ? (
        <div className="cy-composer-drop-cue" role="status">
          <IconPaperclip size={13} />
          <span>松开鼠标即可添加为附件</span>
        </div>
      ) : dropHint ? (
        <div className="cy-composer-drop-hint" role="status">
          <IconCheck size={12} />
          <span>{dropHint}</span>
        </div>
      ) : null}

      {attachments.length > 0 ? (
        <div className="cy-composer-chips">
          {attachments.map((att) => (
            <div key={att.id} className="cy-composer-chip">
              {att.kind === "image" && att.dataUrl ? (
                <img
                  src={att.dataUrl}
                  alt={att.name}
                  className="cy-composer-chip-thumb"
                />
              ) : (
                <span className="cy-composer-chip-icon" aria-hidden="true">
                  {att.kind === "image" ? <IconImage size={14} /> : <IconFile size={14} />}
                </span>
              )}
              <div className="cy-composer-chip-info">
                <span className="cy-composer-chip-name" title={att.path || att.name}>
                  {att.name}
                </span>
                {!att.path && !att.dataUrl ? (
                  <span className="cy-composer-chip-size" role="status">{t("chat.attachmentReselect")}</span>
                ) : att.size ? (
                  <span className="cy-composer-chip-size cy-tabular">
                    {formatBytes(att.size)}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                className="cy-composer-chip-remove"
                onClick={() => handleRemoveAttachment(att.id)}
                aria-label={t("app.delete")}
                title={t("app.delete")}
              >
                <IconX size={12} />
              </button>
            </div>
          ))}
        </div>
      ) : null}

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
          className={cn("cy-composer-textarea", isDot && "is-dot-textarea")}
          rows={1}
          value={text}
          disabled={disabled || isBusy}
          placeholder={resolvedPlaceholder}
          aria-label={resolvedPlaceholder}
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
            <button
              type="button"
              className={cn(
                "cy-composer-dot-tune",
                (dotToolsOpen || Boolean(openMenu)) && "is-active"
              )}
              disabled={disabled}
              aria-expanded={dotToolsOpen}
              onClick={() => {
                setDotToolsOpen((prev) => {
                  if (prev) setOpenMenu(null);
                  return !prev;
                });
              }}
              title={`${activeModelLabel}${selectedEffort ? ` · ${selectedEffort}` : ""} · ${activeSandboxLabel}`}
              aria-label={`${activeModelLabel} · ${activeSandboxLabel}`}
            >
              <IconSliders size={15} />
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
                title={mode === "coordinator" ? t("v1.cancelRun") : t("codex.stopTurn")}
                aria-label={mode === "coordinator" ? t("v1.cancelRun") : t("codex.stopTurn")}
              >
                <IconStop size={11} />
              </button>
            ) : null}

            <button
              type="button"
              className={cn(
                "cy-composer-send cy-composer-dot-send",
                canSend && "is-ready",
                sendLaunching && "is-launching"
              )}
              disabled={!canSend}
              onClick={() => void doSubmit()}
              title={isBusy ? t("chat.sending") : t("chat.sendButton")}
              aria-label={isBusy ? t("chat.sending") : t("chat.sendButton")}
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
                {interimTranscript || t("chat.voiceStop")}
              </span>
            </>
          ) : (
            <span className="cy-composer-voice-text">{voiceHint}</span>
          )}
        </div>
      ) : null}

      {!isDot || dotToolsOpen ? (
      <div className={cn("cy-composer-toolbar", isDot && "is-dot-tray")}>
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

          {/* Model selector (includes per-chat Agent Architecture & External CLI for non-top chats) */}
          <div className="cy-popover-anchor" data-cy-popover="model">
            {(() => {
              const showChatRuntimeControls =
                !isTopCoordinator &&
                isV1PermMode &&
                Boolean(v1ChatSettings) &&
                Boolean(onChangeV1Settings);
              const boundCliId = showChatRuntimeControls
                ? v1ChatSettings?.acp_worker_id || null
                : null;
              const explicitArchBadge =
                showChatRuntimeControls && !boundCliId
                  ? v1ChatSettings?.agent_mode === "codex"
                    ? "Codex"
                    : v1ChatSettings?.agent_mode === "subwake"
                      ? "Subwake"
                      : null
                  : null;
              return (
                <>
                  <button
                    type="button"
                    className={cn(
                      "cy-composer-trigger",
                      openMenu === "model" && "is-open",
                      Boolean(boundCliId) && "is-accent"
                    )}
                    disabled={disabled}
                    aria-haspopup="listbox"
                    aria-expanded={openMenu === "model"}
                    onClick={() => toggleMenu("model")}
                    title={
                      boundCliId
                        ? `外部 CLI：${activeCliWorker?.name || boundCliId}`
                        : explicitArchBadge
                          ? `${activeModelLabel} · ${explicitArchBadge}`
                          : activeModelLabel
                    }
                  >
                    {boundCliId ? <IconTerminal size={13} /> : <IconCpu size={13} />}
                    <span className="cy-composer-trigger-label">
                      {boundCliId ? activeCliWorker?.name || boundCliId : activeModelLabel}
                    </span>
                    {explicitArchBadge ? (
                      <span className="cy-composer-mode-badge">{explicitArchBadge}</span>
                    ) : null}
                    <IconChevronDown size={12} className="cy-composer-trigger-caret" />
                  </button>

                  {paintedMenu === "model" ? (
                    <div
                      {...closingProps}
                      className="cy-popover-menu cy-popover-models"
                      role="listbox"
                      aria-label={t("chat.modelDefault")}
                    >
                      {showChatRuntimeControls && v1ChatSettings ? (
                        <>
                          <div className="cy-model-arch-box">
                            <div className="cy-model-arch-head">
                              <span className="cy-popover-section-label cy-model-arch-label">
                                代理架构
                              </span>
                              <span className="cy-model-arch-hint">
                                {v1ChatSettings.agent_mode === "codex"
                                  ? "原生 Codex 运行时"
                                  : v1ChatSettings.agent_mode === "subwake"
                                    ? "Subwake 原生运行时"
                                    : "跟随全局架构设置"}
                              </span>
                            </div>
                            <div className="cy-model-arch-seg" role="group" aria-label="代理架构">
                              {(
                                [
                                  { value: null, label: "自动" },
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

                      <div className="cy-popover-section-label">{t("chat.modelDefault")}</div>
                      <button
                        type="button"
                        role="option"
                        aria-selected={!boundCliId && !modelReference}
                        className={cn(
                          "cy-popover-item",
                          !boundCliId && !modelReference && "is-selected"
                        )}
                        onClick={() => {
                          if (boundCliId) {
                            emitV1Settings((prev) => {
                              const next: V1ChatSettings = { ...prev };
                              delete next.acp_worker_id;
                              return next;
                            });
                          }
                          onChangeModel("");
                          setOpenMenu(null);
                        }}
                      >
                        <div className="cy-popover-item-main">
                          <span className="cy-popover-item-title">{t("chat.modelDefault")}</span>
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

                      {modelOptions.map((opt) => {
                        const isSelected = Boolean(
                          !boundCliId && modelReference && activeModelOption?.id === opt.id
                        );
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            className={cn("cy-popover-item", isSelected && "is-selected")}
                            onClick={() => {
                              if (boundCliId) {
                                emitV1Settings((prev) => {
                                  const next: V1ChatSettings = { ...prev };
                                  delete next.acp_worker_id;
                                  return next;
                                });
                              }
                              onChangeModel(opt.id);
                              setOpenMenu(null);
                            }}
                          >
                            <div className="cy-popover-item-main">
                              <div className="cy-popover-item-head">
                                <span className="cy-popover-item-title">{opt.label}</span>
                                <span
                                  className={cn(
                                    "cy-source-pill",
                                    opt.source === "api" ? "is-api" : "is-openai"
                                  )}
                                >
                                  {opt.isChatgpt
                                    ? t("models.sourceChatgpt")
                                    : opt.source === "api"
                                      ? t("models.sourceApi")
                                      : t("models.sourceOpenai")}
                                </span>
                              </div>
                              {opt.sublabel ? (
                                <span className="cy-popover-item-desc cy-mono">{opt.sublabel}</span>
                              ) : null}
                            </div>
                            {isSelected ? (
                              <IconCheck size={13} className="cy-popover-check" />
                            ) : null}
                          </button>
                        );
                      })}

                      {showChatRuntimeControls ? (
                        <>
                          <div className="cy-popover-divider" />
                          <div className="cy-popover-section-label">
                            外部 CLI 代理 ({cliWorkers.length})
                          </div>
                          {cliWorkers.length === 0 ? (
                            <div className="cy-model-cli-empty">
                              {detectedCliCount > 0
                                ? `检测到 ${detectedCliCount} 个本地 CLI，可在设置中一键接入`
                                : "暂无已接入 CLI（支持 agy / Claude / Codex / Gemini 等）"}
                            </div>
                          ) : (
                            cliWorkers.map((worker) => {
                              const isSelected = boundCliId === worker.id;
                              const protoTag = (worker.protocol || "cli").toUpperCase();
                              const descParts = [worker.kind, protoTag];
                              if (worker.model) descParts.push(worker.model);
                              return (
                                <button
                                  key={worker.id}
                                  type="button"
                                  role="option"
                                  aria-selected={isSelected}
                                  className={cn("cy-popover-item", isSelected && "is-selected")}
                                  onClick={() => {
                                    emitV1Settings((prev) => {
                                      const next: V1ChatSettings = { ...prev };
                                      next.acp_worker_id = worker.id;
                                      next.agent_mode = "subwake";
                                      return next;
                                    });
                                    setOpenMenu(null);
                                  }}
                                >
                                  <div className="cy-popover-item-main">
                                    <span className="cy-popover-item-title cy-model-cli-title">
                                      <IconTerminal size={12} />
                                      <span>{worker.name}</span>
                                    </span>
                                    <span className="cy-popover-item-desc">
                                      {descParts.join(" · ")}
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

                      {(mode === "coordinator" && onOpenModels) ||
                      (showChatRuntimeControls && onOpenCliWorkers) ? (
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
                                  ? `接入 / 管理外部 CLI（发现 ${detectedCliCount} 个）`
                                  : "管理外部 CLI 连接…"}
                              </span>
                            </button>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </>
              );
            })()}
          </div>

          {/* Reasoning effort selector */}
          <div className="cy-popover-anchor" data-cy-popover="effort">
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
                {selectedEffort || t("chat.effortDefault")}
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
                      {activeModelOption?.defaultEffort
                        ? ` · ${activeModelOption.defaultEffort}`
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
          </div>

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

          {/* Permissions & execution options popover (coordinator & codex modes) */}
          {mode !== "history" ? (
            <div className="cy-popover-anchor" data-cy-popover="permissions">
              <button
                type="button"
                className={cn(
                  "cy-composer-trigger",
                  openMenu === "permissions" && "is-open",
                  (!isV1PermMode && permissions.sandboxMode === "dangerFullAccess") ||
                    (isV1PermMode && (fullAccess ||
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
                    title={`${t("v1.chatExtensionsLabel")} (${v1ExtCount})`}
                    aria-label={`${t("v1.chatExtensionsLabel")} (${v1ExtCount})`}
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

                      {v1Roles && v1Roles.length > 0 ? (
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
                                }));
                              }}
                            />
                          </div>
                        </>
                      ) : null}

                      {v1Extensions &&
                      (v1Extensions.skills.length > 0 ||
                        v1Extensions.mcp_servers.length > 0 ||
                        v1Extensions.plugins.length > 0) ? (
                        <>
                          <div className="cy-popover-divider" />
                          <div className="cy-v1-ext-section">
                            <div className="cy-popover-section-label">
                              {t("v1.chatExtensionsLabel")}
                            </div>
                            <div className="cy-v1-ext-chips">
                              {v1Extensions.skills.map((skill) => {
                                const selected = (v1ChatSettings.skills || []).includes(skill.id);
                                return (
                                  <button
                                    key={`skill:${skill.id}`}
                                    type="button"
                                    role="switch"
                                    aria-checked={selected}
                                    className={cn("cy-v1-ext-chip", selected && "is-active")}
                                    title={skill.description || skill.name}
                                    onClick={() => handleToggleV1Extension("skills", skill.id)}
                                  >
                                    <span className="cy-v1-ext-chip-kind">Skill</span>
                                    <span className="cy-v1-ext-chip-name">{skill.name}</span>
                                  </button>
                                );
                              })}
                              {v1Extensions.mcp_servers.map((mcp) => {
                                const selected = (v1ChatSettings.mcp_servers || []).includes(
                                  mcp.id
                                );
                                return (
                                  <button
                                    key={`mcp:${mcp.id}`}
                                    type="button"
                                    role="switch"
                                    aria-checked={selected}
                                    className={cn("cy-v1-ext-chip", selected && "is-active")}
                                    title={mcp.spec.name}
                                    onClick={() =>
                                      handleToggleV1Extension("mcp_servers", mcp.id)
                                    }
                                  >
                                    <span className="cy-v1-ext-chip-kind">MCP</span>
                                    <span className="cy-v1-ext-chip-name">{mcp.spec.name}</span>
                                  </button>
                                );
                              })}
                              {v1Extensions.plugins.map((plugin) => {
                                const automatic = globalCoordinator && plugin.enabled_by_default === "coordinator";
                                const selected = automatic || (v1ChatSettings.plugins || []).includes(
                                  plugin.id
                                );
                                return (
                                  <button
                                    key={`plugin:${plugin.id}`}
                                    type="button"
                                    role="switch"
                                    aria-checked={selected}
                                    disabled={automatic}
                                    className={cn(
                                      "cy-v1-ext-chip",
                                      selected && "is-active",
                                      automatic && "is-auto"
                                    )}
                                    title={plugin.description || plugin.name}
                                    onClick={() => handleToggleV1Extension("plugins", plugin.id)}
                                  >
                                    <span className="cy-v1-ext-chip-kind">Plugin</span>
                                    <span className="cy-v1-ext-chip-name">{plugin.name}</span>
                                    {automatic ? (
                                      <span className="cy-v1-ext-chip-auto">
                                        {locale === "zh-CN" ? "默认" : "Auto"}
                                      </span>
                                    ) : null}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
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
              title={mode === "coordinator" ? t("v1.cancelRun") : t("codex.stopTurn")}
              aria-label={mode === "coordinator" ? t("v1.cancelRun") : t("codex.stopTurn")}
            >
              <IconStop size={12} />
              <span>{mode === "coordinator" ? t("v1.cancelRun") : t("codex.stopTurn")}</span>
            </button>
          ) : null}

          {!isDot ? (
            <button
              type="button"
              className={cn(
                "cy-composer-send",
                canSend && "is-ready",
                sendLaunching && "is-launching"
              )}
              disabled={!canSend}
              onClick={() => void doSubmit()}
              title={isBusy ? t("chat.sending") : t("chat.sendButton")}
              aria-label={isBusy ? t("chat.sending") : t("chat.sendButton")}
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
