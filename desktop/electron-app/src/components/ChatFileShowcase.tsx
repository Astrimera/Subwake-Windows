import type { LightboxImage } from "../types/protocol";
import { copyChatText } from "../lib/copyChatText";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n, type I18nContextValue } from "../i18n";
import { cn, formatBytes } from "../lib/format";
import { desktopBridge, hasDesktopBridge } from "../lib/ipc";
import {
  canInlinePreviewFile,
  extractMentionedLocalPaths,
  fileBadgeLabel,
  fileToneClass,
  inspectResultToPresentedItem,
  normalizePresentedPathKey,
  workspaceRelativeFile,
} from "../lib/chatFiles";
import type {
  ChatFileCategory,
  LocalFileChildInfo,
  LocalFileInspectResult,
  MediaPreview,
  PresentedChatFileItem,
  SvgDocumentRef,
} from "../types/protocol";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconExternalLink,
  IconEye,
  IconFile,
  IconFileCode,
  IconFolder,
  IconFolderOpen,
  IconImage,
  IconRefresh,
  IconSvgFile,
  IconZoomIn,
} from "./Icons";

export interface ChatFileShowcaseProps {
  sessionId?: string;
  items: PresentedChatFileItem[];
  title?: string | null;
  compact?: boolean;
  workspacePath?: string;
  onOpenSvg?: (doc: SvgDocumentRef) => void;
  onOpenImageLightbox: (img: LightboxImage) => void;
  onPreviewArtifact?: (preview: MediaPreview) => void;
  onError?: (msg: string) => void;
}

const MAX_INSPECT_CACHE = 128;
const inspectCache = new Map<string, { info: LocalFileInspectResult; expires: number }>();

function cachedInspection(key: string) {
  const entry = inspectCache.get(key);
  if (!entry || entry.expires <= Date.now()) return undefined;
  return entry.info;
}

function cacheInspectResult(pathKey: string, value: LocalFileInspectResult): void {
  if (inspectCache.has(pathKey)) {
    inspectCache.delete(pathKey);
  }
  const lifetime = value.exists && !value.childrenUnavailable ? 30_000 : 3_000;
  inspectCache.set(pathKey, { info: value, expires: Date.now() + lifetime });
  if (inspectCache.size > MAX_INSPECT_CACHE) {
    const oldest = inspectCache.keys().next().value;
    if (oldest !== undefined) inspectCache.delete(oldest);
  }
}


function renderCategoryIcon(category?: ChatFileCategory, size = 15) {
  switch (category) {
    case "folder":
      return <IconFolder size={size} />;
    case "image":
      return <IconImage size={size} />;
    case "svg":
      return <IconSvgFile size={size} />;
    case "code":
      return <IconFileCode size={size} />;
    default:
      return <IconFile size={size} />;
  }
}

function formatFolderSummary(
  t: I18nContextValue["t"],
  childCount?: number | null,
  dirCount?: number | null,
  fileCount?: number | null
): string {
  if (typeof childCount !== "number") return t("chat.cardFolder");
  if (childCount === 0) return t("chat.cardEmpty");
  const parts = [t("chat.cardItems", { count: childCount })];
  if (dirCount) parts.push(t("chat.cardDirs", { count: dirCount }));
  if (fileCount) parts.push(t("chat.cardFiles", { count: fileCount }));
  return parts.join(" · ");
}

function useCopyBadge(onError?: (message: string) => void) {
  const { t } = useI18n();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const copyPath = useCallback((targetPath: string) => {
    void copyChatText(targetPath).then((ok) => {
      if (!ok) {
        setCopiedKey(null);
        onError?.(t("sidebar.copyPathFailed"));
        return;
      }
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      setCopiedKey(targetPath);
      timerRef.current = window.setTimeout(() => {
        setCopiedKey(null);
        timerRef.current = null;
      }, 1500);
    });
  }, [onError, t]);

  return { copiedKey, copyPath };
}

interface FolderNode {
  path: string;
  name: string;
}

interface FolderCardProps {
  item: PresentedChatFileItem;
  liveInfo?: LocalFileInspectResult;
  defaultExpanded: boolean;
  onOpenFile: (targetPath: string, revealOnly: boolean) => Promise<void>;
  onPreviewFile: (
    targetPath: string,
    name: string,
    category?: ChatFileCategory,
    ext?: string,
    fallbackThumb?: string | null
  ) => Promise<void>;
  onDragFile: (e: React.DragEvent, targetPath: string, isDir: boolean) => void;
  copiedKey: string | null;
  onCopyPath: (path: string) => void;
}

function FolderShowcaseCard({
  item,
  liveInfo,
  defaultExpanded,
  onOpenFile,
  onPreviewFile,
  onDragFile,
  copiedKey,
  onCopyPath,
}: FolderCardProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [stack, setStack] = useState<FolderNode[]>([
    { path: item.path, name: item.label || item.name },
  ]);
  // The parent already inspects the root in a batch. Only explicit folder
  // navigation and refresh should issue more requests.
  const [selection, setSelection] = useState<LocalFileInspectResult | null>(null);
  const [loadingDir, setLoadingDir] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const requestId = useRef(0);
  useEffect(() => () => { requestId.current++; }, []);

  const currentFolder = stack[stack.length - 1];
  const isAtRoot = stack.length === 1;
  const activeDirInfo = selection ?? (isAtRoot ? liveInfo : null);
  const exists = activeDirInfo
    ? activeDirInfo.exists && activeDirInfo.isDir !== false
    : !isAtRoot || item.exists;
  const unreadable = readFailed || Boolean(activeDirInfo?.childrenUnavailable);

  const loadDirectory = useCallback(async (dirPath: string, refresh = false) => {
    const key = normalizePresentedPathKey(dirPath);
    const latest = ++requestId.current;
    setReadFailed(false);
    if (!refresh) setSelection(cachedInspection(key) ?? null);
    if (!hasDesktopBridge()) return;
    setLoadingDir(true);
    try {
      const [info] = await desktopBridge.inspectLocalPaths([dirPath], {
        includeThumbnails: true,
        includeChildren: true,
        maxChildren: 60,
      });
      if (latest !== requestId.current) return;
      if (!info) {
        setReadFailed(true);
        return;
      }
      cacheInspectResult(key, info);
      setSelection(info);
    } catch {
      if (latest === requestId.current) setReadFailed(true);
    } finally {
      if (latest === requestId.current) setLoadingDir(false);
    }
  }, []);

  const handleEnterSubfolder = (path: string, name: string) => {
    setStack(prev => [...prev, { path, name }]);
    void loadDirectory(path);
  };

  const handleJumpBreadcrumb = (index: number) => {
    if (index === stack.length - 1) return;
    setStack(prev => prev.slice(0, index + 1));
    void loadDirectory(stack[index].path);
  };

  const displayChildren: LocalFileChildInfo[] = useMemo(() => {
    if (!exists || unreadable) return [];
    if (activeDirInfo && Array.isArray(activeDirInfo.children)) {
      return activeDirInfo.children;
    }
    if (isAtRoot && Array.isArray(item.children)) {
      return item.children.map((c) => ({
        path: c.path,
        name: c.name,
        isDir: c.is_dir,
        exists: c.exists !== false,
        bytes: c.bytes ?? null,
        ext: c.ext || "",
        category: c.category,
        childCount: c.child_count ?? null,
        thumbnailUrl: null,
      }));
    }
    return [];
  }, [activeDirInfo, exists, isAtRoot, item.children, unreadable]);

  const childCount = isAtRoot
    ? activeDirInfo?.childCount ?? item.child_count
    : activeDirInfo?.childCount ?? displayChildren.length;
  const dirCount = isAtRoot
    ? activeDirInfo?.dirCount ?? item.dir_count
    : activeDirInfo?.dirCount ?? displayChildren.filter((c) => c.isDir).length;
  const fileCount = isAtRoot
    ? activeDirInfo?.fileCount ?? item.file_count
    : activeDirInfo?.fileCount ?? displayChildren.filter((c) => !c.isDir).length;

  const imageChildren = useMemo(
    () => displayChildren.filter((c) => !c.isDir && c.category === "image" && c.thumbnailUrl),
    [displayChildren]
  );
  const nonThumbChildren = useMemo(() => {
    if (imageChildren.length === 0) return displayChildren;
    const shownSet = new Set(imageChildren.map((c) => normalizePresentedPathKey(c.path)));
    return displayChildren.filter((c) => !shownSet.has(normalizePresentedPathKey(c.path)));
  }, [displayChildren, imageChildren]);


  return (
    <div className={cn("cy-cf-folder-card", expanded && "is-expanded", !exists && "is-missing")}>
      <div className="cy-cf-folder-head">
        <button
          type="button"
          className="cy-cf-folder-toggle"
          onClick={() => setExpanded((prev) => !prev)}
          title={expanded ? t("chat.cardCollapse") : t("chat.cardExpand")}
          aria-expanded={expanded}
        >
          <span className="cy-cf-folder-chevron" aria-hidden="true">
            {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          </span>
          <span className="cy-cf-badge-icon is-folder" aria-hidden="true">
            {expanded ? <IconFolderOpen size={16} /> : <IconFolder size={16} />}
          </span>
          <span className="cy-cf-folder-meta">
            <span className="cy-cf-folder-title-row">
              <span className="cy-cf-folder-name" title={item.label || item.name}>
                {item.label || item.name}
              </span>
              <span className="cy-cf-count-pill">
                {unreadable ? t("chat.cardReadFailed") : exists ? formatFolderSummary(t, childCount, dirCount, fileCount) : t("chat.cardNoFolder")}
              </span>
            </span>
            <span className="cy-cf-path-sub" title={currentFolder.path}>
              {item.description ? `${item.description} · ${currentFolder.path}` : currentFolder.path}
            </span>
          </span>
        </button>

        <div className="cy-cf-actions">
          {expanded && hasDesktopBridge() ? (
            <button
              type="button"
              className="cy-cf-act-btn"
              onClick={() => void loadDirectory(currentFolder.path, true)}
              disabled={loadingDir}
              title={t("chat.cardRefreshFolder")}
              aria-label={t("chat.cardRefreshFolder")}
            >
              <IconRefresh size={13} className={loadingDir ? "cy-spin" : undefined} />
            </button>
          ) : null}
          <button
            type="button"
            className="cy-cf-act-btn"
            onClick={() => onCopyPath(currentFolder.path)}
            title={copiedKey === currentFolder.path ? t("chat.cardCopied") : t("chat.cardCopyPath")}
            aria-label={t("chat.cardCopyPath")}
          >
            {copiedKey === currentFolder.path ? (
              <IconCheck size={13} className="cy-cf-copied-icon" />
            ) : (
              <IconCopy size={13} />
            )}
          </button>
          <button
            type="button"
            className="cy-cf-open-pill"
            onClick={() => void onOpenFile(currentFolder.path, false)}
            disabled={!exists}
            title={t("chat.cardOpenFolder")}
          >
            <IconExternalLink size={12} />
            <span>{t("chat.cardOpen")}</span>
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="cy-cf-folder-body">
          {stack.length > 1 ? (
            <nav className="cy-cf-breadcrumbs" aria-label={t("chat.cardBrowse")}>
              {stack.map((node, idx) => {
                const isLast = idx === stack.length - 1;
                return (
                  <React.Fragment key={node.path}>
                    {idx > 0 ? <span className="cy-cf-crumb-sep">/</span> : null}
                    <button
                      type="button"
                      className={cn("cy-cf-crumb-btn", isLast && "is-current")}
                      onClick={() => handleJumpBreadcrumb(idx)}
                      disabled={isLast}
                    >
                      {node.name}
                    </button>
                  </React.Fragment>
                );
              })}
            </nav>
          ) : null}

          {loadingDir && displayChildren.length === 0 ? (
            <div className="cy-cf-folder-empty">{t("chat.cardLoading")}</div>
          ) : displayChildren.length === 0 ? (
            <div className="cy-cf-folder-empty">
              {unreadable ? t("chat.cardReadRetry") : exists ? t("chat.cardEmpty") : t("chat.cardNoFolder")}
            </div>
          ) : (
            <>
              {imageChildren.length > 0 ? (
                <div className="cy-cf-folder-thumbs">
                  {imageChildren.map((img) => (
                    <div
                      key={img.path}
                      className="cy-cf-mini-thumb-card"
                      draggable
                      onDragStart={(e) => onDragFile(e, img.path, false)}
                    >
                      <button
                        type="button"
                        className="cy-cf-mini-thumb-btn"
                        onClick={() =>
                          void onPreviewFile(
                            img.path,
                            img.name,
                            "image",
                            img.ext,
                            img.thumbnailUrl
                          )
                        }
                        title={t("chat.attachmentPreview", { name: img.name })}
                      >
                        <img
                          src={img.thumbnailUrl!}
                          alt={img.name}
                          className="cy-cf-mini-thumb-img"
                          loading="lazy"
                        />
                        <span className="cy-cf-thumb-zoom" aria-hidden="true">
                          <IconZoomIn size={12} />
                        </span>
                      </button>
                      <div className="cy-cf-mini-thumb-foot">
                        <span className="cy-cf-mini-thumb-name" title={img.name}>
                          {img.name}
                        </span>
                        <button
                          type="button"
                          className="cy-cf-mini-act"
                          onClick={() => void onOpenFile(img.path, true)}
                          title={t("chat.cardShowHere")}
                          aria-label={t("chat.cardShowNamed", { name: img.name })}
                        >
                          <IconFolderOpen size={11} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {nonThumbChildren.length > 0 ? (
                <div className="cy-cf-children-list">
                  {nonThumbChildren.map((child) => {
                    const tone = fileToneClass(child.category, child.ext);
                    const badge = fileBadgeLabel(child.ext, child.category);
                    const previewable = !child.isDir && canInlinePreviewFile(child.category, child.ext);
                    const sizeStr = !child.isDir ? formatBytes(child.bytes ?? undefined) : "";
                    return (
                      <div
                        key={child.path}
                        className="cy-cf-child-row"
                        draggable={!child.isDir}
                        onDragStart={(e) => onDragFile(e, child.path, child.isDir)}
                      >
                        <button
                          type="button"
                          className="cy-cf-child-main"
                          onClick={() => {
                            if (child.isDir) {
                              handleEnterSubfolder(child.path, child.name);
                            } else if (previewable) {
                              void onPreviewFile(
                                child.path,
                                child.name,
                                child.category,
                                child.ext,
                                child.thumbnailUrl
                              );
                            } else {
                              void onOpenFile(child.path, false);
                            }
                          }}
                          title={
                            child.isDir
                              ? t("chat.cardOpenNamed", { name: child.name })
                              : previewable
                                ? t("chat.attachmentPreview", { name: child.name })
                                : t("chat.cardOpenNamed", { name: child.name })
                          }
                        >
                          <span className={cn("cy-cf-child-badge", tone)}>
                            {child.isDir ? <IconFolder size={13} /> : badge}
                          </span>
                          <span className="cy-cf-child-name">{child.name}</span>
                          <span className="cy-cf-child-meta cy-tabular">
                            {child.isDir
                              ? typeof child.childCount === "number"
                                ? t("chat.cardItems", { count: child.childCount })
                                : t("chat.cardFolder")
                              : sizeStr}
                          </span>
                          {child.isDir ? (
                            <IconChevronRight size={12} className="cy-cf-child-arrow" />
                          ) : null}
                        </button>
                        <div className="cy-cf-child-actions">
                          {previewable ? (
                            <button
                              type="button"
                              className="cy-cf-act-btn"
                              onClick={() =>
                                void onPreviewFile(
                                  child.path,
                                  child.name,
                                  child.category,
                                  child.ext,
                                  child.thumbnailUrl
                                )
                              }
                              title={t("chat.cardPreview")}
                              aria-label={t("chat.attachmentPreview", { name: child.name })}
                            >
                              <IconEye size={12} />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="cy-cf-act-btn"
                            onClick={() => void onOpenFile(child.path, false)}
                            title={child.isDir ? t("chat.cardOpenFolder") : t("chat.cardOpenFile")}
                            aria-label={t("chat.cardOpenNamed", { name: child.name })}
                          >
                            <IconExternalLink size={12} />
                          </button>
                          {!child.isDir ? (
                            <button
                              type="button"
                              className="cy-cf-act-btn"
                              onClick={() => void onOpenFile(child.path, true)}
                              title={t("chat.cardShowHere")}
                              aria-label={t("chat.cardShowNamed", { name: child.name })}
                            >
                              <IconFolderOpen size={12} />
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {typeof childCount === "number" && childCount > displayChildren.length ? (
                <div className="cy-cf-folder-more">
                  <span>
                    {t("chat.cardShown", { n: displayChildren.length, count: childCount })}
                  </span>
                  <button
                    type="button"
                    className="cy-cf-link-btn"
                    onClick={() => void onOpenFile(currentFolder.path, false)}
                  >
                    {t("chat.cardShowAll")}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

export const ChatFileShowcase = React.memo(function ChatFileShowcase({
  items,
  title,
  compact = false,
  sessionId,
  workspacePath,
  onOpenSvg,
  onOpenImageLightbox,
  onPreviewArtifact,
  onError,
}: ChatFileShowcaseProps) {
  const { t } = useI18n();
  const [liveMap, setLiveMap] = useState<Map<string, LocalFileInspectResult>>(() => {
    const map = new Map<string, LocalFileInspectResult>();
    for (const item of items) {
      const key = normalizePresentedPathKey(item.path);
      const cached = cachedInspection(key);
      if (cached) map.set(key, cached);
    }
    return map;
  });
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const { copiedKey, copyPath } = useCopyBadge(onError);

  // Assistant messages can be recreated on each stream update.
  const pathsSig = JSON.stringify(items.map(item => item.path));

  useEffect(() => {
    if (!hasDesktopBridge()) return;
    const toInspect: string[] = [];
    const nextCached = new Map<string, LocalFileInspectResult>();
    const paths: string[] = JSON.parse(pathsSig);
    const keys = new Set<string>();
    for (const path of paths) {
      const key = normalizePresentedPathKey(path);
      if (keys.has(key)) continue;
      keys.add(key);
      const cached = cachedInspection(key);
      if (cached) nextCached.set(key, cached);
      else toInspect.push(path);
    }
    if (nextCached.size > 0) {
      setLiveMap((prev) => {
        const merged = new Map(prev);
        for (const [k, v] of nextCached) merged.set(k, v);
        return merged;
      });
    }
    if (toInspect.length === 0) return;

    let cancelled = false;
    void desktopBridge
      .inspectLocalPaths(toInspect, {
        includeThumbnails: true,
        includeChildren: true,
        maxChildren: 60,
      })
      .then((results) => {
        if (cancelled) return;
        setLiveMap((prev) => {
          const merged = new Map(prev);
          for (const res of results) {
            const key = normalizePresentedPathKey(res.path);
            cacheInspectResult(key, res);
            merged.set(key, res);
          }
          // Also map original requested paths in case canonical casing differed
          for (let i = 0; i < Math.min(toInspect.length, results.length); i += 1) {
            const reqKey = normalizePresentedPathKey(toInspect[i]);
            cacheInspectResult(reqKey, results[i]);
            merged.set(reqKey, results[i]);
          }
          return merged;
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pathsSig]);

  const handleOpenFile = useCallback(
    async (targetPath: string, revealOnly: boolean) => {
      if (!targetPath || busyPath) return;
      setBusyPath(targetPath);
      try {
        await desktopBridge.openPathSafe(targetPath, revealOnly);
      } catch (err) {
        onError?.(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyPath(null);
      }
    },
    [busyPath, onError]
  );

  const handlePreviewFile = useCallback(
    async (
      targetPath: string,
      name: string,
      category?: ChatFileCategory,
      ext?: string,
      fallbackThumb?: string | null
    ) => {
      if (!targetPath) return;
      if (onOpenSvg && sessionId && /\.svg$/i.test(targetPath)) {
        const path = workspaceRelativeFile(workspacePath, targetPath);
        if (path) {
          onOpenSvg({ session_id: sessionId, path });
          return;
        }
      }
      if (category === "image" && fallbackThumb && !hasDesktopBridge()) {
        onOpenImageLightbox({ src: fallbackThumb, name, path: targetPath });
        return;
      }
      if (!hasDesktopBridge()) {
        void handleOpenFile(targetPath, false);
        return;
      }
      setBusyPath(targetPath);
      try {
        const preview = await desktopBridge.previewLocalFile(targetPath);
        if (preview.image_url) {
          onOpenImageLightbox({
            src: preview.image_url,
            name: preview.name || name,
            path: preview.path || targetPath,
          });
          return;
        }
        if (preview.previewable && preview.text !== undefined) {
          if (onPreviewArtifact) {
            onPreviewArtifact({
              name: preview.name || name,
              path: preview.path || targetPath,
              mime: preview.mime,
              size: preview.size,
              text: preview.text,
              truncated: preview.truncated,
            });
            return;
          }
        }
        // Fallback for non-previewable binary documents (Word/PDF/etc.)
        if (category === "image" && fallbackThumb) {
          onOpenImageLightbox({ src: fallbackThumb, name, path: targetPath });
        } else {
          await desktopBridge.openPathSafe(targetPath, false);
        }
      } catch (err) {
        if (category === "image" && fallbackThumb) {
          onOpenImageLightbox({ src: fallbackThumb, name, path: targetPath });
        } else {
          onError?.(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setBusyPath(null);
      }
    },
    [handleOpenFile, onError, onOpenImageLightbox, onOpenSvg, onPreviewArtifact, sessionId, workspacePath]
  );

  const handleDragFile = useCallback(
    (e: React.DragEvent, targetPath: string, isDir: boolean) => {
      if (isDir || !hasDesktopBridge()) return;
      e.preventDefault();
      desktopBridge.startFileDrag(targetPath);
    },
    []
  );

  if (!items || items.length === 0) return null;

  const folders: Array<{ item: PresentedChatFileItem; live?: LocalFileInspectResult }> = [];
  const images: Array<{ item: PresentedChatFileItem; live?: LocalFileInspectResult }> = [];
  const files: Array<{ item: PresentedChatFileItem; live?: LocalFileInspectResult }> = [];

  for (const item of items) {
    const live = liveMap.get(normalizePresentedPathKey(item.path));
    const isDir = live?.exists ? Boolean(live.isDir) : item.is_dir;
    const category = live?.category || item.category;
    if (isDir) {
      folders.push({ item, live });
    } else if (category === "image" && (live?.exists ?? item.exists)) {
      images.push({ item, live });
    } else {
      files.push({ item, live });
    }
  }

  return (
    <div className={cn("cy-file-showcase", compact && "is-compact")}>
      {title ? (
        <div className="cy-cf-header">
          <span className="cy-cf-header-title">{title}</span>
          <span className="cy-cf-header-count cy-tabular">{t("chat.cardItems", { count: items.length })}</span>
        </div>
      ) : null}

      {images.length > 0 ? (
        <div className={cn("cy-cf-image-grid", images.length === 1 && "is-single")}>
          {images.map(({ item, live }) => {
            const thumb = live?.thumbnailUrl || null;
            const displayName = item.label || live?.name || item.name;
            const sizeLabel = formatBytes((live?.bytes ?? item.bytes) ?? undefined);
            const effectivePath = live?.path || item.path;
            return (
              <div
                key={item.path}
                className={cn("cy-cf-image-card", busyPath === effectivePath && "is-busy")}
                draggable
                onDragStart={(e) => handleDragFile(e, effectivePath, false)}
              >
                {thumb ? (
                  <button
                    type="button"
                    className="cy-cf-image-btn"
                    onClick={() =>
                      void handlePreviewFile(effectivePath, displayName, "image", item.ext, thumb)
                    }
                    title={t("chat.attachmentImageZoom", { name: displayName })}
                  >
                    <img
                      src={thumb}
                      alt={displayName}
                      className="cy-cf-image-thumb"
                      loading="lazy"
                    />
                    <span className="cy-cf-thumb-zoom" aria-hidden="true">
                      <IconZoomIn size={14} />
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="cy-cf-image-placeholder"
                    onClick={() =>
                      void handlePreviewFile(effectivePath, displayName, "image", item.ext, null)
                    }
                  >
                    <IconImage size={20} />
                    <span>{displayName}</span>
                  </button>
                )}
                <div className="cy-cf-image-footer">
                  <button
                    type="button"
                    className="cy-cf-image-meta-btn"
                    onClick={() => void handleOpenFile(effectivePath, false)}
                    title={effectivePath}
                  >
                    <span className="cy-cf-filename">{displayName}</span>
                    {sizeLabel ? <span className="cy-cf-size cy-tabular">{sizeLabel}</span> : null}
                  </button>
                  <div className="cy-cf-actions">
                    <button
                      type="button"
                      className="cy-cf-act-btn"
                      onClick={() => void handleOpenFile(effectivePath, true)}
                      title={t("chat.cardShowHere")}
                      aria-label={t("chat.cardShowNamed", { name: displayName })}
                    >
                      <IconFolderOpen size={13} />
                    </button>
                    <button
                      type="button"
                      className="cy-cf-act-btn"
                      onClick={() => copyPath(effectivePath)}
                      title={copiedKey === effectivePath ? t("chat.cardCopied") : t("chat.cardCopyPath")}
                      aria-label={t("chat.cardCopyPath")}
                    >
                      {copiedKey === effectivePath ? (
                        <IconCheck size={13} className="cy-cf-copied-icon" />
                      ) : (
                        <IconCopy size={13} />
                      )}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {files.length > 0 ? (
        <div className="cy-cf-file-grid">
          {files.map(({ item, live }) => {
            const exists = live ? live.exists : item.exists;
            const effectivePath = live?.path || item.path;
            const displayName = item.label || live?.name || item.name;
            const ext = live?.ext || item.ext || "";
            const category = live?.category || item.category || "file";
            const tone = fileToneClass(category, ext);
            const badge = fileBadgeLabel(ext, category);
            const sizeLabel = formatBytes((live?.bytes ?? item.bytes) ?? undefined);
            const previewable = exists && canInlinePreviewFile(category, ext);
            const subParts: string[] = [];
            if (!exists) {
              subParts.push(t("chat.cardMissing"));
            } else {
              if (badge) subParts.push(badge);
              if (sizeLabel) subParts.push(sizeLabel);
              if (item.description) subParts.push(item.description);
            }
            return (
              <div
                key={item.path}
                className={cn(
                  "cy-cf-file-card",
                  !exists && "is-missing",
                  busyPath === effectivePath && "is-busy"
                )}
                draggable={exists}
                onDragStart={(e) => handleDragFile(e, effectivePath, false)}
                title={effectivePath}
              >
                <button
                  type="button"
                  className="cy-cf-file-main"
                  disabled={!exists}
                  onClick={() => {
                    if (previewable) {
                      void handlePreviewFile(effectivePath, displayName, category, ext, null);
                    } else {
                      void handleOpenFile(effectivePath, false);
                    }
                  }}
                >
                  <span className={cn("cy-cf-badge-icon", tone)} aria-hidden="true">
                    {renderCategoryIcon(category, 15)}
                    <span className="cy-cf-badge-ext">{badge}</span>
                  </span>
                  <span className="cy-cf-file-info">
                    <span className="cy-cf-filename">{displayName}</span>
                    <span className="cy-cf-subtext">{subParts.join(" · ") || effectivePath}</span>
                  </span>
                </button>
                <div className="cy-cf-file-toolbar">
                  {previewable ? (
                    <button
                      type="button"
                      className="cy-cf-act-btn"
                      onClick={() =>
                        void handlePreviewFile(effectivePath, displayName, category, ext, null)
                      }
                      title={t("chat.cardPreview")}
                      aria-label={t("chat.attachmentPreview", { name: displayName })}
                    >
                      <IconEye size={13} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="cy-cf-act-btn"
                    disabled={!exists}
                    onClick={() => void handleOpenFile(effectivePath, false)}
                    title={t("chat.cardOpenFile")}
                    aria-label={t("chat.cardOpenNamed", { name: displayName })}
                  >
                    <IconExternalLink size={13} />
                  </button>
                  <button
                    type="button"
                    className="cy-cf-act-btn"
                    disabled={!exists}
                    onClick={() => void handleOpenFile(effectivePath, true)}
                    title={t("chat.cardShowHere")}
                    aria-label={t("chat.cardShowNamed", { name: displayName })}
                  >
                    <IconFolderOpen size={13} />
                  </button>
                  <button
                    type="button"
                    className="cy-cf-act-btn"
                    onClick={() => copyPath(effectivePath)}
                    title={copiedKey === effectivePath ? t("chat.cardCopied") : t("chat.cardCopyPath")}
                    aria-label={t("chat.cardCopyPath")}
                  >
                    {copiedKey === effectivePath ? (
                      <IconCheck size={13} className="cy-cf-copied-icon" />
                    ) : (
                      <IconCopy size={13} />
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {folders.length > 0 ? (
        <div className="cy-cf-folder-list">
          {folders.map(({ item, live }) => (
            <FolderShowcaseCard
              key={item.path}
              item={item}
              liveInfo={live}
              defaultExpanded={items.length === 1 && folders.length === 1}
              onOpenFile={handleOpenFile}
              onPreviewFile={handlePreviewFile}
              onDragFile={handleDragFile}
              copiedKey={copiedKey}
              onCopyPath={copyPath}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
});

export interface AutoMentionedFilesStripProps {
  sessionId?: string;
  markdownText: string;
  isStreaming?: boolean;
  excludePaths?: ReadonlySet<string>;
  workspacePath?: string;
  onOpenSvg?: (doc: SvgDocumentRef) => void;
  onOpenImageLightbox: (img: LightboxImage) => void;
  onPreviewArtifact?: (preview: MediaPreview) => void;
  onError?: (msg: string) => void;
}

/**
 * Automatically detects verified existing local file/folder paths mentioned in an
 * assistant message (including fenced path blocks, inline code, and plain prose)
 * and renders interactive file/folder cards right inside the bubble.
 */
export const AutoMentionedFilesStrip = React.memo(function AutoMentionedFilesStrip({
  markdownText,
  sessionId,
  isStreaming = false,
  excludePaths,
  workspacePath,
  onOpenSvg,
  onOpenImageLightbox,
  onPreviewArtifact,
  onError,
}: AutoMentionedFilesStripProps) {
  const candidates = useMemo(() => {
    if (isStreaming || !markdownText) return [];
    const extracted = extractMentionedLocalPaths(markdownText, workspacePath);
    if (!excludePaths || excludePaths.size === 0) return extracted;
    return extracted.filter((p) => !excludePaths.has(normalizePresentedPathKey(p)));
  }, [excludePaths, isStreaming, markdownText, workspacePath]);

  const [verifiedItems, setVerifiedItems] = useState<PresentedChatFileItem[]>([]);
  const candidateSig = useMemo(() => candidates.join("|"), [candidates]);

  useEffect(() => {
    if (!hasDesktopBridge() || candidates.length === 0) {
      setVerifiedItems([]);
      return;
    }

    let cancelled = false;
    const missingFromCache: string[] = [];
    const cachedResults = new Map<string, LocalFileInspectResult>();
    for (const p of candidates) {
      const key = normalizePresentedPathKey(p);
      const hit = cachedInspection(key);
      if (hit) {
        cachedResults.set(key, hit);
      } else {
        missingFromCache.push(p);
      }
    }

    const applyList = (lookup: Map<string, LocalFileInspectResult>) => {
      const existing: PresentedChatFileItem[] = [];
      const seenReal = new Set<string>();
      for (const p of candidates) {
        const res = lookup.get(normalizePresentedPathKey(p));
        if (!res || !res.exists) continue;
        const realKey = normalizePresentedPathKey(res.path);
        if (seenReal.has(realKey)) continue;
        seenReal.add(realKey);
        existing.push(inspectResultToPresentedItem(res));
      }
      setVerifiedItems(existing);
    };

    if (missingFromCache.length === 0) {
      applyList(cachedResults);
      return;
    }

    void desktopBridge
      .inspectLocalPaths(missingFromCache, {
        includeThumbnails: true,
        includeChildren: true,
        maxChildren: 60,
      })
      .then((results) => {
        if (cancelled) return;
        const merged = new Map(cachedResults);
        for (let i = 0; i < Math.min(missingFromCache.length, results.length); i += 1) {
          const res = results[i];
          const reqKey = normalizePresentedPathKey(missingFromCache[i]);
          cacheInspectResult(reqKey, res);
          merged.set(reqKey, res);
          if (res.path) {
            const realKey = normalizePresentedPathKey(res.path);
            cacheInspectResult(realKey, res);
            merged.set(realKey, res);
          }
        }
        applyList(merged);
      })
      .catch(() => {
        if (!cancelled) setVerifiedItems([]);
      });

    return () => {
      cancelled = true;
    };
  }, [candidateSig, candidates]);

  if (verifiedItems.length === 0) return null;

  return (
    <ChatFileShowcase
      items={verifiedItems}
      sessionId={sessionId}
      compact
      workspacePath={workspacePath}
      onOpenSvg={onOpenSvg}
      onOpenImageLightbox={onOpenImageLightbox}
      onPreviewArtifact={onPreviewArtifact}
      onError={onError}
    />
  );
});
