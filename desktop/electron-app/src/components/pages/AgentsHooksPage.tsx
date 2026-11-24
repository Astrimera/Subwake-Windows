import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CodeyAgentRoleEntry,
  LocalProject,
  NativeExternalMigrationItem,
  NativeHookMetadata,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import { basename, cn, normalizePath } from "../../lib/format";
import { desktopBridge, nativeRpc } from "../../lib/ipc";
import {
  IconAlert,
  IconBot,
  IconCheck,
  IconClock,
  IconDownload,
  IconExternalLink,
  IconFile,
  IconFileCode,
  IconFolder,
  IconFolderOpen,
  IconHistory,
  IconPlug,
  IconPlus,
  IconPuzzle,
  IconRefresh,
  IconSave,
  IconSearch,
  IconShield,
  IconTerminal,
  IconTrash,
  IconUsers,
  IconX,
  IconZap,
} from "../Icons";

export interface AgentsHooksPageProps {
  projects: LocalProject[];
  activeWorkspace: string;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

type AgentsTabId = "roles" | "hooks" | "migration";
type MigrationSourceValue = "" | "cursor" | "claude-code-local-skills";

interface HooksListEntryResponse {
  cwd: string;
  hooks: NativeHookMetadata[];
  warnings: string[];
  errors: Array<{ path: string; message: string }>;
}

interface DetectedConnector {
  name: string;
  sessionCount: number;
  source: string;
}

interface MigrationImportFailure {
  itemType?: string;
  failureStage?: string;
  message?: string;
  source?: string | null;
}

interface MigrationImportTypeResult {
  itemType: string;
  successes: Array<{
    itemType?: string;
    source?: string | null;
    target?: string | null;
    title?: string | null;
  }>;
  failures: MigrationImportFailure[];
}

interface MigrationImportState {
  importId: string;
  status: "running" | "completed";
  results: MigrationImportTypeResult[];
}

const HOOK_EVENT_ORDER: string[] = [
  "sessionStart",
  "userPromptSubmit",
  "preModelRequest",
  "postModelRequest",
  "preToolUse",
  "permissionRequest",
  "postToolUse",
  "subagentStart",
  "subagentStop",
  "preCompact",
  "postCompact",
  "stop",
  "interrupt",
  "sessionEnd",
];

function buildRoleTemplate(roleName: string): string {
  const safeName = roleName.replace(/[^a-zA-Z0-9_-]/g, "_") || "custom_specialist";
  return [
    `name = "${safeName}"`,
    `description = "Specialist subagent for focused implementation and verification."`,
    `developer_instructions = """`,
    `Inspect the assigned task and surrounding code carefully before making edits.`,
    `Keep changes bounded, run verification checks, and report concrete file paths and findings.`,
    `"""`,
    ``,
    `[codey]`,
    `context = "summary"`,
    `isolation = "none"`,
    `memory = "local"`,
    ``,
  ].join("\n");
}

function normalizeTomlFileName(raw: string): string {
  const trimmed = raw.trim().replace(/^.*[\\/]/, "");
  if (!trimmed || trimmed.includes("..")) return "";
  const base = trimmed.replace(/\.toml$/i, "").trim();
  if (!base) return "";
  return `${base}.toml`;
}

function stemFromFileName(raw: string): string {
  const cleaned = raw.trim().replace(/^.*[\\/]/, "").replace(/\.toml$/i, "");
  return cleaned.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err || "");
}

function roleScopeTone(scope: CodeyAgentRoleEntry["scope"]): "active" | "mint" | "accent" {
  switch (scope) {
    case "builtin":
      return "active";
    case "user":
      return "mint";
    case "project":
      return "accent";
  }
}

function hookTrustTone(
  trust: NativeHookMetadata["trustStatus"]
): "active" | "done" | "error" | "warn" {
  switch (trust) {
    case "managed":
      return "active";
    case "trusted":
      return "done";
    case "untrusted":
      return "error";
    case "modified":
      return "warn";
  }
}

function parseImportTypeResults(raw: unknown): MigrationImportTypeResult[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
    .map((entry) => ({
      itemType: typeof entry.itemType === "string" ? entry.itemType : "",
      successes: Array.isArray(entry.successes)
        ? (entry.successes as MigrationImportTypeResult["successes"])
        : [],
      failures: Array.isArray(entry.failures)
        ? (entry.failures as MigrationImportFailure[])
        : [],
    }));
}

function summarizeImportResults(results: MigrationImportTypeResult[]): {
  ok: number;
  fail: number;
  failures: MigrationImportFailure[];
} {
  let ok = 0;
  let fail = 0;
  const failures: MigrationImportFailure[] = [];
  for (const r of results) {
    ok += r.successes.length;
    fail += r.failures.length;
    for (const f of r.failures) {
      failures.push(f);
    }
  }
  return { ok, fail, failures };
}

function migrationItemKey(item: NativeExternalMigrationItem, idx: number): string {
  return `${item.itemType}::${item.cwd || "~"}::${item.description}::${idx}`;
}

export function AgentsHooksPage({
  projects,
  activeWorkspace,
  onNotify,
}: AgentsHooksPageProps) {
  const { t } = useI18n();

  const [activeTab, setActiveTab] = useState<AgentsTabId>("roles");

  const projectCwd = useMemo(
    () => (activeWorkspace || projects[0]?.cwd || "").trim() || null,
    [activeWorkspace, projects]
  );

  const cwds = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    const pushPath = (raw: string | undefined | null) => {
      const trimmed = String(raw || "").trim();
      const key = normalizePath(trimmed);
      if (!key || seen.has(key)) return;
      seen.add(key);
      list.push(trimmed);
    };
    pushPath(activeWorkspace);
    for (const p of projects) {
      pushPath(p.cwd);
    }
    return list;
  }, [activeWorkspace, projects]);

  const cwdsKey = useMemo(() => cwds.map(normalizePath).join("\n"), [cwds]);

  /* ---------------------------------------------------------------------- */
  /* Tab 1: Agent Roles                                                     */
  /* ---------------------------------------------------------------------- */

  const [roles, setRoles] = useState<CodeyAgentRoleEntry[]>([]);
  const [rolesLoading, setRolesLoading] = useState(true);
  const [rolesError, setRolesError] = useState<string | null>(null);
  const [selectedRoleKey, setSelectedRoleKey] = useState<string | null>(null);
  const [draftContent, setDraftContent] = useState("");
  const [savingRole, setSavingRole] = useState(false);
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [deletingRole, setDeletingRole] = useState(false);

  // Create new role inline panel state
  const [creatingRole, setCreatingRole] = useState(false);
  const [newFileName, setNewFileName] = useState("");
  const [newScope, setNewScope] = useState<"user" | "project">("user");
  const [newContent, setNewContent] = useState(() => buildRoleTemplate("custom_specialist"));
  const [newContentTouched, setNewContentTouched] = useState(false);

  const deleteTimerRef = useRef<number | null>(null);
  const rolesReqIdRef = useRef(0);

  const loadRoles = useCallback(
    async (preferKey?: string | null) => {
      const reqId = ++rolesReqIdRef.current;
      setRolesLoading(true);
      setRolesError(null);
      try {
        const list = await desktopBridge.listAgentRoles(projectCwd);
        if (reqId !== rolesReqIdRef.current) return;
        const safeList = Array.isArray(list) ? list : [];
        setRoles(safeList);
        setSelectedRoleKey((prev) => {
          const target = preferKey ?? prev;
          if (
            target &&
            safeList.some(
              (r) =>
                r.id === target ||
                normalizePath(r.path) === normalizePath(target)
            )
          ) {
            const match = safeList.find(
              (r) =>
                r.id === target ||
                normalizePath(r.path) === normalizePath(target)
            );
            return match ? match.id || match.path : null;
          }
          return safeList[0] ? safeList[0].id || safeList[0].path : null;
        });
      } catch (err) {
        if (reqId !== rolesReqIdRef.current) return;
        setRolesError(formatError(err));
      } finally {
        if (reqId === rolesReqIdRef.current) {
          setRolesLoading(false);
        }
      }
    },
    [projectCwd]
  );

  useEffect(() => {
    void loadRoles();
  }, [loadRoles]);

  useEffect(() => {
    return () => {
      if (deleteTimerRef.current !== null) {
        window.clearTimeout(deleteTimerRef.current);
      }
    };
  }, []);

  const selectedRole = useMemo(() => {
    if (!selectedRoleKey) return roles[0] ?? null;
    return (
      roles.find(
        (r) =>
          r.id === selectedRoleKey ||
          normalizePath(r.path) === normalizePath(selectedRoleKey)
      ) ??
      roles[0] ??
      null
    );
  }, [roles, selectedRoleKey]);

  useEffect(() => {
    setDraftContent(selectedRole?.content ?? "");
    setConfirmDeletePath(null);
  }, [selectedRole?.id, selectedRole?.path, selectedRole?.content]);

  const roleIsDirty = Boolean(
    selectedRole && !selectedRole.readOnly && draftContent !== selectedRole.content
  );

  const handleSaveExistingRole = useCallback(async () => {
    if (!selectedRole || selectedRole.readOnly || savingRole) return;
    setSavingRole(true);
    try {
      const saved = await desktopBridge.saveAgentRole({
        scope: selectedRole.scope === "project" ? "project" : "user",
        fileName: basename(selectedRole.path),
        content: draftContent,
        projectCwd: selectedRole.scope === "project" ? projectCwd : null,
      });
      await loadRoles(saved.id || saved.path);
      onNotify?.(t("agentsPage.savedRole"), "success");
    } catch (err) {
      onNotify?.(formatError(err), "error");
    } finally {
      setSavingRole(false);
    }
  }, [draftContent, loadRoles, onNotify, projectCwd, savingRole, selectedRole, t]);

  const handleDeleteRole = useCallback(async () => {
    if (!selectedRole || selectedRole.readOnly || selectedRole.scope === "builtin" || deletingRole) {
      return;
    }
    if (confirmDeletePath !== selectedRole.path) {
      setConfirmDeletePath(selectedRole.path);
      if (deleteTimerRef.current !== null) {
        window.clearTimeout(deleteTimerRef.current);
      }
      deleteTimerRef.current = window.setTimeout(() => {
        setConfirmDeletePath(null);
        deleteTimerRef.current = null;
      }, 4000);
      return;
    }

    setDeletingRole(true);
    try {
      await desktopBridge.deleteAgentRole(selectedRole.path);
      setConfirmDeletePath(null);
      await loadRoles(null);
    } catch (err) {
      onNotify?.(formatError(err), "error");
    } finally {
      setDeletingRole(false);
    }
  }, [confirmDeletePath, deletingRole, loadRoles, onNotify, selectedRole]);

  const openCreatePanel = useCallback(() => {
    setCreatingRole(true);
    setNewFileName("");
    setNewScope("user");
    setNewContent(buildRoleTemplate("custom_specialist"));
    setNewContentTouched(false);
  }, []);

  const handleNewFileNameChange = useCallback(
    (value: string) => {
      setNewFileName(value);
      if (!newContentTouched) {
        const stem = stemFromFileName(value);
        if (stem) {
          setNewContent(buildRoleTemplate(stem));
        }
      }
    },
    [newContentTouched]
  );

  const handleCreateRoleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (savingRole) return;
      const fileName = normalizeTomlFileName(newFileName);
      if (!fileName || fileName === ".toml") return;
      setSavingRole(true);
      try {
        const saved = await desktopBridge.saveAgentRole({
          scope: newScope,
          fileName,
          content: newContent,
          projectCwd: newScope === "project" ? projectCwd : null,
        });
        setCreatingRole(false);
        await loadRoles(saved.id || saved.path);
        onNotify?.(t("agentsPage.savedRole"), "success");
      } catch (err) {
        onNotify?.(formatError(err), "error");
      } finally {
        setSavingRole(false);
      }
    },
    [loadRoles, newContent, newFileName, newScope, onNotify, projectCwd, savingRole, t]
  );

  /* ---------------------------------------------------------------------- */
  /* Tab 2: Lifecycle Hooks                                                 */
  /* ---------------------------------------------------------------------- */

  const [hooks, setHooks] = useState<NativeHookMetadata[]>([]);
  const [hookWarnings, setHookWarnings] = useState<string[]>([]);
  const [hookErrors, setHookErrors] = useState<Array<{ path: string; message: string }>>([]);
  const [hooksLoading, setHooksLoading] = useState(false);
  const [hooksLoadedOnce, setHooksLoadedOnce] = useState(false);
  const [hooksFetchError, setHooksFetchError] = useState<string | null>(null);
  const hooksReqIdRef = useRef(0);

  const loadHooks = useCallback(async () => {
    const reqId = ++hooksReqIdRef.current;
    setHooksLoading(true);
    setHooksFetchError(null);
    try {
      const res = await nativeRpc<{ data: HooksListEntryResponse[] }>("hooks/list", {
        cwds,
      });
      if (reqId !== hooksReqIdRef.current) return;

      const hookMap = new Map<string, NativeHookMetadata>();
      const warnSet = new Set<string>();
      const errMap = new Map<string, { path: string; message: string }>();

      for (const entry of res?.data || []) {
        for (const h of entry.hooks || []) {
          const dedupeKey = `${h.key}::${normalizePath(h.sourcePath)}`;
          if (!hookMap.has(dedupeKey)) {
            hookMap.set(dedupeKey, h);
          }
        }
        for (const w of entry.warnings || []) {
          if (w) warnSet.add(w);
        }
        for (const e of entry.errors || []) {
          errMap.set(`${e.path}::${e.message}`, e);
        }
      }

      setHooks([...hookMap.values()]);
      setHookWarnings([...warnSet]);
      setHookErrors([...errMap.values()]);
      setHooksLoadedOnce(true);
    } catch (err) {
      if (reqId !== hooksReqIdRef.current) return;
      setHooksFetchError(formatError(err));
    } finally {
      if (reqId === hooksReqIdRef.current) {
        setHooksLoading(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwdsKey]);

  const hooksLastCwdsRef = useRef<string | null>(null);

  useEffect(() => {
    if (activeTab === "hooks" && hooksLastCwdsRef.current !== cwdsKey) {
      hooksLastCwdsRef.current = cwdsKey;
      void loadHooks();
    }
  }, [activeTab, cwdsKey, loadHooks]);

  const groupedHooks = useMemo(() => {
    const map = new Map<string, NativeHookMetadata[]>();
    for (const h of hooks) {
      const ev = h.eventName || "unknown";
      const list = map.get(ev) || [];
      list.push(h);
      map.set(ev, list);
    }
    return [...map.entries()].sort(([a], [b]) => {
      const ia = HOOK_EVENT_ORDER.indexOf(a);
      const ib = HOOK_EVENT_ORDER.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
  }, [hooks]);

  /* ---------------------------------------------------------------------- */
  /* Tab 3: Claude / Cursor Migration                                       */
  /* ---------------------------------------------------------------------- */

  const [migrationSource, setMigrationSource] = useState<MigrationSourceValue>("");
  const [migrationItems, setMigrationItems] = useState<NativeExternalMigrationItem[]>([]);
  const [connectors, setConnectors] = useState<DetectedConnector[]>([]);
  const [selectedItemKeys, setSelectedItemKeys] = useState<Record<string, boolean>>({});
  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState<string | null>(null);
  const [hasScanned, setHasScanned] = useState(false);

  const [importing, setImporting] = useState(false);
  const [importState, setImportState] = useState<MigrationImportState | null>(null);

  const activeImportIdRef = useRef<string | null>(null);
  const bufferedImportEventsRef = useRef<
    Map<string, { status: "running" | "completed"; results: MigrationImportTypeResult[] }>
  >(new Map());
  const detectReqIdRef = useRef(0);

  const handleImportNotification = useCallback(
    (importId: string, status: "running" | "completed", results: MigrationImportTypeResult[]) => {
      if (activeImportIdRef.current !== importId) {
        // Buffer briefly in case notification races ahead of the RPC response resolving
        const buf = bufferedImportEventsRef.current;
        buf.set(importId, { status, results });
        if (buf.size > 20) {
          const oldest = buf.keys().next().value;
          if (oldest) buf.delete(oldest);
        }
        return;
      }

      setImportState({ importId, status, results });
      if (status === "completed") {
        setImporting(false);
        const { ok, fail } = summarizeImportResults(results);
        onNotify?.(
          t("agentsPage.migrationDoneSummary", { ok, fail }),
          fail > 0 && ok === 0 ? "error" : "success"
        );
      }
    },
    [onNotify, t]
  );

  useEffect(() => {
    try {
      return desktopBridge.onNativeEvent((event) => {
        if (event.kind !== "notification" || !event.params) return;
        if (
          event.method !== "externalAgentConfig/import/progress" &&
          event.method !== "externalAgentConfig/import/completed"
        ) {
          return;
        }
        const importId =
          typeof event.params.importId === "string" ? event.params.importId : "";
        if (!importId) return;
        const results = parseImportTypeResults(event.params.itemTypeResults);
        const status =
          event.method === "externalAgentConfig/import/completed" ? "completed" : "running";
        handleImportNotification(importId, status, results);
      });
    } catch {
      return undefined;
    }
  }, [handleImportNotification]);

  const runDetect = useCallback(
    async (sourceOverride?: MigrationSourceValue) => {
      const reqId = ++detectReqIdRef.current;
      const src = sourceOverride !== undefined ? sourceOverride : migrationSource;
      setDetecting(true);
      setDetectError(null);
      try {
        const res = await nativeRpc<{
          items: NativeExternalMigrationItem[];
          connectors?: DetectedConnector[];
        }>("externalAgentConfig/detect", {
          includeHome: true,
          cwds,
          migrationSource: src || null,
        });
        if (reqId !== detectReqIdRef.current) return;

        const items = Array.isArray(res?.items) ? res.items : [];
        const detectedConnectors = Array.isArray(res?.connectors) ? res.connectors : [];
        setMigrationItems(items);
        setConnectors(detectedConnectors);

        const nextSelected: Record<string, boolean> = {};
        items.forEach((item, idx) => {
          nextSelected[migrationItemKey(item, idx)] = true;
        });
        setSelectedItemKeys(nextSelected);
        setHasScanned(true);
      } catch (err) {
        if (reqId !== detectReqIdRef.current) return;
        setDetectError(formatError(err));
      } finally {
        if (reqId === detectReqIdRef.current) {
          setDetecting(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cwdsKey, migrationSource]
  );

  const autoScannedRef = useRef(false);

  useEffect(() => {
    if (activeTab === "migration" && !autoScannedRef.current) {
      autoScannedRef.current = true;
      void runDetect();
    }
  }, [activeTab, runDetect]);

  const selectedMigrationItems = useMemo(
    () =>
      migrationItems.filter((item, idx) =>
        Boolean(selectedItemKeys[migrationItemKey(item, idx)])
      ),
    [migrationItems, selectedItemKeys]
  );

  const handleImportSelected = useCallback(async () => {
    if (importing || selectedMigrationItems.length === 0) return;
    setImporting(true);
    setDetectError(null);
    setImportState(null);
    activeImportIdRef.current = null;

    try {
      const res = await nativeRpc<{ importId: string }>("externalAgentConfig/import", {
        migrationItems: selectedMigrationItems,
        migrationSource: migrationSource || null,
      });
      const importId = res?.importId || "";
      if (!importId) {
        setImporting(false);
        return;
      }

      activeImportIdRef.current = importId;
      onNotify?.(t("agentsPage.migrationSuccess"), "info");

      const buffered = bufferedImportEventsRef.current.get(importId);
      if (buffered) {
        bufferedImportEventsRef.current.delete(importId);
        setImportState({ importId, status: buffered.status, results: buffered.results });
        if (buffered.status === "completed") {
          setImporting(false);
          const { ok, fail } = summarizeImportResults(buffered.results);
          onNotify?.(
            t("agentsPage.migrationDoneSummary", { ok, fail }),
            fail > 0 && ok === 0 ? "error" : "success"
          );
        }
      } else {
        setImportState({ importId, status: "running", results: [] });
      }
    } catch (err) {
      setImporting(false);
      setDetectError(formatError(err));
      onNotify?.(formatError(err), "error");
    }
  }, [importing, migrationSource, onNotify, selectedMigrationItems, t]);

  /* ---------------------------------------------------------------------- */
  /* Helpers for localized labels & file opening                            */
  /* ---------------------------------------------------------------------- */

  const handleOpenPath = useCallback(
    async (targetPath: string, revealOnly = false) => {
      try {
        await desktopBridge.openPathSafe(targetPath, revealOnly);
      } catch (err) {
        onNotify?.(formatError(err), "error");
      }
    },
    [onNotify]
  );

  const roleScopeLabel = useCallback(
    (scope: CodeyAgentRoleEntry["scope"]): string => {
      switch (scope) {
        case "builtin":
          return t("agentsPage.scopeBuiltin");
        case "user":
          return t("agentsPage.scopeUser");
        case "project":
          return t("agentsPage.scopeProject");
      }
    },
    [t]
  );

  const hookTrustLabel = useCallback(
    (trust: NativeHookMetadata["trustStatus"]): string => {
      switch (trust) {
        case "managed":
          return t("agentsPage.trustManaged");
        case "trusted":
          return t("agentsPage.trustTrusted");
        case "untrusted":
          return t("agentsPage.trustUntrusted");
        case "modified":
          return t("agentsPage.trustModified");
      }
    },
    [t]
  );

  const migrationItemTypeLabel = useCallback(
    (itemType: string): string => {
      switch (itemType) {
        case "SKILLS":
          return t("nav.skills");
        case "PLUGINS":
          return t("nav.plugins");
        case "MCP_SERVER_CONFIG":
          return t("nav.mcp");
        case "HOOKS":
          return t("agentsPage.tabHooks");
        case "SUBAGENTS":
          return t("agentsPage.tabRoles");
        case "COMMANDS":
          return t("codex.commandTitle");
        case "SESSIONS":
          return t("sidebar.history");
        case "MEMORY":
          return t("agentsPage.fieldMemory");
        case "AGENTS_MD":
          return "AGENTS.md";
        case "CONFIG":
          return "config.toml";
        default:
          return itemType;
      }
    },
    [t]
  );

  const handleHeaderRefresh = useCallback(() => {
    if (activeTab === "roles") {
      void loadRoles();
    } else if (activeTab === "hooks") {
      void loadHooks();
    } else {
      void runDetect();
    }
  }, [activeTab, loadHooks, loadRoles, runDetect]);

  const isRefreshingActive =
    (activeTab === "roles" && rolesLoading) ||
    (activeTab === "hooks" && hooksLoading) ||
    (activeTab === "migration" && detecting);

  const importSummary = useMemo(
    () => (importState ? summarizeImportResults(importState.results) : null),
    [importState]
  );

  /* ---------------------------------------------------------------------- */
  /* Render                                                                 */
  /* ---------------------------------------------------------------------- */

  return (
    <section className="cy-page" aria-label={t("agentsPage.title")}>
      {/* Header */}
      <header className="cy-page-header">
        <div className="cy-page-title-wrap">
          <div className="cy-page-icon" aria-hidden="true">
            <IconUsers size={19} />
          </div>
          <div className="cy-page-heading">
            <h1 className="cy-page-title">{t("agentsPage.title")}</h1>
            <p className="cy-page-subtitle">{t("agentsPage.subtitle")}</p>
          </div>
        </div>
        <div className="cy-page-actions">
          {activeTab === "roles" ? (
            <button
              type="button"
              className="cy-btn cy-btn-mint"
              onClick={openCreatePanel}
            >
              <IconPlus size={14} />
              <span>{t("agentsPage.newRole")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="cy-btn"
            onClick={handleHeaderRefresh}
            disabled={isRefreshingActive}
          >
            <IconRefresh size={14} className={cn(isRefreshingActive && "cy-spin")} />
            <span>{t("agentsPage.refresh")}</span>
          </button>
        </div>
      </header>

      {/* Top 3 Tabs */}
      <nav className="cy-page-tabs" role="tablist" aria-label={t("agentsPage.title")}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "roles"}
          className={cn("cy-page-tab", activeTab === "roles" && "is-active")}
          onClick={() => setActiveTab("roles")}
        >
          <IconBot size={14} />
          <span>{t("agentsPage.tabRoles")}</span>
          <span className="cy-page-tab-count">{roles.length}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "hooks"}
          className={cn("cy-page-tab", activeTab === "hooks" && "is-active")}
          onClick={() => setActiveTab("hooks")}
        >
          <IconZap size={14} />
          <span>{t("agentsPage.tabHooks")}</span>
          {hooksLoadedOnce ? (
            <span className="cy-page-tab-count">{hooks.length}</span>
          ) : null}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "migration"}
          className={cn("cy-page-tab", activeTab === "migration" && "is-active")}
          onClick={() => setActiveTab("migration")}
        >
          <IconDownload size={14} />
          <span>{t("agentsPage.tabMigration")}</span>
          {hasScanned && migrationItems.length > 0 ? (
            <span className="cy-page-tab-count">{migrationItems.length}</span>
          ) : null}
        </button>
      </nav>

      {/* ==================================================================== */}
      {/* TAB 1: AGENT ROLES                                                   */}
      {/* ==================================================================== */}
      {activeTab === "roles" ? (
        <div className="cy-page-split" role="tabpanel" aria-label={t("agentsPage.tabRoles")}>
          {/* Left Role List */}
          <div className="cy-page-list-col">
            <div className="cy-list-col-bar">
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                style={{ flex: 1 }}
                onClick={openCreatePanel}
              >
                <IconPlus size={13} />
                <span>{t("agentsPage.newRole")}</span>
              </button>
            </div>

            {rolesError ? (
              <div className="cy-alert" role="alert">
                <span className="cy-alert-inline">
                  <IconAlert size={14} />
                  <span>{rolesError}</span>
                </span>
              </div>
            ) : null}

            {rolesLoading && roles.length === 0 ? (
              <div className="cy-skeleton-stack">
                <div className="cy-skeleton cy-skeleton-row" />
                <div className="cy-skeleton cy-skeleton-row" />
                <div className="cy-skeleton cy-skeleton-row" />
              </div>
            ) : roles.length === 0 ? (
              <div className="cy-empty-card">
                <div className="cy-empty-icon">
                  <IconBot size={20} />
                </div>
                <p className="cy-empty-desc">{t("agentsPage.noRoles")}</p>
              </div>
            ) : (
              roles.map((role) => {
                const key = role.id || role.path;
                const isSelected =
                  !creatingRole &&
                  selectedRole !== null &&
                  (selectedRole.id === role.id ||
                    normalizePath(selectedRole.path) === normalizePath(role.path));

                return (
                  <button
                    key={key}
                    type="button"
                    className={cn("cy-card-item", isSelected && "is-selected")}
                    onClick={() => {
                      setCreatingRole(false);
                      setSelectedRoleKey(key);
                    }}
                  >
                    <div className="cy-card-item-top">
                      <div className="cy-card-item-title-wrap">
                        <div className="cy-card-item-title">
                          <span className="cy-truncate">
                            {role.name || basename(role.path)}
                          </span>
                        </div>
                        <span className="cy-card-item-slug">{basename(role.path)}</span>
                      </div>
                      <span className="cy-tag" data-tone={roleScopeTone(role.scope)}>
                        {roleScopeLabel(role.scope)}
                      </span>
                    </div>

                    {role.description ? (
                      <p className="cy-card-item-desc">{role.description}</p>
                    ) : null}

                    <div className="cy-card-item-meta">
                      {role.readOnly ? (
                        <span className="cy-tag" data-tone="idle">
                          {t("agentsPage.readOnlyBadge")}
                        </span>
                      ) : null}
                      {role.model ? (
                        <span className="cy-tag cy-mono">{role.model}</span>
                      ) : null}
                      {role.isolation ? (
                        <span className="cy-tag">{role.isolation}</span>
                      ) : null}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Right Role Detail / Create Panel */}
          <div className="cy-page-detail-col">
            {creatingRole ? (
              <form className="cy-card" onSubmit={(e) => void handleCreateRoleSubmit(e)}>
                <div className="cy-card-head">
                  <div className="cy-card-title-row">
                    <IconPlus size={16} />
                    <h2 className="cy-card-title">{t("agentsPage.createRoleTitle")}</h2>
                  </div>
                  <button
                    type="button"
                    className="cy-icon-btn"
                    onClick={() => setCreatingRole(false)}
                    aria-label={t("app.close")}
                  >
                    <IconX size={15} />
                  </button>
                </div>

                <div className="cy-role-create-grid">
                  <label className="cy-field">
                    <span className="cy-field-label">{t("agentsPage.roleNameLabel")}</span>
                    <input
                      type="text"
                      className="cy-input cy-mono"
                      value={newFileName}
                      onChange={(e) => handleNewFileNameChange(e.target.value)}
                      placeholder={t("agentsPage.roleFileNamePlaceholder")}
                      required
                      autoFocus
                    />
                  </label>

                  <div className="cy-field">
                    <span className="cy-field-label">{t("agentsPage.roleScopeLabel")}</span>
                    <div className="cy-scope-segment" role="group">
                      <button
                        type="button"
                        className={cn(
                          "cy-scope-seg-btn",
                          newScope === "user" && "is-active"
                        )}
                        onClick={() => setNewScope("user")}
                        aria-pressed={newScope === "user"}
                      >
                        {t("agentsPage.scopeUser")}
                      </button>
                      <button
                        type="button"
                        className={cn(
                          "cy-scope-seg-btn",
                          newScope === "project" && "is-active"
                        )}
                        onClick={() => setNewScope("project")}
                        disabled={!projectCwd}
                        aria-pressed={newScope === "project"}
                        title={projectCwd || undefined}
                      >
                        {t("agentsPage.scopeProject")}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="cy-field">
                  <span className="cy-field-label">{t("agentsPage.roleContentLabel")}</span>
                  <div className="cy-code-editor-shell">
                    <div className="cy-code-editor-bar">
                      <span className="cy-code-editor-file">
                        <IconFileCode size={13} />
                        <span>
                          {normalizeTomlFileName(newFileName) || "custom_specialist.toml"}
                        </span>
                      </span>
                      <span className="cy-tag" data-tone={roleScopeTone(newScope)}>
                        {roleScopeLabel(newScope)}
                      </span>
                    </div>
                    <textarea
                      className="cy-code-editor"
                      value={newContent}
                      onChange={(e) => {
                        setNewContentTouched(true);
                        setNewContent(e.target.value);
                      }}
                      spellCheck={false}
                      rows={14}
                      aria-label={t("agentsPage.roleContentLabel")}
                    />
                  </div>
                </div>

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button
                    type="button"
                    className="cy-btn"
                    onClick={() => setCreatingRole(false)}
                    disabled={savingRole}
                  >
                    {t("app.cancel")}
                  </button>
                  <button
                    type="submit"
                    className="cy-btn cy-btn-mint"
                    disabled={savingRole || !normalizeTomlFileName(newFileName)}
                  >
                    <IconSave size={14} />
                    <span>
                      {savingRole ? t("agentsPage.savingRole") : t("agentsPage.saveRole")}
                    </span>
                  </button>
                </div>
              </form>
            ) : !selectedRole ? (
              <div className="cy-empty-card">
                <div className="cy-empty-icon">
                  <IconBot size={22} />
                </div>
                <p className="cy-empty-desc">{t("agentsPage.selectRoleHint")}</p>
              </div>
            ) : (
              <>
                {/* Role Header Card */}
                <div className="cy-card">
                  <div className="cy-card-head">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="cy-card-title-row">
                        <h2 className="cy-card-title">
                          {selectedRole.name || basename(selectedRole.path)}
                        </h2>
                        <span
                          className="cy-tag"
                          data-tone={roleScopeTone(selectedRole.scope)}
                        >
                          {roleScopeLabel(selectedRole.scope)}
                        </span>
                        {selectedRole.readOnly ? (
                          <span className="cy-tag" data-tone="idle">
                            {t("agentsPage.readOnlyBadge")}
                          </span>
                        ) : null}
                      </div>
                      {selectedRole.description ? (
                        <p className="cy-card-subtitle">{selectedRole.description}</p>
                      ) : null}
                    </div>

                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm"
                        onClick={() => void handleOpenPath(selectedRole.path, false)}
                      >
                        <IconExternalLink size={12} />
                        <span>{t("agentsPage.openFile")}</span>
                      </button>
                      <button
                        type="button"
                        className="cy-icon-btn"
                        onClick={() => void handleOpenPath(selectedRole.path, true)}
                        title={t("skills.revealFile")}
                        aria-label={t("skills.revealFile")}
                      >
                        <IconFolderOpen size={14} />
                      </button>
                      {selectedRole.scope !== "builtin" && !selectedRole.readOnly ? (
                        <button
                          type="button"
                          className={cn(
                            "cy-btn cy-btn-sm",
                            confirmDeletePath === selectedRole.path
                              ? "cy-btn-danger"
                              : "cy-btn-ghost"
                          )}
                          onClick={() => void handleDeleteRole()}
                          disabled={deletingRole}
                        >
                          <IconTrash size={13} />
                          <span>
                            {confirmDeletePath === selectedRole.path
                              ? t("agentsPage.confirmDeleteRole")
                              : t("agentsPage.deleteRole")}
                          </span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {/* File Path */}
                  <div className="cy-skill-path-row">
                    <IconFile size={13} />
                    <span className="cy-skill-path-text">{selectedRole.path}</span>
                  </div>

                  {/* Structured Visual Capability Summary Chips */}
                  {selectedRole.model ||
                  selectedRole.effort ||
                  selectedRole.context ||
                  selectedRole.isolation ||
                  selectedRole.memory ||
                  selectedRole.tools?.length ||
                  selectedRole.disallowedTools?.length ||
                  selectedRole.skills?.length ||
                  selectedRole.checks?.length ? (
                    <div className="cy-role-meta-grid">
                      {selectedRole.model ? (
                        <div className="cy-role-meta-item">
                          <span className="cy-role-meta-label">
                            {t("agentsPage.fieldModel")}
                          </span>
                          <div className="cy-role-meta-values">
                            <span className="cy-tag cy-mono" data-tone="accent">
                              {selectedRole.model}
                            </span>
                          </div>
                        </div>
                      ) : null}

                      {selectedRole.effort ? (
                        <div className="cy-role-meta-item">
                          <span className="cy-role-meta-label">
                            {t("agentsPage.fieldEffort")}
                          </span>
                          <div className="cy-role-meta-values">
                            <span className="cy-tag" data-tone="active">
                              {selectedRole.effort}
                            </span>
                          </div>
                        </div>
                      ) : null}

                      {selectedRole.context ? (
                        <div className="cy-role-meta-item">
                          <span className="cy-role-meta-label">
                            {t("agentsPage.fieldContext")}
                          </span>
                          <div className="cy-role-meta-values">
                            <span className="cy-tag">{selectedRole.context}</span>
                          </div>
                        </div>
                      ) : null}

                      {selectedRole.isolation ? (
                        <div className="cy-role-meta-item">
                          <span className="cy-role-meta-label">
                            {t("agentsPage.fieldIsolation")}
                          </span>
                          <div className="cy-role-meta-values">
                            <span className="cy-tag" data-tone="mint">
                              {selectedRole.isolation}
                            </span>
                          </div>
                        </div>
                      ) : null}

                      {selectedRole.memory ? (
                        <div className="cy-role-meta-item">
                          <span className="cy-role-meta-label">
                            {t("agentsPage.fieldMemory")}
                          </span>
                          <div className="cy-role-meta-values">
                            <span className="cy-tag">{selectedRole.memory}</span>
                          </div>
                        </div>
                      ) : null}

                      {selectedRole.tools && selectedRole.tools.length > 0 ? (
                        <div className="cy-role-meta-item is-wide">
                          <span className="cy-role-meta-label">
                            {t("agentsPage.fieldTools")}
                          </span>
                          <div className="cy-role-meta-values">
                            {selectedRole.tools.map((tool) => (
                              <span key={tool} className="cy-tag cy-mono" data-tone="done">
                                {tool}
                              </span>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      {selectedRole.disallowedTools &&
                      selectedRole.disallowedTools.length > 0 ? (
                        <div className="cy-role-meta-item is-wide">
                          <span className="cy-role-meta-label">
                            {t("agentsPage.fieldDisallowed")}
                          </span>
                          <div className="cy-role-meta-values">
                            {selectedRole.disallowedTools.map((tool) => (
                              <span key={tool} className="cy-tag cy-mono" data-tone="error">
                                {tool}
                              </span>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      {selectedRole.skills && selectedRole.skills.length > 0 ? (
                        <div className="cy-role-meta-item is-wide">
                          <span className="cy-role-meta-label">
                            {t("agentsPage.fieldSkills")}
                          </span>
                          <div className="cy-role-meta-values">
                            {selectedRole.skills.map((skill) => (
                              <span key={skill} className="cy-tag" data-tone="mint">
                                {skill}
                              </span>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      {selectedRole.checks && selectedRole.checks.length > 0 ? (
                        <div className="cy-role-meta-item is-wide">
                          <span className="cy-role-meta-label">
                            {t("agentsPage.fieldChecks")}
                          </span>
                          <div className="cy-role-meta-values">
                            {selectedRole.checks.map((cmd, idx) => (
                              <span key={`${cmd}-${idx}`} className="cy-tag cy-mono">
                                {cmd}
                              </span>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {/* Monospace TOML Editor Card */}
                <div className="cy-card">
                  <div className="cy-card-head">
                    <h3 className="cy-card-section-label">
                      <IconFileCode size={14} />
                      <span>{t("agentsPage.roleContentLabel")}</span>
                    </h3>
                    {!selectedRole.readOnly ? (
                      <button
                        type="button"
                        className="cy-btn cy-btn-sm cy-btn-mint"
                        onClick={() => void handleSaveExistingRole()}
                        disabled={savingRole || !roleIsDirty}
                      >
                        <IconSave size={13} />
                        <span>
                          {savingRole
                            ? t("agentsPage.savingRole")
                            : t("agentsPage.saveRole")}
                        </span>
                      </button>
                    ) : null}
                  </div>

                  <div className="cy-code-editor-shell">
                    <div className="cy-code-editor-bar">
                      <span className="cy-code-editor-file">
                        <IconFileCode size={13} />
                        <span className="cy-truncate">{basename(selectedRole.path)}</span>
                        {roleIsDirty ? (
                          <span className="cy-dirty-dot" aria-hidden="true" />
                        ) : null}
                      </span>
                      {selectedRole.readOnly ? (
                        <span className="cy-tag" data-tone="idle">
                          {t("agentsPage.readOnlyBadge")}
                        </span>
                      ) : null}
                    </div>
                    <textarea
                      className="cy-code-editor"
                      value={draftContent}
                      readOnly={selectedRole.readOnly}
                      onChange={(e) => setDraftContent(e.target.value)}
                      onKeyDown={(e) => {
                        if (
                          !selectedRole.readOnly &&
                          (e.ctrlKey || e.metaKey) &&
                          e.key.toLowerCase() === "s"
                        ) {
                          e.preventDefault();
                          if (roleIsDirty && !savingRole) {
                            void handleSaveExistingRole();
                          }
                        }
                      }}
                      spellCheck={false}
                      rows={16}
                      aria-label={t("agentsPage.roleContentLabel")}
                    />
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}

      {/* ==================================================================== */}
      {/* TAB 2: LIFECYCLE HOOKS                                               */}
      {/* ==================================================================== */}
      {activeTab === "hooks" ? (
        <div className="cy-page-body" role="tabpanel" aria-label={t("agentsPage.tabHooks")}>
          {hooksFetchError ? (
            <div className="cy-alert" role="alert">
              <span className="cy-alert-inline">
                <IconAlert size={15} />
                <span>{hooksFetchError}</span>
              </span>
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                onClick={() => void loadHooks()}
              >
                {t("app.retry")}
              </button>
            </div>
          ) : null}

          {hookWarnings.length > 0 ? (
            <div className="cy-alert cy-alert-warn" role="status">
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {hookWarnings.map((warn, idx) => (
                  <span key={idx} className="cy-alert-inline">
                    <IconAlert size={14} />
                    <span>{warn}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {hookErrors.length > 0 ? (
            <div className="cy-alert" role="alert">
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <span className="cy-alert-inline">
                  <IconAlert size={14} />
                  <span>{t("skills.errorsTitle", { count: hookErrors.length })}</span>
                </span>
                {hookErrors.map((err, idx) => (
                  <div key={`${err.path}-${idx}`} className="cy-errors-row">
                    <span className="cy-mono">{err.path}</span>
                    <span>{err.message}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {hooksLoading && !hooksLoadedOnce ? (
            <div className="cy-skeleton-stack">
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
            </div>
          ) : groupedHooks.length === 0 ? (
            <div className="cy-empty-card">
              <div className="cy-empty-icon">
                <IconZap size={22} />
              </div>
              <p className="cy-empty-desc">{t("agentsPage.hooksEmpty")}</p>
            </div>
          ) : (
            <div className="cy-hooks-groups">
              {groupedHooks.map(([eventName, eventHooks]) => (
                <div key={eventName} className="cy-card">
                  <div className="cy-card-head">
                    <div className="cy-card-title-row">
                      <IconZap size={15} />
                      <h2 className="cy-card-title cy-mono">{eventName}</h2>
                      <span className="cy-tag cy-tabular" data-tone="mint">
                        {eventHooks.length}
                      </span>
                    </div>
                    <span className="cy-tag">{t("agentsPage.hooksEvent")}</span>
                  </div>

                  <div className="cy-hooks-list">
                    {eventHooks.map((hook) => (
                      <div key={`${hook.key}-${hook.sourcePath}`} className="cy-hook-row">
                        <div className="cy-hook-row-top">
                          <div className="cy-hook-row-left">
                            <span
                              className="cy-status-dot"
                              data-tone={hook.enabled ? "done" : "idle"}
                              title={
                                hook.enabled ? t("skills.enabled") : t("skills.disabled")
                              }
                            />
                            <span className="cy-tag">
                              <span>{t("agentsPage.hooksMatcher")}:</span>
                              <span className="cy-mono">{hook.matcher || "*"}</span>
                            </span>
                            <span className="cy-tag" data-tone="accent">
                              <span>{t("agentsPage.hooksSource")}:</span>
                              <span className="cy-mono">{hook.source}</span>
                            </span>
                            {hook.pluginId ? (
                              <span className="cy-tag" data-tone="active">
                                <IconPuzzle size={11} />
                                <span>{hook.pluginId}</span>
                              </span>
                            ) : null}
                          </div>

                          <div className="cy-hook-row-right">
                            <span className="cy-tag cy-tabular">
                              <IconClock size={11} />
                              <span>
                                {t("agentsPage.hooksTimeout", { sec: hook.timeoutSec })}
                              </span>
                            </span>
                            <span
                              className="cy-tag"
                              data-tone={hookTrustTone(hook.trustStatus)}
                              title={t("agentsPage.hooksTrust")}
                            >
                              <IconShield size={11} />
                              <span>{hookTrustLabel(hook.trustStatus)}</span>
                            </span>
                          </div>
                        </div>

                        {/* Handler Payload */}
                        <div
                          className="cy-hook-handler-box"
                          aria-label={t("agentsPage.hooksHandler")}
                        >
                          {hook.handlerType === "command" ? (
                            <>
                              <IconTerminal size={13} />
                              <span>{hook.command || ""}</span>
                              {hook.async ? (
                                <span className="cy-tag" data-tone="active">
                                  async
                                </span>
                              ) : null}
                            </>
                          ) : hook.handlerType === "mcpTool" ? (
                            <>
                              <IconPlug size={13} />
                              <span>
                                {hook.server || ""}:{hook.tool || ""}
                              </span>
                            </>
                          ) : (
                            <>
                              <IconBot size={13} />
                              <span>{hook.handlerType}</span>
                            </>
                          )}
                        </div>

                        {hook.statusMessage ? (
                          <p className="cy-hook-status-msg">{hook.statusMessage}</p>
                        ) : null}

                        {/* Source path click to open / reveal */}
                        <div className="cy-hook-footer">
                          <button
                            type="button"
                            className="cy-hook-source-btn"
                            onClick={() => void handleOpenPath(hook.sourcePath, false)}
                            title={t("agentsPage.openFile")}
                          >
                            <IconFile size={12} />
                            <span className="cy-truncate">{hook.sourcePath}</span>
                          </button>

                          <button
                            type="button"
                            className="cy-icon-btn"
                            style={{ width: 24, height: 24 }}
                            onClick={() => void handleOpenPath(hook.sourcePath, true)}
                            title={t("skills.revealFile")}
                            aria-label={t("skills.revealFile")}
                          >
                            <IconFolderOpen size={13} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {/* ==================================================================== */}
      {/* TAB 3: CLAUDE / CURSOR MIGRATION                                     */}
      {/* ==================================================================== */}
      {activeTab === "migration" ? (
        <div
          className="cy-page-body"
          role="tabpanel"
          aria-label={t("agentsPage.tabMigration")}
        >
          {/* Source Selector & Actions Card */}
          <div className="cy-card">
            <div className="cy-migration-bar">
              <label className="cy-field cy-migration-source-field">
                <span className="cy-field-label">
                  {t("agentsPage.migrationSourceLabel")}
                </span>
                <select
                  className="cy-select"
                  value={migrationSource}
                  disabled={detecting || importing}
                  onChange={(e) => {
                    const nextVal = e.target.value as MigrationSourceValue;
                    setMigrationSource(nextVal);
                    setImportState(null);
                    void runDetect(nextVal);
                  }}
                >
                  <option value="">{t("agentsPage.sourceClaude")}</option>
                  <option value="cursor">{t("agentsPage.sourceCursor")}</option>
                  <option value="claude-code-local-skills">
                    {t("agentsPage.sourceClaudeSkills")}
                  </option>
                </select>
              </label>

              <div className="cy-migration-actions">
                <button
                  type="button"
                  className="cy-btn"
                  onClick={() => void runDetect()}
                  disabled={detecting || importing}
                >
                  <IconSearch size={14} className={cn(detecting && "cy-spin")} />
                  <span>
                    {detecting ? t("agentsPage.detecting") : t("agentsPage.detectBtn")}
                  </span>
                </button>

                <button
                  type="button"
                  className="cy-btn cy-btn-mint"
                  onClick={() => void handleImportSelected()}
                  disabled={importing || detecting || selectedMigrationItems.length === 0}
                >
                  <IconDownload size={14} />
                  <span>
                    {importing
                      ? t("agentsPage.importing")
                      : t("agentsPage.importSelectedBtn", {
                          count: selectedMigrationItems.length,
                        })}
                  </span>
                </button>
              </div>
            </div>
            <p className="cy-card-subtitle" style={{ margin: 0 }}>
              {t("agentsPage.migrationSelectHint")}
            </p>
          </div>

          {detectError ? (
            <div className="cy-alert" role="alert">
              <span className="cy-alert-inline">
                <IconAlert size={15} />
                <span>{detectError}</span>
              </span>
            </div>
          ) : null}

          {/* Live Import Progress & Final Summary */}
          {importState && importSummary ? (
            <div className="cy-card cy-migration-progress-card" role="status">
              <div className="cy-card-head">
                <div className="cy-card-title-row">
                  {importState.status === "running" ? (
                    <IconRefresh size={15} className="cy-spin" />
                  ) : (
                    <IconCheck size={15} />
                  )}
                  <h3 className="cy-card-title">
                    {importState.status === "running"
                      ? t("agentsPage.importing")
                      : t("agentsPage.migrationDoneSummary", {
                          ok: importSummary.ok,
                          fail: importSummary.fail,
                        })}
                  </h3>
                </div>
                <span
                  className="cy-tag"
                  data-tone={
                    importState.status === "running"
                      ? "active"
                      : importSummary.fail > 0
                        ? "warn"
                        : "done"
                  }
                >
                  {importState.status === "running"
                    ? t("codex.running")
                    : t("codex.completed")}
                </span>
              </div>

              {importState.results.length > 0 ? (
                <div className="cy-migration-progress-rows">
                  {importState.results.map((res, idx) => (
                    <div
                      key={`${res.itemType}-${idx}`}
                      className="cy-migration-progress-row"
                    >
                      <span className="cy-tag" data-tone="accent">
                        {migrationItemTypeLabel(res.itemType)}
                      </span>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <span className="cy-tag cy-tabular" data-tone="done">
                          {t("codex.completed")} {res.successes.length}
                        </span>
                        {res.failures.length > 0 ? (
                          <span className="cy-tag cy-tabular" data-tone="error">
                            {t("codex.failed")} {res.failures.length}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {importSummary.failures.length > 0 ? (
                <div className="cy-alert" role="alert">
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {importSummary.failures.map((f, idx) => (
                      <div key={idx} className="cy-errors-row">
                        <span className="cy-mono">
                          {f.source || f.itemType || f.failureStage || ""}
                        </span>
                        <span>{f.message || ""}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Detected Migration Items Checkable List */}
          {detecting && !hasScanned ? (
            <div className="cy-skeleton-stack">
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
            </div>
          ) : migrationItems.length === 0 ? (
            <div className="cy-empty-card">
              <div className="cy-empty-icon">
                <IconDownload size={22} />
              </div>
              <p className="cy-empty-desc">{t("agentsPage.migrationEmpty")}</p>
            </div>
          ) : (
            <div className="cy-migration-list">
              {migrationItems.map((item, idx) => {
                const key = migrationItemKey(item, idx);
                const checked = Boolean(selectedItemKeys[key]);
                const details = item.details;
                const pluginCount = details?.plugins
                  ? details.plugins.reduce(
                      (sum, grp) => sum + (grp.pluginNames?.length || 0),
                      0
                    )
                  : 0;
                const breakdown: Array<{ id: string; label: string; count: number }> = [];
                if (details?.skills?.length) {
                  breakdown.push({
                    id: "skills",
                    label: t("nav.skills"),
                    count: details.skills.length,
                  });
                }
                if (pluginCount > 0) {
                  breakdown.push({
                    id: "plugins",
                    label: t("nav.plugins"),
                    count: pluginCount,
                  });
                }
                if (details?.mcpServers?.length) {
                  breakdown.push({
                    id: "mcp",
                    label: t("nav.mcp"),
                    count: details.mcpServers.length,
                  });
                }
                if (details?.hooks?.length) {
                  breakdown.push({
                    id: "hooks",
                    label: t("agentsPage.tabHooks"),
                    count: details.hooks.length,
                  });
                }
                if (details?.subagents?.length) {
                  breakdown.push({
                    id: "subagents",
                    label: t("agentsPage.tabRoles"),
                    count: details.subagents.length,
                  });
                }
                if (details?.commands?.length) {
                  breakdown.push({
                    id: "commands",
                    label: t("codex.commandTitle"),
                    count: details.commands.length,
                  });
                }
                if (details?.sessions?.length) {
                  breakdown.push({
                    id: "sessions",
                    label: t("sidebar.history"),
                    count: details.sessions.length,
                  });
                }
                if (details?.memory?.length) {
                  breakdown.push({
                    id: "memory",
                    label: t("agentsPage.fieldMemory"),
                    count: details.memory.length,
                  });
                }

                return (
                  <label
                    key={key}
                    className={cn("cy-migration-item", checked && "is-checked")}
                  >
                    <input
                      type="checkbox"
                      className="cy-migration-checkbox"
                      checked={checked}
                      disabled={importing}
                      onChange={() =>
                        setSelectedItemKeys((prev) => ({
                          ...prev,
                          [key]: !prev[key],
                        }))
                      }
                    />
                    <div className="cy-migration-item-body">
                      <div className="cy-migration-item-top">
                        <span
                          className="cy-tag"
                          data-tone="accent"
                          title={item.itemType}
                        >
                          {migrationItemTypeLabel(item.itemType)}
                        </span>
                        <span className="cy-tag cy-mono" title={item.cwd || undefined}>
                          <IconFolder size={11} />
                          <span className="cy-truncate" style={{ maxWidth: 360 }}>
                            {item.cwd || t("agentsPage.scopeHome")}
                          </span>
                        </span>
                      </div>

                      <p className="cy-migration-desc">{item.description}</p>

                      {breakdown.length > 0 ? (
                        <div className="cy-migration-breakdown">
                          {breakdown.map((b) => (
                            <span key={b.id} className="cy-tag cy-tabular" data-tone="mint">
                              <span>{b.label}</span>
                              <span>· {b.count}</span>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </label>
                );
              })}
            </div>
          )}

          {/* Detected Remote Connectors */}
          {connectors.length > 0 ? (
            <div className="cy-card">
              <div className="cy-card-head">
                <h3 className="cy-card-section-label">
                  <IconPlug size={14} />
                  <span>{t("agentsPage.migrationConnectors")}</span>
                  <span className="cy-tag cy-tabular">{connectors.length}</span>
                </h3>
              </div>

              <div className="cy-connectors-grid">
                {connectors.map((conn, idx) => (
                  <div
                    key={`${conn.name}-${conn.source}-${idx}`}
                    className="cy-connector-card"
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                      <span className="cy-card-item-title cy-truncate">{conn.name}</span>
                      <span className="cy-card-item-slug">{conn.source}</span>
                    </div>
                    <span className="cy-tag cy-tabular" data-tone="active">
                      <IconHistory size={11} />
                      <span>{conn.sessionCount}</span>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
