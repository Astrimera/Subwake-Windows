import React, { useEffect, useId, useState } from "react";
import type { SessionSummary } from "../types/protocol";
import { useI18n } from "../i18n";
import {
  IconAlert,
  IconCheck,
  IconCopy,
  IconRefresh,
  IconSparkles,
  IconSummary,
  IconX,
} from "./Icons";

export interface SummaryModalProps {
  session: SessionSummary | null;
  requesting: boolean;
  error: string;
  onRetry: (sessionId: string) => void;
  onClose: () => void;
}

export function SummaryModal({
  session,
  requesting,
  error,
  onRetry,
  onClose,
}: SummaryModalProps) {
  const { t } = useI18n();
  const titleId = useId();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [session?.id]);

  useEffect(() => {
    if (!session) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [session, onClose]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!session) return null;

  const summary = session.prompt_summary;
  const isUpdating =
    requesting || summary?.status === "pending" || summary?.status === "running";
  const summaryText = summary?.text?.trim() || "";
  const displayError =
    error || (summary?.status === "error" ? summary.error || t("status.error") : "");

  const handleCopy = async () => {
    if (!summaryText) return;
    try {
      await navigator.clipboard.writeText(summaryText);
      setCopied(true);
    } catch {
      // Clipboard write may be unavailable in restricted contexts
    }
  };

  return (
    <div
      className="cy-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="cy-modal cy-summary-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="cy-modal-header">
          <div className="cy-modal-title-group">
            <span className="cy-modal-icon-badge" aria-hidden="true">
              <IconSummary size={15} />
            </span>
            <div className="cy-modal-title-text">
              <h2 className="cy-modal-title" id={titleId}>
                {t("sidebar.summaryTitle")}
              </h2>
              <p className="cy-modal-subtitle cy-summary-session-name">
                {session.title || t("chat.defaultTitle")}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="cy-icon-btn"
            onClick={onClose}
            title={t("app.close")}
            aria-label={t("app.close")}
          >
            <IconX size={16} />
          </button>
        </div>

        <div className="cy-modal-body cy-summary-body">
          {(summary?.model || isUpdating) && (
            <div className="cy-summary-meta-row">
              {summary?.model && (
                <span className="cy-pill cy-summary-model-pill" data-tone="done">
                  <IconSparkles size={11} />
                  <span>{t("sidebar.summaryModel", { model: summary.model })}</span>
                </span>
              )}
              {isUpdating && (
                <span className="cy-summary-updating-badge" role="status">
                  <span className="cy-waiting-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>{t("sidebar.summaryUpdating")}</span>
                </span>
              )}
            </div>
          )}

          {displayError && !isUpdating && (
            <div className="cy-alert" role="alert">
              <div className="cy-summary-alert-text">
                <IconAlert size={15} className="cy-summary-alert-icon" />
                <span>{displayError}</span>
              </div>
              <button
                type="button"
                className="cy-btn cy-btn-sm cy-btn-danger"
                onClick={() => onRetry(session.id)}
              >
                <IconRefresh size={12} />
                <span>{t("app.retry")}</span>
              </button>
            </div>
          )}

          {isUpdating && !summaryText && (
            <div className="cy-summary-skeleton" aria-hidden="true">
              <div className="cy-skeleton cy-summary-skel-line" style={{ width: "92%" }} />
              <div className="cy-skeleton cy-summary-skel-line" style={{ width: "84%" }} />
              <div className="cy-skeleton cy-summary-skel-line" style={{ width: "68%" }} />
              <div className="cy-skeleton cy-summary-skel-line cy-summary-skel-gap" style={{ width: "88%" }} />
              <div className="cy-skeleton cy-summary-skel-line" style={{ width: "54%" }} />
            </div>
          )}

          {summaryText && (
            <div className="cy-summary-content-card">
              <div className="cy-summary-text">{summaryText}</div>
            </div>
          )}

          {!isUpdating && !summaryText && !displayError && (
            <div className="cy-summary-empty">
              <span className="cy-summary-empty-icon" aria-hidden="true">
                <IconSummary size={20} />
              </span>
              <p className="cy-summary-empty-text">{t("sidebar.summaryEmpty")}</p>
            </div>
          )}
        </div>

        <div className="cy-modal-footer cy-summary-footer">
          <div className="cy-summary-footer-left">
            {summaryText && (
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm"
                onClick={handleCopy}
              >
                {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                <span>{copied ? t("app.copied") : t("app.copy")}</span>
              </button>
            )}
          </div>
          <div className="cy-summary-footer-right">
            {displayError && !isUpdating && (
              <button
                type="button"
                className="cy-btn"
                onClick={() => onRetry(session.id)}
              >
                <IconRefresh size={13} />
                <span>{t("app.retry")}</span>
              </button>
            )}
            <button type="button" className="cy-btn cy-btn-primary" onClick={onClose}>
              {t("app.close")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
