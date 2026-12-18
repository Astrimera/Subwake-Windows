import React, { useId, useMemo, useRef, useState } from "react";
import { measureChatTitle } from "../lib/composerDraft";
import type { LocalProject, SessionSummary } from "../types/protocol";
import { useI18n } from "../i18n";
import { basename, cn, formatTimeDivider } from "../lib/format";
import {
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

  const filteredSessions = useMemo(() => {
    return sessions
      .filter((s) => {
        if (s.chat_kind === "agent") return false;
        if (!showArchived && s.archived) return false;
        if (projectFilter === "__standalone__") {
          if (s.project_id) return false;
        } else if (projectFilter) {
          if (s.project_id !== projectFilter) return false;
        }
        return true;
      })
      .sort((a, b) => b.updated - a.updated);
  }, [projectFilter, sessions, showArchived]);

  const pinnedSessions = useMemo(
    () => filteredSessions.filter((s) => Boolean(s.pinned)),
    [filteredSessions]
  );

  const recentSessions = useMemo(
    () => filteredSessions.filter((s) => !s.pinned),
    [filteredSessions]
  );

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
    const isSelected = !isNewDraft && selectedSessionId === s.id;
    const isRenaming = renamingId === s.id;
    const proj = s.project_id ? projectsById.get(s.project_id) : undefined;
    const projectLabel = proj?.label || (s.cwd ? basename(s.cwd) : "");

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
          if (!isRenaming) onSelectSession(s.id);
        }}
        onKeyDown={(e) => {
          if (isRenaming || e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectSession(s.id);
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
            {projectLabel ? (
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
              {formatTimeDivider(
                s.updated > 1_000_000_000_000 ? Math.floor(s.updated / 1000) : s.updated,
                locale
              )}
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
              onClick={() => void onPinSession(s.id, !s.pinned)}
            >
              <IconPin size={12} />
            </button>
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

      <div className="cy-quick-sb-list">
        {filteredSessions.length === 0 ? (
          <div className="cy-quick-sb-empty">
            <IconZap size={22} />
            <span>{t("v1.quickEmpty")}</span>
            <div className="cy-quick-sb-empty-actions">
              <button
                type="button"
                className="cy-btn cy-btn-primary cy-btn-sm"
                onClick={onNewQuickChat}
              >
                <IconPlus size={12} />
                <span>{t("v1.quickNew")}</span>
              </button>
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                onClick={onOpenImportChats}
              >
                <IconDownload size={12} />
                <span>{t("v1.quickImport")}</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {pinnedSessions.length > 0 ? (
              <div className="cy-quick-sb-group">
                <div className="cy-quick-sb-group-title">
                  <span>{t("v1.quickPinnedSection")}</span>
                  <span className="cy-tabular">{pinnedSessions.length}</span>
                </div>
                {pinnedSessions.map(renderRow)}
              </div>
            ) : null}

            {recentSessions.length > 0 ? (
              <div className="cy-quick-sb-group">
                <div className="cy-quick-sb-group-title">
                  <span>{t("v1.quickRecentSection")}</span>
                  <span className="cy-tabular">{recentSessions.length}</span>
                </div>
                {recentSessions.map(renderRow)}
              </div>
            ) : null}

            {hasMore ? (
              <button
                type="button"
                className="cy-btn cy-btn-sm"
                disabled={loadingMore}
                onClick={onLoadMore}
              >
                {loadingMore ? t("common.loading") : t("v1.quickLoadMore")}
              </button>
            ) : null}
          </>
        )}
      </div>
    </aside>
  );
});
