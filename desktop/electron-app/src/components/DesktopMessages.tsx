import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { workApi } from "../lib/responsibilities";
import { isHarnessWorker } from "../lib/desktopWorkers";
import type { V1AcpWorker } from "../types/protocol";
import { IconRefresh, IconX } from "./Icons";

type Preview = Awaited<ReturnType<typeof workApi.desktopMessages>>;

export function DesktopMessages({ worker, onClose, command, title, onContinue }: {
  worker: V1AcpWorker; onClose: () => void; command?: string; title?: string; onContinue?: () => Promise<void>;
}) {
  const [opening, setOpening] = useState(false);
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [version, setVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const direct = isHarnessWorker(worker);
  const [older, setOlder] = useState<string>();
  const beforeHeight = useRef<number | null>(null);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  const pinToBottom = useRef(true);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let reading = false;
    const read = async () => {
      window.clearTimeout(timer);
      if (controller.signal.aborted || document.hidden || reading) return;
      reading = true;
      setRefreshing(true);
      let delay = 4500;
      try {
        const result = command
          ? await workApi.desktopHistory(worker.id, command, controller.signal, older)
          : await workApi.desktopMessages(worker.id, controller.signal, older);
        if (controller.signal.aborted) return;
        const node = list.current;
        beforeHeight.current = older && node ? node.scrollHeight - node.scrollTop : null;
        pinToBottom.current = direct || !node || node.scrollHeight - node.clientHeight - node.scrollTop < 36;
        setError("");
        setPreview(prev => older && prev ? {
          ...result, messages: [...result.messages, ...prev.messages],
          next_cursor: result.next_cursor === older ? null : result.next_cursor,
        } : result);
        if (result.busy) delay = 900;
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        reading = false;
        if (!controller.signal.aborted) setRefreshing(false);
        if (!direct && !controller.signal.aborted && !document.hidden) timer = window.setTimeout(read, delay);
      }
    };
    // Native reads may start an App Server or read a long transcript. Do not
    // re-open it on every heartbeat or prepend the same history page twice.
    if (direct && !document.hidden) void read();
    else {
      void read();
      document.addEventListener("visibilitychange", read, { once: direct });
    }
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [worker.id, worker.command, command, version, direct, older]);

  useLayoutEffect(() => {
    if (!preview || !list.current) return;
    if (beforeHeight.current !== null) list.current.scrollTop = list.current.scrollHeight - beforeHeight.current;
    else if (pinToBottom.current) list.current.scrollTop = list.current.scrollHeight;
    beforeHeight.current = null;
  }, [preview]);

  const loading = !preview && !error;
  return createPortal(
    <dialog ref={dialog} className="cy-desktop-messages" aria-labelledby="cy-message-preview-title"
      onCancel={onClose} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cy-modal-header">
        <h3 id="cy-message-preview-title" className="cy-modal-title">{title || worker.name}</h3>
        {onContinue && <button type="button" className="cy-btn cy-btn-sm cy-btn-mint" disabled={!preview || preview.busy || opening}
          onClick={async () => {
            setOpening(true);
            try { await onContinue(); }
            catch (err) { setError(err instanceof Error ? err.message : String(err)); setOpening(false); }
          }}>{t("cli.appResume")}</button>}
        <button type="button" className="cy-btn cy-btn-sm" disabled={loading || refreshing}
          onClick={() => { setOlder(undefined); setVersion(v => v + 1); }}>
          <IconRefresh size={13} className={loading || refreshing ? "cy-spin" : ""} />
          {t("cli.refreshPreview")}
        </button>
        <button type="button" className="cy-btn cy-btn-icon" aria-label={t("cli.close")} onClick={onClose}>
          <IconX size={14} />
        </button>
      </div>
      <div className="cy-desktop-preview-status" role="status">
        <p>{t(command ? "cli.appResumeHelp" : direct ? "cli.directPreview" : "cli.previewHelp")}</p>
        {direct && preview?.next_cursor && <button className="cy-btn cy-btn-sm" type="button" disabled={refreshing}
          onClick={() => { setOlder(preview.next_cursor || undefined); setVersion(v => v + 1); }}>
          {t("cli.directOlder")}
        </button>}
        {loading && <span>{t("app.loading")}</span>}
        {preview?.online === false && <span className="cy-tag" data-tone="warn">{t("cli.peerMissing")}</span>}
        {preview?.busy && <span className="cy-tag" data-tone="mint">{t("cli.peerBusy")}</span>}
        {error && <span className="cy-alert cy-alert-error">{error}</span>}
      </div>
      <div className="cy-desktop-preview-list" ref={list}>
        {preview && !preview.messages.length && <p>{t(direct ? "cli.directNoText" : "cli.noMessages")}</p>}
        {(direct ? preview?.messages : preview?.messages.slice(-12))?.map((message, i) => (
          <article data-role={message.role} key={i}>
            <strong>{message.role === "user" ? t("cli.previewUser") : worker.name}</strong>
            <p>{message.text}</p>
            {message.truncated && <small>{t("cli.directTruncated")}</small>}
          </article>
        ))}
      </div>
    </dialog>,
    document.body
  );
}
