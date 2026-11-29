import React from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import type { AppPageId, NativeBackendStatus } from "../types/protocol";
import {
  CodeYMarkSmall,
  IconActivity,
  IconBook,
  IconCalendar,
  IconPlug,
  IconPuzzle,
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
  unreadCodeyCount?: number;
  unreadQuickCount?: number;
  runningAutomationsCount?: number;
}

interface TopNavItem {
  id: AppPageId;
  labelKey: string;
  shortcut: string;
  renderIcon: () => React.ReactNode;
}

const TOP_NAV_ITEMS: TopNavItem[] = [
  {
    id: "codey",
    labelKey: "nav.codey",
    shortcut: "Ctrl+1",
    renderIcon: () => <CodeYMarkSmall size={19} />,
  },
  {
    id: "quick",
    labelKey: "nav.quick",
    shortcut: "Ctrl+2",
    renderIcon: () => <IconZap size={17} />,
  },
  {
    id: "skills",
    labelKey: "nav.skills",
    shortcut: "Ctrl+3",
    renderIcon: () => <IconBook size={17} />,
  },
  {
    id: "plugins",
    labelKey: "nav.plugins",
    shortcut: "Ctrl+4",
    renderIcon: () => <IconPuzzle size={17} />,
  },
  {
    id: "mcp",
    labelKey: "nav.mcp",
    shortcut: "Ctrl+5",
    renderIcon: () => <IconPlug size={17} />,
  },
  {
    id: "agents",
    labelKey: "nav.agents",
    shortcut: "Ctrl+6",
    renderIcon: () => <IconUsers size={17} />,
  },
  {
    id: "automations",
    labelKey: "nav.automations",
    shortcut: "Ctrl+7",
    renderIcon: () => <IconCalendar size={17} />,
  },
  {
    id: "monitor",
    labelKey: "nav.monitor",
    shortcut: "Ctrl+8",
    renderIcon: () => <IconActivity size={17} />,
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
  unreadCodeyCount = 0,
  unreadQuickCount = 0,
  runningAutomationsCount = 0,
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
            item.id === "codey" && coordinatorName?.trim()
              ? coordinatorName.trim()
              : t(item.labelKey);
          const showCodeyUnread = item.id === "codey" && unreadCodeyCount > 0;
          const showQuickUnread = item.id === "quick" && unreadQuickCount > 0;
          const unreadForItem = showCodeyUnread
            ? unreadCodeyCount
            : showQuickUnread
              ? unreadQuickCount
              : 0;
          const showUnread = unreadForItem > 0;
          const showApprovals = item.id === "monitor" && pendingApprovalsCount > 0;
          const showAgentPulse = item.id === "monitor" && activeAgentsCount > 0;
          const showAutomationPulse = item.id === "automations" && runningAutomationsCount > 0;
          const showPulse = showAgentPulse || showAutomationPulse;
          const pulseCount = showAgentPulse ? activeAgentsCount : runningAutomationsCount;

          const ariaLabel = showUnread
            ? `${label} (${t("sidebar.unreadLabel", { count: unreadForItem })})`
            : label;

          return (
            <button
              key={item.id}
              disabled={item.id === "quick" && !quickSupported}
              type="button"
              className={cn("cy-navrail-btn", isActive && "is-active")}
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
