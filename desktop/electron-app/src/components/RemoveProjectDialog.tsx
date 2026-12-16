import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import type { LocalProject } from "../types/protocol";
import { IconTrash } from "./Icons";

export type ProjectRemovalTarget = Pick<LocalProject, "label" | "cwd"> & { id?: string };

interface Props {
  project: ProjectRemovalTarget;
  onRemove: (project: ProjectRemovalTarget) => Promise<void>;
  onCancel: () => void;
}

export function RemoveProjectDialog({ project, onRemove, onCancel }: Props) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  async function confirmRemoval() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onRemove(project);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message.includes("finish active project work") ? t("sidebar.projectRemoveBusy")
        : message.includes("pause project responsibilities") ? t("sidebar.projectRemoveScheduled")
        : message.includes("project folder changed") ? t("sidebar.projectChanged")
        : message);
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="cy-modal cy-remove-project"
      aria-labelledby="remove-project-title"
      aria-describedby="remove-project-description"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <header className="cy-modal-header">
        <h2 className="cy-modal-title" id="remove-project-title">
          {t("sidebar.projectRemoveTitle", { name: project.label })}
        </h2>
      </header>
      <div className="cy-modal-body" id="remove-project-description">
        <div className="cy-mono">{project.cwd}</div>
        <div>{t("sidebar.projectRemoveDescription")}</div>
        {error && <div role="alert">{error}</div>}
      </div>
      <footer className="cy-modal-footer">
        <button type="button" className="cy-btn" disabled={busy} onClick={onCancel}>
          {t("common.cancel")}
        </button>
        <button type="button" className="cy-btn cy-btn-danger" disabled={busy} onClick={confirmRemoval}>
          <IconTrash size={14} />
          {busy ? t("common.loading") : t("settings.projectsRemove")}
        </button>
      </footer>
    </dialog>
  );
}
