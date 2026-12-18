import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { previewDraftAttachment } from "../lib/droppedFiles";
import { cn, formatBytes } from "../lib/format";
import type { ComposerAttachment, MediaPreview } from "../types/protocol";
import { IconFile, IconImage, IconRefresh, IconX } from "./Icons";

interface Props {
  files: ComposerAttachment[];
  disabled: boolean;
  onReplace: (id: string) => void;
  onRemove: (id: string) => void;
  onPreview: (preview: MediaPreview) => void;
  onNotice: (message: string) => void;
}

export function DraftAttachments({ files, disabled, onReplace, onRemove, onPreview, onNotice }: Props) {
  const { t } = useI18n();
  const generation = useRef(0);
  const [loading, setLoading] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const previous = useRef(files);
  useEffect(() => {
    const current = list.current;
    const before = previous.current;
    const index = files.findIndex((file) => !before.some((old) => old.id === file.id));
    if (current && index >= 0) {
      // Scroll only the chip tray, never the chat history or the whole app.
      const target = current.children[files.length > before.length ? files.length - 1 : index];
      if (target instanceof HTMLElement) {
        const rect = target.getBoundingClientRect();
        const bounds = current.getBoundingClientRect();
        if (rect.bottom > bounds.bottom) current.scrollTop += rect.bottom - bounds.bottom + 2;
        else if (rect.top < bounds.top) current.scrollTop += rect.top - bounds.top - 2;
      }
    }
    previous.current = files;
    setLoading("");
    return () => { generation.current++; };
  }, [files]);

  const preview = async (file: ComposerAttachment) => {
    const token = ++generation.current;
    setLoading(file.id);
    try {
      const result = await previewDraftAttachment(file);
      if (generation.current === token) onPreview(result);
    } catch {
      if (generation.current === token) onNotice(t("chat.attachmentPreviewError", { name: file.name }));
    } finally {
      if (generation.current === token) setLoading("");
    }
  };

  const missing = files.filter((file) => !file.path && !file.dataUrl).length;
  return (
    <>
      {missing > 0 || files.length > 3 ? (
        <div className={cn("cy-composer-file-count", missing > 0 && "is-missing")} role="status">
          {missing ? t("chat.attachmentRestoreHint", { count: missing }) : t("chat.attachmentCount", {
            count: files.length, size: formatBytes(files.reduce((sum, file) => sum + (file.size ?? 0), 0)),
          })}
        </div>
      ) : null}
      <div className="cy-composer-chips" ref={list}>
        {files.map((file) => {
          const unavailable = !file.path && !file.dataUrl;
          const replace = t("chat.attachmentReplace", { name: file.name });
          const remove = t("chat.attachmentRemove", { name: file.name });
          const label = unavailable ? replace : t("chat.attachmentPreview", { name: file.name });
          return (
            <div key={file.id} className={cn("cy-composer-chip", unavailable && "is-missing")}>
              <button
                type="button"
                className="cy-composer-chip-view"
                disabled={unavailable && disabled}
                onClick={() => unavailable ? onReplace(file.id) : void preview(file)}
                aria-label={label}
                title={file.path ? label + "\n" + file.path : label}
              >
                {file.kind === "image" && file.dataUrl ? (
                  <img src={file.dataUrl} alt="" className="cy-composer-chip-thumb" />
                ) : (
                  <span className="cy-composer-chip-icon" aria-hidden="true">
                    {file.kind === "image" ? <IconImage size={14} /> : <IconFile size={14} />}
                  </span>
                )}
                <span className="cy-composer-chip-info">
                  <span className="cy-composer-chip-name">{file.name}</span>
                  <span className="cy-composer-chip-size cy-tabular">
                    {unavailable ? t("chat.attachmentReselect") : loading === file.id
                      ? t("chat.attachmentReading") : file.size === 0 ? "0 B" : formatBytes(file.size)}
                  </span>
                </span>
              </button>
              {!unavailable ? (
                <button type="button" className="cy-composer-chip-replace" disabled={disabled}
                  title={replace} aria-label={replace} onClick={() => onReplace(file.id)}>
                  <IconRefresh size={12} />
                </button>
              ) : null}
              <button type="button" className="cy-composer-chip-remove" disabled={disabled}
                title={remove} aria-label={remove} onClick={() => onRemove(file.id)}>
                <IconX size={12} />
              </button>
            </div>
          );
        })}
      </div>
    </>
  );
}
