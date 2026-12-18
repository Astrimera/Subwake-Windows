import { desktopBridge, hasDesktopBridge, makeRequestId } from "./ipc";
import { getComposerDraft } from "./composerDraft";
import type { I18nContextValue } from "../i18n";
import type { ComposerAttachment, LocalFileInspectResult, MediaPreview, V1File } from "../types/protocol";

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_INLINE_IMAGE_THUMB_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 12;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_EXT_RE.test(file.name);
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Could not read file data"));
      }
    };
    reader.onerror = () => reject(reader.error || new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function resolveNativeFilePath(file: File): string | undefined {
  // Electron 32+ (including Electron 45) uses webUtils.getPathForFile(file)
  const viaBridge = desktopBridge.getPathForFile(file);
  if (viaBridge && viaBridge.trim()) {
    return viaBridge.trim();
  }
  // Legacy Electron fallback
  const fileWithPath = file as File & { path?: string };
  if (typeof fileWithPath.path === "string" && fileWithPath.path.trim()) {
    return fileWithPath.path.trim();
  }
  return undefined;
}

export interface DroppedFilesOutcome {
  attachments: ComposerAttachment[];
  insertedPaths: string[];
  folderCount: number;
  oversizedCount: number;
  skippedCount: number;
  countLimitSkipped: number;
  sizeLimitSkipped: number;
}

export async function resolveDroppedFiles(
  rawFiles: File[] | FileList,
  fromClipboard = false
): Promise<DroppedFilesOutcome> {
  const files = Array.from(rawFiles || []);
  if (files.length === 0) {
    return {
      attachments: [],
      insertedPaths: [],
      folderCount: 0,
      oversizedCount: 0,
      skippedCount: 0,
      countLimitSkipped: 0,
      sizeLimitSkipped: 0,
    };
  }

  const nativePaths = files.map((file) => fromClipboard ? undefined : resolveNativeFilePath(file));
  const uniquePathsToInspect = Array.from(
    new Set(nativePaths.filter((p): p is string => Boolean(p)))
  );

  const inspectByPath = new Map<string, LocalFileInspectResult>();
  if (hasDesktopBridge() && uniquePathsToInspect.length > 0) {
    try {
      const results = await desktopBridge.inspectLocalPaths(uniquePathsToInspect, {
        includeThumbnails: false,
        includeChildren: false,
      });
      for (let i = 0; i < Math.min(uniquePathsToInspect.length, results.length); i += 1) {
        const res = results[i];
        inspectByPath.set(uniquePathsToInspect[i].toLowerCase(), res);
        if (res.path) {
          inspectByPath.set(res.path.toLowerCase(), res);
        }
      }
    } catch {
      // Fall back to File metadata
    }
  }

  const attachments: ComposerAttachment[] = [];
  const insertedPaths: string[] = [];
  let folderCount = 0;
  let oversizedCount = 0;
  let skippedCount = 0;
  let countLimitSkipped = 0;
  let sizeLimitSkipped = 0;
  let inlineBytes = 0;
  let inlineFiles = 0;
  let thumbnailBytes = 0;

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const nativePath = nativePaths[i];
    const inspected = nativePath ? inspectByPath.get(nativePath.toLowerCase()) : undefined;
    const isDir = Boolean(inspected?.isDir);
    const effectiveSize =
      typeof inspected?.bytes === "number" ? inspected.bytes : file.size;

    if (isDir && nativePath) {
      folderCount += 1;
      insertedPaths.push(inspected?.path || nativePath);
      continue;
    }

    if (effectiveSize > MAX_UPLOAD_BYTES) {
      if (nativePath) {
        oversizedCount += 1;
        insertedPaths.push(inspected?.path || nativePath);
      } else {
        sizeLimitSkipped += 1;
      }
      continue;
    }

    const image = isImageFile(file);
    if (nativePath) {
      let dataUrl: string | undefined;
      if (image && effectiveSize > 0 && effectiveSize <= MAX_INLINE_IMAGE_THUMB_BYTES &&
          attachments.length < MAX_ATTACHMENTS_PER_MESSAGE && thumbnailBytes + effectiveSize <= MAX_UPLOAD_BYTES) {
        try {
          dataUrl = await readFileAsDataUrl(file);
          thumbnailBytes += effectiveSize;
        } catch {
          dataUrl = undefined;
        }
      }
      attachments.push({
        id: makeRequestId(),
        path: inspected?.path || nativePath,
        name: inspected?.name || file.name || nativePath,
        size: effectiveSize,
        kind: image ? "image" : "file",
        dataUrl,
      });
      continue;
    }

    // Bound clipboard/virtual reads before expanding to base64. Draft limits are checked again on insert.
    if (inlineFiles >= MAX_ATTACHMENTS_PER_MESSAGE) {
      countLimitSkipped += 1;
      continue;
    }
    if (inlineBytes + file.size > MAX_UPLOAD_BYTES) {
      sizeLimitSkipped += 1;
      continue;
    }
    if (file.size >= 0 && file.size <= MAX_UPLOAD_BYTES) {
      try {
        const dataUrl = await readFileAsDataUrl(file);
        inlineBytes += file.size;
        inlineFiles += 1;
        attachments.push({
          id: makeRequestId(),
          name: file.name || (image ? "image.png" : "attachment"),
          size: file.size,
          kind: image ? "image" : "file",
          dataUrl,
        });
        continue;
      } catch {
        skippedCount += 1;
        continue;
      }
    }

    skippedCount += 1;
  }

  return { attachments, insertedPaths, folderCount, oversizedCount, skippedCount, countLimitSkipped, sizeLimitSkipped };
}

export function applyDroppedFilesToDraft(
  draftKey: string,
  outcome: Pick<DroppedFilesOutcome, "attachments"> & Partial<DroppedFilesOutcome>,
  t: I18nContextValue["t"],
  announceAdded = true,
  replaceId?: string
) {
  const store = getComposerDraft(draftKey);
  let addedCount = 0;
  let trimmedCount = outcome.countLimitSkipped ?? 0;
  let tooLarge = outcome.sizeLimitSkipped ?? 0;
  let duplicate = false;
  let restored = 0;
  if (store.snapshot().sending) return { addedCount, trimmedCount, notice: t("chat.sending") };
  if (outcome.attachments.length > 0) {
    store.setAttachments((prev) => {
      const existingPaths = new Set(
        prev.map((item) => item.path?.toLowerCase()).filter(Boolean)
      );
      const next = [...prev];
      let total = prev.reduce((sum, item) => sum + (item.size ?? 0), 0);
      for (const item of outcome.attachments) {
        // Pasted bytes deliberately stay out of localStorage. A repeat paste
        // can fill a matching placeholder, never overwrite a usable file.
        const slot = replaceId
          ? next.findIndex((entry) => entry.id === replaceId)
          : next.findIndex((entry) => !entry.path && !entry.dataUrl &&
              entry.kind === item.kind && entry.name === item.name && entry.size === item.size);
        if (replaceId && slot < 0) break;
        const prior = slot < 0 ? undefined : next[slot];
        const key = item.path?.toLowerCase();
        if (key && existingPaths.has(key) && prior?.path?.toLowerCase() !== key) {
          duplicate = true;
          continue;
        }
        if (!prior && next.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
          trimmedCount += 1;
          continue;
        }
        const newTotal = total - (prior?.size ?? 0) + (item.size ?? 0);
        if (newTotal > MAX_UPLOAD_BYTES) {
          tooLarge += 1;
          continue;
        }
        if (prior?.path) existingPaths.delete(prior.path.toLowerCase());
        if (key) existingPaths.add(key);
        if (prior) {
          next[slot] = item;
          restored += 1;
        } else {
          next.push(item);
        }
        total = newTotal;
        addedCount += 1;
        if (replaceId) break;
      }
      return addedCount ? next : prev;
    });
  }

  if (outcome.insertedPaths?.length) {
    const joined = outcome.insertedPaths.join("\n");
    store.setText((prev) => {
      const clean = prev.replace(/\s+$/, "");
      if (!clean) return joined;
      return `${clean}\n${joined}`;
    });
  }

  const parts: string[] = [];
  if (restored) parts.push(t("chat.attachmentsReplaced", { count: restored }));
  if (addedCount > restored && announceAdded) parts.push(t("chat.attachmentsAdded", { count: addedCount - restored }));
  if (outcome.folderCount) parts.push(t("chat.foldersInserted", { count: outcome.folderCount }));
  if (outcome.oversizedCount) parts.push(t("chat.filePathsInserted", { count: outcome.oversizedCount }));
  if (trimmedCount) parts.push(t("chat.attachmentLimit"));
  if (tooLarge) parts.push(t("chat.attachmentSizeSkipped", { count: tooLarge }));
  if (duplicate) parts.push(t("chat.duplicateAttachment"));
  if (outcome.skippedCount) parts.push(t("chat.attachmentReadError"));
  return { addedCount, trimmedCount, notice: parts.join(" · ") };
}

export function attachDroppedFiles(
  draftKey: string, files: File[], t: I18nContextValue["t"], paste = false
) {
  return getComposerDraft(draftKey).readAttachments(async () => {
    const outcome = await resolveDroppedFiles(files, paste);
    return applyDroppedFilesToDraft(draftKey, outcome, t, !paste);
  });
}

export async function previewDraftAttachment(file: ComposerAttachment): Promise<MediaPreview> {
  // A selected file may have changed since its thumbnail was generated.
  if (file.path) return desktopBridge.previewLocalFile(file.path);
  const { name, size, dataUrl } = file;
  const mime = dataUrl?.match(/^data:([^;,]+)/i)?.[1];
  if (file.kind === "image" && dataUrl?.startsWith("data:image/")) {
    return { name, size, mime, image_url: dataUrl };
  }
  if (dataUrl && (mime?.startsWith("text/") || /\.(txt|md|json|csv|xml|toml|log|ya?ml)$/i.test(name))) {
    const offset = dataUrl.indexOf(",") + 1;
    if (offset > 0 && dataUrl.slice(0, offset).endsWith(";base64,")) {
      // Bound the text preview even for a large pasted virtual file.
      const end = offset + 128 * 1024;
      const bytes = Uint8Array.from(atob(dataUrl.slice(offset, end)), (ch) => ch.charCodeAt(0));
      const truncated = end < dataUrl.length;
      return { name, size, mime, truncated, text: new TextDecoder().decode(bytes, { stream: truncated }) };
    }
  }
  return { name, size, mime };
}

// Files on disk can change after selection, e.g. when a draft is restored.
// Use the actual size of completed uploads and recheck all other paths before creating a chat.
export async function checkAttachmentsBeforeSend(
  attachments: ComposerAttachment[],
  uploads: ReadonlyMap<string, V1File> | undefined,
  t: I18nContextValue["t"]
) {
  if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new Error(t("chat.attachmentLimit"));
  const paths = attachments.flatMap((item) => item.path && !uploads?.has(item.id) ? [item.path] : []);
  const inspect = paths.length > 0 && hasDesktopBridge();
  const files = inspect
    ? await desktopBridge.inspectLocalPaths(paths, { includeChildren: false, includeThumbnails: false })
    : [];
  let total = 0;
  let index = 0;
  for (const item of attachments) {
    const uploaded = uploads?.get(item.id);
    if (uploaded) {
      total += uploaded.bytes;
    } else if (item.path && inspect) {
      const file = files[index++];
      if (!file?.exists || file.isDir || file.bytes == null) {
        throw new Error(t("chat.attachmentMissing", { name: item.name }));
      }
      total += file.bytes;
    } else if (item.dataUrl || item.path) {
      total += item.size ?? 0;
    } else {
      throw new Error(t("chat.attachmentMissing", { name: item.name }));
    }
    if (total > MAX_UPLOAD_BYTES) throw new Error(t("chat.attachmentTotalLimit"));
  }
}

export function isExternalFileDrag(event: { dataTransfer?: DataTransfer | null }): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes("Files");
}
