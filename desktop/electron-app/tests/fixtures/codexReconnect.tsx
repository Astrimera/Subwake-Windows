import React from "react";
import { createRoot } from "react-dom/client";
import { CliWorkersPanel } from "../../src/components/pages/CliWorkersPanel";
import "../../src/styles/tokens.css";
import "../../src/styles/base.css";
import "../../src/styles/settings.css";

const errors: string[] = [];
const methods: string[] = [];
const task = "chat:reconnect-test";
const worker = { id: "worker", name: "Codex CLI", kind: "codex", enabled: true, protocol: "cli", command: "codex" };
window.subwake = {
  async v1Request(method, path, body) {
    if (path === "/acp-workers/sessions/" + encodeURIComponent(task)
        || path === "/acp-workers/sessions/" + encodeURIComponent("chat:second")) {
      if (method === "POST" && (body?.expected_run_id !== "previous" || !body?.continuation?.includes("当前进度"))) {
        throw Error("missing continuation");
      }
      methods.push(method);
      return { ok: true, task_id: task, run_id: "next" };
    }
    if (method !== "GET") throw Error("unexpected write");
    return {
      items: [worker], detected: [], recent_sessions: [
        { task_id: task, worker_id: worker.id, worker_kind: worker.kind, chat_id: "reconnect-test",
          chat_title: "Demo", worker_name: worker.name, active: false, reconnect_pending: true,
          run_id: methods.length ? "next" : "previous", run_state: methods.length ? "queued" : "failed", updated_at: Date.now() },
        { task_id: "chat:second", worker_id: worker.id, worker_kind: worker.kind, chat_id: "second",
          chat_title: "Second", worker_name: worker.name, active: false, run_state: "succeeded", updated_at: Date.now() },
      ],
    };
  },
};
createRoot(document.getElementById("root")).render(
  <div style={{ width: 420 }}>
    <CliWorkersPanel onOpenChat={() => {}} onNotify={(message, tone) => {
      if (tone === "error") errors.push(message);
    }} />
  </div>
);
window.result = (async () => {
  const waitFor = async (selector: string, label: string) => {
    for (let tries = 0; tries < 120; tries++) {
      const match = [...document.querySelectorAll(selector)].find(el => el.textContent?.includes(label));
      if (match) return match as HTMLElement;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error(label + " missing. " + errors.join(", "));
  };
  const action = await waitFor(".cy-cli-session-actions button", "保留上下文重连");
  const row = action.closest(".cy-cli-session-row")!;
  if (row.scrollWidth > row.clientWidth + 1) throw Error("session controls overflow");
  action.click();
  const pending = await waitFor(".cy-cli-session-row", "正在重连");
  if (pending.querySelector(".cy-cli-session-actions button[title]")) throw Error("reset allowed during continuation");
  (await waitFor(".cy-cli-session-actions button", "重置")).click();
  await new Promise(resolve => setTimeout(resolve, 80));
  return { errors, methods };
})();
