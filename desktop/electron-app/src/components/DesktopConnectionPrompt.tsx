import React, { useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { desktopSuggestions, type DesktopPromptTarget, type DesktopSuggestion } from "../lib/desktopWorkers";
import { hasDesktopBridge } from "../lib/ipc";
import { workApi } from "../lib/responsibilities";
import { IconChevronRight, IconMonitor, IconX } from "./Icons";

const DISMISSED = "subwake.desktop-prompt.dismissed";
function dismissedInSession() {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(DISMISSED) || "[]");
    if (Array.isArray(saved)) return new Set<string>(saved.filter(k => typeof k === "string"));
  } catch { /* Optional storage. */ }
  return new Set<string>();
}

export function DesktopConnectionPrompt({ active, revision, onChoose, onManage }: {
  active: boolean;
  revision: number;
  onManage?: () => void;
  onChoose: (app: DesktopPromptTarget) => void;
}) {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState(dismissedInSession);
  const [status, setStatus] = useState<Awaited<ReturnType<typeof workApi.desktopStatus>> | null>(null);
  useEffect(() => {
    if (!active || !hasDesktopBridge()) {
      setStatus(null);
      return;
    }
    const controller = new AbortController();
    let loading = false;
    let last = 0;
    const refresh = async () => {
      if (loading || document.hidden || Date.now() - last < 5000) return;
      last = Date.now();
      loading = true;
      try {
        const next = await workApi.desktopStatus(controller.signal);
        if (!controller.signal.aborted && Array.isArray(next?.detected) && Array.isArray(next?.items)) {
          setStatus(next);
        }
      } catch {
        if (!controller.signal.aborted) setStatus(null);
      } finally {
        loading = false;
      }
    };
    const initial = window.setTimeout(refresh, 120);
    const timer = window.setInterval(refresh, 45000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearTimeout(initial);
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [active, revision]);

  const apps = useMemo(() => status ? desktopSuggestions(status.detected, status.items, dismissed) : [],
    [status, dismissed]);
  if (!active) return null;
  if (!apps.length) return onManage ? (
    <button type="button" className="cy-tb-icon-btn" onClick={onManage}
      title={t("settings.cliTitle")} aria-label={t("settings.cliTitle")}>
      <IconMonitor size={16} />
    </button>
  ) : null;

  function dismiss(rows: DesktopSuggestion[]) {
    const next = new Set(dismissed);
    for (const app of rows) {
      next.add(app.key);
      if (app.state === "online") next.add(app.kind + ":open");
      next.add(app.kind + ":installed");
    }
    setDismissed(next);
    try { sessionStorage.setItem(DISMISSED, JSON.stringify([...next])); } catch { /* In-memory only. */ }
  }

  return (
    <details className="cy-discovery" onBlur={e => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
    }} onKeyDown={e => {
      if (e.key === "Escape" && e.currentTarget.open) {
        e.preventDefault();
        e.currentTarget.open = false;
        e.currentTarget.querySelector("summary")?.focus();
      }
    }}>
      <summary className="cy-tb-icon-btn" title={t("cli.discovered")} aria-label={t("cli.discovered")}>
        <IconMonitor size={14} /><i aria-hidden="true" />
      </summary>
    <aside className="cy-desktop-prompt" aria-label={t("cli.discovered")} aria-live="polite">
      <div className="cy-desktop-prompt-heading">
        <IconMonitor size={15} />
        <strong>{t("cli.discovered")}</strong>
      </div>
      <div className="cy-desktop-prompt-options">
        {apps.map(app => (
          <button type="button" className="cy-desktop-option" key={app.key} data-state={app.state}
            title={t("cli.appLaunch")}
            onClick={() => {
              dismiss([app]);
              onChoose({ kind: app.kind, name: app.name });
            }}>
            <i aria-hidden="true" />
            <strong>{app.name}</strong>
            <span>{t(app.state === "installed" ? "cli.configureInstalled" : "cli.configureOpen")}</span>
            <IconChevronRight size={12} />
          </button>
        ))}
      </div>
      <button type="button" className="cy-btn cy-btn-icon" title={t("cli.hidePrompt")}
        aria-label={t("cli.hidePrompt")} onClick={() => dismiss(apps)}>
        <IconX size={14} />
      </button>
    </aside>
    </details>
  );
}
