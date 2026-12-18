import { useDeleteConfirmation } from "./useDeleteConfirmation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  LocalProject,
  V1Capabilities,
  V1Project,
  V1ProjectContext,
  V1Skill,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import type { ShowReferences } from "../ExtensionUsageDialog";
import { basename, cn, normalizePath } from "../../lib/format";
import { desktopBridge } from "../../lib/ipc";
import { hasV1Feature, v1Api } from "../../lib/v1Client";
import { MarkdownContent } from "../MarkdownContent";
import { CustomSelect } from "../CustomSelect";
import {
  SubwakeMarkSmall,
  IconAlert,
  IconBook,
  IconChevronDown,
  IconChevronRight,
  IconDownload,
  IconExternalLink,
  IconFile,
  IconFileCode,
  IconFolder,
  IconFolderOpen,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconX,
  IconZap,
} from "../Icons";

export interface SkillsPageProps {
  projects: LocalProject[];
  activeWorkspace: string;
  v1Capabilities?: V1Capabilities | null;
  onUseSkillInSubwake: (skill: V1Skill, project?: V1Project) => void;
  onUseSkillInQuick: (skill: V1Skill, project?: V1Project) => void;
  importedSkillId?: string | null;
  onSkillLocated?: () => void;
  onOpenSkillImport?: () => void;
  onShowReferences?: ShowReferences;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
  v1RefreshNonce?: number;
}

type SkillSourceFilter = "all" | "installed" | "project";

interface UnifiedSkillItem {
  key: string;
  source: "installed" | "project";
  skill: V1Skill;
  projectTitle?: string;
}

interface ParsedSkillMarkdown {
  frontmatter: Array<{ key: string; value: string }>;
  body: string;
}

function parseSkillMarkdown(raw: string): ParsedSkillMarkdown {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) {
    return { frontmatter: [], body: normalized.trim() };
  }

  const fmRaw = match[1] || "";
  const body = (match[2] || "").trim();
  const frontmatter: Array<{ key: string; value: string }> = [];

  for (const line of fmRaw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const kv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1].trim();
    let value = kv[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    const lowerKey = key.toLowerCase();
    if (
      lowerKey === "name" ||
      lowerKey === "description" ||
      lowerKey === "short_description" ||
      lowerKey === "shortdescription"
    ) {
      continue;
    }
    if (value && value !== "|" && value !== ">") {
      frontmatter.push({ key, value });
    }
  }

  return { frontmatter, body };
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err || "");
}

function skillLocation(skill: V1Skill): string {
  return skill.root || skill.path || skill.directory || "";
}

function formatSkippedItem(
  entry: { path?: string; reason?: string } | string
): { path?: string; reason: string } {
  if (typeof entry === "string") {
    return { reason: entry };
  }
  return {
    path: entry.path,
    reason: entry.reason || entry.path || "",
  };
}

export function SkillsPage({
  projects,
  activeWorkspace,
  v1Capabilities,
  onUseSkillInSubwake,
  onUseSkillInQuick,
  importedSkillId,
  onSkillLocated,
  onOpenSkillImport,
  onShowReferences,
  onNotify,
  v1RefreshNonce,
}: SkillsPageProps) {
  const { t } = useI18n();
  const supportsSkillImport =
    !v1Capabilities || hasV1Feature(v1Capabilities, "skill_package_import");

  const [installedSkills, setInstalledSkills] = useState<V1Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);

  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const { pending: confirmDeleteId, confirm: confirmDelete, clear: clearDelete } = useDeleteConfirmation();
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Project Context state (AGENTS.md / AGENTS.override.md + .agents/skills)
  const [v1Projects, setV1Projects] = useState<V1Project[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [contextOpen, setContextOpen] = useState(false);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState<string | null>(null);
  const [projectContext, setProjectContext] = useState<V1ProjectContext | null>(null);
  const [expandedInstructions, setExpandedInstructions] = useState<Record<string, boolean>>({});

  // Fallback SKILL.md read when body is absent
  const [docError, setDocError] = useState("");
  const [fallbackDoc, setFallbackDoc] = useState<string | null>(null);
  const [docLoading, setDocLoading] = useState(false);

  const listReqIdRef = useRef(0);
  const contextReqIdRef = useRef(0);

  const loadCatalogAndProjects = useCallback(
    async (manual = false) => {
      const reqId = ++listReqIdRef.current;
      if (manual) {
        setRefreshing(true);
      } else {
        setLoading((prev) => prev || installedSkills.length === 0);
      }
      setFetchError(null);

      try {
        const [extRes, projRes] = await Promise.allSettled([
          v1Api.getExtensions(),
          v1Api.listProjects(),
        ]);
        if (reqId !== listReqIdRef.current) return;

        if (extRes.status === "fulfilled") {
          const nextSkills = Array.isArray(extRes.value?.skills)
            ? [...extRes.value.skills].sort((a, b) => a.name.localeCompare(b.name))
            : [];
          setInstalledSkills(nextSkills);
        } else {
          setFetchError(formatError(extRes.reason));
        }

        if (projRes.status === "fulfilled") {
          const list = Array.isArray(projRes.value?.projects)
            ? projRes.value.projects
            : [];
          setV1Projects(list);
          setSelectedProjectId((prev) => {
            if (prev && list.some((p) => p.id === prev)) return prev;
            const normWs = normalizePath(activeWorkspace);
            const matched = normWs
              ? list.find((p) => {
                  const root = normalizePath(p.root);
                  return root && (normWs === root || normWs.startsWith(`${root}/`));
                })
              : null;
            return matched?.id || list[0]?.id || "";
          });
        }
      } catch (err) {
        if (reqId !== listReqIdRef.current) return;
        setFetchError(formatError(err));
      } finally {
        if (reqId === listReqIdRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeWorkspace]
  );

  useEffect(() => {
    void loadCatalogAndProjects(false);
  }, [loadCatalogAndProjects, v1RefreshNonce]);

  // Also sync default selected project if activeWorkspace changes
  useEffect(() => {
    if (v1Projects.length === 0) return;
    const normWs = normalizePath(activeWorkspace);
    if (!normWs) return;
    const matched = v1Projects.find((p) => {
      const root = normalizePath(p.root);
      return root && (normWs === root || normWs.startsWith(`${root}/`));
    });
    if (matched) {
      setSelectedProjectId(matched.id);
    }
  }, [activeWorkspace, v1Projects]);

  const loadProjectContext = useCallback(async (projectId: string) => {
    const reqId = ++contextReqIdRef.current;
    if (!projectId) {
      setProjectContext(null);
      setContextError(null);
      setContextLoading(false);
      return;
    }
    setContextLoading(true);
    setContextError(null);
    try {
      const ctx = await v1Api.projectContext(projectId);
      if (reqId !== contextReqIdRef.current) return;
      setProjectContext(ctx);
      if (ctx?.instructions?.length === 1) {
        setExpandedInstructions({ [ctx.instructions[0].path]: true });
      }
    } catch (err) {
      if (reqId !== contextReqIdRef.current) return;
      setProjectContext(null);
      setContextError(formatError(err));
    } finally {
      if (reqId === contextReqIdRef.current) {
        setContextLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadProjectContext(selectedProjectId);
  }, [loadProjectContext, selectedProjectId, v1RefreshNonce]);

  const selectedProject = useMemo(
    () => v1Projects.find((p) => p.id === selectedProjectId) ?? null,
    [v1Projects, selectedProjectId]
  );

  const unifiedSkills = useMemo<UnifiedSkillItem[]>(() => {
    const list: UnifiedSkillItem[] = installedSkills.map((skill) => ({
      key: `installed:${skill.id}`,
      source: "installed",
      skill,
    }));
    const projSkills = projectContext?.skills || [];
    for (const skill of projSkills) {
      list.push({
        key: `project:${selectedProjectId}:${skill.id || skill.path || skill.name}`,
        source: "project",
        skill,
        projectTitle: selectedProject?.title || basename(selectedProject?.root),
      });
    }
    return list;
  }, [installedSkills, projectContext?.skills, selectedProject, selectedProjectId]);

  const searchMatchedSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return unifiedSkills;
    return unifiedSkills.filter(({ skill, projectTitle }) => {
      const hay = [
        skill.name,
        skill.id,
        skill.description,
        skill.directory || "",
        skill.path || "",
        projectTitle || "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [unifiedSkills, query]);

  const sourceCounts = useMemo(() => {
    let installed = 0;
    let project = 0;
    for (const item of searchMatchedSkills) {
      if (item.source === "installed") installed += 1;
      else project += 1;
    }
    return {
      all: searchMatchedSkills.length,
      installed,
      project,
    };
  }, [searchMatchedSkills]);

  const filteredSkills = useMemo(() => {
    if (sourceFilter === "all") return searchMatchedSkills;
    return searchMatchedSkills.filter((item) => item.source === sourceFilter);
  }, [searchMatchedSkills, sourceFilter]);

  const selectedItem = useMemo(() => {
    if (filteredSkills.length === 0) return null;
    if (selectedKey) {
      const match = filteredSkills.find((item) => item.key === selectedKey);
      if (match) return match;
    }
    return filteredSkills[0] ?? null;
  }, [filteredSkills, selectedKey]);

  const importedItemRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!importedSkillId || !installedSkills.some((skill) => skill.id === importedSkillId)) return;
    const targetKey = `installed:${importedSkillId}`;
    if (selectedKey !== targetKey || query || sourceFilter !== "all") {
      setQuery("");
      setSourceFilter("all");
      setSelectedKey(targetKey);
      return;
    }
    importedItemRef.current?.scrollIntoView({ block: "nearest" });
    onSkillLocated?.();
  }, [importedSkillId, installedSkills, selectedKey, query, sourceFilter, onSkillLocated]);

  // Reset confirm delete when switching selection
  useEffect(() => {
    clearDelete();
  }, [selectedItem?.key, clearDelete]);

  const selectedSkillId = selectedItem?.skill.id;
  const selectedSkillBody = selectedItem?.skill.body;
  const documentProject = selectedItem?.source === "project" ? selectedProjectId : undefined;
  const supportsDocument = hasV1Feature(v1Capabilities, "skill_document");
  useEffect(() => {
    let current = true;
    setFallbackDoc(null);
    setDocError("");
    setDocLoading(false);
    if (!selectedSkillId || selectedSkillBody || !supportsDocument) return;
    setDocLoading(true);
    void v1Api.skillDocument(selectedSkillId, documentProject)
      .then(({ body }) => { if (current) setFallbackDoc(body); })
      .catch((error) => { if (current) setDocError(formatError(error)); })
      .finally(() => { if (current) setDocLoading(false); });
    return () => { current = false; };
  }, [selectedSkillId, selectedSkillBody, documentProject, supportsDocument]);

  const rawDocContent = selectedItem?.skill.body || fallbackDoc || "";
  const parsedDoc = useMemo(() => {
    if (!rawDocContent.trim()) return null;
    return parseSkillMarkdown(rawDocContent);
  }, [rawDocContent]);

  const handleInstallSkill = useCallback(async () => {
    if (installing) return;
    try {
      const picked = await desktopBridge.pickFolder();
      if (picked.canceled || !picked.path) return;
      setInstalling(true);
      const created = await v1Api.addSkill(picked.path.trim());
      await loadCatalogAndProjects(true);
      if (created?.id) {
        setQuery("");
        setSourceFilter("all");
        setSelectedKey(`installed:${created.id}`);
      }
      onNotify?.(`${t("v1.extInstallSkill")}: ${created.name}`, "success");
    } catch (err) {
      onNotify?.(formatError(err), "error");
    } finally {
      setInstalling(false);
    }
  }, [installing, loadCatalogAndProjects, onNotify, t]);

  const handleDeleteSkill = useCallback(
    async (skill: V1Skill) => {
      if (deletingId) return;

      setDeletingId(skill.id);
      try {
        await v1Api.removeExtension("skills", skill.id);
        await loadCatalogAndProjects(true);
        onNotify?.(`${t("app.delete")}: ${skill.name}`, "success");
      } catch (err) {
        if (await onShowReferences?.("skills", skill.id, skill.name)) return;
        onNotify?.(formatError(err), "error");
      } finally {
        setDeletingId(null);
      }
    },
    [deletingId, loadCatalogAndProjects, onNotify, onShowReferences, t]
  );

  const handleOpenPath = useCallback(
    async (targetPath: string, revealOnly: boolean) => {
      if (!targetPath) return;
      try {
        await desktopBridge.openPathSafe(targetPath, revealOnly);
      } catch (err) {
        onNotify?.(formatError(err), "error");
      }
    },
    [onNotify]
  );

  const handleRefreshAll = useCallback(async () => {
    await Promise.all([
      loadCatalogAndProjects(true),
      selectedProjectId ? loadProjectContext(selectedProjectId) : Promise.resolve(),
    ]);
  }, [loadCatalogAndProjects, loadProjectContext, selectedProjectId]);

  const projectInstructionCount = projectContext?.instructions?.length || 0;
  const projectSkillCount = projectContext?.skills?.length || 0;
  const projectSkipped = useMemo(
    () => (projectContext?.skipped || []).map(formatSkippedItem),
    [projectContext?.skipped]
  );

  return (
    <section className="cy-page" aria-label={t("skills.title")}>
      {/* Page Header */}
      <header className="cy-page-header">
        <div className="cy-page-title-wrap">
          <div className="cy-page-icon" aria-hidden="true">
            <IconBook size={19} />
          </div>
          <div className="cy-page-heading">
            <h1 className="cy-page-title">{t("skills.title")}</h1>
            <p className="cy-page-subtitle">{t("skills.subtitle")}</p>
          </div>
        </div>
        <div className="cy-page-actions">
          <button
            type="button"
            className="cy-btn cy-btn-mint"
            onClick={() => {
              if (supportsSkillImport && onOpenSkillImport) {
                onOpenSkillImport();
              } else {
                void handleInstallSkill();
              }
            }}
            disabled={installing}
          >
            <IconDownload size={14} />
            <span>{t("v1.harnessSkillImportBtn")}</span>
          </button>
          <button
            type="button"
            className="cy-btn cy-btn-icon"
            onClick={() => void handleRefreshAll()}
            disabled={refreshing || loading}
            title={t("skills.refresh")}
            aria-label={t("skills.refresh")}
          >
            <IconRefresh size={14} className={cn((refreshing || loading) && "cy-spin")} />
          </button>
        </div>
      </header>

      {/* Search & Source Filter Toolbar */}
      <div className="cy-page-toolbar">
        <div className="cy-input-icon-wrap cy-page-search">
          <IconSearch size={14} className="cy-input-leading-icon" />
          <input
            type="text"
            className="cy-input cy-input-with-icon"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("skills.searchPlaceholder")}
            aria-label={t("skills.searchPlaceholder")}
          />
          {query ? (
            <button
              type="button"
              className="cy-input-clear-btn"
              onClick={() => setQuery("")}
              aria-label={t("app.close")}
            >
              <IconX size={13} />
            </button>
          ) : null}
        </div>

        <div className="cy-page-filter-pills" role="group" aria-label={t("skills.scopeAll")}>
          {(
            [
              { id: "all", label: t("skills.scopeAll"), count: sourceCounts.all },
              { id: "installed", label: t("skills.scopeUser"), count: sourceCounts.installed },
              { id: "project", label: t("skills.scopeRepo"), count: sourceCounts.project },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={cn("cy-filter-pill", sourceFilter === opt.id && "is-active")}
              onClick={() => setSourceFilter(opt.id)}
              aria-pressed={sourceFilter === opt.id}
            >
              <span>{opt.label}</span>
              <span className="cy-filter-pill-count">{opt.count}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Collapsible Project Rules & Local Skills Panel (GET /projects/{id}/context) */}
      <div className="cy-roots-bar cy-v1-context-bar">
        <button
          type="button"
          className="cy-roots-toggle"
          onClick={() => setContextOpen((v) => !v)}
          aria-expanded={contextOpen}
        >
          <span className="cy-roots-toggle-left">
            {contextOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
            <IconFolder size={14} />
            <span>{t("v1.extProjectContext")}</span>
            <span className="cy-tag cy-tabular" data-tone={projectInstructionCount > 0 ? "mint" : undefined}>
              AGENTS.md · {projectInstructionCount}
            </span>
            <span className="cy-tag cy-tabular" data-tone={projectSkillCount > 0 ? "accent" : undefined}>
              .agents/skills · {projectSkillCount}
            </span>
            {projectSkipped.length > 0 ? (
              <span className="cy-tag cy-tabular" data-tone="warn">
                <IconAlert size={11} />
                <span>{projectSkipped.length}</span>
              </span>
            ) : null}
          </span>
          <span className="cy-tag" data-tone={contextOpen ? "mint" : undefined}>
            {contextOpen ? t("app.collapse") : t("app.expand")}
          </span>
        </button>

        <div className="cy-accordion-body" data-open={contextOpen ? "true" : "false"}>
          <div className="cy-accordion-inner">
            <div className="cy-roots-panel cy-v1-context-panel">
              <div className="cy-v1-context-head">
                <div className="cy-v1-context-picker">
                  <label className="cy-field-label" htmlFor="cy-skill-project-select">
                    {t("sidebar.projects")}
                  </label>
                  <CustomSelect
                    id="cy-skill-project-select"
                    className="cy-v1-project-select"
                    ariaLabel={t("sidebar.projects")}
                    value={selectedProjectId}
                    disabled={v1Projects.length === 0}
                    options={
                      v1Projects.length === 0
                        ? [{ value: "", label: t("sidebar.emptyProjects") }]
                        : v1Projects.map((proj) => ({
                            value: proj.id,
                            label: `${proj.title || basename(proj.root)} — ${proj.root}`,
                          }))
                    }
                    onChange={(val) => setSelectedProjectId(val)}
                  />
                </div>

                {selectedProject ? (
                  <button
                    type="button"
                    className="cy-btn cy-btn-sm"
                    onClick={() => void loadProjectContext(selectedProject.id)}
                    disabled={contextLoading}
                  >
                    <IconRefresh size={12} className={cn(contextLoading && "cy-spin")} />
                    <span>{t("skills.refresh")}</span>
                  </button>
                ) : null}
              </div>

              {contextError ? (
                <div className="cy-alert" role="alert">
                  <span className="cy-alert-inline">
                    <IconAlert size={14} />
                    <span>{contextError}</span>
                  </span>
                </div>
              ) : null}

              {contextLoading && !projectContext ? (
                <div className="cy-skeleton-stack">
                  <div className="cy-skeleton" style={{ height: 34, borderRadius: 8 }} />
                </div>
              ) : selectedProject ? (
                <div className="cy-v1-context-grid">
                  {/* Instructions (AGENTS.override.md / AGENTS.md) */}
                  <div className="cy-v1-context-col">
                    <div className="cy-v1-context-col-head">
                      <IconFileCode size={13} />
                      <span>AGENTS.md / AGENTS.override.md</span>
                      <span className="cy-tag cy-tabular">{projectInstructionCount}</span>
                    </div>

                    {projectInstructionCount === 0 ? (
                      <p className="cy-roots-hint">{t("v1.extNoInstructions")}</p>
                    ) : (
                      <div className="cy-v1-instruction-list">
                        {projectContext!.instructions.map((inst) => {
                          const isExpanded = Boolean(expandedInstructions[inst.path]);
                          return (
                            <div key={inst.path} className="cy-v1-instruction-card">
                              <div className="cy-v1-instruction-head">
                                <button
                                  type="button"
                                  className="cy-v1-instruction-toggle"
                                  aria-expanded={isExpanded}
                                  onClick={() =>
                                    setExpandedInstructions((prev) => ({
                                      ...prev,
                                      [inst.path]: !prev[inst.path],
                                    }))
                                  }
                                >
                                  {isExpanded ? (
                                    <IconChevronDown size={13} />
                                  ) : (
                                    <IconChevronRight size={13} />
                                  )}
                                  <span className="cy-mono cy-truncate" title={inst.path}>
                                    {inst.path}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="cy-icon-btn"
                                  title={t("skills.openFile")}
                                  aria-label={t("skills.openFile")}
                                  onClick={() => void handleOpenPath(inst.path, false)}
                                >
                                  <IconExternalLink size={12} />
                                </button>
                              </div>

                              <div
                                className="cy-accordion-body"
                                data-open={isExpanded ? "true" : "false"}
                              >
                                <div className="cy-accordion-inner">
                                  <pre className="cy-v1-instruction-pre">{inst.text}</pre>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Project-Scoped Skills (.agents/skills) */}
                  <div className="cy-v1-context-col">
                    <div className="cy-v1-context-col-head">
                      <IconBook size={13} />
                      <span>.agents/skills</span>
                      <span className="cy-tag cy-tabular">{projectSkillCount}</span>
                    </div>

                    {projectSkillCount === 0 ? (
                      <p className="cy-roots-hint">{t("skills.noSkills")}</p>
                    ) : (
                      <div className="cy-roots-chips">
                        {projectContext!.skills.map((ps) => {
                          const itemKey = `project:${selectedProjectId}:${ps.id || ps.path || ps.name}`;
                          const isSelected = selectedItem?.key === itemKey;
                          return (
                            <button
                              key={itemKey}
                              type="button"
                              className={cn(
                                "cy-v1-project-skill-chip",
                                isSelected && "is-selected"
                              )}
                              onClick={() => {
                                setQuery("");
                                setSourceFilter("all");
                                setSelectedKey(itemKey);
                              }}
                              title={ps.description || ps.path || ps.name}
                            >
                              <IconBook size={12} />
                              <span>{ps.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              ) : null}

              {/* Skipped Warnings */}
              {projectSkipped.length > 0 ? (
                <div className="cy-alert cy-alert-warn" role="status">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <span className="cy-alert-inline">
                      <IconAlert size={14} />
                      <span>{t("skills.errorsTitle", { count: projectSkipped.length })}</span>
                    </span>
                    <div className="cy-errors-list">
                      {projectSkipped.map((item, idx) => (
                        <div key={`${item.path || item.reason}-${idx}`} className="cy-errors-row">
                          {item.path ? (
                            <span className="cy-mono" style={{ opacity: 0.9 }}>
                              {item.path}
                            </span>
                          ) : null}
                          <span>{item.reason}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {/* Fetch Error Banner */}
      {fetchError ? (
        <div className="cy-errors-banner">
          <div className="cy-alert" role="alert">
            <span className="cy-alert-inline">
              <IconAlert size={15} />
              <span>{fetchError}</span>
            </span>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => void loadCatalogAndProjects(true)}
            >
              {t("app.retry")}
            </button>
          </div>
        </div>
      ) : null}

      {/* Main Split Master-Detail Body */}
      <div className="cy-page-split">
        {/* Left Master List */}
        <div className="cy-page-list-col" role="list" aria-label={t("skills.title")}>
          {loading && unifiedSkills.length === 0 ? (
            <div className="cy-skeleton-stack">
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
            </div>
          ) : filteredSkills.length === 0 && (query.trim() || sourceFilter !== "all") ? (
            <div className="cy-empty-card">
              <p className="cy-empty-desc">{t("skills.noMatchingSkills")}</p>
              <button type="button" className="cy-btn cy-btn-sm" onClick={() => { setQuery(""); setSourceFilter("all"); }}>
                {t("skills.clearSelectionFilters")}
              </button>
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="cy-empty-card">
              <div className="cy-empty-icon">
                <IconBook size={20} />
              </div>
              <p className="cy-empty-desc">{t("skills.noSkills")}</p>
              <button
                type="button"
                className="cy-btn cy-btn-mint cy-btn-sm"
                onClick={() => {
                  if (supportsSkillImport && onOpenSkillImport) {
                    onOpenSkillImport();
                  } else {
                    void handleInstallSkill();
                  }
                }}
                disabled={installing}
              >
                <IconDownload size={13} />
                <span>{t("v1.harnessSkillImportBtn")}</span>
              </button>
            </div>
          ) : (
            filteredSkills.map((item) => {
              const { skill, source, key, projectTitle } = item;
              const isSelected = selectedItem?.key === key;
              const loc = skillLocation(skill);

              return (
                <div
                  key={key}
                  ref={source === "installed" && skill.id === importedSkillId ? importedItemRef : undefined}
                  role="listitem"
                  tabIndex={0}
                  className={cn("cy-card-item", isSelected && "is-selected")}
                  onClick={() => setSelectedKey(key)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedKey(key);
                    }
                  }}
                >
                  <div className="cy-card-item-top">
                    <div className="cy-card-item-title-wrap">
                      <div className="cy-card-item-title">
                        <span className="cy-truncate">{skill.name}</span>
                      </div>
                      {loc ? <span className="cy-card-item-slug">{loc}</span> : null}
                    </div>
                  </div>

                  {skill.description ? (
                    <p className="cy-card-item-desc">{skill.description}</p>
                  ) : null}

                  <div className="cy-card-item-meta">
                    <span
                      className="cy-tag"
                      data-tone={source === "installed" ? "mint" : "accent"}
                    >
                      {source === "installed"
                        ? t("skills.scopeUser")
                        : projectTitle || t("skills.scopeRepo")}
                    </span>
                    {skill.resources && skill.resources.length > 0 ? (
                      <span className="cy-tag cy-tabular">
                        <IconFile size={10} />
                        <span>{skill.resources.length}</span>
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Right Detail Column */}
        <div className="cy-page-detail-col">
          {!selectedItem ? (
            <div className="cy-empty-card">
              <div className="cy-empty-icon">
                <IconBook size={22} />
              </div>
              <p className="cy-empty-desc">{t("skills.selectSkillHint")}</p>
            </div>
          ) : (
            <>
              {/* Hero Header Card */}
              <div className="cy-card cy-skill-hero-card">
                <div className="cy-card-head">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="cy-card-title-row">
                      <h2 className="cy-card-title">{selectedItem.skill.name}</h2>
                      <span
                        className="cy-tag"
                        data-tone={selectedItem.source === "installed" ? "mint" : "accent"}
                      >
                        {selectedItem.source === "installed"
                          ? t("skills.scopeUser")
                          : selectedItem.projectTitle || t("skills.scopeRepo")}
                      </span>
                    </div>
                    {selectedItem.skill.description ? (
                      <p className="cy-card-subtitle">{selectedItem.skill.description}</p>
                    ) : null}
                  </div>

                  {selectedItem.source === "installed" ? (
                    <button
                      type="button"
                      className={cn(
                        "cy-btn cy-btn-sm",
                        confirmDeleteId === selectedItem.skill.id ? "cy-btn-danger" : ""
                      )}
                      disabled={deletingId === selectedItem.skill.id}
                      onClick={e => { if (confirmDelete(e, selectedItem.skill.id)) void handleDeleteSkill(selectedItem.skill); }}
                    >
                      <IconTrash size={13} />
                      <span>
                        {confirmDeleteId === selectedItem.skill.id
                          ? t("models.confirmDelete")
                          : t("app.delete")}
                      </span>
                    </button>
                  ) : null}
                </div>

                {/* File path & quick open/reveal */}
                {skillLocation(selectedItem.skill) ? (
                  <div className="cy-skill-path-row">
                    <IconFile size={14} />
                    <span className="cy-skill-path-text">
                      {skillLocation(selectedItem.skill)}
                    </span>
                    <div className="cy-skill-path-actions">
                      <button
                        type="button"
                        className="cy-btn cy-btn-ghost cy-btn-sm"
                        title={t("skills.openFile")}
                        aria-label={t("skills.openFile")}
                        onClick={() =>
                          void handleOpenPath(skillLocation(selectedItem.skill), false)
                        }
                      >
                        <IconExternalLink size={12} />
                        <span>{t("skills.openShort")}</span>
                      </button>
                      <button
                        type="button"
                        className="cy-btn cy-btn-ghost cy-btn-sm"
                        title={t("skills.revealFile")}
                        aria-label={t("skills.revealFile")}
                        onClick={() =>
                          void handleOpenPath(skillLocation(selectedItem.skill), true)
                        }
                      >
                        <IconFolderOpen size={12} />
                        <span>{t("skills.revealShort")}</span>
                      </button>
                    </div>
                  </div>
                ) : null}

                {/* Primary Use-In CTAs */}
                <div className="cy-skill-cta-row">
                  <button
                    type="button"
                    className="cy-btn cy-btn-mint"
                    onClick={() =>
                      onUseSkillInSubwake(
                        selectedItem.skill, selectedItem.source === "project" ? selectedProject ?? undefined : undefined
                      )
                    }
                  >
                    <SubwakeMarkSmall size={15} />
                    <span>{t("skills.useInSubwake")}</span>
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-primary"
                    disabled={!hasV1Feature(v1Capabilities, "quick_chat")}
                    onClick={() =>
                      onUseSkillInQuick(
                        selectedItem.skill, selectedItem.source === "project" ? selectedProject ?? undefined : undefined
                      )
                    }
                  >
                    <IconZap size={14} />
                    <span>{t("skills.useInQuick")}</span>
                  </button>
                </div>
              </div>

              {/* Bundled Resources Card */}
              {selectedItem.skill.resources && selectedItem.skill.resources.length > 0 ? (
                <div className="cy-card">
                  <div className="cy-card-head">
                    <h3 className="cy-card-section-label">
                      <IconFolder size={14} />
                      <span>{t("mcp.resourcesTab")}</span>
                      <span className="cy-tag cy-tabular">
                        {selectedItem.skill.resources.length}
                      </span>
                    </h3>
                  </div>
                  <div className="cy-roots-chips">
                    {selectedItem.skill.resources.map((resPath) => (
                      <span key={resPath} className="cy-tag cy-mono" title={resPath}>
                        <IconFile size={11} />
                        <span>{resPath}</span>
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Full SKILL.md Viewer Card */}
              <div className="cy-card cy-skill-doc-card">
                <div className="cy-card-head">
                  <h3 className="cy-card-section-label">
                    <IconBook size={14} />
                    <span>{t("skills.docTitle")}</span>
                  </h3>
                </div>

                {docLoading ? (
                  <div className="cy-skeleton-stack">
                    <p className="cy-card-subtitle" style={{ margin: 0 }}>
                      {t("skills.docLoading")}
                    </p>
                    <div className="cy-skeleton" style={{ height: 18, width: "42%" }} />
                    <div className="cy-skeleton" style={{ height: 14, width: "92%" }} />
                    <div className="cy-skeleton" style={{ height: 14, width: "78%" }} />
                  </div>
                ) : !parsedDoc ? (
                  <p className="cy-card-subtitle" style={{ margin: 0 }}>
                    {docError || t("skills.docEmpty")}
                  </p>
                ) : (
                  <>
                    {parsedDoc.frontmatter.length > 0 ? (
                      <div className="cy-frontmatter-strip">
                        {parsedDoc.frontmatter.map((entry, idx) => (
                          <span key={`${entry.key}-${idx}`} className="cy-tag">
                            <span className="cy-mono" style={{ opacity: 0.72 }}>
                              {entry.key}:
                            </span>
                            <span>{entry.value}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {parsedDoc.body ? (
                      <div className="cy-skill-doc-body">
                        <MarkdownContent content={parsedDoc.body} />
                      </div>
                    ) : (
                      <p className="cy-card-subtitle" style={{ margin: 0 }}>
                        {docError || t("skills.docEmpty")}
                      </p>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
