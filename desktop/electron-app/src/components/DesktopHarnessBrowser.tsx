import React, { useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { desktopLibrary, isHarnessApp } from "../lib/desktopWorkers";
import { workApi } from "../lib/responsibilities";
import type { DesktopHarnessProject, DesktopHarnessSession, V1AcpWorker } from "../types/protocol";
import { DesktopMessages } from "./DesktopMessages";
import { IconChat, IconCheck, IconFolderOpen, IconPlus, IconRefresh, IconSearch, IconX } from "./Icons";
import type { StartCliChatOptions } from "./pages/CliWorkersPanel";

export const DesktopLaunchContext = React.createContext<((opts: StartCliChatOptions) => Promise<void>) | null>(null);

export function DesktopHistoryButton({ worker, compact = false }: { worker: V1AcpWorker; compact?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const app = isHarnessApp(worker);
  const label = t(app ? "cli.appLibrary" : "cli.previewMessages");
  const Dialog = app ? DesktopHarnessBrowser : DesktopMessages;
  return <>
    <button type="button" className={compact ? "cy-desktop-history is-compact" : "cy-composer-trigger cy-desktop-history"}
      aria-haspopup="dialog" aria-label={label} title={label} onClick={() => setOpen(true)}>
      <IconChat size={compact ? 15 : 13} />{!compact && <span>{app ? label : t("cli.directHistory")}</span>}
    </button>
    {open && <Dialog key={worker.id} worker={worker} onClose={() => setOpen(false)} />}
  </>;
}

export function DesktopHarnessBrowser({ worker, onClose, justConnected = false }: {
  worker: V1AcpWorker; onClose: () => void; justConnected?: boolean;
}) {
  const { t, locale } = useI18n();
  const start = useContext(DesktopLaunchContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const [version, setVersion] = useState(0);
  const [items, setItems] = useState<DesktopHarnessSession[]>([]);
  const [projects, setProjects] = useState<DesktopHarnessProject[]>([]);
  const [filter, setFilter] = useState("");
  const [folder, setFolder] = useState("");
  const [search, setSearch] = useState("");
  const [preview, setPreview] = useState<DesktopHarnessSession>();
  const [loading, setLoading] = useState(true);
  const [connected, setConnected] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(80);
  const { groups, rows } = useMemo(() => desktopLibrary(projects, items), [projects, items]);
  const selected = groups.get(filter);
  const roots = selected?.roots || [];
  const root = roots.includes(folder) ? folder : roots[0];
  const noRoot = !!filter && filter !== "other" && !root;
  const query = search.trim().toLowerCase();
  const visible = rows.filter(({ session, key, group }) => (!filter || key === filter)
    && (!query || [session.title, session.cwd, group.name, ...group.roots].some(s => s?.toLowerCase().includes(query))));

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError("");
    // Index titles only while the library is open. Pages can overlap when
    // another client updates a thread. Never fetch transcripts in this loop.
    void (async () => {
      const byId = new Map<string, DesktopHarnessSession>();
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await workApi.desktopSessions(worker.kind, "", cursor, signal);
        if (signal.aborted) return;
        if (!cursor) {
          setProjects(page.projects || []);
          if (justConnected && version === 0) setConnected(true);
        }
        for (const item of page.items) byId.set(item.command, item);
        setItems([...byId.values()]);
        cursor = page.next_cursor || undefined;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor && !signal.aborted);
    })().catch(err => {
      if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [worker.kind, version, justConnected]);

  const open = async (session?: DesktopHarnessSession) => {
    if (!start || opening) return;
    setOpening(true);
    try {
      await start({
        workerId: worker.id, workerName: worker.name,
        ...(session ? { desktopCommand: session.command, title: session.title }
          : { projectRoot: root, projectLabel: selected?.name }),
      });
      onClose();
    } finally { setOpening(false); }
  };
  return createPortal(<>
    <dialog ref={dialog} className="cy-desktop-messages cy-harness-library" aria-labelledby="cy-library-title"
      onCancel={onClose} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cy-modal-header">
        <div className="cy-library-heading">
          <h3 id="cy-library-title" className="cy-modal-title">{worker.name} · {t("cli.appLibrary")}</h3>
          {connected && !error && <span className="cy-library-connected" role="status">
            <IconCheck size={14} />{t("cli.appConnectSuccess")}
          </span>}
        </div>
        <button type="button" className="cy-btn cy-btn-icon" aria-label={t("cli.refreshPreview")} disabled={loading}
          onClick={() => { setConnected(false); setVersion(v => v + 1); setFilter(""); }}>
          <IconRefresh size={14} className={loading ? "cy-spin" : ""} />
        </button>
        <button type="button" className="cy-btn cy-btn-mint cy-btn-sm" disabled={!start || opening || noRoot}
          onClick={() => void open().catch(err => setError(err instanceof Error ? err.message : String(err)))}>
          <IconPlus size={13} />{t("cli.appNew")}
        </button>
        <button type="button" className="cy-btn cy-btn-icon" aria-label={t("cli.close")} onClick={onClose}><IconX size={14} /></button>
      </div>
      {error && <p className="cy-alert cy-alert-error">{error}</p>}
      <div className="cy-library-body">
        <nav aria-label={t("cli.appAll")}>
          {[["", { name: t("cli.appAll"), roots: [], count: items.length }] as const, ...groups].map(([key, group]) =>
            <button type="button" key={key} aria-pressed={key === filter} title={group.roots.join("\n") || group.name}
              onClick={() => { setFilter(key); setFolder(""); setLimit(80); setSearch(""); }}>
              <IconFolderOpen size={13} /><span>{group.name || t("cli.appOther")}</span><small>{group.count}</small>
            </button>)}
        </nav>
        <section>
          <div className="cy-harness-controls">
            <label><IconSearch size={14} /><input className="cy-input" type="search" value={search}
              placeholder={t("cli.appFind")} aria-label={t("cli.appFind")}
              onChange={e => { setSearch(e.target.value); setLimit(80); }} /></label>
          </div>
          {roots.length > 1 ? <select className="cy-input" aria-label={t("cli.appFolder")} value={root}
            onChange={e => setFolder(e.target.value)}>{roots.map(path => <option key={path}>{path}</option>)}</select>
            : <p className="cy-cli-item-desc" title={root}>{noRoot ? t("cli.appNoFolder") : root || t("cli.appLaunch")}</p>}
          <div className="cy-library-threads" aria-busy={loading}>
            {visible.slice(0, limit).map(({ session: s, group }) => {
              const reason = s.missing_transcript ? "cli.directMissing" : s.ambiguous_transcript ? "cli.directAmbiguous" : null;
              const date = s.updated ? new Date(s.updated) : null;
              return <button type="button" className="cy-harness-item" key={s.command}
                disabled={!!reason} title={reason ? t(reason === "cli.directMissing" ? "cli.directMissingHelp" : "cli.directAmbiguousHelp") : s.title}
                onClick={() => setPreview(s)}>
                <IconChat size={14} />
                <span className="cy-harness-caption"><strong>{s.title}</strong><small>{[group.name, s.model,
                  date && !isNaN(date.valueOf()) ? date.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }) : ""].filter(Boolean).join(" · ")}</small></span>
                {(reason || s.busy) && <small className="cy-tag">{t(reason || "cli.peerBusy")}</small>}
              </button>;
            })}
            {limit < visible.length && <button className="cy-btn cy-btn-sm" onClick={() => setLimit(n => n + 80)}>{t("cli.appMore")}</button>}
            {loading ? <p role="status">{t("app.loading")}</p> : !visible.length && !error &&
              <p>{t(query ? "cli.directNoMatch" : "cli.appEmpty")}</p>}
          </div>
        </section>
      </div>
    </dialog>
    {preview && <DesktopMessages worker={worker} title={preview.title} command={preview.command}
      onClose={() => setPreview(undefined)} onContinue={() => open(preview)} />}
  </>, document.body);
}
