import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CoordinatorState,
  GitStatusResponse,
  ModelConnections,
  SessionSummary,
  SvgDocumentRef,
} from "../types/protocol";
import { useI18n } from "../i18n";
import { ACTIVE_AGENT_STATUSES, cn } from "../lib/format";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import { isV1RunActive } from "../lib/v1Adapters";
import {
  IconActivity,
  IconBot,
  IconCode,
  IconFolder,
  IconFolderOpen,
  IconGitBranch,
  IconLayers,
  IconMaximize,
  IconMinimize,
  IconSidebarRight,
  IconTerminal,
} from "./Icons";
import { TaskArchitecture } from "./TaskArchitecture";
import { AgentGroups } from "./AgentGroups";
import { GitChangesPanel } from "./GitChangesPanel";
import { EventTimeline } from "./EventTimeline";
import "../styles/inspector.css";

export type InspectorMode = "collapsed" | "normal" | "expanded";
type InspectorTab = "tasks" | "agents" | "changes" | "events";

export interface RightInspectorProps {
  mode: InspectorMode;
  onChangeMode: (mode: InspectorMode) => void;
  state: CoordinatorState | null;
  session: SessionSummary | null;
  workspacePath: string;
  delegationEnabled?: boolean;
  preferAgentsTab?: boolean;
  connections?: ModelConnections | null;
  onInterruptAgent: (threadId: string, turnId: string) => Promise<void>;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onOpenArtifact: (sessionId: string, path: string) => Promise<void>;
  onReviewGitChanges?: (prompt: string) => void;
  onOpenChat?: (chatId: string, scrollToSeq?: number) => void;
  onOpenV1File?: (fileId: string, name?: string) => void;
  onFollowUpTask?: (taskId: string, text: string) => Promise<void>;
  onReviewTask?: (taskId: string, expectedRunId: string, note: string) => Promise<void>;
}

const TAB_ORDER: InspectorTab[] = ["tasks", "agents", "changes", "events"];
const GIT_POLL_INTERVAL_MS = 6000;

export function RightInspector({
  mode,
  onChangeMode,
  state,
  session,
  workspacePath,
  delegationEnabled,
  preferAgentsTab,
  connections,
  onInterruptAgent,
  onOpenSvg,
  onOpenArtifact,
  onReviewGitChanges,
  onOpenChat,
  onOpenV1File,
  onFollowUpTask,
  onReviewTask,
}: RightInspectorProps) {
  const { t } = useI18n();
  const [manualTab, setManualTab] = useState<InspectorTab | null>(null);
  const [gitStatus, setGitStatus] = useState<GitStatusResponse | null>(null);
  const [gitLoading, setGitLoading] = useState<boolean>(false);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const gitReqSeqRef = useRef<number>(0);
  const gitStatusCwdRef = useRef<string>("");
  const prevTabRef = useRef<InspectorTab | null>(null);

  const sessionId = session?.id ?? state?.selected ?? null;
  const rootThreadId = session?.thread_id ?? null;

  useEffect(() => {
    setManualTab(null);
  }, [sessionId]);

  const tasks = state?.tasks ?? [];
  const agents = state?.agents ?? [];
  const events = state?.events ?? [];

  const models = useMemo(() => {
    const raw = state?.models ?? [];
    const customIds = new Set<string>();
    if (connections) {
      for (const cm of connections.models || []) {
        if (cm.id) customIds.add(cm.id);
      }
      for (const pm of connections.preferenceModels || []) {
        if (pm.source === "api" && pm.id) customIds.add(pm.id);
      }
    }
    const allowOpenAi =
      !connections || Boolean(connections.openai || connections.chatgpt);

    return raw.filter((model) => {
      const id = model.id || model.model || "";
      if (
        !id ||
        id === "subwake-unconfigured" ||
        model.model === "subwake-unconfigured"
      ) {
        return false;
      }
      if (allowOpenAi) return true;
      return id.startsWith("subwake-custom-") || customIds.has(id);
    });
  }, [state?.models, connections]);

  const nonRootAgents = useMemo(
    () =>
      agents.filter(
        (agent) => agent.thread_id && agent.thread_id !== rootThreadId
      ),
    [agents, rootThreadId]
  );

  const activeSubagentCount = useMemo(
    () =>
      nonRootAgents.filter(
        (agent) =>
          isV1RunActive(agent.status) ||
          ACTIVE_AGENT_STATUSES.has(agent.status || "")
      ).length,
    [nonRootAgents]
  );

  const hasOutgoingTasks = useMemo(
    () => tasks.some((tk) => tk.source_chat_id === sessionId),
    [tasks, sessionId]
  );

  const activeTab: InspectorTab =
    manualTab !== null
      ? manualTab
      : nonRootAgents.length > 0 && (preferAgentsTab || !hasOutgoingTasks)
        ? "agents"
        : "tasks";

  const activeTabIndex = TAB_ORDER.indexOf(activeTab);
  const displayPath = session?.cwd || workspacePath || "";
  const isCollapsed = mode === "collapsed";
  const isExpanded = mode === "expanded";

  const fetchGitStatus = useCallback(
    async (targetCwd: string, showSpinner: boolean) => {
      if (!targetCwd || !hasDesktopBridge()) {
        return;
      }
      const reqId = ++gitReqSeqRef.current;
      if (showSpinner) {
        setGitLoading(true);
      }
      try {
        const res = await desktopBridge.gitStatus(targetCwd);
        if (gitReqSeqRef.current !== reqId) return;
        setGitStatus(res);
        gitStatusCwdRef.current = targetCwd;
      } catch {
        if (gitReqSeqRef.current !== reqId) return;
        if (gitStatusCwdRef.current !== targetCwd) {
          setGitStatus({
            isRepo: false,
            cwd: targetCwd,
            branch: null,
            upstream: null,
            ahead: 0,
            behind: 0,
            staged: [],
            unstaged: [],
            untracked: [],
            totalCount: 0,
          });
        }
      } finally {
        if (gitReqSeqRef.current === reqId) {
          setGitLoading(false);
        }
      }
    },
    []
  );

  // Reset git state immediately when workspace path changes
  useEffect(() => {
    gitReqSeqRef.current += 1;
    if (!displayPath) {
      gitStatusCwdRef.current = "";
      setGitStatus(null);
      setGitLoading(false);
      return;
    }
    if (gitStatusCwdRef.current !== displayPath) {
      gitStatusCwdRef.current = "";
      setGitStatus(null);
    }
  }, [displayPath]);

  // Poll git status on cwd change, focus/visibility regain, and every 6s while open & visible
  useEffect(() => {
    if (!displayPath || isCollapsed || !hasDesktopBridge()) {
      return;
    }

    const isInitialForCwd = gitStatusCwdRef.current !== displayPath;
    void fetchGitStatus(displayPath, isInitialForCwd);

    const handleFocus = () => {
      void fetchGitStatus(displayPath, false);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void fetchGitStatus(displayPath, false);
      }
    };

    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchGitStatus(displayPath, false);
      }
    }, GIT_POLL_INTERVAL_MS);

    return () => {
      gitReqSeqRef.current += 1;
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.clearInterval(timer);
    };
  }, [displayPath, isCollapsed, fetchGitStatus]);

  // Trigger an immediate refresh when the user switches into the Changes tab
  useEffect(() => {
    const prevTab = prevTabRef.current;
    prevTabRef.current = activeTab;
    if (
      prevTab !== "changes" &&
      activeTab === "changes" &&
      displayPath &&
      !isCollapsed &&
      hasDesktopBridge()
    ) {
      void fetchGitStatus(displayPath, gitStatusCwdRef.current !== displayPath);
    }
  }, [activeTab, displayPath, isCollapsed, fetchGitStatus]);

  const handleManualGitRefresh = useCallback(() => {
    if (!displayPath) return;
    void fetchGitStatus(displayPath, true);
  }, [displayPath, fetchGitStatus]);

  const handleOpenInApp = useCallback(
    (target: "explorer" | "terminal" | "vscode") => {
      if (!displayPath || !hasDesktopBridge()) return;
      void desktopBridge.openInApp(displayPath, target).catch(() => {});
    },
    [displayPath]
  );

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % TAB_ORDER.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = TAB_ORDER.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      setManualTab(TAB_ORDER[nextIndex]);
      tabRefs.current[nextIndex]?.focus();
    }
  };

  const gitChangeCount = gitStatus?.isRepo ? gitStatus.totalCount : 0;

  return (
    <aside
      className="cy-inspector"
      data-mode={mode}
      aria-label={t("inspector.title")}
      aria-hidden={isCollapsed}
    >
      <div className="cy-inspector-inner">
        <header className="cy-inspector-header">
          <div className="cy-inspector-header-top">
            <div className="cy-inspector-eyebrow">
              <span className="cy-inspector-beacon" aria-hidden="true" />
              <span>{t("inspector.title")}</span>
            </div>

            <div className="cy-inspector-actions">
              <button
                type="button"
                className={cn("cy-icon-btn", isExpanded && "is-active")}
                tabIndex={isCollapsed ? -1 : 0}
                title={
                  isExpanded
                    ? t("inspector.restoreWidth")
                    : t("inspector.expandWide")
                }
                aria-label={
                  isExpanded
                    ? t("inspector.restoreWidth")
                    : t("inspector.expandWide")
                }
                aria-pressed={isExpanded}
                onClick={() => onChangeMode(isExpanded ? "normal" : "expanded")}
              >
                {isExpanded ? (
                  <IconMinimize size={14} />
                ) : (
                  <IconMaximize size={14} />
                )}
              </button>

              <button
                type="button"
                className="cy-icon-btn"
                tabIndex={isCollapsed ? -1 : 0}
                title={t("inspector.collapse")}
                aria-label={t("inspector.collapse")}
                onClick={() => onChangeMode("collapsed")}
              >
                <IconSidebarRight size={14} />
              </button>
            </div>
          </div>

          {displayPath && (
            <div className="cy-inspector-workspace-meta">
              <div className="cy-inspector-path-row">
                <div className="cy-inspector-path-pill" title={displayPath}>
                  <IconFolder size={12} className="cy-inspector-path-icon" />
                  <span className="cy-inspector-path-text cy-mono">
                    {"\u200E" + displayPath}
                  </span>
                </div>

                <div className="cy-inspector-quick-apps">
                  <button
                    type="button"
                    className="cy-inspector-quick-app-btn"
                    tabIndex={isCollapsed ? -1 : 0}
                    title={t("inspector.openExplorer")}
                    aria-label={t("inspector.openExplorer")}
                    onClick={() => handleOpenInApp("explorer")}
                  >
                    <IconFolderOpen size={12.5} />
                  </button>
                  <button
                    type="button"
                    className="cy-inspector-quick-app-btn"
                    tabIndex={isCollapsed ? -1 : 0}
                    title={t("inspector.openTerminal")}
                    aria-label={t("inspector.openTerminal")}
                    onClick={() => handleOpenInApp("terminal")}
                  >
                    <IconTerminal size={12.5} />
                  </button>
                  <button
                    type="button"
                    className="cy-inspector-quick-app-btn"
                    tabIndex={isCollapsed ? -1 : 0}
                    title={t("inspector.openVscode")}
                    aria-label={t("inspector.openVscode")}
                    onClick={() => handleOpenInApp("vscode")}
                  >
                    <IconCode size={12.5} />
                  </button>
                </div>
              </div>

              {gitStatus?.isRepo && gitStatus.branch && (
                <div className="cy-inspector-git-row">
                  <button
                    type="button"
                    className={cn(
                      "cy-git-branch-chip",
                      gitStatus.totalCount > 0 && "is-dirty",
                      activeTab === "changes" && "is-active"
                    )}
                    tabIndex={isCollapsed ? -1 : 0}
                    aria-label={`${t("inspector.tabChanges")} · ${gitStatus.branch}`}
                    title={
                      gitStatus.upstream
                        ? `${gitStatus.branch} → ${gitStatus.upstream}`
                        : gitStatus.branch
                    }
                    onClick={() => setManualTab("changes")}
                  >
                    <IconGitBranch size={11.5} className="cy-git-branch-icon" />
                    <span className="cy-git-branch-name cy-mono">
                      {gitStatus.branch}
                    </span>
                    {(gitStatus.ahead > 0 || gitStatus.behind > 0) && (
                      <span className="cy-git-sync-counts cy-mono cy-tabular">
                        {gitStatus.ahead > 0 && (
                          <span className="cy-git-ahead">↑{gitStatus.ahead}</span>
                        )}
                        {gitStatus.behind > 0 && (
                          <span className="cy-git-behind">
                            ↓{gitStatus.behind}
                          </span>
                        )}
                      </span>
                    )}
                    {gitStatus.totalCount > 0 && (
                      <span className="cy-git-dirty-badge">
                        <span className="cy-git-dirty-dot" aria-hidden="true" />
                        <span className="cy-git-dirty-count cy-tabular">
                          {gitStatus.totalCount}
                        </span>
                      </span>
                    )}
                  </button>
                </div>
              )}
            </div>
          )}

          <div
            className="cy-inspector-tabs"
            role="tablist"
            aria-label={t("inspector.title")}
            style={
              {
                "--tab-index": activeTabIndex,
                "--tab-count": TAB_ORDER.length,
              } as React.CSSProperties
            }
          >
            <span className="cy-inspector-tab-indicator" aria-hidden="true" />

            <button
              ref={(el) => {
                tabRefs.current[0] = el;
              }}
              type="button"
              role="tab"
              id="cy-inspector-tab-tasks"
              aria-selected={activeTab === "tasks"}
              aria-controls="cy-inspector-panel-tasks"
              tabIndex={isCollapsed ? -1 : activeTab === "tasks" ? 0 : -1}
              title={t("inspector.tabTasks")}
              aria-label={t("inspector.tabTasks")}
              className={cn(
                "cy-inspector-tab",
                activeTab === "tasks" && "is-active"
              )}
              onClick={() => setManualTab("tasks")}
              onKeyDown={(e) => handleTabKeyDown(e, 0)}
            >
              <IconLayers size={12.5} />
              <span className="cy-inspector-tab-label">
                {t(delegationEnabled ? "delegation.tabs.tasks" : "inspector.tabTasks")}
              </span>
              <span className="cy-inspector-tab-count cy-tabular">
                {tasks.length}
              </span>
            </button>

            <button
              ref={(el) => {
                tabRefs.current[1] = el;
              }}
              type="button"
              role="tab"
              id="cy-inspector-tab-agents"
              aria-selected={activeTab === "agents"}
              aria-controls="cy-inspector-panel-agents"
              tabIndex={isCollapsed ? -1 : activeTab === "agents" ? 0 : -1}
              title={t("inspector.tabAgents")}
              aria-label={t("inspector.tabAgents")}
              className={cn(
                "cy-inspector-tab",
                activeTab === "agents" && "is-active"
              )}
              onClick={() => setManualTab("agents")}
              onKeyDown={(e) => handleTabKeyDown(e, 1)}
            >
              <IconBot size={12.5} />
              <span className="cy-inspector-tab-label">
                {t(delegationEnabled ? "delegation.tabs.agents" : "inspector.tabAgents")}
              </span>
              <span
                className={cn(
                  "cy-inspector-tab-count cy-tabular",
                  activeSubagentCount > 0 && "has-live"
                )}
              >
                {nonRootAgents.length}
              </span>
            </button>

            <button
              ref={(el) => {
                tabRefs.current[2] = el;
              }}
              type="button"
              role="tab"
              id="cy-inspector-tab-changes"
              aria-selected={activeTab === "changes"}
              aria-controls="cy-inspector-panel-changes"
              tabIndex={isCollapsed ? -1 : activeTab === "changes" ? 0 : -1}
              title={t("inspector.tabChanges")}
              aria-label={t("inspector.tabChanges")}
              className={cn(
                "cy-inspector-tab",
                activeTab === "changes" && "is-active"
              )}
              onClick={() => setManualTab("changes")}
              onKeyDown={(e) => handleTabKeyDown(e, 2)}
            >
              <IconGitBranch size={12.5} />
              <span className="cy-inspector-tab-label">
                {t(delegationEnabled ? "delegation.tabs.changes" : "inspector.tabChanges")}
              </span>
              {gitStatus?.isRepo && (
                <span
                  className={cn(
                    "cy-inspector-tab-count cy-tabular",
                    gitChangeCount > 0 && "has-changes"
                  )}
                >
                  {gitChangeCount}
                </span>
              )}
            </button>

            <button
              ref={(el) => {
                tabRefs.current[3] = el;
              }}
              type="button"
              role="tab"
              id="cy-inspector-tab-events"
              aria-selected={activeTab === "events"}
              aria-controls="cy-inspector-panel-events"
              tabIndex={isCollapsed ? -1 : activeTab === "events" ? 0 : -1}
              title={t("inspector.tabEvents")}
              aria-label={t("inspector.tabEvents")}
              className={cn(
                "cy-inspector-tab",
                activeTab === "events" && "is-active"
              )}
              onClick={() => setManualTab("events")}
              onKeyDown={(e) => handleTabKeyDown(e, 3)}
            >
              <IconActivity size={12.5} />
              <span className="cy-inspector-tab-label">
                {t(delegationEnabled ? "delegation.tabs.events" : "inspector.tabEvents")}
              </span>
              <span className="cy-inspector-tab-count cy-tabular">
                {events.length}
              </span>
            </button>
          </div>
        </header>

        <div
          className="cy-inspector-body"
          role="tabpanel"
          id={`cy-inspector-panel-${activeTab}`}
          aria-labelledby={`cy-inspector-tab-${activeTab}`}
        >
          <div key={activeTab} className="cy-inspector-tab-stage">
            {activeTab === "tasks" && (
              <TaskArchitecture
                sessionId={sessionId}
                tasks={tasks}
                agents={agents}
                models={models}
                rootThreadId={rootThreadId}
                wide={isExpanded}
                delegationEnabled={delegationEnabled}
                onOpenSvg={onOpenSvg}
                onOpenArtifact={onOpenArtifact}
                onOpenChat={onOpenChat}
                onOpenV1File={onOpenV1File}
                onFollowUpTask={onFollowUpTask}
                onReviewTask={onReviewTask}
              />
            )}

            {activeTab === "agents" && (
              <AgentGroups
                agents={agents}
                models={models}
                rootThreadId={rootThreadId}
                onInterrupt={onInterruptAgent}
                onOpenChat={onOpenChat}
              />
            )}

            {activeTab === "changes" && (
              <GitChangesPanel
                cwd={displayPath}
                status={gitStatus}
                loading={gitLoading}
                onRefresh={handleManualGitRefresh}
                onReviewChanges={onReviewGitChanges}
              />
            )}

            {activeTab === "events" && <EventTimeline events={events} />}
          </div>
        </div>
      </div>
    </aside>
  );
}
