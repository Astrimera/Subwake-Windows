import React from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import { desktopBridge } from "../lib/ipc";
import type {
  AppPageId,
  BuiltinBrowserStatus,
  DesktopUpdateStatus,
  NativeBackendStatus,
} from "../types/protocol";
import {
  SubwakeMarkSmall,
  IconActivity,
  IconArrowUp,
  IconBook,
  IconCalendar,
  IconGlobe,
  IconPlug,
  IconPuzzle,
  IconRefresh,
  IconSettings,
  IconUsers,
  IconZap,
} from "./Icons";
import "../styles/codex-page.css";

export interface NavRailProps {
  activePage: AppPageId;
  quickSupported: boolean;
  coordinatorName?: string | null;
  onSelectPage: (page: AppPageId) => void;
  nativeStatus: NativeBackendStatus;
  onReconnectNative: () => void;
  activeAgentsCount?: number;
  pendingApprovalsCount?: number;
  unreadSubwakeCount?: number;
  unreadQuickCount?: number;
  runningAutomationsCount?: number;
  desktopUpdate?: DesktopUpdateStatus | null;
  builtinBrowserStatus?: BuiltinBrowserStatus | null;
}

type NavRailAccent =
  | "blue"
  | "indigo"
  | "emerald"
  | "amber"
  | "cyan"
  | "violet"
  | "coral"
  | "purple"
  | "rose"
  | "slate";

interface TopNavItem {
  id: AppPageId;
  labelKey: string;
  shortcut: string;
  accent: NavRailAccent;
  renderIcon: () => React.ReactNode;
}

const TOP_NAV_ITEMS: TopNavItem[] = [
  {
    id: "subwake",
    labelKey: "nav.subwake",
    shortcut: "Ctrl+1",
    accent: "indigo",
    renderIcon: () => <SubwakeMarkSmall size={19} />,
  },
  {
    id: "quick",
    labelKey: "nav.quick",
    shortcut: "Ctrl+2",
    accent: "amber",
    renderIcon: () => <IconZap size={17} />,
  },
  {
    id: "skills",
    labelKey: "nav.skills",
    shortcut: "Ctrl+3",
    accent: "blue",
    renderIcon: () => <IconBook size={17} />,
  },
  {
    id: "plugins",
    labelKey: "nav.plugins",
    shortcut: "Ctrl+4",
    accent: "purple",
    renderIcon: () => <IconPuzzle size={17} />,
  },
  {
    id: "mcp",
    labelKey: "nav.mcp",
    shortcut: "Ctrl+5",
    accent: "cyan",
    renderIcon: () => <IconPlug size={17} />,
  },
  {
    id: "agents",
    labelKey: "nav.agents",
    shortcut: "Ctrl+6",
    accent: "emerald",
    renderIcon: () => <IconUsers size={17} />,
  },
  {
    id: "automations",
    labelKey: "nav.automations",
    shortcut: "Ctrl+7",
    accent: "coral",
    renderIcon: () => <IconCalendar size={17} />,
  },
  {
    id: "monitor",
    labelKey: "nav.monitor",
    shortcut: "Ctrl+8",
    accent: "rose",
    renderIcon: () => <IconActivity size={17} />,
  },
  {
    id: "browser",
    labelKey: "nav.browser",
    shortcut: "Ctrl+9",
    accent: "violet",
    renderIcon: () => <IconGlobe size={17} />,
  },
];

function formatBadgeCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export const NavRail = React.memo(function NavRail({
  activePage,
  quickSupported,
  coordinatorName = null,
  onSelectPage,
  nativeStatus,
  onReconnectNative,
  activeAgentsCount = 0,
  pendingApprovalsCount = 0,
  unreadSubwakeCount = 0,
  unreadQuickCount = 0,
  runningAutomationsCount = 0,
  desktopUpdate,
  builtinBrowserStatus = null,
}: NavRailProps) {
  const { t } = useI18n();

  const nativeTone: "ready" | "starting" | "error" | "stopped" =
    nativeStatus.state === "ready"
      ? "ready"
      : nativeStatus.state === "starting"
        ? "starting"
        : nativeStatus.state === "error"
          ? "error"
          : "stopped";

  const nativeTooltip =
    nativeTone === "ready"
      ? t("nav.nativeOnline")
      : nativeTone === "starting"
        ? t("nav.nativeStarting")
        : t("nav.nativeOffline");

  const showReconnectHint = nativeTone !== "ready";

  return (
    <aside className="cy-navrail" aria-label={t("app.name")}>
      <nav className="cy-navrail-top" aria-label={t("app.name")}>
        {TOP_NAV_ITEMS.map((item) => {
          const isActive = activePage === item.id;
          const label =
            item.id === "subwake" && coordinatorName?.trim()
              ? coordinatorName.trim()
              : t(item.labelKey);
          const showSubwakeUnread = item.id === "subwake" && unreadSubwakeCount > 0;
          const showQuickUnread = item.id === "quick" && unreadQuickCount > 0;
          const unreadForItem = showSubwakeUnread
            ? unreadSubwakeCount
            : showQuickUnread
              ? unreadQuickCount
              : 0;
          const showUnread = unreadForItem > 0;
          const showApprovals = item.id === "monitor" && pendingApprovalsCount > 0;
          const showAgentPulse = item.id === "monitor" && activeAgentsCount > 0;
          const showAutomationPulse = item.id === "automations" && runningAutomationsCount > 0;
          const showBrowserPulse = item.id === "browser" && Boolean(builtinBrowserStatus?.ai_busy);
          const showPulse = showAgentPulse || showAutomationPulse || showBrowserPulse;
          const pulseCount = showAgentPulse
            ? activeAgentsCount
            : showBrowserPulse
              ? (builtinBrowserStatus?.tab_count || 1)
              : runningAutomationsCount;

          const ariaLabel = showUnread
            ? `${label} (${t("sidebar.unreadLabel", { count: unreadForItem })})`
            : label;

          return (
            <button
              key={item.id}
              disabled={item.id === "quick" && !quickSupported}
              type="button"
              className={cn("cy-navrail-btn", isActive && "is-active")}
              data-accent={item.accent}
              aria-label={ariaLabel}
              aria-current={isActive ? "page" : undefined}
              onClick={() => onSelectPage(item.id)}
            >
              <span className="cy-navrail-active-bar" aria-hidden="true" />
              <span className="cy-navrail-icon" aria-hidden="true">
                {item.renderIcon()}
              </span>

              {showUnread ? (
                <span className="cy-navrail-badge cy-tabular" aria-hidden="true">
                  {formatBadgeCount(unreadForItem)}
                </span>
              ) : null}

              {showApprovals ? (
                <span className="cy-navrail-badge is-warn cy-tabular" aria-hidden="true">
                  {formatBadgeCount(pendingApprovalsCount)}
                </span>
              ) : null}

              {showPulse ? (
                <span className="cy-navrail-pulse" aria-hidden="true" />
              ) : null}

              <span className="cy-navrail-tooltip" role="tooltip">
                <span>{label}</span>
                {showPulse ? (
                  <span className="cy-navrail-tooltip-count cy-tabular">
                    {pulseCount}
                  </span>
                ) : null}
                <kbd className="cy-navrail-kbd">{item.shortcut}</kbd>
              </span>
            </button>
          );
        })}
      </nav>

      <div className="cy-navrail-bottom">
        <div className="cy-navrail-divider" aria-hidden="true" />
        {desktopUpdate?.phase === "downloading" && (() => {
          const pct = Math.max(0, Math.min(100, Math.round(desktopUpdate.progress || 0)));
          const circumference = 2 * Math.PI * 14.5;
          const dashOffset = circumference * (1 - pct / 100);
          const versionLabel = desktopUpdate.version
            ? desktopUpdate.version.startsWith("v")
              ? desktopUpdate.version
              : `v${desktopUpdate.version}`
            : "";
          return (
            <div
              className="cy-navrail-update-progress cy-tabular"
              role="progressbar"
              tabIndex={0}
              aria-label={t("updates.downloading", { version: versionLabel })}
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <svg
                className="cy-navrail-update-ring"
                viewBox="0 0 36 36"
                aria-hidden="true"
              >
                <circle
                  className="cy-navrail-update-ring-track"
                  cx="18"
                  cy="18"
                  r="14.5"
                />
                <circle
                  className="cy-navrail-update-ring-fill"
                  cx="18"
                  cy="18"
                  r="14.5"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                />
              </svg>
              <span className="cy-navrail-update-pct" aria-hidden="true">
                {pct}%
              </span>
              <span className="cy-navrail-tooltip" role="tooltip">
                <span className="cy-navrail-tooltip-stack">
                  <span className="cy-navrail-tooltip-row">
                    <span>{t("updates.downloading", { version: versionLabel })}</span>
                    <span className="cy-navrail-tooltip-count cy-tabular">{pct}%</span>
                  </span>
                  <span className="cy-navrail-tooltip-bar" aria-hidden="true">
                    <span
                      className="cy-navrail-tooltip-bar-fill"
                      style={{ width: `${pct}%` }}
                    />
                  </span>
                </span>
              </span>
            </div>
          );
        })()}
        {(desktopUpdate?.phase === "ready" || desktopUpdate?.phase === "installing") && (() => {
          const installing = desktopUpdate.phase === "installing";
          const hasProblem =
            desktopUpdate.problem === "busy" || desktopUpdate.problem === "install";
          const versionLabel = desktopUpdate.version
            ? desktopUpdate.version.startsWith("v")
              ? desktopUpdate.version
              : `v${desktopUpdate.version}`
            : "";
          return (
            <button
              type="button"
              className={cn(
                "cy-navrail-btn cy-navrail-update-btn",
                installing && "is-installing",
                hasProblem && "has-problem"
              )}
              disabled={installing}
              onClick={() => void desktopBridge.installUpdate()?.catch(() => {})}
              aria-label={t("updates.installVersion", { version: versionLabel })}
            >
              <span className="cy-navrail-icon" aria-hidden="true">
                {installing ? (
                  <IconRefresh size={15} className="cy-spin" />
                ) : (
                  <IconArrowUp size={16} />
                )}
              </span>
              {!installing && (
                <span
                  className={cn(
                    "cy-navrail-update-dot",
                    hasProblem && "is-warn"
                  )}
                  aria-hidden="true"
                />
              )}
              <span className="cy-navrail-tooltip" role="tooltip">
                <span className="cy-navrail-tooltip-stack">
                  <span className="cy-navrail-tooltip-row">
                    <span>
                      {installing
                        ? t("updates.installingNow")
                        : t("updates.readyBadge", { version: versionLabel })}
                    </span>
                    {!installing && versionLabel ? (
                      <span className="cy-navrail-update-ver cy-mono">
                        {versionLabel}
                      </span>
                    ) : null}
                  </span>
                  <span
                    className={cn(
                      "cy-navrail-tooltip-sub",
                      desktopUpdate.problem === "busy" && "is-warn",
                      desktopUpdate.problem === "install" && "is-error"
                    )}
                  >
                    {desktopUpdate.problem === "busy"
                      ? t("updates.busy")
                      : desktopUpdate.problem === "install"
                        ? t("updates.installFailed")
                        : installing
                          ? t("updates.installingShort")
                          : t("updates.clickToInstall")}
                  </span>
                </span>
              </span>
            </button>
          );
        })()}

        <button
          type="button"
          className="cy-navrail-btn cy-navrail-native-btn"
          aria-label={`${nativeTooltip} · ${t("nav.reconnectNative")}`}
          onClick={onReconnectNative}
        >
          <span
            className="cy-navrail-native-dot"
            data-state={nativeTone}
            aria-hidden="true"
          />
          <span className="cy-navrail-tooltip" role="tooltip">
            <span className="cy-navrail-tooltip-stack">
              <span>{nativeTooltip}</span>
              {showReconnectHint ? (
                <span className="cy-navrail-tooltip-sub">
                  {t("nav.reconnectNative")}
                </span>
              ) : null}
            </span>
          </span>
        </button>

        <button
          type="button"
          className={cn("cy-navrail-btn", activePage === "settings" && "is-active")}
          data-accent="slate"
          aria-label={t("nav.settings")}
          aria-current={activePage === "settings" ? "page" : undefined}
          onClick={() => onSelectPage("settings")}
        >
          <span className="cy-navrail-active-bar" aria-hidden="true" />
          <span className="cy-navrail-icon" aria-hidden="true">
            <IconSettings size={17} />
          </span>
          <span className="cy-navrail-tooltip" role="tooltip">
            <span>{t("nav.settings")}</span>
            <kbd className="cy-navrail-kbd">Ctrl+,</kbd>
          </span>
        </button>
      </div>
    </aside>
  );
});
