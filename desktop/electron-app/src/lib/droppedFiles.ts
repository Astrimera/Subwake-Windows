import { desktopBridge, hasDesktopBridge, makeRequestId } from "./ipc";
import { getComposerDraft } from "./composerDraft";
import type { ComposerAttachment, LocalFileInspectResult } from "../types/protocol";

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_INLINE_IMAGE_THUMB_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_MESSAGE = 12;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_EXT_RE.test(file.name);
}

function readFileAsDataUrl(file: File): Promise<string> {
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
  notice: string;
}

export async function resolveDroppedFiles(
  rawFiles: File[] | FileList
): Promise<DroppedFilesOutcome> {
  const files = Array.from(rawFiles || []);
  if (files.length === 0) {
    return {
      attachments: [],
      insertedPaths: [],
      folderCount: 0,
      oversizedCount: 0,
      skippedCount: 0,
      notice: "",
    };
  }

  const nativePaths = files.map((file) => resolveNativeFilePath(file));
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
      oversizedCount += 1;
      if (nativePath) {
        insertedPaths.push(inspected?.path || nativePath);
      } else {
        skippedCount += 1;
      }
      continue;
    }

    const image = isImageFile(file);
    if (nativePath) {
      let dataUrl: string | undefined;
      if (image && effectiveSize > 0 && effectiveSize <= MAX_INLINE_IMAGE_THUMB_BYTES) {
        try {
          dataUrl = await readFileAsDataUrl(file);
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

    // No native path (e.g. dragged from web/virtual source): read bytes as dataUrl for any file <= 16 MiB
    if (file.size >= 0 && file.size <= MAX_UPLOAD_BYTES) {
      try {
        const dataUrl = await readFileAsDataUrl(file);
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

  const parts: string[] = [];
  if (attachments.length > 0) {
    parts.push(`已添加 ${attachments.length} 个附件`);
  }
  if (folderCount > 0) {
    parts.push(`已填入 ${folderCount} 个文件夹路径`);
  }
  if (oversizedCount > 0) {
    parts.push(`${oversizedCount} 个文件超过 16 MB，已改为填入本地路径`);
  }
  if (skippedCount > 0 && parts.length === 0) {
    parts.push("未能读取拖入的文件");
  }

  return {
    attachments,
    insertedPaths,
    folderCount,
    oversizedCount,
    skippedCount,
    notice: parts.join(" · "),
  };
}

export function applyDroppedFilesToDraft(
  draftKey: string,
  outcome: DroppedFilesOutcome
): { addedCount: number; trimmedCount: number; notice: string } {
  const store = getComposerDraft(draftKey);
  let addedCount = 0;
  let trimmedCount = 0;

  if (outcome.attachments.length > 0) {
    store.setAttachments((prev) => {
      const existingPaths = new Set(
        prev.map((item) => item.path?.toLowerCase()).filter(Boolean)
      );
      const next = [...prev];
      for (const item of outcome.attachments) {
        const key = item.path?.toLowerCase();
        if (key && existingPaths.has(key)) continue;
        if (next.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
          trimmedCount += 1;
          continue;
        }
        if (key) existingPaths.add(key);
        next.push(item);
        addedCount += 1;
      }
      return next;
    });
  }

  if (outcome.insertedPaths.length > 0) {
    const joined = outcome.insertedPaths.join("\n");
    store.setText((prev) => {
      const clean = prev.replace(/\s+$/, "");
      if (!clean) return joined;
      return `${clean}\n${joined}`;
    });
  }

  let notice = outcome.notice;
  if (outcome.attachments.length > 0 && addedCount === 0 && trimmedCount === 0 && outcome.insertedPaths.length === 0) {
    notice = "该附件已在待发送列表中";
  } else if (trimmedCount > 0) {
    notice = `${notice ? `${notice} · ` : ""}单条消息最多 12 个附件，已忽略 ${trimmedCount} 个`;
  }

  return { addedCount, trimmedCount, notice };
}

export function isExternalFileDrag(event: { dataTransfer?: DataTransfer | null }): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes("Files");
}
