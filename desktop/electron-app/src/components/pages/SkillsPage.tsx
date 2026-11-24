import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  LocalProject,
  NativeSkillListEntry,
  NativeSkillMetadata,
} from "../../types/protocol";
import { useI18n } from "../../i18n";
import { cn, normalizePath } from "../../lib/format";
import { decodeBase64Utf8, desktopBridge, nativeRpc } from "../../lib/ipc";
import { MarkdownContent } from "../MarkdownContent";
import {
  CodeYMarkSmall,
  IconAlert,
  IconBook,
  IconChevronDown,
  IconChevronRight,
  IconExternalLink,
  IconFile,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconTerminal,
  IconWrench,
  IconX,
} from "../Icons";

export interface SkillsPageProps {
  projects: LocalProject[];
  activeWorkspace: string;
  onUseSkillInCodey: (skill: NativeSkillMetadata) => void;
  onUseSkillInCodex: (skill: NativeSkillMetadata) => void;
  onNotify?: (msg: string, tone?: "info" | "success" | "error") => void;
}

type SkillScopeFilter = "all" | NativeSkillMetadata["scope"];

interface SkillLoadError {
  path: string;
  message: string;
}

interface ParsedSkillMarkdown {
  frontmatter: Array<{ key: string; value: string }>;
  body: string;
}

const EXTRA_ROOTS_STORAGE_KEY = "codey-extra-skill-roots";
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function readStoredExtraRoots(): string[] {
  try {
    const raw = localStorage.getItem(EXTRA_ROOTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      const key = normalizePath(trimmed);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out;
  } catch {
    return [];
  }
}

function writeStoredExtraRoots(roots: string[]): void {
  try {
    localStorage.setItem(EXTRA_ROOTS_STORAGE_KEY, JSON.stringify(roots));
  } catch {
    // ignore storage failures
  }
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
    // Skip fields already prominently presented in the skill detail hero card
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

function skillDisplayName(skill: NativeSkillMetadata): string {
  return skill.interface?.displayName?.trim() || skill.name;
}

function skillShortDesc(skill: NativeSkillMetadata): string {
  return (
    skill.interface?.shortDescription?.trim() ||
    skill.shortDescription?.trim() ||
    skill.description
  );
}

function scopeTone(scope: NativeSkillMetadata["scope"]): "mint" | "accent" | "active" | "warn" {
  switch (scope) {
    case "user":
      return "mint";
    case "repo":
      return "accent";
    case "system":
      return "active";
    case "admin":
      return "warn";
  }
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err || "");
}

export function SkillsPage({
  projects,
  activeWorkspace,
  onUseSkillInCodey,
  onUseSkillInCodex,
  onNotify,
}: SkillsPageProps) {
  const { t } = useI18n();

  const [skills, setSkills] = useState<NativeSkillMetadata[]>([]);
  const [loadErrors, setLoadErrors] = useState<SkillLoadError[]>([]);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<SkillScopeFilter>("all");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const [extraRoots, setExtraRoots] = useState<string[]>(readStoredExtraRoots);
  const [rootsOpen, setRootsOpen] = useState(false);
  const [updatingRoots, setUpdatingRoots] = useState(false);

  const [errorsExpanded, setErrorsExpanded] = useState(false);
  const [togglingMap, setTogglingMap] = useState<Record<string, boolean>>({});

  const [docContent, setDocContent] = useState<string | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState(false);

  const listReqIdRef = useRef(0);
  const docReqIdRef = useRef(0);
  const syncedInitialRootsRef = useRef(false);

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
    for (const project of projects) {
      pushPath(project.cwd);
    }
    return list;
  }, [activeWorkspace, projects]);

  const cwdsKey = useMemo(() => cwds.map(normalizePath).join("\n"), [cwds]);

  const loadSkills = useCallback(
    async (forceReload = false) => {
      const reqId = ++listReqIdRef.current;
      if (forceReload) {
        setRefreshing(true);
      } else {
        setLoading((prev) => prev || skills.length === 0);
      }
      setFetchError(null);

      try {
        if (!syncedInitialRootsRef.current) {
          syncedInitialRootsRef.current = true;
          const initialRoots = readStoredExtraRoots();
          if (initialRoots.length > 0) {
            try {
              await nativeRpc("skills/extraRoots/set", { extraRoots: initialRoots });
            } catch {
              // continue to list skills even if extraRoots sync is unavailable
            }
          }
        }

        const res = await nativeRpc<{ data: NativeSkillListEntry[] }>("skills/list", {
          cwds,
          forceReload,
        });
        if (reqId !== listReqIdRef.current) return;

        const skillMap = new Map<string, NativeSkillMetadata>();
        const errSeen = new Set<string>();
        const errs: SkillLoadError[] = [];

        for (const entry of res?.data || []) {
          for (const skill of entry.skills || []) {
            const key = normalizePath(skill.path) || `${skill.scope}:${skill.name}`;
            if (!skillMap.has(key)) {
              skillMap.set(key, skill);
            }
          }
          for (const err of entry.errors || []) {
            const errKey = `${err.path}::${err.message}`;
            if (!errSeen.has(errKey)) {
              errSeen.add(errKey);
              errs.push({ path: err.path, message: err.message });
            }
          }
        }

        const nextSkills = [...skillMap.values()].sort((a, b) => {
          const cmp = skillDisplayName(a).localeCompare(skillDisplayName(b));
          return cmp !== 0 ? cmp : a.path.localeCompare(b.path);
        });

        setSkills(nextSkills);
        setLoadErrors(errs);
        setSelectedPath((prev) => {
          if (prev && nextSkills.some((s) => normalizePath(s.path) === normalizePath(prev))) {
            return prev;
          }
          return nextSkills[0]?.path ?? null;
        });
      } catch (err) {
        if (reqId !== listReqIdRef.current) return;
        const msg = formatError(err);
        setFetchError(msg);
      } finally {
        if (reqId === listReqIdRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cwdsKey]
  );

  useEffect(() => {
    void loadSkills(false);
  }, [loadSkills]);

  // React to backend skills/changed notifications
  useEffect(() => {
    try {
      return desktopBridge.onNativeEvent((event) => {
        if (event.kind === "notification" && event.method === "skills/changed") {
          void loadSkills(false);
        }
      });
    } catch {
      return undefined;
    }
  }, [loadSkills]);

  const searchMatchedSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter((s) => {
      const hay = [
        skillDisplayName(s),
        s.name,
        skillShortDesc(s),
        s.description,
        s.pluginId || "",
        s.path,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [skills, query]);

  const scopeCounts = useMemo(() => {
    const counts: Record<SkillScopeFilter, number> = {
      all: searchMatchedSkills.length,
      user: 0,
      repo: 0,
      system: 0,
      admin: 0,
    };
    for (const s of searchMatchedSkills) {
      counts[s.scope] = (counts[s.scope] || 0) + 1;
    }
    return counts;
  }, [searchMatchedSkills]);

  const filteredSkills = useMemo(() => {
    if (scopeFilter === "all") return searchMatchedSkills;
    return searchMatchedSkills.filter((s) => s.scope === scopeFilter);
  }, [searchMatchedSkills, scopeFilter]);

  const selectedSkill = useMemo(() => {
    if (filteredSkills.length === 0) return null;
    if (selectedPath) {
      const norm = normalizePath(selectedPath);
      const match = filteredSkills.find((s) => normalizePath(s.path) === norm);
      if (match) return match;
    }
    return filteredSkills[0] ?? null;
  }, [filteredSkills, selectedPath]);

  // Load SKILL.md via fs/readFile whenever selected skill path changes
  useEffect(() => {
    const path = selectedSkill?.path;
    const reqId = ++docReqIdRef.current;

    if (!path) {
      setDocContent(null);
      setDocLoading(false);
      setDocError(false);
      return;
    }

    setDocLoading(true);
    setDocError(false);
    setDocContent(null);

    void nativeRpc<{ dataBase64: string }>("fs/readFile", { path })
      .then((res) => {
        if (reqId !== docReqIdRef.current) return;
        const decoded = decodeBase64Utf8(res?.dataBase64 || "");
        setDocContent(decoded);
        setDocError(!decoded.trim());
      })
      .catch(() => {
        if (reqId !== docReqIdRef.current) return;
        setDocContent(null);
        setDocError(true);
      })
      .finally(() => {
        if (reqId === docReqIdRef.current) {
          setDocLoading(false);
        }
      });
  }, [selectedSkill?.path]);

  const parsedDoc = useMemo(() => {
    if (!docContent) return null;
    return parseSkillMarkdown(docContent);
  }, [docContent]);

  const scopeLabel = useCallback(
    (scope: SkillScopeFilter): string => {
      switch (scope) {
        case "all":
          return t("skills.scopeAll");
        case "user":
          return t("skills.scopeUser");
        case "repo":
          return t("skills.scopeRepo");
        case "system":
          return t("skills.scopeSystem");
        case "admin":
          return t("skills.scopeAdmin");
      }
    },
    [t]
  );

  const handleToggleSkill = useCallback(
    async (skill: NativeSkillMetadata) => {
      const pathKey = normalizePath(skill.path) || skill.path;
      if (togglingMap[pathKey]) return;

      const nextEnabled = !skill.enabled;
      setTogglingMap((prev) => ({ ...prev, [pathKey]: true }));
      setSkills((prev) =>
        prev.map((item) =>
          normalizePath(item.path) === pathKey ? { ...item, enabled: nextEnabled } : item
        )
      );

      try {
        // Strictly send ONLY `path` and `enabled` (never `name` simultaneously)
        const res = await nativeRpc<{ effectiveEnabled?: boolean }>("skills/config/write", {
          path: skill.path,
          enabled: nextEnabled,
        });
        const effective =
          typeof res?.effectiveEnabled === "boolean" ? res.effectiveEnabled : nextEnabled;
        setSkills((prev) =>
          prev.map((item) =>
            normalizePath(item.path) === pathKey ? { ...item, enabled: effective } : item
          )
        );
      } catch (err) {
        // Roll back optimistic state on error
        setSkills((prev) =>
          prev.map((item) =>
            normalizePath(item.path) === pathKey ? { ...item, enabled: skill.enabled } : item
          )
        );
        onNotify?.(formatError(err), "error");
      } finally {
        setTogglingMap((prev) => {
          const next = { ...prev };
          delete next[pathKey];
          return next;
        });
      }
    },
    [onNotify, togglingMap]
  );

  const applyExtraRoots = useCallback(
    async (nextRoots: string[], prevRoots: string[]) => {
      setUpdatingRoots(true);
      setExtraRoots(nextRoots);
      writeStoredExtraRoots(nextRoots);
      try {
        await nativeRpc("skills/extraRoots/set", { extraRoots: nextRoots });
        await loadSkills(true);
      } catch (err) {
        setExtraRoots(prevRoots);
        writeStoredExtraRoots(prevRoots);
        onNotify?.(formatError(err), "error");
      } finally {
        setUpdatingRoots(false);
      }
    },
    [loadSkills, onNotify]
  );

  const handleAddRoot = useCallback(async () => {
    if (updatingRoots) return;
    try {
      const picked = await desktopBridge.pickFolder();
      if (picked.canceled || !picked.path) return;
      const pickedPath = picked.path.trim();
      const norm = normalizePath(pickedPath);
      if (!norm) return;
      if (extraRoots.some((r) => normalizePath(r) === norm)) {
        setRootsOpen(true);
        return;
      }
      setRootsOpen(true);
      await applyExtraRoots([...extraRoots, pickedPath], extraRoots);
    } catch (err) {
      onNotify?.(formatError(err), "error");
    }
  }, [applyExtraRoots, extraRoots, onNotify, updatingRoots]);

  const handleRemoveRoot = useCallback(
    async (targetRoot: string) => {
      if (updatingRoots) return;
      const norm = normalizePath(targetRoot);
      const nextRoots = extraRoots.filter((r) => normalizePath(r) !== norm);
      await applyExtraRoots(nextRoots, extraRoots);
    },
    [applyExtraRoots, extraRoots, updatingRoots]
  );

  const handleOpenPath = useCallback(
    async (targetPath: string, revealOnly: boolean) => {
      try {
        await desktopBridge.openPathSafe(targetPath, revealOnly);
      } catch (err) {
        onNotify?.(formatError(err), "error");
      }
    },
    [onNotify]
  );

  const scopeOptions: SkillScopeFilter[] = ["all", "user", "repo", "system", "admin"];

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
            className="cy-btn"
            onClick={() => void loadSkills(true)}
            disabled={refreshing || loading}
          >
            <IconRefresh size={14} className={cn((refreshing || loading) && "cy-spin")} />
            <span>{t("skills.refresh")}</span>
          </button>
        </div>
      </header>

      {/* Search & Scope Filter Toolbar */}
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
          {scopeOptions.map((scope) => (
            <button
              key={scope}
              type="button"
              className={cn("cy-filter-pill", scopeFilter === scope && "is-active")}
              onClick={() => setScopeFilter(scope)}
              aria-pressed={scopeFilter === scope}
            >
              <span>{scopeLabel(scope)}</span>
              <span className="cy-filter-pill-count">{scopeCounts[scope]}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Collapsible Extra Skill Roots Bar */}
      <div className="cy-roots-bar">
        <button
          type="button"
          className="cy-roots-toggle"
          onClick={() => setRootsOpen((v) => !v)}
          aria-expanded={rootsOpen}
        >
          <span className="cy-roots-toggle-left">
            {rootsOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
            <IconFolder size={14} />
            <span>{t("skills.extraRootsTitle")}</span>
            <span className="cy-tag cy-tabular">{extraRoots.length}</span>
          </span>
          <span className="cy-tag" data-tone={rootsOpen ? "mint" : undefined}>
            {rootsOpen ? t("app.collapse") : t("app.expand")}
          </span>
        </button>

        <div className="cy-accordion-body" data-open={rootsOpen ? "true" : "false"}>
          <div className="cy-accordion-inner">
            <div className="cy-roots-panel">
              <div className="cy-roots-head-row">
                <p className="cy-roots-hint">{t("skills.extraRootsHint")}</p>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  onClick={() => void handleAddRoot()}
                  disabled={updatingRoots}
                >
                  <IconFolderPlus size={13} />
                  <span>{t("skills.addRoot")}</span>
                </button>
              </div>

              {extraRoots.length > 0 ? (
                <div className="cy-roots-chips">
                  {extraRoots.map((root) => (
                    <span key={root} className="cy-root-chip" title={root}>
                      <IconFolderOpen size={13} />
                      <span className="cy-root-chip-path">{root}</span>
                      <button
                        type="button"
                        className="cy-icon-btn"
                        style={{ width: 20, height: 20 }}
                        onClick={() => void handleRemoveRoot(root)}
                        disabled={updatingRoots}
                        title={t("skills.removeRoot")}
                        aria-label={t("skills.removeRoot")}
                      >
                        <IconX size={12} />
                      </button>
                    </span>
                  ))}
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
              onClick={() => void loadSkills(true)}
            >
              {t("app.retry")}
            </button>
          </div>
        </div>
      ) : null}

      {/* Skill Load Warnings Alert */}
      {loadErrors.length > 0 ? (
        <div className="cy-errors-banner">
          <div className="cy-alert cy-alert-warn" role="status">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <span className="cy-alert-inline">
                  <IconAlert size={15} />
                  <span>{t("skills.errorsTitle", { count: loadErrors.length })}</span>
                </span>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm cy-btn-ghost"
                  onClick={() => setErrorsExpanded((v) => !v)}
                >
                  {errorsExpanded ? t("app.collapse") : t("app.expand")}
                </button>
              </div>
              {errorsExpanded ? (
                <div className="cy-errors-list">
                  {loadErrors.map((err, idx) => (
                    <div key={`${err.path}-${idx}`} className="cy-errors-row">
                      <span className="cy-mono" style={{ opacity: 0.9 }}>
                        {err.path}
                      </span>
                      <span>{err.message}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* Main Split Master-Detail Body */}
      <div className="cy-page-split">
        {/* Left Master List */}
        <div className="cy-page-list-col" role="list" aria-label={t("skills.title")}>
          {loading && skills.length === 0 ? (
            <div className="cy-skeleton-stack">
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
              <div className="cy-skeleton cy-skeleton-row" />
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="cy-empty-card">
              <div className="cy-empty-icon">
                <IconBook size={20} />
              </div>
              <p className="cy-empty-desc">{t("skills.noSkills")}</p>
            </div>
          ) : (
            filteredSkills.map((skill) => {
              const display = skillDisplayName(skill);
              const desc = skillShortDesc(skill);
              const pathKey = normalizePath(skill.path) || skill.path;
              const isSelected =
                selectedSkill !== null &&
                normalizePath(selectedSkill.path) === pathKey;
              const isToggling = Boolean(togglingMap[pathKey]);
              const brandColor =
                skill.interface?.brandColor && HEX_COLOR_RE.test(skill.interface.brandColor)
                  ? skill.interface.brandColor
                  : null;

              return (
                <div
                  key={skill.path}
                  role="listitem"
                  tabIndex={0}
                  className={cn(
                    "cy-card-item",
                    isSelected && "is-selected",
                    !skill.enabled && "is-disabled"
                  )}
                  onClick={() => setSelectedPath(skill.path)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedPath(skill.path);
                    }
                  }}
                >
                  <div className="cy-card-item-top">
                    <div className="cy-card-item-title-wrap">
                      <div className="cy-card-item-title">
                        {brandColor ? (
                          <span
                            className="cy-skill-brand-dot"
                            style={{ backgroundColor: brandColor }}
                            aria-hidden="true"
                          />
                        ) : null}
                        <span className="cy-truncate">{display}</span>
                      </div>
                      {display !== skill.name ? (
                        <span className="cy-card-item-slug">{skill.name}</span>
                      ) : null}
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={skill.enabled}
                      aria-label={
                        skill.enabled ? t("skills.enabled") : t("skills.disabled")
                      }
                      title={skill.enabled ? t("skills.enabled") : t("skills.disabled")}
                      className="cy-toggle"
                      disabled={isToggling}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleToggleSkill(skill);
                      }}
                    />
                  </div>

                  {desc ? <p className="cy-card-item-desc">{desc}</p> : null}

                  <div className="cy-card-item-meta">
                    <span className="cy-tag" data-tone={scopeTone(skill.scope)}>
                      {scopeLabel(skill.scope)}
                    </span>
                    <span
                      className="cy-tag"
                      data-tone={skill.enabled ? "done" : "idle"}
                    >
                      {skill.enabled ? t("skills.enabled") : t("skills.disabled")}
                    </span>
                    {skill.pluginId ? (
                      <span className="cy-tag" data-tone="accent" title={skill.pluginId}>
                        <IconPuzzle size={11} />
                        <span className="cy-truncate" style={{ maxWidth: 140 }}>
                          {t("skills.pluginSource", { id: skill.pluginId })}
                        </span>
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
          {!selectedSkill ? (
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
                      {selectedSkill.interface?.brandColor &&
                      HEX_COLOR_RE.test(selectedSkill.interface.brandColor) ? (
                        <span
                          className="cy-skill-brand-dot"
                          style={{ backgroundColor: selectedSkill.interface.brandColor }}
                          aria-hidden="true"
                        />
                      ) : null}
                      <h2 className="cy-card-title">{skillDisplayName(selectedSkill)}</h2>
                      {skillDisplayName(selectedSkill) !== selectedSkill.name ? (
                        <span className="cy-tag cy-mono">{selectedSkill.name}</span>
                      ) : null}
                      <span className="cy-tag" data-tone={scopeTone(selectedSkill.scope)}>
                        {scopeLabel(selectedSkill.scope)}
                      </span>
                      {selectedSkill.pluginId ? (
                        <span className="cy-tag" data-tone="accent">
                          <IconPuzzle size={11} />
                          <span>
                            {t("skills.pluginSource", { id: selectedSkill.pluginId })}
                          </span>
                        </span>
                      ) : null}
                    </div>
                    {selectedSkill.description ? (
                      <p className="cy-card-subtitle">{selectedSkill.description}</p>
                    ) : null}
                  </div>

                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                    <span
                      className="cy-tag"
                      data-tone={selectedSkill.enabled ? "done" : "idle"}
                    >
                      {selectedSkill.enabled
                        ? t("skills.enabled")
                        : t("skills.disabled")}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={selectedSkill.enabled}
                      aria-label={
                        selectedSkill.enabled
                          ? t("skills.enabled")
                          : t("skills.disabled")
                      }
                      className="cy-toggle"
                      disabled={Boolean(
                        togglingMap[normalizePath(selectedSkill.path) || selectedSkill.path]
                      )}
                      onClick={() => void handleToggleSkill(selectedSkill)}
                    />
                  </div>
                </div>

                {/* File path & quick open/reveal */}
                <div className="cy-skill-path-row">
                  <IconFile size={14} />
                  <span className="cy-skill-path-text">{selectedSkill.path}</span>
                  <div className="cy-skill-path-actions">
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      onClick={() => void handleOpenPath(selectedSkill.path, false)}
                    >
                      <IconExternalLink size={12} />
                      <span>{t("skills.openFile")}</span>
                    </button>
                    <button
                      type="button"
                      className="cy-btn cy-btn-sm"
                      onClick={() => void handleOpenPath(selectedSkill.path, true)}
                    >
                      <IconFolderOpen size={12} />
                      <span>{t("skills.revealFile")}</span>
                    </button>
                  </div>
                </div>

                {/* Primary Use-In CTAs */}
                <div className="cy-skill-cta-row">
                  <button
                    type="button"
                    className="cy-btn cy-btn-mint"
                    onClick={() => onUseSkillInCodey(selectedSkill)}
                  >
                    <CodeYMarkSmall size={15} />
                    <span>{t("skills.useInCodey")}</span>
                  </button>
                  <button
                    type="button"
                    className="cy-btn cy-btn-primary"
                    onClick={() => onUseSkillInCodex(selectedSkill)}
                  >
                    <IconTerminal size={14} />
                    <span>{t("skills.useInCodex")}</span>
                  </button>
                </div>
              </div>

              {/* Dependencies Section */}
              {selectedSkill.dependencies?.tools &&
              selectedSkill.dependencies.tools.length > 0 ? (
                <div className="cy-card">
                  <div className="cy-card-head">
                    <h3 className="cy-card-section-label">
                      <IconWrench size={14} />
                      <span>{t("skills.dependenciesTitle")}</span>
                      <span className="cy-tag cy-tabular">
                        {selectedSkill.dependencies.tools.length}
                      </span>
                    </h3>
                  </div>

                  <div className="cy-dep-grid">
                    {selectedSkill.dependencies.tools.map((dep, idx) => (
                      <div key={`${dep.type}-${dep.value}-${idx}`} className="cy-dep-card">
                        <div className="cy-dep-head">
                          <span className="cy-dep-value">{dep.value}</span>
                          <span className="cy-tag" data-tone="active">
                            {dep.type}
                          </span>
                        </div>
                        {dep.description ? (
                          <p className="cy-dep-desc">{dep.description}</p>
                        ) : null}
                        {dep.transport ? (
                          <span className="cy-dep-meta">{dep.transport}</span>
                        ) : null}
                        {dep.command ? (
                          <span className="cy-dep-meta">{dep.command}</span>
                        ) : null}
                        {dep.url ? <span className="cy-dep-meta">{dep.url}</span> : null}
                      </div>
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
                    <div className="cy-skeleton" style={{ height: 14, width: "86%" }} />
                  </div>
                ) : docError || !parsedDoc ? (
                  <p className="cy-card-subtitle" style={{ margin: 0 }}>
                    {t("skills.docEmpty")}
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
                    ) : parsedDoc.frontmatter.length === 0 ? (
                      <p className="cy-card-subtitle" style={{ margin: 0 }}>
                        {t("skills.docEmpty")}
                      </p>
                    ) : null}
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
