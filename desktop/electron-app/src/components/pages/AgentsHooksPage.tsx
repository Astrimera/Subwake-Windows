import { useDeleteConfirmation } from "./useDeleteConfirmation";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  SubwakeAgentRoleEntry,
  LocalProject,
  StatusTone,
  V1Decision,
  V1Model,
  V1Role,
  V1CliStatusSnapshot,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import type { ShowReferences } from "../ExtensionUsageDialog";
import { modelLabel } from "../../lib/modelSelection";
import { basename, cn, normalizePath } from "../../lib/format";
import { desktopBridge, hasDesktopBridge } from "../../lib/ipc";
import { v1Api } from "../../lib/v1Client";
import { CustomSelect } from "../CustomSelect";
import { CliWorkersPanel, type StartCliChatOptions } from "./CliWorkersPanel";
import { GlobalRules } from "./GlobalRules";
import { useLocalRoleFiles } from "./useLocalRoleFiles";
import {
  IconAlert,
  IconBook,
  IconBot,
  IconCheck,
  IconCpu,
  IconDownload,
  IconExternalLink,
  IconFileCode,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconSave,
  IconSearch,
  IconShield,
  IconTerminal,
  IconTrash,
  IconUsers,
  IconWrench,
  IconX,
} from "../Icons";

export interface AgentsHooksPageProps {
  projects: LocalProject[];
  activeWorkspace: string;
  onShowReferences?: ShowReferences;
  focusRoleRequest?: { id: string; nonce: number } | null;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
  v1Models?: V1Model[];
  v1RefreshNonce?: number;
  liveCliTurns?: Record<string, V1CliStatusSnapshot>;
  onStartCliChat?: (opts: StartCliChatOptions) => Promise<void> | void;
  onOpenChat?: (chatId: string) => void;
  onCancelRun?: (runId: string) => Promise<void> | void;
}

type AgentsTabId = "v1Roles" | "cliWorkers" | "localToml" | "rules";

interface PendingRoleImport {
  file: string;
  role: V1Role;
  changed?: boolean;
  modelAliases: Record<string, string>;
  repreviewing: boolean;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err || "");
}

function isConflictError(err: unknown): boolean {
  const msg = formatError(err).toLowerCase();
  return (
    msg.includes("409") ||
    msg.includes("conflict") ||
    msg.includes("referenced") ||
    msg.includes("in use")
  );
}

function decisionTone(d: V1Decision): StatusTone {
  switch (d) {
    case "allow":
      return "done";
    case "deny":
      return "error";
    case "ask":
    default:
      return "warn";
  }
}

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
    `[subwake]`,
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

function roleScopeTone(scope: SubwakeAgentRoleEntry["scope"]): "active" | "mint" | "accent" {
  switch (scope) {
    case "builtin":
      return "active";
    case "user":
      return "mint";
    case "project":
      return "accent";
  }
}

export function AgentsHooksPage({
  projects,
  activeWorkspace,
  onShowReferences,
  focusRoleRequest,
  onNotify,
  v1Models,
  v1RefreshNonce,
  liveCliTurns,
  onStartCliChat,
  onOpenChat,
  onCancelRun,
}: AgentsHooksPageProps) {
  const { t, locale } = useI18n();

  const [activeTab, setActiveTab] = useState<AgentsTabId>("v1Roles");
  const [searchQuery, setSearchQuery] = useState("");
  const [cliConnectedCount, setCliConnectedCount] = useState<number | null>(null);

  /* ---------------------------------------------------------------------- */
  /* Tab 1: Rust v1 Roles (Primary)                                         */
  /* ---------------------------------------------------------------------- */

  const [roles, setRoles] = useState<V1Role[]>([]);
  const [rolesLoading, setRolesLoading] = useState(true);
  const [rolesError, setRolesError] = useState<string | null>(null);
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  useEffect(() => {
    if (!focusRoleRequest) return;
    setSearchQuery("");
    setActiveTab("v1Roles");
    setSelectedRoleId(focusRoleRequest.id);
  }, [focusRoleRequest]);

  const [fallbackModels, setFallbackModels] = useState<V1Model[]>([]);
  const availableModels = useMemo(
    () => (v1Models && v1Models.length > 0 ? v1Models : fallbackModels),
    [v1Models, fallbackModels]
  );

  // Import Preview -> Model Alias Mapping -> Commit state
  const [importingPreview, setImportingPreview] = useState(false);
  const [committingImport, setCommittingImport] = useState(false);
  const [pendingImport, setPendingImport] = useState<PendingRoleImport | null>(null);

  // 2-step delete with 409 conflict display
  const { pending: confirmDeleteRoleId, confirm: confirmDelete, clear: clearDelete } = useDeleteConfirmation();
  const [deletingRoleId, setDeletingRoleId] = useState<string | null>(null);
  const [deleteBlockedError, setDeleteBlockedError] = useState<string | null>(null);

  const v1RolesReqIdRef = useRef(0);

  const loadV1Roles = useCallback(async (preferId?: string | null) => {
    if (!hasDesktopBridge()) {
      setRolesLoading(false);
      return;
    }
    const reqId = ++v1RolesReqIdRef.current;
    setRolesLoading(true);
    setRolesError(null);
    try {
      const res = await v1Api.listRoles();
      if (reqId !== v1RolesReqIdRef.current) return;
      const list = Array.isArray(res?.roles)
        ? [...res.roles].sort((a, b) => a.name.localeCompare(b.name))
        : [];
      setRoles(list);
      setSelectedRoleId((prev) => {
        const target = preferId ?? prev;
        if (target && list.some((r) => r.id === target)) return target;
        return list[0]?.id ?? null;
      });
    } catch (err) {
      if (reqId !== v1RolesReqIdRef.current) return;
      setRolesError(formatError(err));
    } finally {
      if (reqId === v1RolesReqIdRef.current) {
        setRolesLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadV1Roles();
  }, [loadV1Roles, v1RefreshNonce]);

  useEffect(() => {
    if (v1Models && v1Models.length > 0) return;
    if (!hasDesktopBridge()) return;
    void v1Api
      .listModels()
      .then((res) => {
        if (Array.isArray(res?.models)) setFallbackModels(res.models);
      })
      .catch(() => {});
  }, [v1Models, v1RefreshNonce]);

  const modelNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of availableModels) {
      map.set(m.id, modelLabel(m));
    }
    return map;
  }, [availableModels]);

  const filteredRoles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return roles;
    return roles.filter((r) => {
      const modelLabel = r.model_id ? modelNameById.get(r.model_id) || r.model_id : "";
      const hay = [
        r.id,
        r.name,
        r.description,
        r.model_hint || "",
        modelLabel,
        r.effort || "",
        ...(r.skills || []),
        ...(r.tools || []),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [roles, searchQuery, modelNameById]);

  const selectedV1Role = useMemo(() => {
    if (filteredRoles.length === 0) return null;
    if (selectedRoleId) {
      const exact = filteredRoles.find((r) => r.id === selectedRoleId);
      if (exact) return exact;
    }
    return filteredRoles[0] ?? null;
  }, [filteredRoles, selectedRoleId]);

  useEffect(() => {
    clearDelete();
    setDeleteBlockedError(null);
  }, [selectedV1Role?.id, activeTab, clearDelete]);

  const decisionLabel = useCallback(
    (d: V1Decision): string => {
      switch (d) {
        case "allow":
          return t("v1.permAllow");
        case "deny":
          return t("v1.permDeny");
        case "ask":
        default:
          return t("v1.permAsk");
      }
    },
    [t]
  );

  const handleStartRoleImport = useCallback(async (source?: string) => {
    if (importingPreview || committingImport) return;
    try {
      const picked = source ? { canceled: false, path: source } : await desktopBridge.pickSingleFile({
        title: t("v1.rolesImportBtn"),
        filters: [{ name: "Role Files", extensions: ["toml", "md"] }],
      });
      if (picked.canceled || !picked.path) return;
      const file = picked.path.trim();
      setImportingPreview(true);
      const previewRole = await v1Api.importRole({ file, preview: true });
      const initialAliases: Record<string, string> = {};
      if (previewRole.model_hint && previewRole.model_id) {
        initialAliases[previewRole.model_hint] = previewRole.model_id;
      }
      setPendingImport({
        file,
        role: previewRole,
        modelAliases: initialAliases,
        repreviewing: false,
      });
      setActiveTab("v1Roles");
    } catch (err) {
      onNotify?.(formatError(err), "error");
    } finally {
      setImportingPreview(false);
    }
  }, [committingImport, importingPreview, onNotify, t]);

  const handlePreviewModelAliasChange = useCallback(
    async (hint: string, nextModelId: string) => {
      if (!pendingImport || pendingImport.repreviewing || committingImport) return;
      const nextAliases: Record<string, string> = { ...pendingImport.modelAliases };
      if (nextModelId) {
        nextAliases[hint] = nextModelId;
      } else {
        delete nextAliases[hint];
      }
      const reviewing = { ...pendingImport, modelAliases: nextAliases, repreviewing: true };
      setPendingImport(reviewing);
      try {
        const updated = await v1Api.importRole({
          file: pendingImport.file,
          ...(Object.keys(nextAliases).length > 0
            ? { model_aliases: nextAliases }
            : {}),
          preview: true,
        });
        setPendingImport((prev) =>
          prev === reviewing
            ? { ...prev, role: updated, modelAliases: nextAliases, repreviewing: false }
            : prev
        );
      } catch (err) {
        onNotify?.(formatError(err), "error");
        setPendingImport((prev) => prev === reviewing ? pendingImport : prev);
      }
    },
    [committingImport, onNotify, pendingImport]
  );

  const handleConfirmRoleImport = useCallback(async () => {
    if (!pendingImport?.role.preview_digest || committingImport || pendingImport.repreviewing) return;
    setCommittingImport(true);
    try {
      const hasAliases = Object.keys(pendingImport.modelAliases).length > 0;
      const created = await v1Api.importRole({
        file: pendingImport.file,
        expected_digest: pendingImport.role.preview_digest,
        ...(hasAliases ? { model_aliases: pendingImport.modelAliases } : {}),
        preview: false,
      });
      if (created.preview_digest) {
        const modelAliases = created.model_hint && created.model_id
          ? { [created.model_hint]: created.model_id } : {};
        setPendingImport({ ...pendingImport, role: created, modelAliases, changed: true });
        return;
      }
      setPendingImport(null);
      setSearchQuery("");
      await loadV1Roles(created?.id ?? null);
      onNotify?.(`${t("agentsPage.savedRole")}: ${created.name}`, "success");
    } catch (err) {
      onNotify?.(formatError(err), "error");
    } finally {
      setCommittingImport(false);
    }
  }, [committingImport, loadV1Roles, onNotify, pendingImport, t]);

  const handleDeleteV1Role = useCallback(
    async (role: V1Role) => {
      if (deletingRoleId) return;
      setDeleteBlockedError(null);

      setDeletingRoleId(role.id);
      try {
        await v1Api.deleteRole(role.id);
        await loadV1Roles(null);
        onNotify?.(`${t("agentsPage.deleteRole")}: ${role.name}`, "success");
      } catch (err) {
        if (await onShowReferences?.("roles", role.id, role.name)) return;
        const msg = isConflictError(err) ? t("v1.rolesDeleteBlocked") : formatError(err);
        setDeleteBlockedError(msg);
        onNotify?.(msg, "error");
      } finally {
        setDeletingRoleId(null);
      }
    },
    [deletingRoleId, loadV1Roles, onNotify, onShowReferences, t]
  );

  /* ---------------------------------------------------------------------- */
  /* Tab 2: Local TOML Files Editor (Optional Secondary Viewer/Editor)      */
  /* ---------------------------------------------------------------------- */

  const projectCwd = useMemo(
    () => (activeWorkspace || (projects.length === 1 ? projects[0].cwd : "") || "").trim() || null,
    [activeWorkspace, projects]
  );

  const {
    localLoading, localError, localRoles, loadLocalRoles, savingLocal, setSelectedLocalKey,
    selectedLocalRole, confirmDeleteLocalPath, handleDeleteLocalRole, handleSaveLocalRole,
    draftContent, setDraftContent, localIsDirty, drafts, conflict, discardLocalEdit, mutate, diskContent,
  } = useLocalRoleFiles(activeTab === "localToml", projectCwd, onNotify);
  const [creatingLocal, setCreatingLocal] = useState(false);
  const [createRoot, setCreateRoot] = useState<string | null>(null);
  const [newFileName, setNewFileName] = useState("");
  const [newScope, setNewScope] = useState<"user" | "project">("user");
  const [newContent, setNewContent] = useState(() => buildRoleTemplate("custom_specialist"));
  const [newContentTouched, setNewContentTouched] = useState(false);
  const invalidRoot = newScope === "project" && (!createRoot || createRoot !== projectCwd);
  const createFile = normalizeTomlFileName(newFileName);
  const validFile = /^[a-zA-Z0-9_-]{1,64}\.toml$/.test(createFile);
  const createTouched = !!newFileName || newContentTouched;

  function resetCreation() {
    setCreatingLocal(false);
    setNewFileName("");
    setNewScope("user");
    setNewContent(buildRoleTemplate("custom_specialist"));
    setNewContentTouched(false);
    setCreateRoot(null);
  }

  async function handleCreateLocalSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (invalidRoot || !validFile) return;
    if (await mutate(() => desktopBridge.saveAgentRole({
      scope: newScope,
      fileName: createFile,
      content: newContent,
      projectCwd: newScope === "project" ? createRoot : null,
    }))) resetCreation();
  }

  const roleScopeLabel = useCallback(
    (scope: SubwakeAgentRoleEntry["scope"]): string => {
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

  const renderRoleMetaGrid = (role: V1Role) => {
    const resolvedModelName = role.model_id
      ? modelNameById.get(role.model_id) || role.model_id
      : null;

    return (
      <div className="cy-role-meta-grid">
        {/* Model Binding */}
        <div className="cy-role-meta-item">
          <span className="cy-role-meta-label">{t("agentsPage.fieldModel")}</span>
          <div className="cy-role-meta-values">
            {resolvedModelName ? (
              <span className="cy-tag" data-tone="mint" title={role.model_id || undefined}>
                <IconCpu size={11} />
                <span>{resolvedModelName}</span>
              </span>
            ) : (
              <span className="cy-tag" data-tone={role.model_hint ? "warn" : "idle"}>
                {t("models.unset")}
              </span>
            )}
            {role.model_hint ? (
              <span className="cy-tag cy-mono" title={role.model_hint}>
                hint: {role.model_hint}
              </span>
            ) : null}
          </div>
        </div>

        {/* Effort */}
        <div className="cy-role-meta-item">
          <span className="cy-role-meta-label">{t("agentsPage.fieldEffort")}</span>
          <div className="cy-role-meta-values">
            <span className="cy-tag" data-tone={role.effort ? "accent" : "idle"}>
              {role.effort || t("chat.effortDefault")}
            </span>
          </div>
        </div>

        {/* Permissions */}
        <div className="cy-role-meta-item is-wide">
          <span className="cy-role-meta-label">{t("chat.permissionsLabel")}</span>
          <div className="cy-role-meta-values">
            <span className="cy-tag" data-tone={decisionTone(role.permissions.write)}>
              {t("v1.permWrite")}: {decisionLabel(role.permissions.write)}
            </span>
            <span className="cy-tag" data-tone={decisionTone(role.permissions.shell)}>
              {t("v1.permShell")}: {decisionLabel(role.permissions.shell)}
            </span>
            <span className="cy-tag" data-tone={decisionTone(role.permissions.mcp)}>
              {t("v1.permMcp")}: {decisionLabel(role.permissions.mcp)}
            </span>
          </div>
        </div>

        {/* Allowed Tools */}
        {role.tools && role.tools.length > 0 ? (
          <div className="cy-role-meta-item is-wide">
            <span className="cy-role-meta-label">{t("agentsPage.fieldTools")}</span>
            <div className="cy-role-meta-values">
              {role.tools.map((tool) => (
                <span key={tool} className="cy-tag cy-mono" data-tone="mint">
                  <IconWrench size={10} />
                  <span>{tool}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {/* Disallowed Tools */}
        {role.disallowed_tools && role.disallowed_tools.length > 0 ? (
          <div className="cy-role-meta-item is-wide">
            <span className="cy-role-meta-label">{t("agentsPage.fieldDisallowed")}</span>
            <div className="cy-role-meta-values">
              {role.disallowed_tools.map((tool) => (
                <span key={tool} className="cy-tag cy-mono" data-tone="error">
                  {tool}
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {/* Skills */}
        {role.skills && role.skills.length > 0 ? (
          <div className="cy-role-meta-item">
            <span className="cy-role-meta-label">{t("agentsPage.fieldSkills")}</span>
            <div className="cy-role-meta-values">
              {role.skills.map((sk) => (
                <span key={sk} className="cy-tag" data-tone="accent">
                  <IconBook size={10} />
                  <span>{sk}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {/* MCP Servers */}
        {role.mcp_servers && role.mcp_servers.length > 0 ? (
          <div className="cy-role-meta-item">
            <span className="cy-role-meta-label">{t("nav.mcp")}</span>
            <div className="cy-role-meta-values">
              {role.mcp_servers.map((srv) => (
                <span key={srv} className="cy-tag" data-tone="active">
                  <IconPlug size={10} />
                  <span>{srv}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {/* Completion Checks */}
        {role.completion_checks && role.completion_checks.length > 0 ? (
          <div className="cy-role-meta-item is-wide">
            <span className="cy-role-meta-label">{t("agentsPage.fieldChecks")}</span>
            <div className="cy-role-meta-values">
              {role.completion_checks.map((cmd, idx) => (
                <span key={`${cmd}-${idx}`} className="cy-tag cy-mono">
                  <IconTerminal size={10} />
                  <span>{cmd}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    );
  };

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

        {activeTab !== "rules" && <div className="cy-page-actions">
          <button
            type="button"
            className="cy-btn cy-btn-mint"
            disabled={importingPreview || committingImport}
            onClick={() => void handleStartRoleImport()}
          >
            {importingPreview ? (
              <IconRefresh size={14} className="cy-spin" />
            ) : (
              <IconDownload size={14} />
            )}
            <span>{t("v1.rolesImportBtn")}</span>
          </button>

          {activeTab === "localToml" ? (
            <button
              type="button"
              className="cy-btn"
              disabled={creatingLocal || savingLocal}
              onClick={() => {
                if (!createTouched) setCreateRoot(projectCwd);
                setCreatingLocal(true);
              }}
            >
              <IconPlus size={14} />
              <span>{t(createTouched ? "agentsPage.resumeRole" : "agentsPage.newRole")}</span>
            </button>
          ) : null}

          <button
            type="button"
            className="cy-btn cy-btn-icon"
            disabled={activeTab === "v1Roles" ? rolesLoading : localLoading || savingLocal}
            title={t("agentsPage.refresh")}
            aria-label={t("agentsPage.refresh")}
            onClick={() => {
              if (activeTab === "v1Roles") void loadV1Roles();
              else void loadLocalRoles();
            }}
          >
            <IconRefresh
              size={14}
              className={cn(
                (activeTab === "v1Roles" ? rolesLoading : localLoading) && "cy-spin"
              )}
            />
          </button>
        </div>}
      </header>

      {/* Top Tabs */}
      <div className="cy-page-tabs" role="tablist" aria-label={t("agentsPage.title")}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "v1Roles"}
          className={cn("cy-page-tab", activeTab === "v1Roles" && "is-active")}
          onClick={() => setActiveTab("v1Roles")}
        >
          <IconBot size={14} />
          <span>{t("agentsPage.tabRoles")}</span>
          <span className="cy-page-tab-count">{roles.length}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "cliWorkers"}
          className={cn("cy-page-tab", activeTab === "cliWorkers" && "is-active")}
          onClick={() => setActiveTab("cliWorkers")}
        >
          <IconTerminal size={14} />
          <span>{t("settings.navCli")}</span>
          {cliConnectedCount !== null ? (
            <span className="cy-page-tab-count">{cliConnectedCount}</span>
          ) : null}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "localToml"}
          className={cn("cy-page-tab", activeTab === "localToml" && "is-active")}
          onClick={() => setActiveTab("localToml")}
        >
          <IconFileCode size={14} />
          <span>TOML</span>
          {localRoles.length > 0 ? (
            <span className="cy-page-tab-count">{localRoles.length}</span>
          ) : null}
        </button>
        <button type="button" role="tab" aria-selected={activeTab === "rules"}
          className={cn("cy-page-tab", activeTab === "rules" && "is-active")}
          onClick={() => setActiveTab("rules")}>
          <IconShield size={14} />
          <span>{locale === "zh-CN" ? "命令与钩子" : "Commands & hooks"}</span>
        </button>
      </div>

      <GlobalRules active={activeTab === "rules"}/>

      {/* Role Import Preview Card (Step 1 -> Model Alias Mapping -> Step 2 Commit) */}
      {pendingImport && activeTab === "v1Roles" ? (
        <div className="cy-v1-inline-drawer">
          <section
            className="cy-card cy-v1-preview-card"
            aria-label={t("v1.rolesPreviewTitle")}
          >
            <div className="cy-card-head">
              <div className="cy-v1-preview-head-copy">
                <div className="cy-card-title-row">
                  <span className="cy-tag" data-tone="mint">
                    <IconShield size={11} />
                    <span>{t("v1.rolesPreviewTitle")}</span>
                  </span>
                  <h2 className="cy-card-title">{pendingImport.role.name}</h2>
                  {pendingImport.repreviewing ? (
                    <IconRefresh size={13} className="cy-spin" />
                  ) : null}
                </div>
                {pendingImport.role.description ? (
                  <p className="cy-card-subtitle">{pendingImport.role.description}</p>
                ) : null}
                <div className="cy-v1-preview-path cy-mono" title={pendingImport.file}>
                  {pendingImport.file}
                </div>
              </div>

              <div className="cy-v1-preview-actions">
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={committingImport}
                  onClick={() => setPendingImport(null)}
                >
                  {t("v1.extPreviewCancel")}
                </button>
                <button
                  type="button"
                  className="cy-btn cy-btn-mint cy-btn-sm"
                  disabled={committingImport || pendingImport.repreviewing || !pendingImport.role.preview_digest}
                  onClick={() => void handleConfirmRoleImport()}
                >
                  {committingImport ? (
                    <IconRefresh size={12} className="cy-spin" />
                  ) : (
                    <IconCheck size={12} />
                  )}
                  <span>{t(pendingImport.role.replaces_existing ? "agentsPage.updateRole" : "v1.extPreviewConfirm")}</span>
                </button>
              </div>
            </div>

            {/* Interactive Model Alias Mapping Dropdown when model_hint is present */}
            {pendingImport.changed && <div className="cy-alert" role="alert">{t("agentsPage.importChanged")}</div>}
            {!pendingImport.role.preview_digest && <div className="cy-alert" role="alert">{t("agentsPage.importRefresh")}</div>}
            {pendingImport.role.replaces_existing && <span className="cy-tag" data-tone="warn">{t("agentsPage.replaceExisting")}</span>}
            {pendingImport.role.model_hint ? (
              <div className="cy-v1-alias-picker-box">
                <div className="cy-v1-alias-picker-head">
                  <label
                    className="cy-field-label"
                    htmlFor="cy-v1-role-alias-select"
                  >
                    {t("v1.rolesModelAliasLabel", {
                      hint: pendingImport.role.model_hint,
                    })}
                  </label>
                  {pendingImport.role.model_id ? (
                    <span className="cy-tag" data-tone="done">
                      <IconCheck size={10} />
                      <span>
                        {modelNameById.get(pendingImport.role.model_id) ||
                          pendingImport.role.model_id}
                      </span>
                    </span>
                  ) : (
                    <span className="cy-tag" data-tone="warn">
                      {t("models.unset")}
                    </span>
                  )}
                </div>

                <CustomSelect
                  id="cy-v1-role-alias-select"
                  ariaLabel={t("v1.rolesSelectModel")}
                  value={
                    pendingImport.modelAliases[pendingImport.role.model_hint] ??
                    pendingImport.role.model_id ??
                    ""
                  }
                  disabled={pendingImport.repreviewing || committingImport}
                  options={[
                    { value: "", label: t("v1.rolesSelectModel") },
                    ...availableModels.map((m) => ({
                      value: m.id,
                      label: modelLabel(m, true),
                    })),
                  ]}
                  onChange={(val) =>
                    void handlePreviewModelAliasChange(
                      pendingImport.role.model_hint!,
                      val
                    )
                  }
                />
              </div>
            ) : null}

            {/* Parsed Role Metadata */}
            {renderRoleMetaGrid(pendingImport.role)}

            {/* Parsed Instructions */}
            {pendingImport.role.instructions ? (
              <div className="cy-v1-preview-section">
                <h3 className="cy-card-section-label">
                  <IconFileCode size={13} />
                  <span>{t("inspector.taskInstructions")}</span>
                </h3>
                <pre className="cy-v1-instruction-pre">
                  {pendingImport.role.instructions}
                </pre>
              </div>
            ) : null}

            {/* Preview Report Warnings */}
            {pendingImport.role.report && pendingImport.role.report.length > 0 ? (
              <div className="cy-alert cy-alert-warn" role="status">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <span className="cy-alert-inline">
                    <IconAlert size={14} />
                    <span>
                      {t("skills.errorsTitle", {
                        count: pendingImport.role.report.length,
                      })}
                    </span>
                  </span>
                  <div className="cy-errors-list">
                    {pendingImport.role.report.map((line, idx) => (
                      <div key={idx} className="cy-errors-row">
                        <span>{line}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* ================================================================ */}
      {/* TAB 1: Rust v1 Roles Master-Detail                               */}
      {/* ================================================================ */}
      {activeTab === "v1Roles" ? (
        <>
          {/* Search Toolbar */}
          <div className="cy-page-toolbar">
            <div className="cy-input-icon-wrap cy-page-search">
              <IconSearch size={14} className="cy-input-leading-icon" />
              <input
                type="text"
                className="cy-input cy-input-with-icon"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t("monitor.filterPlaceholder")}
                aria-label={t("monitor.filterPlaceholder")}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="cy-input-clear-btn"
                  onClick={() => setSearchQuery("")}
                  aria-label={t("app.close")}
                >
                  <IconX size={13} />
                </button>
              ) : null}
            </div>
          </div>

          {rolesError ? (
            <div className="cy-errors-banner">
              <div className="cy-alert" role="alert">
                <span className="cy-alert-inline">
                  <IconAlert size={15} />
                  <span>{rolesError}</span>
                </span>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  onClick={() => void loadV1Roles()}
                >
                  {t("app.retry")}
                </button>
              </div>
            </div>
          ) : null}

          <div className="cy-page-split">
            {/* Left List */}
            <div className="cy-page-list-col" role="list" aria-label={t("agentsPage.tabRoles")}>
              {rolesLoading && roles.length === 0 ? (
                <div className="cy-skeleton-stack">
                  <div className="cy-skeleton cy-skeleton-row" />
                  <div className="cy-skeleton cy-skeleton-row" />
                  <div className="cy-skeleton cy-skeleton-row" />
                </div>
              ) : filteredRoles.length === 0 && searchQuery.trim() ? (
                <div className="cy-empty-card">
                  <p className="cy-empty-desc">{t("agentsPage.noMatchingRoles")}</p>
                  <button type="button" className="cy-btn cy-btn-sm" onClick={() => setSearchQuery("")}>{t("common.clear")}</button>
                </div>
              ) : filteredRoles.length === 0 ? (
                <div className="cy-empty-card">
                  <div className="cy-empty-icon">
                    <IconBot size={20} />
                  </div>
                  <p className="cy-empty-desc">{t("agentsPage.noRoles")}</p>
                  <button
                    type="button"
                    className="cy-btn cy-btn-mint cy-btn-sm"
                    disabled={importingPreview}
                    onClick={() => void handleStartRoleImport()}
                  >
                    <IconDownload size={13} />
                    <span>{t("v1.rolesImportBtn")}</span>
                  </button>
                </div>
              ) : (
                filteredRoles.map((role) => {
                  const isSelected = selectedV1Role?.id === role.id;
                  const resolvedModel = role.model_id
                    ? modelNameById.get(role.model_id) || role.model_id
                    : null;

                  return (
                    <div
                      key={role.id}
                      role="listitem"
                      tabIndex={0}
                      className={cn("cy-card-item", isSelected && "is-selected")}
                      onClick={() => setSelectedRoleId(role.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedRoleId(role.id);
                        }
                      }}
                    >
                      <div className="cy-card-item-top">
                        <div className="cy-card-item-title-wrap">
                          <div className="cy-card-item-title">
                            <span className="cy-truncate">{role.name}</span>
                          </div>
                          <span className="cy-card-item-slug">{role.id}</span>
                        </div>
                      </div>

                      {role.description ? (
                        <p className="cy-card-item-desc">{role.description}</p>
                      ) : null}

                      <div className="cy-card-item-meta">
                        {resolvedModel ? (
                          <span className="cy-tag" data-tone="mint">
                            <IconCpu size={10} />
                            <span className="cy-truncate" style={{ maxWidth: 130 }}>
                              {resolvedModel}
                            </span>
                          </span>
                        ) : role.model_hint ? (
                          <span className="cy-tag cy-mono" data-tone="warn">
                            {role.model_hint}
                          </span>
                        ) : null}
                        {role.effort ? (
                          <span className="cy-tag" data-tone="accent">
                            {role.effort}
                          </span>
                        ) : null}
                        {role.skills.length > 0 ? (
                          <span className="cy-tag cy-tabular">
                            <IconBook size={10} />
                            <span>{role.skills.length}</span>
                          </span>
                        ) : null}
                        {role.completion_checks.length > 0 ? (
                          <span className="cy-tag cy-tabular">
                            <IconTerminal size={10} />
                            <span>{role.completion_checks.length}</span>
                          </span>
                        ) : null}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Right Detail */}
            <div className="cy-page-detail-col">
              {!selectedV1Role ? (
                <div className="cy-empty-card">
                  <div className="cy-empty-icon">
                    <IconBot size={22} />
                  </div>
                  <p className="cy-empty-desc">{t("agentsPage.selectRoleHint")}</p>
                </div>
              ) : (
                <>
                  {/* Hero Card */}
                  <div className="cy-card">
                    <div className="cy-card-head">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="cy-card-title-row">
                          <h2 className="cy-card-title">{selectedV1Role.name}</h2>
                          <span className="cy-tag cy-mono">{selectedV1Role.id}</span>
                        </div>
                        {selectedV1Role.description ? (
                          <p className="cy-card-subtitle">
                            {selectedV1Role.description}
                          </p>
                        ) : null}
                      </div>

                      <button
                        type="button"
                        className={cn(
                          "cy-btn cy-btn-sm",
                          confirmDeleteRoleId === selectedV1Role.id ? "cy-btn-danger" : ""
                        )}
                        disabled={deletingRoleId === selectedV1Role.id}
                        onClick={e => { if (confirmDelete(e, selectedV1Role.id)) void handleDeleteV1Role(selectedV1Role); }}
                      >
                        <IconTrash size={13} />
                        <span>
                          {confirmDeleteRoleId === selectedV1Role.id
                            ? t("agentsPage.confirmDeleteRole")
                            : t("agentsPage.deleteRole")}
                        </span>
                      </button>
                    </div>

                    {deleteBlockedError ? (
                      <div className="cy-alert" role="alert">
                        <span className="cy-alert-inline">
                          <IconAlert size={14} />
                          <span>{deleteBlockedError}</span>
                        </span>
                      </div>
                    ) : null}

                    {renderRoleMetaGrid(selectedV1Role)}
                  </div>

                  {/* Role Instructions */}
                  <div className="cy-card">
                    <div className="cy-card-head">
                      <h3 className="cy-card-section-label">
                        <IconFileCode size={14} />
                        <span>{t("inspector.taskInstructions")}</span>
                      </h3>
                    </div>
                    <pre className="cy-v1-instruction-pre cy-v1-instruction-tall">
                      {selectedV1Role.instructions?.trim() || t("inspector.notRecorded")}
                    </pre>
                  </div>

                  {/* Role Compatibility / Import Notes */}
                  {selectedV1Role.report && selectedV1Role.report.length > 0 ? (
                    <div className="cy-alert cy-alert-warn" role="status">
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <span className="cy-alert-inline">
                          <IconAlert size={14} />
                          <span>
                            {t("skills.errorsTitle", {
                              count: selectedV1Role.report.length,
                            })}
                          </span>
                        </span>
                        <div className="cy-errors-list">
                          {selectedV1Role.report.map((line, idx) => (
                            <div key={idx} className="cy-errors-row">
                              <span>{line}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </>
      ) : activeTab === "rules" ? null : activeTab === "cliWorkers" ? (
        /* ================================================================ */
        /* TAB 2: External Coding CLI / ACP Workers Hub                     */
        /* ================================================================ */
        <>
          <div className="cy-page-toolbar">
            <div className="cy-input-icon-wrap cy-page-search">
              <IconSearch size={14} className="cy-input-leading-icon" />
              <input
                type="text"
                className="cy-input cy-input-with-icon"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t("cli.searchHint")}
                aria-label={t("cli.search")}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="cy-input-clear-btn"
                  onClick={() => setSearchQuery("")}
                  aria-label={t("app.close")}
                >
                  <IconX size={13} />
                </button>
              ) : null}
            </div>
          </div>
          <div className="cy-cli-page-scroll">
            <div className="cy-cli-page-inner">
              <CliWorkersPanel
                searchQuery={searchQuery}
                onNotify={onNotify}
                refreshNonce={v1RefreshNonce}
                onCountChange={(connected) => setCliConnectedCount(connected)}
                projects={projects}
                liveCliTurns={liveCliTurns}
                onStartCliChat={onStartCliChat}
                onOpenChat={onOpenChat}
                onCancelRun={onCancelRun}
              />
            </div>
          </div>
        </>
      ) : (
        /* ================================================================ */
        /* TAB 3: Local TOML Viewer / Editor                                */
        /* ================================================================ */
        <div className="cy-page-split">
          <div className="cy-page-list-col" role="list" aria-label="TOML">
            {localError && (!conflict || creatingLocal) ? (
              <div className="cy-alert" role="alert">
                <span className="cy-alert-inline">
                  <IconAlert size={14} />
                  <span>{localError}</span>
                </span>
              </div>
            ) : null}

            {localLoading && localRoles.length === 0 ? (
              <div className="cy-skeleton-stack">
                <div className="cy-skeleton cy-skeleton-row" />
                <div className="cy-skeleton cy-skeleton-row" />
              </div>
            ) : localRoles.length === 0 ? (
              <div className="cy-empty-card">
                <div className="cy-empty-icon">
                  <IconFileCode size={20} />
                </div>
                <p className="cy-empty-desc">{t("agentsPage.noRoles")}</p>
              </div>
            ) : (
              localRoles.map((role) => {
                const key = normalizePath(role.path);
                const isSelected = selectedLocalRole && normalizePath(selectedLocalRole.path) === key;
                return (
                  <div
                    key={key}
                    role="listitem"
                    tabIndex={0}
                    className={cn("cy-card-item", isSelected && "is-selected")}
                    onClick={() => {
                      setCreatingLocal(false);
                      setSelectedLocalKey(key);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setCreatingLocal(false);
                        setSelectedLocalKey(key);
                      }
                    }}
                  >
                    <div className="cy-card-item-title">
                      <span className="cy-truncate">{role.name}</span>
                    </div>
                    {role.description ? (
                      <p className="cy-card-item-desc">{role.description}</p>
                    ) : null}
                    <div className="cy-card-item-meta">
                      {!!drafts[key] && <span className="cy-tag" data-tone="warn">{t("agentsPage.fileDraft")}</span>}
                      <span className="cy-tag" data-tone={roleScopeTone(role.scope)}>
                        {roleScopeLabel(role.scope)}
                      </span>
                      {role.readOnly ? (
                        <span className="cy-tag">{t("agentsPage.readOnlyBadge")}</span>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="cy-page-detail-col">
            {creatingLocal ? (
              <form className="cy-card" onSubmit={(e) => void handleCreateLocalSubmit(e)}>
                <div className="cy-card-head">
                  <h2 className="cy-card-title">{t("agentsPage.createRoleTitle")}</h2>
                  <button
                    type="button"
                    className="cy-icon-btn"
                    disabled={savingLocal}
                    onClick={() => setCreatingLocal(false)}
                    aria-label={t("app.close")}
                  >
                    <IconX size={14} />
                  </button>
                </div>

                <div className="cy-role-create-grid">
                  <div className="cy-field">
                    <label className="cy-field-label" htmlFor="cy-local-role-fname">
                      {t("agentsPage.roleNameLabel")}
                    </label>
                    <input
                      id="cy-local-role-fname"
                      type="text"
                      className="cy-input cy-mono"
                      value={newFileName}
                      disabled={savingLocal}
                      onChange={(e) => {
                        const v = e.target.value;
                        setNewFileName(v);
                        if (!newContentTouched) {
                          const stem = stemFromFileName(v);
                          if (stem) setNewContent(buildRoleTemplate(stem));
                        }
                      }}
                      placeholder={t("agentsPage.roleFileNamePlaceholder")}
                      required
                    />
                    {newFileName && !validFile && <span className="cy-field-hint" role="alert">{t("agentsPage.fileNameHint")}</span>}
                  </div>
                  <div className="cy-field">
                    <span className="cy-field-label">{t("agentsPage.roleScopeLabel")}</span>
                    <div className="cy-scope-segment">
                      <button
                        type="button"
                        className={cn("cy-scope-seg-btn", newScope === "user" && "is-active")}
                        disabled={savingLocal}
                        onClick={() => setNewScope("user")}
                      >
                        {t("agentsPage.scopeUser")}
                      </button>
                      <button
                        type="button"
                        className={cn(
                          "cy-scope-seg-btn",
                          newScope === "project" && "is-active"
                        )}
                        disabled={!projectCwd || savingLocal}
                        onClick={() => { setCreateRoot(projectCwd); setNewScope("project"); }}
                      >
                        {t("agentsPage.scopeProject")}
                      </button>
                    </div>
                    {newScope === "project" && <span className="cy-truncate cy-mono" title={createRoot ?? ""}>{createRoot}</span>}
                    {invalidRoot && <span role="alert">{t("agentsPage.fileProjectChanged")}</span>}
                  </div>
                </div>

                <div className="cy-field">
                  <label className="cy-field-label" htmlFor="cy-local-role-content">
                    {t("agentsPage.roleContentLabel")}
                  </label>
                  <textarea
                    id="cy-local-role-content"
                    className="cy-code-editor is-standalone"
                    disabled={savingLocal}
                    value={newContent}
                    onChange={(e) => {
                      setNewContent(e.target.value);
                      setNewContentTouched(true);
                    }}
                  />
                </div>

                <div className="cy-v1-form-footer">
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    disabled={savingLocal}
                    onClick={resetCreation}
                  >
                    {t(createTouched ? "agentsPage.discardFile" : "app.cancel")}
                  </button>
                  <button
                    type="submit"
                    className="cy-btn cy-btn-mint cy-btn-sm"
                    disabled={savingLocal || localLoading || !validFile || invalidRoot}
                  >
                    <IconSave size={13} />
                    <span>
                      {savingLocal ? t("agentsPage.savingRole") : t("agentsPage.saveRole")}
                    </span>
                  </button>
                </div>
              </form>
            ) : !selectedLocalRole ? (
              <div className="cy-empty-card">
                <div className="cy-empty-icon">
                  <IconFileCode size={22} />
                </div>
                <p className="cy-empty-desc">{t("agentsPage.selectRoleHint")}</p>
              </div>
            ) : (
              <div className="cy-card">
                <div className="cy-card-head">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="cy-card-title-row">
                      <h2 className="cy-card-title">{selectedLocalRole.name}</h2>
                      <span
                        className="cy-tag"
                        data-tone={roleScopeTone(selectedLocalRole.scope)}
                      >
                        {roleScopeLabel(selectedLocalRole.scope)}
                      </span>
                    </div>
                    {selectedLocalRole.description ? (
                      <p className="cy-card-subtitle">{selectedLocalRole.description}</p>
                    ) : null}
                  </div>
                  <div className="cy-v1-preview-actions">
                    <button type="button" className="cy-btn cy-btn-sm"
                      disabled={importingPreview || committingImport || localIsDirty || savingLocal || localLoading}
                      title={localIsDirty ? t("agentsPage.saveBeforePreview") : t("agentsPage.previewImport")}
                      onClick={() => void handleStartRoleImport(selectedLocalRole.path)}>
                      <IconDownload size={12} />
                      <span>{t("agentsPage.previewImport")}</span>
                    </button>
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      onClick={() =>
                        void desktopBridge.openPathSafe(selectedLocalRole.path, false)
                      }
                    >
                      <IconExternalLink size={12} />
                      <span>{t("agentsPage.openFile")}</span>
                    </button>
                    {!selectedLocalRole.readOnly && selectedLocalRole.scope !== "builtin" ? (
                      <button
                        type="button"
                        className={cn(
                          "cy-btn cy-btn-sm",
                          confirmDeleteLocalPath === selectedLocalRole.path
                            ? "cy-btn-danger"
                            : ""
                        )}
                        disabled={localIsDirty || savingLocal || localLoading}
                        onClick={e => void handleDeleteLocalRole(e)}
                      >
                        <IconTrash size={12} />
                        <span>
                          {confirmDeleteLocalPath === selectedLocalRole.path
                            ? t("agentsPage.confirmDeleteRole")
                            : t("agentsPage.deleteRole")}
                        </span>
                      </button>
                    ) : null}
                  </div>
                </div>

                {conflict && <>
                  <div className="cy-alert" role="alert">{t("agentsPage.fileChanged")}</div>
                  {diskContent !== undefined && <details key={selectedLocalRole.path}>
                    <summary className="cy-role-disk-toggle">{t("agentsPage.showSaved")}</summary>
                    <pre className="cy-role-disk cy-mono" tabIndex={0}>{diskContent}</pre>
                  </details>}
                </>}
                <div className="cy-code-editor-shell">
                  <div className="cy-code-editor-bar">
                    <span className="cy-code-editor-file">
                      {localIsDirty ? <span className="cy-dirty-dot" /> : null}
                      <span className="cy-truncate" title={selectedLocalRole.path}>{selectedLocalRole.path}</span>
                    </span>
                    {localIsDirty && <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm"
                      disabled={savingLocal || localLoading} onClick={discardLocalEdit}>
                      {t("agentsPage.discardFile")}
                    </button>}
                    {!selectedLocalRole.readOnly ? (
                      <button
                        type="button"
                        className="cy-btn cy-btn-mint cy-btn-sm"
                        disabled={!localIsDirty || savingLocal || localLoading || conflict}
                        onClick={() => void handleSaveLocalRole()}
                      >
                        <IconSave size={12} />
                        <span>
                          {savingLocal
                            ? t("agentsPage.savingRole")
                            : t("agentsPage.saveRole")}
                        </span>
                      </button>
                    ) : null}
                  </div>
                  <textarea
                    className="cy-code-editor"
                    value={draftContent}
                    readOnly={selectedLocalRole.readOnly || savingLocal}
                    aria-label={t("agentsPage.roleContentLabel")}
                    onKeyDown={event => {
                      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                        event.preventDefault();
                        void handleSaveLocalRole();
                      }
                    }}
                    onChange={(e) => setDraftContent(e.target.value)}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
