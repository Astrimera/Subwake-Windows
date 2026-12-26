import { languageOptions } from "../i18n";
import { translate as translateUi } from "../i18n";
import { useModalDialog } from "../lib/dialogFocus";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { settingsShortcuts, type SettingsTarget } from "../lib/settingsSearch";
import { catalogSearch } from "../lib/catalogSearch";
import { delegationRole } from "../lib/v1Delegation";
import type { DraftLocation } from "../lib/composerDraft";
import type { AppPageId, SessionSummary, ThemePreference, V1Project } from "../types/protocol";
import type { ResponsibilityView } from "../lib/responsibilities";
import { workScheduleLabel } from "../lib/workSchedule";
import { useI18n } from "../i18n";
import { ACTIVE_AGENT_STATUSES, cn } from "../lib/format";
import {
  IconActivity,
  IconBook,
  IconBot,
  IconCalendar,
  IconChat,
  IconCheck,
  IconCompose,
  IconCpu,
  IconDownload,
  IconFolder,
  IconFolderPlus,
  IconGlobe,
  IconHistory,
  IconLanguages,
  IconMoon,
  IconPin,
  IconPlug,
  IconPuzzle,
  IconSearch,
  IconSettings,
  IconSidebarLeft,
  IconSidebarRight,
  IconSparkles,
  IconSun,
  IconTerminal,
  IconUsers,
  IconZap,
} from "./Icons";

export interface CommandPaletteProps {
  open: boolean;
  drafts: DraftLocation[];
  draftsOnly: boolean;
  onChangeDraftsOnly: (only: boolean) => void;
  onResumeDraft: (draft: DraftLocation) => void;
  sessions: SessionSummary[];
  projects?: ReadonlyMap<string, V1Project>;
  plans?: ResponsibilityView[];
  onOpenPlan?: (id: string) => void;
  coordinatorName?: string | null;
  onClose: () => void;
  onSelectSession: (id: string) => void;
  onNavigatePage?: (page: AppPageId) => void;
  onNewChat: () => void;
  quickActive?: boolean;
  onNewQuickChat?: () => void;
  onNewProject: () => void;
  onOpenGlobal: () => void;
  onOpenHistory: () => void;
  onSearchHistory?: (query: string) => void;
  onOpenSetting?: (target: SettingsTarget) => void;
  developerMode?: boolean;
  onOpenModels: () => void;
  onOpenCliWorkers?: () => void;
  onOpenMonitor: () => void;
  onOpenHarnessImport?: () => void;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
  onChangeTheme: (pref: ThemePreference) => void;
}

interface PaletteItem {
  id: string;
  group: "actions" | "sessions" | "appearance" | "plans";
  label: string;
  subtitle?: string;
  keywords: string;
  icon: React.ReactNode;
  shortcut?: string;
  activeCheck?: boolean;
  running?: boolean;
  unreadCount?: number;
  run: () => void;
}


export function CommandPalette({
  open,
  drafts,
  draftsOnly,
  onChangeDraftsOnly,
  onResumeDraft,
  projects,
  plans,
  onOpenPlan,
  sessions,
  coordinatorName = null,
  onClose,
  onSelectSession,
  onNavigatePage,
  onNewChat,
  quickActive,
  onNewQuickChat,
  onNewProject,
  onOpenGlobal,
  onOpenHistory,
  onOpenModels,
  onSearchHistory,
  onOpenSetting,
  developerMode = false,
  onOpenCliWorkers,
  onOpenMonitor,
  onOpenHarnessImport,
  onToggleSidebar,
  onToggleInspector,
  onChangeTheme,
}: CommandPaletteProps) {
  const { preference, locale, setPreference: setLocalePref, t } = useI18n();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = React.useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const dialogRef = useModalDialog(open, inputRef);
  React.useLayoutEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
  }, [open]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const actions: PaletteItem[] = [
      {
        id: "act:new-chat",
        group: "actions",
        shortcut: quickActive && onNewQuickChat ? undefined : "Ctrl+N",
        label: t("command.newChat"),
        keywords: "new chat conversation compose 新对话 新建对话 独立",
        icon: <IconCompose size={15} />,
        run: onNewChat,
      },
      {
        id: "act:new-project",
        group: "actions",
        label: t("command.newProject"),
        keywords: "new project folder directory 新建项目 文件夹 目录",
        icon: <IconFolderPlus size={15} />,
        run: onNewProject,
      },
      {
        id: "act:global",
        group: "actions",
        label: coordinatorName?.trim()
          ? `${t("command.openGlobal")} · ${coordinatorName.trim()}`
          : t("command.openGlobal"),
        keywords: `global top-level subwake coordinator 顶层 全局 跨项目 总控 ${coordinatorName?.trim() || ""}`,
        icon: <IconGlobe size={15} />,
        run: onOpenGlobal,
      },
      {
        id: "act:history",
        group: "actions",
        label: t("command.openHistory"),
        keywords: "history threads search resume 历史对话 搜索 续接",
        icon: <IconHistory size={15} />,
        run: onOpenHistory,
      },
      {
        id: "act:models",
        group: "actions",
        label: t("command.openModels"),
        keywords: "models api chatgpt openai connections settings 模型 连接 配置",
        icon: <IconCpu size={15} />,
        run: onOpenModels,
      },
      ...(onOpenCliWorkers
        ? [
            {
              id: "act:cli-workers",
              group: "actions" as const,
              label: t("command.openCliWorkers"),
              keywords:
                "cli acp worker antigravity agy claude codex gemini opencode aider chatgpt desktop windows 外部 终端 连接 接入 桌面 窗口",
              icon: <IconTerminal size={15} />,
              run: onOpenCliWorkers,
            },
          ]
        : []),
      {
        id: "act:monitor",
        group: "actions",
        label: t("command.openMonitor"),
        keywords: "monitor agents tasks runtime supervisor 代理 任务 监控",
        icon: <IconActivity size={15} />,
        run: onOpenMonitor,
      },
      ...(onOpenHarnessImport
        ? [
            {
              id: "act:harness-import",
              group: "actions" as const,
              label: t("command.openHarnessImport"),
              keywords: "import harness codex claude opencode gemini skills mcp chats 导入 迁移 对话",
              icon: <IconDownload size={15} />,
              run: onOpenHarnessImport,
            },
          ]
        : []),
      ...(onNavigatePage
        ? [
            {
              id: "act:page-quick",
              group: "actions" as const,
              label: t("command.openQuick"),
              keywords: "quick chat fast standalone conversation 快速 对话",
              icon: <IconZap size={15} />,
              run: () => onNavigatePage("quick"),
            },
            {
              id: "act:page-skills",
              group: "actions" as const,
              label: t("command.openSkills"),
              keywords: "skills skill.md library 技能 技能库",
              icon: <IconBook size={15} />,
              run: () => onNavigatePage("skills"),
            },
            {
              id: "act:page-plugins",
              group: "actions" as const,
              label: t("command.openPlugins"),
              keywords: "plugins apps marketplace install 插件 市场 应用",
              icon: <IconPuzzle size={15} />,
              run: () => onNavigatePage("plugins"),
            },
            {
              id: "act:page-mcp",
              group: "actions" as const,
              label: t("command.openMcp"),
              keywords: "mcp connectors servers tools oauth 服务器 连接器 工具",
              icon: <IconPlug size={15} />,
              run: () => onNavigatePage("mcp"),
            },
            {
              id: "act:page-agents",
              group: "actions" as const,
              label: t("command.openAgents"),
              keywords: "agents roles hooks claude cursor migration import 角色 迁移",
              icon: <IconUsers size={15} />,
              run: () => onNavigatePage("agents"),
            },
            {
              id: "act:page-automations",
              group: "actions" as const,
              label: t("command.openAutomations"),
              keywords: "automations schedule cron timer recurring 定时任务 自动化 计划",
              icon: <IconCalendar size={15} />,
              run: () => onNavigatePage("automations"),
            },
            {
              id: "act:page-browser",
              group: "actions" as const,
              label: t("nav.browser"),
              keywords: "内置浏览器 网页 分屏 browser web",
              icon: <IconGlobe size={15} />,
              shortcut: "Ctrl+9",
              run: () => onNavigatePage("browser"),
            },
            {
              id: "act:page-settings",
              group: "actions" as const,
              label: t("command.openSettings"),
              shortcut: "Ctrl+,",
              keywords: "settings features 设置",
              icon: <IconSettings size={15} />,
              run: () => onNavigatePage("settings"),
            },
          ]
        : []),
      {
        id: "act:toggle-sidebar",
        group: "actions",
        label: t("command.toggleSidebar"),
        keywords: "sidebar left panel collapse expand 侧栏 左侧 折叠 展开",
        icon: <IconSidebarLeft size={15} />,
        shortcut: "Ctrl+B",
        run: onToggleSidebar,
      },
      {
        id: "act:toggle-inspector",
        group: "actions",
        label: t("command.toggleWorkspace"),
        shortcut: "Ctrl+J",
        keywords: "workspace inspector right panel tasks 右侧 工作区 折叠 展开",
        icon: <IconSidebarRight size={15} />,
        run: onToggleInspector,
      },
    ];

    if (onNewQuickChat) {
      actions.splice(quickActive ? 0 : 1, 0, {
        id: "act:new-quick-chat",
        group: "actions",
        shortcut: quickActive ? "Ctrl+N" : undefined,
        label: t("v1.quickNew"),
        keywords: "quick chat new conversation 快速对话 新建对话",
        icon: <IconCompose size={15} />,
        run: onNewQuickChat,
      });
    }

    const sortedSessions = [...sessions].sort(
      (a, b) => (b.updated || b.created) - (a.updated || a.created)
    );

    const sessionItems: PaletteItem[] = sortedSessions.map((s) => {
      const isGlobal = s.scope === "global";
      const project = s.project_id ? projects?.get(s.project_id) : undefined;
      const role = delegationRole({ id: s.id, kind: s.chat_kind ?? "", mode: s.mode }, project?.manager_chat_id);
      const isWorker = role === "worker";
      const isProjectManager = role === "manager";
      const isQuick = s.mode === "quick" && !isWorker;
      const isPinned = Boolean(s.pinned) && !isGlobal;
      const isRunning = Boolean(
        s.running || ACTIVE_AGENT_STATUSES.has(s.status)
      );
      const label = isGlobal
        ? coordinatorName?.trim() || s.title || t("sidebar.globalSubwake")
        : s.title || t("chat.defaultTitle");
      const roleName = isWorker ? t("delegation.roleWorker")
        : isProjectManager ? t("delegation.roleManager")
        : isQuick ? t("v1.quickTitle") : "";
      const subtitle = isGlobal
        ? t("sidebar.globalSubwakeDesc")
        : [roleName, s.cwd].filter(Boolean).join(" · ");

      return {
        id: `session:${s.id}`,
        group: "sessions",
        label,
        subtitle,
        keywords: `${s.title} ${s.cwd} ${project?.title ?? ""} ${isGlobal ? `global top-level 顶层 总控 ${coordinatorName?.trim() || ""}` : isWorker ? "worker agent 执行代理" : isProjectManager ? "project manager 项目 负责人" : isQuick ? "quick chat 快速对话" : ""}`,
        icon: isGlobal ? (
          <IconGlobe size={15} />
        ) : isWorker ? (
          <IconBot size={14} />
        ) : isPinned ? (
          <IconPin size={14} />
        ) : isProjectManager ? (
          <IconFolder size={14} />
        ) : (
          <IconChat size={14} />
        ),
        running: isRunning,
        unreadCount: s.unread_count,
        run: () => onSelectSession(s.id),
      };
    });

    const appearance: PaletteItem[] = [
      {
        id: "app:theme-dark",
        group: "appearance",
        label: t("command.switchDark"),
        keywords: "theme dark obsidian night appearance 暗色 主题 深色 外观",
        icon: <IconMoon size={15} />,
        run: () => onChangeTheme("dark"),
      },
      {
        id: "app:theme-light",
        group: "appearance",
        label: t("command.switchLight"),
        keywords: "theme light alabaster day appearance 亮色 主题 浅色 外观",
        icon: <IconSun size={15} />,
        run: () => onChangeTheme("light"),
      },
      {
        id: "app:theme-prism",
        group: "appearance",
        label: t("command.switchPrism"),
        keywords: "theme prism aurora opal fluid glow dark light colorful rainbow iridescent 炫彩 极光 流体 光效 深色 浅色 彩色 渐变 主题 外观",
        icon: <IconSparkles size={15} className="cy-prism-accent-icon" />,
        run: () => onChangeTheme("prism"),
      },
      {
        id: "app:theme-system",
        group: "appearance",
        label: t("app.themeSystem"),
        keywords: "theme system auto appearance 跟随系统 自动 主题 外观",
        icon: <IconSparkles size={15} />,
        run: () => onChangeTheme("system"),
      },
      ...languageOptions(t("app.langSystem")).map(({ value, label }): PaletteItem => ({
        id: "app:lang-" + value,
        group: "appearance",
        label: t("app.language") + " · " + label,
        keywords: "language locale 语言 語言 言語 idioma langue sprache " + value + " " + label,
        icon: <IconLanguages size={15} />,
        activeCheck: preference === value,
        run: () => setLocalePref(value),
      })),
    ];

    return [...actions, ...sessionItems, ...appearance];
  }, [
    coordinatorName,
    sessions,
    projects,
    locale,
    t,
    onNewChat,
    onNewQuickChat,
    quickActive,
    onNewProject,
    onOpenGlobal,
    onOpenHistory,
    onOpenModels,
    onOpenCliWorkers,
    onOpenMonitor,
    onNavigatePage,
    onToggleSidebar,
    onToggleInspector,
    onSelectSession,
    onChangeTheme,
    setLocalePref,
    preference,
  ]);

  const { grouped, flatItems } = useMemo(() => {
    const search = query.trim();
    const matches = catalogSearch(search);
    if (draftsOnly || (drafts.length && /^(?:草稿箱?|drafts?)$/i.test(search))) {
      const items: PaletteItem[] = [];
      for (const draft of drafts) {
        const { session, target } = draft;
        const label = session?.title || (draft.quick ? t("v1.quickNew") : t("sidebar.draftNewChat"));
        const place = target?.kind === "project" ? target.label : target ? t("browser.noProject") : "";
        const path = target?.kind === "project" ? target.cwd : session?.cwd;
        const scope = draft.quick ? t("v1.quickTitle") : t("nav.subwake");
        if (draftsOnly && !matches(label, place, path, scope)) continue;
        items.push({
          id: "draft:" + draft.key, group: "sessions",
          label: [label, place].filter(Boolean).join(" · "),
          subtitle: [scope, path].filter(Boolean).join(" · "), keywords: "",
          icon: <IconCompose size={15} />, run: () => onResumeDraft(draft),
        });
      }
      return { grouped: [{ key: "drafts", title: t("command.openDrafts"), items }], flatItems: items };
    }

    const actions: PaletteItem[] = [];
    const sessionMatches: PaletteItem[] = [];
    const appearance: PaletteItem[] = [];

    for (const item of allItems) {
      if (!matches(item.label, item.subtitle, item.keywords)) continue;
      if (item.group === "actions") {
        actions.push(item);
      } else if (item.group === "sessions") {
        if (!search && sessionMatches.length >= 12) continue;
        if (sessionMatches.length >= 40) continue;
        sessionMatches.push(item);
      } else {
        appearance.push(item);
      }
    }

    if (search && onOpenSetting) {
      for (const { target, label, keywords } of settingsShortcuts(t, developerMode)) {
        if (!matches(label, keywords, "settings 设置")) continue;
        actions.push({
          id: "setting:" + target.section + ":" + (target.anchor || ""),
          label,
          group: "actions",
          subtitle: t("settings.title"),
          keywords,
          icon: <IconSettings size={15} />,
          run: () => onOpenSetting(target),
        });
      }
    }

    const groups: Array<{
      key: "actions" | "sessions" | "appearance" | "history" | "plans" | "recent" | "more";
      title: string;
      items: PaletteItem[];
    }> = [];

    if (actions.length > 0) {
      groups.push({
        key: "actions",
        title: t("command.groupActions"),
        items: !search && sessionMatches.length ? actions.splice(0, 3) : actions,
      });
    }
    if (!search && sessionMatches.length) {
      groups.push({ key: "recent", title: t("v1.quickRecentSection"), items: sessionMatches.splice(0, 4) });
      if (actions.length) groups.push({ key: "more", title: t("command.moreActions"), items: actions });
    }
    if (search && plans?.length && onOpenPlan) {
      const results: PaletteItem[] = [];
      for (const item of plans) {
        const name = item.project_id ? projects?.get(item.project_id)?.title : undefined;
        const trigger = workScheduleLabel(item.plan.trigger, locale === "zh-CN");
        if (!matches(item.plan.title, name, trigger, "定时 计划 事项 schedules plans")) continue;
        results.push({
          id: "plan:" + item.id, label: item.plan.title, group: "plans",
          subtitle: [name, trigger, item.paused ? (translateUi(locale, "ui.Paused")) : null].filter(Boolean).join(" · "),
          keywords: "", icon: <IconCalendar size={15}/>, run: () => onOpenPlan(item.id),
        });
        if (results.length >= 16) break;
      }
      if (results.length) groups.push({ key: "plans", title: t("workChat.work"), items: results });
    }
    if (sessionMatches.length > 0) {
      groups.push({
        key: "sessions",
        title: t("command.groupSessions"),
        items: sessionMatches,
      });
    }
    if (appearance.length > 0) {
      groups.push({
        key: "appearance",
        title: t("command.groupAppearance"),
        items: appearance,
      });
    }

    if (search && onSearchHistory) {
      const lookup: PaletteItem = {
        id: "lookup:messages",
        group: "actions",
        label: t("command.queryHistory", { query: search }),
        keywords: "",
        icon: <IconHistory size={15} />,
        run: () => onSearchHistory(search),
      };
      groups.push({ key: "history", title: t("command.openHistory"), items: [lookup] });
    }
    return { grouped: groups, flatItems: groups.flatMap((group) => group.items) };
  }, [allItems, query, t, projects, plans, onOpenPlan, locale, onOpenSetting, onSearchHistory, developerMode, draftsOnly, drafts, onResumeDraft]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, draftsOnly]);

  useEffect(() => {
    if (activeIndex >= flatItems.length && flatItems.length > 0) {
      setActiveIndex(flatItems.length - 1);
    }
  }, [activeIndex, flatItems.length]);

  useEffect(() => {
    if (!open) return;
    const el = itemRefs.current[activeIndex];
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, open, query]);

  const executeItem = useCallback(
    (item: PaletteItem | undefined) => {
      if (!item) return;
      onClose();
      item.run();
    },
    [onClose]
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (flatItems.length === 0 || e.target !== inputRef.current) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % flatItems.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex(
          (prev) => (prev - 1 + flatItems.length) % flatItems.length
        );
      } else if (e.key === "Home") {
        e.preventDefault();
        setActiveIndex(0);
      } else if (e.key === "End") {
        e.preventDefault();
        setActiveIndex(flatItems.length - 1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        executeItem(flatItems[activeIndex]);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, flatItems, activeIndex, onClose, executeItem]);

  if (!open) return null;

  itemRefs.current.length = flatItems.length;
  let runningIndex = 0;

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      className="cy-modal-backdrop cy-cmd-backdrop"
      aria-modal="true"
      aria-label={t("titlebar.commandPalette")}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="cy-cmd-dialog">
        <div className="cy-cmd-input-row">
          <IconSearch size={16} className="cy-cmd-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="cy-cmd-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={draftsOnly ? t("command.filterDrafts") : t("command.placeholder")}
            aria-label={draftsOnly ? t("command.filterDrafts") : t("command.placeholder")}
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-activedescendant={flatItems[activeIndex] ? listId + "-" + activeIndex : undefined}
            aria-autocomplete="list"
            autoComplete="off"
            spellCheck={false}
          />
          {(drafts.length > 0 || draftsOnly) && (
            <button type="button" className="cy-btn cy-btn-sm cy-cmd-draft-filter"
              aria-pressed={draftsOnly}
              title={t("command.openDrafts") + " · Ctrl+Shift+K"}
              onClick={() => {
                onChangeDraftsOnly(!draftsOnly);
                setQuery("");
                inputRef.current?.focus();
              }}>
              <IconCompose size={13} />{t("command.draftCount", { count: drafts.length })}
            </button>
          )}
          <button
            type="button"
            className="cy-cmd-esc-btn"
            onClick={onClose}
            title={t("app.close")}
            aria-label={t("app.close")}
          >
            <kbd className="cy-kbd">ESC</kbd>
          </button>
        </div>

        <div className="cy-cmd-results" role="listbox" id={listId}>
          {flatItems.length === 0 ? (
            <div className="cy-cmd-empty">{draftsOnly && !drafts.length ? t("command.noDrafts") : t("command.noResults")}</div>
          ) : (
            grouped.map((section) => (
              <div key={section.key} className="cy-cmd-group" role="group" aria-label={section.title}>
                <div className="cy-cmd-group-title">{section.title}</div>
                {section.items.map((item) => {
                  const idx = runningIndex++;
                  const isActive = idx === activeIndex;
                  return (
                    <button
                      key={item.id}
                      ref={(el) => {
                        itemRefs.current[idx] = el;
                      }}
                      type="button"
                      id={listId + "-" + idx}
                      role="option"
                      tabIndex={-1}
                      aria-selected={isActive}
                      className={cn("cy-cmd-item", isActive && "is-active")}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseMove={() => setActiveIndex(idx)}
                      onClick={() => executeItem(item)}
                    >
                      <span className="cy-cmd-item-icon" aria-hidden="true">
                        {item.icon}
                      </span>
                      <span className="cy-cmd-item-text">
                        <span className="cy-cmd-item-label">{item.label}</span>
                        {item.subtitle && (
                          <span className="cy-cmd-item-sub">{item.subtitle}</span>
                        )}
                      </span>
                      <span className="cy-cmd-item-meta">
                        {item.running && (
                          <span
                            className="cy-status-dot"
                            data-tone="active"
                            aria-hidden="true"
                          />
                        )}
                        {item.unreadCount !== undefined && item.unreadCount > 0 && (
                          <span className="cy-sb-unread cy-tabular">
                            {item.unreadCount > 99 ? "99+" : item.unreadCount}
                          </span>
                        )}
                        {item.activeCheck && (
                          <IconCheck size={14} className="cy-cmd-check" />
                        )}
                        {item.shortcut && (
                          <kbd className="cy-kbd">{item.shortcut}</kbd>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="cy-cmd-footer" aria-hidden="true">
          <span className="cy-cmd-hint">
            <kbd className="cy-kbd">↑</kbd>
            <kbd className="cy-kbd">↓</kbd>
          </span>
          <span className="cy-cmd-hint">
            <kbd className="cy-kbd">↵</kbd>
            <span>{t("app.confirm")}</span>
          </span>
          <span className="cy-cmd-hint">
            <kbd className="cy-kbd">ESC</kbd>
            <span>{t("app.close")}</span>
          </span>
        </div>
      </div>
    </dialog>
  );
}
