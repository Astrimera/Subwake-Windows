import type { DesktopHarnessProject, DesktopHarnessSession, V1AcpWorker, V1ChatSettings, V1DetectedCliAgent } from "../types/protocol";

export function isDesktopWorker(worker?: V1AcpWorker | null) {
  return worker?.protocol === "desktop";
}

// Prefer a native project id. Older Codex and Code transcripts often only
// have a cwd, so merge that directory with a known project where possible.
function rootKey(root: string) {
  const path = root.replace(/^\\\\\?\\/, "").replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:/i.test(path) ? path.toLowerCase() : path;
}

export function desktopLibrary(projects: DesktopHarnessProject[], sessions: DesktopHarnessSession[]) {
  const groups = new Map<string, { name: string; roots: string[]; count: number }>();
  const byPath = new Map<string, string>();
  for (const project of projects) {
    const key = "project:" + project.id;
    const roots = project.roots.filter(Boolean);
    groups.set(key, { name: project.name || roots[0] || project.id, roots, count: 0 });
    for (const root of roots) if (!byPath.has(rootKey(root))) byPath.set(rootKey(root), key);
  }
  const rows = sessions.map(session => {
    const id = "project:" + session.project_id;
    const path = session.cwd && rootKey(session.cwd);
    const key = session.project_id && groups.has(id) ? id : path ? byPath.get(path) || "root:" + path : "other";
    if (!groups.has(key)) {
      const root = session.cwd;
      const name = root?.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || root || "";
      groups.set(key, { name, roots: root ? [root] : [], count: 0 });
    }
    const group = groups.get(key)!;
    group.count++;
    return { session, key, group };
  });
  return { groups, rows };
}

export function desktopProduct(kind: string) {
  switch (kind) {
    case "chatgpt-desktop": return "ChatGPT";
    case "antigravity-desktop": return "Antigravity";
    case "claude-desktop": return "Claude";
    default: return kind;
  }
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function harnessTarget(kind: string, command: string) {
  const [scheme, app, ...ids] = command.split(":");
  return scheme === "harness" && app === kind && /^(chatgpt|antigravity|claude)-desktop$/.test(kind)
    && ids.length === (kind === "claude-desktop" ? 2 : 1)
    && ids.every(id => uuid.test(id) && /[1-9a-f]/.test(id));
}

export function isHarnessApp(worker?: V1AcpWorker | null) {
  return !!worker && isDesktopWorker(worker) && /^(chatgpt|antigravity|claude)-desktop$/.test(worker.kind)
    && worker.command === `harness:${worker.kind}:app`;
}

export function isHarnessWorker(worker?: V1AcpWorker | null) {
  return !!worker && isDesktopWorker(worker) && (isHarnessApp(worker) || harnessTarget(worker.kind, worker.command));
}

// Desktop can replace a Code listing without replacing the underlying transcript.
// Match the backend's lease key so a second entry can't bind the same session.
export function harnessTaken(command: string, workers: V1AcpWorker[], currentId: string | null) {
  const claude = harnessTarget("claude-desktop", command);
  return workers.some(worker => worker.id !== currentId && isDesktopWorker(worker) && (
    worker.command === command || (claude && harnessTarget("claude-desktop", worker.command)
      && worker.command.split(":")[3] === command.split(":")[3])
  ));
}

export function harnessBinding(
  form: { id: string | null; name: string; kind: string; command: string; enabled: boolean },
  chosen: DesktopHarnessSession | null | undefined, workers: V1AcpWorker[],
) {
  if (!chosen || chosen.command !== form.command || chosen.missing_transcript || chosen.ambiguous_transcript
    || !harnessTarget(form.kind, form.command)
    || harnessTaken(form.command, workers, form.id)) return null;
  return {
    name: form.name.trim(), kind: form.kind, command: form.command,
    protocol: "desktop" as const, args: [], env: {}, enabled: form.enabled,
  };
}

export interface DesktopPromptTarget {
  kind: string;
  name: string;
  command?: string;
}

export interface DesktopSuggestion extends DesktopPromptTarget {
  key: string;
  state: "online" | "open" | "installed";
  availableChats: number;
}

export function desktopSuggestions(
  detected: V1DetectedCliAgent[],
  workers: V1AcpWorker[],
  dismissed: ReadonlySet<string>
) {
  const suggestions: DesktopSuggestion[] = [];
  for (const app of detected) {
    if (app.default_protocol !== "desktop") continue;
    const peers = desktopPeers(app, workers);
    if (workers.some(w => w.kind === app.kind && isHarnessApp(w))) continue;
    if (!peers.length && !app.available && !app.installed) continue;
    const state = peers.length ? "online" : app.available ? "open" : "installed";
    const key = app.kind + ":" + state;
    if (!dismissed.has(key)) {
      suggestions.push({
        kind: app.kind, name: app.name, key, state,
        availableChats: peers.length,
        command: peers.length === 1 ? peers[0].command : undefined,
      });
    }
  }
  const priority = { online: 0, open: 1, installed: 2 };
  return suggestions.sort((a, b) => priority[a.state] - priority[b.state]);
}

// Reserve space for the suffix within the backend's 120-byte limit.
export function desktopWorkerName(app: string, title: string | undefined, workers: Pick<V1AcpWorker, "name">[]) {
  const peer = title?.replace(/\s+/g, " ").trim();
  const base = peer && peer.toLowerCase() !== app.toLowerCase() ? app + " · " + peer : app;
  const names = new Set(workers.map((worker) => worker.name.toLowerCase()));
  const utf8 = new TextEncoder();
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? "" : " (" + i + ")";
    let remaining = 120 - suffix.length;
    let result = "";
    for (const cp of base) {
      remaining -= utf8.encode(cp).length;
      if (remaining < 0) break;
      result += cp;
    }
    const name = result.trimEnd() + suffix;
    if (!names.has(name.toLowerCase())) return name;
  }
}

export function desktopTextValid(text: string) {
  return !text.includes("\0") && new TextEncoder().encode(text.trim()).byteLength <= 16 * 1024;
}

export function requiresReadOnly(settings?: V1ChatSettings | null) {
  return settings?.collaboration_mode?.trim().toLowerCase() === "plan"
    || settings?.sandbox_mode?.trim().toLowerCase() === "read_only"
    || settings?.permission_ceiling?.write === "deny";
}

export function supportsWorkerPlan(worker?: V1AcpWorker | null) {
  return !!worker?.enabled && worker.read_only_supported === true
    && (worker.protocol === "cli" || (worker.protocol === "auto" && worker.kind !== "custom"));
}

export function desktopPeers(
  app: V1DetectedCliAgent | undefined,
  workers: V1AcpWorker[] = [],
  editingId: string | null = null
) {
  if (app?.default_protocol !== "desktop") return [];
  const reserved = new Set(workers.filter(w => isDesktopWorker(w) && w.id !== editingId).map(w => w.command));
  // Only accept live MCP Apps handshakes, even with an older backend.
  return (app.desktop_channels ?? []).filter(peer => {
    if (!/^peer:\S+$/.test(peer.command) || reserved.has(peer.command)) return false;
    reserved.add(peer.command);
    return true;
  });
}

// Never retarget a stale peer or forward arguments saved by a CLI form.
export function desktopBinding(
  form: { id: string | null; name: string; kind: string; command: string; enabled: boolean },
  detected: V1DetectedCliAgent[],
  workers: V1AcpWorker[]
) {
  const app = detected.find((d) => d.kind === form.kind);
  if (!desktopPeers(app, workers, form.id).some((peer) => peer.command === form.command)) {
    return null;
  }
  return {
    name: form.name.trim(),
    kind: form.kind,
    command: form.command,
    protocol: "desktop" as const,
    args: [],
    env: {},
    enabled: form.enabled,
  };
}
