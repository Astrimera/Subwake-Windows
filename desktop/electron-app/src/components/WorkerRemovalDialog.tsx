import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { workApi } from "../lib/responsibilities";
import { IconChevronRight } from "./Icons";

type Preview = Awaited<ReturnType<typeof workApi.acpWorkerUsage>>;

export function WorkerRemovalDialog({ id, onClose, onRemoved, onOpenChat }: {
  id: string;
  onClose: () => void;
  onRemoved: (name: string) => void;
  onOpenChat?: (id: string) => void;
}) {
  const { t } = useI18n();
  const modal = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef(0);

  const inspect = useCallback(async () => {
    const generation = ++request.current;
    setError("");
    setPreview(undefined);
    try {
      const current = await workApi.acpWorkerUsage(id);
      if (request.current === generation) setPreview(current);
    } catch (reason) {
      if (request.current === generation) setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [id]);

  useEffect(() => {
    const dialog = modal.current;
    dialog?.showModal();
    void inspect();
    return () => { request.current++; dialog?.close(); };
  }, [inspect]);

  const remove = async () => {
    if (busy || !preview || preview.busy) return;
    setBusy(true);
    try {
      await workApi.deleteAcpWorker(id, preview.confirmation);
      onRemoved(preview.name);
    } catch (reason) {
      setError(reason instanceof Error && /review current chat links|worker is in use/.test(reason.message)
        ? t("cli.reviewChanged") : String(reason));
      setPreview(undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      className="cy-usage-dialog cy-worker-removal" ref={modal} aria-labelledby={titleId}
      onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
      onClick={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}
    >
      <div className="cy-usage-content">
        <h2 className="cy-modal-title" id={titleId}>
          {preview ? t("cli.removeTitle", { name: preview.name }) : t("cli.remove")}
        </h2>
        {preview ? (
          <>
            <p className="cy-card-subtitle">{t("cli.removeLinks", {
              count: preview.chats.length, sessions: preview.sessions,
            })}</p>
            {preview.chats.length > 0 && (
              <div className="cy-usage-list">
                {preview.chats.map((chat) => (
                  <button type="button" className="cy-usage-row" key={chat.id}
                    disabled={busy || !onOpenChat} onClick={() => { onClose(); onOpenChat?.(chat.id); }}>
                    <span className="cy-truncate">{[chat.project, chat.title || chat.id].filter(Boolean).join(" / ")}</span>
                    {chat.archived && <span className="cy-pill">{t("history.archivedBadge")}</span>}
                    {chat.active && <span className="cy-pill">{t("status.running")}</span>}
                    <IconChevronRight size={14} />
                  </button>
                ))}
              </div>
            )}
            {preview.busy && <p role="status">{t("cli.inUseNow")}</p>}
          </>
        ) : error ? <p role="alert">{error}</p> : <p role="status">{t("cli.checkLinks")}</p>}
        <div className="cy-cli-form-actions">
          <button type="button" autoFocus className="cy-btn cy-btn-sm" disabled={busy} onClick={onClose}>
            {t("app.cancel")}
          </button>
          {preview?.busy || error ? (
            <button type="button" className="cy-btn cy-btn-sm" onClick={() => void inspect()}>{t("app.retry")}</button>
          ) : (
            <button type="button" className="cy-btn cy-btn-sm cy-btn-danger" disabled={!preview || busy}
              onClick={() => void remove()}>
              {t(preview?.chats.length ? "cli.removeDetach" : "cli.remove")}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
