import { useCallback, useEffect, useState } from "react";
import { resolveAgentWorkspace, type AgentWorkspace } from "../lib/taskWorkspace";
import type { V1Chat } from "../types/protocol";

type Resolution = { key: string; workspace?: AgentWorkspace; error?: string };

// Worktree chats may outlive the task in the first page of the task list.
// Resolve the checkout through the backend, even when opened from history.
export function useAgentWorkspace(chat: V1Chat | null, projectRoot: string, visible: boolean) {
  const id = chat?.kind === "agent" && chat.project_id ? chat.id : "";
  const key = id && visible ? JSON.stringify([id, projectRoot]) : "";
  const [resolution, setResolution] = useState<Resolution | null>(null);
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt(n => n + 1), []);
  useEffect(() => {
    setResolution(null);
    if (!key) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let retry = 0;
    const resolve = async () => {
      try {
        const workspace = await resolveAgentWorkspace(id, controller.signal);
        if (controller.signal.aborted) return;
        setResolution({ key, workspace });
        if (workspace.kind === "worktree" && ["provisioning", "cleaning"].includes(workspace.state) && retry++ < 10) {
          timer = setTimeout(resolve, 1200);
        }
      } catch (reason) {
        if (!controller.signal.aborted) setResolution({ key, error: String(reason) });
      }
    };
    void resolve();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, key, attempt]);
  if (!id) return null;
  const current = resolution?.key === key ? resolution : null;
  const workspace = current?.workspace;
  const path = workspace?.kind === "shared" ? projectRoot :
    workspace?.state === "active" ? workspace.path || "" : "";
  return { path, refresh, workspace, error: current?.error };
}
