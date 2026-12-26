import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { taskWorkspace, type TaskWorkspace } from "../lib/taskWorkspace";
import { isV1RunActive } from "../lib/v1Adapters";
import type { V1Task } from "../types/protocol";
import { IconGitBranch, IconRefresh } from "./Icons";

export function TaskWorkspacePanel({ task }: { task: V1Task }) {
  const { t, locale } = useI18n();
  const label = (cn: string, en: string) => locale === "zh-CN" ? cn : en;
  const [detail, setDetail] = useState<TaskWorkspace | null>(null);
  const [error, setError] = useState("");
  const [review, setReview] = useState(false);
  const [closing, setClosing] = useState(false);
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController>();
  const load = useCallback(async () => {
    request.current?.abort();
    const ticket = new AbortController();
    request.current = ticket;
    setLoading(true);
    setReview(false);
    setError("");
    try {
      const current = await taskWorkspace.inspect(task.id, ticket.signal);
      if (!current.worktree) throw Error(t("inspector.missingCheckout"));
      if (!ticket.signal.aborted) setDetail(current.worktree);
    } catch (reason) {
      if (!ticket.signal.aborted) {
        setDetail(null);
        setError(String(reason));
      }
    } finally {
      if (!ticket.signal.aborted) setLoading(false);
    }
  }, [task.id, t]);
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load, task.updated_at, task.active_run_id]);

  const dir = detail?.worktree;
  const git = detail?.git;
  const closed = dir?.state === "cleaned";
  const pendingCleanup = Boolean(git?.cleanup_pending);
  const changedBranch = git?.branch && git.branch !== dir?.branch_name;
  const reason = !dir ? "" : closed
    ? label("任务目录已清理。", "Checkout removed.")
    : git?.missing && !pendingCleanup ? t("inspector.missingCheckout")
    : dir.state !== "active" && !pendingCleanup ? label("工作区正在准备或清理中。", "The checkout is being prepared or removed.")
    : changedBranch ? label("请先切回任务分支。", "Switch back to the assigned task branch first.")
    : isV1RunActive(task.run_state) ? label("任务正在执行。", "Work is in progress.")
    : git?.dirty_files || git?.ignored_files
      ? label("仍有本地文件，请先保存到分支或移出目录。", "Commit local changes or move local files out before cleanup.")
      : "";
  const close = async () => {
    if (reason || !review || closing || loading) return;
    setClosing(true);
    setReview(false);
    setError("");
    try {
      await taskWorkspace.close(task.id);
      await load();
    } catch (failure) {
      await load();
      setError(String(failure));
    } finally {
      setClosing(false);
    }
  };
  return <section className="cy-checkout-card" aria-busy={loading || closing}>
    <div className="cy-checkout-heading">
      <strong><IconGitBranch size={13} />{label("独立工作区", "Isolated checkout")}</strong>
      <button type="button" className="cy-btn cy-btn-sm" disabled={closing || loading} onClick={() => void load()}>
        <IconRefresh size={12}/>{label("刷新", "Refresh")}
      </button>
    </div>
    {error && <span role="alert" className="cy-work-error">{error}</span>}
    {dir && git && <>
      <code className="cy-mono">{dir.branch_name}</code>
      {git.head && <span title={dir.base_commit + " → " + git.head} className="cy-mono">
        {dir.base_commit.slice(0, 10)} → {git.head.slice(0, 10)}
      </span>}
      {!closed && !git.missing && <>
        <span className="cy-mono cy-checkout-path">{dir.worktree_path}</span>
        <span>{label("本地改动", "Local changes")} {git.dirty_files ?? 0}
          {!!git.ignored_files && <> · {label("已忽略", "Ignored")} {git.ignored_files}</>}
        </span>
        {git.status && <pre className="cy-mono">{git.status}</pre>}
        {git.diff_stat && <details>
          <summary>{label("与起始提交比较", "Compare with base commit")}</summary>
          <pre className="cy-mono">{git.diff_stat}</pre>
        </details>}
      </>}
      {pendingCleanup && !closed && <span role="status">{label(
        "Git 已移除工作区。关闭占用目录的程序后，可以再次清理。",
        "Git removed the checkout. Close any program using the folder, then retry cleanup."
      )}</span>}
      {reason && <span role="status">{reason}</span>}
      {review && !reason ? <div className="cy-checkout-review">
        <p>{label("将移除任务目录，保留分支和所有提交。此会话将无法再操作该目录。",
          "Remove this checkout and keep its branch and commits. This chat will lose access to the directory.")}</p>
        <div className="cy-work-actions">
          <button type="button" className="cy-btn cy-btn-sm" onClick={() => setReview(false)}>{t("app.cancel")}</button>
          <button type="button" className="cy-btn cy-btn-sm cy-btn-danger" onClick={() => void close()}>
            {label("保留分支并清理目录", "Remove checkout, keep branch")}
          </button>
        </div>
      </div> : !closed && (!git.missing || pendingCleanup) && <div className="cy-work-actions">
        {!git.missing && <button type="button" className="cy-btn cy-btn-sm" disabled={loading || closing}
          onClick={() => void desktopBridge.openPathSafe(dir.worktree_path).catch(err => setError(String(err)))}>
          {label("打开任务目录", "Open task folder")}
        </button>}
        <button type="button" className="cy-btn cy-btn-sm cy-btn-ghost" disabled={loading || closing || Boolean(reason)}
          onClick={() => setReview(true)}>{label("清理工作区", "Clean up checkout")}</button>
      </div>}
    </>}
  </section>;
}
