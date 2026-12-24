import { ChatPreviewRow } from "./ChatPreviewRow";
import type { ConnectedRow } from "../lib/quickChatIndex";
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { workApi } from "../lib/responsibilities";
import { desktopLibrary, isDesktopWorker, isHarnessApp } from "../lib/desktopWorkers";
import { DesktopLaunchContext } from "./DesktopHarnessBrowser";
import type { DesktopHarnessProject, DesktopHarnessSession, SessionSummary, V1AcpWorker, V1CliSessionOverview } from "../types/protocol";
import { IconChevronRight, IconFolder, IconMonitor, IconPlus, IconRefresh, IconTerminal } from "./Icons";
import { basename, cn } from "../lib/format";

function canBrowse(worker: V1AcpWorker) {
  return isHarnessApp(worker) || (worker.protocol !== "acp" && /^(codex|claude|antigravity)$/.test(worker.kind));
}
type Page = { items: DesktopHarnessSession[]; projects: DesktopHarnessProject[]; cursor?: string; error?: boolean; loading?: boolean };
type Host = { worker: V1AcpWorker; page: Page; rows: ConnectedRow[]; projects: ReturnType<typeof desktopLibrary>["groups"] };
type ConnectedIndex = {
  hosts: Host[];
  open: (row: ConnectedRow) => void;
  busy: string;
  load: (worker: V1AcpWorker, more?: boolean) => void;
  error: string;
};
export const ConnectedChats = React.createContext<ConnectedIndex>({
  hosts: [], open: () => {}, load: () => {}, busy: "", error: ""
});
export function useStoredFlags(key: string) {
  const [values, set] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch { return {}; }
  });
  const toggle = (id: string) => set(prev => {
    const next = { ...prev };
    if (next[id]) delete next[id]; else next[id] = true;
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Per-window state remains usable. */ }
    return next;
  });
  return [values, toggle] as const;
}

export function ConnectedChatsProvider({ workers, links, visible, children }: {
  workers: V1AcpWorker[]; links: V1CliSessionOverview[]; visible: boolean; children: React.ReactNode;
}) {
  const start = useContext(DesktopLaunchContext);
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [busy, setBusy] = useState("");
  const opening = useRef(false);
  const [error, setError] = useState("");
  const [opened, setOpened] = useState<Record<string, string>>({});
  const flights = useRef(new Map<string, AbortController>());
  const enabled = useMemo(() => workers.filter(w => w.enabled), [workers]);
  const load = useCallback((worker: V1AcpWorker, more = false) => {
    if (!canBrowse(worker) || flights.current.has(worker.id)) return;
    const controller = new AbortController();
    const id = worker.id;
    flights.current.set(id, controller);
    const previous = pages[id];
    setPages(p => ({ ...p, [id]: { ...(p[id] ?? { items: [], projects: [] }), loading: true, error: false } }));
    const signal = controller.signal;
    void (async () => {
      const byId = new Map((more ? previous?.items || [] : []).map(s => [s.command, s]));
      let projects = previous?.projects || [];
      let cursor = more ? previous?.cursor : undefined;
      const seen = new Set<string>();
      // Re-read the head on focus. Retain the rest of the user's loaded range.
      const wanted = more ? byId.size + 80 : Math.max(80, previous?.items.length || 0);
      do {
        const res = isHarnessApp(worker) ? await workApi.desktopSessions(worker.kind, "", cursor, signal)
          : await workApi.cliSessions(worker.id, signal);
        if (signal.aborted) return;
        if (!cursor) projects = res.projects || [];
        for (const s of res.items) byId.set(s.command, s);
        cursor = res.next_cursor || undefined;
        if (cursor && seen.has(cursor)) { cursor = undefined; break; }
        if (cursor) seen.add(cursor);
        setPages(p => ({ ...p, [id]: { projects, items: [...byId.values()], cursor, loading: !!cursor && byId.size < wanted } }));
      } while (cursor && byId.size < wanted && seen.size < 25);
    })().catch(() => {
      if (!signal.aborted) setPages(p => ({ ...p, [id]: { ...p[id], error: true } }));
    }).finally(() => {
      if (flights.current.get(id) !== controller) return;
      flights.current.delete(id);
      setPages(p => ({ ...p, [id]: { ...p[id], loading: false } }));
    });
  }, [pages]);
  const callback = useRef(load);
  callback.current = load;
  const signature = JSON.stringify(enabled.map(w => [w.id, w.kind, w.command]));
  useEffect(() => {
    if (!visible) return;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      for (const worker of enabled) callback.current(worker);
    };
    refresh();
    const timer = window.setInterval(refresh, 90_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      for (const request of flights.current.values()) request.abort();
      flights.current.clear();
    };
  }, [signature, visible]);
  const hosts = useMemo(() => {
    const linked = new Map(links.filter(l => l.chat_id).map(l => [l.worker_id + "|" + l.external_session_id, l.chat_id!]));
    return enabled.map(worker => {
      const page = pages[worker.id] ?? { items: [], projects: [] };
      const lib = desktopLibrary(page.projects, page.items);
      const rows = lib.rows.map(({ session, key: project, group }) => {
        const key = worker.id + "|" + session.command;
        const value = typeof session.updated === "number" ? session.updated : Date.parse(String(session.updated ?? ""));
        const updated = Number.isFinite(value) ? (value < 1e12 ? value * 1000 : value) : 0;
        return { key, worker, session, project, projectName: group.name,
          root: session.cwd || group.roots[0] || "", updated, local: linked.get(key) || opened[key] };
      });
      return { worker, page, rows, projects: lib.groups };
    });
  }, [pages, enabled, links, opened]);
  const open = useCallback((row: ConnectedRow) => {
    if (!start || opening.current) return;
    opening.current = true;
    setError(""); setBusy(row.key);
    void start({ workerId: row.worker.id, workerName: row.worker.name, desktopCommand: row.session.command,
      title: row.session.title, onOpened: (id) => setOpened(prev => ({ ...prev, [row.key]: id })) }).catch(err => setError(err instanceof Error ? err.message : String(err))).finally(() => {
      opening.current = false; setBusy("");
    });
  }, [start]);
  return <ConnectedChats.Provider value={{ hosts, open, busy, load, error }}>{children}</ConnectedChats.Provider>;
}

export function HostRefresh({ host }: { host: Host }) {
  const { load } = useContext(ConnectedChats);
  const { t } = useI18n();
  const label = t(host.page.error ? "navHost.retry" : "navHost.refresh");
  return canBrowse(host.worker) ? <button type="button" className="cy-icon-btn cy-host-action"
    disabled={host.page.loading} title={label} aria-label={label} onClick={() => load(host.worker)}>
    <IconRefresh size={12} className={host.page.loading ? "cy-spin" : undefined} />
  </button> : null;
}

export function useMatchingHosts(sessions: SessionSummary[], query: string, status: string) {
  const { hosts } = useContext(ConnectedChats);
  return useMemo(() => {
    const q = query.trim().toLowerCase();
    const seen = new Set(sessions.map(session => session.id));
    let count = 0;
    const matches = hosts.map(host => {
      const rows = host.rows.filter(row => {
        if (row.local && seen.has(row.local)) return false;
        if (status !== "all" && !(status === "running" && row.session.busy)) return false;
        if (q && ![row.session.title, row.projectName, row.root, host.worker.name, host.worker.kind]
            .some(field => field?.toLowerCase().includes(q))) return false;
        if (row.local) seen.add(row.local);
        return true;
      });
      count += rows.length;
      return { ...host, rows };
    });
    return { hosts: matches, count };
  }, [hosts, sessions, query, status]);
}

export function AgentFolders({ hosts, sessions, loose, query, render, draft, selected }: {
  hosts: Host[];
  sessions: SessionSummary[]; loose: SessionSummary[]; query: string; selected?: string | null;
  render: (s: SessionSummary) => React.ReactNode; draft: React.ReactNode;
}) {
  const { t } = useI18n();
  const { open, load, busy, error } = useContext(ConnectedChats);
  const start = useContext(DesktopLaunchContext);
  const [expanded, toggle] = useStoredFlags("subwake.agents.expanded.v1");
  const [fold, toggleLocal] = useStoredFlags("subwake.local.fold.v1");
  const q = query.trim().toLowerCase();
  const groups: { id: string; name: string; host?: Host; local: SessionSummary[] }[] = [
    { id: "local", name: "Subwake", local: loose },
    ...hosts.map(host => ({ id: host.worker.id, host, name: host.worker.name, local: sessions.filter(s => s.acp_worker_id === host.worker.id) })),
  ];
  for (const s of sessions) if (s.acp_worker_id && !hosts.some(h => h.worker.id === s.acp_worker_id)) {
    const id = s.acp_worker_id;
    const existing = groups.find(g => g.id === id);
    if (existing) existing.local.push(s); else groups.push({ id, name: t("cli.external"), local: [s] });
  }
  return <div className="cy-host-list">
    {error && <div role="alert" className="cy-host-error">{error}</div>}
    {groups.map(({ id, host, name, local }) => {
      const remote = host?.rows || [];
      const localGroup = id === "local";
      const count = remote.length + local.length;
      if (!count && (q || (localGroup && !draft))) return null;
      const show = !!q || (localGroup ? !fold.local : !!expanded[id]);
      const Icon = isDesktopWorker(host?.worker) ? IconMonitor : IconTerminal;
      const projects = new Map<string, { label: string; root: string; local: SessionSummary[]; remote: ConnectedRow[] }>();
      if (!q) host?.projects.forEach((g, key) => {
        if (key !== "other" && g.name) projects.set(key, { label: g.name, root: g.roots[0] || "", local: [], remote: [] });
      });
      const folder = (key: string, label: string, root: string) => {
        const p = projects.get(key) || { label, root, local: [], remote: [] };
        projects.set(key, p); return p;
      };
      for (const row of remote) folder(row.project, row.projectName, row.root).remote.push(row);
      for (const row of local) {
        const link = host?.rows.find(r => r.local === row.id);
        const key = link?.project || (row.project_id ? "local:" + row.project_id : "other");
        folder(key, link?.projectName || basename(row.cwd || ""), row.cwd).local.push(row);
      }
      return <div key={id} className="cy-host">
        <div className={cn("cy-host-head", local.some(s => s.id === selected) && "is-current")}>
          <button type="button" className="cy-host-toggle" aria-expanded={show} onClick={() => localGroup ? toggleLocal("local") : toggle(id)}>
            <IconChevronRight size={11} className={cn("cy-sb-chevron", show && "is-open")} />
            {localGroup ? <IconFolder size={14} /> : <Icon size={14} />}<span>{name}</span><small>{count}</small>
          </button>
          {host && <HostRefresh host={host} />}
        </div>
        {show && <div className="cy-host-children">
          {localGroup && draft}
          {host?.page.error && <div className="cy-host-error">{t("navHost.unavailable")}</div>}
          {!count && !projects.size && <div className="cy-host-muted">{t(host?.page.loading ? "common.loading" : "navHost.empty")}</div>}
          {[...projects].map(([key, p]) => {
            const pk = id + "/" + key;
            const reveal = !!q || key === "other" || !!expanded[pk];
            return <div key={pk}>
              {key !== "other" && <div className="cy-host-head">
                <button type="button" className="cy-host-toggle" title={p.root} aria-expanded={reveal} onClick={() => toggle(pk)}>
                  <IconChevronRight size={10} className={cn("cy-sb-chevron", reveal && "is-open")} />
                  <IconFolder size={12} /><span>{p.label || t("navHost.loose")}</span><small>{p.local.length + p.remote.length}</small>
                </button>
                {p.root && host && start && <button type="button" className="cy-icon-btn cy-host-action" title={t("v1.quickNew")}
                  onClick={() => void start({ workerId: id, workerName: name, projectRoot: p.root, projectLabel: p.label }).catch(() => {})}>
                  <IconPlus size={12} /></button>}
              </div>}
              {reveal && <div className={key === "other" ? undefined : "cy-host-nested"}>
                {p.local.map(render)}
                {p.remote.map(r => {
                  const title = r.session.title || t("sidebar.untitled");
                  const unavailable = r.session.missing_transcript || r.session.ambiguous_transcript;
                  const status = unavailable ? t("v1.quickRemoteMissing") : busy === r.key ? t("common.loading")
                    : r.session.busy ? t("status.running") : undefined;
                  return (
                    <ChatPreviewRow key={r.key} preview={{
                      title, chatId: r.local, project: r.projectName, source: r.worker.name,
                      terminal: !isDesktopWorker(r.worker), updated: r.updated, status,
                    }}>
                      <button type="button" className="cy-host-session" disabled={!!busy || unavailable}
                        aria-label={[title, status].filter(Boolean).join(" · ")} onClick={() => open(r)}>
                        <span dir="auto">{title}</span>
                      </button>
                    </ChatPreviewRow>
                  );
                })}
              </div>}
            </div>;
          })}
          {host?.page.cursor && <button type="button" className="cy-sb-show-more" disabled={host.page.loading} onClick={() => load(host.worker, true)}>{t("v1.quickLoadMore")}</button>}
        </div>}
      </div>;
    })}
  </div>;
}
