import React, { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import type { StatusTone } from "../types/protocol";
import {
  IconAlert,
  IconCheck,
  IconChevronRight,
  IconCopy,
  IconRefresh,
  IconSparkles,
  IconX,
} from "./Icons";

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  label?: string;
  title?: string;
  reloadLabel?: string;
  onReset?: () => void;
  onError?: (error: Error, info: React.ErrorInfo) => void;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string | null;
}

interface ErrorFallbackProps {
  error: Error;
  componentStack: string | null;
  label?: string;
  title?: string;
  reloadLabel?: string;
  onReset: () => void;
}

function formatErrorDetails(
  error: Error,
  componentStack: string | null,
  label?: string
): string {
  const parts: string[] = [];
  if (label) {
    parts.push(`[${label}]`);
  }
  const primary = error.stack?.trim() || `${error.name || "Error"}: ${error.message || ""}`.trim();
  if (primary) {
    parts.push(primary);
  }
  if (componentStack?.trim()) {
    parts.push(componentStack.trim());
  }
  return parts.join("\n\n");
}

function ErrorFallback({
  error,
  componentStack,
  label,
  title,
  reloadLabel,
  onReset,
}: ErrorFallbackProps) {
  const { t } = useI18n();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const summaryMessage = (error.message || error.name || "").trim();
  const detailsText = formatErrorDetails(error, componentStack, label);

  const handleCopy = async () => {
    if (!detailsText) return;
    try {
      await navigator.clipboard?.writeText(detailsText);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  return (
    <div
      role="alert"
      aria-live="assertive"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: "100%",
        height: "100%",
        minHeight: 220,
        padding: 24,
        background: "var(--bg-main)",
        color: "var(--fg-primary)",
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: 480,
          borderRadius: "var(--radius-lg)",
          border: "1px solid var(--border-subtle)",
          background: "var(--bg-elevated)",
          boxShadow: "var(--shadow-md)",
          padding: 20,
          display: "flex",
          flexDirection: "column",
          gap: 14,
          animation: "cy-fade-up var(--dur-base) var(--ease-out-expo)",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
          <div
            style={{
              width: 36,
              height: 36,
              borderRadius: "var(--radius-md)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              background: "var(--tone-error-soft)",
              border: "1px solid rgba(248, 113, 113, 0.28)",
              color: "var(--tone-error)",
            }}
          >
            <IconAlert size={18} />
          </div>
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <h2
                style={{
                  margin: 0,
                  fontFamily: "var(--font-display)",
                  fontSize: 15,
                  fontWeight: 600,
                  letterSpacing: "-0.015em",
                  color: "var(--fg-primary)",
                }}
              >
                {title || t("app.errorTitle")}
              </h2>
              {label ? (
                <span className="cy-pill" data-tone="error">
                  {label}
                </span>
              ) : null}
            </div>
            {summaryMessage ? (
              <p
                style={{
                  margin: 0,
                  fontSize: 12.5,
                  lineHeight: 1.5,
                  color: "var(--fg-secondary)",
                  wordBreak: "break-word",
                }}
              >
                {summaryMessage}
              </p>
            ) : null}
          </div>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="cy-btn cy-btn-primary"
              onClick={onReset}
            >
              <IconRefresh size={14} />
              <span>{reloadLabel || t("app.errorReload")}</span>
            </button>

            {detailsText ? (
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm"
                aria-expanded={detailsOpen}
                aria-controls={detailsId}
                onClick={() => setDetailsOpen((prev) => !prev)}
              >
                <span
                  style={{
                    display: "inline-flex",
                    transform: detailsOpen ? "rotate(90deg)" : "rotate(0deg)",
                    transition: "transform var(--dur-fast) var(--ease-out-expo)",
                  }}
                >
                  <IconChevronRight size={14} />
                </span>
                <span>{detailsOpen ? t("app.collapse") : t("app.expand")}</span>
              </button>
            ) : null}
          </div>

          {detailsText ? (
            <button
              type="button"
              className="cy-btn cy-btn-ghost cy-btn-sm"
              onClick={handleCopy}
              aria-label={copied ? t("app.copied") : t("app.copy")}
              title={copied ? t("app.copied") : t("app.copy")}
            >
              {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
              <span>{copied ? t("app.copied") : t("app.copy")}</span>
            </button>
          ) : null}
        </div>

        {detailsText ? (
          <div
            className="cy-accordion-body"
            data-open={detailsOpen ? "true" : "false"}
          >
            <div className="cy-accordion-inner" id={detailsId}>
              <pre
                className="cy-mono"
                style={{
                  margin: 0,
                  padding: "10px 12px",
                  borderRadius: "var(--radius-sm)",
                  border: "1px solid var(--border-hairline)",
                  background: "var(--bg-code)",
                  color: "var(--fg-secondary)",
                  fontSize: 11.5,
                  lineHeight: 1.5,
                  maxHeight: 210,
                  overflow: "auto",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  userSelect: "text",
                }}
              >
                {detailsText}
              </pre>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      error: null,
      componentStack: null,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.setState({ componentStack: info.componentStack || null });
    console.error("[Subwake ErrorBoundary]", this.props.label || "view", error, info.componentStack);
    this.props.onError?.(error, info);
  }

  private handleReset = (): void => {
    this.setState({ error: null, componentStack: null });
    this.props.onReset?.();
  };

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <ErrorFallback
          error={this.state.error}
          componentStack={this.state.componentStack}
          label={this.props.label}
          title={this.props.title}
          reloadLabel={this.props.reloadLabel}
          onReset={this.handleReset}
        />
      );
    }
    return this.props.children;
  }
}

export type ToastTone = StatusTone | "info";

export type ToastItem = { closing?: boolean } & (
  | {
      id: string;
      text: string;
      message?: string;
      tone?: ToastTone;
      actionLabel?: string;
      onAction?: () => void;
    }
  | {
      id: string;
      message: string;
      text?: string;
      tone?: ToastTone;
      actionLabel?: string;
      onAction?: () => void;
    }
);

export interface ToastStackProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
  className?: string;
}

function normalizeToastTone(tone: ToastTone | undefined): StatusTone {
  if (!tone) return "idle";
  if (tone === "info") return "active";
  return tone;
}

function ToastLeadingIcon({ tone }: { tone: StatusTone }) {
  const badgeBase: React.CSSProperties = {
    width: 22,
    height: 22,
    borderRadius: "var(--radius-pill)",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  };

  switch (tone) {
    case "done":
      return (
        <span style={{ ...badgeBase, background: "var(--tone-done-soft)", color: "var(--tone-done)" }}>
          <IconCheck size={13} strokeWidth={2.2} />
        </span>
      );
    case "error":
      return (
        <span style={{ ...badgeBase, background: "var(--tone-error-soft)", color: "var(--tone-error)" }}>
          <IconAlert size={13} strokeWidth={2} />
        </span>
      );
    case "warn":
      return (
        <span style={{ ...badgeBase, background: "var(--tone-warn-soft)", color: "var(--tone-warn)" }}>
          <IconAlert size={13} strokeWidth={2} />
        </span>
      );
    case "active":
      return (
        <span style={{ ...badgeBase, background: "var(--tone-active-soft)", color: "var(--tone-active)" }}>
          <IconSparkles size={13} strokeWidth={2} />
        </span>
      );
    default:
      return <span className="cy-status-dot" data-tone="idle" />;
  }
}

function toastToneStyle(tone: StatusTone): React.CSSProperties {
  const base: React.CSSProperties = {
    maxWidth: 380,
    backdropFilter: "blur(12px)",
  };
  if (tone === "warn") {
    return {
      ...base,
      borderColor: "rgba(245, 176, 65, 0.36)",
    };
  }
  if (tone === "active") {
    return {
      ...base,
      borderColor: "var(--accent-border)",
    };
  }
  return base;
}

export function ToastStack({ toasts, onDismiss, className }: ToastStackProps) {
  const { t } = useI18n();

  if (!toasts.length) return null;

  return (
    <div
      className={cn("cy-toast-stack", className)}
      role="region"
      aria-live="polite"
      aria-atomic="false"
    >
      {toasts.map((toast) => {
        const tone = normalizeToastTone(toast.tone);
        const content = toast.text ?? toast.message ?? "";

        return (
          <div
            key={toast.id}
            className="cy-toast"
            {...(toast.closing ? { "aria-hidden": true, inert: "" } : {})}
            data-tone={tone}
            role={tone === "error" ? "alert" : "status"}
            style={toastToneStyle(tone)}
          >
            <ToastLeadingIcon tone={tone} />
            <span
              style={{
                flex: 1,
                minWidth: 0,
                lineHeight: 1.42,
                wordBreak: "break-word",
              }}
            >
              {content}
            </span>
            {toast.actionLabel && toast.onAction ? (
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm"
                onClick={toast.onAction}
                style={{ flexShrink: 0, height: 24, padding: "0 8px" }}
              >
                {toast.actionLabel}
              </button>
            ) : null}
            <button
              type="button"
              className="cy-icon-btn"
              onClick={() => onDismiss(toast.id)}
              aria-label={t("app.close")}
              title={t("app.close")}
              style={{ width: 22, height: 22, flexShrink: 0, marginRight: -4 }}
            >
              <IconX size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export default ErrorBoundary;
