import { ConnectedChats, HostRefresh, pathKey, type ConnectedRow, useStoredFlags } from "./ConnectedChats";
import { isHarnessApp, desktopProduct } from "../lib/desktopWorkers";
import React, { useId, useMemo, useRef, useState } from "react";
import { measureChatTitle } from "../lib/composerDraft";
import type { LocalProject, SessionSummary } from "../types/protocol";
import { useI18n } from "../i18n";
import { basename, cn, formatTimeDivider } from "../lib/format";
import {
  IconChevronRight,
  IconSidebarLeft,
  IconArchive,
  IconCheck,
  IconDownload,
  IconEdit,
  IconFolder,
  IconPin,
  IconPlus,
  IconSearch,
  IconX,
  IconZap,
} from "./Icons";
import { CustomSelect } from "./CustomSelect";
import "../styles/quick-import.css";

export interface QuickChatSidebarProps {
  sessions: SessionSummary[];
  projects: LocalProject[];
  selectedSessionId: string | null;
  isNewDraft: boolean;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  projectFilter: string;
  onProjectFilterChange: (projectId: string) => void;
  showArchived: boolean;
  onToggleArchived: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  onSelectSession: (id: string) => void;
  onNewQuickChat: () => void;
  onToggleSidebar?: () => void;
  draftButton?: React.ReactNode;
  onOpenImportChats: () => void;
  onPinSession: (id: string, pinned: boolean) => Promise<void> | void;
  onArchiveSession: (id: string, archived: boolean) => Promise<void> | void;
  onRenameSession: (id: string, title: string) => Promise<void> | void;
}

export const QuickChatSidebar = React.memo(function QuickChatSidebar({
  sessions,
  projects,
  selectedSessionId,
  isNewDraft,
  searchQuery,
  onSearchQueryChange,
  projectFilter,
  onProjectFilterChange,
  showArchived,
  onToggleArchived,
  hasMore,
  loadingMore,
  onLoadMore,
  onSelectSession,
  onNewQuickChat,
  onToggleSidebar,
  draftButton,
  onOpenImportChats,
  onPinSession,
  onArchiveSession,
  onRenameSession,
}: QuickChatSidebarProps) {
  const { locale, t } = useI18n();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameError, setRenameError] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  const renameLock = useRef(false);
  const renameHintId = useId();
  const draft = measureChatTitle(renameDraft);
  const renameHint = draft.tooLong ? t("sidebar.renameOverLimit", { count: draft.used - draft.limit })
    : draft.invalid ? t("sidebar.renameInvalid") : renameError;

  const projectsById = useMemo(() => {
    const map = new Map<string, LocalProject>();
    for (const p of projects) {
      map.set(p.id, p);
    }
    return map;
  }, [projects]);

  const connected = React.useContext(ConnectedChats);
  const [tab, select] = useState<"recent" | "projects" | "pinned">("recent");
  const [pinProjects, toggleProjectPin] = useStoredFlags("subwake.quick.pinned-projects.v1");
  const [pinRemote, toggleRemotePin] = useStoredFlags("subwake.quick.pinned-external.v1");
  const [expanded, toggleFolder] = useStoredFlags("subwake.quick.expanded-projects.v1");
  const index = useMemo(() => {
    const rows = new Map<string, ConnectedRow>();
    const local = new Set(sessions.map(s => s.id));
    const query = searchQuery.trim().toLowerCase();
    const items = sessions.map(s => s);
    for (const host of connected.hosts) {
      for (const r of host.rows) {
        if (r.local && local.has(r.local)) {
          rows.set(r.local, r);
          continue;
        }
        if (query && ![r.worker.name, r.projectName, r.root, r.session.title].join(" ").toLowerCase().includes(query)) continue;
        const id = "linked:" + r.key;
        rows.set(id, r);
        items.push({
          id, title: r.session.title, cwd: r.root, thread_id: null, model: r.session.model || null, effort: null,
          paused: 0, status: r.session.busy ? "running" : "idle", turn_id: null, error: null, created: r.updated,
          options: "{}", task_intensity: "standard", updated: r.updated, scope: "project",
          message_sequence: 0, last_read_sequence: 0, pending_count: 0, active_agent_count: 0,
          unread_count: 0, prompt_summary: null, acp_worker_id: r.worker.id,
          pinned: pinRemote[r.key] ? 1 : 0, running: !!r.session.busy,
        });
      }
    }
    const normalized = items.map(s => {
      const row = rows.get(s.id);
      if (!row) return s;
      const match = row.root && projects.find(p => pathKey(p.cwd) === pathKey(row.root));
      const key = s.project_id || (match ? match.id : row.project !== "other" ? row.worker.id + "|" + row.project : null);
      return { ...s, project_id: key, cwd: row.root || s.cwd,
        running: s.running || !!row.session.busy, pinned: s.pinned || (pinRemote[row.key] ? 1 : 0),
        updated: Math.max(s.updated > 1e12 ? s.updated : s.updated * 1000, row.updated) };
    }).filter(s => {
      if (s.chat_kind === "agent" || (!showArchived && s.archived)) return false;
      if (projectFilter === "__standalone__") return !s.project_id;
      return !projectFilter || s.project_id === projectFilter;
    }).sort((a,b) => (b.updated > 1e12 ? b.updated : b.updated * 1000) - (a.updated > 1e12 ? a.updated : a.updated * 1000));
    return { rows, items: normalized };
  }, [connected.hosts, sessions, searchQuery, projects, pinRemote, showArchived, projectFilter]);
  const filteredSessions = index.items;
  const pinnedSessions = filteredSessions.filter(s => s.pinned);
  const [recentLimit, setRecentLimit] = useState(60);
  React.useEffect(() => setRecentLimit(60), [searchQuery, projectFilter, tab]);
  const byTime = filteredSessions.slice(0, recentLimit);
  const folders = useMemo(() => {
    const groups = new Map<string, { name: string; sessions: SessionSummary[] }>();
    for (const s of index.items) {
      const id = s.project_id || "__standalone__";
      const name = projectsById.get(id)?.label || index.rows.get(s.id)?.projectName ||
        (s.project_id && s.cwd ? basename(s.cwd) : t("navHost.loose"));
      const group = groups.get(id) || { name, sessions: [] };
      group.sessions.push(s);
      groups.set(id, group);
    }
    return [...groups].sort(([a],[b]) => Number(Boolean(pinProjects[b])) - Number(Boolean(pinProjects[a])));
  }, [index, projectsById, pinProjects, t]);
  const commitRename = async (session: SessionSummary) => {
    if (renameLock.current || draft.tooLong || draft.invalid) return;
    if (!draft.title || draft.title === session.title) {
      setRenamingId(null);
      return;
    }
    renameLock.current = true;
    setSavingRename(true);
    try {
      await onRenameSession(session.id, draft.title);
      setRenamingId(null);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      renameLock.current = false;
      setSavingRename(false);
    }
  };

  const renderRow = (s: SessionSummary) => {
    const linked = index.rows.get(s.id);
    const remote = s.id.startsWith("linked:") && linked;
    const owner = linked?.worker.name || connected.hosts.find(h => h.worker.id === s.acp_worker_id)?.worker.name;
    const activate = () => {
      if (remote) connected.open(remote);
      else onSelectSession(s.id);
    };
    const isSelected = !isNewDraft && selectedSessionId === s.id;
    const isRenaming = renamingId === s.id;
    const proj = s.project_id ? projectsById.get(s.project_id) : undefined;
    const projectLabel = proj?.label || linked?.projectName || (s.cwd ? basename(s.cwd) : "");

    return (
      <div
        key={s.id}
        role="button"
        tabIndex={0}
        className={cn("cy-quick-item", isSelected && "is-selected")}
        onBlur={(e) => {
          if (isRenaming && !e.currentTarget.contains(e.relatedTarget)) void commitRename(s);
        }}
        onClick={() => {
          if (!isRenaming) activate();
        }}
        onKeyDown={(e) => {
          if (isRenaming || e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            activate();
          }
        }}
      >
        <div className="cy-quick-item-main">
          <div className="cy-quick-item-top">
            {s.running ? (
              <span className="cy-status-dot" data-tone="active" aria-hidden="true" />
            ) : null}
            {isRenaming ? (
              <input
                className="cy-quick-item-rename"
                value={renameDraft}
                autoFocus
                onClick={(e) => e.stopPropagation()}
                aria-label={t("sidebar.renameTitle")}
                aria-invalid={Boolean(renameHint)}
                aria-describedby={renameHint ? renameHintId : undefined}
                readOnly={savingRename}
                onChange={(e) => {
                  setRenameDraft(e.target.value);
                  setRenameError("");
                }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.nativeEvent.isComposing || e.keyCode === 229 || savingRename) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void commitRename(s);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setRenamingId(null);
                  }
                }}
              />
            ) : (
              <span className="cy-quick-item-title" title={s.title}>
                {s.title || t("sidebar.untitled")}
              </span>
            )}
            {!isRenaming && s.unread_count > 0 ? (
              <span className="cy-quick-item-unread cy-tabular">
                {s.unread_count > 99 ? "99+" : s.unread_count}
              </span>
            ) : null}
          </div>

          {isRenaming && renameHint && (
            <span className="cy-quick-rename-error" id={renameHintId} role="alert">{renameHint}</span>
          )}
          <div className="cy-quick-item-meta">
            {owner && <span className="cy-host-owner" title={owner}>{owner}</span>}
              {projectLabel && tab !== "projects" ? (
              <span className="cy-quick-item-project" title={proj?.cwd || s.cwd}>
                <IconFolder size={10} />
                <span>{projectLabel}</span>
              </span>
            ) : null}
            {s.archived ? (
              <span className="cy-pill" data-tone="idle">
                {t("v1.quickShowArchived")}
              </span>
            ) : null}
            <span>
              {s.updated ? formatTimeDivider(
                s.updated > 1_000_000_000_000 ? Math.floor(s.updated / 1000) : s.updated,
                locale
              ) : "—"}
            </span>
          </div>
        </div>

        {!isRenaming ? (
          <div
            className="cy-quick-item-actions"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="cy-icon-btn"
              title={s.pinned ? t("v1.quickUnpin") : t("v1.quickPin")}
              aria-label={s.pinned ? t("v1.quickUnpin") : t("v1.quickPin")}
              onClick={() => {
                if (remote) toggleRemotePin(remote.key);
                else {
                  if (linked && pinRemote[linked.key]) toggleRemotePin(linked.key);
                  void onPinSession(s.id, !s.pinned);
                }
              }}
            >
              <IconPin size={12} />
            </button>
            {!remote && <>
            <button
              type="button"
              className="cy-icon-btn"
              title={t("v1.quickRename")}
              aria-label={t("v1.quickRename")}
              disabled={savingRename}
              onClick={() => {
                if (renameLock.current) return;
                setRenameError("");
                setRenamingId(s.id);
                setRenameDraft(s.title || "");
              }}
            >
              <IconEdit size={12} />
            </button>
            <button
              type="button"
              className="cy-icon-btn"
              title={s.archived ? t("v1.quickUnarchive") : t("v1.quickArchive")}
              aria-label={s.archived ? t("v1.quickUnarchive") : t("v1.quickArchive")}
              onClick={() => void onArchiveSession(s.id, !s.archived)}
            >
              <IconArchive size={12} />
            </button>
            </>}
          </div>
        ) : (
          <>
            <button type="button" className="cy-icon-btn" title={t("common.confirm")}
              disabled={!draft.valid || savingRename} onClick={() => void commitRename(s)}>
              <IconCheck size={12} />
            </button>
            <button type="button" className="cy-icon-btn" title={t("app.cancel")}
              disabled={savingRename} onClick={() => setRenamingId(null)}>
              <IconX size={12} />
            </button>
          </>
        )}
      </div>
    );
  };

  return (
    <aside className="cy-quick-sb" aria-label={t("v1.quickTitle")}>
      <div className="cy-quick-sb-head">
        <button type="button" className="cy-icon-btn cy-inline-fold" title={t("titlebar.toggleSidebar")}
          aria-label={t("titlebar.toggleSidebar")} aria-expanded="true" onClick={onToggleSidebar}>
          <IconSidebarLeft size={16} />
        </button>
        <div className="cy-quick-sb-title">
          <span className="cy-quick-sb-badge-icon" aria-hidden="true">
            <IconZap size={14} />
          </span>
          <span>{t("v1.quickTitle")}</span>
        </div>
        <div className="cy-quick-sb-head-actions">
          {draftButton}
          <button
            type="button"
            className="cy-icon-btn"
            title={t("v1.quickImport")}
            aria-label={t("v1.quickImport")}
            onClick={onOpenImportChats}
          >
            <IconDownload size={14} />
          </button>
          <button
            type="button"
            className={cn("cy-icon-btn", isNewDraft && "is-active")}
            title={t("v1.quickNew")}
            aria-label={t("v1.quickNew")}
            onClick={onNewQuickChat}
          >
            <IconPlus size={15} />
          </button>
        </div>
      </div>

      <div className="cy-quick-sb-toolbar">
        <label className="cy-quick-sb-search">
          <IconSearch size={13} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder={t("v1.quickSearchPlaceholder")}
            aria-label={t("v1.quickSearchPlaceholder")}
          />
          {searchQuery ? (
            <button
              type="button"
              className="cy-icon-btn"
              onClick={() => onSearchQueryChange("")}
              aria-label={t("common.close")}
            >
              <IconX size={11} />
            </button>
          ) : null}
        </label>

        <div className="cy-quick-sb-filters">
          <CustomSelect
            className="cy-quick-sb-select"
            value={projectFilter}
            ariaLabel={t("v1.quickAllProjects")}
            options={[
              { value: "", label: t("v1.quickAllProjects") },
              { value: "__standalone__", label: t("v1.quickStandaloneOnly") },
              ...projects.map((p) => ({
                value: p.id,
                label: p.label || basename(p.cwd),
              })),
            ]}
            onChange={(val) => onProjectFilterChange(val)}
          />

          <button
            type="button"
            className={cn("cy-quick-sb-archive-btn", showArchived && "is-active")}
            onClick={onToggleArchived}
            aria-pressed={showArchived}
          >
            <IconArchive size={12} />
            <span>{t("v1.quickShowArchived")}</span>
          </button>
        </div>
      </div>

      <div className="cy-quick-tabs" role="group" aria-label={t("navHost.chats")}>
        {(["recent", "projects", "pinned"] as const).map(item => (
          <button key={item} type="button" aria-pressed={tab === item} onClick={() => select(item)}>
            {t(`navHost.${item}`)}{item === "pinned" && pinnedSessions.length > 0 && <small>{pinnedSessions.length}</small>}
          </button>
        ))}
      </div>
      <div className="cy-quick-sb-list" key={tab}>
        {connected.hosts.some(h => isHarnessApp(h.worker)) && (
          <div className="cy-host-sources" aria-label={t("navHost.connected")}>
            {connected.hosts.filter(h => isHarnessApp(h.worker)).map(h => (
              <span className={cn("cy-host-source", h.page.error && "has-error")} key={h.worker.id} title={h.page.error ? t("navHost.unavailable") : h.worker.name}>
                <span>{desktopProduct(h.worker.kind)}</span><HostRefresh host={h}/>
              </span>
            ))}
          </div>
        )}
        {connected.error && <div role="alert" className="cy-host-error">{connected.error}</div>}
        {tab === "projects" ? folders.map(([key, folder]) => {
          const show = !!searchQuery.trim() || !!projectFilter || !!expanded[key];
          const canPin = key !== "__standalone__";
          const isPinned = !!pinProjects[key];
          const pinTitle = t(isPinned ? "navHost.unpinProject" : "navHost.pinProject");
          return <div key={key} className="cy-quick-folder">
            <div className="cy-host-head">
              <button type="button" className="cy-host-toggle" aria-expanded={show} onClick={() => toggleFolder(key)}>
                <IconChevronRight size={11} className={cn("cy-sb-chevron", show && "is-open")} />
                <IconFolder size={14} /><span>{folder.name}</span><small>{folder.sessions.length}</small>
              </button>
              {canPin && <button type="button" className="cy-icon-btn cy-host-action" aria-pressed={isPinned}
                title={pinTitle} aria-label={pinTitle} onClick={() => toggleProjectPin(key)}><IconPin size={13} /></button>}
            </div>
            {show && <div className="cy-host-nested">{folder.sessions.map(renderRow)}</div>}
          </div>;
        }) : (tab === "pinned" ? pinnedSessions : byTime).map(renderRow)}
        {tab === "pinned" && !pinnedSessions.length ? <div className="cy-quick-sb-empty"><IconPin size={18}/>{t("v1.quickPinnedSection")} · 0</div> : null}
        {tab !== "pinned" && !filteredSessions.length && (
          <div className="cy-quick-sb-empty">
            <IconZap size={22} />
            <span>{t("v1.quickEmpty")}</span>
            <div className="cy-quick-sb-empty-actions">
              <button type="button" className="cy-btn cy-btn-primary cy-btn-sm" onClick={onNewQuickChat}>
                <IconPlus size={12}/>{t("v1.quickNew")}
              </button>
              <button type="button" className="cy-btn cy-btn-sm" onClick={onOpenImportChats}>
                <IconDownload size={12}/>{t("v1.quickImport")}
              </button>
            </div>
          </div>)}
        {tab === "recent" && recentLimit < filteredSessions.length &&
          <button type="button" className="cy-sb-show-more" onClick={() => setRecentLimit(value => value + 60)}>{t("v1.quickLoadMore")}</button>}
        {connected.hosts.map(h => h.page.cursor && <button type="button" className="cy-sb-show-more" key={h.worker.id}
          onClick={() => connected.load(h.worker,true)} disabled={h.page.loading}>{h.worker.name} · {t("v1.quickLoadMore")}</button>)}
        {hasMore && <button type="button" className="cy-btn cy-btn-sm" disabled={loadingMore} onClick={onLoadMore}>
          {loadingMore ? t("common.loading") : t("v1.quickLoadMore")}
        </button>}
      </div>
    </aside>
  );
});
