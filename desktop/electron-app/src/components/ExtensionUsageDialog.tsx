import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { catalogSearch } from "../lib/catalogSearch";
import { v1Api, type ExtensionKind, type ExtensionReference } from "../lib/v1Client";
import { IconChevronRight, IconX } from "./Icons";

export type ShowReferences = (kind: ExtensionKind, id: string, name: string) => Promise<boolean>;

interface Usage {
  name: string;
  references: ExtensionReference[];
}

// Query only after a failed removal. An older backend or unrelated failure
// should still show the original error in the calling page.
export function useExtensionReferences() {
  const [usage, setUsage] = useState<Usage | null>(null);
  const showReferences = useCallback<ShowReferences>(async (kind, id, name) => {
    try {
      const { references } = await v1Api.extensionUsage(kind, id);
      if (!references.length) return false;
      setUsage({ name, references });
      return true;
    } catch {
      return false;
    }
  }, []);
  return { usage, showReferences, closeUsage: () => setUsage(null) };
}

export function ExtensionUsageDialog({ usage, onClose, onOpen }: {
  usage: Usage;
  onClose: () => void;
  onOpen: (item: ExtensionReference) => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [query, setQuery] = useState("");
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const matches = catalogSearch(query);
  const types = { chat: t("v1.usedChat"), role: t("v1.usedRole"), plugin: t("v1.usedPlugin") };
  const rows = usage.references.filter((item) => matches(item.name, item.project, types[item.kind]));
  return (
    <dialog
      className="cy-usage-dialog"
      ref={dialog}
      aria-labelledby={title}
      onCancel={onClose}
      onKeyDown={(e) => { if (e.key === "Escape") e.stopPropagation(); }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="cy-usage-content">
        <header className="cy-modal-header">
          <h2 className="cy-modal-title" id={title}>{t("v1.usedTitle", { name: usage.name })}</h2>
          <button type="button" className="cy-icon-btn" aria-label={t("app.close")} onClick={onClose}>
            <IconX size={15} />
          </button>
        </header>
        <p className="cy-card-subtitle">{t("v1.usedHint")}</p>
        {usage.references.length > 5 && (
          <input type="search" className="cy-input" placeholder={t("v1.usedSearch")}
            aria-label={t("v1.usedSearch")} value={query} onChange={(e) => setQuery(e.target.value)} />
        )}
        <div className="cy-usage-list">
          {rows.map((entry) => (
            <button type="button" className="cy-usage-row" key={entry.kind + entry.id}
              onClick={() => { onClose(); onOpen(entry); }}>
              <span className="cy-pill">{types[entry.kind]}</span>
              <span className="cy-truncate" title={entry.name}>
                {entry.project ? entry.project + " / " : ""}{entry.name}
              </span>
              {entry.archived && <span className="cy-pill">{t("v1.usedArchived")}</span>}
              <IconChevronRight size={14} />
            </button>
          ))}
          {!rows.length && <p className="cy-card-subtitle" role="status">{t("v1.usedEmpty")}</p>}
        </div>
      </div>
    </dialog>
  );
}
