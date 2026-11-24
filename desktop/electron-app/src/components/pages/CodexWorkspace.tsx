import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import DOMPurify from "dompurify";
import { useI18n } from "../../i18n";
import {
  basename,
  cn,
  formatBytes,
  groupCodexThreads,
  modelEfforts,
  normalizePath,
  resolveModelDisplayName,
  shouldShowTimeDivider,
  type CodexSidebarProject,
  type CodexThreadProjectGroup,
} from "../../lib/format";
import { highlightCode } from "../../lib/highlight";
import {
  desktopBridge,
  hasDesktopBridge,
  makeRequestId,
  nativeRespond,
  nativeRpc,
} from "../../lib/ipc";
import type {
  CodexLegacySidebarState,
  ComposerAttachment,
  GitBranchInfo,
  LocalProject,
  ModelConnections,
  NativeBackendStatus,
  NativeBackgroundTerminal,
  NativeEventPayload,
  NativeFileUpdateChange,
  NativeFuzzyFileMatch,
  NativeGuardianReview,
  NativeModel,
  NativePendingServerRequest,
  NativePlanState,
  NativePlanStep,
  NativePluginMarketplaceEntry,
  NativeProject,
  NativeQueuedSubmission,
  NativeThread,
  NativeThreadItem,
  NativeThreadSection,
  NativeThreadStatus,
  NativeTurn,
  PermissionSelection,
  StatusTone,
} from "../../types/protocol";
import {
  CodeYMarkLarge,
  CodeYMarkSmall,
  IconAlert,
  IconArchive,
  IconArrowDown,
  IconBook,
  IconBot,
  IconChat,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconClock,
  IconCopy,
  IconCpu,
  IconDatabase,
  IconEdit,
  IconExternalLink,
  IconFile,
  IconFileCode,
  IconFolder,
  IconFolderOpen,
  IconGitBranch,
  IconGlobe,
  IconImage,
  IconKey,
  IconLayers,
  IconPaperclip,
  IconPin,
  IconPlay,
  IconPlug,
  IconPlus,
  IconPuzzle,
  IconQuote,
  IconRefresh,
  IconSearch,
  IconSend,
  IconShield,
  IconSparkles,
  IconStop,
  IconTerminal,
  IconTrash,
  IconUndo,
  IconWrench,
  IconX,
  IconZap,
} from "../Icons";
import { MarkdownContent } from "../MarkdownContent";
import { TimeDivider } from "../MessageItem";
import "../../styles/codex-page.css";

export interface CodexWorkspaceProps {
  projects: LocalProject[];
  connections: ModelConnections | null;
  models: NativeModel[];
  defaultWorkspace: string;
  nativeStatus: NativeBackendStatus;
  onReconnectNative: () => void;
  initialPrompt?: {
    text: string;
    skillName?: string;
    skillPath?: string;
    nonce: number;
  } | null;
  onConsumeInitialPrompt?: () => void;
  initialThreadId?: { id: string; nonce: number } | null;
  onConsumeInitialThreadId?: () => void;
}

interface TokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

interface ThreadTokenUsageState {
  total: TokenUsageBreakdown;
  last: TokenUsageBreakdown;
  modelContextWindow: number | null;
}

interface ThreadListResponse {
  data: NativeThread[];
  nextCursor: string | null;
  backwardsCursor?: string | null;
}

interface ThreadTurnsListResponse {
  data: NativeTurn[];
  nextCursor: string | null;
  backwardsCursor: string | null;
}

interface ThreadReadResponse {
  thread: NativeThread;
}

interface ThreadSessionResponse {
  thread: NativeThread;
  model?: string;
  reasoningEffort?: string | null;
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
  sandbox?: { type?: string } | null;
  serviceTier?: string | null;
  disabledPluginIds?: string[];
}

interface InstalledPluginOption {
  id: string;
  name: string;
  displayName?: string;
}

interface GuardianWarningItem {
  id: string;
  message: string;
  atMs: number;
}

type ReviewModeKind = "uncommittedChanges" | "baseBranch" | "commit" | "custom";
type HeaderPopoverKind = "review" | "terminals" | "memory" | null;
type RunningSubmitMode = "steer" | "queue";

interface TurnStartResponse {
  turn: NativeTurn;
}

interface ReviewStartResponse {
  turn: NativeTurn;
  reviewThreadId: string;
}

interface FuzzyFileSearchResponse {
  files: NativeFuzzyFileMatch[];
}

interface UnifiedModelOption {
  id: string;
  label: string;
  sublabel: string;
  source: "api" | "openai";
  efforts: string[];
  defaultEffort?: string | null;
}

interface AttachedSkill {
  name: string;
  path: string;
}

interface MentionRef {
  name: string;
  path: string;
}

interface MentionQueryState {
  start: number;
  end: number;
  query: string;
}

type PopoverKind = "model" | "effort" | "permissions" | null;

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

const SANDBOX_OPTIONS: Array<{
  value: PermissionSelection["sandboxMode"];
  labelKey: string;
}> = [
  { value: "readOnly", labelKey: "chat.permReadOnly" },
  { value: "workspaceWrite", labelKey: "chat.permWorkspaceWrite" },
  { value: "dangerFullAccess", labelKey: "chat.permFullAccess" },
];

const APPROVAL_OPTIONS: Array<{
  value: PermissionSelection["approvalPolicy"];
  labelKey: string;
}> = [
  { value: "untrusted", labelKey: "chat.approvalUntrusted" },
  { value: "on-request", labelKey: "chat.approvalOnRequest" },
  { value: "never", labelKey: "chat.approvalNever" },
];

const REVIEWER_OPTIONS: Array<{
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

const DEFAULT_PERMISSIONS: PermissionSelection = {
  approvalPolicy: "on-request",
  sandboxMode: "workspaceWrite",
  approvalsReviewer: "user",
  serviceTier: null,
  disabledPluginIds: [],
};

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

const LS_CODEX_RAIL_W = "codey-codex-rail-w";
const DEFAULT_CODEX_RAIL_W = 268;
const MIN_CODEX_RAIL_W = 210;
const MAX_CODEX_RAIL_W = 420;

function readCodexRailWidth(): number {
  try {
    const raw = localStorage.getItem(LS_CODEX_RAIL_W);
    if (!raw) return DEFAULT_CODEX_RAIL_W;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_CODEX_RAIL_W;
    return Math.max(MIN_CODEX_RAIL_W, Math.min(MAX_CODEX_RAIL_W, Math.round(parsed)));
  } catch {
    return DEFAULT_CODEX_RAIL_W;
  }
}

const LS_CODEX_PINNED_OVERLAY = "codey-codex-pinned-overlay";
const LS_CODEX_COLLAPSED = "codey-codex-collapsed";
const PROJECTLESS_FILTER_VALUE = "__projectless__";
const RECENT_DEFAULT_LIMIT = 5;
const RECENT_EXPANDED_LIMIT = 15;
const PROJECTLESS_DEFAULT_LIMIT = 6;
const PROJECT_THREADS_DEFAULT_LIMIT = 5;
const DEFAULT_EXPANDED_ACTIVE_PROJECTS = 6;

const EMPTY_LEGACY_SIDEBAR_STATE: CodexLegacySidebarState = {
  pinnedThreadIds: [],
  projectlessThreadIds: [],
  projectlessOutputDirs: {},
  localProjects: [],
  projectOrder: [],
  threadProjectAssignments: {},
};

interface CodexPinnedOverlay {
  pinned: string[];
  unpinned: string[];
}

function readCodexPinnedOverlay(): CodexPinnedOverlay {
  try {
    const raw = localStorage.getItem(LS_CODEX_PINNED_OVERLAY);
    if (!raw) return { pinned: [], unpinned: [] };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { pinned: [], unpinned: [] };
    }
    const pinned = Array.isArray(parsed.pinned)
      ? parsed.pinned.filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    const unpinned = Array.isArray(parsed.unpinned)
      ? parsed.unpinned.filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
    return { pinned: [...new Set(pinned)], unpinned: [...new Set(unpinned)] };
  } catch {
    return { pinned: [], unpinned: [] };
  }
}

function writeCodexPinnedOverlay(overlay: CodexPinnedOverlay): void {
  try {
    localStorage.setItem(LS_CODEX_PINNED_OVERLAY, JSON.stringify(overlay));
  } catch {
    // ignore storage errors
  }
}

function readCodexCollapsed(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(LS_CODEX_COLLAPSED);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof val === "boolean") out[key] = val;
    }
    return out;
  } catch {
    return {};
  }
}

function writeCodexCollapsed(map: Record<string, boolean>): void {
  try {
    localStorage.setItem(LS_CODEX_COLLAPSED, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function isPathWithin(pathKey: string, rootKey: string): boolean {
  if (!pathKey || !rootKey) return false;
  return pathKey === rootKey || pathKey.startsWith(`${rootKey}/`);
}

function extractProjectlessRootFromConfig(config: Record<string, unknown> | undefined): string {
  if (!config || typeof config !== "object") return "";
  const desktop = config.desktop;
  if (!desktop || typeof desktop !== "object") return "";
  const rec = desktop as Record<string, unknown>;
  const raw =
    typeof rec.projectlessWorkspaceRoot === "string"
      ? rec.projectlessWorkspaceRoot
      : typeof rec.projectless_workspace_root === "string"
        ? rec.projectless_workspace_root
        : "";
  return raw.trim();
}

const DIFF_PURIFY_CONFIG = {
  ALLOWED_TAGS: ["span"],
  ALLOWED_ATTR: ["class"],
};

/* -------------------------------------------------------------------------- */
/* Protocol Casing & Formatting Helpers                                       */
/* -------------------------------------------------------------------------- */

function toThreadSandboxMode(
  mode: PermissionSelection["sandboxMode"]
): "read-only" | "workspace-write" | "danger-full-access" {
  if (mode === "readOnly") return "read-only";
  if (mode === "dangerFullAccess") return "danger-full-access";
  return "workspace-write";
}

function toTurnSandboxPolicy(
  mode: PermissionSelection["sandboxMode"]
): { type: "readOnly" | "workspaceWrite" | "dangerFullAccess" } {
  if (mode === "readOnly") return { type: "readOnly" };
  if (mode === "dangerFullAccess") return { type: "dangerFullAccess" };
  return { type: "workspaceWrite" };
}

function parseSandboxPolicyMode(
  sandbox: { type?: string } | null | undefined
): PermissionSelection["sandboxMode"] | null {
  const kind = sandbox?.type;
  if (kind === "readOnly" || kind === "workspaceWrite" || kind === "dangerFullAccess") {
    return kind;
  }
  return null;
}

function parseApprovalPolicy(
  raw: unknown
): PermissionSelection["approvalPolicy"] | null {
  if (raw === "untrusted" || raw === "on-request" || raw === "never") {
    return raw;
  }
  return null;
}

function parseApprovalsReviewer(
  raw: unknown
): NonNullable<PermissionSelection["approvalsReviewer"]> | null {
  if (raw === "user" || raw === "guardian_subagent" || raw === "auto_review") {
    return raw;
  }
  return null;
}

function formatRelativeTime(unixSeconds: number | null | undefined, locale: string): string {
  if (!unixSeconds || !Number.isFinite(unixSeconds)) return "";
  const nowSec = Math.floor(Date.now() / 1000);
  const diff = Math.max(0, nowSec - Math.floor(unixSeconds));
  try {
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" });
    if (diff < 60) return rtf.format(0, "second");
    if (diff < 3600) return rtf.format(-Math.floor(diff / 60), "minute");
    if (diff < 86400) return rtf.format(-Math.floor(diff / 3600), "hour");
    if (diff < 86400 * 30) return rtf.format(-Math.floor(diff / 86400), "day");
    return new Date(unixSeconds * 1000).toLocaleDateString(locale, {
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

function formatDurationMs(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) {
    return "";
  }
  if (durationMs < 1000) return `${Math.max(0, Math.round(durationMs))}ms`;
  const secs = durationMs / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${rem}s`;
}

function formatCompactNumber(value: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(value);
  } catch {
    return String(value);
  }
}

function resolveItemStatusMeta(
  status: string | undefined,
  t: (key: string) => string
): { label: string; tone: StatusTone } {
  switch (status) {
    case "inProgress":
      return { label: t("codex.running"), tone: "active" };
    case "completed":
      return { label: t("codex.completed"), tone: "done" };
    case "failed":
      return { label: t("codex.failed"), tone: "error" };
    case "interrupted":
      return { label: t("codex.interrupted"), tone: "warn" };
    case "declined":
      return { label: t("codex.declined"), tone: "warn" };
    default:
      return { label: status || "", tone: "idle" };
  }
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Could not read image"));
      }
    };
    reader.onerror = () => reject(reader.error || new Error("Read failed"));
    reader.readAsDataURL(file);
  });
}

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_EXT_RE.test(file.name);
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function getStringField(obj: Record<string, unknown> | undefined, key: string): string {
  const val = obj?.[key];
  return typeof val === "string" ? val : "";
}

function getNumberField(obj: Record<string, unknown> | undefined, key: string): number | null {
  const val = obj?.[key];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function extractMentionAtCaret(text: string, caret: number): MentionQueryState | null {
  const before = text.slice(0, caret);
  const match = /(^|[\s(])@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? "";
  const start = caret - query.length - 1;
  return { start, end: caret, query };
}

function extractUserContent(
  item: NativeThreadItem,
  imageFallback: string
): {
  text: string;
  chips: Array<{ kind: "skill" | "mention" | "image"; label: string }>;
} {
  const rawContent = item.content;
  const textParts: string[] = [];
  const chips: Array<{ kind: "skill" | "mention" | "image"; label: string }> = [];

  if (Array.isArray(rawContent)) {
    for (const part of rawContent) {
      if (typeof part === "string") {
        textParts.push(part);
        continue;
      }
      if (!part || typeof part !== "object") continue;
      const rec = part as Record<string, unknown>;
      const kind = typeof rec.type === "string" ? rec.type : "";
      if (kind === "text" && typeof rec.text === "string") {
        textParts.push(rec.text);
      } else if (kind === "skill") {
        const label =
          typeof rec.name === "string" && rec.name
            ? rec.name
            : basename(typeof rec.path === "string" ? rec.path : "");
        if (label) chips.push({ kind: "skill", label });
      } else if (kind === "mention") {
        const label =
          typeof rec.name === "string" && rec.name
            ? rec.name
            : basename(typeof rec.path === "string" ? rec.path : "");
        if (label) chips.push({ kind: "mention", label });
      } else if (kind === "localImage" || kind === "image") {
        const label =
          typeof rec.path === "string" && rec.path
            ? basename(rec.path)
            : imageFallback;
        chips.push({ kind: "image", label });
      }
    }
  } else if (typeof item.text === "string") {
    textParts.push(item.text);
  }

  return { text: textParts.join("\n").trim(), chips };
}

function extractTurnTimestamp(turn: NativeTurn): number | null {
  if (typeof turn.startedAt === "number" && Number.isFinite(turn.startedAt) && turn.startedAt > 0) {
    return turn.startedAt;
  }
  for (const item of turn.items) {
    if (
      typeof item.startedAtMs === "number" &&
      Number.isFinite(item.startedAtMs) &&
      item.startedAtMs > 0
    ) {
      return Math.floor(item.startedAtMs / 1000);
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* State Mutation Helpers for Streaming Turns & Items                         */
/* -------------------------------------------------------------------------- */

function upsertTurnInList(turns: NativeTurn[], incoming: NativeTurn): NativeTurn[] {
  const idx = turns.findIndex((t) => t.id === incoming.id);
  if (idx === -1) {
    return [...turns, incoming];
  }
  const existing = turns[idx];
  const mergedItems =
    incoming.items && incoming.items.length > 0 ? incoming.items : existing.items;
  const merged: NativeTurn = {
    ...existing,
    ...incoming,
    items: mergedItems,
    startedAt: incoming.startedAt ?? existing.startedAt ?? null,
    completedAt: incoming.completedAt ?? existing.completedAt ?? null,
    durationMs: incoming.durationMs ?? existing.durationMs ?? null,
  };
  const next = [...turns];
  next[idx] = merged;
  return next;
}

function mutateTurnItem(
  turns: NativeTurn[],
  turnId: string,
  itemId: string,
  createDefault: () => NativeThreadItem,
  updater: (item: NativeThreadItem) => NativeThreadItem
): NativeTurn[] {
  const turnIdx = turns.findIndex((t) => t.id === turnId);
  if (turnIdx === -1) {
    const created = updater(createDefault());
    return [
      ...turns,
      {
        id: turnId,
        items: [created],
        status: "inProgress",
        startedAt: Math.floor(Date.now() / 1000),
      },
    ];
  }
  const turn = turns[turnIdx];
  const itemIdx = turn.items.findIndex((it) => it.id === itemId);
  let nextItems: NativeThreadItem[];
  if (itemIdx === -1) {
    nextItems = [...turn.items, updater(createDefault())];
  } else {
    nextItems = [...turn.items];
    nextItems[itemIdx] = updater(nextItems[itemIdx]);
  }
  const nextTurns = [...turns];
  nextTurns[turnIdx] = { ...turn, items: nextItems };
  return nextTurns;
}

function deduplicateThreads(list: NativeThread[]): NativeThread[] {
  const seen = new Set<string>();
  const out: NativeThread[] = [];
  for (const item of list) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function parseTokenUsage(raw: unknown): ThreadTokenUsageState | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const parseBreakdown = (b: unknown): TokenUsageBreakdown => {
    const obj = b && typeof b === "object" ? (b as Record<string, unknown>) : {};
    return {
      totalTokens: typeof obj.totalTokens === "number" ? obj.totalTokens : 0,
      inputTokens: typeof obj.inputTokens === "number" ? obj.inputTokens : 0,
      cachedInputTokens: typeof obj.cachedInputTokens === "number" ? obj.cachedInputTokens : 0,
      outputTokens: typeof obj.outputTokens === "number" ? obj.outputTokens : 0,
      reasoningOutputTokens:
        typeof obj.reasoningOutputTokens === "number" ? obj.reasoningOutputTokens : 0,
    };
  };
  return {
    total: parseBreakdown(rec.total),
    last: parseBreakdown(rec.last),
    modelContextWindow:
      typeof rec.modelContextWindow === "number" ? rec.modelContextWindow : null,
  };
}

function formatJsonPreview(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function extractItemSearchableText(item: NativeThreadItem, imageFallback: string): string {
  switch (item.type) {
    case "userMessage":
      return extractUserContent(item, imageFallback).text;
    case "agentMessage":
    case "plan":
      return typeof item.text === "string" ? item.text : "";
    case "reasoning": {
      const parts: string[] = [];
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          if (typeof s === "string") parts.push(s);
        }
      }
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (typeof c === "string") parts.push(c);
        }
      }
      return parts.join("\n");
    }
    case "commandExecution":
      return [
        typeof item.command === "string" ? item.command : "",
        typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "",
      ]
        .filter(Boolean)
        .join("\n");
    case "fileChange": {
      const changes: NativeFileUpdateChange[] = Array.isArray(item.changes) ? item.changes : [];
      return changes.map((c) => `${c.path}\n${c.diff || ""}`).join("\n");
    }
    case "mcpToolCall":
    case "dynamicToolCall":
      return [
        typeof item.server === "string" ? item.server : "",
        typeof item.tool === "string" ? item.tool : "",
        formatJsonPreview(item.arguments),
        item.error?.message || formatJsonPreview(item.result),
      ]
        .filter(Boolean)
        .join("\n");
    case "webSearch":
      return typeof item.query === "string" ? item.query : "";
    case "enteredReviewMode":
    case "exitedReviewMode":
      return typeof item.review === "string" ? item.review : "";
    default:
      return "";
  }
}

function isUnconfiguredModelId(
  id: string | null | undefined,
  model?: string | null
): boolean {
  return id === "codey-unconfigured" || model === "codey-unconfigured";
}

function isSafeHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function toSnakeCaseKey(str: string): string {
  return str
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

const SNAKE_CASE_ENUM_KEYS = new Set(["type", "source", "protocol", "access", "kind"]);

function toSnakeCaseDeep(value: unknown, parentKey?: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => toSnakeCaseDeep(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const snakeKey = toSnakeCaseKey(k);
      out[snakeKey] = toSnakeCaseDeep(v, snakeKey);
    }
    return out;
  }
  if (typeof value === "string" && parentKey && SNAKE_CASE_ENUM_KEYS.has(parentKey)) {
    return toSnakeCaseKey(value);
  }
  return value;
}

function summarizeGuardianAction(
  action: Record<string, unknown> | null | undefined,
  fallbackLabel: string
): string {
  if (!action || typeof action !== "object") return fallbackLabel;
  const kind = typeof action.type === "string" ? toSnakeCaseKey(action.type) : "";
  if (kind === "command" && typeof action.command === "string") {
    return action.command;
  }
  if (kind === "execve" && typeof action.program === "string") {
    const argv = Array.isArray(action.argv)
      ? action.argv.filter((x): x is string => typeof x === "string")
      : [];
    return [action.program, ...argv].join(" ");
  }
  if (kind === "write_stdin" && typeof action.stdin === "string") {
    return action.stdin;
  }
  if (kind === "apply_patch") {
    const files = Array.isArray(action.files)
      ? action.files.filter((x): x is string => typeof x === "string")
      : [];
    if (files.length > 0) {
      return files.map((f) => basename(f)).join(", ");
    }
  }
  if (kind === "network_access") {
    const host = typeof action.host === "string" ? action.host : "";
    const protocol = typeof action.protocol === "string" ? action.protocol : "";
    const port = typeof action.port === "number" ? action.port : null;
    if (host) {
      return `${protocol ? `${protocol}://` : ""}${host}${port ? `:${port}` : ""}`;
    }
    if (typeof action.target === "string") return action.target;
  }
  if (kind === "mcp_tool_call") {
    const server = typeof action.server === "string" ? action.server : "";
    const tool =
      typeof action.toolName === "string"
        ? action.toolName
        : typeof action.tool_name === "string"
          ? action.tool_name
          : "";
    if (server || tool) return [server, tool].filter(Boolean).join(" · ");
  }
  if (kind === "request_permissions" && typeof action.reason === "string" && action.reason) {
    return action.reason;
  }
  return fallbackLabel;
}

function upsertGuardianReview(
  list: NativeGuardianReview[],
  incoming: NativeGuardianReview
): NativeGuardianReview[] {
  const idx = list.findIndex((r) => r.reviewId === incoming.reviewId);
  if (idx === -1) return [...list, incoming];
  const prev = list[idx];
  const next = [...list];
  next[idx] = {
    ...prev,
    ...incoming,
    overridden: prev.overridden || incoming.overridden || false,
  };
  return next;
}

function extractQueuedSubmissionPreview(
  input: Array<Record<string, unknown>>,
  fallback: string
): string {
  if (!Array.isArray(input)) return fallback;
  const parts: string[] = [];
  for (const entry of input) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "text" && typeof entry.text === "string" && entry.text.trim()) {
      parts.push(entry.text.trim());
    } else if (entry.type === "skill" && typeof entry.name === "string") {
      parts.push(`/${entry.name}`);
    } else if (entry.type === "mention" && typeof entry.name === "string") {
      parts.push(`@${entry.name}`);
    }
  }
  return parts.join(" ").trim() || fallback;
}

function resolveCitationFilePath(rawPath: string, workspacePath?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (/^(?:[a-zA-Z]:[\\/]|\/|\\\\)/.test(trimmed)) return trimmed;
  if (!workspacePath) return trimmed;
  const sep = workspacePath.includes("\\") ? "\\" : "/";
  const cleanRoot = workspacePath.replace(/[\\/]+$/, "");
  const cleanRel = trimmed.replace(/^\.[\\/]/, "").replace(/[\\/]/g, sep);
  return `${cleanRoot}${sep}${cleanRel}`;
}

/* -------------------------------------------------------------------------- */
/* Sub-Components for Turn Items & Live Approvals                             */
/* -------------------------------------------------------------------------- */

const CodexMessageActions = React.memo(function CodexMessageActions({
  text,
  variant,
  onQuote,
  canForkFromTurn,
  onForkFromTurn,
  canRevertTurn,
  revertArmed,
  onRevertTurn,
  actionDisabled,
}: {
  text: string;
  variant: "user" | "assistant";
  onQuote: (text: string) => void;
  canForkFromTurn?: boolean;
  onForkFromTurn?: () => void;
  canRevertTurn?: boolean;
  revertArmed?: boolean;
  onRevertTurn?: () => void;
  actionDisabled?: boolean;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const hasText = Boolean(text.trim());
  if (!hasText && !canForkFromTurn && !canRevertTurn) return null;

  const handleCopy = () => {
    void copyToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div
      className={cn(
        "cy-msg-actions",
        variant === "user" ? "cy-msg-actions-user" : "cy-msg-actions-assistant",
        copied && "is-copied",
        revertArmed && "is-armed"
      )}
    >
      {hasText ? (
        <>
          <button
            type="button"
            className={cn("cy-msg-action-btn", copied && "is-copied")}
            onClick={handleCopy}
            title={copied ? t("app.copied") : t("chat.copyMessage")}
            aria-label={copied ? t("app.copied") : t("chat.copyMessage")}
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
          </button>
          <button
            type="button"
            className="cy-msg-action-btn"
            onClick={() => onQuote(text)}
            title={t("chat.quoteMessage")}
            aria-label={t("chat.quoteMessage")}
          >
            <IconQuote size={12} />
          </button>
        </>
      ) : null}

      {canForkFromTurn && onForkFromTurn ? (
        <button
          type="button"
          className="cy-msg-action-btn"
          disabled={actionDisabled}
          onClick={onForkFromTurn}
          title={t("codex.forkFromTurn")}
          aria-label={t("codex.forkFromTurn")}
        >
          <IconGitBranch size={12} />
        </button>
      ) : null}

      {canRevertTurn && onRevertTurn ? (
        revertArmed ? (
          <div className="cy-msg-revert-confirm-wrap">
            <button
              type="button"
              className="cy-msg-action-confirm"
              disabled={actionDisabled}
              onClick={onRevertTurn}
              title={t("codex.revertHistoryOnlyNote")}
              aria-label={t("codex.revertConfirm")}
            >
              <IconUndo size={11} />
              <span>{t("codex.revertConfirm")}</span>
            </button>
            <span className="cy-msg-revert-note" role="note">
              {t("codex.revertHistoryOnlyNote")}
            </span>
          </div>
        ) : (
          <button
            type="button"
            className="cy-msg-action-btn"
            disabled={actionDisabled}
            onClick={onRevertTurn}
            title={`${t("codex.revertTurn")} — ${t("codex.revertHistoryOnlyNote")}`}
            aria-label={t("codex.revertTurn")}
          >
            <IconUndo size={12} />
          </button>
        )
      ) : null}
    </div>
  );
});

const CommandExecutionCard = React.memo(function CommandExecutionCard({
  item,
  searchClass,
}: {
  item: NativeThreadItem;
  searchClass?: string;
}) {
  const { t } = useI18n();
  const isRunning = item.status === "inProgress";
  const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
  const [expanded, setExpanded] = useState<boolean>(() => isRunning && output.length > 0);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (isRunning && output.length > 0) {
      setExpanded(true);
    }
  }, [isRunning, output.length]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const statusMeta = resolveItemStatusMeta(item.status, t);
  const durationLabel = formatDurationMs(item.durationMs);
  const hasExit = typeof item.exitCode === "number";

  const handleCopy = () => {
    void copyToClipboard(output || item.command || "").then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div
      className={cn("cy-cx-indent", searchClass)}
      data-codex-item-id={item.id}
    >
      <div className="cy-cx-card cy-cx-cmd">
        <div className="cy-cx-cmd-header">
          <span className="cy-cx-card-icon" aria-hidden="true">
            <IconTerminal size={13} />
          </span>
          {item.source === "userShell" ? (
            <span className="cy-cx-user-shell-badge">{t("codex.userShellBadge")}</span>
          ) : null}
          <span className="cy-cx-cmd-line" title={item.command || t("codex.commandTitle")}>
            {item.command || t("codex.commandTitle")}
          </span>
          <div className="cy-cx-card-meta">
            {durationLabel ? (
              <span className="cy-cx-cmd-duration cy-tabular">{durationLabel}</span>
            ) : null}
            {hasExit ? (
              <span
                className="cy-pill cy-tabular"
                data-tone={item.exitCode === 0 ? "done" : "error"}
              >
                {t("codex.exitCode", { code: item.exitCode! })}
              </span>
            ) : null}
            {statusMeta.label ? (
              <span className="cy-pill" data-tone={statusMeta.tone}>
                {statusMeta.label}
              </span>
            ) : null}
            <button
              type="button"
              className="cy-icon-btn"
              onClick={handleCopy}
              title={copied ? t("app.copied") : t("app.copy")}
              aria-label={copied ? t("app.copied") : t("app.copy")}
            >
              {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
            </button>
          </div>
        </div>

        {output ? (
          <div className="cy-cx-cmd-output-wrap">
            <button
              type="button"
              className="cy-cx-cmd-output-toggle"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
            >
              <span>{expanded ? t("app.collapse") : t("app.expand")}</span>
              <span className="cy-tabular">{output.split("\n").length}</span>
            </button>
            {expanded ? <pre className="cy-cx-cmd-pre">{output}</pre> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});

const DiffSnippet = React.memo(function DiffSnippet({ diff }: { diff: string }) {
  const safeHtml = useMemo(
    () => DOMPurify.sanitize(highlightCode(diff, "diff"), DIFF_PURIFY_CONFIG),
    [diff]
  );
  return (
    <pre className="cy-cx-diff-pre">
      <code dangerouslySetInnerHTML={{ __html: safeHtml }} />
    </pre>
  );
});

const FileChangeCard = React.memo(function FileChangeCard({
  item,
  searchClass,
}: {
  item: NativeThreadItem;
  searchClass?: string;
}) {
  const { t } = useI18n();
  const changes: NativeFileUpdateChange[] = Array.isArray(item.changes) ? item.changes : [];
  const statusMeta = resolveItemStatusMeta(item.status, t);

  return (
    <div
      className={cn("cy-cx-indent", searchClass)}
      data-codex-item-id={item.id}
    >
      <div className="cy-cx-card cy-cx-diff">
        <div className="cy-cx-diff-header">
          <div className="cy-codex-sb-title-wrap">
            <span className="cy-cx-card-icon" aria-hidden="true">
              <IconFileCode size={14} />
            </span>
            <span className="cy-cx-card-label">{t("codex.fileChangeTitle")}</span>
            <span className="cy-pill cy-tabular">{changes.length}</span>
          </div>
          {statusMeta.label ? (
            <span className="cy-pill" data-tone={statusMeta.tone}>
              {statusMeta.label}
            </span>
          ) : null}
        </div>

        <div className="cy-cx-diff-list">
          {changes.map((change, idx) => {
            const kindType = change.kind?.type || "update";
            const badgeChar = kindType === "add" ? "+" : kindType === "delete" ? "-" : "~";
            const movePath =
              kindType === "update" && "move_path" in change.kind
                ? change.kind.move_path
                : null;
            const pathDisplay = movePath ? `${change.path} -> ${movePath}` : change.path;

            return (
              <details
                key={`${change.path}-${idx}`}
                className="cy-cx-diff-file"
                open={changes.length === 1 && Boolean(change.diff)}
              >
                <summary className="cy-cx-diff-file-summary">
                  <IconChevronRight size={12} className="cy-cx-chevron" />
                  <span
                    className={cn(
                      "cy-cx-diff-kind",
                      kindType === "add"
                        ? "is-add"
                        : kindType === "delete"
                          ? "is-delete"
                          : "is-update"
                    )}
                    aria-hidden="true"
                  >
                    {badgeChar}
                  </span>
                  <span className="cy-cx-diff-path" title={pathDisplay}>
                    {pathDisplay}
                  </span>
                </summary>
                {change.diff ? <DiffSnippet diff={change.diff} /> : null}
              </details>
            );
          })}
        </div>
      </div>
    </div>
  );
});

const ReasoningCard = React.memo(function ReasoningCard({
  item,
  defaultOpen,
  workspacePath,
  searchClass,
}: {
  item: NativeThreadItem;
  defaultOpen: boolean;
  workspacePath?: string;
  searchClass?: string;
}) {
  const { t } = useI18n();
  const summaries = Array.isArray(item.summary)
    ? item.summary.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const rawContents = Array.isArray(item.content)
    ? item.content.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];

  if (summaries.length === 0 && rawContents.length === 0) return null;

  const previewText = (summaries[0] || rawContents[0] || "")
    .replace(/[*_`#>\n]+/g, " ")
    .trim();

  return (
    <div
      className={cn("cy-cx-indent", searchClass)}
      data-codex-item-id={item.id}
    >
      <details className="cy-cx-card cy-cx-reasoning" open={defaultOpen}>
        <summary className="cy-cx-summary">
          <IconChevronRight size={13} className="cy-cx-chevron" />
          <span className="cy-cx-card-icon" aria-hidden="true">
            <IconSparkles size={13} />
          </span>
          <span className="cy-cx-card-label">{t("codex.reasoningTitle")}</span>
          {previewText ? (
            <span className="cy-cx-card-preview" title={previewText}>
              {previewText}
            </span>
          ) : null}
        </summary>
        <div className="cy-cx-body">
          <div className="cy-cx-reasoning-list">
            {summaries.map((chunk, idx) => (
              <MarkdownContent
                key={`sum-${idx}`}
                content={chunk}
                className="cy-md-compact"
                workspacePath={workspacePath}
              />
            ))}
            {rawContents.map((chunk, idx) => (
              <pre key={`raw-${idx}`} className="cy-cx-reasoning-raw">
                {chunk}
              </pre>
            ))}
          </div>
        </div>
      </details>
    </div>
  );
});

const ToolCallCard = React.memo(function ToolCallCard({
  item,
  searchClass,
}: {
  item: NativeThreadItem;
  searchClass?: string;
}) {
  const { t } = useI18n();
  const isMcp = item.type === "mcpToolCall";
  const server =
    typeof item.server === "string"
      ? item.server
      : typeof item.namespace === "string"
        ? item.namespace
        : "";
  const toolName = typeof item.tool === "string" ? item.tool : "";
  const label = server && toolName ? `${server} · ${toolName}` : toolName || t("codex.mcpCallTitle");
  const statusMeta = resolveItemStatusMeta(item.status, t);
  const durationLabel = formatDurationMs(item.durationMs);

  const argsText = formatJsonPreview(item.arguments);
  const outputText = item.error?.message
    ? item.error.message
    : item.result
      ? formatJsonPreview(item.result.structuredContent ?? item.result.content ?? item.result)
      : item.contentItems
        ? formatJsonPreview(item.contentItems)
        : "";

  return (
    <div
      className={cn("cy-cx-indent", searchClass)}
      data-codex-item-id={item.id}
    >
      <details className="cy-cx-card cy-cx-tool">
        <summary className="cy-cx-summary">
          <IconChevronRight size={13} className="cy-cx-chevron" />
          <span className="cy-cx-card-icon is-accent" aria-hidden="true">
            {isMcp ? <IconPlug size={13} /> : <IconWrench size={13} />}
          </span>
          <span className="cy-cx-card-label cy-mono">{label}</span>
          <div className="cy-cx-card-meta">
            {durationLabel ? (
              <span className="cy-cx-cmd-duration cy-tabular">{durationLabel}</span>
            ) : null}
            {statusMeta.label ? (
              <span className="cy-pill" data-tone={statusMeta.tone}>
                {statusMeta.label}
              </span>
            ) : null}
          </div>
        </summary>
        {(argsText || outputText) ? (
          <div className="cy-cx-body">
            <div className="cy-cx-tool-stack">
              {argsText ? <pre className="cy-cx-tool-json">{argsText}</pre> : null}
              {outputText ? (
                <pre
                  className="cy-cx-tool-json"
                  style={item.error?.message ? { color: "var(--tone-error)" } : undefined}
                >
                  {outputText}
                </pre>
              ) : null}
            </div>
          </div>
        ) : null}
      </details>
    </div>
  );
});

interface GuardianReviewCardProps {
  review: NativeGuardianReview;
  threadId: string;
  onOverridden: (reviewId: string) => void;
}

const GuardianReviewCard = React.memo(function GuardianReviewCard({
  review,
  threadId,
  onOverridden,
}: GuardianReviewCardProps) {
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const actionSummary = useMemo(
    () => summarizeGuardianAction(review.action, t("codex.commandTitle")),
    [review.action, t]
  );

  const isDenied = review.status === "denied";
  const isApproved = review.status === "approved";
  const isInProgress = review.status === "inProgress";

  const statusLabel = review.overridden
    ? t("codex.guardianOverridden")
    : isInProgress
      ? t("codex.guardianReviewing")
      : isDenied
        ? t("codex.guardianDenied")
        : isApproved
          ? t("codex.guardianApproved")
          : review.status === "timedOut"
            ? t("codex.failed")
            : t("codex.interrupted");

  const tone: StatusTone = review.overridden
    ? "done"
    : isInProgress
      ? "active"
      : isApproved
        ? "done"
        : isDenied
          ? "error"
          : "warn";

  const handleOverride = async () => {
    if (submitting || review.overridden) return;
    setSubmitting(true);
    setError("");
    try {
      const event = {
        id: review.reviewId,
        target_item_id: review.targetItemId,
        turn_id: review.turnId,
        started_at_ms: review.startedAtMs,
        completed_at_ms: review.completedAtMs ?? Date.now(),
        status: "denied",
        risk_level: (review.riskLevel || "medium").toLowerCase(),
        user_authorization: (review.userAuthorization || "unknown").toLowerCase(),
        rationale: review.rationale || "",
        decision_source: toSnakeCaseKey(review.decisionSource || "agent"),
        action: toSnakeCaseDeep(review.action || {}),
      };
      await nativeRpc("thread/approveGuardianDeniedAction", {
        threadId,
        event,
      });
      onOverridden(review.reviewId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="cy-cx-indent">
      <div
        className={cn(
          "cy-cx-guardian-card",
          isDenied && !review.overridden && "is-denied",
          (isApproved || review.overridden) && "is-approved",
          isInProgress && "is-progress"
        )}
        role="status"
      >
        <div className="cy-cx-guardian-head">
          <span className="cy-cx-guardian-icon" data-tone={tone} aria-hidden="true">
            {isInProgress ? (
              <IconRefresh size={13} className="cy-spin" />
            ) : (
              <IconShield size={13} />
            )}
          </span>
          <span className="cy-cx-guardian-title">{statusLabel}</span>
          {review.riskLevel ? (
            <span
              className="cy-pill cy-cx-guardian-risk"
              data-tone={
                review.riskLevel === "critical" || review.riskLevel === "high"
                  ? "error"
                  : review.riskLevel === "medium"
                    ? "warn"
                    : "done"
              }
            >
              {review.riskLevel}
            </span>
          ) : null}
          {isDenied && !review.overridden ? (
            <button
              type="button"
              className="cy-btn cy-btn-sm cy-cx-guardian-override-btn"
              disabled={submitting}
              onClick={() => void handleOverride()}
            >
              {submitting ? (
                <IconRefresh size={12} className="cy-spin" />
              ) : (
                <IconCheck size={12} />
              )}
              <span>{t("codex.guardianOverride")}</span>
            </button>
          ) : review.overridden ? (
            <span className="cy-pill" data-tone="done">
              <IconCheck size={11} />
              <span>{t("codex.guardianOverridden")}</span>
            </span>
          ) : null}
        </div>
        {actionSummary ? (
          <div className="cy-cx-guardian-action cy-mono" title={actionSummary}>
            {actionSummary}
          </div>
        ) : null}
        {review.rationale ? (
          <p className="cy-cx-guardian-rationale">{review.rationale}</p>
        ) : null}
        {error ? (
          <div className="cy-alert" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
});

interface ElicitationSchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  format?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  enum?: Array<string | number>;
  enumNames?: string[];
  oneOf?: Array<{ const: string; title?: string }>;
  items?: {
    type?: string;
    enum?: string[];
    anyOf?: Array<{ const: string; title?: string }>;
    oneOf?: Array<{ const: string; title?: string }>;
  };
}

interface ParsedPermissionRow {
  kind: "network" | "read" | "write" | "deny";
  label: string;
}

function parseRequestedPermissionsList(
  raw: unknown,
  enabledLabel: string
): ParsedPermissionRow[] {
  if (!raw || typeof raw !== "object") return [];
  const rec = raw as Record<string, unknown>;
  const rows: ParsedPermissionRow[] = [];

  const network = rec.network as { enabled?: boolean } | null | undefined;
  if (network && network.enabled) {
    rows.push({ kind: "network", label: enabledLabel });
  }

  const fs = (rec.fileSystem ?? rec.file_system) as
    | {
        read?: unknown[];
        write?: unknown[];
        entries?: Array<{ path?: unknown; access?: unknown }>;
      }
    | null
    | undefined;

  if (fs && typeof fs === "object") {
    const seen = new Set<string>();
    const pushRow = (kind: "read" | "write" | "deny", label: string) => {
      const clean = label.trim();
      if (!clean) return;
      const key = `${kind}:${clean}`;
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({ kind, label: clean });
    };

    if (Array.isArray(fs.read)) {
      for (const item of fs.read) {
        if (typeof item === "string") pushRow("read", item);
      }
    }
    if (Array.isArray(fs.write)) {
      for (const item of fs.write) {
        if (typeof item === "string") pushRow("write", item);
      }
    }
    if (Array.isArray(fs.entries)) {
      for (const entry of fs.entries) {
        if (!entry || typeof entry !== "object") continue;
        const accessRaw = typeof entry.access === "string" ? entry.access.toLowerCase() : "read";
        const kind: "read" | "write" | "deny" =
          accessRaw === "write" ? "write" : accessRaw === "deny" ? "deny" : "read";
        const p = entry.path as Record<string, unknown> | string | undefined;
        if (typeof p === "string") {
          pushRow(kind, p);
        } else if (p && typeof p === "object") {
          if (typeof p.path === "string") {
            pushRow(kind, p.path);
          } else if (typeof p.pattern === "string") {
            pushRow(kind, p.pattern);
          } else if (p.value && typeof p.value === "object") {
            const val = p.value as Record<string, unknown>;
            const specialKind = typeof val.kind === "string" ? val.kind : "special";
            const subpath = typeof val.subpath === "string" ? `/${val.subpath}` : "";
            pushRow(kind, `${specialKind}${subpath}`);
          }
        }
      }
    }
  }

  return rows;
}

interface NativeServerRequestCardProps {
  request: NativePendingServerRequest;
  onResolved: (requestId: string | number) => void;
}

function NativeServerRequestCard({ request, onResolved }: NativeServerRequestCardProps) {
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});

  const isUserInput = request.method === "item/tool/requestUserInput";
  const isCommand = request.method === "item/commandExecution/requestApproval";
  const isFileChange = request.method === "item/fileChange/requestApproval";
  const isPermissions = request.method === "item/permissions/requestApproval";
  const isElicitation = request.method === "mcpServer/elicitation/request";

  const elicitationMode = isElicitation ? getStringField(request.params, "mode") : "";
  const isElicitationUrl = isElicitation && elicitationMode === "url";
  const isElicitationForm =
    isElicitation &&
    (elicitationMode === "form" ||
      elicitationMode === "openai/form" ||
      elicitationMode === "openaiForm");

  const elicitationSchema = useMemo(() => {
    if (!isElicitationForm) {
      return { properties: {} as Record<string, ElicitationSchemaProperty>, required: new Set<string>() };
    }
    const raw = request.params.requestedSchema;
    if (!raw || typeof raw !== "object") {
      return { properties: {} as Record<string, ElicitationSchemaProperty>, required: new Set<string>() };
    }
    const rec = raw as {
      properties?: Record<string, ElicitationSchemaProperty>;
      required?: unknown[];
    };
    const properties =
      rec.properties && typeof rec.properties === "object" ? rec.properties : {};
    const required = new Set<string>(
      Array.isArray(rec.required)
        ? rec.required.filter((x): x is string => typeof x === "string")
        : []
    );
    return { properties, required };
  }, [isElicitationForm, request.params.requestedSchema]);

  const [formValues, setFormValues] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(elicitationSchema.properties)) {
      if (prop.default !== undefined) {
        initial[key] = prop.default;
      } else if (prop.type === "boolean") {
        initial[key] = false;
      } else if (prop.type === "array") {
        initial[key] = [];
      } else {
        initial[key] = "";
      }
    }
    return initial;
  });

  const questions = useMemo(() => {
    const raw = request.params.questions;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (q): q is {
        id: string;
        header?: string;
        question: string;
        isSecret?: boolean;
        options?: Array<{ label: string; description?: string }>;
      } => Boolean(q && typeof q === "object" && typeof (q as { id?: unknown }).id === "string")
    );
  }, [request.params.questions]);

  const proposedExecpolicyAmendment = useMemo(() => {
    const raw = request.params.proposedExecpolicyAmendment;
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is string => typeof item === "string" && item.length > 0);
  }, [request.params.proposedExecpolicyAmendment]);

  const proposedNetworkHosts = useMemo(() => {
    const raw = request.params.proposedNetworkPolicyAmendments;
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const hosts: string[] = [];
    for (const entry of raw) {
      if (entry && typeof entry === "object") {
        const host =
          typeof (entry as { host?: unknown }).host === "string"
            ? (entry as { host: string }).host.trim()
            : "";
        if (host && !seen.has(host)) {
          seen.add(host);
          hosts.push(host);
        }
      }
    }
    return hosts;
  }, [request.params.proposedNetworkPolicyAmendments]);

  const requestedPermissionsRows = useMemo(
    () =>
      isPermissions
        ? parseRequestedPermissionsList(request.params.permissions, t("skills.enabled"))
        : [],
    [isPermissions, request.params.permissions, t]
  );

  const allAnswered = useMemo(() => {
    if (!isUserInput) return false;
    return questions.every((q) => (answers[q.id] || "").trim().length > 0);
  }, [answers, isUserInput, questions]);

  const formValid = useMemo(() => {
    if (!isElicitationForm) return true;
    for (const key of elicitationSchema.required) {
      const prop = elicitationSchema.properties[key];
      const val = formValues[key];
      if (prop?.type === "boolean") continue;
      if (prop?.type === "array") {
        if (!Array.isArray(val) || val.length === 0) return false;
      } else if (val === undefined || val === null || String(val).trim() === "") {
        return false;
      }
    }
    return true;
  }, [elicitationSchema, formValues, isElicitationForm]);

  const respondAndResolve = async (
    result: unknown,
    rpcError?: { code: number; message: string }
  ) => {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await nativeRespond(request.requestId, result, rpcError);
      onResolved(request.requestId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitAnswers = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || !allAnswered) return;
    const payloadAnswers: Record<string, { answers: string[] }> = {};
    for (const q of questions) {
      payloadAnswers[q.id] = { answers: [(answers[q.id] || "").trim()] };
    }
    await respondAndResolve({ answers: payloadAnswers });
  };

  const handleSubmitElicitationForm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || !formValid) return;
    const content: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(elicitationSchema.properties)) {
      const rawVal = formValues[key];
      if (prop.type === "boolean") {
        content[key] = Boolean(rawVal);
      } else if (prop.type === "integer" || prop.type === "number") {
        if (rawVal === "" || rawVal === undefined || rawVal === null) {
          if (elicitationSchema.required.has(key)) {
            content[key] = 0;
          }
          continue;
        }
        const parsed =
          prop.type === "integer"
            ? Number.parseInt(String(rawVal), 10)
            : Number(rawVal);
        if (Number.isFinite(parsed)) {
          content[key] = parsed;
        }
      } else if (prop.type === "array") {
        content[key] = Array.isArray(rawVal) ? rawVal : [];
      } else {
        const str = rawVal === undefined || rawVal === null ? "" : String(rawVal);
        if (str !== "" || elicitationSchema.required.has(key)) {
          content[key] = str;
        }
      }
    }
    await respondAndResolve({ action: "accept", content, _meta: null });
  };

  const reason = getStringField(request.params, "reason");
  const command = getStringField(request.params, "command");
  const cwd = getStringField(request.params, "cwd");
  const grantRoot = getStringField(request.params, "grantRoot");
  const serverName = getStringField(request.params, "serverName");
  const elicitationMessage = getStringField(request.params, "message");
  const elicitationUrl = getStringField(request.params, "url");
  const elicitationTitle = getStringField(request.params, "title");
  const elicitationDesc = getStringField(request.params, "description");
  const elicitationChallenge = getStringField(request.params, "challenge");
  const networkContext =
    request.params.networkApprovalContext &&
    typeof request.params.networkApprovalContext === "object"
      ? (request.params.networkApprovalContext as { host?: string; protocol?: string })
      : null;

  const headerTitle = isUserInput
    ? t("approval.titleQuestion")
    : isPermissions
      ? t("codex.permissionsTitle")
      : isElicitation
        ? t("codex.elicitationTitle")
        : t("approval.titleConfirm");

  const methodBadge = isCommand
    ? t("codex.commandTitle")
    : isFileChange
      ? t("codex.fileChangeTitle")
      : isPermissions
        ? t("codex.permissionsTitle")
        : isElicitation
          ? serverName || request.method
          : request.method;

  return (
    <div className="cy-codex-approval-wrap">
      <section
        className={cn(
          "cy-approval-card",
          isUserInput && "is-question",
          isPermissions && "is-permissions",
          isElicitation && "is-elicitation"
        )}
        aria-label={headerTitle}
      >
        <div className="cy-approval-header">
          <span className="cy-approval-icon" aria-hidden="true">
            {isUserInput ? (
              <IconAlert size={15} />
            ) : isPermissions ? (
              <IconKey size={15} />
            ) : isElicitation ? (
              <IconPlug size={15} />
            ) : (
              <IconShield size={15} />
            )}
          </span>
          <span className="cy-approval-title">{headerTitle}</span>
          <span className="cy-approval-method cy-mono">{methodBadge}</span>
        </div>

        {(isCommand || isFileChange) ? (
          <div className="cy-approval-body">
            {reason ? <p className="cy-approval-reason">{reason}</p> : null}
            {command ? <pre className="cy-approval-code cy-mono">{command}</pre> : null}
            {networkContext?.host ? (
              <div className="cy-codex-approval-cwd cy-mono">
                <IconGlobe size={12} />
                <span>
                  {networkContext.protocol ? `${networkContext.protocol}://` : ""}
                  {networkContext.host}
                </span>
              </div>
            ) : null}
            {(cwd || grantRoot) ? (
              <div className="cy-codex-approval-cwd cy-mono">
                <IconFolder size={12} />
                <span>{cwd || grantRoot}</span>
              </div>
            ) : null}
            {error ? (
              <div className="cy-alert" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <div className="cy-approval-actions">
              <button
                type="button"
                className="cy-btn cy-btn-primary"
                disabled={submitting}
                onClick={() => void respondAndResolve({ decision: "accept" })}
              >
                <IconCheck size={14} />
                <span>{t("codex.approveOnce")}</span>
              </button>
              <button
                type="button"
                className="cy-btn"
                disabled={submitting}
                onClick={() => void respondAndResolve({ decision: "acceptForSession" })}
              >
                <IconShield size={13} />
                <span>{t("codex.approveSession")}</span>
              </button>
              {isCommand && proposedExecpolicyAmendment.length > 0 ? (
                <button
                  type="button"
                  className="cy-btn cy-cx-rule-btn"
                  disabled={submitting}
                  title={proposedExecpolicyAmendment.join(" ")}
                  onClick={() =>
                    void respondAndResolve({
                      decision: {
                        acceptWithExecpolicyAmendment: {
                          execpolicy_amendment: proposedExecpolicyAmendment,
                        },
                      },
                    })
                  }
                >
                  <IconKey size={13} />
                  <span>{t("codex.approveWithRule")}</span>
                </button>
              ) : null}
              {isCommand &&
                proposedNetworkHosts.map((host) => (
                  <button
                    key={host}
                    type="button"
                    className="cy-btn cy-cx-rule-btn"
                    disabled={submitting}
                    onClick={() =>
                      void respondAndResolve({
                        decision: {
                          applyNetworkPolicyAmendment: {
                            network_policy_amendment: { host, action: "allow" },
                          },
                        },
                      })
                    }
                  >
                    <IconGlobe size={13} />
                    <span>{t("codex.approveNetworkHost", { host })}</span>
                  </button>
                ))}
              <button
                type="button"
                className="cy-btn cy-btn-danger"
                disabled={submitting}
                onClick={() => void respondAndResolve({ decision: "decline" })}
              >
                <IconX size={14} />
                <span>{t("codex.decline")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-ghost"
                disabled={submitting}
                onClick={() => void respondAndResolve({ decision: "cancel" })}
              >
                <span>{t("codex.cancelAction")}</span>
              </button>
            </div>
          </div>
        ) : isPermissions ? (
          <div className="cy-approval-body">
            {reason ? <p className="cy-approval-reason">{reason}</p> : null}
            {cwd ? (
              <div className="cy-codex-approval-cwd cy-mono">
                <IconFolder size={12} />
                <span>{cwd}</span>
              </div>
            ) : null}
            {requestedPermissionsRows.length > 0 ? (
              <div className="cy-cx-perm-list">
                {requestedPermissionsRows.map((row, idx) => (
                  <div key={`${row.kind}-${idx}`} className="cy-cx-perm-row">
                    <span className={cn("cy-cx-perm-tag", `is-${row.kind}`)}>
                      {row.kind}
                    </span>
                    <span className="cy-cx-perm-path cy-mono" title={row.label}>
                      {row.label}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
            {error ? (
              <div className="cy-alert" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <div className="cy-approval-actions">
              <button
                type="button"
                className="cy-btn cy-btn-primary"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({
                    permissions: request.params.permissions ?? {},
                    scope: "turn",
                  })
                }
              >
                <IconCheck size={14} />
                <span>{t("codex.permissionsGrantTurn")}</span>
              </button>
              <button
                type="button"
                className="cy-btn"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({
                    permissions: request.params.permissions ?? {},
                    scope: "session",
                  })
                }
              >
                <IconShield size={13} />
                <span>{t("codex.permissionsGrantSession")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-danger"
                disabled={submitting}
                onClick={() => void respondAndResolve({ permissions: {} })}
              >
                <IconX size={14} />
                <span>{t("codex.permissionsDeny")}</span>
              </button>
            </div>
          </div>
        ) : isElicitationUrl ? (
          <div className="cy-approval-body">
            {elicitationMessage ? (
              <p className="cy-approval-reason">{elicitationMessage}</p>
            ) : null}
            {elicitationUrl ? (
              <div className="cy-cx-elicit-url cy-mono" title={elicitationUrl}>
                <IconGlobe size={12} />
                <span>{elicitationUrl}</span>
              </div>
            ) : null}
            {error ? (
              <div className="cy-alert" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <div className="cy-approval-actions">
              {isSafeHttpsUrl(elicitationUrl) ? (
                <button
                  type="button"
                  className="cy-btn cy-cx-rule-btn"
                  disabled={submitting}
                  onClick={() => void desktopBridge.openExternal(elicitationUrl).catch(() => {})}
                >
                  <IconExternalLink size={13} />
                  <span>{t("codex.elicitationOpenUrl")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="cy-btn cy-btn-primary"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({ action: "accept", content: null, _meta: null })
                }
              >
                <IconCheck size={14} />
                <span>{t("codex.elicitationAccept")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-danger"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({ action: "decline", content: null, _meta: null })
                }
              >
                <IconX size={14} />
                <span>{t("codex.decline")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-ghost"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({ action: "cancel", content: null, _meta: null })
                }
              >
                <span>{t("codex.cancelAction")}</span>
              </button>
            </div>
          </div>
        ) : isElicitationForm ? (
          <form
            className="cy-approval-body"
            onSubmit={(e) => void handleSubmitElicitationForm(e)}
          >
            {elicitationMessage ? (
              <p className="cy-approval-reason">{elicitationMessage}</p>
            ) : null}
            <div className="cy-cx-elicit-form">
              {Object.entries(elicitationSchema.properties).map(([key, prop]) => {
                const fieldId = `cy-elicit-${String(request.requestId)}-${key}`;
                const isReq = elicitationSchema.required.has(key);
                const label = prop.title || key;
                const val = formValues[key];

                if (prop.type === "boolean") {
                  return (
                    <label key={key} className="cy-cx-elicit-checkbox" htmlFor={fieldId}>
                      <input
                        id={fieldId}
                        type="checkbox"
                        checked={Boolean(val)}
                        disabled={submitting}
                        onChange={(e) =>
                          setFormValues((prev) => ({ ...prev, [key]: e.target.checked }))
                        }
                      />
                      <span className="cy-cx-elicit-checkbox-copy">
                        <span className="cy-approval-q-label">
                          {label}
                          {isReq ? " *" : ""}
                        </span>
                        {prop.description ? (
                          <span className="cy-cx-elicit-desc">{prop.description}</span>
                        ) : null}
                      </span>
                    </label>
                  );
                }

                // Multi-select array enum
                if (prop.type === "array" && prop.items) {
                  const itemChoices: Array<{ value: string; label: string }> = Array.isArray(
                    prop.items.enum
                  )
                    ? prop.items.enum.map((v) => ({ value: String(v), label: String(v) }))
                    : Array.isArray(prop.items.anyOf)
                      ? prop.items.anyOf.map((o) => ({
                          value: o.const,
                          label: o.title || o.const,
                        }))
                      : Array.isArray(prop.items.oneOf)
                        ? prop.items.oneOf.map((o) => ({
                            value: o.const,
                            label: o.title || o.const,
                          }))
                        : [];
                  const selectedList = Array.isArray(val) ? (val as string[]) : [];
                  return (
                    <div key={key} className="cy-cx-elicit-field">
                      <span className="cy-approval-q-label">
                        {label}
                        {isReq ? " *" : ""}
                      </span>
                      {prop.description ? (
                        <span className="cy-cx-elicit-desc">{prop.description}</span>
                      ) : null}
                      <div className="cy-cx-elicit-chips" role="group" aria-label={label}>
                        {itemChoices.map((choice) => {
                          const isChecked = selectedList.includes(choice.value);
                          return (
                            <button
                              key={choice.value}
                              type="button"
                              className={cn("cy-approval-chip", isChecked && "is-selected")}
                              disabled={submitting}
                              onClick={() =>
                                setFormValues((prev) => {
                                  const curr = Array.isArray(prev[key])
                                    ? (prev[key] as string[])
                                    : [];
                                  const next = curr.includes(choice.value)
                                    ? curr.filter((x) => x !== choice.value)
                                    : [...curr, choice.value];
                                  return { ...prev, [key]: next };
                                })
                              }
                            >
                              <span className="cy-approval-chip-label">{choice.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                }

                // Single-select enum / oneOf
                const enumChoices: Array<{ value: string; label: string }> | null = Array.isArray(
                  prop.enum
                )
                  ? prop.enum.map((v, idx) => ({
                      value: String(v),
                      label: prop.enumNames?.[idx] || String(v),
                    }))
                  : Array.isArray(prop.oneOf)
                    ? prop.oneOf.map((o) => ({ value: o.const, label: o.title || o.const }))
                    : null;

                if (enumChoices) {
                  return (
                    <div key={key} className="cy-cx-elicit-field">
                      <label className="cy-approval-q-label" htmlFor={fieldId}>
                        {label}
                        {isReq ? " *" : ""}
                      </label>
                      {prop.description ? (
                        <span className="cy-cx-elicit-desc">{prop.description}</span>
                      ) : null}
                      <select
                        id={fieldId}
                        className="cy-select"
                        value={val === undefined || val === null ? "" : String(val)}
                        disabled={submitting}
                        onChange={(e) =>
                          setFormValues((prev) => ({ ...prev, [key]: e.target.value }))
                        }
                      >
                        <option value="">--</option>
                        {enumChoices.map((choice) => (
                          <option key={choice.value} value={choice.value}>
                            {choice.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                }

                const isNumeric = prop.type === "number" || prop.type === "integer";
                const inputType = isNumeric
                  ? "number"
                  : prop.format === "email"
                    ? "email"
                    : prop.format === "uri"
                      ? "url"
                      : prop.format === "date"
                        ? "date"
                        : prop.format === "date-time"
                          ? "datetime-local"
                          : "text";

                return (
                  <div key={key} className="cy-cx-elicit-field">
                    <label className="cy-approval-q-label" htmlFor={fieldId}>
                      {label}
                      {isReq ? " *" : ""}
                    </label>
                    {prop.description ? (
                      <span className="cy-cx-elicit-desc">{prop.description}</span>
                    ) : null}
                    <input
                      id={fieldId}
                      type={inputType}
                      step={prop.type === "integer" ? "1" : isNumeric ? "any" : undefined}
                      min={prop.minimum}
                      max={prop.maximum}
                      minLength={prop.minLength}
                      maxLength={prop.maxLength}
                      className="cy-input"
                      value={val === undefined || val === null ? "" : String(val)}
                      disabled={submitting}
                      onChange={(e) =>
                        setFormValues((prev) => ({ ...prev, [key]: e.target.value }))
                      }
                    />
                  </div>
                );
              })}
            </div>
            {error ? (
              <div className="cy-alert" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <div className="cy-approval-actions">
              <button
                type="submit"
                className="cy-btn cy-btn-primary"
                disabled={submitting || !formValid}
              >
                <IconCheck size={14} />
                <span>{t("codex.elicitationAccept")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-danger"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({ action: "decline", content: null, _meta: null })
                }
              >
                <IconX size={14} />
                <span>{t("codex.decline")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-ghost"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({ action: "cancel", content: null, _meta: null })
                }
              >
                <span>{t("codex.cancelAction")}</span>
              </button>
            </div>
          </form>
        ) : isElicitation ? (
          <div className="cy-approval-body">
            {elicitationTitle ? (
              <div className="cy-approval-q-label">{elicitationTitle}</div>
            ) : null}
            {(elicitationDesc || elicitationMessage) ? (
              <p className="cy-approval-reason">{elicitationDesc || elicitationMessage}</p>
            ) : null}
            {elicitationChallenge ? (
              <pre className="cy-approval-code cy-mono">{elicitationChallenge}</pre>
            ) : null}
            {error ? (
              <div className="cy-alert" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <div className="cy-approval-actions">
              <button
                type="button"
                className="cy-btn cy-btn-primary"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({ action: "accept", content: null, _meta: null })
                }
              >
                <IconCheck size={14} />
                <span>{t("codex.elicitationAccept")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-danger"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({ action: "decline", content: null, _meta: null })
                }
              >
                <IconX size={14} />
                <span>{t("codex.decline")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-ghost"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve({ action: "cancel", content: null, _meta: null })
                }
              >
                <span>{t("codex.cancelAction")}</span>
              </button>
            </div>
          </div>
        ) : isUserInput ? (
          <form className="cy-approval-body" onSubmit={(e) => void handleSubmitAnswers(e)}>
            <div className="cy-approval-questions">
              {questions.map((q) => {
                const val = answers[q.id] ?? "";
                const inputId = `cy-cx-q-${String(request.requestId)}-${q.id}`;
                return (
                  <div key={q.id} className="cy-approval-question">
                    {q.header ? <div className="cy-approval-q-header">{q.header}</div> : null}
                    <label className="cy-approval-q-label" htmlFor={inputId}>
                      {q.question}
                    </label>
                    <input
                      id={inputId}
                      type={q.isSecret ? "password" : "text"}
                      className="cy-input"
                      value={val}
                      disabled={submitting}
                      placeholder={t("approval.answerPlaceholder")}
                      onChange={(e) =>
                        setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))
                      }
                    />
                    {q.options && q.options.length > 0 ? (
                      <div className="cy-approval-options" role="group" aria-label={q.question}>
                        {q.options.map((opt) => {
                          const selected = val.trim() === opt.label.trim();
                          return (
                            <button
                              key={opt.label}
                              type="button"
                              className={cn("cy-approval-chip", selected && "is-selected")}
                              disabled={submitting}
                              title={opt.description || opt.label}
                              onClick={() =>
                                setAnswers((prev) => ({ ...prev, [q.id]: opt.label }))
                              }
                            >
                              <span className="cy-approval-chip-label">{opt.label}</span>
                              {opt.description ? (
                                <span className="cy-approval-chip-desc">
                                  {opt.description}
                                </span>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
            {error ? (
              <div className="cy-alert" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <div className="cy-approval-actions">
              <button
                type="submit"
                className="cy-btn cy-btn-primary"
                disabled={submitting || !allAnswered}
              >
                <IconCheck size={14} />
                <span>{t("codex.submitAnswer")}</span>
              </button>
            </div>
          </form>
        ) : (
          <div className="cy-approval-body">
            <pre className="cy-approval-code cy-mono">
              {formatJsonPreview(request.params)}
            </pre>
            {error ? (
              <div className="cy-alert" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <div className="cy-approval-actions">
              <button
                type="button"
                className="cy-btn cy-btn-danger"
                disabled={submitting}
                onClick={() => void respondAndResolve({ decision: "decline" })}
              >
                <IconX size={14} />
                <span>{t("codex.decline")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-ghost"
                disabled={submitting}
                onClick={() =>
                  void respondAndResolve(null, {
                    code: -32000,
                    message: "Cancelled by user",
                  })
                }
              >
                <span>{t("codex.cancelAction")}</span>
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Main CodexWorkspace Page Component                                         */
/* -------------------------------------------------------------------------- */

export function CodexWorkspace({
  projects,
  connections,
  models,
  defaultWorkspace,
  nativeStatus,
  onReconnectNative,
  initialPrompt,
  onConsumeInitialPrompt,
  initialThreadId,
  onConsumeInitialThreadId,
}: CodexWorkspaceProps) {
  const { locale, t } = useI18n();
  const isNativeReady = nativeStatus.state === "ready";

  // Resizable thread sidebar width
  const [railWidth, setRailWidth] = useState<number>(readCodexRailWidth);
  const [resizingRail, setResizingRail] = useState(false);
  const railWidthRef = useRef(railWidth);
  const railCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    railWidthRef.current = railWidth;
  }, [railWidth]);

  useEffect(() => {
    return () => {
      railCleanupRef.current?.();
      document.body.classList.remove("cy-is-resizing");
    };
  }, []);

  const handleRailResizeStart = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    railCleanupRef.current?.();

    const startX = event.clientX;
    const startW = railWidthRef.current;
    let latestW = startW;

    setResizingRail(true);
    document.body.classList.add("cy-is-resizing");

    const onMove = (ev: PointerEvent) => {
      const nextW = Math.max(
        MIN_CODEX_RAIL_W,
        Math.min(MAX_CODEX_RAIL_W, Math.round(startW + (ev.clientX - startX)))
      );
      latestW = nextW;
      setRailWidth(nextW);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("cy-is-resizing");
      setResizingRail(false);
      railCleanupRef.current = null;
    };

    const onUp = () => {
      cleanup();
      try {
        localStorage.setItem(LS_CODEX_RAIL_W, String(latestW));
      } catch {
        // ignore storage errors
      }
    };

    railCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, []);

  const handleRailResizeReset = useCallback(() => {
    setRailWidth(DEFAULT_CODEX_RAIL_W);
    try {
      localStorage.setItem(LS_CODEX_RAIL_W, String(DEFAULT_CODEX_RAIL_W));
    } catch {
      // ignore storage errors
    }
  }, []);

  // Left sidebar thread list & filters
  const [threads, setThreads] = useState<NativeThread[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [cwdFilter, setCwdFilter] = useState("");
  const [showArchived, setShowArchived] = useState(false);

  // Sidebar organization sources & persisted UI state (Pinned / Recent / Projectless / Projects)
  const [legacySidebar, setLegacySidebar] = useState<CodexLegacySidebarState>(
    EMPTY_LEGACY_SIDEBAR_STATE
  );
  const [nativeProjects, setNativeProjects] = useState<NativeProject[]>([]);
  const [nativeSections, setNativeSections] = useState<NativeThreadSection[]>([]);
  const [configProjectlessRoot, setConfigProjectlessRoot] = useState<string>("");
  const [pinnedOverlay, setPinnedOverlay] = useState<CodexPinnedOverlay>(readCodexPinnedOverlay);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(readCodexCollapsed);
  const [expandedLists, setExpandedLists] = useState<Record<string, boolean>>({});

  // Active thread, turns & token usage
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeThread, setActiveThread] = useState<NativeThread | null>(null);
  const [turns, setTurns] = useState<NativeTurn[]>([]);
  const [turnsBackwardsCursor, setTurnsBackwardsCursor] = useState<string | null>(null);
  const [loadingThread, setLoadingThread] = useState(false);
  const [loadingOlderTurns, setLoadingOlderTurns] = useState(false);
  const [tokenUsageByThread, setTokenUsageByThread] = useState<
    Record<string, ThreadTokenUsageState>
  >({});

  // Live server requests (approvals / user input / permissions / elicitation)
  const [pendingRequests, setPendingRequests] = useState<NativePendingServerRequest[]>([]);

  // Guardian auto-review status & warnings (scoped per thread)
  const [guardianReviewsByThread, setGuardianReviewsByThread] = useState<
    Record<string, NativeGuardianReview[]>
  >({});
  const [guardianWarningsByThread, setGuardianWarningsByThread] = useState<
    Record<string, GuardianWarningItem[]>
  >({});

  // Live execution plan progress bar (cleared on thread switch)
  const [activePlan, setActivePlan] = useState<NativePlanState | null>(null);
  const [planExpanded, setPlanExpanded] = useState(true);

  // Thread prompt queue & running submission mode (Steer vs Queue)
  const [queuedSubmissions, setQueuedSubmissions] = useState<NativeQueuedSubmission[]>([]);
  const [queueExpanded, setQueueExpanded] = useState(true);
  const [queueBusyId, setQueueBusyId] = useState<string | null>(null);
  const [runningSubmitMode, setRunningSubmitMode] = useState<RunningSubmitMode>("steer");

  // Turn-point revert two-click arming
  const [revertArmedTurnId, setRevertArmedTurnId] = useState<string | null>(null);

  // Header popovers (4-Mode Code Review, Background Terminals, Thread Memory)
  const [headerPopover, setHeaderPopover] = useState<HeaderPopoverKind>(null);
  const [reviewMode, setReviewMode] = useState<ReviewModeKind>("uncommittedChanges");
  const [reviewBranches, setReviewBranches] = useState<GitBranchInfo[]>([]);
  const [reviewBaseBranch, setReviewBaseBranch] = useState("");
  const [reviewCommitSha, setReviewCommitSha] = useState("");
  const [reviewCustomInstructions, setReviewCustomInstructions] = useState("");

  const [bgTerminals, setBgTerminals] = useState<NativeBackgroundTerminal[]>([]);
  const [bgTerminalsLoading, setBgTerminalsLoading] = useState(false);
  const [bgTerminalBusyId, setBgTerminalBusyId] = useState<string | null>(null);

  const [memorySummary, setMemorySummary] = useState<string | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryToggling, setMemoryToggling] = useState(false);
  const [memoryEnabledByThread, setMemoryEnabledByThread] = useState<Record<string, boolean>>({});

  // Installed plugins for per-turn plugin scoping
  const [installedPlugins, setInstalledPlugins] = useState<InstalledPluginOption[]>([]);

  // Inline header actions state
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState("");
  const [bannerNotice, setBannerNotice] = useState("");

  // In-chat search state (Ctrl+F)
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const [chatSearchQuery, setChatSearchQuery] = useState("");
  const [chatSearchIndex, setChatSearchIndex] = useState(0);
  const chatSearchInputRef = useRef<HTMLInputElement | null>(null);

  // Composer state
  const [draftCwd, setDraftCwd] = useState<string>(
    () => projects[0]?.cwd || defaultWorkspace || ""
  );
  const [composerText, setComposerText] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [attachedSkill, setAttachedSkill] = useState<AttachedSkill | null>(null);
  const [mentions, setMentions] = useState<MentionRef[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  const [selectedEffort, setSelectedEffort] = useState("");
  const [permissions, setPermissions] = useState<PermissionSelection>(DEFAULT_PERMISSIONS);
  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);

  // @ file mention autocomplete state
  const [mentionQuery, setMentionQuery] = useState<MentionQueryState | null>(null);
  const [mentionResults, setMentionResults] = useState<NativeFuzzyFileMatch[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionSelectedIdx, setMentionSelectedIdx] = useState(0);

  // Scroll management
  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  // Refs for async safety & DOM controls
  const activeThreadIdRef = useRef<string | null>(null);
  const threadsRef = useRef<NativeThread[]>([]);
  const showArchivedRef = useRef(showArchived);
  const nativeSectionsRef = useRef<NativeThreadSection[]>(nativeSections);
  const loadedThreadIdsRef = useRef<Set<string>>(new Set());
  const loadSeqRef = useRef(0);
  const composerShellRef = useRef<HTMLDivElement | null>(null);
  const headerActionsRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const deleteArmTimerRef = useRef<number | null>(null);
  const revertArmTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const lastConsumedPromptNonceRef = useRef<number | null>(null);
  const lastConsumedThreadNonceRef = useRef<number | null>(null);

  useEffect(() => {
    activeThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);

  useEffect(() => {
    threadsRef.current = threads;
  }, [threads]);

  useEffect(() => {
    showArchivedRef.current = showArchived;
  }, [showArchived]);

  useEffect(() => {
    nativeSectionsRef.current = nativeSections;
  }, [nativeSections]);

  const toggleCollapsed = useCallback((key: string, currentlyOpen: boolean) => {
    setCollapsed((prev) => {
      const next = { ...prev, [key]: currentlyOpen };
      writeCodexCollapsed(next);
      return next;
    });
  }, []);

  const ensureExpanded = useCallback((key: string) => {
    setCollapsed((prev) => {
      if (prev[key] === false) return prev;
      const next = { ...prev, [key]: false };
      writeCodexCollapsed(next);
      return next;
    });
  }, []);

  const toggleListLimit = useCallback((key: string) => {
    setExpandedLists((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  // Keep draftCwd initialized when projects/defaultWorkspace become available
  useEffect(() => {
    if (!draftCwd) {
      const next = projects[0]?.cwd || defaultWorkspace || "";
      if (next) setDraftCwd(next);
    }
  }, [defaultWorkspace, draftCwd, projects]);

  // Clear timers on unmount
  useEffect(() => {
    return () => {
      if (deleteArmTimerRef.current !== null) window.clearTimeout(deleteArmTimerRef.current);
      if (revertArmTimerRef.current !== null) window.clearTimeout(revertArmTimerRef.current);
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const showTemporaryNotice = useCallback((message: string) => {
    setBannerNotice(message);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      setBannerNotice("");
    }, 3400);
  }, []);

  // Debounce thread sidebar search
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 240);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Close composer popovers on outside click / Escape
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (composerShellRef.current && target && !composerShellRef.current.contains(target)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpenMenu(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  // Close header popovers (Review / Terminals / Memory) on outside click / Escape
  useEffect(() => {
    if (!headerPopover) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (headerActionsRef.current && target && !headerActionsRef.current.contains(target)) {
        setHeaderPopover(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setHeaderPopover(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [headerPopover]);

  // Focus inline rename input when toggled on
  useEffect(() => {
    if (renaming) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renaming]);

  // Auto-grow composer textarea
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextH = Math.max(42, Math.min(el.scrollHeight, 210));
    el.style.height = `${nextH}px`;
  }, [composerText, activeThreadId]);

  // Handle initialPrompt (e.g., "Use in Codex" from Skills page)
  useEffect(() => {
    if (!initialPrompt) return;
    if (lastConsumedPromptNonceRef.current === initialPrompt.nonce) return;
    lastConsumedPromptNonceRef.current = initialPrompt.nonce;

    setActiveThreadId(null);
    setActiveThread(null);
    setTurns([]);
    setTurnsBackwardsCursor(null);
    setActivePlan(null);
    setQueuedSubmissions([]);
    setHeaderPopover(null);
    setRevertArmedTurnId(null);
    setBgTerminals([]);
    setMemorySummary(null);
    setRenaming(false);
    setDeleteArmed(false);
    setBannerError("");
    setComposerText(initialPrompt.text || "");
    if (initialPrompt.skillName && initialPrompt.skillPath) {
      setAttachedSkill({ name: initialPrompt.skillName, path: initialPrompt.skillPath });
    } else {
      setAttachedSkill(null);
    }
    onConsumeInitialPrompt?.();
    window.setTimeout(() => textareaRef.current?.focus(), 40);
  }, [initialPrompt, onConsumeInitialPrompt]);

  // Refresh native projects & sections on demand (used on startup + live notifications)
  const refreshNativeProjects = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    try {
      const res = await nativeRpc<{ data?: NativeProject[] }>("project/list", { limit: 200 });
      if (Array.isArray(res?.data)) {
        setNativeProjects(res.data);
      }
    } catch {
      // best-effort
    }
  }, []);

  const refreshNativeSections = useCallback(async (): Promise<NativeThreadSection[]> => {
    if (!hasDesktopBridge()) return nativeSectionsRef.current;
    try {
      const res = await nativeRpc<{ data?: NativeThreadSection[] }>("threadSection/list", {
        limit: 50,
      });
      if (Array.isArray(res?.data)) {
        nativeSectionsRef.current = res.data;
        setNativeSections(res.data);
        return res.data;
      }
    } catch {
      // best-effort
    }
    return nativeSectionsRef.current;
  }, []);

  // Load legacy Codex sidebar state immediately on mount (independent of native RPC readiness)
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    let cancelled = false;
    void desktopBridge
      .readCodexSidebarState()
      .then((state) => {
        if (!cancelled && state) {
          setLegacySidebar({
            pinnedThreadIds: Array.isArray(state.pinnedThreadIds) ? state.pinnedThreadIds : [],
            projectlessThreadIds: Array.isArray(state.projectlessThreadIds)
              ? state.projectlessThreadIds
              : [],
            projectlessOutputDirs:
              state.projectlessOutputDirs && typeof state.projectlessOutputDirs === "object"
                ? state.projectlessOutputDirs
                : {},
            localProjects: Array.isArray(state.localProjects) ? state.localProjects : [],
            projectOrder: Array.isArray(state.projectOrder) ? state.projectOrder : [],
            threadProjectAssignments:
              state.threadProjectAssignments &&
              typeof state.threadProjectAssignments === "object"
                ? state.threadProjectAssignments
                : {},
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Load all sidebar organization sources in parallel when native app-server becomes ready
  useEffect(() => {
    if (!isNativeReady || !hasDesktopBridge()) return;
    let cancelled = false;
    void Promise.allSettled([
      desktopBridge.readCodexSidebarState(),
      nativeRpc<{ data?: NativeProject[] }>("project/list", { limit: 200 }),
      nativeRpc<{ data?: NativeThreadSection[] }>("threadSection/list", { limit: 50 }),
      nativeRpc<{ config?: Record<string, unknown> }>("config/read", { includeLayers: false }),
    ]).then(([legacyRes, projectsRes, sectionsRes, configRes]) => {
      if (cancelled) return;
      if (legacyRes.status === "fulfilled" && legacyRes.value) {
        const st = legacyRes.value;
        setLegacySidebar({
          pinnedThreadIds: Array.isArray(st.pinnedThreadIds) ? st.pinnedThreadIds : [],
          projectlessThreadIds: Array.isArray(st.projectlessThreadIds)
            ? st.projectlessThreadIds
            : [],
          projectlessOutputDirs:
            st.projectlessOutputDirs && typeof st.projectlessOutputDirs === "object"
              ? st.projectlessOutputDirs
              : {},
          localProjects: Array.isArray(st.localProjects) ? st.localProjects : [],
          projectOrder: Array.isArray(st.projectOrder) ? st.projectOrder : [],
          threadProjectAssignments:
            st.threadProjectAssignments && typeof st.threadProjectAssignments === "object"
              ? st.threadProjectAssignments
              : {},
        });
      }
      if (projectsRes.status === "fulfilled" && Array.isArray(projectsRes.value?.data)) {
        setNativeProjects(projectsRes.value.data);
      }
      if (sectionsRes.status === "fulfilled" && Array.isArray(sectionsRes.value?.data)) {
        nativeSectionsRef.current = sectionsRes.value.data;
        setNativeSections(sectionsRes.value.data);
      }
      if (configRes.status === "fulfilled") {
        const root = extractProjectlessRootFromConfig(configRes.value?.config);
        setConfigProjectlessRoot(root);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isNativeReady]);

  // Load thread list from native app-server
  const fetchThreads = useCallback(
    async (cursor?: string | null) => {
      if (!isNativeReady || !hasDesktopBridge()) return;
      const isAppend = Boolean(cursor);
      if (isAppend) {
        setLoadingMoreThreads(true);
      } else {
        setLoadingThreads(true);
      }
      try {
        const rpcCwd =
          cwdFilter && cwdFilter !== PROJECTLESS_FILTER_VALUE ? cwdFilter : undefined;
        const res = await nativeRpc<ThreadListResponse>("thread/list", {
          cursor: cursor || undefined,
          limit: 100,
          sortKey: "updated_at",
          sortDirection: "desc",
          archived: showArchived,
          cwd: rpcCwd,
          searchTerm: debouncedSearch || undefined,
        });
        const items = Array.isArray(res?.data) ? res.data : [];
        setNextCursor(res?.nextCursor ?? null);
        setThreads((prev) =>
          isAppend ? deduplicateThreads([...prev, ...items]) : deduplicateThreads(items)
        );
      } catch (err) {
        if (!isAppend) {
          setBannerError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (isAppend) {
          setLoadingMoreThreads(false);
        } else {
          setLoadingThreads(false);
        }
      }
    },
    [cwdFilter, debouncedSearch, isNativeReady, showArchived]
  );

  useEffect(() => {
    if (!isNativeReady) return;
    void fetchThreads(null);
  }, [fetchThreads, isNativeReady]);

  // Reset loaded set when native engine restarts/stops
  useEffect(() => {
    if (!isNativeReady) {
      loadedThreadIdsRef.current.clear();
    }
  }, [isNativeReady]);

  // Sync thread settings from resume/start/fork responses
  const applyThreadSessionMeta = useCallback((resp: ThreadSessionResponse) => {
    if (typeof resp.model === "string" && resp.model && !isUnconfiguredModelId(resp.model)) {
      setSelectedModel(resp.model);
    }
    if (typeof resp.reasoningEffort === "string") {
      setSelectedEffort(resp.reasoningEffort);
    } else if (resp.reasoningEffort === null) {
      setSelectedEffort("");
    }
    const sandboxMode = parseSandboxPolicyMode(resp.sandbox);
    const approvalPolicy = parseApprovalPolicy(resp.approvalPolicy);
    const approvalsReviewer = parseApprovalsReviewer(resp.approvalsReviewer);
    const hasServiceTier = resp.serviceTier !== undefined;
    const hasDisabledPlugins = Array.isArray(resp.disabledPluginIds);
    if (
      sandboxMode ||
      approvalPolicy ||
      approvalsReviewer ||
      hasServiceTier ||
      hasDisabledPlugins
    ) {
      setPermissions((prev) => ({
        ...prev,
        sandboxMode: sandboxMode ?? prev.sandboxMode,
        approvalPolicy: approvalPolicy ?? prev.approvalPolicy,
        approvalsReviewer: approvalsReviewer ?? prev.approvalsReviewer,
        serviceTier: hasServiceTier ? resp.serviceTier || null : prev.serviceTier,
        disabledPluginIds: hasDisabledPlugins
          ? resp.disabledPluginIds
          : prev.disabledPluginIds,
      }));
    }
  }, []);

  const ensureThreadResumed = useCallback(
    async (threadId: string): Promise<ThreadSessionResponse | null> => {
      if (loadedThreadIdsRef.current.has(threadId)) return null;
      const resp = await nativeRpc<ThreadSessionResponse>("thread/resume", {
        threadId,
        excludeTurns: true,
      });
      loadedThreadIdsRef.current.add(threadId);
      applyThreadSessionMeta(resp);
      return resp;
    },
    [applyThreadSessionMeta]
  );

  const fetchThreadQueue = useCallback(async (threadId: string) => {
    if (!hasDesktopBridge()) return;
    try {
      const res = await nativeRpc<{ data?: NativeQueuedSubmission[] }>("thread/queue/list", {
        threadId,
      });
      if (activeThreadIdRef.current !== threadId) return;
      setQueuedSubmissions(Array.isArray(res?.data) ? res.data : []);
    } catch {
      if (activeThreadIdRef.current === threadId) {
        setQueuedSubmissions([]);
      }
    }
  }, []);

  const refreshActiveThreadTurns = useCallback(async (threadId: string) => {
    if (!hasDesktopBridge()) return;
    try {
      const turnsRes = await nativeRpc<ThreadTurnsListResponse>("thread/turns/list", {
        threadId,
        limit: 25,
        sortDirection: "desc",
        itemsView: "full",
      });
      if (activeThreadIdRef.current !== threadId) return;
      const chronological = Array.isArray(turnsRes?.data) ? [...turnsRes.data].reverse() : [];
      setTurns(chronological);
      setTurnsBackwardsCursor(turnsRes?.nextCursor ?? null);
    } catch {
      // keep existing turns on transient failure
    }
  }, []);

  // Select and hydrate a thread
  const selectThread = useCallback(
    async (thread: NativeThread) => {
      const seq = ++loadSeqRef.current;
      setActiveThreadId(thread.id);
      setActiveThread(thread);
      setRenaming(false);
      setDeleteArmed(false);
      setRevertArmedTurnId(null);
      setHeaderPopover(null);
      setActivePlan(null);
      setQueuedSubmissions([]);
      setBgTerminals([]);
      setMemorySummary(null);
      setBannerError("");
      setLoadingThread(true);
      setTurns([]);
      setTurnsBackwardsCursor(null);
      stickToBottomRef.current = true;

      try {
        // Hydrate metadata & subscribe if non-archived
        let hydratedThread: NativeThread = thread;
        if (!showArchivedRef.current) {
          try {
            const resumed = await nativeRpc<ThreadSessionResponse>("thread/resume", {
              threadId: thread.id,
              excludeTurns: true,
            });
            if (seq !== loadSeqRef.current) return;
            loadedThreadIdsRef.current.add(thread.id);
            applyThreadSessionMeta(resumed);
            if (resumed?.thread) hydratedThread = resumed.thread;
          } catch {
            // Fall back to read-only metadata below
            try {
              const readMeta = await nativeRpc<ThreadReadResponse>("thread/read", {
                threadId: thread.id,
                includeTurns: false,
              });
              if (seq !== loadSeqRef.current) return;
              if (readMeta?.thread) hydratedThread = readMeta.thread;
            } catch {
              // Keep sidebar snapshot
            }
          }
        } else {
          try {
            const readMeta = await nativeRpc<ThreadReadResponse>("thread/read", {
              threadId: thread.id,
              includeTurns: false,
            });
            if (seq !== loadSeqRef.current) return;
            if (readMeta?.thread) hydratedThread = readMeta.thread;
          } catch {
            // Keep sidebar snapshot
          }
        }

        if (seq !== loadSeqRef.current) return;
        setActiveThread(hydratedThread);
        setThreads((prev) => {
          const exists = prev.some((th) => th.id === hydratedThread.id);
          if (exists) {
            return prev.map((th) =>
              th.id === hydratedThread.id ? { ...th, ...hydratedThread } : th
            );
          }
          return !showArchivedRef.current
            ? deduplicateThreads([hydratedThread, ...prev])
            : prev;
        });

        // Hydrate thread prompt queue in parallel with turns
        if (!showArchivedRef.current) {
          void fetchThreadQueue(thread.id);
        }

        // Fetch recent turns with full item details
        try {
          const turnsRes = await nativeRpc<ThreadTurnsListResponse>("thread/turns/list", {
            threadId: thread.id,
            limit: 25,
            sortDirection: "desc",
            itemsView: "full",
          });
          if (seq !== loadSeqRef.current) return;
          const chronological = Array.isArray(turnsRes?.data)
            ? [...turnsRes.data].reverse()
            : [];
          setTurns(chronological);
          setTurnsBackwardsCursor(turnsRes?.nextCursor ?? null);
        } catch {
          // Fallback to legacy thread/read with includeTurns
          const fullRes = await nativeRpc<ThreadReadResponse>("thread/read", {
            threadId: thread.id,
            includeTurns: true,
          });
          if (seq !== loadSeqRef.current) return;
          if (fullRes?.thread) {
            setActiveThread(fullRes.thread);
            setThreads((prev) => {
              const exists = prev.some((th) => th.id === fullRes.thread.id);
              if (exists) {
                return prev.map((th) =>
                  th.id === fullRes.thread.id ? { ...th, ...fullRes.thread } : th
                );
              }
              return !showArchivedRef.current
                ? deduplicateThreads([fullRes.thread, ...prev])
                : prev;
            });
            setTurns(Array.isArray(fullRes.thread.turns) ? fullRes.thread.turns : []);
            setTurnsBackwardsCursor(null);
          }
        }
      } catch (err) {
        if (seq === loadSeqRef.current) {
          setBannerError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoadingThread(false);
        }
      }
    },
    [applyThreadSessionMeta, fetchThreadQueue]
  );

  // Open/resume thread automatically when navigated from AutomationsPage or notifications
  useEffect(() => {
    if (!initialThreadId || !isNativeReady) return;
    if (lastConsumedThreadNonceRef.current === initialThreadId.nonce) return;
    lastConsumedThreadNonceRef.current = initialThreadId.nonce;
    onConsumeInitialThreadId?.();

    const targetId = initialThreadId.id;
    const existing = threadsRef.current.find((th) => th.id === targetId);
    if (existing) {
      void selectThread(existing);
      return;
    }

    if (showArchivedRef.current) {
      showArchivedRef.current = false;
      setShowArchived(false);
    }
    if (searchInput) setSearchInput("");
    if (cwdFilter) setCwdFilter("");

    const nowSec = Math.floor(Date.now() / 1000);
    const placeholder: NativeThread = {
      id: targetId,
      preview: "",
      cwd: draftCwd || defaultWorkspace || "",
      createdAt: nowSec,
      updatedAt: nowSec,
      status: { type: "notLoaded" },
    };
    void selectThread(placeholder);
  }, [
    cwdFilter,
    defaultWorkspace,
    draftCwd,
    initialThreadId,
    isNativeReady,
    onConsumeInitialThreadId,
    searchInput,
    selectThread,
  ]);

  // Load earlier turns when clicking "Load earlier turns"
  const handleLoadOlderTurns = useCallback(async () => {
    if (!activeThreadId || !turnsBackwardsCursor || loadingOlderTurns) return;
    const scroller = mainScrollRef.current;
    const prevScrollHeight = scroller?.scrollHeight ?? 0;
    const prevScrollTop = scroller?.scrollTop ?? 0;

    setLoadingOlderTurns(true);
    try {
      const res = await nativeRpc<ThreadTurnsListResponse>("thread/turns/list", {
        threadId: activeThreadId,
        cursor: turnsBackwardsCursor,
        limit: 25,
        sortDirection: "desc",
        itemsView: "full",
      });
      const olderChronological = Array.isArray(res?.data) ? [...res.data].reverse() : [];
      setTurnsBackwardsCursor(res?.nextCursor ?? null);
      if (olderChronological.length > 0) {
        setTurns((prev) => {
          const existingIds = new Set(prev.map((turn) => turn.id));
          const uniqueOlder = olderChronological.filter((turn) => !existingIds.has(turn.id));
          return [...uniqueOlder, ...prev];
        });
        window.requestAnimationFrame(() => {
          if (scroller) {
            const delta = scroller.scrollHeight - prevScrollHeight;
            scroller.scrollTop = prevScrollTop + delta;
          }
        });
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlderTurns(false);
    }
  }, [activeThreadId, loadingOlderTurns, turnsBackwardsCursor]);

  // Subscribe to native app-server streaming events & server requests
  useEffect(() => {
    if (!hasDesktopBridge()) return;
    const unsubscribe = desktopBridge.onNativeEvent((event: NativeEventPayload) => {
      if (event.kind === "serverRequest") {
        if (event.requestId === undefined || !event.method) return;
        const req: NativePendingServerRequest = {
          requestId: event.requestId,
          method: event.method,
          params: event.params || {},
        };
        setPendingRequests((prev) => {
          if (prev.some((existing) => existing.requestId === req.requestId)) {
            return prev;
          }
          return [...prev, req];
        });
        return;
      }

      if (event.kind !== "notification" || !event.method) return;
      const params = event.params || {};
      const method = event.method;
      const currentThreadId = activeThreadIdRef.current;

      if (method === "serverRequest/resolved") {
        const resolvedId = params.requestId as string | number | undefined;
        if (resolvedId !== undefined) {
          setPendingRequests((prev) => prev.filter((r) => r.requestId !== resolvedId));
        }
        return;
      }

      if (method === "thread/started") {
        const started = params.thread as NativeThread | undefined;
        if (started && started.id && !showArchivedRef.current) {
          setThreads((prev) => deduplicateThreads([started, ...prev]));
        }
        return;
      }

      if (method === "thread/name/updated") {
        const threadId = getStringField(params, "threadId");
        const threadName =
          typeof params.threadName === "string" ? params.threadName : null;
        if (!threadId) return;
        setThreads((prev) =>
          prev.map((th) => (th.id === threadId ? { ...th, name: threadName } : th))
        );
        if (threadId === currentThreadId) {
          setActiveThread((prev) => (prev ? { ...prev, name: threadName } : prev));
        }
        return;
      }

      if (method === "thread/status/changed") {
        const threadId = getStringField(params, "threadId");
        const status = params.status as NativeThreadStatus | undefined;
        if (!threadId || !status) return;
        const nowSec = Math.floor(Date.now() / 1000);
        setThreads((prev) =>
          prev.map((th) =>
            th.id === threadId ? { ...th, status, updatedAt: nowSec } : th
          )
        );
        if (threadId === currentThreadId) {
          setActiveThread((prev) => (prev ? { ...prev, status } : prev));
        }
        return;
      }

      if (method === "thread/archived") {
        const threadId = getStringField(params, "threadId");
        if (!threadId) return;
        loadedThreadIdsRef.current.delete(threadId);
        if (!showArchivedRef.current) {
          setThreads((prev) => prev.filter((th) => th.id !== threadId));
        }
        return;
      }

      if (method === "thread/unarchived") {
        const threadId = getStringField(params, "threadId");
        if (!threadId) return;
        if (showArchivedRef.current) {
          setThreads((prev) => prev.filter((th) => th.id !== threadId));
        }
        return;
      }

      if (method === "thread/deleted") {
        const threadId = getStringField(params, "threadId");
        if (!threadId) return;
        loadedThreadIdsRef.current.delete(threadId);
        setThreads((prev) => prev.filter((th) => th.id !== threadId));
        if (threadId === currentThreadId) {
          setActiveThreadId(null);
          setActiveThread(null);
          setTurns([]);
          setTurnsBackwardsCursor(null);
          setActivePlan(null);
          setQueuedSubmissions([]);
          setHeaderPopover(null);
          setRevertArmedTurnId(null);
        }
        return;
      }

      if (method === "thread/tokenUsage/updated") {
        const threadId = getStringField(params, "threadId");
        const usage = parseTokenUsage(params.tokenUsage);
        if (threadId && usage) {
          setTokenUsageByThread((prev) => ({ ...prev, [threadId]: usage }));
        }
        return;
      }

      if (method === "thread/reverted") {
        const threadId = getStringField(params, "threadId");
        if (threadId && threadId === currentThreadId) {
          setActivePlan(null);
          setRevertArmedTurnId(null);
          void refreshActiveThreadTurns(threadId);
        }
        return;
      }

      if (method === "thread/queue/changed") {
        const threadId = getStringField(params, "threadId");
        if (threadId && threadId === currentThreadId) {
          void fetchThreadQueue(threadId);
        }
        return;
      }

      if (method === "thread/section/changed") {
        const threadId = getStringField(params, "threadId");
        const sectionId = typeof params.sectionId === "string" ? params.sectionId : null;
        if (!threadId) return;
        const applySectionUpdate = (section: NativeThreadSection | null) => {
          const enteredAt = section ? Math.floor(Date.now() / 1000) : null;
          setThreads((prev) =>
            prev.map((th) =>
              th.id === threadId ? { ...th, section, sectionEnteredAt: enteredAt } : th
            )
          );
          if (threadId === activeThreadIdRef.current) {
            setActiveThread((prev) =>
              prev ? { ...prev, section, sectionEnteredAt: enteredAt } : prev
            );
          }
        };
        if (!sectionId) {
          applySectionUpdate(null);
        } else {
          const known = nativeSectionsRef.current.find((s) => s.id === sectionId) || null;
          if (known) {
            applySectionUpdate(known);
          } else {
            void refreshNativeSections().then((sections) => {
              const found = sections.find((s) => s.id === sectionId) || null;
              applySectionUpdate(found);
            });
          }
        }
        return;
      }

      if (method === "project/changed") {
        void refreshNativeProjects();
        return;
      }

      if (method === "thread/project/updated") {
        const threadId = getStringField(params, "threadId");
        const projectId = typeof params.projectId === "string" ? params.projectId : null;
        if (!threadId) return;
        setThreads((prev) =>
          prev.map((th) => (th.id === threadId ? { ...th, projectId } : th))
        );
        if (threadId === currentThreadId) {
          setActiveThread((prev) => (prev ? { ...prev, projectId } : prev));
        }
        return;
      }

      if (
        method === "item/autoApprovalReview/started" ||
        method === "item/autoApprovalReview/completed"
      ) {
        const threadId = getStringField(params, "threadId");
        const reviewId = getStringField(params, "reviewId");
        const turnId = getStringField(params, "turnId");
        if (!threadId || !reviewId) return;
        const reviewObj =
          params.review && typeof params.review === "object"
            ? (params.review as Record<string, unknown>)
            : {};
        const rawStatus =
          typeof reviewObj.status === "string"
            ? reviewObj.status
            : method === "item/autoApprovalReview/started"
              ? "inProgress"
              : "approved";
        const normalizedStatus: NativeGuardianReview["status"] =
          rawStatus === "approved" ||
          rawStatus === "denied" ||
          rawStatus === "timedOut" ||
          rawStatus === "aborted" ||
          rawStatus === "inProgress"
            ? rawStatus
            : "inProgress";
        const entry: NativeGuardianReview = {
          reviewId,
          turnId,
          targetItemId:
            typeof params.targetItemId === "string" ? params.targetItemId : null,
          startedAtMs: getNumberField(params, "startedAtMs") ?? Date.now(),
          completedAtMs: getNumberField(params, "completedAtMs"),
          status: normalizedStatus,
          riskLevel:
            typeof reviewObj.riskLevel === "string" ? reviewObj.riskLevel : null,
          userAuthorization:
            typeof reviewObj.userAuthorization === "string"
              ? reviewObj.userAuthorization
              : null,
          rationale:
            typeof reviewObj.rationale === "string" ? reviewObj.rationale : null,
          decisionSource:
            typeof params.decisionSource === "string" ? params.decisionSource : null,
          action:
            params.action && typeof params.action === "object"
              ? (params.action as Record<string, unknown>)
              : null,
        };
        setGuardianReviewsByThread((prev) => ({
          ...prev,
          [threadId]: upsertGuardianReview(prev[threadId] || [], entry),
        }));
        return;
      }

      if (method === "guardianWarning") {
        const threadId = getStringField(params, "threadId");
        const message = getStringField(params, "message");
        if (!threadId || !message) return;
        setGuardianWarningsByThread((prev) => {
          const existing = prev[threadId] || [];
          return {
            ...prev,
            [threadId]: [
              ...existing.slice(-4),
              { id: makeRequestId(), message, atMs: Date.now() },
            ],
          };
        });
        return;
      }

      // Turn & Item streaming events scoped to the active thread
      const threadId = getStringField(params, "threadId");
      if (!threadId || threadId !== currentThreadId) return;

      if (method === "turn/plan/updated") {
        const turnId = getStringField(params, "turnId");
        const explanation =
          typeof params.explanation === "string" ? params.explanation : null;
        const rawPlan = Array.isArray(params.plan) ? params.plan : [];
        const steps: NativePlanStep[] = rawPlan
          .filter(
            (s): s is Record<string, unknown> =>
              Boolean(s && typeof s === "object" && typeof (s as { step?: unknown }).step === "string")
          )
          .map((s) => {
            const st = typeof s.status === "string" ? s.status : "pending";
            const status: NativePlanStep["status"] =
              st === "completed" || st === "inProgress" || st === "pending" ? st : "pending";
            return { step: String(s.step), status };
          });
        if (steps.length === 0 && !explanation) {
          setActivePlan(null);
        } else {
          setActivePlan({ turnId, explanation, plan: steps });
        }
        return;
      }

      if (method === "turn/started" || method === "turn/completed") {
        const turn = params.turn as NativeTurn | undefined;
        if (turn && turn.id) {
          setTurns((prev) => upsertTurnInList(prev, turn));
        }
        if (method === "turn/completed") {
          void fetchThreadQueue(threadId);
        }
        return;
      }

      if (method === "item/started" || method === "item/completed") {
        const turnId = getStringField(params, "turnId");
        const item = params.item as NativeThreadItem | undefined;
        if (!turnId || !item || !item.id) return;
        const startedAtMs = getNumberField(params, "startedAtMs");
        const completedAtMs = getNumberField(params, "completedAtMs");
        setTurns((prev) =>
          mutateTurnItem(
            prev,
            turnId,
            item.id,
            () => ({ ...item }),
            (existing) => ({
              ...existing,
              ...item,
              startedAtMs: item.startedAtMs ?? startedAtMs ?? existing.startedAtMs ?? null,
              completedAtMs:
                item.completedAtMs ?? completedAtMs ?? existing.completedAtMs ?? null,
            })
          )
        );
        return;
      }

      if (method === "item/agentMessage/delta") {
        const turnId = getStringField(params, "turnId");
        const itemId = getStringField(params, "itemId");
        const delta = getStringField(params, "delta");
        if (!turnId || !itemId || !delta) return;
        setTurns((prev) =>
          mutateTurnItem(
            prev,
            turnId,
            itemId,
            () => ({ id: itemId, type: "agentMessage", text: "" }),
            (existing) => ({
              ...existing,
              text: `${typeof existing.text === "string" ? existing.text : ""}${delta}`,
            })
          )
        );
        return;
      }

      if (method === "item/plan/delta") {
        const turnId = getStringField(params, "turnId");
        const itemId = getStringField(params, "itemId");
        const delta = getStringField(params, "delta");
        if (!turnId || !itemId || !delta) return;
        setTurns((prev) =>
          mutateTurnItem(
            prev,
            turnId,
            itemId,
            () => ({ id: itemId, type: "plan", text: "" }),
            (existing) => ({
              ...existing,
              text: `${typeof existing.text === "string" ? existing.text : ""}${delta}`,
            })
          )
        );
        return;
      }

      if (method === "item/reasoning/summaryPartAdded") {
        const turnId = getStringField(params, "turnId");
        const itemId = getStringField(params, "itemId");
        const idx = Math.max(0, getNumberField(params, "summaryIndex") ?? 0);
        if (!turnId || !itemId) return;
        setTurns((prev) =>
          mutateTurnItem(
            prev,
            turnId,
            itemId,
            () => ({ id: itemId, type: "reasoning", summary: [], content: [] }),
            (existing) => {
              const summary = Array.isArray(existing.summary) ? [...existing.summary] : [];
              while (summary.length <= idx) summary.push("");
              return { ...existing, summary };
            }
          )
        );
        return;
      }

      if (method === "item/reasoning/summaryTextDelta") {
        const turnId = getStringField(params, "turnId");
        const itemId = getStringField(params, "itemId");
        const delta = getStringField(params, "delta");
        const idx = Math.max(0, getNumberField(params, "summaryIndex") ?? 0);
        if (!turnId || !itemId || !delta) return;
        setTurns((prev) =>
          mutateTurnItem(
            prev,
            turnId,
            itemId,
            () => ({ id: itemId, type: "reasoning", summary: [], content: [] }),
            (existing) => {
              const summary = Array.isArray(existing.summary) ? [...existing.summary] : [];
              while (summary.length <= idx) summary.push("");
              summary[idx] = `${summary[idx] || ""}${delta}`;
              return { ...existing, summary };
            }
          )
        );
        return;
      }

      if (method === "item/reasoning/textDelta") {
        const turnId = getStringField(params, "turnId");
        const itemId = getStringField(params, "itemId");
        const delta = getStringField(params, "delta");
        const idx = Math.max(0, getNumberField(params, "contentIndex") ?? 0);
        if (!turnId || !itemId || !delta) return;
        setTurns((prev) =>
          mutateTurnItem(
            prev,
            turnId,
            itemId,
            () => ({ id: itemId, type: "reasoning", summary: [], content: [] }),
            (existing) => {
              const content = Array.isArray(existing.content)
                ? existing.content.map((c) => (typeof c === "string" ? c : ""))
                : [];
              while (content.length <= idx) content.push("");
              content[idx] = `${content[idx] || ""}${delta}`;
              return { ...existing, content };
            }
          )
        );
        return;
      }

      if (method === "item/commandExecution/outputDelta") {
        const turnId = getStringField(params, "turnId");
        const itemId = getStringField(params, "itemId");
        const delta = getStringField(params, "delta");
        if (!turnId || !itemId || !delta) return;
        setTurns((prev) =>
          mutateTurnItem(
            prev,
            turnId,
            itemId,
            () => ({
              id: itemId,
              type: "commandExecution",
              command: "",
              status: "inProgress",
              aggregatedOutput: "",
            }),
            (existing) => ({
              ...existing,
              aggregatedOutput: `${typeof existing.aggregatedOutput === "string" ? existing.aggregatedOutput : ""}${delta}`,
            })
          )
        );
        return;
      }

      if (method === "item/fileChange/patchUpdated") {
        const turnId = getStringField(params, "turnId");
        const itemId = getStringField(params, "itemId");
        const changes = Array.isArray(params.changes)
          ? (params.changes as NativeFileUpdateChange[])
          : null;
        if (!turnId || !itemId || !changes) return;
        setTurns((prev) =>
          mutateTurnItem(
            prev,
            turnId,
            itemId,
            () => ({
              id: itemId,
              type: "fileChange",
              status: "inProgress",
              changes: [],
            }),
            (existing) => ({ ...existing, changes })
          )
        );
      }
    });

    return unsubscribe;
  }, [fetchThreadQueue, refreshActiveThreadTurns, refreshNativeProjects, refreshNativeSections]);

  // Derive active in-progress turn & active thread pending requests
  const activeInProgressTurn = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].status === "inProgress") return turns[i];
    }
    return null;
  }, [turns]);

  const activeThreadRequests = useMemo(() => {
    if (!activeThreadId) return [];
    return pendingRequests.filter((req) => {
      const tid = getStringField(req.params, "threadId");
      return !tid || tid === activeThreadId;
    });
  }, [activeThreadId, pendingRequests]);

  const activeTokenUsage = activeThreadId ? tokenUsageByThread[activeThreadId] || null : null;
  const activeGuardianReviews = useMemo(
    () => (activeThreadId ? guardianReviewsByThread[activeThreadId] || [] : []),
    [activeThreadId, guardianReviewsByThread]
  );
  const activeGuardianWarnings = useMemo(
    () => (activeThreadId ? guardianWarningsByThread[activeThreadId] || [] : []),
    [activeThreadId, guardianWarningsByThread]
  );
  const effectiveCwd = activeThread?.cwd || draftCwd || defaultWorkspace || "";
  const isShellCommandDraft = Boolean(
    activeThreadId &&
      composerText.trimStart().startsWith("!") &&
      attachments.length === 0 &&
      !attachedSkill
  );
  const canRevertActiveThread = Boolean(
    activeThread &&
      !activeThread.ephemeral &&
      activeThread.historyMode === "paginated" &&
      !activeInProgressTurn &&
      !showArchived
  );

  // Load installed plugins for per-turn plugin scoping in Codex permissions popover
  useEffect(() => {
    if (!isNativeReady || !hasDesktopBridge()) {
      setInstalledPlugins([]);
      return;
    }
    let cancelled = false;
    const params = effectiveCwd ? { cwds: [effectiveCwd] } : {};
    void nativeRpc<{ marketplaces?: NativePluginMarketplaceEntry[] }>(
      "plugin/installed",
      params
    )
      .then((res) => {
        if (cancelled) return;
        const marketplaces = Array.isArray(res?.marketplaces) ? res.marketplaces : [];
        const seen = new Set<string>();
        const flat: InstalledPluginOption[] = [];
        for (const mp of marketplaces) {
          for (const plugin of mp.plugins || []) {
            if (!plugin.installed || !plugin.enabled) continue;
            if (!plugin.id || seen.has(plugin.id)) continue;
            seen.add(plugin.id);
            flat.push({
              id: plugin.id,
              name: plugin.name,
              displayName: plugin.interface?.displayName || undefined,
            });
          }
        }
        setInstalledPlugins(flat);
      })
      .catch(() => {
        if (!cancelled) setInstalledPlugins([]);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveCwd, isNativeReady]);

  // Auto-scroll to bottom while sticky
  const lastTurn = turns[turns.length - 1];
  const lastItem = lastTurn?.items?.[lastTurn.items.length - 1];
  const streamScrollKey = `${activeThreadId || ""}:${turns.length}:${lastTurn?.items?.length || 0}:${typeof lastItem?.text === "string" ? lastItem.text.length : 0}:${typeof lastItem?.aggregatedOutput === "string" ? lastItem.aggregatedOutput.length : 0}:${activeThreadRequests.length}:${activeGuardianReviews.length}`;

  useEffect(() => {
    const el = mainScrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [streamScrollKey]);

  const handleViewportScroll = useCallback(() => {
    const el = mainScrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 84;
    stickToBottomRef.current = nearBottom;
    setShowScrollBottom(!nearBottom && el.scrollHeight > el.clientHeight + 120);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = mainScrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, []);

  // In-chat search (Ctrl+F) when CodexWorkspace is visible
  const openChatSearch = useCallback(() => {
    setChatSearchOpen(true);
    window.requestAnimationFrame(() => {
      chatSearchInputRef.current?.focus();
      chatSearchInputRef.current?.select();
    });
  }, []);

  const closeChatSearch = useCallback(() => {
    setChatSearchOpen(false);
    setChatSearchQuery("");
    setChatSearchIndex(0);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const isFind =
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f";
      if (!isFind) return;
      const container = mainScrollRef.current;
      if (!container || container.offsetParent === null) return;
      event.preventDefault();
      event.stopPropagation();
      openChatSearch();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openChatSearch]);

  // Reset search match index when switching threads
  useEffect(() => {
    setChatSearchIndex(0);
  }, [activeThreadId]);

  const chatSearchMatches = useMemo<string[]>(() => {
    const needle = chatSearchQuery.trim().toLowerCase();
    if (!chatSearchOpen || !needle) return [];
    const fallbackImg = t("history.attachmentBadge");
    const matched: string[] = [];
    for (const turn of turns) {
      for (const item of turn.items) {
        const hay = extractItemSearchableText(item, fallbackImg).toLowerCase();
        if (hay && hay.includes(needle)) {
          matched.push(item.id);
        }
      }
    }
    return matched;
  }, [chatSearchOpen, chatSearchQuery, t, turns]);

  const chatSearchMatchSet = useMemo(
    () => new Set(chatSearchMatches),
    [chatSearchMatches]
  );

  const effectiveSearchIndex =
    chatSearchMatches.length > 0
      ? Math.min(chatSearchIndex, chatSearchMatches.length - 1)
      : 0;

  const activeSearchMatchId =
    chatSearchMatches.length > 0 ? chatSearchMatches[effectiveSearchIndex] : null;

  useEffect(() => {
    if (!chatSearchOpen || !activeSearchMatchId) return;
    const container = mainScrollRef.current;
    if (!container) return;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(activeSearchMatchId)
        : activeSearchMatchId.replace(/"/g, '\\"');
    const el = container.querySelector(
      `[data-codex-item-id="${escaped}"]`
    ) as HTMLElement | null;
    if (el) {
      stickToBottomRef.current = false;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [activeSearchMatchId, chatSearchOpen]);

  const handleSearchPrev = useCallback(() => {
    if (chatSearchMatches.length === 0) return;
    setChatSearchIndex(
      (prev) => (prev - 1 + chatSearchMatches.length) % chatSearchMatches.length
    );
  }, [chatSearchMatches.length]);

  const handleSearchNext = useCallback(() => {
    if (chatSearchMatches.length === 0) return;
    setChatSearchIndex((prev) => (prev + 1) % chatSearchMatches.length);
  }, [chatSearchMatches.length]);

  const handleQuoteMessage = useCallback((rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const clipped = trimmed.length > 600 ? `${trimmed.slice(0, 600).trimEnd()}…` : trimmed;
    const quoted = clipped
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n");
    setComposerText((prev) => {
      const existing = prev.trim();
      return existing ? `${existing}\n\n${quoted}\n\n` : `${quoted}\n\n`;
    });
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    });
  }, []);

  // @ File mention search via fuzzyFileSearch
  useEffect(() => {
    if (!mentionQuery || !isNativeReady || !effectiveCwd) {
      setMentionResults([]);
      setMentionLoading(false);
      return;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void nativeRpc<FuzzyFileSearchResponse>("fuzzyFileSearch", {
        query: mentionQuery.query,
        roots: [effectiveCwd],
        cancellation_token: "codex-mention",
      })
        .then((res) => {
          if (cancelled) return;
          const files = Array.isArray(res?.files) ? res.files.slice(0, 12) : [];
          setMentionResults(files);
          setMentionSelectedIdx(0);
        })
        .catch(() => {
          if (!cancelled) setMentionResults([]);
        })
        .finally(() => {
          if (!cancelled) setMentionLoading(false);
        });
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [effectiveCwd, isNativeReady, mentionQuery]);

  // Unified model options (strictly excludes "codey-unconfigured" and OpenAI native when unauthenticated)
  const canUseOpenAiNative = Boolean(connections?.openai || connections?.chatgpt);

  const modelOptions = useMemo<UnifiedModelOption[]>(() => {
    const list: UnifiedModelOption[] = [];
    const seen = new Set<string>();
    const nativeById = new Map<string, NativeModel>();
    for (const m of models) {
      if (isUnconfiguredModelId(m.id, m.model)) continue;
      nativeById.set(m.id, m);
      if (m.model) nativeById.set(m.model, m);
    }
    for (const pref of connections?.preferenceModels || []) {
      if (isUnconfiguredModelId(pref.id, pref.model)) continue;
      if (pref.source === "openai" && !canUseOpenAiNative) continue;
      const nativeMatch = nativeById.get(pref.id) || nativeById.get(pref.model);
      const efforts =
        pref.efforts && pref.efforts.length > 0
          ? pref.efforts
          : modelEfforts(nativeMatch);
      list.push({
        id: pref.id,
        label: pref.name || pref.model || pref.id,
        sublabel: pref.model && pref.model !== pref.name ? pref.model : "",
        source: pref.source,
        efforts,
        defaultEffort: nativeMatch?.defaultReasoningEffort ?? null,
      });
      seen.add(pref.id);
      if (pref.model) seen.add(pref.model);
    }
    if (canUseOpenAiNative) {
      for (const native of models) {
        if (native.hidden) continue;
        if (isUnconfiguredModelId(native.id, native.model)) continue;
        if (seen.has(native.id) || (native.model && seen.has(native.model))) continue;
        list.push({
          id: native.id,
          label: native.displayName || native.model || native.id,
          sublabel:
            native.model && native.model !== native.displayName ? native.model : "",
          source: "openai",
          efforts: modelEfforts(native),
          defaultEffort: native.defaultReasoningEffort ?? null,
        });
        seen.add(native.id);
      }
    }
    return list;
  }, [canUseOpenAiNative, connections?.preferenceModels, models]);

  const activeModelOption = useMemo(() => {
    if (selectedModel && !isUnconfiguredModelId(selectedModel)) {
      return (
        modelOptions.find((m) => m.id === selectedModel || m.sublabel === selectedModel) ||
        null
      );
    }
    const defaultNative = models.find(
      (m) => m.isDefault && !isUnconfiguredModelId(m.id, m.model)
    );
    if (defaultNative) {
      const matched = modelOptions.find((m) => m.id === defaultNative.id);
      if (matched) return matched;
    }
    return modelOptions[0] || null;
  }, [modelOptions, models, selectedModel]);

  const activeModelLabel = useMemo(() => {
    if (!selectedModel || isUnconfiguredModelId(selectedModel)) {
      return t("chat.modelDefault");
    }
    if (activeModelOption) return activeModelOption.label;
    return resolveModelDisplayName(models, selectedModel) || selectedModel;
  }, [activeModelOption, models, selectedModel, t]);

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
    for (const extra of raw) ordered.push(extra);
    return ordered;
  }, [activeModelOption, selectedEffort]);

  const activeSandboxLabel = useMemo(() => {
    const match = SANDBOX_OPTIONS.find((s) => s.value === permissions.sandboxMode);
    return match ? t(match.labelKey) : t("chat.permWorkspaceWrite");
  }, [permissions.sandboxMode, t]);

  const projectlessRoots = useMemo(() => {
    return [
      configProjectlessRoot,
      connections?.looseWorkspace,
      connections?.workspace,
    ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  }, [configProjectlessRoot, connections?.looseWorkspace, connections?.workspace]);

  const projectlessDraftCwd = useMemo(
    () => configProjectlessRoot || connections?.looseWorkspace || defaultWorkspace || "",
    [configProjectlessRoot, connections?.looseWorkspace, defaultWorkspace]
  );

  const projectlessThreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const id of legacySidebar.projectlessThreadIds) {
      if (id) ids.add(id);
    }
    for (const id of Object.keys(legacySidebar.projectlessOutputDirs || {})) {
      if (id) ids.add(id);
    }
    return [...ids];
  }, [legacySidebar.projectlessOutputDirs, legacySidebar.projectlessThreadIds]);

  const mergedSidebarProjects = useMemo<CodexSidebarProject[]>(() => {
    const list: CodexSidebarProject[] = [];

    // 1. Native Codex projects (ordered by position)
    const sortedNative = [...nativeProjects].sort((a, b) => {
      if (a.position !== b.position) return a.position - b.position;
      return (a.name || "").localeCompare(b.name || "");
    });
    for (let i = 0; i < sortedNative.length; i += 1) {
      const np = sortedNative[i];
      const rootPaths = (np.roots || [])
        .map((r) => (typeof r?.path === "string" ? r.path.trim() : ""))
        .filter(Boolean);
      const primary = rootPaths[0];
      if (!primary) continue;
      list.push({
        id: np.id,
        label: np.name?.trim() || basename(primary),
        cwd: primary,
        roots: rootPaths,
        registered: true,
        position: typeof np.position === "number" ? np.position : i,
      });
    }

    // 2. Legacy Codex desktop localProjects ordered by projectOrder
    const orderIndex = new Map<string, number>();
    for (let i = 0; i < legacySidebar.projectOrder.length; i += 1) {
      const entry = legacySidebar.projectOrder[i];
      if (!entry) continue;
      orderIndex.set(entry, i);
      const norm = normalizePath(entry);
      if (norm) orderIndex.set(norm, i);
    }
    const sortedLegacy = [...legacySidebar.localProjects]
      .map((lp, idx) => {
        const primary =
          (lp.rootPaths || []).find((r) => typeof r === "string" && r.trim().length > 0) || "";
        const normPrimary = primary ? normalizePath(primary) : "";
        const pos =
          orderIndex.get(lp.id) ??
          orderIndex.get(`local:${lp.id}`) ??
          (normPrimary ? orderIndex.get(normPrimary) : undefined) ??
          10_000 + idx;
        return { lp, primary, pos };
      })
      .filter((item) => Boolean(item.primary))
      .sort((a, b) => a.pos - b.pos);

    const baseLegacyOffset = list.length;
    for (let i = 0; i < sortedLegacy.length; i += 1) {
      const { lp, primary } = sortedLegacy[i];
      const roots = (lp.rootPaths || []).filter(
        (r): r is string => typeof r === "string" && r.trim().length > 0
      );
      list.push({
        id: lp.id,
        label: lp.name?.trim() || basename(primary),
        cwd: primary,
        roots,
        registered: true,
        position: baseLegacyOffset + i,
      });
    }

    // 3. Electron CodeY local projects prop
    const baseLocalOffset = list.length;
    for (let i = 0; i < projects.length; i += 1) {
      const p = projects[i];
      if (!p.cwd) continue;
      list.push({
        id: p.id,
        label: p.label?.trim() || basename(p.cwd),
        cwd: p.cwd,
        roots: [p.cwd],
        registered: true,
        position: baseLocalOffset + i,
      });
    }

    return list;
  }, [legacySidebar.localProjects, legacySidebar.projectOrder, nativeProjects, projects]);

  useEffect(() => {
    if (!draftCwd && mergedSidebarProjects.length > 0) {
      setDraftCwd(mergedSidebarProjects[0].cwd);
    }
  }, [draftCwd, mergedSidebarProjects]);

  const combinedPinnedThreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const id of legacySidebar.pinnedThreadIds) {
      if (id) ids.add(id);
    }
    for (const id of pinnedOverlay.pinned) {
      if (id) ids.add(id);
    }
    return [...ids];
  }, [legacySidebar.pinnedThreadIds, pinnedOverlay.pinned]);

  const sidebarGroups = useMemo(
    () =>
      groupCodexThreads(threads, {
        registeredProjects: mergedSidebarProjects,
        pinnedThreadIds: combinedPinnedThreadIds,
        unpinnedThreadIds: pinnedOverlay.unpinned,
        projectlessThreadIds,
        projectlessRoots,
        threadProjectAssignments: legacySidebar.threadProjectAssignments,
        query: searchInput,
      }),
    [
      combinedPinnedThreadIds,
      legacySidebar.threadProjectAssignments,
      mergedSidebarProjects,
      pinnedOverlay.unpinned,
      projectlessRoots,
      projectlessThreadIds,
      searchInput,
      threads,
    ]
  );

  // Deduplicated project options for sidebar cwdFilter dropdown (excludes scratch/projectless roots)
  const cwdFilterProjectOptions = useMemo(() => {
    const scratchKeys = projectlessRoots.map(normalizePath).filter(Boolean);
    const seen = new Set<string>();
    const opts: Array<{ id: string; cwd: string; label: string }> = [];
    for (const p of mergedSidebarProjects) {
      const key = normalizePath(p.cwd);
      if (!key || seen.has(key)) continue;
      if (scratchKeys.some((r) => isPathWithin(key, r))) continue;
      seen.add(key);
      opts.push({ id: p.id, cwd: p.cwd, label: p.label || basename(p.cwd) });
    }
    for (const g of sidebarGroups.projects) {
      if (!g.key || seen.has(g.key)) continue;
      if (scratchKeys.some((r) => isPathWithin(g.key, r))) continue;
      seen.add(g.key);
      opts.push({ id: g.id, cwd: g.cwd, label: g.label || basename(g.cwd) });
    }
    if (cwdFilter && cwdFilter !== PROJECTLESS_FILTER_VALUE) {
      const filterKey = normalizePath(cwdFilter);
      if (filterKey && !seen.has(filterKey)) {
        opts.push({ id: `filter:${filterKey}`, cwd: cwdFilter, label: basename(cwdFilter) });
      }
    }
    return opts;
  }, [cwdFilter, mergedSidebarProjects, projectlessRoots, sidebarGroups.projects]);

  const workspaceSelectOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: Array<{ cwd: string; label: string }> = [];
    if (projectlessDraftCwd) {
      const pKey = normalizePath(projectlessDraftCwd);
      if (pKey && !seen.has(pKey)) {
        seen.add(pKey);
        opts.push({ cwd: projectlessDraftCwd, label: t("codex.sectionProjectless") });
      }
    }
    for (const p of mergedSidebarProjects) {
      const key = normalizePath(p.cwd);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      opts.push({ cwd: p.cwd, label: p.label || basename(p.cwd) });
    }
    if (defaultWorkspace && !seen.has(normalizePath(defaultWorkspace))) {
      seen.add(normalizePath(defaultWorkspace));
      opts.push({ cwd: defaultWorkspace, label: basename(defaultWorkspace) });
    }
    if (draftCwd && !seen.has(normalizePath(draftCwd))) {
      opts.push({ cwd: draftCwd, label: basename(draftCwd) });
    }
    return opts;
  }, [defaultWorkspace, draftCwd, mergedSidebarProjects, projectlessDraftCwd, t]);

  /* ------------------------------------------------------------------------ */
  /* Thread Header Actions, Turn Fork/Revert, Popovers & Queue Actions        */
  /* ------------------------------------------------------------------------ */

  const handleStartNewThreadDraft = useCallback(() => {
    loadSeqRef.current += 1;
    setActiveThreadId(null);
    setActiveThread(null);
    setTurns([]);
    setTurnsBackwardsCursor(null);
    setActivePlan(null);
    setQueuedSubmissions([]);
    setHeaderPopover(null);
    setRevertArmedTurnId(null);
    setBgTerminals([]);
    setMemorySummary(null);
    setRenaming(false);
    setDeleteArmed(false);
    setBannerError("");
    window.setTimeout(() => textareaRef.current?.focus(), 30);
  }, []);

  const handleStartNewProjectlessThread = useCallback(() => {
    ensureExpanded("section:projectless");
    if (projectlessDraftCwd) {
      setDraftCwd(projectlessDraftCwd);
    }
    handleStartNewThreadDraft();
  }, [ensureExpanded, handleStartNewThreadDraft, projectlessDraftCwd]);

  const handleStartNewThreadInProject = useCallback(
    (group: CodexThreadProjectGroup) => {
      ensureExpanded("section:projects");
      ensureExpanded(group.id);
      if (group.cwd) {
        setDraftCwd(group.cwd);
      }
      handleStartNewThreadDraft();
    },
    [ensureExpanded, handleStartNewThreadDraft]
  );

  const handleTogglePinThread = useCallback(
    async (thread: NativeThread) => {
      const isCurrentlyPinned = Boolean(sidebarGroups.metaByThreadId[thread.id]?.isPinned);
      const nextPinned = !isCurrentlyPinned;

      // Persist explicit user pin/unpin toggle locally for instant UI feedback
      setPinnedOverlay((prev) => {
        const next: CodexPinnedOverlay = nextPinned
          ? {
              pinned: [...prev.pinned.filter((id) => id !== thread.id), thread.id],
              unpinned: prev.unpinned.filter((id) => id !== thread.id),
            }
          : {
              pinned: prev.pinned.filter((id) => id !== thread.id),
              unpinned: [...prev.unpinned.filter((id) => id !== thread.id), thread.id],
            };
        writeCodexPinnedOverlay(next);
        return next;
      });

      // Best-effort sync via native threadSection API
      if (!isNativeReady || !hasDesktopBridge()) return;
      try {
        if (nextPinned) {
          let pinnedSection =
            nativeSectionsRef.current.find(
              (s) => s.name.trim().toLowerCase() === "pinned"
            ) || null;
          if (!pinnedSection) {
            const refreshed = await refreshNativeSections();
            pinnedSection =
              refreshed.find((s) => s.name.trim().toLowerCase() === "pinned") || null;
          }
          if (!pinnedSection) {
            const created = await nativeRpc<{ section?: NativeThreadSection }>(
              "threadSection/create",
              { name: "Pinned" }
            );
            if (created?.section?.id) {
              pinnedSection = created.section;
              const nextSections = [
                ...nativeSectionsRef.current.filter((s) => s.id !== pinnedSection!.id),
                pinnedSection,
              ];
              nativeSectionsRef.current = nextSections;
              setNativeSections(nextSections);
            }
          }
          if (pinnedSection) {
            await nativeRpc("thread/section/move", {
              threadId: thread.id,
              sectionId: pinnedSection.id,
            });
            const nowSec = Math.floor(Date.now() / 1000);
            setThreads((prev) =>
              prev.map((th) =>
                th.id === thread.id
                  ? { ...th, section: pinnedSection, sectionEnteredAt: nowSec }
                  : th
              )
            );
          }
        } else {
          await nativeRpc("thread/section/move", {
            threadId: thread.id,
            sectionId: null,
          });
          setThreads((prev) =>
            prev.map((th) =>
              th.id === thread.id ? { ...th, section: null, sectionEnteredAt: null } : th
            )
          );
        }
      } catch {
        // Local overlay keeps pin state consistent if native section RPC is unavailable
      }
    },
    [isNativeReady, refreshNativeSections, sidebarGroups.metaByThreadId]
  );

  const handleOpenRename = useCallback(() => {
    if (!activeThread) return;
    setRenameDraft(activeThread.name || activeThread.preview || "");
    setRenaming(true);
  }, [activeThread]);

  const handleSaveRename = useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault();
      if (!activeThread) return;
      const trimmed = renameDraft.trim();
      if (!trimmed) {
        setRenaming(false);
        return;
      }
      setActionBusy("rename");
      setBannerError("");
      try {
        await nativeRpc("thread/name/set", {
          threadId: activeThread.id,
          name: trimmed,
        });
        setActiveThread((prev) => (prev ? { ...prev, name: trimmed } : prev));
        setThreads((prev) =>
          prev.map((th) => (th.id === activeThread.id ? { ...th, name: trimmed } : th))
        );
        setRenaming(false);
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      } finally {
        setActionBusy(null);
      }
    },
    [activeThread, renameDraft]
  );

  const handleForkThread = useCallback(async () => {
    if (!activeThread || actionBusy) return;
    setActionBusy("fork");
    setBannerError("");
    try {
      const resp = await nativeRpc<ThreadSessionResponse>("thread/fork", {
        threadId: activeThread.id,
        excludeTurns: true,
      });
      if (resp?.thread) {
        loadedThreadIdsRef.current.add(resp.thread.id);
        applyThreadSessionMeta(resp);
        setThreads((prev) => deduplicateThreads([resp.thread, ...prev]));
        showTemporaryNotice(t("codex.forkSuccess"));
        await selectThread(resp.thread);
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, activeThread, applyThreadSessionMeta, selectThread, showTemporaryNotice, t]);

  const handleForkFromTurn = useCallback(
    async (turnId: string) => {
      if (!activeThread || actionBusy) return;
      setActionBusy(`fork:${turnId}`);
      setBannerError("");
      try {
        const resp = await nativeRpc<ThreadSessionResponse>("thread/fork", {
          threadId: activeThread.id,
          lastTurnId: turnId,
          excludeTurns: true,
        });
        if (resp?.thread) {
          loadedThreadIdsRef.current.add(resp.thread.id);
          applyThreadSessionMeta(resp);
          setThreads((prev) => deduplicateThreads([resp.thread, ...prev]));
          showTemporaryNotice(t("codex.forkSuccess"));
          await selectThread(resp.thread);
        }
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      } finally {
        setActionBusy(null);
      }
    },
    [actionBusy, activeThread, applyThreadSessionMeta, selectThread, showTemporaryNotice, t]
  );

  const handleRevertTurnClick = useCallback(
    async (turnId: string) => {
      if (!activeThread || !canRevertActiveThread || actionBusy) return;
      if (revertArmedTurnId !== turnId) {
        setRevertArmedTurnId(turnId);
        if (revertArmTimerRef.current !== null) {
          window.clearTimeout(revertArmTimerRef.current);
        }
        revertArmTimerRef.current = window.setTimeout(() => {
          setRevertArmedTurnId(null);
          revertArmTimerRef.current = null;
        }, 4500);
        return;
      }

      if (revertArmTimerRef.current !== null) {
        window.clearTimeout(revertArmTimerRef.current);
        revertArmTimerRef.current = null;
      }
      setRevertArmedTurnId(null);
      setActionBusy(`revert:${turnId}`);
      setBannerError("");
      try {
        await ensureThreadResumed(activeThread.id);
        const resp = await nativeRpc<{ thread?: NativeThread }>("thread/revert", {
          threadId: activeThread.id,
          beforeTurnId: turnId,
        });
        if (resp?.thread) {
          setActiveThread(resp.thread);
          setThreads((prev) =>
            prev.map((th) =>
              th.id === resp.thread!.id ? { ...th, ...resp.thread! } : th
            )
          );
        }
        setActivePlan(null);
        await refreshActiveThreadTurns(activeThread.id);
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      } finally {
        setActionBusy(null);
      }
    },
    [
      actionBusy,
      activeThread,
      canRevertActiveThread,
      ensureThreadResumed,
      refreshActiveThreadTurns,
      revertArmedTurnId,
    ]
  );

  const fetchBgTerminals = useCallback(
    async (threadId: string) => {
      if (!hasDesktopBridge()) return;
      setBgTerminalsLoading(true);
      try {
        await ensureThreadResumed(threadId);
        const res = await nativeRpc<{ data?: NativeBackgroundTerminal[] }>(
          "thread/backgroundTerminals/list",
          { threadId }
        );
        if (activeThreadIdRef.current !== threadId) return;
        setBgTerminals(Array.isArray(res?.data) ? res.data : []);
      } catch (err) {
        if (activeThreadIdRef.current === threadId) {
          setBannerError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (activeThreadIdRef.current === threadId) {
          setBgTerminalsLoading(false);
        }
      }
    },
    [ensureThreadResumed]
  );

  const handleTerminateBgTerminal = useCallback(
    async (processId: string) => {
      if (!activeThread || bgTerminalBusyId) return;
      setBgTerminalBusyId(processId);
      setBannerError("");
      try {
        await nativeRpc("thread/backgroundTerminals/terminate", {
          threadId: activeThread.id,
          processId,
        });
        await fetchBgTerminals(activeThread.id);
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      } finally {
        setBgTerminalBusyId(null);
      }
    },
    [activeThread, bgTerminalBusyId, fetchBgTerminals]
  );

  const handleCleanBgTerminals = useCallback(async () => {
    if (!activeThread || bgTerminalBusyId) return;
    setBgTerminalBusyId("clean-all");
    setBannerError("");
    try {
      await nativeRpc("thread/backgroundTerminals/clean", {
        threadId: activeThread.id,
      });
      await fetchBgTerminals(activeThread.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBgTerminalBusyId(null);
    }
  }, [activeThread, bgTerminalBusyId, fetchBgTerminals]);

  const fetchThreadMemory = useCallback(
    async (threadId: string) => {
      if (!hasDesktopBridge()) return;
      setMemoryLoading(true);
      try {
        await ensureThreadResumed(threadId);
        const res = await nativeRpc<{ summary?: string | null }>("thread/memory/read", {
          threadId,
        });
        if (activeThreadIdRef.current !== threadId) return;
        setMemorySummary(typeof res?.summary === "string" ? res.summary : null);
      } catch (err) {
        if (activeThreadIdRef.current === threadId) {
          setMemorySummary(null);
          setBannerError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (activeThreadIdRef.current === threadId) {
          setMemoryLoading(false);
        }
      }
    },
    [ensureThreadResumed]
  );

  const activeThreadMemoryEnabled = activeThreadId
    ? memoryEnabledByThread[activeThreadId] !== false
    : true;

  const handleToggleThreadMemory = useCallback(async () => {
    if (!activeThread || memoryToggling) return;
    const nextEnabled = !activeThreadMemoryEnabled;
    setMemoryToggling(true);
    setBannerError("");
    try {
      await ensureThreadResumed(activeThread.id);
      await nativeRpc("thread/memoryMode/set", {
        threadId: activeThread.id,
        mode: nextEnabled ? "enabled" : "disabled",
      });
      setMemoryEnabledByThread((prev) => ({
        ...prev,
        [activeThread.id]: nextEnabled,
      }));
      await fetchThreadMemory(activeThread.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setMemoryToggling(false);
    }
  }, [
    activeThread,
    activeThreadMemoryEnabled,
    ensureThreadResumed,
    fetchThreadMemory,
    memoryToggling,
  ]);

  const toggleHeaderPopover = useCallback(
    (kind: Exclude<HeaderPopoverKind, null>) => {
      if (!activeThread) return;
      if (headerPopover === kind) {
        setHeaderPopover(null);
        return;
      }
      setHeaderPopover(kind);
      if (kind === "review") {
        if (activeThread.cwd && hasDesktopBridge()) {
          void desktopBridge
            .gitBranches(activeThread.cwd)
            .then((res) => {
              const branches = Array.isArray(res?.branches) ? res.branches : [];
              setReviewBranches(branches);
              setReviewBaseBranch((prev) => {
                if (prev) return prev;
                const preferred =
                  branches.find((b) => !b.current && (b.name === "main" || b.name === "master")) ||
                  branches.find((b) => !b.current) ||
                  branches[0];
                return preferred?.name || "";
              });
            })
            .catch(() => {
              setReviewBranches([]);
            });
        }
      } else if (kind === "terminals") {
        void fetchBgTerminals(activeThread.id);
      } else if (kind === "memory") {
        void fetchThreadMemory(activeThread.id);
      }
    },
    [activeThread, fetchBgTerminals, fetchThreadMemory, headerPopover]
  );

  const canRunReview = useMemo(() => {
    if (!activeThread || Boolean(actionBusy) || Boolean(activeInProgressTurn)) return false;
    if (reviewMode === "uncommittedChanges") return true;
    if (reviewMode === "baseBranch") return reviewBaseBranch.trim().length > 0;
    if (reviewMode === "commit") return reviewCommitSha.trim().length > 0;
    return reviewCustomInstructions.trim().length > 0;
  }, [
    actionBusy,
    activeInProgressTurn,
    activeThread,
    reviewBaseBranch,
    reviewCommitSha,
    reviewCustomInstructions,
    reviewMode,
  ]);

  const handleStartReview = useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault();
      if (!activeThread || !canRunReview) return;
      let target: Record<string, unknown>;
      if (reviewMode === "uncommittedChanges") {
        target = { type: "uncommittedChanges" };
      } else if (reviewMode === "baseBranch") {
        target = { type: "baseBranch", branch: reviewBaseBranch.trim() };
      } else if (reviewMode === "commit") {
        target = { type: "commit", sha: reviewCommitSha.trim(), title: null };
      } else {
        target = { type: "custom", instructions: reviewCustomInstructions.trim() };
      }

      setActionBusy("review");
      setBannerError("");
      try {
        await ensureThreadResumed(activeThread.id);
        const resp = await nativeRpc<ReviewStartResponse>("review/start", {
          threadId: activeThread.id,
          target,
        });
        setHeaderPopover(null);
        if (resp?.turn) {
          stickToBottomRef.current = true;
          setTurns((prev) => upsertTurnInList(prev, resp.turn));
        }
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      } finally {
        setActionBusy(null);
      }
    },
    [
      activeThread,
      canRunReview,
      ensureThreadResumed,
      reviewBaseBranch,
      reviewCommitSha,
      reviewCustomInstructions,
      reviewMode,
    ]
  );

  const handleQueueMove = useCallback(
    async (index: number, delta: -1 | 1) => {
      if (!activeThread || queueBusyId) return;
      const targetIndex = index + delta;
      if (targetIndex < 0 || targetIndex >= queuedSubmissions.length) return;
      const reordered = [...queuedSubmissions];
      const [moved] = reordered.splice(index, 1);
      reordered.splice(targetIndex, 0, moved);
      setQueueBusyId(moved.id);
      setQueuedSubmissions(reordered);
      try {
        await nativeRpc("thread/queue/reorder", {
          threadId: activeThread.id,
          queuedSubmissionIds: reordered.map((s) => s.id),
        });
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
        void fetchThreadQueue(activeThread.id);
      } finally {
        setQueueBusyId(null);
      }
    },
    [activeThread, fetchThreadQueue, queueBusyId, queuedSubmissions]
  );

  const handleQueueRunNow = useCallback(
    async (submissionId: string) => {
      if (!activeThread || activeInProgressTurn || queueBusyId) return;
      setQueueBusyId(submissionId);
      setBannerError("");
      try {
        await ensureThreadResumed(activeThread.id);
        const resp = await nativeRpc<{ turn?: NativeTurn }>("thread/queue/start", {
          threadId: activeThread.id,
          queuedSubmissionId: submissionId,
        });
        if (resp?.turn) {
          stickToBottomRef.current = true;
          setTurns((prev) => upsertTurnInList(prev, resp.turn!));
        }
        await fetchThreadQueue(activeThread.id);
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      } finally {
        setQueueBusyId(null);
      }
    },
    [activeInProgressTurn, activeThread, ensureThreadResumed, fetchThreadQueue, queueBusyId]
  );

  const handleQueueDelete = useCallback(
    async (submissionId: string) => {
      if (!activeThread || queueBusyId) return;
      setQueueBusyId(submissionId);
      setBannerError("");
      try {
        await nativeRpc("thread/queue/delete", {
          threadId: activeThread.id,
          queuedSubmissionId: submissionId,
        });
        setQueuedSubmissions((prev) => prev.filter((item) => item.id !== submissionId));
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
        void fetchThreadQueue(activeThread.id);
      } finally {
        setQueueBusyId(null);
      }
    },
    [activeThread, fetchThreadQueue, queueBusyId]
  );

  const handleMarkGuardianOverridden = useCallback(
    (reviewId: string) => {
      if (!activeThreadId) return;
      setGuardianReviewsByThread((prev) => ({
        ...prev,
        [activeThreadId]: (prev[activeThreadId] || []).map((r) =>
          r.reviewId === reviewId ? { ...r, overridden: true } : r
        ),
      }));
    },
    [activeThreadId]
  );

  const handleTogglePluginForTurn = useCallback((pluginId: string) => {
    setPermissions((prev) => {
      const next = new Set(prev.disabledPluginIds || []);
      if (next.has(pluginId)) {
        next.delete(pluginId);
      } else {
        next.add(pluginId);
      }
      return {
        ...prev,
        disabledPluginIds: Array.from(next),
      };
    });
  }, []);

  const handleCompactContext = useCallback(async () => {
    if (!activeThread || actionBusy) return;
    setActionBusy("compact");
    setBannerError("");
    try {
      await ensureThreadResumed(activeThread.id);
      await nativeRpc("thread/compact/start", { threadId: activeThread.id });
      showTemporaryNotice(t("codex.compactStarted"));
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, activeThread, ensureThreadResumed, showTemporaryNotice, t]);

  const handleToggleArchive = useCallback(async () => {
    if (!activeThread || actionBusy) return;
    setActionBusy("archive");
    setBannerError("");
    try {
      if (showArchived) {
        await nativeRpc("thread/unarchive", { threadId: activeThread.id });
      } else {
        await nativeRpc("thread/archive", { threadId: activeThread.id });
      }
      loadedThreadIdsRef.current.delete(activeThread.id);
      setThreads((prev) => prev.filter((th) => th.id !== activeThread.id));
      handleStartNewThreadDraft();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, activeThread, handleStartNewThreadDraft, showArchived]);

  const handleDeleteClick = useCallback(async () => {
    if (!activeThread || actionBusy) return;
    if (!deleteArmed) {
      setDeleteArmed(true);
      if (deleteArmTimerRef.current !== null) {
        window.clearTimeout(deleteArmTimerRef.current);
      }
      deleteArmTimerRef.current = window.setTimeout(() => {
        setDeleteArmed(false);
      }, 3500);
      return;
    }

    if (deleteArmTimerRef.current !== null) {
      window.clearTimeout(deleteArmTimerRef.current);
      deleteArmTimerRef.current = null;
    }
    setDeleteArmed(false);
    setActionBusy("delete");
    setBannerError("");
    try {
      await nativeRpc("thread/delete", { threadId: activeThread.id });
      loadedThreadIdsRef.current.delete(activeThread.id);
      setThreads((prev) => prev.filter((th) => th.id !== activeThread.id));
      handleStartNewThreadDraft();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, activeThread, deleteArmed, handleStartNewThreadDraft]);

  /* ------------------------------------------------------------------------ */
  /* Composer Interactions (Folder, Files, Drag/Drop, Paste, @ Mention, Send) */
  /* ------------------------------------------------------------------------ */

  const handlePickDraftFolder = useCallback(async () => {
    try {
      const picked = await desktopBridge.pickFolder();
      if (!picked.canceled && picked.path) {
        setDraftCwd(picked.path);
      }
    } catch {
      // ignore picker errors
    }
  }, []);

  const appendAttachments = useCallback((incoming: ComposerAttachment[]) => {
    if (incoming.length === 0) return;
    setAttachments((prev) => {
      const seen = new Set(prev.map((a) => a.path).filter(Boolean));
      const next = [...prev];
      for (const att of incoming) {
        if (att.path && seen.has(att.path)) continue;
        if (att.path) seen.add(att.path);
        next.push(att);
      }
      return next;
    });
  }, []);

  const handlePickFiles = useCallback(async () => {
    if (!isNativeReady || sending) return;
    try {
      const picked = await desktopBridge.pickFiles();
      if (picked.canceled || !picked.files.length) return;
      appendAttachments(
        picked.files.map((f) => ({
          id: makeRequestId(),
          path: f.path,
          name: f.name,
          size: f.size,
          kind: f.isImage ? "image" : "file",
        }))
      );
      textareaRef.current?.focus();
    } catch {
      // ignore picker errors
    }
  }, [appendAttachments, isNativeReady, sending]);

  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) return;
      const images: File[] = [];
      let hasText = false;
      for (let i = 0; i < items.length; i += 1) {
        const it = items[i];
        if (it.kind === "file" && it.type.startsWith("image/")) {
          const f = it.getAsFile();
          if (f) images.push(f);
        } else if (it.kind === "string" && it.type === "text/plain") {
          hasText = true;
        }
      }
      if (images.length === 0) return;
      if (!hasText) event.preventDefault();
      void Promise.all(
        images.map(async (file, idx) => {
          const dataUrl = await readFileAsDataUrl(file);
          const ext = (file.type.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "");
          return {
            id: makeRequestId(),
            name: file.name || `image-${Date.now()}-${idx + 1}.${ext}`,
            kind: "image" as const,
            size: file.size,
            dataUrl,
          };
        })
      )
        .then((created) => appendAttachments(created))
        .catch(() => {});
    },
    [appendAttachments]
  );

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      dragDepthRef.current = 0;
      setDragging(false);
      if (!isNativeReady || sending) return;
      const files = Array.from(event.dataTransfer?.files || []);
      if (!files.length) return;
      void Promise.all(
        files.map(async (file): Promise<ComposerAttachment | null> => {
          const withPath = file as File & { path?: string };
          const nativePath =
            typeof withPath.path === "string" && withPath.path.trim()
              ? withPath.path.trim()
              : undefined;
          const isImg = isImageFile(file);
          if (nativePath) {
            return {
              id: makeRequestId(),
              path: nativePath,
              name: file.name,
              size: file.size,
              kind: isImg ? "image" : "file",
            };
          }
          if (isImg) {
            const dataUrl = await readFileAsDataUrl(file);
            return {
              id: makeRequestId(),
              name: file.name || "image.png",
              size: file.size,
              kind: "image",
              dataUrl,
            };
          }
          return null;
        })
      )
        .then((list) => {
          appendAttachments(list.filter((x): x is ComposerAttachment => x !== null));
          textareaRef.current?.focus();
        })
        .catch(() => {});
    },
    [appendAttachments, isNativeReady, sending]
  );

  const insertMentionMatch = useCallback(
    (match: NativeFuzzyFileMatch) => {
      if (!mentionQuery) return;
      const insertion = `@${match.path} `;
      const nextText =
        composerText.slice(0, mentionQuery.start) +
        insertion +
        composerText.slice(mentionQuery.end);
      setComposerText(nextText);
      setMentionQuery(null);
      setMentionResults([]);

      const sep = match.root.includes("\\") ? "\\" : "/";
      const fullPath =
        match.path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(match.path)
          ? match.path
          : `${match.root.replace(/[\\/]+$/, "")}${sep}${match.path}`;
      setMentions((prev) =>
        prev.some((m) => m.path === fullPath)
          ? prev
          : [...prev, { name: match.file_name || basename(match.path), path: fullPath }]
      );

      const nextCaret = mentionQuery.start + insertion.length;
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [composerText, mentionQuery]
  );

  const handleComposerTextChange = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      const nextVal = event.target.value;
      const caret = event.target.selectionStart ?? nextVal.length;
      setComposerText(nextVal);
      setMentionQuery(extractMentionAtCaret(nextVal, caret));
    },
    []
  );

  const handleInterruptTurn = useCallback(async () => {
    if (!activeThreadId || !activeInProgressTurn) return;
    setBannerError("");
    try {
      await nativeRpc("turn/interrupt", {
        threadId: activeThreadId,
        turnId: activeInProgressTurn.id,
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  }, [activeInProgressTurn, activeThreadId]);

  const canSend =
    isNativeReady &&
    !sending &&
    (composerText.trim().length > 0 || attachments.length > 0 || Boolean(attachedSkill));

  const handleSend = useCallback(async () => {
    if (!canSend) return;
    const trimmed = composerText.trim();

    // Quick !cmd local shell execution directly on the active thread
    if (
      activeThreadId &&
      trimmed.startsWith("!") &&
      attachments.length === 0 &&
      !attachedSkill
    ) {
      const shellCmd = trimmed.slice(1).trim();
      if (!shellCmd) return;
      setOpenMenu(null);
      setMentionQuery(null);
      setBannerError("");
      setSending(true);
      stickToBottomRef.current = true;
      try {
        if (!activeInProgressTurn) {
          await ensureThreadResumed(activeThreadId);
        }
        await nativeRpc("thread/shellCommand", {
          threadId: activeThreadId,
          command: shellCmd,
        });
        setComposerText("");
        if (textareaRef.current) {
          textareaRef.current.style.height = "auto";
        }
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
      } finally {
        setSending(false);
      }
      return;
    }

    const effectiveText =
      trimmed ||
      attachments.map((a) => a.name).join(", ") ||
      (attachedSkill ? attachedSkill.name : "");
    if (!effectiveText) return;

    // Build native Codex v2 UserInput array
    const input: Array<Record<string, unknown>> = [
      { type: "text", text: effectiveText, text_elements: [] },
    ];
    if (attachedSkill) {
      input.push({
        type: "skill",
        name: attachedSkill.name,
        path: attachedSkill.path,
      });
    }
    for (const m of mentions) {
      if (effectiveText.includes(m.name) || effectiveText.includes(basename(m.path))) {
        input.push({ type: "mention", name: m.name, path: m.path });
      }
    }
    for (const att of attachments) {
      if (att.kind === "image" && att.path) {
        input.push({ type: "localImage", path: att.path });
      } else if (att.kind === "image" && att.dataUrl) {
        input.push({ type: "image", url: att.dataUrl });
      } else if (att.path) {
        input.push({ type: "mention", name: att.name, path: att.path });
      }
    }

    setOpenMenu(null);
    setMentionQuery(null);
    setBannerError("");
    setSending(true);
    stickToBottomRef.current = true;

    const validModel =
      selectedModel && !isUnconfiguredModelId(selectedModel) ? selectedModel : undefined;

    try {
      let targetThreadId = activeThreadId;

      if (!targetThreadId) {
        const targetCwd = draftCwd || defaultWorkspace || "";
        if (!targetCwd) {
          throw new Error(t("chat.noWorkspaceError"));
        }
        // thread/start uses kebab-case sandbox ("read-only" | "workspace-write" | "danger-full-access")
        const startParams: Record<string, unknown> = {
          cwd: targetCwd,
          model: validModel,
          approvalPolicy: permissions.approvalPolicy,
          approvalsReviewer: permissions.approvalsReviewer || "user",
          sandbox: toThreadSandboxMode(permissions.sandboxMode),
        };
        if (permissions.serviceTier) {
          startParams.serviceTier = permissions.serviceTier;
        }
        if (permissions.disabledPluginIds && permissions.disabledPluginIds.length > 0) {
          startParams.disabledPluginIds = permissions.disabledPluginIds;
        }
        const startResp = await nativeRpc<ThreadSessionResponse>(
          "thread/start",
          startParams
        );
        const createdThread = startResp.thread;
        targetThreadId = createdThread.id;
        loadedThreadIdsRef.current.add(createdThread.id);
        activeThreadIdRef.current = createdThread.id;
        setActiveThreadId(createdThread.id);
        setActiveThread(createdThread);
        setThreads((prev) => deduplicateThreads([createdThread, ...prev]));
        if (showArchived) {
          setShowArchived(false);
        }
      } else if (!activeInProgressTurn) {
        await ensureThreadResumed(targetThreadId);
      }

      if (activeInProgressTurn && activeThreadId === targetThreadId) {
        if (runningSubmitMode === "queue") {
          const added = await nativeRpc<{ queuedSubmission?: NativeQueuedSubmission }>(
            "thread/queue/add",
            {
              threadId: targetThreadId,
              input,
              clientUserMessageId: makeRequestId(),
            }
          );
          if (added?.queuedSubmission) {
            setQueuedSubmissions((prev) =>
              prev.some((q) => q.id === added.queuedSubmission!.id)
                ? prev
                : [...prev, added.queuedSubmission!]
            );
          } else {
            void fetchThreadQueue(targetThreadId);
          }
        } else {
          await nativeRpc("turn/steer", {
            threadId: targetThreadId,
            expectedTurnId: activeInProgressTurn.id,
            input,
          });
        }
      } else {
        // turn/start uses camelCase tagged sandboxPolicy ({ type: "readOnly" | "workspaceWrite" | "dangerFullAccess" })
        const turnParams: Record<string, unknown> = {
          threadId: targetThreadId,
          input,
          model: validModel,
          effort: selectedEffort || undefined,
          approvalPolicy: permissions.approvalPolicy,
          approvalsReviewer: permissions.approvalsReviewer || "user",
          sandboxPolicy: toTurnSandboxPolicy(permissions.sandboxMode),
        };
        if (permissions.serviceTier) {
          turnParams.serviceTier = permissions.serviceTier;
        }
        if (permissions.disabledPluginIds && permissions.disabledPluginIds.length > 0) {
          turnParams.disabledPluginIds = permissions.disabledPluginIds;
        }
        const turnResp = await nativeRpc<TurnStartResponse>("turn/start", turnParams);
        if (turnResp?.turn) {
          setTurns((prev) => upsertTurnInList(prev, turnResp.turn));
        }
      }

      setComposerText("");
      setAttachments([]);
      setAttachedSkill(null);
      setMentions([]);
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }, [
    activeInProgressTurn,
    activeThreadId,
    attachedSkill,
    attachments,
    canSend,
    composerText,
    defaultWorkspace,
    draftCwd,
    ensureThreadResumed,
    fetchThreadQueue,
    mentions,
    permissions.approvalPolicy,
    permissions.approvalsReviewer,
    permissions.disabledPluginIds,
    permissions.sandboxMode,
    permissions.serviceTier,
    runningSubmitMode,
    selectedEffort,
    selectedModel,
    showArchived,
    t,
  ]);

  const handleTextareaKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Handle @ mention popup navigation first
      if (mentionQuery && mentionResults.length > 0) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setMentionSelectedIdx((prev) => (prev + 1) % mentionResults.length);
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          setMentionSelectedIdx(
            (prev) => (prev - 1 + mentionResults.length) % mentionResults.length
          );
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          const chosen = mentionResults[mentionSelectedIdx];
          if (chosen) insertMentionMatch(chosen);
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          setMentionQuery(null);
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
        if (
          composingRef.current ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        ) {
          return;
        }
        event.preventDefault();
        void handleSend();
      }
    },
    [handleSend, insertMentionMatch, mentionQuery, mentionResults, mentionSelectedIdx]
  );

  /* ------------------------------------------------------------------------ */
  /* Render Helpers                                                           */
  /* ------------------------------------------------------------------------ */

  const markdownWorkspacePath = activeThread?.cwd || draftCwd;

  const renderTurnItem = (
    item: NativeThreadItem,
    turn: NativeTurn,
    itemIndex: number
  ): React.ReactNode => {
    const isLastItemInActiveTurn =
      turn.status === "inProgress" && itemIndex === turn.items.length - 1;
    const isSearchMatch = chatSearchMatchSet.has(item.id);
    const isActiveSearchMatch = activeSearchMatchId === item.id;
    const searchClass = isActiveSearchMatch
      ? "is-search-match is-search-active"
      : isSearchMatch
        ? "is-search-match"
        : undefined;

    switch (item.type) {
      case "userMessage": {
        const { text, chips } = extractUserContent(item, t("history.attachmentBadge"));
        if (!text && chips.length === 0) return null;
        return (
          <article
            key={item.id}
            data-codex-item-id={item.id}
            className={cn("cy-msg-row cy-msg-user", searchClass)}
            aria-label={t("chat.you")}
          >
            <div className="cy-msg-user-col">
              <CodexMessageActions
                text={text}
                variant="user"
                onQuote={handleQuoteMessage}
                canForkFromTurn={turn.status !== "inProgress"}
                onForkFromTurn={() => void handleForkFromTurn(turn.id)}
                canRevertTurn={canRevertActiveThread}
                revertArmed={revertArmedTurnId === turn.id}
                onRevertTurn={() => void handleRevertTurnClick(turn.id)}
                actionDisabled={Boolean(actionBusy)}
              />
              {chips.length > 0 ? (
                <div className="cy-codex-user-chips">
                  {chips.map((chip, idx) => (
                    <span
                      key={`${chip.kind}-${idx}`}
                      className={cn(
                        "cy-codex-user-chip",
                        chip.kind === "skill" && "is-skill"
                      )}
                    >
                      {chip.kind === "skill" ? (
                        <IconBook size={11} />
                      ) : chip.kind === "image" ? (
                        <IconImage size={11} />
                      ) : (
                        <IconFile size={11} />
                      )}
                      <span>{chip.label}</span>
                    </span>
                  ))}
                </div>
              ) : null}
              {text ? <div className="cy-msg-user-bubble">{text}</div> : null}
            </div>
          </article>
        );
      }

      case "agentMessage": {
        // CRITICAL STYLE RULE: ONLY left CodeYMarkSmall icon + MarkdownContent (NO header row!)
        const text = typeof item.text === "string" ? item.text : "";
        if (!text && !isLastItemInActiveTurn) return null;
        const citationEntries = item.memoryCitation?.entries || [];
        return (
          <article
            key={item.id}
            data-codex-item-id={item.id}
            className={cn("cy-msg-row cy-msg-assistant", searchClass)}
            aria-label={t("codex.title")}
          >
            <div
              className={cn("cy-msg-avatar", isLastItemInActiveTurn && "is-streaming")}
              aria-hidden="true"
            >
              <CodeYMarkSmall size={17} />
            </div>
            <div className="cy-msg-assistant-col">
              {text ? (
                <MarkdownContent
                  content={text}
                  className="cy-msg-markdown"
                  workspacePath={markdownWorkspacePath}
                />
              ) : null}
              {citationEntries.length > 0 ? (
                <div
                  className="cy-cx-citations"
                  role="group"
                  aria-label={t("codex.memoryCitationLabel")}
                >
                  <span className="cy-cx-citations-label">
                    <IconDatabase size={11} />
                    <span>{t("codex.memoryCitationLabel")}</span>
                  </span>
                  {citationEntries.map((entry, idx) => {
                    const lineRange =
                      entry.lineStart && entry.lineEnd
                        ? entry.lineStart === entry.lineEnd
                          ? `L${entry.lineStart}`
                          : `L${entry.lineStart}-${entry.lineEnd}`
                        : "";
                    const resolvedPath = resolveCitationFilePath(
                      entry.path,
                      markdownWorkspacePath
                    );
                    const chipTitle = [
                      entry.path + (lineRange ? `:${lineRange}` : ""),
                      entry.note,
                    ]
                      .filter(Boolean)
                      .join(" — ");
                    return (
                      <button
                        key={`${entry.path}-${entry.lineStart}-${idx}`}
                        type="button"
                        className="cy-cx-citation-chip"
                        title={chipTitle}
                        onClick={(ev) => {
                          if (!resolvedPath) return;
                          void desktopBridge
                            .openPathSafe(resolvedPath, ev.shiftKey)
                            .catch(() => {});
                        }}
                      >
                        <IconFile size={10} />
                        <span className="cy-cx-citation-name">
                          {basename(entry.path) || entry.path}
                        </span>
                        {lineRange ? (
                          <span className="cy-cx-citation-lines cy-mono cy-tabular">
                            {lineRange}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {isLastItemInActiveTurn && !text ? (
                <div className="cy-msg-streaming" role="status" aria-live="polite">
                  <span className="cy-waiting-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>{t("activity.streamingLabel")}</span>
                </div>
              ) : null}
            </div>
            {(text || turn.status !== "inProgress") ? (
              <CodexMessageActions
                text={text}
                variant="assistant"
                onQuote={handleQuoteMessage}
                canForkFromTurn={turn.status !== "inProgress"}
                onForkFromTurn={() => void handleForkFromTurn(turn.id)}
                canRevertTurn={canRevertActiveThread}
                revertArmed={revertArmedTurnId === turn.id}
                onRevertTurn={() => void handleRevertTurnClick(turn.id)}
                actionDisabled={Boolean(actionBusy)}
              />
            ) : null}
          </article>
        );
      }

      case "reasoning": {
        const hasLaterAgentMsg = turn.items
          .slice(itemIndex + 1)
          .some((later) => later.type === "agentMessage");
        return (
          <ReasoningCard
            key={item.id}
            item={item}
            defaultOpen={turn.status === "inProgress" && !hasLaterAgentMsg}
            workspacePath={markdownWorkspacePath}
            searchClass={searchClass}
          />
        );
      }

      case "commandExecution":
        return <CommandExecutionCard key={item.id} item={item} searchClass={searchClass} />;

      case "fileChange":
        return <FileChangeCard key={item.id} item={item} searchClass={searchClass} />;

      case "mcpToolCall":
      case "dynamicToolCall":
        return <ToolCallCard key={item.id} item={item} searchClass={searchClass} />;

      case "webSearch": {
        const query = typeof item.query === "string" ? item.query : "";
        return (
          <div
            key={item.id}
            data-codex-item-id={item.id}
            className={cn("cy-cx-indent", searchClass)}
          >
            <div className="cy-cx-search-pill">
              <IconGlobe size={13} className="cy-cx-card-icon" />
              <span>{t("codex.webSearchTitle")}</span>
              {query ? (
                <span className="cy-cx-search-query" title={query}>
                  {query}
                </span>
              ) : null}
            </div>
          </div>
        );
      }

      case "plan": {
        const planText = typeof item.text === "string" ? item.text : "";
        if (!planText) return null;
        return (
          <div
            key={item.id}
            data-codex-item-id={item.id}
            className={cn("cy-cx-indent", searchClass)}
          >
            <div className="cy-cx-card cy-cx-plan">
              <div className="cy-cx-plan-header">
                <IconLayers size={13} className="cy-cx-card-icon" />
                <span>{t("codex.planTitle")}</span>
              </div>
              <div className="cy-cx-plan-body">
                <MarkdownContent
                  content={planText}
                  className="cy-md-compact"
                  workspacePath={markdownWorkspacePath}
                />
              </div>
            </div>
          </div>
        );
      }

      case "contextCompaction":
        return (
          <div key={item.id} className="cy-cx-compaction" role="separator">
            <span className="cy-cx-compaction-pill">
              <IconLayers size={11} />
              <span>{t("codex.compactedNote")}</span>
            </span>
          </div>
        );

      case "enteredReviewMode":
      case "exitedReviewMode": {
        const reviewText = typeof item.review === "string" ? item.review.trim() : "";
        return (
          <div
            key={item.id}
            data-codex-item-id={item.id}
            className={cn("cy-cx-compaction", searchClass)}
            role="separator"
          >
            <span className="cy-cx-compaction-pill">
              <IconFileCode size={11} />
              <span>{reviewText || t("codex.startReview")}</span>
            </span>
          </div>
        );
      }

      default:
        return null;
    }
  };

  // Compute time dividers across turns (first turn or >= 10 minutes gap)
  const renderedTurns = useMemo(() => {
    let lastDividerTs: number | null = null;
    return turns.map((turn) => {
      const ts = extractTurnTimestamp(turn);
      const showDivider = shouldShowTimeDivider(lastDividerTs, ts);
      if (showDivider && ts) {
        lastDividerTs = ts;
      }
      return { turn, ts, showDivider };
    });
  }, [turns]);

  const showPendingThinkingRow = useMemo(() => {
    if (!activeInProgressTurn) return false;
    const hasNonUserItem = activeInProgressTurn.items.some(
      (it) => it.type !== "userMessage"
    );
    return !hasNonUserItem && activeThreadRequests.length === 0;
  }, [activeInProgressTurn, activeThreadRequests.length]);

  const { guardianByTurnId, orphanGuardianReviews } = useMemo(() => {
    const turnIdSet = new Set(turns.map((tr) => tr.id));
    const byTurn = new Map<string, NativeGuardianReview[]>();
    const orphans: NativeGuardianReview[] = [];
    for (const review of activeGuardianReviews) {
      if (review.turnId && turnIdSet.has(review.turnId)) {
        const list = byTurn.get(review.turnId) || [];
        list.push(review);
        byTurn.set(review.turnId, list);
      } else {
        orphans.push(review);
      }
    }
    return { guardianByTurnId: byTurn, orphanGuardianReviews: orphans };
  }, [activeGuardianReviews, turns]);

  const planStats = useMemo(() => {
    if (!activePlan) return null;
    const total = activePlan.plan.length;
    const done = activePlan.plan.filter((s) => s.status === "completed").length;
    const currentStep =
      activePlan.plan.find((s) => s.status === "inProgress") ||
      activePlan.plan.find((s) => s.status === "pending") ||
      null;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    return { total, done, currentStep, pct };
  }, [activePlan]);

  const activeServiceTier =
    permissions.serviceTier === "fast" || permissions.serviceTier === "flex"
      ? permissions.serviceTier
      : "";
  const disabledPluginSet = useMemo(
    () => new Set(permissions.disabledPluginIds || []),
    [permissions.disabledPluginIds]
  );
  const activeDisabledPluginCount = useMemo(
    () => installedPlugins.filter((p) => disabledPluginSet.has(p.id)).length,
    [disabledPluginSet, installedPlugins]
  );
  const isGuardianActive = permissions.approvalsReviewer === "guardian_subagent";
  const isFastTierActive = activeServiceTier === "fast";
  const hasPermBadges =
    isGuardianActive || isFastTierActive || activeDisabledPluginCount > 0;

  const activeThreadTitle =
    activeThread?.name?.trim() ||
    activeThread?.preview?.trim() ||
    (activeThread ? activeThread.id.slice(0, 12) : "");
  const activeThreadMeta = activeThread
    ? sidebarGroups.metaByThreadId[activeThread.id] || null
    : null;

  const isSearching = searchInput.trim().length > 0;
  const isProjectlessFilter = cwdFilter === PROJECTLESS_FILTER_VALUE;
  const isSpecificProjectFilter = Boolean(cwdFilter && !isProjectlessFilter);

  const visiblePinnedThreads = useMemo(() => {
    if (!isProjectlessFilter) return sidebarGroups.pinned;
    return sidebarGroups.pinned.filter(
      (th) => sidebarGroups.metaByThreadId[th.id]?.isProjectless
    );
  }, [isProjectlessFilter, sidebarGroups.metaByThreadId, sidebarGroups.pinned]);

  const visibleProjectGroups = useMemo(() => {
    if (isProjectlessFilter) return [];
    const hasSearch = searchInput.trim().length > 0;
    if (!isSpecificProjectFilter) {
      return sidebarGroups.projects.filter((g) => g.threads.length > 0 || hasSearch);
    }
    const filterKey = normalizePath(cwdFilter);
    return sidebarGroups.projects.filter(
      (g) =>
        g.threads.length > 0 ||
        g.key === filterKey ||
        isPathWithin(g.key, filterKey) ||
        isPathWithin(filterKey, g.key)
    );
  }, [cwdFilter, isProjectlessFilter, isSpecificProjectFilter, searchInput, sidebarGroups.projects]);

  const archivedThreads = useMemo(() => {
    if (!showArchived) return [];
    const q = searchInput.trim().toLowerCase();
    return threads.filter((th) => {
      if (isProjectlessFilter && !sidebarGroups.metaByThreadId[th.id]?.isProjectless) {
        return false;
      }
      if (!q) return true;
      const hay = `${th.name || ""} ${th.preview || ""} ${th.cwd || ""} ${th.gitInfo?.branch || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [
    isProjectlessFilter,
    searchInput,
    showArchived,
    sidebarGroups.metaByThreadId,
    threads,
  ]);

  const pinnedOpen = isSearching || collapsed["section:pinned"] !== true;
  const recentOpen = isSearching || collapsed["section:recent"] !== true;
  const projectlessOpen =
    isSearching || isProjectlessFilter || collapsed["section:projectless"] !== true;
  const projectsOpen =
    isSearching || isSpecificProjectFilter || collapsed["section:projects"] !== true;

  const showPinnedSection = visiblePinnedThreads.length > 0;
  const showRecentSection = !cwdFilter && sidebarGroups.recent.length > 0;
  const showProjectlessSection =
    (!cwdFilter || isProjectlessFilter) &&
    (sidebarGroups.projectless.length > 0 || isProjectlessFilter);
  const showProjectsSection = !isProjectlessFilter && visibleProjectGroups.length > 0;
  const hasAnyActiveSidebarContent =
    showPinnedSection ||
    showRecentSection ||
    showProjectlessSection ||
    showProjectsSection;

  const recentPool = isSearching
    ? sidebarGroups.recent
    : sidebarGroups.recent.slice(0, RECENT_EXPANDED_LIMIT);
  const recentExpanded = isSearching || Boolean(expandedLists["section:recent"]);
  const visibleRecentThreads = recentExpanded
    ? recentPool
    : recentPool.slice(0, RECENT_DEFAULT_LIMIT);
  const recentHiddenCount = Math.max(0, recentPool.length - visibleRecentThreads.length);

  const projectlessExpanded = isSearching || Boolean(expandedLists["section:projectless"]);
  const visibleProjectlessThreads = projectlessExpanded
    ? sidebarGroups.projectless
    : sidebarGroups.projectless.slice(0, PROJECTLESS_DEFAULT_LIMIT);
  const projectlessHiddenCount = Math.max(
    0,
    sidebarGroups.projectless.length - visibleProjectlessThreads.length
  );

  const renderSidebarThreadRow = (
    thread: NativeThread,
    opts: {
      keyPrefix: string;
      contextMode: "full" | "projectless" | "project";
      nested?: boolean;
      allowPin?: boolean;
    }
  ) => {
    const { keyPrefix, contextMode, nested = false, allowPin = true } = opts;
    const isSelected = thread.id === activeThreadId;
    const isActive = thread.status?.type === "active";
    const waitingFlag =
      thread.status?.type === "active" && thread.status.activeFlags.length > 0;
    const title =
      thread.name?.trim() || thread.preview?.trim() || thread.id.slice(0, 12);
    const relTime = formatRelativeTime(
      thread.recencyAt || thread.updatedAt || thread.createdAt,
      locale
    );
    const meta = sidebarGroups.metaByThreadId[thread.id];
    const isPinned = Boolean(meta?.isPinned);
    const isProjectless = Boolean(meta?.isProjectless);
    const projectLabel = meta?.projectLabel || basename(thread.cwd);
    const branch = thread.gitInfo?.branch || "";
    const showContextChip = contextMode === "full";
    const showMetaRow = showContextChip || Boolean(branch);

    return (
      <div
        key={`${keyPrefix}:${thread.id}`}
        role="listitem"
        className={cn(
          "cy-codex-thread-item",
          nested && "is-nested",
          isSelected && "is-active"
        )}
      >
        <button
          type="button"
          className="cy-cx-sb-thread-btn"
          onClick={() => void selectThread(thread)}
          title={title}
          aria-current={isSelected ? "page" : undefined}
        >
          <div className="cy-codex-thread-top">
            {isActive ? (
              <span
                className="cy-status-dot"
                data-tone={waitingFlag ? "warn" : "active"}
                aria-hidden="true"
              />
            ) : null}
            <span className="cy-codex-thread-title">{title}</span>
            {relTime ? (
              <span className="cy-codex-thread-time cy-tabular">{relTime}</span>
            ) : null}
          </div>
          {showMetaRow ? (
            <div className="cy-codex-thread-meta">
              {showContextChip ? (
                isProjectless ? (
                  <span
                    className="cy-cx-projectless-chip"
                    title={t("codex.sectionProjectless")}
                  >
                    <IconChat size={10} />
                    <span>{t("codex.projectlessBadge")}</span>
                  </span>
                ) : (
                  <span className="cy-codex-thread-cwd" title={thread.cwd}>
                    <IconFolder size={11} />
                    <span>{projectLabel}</span>
                  </span>
                )
              ) : null}
              {branch ? (
                <span className="cy-codex-branch-chip" title={branch}>
                  <IconGitBranch size={10} />
                  <span>{branch}</span>
                </span>
              ) : null}
            </div>
          ) : null}
        </button>

        {allowPin ? (
          <button
            type="button"
            className={cn("cy-cx-sb-thread-pin", isPinned && "is-pinned")}
            onClick={(e) => {
              e.stopPropagation();
              void handleTogglePinThread(thread);
            }}
            title={isPinned ? t("codex.unpinThread") : t("codex.pinThread")}
            aria-label={isPinned ? t("codex.unpinThread") : t("codex.pinThread")}
            aria-pressed={isPinned}
          >
            <IconPin size={12} />
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <div className="cy-codex-page">
      {/* Left Resizable Thread Sidebar */}
      <aside
        className="cy-codex-sidebar cy-codex-rail"
        style={{ width: railWidth, minWidth: railWidth }}
        aria-label={t("codex.title")}
      >
        <div className="cy-codex-sb-header">
          <div className="cy-codex-sb-title-wrap">
            <span className="cy-codex-sb-badge-icon" aria-hidden="true">
              <IconTerminal size={13} />
            </span>
            <h2 className="cy-codex-sb-title">{t("codex.title")}</h2>
          </div>
          <button
            type="button"
            className="cy-codex-sb-new-btn"
            onClick={handleStartNewThreadDraft}
            title={t("codex.newThread")}
            aria-label={t("codex.newThread")}
          >
            <IconPlus size={15} />
          </button>
        </div>

        <div className="cy-codex-sb-controls">
          <div className="cy-sb-filter-box">
            <IconSearch size={13} className="cy-sb-filter-icon" />
            <input
              type="text"
              className="cy-sb-filter-input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t("codex.searchThreads")}
              aria-label={t("codex.searchThreads")}
            />
            {searchInput ? (
              <button
                type="button"
                className="cy-sb-filter-clear"
                onClick={() => setSearchInput("")}
                aria-label={t("app.close")}
              >
                <IconX size={11} />
              </button>
            ) : null}
          </div>

          <div className="cy-codex-sb-filter-row">
            <select
              className="cy-codex-cwd-select"
              value={cwdFilter}
              onChange={(e) => setCwdFilter(e.target.value)}
              aria-label={t("codex.allProjects")}
            >
              <option value="">{t("codex.allProjects")}</option>
              <option value={PROJECTLESS_FILTER_VALUE}>
                {t("codex.sectionProjectless")}
              </option>
              {cwdFilterProjectOptions.map((p) => (
                <option key={p.id} value={p.cwd}>
                  {p.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              className={cn("cy-codex-archive-pill", showArchived && "is-active")}
              aria-pressed={showArchived}
              onClick={() => setShowArchived((prev) => !prev)}
              title={t("codex.showArchived")}
            >
              <IconArchive size={12} />
              <span>{t("codex.showArchived")}</span>
            </button>
          </div>
        </div>

        <div className="cy-codex-sb-list">
          {!isNativeReady ? (
            <div className="cy-codex-sb-empty">
              <IconTerminal size={20} />
              <span>
                {nativeStatus.state === "starting"
                  ? t("codex.connectingNative")
                  : t("nav.nativeOffline")}
              </span>
            </div>
          ) : loadingThreads && threads.length === 0 ? (
            <div className="cy-codex-sb-skeleton-list" aria-busy="true">
              <div className="cy-skeleton cy-codex-sb-skeleton" />
              <div className="cy-skeleton cy-codex-sb-skeleton" />
              <div className="cy-skeleton cy-codex-sb-skeleton" />
              <div className="cy-skeleton cy-codex-sb-skeleton" />
            </div>
          ) : showArchived ? (
            archivedThreads.length === 0 ? (
              <div className="cy-codex-sb-empty">
                <IconTerminal size={20} />
                <span>
                  {isSearching ? t("sidebar.emptyMatches") : t("codex.emptyThreads")}
                </span>
              </div>
            ) : (
              <>
                <div className="cy-cx-sb-list" role="list">
                  {archivedThreads.map((th) =>
                    renderSidebarThreadRow(th, {
                      keyPrefix: "archived",
                      contextMode: "full",
                      nested: false,
                      allowPin: false,
                    })
                  )}
                </div>
                {nextCursor ? (
                  <button
                    type="button"
                    className="cy-btn cy-codex-load-more"
                    disabled={loadingMoreThreads}
                    onClick={() => void fetchThreads(nextCursor)}
                  >
                    {loadingMoreThreads ? (
                      <IconRefresh size={12} className="cy-spin" />
                    ) : null}
                    <span>{t("history.loadMore")}</span>
                  </button>
                ) : null}
              </>
            )
          ) : !hasAnyActiveSidebarContent ? (
            <div className="cy-codex-sb-empty">
              <IconTerminal size={20} />
              <span>
                {isSearching ? t("sidebar.emptyMatches") : t("codex.emptyThreads")}
              </span>
            </div>
          ) : (
            <>
              {/* Section 1: Pinned */}
              {showPinnedSection ? (
                <section className="cy-cx-sb-section">
                  <div className="cy-cx-sb-section-head">
                    <button
                      type="button"
                      className="cy-cx-sb-section-toggle"
                      onClick={() => toggleCollapsed("section:pinned", pinnedOpen)}
                      aria-expanded={pinnedOpen}
                    >
                      <IconChevronRight
                        size={12}
                        className={cn("cy-sb-chevron", pinnedOpen && "is-open")}
                      />
                      <IconPin
                        size={11}
                        className="cy-cx-sb-section-icon is-pinned"
                      />
                      <span className="cy-cx-sb-section-title">
                        {t("codex.sectionPinned")}
                      </span>
                      <span className="cy-cx-sb-section-count cy-tabular">
                        {visiblePinnedThreads.length}
                      </span>
                    </button>
                  </div>

                  <div className="cy-accordion-body" data-open={pinnedOpen}>
                    <div className="cy-accordion-inner">
                      <div className="cy-cx-sb-list" role="list">
                        {visiblePinnedThreads.map((th) =>
                          renderSidebarThreadRow(th, {
                            keyPrefix: "pinned",
                            contextMode: "full",
                          })
                        )}
                      </div>
                    </div>
                  </div>
                </section>
              ) : null}

              {/* Section 2: Recent */}
              {showRecentSection ? (
                <section className="cy-cx-sb-section">
                  <div className="cy-cx-sb-section-head">
                    <button
                      type="button"
                      className="cy-cx-sb-section-toggle"
                      onClick={() => toggleCollapsed("section:recent", recentOpen)}
                      aria-expanded={recentOpen}
                    >
                      <IconChevronRight
                        size={12}
                        className={cn("cy-sb-chevron", recentOpen && "is-open")}
                      />
                      <IconClock size={11} className="cy-cx-sb-section-icon" />
                      <span className="cy-cx-sb-section-title">
                        {t("codex.sectionRecent")}
                      </span>
                      <span className="cy-cx-sb-section-count cy-tabular">
                        {sidebarGroups.recent.length}
                      </span>
                    </button>
                  </div>

                  <div className="cy-accordion-body" data-open={recentOpen}>
                    <div className="cy-accordion-inner">
                      <div className="cy-cx-sb-list" role="list">
                        {visibleRecentThreads.map((th) =>
                          renderSidebarThreadRow(th, {
                            keyPrefix: "recent",
                            contextMode: "full",
                          })
                        )}
                        {!isSearching && recentPool.length > RECENT_DEFAULT_LIMIT ? (
                          <button
                            type="button"
                            className="cy-cx-sb-show-more"
                            onClick={() => toggleListLimit("section:recent")}
                          >
                            {recentExpanded
                              ? t("sidebar.showLess")
                              : t("sidebar.showMore", { count: recentHiddenCount })}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </section>
              ) : null}

              {/* Section 3: Projectless */}
              {showProjectlessSection ? (
                <section className="cy-cx-sb-section">
                  <div className="cy-cx-sb-section-head">
                    <button
                      type="button"
                      className="cy-cx-sb-section-toggle"
                      onClick={() =>
                        toggleCollapsed("section:projectless", projectlessOpen)
                      }
                      aria-expanded={projectlessOpen}
                    >
                      <IconChevronRight
                        size={12}
                        className={cn("cy-sb-chevron", projectlessOpen && "is-open")}
                      />
                      <IconChat size={11} className="cy-cx-sb-section-icon" />
                      <span className="cy-cx-sb-section-title">
                        {t("codex.sectionProjectless")}
                      </span>
                      <span className="cy-cx-sb-section-count cy-tabular">
                        {sidebarGroups.projectless.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="cy-cx-sb-project-add cy-cx-sb-section-add"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleStartNewProjectlessThread();
                      }}
                      title={t("codex.newProjectlessThread")}
                      aria-label={t("codex.newProjectlessThread")}
                    >
                      <IconPlus size={13} />
                    </button>
                  </div>

                  <div className="cy-accordion-body" data-open={projectlessOpen}>
                    <div className="cy-accordion-inner">
                      <div className="cy-cx-sb-list" role="list">
                        {sidebarGroups.projectless.length === 0 ? (
                          <button
                            type="button"
                            className="cy-cx-sb-project-empty"
                            onClick={handleStartNewProjectlessThread}
                          >
                            {t("codex.newProjectlessThread")}
                          </button>
                        ) : (
                          <>
                            {visibleProjectlessThreads.map((th) =>
                              renderSidebarThreadRow(th, {
                                keyPrefix: "projectless",
                                contextMode: "projectless",
                              })
                            )}
                            {!isSearching &&
                            sidebarGroups.projectless.length > PROJECTLESS_DEFAULT_LIMIT ? (
                              <button
                                type="button"
                                className="cy-cx-sb-show-more"
                                onClick={() => toggleListLimit("section:projectless")}
                              >
                                {projectlessExpanded
                                  ? t("sidebar.showLess")
                                  : t("sidebar.showMore", {
                                      count: projectlessHiddenCount,
                                    })}
                              </button>
                            ) : null}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                </section>
              ) : null}

              {/* Section 4: Projects */}
              {showProjectsSection ? (
                <section className="cy-cx-sb-section">
                  <div className="cy-cx-sb-section-head">
                    <button
                      type="button"
                      className="cy-cx-sb-section-toggle"
                      onClick={() => toggleCollapsed("section:projects", projectsOpen)}
                      aria-expanded={projectsOpen}
                    >
                      <IconChevronRight
                        size={12}
                        className={cn("cy-sb-chevron", projectsOpen && "is-open")}
                      />
                      <IconFolder size={11} className="cy-cx-sb-section-icon" />
                      <span className="cy-cx-sb-section-title">
                        {t("codex.sectionProjects")}
                      </span>
                      <span className="cy-cx-sb-section-count cy-tabular">
                        {visibleProjectGroups.length}
                      </span>
                    </button>
                  </div>

                  <div className="cy-accordion-body" data-open={projectsOpen}>
                    <div className="cy-accordion-inner">
                      <div className="cy-cx-sb-projects-list">
                        {visibleProjectGroups.map((group, groupIndex) => {
                          const hasActiveThread = Boolean(
                            activeThreadId &&
                              group.threads.some((th) => th.id === activeThreadId)
                          );
                          const defaultGroupOpen =
                            group.threads.length > 0 &&
                            (groupIndex < DEFAULT_EXPANDED_ACTIVE_PROJECTS ||
                              hasActiveThread);
                          const isGroupOpen = isSpecificProjectFilter
                            ? true
                            : isSearching
                              ? group.threads.length > 0 || collapsed[group.id] === false
                              : typeof collapsed[group.id] === "boolean"
                                ? !collapsed[group.id]
                                : defaultGroupOpen;
                          const isGroupListExpanded =
                            isSearching || Boolean(expandedLists[group.id]);
                          const visibleGroupThreads = isGroupListExpanded
                            ? group.threads
                            : group.threads.slice(0, PROJECT_THREADS_DEFAULT_LIMIT);
                          const groupHiddenCount = Math.max(
                            0,
                            group.threads.length - visibleGroupThreads.length
                          );

                          return (
                            <div key={group.id} className="cy-cx-sb-project">
                              <div className="cy-cx-sb-project-head">
                                <button
                                  type="button"
                                  className="cy-cx-sb-project-toggle"
                                  onClick={() => toggleCollapsed(group.id, isGroupOpen)}
                                  title={group.cwd}
                                  aria-expanded={isGroupOpen}
                                >
                                  <IconChevronRight
                                    size={12}
                                    className={cn(
                                      "cy-sb-chevron",
                                      isGroupOpen && "is-open"
                                    )}
                                  />
                                  {isGroupOpen ? (
                                    <IconFolderOpen
                                      size={13}
                                      className="cy-cx-sb-project-icon"
                                    />
                                  ) : (
                                    <IconFolder
                                      size={13}
                                      className="cy-cx-sb-project-icon"
                                    />
                                  )}
                                  <span className="cy-cx-sb-project-label">
                                    {group.label}
                                  </span>
                                  <span
                                    className={cn(
                                      "cy-cx-sb-project-count cy-tabular",
                                      group.threads.length === 0 && "is-zero"
                                    )}
                                  >
                                    {group.threads.length}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="cy-cx-sb-project-add"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleStartNewThreadInProject(group);
                                  }}
                                  title={t("codex.newThreadInProject", {
                                    name: group.label,
                                  })}
                                  aria-label={t("codex.newThreadInProject", {
                                    name: group.label,
                                  })}
                                >
                                  <IconPlus size={13} />
                                </button>
                              </div>

                              <div className="cy-accordion-body" data-open={isGroupOpen}>
                                <div className="cy-accordion-inner">
                                  <div className="cy-cx-sb-project-children" role="list">
                                    {group.threads.length === 0 ? (
                                      <button
                                        type="button"
                                        className="cy-cx-sb-project-empty"
                                        onClick={() =>
                                          handleStartNewThreadInProject(group)
                                        }
                                      >
                                        {t("codex.emptyProjectThreads")}
                                      </button>
                                    ) : (
                                      <>
                                        {visibleGroupThreads.map((th) =>
                                          renderSidebarThreadRow(th, {
                                            keyPrefix: `proj:${group.id}`,
                                            contextMode: "project",
                                            nested: true,
                                          })
                                        )}
                                        {!isSearching &&
                                        group.threads.length >
                                          PROJECT_THREADS_DEFAULT_LIMIT ? (
                                          <button
                                            type="button"
                                            className="cy-cx-sb-show-more is-nested"
                                            onClick={() => toggleListLimit(group.id)}
                                          >
                                            {isGroupListExpanded
                                              ? t("sidebar.showLess")
                                              : t("sidebar.showMore", {
                                                  count: groupHiddenCount,
                                                })}
                                          </button>
                                        ) : null}
                                      </>
                                    )}
                                  </div>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </section>
              ) : null}

              {nextCursor ? (
                <button
                  type="button"
                  className="cy-btn cy-codex-load-more"
                  disabled={loadingMoreThreads}
                  onClick={() => void fetchThreads(nextCursor)}
                >
                  {loadingMoreThreads ? (
                    <IconRefresh size={12} className="cy-spin" />
                  ) : null}
                  <span>{t("history.loadMore")}</span>
                </button>
              ) : null}
            </>
          )}
        </div>
      </aside>

      <div
        className={cn("cy-resize-handle", resizingRail && "is-dragging")}
        role="separator"
        aria-orientation="vertical"
        aria-valuenow={railWidth}
        aria-valuemin={MIN_CODEX_RAIL_W}
        aria-valuemax={MAX_CODEX_RAIL_W}
        aria-label={t("codex.title")}
        onPointerDown={handleRailResizeStart}
        onDoubleClick={handleRailResizeReset}
      />

      {/* Main Codex Chat Area */}
      <main className="cy-codex-main">
        {!isNativeReady ? (
          <div className="cy-codex-offline-wrap">
            <div className="cy-codex-offline-card">
              <div
                className={cn(
                  "cy-codex-offline-icon",
                  nativeStatus.state === "error" && "is-error"
                )}
              >
                {nativeStatus.state === "starting" ? (
                  <IconRefresh size={22} className="cy-spin" />
                ) : nativeStatus.state === "error" ? (
                  <IconAlert size={22} />
                ) : (
                  <IconTerminal size={22} />
                )}
              </div>
              <h2 className="cy-codex-offline-title">
                {nativeStatus.state === "starting"
                  ? t("codex.connectingNative")
                  : t("nav.nativeOffline")}
              </h2>
              <p className="cy-codex-offline-desc">{t("codex.nativeOfflineHint")}</p>
              {nativeStatus.error ? (
                <pre className="cy-codex-offline-error cy-mono">{nativeStatus.error}</pre>
              ) : null}
              <button
                type="button"
                className="cy-btn cy-btn-primary"
                disabled={nativeStatus.state === "starting"}
                onClick={onReconnectNative}
              >
                <IconRefresh
                  size={14}
                  className={nativeStatus.state === "starting" ? "cy-spin" : undefined}
                />
                <span>{t("codex.retryConnect")}</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Active Thread Header Bar */}
            {activeThread ? (
              <header className="cy-codex-header">
                <div className="cy-codex-header-left">
                  {renaming ? (
                    <form
                      className="cy-codex-rename-form"
                      onSubmit={(e) => void handleSaveRename(e)}
                    >
                      <input
                        ref={renameInputRef}
                        type="text"
                        className="cy-input cy-codex-rename-input"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        placeholder={t("codex.renamePlaceholder")}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            setRenaming(false);
                          }
                        }}
                      />
                      <button
                        type="submit"
                        className="cy-icon-btn"
                        disabled={actionBusy === "rename"}
                        title={t("app.save")}
                        aria-label={t("app.save")}
                      >
                        <IconCheck size={14} />
                      </button>
                      <button
                        type="button"
                        className="cy-icon-btn"
                        onClick={() => setRenaming(false)}
                        title={t("app.cancel")}
                        aria-label={t("app.cancel")}
                      >
                        <IconX size={14} />
                      </button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      className="cy-codex-header-title-btn"
                      onClick={handleOpenRename}
                      title={t("codex.renameThread")}
                    >
                      <span className="cy-codex-header-title-text">
                        {activeThreadTitle}
                      </span>
                      <IconEdit size={12} className="cy-codex-header-edit-hint" />
                    </button>
                  )}

                  <div className="cy-codex-header-pills">
                    {activeThread.cwd ? (
                      <button
                        type="button"
                        className={cn(
                          "cy-codex-meta-pill",
                          activeThreadMeta?.isProjectless && "is-projectless"
                        )}
                        title={activeThread.cwd}
                        onClick={() =>
                          void desktopBridge.openPathSafe(activeThread.cwd, true).catch(() => {})
                        }
                      >
                        {activeThreadMeta?.isProjectless ? (
                          <>
                            <IconChat size={11} />
                            <span>{t("codex.projectlessBadge")}</span>
                          </>
                        ) : (
                          <>
                            <IconFolder size={11} />
                            <span>
                              {activeThreadMeta?.projectLabel || basename(activeThread.cwd)}
                            </span>
                          </>
                        )}
                      </button>
                    ) : null}

                    {activeThread.gitInfo?.branch ? (
                      <span
                        className="cy-codex-meta-pill cy-mono"
                        title={`${t("codex.gitBranch")}: ${activeThread.gitInfo.branch}`}
                      >
                        <IconGitBranch size={11} />
                        <span>{activeThread.gitInfo.branch}</span>
                      </span>
                    ) : null}

                    {activeTokenUsage ? (
                      <span
                        className="cy-codex-meta-pill cy-codex-token-pill cy-tabular"
                        title={
                          activeTokenUsage.modelContextWindow
                            ? `${t("codex.tokenUsage")}: ${activeTokenUsage.total.totalTokens.toLocaleString(locale)} · ${t("codex.contextWindow")}: ${activeTokenUsage.modelContextWindow.toLocaleString(locale)}`
                            : `${t("codex.tokenUsage")}: ${activeTokenUsage.total.totalTokens.toLocaleString(locale)}`
                        }
                      >
                        <span>
                          {formatCompactNumber(activeTokenUsage.total.totalTokens, locale)}
                        </span>
                        {activeTokenUsage.modelContextWindow ? (
                          <span>
                            {"/ "}
                            {formatCompactNumber(
                              activeTokenUsage.modelContextWindow,
                              locale
                            )}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="cy-codex-header-actions" ref={headerActionsRef}>
                  <button
                    type="button"
                    className={cn("cy-icon-btn", chatSearchOpen && "is-active")}
                    onClick={() => (chatSearchOpen ? closeChatSearch() : openChatSearch())}
                    title={`${t("chat.searchInChat")} (Ctrl+F)`}
                    aria-label={t("chat.searchInChat")}
                  >
                    <IconSearch size={14} />
                  </button>
                  <button
                    type="button"
                    className="cy-icon-btn"
                    disabled={Boolean(actionBusy)}
                    onClick={() => void handleForkThread()}
                    title={t("codex.forkThread")}
                    aria-label={t("codex.forkThread")}
                  >
                    <IconGitBranch size={15} />
                  </button>

                  {/* 4-Mode Code Review Popover */}
                  <div className="cy-codex-header-popover-anchor">
                    <button
                      type="button"
                      className={cn("cy-icon-btn", headerPopover === "review" && "is-active")}
                      disabled={Boolean(actionBusy) || Boolean(activeInProgressTurn)}
                      aria-haspopup="dialog"
                      aria-expanded={headerPopover === "review"}
                      onClick={() => toggleHeaderPopover("review")}
                      title={t("codex.reviewTitle")}
                      aria-label={t("codex.reviewTitle")}
                    >
                      <IconFileCode size={15} />
                    </button>

                    {headerPopover === "review" ? (
                      <form
                        className="cy-codex-header-popover cy-cx-review-popover"
                        role="dialog"
                        aria-label={t("codex.reviewTitle")}
                        onSubmit={(e) => void handleStartReview(e)}
                      >
                        <div className="cy-codex-popover-head">
                          <div className="cy-codex-popover-title-wrap">
                            <IconFileCode size={14} className="cy-cx-card-icon" />
                            <span className="cy-codex-popover-title">
                              {t("codex.reviewTitle")}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="cy-icon-btn"
                            onClick={() => setHeaderPopover(null)}
                            aria-label={t("app.close")}
                          >
                            <IconX size={13} />
                          </button>
                        </div>

                        <div className="cy-codex-popover-body cy-cx-review-form">
                          <div className="cy-cx-review-modes" role="tablist">
                            {(
                              [
                                { id: "uncommittedChanges", label: t("codex.reviewUncommitted") },
                                { id: "baseBranch", label: t("codex.reviewBaseBranch") },
                                { id: "commit", label: t("codex.reviewCommit") },
                                { id: "custom", label: t("codex.reviewCustom") },
                              ] as Array<{ id: ReviewModeKind; label: string }>
                            ).map((modeOpt) => (
                              <button
                                key={modeOpt.id}
                                type="button"
                                role="tab"
                                aria-selected={reviewMode === modeOpt.id}
                                className={cn(
                                  "cy-cx-review-mode-btn",
                                  reviewMode === modeOpt.id && "is-active"
                                )}
                                onClick={() => setReviewMode(modeOpt.id)}
                              >
                                {modeOpt.label}
                              </button>
                            ))}
                          </div>

                          {reviewMode === "baseBranch" ? (
                            <div className="cy-cx-review-field">
                              {reviewBranches.length > 0 ? (
                                <select
                                  className="cy-select"
                                  value={
                                    reviewBranches.some((b) => b.name === reviewBaseBranch)
                                      ? reviewBaseBranch
                                      : ""
                                  }
                                  onChange={(e) => {
                                    if (e.target.value) setReviewBaseBranch(e.target.value);
                                  }}
                                  aria-label={t("codex.reviewBaseBranch")}
                                >
                                  <option value="">{t("codex.reviewBranchPlaceholder")}</option>
                                  {reviewBranches.map((br) => (
                                    <option key={br.name} value={br.name}>
                                      {br.name}
                                      {br.current ? " *" : ""}
                                    </option>
                                  ))}
                                </select>
                              ) : null}
                              <input
                                type="text"
                                className="cy-input cy-mono"
                                value={reviewBaseBranch}
                                onChange={(e) => setReviewBaseBranch(e.target.value)}
                                placeholder={t("codex.reviewBranchPlaceholder")}
                                aria-label={t("codex.reviewBaseBranch")}
                              />
                            </div>
                          ) : null}

                          {reviewMode === "commit" ? (
                            <div className="cy-cx-review-field">
                              <input
                                type="text"
                                className="cy-input cy-mono"
                                value={reviewCommitSha}
                                onChange={(e) => setReviewCommitSha(e.target.value)}
                                placeholder={t("codex.reviewCommitPlaceholder")}
                                aria-label={t("codex.reviewCommit")}
                              />
                            </div>
                          ) : null}

                          {reviewMode === "custom" ? (
                            <div className="cy-cx-review-field">
                              <textarea
                                className="cy-textarea cy-cx-review-textarea"
                                rows={3}
                                value={reviewCustomInstructions}
                                onChange={(e) => setReviewCustomInstructions(e.target.value)}
                                placeholder={t("codex.reviewCustomPlaceholder")}
                                aria-label={t("codex.reviewCustom")}
                              />
                            </div>
                          ) : null}

                          <div className="cy-cx-review-footer">
                            <button
                              type="submit"
                              className="cy-btn cy-btn-primary cy-btn-sm"
                              disabled={!canRunReview}
                            >
                              {actionBusy === "review" ? (
                                <IconRefresh size={12} className="cy-spin" />
                              ) : (
                                <IconPlay size={12} />
                              )}
                              <span>{t("codex.reviewRun")}</span>
                            </button>
                          </div>
                        </div>
                      </form>
                    ) : null}
                  </div>

                  {/* Background Terminals Popover */}
                  <div className="cy-codex-header-popover-anchor">
                    <button
                      type="button"
                      className={cn(
                        "cy-icon-btn cy-codex-header-badge-btn",
                        headerPopover === "terminals" && "is-active"
                      )}
                      aria-haspopup="dialog"
                      aria-expanded={headerPopover === "terminals"}
                      onClick={() => toggleHeaderPopover("terminals")}
                      title={t("codex.bgTerminalsTitle")}
                      aria-label={t("codex.bgTerminalsTitle")}
                    >
                      <IconTerminal size={15} />
                      {bgTerminals.length > 0 ? (
                        <span className="cy-codex-header-dot-count cy-tabular">
                          {bgTerminals.length}
                        </span>
                      ) : null}
                    </button>

                    {headerPopover === "terminals" ? (
                      <div
                        className="cy-codex-header-popover cy-cx-term-popover"
                        role="dialog"
                        aria-label={t("codex.bgTerminalsTitle")}
                      >
                        <div className="cy-codex-popover-head">
                          <div className="cy-codex-popover-title-wrap">
                            <IconTerminal size={14} className="cy-cx-card-icon" />
                            <span className="cy-codex-popover-title">
                              {t("codex.bgTerminalsTitle")}
                            </span>
                            {bgTerminals.length > 0 ? (
                              <span className="cy-pill cy-tabular" data-tone="active">
                                {bgTerminals.length}
                              </span>
                            ) : null}
                          </div>
                          <div className="cy-codex-popover-head-actions">
                            <button
                              type="button"
                              className="cy-icon-btn"
                              disabled={bgTerminalsLoading}
                              onClick={() => void fetchBgTerminals(activeThread.id)}
                              title={t("skills.refresh")}
                              aria-label={t("skills.refresh")}
                            >
                              <IconRefresh
                                size={13}
                                className={bgTerminalsLoading ? "cy-spin" : undefined}
                              />
                            </button>
                            {bgTerminals.length > 0 ? (
                              <button
                                type="button"
                                className="cy-btn cy-btn-danger cy-btn-sm"
                                disabled={Boolean(bgTerminalBusyId)}
                                onClick={() => void handleCleanBgTerminals()}
                              >
                                <span>{t("codex.bgTerminalsClean")}</span>
                              </button>
                            ) : null}
                          </div>
                        </div>

                        <div className="cy-codex-popover-body">
                          {bgTerminalsLoading && bgTerminals.length === 0 ? (
                            <div className="cy-cx-popover-empty">
                              <IconRefresh size={14} className="cy-spin" />
                            </div>
                          ) : bgTerminals.length === 0 ? (
                            <div className="cy-cx-popover-empty">
                              {t("codex.bgTerminalsEmpty")}
                            </div>
                          ) : (
                            <div className="cy-cx-term-list">
                              {bgTerminals.map((term) => {
                                const isBusy = bgTerminalBusyId === term.processId;
                                return (
                                  <div key={term.processId} className="cy-cx-term-row">
                                    <div className="cy-cx-term-info">
                                      <div className="cy-cx-term-cmd cy-mono" title={term.command}>
                                        {term.command}
                                      </div>
                                      <div className="cy-cx-term-stats cy-tabular">
                                        {term.osPid !== null ? (
                                          <span>{t("monitor.pid", { pid: term.osPid })}</span>
                                        ) : null}
                                        {term.cpuPercent !== null ? (
                                          <span>{term.cpuPercent.toFixed(1)}% CPU</span>
                                        ) : null}
                                        {term.rssKb !== null ? (
                                          <span>{formatBytes(term.rssKb * 1024)}</span>
                                        ) : null}
                                        {term.cwd ? (
                                          <span title={term.cwd}>{basename(term.cwd)}</span>
                                        ) : null}
                                      </div>
                                    </div>
                                    <button
                                      type="button"
                                      className="cy-btn cy-btn-danger cy-btn-sm"
                                      disabled={Boolean(bgTerminalBusyId)}
                                      onClick={() =>
                                        void handleTerminateBgTerminal(term.processId)
                                      }
                                      title={t("codex.bgTerminalKill")}
                                      aria-label={t("codex.bgTerminalKill")}
                                    >
                                      {isBusy ? (
                                        <IconRefresh size={11} className="cy-spin" />
                                      ) : (
                                        <IconStop size={11} />
                                      )}
                                      <span>{t("codex.bgTerminalKill")}</span>
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {/* Per-Thread Memory Drawer Popover */}
                  <div className="cy-codex-header-popover-anchor">
                    <button
                      type="button"
                      className={cn("cy-icon-btn", headerPopover === "memory" && "is-active")}
                      aria-haspopup="dialog"
                      aria-expanded={headerPopover === "memory"}
                      onClick={() => toggleHeaderPopover("memory")}
                      title={t("codex.memoryTitle")}
                      aria-label={t("codex.memoryTitle")}
                    >
                      <IconDatabase size={15} />
                    </button>

                    {headerPopover === "memory" ? (
                      <div
                        className="cy-codex-header-popover cy-cx-memory-popover"
                        role="dialog"
                        aria-label={t("codex.memoryTitle")}
                      >
                        <div className="cy-codex-popover-head">
                          <div className="cy-codex-popover-title-wrap">
                            <IconDatabase size={14} className="cy-cx-card-icon" />
                            <span className="cy-codex-popover-title">
                              {t("codex.memoryTitle")}
                            </span>
                          </div>
                          <div className="cy-codex-popover-head-actions">
                            <button
                              type="button"
                              className="cy-icon-btn"
                              disabled={memoryLoading}
                              onClick={() => void fetchThreadMemory(activeThread.id)}
                              title={t("skills.refresh")}
                              aria-label={t("skills.refresh")}
                            >
                              <IconRefresh
                                size={13}
                                className={memoryLoading ? "cy-spin" : undefined}
                              />
                            </button>
                            <button
                              type="button"
                              className="cy-icon-btn"
                              onClick={() => setHeaderPopover(null)}
                              aria-label={t("app.close")}
                            >
                              <IconX size={13} />
                            </button>
                          </div>
                        </div>

                        <div className="cy-codex-popover-body">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={activeThreadMemoryEnabled}
                            disabled={memoryToggling}
                            className="cy-cx-memory-toggle-row"
                            onClick={() => void handleToggleThreadMemory()}
                          >
                            <span className="cy-cx-memory-toggle-label">
                              {activeThreadMemoryEnabled
                                ? t("codex.memoryEnabled")
                                : t("codex.memoryDisabled")}
                            </span>
                            <span
                              className={cn(
                                "cy-perm-switch",
                                activeThreadMemoryEnabled && "is-on"
                              )}
                              aria-hidden="true"
                            >
                              <span className="cy-perm-switch-thumb" />
                            </span>
                          </button>

                          <div className="cy-cx-memory-body">
                            {memoryLoading ? (
                              <div className="cy-cx-popover-empty">
                                <IconRefresh size={14} className="cy-spin" />
                              </div>
                            ) : memorySummary && memorySummary.trim() ? (
                              <MarkdownContent
                                content={memorySummary}
                                className="cy-md-compact"
                                workspacePath={markdownWorkspacePath}
                              />
                            ) : (
                              <div className="cy-cx-popover-empty">
                                {t("codex.memoryEmpty")}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <button
                    type="button"
                    className="cy-icon-btn"
                    disabled={Boolean(actionBusy) || Boolean(activeInProgressTurn)}
                    onClick={() => void handleCompactContext()}
                    title={t("codex.compactThread")}
                    aria-label={t("codex.compactThread")}
                  >
                    <IconLayers size={15} />
                  </button>
                  <button
                    type="button"
                    className="cy-icon-btn"
                    disabled={Boolean(actionBusy)}
                    onClick={() => void handleToggleArchive()}
                    title={
                      showArchived
                        ? t("codex.unarchiveThread")
                        : t("codex.archiveThread")
                    }
                    aria-label={
                      showArchived
                        ? t("codex.unarchiveThread")
                        : t("codex.archiveThread")
                    }
                  >
                    <IconArchive size={15} />
                  </button>

                  {deleteArmed ? (
                    <button
                      type="button"
                      className="cy-btn cy-btn-danger cy-codex-delete-confirm"
                      disabled={Boolean(actionBusy)}
                      onClick={() => void handleDeleteClick()}
                    >
                      <IconTrash size={13} />
                      <span>{t("codex.confirmDelete")}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="cy-icon-btn"
                      disabled={Boolean(actionBusy)}
                      onClick={() => void handleDeleteClick()}
                      title={t("codex.deleteThread")}
                      aria-label={t("codex.deleteThread")}
                    >
                      <IconTrash size={15} />
                    </button>
                  )}
                </div>
              </header>
            ) : null}

            {/* Error / Status / Guardian Warning Banners */}
            {(bannerError || bannerNotice || activeGuardianWarnings.length > 0) ? (
              <div className="cy-chat-banners">
                {bannerError ? (
                  <div className="cy-alert" role="alert">
                    <div className="cy-alert-content">
                      <IconAlert size={14} />
                      <span>{bannerError}</span>
                    </div>
                    <button
                      type="button"
                      className="cy-icon-btn"
                      onClick={() => setBannerError("")}
                      aria-label={t("app.close")}
                    >
                      <IconX size={13} />
                    </button>
                  </div>
                ) : null}
                {activeGuardianWarnings.map((warn) => (
                  <div
                    key={warn.id}
                    className="cy-alert cy-alert-warn cy-cx-guardian-warning"
                    role="status"
                  >
                    <div className="cy-alert-content">
                      <IconShield size={14} />
                      <span>{warn.message}</span>
                    </div>
                    <button
                      type="button"
                      className="cy-icon-btn"
                      onClick={() => {
                        if (!activeThreadId) return;
                        setGuardianWarningsByThread((prev) => ({
                          ...prev,
                          [activeThreadId]: (prev[activeThreadId] || []).filter(
                            (w) => w.id !== warn.id
                          ),
                        }));
                      }}
                      aria-label={t("app.close")}
                    >
                      <IconX size={13} />
                    </button>
                  </div>
                ))}
                {bannerNotice ? (
                  <div className="cy-codex-notice" role="status" aria-live="polite">
                    <div className="cy-alert-content">
                      <IconCheck size={14} />
                      <span>{bannerNotice}</span>
                    </div>
                    <button
                      type="button"
                      className="cy-icon-btn"
                      onClick={() => setBannerNotice("")}
                      aria-label={t("app.close")}
                    >
                      <IconX size={13} />
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Scrollable Message Stream */}
            <div className="cy-chat-scroll-wrap">
              {chatSearchOpen ? (
                <div
                  className="cy-chat-search-bar"
                  role="search"
                  aria-label={t("chat.searchInChat")}
                >
                  <IconSearch size={13} className="cy-chat-search-icon" />
                  <input
                    ref={chatSearchInputRef}
                    type="text"
                    className="cy-chat-search-input"
                    value={chatSearchQuery}
                    onChange={(e) => {
                      setChatSearchQuery(e.target.value);
                      setChatSearchIndex(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        closeChatSearch();
                      } else if (e.key === "Enter") {
                        e.preventDefault();
                        if (e.shiftKey) handleSearchPrev();
                        else handleSearchNext();
                      }
                    }}
                    placeholder={t("chat.searchPlaceholder")}
                    aria-label={t("chat.searchPlaceholder")}
                  />
                  {chatSearchQuery.trim() ? (
                    <span
                      className={cn(
                        "cy-chat-search-count cy-tabular",
                        chatSearchMatches.length === 0 && "is-empty"
                      )}
                      aria-live="polite"
                    >
                      {chatSearchMatches.length > 0
                        ? t("chat.searchCount", {
                            current: effectiveSearchIndex + 1,
                            total: chatSearchMatches.length,
                          })
                        : t("chat.searchNoMatches")}
                    </span>
                  ) : null}
                  <span className="cy-chat-search-sep" aria-hidden="true" />
                  <button
                    type="button"
                    className="cy-chat-search-btn"
                    disabled={chatSearchMatches.length === 0}
                    onClick={handleSearchPrev}
                    title={t("chat.searchPrev")}
                    aria-label={t("chat.searchPrev")}
                  >
                    <IconChevronUp size={13} />
                  </button>
                  <button
                    type="button"
                    className="cy-chat-search-btn"
                    disabled={chatSearchMatches.length === 0}
                    onClick={handleSearchNext}
                    title={t("chat.searchNext")}
                    aria-label={t("chat.searchNext")}
                  >
                    <IconChevronDown size={13} />
                  </button>
                  <button
                    type="button"
                    className="cy-chat-search-btn"
                    onClick={closeChatSearch}
                    title={t("app.close")}
                    aria-label={t("app.close")}
                  >
                    <IconX size={13} />
                  </button>
                </div>
              ) : null}

              <div
                ref={mainScrollRef}
                className="cy-chat-scroll"
                onScroll={handleViewportScroll}
              >
                {!activeThreadId ? (
                  <div className="cy-empty-state">
                    <div className="cy-empty-emblem" aria-hidden="true">
                      <div className="cy-empty-halo" />
                      <CodeYMarkLarge size={68} className="cy-empty-mark" />
                    </div>
                    <h1 className="cy-empty-title">{t("codex.emptyChatTitle")}</h1>
                    <p className="cy-empty-subtitle">{t("codex.emptyChatSubtitle")}</p>
                  </div>
                ) : loadingThread && turns.length === 0 ? (
                  <div className="cy-chat-stream" aria-busy="true">
                    <div className="cy-skeleton" style={{ height: 48, width: "62%", alignSelf: "flex-end" }} />
                    <div className="cy-skeleton" style={{ height: 96, width: "86%" }} />
                    <div className="cy-skeleton" style={{ height: 64, width: "74%" }} />
                  </div>
                ) : (
                  <div className="cy-chat-stream">
                    {turnsBackwardsCursor ? (
                      <div className="cy-codex-load-older-wrap">
                        <button
                          type="button"
                          className="cy-codex-load-older-btn"
                          disabled={loadingOlderTurns}
                          onClick={() => void handleLoadOlderTurns()}
                        >
                          {loadingOlderTurns ? (
                            <IconRefresh size={12} className="cy-spin" />
                          ) : null}
                          <span>{t("codex.loadOlderTurns")}</span>
                        </button>
                      </div>
                    ) : null}

                    {renderedTurns.map(({ turn, ts, showDivider }) => {
                      const turnGuardianReviews = guardianByTurnId.get(turn.id) || [];
                      return (
                        <React.Fragment key={turn.id}>
                          {showDivider && ts ? <TimeDivider timestamp={ts} /> : null}
                          {turn.items.map((item, idx) => renderTurnItem(item, turn, idx))}
                          {activeThreadId
                            ? turnGuardianReviews.map((review) => (
                                <GuardianReviewCard
                                  key={review.reviewId}
                                  review={review}
                                  threadId={activeThreadId}
                                  onOverridden={handleMarkGuardianOverridden}
                                />
                              ))
                            : null}
                          {turn.error ? (
                            <div className="cy-cx-indent">
                              <div className="cy-alert" role="alert">
                                <div className="cy-alert-content">
                                  <IconAlert size={14} />
                                  <span>
                                    {t("codex.turnError")}: {turn.error.message}
                                    {turn.error.additionalDetails
                                      ? ` (${turn.error.additionalDetails})`
                                      : ""}
                                  </span>
                                </div>
                              </div>
                            </div>
                          ) : null}
                        </React.Fragment>
                      );
                    })}

                    {activeThreadId
                      ? orphanGuardianReviews.map((review) => (
                          <GuardianReviewCard
                            key={review.reviewId}
                            review={review}
                            threadId={activeThreadId}
                            onOverridden={handleMarkGuardianOverridden}
                          />
                        ))
                      : null}

                    {showPendingThinkingRow ? (
                      <div
                        className="cy-msg-row cy-msg-assistant cy-waiting-bubble"
                        role="status"
                        aria-live="polite"
                        aria-label={t("activity.thinking")}
                      >
                        <div className="cy-msg-avatar is-streaming" aria-hidden="true">
                          <CodeYMarkSmall size={17} />
                        </div>
                        <div className="cy-msg-assistant-col">
                          <div className="cy-waiting-pill">
                            <span className="cy-waiting-dots" aria-hidden="true">
                              <span />
                              <span />
                              <span />
                            </span>
                            <span className="cy-waiting-text">{t("activity.thinking")}</span>
                          </div>
                        </div>
                      </div>
                    ) : null}

                    {activeThreadRequests.map((req) => (
                      <NativeServerRequestCard
                        key={String(req.requestId)}
                        request={req}
                        onResolved={(resolvedId) =>
                          setPendingRequests((prev) =>
                            prev.filter((r) => r.requestId !== resolvedId)
                          )
                        }
                      />
                    ))}
                  </div>
                )}
              </div>

              {showScrollBottom ? (
                <button
                  type="button"
                  className="cy-scroll-bottom-btn"
                  onClick={scrollToBottom}
                >
                  <IconArrowDown size={13} />
                  <span>{t("chat.scrollToBottom")}</span>
                </button>
              ) : null}
            </div>

            {/* Bottom Native Codex Composer Dock */}
            <div className="cy-composer-dock">
              <div className="cy-composer-dock-inner">
                {/* Live Execution Plan Progress Bar */}
                {activePlan && planStats ? (
                  <section
                    className="cy-codex-plan-bar"
                    aria-label={t("codex.planProgressTitle")}
                  >
                    <button
                      type="button"
                      className="cy-codex-plan-head"
                      aria-expanded={planExpanded}
                      onClick={() => setPlanExpanded((prev) => !prev)}
                    >
                      <span className="cy-codex-plan-title-wrap">
                        <IconLayers size={13} className="cy-cx-card-icon" />
                        <span className="cy-codex-plan-title">
                          {t("codex.planProgressTitle")}
                        </span>
                        {!planExpanded && planStats.currentStep ? (
                          <span
                            className="cy-codex-plan-current"
                            title={planStats.currentStep.step}
                          >
                            {planStats.currentStep.step}
                          </span>
                        ) : null}
                      </span>
                      <span className="cy-codex-plan-meta">
                        <span className="cy-codex-plan-count cy-tabular">
                          {t("codex.planStepsDone", {
                            done: planStats.done,
                            total: planStats.total,
                          })}
                        </span>
                        <span className="cy-codex-plan-meter" aria-hidden="true">
                          <span
                            className="cy-codex-plan-fill"
                            style={{ width: `${planStats.pct}%` }}
                          />
                        </span>
                        {planExpanded ? (
                          <IconChevronDown size={13} className="cy-codex-plan-caret" />
                        ) : (
                          <IconChevronUp size={13} className="cy-codex-plan-caret" />
                        )}
                      </span>
                    </button>

                    <div className="cy-accordion-body" data-open={planExpanded}>
                      <div className="cy-accordion-inner">
                        <div className="cy-codex-plan-body">
                          {activePlan.explanation ? (
                            <p className="cy-codex-plan-explanation">
                              {activePlan.explanation}
                            </p>
                          ) : null}
                          <ul className="cy-codex-plan-steps">
                            {activePlan.plan.map((entry, idx) => (
                              <li
                                key={`${idx}-${entry.step}`}
                                className={cn("cy-codex-plan-step", `is-${entry.status}`)}
                              >
                                <span className="cy-codex-plan-step-icon" aria-hidden="true">
                                  {entry.status === "completed" ? (
                                    <IconCheck size={11} />
                                  ) : entry.status === "inProgress" ? (
                                    <span className="cy-status-dot" data-tone="active" />
                                  ) : (
                                    <span className="cy-codex-plan-dot-pending" />
                                  )}
                                </span>
                                <span className="cy-codex-plan-step-text">{entry.step}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    </div>
                  </section>
                ) : null}

                {/* Collapsible Prompt Queue Tray */}
                {activeThreadId && queuedSubmissions.length > 0 ? (
                  <section
                    className="cy-codex-queue-tray"
                    aria-label={t("codex.queueTitle")}
                  >
                    <button
                      type="button"
                      className="cy-codex-queue-head"
                      aria-expanded={queueExpanded}
                      onClick={() => setQueueExpanded((prev) => !prev)}
                    >
                      <span className="cy-codex-plan-title-wrap">
                        <IconClock size={13} className="cy-cx-card-icon" />
                        <span className="cy-codex-plan-title">{t("codex.queueTitle")}</span>
                        <span className="cy-pill cy-tabular" data-tone="active">
                          {t("codex.queueCount", { count: queuedSubmissions.length })}
                        </span>
                      </span>
                      {queueExpanded ? (
                        <IconChevronDown size={13} className="cy-codex-plan-caret" />
                      ) : (
                        <IconChevronUp size={13} className="cy-codex-plan-caret" />
                      )}
                    </button>

                    <div className="cy-accordion-body" data-open={queueExpanded}>
                      <div className="cy-accordion-inner">
                        <div className="cy-codex-queue-list">
                          {queuedSubmissions.map((sub, idx) => {
                            const preview = extractQueuedSubmissionPreview(
                              sub.input,
                              t("codex.queueTitle")
                            );
                            const isBusy = queueBusyId === sub.id;
                            return (
                              <div key={sub.id} className="cy-codex-queue-row">
                                <span className="cy-codex-queue-idx cy-tabular">
                                  {idx + 1}
                                </span>
                                <span className="cy-codex-queue-text" title={preview}>
                                  {preview}
                                </span>
                                <div className="cy-codex-queue-actions">
                                  <button
                                    type="button"
                                    className="cy-icon-btn cy-codex-queue-btn"
                                    disabled={idx === 0 || Boolean(queueBusyId)}
                                    onClick={() => void handleQueueMove(idx, -1)}
                                    title={t("codex.queueMoveUp")}
                                    aria-label={t("codex.queueMoveUp")}
                                  >
                                    <IconChevronUp size={12} />
                                  </button>
                                  <button
                                    type="button"
                                    className="cy-icon-btn cy-codex-queue-btn"
                                    disabled={
                                      idx === queuedSubmissions.length - 1 ||
                                      Boolean(queueBusyId)
                                    }
                                    onClick={() => void handleQueueMove(idx, 1)}
                                    title={t("codex.queueMoveDown")}
                                    aria-label={t("codex.queueMoveDown")}
                                  >
                                    <IconChevronDown size={12} />
                                  </button>
                                  {!activeInProgressTurn ? (
                                    <button
                                      type="button"
                                      className="cy-btn cy-btn-sm cy-codex-queue-run-btn"
                                      disabled={Boolean(queueBusyId)}
                                      onClick={() => void handleQueueRunNow(sub.id)}
                                      title={t("codex.queueRunNow")}
                                      aria-label={t("codex.queueRunNow")}
                                    >
                                      {isBusy ? (
                                        <IconRefresh size={11} className="cy-spin" />
                                      ) : (
                                        <IconPlay size={11} />
                                      )}
                                      <span>{t("codex.queueRunNow")}</span>
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="cy-icon-btn cy-codex-queue-btn is-danger"
                                    disabled={Boolean(queueBusyId)}
                                    onClick={() => void handleQueueDelete(sub.id)}
                                    title={t("codex.queueDelete")}
                                    aria-label={t("codex.queueDelete")}
                                  >
                                    <IconTrash size={12} />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </section>
                ) : null}

                <div
                  ref={composerShellRef}
                  className={cn(
                    "cy-composer-shell",
                    composerFocused && "is-focused",
                    dragging && "is-dragging"
                  )}
                  onDragEnter={(e) => {
                    if (!e.dataTransfer?.types?.includes("Files")) return;
                    e.preventDefault();
                    e.stopPropagation();
                    dragDepthRef.current += 1;
                    setDragging(true);
                  }}
                  onDragOver={(e) => {
                    if (!e.dataTransfer?.types?.includes("Files")) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = "copy";
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                    if (dragDepthRef.current === 0) setDragging(false);
                  }}
                  onDrop={handleDrop}
                >
                  {dragging ? (
                    <div className="cy-composer-dropzone" aria-hidden="true">
                      <IconPaperclip size={18} />
                      <span>{t("chat.dropFilesHere")}</span>
                    </div>
                  ) : null}

                  {/* @ File Mention Floating Popover */}
                  {mentionQuery ? (
                    <div
                      className="cy-codex-mention-popover"
                      role="listbox"
                      aria-label={t("chat.mentionTitle")}
                    >
                      <div className="cy-codex-mention-head">
                        <span>{t("chat.mentionTitle")}</span>
                        {mentionLoading ? (
                          <span>{t("chat.mentionSearching")}</span>
                        ) : null}
                      </div>
                      <div className="cy-codex-mention-list">
                        {!mentionLoading && mentionResults.length === 0 ? (
                          <div className="cy-popover-empty">{t("chat.mentionEmpty")}</div>
                        ) : (
                          mentionResults.map((match, idx) => (
                            <button
                              key={`${match.root}:${match.path}`}
                              type="button"
                              role="option"
                              aria-selected={idx === mentionSelectedIdx}
                              className={cn(
                                "cy-codex-mention-item",
                                idx === mentionSelectedIdx && "is-selected"
                              )}
                              onMouseDown={(e) => {
                                e.preventDefault();
                                insertMentionMatch(match);
                              }}
                            >
                              {match.match_type === "directory" ? (
                                <IconFolder size={13} />
                              ) : (
                                <IconFile size={13} />
                              )}
                              <span className="cy-codex-mention-name">
                                {match.file_name || basename(match.path)}
                              </span>
                              <span className="cy-codex-mention-path" title={match.path}>
                                {match.path}
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                    </div>
                  ) : null}

                  {/* Top Composer Banner: Draft Project Folder Picker OR Running Steer/Queue Bar */}
                  {!activeThreadId ? (
                    <div className="cy-codex-draft-bar">
                      <span className="cy-codex-draft-label">
                        <IconFolder size={13} />
                        <span>{t("codex.selectProject")}</span>
                      </span>
                      <select
                        className="cy-codex-draft-select"
                        value={draftCwd}
                        onChange={(e) => setDraftCwd(e.target.value)}
                        aria-label={t("codex.selectProject")}
                      >
                        {workspaceSelectOptions.map((opt) => (
                          <option key={opt.cwd} value={opt.cwd}>
                            {opt.label} — {opt.cwd}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="cy-icon-btn"
                        onClick={() => void handlePickDraftFolder()}
                        title={t("codex.selectProject")}
                        aria-label={t("codex.selectProject")}
                      >
                        <IconFolderOpen size={14} />
                      </button>
                    </div>
                  ) : activeInProgressTurn ? (
                    <div className="cy-codex-steer-bar" role="status" aria-live="polite">
                      <div className="cy-codex-steer-copy">
                        <span className="cy-waiting-dots" aria-hidden="true">
                          <span />
                          <span />
                          <span />
                        </span>
                        <span>
                          {runningSubmitMode === "queue"
                            ? t("codex.queueAdd")
                            : t("codex.steerHint")}
                        </span>
                      </div>
                      <div
                        className="cy-codex-mode-pills"
                        role="radiogroup"
                        aria-label={t("codex.steerMode")}
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={runningSubmitMode === "steer"}
                          className={cn(
                            "cy-codex-mode-pill",
                            runningSubmitMode === "steer" && "is-active"
                          )}
                          onClick={() => setRunningSubmitMode("steer")}
                        >
                          {t("codex.steerMode")}
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={runningSubmitMode === "queue"}
                          className={cn(
                            "cy-codex-mode-pill",
                            runningSubmitMode === "queue" && "is-active"
                          )}
                          onClick={() => setRunningSubmitMode("queue")}
                        >
                          {t("codex.queueMode")}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {/* Quick !cmd Local Shell Hint */}
                  {isShellCommandDraft ? (
                    <div className="cy-codex-shell-bar" role="status">
                      <span className="cy-cx-user-shell-badge">
                        <IconTerminal size={11} />
                        <span>{t("codex.userShellBadge")}</span>
                      </span>
                      <span className="cy-codex-shell-hint">{t("codex.shellHint")}</span>
                    </div>
                  ) : null}

                  {/* Attached Skill & File Chips */}
                  {(attachedSkill || attachments.length > 0) ? (
                    <div className="cy-composer-chips">
                      {attachedSkill ? (
                        <div className="cy-codex-skill-chip" title={attachedSkill.path}>
                          <IconBook size={12} />
                          <span>{attachedSkill.name}</span>
                          <button
                            type="button"
                            className="cy-composer-chip-remove"
                            onClick={() => setAttachedSkill(null)}
                            aria-label={t("app.delete")}
                            title={t("app.delete")}
                          >
                            <IconX size={11} />
                          </button>
                        </div>
                      ) : null}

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
                              {att.kind === "image" ? (
                                <IconImage size={14} />
                              ) : (
                                <IconFile size={14} />
                              )}
                            </span>
                          )}
                          <div className="cy-composer-chip-info">
                            <span
                              className="cy-composer-chip-name"
                              title={att.path || att.name}
                            >
                              {att.name}
                            </span>
                            {att.size ? (
                              <span className="cy-composer-chip-size cy-tabular">
                                {formatBytes(att.size)}
                              </span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            className="cy-composer-chip-remove"
                            onClick={() =>
                              setAttachments((prev) =>
                                prev.filter((item) => item.id !== att.id)
                              )
                            }
                            aria-label={t("app.delete")}
                            title={t("app.delete")}
                          >
                            <IconX size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {/* Textarea */}
                  <div className="cy-composer-input-row">
                    <textarea
                      ref={textareaRef}
                      className="cy-composer-textarea"
                      rows={1}
                      value={composerText}
                      disabled={sending}
                      placeholder={t("codex.placeholder")}
                      onFocus={() => setComposerFocused(true)}
                      onBlur={() => setComposerFocused(false)}
                      onChange={handleComposerTextChange}
                      onKeyDown={handleTextareaKeyDown}
                      onPaste={handlePaste}
                      onCompositionStart={() => {
                        composingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        composingRef.current = false;
                      }}
                    />
                  </div>

                  {/* Composer Toolbar */}
                  <div className="cy-composer-toolbar">
                    <div className="cy-composer-tools-left">
                      <button
                        type="button"
                        className="cy-icon-btn cy-composer-attach-btn"
                        disabled={sending}
                        onClick={() => void handlePickFiles()}
                        title={t("chat.attachFiles")}
                        aria-label={t("chat.attachFiles")}
                      >
                        <IconPaperclip size={15} />
                      </button>

                      {/* Model Selector Popover */}
                      <div className="cy-popover-anchor">
                        <button
                          type="button"
                          className={cn(
                            "cy-composer-trigger",
                            openMenu === "model" && "is-open"
                          )}
                          aria-haspopup="listbox"
                          aria-expanded={openMenu === "model"}
                          onClick={() =>
                            setOpenMenu((prev) => (prev === "model" ? null : "model"))
                          }
                          title={activeModelLabel}
                        >
                          <IconCpu size={13} />
                          <span className="cy-composer-trigger-label">
                            {activeModelLabel}
                          </span>
                          <IconChevronDown size={12} className="cy-composer-trigger-caret" />
                        </button>

                        {openMenu === "model" ? (
                          <div
                            className="cy-popover-menu cy-popover-models"
                            role="listbox"
                            aria-label={t("chat.modelDefault")}
                          >
                            <button
                              type="button"
                              role="option"
                              aria-selected={!selectedModel}
                              className={cn(
                                "cy-popover-item",
                                !selectedModel && "is-selected"
                              )}
                              onClick={() => {
                                setSelectedModel("");
                                setOpenMenu(null);
                              }}
                            >
                              <div className="cy-popover-item-main">
                                <span className="cy-popover-item-title">
                                  {t("chat.modelDefault")}
                                </span>
                              </div>
                              {!selectedModel ? (
                                <IconCheck size={13} className="cy-popover-check" />
                              ) : null}
                            </button>

                            {modelOptions.length > 0 ? (
                              <div className="cy-popover-divider" />
                            ) : (
                              <div className="cy-popover-empty">
                                {t("chat.noOtherModels")}
                              </div>
                            )}

                            {modelOptions.map((opt) => {
                              const isSelected = selectedModel === opt.id;
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  role="option"
                                  aria-selected={isSelected}
                                  className={cn(
                                    "cy-popover-item",
                                    isSelected && "is-selected"
                                  )}
                                  onClick={() => {
                                    setSelectedModel(opt.id);
                                    setOpenMenu(null);
                                  }}
                                >
                                  <div className="cy-popover-item-main">
                                    <div className="cy-popover-item-head">
                                      <span className="cy-popover-item-title">
                                        {opt.label}
                                      </span>
                                      <span
                                        className={cn(
                                          "cy-source-pill",
                                          opt.source === "api" ? "is-api" : "is-openai"
                                        )}
                                      >
                                        {opt.source === "api"
                                          ? t("models.sourceApi")
                                          : t("models.sourceOpenai")}
                                      </span>
                                    </div>
                                    {opt.sublabel ? (
                                      <span className="cy-popover-item-desc cy-mono">
                                        {opt.sublabel}
                                      </span>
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

                      {/* Reasoning Effort Popover */}
                      <div className="cy-popover-anchor">
                        <button
                          type="button"
                          className={cn(
                            "cy-composer-trigger",
                            openMenu === "effort" && "is-open"
                          )}
                          aria-haspopup="listbox"
                          aria-expanded={openMenu === "effort"}
                          onClick={() =>
                            setOpenMenu((prev) => (prev === "effort" ? null : "effort"))
                          }
                          title={t("chat.effortLabel")}
                        >
                          <IconSparkles size={13} />
                          <span className="cy-composer-trigger-label">
                            {selectedEffort || t("chat.effortDefault")}
                          </span>
                          <IconChevronDown size={12} className="cy-composer-trigger-caret" />
                        </button>

                        {openMenu === "effort" ? (
                          <div
                            className="cy-popover-menu cy-popover-compact"
                            role="listbox"
                            aria-label={t("chat.effortLabel")}
                          >
                            <div className="cy-popover-section-label">
                              {t("chat.effortLabel")}
                            </div>
                            <button
                              type="button"
                              role="option"
                              aria-selected={!selectedEffort}
                              className={cn(
                                "cy-popover-item",
                                !selectedEffort && "is-selected"
                              )}
                              onClick={() => {
                                setSelectedEffort("");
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
                                  className={cn(
                                    "cy-popover-item",
                                    isSelected && "is-selected"
                                  )}
                                  onClick={() => {
                                    setSelectedEffort(effort);
                                    setOpenMenu(null);
                                  }}
                                >
                                  <div className="cy-popover-item-main">
                                    <span className="cy-popover-item-title">{effort}</span>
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

                      {/* Sandbox, Approval Policy, Reviewer, Service Tier & Plugin Scope Popover */}
                      <div className="cy-popover-anchor">
                        <button
                          type="button"
                          className={cn(
                            "cy-composer-trigger",
                            openMenu === "permissions" && "is-open",
                            permissions.sandboxMode === "dangerFullAccess" && "is-warn",
                            hasPermBadges && "has-perm-badges"
                          )}
                          aria-haspopup="menu"
                          aria-expanded={openMenu === "permissions"}
                          onClick={() =>
                            setOpenMenu((prev) =>
                              prev === "permissions" ? null : "permissions"
                            )
                          }
                          title={t("chat.permissionsLabel")}
                        >
                          <IconShield size={13} />
                          <span className="cy-composer-trigger-label">
                            {activeSandboxLabel}
                          </span>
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
                          {activeDisabledPluginCount > 0 ? (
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

                        {openMenu === "permissions" ? (
                          <div
                            className="cy-popover-menu cy-popover-permissions cy-perm-popover"
                            role="menu"
                            aria-label={t("chat.permissionsLabel")}
                          >
                            <div className="cy-popover-section-label">
                              {t("chat.permissionsLabel")}
                            </div>
                            {SANDBOX_OPTIONS.map((opt) => {
                              const isSelected = permissions.sandboxMode === opt.value;
                              return (
                                <button
                                  key={opt.value}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={isSelected}
                                  className={cn(
                                    "cy-popover-item",
                                    isSelected && "is-selected"
                                  )}
                                  onClick={() =>
                                    setPermissions((prev) => ({
                                      ...prev,
                                      sandboxMode: opt.value,
                                    }))
                                  }
                                >
                                  <div className="cy-popover-item-main">
                                    <span className="cy-popover-item-title">
                                      {t(opt.labelKey)}
                                    </span>
                                  </div>
                                  {isSelected ? (
                                    <IconCheck size={13} className="cy-popover-check" />
                                  ) : null}
                                </button>
                              );
                            })}

                            <div className="cy-popover-divider" />
                            {APPROVAL_OPTIONS.map((opt) => {
                              const isSelected = permissions.approvalPolicy === opt.value;
                              return (
                                <button
                                  key={opt.value}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={isSelected}
                                  className={cn(
                                    "cy-popover-item",
                                    isSelected && "is-selected"
                                  )}
                                  onClick={() =>
                                    setPermissions((prev) => ({
                                      ...prev,
                                      approvalPolicy: opt.value,
                                    }))
                                  }
                                >
                                  <div className="cy-popover-item-main">
                                    <span className="cy-popover-item-title">
                                      {t(opt.labelKey)}
                                    </span>
                                  </div>
                                  {isSelected ? (
                                    <IconCheck size={13} className="cy-popover-check" />
                                  ) : null}
                                </button>
                              );
                            })}

                            <div className="cy-popover-divider" />
                            <div className="cy-perm-seg-section">
                              <div className="cy-popover-section-label">
                                {t("chat.reviewerLabel")}
                              </div>
                              <div
                                className="cy-perm-seg-group"
                                role="radiogroup"
                                aria-label={t("chat.reviewerLabel")}
                              >
                                {REVIEWER_OPTIONS.map((opt) => {
                                  const currentReviewer = permissions.approvalsReviewer || "user";
                                  const isActive = currentReviewer === opt.value;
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
                                      onClick={() =>
                                        setPermissions((prev) => ({
                                          ...prev,
                                          approvalsReviewer: opt.value,
                                        }))
                                      }
                                    >
                                      <span>{t(opt.labelKey)}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>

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
                                      onClick={() =>
                                        setPermissions((prev) => ({
                                          ...prev,
                                          serviceTier: opt.value || null,
                                        }))
                                      }
                                    >
                                      <span>{t(opt.labelKey)}</span>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>

                            {installedPlugins.length > 0 ? (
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
                                            className={cn(
                                              "cy-perm-switch",
                                              isEnabled && "is-on"
                                            )}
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
                          </div>
                        ) : null}
                      </div>
                    </div>

                    <div className="cy-composer-tools-right">
                      {activeThread?.cwd ? (
                        <span
                          className="cy-composer-workspace-pill"
                          title={activeThread.cwd}
                        >
                          <IconFolder size={11} />
                          <span>{basename(activeThread.cwd)}</span>
                        </span>
                      ) : null}

                      {activeInProgressTurn ? (
                        <button
                          type="button"
                          className="cy-codex-stop-btn"
                          onClick={() => void handleInterruptTurn()}
                          title={t("codex.stopTurn")}
                          aria-label={t("codex.stopTurn")}
                        >
                          <IconStop size={12} />
                          <span>{t("codex.stopTurn")}</span>
                        </button>
                      ) : null}

                      <button
                        type="button"
                        className={cn("cy-composer-send", canSend && "is-ready")}
                        disabled={!canSend}
                        onClick={() => void handleSend()}
                        title={sending ? t("chat.sending") : t("chat.sendButton")}
                        aria-label={sending ? t("chat.sending") : t("chat.sendButton")}
                      >
                        {sending ? (
                          <IconRefresh size={15} className="cy-spin" />
                        ) : (
                          <IconSend size={15} />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
