import React from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import { desktopBridge } from "../lib/ipc";
import { moveRailMarker } from "../lib/smoothMotion";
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
  onPageIntent?: (page: AppPageId) => void;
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
  shortcutKey: string;
  startsGroup?: boolean;
  accent: NavRailAccent;
  renderIcon: () => React.ReactNode;
}

const TOP_NAV_ITEMS: TopNavItem[] = [
  {
    id: "subwake",
    labelKey: "nav.subwake",
    shortcutKey: "1",
    accent: "indigo",
    renderIcon: () => <SubwakeMarkSmall size={22} />,
  },
  {
    id: "quick",
    labelKey: "nav.quick",
    shortcutKey: "2",
    accent: "amber",
    renderIcon: () => <IconZap size={20} />,
  },
  {
    id: "skills",
    startsGroup: true,
    labelKey: "nav.skills",
    shortcutKey: "3",
    accent: "blue",
    renderIcon: () => <IconBook size={20} />,
  },
  {
    id: "plugins",
    labelKey: "nav.plugins",
    shortcutKey: "4",
    accent: "purple",
    renderIcon: () => <IconPuzzle size={20} />,
  },
  {
    id: "mcp",
    labelKey: "nav.mcp",
    shortcutKey: "5",
    accent: "cyan",
    renderIcon: () => <IconPlug size={20} />,
  },
  {
    id: "agents",
    labelKey: "nav.agents",
    shortcutKey: "6",
    accent: "emerald",
    renderIcon: () => <IconUsers size={20} />,
  },
  {
    id: "automations",
    startsGroup: true,
    labelKey: "nav.automations",
    shortcutKey: "7",
    accent: "coral",
    renderIcon: () => <IconCalendar size={20} />,
  },
  {
    id: "monitor",
    labelKey: "nav.monitor",
    shortcutKey: "8",
    accent: "rose",
    renderIcon: () => <IconActivity size={20} />,
  },
  {
    id: "browser",
    labelKey: "nav.browser",
    shortcutKey: "9",
    accent: "violet",
    renderIcon: () => <IconGlobe size={20} />,
  },
];

export function navRailPageForKey(key: string): AppPageId | undefined {
  return TOP_NAV_ITEMS.find((item) => item.shortcutKey === key)?.id;
}

function formatBadgeCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export const NavRail = React.memo(function NavRail({
  activePage,
  quickSupported,
  coordinatorName = null,
  onSelectPage,
  onPageIntent,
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
  const activeButton = React.useRef<HTMLButtonElement>(null);
  const previousButton = React.useRef<HTMLButtonElement | null>(null);

  // Read the two marker positions before changing the workspace. Measuring
  // them in a layout effect would also lay out the entire incoming page.
  const select = (page: AppPageId, button: HTMLButtonElement) => {
    moveRailMarker(activeButton.current, button);
    previousButton.current = button;
    onSelectPage(page);
  };

  React.useLayoutEffect(() => {
    const button = activeButton.current;
    // Only the compact rail can scroll. Keyboard and programmatic navigation
    // still need to reveal the selected button and move the marker.
    if (button && window.innerHeight <= 500) {
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    moveRailMarker(previousButton.current, button);
    previousButton.current = button;
  }, [activePage]);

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

          const countLabel = showUnread
            ? t("sidebar.unreadLabel", { count: unreadForItem })
            : showApprovals
              ? t("sidebar.projectNeedsApproval", { count: pendingApprovalsCount })
              : "";

          return (
            <button
              key={item.id}
              ref={isActive ? activeButton : undefined}
              disabled={item.id === "quick" && !quickSupported}
              type="button"
              className={cn("cy-navrail-btn", isActive && "is-active")}
              data-accent={item.accent}
              data-group-start={item.startsGroup}
              aria-label={countLabel ? `${label} (${countLabel})` : label}
              aria-keyshortcuts={`Control+${item.shortcutKey}`}
              aria-current={isActive ? "page" : undefined}
              onPointerEnter={() => onPageIntent?.(item.id)}
              onFocus={() => onPageIntent?.(item.id)}
              onClick={event => select(item.id, event.currentTarget)}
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
                {showApprovals && <span>{countLabel}</span>}
                {showPulse ? (
                  <span className="cy-navrail-tooltip-count cy-tabular">
                    {pulseCount}
                  </span>
                ) : null}
                <kbd className="cy-navrail-kbd">Ctrl+{item.shortcutKey}</kbd>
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
          const blocked = desktopUpdate.problem === "busy" || desktopUpdate.problem === "instance";
          const hasProblem = blocked || desktopUpdate.problem === "install";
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
                      blocked && "is-warn",
                      desktopUpdate.problem === "install" && "is-error"
                    )}
                  >
                    {blocked
                      ? t(desktopUpdate.problem === "instance" ? "updates.instance" : "updates.busy")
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
          ref={activePage === "settings" ? activeButton : undefined}
          data-accent="slate"
          aria-label={t("nav.settings")}
          aria-keyshortcuts="Control+,"
          aria-current={activePage === "settings" ? "page" : undefined}
          onPointerEnter={() => onPageIntent?.("settings")}
          onFocus={() => onPageIntent?.("settings")}
          onClick={event => select("settings", event.currentTarget)}
        >
          <span className="cy-navrail-active-bar" aria-hidden="true" />
          <span className="cy-navrail-icon" aria-hidden="true">
            <IconSettings size={20} />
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
