import type { DesktopHarnessSession, LocalProject, SessionSummary, V1AcpWorker } from "../types/protocol";

export type ConnectedRow = {
  key: string;
  worker: V1AcpWorker;
  session: DesktopHarnessSession;
  project: string;
  projectName: string;
  root: string;
  updated: number;
  local?: string;
};

type ChatHost = {
  worker: V1AcpWorker;
  rows: ConnectedRow[];
  projects: ReadonlyMap<string, { name: string; roots: string[] }>;
};

type Filters = { query: string; project: string; host?: string; archived: boolean };
type Flags = Readonly<Record<string, boolean>>;
type Folder = { name: string; sessions: SessionSummary[] };
const pathKey = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const millis = (value: number) => (value > 1e12 ? value : value * 1000);
const leaf = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || path;

// Linked transcripts and local chats have separate clocks, ids and pin stores.
// Reconcile before filtering so a linked session can only create one result.
export function quickChatIndex(
  sessions: readonly SessionSummary[],
  projects: readonly LocalProject[],
  hosts: readonly ChatHost[],
  pinnedLinks: Flags,
  filter: Filters
) {
  const rows = new Map<string, ConnectedRow>();
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const roots = new Map(projects.filter((p) => p.cwd).map((p) => [pathKey(p.cwd), p.id]));
  const labels = new Map(projects.map((p) => [p.id, p.label || leaf(p.cwd)]));
  const remoteProjects = new Map<string, string>();
  const query = filter.query.trim().toLowerCase();
  const counts = new Map<string, number>();
  for (const host of hosts) {
    for (const [id, group] of host.projects) {
      if (id === "other") continue;
      const key = host.worker.id + "|" + id;
      const local = group.roots.map((root) => roots.get(pathKey(root))).find(Boolean);
      remoteProjects.set(key, local || key);
      if (!local && group.name) labels.set(key, group.name);
    }
    for (const row of host.rows) {
      const id = row.local && byId.has(row.local) ? row.local : "linked:" + row.key;
      if (rows.has(id)) continue;
      const local = byId.get(id);
      if (
        !local &&
        query &&
        ![row.worker.name, row.projectName, row.root, row.session.title].join(" ").toLowerCase().includes(query)
      )
        continue;
      const folder = row.worker.id + "|" + row.project;
      const projectId =
        local?.project_id ||
        roots.get(pathKey(row.root)) ||
        (row.project === "other" ? null : remoteProjects.get(folder) || folder);
      rows.set(id, row);
      const base: SessionSummary = local || {
        id,
        title: row.session.title,
        cwd: row.root,
        thread_id: null,
        model: row.session.model || null,
        effort: null,
        pinned: 0,
        running: !!row.session.busy,
        paused: 0,
        status: row.session.busy ? "running" : "idle",
        turn_id: null,
        error: null,
        created: row.updated,
        options: "{}",
        task_intensity: "standard",
        updated: row.updated,
        scope: "project",
        message_sequence: 0,
        last_read_sequence: 0,
        pending_count: 0,
        active_agent_count: 0,
        unread_count: 0,
        prompt_summary: null,
        acp_worker_id: row.worker.id,
      };
      byId.set(id, {
        ...base,
        project_id: projectId,
        cwd: row.root || base.cwd,
        running: base.running || !!row.session.busy,
        pinned: base.pinned || (pinnedLinks[row.key] ? 1 : 0),
        updated: Math.max(local ? millis(local.updated) : 0, row.updated),
      });
    }
  }
  const items = [...byId.values()]
    .filter((session) => {
      if (
        session.chat_kind === "agent" ||
        session.is_responsibility ||
        filter.archived !== Boolean(session.archived)
      )
        return false;
      if (
        filter.project === "__standalone__"
          ? session.project_id
          : filter.project && session.project_id !== filter.project
      )
        return false;
      const source = rows.get(session.id)?.worker.id || session.acp_worker_id;
      if (source) counts.set(source, (counts.get(source) || 0) + 1);
      return !filter.host || source === filter.host;
    })
    .sort((a, b) => millis(b.updated) - millis(a.updated));

  const groups = new Map<string, Folder>();
  for (const session of items) {
    const id = session.project_id;
    if (!id) continue;
    const name = labels.get(id) || rows.get(session.id)?.projectName || leaf(session.cwd || "");
    const group = groups.get(id) || { name, sessions: [] };
    group.sessions.push(session);
    groups.set(id, group);
  }
  for (const [id, name] of labels) {
    if (!groups.has(id)) groups.set(id, { name, sessions: [] });
  }
  return { rows, items, groups, counts };
}

export function quickChatSections(
  index: ReturnType<typeof quickChatIndex>,
  pins: Flags,
  expanded: Flags,
  options: { filtered: boolean; projectsClosed: boolean; allProjects: boolean }
) {
  if (options.filtered) return { pinned: [], folders: [], recent: index.items, hidden: 0 };
  const sorted = [...index.groups].sort(([a], [b]) => Number(Boolean(pins[b])) - Number(Boolean(pins[a])));
  // Keep Recents within reach even if a connected client has dozens of roots.
  // Pinned projects stay in front. Hidden folders never swallow recent chats.
  const limit = Math.max(6, sorted.filter(([key]) => pins[key]).length);
  const folders = options.allProjects ? sorted : sorted.slice(0, limit);
  const visible = new Set(options.projectsClosed ? [] : folders.filter(([id]) => expanded[id]).map(([id]) => id));
  return {
    pinned: index.items.filter((s) => s.pinned),
    folders,
    hidden: Math.max(0, sorted.length - limit),
    recent: index.items.filter((s) => !s.pinned && !(s.project_id && visible.has(s.project_id))),
  };
}
