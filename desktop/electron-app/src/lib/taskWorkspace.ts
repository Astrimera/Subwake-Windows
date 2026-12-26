import { v1Call } from "./v1Client";

export type AgentWorkspace = { kind: "shared" } | {
  kind: "worktree";
  task_id: string;
  state: string;
  branch_name: string;
  path?: string;
};

export interface TaskWorkspace {
  worktree: {
    task_id: string;
    state: string;
    project_root: string;
    worktree_path: string;
    branch_name: string;
    base_commit: string;
  };
  git: {
    missing?: boolean;
    cleanup_pending?: boolean;
    branch?: string;
    head?: string;
    dirty_files?: number;
    ignored_files?: number;
    status?: string;
    diff_stat?: string;
  };
}

export async function resolveAgentWorkspace(chatId: string, signal: AbortSignal) {
  const result = await v1Call<{ workspace?: AgentWorkspace }>(
    "GET", "/chats/" + encodeURIComponent(chatId) + "?include_workspace=true", undefined, { signal },
  );
  if (result.workspace?.kind !== "shared" && result.workspace?.kind !== "worktree") {
    throw Error("Worker workspace unavailable");
  }
  return result.workspace;
}

export const taskWorkspace = {
  inspect: (id: string, signal: AbortSignal) => v1Call<{ worktree: TaskWorkspace | null }>(
    "GET", "/tasks/" + encodeURIComponent(id) + "/worktree", undefined, { signal, timeout: 30000 },
  ),
  // Always keep the task branch and its committed work.
  close: (id: string) => v1Call<{ ok: boolean }>(
    "POST", "/tasks/" + encodeURIComponent(id) + "/worktree/cleanup", { delete_branch: false }, { timeout: 30000 },
  ),
};
