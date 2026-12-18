import React, { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import type { LightboxImage } from "../types/protocol";
import { cn, formatBytes } from "../lib/format";
import { canInlinePreviewFile } from "../lib/chatFiles";
import { apiRequest, desktopBridge } from "../lib/ipc";
import { v1Api } from "../lib/v1Client";
import { SaveAttachmentButton } from "./SaveAttachmentButton";
import type { AttachmentMeta, MediaPreview, SvgDocumentRef } from "../types/protocol";
import {
  IconExternalLink,
  IconEye,
  IconFile,
  IconFolderOpen,
  IconImage,
  IconRefresh,
  IconSvgFile,
  IconZoomIn,
} from "./Icons";

export interface MediaAttachmentsProps {
  sessionId: string;
  messageId: string;
  attachments: AttachmentMeta[];
  workspacePath?: string;
  onPreviewArtifact?: (preview: MediaPreview) => void;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onOpenImageLightbox: (img: LightboxImage) => void;
  onError?: (msg: string) => void;
}

const MAX_PREVIEW_CACHE = 64;
const MAX_CACHED_IMAGE_CHARS = 32 * 1024 * 1024;
const previewCache = new Map<string, MediaPreview>();

function cachePreview(key: string, value: MediaPreview): void {
  if (previewCache.has(key)) {
    previewCache.delete(key);
  }
  if (!value.image_url || value.image_url.length > MAX_CACHED_IMAGE_CHARS) return;
  previewCache.set(key, value);
  let total = 0;
  for (const entry of previewCache.values()) total += entry.image_url?.length ?? 0;
  while (previewCache.size > MAX_PREVIEW_CACHE || total > MAX_CACHED_IMAGE_CHARS) {
    const oldest = previewCache.keys().next().value;
    if (oldest === undefined) break;
    total -= previewCache.get(oldest)?.image_url?.length ?? 0;
    previewCache.delete(oldest);
  }
}

interface LazyImageAttachmentProps {
  sessionId: string;
  messageId: string;
  attachment: AttachmentMeta;
  workspacePath?: string;
  onOpenImageLightbox: (img: LightboxImage) => void;
  onError?: (msg: string) => void;
}

function LazyImageAttachment({
  sessionId,
  messageId,
  attachment,
  workspacePath,
  onOpenImageLightbox,
  onError,
}: LazyImageAttachmentProps) {
  const { t } = useI18n();
  const fileId = attachment.file_id;
  const cacheKey = fileId ? `v1:${fileId}` : `${sessionId}:${messageId}:${attachment.index}`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState<boolean>(() => previewCache.has(cacheKey));
  const [preview, setPreview] = useState<MediaPreview | null>(
    () => previewCache.get(cacheKey) ?? null
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string>("");
  const [retryToken, setRetryToken] = useState<number>(0);
  const [resolvedPath, setResolvedPath] = useState<string>("");
  const [opening, setOpening] = useState<boolean>(false);

  useEffect(() => {
    const cached = previewCache.get(cacheKey);
    if (cached) {
      setPreview(cached);
      setVisible(true);
      setLoading(false);
      setLoadError("");
      setResolvedPath(cached.path || "");
      return;
    }
    setPreview(null);
    setLoadError("");
    setResolvedPath("");
    if (visible) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [cacheKey, visible]);

  useEffect(() => {
    if (!visible || preview) return;
    let cancelled = false;
    const controller = new AbortController();
    setLoading(true);
    setLoadError("");

    const loadPromise: Promise<MediaPreview> = fileId
      ? v1Api.readFileContent(fileId, true).then((res) => ({
          name: res.file?.name || attachment.name,
          path: res.file?.workspace_path || undefined,
          mime: res.file?.media_type || attachment.media_type,
          size: res.file?.bytes ?? attachment.bytes,
          image_url:
            res.dataUrl ||
            (res.base64 && (res.file?.media_type || attachment.media_type)?.startsWith("image/")
              ? `data:${res.file?.media_type || attachment.media_type};base64,${res.base64}`
              : undefined),
        }))
      : apiRequest<MediaPreview>(
          "/api/coordinator/media",
          {
            session_id: sessionId,
            message_id: messageId,
            index: attachment.index,
          },
          { signal: controller.signal }
        );

    void loadPromise
      .then((result) => {
        if (cancelled || controller.signal.aborted) return;
        cachePreview(cacheKey, result);
        setPreview(result);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        const message =
          error instanceof Error ? error.message : String(error || "Failed to load image");
        setLoadError(message);
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    attachment.bytes,
    attachment.index,
    attachment.media_type,
    attachment.name,
    cacheKey,
    fileId,
    messageId,
    preview,
    retryToken,
    sessionId,
    visible,
  ]);

  const displayName = preview?.name || attachment.name;
  const sizeLabel = formatBytes(preview?.size ?? attachment.bytes);
  const effectivePath = preview?.path || resolvedPath || attachment.workspace_path || "";
  const safeImageUrl =
    preview?.image_url &&
    /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon);base64,/i.test(
      preview.image_url
    )
      ? preview.image_url
      : null;

  const handleOpenOriginal = useCallback(async () => {
    if (opening) return;
    setOpening(true);
    try {
      if (fileId) {
        await v1Api.openFile(fileId, false, workspacePath);
      } else if (effectivePath) {
        await desktopBridge.openPathSafe(effectivePath, false);
      } else {
        const res = await apiRequest<MediaPreview>("/api/coordinator/open", {
          session_id: sessionId,
          message_id: messageId,
          index: attachment.index,
        });
        if (res?.path) {
          setResolvedPath(res.path);
          if (!res.opened && !res.ok) {
            await desktopBridge.openPathSafe(res.path, false);
          }
        }
      }
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setOpening(false);
    }
  }, [attachment.index, effectivePath, fileId, messageId, onError, opening, sessionId, workspacePath]);

  const handleReveal = useCallback(async () => {
    if (opening) return;
    setOpening(true);
    try {
      if (fileId) {
        await v1Api.openFile(fileId, true, workspacePath);
      } else if (effectivePath) {
        await desktopBridge.openPathSafe(effectivePath, true);
      } else {
        const res = await apiRequest<MediaPreview>("/api/coordinator/open", {
          session_id: sessionId,
          message_id: messageId,
          index: attachment.index,
          reveal: true,
        });
        if (res?.path) {
          setResolvedPath(res.path);
          if (!res.revealed && !res.ok) {
            await desktopBridge.openPathSafe(res.path, true);
          }
        }
      }
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setOpening(false);
    }
  }, [attachment.index, effectivePath, fileId, messageId, onError, opening, sessionId, workspacePath]);

  const handleRetry = useCallback(() => {
    setPreview(null);
    setLoadError("");
    setRetryToken((n) => n + 1);
  }, []);

  return (
    <div ref={containerRef} className="cy-media-image-card">
      {!preview && !loadError ? (
        <div
          className="cy-media-image-skeleton cy-skeleton"
          role="status"
          aria-label={t("chat.attachmentImageLoading")}
        >
          <IconImage size={18} />
          <span>{t("chat.attachmentImageLoading")}</span>
        </div>
      ) : loadError ? (
        <div className="cy-media-image-fallback">
          <div className="cy-media-image-fallback-main">
            <IconImage size={16} />
            <div className="cy-media-image-fallback-copy">
              <div className="cy-media-filename" title={displayName}>
                {displayName}
              </div>
              <div className="cy-media-subtext">{loadError}</div>
            </div>
          </div>
          <div className="cy-media-fallback-actions">
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => void handleOpenOriginal()}
              disabled={opening}
            >
              <IconExternalLink size={13} />
              <span>{t("chat.attachmentOpenFile")}</span>
            </button>
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={handleRetry}
              disabled={loading}
            >
              <IconRefresh size={13} />
              <span>{t("app.retry")}</span>
            </button>
            <SaveAttachmentButton fileId={fileId} name={displayName} variant="image" disabled={opening} onError={onError} />
            <button
              type="button"
              className="cy-icon-btn"
              onClick={() => void handleReveal()}
              disabled={opening}
              title={t("chat.attachmentRevealFile")}
              aria-label={t("chat.attachmentRevealFile")}
            >
              <IconFolderOpen size={14} />
            </button>
          </div>
        </div>
      ) : safeImageUrl ? (
        <>
          <button
            type="button"
            className="cy-media-image-btn"
            onClick={() =>
              onOpenImageLightbox({
                src: safeImageUrl, fileId,
                name: displayName,
                path: effectivePath || undefined,
              })
            }
            aria-label={t("chat.attachmentImageZoom", { name: displayName })}
            title={t("chat.attachmentImageZoom", { name: displayName })}
          >
            <img
              src={safeImageUrl}
              alt={displayName}
              className="cy-media-image-thumb"
              loading="lazy"
              onError={() => {
                // A successful file read can still contain an undecodable image.
                // Keep the failed preview until Retry so we never auto-reload it.
                if (previewCache.get(cacheKey) === preview) previewCache.delete(cacheKey);
                setLoadError(t("chat.attachmentImageInvalid"));
              }}
            />
            <span className="cy-media-zoom-badge" aria-hidden="true">
              <IconZoomIn size={14} />
            </span>
          </button>
          <div className="cy-media-image-footer">
            <button
              type="button"
              className="cy-media-chip-btn"
              onClick={() => void handleOpenOriginal()}
              disabled={opening}
              title={t("chat.attachmentOpenFile")}
            >
              <IconImage size={13} />
              <span className="cy-media-filename">{displayName}</span>
              {sizeLabel ? <span className="cy-media-size cy-tabular">{sizeLabel}</span> : null}
            </button>
            <SaveAttachmentButton fileId={fileId} name={displayName} variant="image" disabled={opening} onError={onError} />
            {fileId || effectivePath ? (
              <button
                type="button"
                className="cy-icon-btn cy-media-reveal-btn"
                onClick={() => void handleReveal()}
                disabled={opening}
                title={t("chat.attachmentRevealFile")}
                aria-label={t("chat.attachmentRevealFile")}
              >
                <IconFolderOpen size={13} />
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <div className="cy-media-image-fallback">
          <div className="cy-media-image-fallback-main">
            <IconImage size={16} />
            <div className="cy-media-image-fallback-copy">
              <div className="cy-media-filename" title={displayName}>
                {displayName}
              </div>
              <div className="cy-media-subtext">{t("chat.attachmentLargeFallback")}</div>
            </div>
          </div>
          <div className="cy-media-fallback-actions">
            <button
              type="button"
              className="cy-btn cy-btn-sm"
              onClick={() => void handleOpenOriginal()}
              disabled={opening}
            >
              <IconExternalLink size={13} />
              <span>{t("chat.attachmentOpenFile")}</span>
            </button>
            <SaveAttachmentButton fileId={fileId} name={displayName} variant="image" disabled={opening} onError={onError} />
            <button
              type="button"
              className="cy-icon-btn"
              onClick={() => void handleReveal()}
              disabled={opening}
              title={t("chat.attachmentRevealFile")}
              aria-label={t("chat.attachmentRevealFile")}
            >
              <IconFolderOpen size={14} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface FileAttachmentCardProps {
  sessionId: string;
  messageId: string;
  attachment: AttachmentMeta;
  workspacePath?: string;
  onPreviewArtifact?: (preview: MediaPreview) => void;
  onError?: (msg: string) => void;
}

function FileAttachmentCard({
  sessionId,
  messageId,
  attachment,
  workspacePath,
  onPreviewArtifact,
  onError,
}: FileAttachmentCardProps) {
  const { t } = useI18n();
  const [opening, setOpening] = useState(false);
  const ext = attachment.name?.split(".").pop()?.toLowerCase();
  const previewable = Boolean(onPreviewArtifact && attachment.file_id &&
    (attachment.media_type?.startsWith("text/") || canInlinePreviewFile(undefined, ext)
      || (ext && ["lock", "diff", "patch"].includes(ext))));
  const label = previewable ? t("chat.attachmentPreview", { name: attachment.name }) :
    t("chat.attachmentOpenFile") + " " + attachment.name;
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, [attachment.file_id]);

  const handleOpen = useCallback(async () => {
    if (opening) return;
    const token = ++request.current;
    setOpening(true);
    try {
      if (previewable && onPreviewArtifact && attachment.file_id) {
        const result = await v1Api.readFileContent(attachment.file_id, true);
        if (token !== request.current) return;
        const file = result.file;
        onPreviewArtifact({
          file_id: attachment.file_id, name: file.name || attachment.name,
          workspaceRoot: file.chat_id === sessionId ? workspacePath : undefined,
          path: file.workspace_path || undefined, mime: file.media_type, size: file.bytes,
          text: result.text, image_url: result.dataUrl, truncated: result.truncated,
        });
      } else if (attachment.file_id) {
        await v1Api.openFile(attachment.file_id, false, workspacePath);
      } else {
        await apiRequest("/api/coordinator/open", {
          session_id: sessionId,
          message_id: messageId,
          index: attachment.index,
        });
      }
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setOpening(false);
    }
  }, [attachment.file_id, attachment.index, attachment.name, messageId, onError, opening,
    sessionId, workspacePath, previewable, onPreviewArtifact]);

  const handleReveal = useCallback(async () => {
    if (opening) return;
    setOpening(true);
    try {
      if (attachment.file_id) {
        await v1Api.openFile(attachment.file_id, true, workspacePath);
      } else {
        await apiRequest("/api/coordinator/open", {
          session_id: sessionId,
          message_id: messageId,
          index: attachment.index,
          reveal: true,
        });
      }
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setOpening(false);
    }
  }, [attachment.file_id, attachment.index, messageId, onError, opening, sessionId, workspacePath]);

  return (
    <div className={cn("cy-media-file-card", opening && "is-busy")}>
      <button
        type="button"
        className="cy-media-file-main"
        onClick={() => void handleOpen()}
        disabled={opening}
        title={label}
        aria-label={label}
      >
        <span className="cy-media-file-icon" aria-hidden="true">
          <IconFile size={15} />
        </span>
        <span className="cy-media-file-info">
          <span className="cy-media-filename">{attachment.name}</span>
          <span className="cy-media-subtext">{previewable
            ? [t("chat.attachmentPreviewHere"), formatBytes(attachment.bytes)].filter(Boolean).join(" · ")
            : t("chat.attachmentOpenFile")}</span>
        </span>
        {previewable ? <IconEye size={14} className="cy-media-file-arrow" />
          : <IconExternalLink size={13} className="cy-media-file-arrow" />}
      </button>

      <span className="cy-media-file-divider" aria-hidden="true" />
      <SaveAttachmentButton fileId={attachment.file_id} name={attachment.name} variant="file"
        disabled={opening} onError={onError} />

      <button
        type="button"
        className="cy-media-file-reveal"
        onClick={() => void handleReveal()}
        disabled={opening}
        title={t("chat.attachmentRevealFile")}
        aria-label={`${t("chat.attachmentRevealFile")}: ${attachment.name}`}
      >
        <IconFolderOpen size={14} />
      </button>
    </div>
  );
}

interface SvgAttachmentCardProps {
  sessionId: string;
  messageId: string;
  attachment: AttachmentMeta;
  workspacePath?: string;
  onOpenSvg: (doc: SvgDocumentRef) => void;
  onError?: (msg: string) => void;
}

function SvgAttachmentCard({
  sessionId,
  messageId,
  attachment,
  workspacePath,
  onOpenSvg,
  onError,
}: SvgAttachmentCardProps) {
  const { t } = useI18n();
  const [revealing, setRevealing] = useState(false);

  const handleReveal = useCallback(async () => {
    if (revealing) return;
    setRevealing(true);
    try {
      if (attachment.file_id) {
        await v1Api.openFile(attachment.file_id, true, workspacePath);
      } else {
        await apiRequest("/api/coordinator/open", {
          session_id: sessionId,
          message_id: messageId,
          index: attachment.index,
          reveal: true,
        });
      }
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setRevealing(false);
    }
  }, [attachment.file_id, attachment.index, messageId, onError, revealing, sessionId, workspacePath]);

  const handleOpenSvg = useCallback(() => {
    if (attachment.file_id) {
      onOpenSvg({
        file_id: attachment.file_id,
        session_id: sessionId,
        name: attachment.name,
        workspace_path: attachment.workspace_path,
      });
    } else {
      onOpenSvg({
        session_id: sessionId,
        message_id: messageId,
        index: attachment.index,
      });
    }
  }, [attachment, messageId, onOpenSvg, sessionId]);

  return (
    <div className={cn("cy-media-svg-card", revealing && "is-busy")}>
      <button
        type="button"
        className="cy-media-svg-main"
        onClick={handleOpenSvg}
        title={t("chat.attachmentOpenSvg")}
        aria-label={`${t("chat.attachmentOpenSvg")}: ${attachment.name}`}
      >
        <span className="cy-media-svg-icon" aria-hidden="true">
          <IconSvgFile size={16} />
        </span>
        <span className="cy-media-file-info">
          <span className="cy-media-filename">{attachment.name}</span>
          <span className="cy-media-subtext">{t("chat.attachmentOpenSvg")}</span>
        </span>
        <span className="cy-media-svg-badge">SVG</span>
      </button>

      <span className="cy-media-file-divider" aria-hidden="true" />
      <SaveAttachmentButton fileId={attachment.file_id} name={attachment.name} variant="file"
        disabled={revealing} onError={onError} />

      <button
        type="button"
        className="cy-media-file-reveal"
        onClick={() => void handleReveal()}
        disabled={revealing}
        title={t("chat.attachmentRevealFile")}
        aria-label={`${t("chat.attachmentRevealFile")}: ${attachment.name}`}
      >
        <IconFolderOpen size={14} />
      </button>
    </div>
  );
}

export function MediaAttachments({
  sessionId,
  messageId,
  attachments,
  workspacePath,
  onPreviewArtifact,
  onOpenSvg,
  onOpenImageLightbox,
  onError,
}: MediaAttachmentsProps) {
  const { t } = useI18n();
  if (!attachments || attachments.length === 0) {
    return null;
  }

  // During an optimistic send there is no persisted message to query via
  // the legacy media path. Wait for all file IDs before enabling actions.
  const pending = attachments.filter((item) => item.pending_upload);
  if (pending.length) {
    const total = attachments.length;
    return (
      <div className="cy-attachments cy-attachments-pending" role="status">
        <IconRefresh size={13} className="cy-spin" />
        <span>{t("chat.attachmentUploading", { done: total - pending.length, total })}</span>
        <span className="cy-truncate" title={pending[0].name}>{pending[0].name}</span>
      </div>
    );
  }

  const images = attachments.filter((item) => item.kind === "image");
  const others = attachments.filter((item) => item.kind !== "image");

  return (
    <div className="cy-attachments">
      {images.length > 0 ? (
        <div className="cy-attachments-images">
          {images.map((item) => (
            <LazyImageAttachment
              key={item.file_id ? `v1-img-${item.file_id}` : `${messageId}-img-${item.index}`}
              sessionId={sessionId}
              messageId={messageId}
              attachment={item}
              workspacePath={workspacePath}
              onOpenImageLightbox={onOpenImageLightbox}
              onError={onError}
            />
          ))}
        </div>
      ) : null}

      {others.length > 0 ? (
        <div className="cy-attachments-cards">
          {others.map((item) =>
            item.kind === "svg" ? (
              <SvgAttachmentCard
                key={item.file_id ? `v1-svg-${item.file_id}` : `${messageId}-svg-${item.index}`}
                sessionId={sessionId}
                messageId={messageId}
                attachment={item}
                workspacePath={workspacePath}
                onOpenSvg={onOpenSvg}
                onError={onError}
              />
            ) : (
              <FileAttachmentCard
                key={item.file_id ? `v1-file-${item.file_id}` : `${messageId}-file-${item.index}`}
                sessionId={sessionId}
                messageId={messageId}
                attachment={item}
                onPreviewArtifact={onPreviewArtifact}
                workspacePath={workspacePath}
                onError={onError}
              />
            )
          )}
        </div>
      ) : null}
    </div>
  );
}
