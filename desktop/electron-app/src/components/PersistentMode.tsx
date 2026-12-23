import React, { useEffect, useState } from "react";
import { previousEffort, rememberEffort } from "../lib/persistentMode";
import { useI18n } from "../i18n";
import type { V1Run } from "../types/protocol";
import { v1Api } from "../lib/v1Client";

export function InfinityMark() {
  return <svg viewBox="0 0 24 16" width="17" height="13" fill="none" stroke="currentColor"
    strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 8C9.4 4.5 8 2.9 6 2.9a5.1 5.1 0 0 0 0 10.2c2 0 3.4-1.6 6-5.1s4-5.1 6-5.1a5.1 5.1 0 0 1 0 10.2c-2 0-3.4-1.6-6-5.1Z" />
  </svg>;
}

type Props = {
  identity: string;
  levels: readonly string[];
  selected: string;
  inherited?: string | null;
  disabled?: boolean;
  onSelect: (level: string) => void;
};

// Store only the ordinary preference displaced by the mode. Never carry
// a model-specific level into another chat or a different harness.
export function PersistentToggle({ identity, levels, selected, inherited, disabled, onSelect }: Props) {
  const { t } = useI18n();
  const active = (selected || inherited) === "persistent";
  if (!active && !levels.includes("persistent")) return null;
  const label = t(active ? "chat.persistentOff" : "chat.persistentOn");
  function toggle() {
    if (!active) {
      rememberEffort(identity, selected);
      onSelect("persistent");
      return;
    }
    onSelect(previousEffort(identity, levels, inherited));
  }
  return <button type="button" className={"cy-composer-trigger cy-persistent-toggle" + (active ? " is-active" : "")}
    disabled={disabled} onClick={toggle} aria-pressed={active} aria-label={label}
    title={label + " · " + t("chat.persistentHint")}>
    <InfinityMark />{active && <span>{t("chat.persistentMode")}</span>}
  </button>;
}

function RemainingTime({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= until) window.clearInterval(id);
    }, 1000);
    return () => window.clearInterval(id);
  }, [until]);
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return <time aria-hidden="true"> · {parts.map(n => String(n).padStart(2, "0")).join(":")}</time>;
}

export function PersistentStatus({ run, onError }: { run: V1Run; onError: (message: string) => void }) {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState(false);
  const wake = async () => {
    if (busy) return;
    setBusy(true);
    try { await v1Api.wakeRun(run.id, run.rest_until); }
    catch (error) { onError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  if (!run.rest_until && !run.up_next) return null;
  const due = run.rest_until ? new Date(run.rest_until) : null;
  const later = due && due.toDateString() !== new Date().toDateString();
  const time = due?.toLocaleString(locale, {
    ...(later ? { month: "short", day: "numeric" } as const : {}),
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
  return <div className="cy-persistent-status">
    <InfinityMark />
    <div role="status" className="cy-persistent-status-copy">
      <strong>{run.result_ready && <>{t("chat.persistentReady")} · </>}
        {time ? t("chat.persistentRest", { time }) : t("chat.persistentMode")}
        {run.rest_until != null && <RemainingTime key={run.rest_until} until={run.rest_until} />}
      </strong>
      {run.up_next && <span title={run.up_next}>{run.up_next}</span>}
    </div>
    {due && <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => void wake()}>
      {t("chat.persistentWake")}
    </button>}
  </div>;
}
