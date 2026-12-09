import React, { useEffect, useId, useRef, useState } from "react";
import type { SessionSummary } from "../types/protocol";
import { useI18n } from "../i18n";
import { IconAlert, IconEdit, IconX } from "./Icons";

export interface RenameModalProps {
  session: SessionSummary | null;
  saving: boolean;
  error: string;
  onSave: (sessionId: string, title: string) => Promise<void>;
  onClose: () => void;
}

const MAX_TITLE_LENGTH = 120;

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
      if (e.key === "Escape" && !saving) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [session, saving, onClose]);

  if (!session) return null;

  const trimmed = title.trim();
  const canSubmit = trimmed.length > 0 && !saving;

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canSubmit) return;
    await onSave(session.id, trimmed);
  };

  return (
    <div
      className="cy-modal-backdrop"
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
                {t("sidebar.renameTitle")}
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
              {t("sidebar.renameTitle")}
            </label>
            <input
              ref={inputRef}
              id={inputId}
              type="text"
              className="cy-input cy-rename-input"
              value={title}
              maxLength={MAX_TITLE_LENGTH}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("sidebar.renamePlaceholder")}
              disabled={saving}
              autoComplete="off"
              spellCheck={false}
            />
            <div className="cy-rename-counter cy-tabular">
              {title.length} / {MAX_TITLE_LENGTH}
            </div>

            {error && (
              <div className="cy-alert" role="alert">
                <div className="cy-summary-alert-text">
                  <IconAlert size={15} className="cy-summary-alert-icon" />
                  <span>{error}</span>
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
