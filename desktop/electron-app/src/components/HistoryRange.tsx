import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { desktopBridge } from "../lib/ipc";
import { activeModal } from "../lib/dialogFocus";
import { v1Api } from "../lib/v1Client";
import { blockSpan, messagePoint, pickEndpoint, positionInRange, selectedRange,
  type HistoryChange, type HistorySelection, type HistorySpan } from "../lib/historyRange";
import type { ConversationBlock } from "../lib/format";
import type { CoordinatorMessage, HistoryPreview, HistoryStatus } from "../types/protocol";
import { IconCheck, IconRefresh, IconTrash, IconUndo, IconX } from "./Icons";
import "../styles/history-range.css";

interface RangeOptions {
  chatId: string | null;
  historyRevision: number;
  onChange?: HistoryChange;
  blocked: boolean;
  escapeEnabled: boolean;
  reportError: (message: string) => void;
}

export function useHistoryRange({ chatId, historyRevision, onChange, blocked, escapeEnabled, reportError }: RangeOptions) {
  const { t } = useI18n();
  const [status, setStatus] = useState<HistoryStatus | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [selection, setSelection] = useState<HistorySelection | null>(null);
  const [preview, setPreview] = useState<HistoryPreview | null>(null);
  const [receipt, setNotice] = useState<{ revision: number; action: "deleted" | "restored" } | null>(null);
  const [busy, setBusy] = useState(false);
  const current = useRef(0);
  const mutation = useRef(false);
  const statusRequest = useRef(0);
  const available = !!onChange && !!chatId;
  const active = available && editing === chatId && !blocked;
  const range = selection ? selectedRange(selection) : null;
  const loaded = status?.chat_id === chatId && status.history_revision >= historyRevision ? status : null;
  const undo = loaded?.undo;
  // An earlier SSE render can still have a stale status when the HTTP response
  // arrives. Only a genuinely newer revision should retire the local receipt.
  const notice = receipt && receipt.revision >= historyRevision &&
    (!loaded || receipt.revision >= loaded.history_revision) ? receipt.action : null;
  const cancel = useCallback(() => {
    setEditing(null);
    setPreview(null);
    setSelection(null);
  }, []);

  useLayoutEffect(() => {
    current.current++;
    mutation.current = false;
    cancel();
    setNotice(null);
    setBusy(false);
    setStatus(null);
    return () => {
      current.current++;
      statusRequest.current++;
    };
  }, [chatId, cancel]);

  const reload = useCallback(async () => {
    if (!chatId || !onChange) return;
    const seq = ++statusRequest.current;
    try {
      const result = await v1Api.historyStatus(chatId);
      if (seq !== statusRequest.current || result.chat_id !== chatId || result.history_revision < historyRevision) return;
      setStatus(result);
      // The sidebar can already show this revision while the loaded pages
      // still predate the edit. The cache deduplicates equal revisions.
      if (result.history_revision > 0) onChange(chatId, result.history_revision);
    } catch {
      // Keep reading and submitting possible during a temporary disconnect.
      // An attempted edit will recheck the revision and report any failure.
    }
  }, [chatId, historyRevision, onChange]);

  useEffect(() => {
    if (!available) return;
    void reload();
    const off = desktopBridge.onV1StreamStatus(s => {
      if (s.state === "resync" || s.state === "connected") void reload();
    });
    return () => { statusRequest.current++; off(); };
  }, [available, reload]);

  useEffect(() => {
    if (!mutation.current) cancel();
  }, [historyRevision, blocked, cancel]);

  // A missed event, another window or a stale preview can advance the
  // revision while the request is in flight. Never confirm that selection.
  useEffect(() => {
    if (preview && preview.history_revision < historyRevision) cancel();
  }, [historyRevision, preview, cancel]);

  useEffect(() => {
    if (!active || !escapeEnabled || busy) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (activeModal()) return;
      event.preventDefault();
      if (preview) setPreview(null);
      else cancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, escapeEnabled, preview, busy, cancel]);

  const begin = useCallback((message?: CoordinatorMessage) => {
    if (blocked || !chatId || mutation.current) return;
    const point = message && messagePoint(message);
    setNotice(null);
    setEditing(chatId);
    setSelection(point ? { anchor: { start: point, end: point } } : null);
    setPreview(null);
  }, [blocked, chatId]);

  function pick(span: HistorySpan) {
    if (busy || preview) return;
    setSelection(prev => pickEndpoint(prev, span));
  }

  async function submit(action: "preview" | "delete" | "undo") {
    if (!onChange || !chatId || blocked || mutation.current) return;
    if (action === "undo" ? !undo : (!active || !range)) return;
    const scope = current.current;
    const revision = loaded?.history_revision ?? historyRevision;
    mutation.current = true;
    setBusy(true);
    try {
      if (action === "preview" && range) {
        const view = await v1Api.previewHistoryRange(chatId, range, revision);
        if (scope === current.current && view.preview && view.chat_id === chatId) setPreview(view);
        return;
      }
      const result = action === "undo" && undo
        ? await v1Api.undoHistoryRange(chatId, undo.id, revision)
        : range && preview ? await v1Api.deleteHistoryRange(chatId, range, preview) : null;
      if (!result || result.chat_id !== chatId) return;
      // Even if focus moved to another chat, invalidate the original one's cache.
      onChange(chatId, result.history_revision, result.activity);
      if (scope !== current.current) return;
      statusRequest.current++;
      setStatus(result);
      cancel();
      setNotice({ action: action === "undo" ? "restored" : "deleted", revision: result.history_revision });
    } catch (e) {
      if (scope !== current.current) return;
      const message = e instanceof Error ? e.message : String(e);
      const stale = /history changed|no longer the latest/i.test(message);
      if (stale) cancel();
      reportError(stale ? t("historyRange.changed")
        : /stop or finish/.test(message) ? t("historyRange.busy")
        : /memory consolidation/.test(message) ? t("historyRange.wait")
        : /no messages/.test(message) ? t("historyRange.empty")
        : /unarchive/.test(message) ? t("historyRange.archived") : message);
      void reload();
    } finally {
      if (scope === current.current) {
        mutation.current = false;
        setBusy(false);
      }
    }
  }

  return { available, active, undo, selection, range, busy, preview, notice, blocked,
    begin, pick, cancel, submit, reload,
    dismiss: () => setNotice(null), back: () => setPreview(null),
    all: () => setSelection("all"), reset: () => setSelection(null) };
}

type Control = ReturnType<typeof useHistoryRange>;

export function HistoryBar({ control: c }: { control: Control }) {
  const { t } = useI18n();
  const bar = useRef<HTMLDivElement>(null);
  const review = Boolean(c.preview);
  useEffect(() => {
    if (c.active) bar.current?.focus({ preventScroll: true });
  }, [c.active, review]);
  if (!c.active) {
    if (!c.available || !c.notice) return null;
    return (
      <div className="cy-range-notice" role="status">
        <IconCheck size={15} />
        <span>{c.notice === "deleted" ? t("historyRange.deleted") : t("historyRange.restored")}</span>
        {c.undo && (
          <button type="button" className="cy-range-link" disabled={c.blocked || c.busy}
            onClick={e => { if (e.detail <= 1) void c.submit("undo"); }}>
            <IconUndo size={14} />{c.notice === "deleted" ? t("historyRange.undo") : t("historyRange.undoNext")}
          </button>
        )}
        <button type="button" className="cy-icon-btn" onClick={c.dismiss} aria-label={t("app.close")}>
          <IconX size={14} />
        </button>
      </div>
    );
  }
  const selecting = c.selection;
  return (
    <div className="cy-range-bar" ref={bar} role="group" tabIndex={-1} aria-label={t("historyRange.pick")}>
      <div className="cy-range-copy" aria-live="polite">
        <strong>{c.preview
          ? (selecting === "all" ? t("historyRange.allTitle") + " · " : "")
            + t("historyRange.summary", { messages: c.preview.message_count, tools: c.preview.tool_count })
          : t("historyRange.pick")}</strong>
        <span>{c.busy ? (c.preview ? t("historyRange.saving") : t("historyRange.loading"))
          : c.preview ? t("historyRange.preview")
          : !selecting ? t("historyRange.pickFirst")
          : selecting === "all" ? t("historyRange.allHint")
          : selecting.other ? t("historyRange.both") : t("historyRange.pickLast")}</span>
        {c.preview && c.preview.paired > 0 && (
          <span className="cy-range-paired">{t("historyRange.paired", { count: c.preview.paired })}</span>
        )}
      </div>
      <div className="cy-range-actions">
        {c.preview ? (
          <>
            <button type="button" className="cy-btn cy-btn-ghost" disabled={c.busy} onClick={c.back}>
              {t("historyRange.back")}
            </button>
            {/* A double click on Review must never confirm the next step. */}
            <button type="button" className="cy-btn cy-btn-danger" disabled={c.busy}
              onClick={e => { if (e.detail <= 1) void c.submit("delete"); }}>
              {c.busy ? <IconRefresh size={14} className="cy-spin" /> : <IconTrash size={14} />}
              {t("historyRange.confirm")}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="cy-btn cy-btn-ghost" disabled={c.busy}
              onClick={selecting ? c.reset : c.all}>
              {selecting ? t("historyRange.restart") : t("historyRange.all")}
            </button>
            <button type="button" className="cy-btn cy-btn-ghost" disabled={c.busy} onClick={c.cancel}>
              {t("app.cancel")}
            </button>
            <button type="button" className="cy-btn cy-btn-primary" disabled={c.busy || !selecting}
              onClick={() => void c.submit("preview")}>
              {c.busy ? <IconRefresh size={14} className="cy-spin" /> : null}
              {t("historyRange.review")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// Unselected mode keeps existing message DOM and keyboard interaction intact.
// In selection mode the whole row becomes one accessible endpoint button.
export function RangeRow({ control, block, children }: {
  control: Control;
  block: ConversationBlock;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const span = blockSpan(block);
  if (!span) return <>{children}</>;
  const pos = positionInRange(span, control.range);
  const label = pos === "first" ? t("historyRange.start") : pos === "last"
    ? t("historyRange.end") : pos === "single" ? t("historyRange.only") : null;
  const text = block.kind === "message" ? block.message.text : block.summary || t("historyRange.activity");
  return (
    <div className="cy-range-row" data-range={pos || undefined}>
      <div className="cy-range-content" ref={node => { if (node) node.inert = true; }}>{children}</div>
      <button type="button" className="cy-range-target" aria-pressed={!!pos}
        aria-label={`${label || t("historyRange.select")} · ${text.slice(0, 100)}`}
        disabled={control.busy || !!control.preview}
        onClick={() => control.pick(span)}>
        <span className="cy-range-mark">{pos ? <IconCheck size={13} /> : null}</span>
        {label ? <span className="cy-range-endpoint">{label}</span> : null}
      </button>
    </div>
  );
}
