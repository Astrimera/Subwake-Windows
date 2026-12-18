import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import type { V1Run, V1UncertainCall } from "../types/protocol";
import { IconRefresh, IconWrench } from "./Icons";

interface Props {
  runId: string;
  onRun: (run: V1Run) => void;
}

function formatArguments({ call }: V1UncertainCall) {
  const raw = call.arguments?.trim() || "{}";
  try {
    const args = JSON.parse(raw);
    const command = call.name === "exec_command" ? args?.cmd :
      call.name === "run_command" ? args?.command : undefined;
    return { full: JSON.stringify(args, null, 2), command: typeof command === "string" ? command : null };
  } catch {
    return { full: raw, command: null };
  }
}

/** An unacknowledged effect is not a failed model request. Never repeat a tool
 * because a reconnect, a second window or an ordinary message retried. */
export function ToolRecoveryCard({ runId, onRun }: Props) {
  const { t } = useI18n();
  const [calls, setCalls] = useState<V1UncertainCall[]>([]);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const submitting = useRef(false);

  useEffect(() => {
    const reload = () => setRefresh(previous => previous + 1);
    const off = desktopBridge.onV1Event(event => {
      if (event.run_id === runId && event.kind === "run.recovery_resolved") reload();
    });
    const stream = desktopBridge.onV1StreamStatus(status => {
      if (status.state === "resync" || status.state === "connected") reload();
    });
    return () => { off(); stream(); };
  }, [runId]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setConfirm(null);
    void v1Api.getRunRecovery(runId, signal).then(async response => {
      if (signal.aborted) return;
      setCalls(response.calls);
      setError("");
      if (!response.calls.length) {
        const updated = await v1Api.getRun(runId);
        if (!signal.aborted) onRun(updated);
      }
    }).catch(err => {
      if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [runId, refresh, onRun]);

  const resolve = async (id: string, action: "skip" | "retry") => {
    if (submitting.current || (action === "retry" && confirm !== id)) return;
    submitting.current = true;
    setBusy(id);
    setError("");
    setConfirm(null);
    try {
      const updated = await v1Api.resolveRunRecovery(runId, id, action);
      setCalls(rows => rows.filter(item => item.id !== id));
      onRun(updated);
      if (updated.state === "needs_recovery") setRefresh(n => n + 1);
    } catch (err) {
      // The response may have been lost. Require a fresh list before trying again.
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitting.current = false;
      setBusy(null);
    }
  };

  const disabled = loading || !!busy || !!error;
  return (
    <section className="cy-recovery-card" aria-label={t("v1.recoveryTitle")}>
      <div className="cy-recovery-header">
        <span className="cy-recovery-icon" aria-hidden="true"><IconWrench size={14} /></span>
        <div className="cy-recovery-titles">
          <h3 className="cy-recovery-title">{t("v1.recoveryTitle")}</h3>
          <p className="cy-recovery-desc">{t("v1.recoveryDesc")}</p>
        </div>
      </div>
      {(!calls.length || error) && (
        <div className="cy-recovery-item-head" role="status">
          <span>{loading ? t("app.loading") : error || t("v1.recoveryEmpty")}</span>
          <button type="button" className="cy-btn cy-btn-sm" disabled={loading || !!busy}
            onClick={() => setRefresh(n => n + 1)}>{t("v1.recoveryRefresh")}</button>
        </div>
      )}
      <div className="cy-recovery-list">
        {calls.map(item => {
          const { full, command } = formatArguments(item);
          const checking = confirm === item.id;
          return (
            <div className="cy-recovery-item" key={item.id}>
              <div className="cy-recovery-item-head">
                <span className="cy-recovery-call-name cy-mono">{item.call.name}</span>
                {busy === item.id ? <span role="status">{t("v1.recoveryResolving")}</span> : (
                  <div className="cy-recovery-item-actions">
                    <button type="button" className="cy-btn cy-btn-sm" disabled={disabled}
                      onClick={() => void resolve(item.id, "skip")}>{t("v1.recoverySkip")}</button>
                    <button type="button" className="cy-btn cy-btn-sm" disabled={disabled}
                      aria-expanded={checking} onClick={() => setConfirm(checking ? null : item.id)}>
                      <IconRefresh size={12} />{checking ? t("app.cancel") : t("v1.recoveryRetry")}
                    </button>
                  </div>
                )}
              </div>
              <pre className="cy-recovery-call-args cy-mono">{command || full}</pre>
              {command && (
                <details>
                  <summary>{t("v1.recoveryArguments")}</summary>
                  <pre className="cy-recovery-call-args cy-mono">{full}</pre>
                </details>
              )}
              {checking && (
                <div className="cy-recovery-confirm" role="status">
                  <span>{t("v1.recoveryWarning")}</span>
                  <button type="button" className="cy-btn cy-btn-sm cy-btn-danger" disabled={disabled}
                    onClick={() => void resolve(item.id, "retry")}>{t("v1.recoveryConfirm")}</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
