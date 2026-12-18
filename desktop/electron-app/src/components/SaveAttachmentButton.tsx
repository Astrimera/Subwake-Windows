import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { IconCheck, IconDownload } from "./Icons";

interface Props {
  fileId?: string;
  name: string;
  variant: "file" | "image" | "preview";
  disabled?: boolean;
  onError?: (message: string) => void;
  onSaved?: (path: string) => void;
}

export function SaveAttachmentButton({ fileId, name, variant, disabled, onError, onSaved }: Props) {
  const { t } = useI18n();
  const button = useRef<HTMLButtonElement>(null);
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const token = useRef(0);

  useEffect(() => {
    setSaved("");
    setError("");
    setBusy(false);
    saving.current = false;
    return () => { token.current++; };
  }, [fileId]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(""), 3000);
    return () => window.clearTimeout(timer);
  }, [saved]);

  useEffect(() => {
    if (!fileId || variant !== "preview") return;
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing ||
          event.key.toLowerCase() !== "s" || !button.current?.getClientRects().length ||
          button.current.closest("[inert],[hidden],[aria-hidden=true]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) button.current?.click();
    };
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [fileId, variant]);

  if (!fileId) return null;
  const report = (message: string) => {
    setError(message);
    onError?.(message);
  };
  const save = async () => {
    if (saving.current || disabled) return;
    const request = ++token.current;
    saving.current = true;
    setBusy(true);
    setSaved("");
    setError("");
    try {
      const result = await desktopBridge.v1SaveFile(fileId);
      if (request !== token.current || result.canceled) return;
      if (result.path) {
        setSaved(result.path);
        onSaved?.(result.path);
      } else {
        report(result.error === "exists" ? t("chat.attachmentSaveExists")
          : result.error === "space" ? t("chat.attachmentSaveSpace")
          : result.error === "denied" ? t("chat.attachmentSaveDenied") : t("chat.attachmentSaveFailed"));
      }
    } catch {
      if (request === token.current) report(t("chat.attachmentSaveFailed"));
    } finally {
      if (request === token.current) {
        saving.current = false;
        setBusy(false);
      }
    }
  };

  const label = saved ? t("chat.attachmentSaved") : busy ? t("chat.attachmentSaving") : t("chat.attachmentSave");
  const hint = error || (saved ? label + " · " + saved : variant === "preview"
    ? t("chat.attachmentSnapshot") + " (Ctrl+S)" : label + " · " + name);
  return (
    <button ref={button} type="button" className={"cy-save-attachment " + (variant === "preview" ? "cy-btn cy-btn-sm"
      : variant === "image" ? "cy-icon-btn" : "cy-media-file-reveal")} disabled={disabled || busy}
      title={hint} aria-label={label + " · " + name} aria-busy={busy}
      aria-keyshortcuts={variant === "preview" ? "Control+s Meta+s" : undefined}
      onClick={() => void save()}>
      {saved ? <IconCheck size={14} /> : <IconDownload size={14} />}
      {variant === "preview" && <span>{label}</span>}
    </button>
  );
}
