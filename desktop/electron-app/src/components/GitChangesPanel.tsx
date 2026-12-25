import { translate as translateUi } from "../i18n";
import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  GitActionResult,
  GitBranchInfo,
  GitDiffResponse,
  GitFileChange,
  GitStatusResponse,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import { cn } from "../lib/format";
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconExternalLink,
  IconFolderOpen,
  IconGitBranch,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconUndo,
  IconWinMin,
  IconX,
} from "./Icons";

const INITIAL_FILES_PER_SECTION = 40;
const SHOW_MORE_FILES_STEP = 60;
const INITIAL_DIFF_LINES = 300;
const FILE_FILTER_THRESHOLD = 12;

function createDefaultSectionLimits(): Record<GitSectionKey, number> {
  return {
    staged: INITIAL_FILES_PER_SECTION,
    unstaged: INITIAL_FILES_PER_SECTION,
    untracked: INITIAL_FILES_PER_SECTION,
  };
}

export interface GitChangesPanelProps {
  cwd: string;
  isolated?: boolean;
  status: GitStatusResponse | null;
  loading: boolean;
  onRefresh: () => void;
  onReviewChanges?: (prompt: string) => void;
}

type GitSectionKey = "staged" | "unstaged" | "untracked";

interface GitSectionDescriptor {
  key: GitSectionKey;
  title: string;
  files: GitFileChange[];
  isStaged: boolean;
}

function changePaths(file: GitFileChange): string[] {
  return file.status === "R" && file.originalPath ? [file.originalPath, file.path] : [file.path];
}

type DiffLineKind = "add" | "del" | "hunk" | "meta" | "ctx";

interface ParsedDiffLine {
  kind: DiffLineKind;
  text: string;
}

interface ParsedDiff {
  lines: ParsedDiffLine[];
  additions: number;
  deletions: number;
}

function splitRelativePath(filePath: string): { name: string; dir: string } {
  const normalized = String(filePath || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx === -1) {
    return { name: normalized, dir: "" };
  }
  return {
    name: normalized.slice(slashIdx + 1),
    dir: normalized.slice(0, slashIdx),
  };
}

function resolveWorkspaceFilePath(baseDir: string, relativePath: string): string {
  const cleanBase = String(baseDir || "").trim();
  const cleanRel = String(relativePath || "").trim();
  if (!cleanRel) return cleanBase;
  if (/^[a-zA-Z]:[\\/]/.test(cleanRel) || cleanRel.startsWith("/")) {
    return cleanRel;
  }
  if (!cleanBase) return cleanRel;
  const isWindows = cleanBase.includes("\\") || /^[a-zA-Z]:/.test(cleanBase);
  const trimmedBase = cleanBase.replace(/[/\\]+$/, "");
  const trimmedRel = cleanRel.replace(/^(?:\.[\\/])+/, "").replace(/^[/\\]+/, "");
  if (isWindows) {
    return `${trimmedBase}\\${trimmedRel.replace(/\//g, "\\")}`;
  }
  return `${trimmedBase}/${trimmedRel.replace(/\\/g, "/")}`;
}

function normalizeStatusCode(file: GitFileChange, section: GitSectionKey): string {
  if (section === "untracked" || file.untracked) return "??";
  const raw = String(file.status || "").trim().toUpperCase();
  if (!raw) return "M";
  if (raw === "??") return "??";
  if (raw.startsWith("R")) return "R";
  if (raw.startsWith("C")) return "C";
  if (raw.startsWith("D")) return "D";
  if (raw.startsWith("A")) return "A";
  if (raw.startsWith("U")) return "U";
  if (raw.startsWith("M")) return "M";
  return raw.slice(0, 2);
}

function parseDiffText(diffText: string, isUntracked?: boolean): ParsedDiff {
  const rawLines = diffText.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const looksUnified = rawLines.some(
    (line) =>
      line.startsWith("diff --git ") ||
      line.startsWith("@@ ") ||
      line.startsWith("+++ ") ||
      line.startsWith("--- ")
  );

  let additions = 0;
  let deletions = 0;
  const lines: ParsedDiffLine[] = [];

  if (!looksUnified && isUntracked) {
    for (const text of rawLines) {
      additions += 1;
      lines.push({ kind: "add", text: `+${text}` });
    }
    return { lines, additions, deletions };
  }

  for (const text of rawLines) {
    if (
      text.startsWith("diff --git ") ||
      text.startsWith("index ") ||
      text.startsWith("+++ ") ||
      text.startsWith("--- ") ||
      text.startsWith("new file mode") ||
      text.startsWith("deleted file mode") ||
      text.startsWith("old mode") ||
      text.startsWith("new mode") ||
      text.startsWith("rename from ") ||
      text.startsWith("rename to ") ||
      text.startsWith("similarity index ") ||
      text.startsWith("Binary files ") ||
      text.startsWith("\\ No newline")
    ) {
      lines.push({ kind: "meta", text });
    } else if (text.startsWith("@@")) {
      lines.push({ kind: "hunk", text });
    } else if (text.startsWith("+")) {
      additions += 1;
      lines.push({ kind: "add", text });
    } else if (text.startsWith("-")) {
      deletions += 1;
      lines.push({ kind: "del", text });
    } else {
      lines.push({ kind: "ctx", text });
    }
  }

  return { lines, additions, deletions };
}

function buildReviewPrompt(
  status: GitStatusResponse,
  locale: string,
  sectionLabels: Record<GitSectionKey, string>
): string {
  const isZh = locale === "zh-CN";
  const branchNote = status.branch
    ? isZh
      ? `（分支 \`${status.branch}\`）`
      : ` on branch \`${status.branch}\``
    : "";

  const header = isZh
    ? `请审查当前工作区${branchNote}的 Git 代码改动，重点检查潜在 Bug、边界条件、类型安全与可维护性：`
    : `Please review the current workspace Git changes${branchNote}, focusing on potential bugs, edge cases, type safety, and maintainability:`;

  const blocks: string[] = [header];
  const groups: Array<{ key: GitSectionKey; files: GitFileChange[] }> = [
    { key: "staged", files: status.staged },
    { key: "unstaged", files: status.unstaged },
    { key: "untracked", files: status.untracked },
  ];

  const maxPerGroup = 15;
  for (const group of groups) {
    if (!group.files.length) continue;
    const items = group.files.slice(0, maxPerGroup).map((file) => {
      const code = normalizeStatusCode(file, group.key);
      const renamePart = file.originalPath ? `${file.originalPath} -> ` : "";
      return `- [${code}] ${renamePart}${file.path}`;
    });
    const remaining = group.files.length - items.length;
    if (remaining > 0) {
      items.push(isZh ? `- ……另外还有 ${remaining} 个文件` : `- ... and ${remaining} more files`);
    }
    blocks.push(`\n${sectionLabels[group.key]} (${group.files.length}):\n${items.join("\n")}`);
  }

  return blocks.join("\n");
}

function makeRowKey(sectionKey: GitSectionKey, filePath: string): string {
  return `${sectionKey}:${filePath}`;
}

function makeDrawerId(rowKey: string): string {
  return `cy-git-diff-${rowKey.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

export function GitChangesPanel({
  cwd,
  isolated = false,
  status,
  loading,
  onRefresh,
  onReviewChanges,
}: GitChangesPanelProps) {
  const { t, locale } = useI18n();
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});
  const [collapsedSections, setCollapsedSections] = useState<
    Record<GitSectionKey, boolean>
  >({
    staged: false,
    unstaged: false,
    untracked: false,
  });
  const [diffCache, setDiffCache] = useState<Record<string, GitDiffResponse>>({});
  const [diffLoading, setDiffLoading] = useState<Record<string, boolean>>({});
  const [diffErrors, setDiffErrors] = useState<Record<string, string>>({});
  const [expandedDiffLines, setExpandedDiffLines] = useState<
    Record<string, boolean>
  >({});
  const [copiedRow, setCopiedRow] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const deferredFilterQuery = useDeferredValue(filterQuery);
  const [sectionLimits, setSectionLimits] = useState<
    Record<GitSectionKey, number>
  >(createDefaultSectionLimits);

  // Interactive Git workflow state
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchSwitching, setBranchSwitching] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});
  const [confirmDiscardKey, setConfirmDiscardKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [feedbackMessage, setFeedbackMessage] = useState<string | null>(null);

  const summaryBarRef = useRef<HTMLDivElement | null>(null);
  const cacheGenRef = useRef(0);
  const branchReqSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const discardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const repoCwd = status?.cwd || cwd;

  const showFeedback = useCallback((message: string) => {
    setFeedbackMessage(message);
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => {
      setFeedbackMessage((curr) => (curr === message ? null : curr));
    }, 3200);
  }, []);

  const clearDiscardConfirm = useCallback(() => {
    setConfirmDiscardKey(null);
    if (discardTimerRef.current) {
      clearTimeout(discardTimerRef.current);
      discardTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!confirmDiscardKey) return;
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      clearDiscardConfirm();
    };
    const cancelOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest(".cy-git-file-btn.is-confirming"))) {
        clearDiscardConfirm();
      }
    };
    document.addEventListener("keydown", cancelOnEscape, true);
    document.addEventListener("pointerdown", cancelOutside, true);
    return () => {
      document.removeEventListener("keydown", cancelOnEscape, true);
      document.removeEventListener("pointerdown", cancelOutside, true);
    };
  }, [confirmDiscardKey, clearDiscardConfirm]);

  const invalidateDiffs = useCallback((collapseAll = false) => {
    cacheGenRef.current += 1;
    setDiffCache({});
    setDiffLoading({});
    setDiffErrors({});
    setExpandedDiffLines({});
    if (collapseAll) {
      setExpandedRows({});
    }
  }, []);

  // Reset per-repo transient state when workspace path changes
  useEffect(() => {
    cacheGenRef.current += 1;
    branchReqSeqRef.current += 1;
    setExpandedRows({});
    setDiffCache({});
    setDiffLoading({});
    setDiffErrors({});
    setExpandedDiffLines({});
    setFilterQuery("");
    setSectionLimits(createDefaultSectionLimits());
    setCopiedRow(null);
    setBranchMenuOpen(false);
    setBranches([]);
    setBranchesLoading(false);
    setBranchSwitching(false);
    setNewBranchName("");
    setCommitMessage("");
    setCommitting(false);
    setBusyKeys({});
    clearDiscardConfirm();
    setActionError(null);
    setBranchError(null);
    setFeedbackMessage(null);
  }, [cwd, clearDiscardConfirm]);

  useEffect(() => {
    setSectionLimits(createDefaultSectionLimits());
  }, [deferredFilterQuery]);

  useEffect(() => {
    return () => {
      cacheGenRef.current += 1;
      branchReqSeqRef.current += 1;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (discardTimerRef.current) clearTimeout(discardTimerRef.current);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  // Close branch popover on outside pointerdown or Escape
  useEffect(() => {
    if (!branchMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (summaryBarRef.current && target && !summaryBarRef.current.contains(target)) {
        setBranchMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setBranchMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [branchMenuOpen]);

  const normalizedFilter = deferredFilterQuery.trim().toLowerCase();

  const sections = useMemo<GitSectionDescriptor[]>(() => {
    if (!status || !status.isRepo) return [];
    const filterFiles = (files: GitFileChange[]): GitFileChange[] => {
      if (!normalizedFilter) return files;
      return files.filter(
        (file) =>
          file.path.toLowerCase().includes(normalizedFilter) ||
          Boolean(file.originalPath?.toLowerCase().includes(normalizedFilter))
      );
    };
    const list: GitSectionDescriptor[] = [
      {
        key: "staged",
        title: t("inspector.gitStaged"),
        files: filterFiles(status.staged ?? []),
        isStaged: true,
      },
      {
        key: "unstaged",
        title: t("inspector.gitUnstaged"),
        files: filterFiles(status.unstaged ?? []),
        isStaged: false,
      },
      {
        key: "untracked",
        title: t("inspector.gitUntracked"),
        files: filterFiles(status.untracked ?? []),
        isStaged: false,
      },
    ];
    return list.filter((section) => section.files.length > 0);
  }, [status, t, normalizedFilter]);

  const parsedDiffMap = useMemo(() => {
    const map: Record<string, ParsedDiff> = {};
    for (const [rowKey, entry] of Object.entries(diffCache)) {
      if (entry && entry.diff) {
        map[rowKey] = parseDiffText(
          entry.diff,
          entry.isUntracked || rowKey.startsWith("untracked:")
        );
      }
    }
    return map;
  }, [diffCache]);

  const handleShowMoreFiles = useCallback((sectionKey: GitSectionKey) => {
    setSectionLimits((prev) => ({
      ...prev,
      [sectionKey]: (prev[sectionKey] ?? INITIAL_FILES_PER_SECTION) + SHOW_MORE_FILES_STEP,
    }));
  }, []);

  const handleExpandAllDiffLines = useCallback((rowKey: string) => {
    setExpandedDiffLines((prev) => ({
      ...prev,
      [rowKey]: true,
    }));
  }, []);

  const fetchDiff = useCallback(
    async (rowKey: string, filePath: string, isStaged: boolean, gen: number) => {
      if (!repoCwd || !hasDesktopBridge()) return;
      setDiffLoading((prev) => ({ ...prev, [rowKey]: true }));
      setDiffErrors((prev) => {
        if (!(rowKey in prev)) return prev;
        const next = { ...prev };
        delete next[rowKey];
        return next;
      });
      try {
        const res = await desktopBridge.gitDiff(repoCwd, filePath, isStaged);
        if (cacheGenRef.current !== gen) return;
        setDiffCache((prev) => ({
          ...prev,
          [rowKey]: {
            diff: typeof res?.diff === "string" ? res.diff : "",
            truncated: Boolean(res?.truncated),
            isUntracked: Boolean(res?.isUntracked),
          },
        }));
      } catch (err) {
        if (cacheGenRef.current !== gen) return;
        const message = err instanceof Error ? err.message : String(err);
        setDiffErrors((prev) => ({ ...prev, [rowKey]: message }));
      } finally {
        if (cacheGenRef.current === gen) {
          setDiffLoading((prev) => {
            if (!prev[rowKey]) return prev;
            const next = { ...prev };
            delete next[rowKey];
            return next;
          });
        }
      }
    },
    [repoCwd]
  );

  const handleToggleRow = useCallback(
    (rowKey: string, file: GitFileChange, isStaged: boolean) => {
      const nextOpen = !expandedRows[rowKey];
      setExpandedRows((prev) => ({ ...prev, [rowKey]: nextOpen }));
      if (nextOpen && !diffCache[rowKey] && !diffLoading[rowKey]) {
        void fetchDiff(rowKey, file.path, isStaged, cacheGenRef.current);
      }
    },
    [diffCache, diffLoading, expandedRows, fetchDiff]
  );

  const handleRefreshClick = useCallback(() => {
    const nextGen = cacheGenRef.current + 1;
    cacheGenRef.current = nextGen;
    setDiffCache({});
    setDiffLoading({});
    setDiffErrors({});
    setActionError(null);
    clearDiscardConfirm();
    onRefresh();

    for (const section of sections) {
      for (const file of section.files) {
        const rowKey = makeRowKey(section.key, file.path);
        if (expandedRows[rowKey]) {
          void fetchDiff(rowKey, file.path, section.isStaged, nextGen);
        }
      }
    }
  }, [clearDiscardConfirm, expandedRows, fetchDiff, onRefresh, sections]);

  // Unified runner for mutating Git IPC calls
  const runGitMutation = useCallback(
    async (
      busyKey: string,
      action: () => Promise<GitActionResult>,
      opts?: { collapseDiffs?: boolean; onSuccess?: () => void }
    ) => {
      if (!repoCwd || !hasDesktopBridge() || busyKeys[busyKey]) return false;
      setActionError(null);
      setBusyKeys((prev) => ({ ...prev, [busyKey]: true }));
      try {
        const res = await action();
        if (!res?.ok) {
          setActionError(res?.error || t("status.failed"));
          return false;
        }
        invalidateDiffs(Boolean(opts?.collapseDiffs));
        opts?.onSuccess?.();
        onRefresh();
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        setBusyKeys((prev) => {
          if (!prev[busyKey]) return prev;
          const next = { ...prev };
          delete next[busyKey];
          return next;
        });
      }
    },
    [busyKeys, invalidateDiffs, onRefresh, repoCwd, t]
  );

  // Branch popover open + fetch branches
  const handleToggleBranchMenu = useCallback(async () => {
    if (!status?.isRepo || !repoCwd || !hasDesktopBridge()) return;
    if (branchMenuOpen) {
      setBranchMenuOpen(false);
      setBranchError(null);
      return;
    }
    setBranchMenuOpen(true);
    setBranchesLoading(true);
    setBranchError(null);
    setActionError(null);
    const reqId = ++branchReqSeqRef.current;
    try {
      const res = await desktopBridge.gitBranches(repoCwd);
      if (branchReqSeqRef.current !== reqId) return;
      setBranches(Array.isArray(res?.branches) ? res.branches : []);
    } catch (err) {
      if (branchReqSeqRef.current !== reqId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setBranchError(msg);
      setActionError(msg);
    } finally {
      if (branchReqSeqRef.current === reqId) {
        setBranchesLoading(false);
      }
    }
  }, [branchMenuOpen, repoCwd, status?.isRepo]);

  const handleSwitchBranch = useCallback(
    async (targetBranch: string, create: boolean) => {
      const cleanName = targetBranch.trim();
      if (!cleanName || !repoCwd || !hasDesktopBridge() || branchSwitching) {
        return;
      }
      if (!create && status?.branch === cleanName) {
        setBranchMenuOpen(false);
        setBranchError(null);
        return;
      }
      setBranchSwitching(true);
      setBranchError(null);
      setActionError(null);
      try {
        const res = await desktopBridge.gitSwitchBranch(repoCwd, cleanName, create);
        if (!res?.ok) {
          const msg = res?.error || t("status.failed");
          setBranchError(msg);
          setActionError(msg);
          return;
        }
        if (create) {
          setNewBranchName("");
        }
        setBranchMenuOpen(false);
        setBranchError(null);
        clearDiscardConfirm();
        invalidateDiffs(true);
        onRefresh();
        showFeedback(t("inspector.gitBranchSwitched", { branch: cleanName }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setBranchError(msg);
        setActionError(msg);
      } finally {
        setBranchSwitching(false);
      }
    },
    [
      branchSwitching,
      clearDiscardConfirm,
      invalidateDiffs,
      onRefresh,
      repoCwd,
      showFeedback,
      status?.branch,
      t,
    ]
  );

  const handleCreateBranchSubmit = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      void handleSwitchBranch(newBranchName, true);
    },
    [handleSwitchBranch, newBranchName]
  );

  const stagedCount = status?.isRepo ? status.staged.length : 0;
  const matchingStaged = sections.find((section) => section.isStaged)?.files.length ?? 0;
  const hiddenStaged = normalizedFilter ? Math.max(0, stagedCount - matchingStaged) : 0;
  const filterPending = filterQuery !== deferredFilterQuery;
  const commitBusy = Boolean(loading || committing || branchSwitching || filterPending || Object.keys(busyKeys).length);

  // The commit IPC always includes the full workspace index. A filtered list
  // must not make it look like only visible files will be committed.
  const handleCommit = useCallback(async () => {
    const trimmed = commitMessage.trim();
    if (!repoCwd || !hasDesktopBridge() || commitBusy || !stagedCount) return;
    if (hiddenStaged) {
      setFilterQuery("");
      setCollapsedSections((prev) => ({ ...prev, staged: false }));
      return;
    }
    if (!trimmed) return;
    setCommitting(true);
    setActionError(null);
    try {
      const selected = status?.staged || [];
      let res = await desktopBridge.gitCommit(repoCwd, trimmed, selected);
      if (res.error === "staged_outside_workspace" && res.stagedTree && res.outside?.length) {
        const list = (files: string[]) => files.map((file) => JSON.stringify(file)).join("\n");
        if (!window.confirm(t("inspector.gitScopeConfirm", {
          inside: list(selected.map((item) => item.path)),
          outside: list(res.outside),
        }))) return;
        res = await desktopBridge.gitCommit(repoCwd, trimmed, selected, res.stagedTree);
      }
      if (!res?.ok) {
        if (res?.error === "staged_outside_workspace" || res?.error === "staged_list_changed") {
          setActionError(t(res.error === "staged_outside_workspace" ? "inspector.gitOutside" : "inspector.gitStale"));
          onRefresh();
        } else {
          setActionError(res?.error || t("status.failed"));
        }
        return;
      }
      setCommitMessage("");
      clearDiscardConfirm();
      invalidateDiffs(true);
      onRefresh();
      showFeedback(t("inspector.gitCommitted"));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  }, [
    clearDiscardConfirm,
    commitMessage,
    commitBusy,
    hiddenStaged,
    stagedCount,
    status?.staged,
    invalidateDiffs,
    onRefresh,
    repoCwd,
    showFeedback,
    t,
  ]);

  const handleCommitKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing) return;
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        if (!event.repeat) void handleCommit();
      }
    },
    [handleCommit]
  );

  // Section bulk stage/unstage
  const handleBulkSectionAction = useCallback(
    (section: GitSectionDescriptor) => {
      clearDiscardConfirm();
      const paths = [...new Set(section.files.flatMap(changePaths))];
      if (section.isStaged) {
        void runGitMutation(
          "bulk:unstage",
          () => desktopBridge.gitUnstage(repoCwd, paths, false),
          { collapseDiffs: true }
        );
      } else {
        void runGitMutation(
          `bulk:stage:${section.key}`,
          () => desktopBridge.gitStage(repoCwd, paths, false),
          { collapseDiffs: true }
        );
      }
    },
    [clearDiscardConfirm, repoCwd, runGitMutation]
  );

  // Per-file stage / unstage / two-click discard
  const handleStageFile = useCallback(
    (rowKey: string, file: GitFileChange) => {
      clearDiscardConfirm();
      void runGitMutation(
        `file:${rowKey}`,
        () => desktopBridge.gitStage(repoCwd, changePaths(file), false),
        {
          onSuccess: () => {
            setExpandedRows((prev) => {
              if (!prev[rowKey]) return prev;
              const next = { ...prev };
              delete next[rowKey];
              return next;
            });
          },
        }
      );
    },
    [clearDiscardConfirm, repoCwd, runGitMutation]
  );

  const handleUnstageFile = useCallback(
    (rowKey: string, file: GitFileChange) => {
      clearDiscardConfirm();
      void runGitMutation(
        `file:${rowKey}`,
        () => desktopBridge.gitUnstage(repoCwd, changePaths(file), false),
        {
          onSuccess: () => {
            setExpandedRows((prev) => {
              if (!prev[rowKey]) return prev;
              const next = { ...prev };
              delete next[rowKey];
              return next;
            });
          },
        }
      );
    },
    [clearDiscardConfirm, repoCwd, runGitMutation]
  );

  const handleDiscardClick = useCallback(
    (rowKey: string, filePath: string, isUntracked: boolean) => {
      if (confirmDiscardKey !== rowKey) {
        setConfirmDiscardKey(rowKey);
        if (discardTimerRef.current) clearTimeout(discardTimerRef.current);
        discardTimerRef.current = setTimeout(() => {
          setConfirmDiscardKey((curr) => (curr === rowKey ? null : curr));
          discardTimerRef.current = null;
        }, 4200);
        return;
      }

      clearDiscardConfirm();
      void runGitMutation(
        `file:${rowKey}`,
        () => desktopBridge.gitDiscard(repoCwd, filePath, isUntracked),
        {
          onSuccess: () => {
            setExpandedRows((prev) => {
              if (!prev[rowKey]) return prev;
              const next = { ...prev };
              delete next[rowKey];
              return next;
            });
          },
        }
      );
    },
    [clearDiscardConfirm, confirmDiscardKey, repoCwd, runGitMutation]
  );

  const handleReviewClick = useCallback(() => {
    if (!status || !status.isRepo || status.totalCount <= 0 || !onReviewChanges) {
      return;
    }
    const prompt = buildReviewPrompt(status, locale, {
      staged: t("inspector.gitStaged"),
      unstaged: t("inspector.gitUnstaged"),
      untracked: t("inspector.gitUntracked"),
    });
    onReviewChanges(prompt);
  }, [locale, onReviewChanges, status, t]);

  const handleOpenFile = useCallback(
    (filePath: string, revealOnly: boolean) => {
      if (!hasDesktopBridge()) return;
      const target = resolveWorkspaceFilePath(repoCwd, filePath);
      const report = () => setActionError(t("inspector.gitFileUnavailable", { file: filePath }));
      if (!target) return report();
      setActionError(null);
      void desktopBridge.openPathSafe(target, revealOnly).catch(report);
    },
    [repoCwd, t]
  );

  const handleCopyDiff = useCallback((rowKey: string, diffText: string) => {
    if (!diffText) return;
    setCopiedRow(null);
    const report = () => setActionError(t("chat.attachmentCopyFailed"));
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      report();
      return;
    }
    setActionError(null);
    void navigator.clipboard
      .writeText(diffText)
      .then(() => {
        setCopiedRow(rowKey);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopiedRow((prev) => (prev === rowKey ? null : prev));
        }, 1600);
      })
      .catch(report);
  }, [t]);

  const toggleSection = useCallback((sectionKey: GitSectionKey) => {
    setCollapsedSections((prev) => ({
      ...prev,
      [sectionKey]: !prev[sectionKey],
    }));
  }, []);

  const hasChanges = Boolean(status?.isRepo && status.totalCount > 0);
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const displayError = actionError || status?.error || null;
  const anyBulkBusy = Boolean(
    busyKeys["bulk:unstage"] ||
      busyKeys["bulk:stage:unstaged"] ||
      busyKeys["bulk:stage:untracked"] ||
      committing ||
      branchSwitching
  );

  return (
    <div className="cy-git-panel">
      <div className="cy-git-summary-bar" ref={summaryBarRef}>
        <div className="cy-git-summary-top">
          {status?.isRepo && status.branch ? (
            <button
              type="button"
              className={cn(
                "cy-git-branch-chip cy-git-branch-chip-static",
                hasChanges && "is-dirty",
                branchMenuOpen && "is-active"
              )}
              aria-haspopup="dialog"
              aria-expanded={branchMenuOpen}
              aria-label={isolated ? status.branch : `${t("inspector.gitSwitchBranch")} · ${status.branch}`}
              title={
                isolated ? (translateUi(locale, "ui.ThisCheckoutUsesItsAssignedTaskBranch")) :
                status.upstream
                  ? `${t("inspector.gitSwitchBranch")} · ${status.branch} → ${status.upstream}`
                  : `${t("inspector.gitSwitchBranch")} · ${status.branch}`
              }
              disabled={isolated || branchSwitching || !hasDesktopBridge()}
              onClick={() => void handleToggleBranchMenu()}
            >
              <IconGitBranch size={12} className="cy-git-branch-icon" />
              <span className="cy-git-branch-name cy-mono">{status.branch}</span>
              {(ahead > 0 || behind > 0) && (
                <span className="cy-git-sync-counts cy-mono cy-tabular">
                  {ahead > 0 && <span className="cy-git-ahead">↑{ahead}</span>}
                  {behind > 0 && <span className="cy-git-behind">↓{behind}</span>}
                </span>
              )}
              {!isolated && <IconChevronDown size={11} className="cy-git-branch-chevron" />}
            </button>
          ) : (
            <div className="cy-git-summary-label">
              <IconGitBranch size={13} />
              <span>{t("inspector.tabChanges")}</span>
            </div>
          )}

          <button
            type="button"
            className="cy-icon-btn cy-git-refresh-btn"
            title={t("inspector.gitRefresh")}
            aria-label={t("inspector.gitRefresh")}
            disabled={loading || !cwd}
            onClick={handleRefreshClick}
          >
            <IconRefresh size={13.5} className={cn(loading && "cy-spin")} />
          </button>
        </div>

        {/* Branch Switcher Popover */}
        {branchMenuOpen && status?.isRepo && (
          <div
            className="cy-git-branch-popover"
            role="dialog"
            aria-label={t("inspector.gitSwitchBranch")}
          >
            <div className="cy-git-branch-popover-head">
              <span>{t("inspector.gitSwitchBranch")}</span>
              {(branchesLoading || branchSwitching) && (
                <IconRefresh size={11} className="cy-spin" />
              )}
            </div>

            <div className="cy-git-branch-list" role="listbox">
              {branchesLoading && branches.length === 0 ? (
                <div className="cy-git-branch-loading">
                  <IconRefresh size={12} className="cy-spin" />
                </div>
              ) : (
                branches.map((branch) => (
                  <button
                    key={branch.name}
                    type="button"
                    role="option"
                    aria-selected={branch.current}
                    className={cn(
                      "cy-git-branch-item",
                      branch.current && "is-current"
                    )}
                    disabled={branchSwitching}
                    title={
                      branch.upstream
                        ? `${branch.name} → ${branch.upstream}`
                        : branch.name
                    }
                    onClick={() => void handleSwitchBranch(branch.name, false)}
                  >
                    <span className="cy-git-branch-item-main">
                      <IconGitBranch size={11.5} className="cy-git-branch-item-icon" />
                      <span className="cy-git-branch-item-name cy-mono">
                        {branch.name}
                      </span>
                    </span>
                    {branch.current && (
                      <IconCheck size={12} className="cy-git-branch-item-check" />
                    )}
                  </button>
                ))
              )}
            </div>

            <form
              className="cy-git-branch-create"
              onSubmit={handleCreateBranchSubmit}
            >
              <input
                type="text"
                className="cy-input cy-git-branch-input cy-mono"
                value={newBranchName}
                placeholder={t("inspector.gitNewBranchPlaceholder")}
                aria-label={t("inspector.gitNewBranchPlaceholder")}
                disabled={branchSwitching}
                onChange={(e) => {
                  setNewBranchName(e.target.value);
                  if (branchError) setBranchError(null);
                }}
              />
              <button
                type="submit"
                className="cy-git-branch-create-btn"
                disabled={branchSwitching || !newBranchName.trim()}
                title={t("inspector.gitCreateBranch")}
              >
                <IconPlus size={11.5} />
                <span>{t("inspector.gitCreateBranch")}</span>
              </button>
            </form>

            {branchError && (
              <div className="cy-git-inline-error" role="alert">
                <div className="cy-git-inline-error-body">
                  <IconAlert size={13} className="cy-git-inline-error-icon" />
                  <span className="cy-git-inline-error-text">{branchError}</span>
                </div>
                <button
                  type="button"
                  className="cy-git-inline-error-close"
                  aria-label={t("app.close")}
                  title={t("app.close")}
                  onClick={() => setBranchError(null)}
                >
                  <IconX size={12} />
                </button>
              </div>
            )}
          </div>
        )}

        {hasChanges && onReviewChanges && (
          <button
            type="button"
            className="cy-git-review-btn"
            onClick={handleReviewClick}
          >
            <IconSparkles size={13} />
            <span>{t("inspector.gitReviewWithSubwake")}</span>
          </button>
        )}
      </div>

      {/* Inline Error Banner */}
      {displayError && (
        <div className="cy-git-inline-error" role="alert">
          <div className="cy-git-inline-error-body">
            <IconAlert size={13} className="cy-git-inline-error-icon" />
            <span className="cy-git-inline-error-text">{displayError}</span>
          </div>
          {actionError && (
            <button
              type="button"
              className="cy-git-inline-error-close"
              aria-label={t("app.close")}
              title={t("app.close")}
              onClick={() => setActionError(null)}
            >
              <IconX size={12} />
            </button>
          )}
        </div>
      )}

      {/* Inline Success Feedback */}
      {feedbackMessage && (
        <div className="cy-git-inline-feedback" role="status">
          <IconCheck size={12.5} />
          <span>{feedbackMessage}</span>
        </div>
      )}

      {!status && loading ? (
        <div className="cy-git-skeleton-list" aria-busy="true">
          <div className="cy-skeleton cy-git-skeleton-row" />
          <div className="cy-skeleton cy-git-skeleton-row" />
          <div className="cy-skeleton cy-git-skeleton-row" />
        </div>
      ) : !status || !status.isRepo ? (
        <div className="cy-inspector-empty">
          <div className="cy-inspector-empty-icon">
            <IconGitBranch size={20} />
          </div>
          <p className="cy-inspector-empty-text">{t("inspector.gitNotRepo")}</p>
        </div>
      ) : status.totalCount === 0 ? (
        <div className="cy-inspector-empty">
          <div className="cy-inspector-empty-icon cy-git-clean-icon">
            <IconCheck size={20} />
          </div>
          <p className="cy-inspector-empty-text">{t("inspector.gitClean")}</p>
        </div>
      ) : (
        <div className="cy-git-sections">
          {/* Compact File Filter when workspace has many changes */}
          {(status.totalCount > FILE_FILTER_THRESHOLD || filterQuery.length > 0) && (
            <div className="cy-git-filter-row">
              <IconSearch size={12.5} className="cy-git-filter-icon" />
              <input
                type="text"
                className="cy-git-filter-input"
                value={filterQuery}
                placeholder={t("inspector.gitFilterPlaceholder")}
                aria-label={t("inspector.gitFilterPlaceholder")}
                onChange={(e) => setFilterQuery(e.target.value)}
              />
              {filterQuery && (
                <button
                  type="button"
                  className="cy-git-filter-clear"
                  aria-label={t("app.close")}
                  onClick={() => setFilterQuery("")}
                >
                  <IconX size={11.5} />
                </button>
              )}
            </div>
          )}

          {/* Inline Commit Box (visible when staged changes exist) */}
          {stagedCount > 0 && (
            <div className="cy-git-commit-box">
              <textarea
                rows={2}
                className="cy-textarea cy-git-commit-input"
                value={commitMessage}
                placeholder={t("inspector.gitCommitPlaceholder")}
                aria-label={t("inspector.gitCommitPlaceholder")}
                disabled={committing}
                onChange={(e) => setCommitMessage(e.target.value)}
                onKeyDown={handleCommitKeyDown}
              />
              {hiddenStaged > 0 && (
                <div className="cy-card-subtitle" role="status">
                  {t("inspector.gitHiddenStaged", { hidden: hiddenStaged, total: stagedCount })}
                </div>
              )}
              <div className="cy-git-commit-footer">
                <button
                  type="button"
                  className="cy-git-commit-btn"
                  disabled={commitBusy || (!hiddenStaged && !commitMessage.trim()) || !hasDesktopBridge()}
                  onClick={() => void handleCommit()}
                >
                  {committing ? (
                    <IconRefresh size={12} className="cy-spin" />
                  ) : hiddenStaged ? (
                    <IconSearch size={12.5} />
                  ) : (
                    <IconCheck size={12.5} />
                  )}
                  <span>
                    {committing
                      ? t("inspector.gitCommitting")
                      : t(hiddenStaged ? "inspector.gitRevealStaged" : "inspector.gitCommitCount", { n: stagedCount })}
                  </span>
                </button>
              </div>
            </div>
          )}

          {normalizedFilter && sections.length === 0 ? (
            <div className="cy-inspector-empty">
              <p className="cy-inspector-empty-text">
                {t("chat.searchNoMatches")}
              </p>
            </div>
          ) : (
            sections.map((section) => {
              const isSectionCollapsed = Boolean(collapsedSections[section.key]);
              const bulkActionLabel = normalizedFilter
                ? t(section.isStaged ? "inspector.gitUnstageFiltered" : "inspector.gitStageFiltered", { n: section.files.length })
                : t(section.isStaged ? "inspector.gitUnstageAll" : "inspector.gitStageAll");
              const visibleLimit =
                sectionLimits[section.key] ?? INITIAL_FILES_PER_SECTION;
              const visibleFiles = isSectionCollapsed
                ? []
                : section.files.slice(0, visibleLimit);
              const remainingFiles = Math.max(
                0,
                section.files.length - visibleFiles.length
              );

              return (
                <section
                  key={section.key}
                  className="cy-git-section"
                  data-section={section.key}
                  data-open={isSectionCollapsed ? "false" : "true"}
                >
                  <div className="cy-git-section-header">
                    <button
                      type="button"
                      className="cy-git-section-toggle"
                      aria-expanded={!isSectionCollapsed}
                      onClick={() => toggleSection(section.key)}
                    >
                      <IconChevronDown
                        size={13}
                        className="cy-git-section-chevron"
                      />
                      <span className="cy-git-section-title">
                        {section.title}
                      </span>
                      <span className="cy-git-section-count cy-tabular">
                        {section.files.length}
                      </span>
                    </button>

                    {hasDesktopBridge() && (
                      <button
                        type="button"
                        className="cy-git-section-action"
                        disabled={anyBulkBusy || filterPending}
                        title={bulkActionLabel}
                        aria-label={bulkActionLabel}
                        onClick={() => handleBulkSectionAction(section)}
                      >
                        {section.isStaged ? (
                          <IconWinMin size={10.5} />
                        ) : (
                          <IconPlus size={10.5} />
                        )}
                        <span>{bulkActionLabel}</span>
                      </button>
                    )}
                  </div>

                  {!isSectionCollapsed && (
                    <div className="cy-git-file-list" role="list">
                      {visibleFiles.map((file) => {
                        const rowKey = makeRowKey(section.key, file.path);
                        const drawerId = makeDrawerId(rowKey);
                        const isOpen = Boolean(expandedRows[rowKey]);
                        const statusCode = normalizeStatusCode(
                          file,
                          section.key
                        );
                        const { name, dir } = splitRelativePath(file.path);
                        const diffEntry = isOpen ? diffCache[rowKey] : undefined;
                        const isDiffLoading = isOpen && Boolean(diffLoading[rowKey]);
                        const diffErr = isOpen ? diffErrors[rowKey] : undefined;
                        const isRowBusy = Boolean(
                          busyKeys[`file:${rowKey}`] || anyBulkBusy
                        );
                        const isConfirmingDiscard =
                          confirmDiscardKey === rowKey;
                        const isUntrackedFile =
                          section.key === "untracked" ||
                          Boolean(file.untracked);
                        const fullTitle = file.originalPath
                          ? `${file.originalPath} → ${file.path}`
                          : file.path;

                        const parsedDiff = isOpen
                          ? parsedDiffMap[rowKey] ?? null
                          : null;
                        const totalDiffLines = parsedDiff?.lines.length ?? 0;
                        const isDiffLinesExpanded = Boolean(
                          expandedDiffLines[rowKey]
                        );
                        const visibleDiffLines =
                          parsedDiff &&
                          !isDiffLinesExpanded &&
                          totalDiffLines > INITIAL_DIFF_LINES
                            ? parsedDiff.lines.slice(0, INITIAL_DIFF_LINES)
                            : parsedDiff?.lines ?? [];

                        return (
                          <div
                            key={rowKey}
                            role="listitem"
                            className="cy-git-file-row"
                            data-open={isOpen ? "true" : "false"}
                            data-status={statusCode}
                          >
                            <div className="cy-git-file-row-head">
                              <button
                                type="button"
                                className="cy-git-file-trigger"
                                aria-expanded={isOpen}
                                aria-controls={isOpen ? drawerId : undefined}
                                title={fullTitle}
                                onClick={() =>
                                  handleToggleRow(rowKey, file, section.isStaged)
                                }
                              >
                                <IconChevronDown
                                  size={12}
                                  className="cy-git-file-chevron"
                                />
                                <span
                                  className="cy-git-status-badge cy-mono"
                                  data-status={statusCode}
                                >
                                  {statusCode}
                                </span>
                                <span className="cy-git-file-path-wrap">
                                  <span className="cy-git-file-name">
                                    {name}
                                  </span>
                                  {dir && (
                                    <span className="cy-git-file-dir cy-mono">
                                      {dir}
                                    </span>
                                  )}
                                </span>
                              </button>

                              <div
                                className={cn(
                                  "cy-git-file-actions",
                                  isConfirmingDiscard && "is-visible"
                                )}
                              >
                                {section.isStaged ? (
                                  <button
                                    type="button"
                                    className="cy-git-file-action-btn cy-git-file-btn"
                                    disabled={isRowBusy || !hasDesktopBridge()}
                                    title={t("inspector.gitUnstage")}
                                    aria-label={t("inspector.gitUnstage")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleUnstageFile(rowKey, file);
                                    }}
                                  >
                                    <IconWinMin size={12} />
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      className="cy-git-file-action-btn cy-git-file-btn is-stage"
                                      disabled={
                                        isRowBusy || !hasDesktopBridge()
                                      }
                                      title={t("inspector.gitStage")}
                                      aria-label={t("inspector.gitStage")}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleStageFile(rowKey, file);
                                      }}
                                    >
                                      <IconPlus size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className={cn(
                                        "cy-git-file-action-btn cy-git-file-btn is-danger",
                                        isConfirmingDiscard && "is-confirming"
                                      )}
                                      disabled={
                                        isRowBusy || !hasDesktopBridge()
                                      }
                                      title={
                                        isConfirmingDiscard
                                          ? t("inspector.gitDiscardConfirm")
                                          : t("inspector.gitDiscard")
                                      }
                                      aria-label={
                                        isConfirmingDiscard
                                          ? t("inspector.gitDiscardConfirm")
                                          : t("inspector.gitDiscard")
                                      }
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        // A double-click is one gesture, not a second decision.
                                        if (e.detail > 1) return;
                                        handleDiscardClick(
                                          rowKey,
                                          file.path,
                                          isUntrackedFile
                                        );
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
                                      }}
                                    >
                                      <IconUndo size={11.5} />
                                      {isConfirmingDiscard && (
                                        <span>
                                          {t("inspector.gitDiscardConfirm")}
                                        </span>
                                      )}
                                    </button>
                                  </>
                                )}

                                {!isConfirmingDiscard && (
                                  <>
                                    <button
                                      type="button"
                                      className="cy-git-file-action-btn cy-git-file-btn"
                                      title={t("inspector.gitOpenFile")}
                                      aria-label={t("inspector.gitOpenFile")}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleOpenFile(file.path, false);
                                      }}
                                    >
                                      <IconExternalLink size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className="cy-git-file-action-btn cy-git-file-btn"
                                      title={t("inspector.gitRevealFile")}
                                      aria-label={t("inspector.gitRevealFile")}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleOpenFile(file.path, true);
                                      }}
                                    >
                                      <IconFolderOpen size={12} />
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>

                            {isOpen && (
                              <div id={drawerId} className="cy-git-diff-drawer">
                                {isDiffLoading ? (
                                  <div className="cy-git-diff-state">
                                    <IconRefresh
                                      size={12}
                                      className="cy-spin"
                                    />
                                    <span>{t("inspector.gitLoadingDiff")}</span>
                                  </div>
                                ) : diffErr ? (
                                  <div className="cy-git-diff-state is-error">
                                    <span>{diffErr}</span>
                                  </div>
                                ) : !diffEntry || !diffEntry.diff.trim() ? (
                                  <div className="cy-git-diff-state">
                                    <span>{t("inspector.gitEmptyDiff")}</span>
                                  </div>
                                ) : (
                                  <>
                                    <div className="cy-git-diff-meta-bar">
                                      <div className="cy-git-diff-stats cy-mono cy-tabular">
                                        {parsedDiff &&
                                          parsedDiff.additions > 0 && (
                                            <span className="cy-git-stat-add">
                                              +{parsedDiff.additions}
                                            </span>
                                          )}
                                        {parsedDiff &&
                                          parsedDiff.deletions > 0 && (
                                            <span className="cy-git-stat-del">
                                              -{parsedDiff.deletions}
                                            </span>
                                          )}
                                        {diffEntry.truncated && (
                                          <span className="cy-git-truncated-pill">
                                            {t("inspector.gitDiffTruncated")}
                                          </span>
                                        )}
                                      </div>

                                      <button
                                        type="button"
                                        className="cy-git-diff-copy-btn"
                                        title={
                                          copiedRow === rowKey
                                            ? t("app.copied")
                                            : t("app.copy")
                                        }
                                        aria-label={
                                          copiedRow === rowKey
                                            ? t("app.copied")
                                            : t("app.copy")
                                        }
                                        onClick={() =>
                                          handleCopyDiff(
                                            rowKey,
                                            diffEntry.diff
                                          )
                                        }
                                      >
                                        {copiedRow === rowKey ? (
                                          <IconCheck size={11.5} />
                                        ) : (
                                          <IconCopy size={11.5} />
                                        )}
                                      </button>
                                    </div>

                                    <div
                                      className="cy-git-diff-viewer cy-mono"
                                      role="region"
                                      aria-label={file.path}
                                    >
                                      {visibleDiffLines.map((line, idx) => (
                                        <span
                                          key={idx}
                                          className={cn(
                                            "cy-git-diff-line",
                                            line.kind === "add" && "is-add",
                                            line.kind === "del" && "is-del",
                                            line.kind === "hunk" && "is-hunk",
                                            line.kind === "meta" && "is-meta"
                                          )}
                                        >
                                          {line.text || "\u00A0"}
                                        </span>
                                      ))}
                                      {!isDiffLinesExpanded &&
                                        totalDiffLines > INITIAL_DIFF_LINES && (
                                          <button
                                            type="button"
                                            className="cy-git-diff-more-btn"
                                            onClick={() =>
                                              handleExpandAllDiffLines(rowKey)
                                            }
                                          >
                                            {t("inspector.gitShowAllDiffLines", {
                                              count: totalDiffLines,
                                            })}
                                          </button>
                                        )}
                                    </div>
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}

                      {remainingFiles > 0 && (
                        <button
                          type="button"
                          className="cy-git-show-more-btn"
                          onClick={() => handleShowMoreFiles(section.key)}
                        >
                          {t("inspector.gitShowMoreFiles", {
                            remaining: remainingFiles,
                          })}
                        </button>
                      )}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
