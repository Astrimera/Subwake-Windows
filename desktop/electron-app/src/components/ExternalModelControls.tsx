import React, { useEffect, useState } from "react";
import { workApi } from "../lib/responsibilities";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import { PersistentToggle } from "./PersistentMode";
import type { V1AcpWorker, V1ChatSettings } from "../types/protocol";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import { effortLabel } from "../lib/modelSelection";
import { IconCpu, IconChevronDown, IconRefresh, IconCheck } from "./Icons";

type Catalog = Awaited<ReturnType<typeof workApi.externalModels>>;
type Menu = "model" | "effort";

export function ExternalModelControls({ workerId, worker, chatId, settings, disabled, open, onToggle, onChange }: {
  chatId?: string;
  workerId: string;
  worker: V1AcpWorker | null;
  settings: V1ChatSettings;
  disabled: boolean;
  open: string | null;
  onToggle: (key: Menu | null) => void;
  onChange: (choice: Partial<V1ChatSettings>) => void;
}) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [revision, refresh] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [query, setQuery] = useState("");
  const [custom, setCustom] = useState("");
  const showingCatalog = open === "model" || open === "effort";
  useEffect(() => {
    // New-chat drafts carry a snapshot of the launcher. The composer receives live rows.
    if (chatId || !hasDesktopBridge()) return;
    return desktopBridge.onV1Event(event => {
      if (event.kind === "acp_workers.changed" && event.data?.id === workerId) {
        setCatalog(null);
        refresh(v => v + 1);
      }
    });
  }, [chatId, workerId]);
  useEffect(() => { setCatalog(null); }, [workerId, worker?.updated_at]);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const update = () => {
      if (controller.signal.aborted || pending) return;
      pending = true;
      setStatus("loading");
      void workApi.externalModels(workerId, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(result?.items)) {
          setStatus("failed");
          return;
        }
        setCatalog(result);
        setStatus("ready");
      }).catch(() => {
        if (!controller.signal.aborted) setStatus("failed");
      }).finally(() => { pending = false; });
    };
    update();
    window.addEventListener("focus", update);
    return () => { controller.abort(); window.removeEventListener("focus", update); };
  }, [workerId, worker?.model, worker?.updated_at, revision]);
  useEffect(() => {
    if (!showingCatalog) { setQuery(""); setCustom(""); }
    else refresh((v) => v + 1);
  }, [showingCatalog]);
  const model = settings.acp_model || "";
  const effort = settings.acp_effort || "";
  const selected = catalog?.items.find((option) => option.id === (model || catalog.default_model));
  const inheritedEffort = catalog?.source === "configured" ? selected?.default_effort : undefined;
  const allLevels = selected?.efforts ?? catalog?.efforts ?? [];
  const levels = allLevels.filter(level => level !== "persistent");
  // Only surface the long-running mode when the active model advertises it.
  const offered = selected?.efforts ?? [];
  const fallback = t("cli.harnessDefault");
  const effortText = effortLabel(t, effort || selected?.default_effort)
    || t(levels.length ? "chat.effortDefault" : "cli.effortManaged");
  const label = selected?.label || model || worker?.model || fallback;
  const choose = (id: string) => {
    const row = catalog?.items.find((m) => m.id === id);
    onChange({ acp_model: id || null, acp_effort: id && (row?.efforts ?? catalog?.efforts)?.includes(effort) ? effort : null });
    onToggle(null);
  };
  const button = (id: string, title: string, active: boolean, apply: () => void, note?: string) => (
    <button type="button" className={cn("cy-popover-item", active && "is-selected")} key={id}
      role="option" aria-selected={active} onClick={apply}>
      <span className="cy-external-model-label">
        <span className="cy-popover-item-title">{title}</span>
        {note && note !== title && <span className="cy-popover-item-desc">{note}</span>}
      </span>
      {active && <IconCheck size={13} className="cy-popover-check" />}
    </button>
  );
  const needle = query.trim().toLowerCase();
  const typed = custom.trim();
  const valid = /^(?!-)[a-zA-Z0-9_./:@+\[\]-]{1,179}$/.test(typed);
  const canEdit = catalog?.supported !== false;
  return <>
    <div className="cy-popover-anchor" data-cy-popover="model">
      <button type="button" className={cn("cy-composer-trigger cy-model-trigger", open === "model" && "is-open")}
        onClick={() => onToggle("model")} disabled={disabled} title={label} aria-haspopup="listbox" aria-expanded={open === "model"}>
        <IconCpu size={13} /><span className="cy-composer-trigger-label">{canEdit ? label : t("cli.modelsManaged")}</span>
        <IconChevronDown size={12} />
      </button>
      {open === "model" && <div className="cy-popover-menu cy-popover-models cy-external-models">
        <div className="cy-external-selector-head">
          <strong>{worker?.name || "Harness"}</strong>
          <button type="button" className="cy-icon-btn" title={t("cli.refreshModels")} aria-label={t("cli.refreshModels")}
            disabled={status === "loading"} onClick={() => refresh(v => v + 1)}>
            <IconRefresh size={13} className={status === "loading" ? "cy-spin" : undefined} />
          </button>
        </div>
        {status !== "ready" && <div className="cy-model-cli-empty" role="status">{t(status === "loading" ? "cli.sourceUpdated" : "cli.loadFailed")}</div>}
        {catalog && catalog.items.length > 5 && <input className="cy-input" value={query} autoFocus onChange={e => setQuery(e.target.value)}
          aria-label={t("inspector.modelLabel")} placeholder={t("inspector.modelLabel")} />}
        <div role="listbox" aria-label={t("inspector.modelLabel")}>
          {button("default", canEdit ? fallback : t("cli.modelsManaged"), !model, () => choose(""), catalog?.default_model || undefined)}
          {catalog?.items.filter(row => (row.label + " " + row.id).toLowerCase().includes(needle))
            .map(row => button(row.id, row.label, row.id === model, () => choose(row.id), row.id))}
        </div>
        {catalog?.custom && <div className="cy-external-model-custom">
          <input className="cy-input" placeholder={t("cli.customModel")} aria-label={t("cli.customModel")}
            maxLength={179} value={custom} onChange={e => setCustom(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); if (valid) choose(typed); } }} />
          <button type="button" className="cy-btn cy-btn-sm" disabled={!valid} title={custom && !valid ? t("cli.invalidModel") : undefined}
            onClick={() => choose(typed)}>{t("cli.applyModel")}</button>
        </div>}
      </div>}
    </div>
    {(effort || inheritedEffort) !== "persistent" && <div className="cy-popover-anchor" data-cy-popover="effort">
      <button type="button" className={cn("cy-composer-trigger", open === "effort" && "is-open")}
        disabled={disabled || (!levels.length && !effort)} aria-expanded={open === "effort"} aria-haspopup="listbox"
        title={t("chat.effortLabel")} aria-label={t("chat.effortLabel") + " · " + effortText} onClick={() => onToggle("effort")}>
        <span className="cy-composer-trigger-label">{effortText}</span>
        <IconChevronDown size={12} />
      </button>
      {open === "effort" && <div className="cy-popover-menu cy-popover-effort" role="listbox" aria-label={t("chat.effortLabel")}>
        <div className="cy-popover-section-label">{t("chat.effortLabel")}</div>
        {["", ...levels].map(level => button(level || "default", effortLabel(t, level) || fallback, effort === level, () => {
          onChange({ acp_effort: level || null }); onToggle(null);
        }))}
      </div>}
    </div>}
    <PersistentToggle identity={(chatId || "draft") + "|" + workerId + "|" + (model || catalog?.default_model || "")}
      selected={effort} inherited={inheritedEffort} levels={offered} disabled={disabled} onSelect={level => {
        onChange({ acp_effort: level || null });
        onToggle(null);
      }} />
  </>;
}
