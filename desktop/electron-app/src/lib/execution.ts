import { v1Call } from "./v1Client";

export interface TerminalSession {
  session_id: string;
  chat_id: string;
  command: string;
  workdir: string;
  status: string;
  exit_code: number | null;
  started_at: number;
  total_output_bytes: number;
}

export interface SessionPlan {
  chat_id: string;
  run_id: string | null;
  explanation?: string | null;
  items: Array<{ step: string; status: "pending" | "in_progress" | "completed" }>;
  updated_at: number;
}

export interface FileCheckpoint {
  seq: number;
  chat_id: string;
  run_id: string;
  call_id: string;
  after_message_seq: number;
  workspace_root: string;
  rel_path: string;
  action: string;
  before_sha256: string | null;
  after_sha256: string | null;
  created_at: number;
}

export interface RunDiff {
  run_id: string;
  total_added: number;
  total_removed: number;
  files: Array<{
    workspace_root?: string;
    path: string;
    status: string;
    lines_added: number;
    lines_removed: number;
    unified_diff: string;
  }>;
}

export interface CheckpointGroup {
  run: string;
  at: number;
  target: number;
  files: number;
  incomplete: boolean;
}

// The API returns the newest 200 snapshots. The last turn can be split by
// that limit. Never let a partial group masquerade as an entire turn.
export function checkpointGroups(rows: FileCheckpoint[]): CheckpointGroup[] {
  const groups = new Map<string, { first: FileCheckpoint; paths: Set<string> }>();
  const ordered = [...rows].sort((a, b) => b.seq - a.seq);
  for (const row of ordered) {
    const group = groups.get(row.run_id) ?? { first: row, paths: new Set<string>() };
    group.paths.add(JSON.stringify([row.workspace_root, row.rel_path]));
    group.first = row;
    groups.set(row.run_id, group);
  }
  return [...groups].map(([run, { first, paths }]) => ({
    run, at: first.created_at, target: first.after_message_seq, files: paths.size,
    incomplete: ordered.length >= 200 && first.after_message_seq <= ordered[ordered.length - 1].after_message_seq,
  }));
}

export interface FileRecovery {
  target: number;
  expected: number[];
  turns: number;
  paths: Array<{
    root: string;
    path: string;
    action: "restore" | "remove" | "unchanged";
  }>;
}

export function previewFileRecovery(rows: FileCheckpoint[], group: CheckpointGroup): FileRecovery | null {
  if (group.incomplete || !rows.some(r => r.run_id === group.run && r.after_message_seq === group.target)) return null;
  const affected = rows.filter(r => r.after_message_seq >= group.target).sort((a, b) => a.seq - b.seq);
  const files = new Map<string, { first: FileCheckpoint; last: FileCheckpoint }>();
  for (const row of affected) {
    const key = JSON.stringify([row.workspace_root, row.rel_path]);
    files.set(key, { first: files.get(key)?.first ?? row, last: row });
  }
  return {
    target: group.target,
    expected: affected.map(r => r.seq),
    turns: new Set(affected.map(r => r.run_id)).size,
    paths: [...files.values()].map(({ first, last }) => ({
      root: first.workspace_root,
      path: first.rel_path,
      action: first.before_sha256 === last.after_sha256 ? "unchanged" : first.before_sha256 ? "restore" : "remove",
    })),
  };
}

const enc = encodeURIComponent;
export const executionApi = {
  plan: (chat: string, signal?: AbortSignal) =>
    v1Call<{ plan: SessionPlan | null }>("GET", `/chats/${enc(chat)}/plan`, undefined, { signal }),
  terminals: (chat: string, signal?: AbortSignal) =>
    v1Call<{ sessions: TerminalSession[] }>("GET", `/terminals?chat_id=${enc(chat)}`, undefined, { signal }),
  stop: (chat: string, id: string) =>
    v1Call<{ terminated: boolean }>("POST", `/terminals/${enc(id)}/kill`, { chat_id: chat }),
  checkpoints: (chat: string, signal?: AbortSignal) =>
    v1Call<{ checkpoints: FileCheckpoint[] }>("GET", `/chats/${enc(chat)}/checkpoints`, undefined, { signal }),
  diff: (run: string, signal?: AbortSignal) =>
    v1Call<RunDiff>("GET", `/runs/${enc(run)}/diff`, undefined, { signal, timeout: 30000 }),
  restore: (chat: string, preview: FileRecovery) =>
    v1Call<{ ok: boolean; restored_files: unknown[] }>("POST", `/chats/${enc(chat)}/rewind`, {
      mode: "files", target_message_seq: preview.target, expected_snapshot_seqs: preview.expected,
    }, { timeout: 60000 }),
};
