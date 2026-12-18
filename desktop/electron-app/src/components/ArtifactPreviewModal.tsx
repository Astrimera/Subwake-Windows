import React, { useCallback, useEffect, useMemo, useState } from "react";
import DOMPurify from "dompurify";
import type { MediaPreview } from "../types/protocol";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import { SaveAttachmentButton } from "./SaveAttachmentButton";
import { basename, cn, formatBytes, isSvgPath } from "../lib/format";
import { highlightCode } from "../lib/highlight";
import {
  IconAlert,
  IconCheck,
  IconCopy,
  IconExternalLink,
  IconFile,
  IconFolderOpen,
  IconImage,
  IconSvgFile,
  IconX,
  IconZoomIn,
  IconZoomOut,
} from "./Icons";

export interface ArtifactPreviewModalProps {
  preview: (MediaPreview & { file_id?: string }) | null;
  onClose: () => void;
}

const HIGHLIGHT_CHAR_LIMIT = 140_000;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown error");
}

function inferCodeLanguage(preview: MediaPreview): string {
  const filename = preview.name || basename(preview.path);
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < filename.length - 1) {
    return filename.slice(dotIndex + 1).toLowerCase();
  }
  const mime = (preview.mime || "").toLowerCase();
  if (mime.includes("json")) return "json";
  if (mime.includes("svg") || mime.includes("xml") || mime.includes("html")) return "xml";
  if (mime.includes("javascript")) return "js";
  if (mime.includes("typescript")) return "ts";
  if (mime.includes("css")) return "css";
  if (mime.includes("python")) return "py";
  if (mime.includes("sql")) return "sql";
  return "";
}

export function ArtifactPreviewModal({
  preview,
  onClose,
}: ArtifactPreviewModalProps) {
  const { t } = useI18n();
  const [actionError, setActionError] = useState("");
  const [busyAction, setBusyAction] = useState<"open" | "reveal" | null>(null);
  const [copied, setCopied] = useState(false);
  const [savedPath, setSavedPath] = useState("");
  const [zoomed, setZoomed] = useState(false);

  // Reset transient state when preview changes
  useEffect(() => {
    setActionError("");
    setBusyAction(null);
    setSavedPath("");
    setCopied(false);
    setZoomed(false);
  }, [preview?.file_id, preview?.path, preview?.name, preview?.image_url]);

  // Escape key closes modal
  useEffect(() => {
    if (!preview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [preview, onClose]);

  const highlightedHtml = useMemo(() => {
    if (!preview || preview.text === undefined || preview.image_url) return null;
    if (preview.text.length > HIGHLIGHT_CHAR_LIMIT) return null;
    const lang = inferCodeLanguage(preview);
    if (!lang) return null;
    const raw = highlightCode(preview.text, lang);
    return DOMPurify.sanitize(raw, {
      ALLOWED_TAGS: ["span"],
      ALLOWED_ATTR: ["class"],
    });
  }, [preview]);

  const handleOpenPath = useCallback(
    async (revealOnly: boolean) => {
      if ((!preview?.file_id && !preview?.path) || busyAction) return;
      setBusyAction(revealOnly ? "reveal" : "open");
      setActionError("");
      try {
        if (preview.file_id) {
          await v1Api.openFile(preview.file_id, revealOnly, preview.workspaceRoot);
        } else if (preview.path) {
          await desktopBridge.openPathSafe(preview.path, revealOnly);
        }
      } catch (err) {
        setActionError(errorMessage(err));
      } finally {
        setBusyAction(null);
      }
    },
    [preview?.file_id, preview?.path, preview?.workspaceRoot, busyAction]
  );

  const handleCopyText = useCallback(async () => {
    if (!preview || preview.text === undefined) return;
    try {
      await navigator.clipboard.writeText(preview.text);
      setCopied(true);
      setActionError("");
    } catch {
      setActionError(t("chat.attachmentCopyFailed"));
    }
  }, [preview, t]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  if (!preview) return null;

  const displayName =
    preview.name || basename(preview.path) || t("artifact.previewTitle");
  const sizeLabel = formatBytes(preview.size);
  const isSvg = isSvgPath(preview.path || preview.name) || preview.mime === "image/svg+xml";

  return (
    <div
      className="cy-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="cy-modal cy-modal-lg cy-artifact-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cy-artifact-modal-title"
      >
        {/* Header */}
        <header className="cy-modal-header">
          <div className="cy-modal-head-brand cy-artifact-head-brand">
            <span className="cy-modal-head-icon">
              {preview.image_url ? (
                <IconImage size={16} />
              ) : isSvg ? (
                <IconSvgFile size={16} />
              ) : (
                <IconFile size={16} />
              )}
            </span>
            <div className="cy-artifact-head-titles">
              <div className="cy-artifact-title-row">
                <h2
                  id="cy-artifact-modal-title"
                  className="cy-modal-title cy-truncate"
                  title={displayName}
                >
                  {displayName}
                </h2>
                {sizeLabel && (
                  <span className="cy-pill cy-tabular">{sizeLabel}</span>
                )}
                {preview.mime && (
                  <span className="cy-pill cy-mono">{preview.mime}</span>
                )}
              </div>
              {preview.path ? (
                <p
                  className="cy-modal-subtitle cy-mono cy-truncate"
                  title={preview.path}
                >
                  {preview.path}
                </p>
              ) : (
                <p className="cy-modal-subtitle">{t("artifact.previewTitle")}</p>
              )}
            </div>
          </div>

          <div className="cy-artifact-head-actions">
            {preview.image_url && (
              <button
                type="button"
                className="cy-icon-btn"
                onClick={() => setZoomed((z) => !z)}
                aria-label={zoomed ? t("svg.zoomOut") : t("svg.zoomIn")}
                title={zoomed ? t("svg.zoomOut") : t("svg.zoomIn")}
              >
                {zoomed ? <IconZoomOut size={15} /> : <IconZoomIn size={15} />}
              </button>
            )}

            {preview.text !== undefined && !preview.image_url && (
              <button
                type="button"
                className="cy-btn cy-btn-ghost cy-btn-sm"
                onClick={() => void handleCopyText()}
              >
                {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                <span>{copied ? t("app.copied") : t("app.copy")}</span>
              </button>
            )}

            <button
              type="button"
              className="cy-icon-btn"
              onClick={onClose}
              aria-label={t("app.close")}
              title={t("app.close")}
            >
              <IconX size={16} />
            </button>
          </div>
        </header>

        {/* Body */}
        <div className="cy-modal-body cy-artifact-body">
          {actionError && (
            <div className="cy-alert" role="alert">
              <span className="cy-alert-inline">
                <IconAlert size={14} />
                <span>{actionError}</span>
              </span>
            </div>
          )}

          {preview.image_url ? (
            <div
              className={cn("cy-artifact-image-stage", zoomed && "is-zoomed")}
            >
              <img
                src={preview.image_url}
                alt={displayName}
                className={cn("cy-artifact-image", zoomed && "is-zoomed")}
                onClick={() => setZoomed((z) => !z)}
              />
            </div>
          ) : preview.text !== undefined ? (
            <div className="cy-artifact-text-panel">
              {preview.truncated && (
                <div className="cy-alert cy-alert-warn" role="status">
                  <span className="cy-alert-inline">
                    <IconAlert size={14} />
                    <span>{t("artifact.truncatedNote")}</span>
                  </span>
                </div>
              )}

              <div className="cy-artifact-code-wrap">
                {highlightedHtml !== null ? (
                  <pre className="cy-artifact-pre">
                    <code
                      className="cy-artifact-code"
                      dangerouslySetInnerHTML={{ __html: highlightedHtml }}
                    />
                  </pre>
                ) : (
                  <pre className="cy-artifact-pre">
                    <code className="cy-artifact-code">{preview.text}</code>
                  </pre>
                )}
              </div>
            </div>
          ) : <p className="cy-modal-subtitle" role="status">{t("chat.attachmentNoPreview")}</p>}
        </div>

        {/* Footer */}
        <footer className="cy-modal-footer cy-artifact-footer">
          <div className="cy-artifact-footer-meta" role="status">
            {savedPath ? (
              <button type="button" className="cy-btn cy-btn-ghost cy-btn-sm cy-artifact-saved-path"
                title={t("artifact.revealInFolder") + " · " + savedPath}
                onClick={() => void desktopBridge.openPathSafe(savedPath, true).catch(err => setActionError(errorMessage(err)))}>
                <IconCheck size={14} /><span className="cy-truncate">{savedPath}</span>
              </button>
            ) : preview.file_id && !(preview.path && preview.workspaceRoot) ? (
              <span>{t("chat.attachmentTemp")}</span>
            ) : preview.path ? <span className="cy-mono cy-truncate" title={preview.path}>{preview.path}</span> : null}
          </div>

          <div className="cy-artifact-footer-actions">
            <SaveAttachmentButton fileId={preview.file_id} name={displayName} variant="preview" disabled={busyAction !== null}
              onError={setActionError} onSaved={path => { setSavedPath(path); setActionError(""); }} />
            {(preview.file_id || preview.path) && (
              <>
                <button
                  type="button"
                  className="cy-btn cy-btn-sm"
                  disabled={busyAction !== null}
                  onClick={() => void handleOpenPath(true)}
                >
                  <IconFolderOpen size={13} />
                  <span>{t("artifact.revealInFolder")}</span>
                </button>
                <button
                  type="button"
                  className="cy-btn cy-btn-primary cy-btn-sm"
                  disabled={busyAction !== null}
                  onClick={() => void handleOpenPath(false)}
                >
                  <IconExternalLink size={13} />
                  <span>{t("artifact.openExternal")}</span>
                </button>
              </>
            )}
            <button
              type="button"
              className="cy-btn cy-btn-ghost cy-btn-sm"
              onClick={onClose}
            >
              {t("app.close")}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
