import { ChatActionMenu } from "./ChatActionMenu";
import { quickChatIndex, quickChatSections } from "../lib/quickChatIndex";
import { ConnectedChats, HostRefresh, useStoredFlags } from "./ConnectedChats";
import { isDesktopWorker, isHarnessApp, desktopProduct } from "../lib/desktopWorkers";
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
  IconMore,
  IconPin,
  IconPlus,
  IconSearch,
  IconX,
  IconCompose,
  IconRefresh,
  IconMonitor,
  IconTerminal,
  IconSlidersHorizontal,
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
  onNewQuickChat: (project?: LocalProject) => void;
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
  const [menu, setMenu] = useState<{
    row: string;
    x: number;
    y: number;
    trigger: HTMLButtonElement;
    alignRight: boolean;
  } | null>(null);
  const closeMenu = React.useCallback(() => setMenu(null), []);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameError, setRenameError] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  const renameLock = useRef(false);
  const renameHintId = useId();
  const draft = measureChatTitle(renameDraft);
  const renameHint = draft.tooLong
    ? t("sidebar.renameOverLimit", { count: draft.used - draft.limit })
    : draft.invalid
      ? t("sidebar.renameInvalid")
      : renameError;

  const projectsById = useMemo(() => {
    const map = new Map<string, LocalProject>();
    for (const p of projects) {
      map.set(p.id, p);
    }
    return map;
  }, [projects]);

  const connected = React.useContext(ConnectedChats);
  const [collapsed, toggleSection] = useStoredFlags("subwake.quick.collapsed.v2");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [source, setSource] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const textFilter = searchQuery.trim();
  const hostFilter = connected.hosts.find((h) => h.worker.id === source);
  const filtered = Boolean(textFilter || projectFilter || hostFilter || showArchived);
  const closeSearch = () => {
    onSearchQueryChange("");
    setSearchOpen(false);
    searchButton.current?.focus();
  };
  const clearFilters = () => {
    onSearchQueryChange("");
    onProjectFilterChange("");
    if (showArchived) onToggleArchived();
    setSource("");
    setFiltersOpen(false);
    setSearchOpen(false);
  };
  const showSearch = () => {
    setSearchOpen(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleListKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !event.currentTarget.contains(target)) return;
    const disclosure = target.matches(".cy-quick-group-label,.cy-host-toggle[aria-expanded]");
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (disclosure) {
        event.preventDefault();
        if ((target.getAttribute("aria-expanded") === "true") !== (event.key === "ArrowRight")) target.click();
      } else if (event.key === "ArrowLeft") {
        const parent = target.closest(".cy-quick-folder,.cy-quick-group");
        parent?.querySelector<HTMLButtonElement>(".cy-host-toggle,.cy-quick-group-label")?.focus();
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const stops = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        ":is(.cy-quick-group-label,.cy-host-toggle,.cy-quick-open,.cy-quick-create,.cy-sb-show-more):enabled"
      )
    );
    const current = stops.indexOf(target);
    if (current < 0) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? stops.length - 1
          : Math.max(0, Math.min(stops.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
    stops[next]?.focus();
  };

  const [pinProjects, toggleProjectPin] = useStoredFlags("subwake.quick.pinned-projects.v1");
  const [pinRemote, toggleRemotePin] = useStoredFlags("subwake.quick.pinned-external.v1");
  const [expanded, toggleFolder] = useStoredFlags("subwake.quick.expanded-projects.v1");
  const [allProjects, setAllProjects] = useState(false);
  const [recentLimit, setRecentLimit] = useState(40);
  React.useEffect(() => setRecentLimit(40), [searchQuery, projectFilter, source, showArchived]);
  const index = useMemo(
    () =>
      quickChatIndex(sessions, projects, connected.hosts, pinRemote, {
        query: searchQuery,
        project: projectFilter,
        host: hostFilter?.worker.id,
        archived: showArchived,
      }),
    [sessions, projects, connected.hosts, pinRemote, searchQuery, projectFilter, hostFilter, showArchived]
  );
  const {
    pinned: pinnedSessions,
    folders,
    recent,
    hidden,
  } = useMemo(
    () =>
      quickChatSections(index, pinProjects, expanded, {
        filtered,
        projectsClosed: collapsed.projects,
        allProjects,
      }),
    [index, pinProjects, expanded, filtered, collapsed.projects, allProjects]
  );

  const onNew = (project?: LocalProject) => {
    clearFilters();
    onNewQuickChat(project);
  };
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

  const renderRow = (s: SessionSummary, folder?: string) => {
    const linked = index.rows.get(s.id);
    const remote = s.id.startsWith("linked:") ? linked : undefined;
    const worker = linked?.worker || connected.hosts.find((h) => h.worker.id === s.acp_worker_id)?.worker;
    const isSelected = !isNewDraft && selectedSessionId === s.id;
    const editKey = JSON.stringify([folder, s.id]);
    const isRenaming = renamingId === editKey;
    const activeMenu = menu?.row === editKey ? menu : null;
    const isOpening = remote && connected.busy === remote.key;
    const unavailable = !!(remote?.session.missing_transcript || remote?.session.ambiguous_transcript);
    const project = (s.project_id && projectsById.get(s.project_id)?.label) || linked?.projectName;
    const title = s.title || t("sidebar.untitled");
    const updated = s.updated > 1e12 ? Math.floor(s.updated / 1000) : s.updated;
    const detail = [
      title,
      project,
      worker?.name,
      formatTimeDivider(updated, locale),
      unavailable && t("v1.quickRemoteMissing"),
    ]
      .filter(Boolean)
      .join(" · ");
    const beginRename = () => {
      if (remote || renameLock.current) return;
      setRenameError("");
      setRenamingId(editKey);
      setRenameDraft(s.title || "");
    };
    const togglePin = () => {
      if (!s.pinned && collapsed.pinned) toggleSection("pinned");
      if (remote) toggleRemotePin(remote.key);
      else {
        if (linked && pinRemote[linked.key]) toggleRemotePin(linked.key);
        void onPinSession(s.id, !s.pinned);
      }
    };
    const SourceIcon = worker && isDesktopWorker(worker) ? IconMonitor : IconTerminal;
    const pinTitle = s.pinned ? t("v1.quickUnpin") : t("v1.quickPin");
    const archiveTitle = s.archived ? t("v1.quickUnarchive") : t("v1.quickArchive");
    return (
      <div
        key={s.id}
        data-chat-id={s.id}
        className={cn(
          "cy-quick-item",
          isSelected && "is-selected",
          isRenaming && "is-renaming",
          activeMenu && "is-menu-open"
        )}
        onContextMenu={(event) => {
          if (isRenaming) return;
          const trigger = event.currentTarget.querySelector<HTMLButtonElement>(".cy-quick-more");
          if (!trigger) return;
          event.preventDefault();
          setMenu({ row: editKey, x: event.clientX, y: event.clientY, trigger, alignRight: false });
        }}
        onBlur={(event) => {
          if (isRenaming && !event.currentTarget.contains(event.relatedTarget)) void commitRename(s);
        }}
      >
        {isRenaming ? (
          <>
            <input
              className="cy-quick-item-rename"
              value={renameDraft}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              aria-label={t("sidebar.renameTitle")}
              aria-invalid={Boolean(renameHint)}
              aria-describedby={renameHint ? renameHintId : undefined}
              readOnly={savingRename}
              onChange={(e) => {
                setRenameDraft(e.target.value);
                setRenameError("");
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" || e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.key === "Enter") void commitRename(s);
                  else setRenamingId(null);
                }
              }}
            />
            <button
              type="button"
              className="cy-icon-btn"
              title={t("common.confirm")}
              disabled={!draft.valid || savingRename}
              onClick={() => void commitRename(s)}
            >
              <IconCheck size={14} />
            </button>
            <button
              type="button"
              className="cy-icon-btn"
              title={t("app.cancel")}
              disabled={savingRename}
              onClick={() => setRenamingId(null)}
            >
              <IconX size={14} />
            </button>
            {renameHint && (
              <span className="cy-quick-rename-error" id={renameHintId} role="alert">
                {renameHint}
              </span>
            )}
          </>
        ) : (
          <>
            <button
              type="button"
              className="cy-quick-open"
              aria-current={isSelected ? "page" : undefined}
              title={detail}
              aria-label={detail}
              disabled={unavailable || !!(remote && connected.busy)}
              onClick={() => (remote ? connected.open(remote) : onSelectSession(s.id))}
              onKeyDown={(e) => {
                if (e.key === "F2") {
                  e.preventDefault();
                  beginRename();
                }
              }}
            >
              {worker && <SourceIcon size={14} className="cy-quick-owner" />}
              <span className="cy-quick-item-title">{title}</span>
              {s.running || isOpening ? (
                <IconRefresh size={12} className="cy-spin" />
              ) : s.unread_count > 0 ? (
                <span className="cy-quick-item-unread">{s.unread_count > 99 ? "99+" : s.unread_count}</span>
              ) : (
                updated > 0 && <time className="cy-quick-time">{shortDate(updated)}</time>
              )}
            </button>
            <button
              type="button"
              className="cy-icon-btn cy-quick-more"
              title={t("sidebar.chatActions")}
              aria-label={t("sidebar.chatActions") + " · " + title}
              aria-haspopup="menu"
              aria-expanded={Boolean(activeMenu)}
              onClick={(event) => {
                if (activeMenu) return closeMenu();
                const trigger = event.currentTarget;
                const { right, bottom } = trigger.getBoundingClientRect();
                setMenu({ row: editKey, x: right, y: bottom + 3, trigger, alignRight: true });
              }}
            >
              <IconMore size={16} />
            </button>
            {activeMenu && (
              <ChatActionMenu
                {...activeMenu}
                onClose={closeMenu}
                actions={[
                  { id: "pin", icon: <IconPin size={14} />, label: pinTitle, run: togglePin },
                  ...(!remote
                    ? [
                        {
                          id: "rename",
                          icon: <IconEdit size={14} />,
                          label: t("v1.quickRename"),
                          run: beginRename,
                        },
                        {
                          id: "archive",
                          icon: <IconArchive size={14} />,
                          label: archiveTitle,
                          run: () => void onArchiveSession(s.id, !s.archived),
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </>
        )}
      </div>
    );
  };

  const shortDate = useMemo(() => {
    const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const date = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" });
    return (ts: number) => {
      const value = new Date(ts * 1000);
      if (!Number.isFinite(value.getTime())) return "";
      return value.toDateString() === new Date().toDateString() ? time.format(value) : date.format(value);
    };
  }, [locale]);

  const section = (key: string, label: string, children: React.ReactNode, count?: number) => (
    <section className="cy-quick-group" data-section={key} aria-label={label}>
      <button
        type="button"
        className="cy-quick-group-label"
        aria-expanded={!collapsed[key]}
        onClick={() => toggleSection(key)}
      >
        <span>{label}</span>
        <IconChevronRight size={12} className={cn("cy-sb-chevron", !collapsed[key] && "is-open")} />
        {count != null && <small>{count}</small>}
      </button>
      {!collapsed[key] && children}
    </section>
  );
  const sourceHosts = connected.hosts.filter(
    (h) =>
      isHarnessApp(h.worker) || h === hostFilter || index.counts.has(h.worker.id) || h.page.error || h.page.loading
  );
  const scope =
    projectFilter === "__standalone__" ? t("v1.quickStandaloneOnly") : projectsById.get(projectFilter)?.label;
  const filterLabel = [scope, hostFilter?.worker.name, showArchived && t("v1.quickShowArchived")]
    .filter(Boolean)
    .join(" · ");

  return (
    <aside className="cy-quick-sb" aria-label={t("v1.quickTitle")}>
      <div className="cy-quick-sb-head">
        <button
          type="button"
          className="cy-icon-btn cy-inline-fold"
          title={t("titlebar.toggleSidebar")}
          aria-label={t("titlebar.toggleSidebar")}
          aria-expanded="true"
          onClick={onToggleSidebar}
        >
          <IconSidebarLeft size={17} />
        </button>
        <span className="cy-quick-sb-title">{t("v1.quickTitle")}</span>
        {draftButton}
        <button
          type="button"
          className={cn("cy-icon-btn", (filtersOpen || filterLabel) && "is-active")}
          title={t("v1.quickFilters")}
          aria-expanded={filtersOpen}
          aria-label={t("v1.quickFilters")}
          onClick={() => setFiltersOpen((v) => !v)}
        >
          <IconSlidersHorizontal size={16} />
        </button>
        <button
          type="button"
          className="cy-icon-btn"
          ref={searchButton}
          title={t("v1.quickSearchPlaceholder")}
          aria-expanded={searchOpen || !!textFilter}
          aria-label={t("v1.quickSearchPlaceholder")}
          onClick={() => (searchOpen || textFilter ? closeSearch() : showSearch())}
        >
          <IconSearch size={17} />
        </button>
      </div>
      <div className="cy-quick-shortcuts">
        <button
          type="button"
          className="cy-quick-shortcut"
          title={t("v1.quickNew") + " (Ctrl+N)"}
          aria-label={t("v1.quickNew")}
          onClick={() => onNew(projectsById.get(projectFilter))}
        >
          <IconCompose size={16} />
          {t("v1.quickNewLabel")}
          <kbd>Ctrl+N</kbd>
        </button>
        <button type="button" className="cy-quick-shortcut" title={t("v1.quickImport")} onClick={onOpenImportChats}>
          <IconDownload size={16} />
          {t("v1.quickShortImport")}
        </button>
      </div>
      {(searchOpen || textFilter) && (
        <div className="cy-quick-sb-search">
          <IconSearch size={14} />
          <input
            ref={inputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange(e.target.value)}
            placeholder={t("v1.quickSearchPlaceholder")}
            aria-label={t("v1.quickSearchPlaceholder")}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" || e.key === "ArrowDown") {
                e.preventDefault();
                const first = e.currentTarget
                  .closest("aside")
                  ?.querySelector<HTMLButtonElement>(".cy-quick-open:enabled");
                if (e.key === "Enter") first?.click();
                else first?.focus();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeSearch();
              }
            }}
          />
          <button type="button" className="cy-icon-btn" onClick={closeSearch} aria-label={t("common.close")}>
            <IconX size={13} />
          </button>
        </div>
      )}
      {filtersOpen ? (
        <div className="cy-quick-sb-filters">
          <CustomSelect
            className="cy-quick-sb-select"
            value={projectFilter}
            ariaLabel={t("v1.quickAllProjects")}
            options={[
              { value: "", label: t("v1.quickAllProjects") },
              { value: "__standalone__", label: t("v1.quickStandaloneOnly") },
              ...projects.map((p) => ({ value: p.id, label: p.label || basename(p.cwd) })),
            ]}
            onChange={onProjectFilterChange}
          />
          <button
            type="button"
            className={cn("cy-quick-sb-archive-btn", showArchived && "is-active")}
            onClick={onToggleArchived}
            aria-pressed={showArchived}
          >
            <IconArchive size={14} />
            {t("v1.quickShowArchived")}
          </button>
        </div>
      ) : null}
      {filterLabel && (
        <button type="button" className="cy-quick-reset" title={t("v1.quickClear")} onClick={clearFilters}>
          <span>{filterLabel}</span>
          <IconX size={13} />
        </button>
      )}
      <div className="cy-quick-sb-list" onKeyDown={handleListKey}>
        {connected.error && (
          <div role="alert" className="cy-host-error">
            {connected.error}
          </div>
        )}
        {!filtered &&
          pinnedSessions.length > 0 &&
          section(
            "pinned",
            t("navHost.pinned"),
            pinnedSessions.map((s) => renderRow(s)),
            pinnedSessions.length
          )}
        {!filtered &&
          folders.length > 0 &&
          section(
            "projects",
            t("navHost.projects"),
            <>
              {folders.map(([key, group]) => {
                const project = projectsById.get(key);
                const isPinned = !!pinProjects[key];
                const show = !!expanded[key];
                const pinTitle = t(isPinned ? "navHost.unpinProject" : "navHost.pinProject");
                return (
                  <div key={key} className="cy-quick-folder">
                    <div className="cy-host-head">
                      <button
                        type="button"
                        className="cy-host-toggle"
                        aria-expanded={show}
                        onClick={() => toggleFolder(key)}
                        title={project?.cwd || group.name}
                      >
                        <span className="cy-folder-symbol">
                          <IconFolder size={16} />
                          <IconChevronRight size={14} className={cn("cy-sb-chevron", show && "is-open")} />
                        </span>
                        <span>{group.name || t("navHost.loose")}</span>
                      </button>
                      <button
                        type="button"
                        className="cy-icon-btn cy-host-action"
                        aria-pressed={isPinned}
                        title={pinTitle}
                        aria-label={pinTitle}
                        onClick={() => toggleProjectPin(key)}
                      >
                        <IconPin size={14} />
                      </button>
                      {project && (
                        <button
                          type="button"
                          className="cy-icon-btn cy-host-action"
                          onClick={() => onNew(project)}
                          title={t("v1.quickStartHere")}
                          aria-label={t("v1.quickStartHere") + " · " + group.name}
                        >
                          <IconCompose size={14} />
                        </button>
                      )}
                    </div>
                    {show && (
                      <div className="cy-host-nested">
                        {!group.sessions.length && !project && (
                          <div className="cy-host-muted">{t("navHost.empty")}</div>
                        )}
                        {group.sessions.map((s) => renderRow(s, key))}
                        {!group.sessions.length && project && (
                          <button type="button" className="cy-quick-create" onClick={() => onNew(project)}>
                            <IconPlus size={14} />
                            {t("v1.quickProjectEmpty")}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {hidden > 0 && (
                <button
                  type="button"
                  className="cy-quick-create"
                  aria-expanded={allProjects}
                  onClick={() => setAllProjects((value) => !value)}
                >
                  <IconChevronRight size={13} className={cn("cy-sb-chevron", allProjects && "is-open")} />
                  {allProjects ? t("v1.quickFewerProjects") : t("v1.quickMoreProjects", { n: hidden })}
                </button>
              )}
            </>
          )}
        {filtered && (
          <div className="cy-quick-result-heading">{textFilter ? t("v1.quickResults") : t("navHost.chats")}</div>
        )}
        {filtered
          ? recent.slice(0, recentLimit).map((s) => renderRow(s))
          : (recent.length > 0 || !index.items.length || hasMore) &&
            section(
              "recent",
              t("v1.quickNewRecent"),
              recent.slice(0, recentLimit).map((s) => renderRow(s))
            )}
        {!index.items.length && (
          <div className="cy-quick-sb-empty">
            {t(showArchived ? "v1.quickNoArchive" : filtered ? "v1.quickNoMatch" : "v1.quickEmpty")}
            {filtered && (
              <button type="button" onClick={clearFilters}>
                {t("v1.quickClear")}
              </button>
            )}
          </div>
        )}
        {(filtered || !collapsed.recent) && recentLimit < recent.length && (
          <button type="button" className="cy-sb-show-more" onClick={() => setRecentLimit((v) => v + 40)}>
            {t("v1.quickLoadMore")}
          </button>
        )}
        {hasMore && (
          <button type="button" className="cy-sb-show-more" disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore ? t("common.loading") : t("v1.quickLoadMore")}
          </button>
        )}
        {!showArchived &&
          connected.hosts.map(
            (h) =>
              h.page.cursor &&
              (!hostFilter || hostFilter === h) && (
                <button
                  type="button"
                  className="cy-sb-show-more"
                  key={h.worker.id}
                  disabled={h.page.loading}
                  onClick={() => connected.load(h.worker, true)}
                >
                  {h.worker.name} · {t("v1.quickLoadMore")}
                </button>
              )
          )}
      </div>
      {sourceHosts.length > 0 && (
        <div className="cy-quick-sources">
          {section(
            "sources",
            t("v1.quickSources"),
            sourceHosts.map((h) => {
              const desktop = isHarnessApp(h.worker);
              const selected = h.worker.id === source;
              return (
                <div key={h.worker.id} className={cn("cy-host-head", selected && "is-current")}>
                  <button
                    type="button"
                    className="cy-host-toggle"
                    aria-pressed={selected}
                    onClick={() => setSource(selected ? "" : h.worker.id)}
                    title={h.page.error ? t("navHost.unavailable") : h.worker.name}
                  >
                    {desktop ? <IconMonitor size={15} /> : <IconTerminal size={15} />}
                    <span>{h.worker.name || desktopProduct(h.worker.kind)}</span>
                    {h.page.error ? (
                      <span className="cy-quick-error">!</span>
                    ) : (
                      <small>{index.counts.get(h.worker.id) ?? 0}</small>
                    )}
                  </button>
                  <HostRefresh host={h} />
                </div>
              );
            }),
            sourceHosts.length
          )}
        </div>
      )}
    </aside>
  );
});
