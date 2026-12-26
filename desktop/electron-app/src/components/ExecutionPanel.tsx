import { useEffect, useRef, useState } from "react";
import { useI18n, type I18nContextValue } from "../i18n";
import { cn, formatBytes } from "../lib/format";
import {
  checkpointGroups, executionApi, previewFileRecovery,
  type FileCheckpoint, type FileRecovery, type RunDiff, type SessionPlan, type TerminalSession,
} from "../lib/execution";
import { IconCheck, IconRefresh, IconTerminal, IconUndo } from "./Icons";

function message(error: unknown, t: I18nContextValue["t"]) {
  const raw = error instanceof Error ? error.message : String(error);
  if (/checkpoints changed|invalid rewind target/.test(raw)) return t("inspector.versionsChanged");
  if (/active runs in this chat/.test(raw)) return t("inspector.restoreActive");
  if (/snapshot workspace changed/.test(raw)) return t("inspector.workspaceMoved");
  const conflict = raw.match(/(?:file has subsequent edits|another edit intervened between checkpoints for|file changed during rewind)\s*:?\s*(.+)$/);
  return conflict ? t("inspector.outsideEdit", { file: conflict[1] }) : raw;
}

function Changes({ run, revision }: { run: string; revision: number }) {
  const { t } = useI18n();
  const [diff, setDiff] = useState<RunDiff>();
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void executionApi.diff(run, controller.signal).then(result => {
      if (!controller.signal.aborted) setDiff(result);
    }).catch(e => { if (!controller.signal.aborted) setError(message(e, t)); });
    return () => controller.abort();
  }, [run, revision, nonce, t]);
  if (error) return <p role="alert">{error} <button type="button" className="cy-btn cy-btn-sm"
    onClick={() => setNonce(n => n + 1)}>{t("app.retry")}</button></p>;
  if (!diff) return <p role="status">{t("app.loading")}</p>;
  if (!diff.files.length) return <p className="cy-card-subtitle">{t("inspector.noNetChanges")}</p>;
  return <FileChanges files={diff.files} />;
}

export function FileChanges({ files }: { files: RunDiff["files"] }) {
  return <div className="cy-exec-diffs">
    {files.map(file => <details key={JSON.stringify([file.workspace_root, file.path])} open={files.length === 1}>
      <summary>
        <span>{file.path}</span>{" "}
        <span className="cy-exec-added">+{file.lines_added}</span>{" "}
        <span className="cy-exec-removed">−{file.lines_removed}</span>
        {file.workspace_root && <span className="cy-card-subtitle cy-mono">{file.workspace_root}</span>}
      </summary>
      <pre className="cy-mono" tabIndex={0}>{file.unified_diff.split("\n").map((line, n) =>
        <span key={n} className={line.startsWith("+") ? "cy-exec-added" : line.startsWith("-") ? "cy-exec-removed" : undefined}>
          {line}{"\n"}
        </span>
      )}</pre>
    </details>)}
  </div>;
}

function RecoveryReview({ restoring, preview, error, onClose, onApprove }: {
  restoring: boolean; preview: FileRecovery; error: string; onClose: () => void; onApprove: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return <dialog ref={ref} className="cy-usage-dialog cy-recovery-review"
    aria-label={t("inspector.confirmFiles")} onKeyDown={e => { if (e.key === "Escape") e.stopPropagation(); }}
    onCancel={e => { if (restoring) e.preventDefault(); else onClose(); }}
    onClick={e => { if (e.currentTarget === e.target && !restoring) onClose(); }}>
    <div className="cy-usage-content">
      <h2 className="cy-modal-title">{t("inspector.confirmFiles")}</h2>
      <p className="cy-card-subtitle">{t("inspector.fileImpact", { turns: preview.turns, files: preview.paths.length })}</p>
      <ul className="cy-usage-list cy-recovery-files">
        {preview.paths.map((file, index) => <li key={index}>
          <div className="cy-exec-line">
            <strong>{file.path}</strong>
            <span className="cy-pill" data-tone={file.action === "remove" ? "warn" : "neutral"}>
              {t(file.action === "remove" ? "inspector.removeCreated" : file.action === "restore"
                ? "inspector.restoreFile" : "inspector.unchanged")}
            </span>
          </div>
          <div className="cy-card-subtitle cy-mono">{file.root}</div>
        </li>)}
      </ul>
      <p className="cy-card-subtitle">{t("inspector.keepConversation")}</p>
      {error && <p className="cy-alert" role="alert">{error}</p>}
      <div className="cy-exec-actions">
        <button type="button" className="cy-btn cy-btn-sm" autoFocus disabled={restoring}
          onClick={onClose}>{t(error ? "app.close" : "app.cancel")}</button>
        {!error && <button type="button" className="cy-btn cy-btn-danger cy-btn-sm"
          disabled={restoring} onClick={onApprove}>
          {restoring ? t("inspector.restoringFiles") : t("inspector.restoreOnlyFiles")}
        </button>}
      </div>
    </div>
  </dialog>;
}

export function ExecutionPanel({ chatId, running, onRestored }: {
  chatId: string; running: boolean; onRestored: () => void;
}) {
  const { t, locale } = useI18n();
  const [version, setVersion] = useState(0);
  const [plan, setPlan] = useState<SessionPlan | null>(null);
  const [terminals, setTerminals] = useState<TerminalSession[]>([]);
  const [checkpoints, setCheckpoints] = useState<FileCheckpoint[]>([]);
  const [ready, setReady] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [failure, setFailure] = useState("");
  const [openRun, setOpenRun] = useState("");
  const [stop, setStop] = useState("");
  const [review, setReview] = useState<FileRecovery | null>(null);
  const [busy, setBusy] = useState(false);
  const [recoveryError, setRecoveryError] = useState("");
  const refreshing = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const generation = ++refreshing.current;
    const { signal } = controller;
    let timer: number | undefined;
    let reading = false;
    const refresh = async () => {
      window.clearTimeout(timer);
      if (document.hidden || signal.aborted || reading || busy || review) return;
      reading = true;
      const [p, sessions, changes] = await Promise.allSettled([
        executionApi.plan(chatId, signal), executionApi.terminals(chatId, signal), executionApi.checkpoints(chatId, signal),
      ]);
      reading = false;
      if (signal.aborted || generation !== refreshing.current) return;
      const errors: string[] = [];
      if (p.status === "fulfilled") setPlan(p.value.plan);
      else errors.push(message(p.reason, t));
      if (sessions.status === "fulfilled") setTerminals(sessions.value.sessions.filter(s => s.chat_id === chatId));
      else errors.push(message(sessions.reason, t));
      if (changes.status === "fulfilled") setCheckpoints(changes.value.checkpoints.filter(s => s.chat_id === chatId));
      else errors.push(message(changes.reason, t));
      setReady(true);
      setErrors([...new Set(errors)]);
      if (running || (sessions.status === "fulfilled" && sessions.value.sessions.some(s => s.status === "running"))) {
        timer = window.setTimeout(refresh, 3000);
      }
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [chatId, running, version, busy, review, t]);

  const date = (value: number) => new Date(value).toLocaleString(locale, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const active = terminals.filter(item => item.status === "running");
  const groups = checkpointGroups(checkpoints);
  const finish = async (id: string) => {
    setBusy(true);
    setFailure("");
    setStatus("");
    try {
      await executionApi.stop(chatId, id);
      setTerminals(prev => prev.filter(row => row.session_id !== id));
      setStatus(t("inspector.processStopped"));
    } catch (e) { setFailure(message(e, t)); }
    finally { setStop(""); setBusy(false); }
  };
  const recover = async () => {
    if (!review || busy) return;
    setBusy(true);
    setFailure("");
    setStatus("");
    try {
      const result = await executionApi.restore(chatId, review);
      setCheckpoints(prev => prev.filter(row => !review.expected.includes(row.seq)));
      setStatus(t("inspector.filesRestored", { count: result.restored_files.length }));
      setOpenRun("");
      setReview(null);
      onRestored();
    } catch (e) { setRecoveryError(message(e, t)); }
    finally { setBusy(false); }
  };
  const completed = plan?.items.filter(item => item.status === "completed").length ?? 0;
  return <div className="cy-exec-panel">
    <div className="cy-exec-line">
      <span className="cy-card-subtitle">{t("inspector.onlyThisChat")}</span>
      <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
        onClick={() => { setVersion(n => n + 1); setStatus(""); setFailure(""); }}>
        <IconRefresh size={13} />{t("inspector.reloadExecution")}
      </button>
    </div>
    <div aria-live="polite">
      {!ready && <p>{t("app.loading")}</p>}
      {errors.map(error => <p role="alert" key={error}>{error}</p>)}
      {failure && <p role="alert">{failure}</p>}
      {status && <p className="cy-exec-added" role="status">{status}</p>}
    </div>
    <section>
      <div className="cy-exec-line">
        <h3>{t("inspector.executionPlan")}</h3>
        {plan && <span className="cy-pill">{completed} / {plan.items.length}</span>}
      </div>
      {plan?.explanation && <p className="cy-card-subtitle">{plan.explanation}</p>}
      {plan?.items.length ? <ol className="cy-exec-plan">{plan.items.map(({ step, status }, i) => (
        <li key={i} data-state={status}>
          <span aria-label={t(status === "completed" ? "inspector.stepDone" :
            status === "in_progress" ? "inspector.stepActive" : "inspector.stepWaiting")}>
            {status === "completed" ? <IconCheck size={12} /> : i + 1}
          </span>
          <div>{step}</div>
        </li>
      ))}</ol> : ready && <p className="cy-card-subtitle">{t("inspector.noPlan")}</p>}
    </section>
    <section>
      <div className="cy-exec-line">
        <h3>{t("inspector.runningShells")}</h3>
        <span className="cy-pill">{active.length}</span>
      </div>
      {active.map(item => <article className="cy-exec-entry" key={item.session_id}>
        <code className="cy-mono">{item.command}</code>
        <p className="cy-card-subtitle cy-mono">{item.workdir}</p>
        <div className="cy-exec-line">
          <span className="cy-card-subtitle">{date(item.started_at)} · {formatBytes(item.total_output_bytes) || "0 B"}</span>
          {stop === item.session_id ? (
            <div className="cy-exec-actions">
              <button type="button" className="cy-btn cy-btn-sm" disabled={busy} onClick={() => setStop("")}>{t("app.cancel")}</button>
              <button type="button" className="cy-btn cy-btn-sm cy-btn-danger" disabled={busy}
                onClick={() => void finish(item.session_id)}>{t("inspector.confirmStop")}</button>
            </div>
          ) : <button type="button" className="cy-btn cy-btn-sm" disabled={busy}
            onClick={() => setStop(item.session_id)}><IconTerminal size={12} />{t("inspector.endShell")}</button>}
        </div>
      </article>)}
      {ready && !active.length && <p className="cy-card-subtitle">{t("inspector.noShells")}</p>}
    </section>
    <section>
      <div className="cy-exec-line">
        <h3>{t("inspector.savedChanges")}</h3>
        {groups.length > 0 && <span className="cy-pill">{groups.length}</span>}
      </div>
      <p className="cy-card-subtitle">{t("inspector.coverageHint")}</p>
      {ready && !groups.length && <p className="cy-card-subtitle">{t("inspector.noCheckpoints")}</p>}
      {groups.map(group => {
        const expanded = group.run === openRun;
        return <article className={cn("cy-exec-entry", expanded && "is-expanded")} key={group.run}>
          <button type="button" className="cy-exec-line cy-exec-open" aria-expanded={expanded}
            onClick={() => setOpenRun(expanded ? "" : group.run)}>
            <span>{date(group.at)}</span>
            <span>{t(group.files === 1 ? "inspector.oneFile" : "inspector.fileCount", { count: group.files })}</span>
          </button>
          {expanded && <>
            <Changes run={group.run} revision={checkpoints[0]?.seq || 0} />
            {group.incomplete || running || active.length ? (
              <p className="cy-card-subtitle">{t(group.incomplete ? "inspector.partialTurn" : "inspector.restoreActive")}</p>
            ) : <button type="button" className="cy-btn cy-btn-sm cy-exec-review" disabled={busy || errors.length > 0}
              onClick={() => { setRecoveryError(""); setReview(previewFileRecovery(checkpoints, group)); }}>
              <IconUndo size={13} />{t("inspector.reviewRecovery")}
            </button>}
          </>}
        </article>;
      })}
    </section>
    {review && <RecoveryReview restoring={busy} preview={review} error={recoveryError}
      onApprove={() => void recover()} onClose={() => setReview(null)} />}
  </div>;
}
