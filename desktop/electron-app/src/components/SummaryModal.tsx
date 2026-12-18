import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import type { NativeModel, SessionSummary, V1PromptSummaryView } from "../types/protocol";
import { useI18n } from "../i18n";
import { hasDesktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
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
  models?: NativeModel[];
  chatId?: string | null;
  variant?: "modal" | "embedded";
  summaryRefreshNonce?: number;
  requesting: boolean;
  error: string;
  onRetry: (sessionId: string) => void;
  onClose: () => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown error");
}

export function SummaryModal(props: SummaryModalProps) {
  // A refresh may still be in flight when the inspector moves to a different
  // chat. Keep both fetched text and busy state scoped to their chat.
  return <SummaryContent key={props.chatId || props.session?.id || ""} {...props} />;
}

function SummaryContent({
  models,
  session,
  chatId = null,
  variant = "modal",
  summaryRefreshNonce = 0,
  requesting,
  error,
  onRetry,
  onClose,
}: SummaryModalProps) {
  const isEmbedded = variant === "embedded";
  const { t } = useI18n();
  const titleId = useId();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  // Rust v1 prompt summary state
  const [v1View, setV1View] = useState<V1PromptSummaryView | null>(null);
  const [v1Loading, setV1Loading] = useState(false);
  const [v1Refreshing, setV1Refreshing] = useState(false);
  const [v1Error, setV1Error] = useState("");
  const fetchSeqRef = useRef(0);

  const activeChatId = chatId || session?.id || null;
  const isOpen = Boolean(activeChatId);
  const hasV1Bridge =
    hasDesktopBridge() && typeof window.subwake?.v1Request === "function";

  const loadV1Summary = useCallback(
    async (targetId: string, silent = false) => {
      if (!hasV1Bridge) return;
      const reqSeq = ++fetchSeqRef.current;
      if (!silent) setV1Loading(true);
      try {
        const view = await v1Api.getChatSummary(targetId);
        if (reqSeq !== fetchSeqRef.current) return;
        setV1View(view);
        setV1Error("");
      } catch (err) {
        if (reqSeq !== fetchSeqRef.current) return;
        // Preserve fallback to legacy session.prompt_summary if present
        if (!session?.prompt_summary) {
          setV1Error(errorMessage(err));
        }
      } finally {
        if (reqSeq === fetchSeqRef.current) {
          setV1Loading(false);
        }
      }
    },
    [hasV1Bridge, session?.prompt_summary]
  );

  // Reset & fetch when modal opens or chat changes
  useEffect(() => {
    setCopied(false);
    setV1View(null);
    setV1Error("");
    setV1Refreshing(false);
    fetchSeqRef.current += 1;
    if (activeChatId && hasV1Bridge) {
      void loadV1Summary(activeChatId, false);
    }
  }, [activeChatId, hasV1Bridge, loadV1Summary]);

  // Re-fetch automatically when summaryRefreshNonce increments (from summary.updated SSE event)
  useEffect(() => {
    if (!activeChatId || !hasV1Bridge || summaryRefreshNonce <= 0) return;
    void loadV1Summary(activeChatId, true);
  }, [activeChatId, hasV1Bridge, summaryRefreshNonce, loadV1Summary]);

  useEffect(() => {
    if (!isOpen || isEmbedded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, isEmbedded, onClose]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleRefresh = useCallback(async () => {
    if (!activeChatId) return;
    if (!hasV1Bridge) {
      onRetry(activeChatId);
      return;
    }
    setV1Refreshing(true);
    setV1Error("");
    try {
      const view = await v1Api.refreshChatSummary(activeChatId);
      setV1View(view);
    } catch (err) {
      setV1Error(errorMessage(err));
    } finally {
      setV1Refreshing(false);
    }
  }, [activeChatId, hasV1Bridge, onRetry]);

  if (!isOpen || !activeChatId) return null;

  const legacySummary = session?.prompt_summary ?? null;
  const v1Summary = v1View?.summary ?? null;

  const isUpdating =
    v1Loading ||
    v1Refreshing ||
    requesting ||
    (!v1View &&
      (legacySummary?.status === "pending" ||
        legacySummary?.status === "running"));

  const summaryText =
    v1Summary?.text?.trim() || legacySummary?.text?.trim() || "";
  const source = models?.find((model) => model.id === v1Summary?.model_id);
  const summaryModel = source
    ? [source.displayName || source.model, source.auth === "chatgpt" ? t("models.sourceChatgpt") : source.providerName].filter(Boolean).join(" · ")
    : v1Summary?.model_id ? t("v1.summaryRemoved") : legacySummary?.model || "";
  const displayError =
    v1Error ||
    v1Summary?.error ||
    error ||
    (legacySummary?.status === "error"
      ? legacySummary.error || t("status.error")
      : "");

  // Sequence numbers are global cursors. Older servers only expose whether
  // the summary is current, not a per-chat count or percentage.
  const through = v1View?.covered_prompts ?? 0;
  const total = v1View?.total_prompts ?? 0;
  const isPartial = Boolean(v1View?.partial);
  const noPrompts = v1View?.target_seq === 0;
  const progressPct = total > 0 ? Math.min(100, Math.floor(100 * through / total)) : 0;
  const refreshLabel = displayError ? t("app.retry")
    : !summaryText && hasV1Bridge ? t("v1.summaryGenerate")
      : isPartial ? t("v1.summaryContinue") : t("agentsPage.refresh");

  const handleCopy = async () => {
    if (!summaryText) return;
    try {
      await navigator.clipboard.writeText(summaryText);
      setCopyFailed(false);
      setCopied(true);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
  };

  const summaryBody = (
    <>
      {(summaryModel || isUpdating) && (
        <div className="cy-summary-meta-row">
          {summaryModel && (
            <span className="cy-pill cy-summary-model-pill" data-tone="done">
              <IconSparkles size={11} />
              <span title={summaryModel} className="cy-truncate">{t("sidebar.summaryModel", { model: summaryModel })}</span>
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

      {v1View && !noPrompts && (
        <div className="cy-summary-progress-strip">
          <div className="cy-summary-progress-head">
            <span className="cy-summary-progress-label cy-tabular">
              {total > 0
                ? t("v1.summaryCoverage", { through, target: total })
                : t(isPartial ? "v1.summaryProgressPartial" : "v1.summaryProgressCurrent")}
            </span>
            {total > 0 && <span className="cy-summary-progress-pct cy-mono cy-tabular">{progressPct}%</span>}
          </div>
          {total > 0 && (
            <div className="cy-summary-progress-track" aria-hidden="true">
              <div className="cy-summary-progress-fill" data-partial={isPartial} style={{ width: progressPct + "%" }} />
            </div>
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
            onClick={() => void handleRefresh()}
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

      {summaryText && copyFailed && (
        <div className="cy-alert" role="alert">
          <IconAlert size={15} />
          <span>{t("chat.attachmentCopyFailed")}</span>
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
          <p className="cy-summary-empty-text">
            {t(!hasV1Bridge ? "sidebar.summaryEmpty" : noPrompts ? "v1.summaryBefore" : "v1.summaryReady")}
          </p>
        </div>
      )}
    </>
  );

  if (isEmbedded) {
    return (
      <div className="cy-summary-embedded">
        <div className="cy-summary-embedded-actions">
          <button
            type="button"
            className="cy-btn cy-btn-sm"
            disabled={isUpdating || noPrompts}
            onClick={() => void handleRefresh()}
          >
            <IconRefresh size={12.5} className={isUpdating ? "cy-spin" : undefined} />
            <span>{refreshLabel}</span>
          </button>
          {summaryText && (
            <button
              type="button"
              className="cy-btn cy-btn-ghost cy-btn-sm"
              onClick={() => void handleCopy()}
            >
              {copied ? <IconCheck size={12.5} /> : <IconCopy size={12.5} />}
              <span>{copied ? t("app.copied") : t("app.copy")}</span>
            </button>
          )}
        </div>
        <div className="cy-summary-body cy-summary-embedded-body">
          {summaryBody}
        </div>
      </div>
    );
  }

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
                {session?.title || t("chat.defaultTitle")}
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
          {summaryBody}
        </div>

        <div className="cy-modal-footer cy-summary-footer">
          <div className="cy-summary-footer-left">
            {summaryText && (
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm"
                onClick={() => void handleCopy()}
              >
                {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                <span>{copied ? t("app.copied") : t("app.copy")}</span>
              </button>
            )}
          </div>
          <div className="cy-summary-footer-right">
            <button
              type="button"
              className="cy-btn"
              disabled={isUpdating || noPrompts}
              onClick={() => void handleRefresh()}
            >
              <IconRefresh size={13} className={isUpdating ? "cy-spin" : undefined} />
              <span>{refreshLabel}</span>
            </button>
            <button type="button" className="cy-btn cy-btn-primary" onClick={onClose}>
              {t("app.close")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
