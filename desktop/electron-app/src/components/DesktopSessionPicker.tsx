import React, { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { harnessTaken, harnessTarget } from "../lib/desktopWorkers";
import { workApi } from "../lib/responsibilities";
import type { DesktopHarnessSession, V1AcpWorker } from "../types/protocol";
import { IconCheck, IconPlug, IconRefresh, IconSearch } from "./Icons";

export function DirectConnectButton({ onConnect, disabled }: { onConnect: () => void; disabled: boolean }) {
  const { t } = useI18n();
  return <button type="button" className="cy-btn cy-btn-mint cy-btn-sm cy-harness-connect"
    disabled={disabled} onClick={onConnect}><IconPlug size={13} />{t("cli.directConnect")}</button>;
}

export function DesktopMode({ direct, onSwitch, locked }: {
  direct: boolean; onSwitch: (value: boolean) => void; locked: boolean;
}) {
  const { t } = useI18n();
  return <div className="cy-harness-mode" role="group" aria-label={t("cli.directMode")}>
    {[true, false].map(value => <button key={String(value)} type="button" disabled={locked}
      className="cy-btn cy-btn-sm" aria-pressed={direct === value}
      onClick={() => { if (direct !== value) onSwitch(value); }}>
      {t(value ? "cli.directConnect" : "cli.cardMode")}
    </button>)}
  </div>;
}

function updated(locale: string, value?: string | number | null) {
  if (!value) return "";
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(locale, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }) : "";
}

interface Props {
  kind: string;
  workers: V1AcpWorker[];
  currentId: string | null;
  selected?: DesktopHarnessSession;
  locked: boolean;
  onSelect: (item?: DesktopHarnessSession) => void;
}

// Mount only on an explicit request to choose a thread. Global discovery must
// not start the harness or collect any private titles and message content.
export function DesktopSessionPicker({ kind, workers, currentId, selected, locked, onSelect }: Props) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useState("");
  const [rows, setRows] = useState<DesktopHarnessSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [next, setNext] = useState<string>();
  const [request, setRequest] = useState<{ cursor?: string; delay?: number }>({});
  const composing = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await workApi.desktopSessions(kind, search, request.cursor, controller.signal);
        if (controller.signal.aborted) return;
        const valid = response.items.filter(item => harnessTarget(kind, item.command));
        setRows(old => {
          const merged = new Map((request.cursor ? old : []).map(row => [row.command, row]));
          for (const row of valid) merged.set(row.command, row);
          return [...merged.values()];
        });
        setNext(response.next_cursor && response.next_cursor !== request.cursor ? response.next_cursor : undefined);
      } catch (reason) {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, request.delay ?? 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [kind, request, search]);

  function refresh(text: string, delay = 0, cursor?: string) {
    if (!cursor) {
      onSelect();
      setRows([]);
      setNext(undefined);
    }
    setLoading(true);
    setError("");
    setSearch(text);
    setRequest({ cursor, delay });
  }

  return <div className="cy-harness-picker">
    <p className="cy-cli-item-desc">{t(kind === "chatgpt-desktop" ? "cli.directGpt"
      : kind === "claude-desktop" ? "cli.directClaude" : "cli.directGravity")}</p>
    <div className="cy-harness-controls">
      <label>
        <IconSearch size={14} />
        <input className="cy-input" type="search" autoComplete="off" disabled={locked}
          maxLength={120} value={search} placeholder={t("cli.directSearch")} aria-label={t("cli.directSearch")}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && !composing.current) e.preventDefault(); }}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={e => { composing.current = false; refresh(e.currentTarget.value, 230); }}
          onChange={e => refresh(e.target.value, composing.current ? 650 : 270)} />
      </label>
      <button type="button" className="cy-btn cy-btn-sm" onClick={() => refresh(search)}
        disabled={locked || loading}><IconRefresh size={13} className={loading ? "cy-spin" : ""} />{t("cli.refreshPreview")}</button>
    </div>
    <div className="cy-harness-list" role="group" aria-label={t("cli.directSessions")} aria-busy={loading}>
      {rows.map(item => {
        const reserved = harnessTaken(item.command, workers, currentId);
        const unavailable = !!(item.missing_transcript || item.ambiguous_transcript);
        const chosen = selected?.command === item.command;
        const detail = [updated(locale, item.updated), item.model, "#" + item.command.split(":")[2].slice(-6)].filter(Boolean).join(" · ");
        const hint = item.ambiguous_transcript ? t("cli.directAmbiguous")
          : item.missing_transcript ? t("cli.directMissing") : reserved ? t("cli.directTaken")
          : item.busy ? t("cli.running") : "";
        return <button type="button" className="cy-harness-item" key={item.command}
          aria-pressed={chosen} title={[item.title, detail, hint].filter(Boolean).join("\n")}
          disabled={locked || reserved || unavailable}
          onClick={() => onSelect(item)}>
          <span className="cy-harness-caption"><strong dir="auto">{item.title}</strong><small>{detail}</small></span>
          {hint && <span className="cy-tag" data-tone={unavailable ? "warn" : "accent"}>{hint}</span>}
          {chosen && <IconCheck size={16} />}
        </button>;
      })}
      {!rows.length && !loading && !error && <p className="cy-cli-item-desc">{t(search.trim() ? "cli.directNoMatch" : "cli.directEmpty")}</p>}
      {loading && <p className="cy-cli-item-desc" role="status">{t("app.loading")}</p>}
    </div>
    {next && !loading && !error && <button className="cy-btn cy-btn-sm cy-harness-more" type="button"
      disabled={locked} onClick={() => refresh(search, 0, next)}>{t("cli.directMore")}</button>}
    {error && <p className="cy-alert cy-alert-error" role="alert">{error}</p>}
    {kind === "claude-desktop" && rows.some(row => row.missing_transcript) && <p className="cy-cli-item-desc">{t("cli.directMissingHelp")}</p>}
    {kind === "claude-desktop" && rows.some(row => row.ambiguous_transcript) && <p className="cy-cli-item-desc">{t("cli.directAmbiguousHelp")}</p>}
    {selected && <p className="cy-harness-selection" role="status">
      <IconCheck size={14} />{t("cli.directSelected", { name: selected.title })} · #{selected.command.split(":")[2].slice(-6)}
    </p>}
  </div>;
}
