import { useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { messageDisplayText } from "../lib/format";
import { measureChatTitle } from "../lib/composerDraft";
import { v1Api } from "../lib/v1Client";
import type { V1Chat } from "../types/protocol";
import { IconGitBranch } from "./Icons";

export interface BranchSource {
  id: string;
  seq: number;
  revision: number;
  title: string;
  preview: string;
  sharedFolder: boolean;
}

interface Props {
  source: BranchSource;
  onClose: () => void;
  onCreated: (chat: V1Chat) => void;
}

export function BranchChatDialog({ source, onClose, onCreated }: Props) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const hintId = useId();
  const [name, setName] = useState(() => t("chat.branchTitle", {
    name: Array.from(source.title).slice(0, 52).join(""),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { title, tooLong, invalid } = measureChatTitle(name);
  const valid = Boolean(title) && !tooLong && !invalid && !busy;
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector("input")?.select();
    return () => element.close();
  }, []);

  const create = async () => {
    if (!valid) return;
    setBusy(true);
    setError("");
    try {
      onCreated(await v1Api.branchChat(source.id, source.seq, title, source.revision));
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message.includes("history changed") ? t("chat.branchChanged")
        : message.includes("split a tool exchange") ? t("chat.branchIncomplete")
        : message);
      setBusy(false);
    }
  };

  return (
    <dialog ref={dialog} className="cy-modal cy-branch-chat" aria-labelledby={titleId} aria-describedby={hintId}
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
      onKeyDown={event => event.stopPropagation()}>
      <form className="cy-rename-form" onSubmit={event => { event.preventDefault(); void create(); }}>
        <header className="cy-modal-header">
          <div className="cy-modal-title-group">
            <IconGitBranch size={16} />
            <h2 className="cy-modal-title" id={titleId}>{t("chat.branchFromHere")}</h2>
          </div>
        </header>
        <div className="cy-modal-body">
          <div className="cy-branch-preview" dir="auto">{messageDisplayText(source.preview)}</div>
          <div id={hintId}>
            {t("chat.branchHint")}{source.sharedFolder && <> {t("chat.branchShared")}</>}
          </div>
          <label className="cy-branch-title">{t("chat.branchName")}
            <input type="text" className="cy-input cy-rename-input" value={name}
              required autoComplete="off" disabled={busy} aria-invalid={tooLong || invalid}
              onChange={event => setName(event.target.value)} />
          </label>
          {(tooLong || invalid || error) && (
            <div role="alert">{tooLong ? t("chat.branchLong") : invalid ? t("sidebar.renameInvalid") : error}</div>
          )}
        </div>
        <footer className="cy-modal-footer">
          <button type="button" className="cy-btn" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
          <button type="submit" className="cy-btn cy-btn-primary" disabled={!valid}>
            {busy ? t("app.saving") : t("chat.branchCreate")}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
