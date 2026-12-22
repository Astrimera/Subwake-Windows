import React, { useEffect, useId, useRef, useState } from "react";
import type { SessionSummary } from "../types/protocol";
import { measureChatTitle } from "../lib/composerDraft";
import { useSmoothPresence } from "../lib/useRoomDisclosure";
import { useI18n } from "../i18n";
import { IconAlert, IconEdit, IconX } from "./Icons";

export interface RenameModalProps {
  session: SessionSummary | null;
  saving: boolean;
  error: string;
  onSave: (sessionId: string, title: string) => Promise<void>;
  onClose: () => void;
}


export function RenameModal({
  session,
  saving,
  error,
  onSave,
  onClose,
}: RenameModalProps) {
  const { t } = useI18n();
  const titleId = useId();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState("");

  useEffect(() => {
    if (!session) return;
    setTitle(session.title || "");
    const frame = window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [session?.id]);

  useEffect(() => {
    if (!session) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229 && !saving) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [session, saving, onClose]);

  const { shown, closingProps } = useSmoothPresence(session);
  if (!shown) return null;

  const coordinator = shown.chat_kind === "top";
  const { title: trimmed, valid, used, limit, tooLong, invalid } = measureChatTitle(title, coordinator);
  const canSubmit = valid && !saving;
  const warning = invalid ? t("sidebar.renameInvalid")
    : tooLong ? (coordinator ? t("settings.coordinatorNameRequired") : t("sidebar.renameOverLimit", { count: used - limit }))
    : error;
  const label = t(coordinator ? "settings.coordinatorNameLabel" : "sidebar.renameTitle");

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canSubmit || !session) return;
    await onSave(session.id, trimmed);
  };

  return (
    <div
      className="cy-modal-backdrop"
      {...closingProps}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        className="cy-modal cy-rename-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <form onSubmit={handleSubmit} className="cy-rename-form">
          <div className="cy-modal-header">
            <div className="cy-modal-title-group">
              <span className="cy-modal-icon-badge" aria-hidden="true">
                <IconEdit size={15} />
              </span>
              <h2 className="cy-modal-title" id={titleId}>
                {label}
              </h2>
            </div>
            <button
              type="button"
              className="cy-icon-btn"
              onClick={onClose}
              disabled={saving}
              title={t("app.close")}
              aria-label={t("app.close")}
            >
              <IconX size={16} />
            </button>
          </div>

          <div className="cy-modal-body cy-rename-body">
            <label htmlFor={inputId} className="cy-sr-only">
              {label}
            </label>
            <input
              ref={inputRef}
              id={inputId}
              type="text"
              className="cy-input cy-rename-input"
              value={title}
              aria-invalid={tooLong || invalid}
              aria-describedby={`${inputId}-count`}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t(coordinator ? "settings.coordinatorNamePlaceholder" : "sidebar.renamePlaceholder")}
              disabled={saving}
              autoComplete="off"
              spellCheck={false}
            />
            <div id={`${inputId}-count`} className="cy-rename-counter cy-tabular">
              {t(coordinator ? "sidebar.renameNameCount" : "sidebar.renameByteCount", { used, limit })}
            </div>

            {warning && (
              <div className="cy-alert" role="alert">
                <div className="cy-summary-alert-text">
                  <IconAlert size={15} className="cy-summary-alert-icon" />
                  <span>{warning}</span>
                </div>
              </div>
            )}
          </div>

          <div className="cy-modal-footer">
            <button
              type="button"
              className="cy-btn cy-btn-ghost"
              onClick={onClose}
              disabled={saving}
            >
              {t("app.cancel")}
            </button>
            <button
              type="submit"
              className="cy-btn cy-btn-primary"
              disabled={!canSubmit}
            >
              {saving ? t("app.saving") : t("app.save")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
