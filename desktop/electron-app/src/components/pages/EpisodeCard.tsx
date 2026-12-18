import { useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { memoryConflict } from "../../lib/memoryPreferences";
import { workApi, type PersonalEpisode } from "../../lib/responsibilities";
import { IconEdit } from "../Icons";

interface Props {
  copy: Record<"episodeActive" | "episodeResolved" | "episodeMessages" | "episodeDelete" | "episodeReopen" |
    "episodeMarkResolved" | "confirmDeleteEpisode" | "edit" | "save" | "cancel", string>;
  ep: PersonalEpisode;
  revisions: boolean;
  refresh: () => Promise<void>;
  busy: boolean;
  clock: Intl.DateTimeFormat;
  onOpenSource?: (chatId: string, seq: number) => void;
}

type Edit = { at: number; topic: string; summary: string; entities: string };
type Action = "edit" | "delete" | "status";

export function EpisodeCard({ ep, revisions, busy, copy, clock, refresh, onOpenSource }: Props) {
  const { locale } = useI18n();
  const t = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  const [editor, setEditor] = useState<Edit | null>(null);
  const [pendingDelete, setPendingDelete] = useState<number | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const card = useRef<HTMLElement>(null);
  const stale = (editor?.at ?? pendingDelete ?? ep.updated_at) !== ep.updated_at;
  const locked = working || busy;
  const conflict = t("这段记忆已有更新。请核对最新内容再操作。", "This episode changed. Review it before trying again.");
  const sources = revisions ? ep.source_seqs || [] : [];

  function close() {
    const target = editor ? "edit" : "delete";
    setEditor(null);
    setPendingDelete(null);
    setError("");
    requestAnimationFrame(() => card.current?.querySelector<HTMLButtonElement>(`[data-action="${target}"]`)?.focus());
  }

  async function apply(action: Action) {
    if (locked || stale) return;
    setError("");
    setWorking(true);
    try {
      const expected = revisions ? ep.updated_at : undefined;
      if (action === "delete") {
        await workApi.deleteEpisode(ep.id, expected);
      } else if (action === "status") {
        await workApi.updateEpisode(ep.id, { status: ep.status === "active" ? "resolved" : "active" }, expected);
      } else if (editor) {
        const entities = editor.entities.split("\n").map(v => v.trim()).filter(Boolean);
        if (entities.length > 12 || entities.some(value => [...value].length > 80)) {
          setError(t("最多填写 12 个关键词，每个最多 80 字。", "Enter up to 12 keywords with 80 characters each."));
          return;
        }
        await workApi.updateEpisode(ep.id, {
          topic: editor.topic.trim(), summary: editor.summary.trim(), entities,
        }, expected);
        close();
      }
      await refresh();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(memoryConflict(message) ? conflict : message);
      await refresh();
    } finally { setWorking(false); }
  }

  return (
    <article ref={card} className={`cy-work-card is-episode is-${ep.status}`} data-episode-id={ep.id}
      onKeyDown={e => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing && !locked && (editor || pendingDelete != null)) {
          e.preventDefault();
          close();
        }
      }}>
      <header className="cy-work-memory-head">
        <h3 className="cy-episode-topic">{ep.topic}</h3>
        <span className={`cy-work-mini-badge ${ep.status === "active" ? "is-accent" : ""}`}>
          {ep.status === "active" ? copy.episodeActive : copy.episodeResolved}
        </span>
      </header>
      {(stale || error) && <p className="cy-work-error" role="alert">{stale ? conflict : error}</p>}
      {editor ? <form className="cy-episode-editor" onSubmit={e => { e.preventDefault(); void apply("edit"); }}>
        <label className="cy-work-field"><span>{t("主题", "Topic")}</span>
          <input required autoFocus disabled={locked} name="topic" maxLength={120} value={editor.topic}
            onChange={e => setEditor({ ...editor, topic: e.target.value })} />
        </label>
        <label className="cy-work-field"><span>{t("摘要", "Summary")}</span>
          <textarea required disabled={locked} rows={4} name="summary" maxLength={1200} value={editor.summary}
            onChange={e => setEditor({ ...editor, summary: e.target.value })} />
        </label>
        <label className="cy-work-field"><span>{t("关键词，每行一个", "Keywords, one per line")}</span>
          <textarea disabled={locked} name="entities" rows={2} value={editor.entities} onChange={e => setEditor({ ...editor, entities: e.target.value })} />
        </label>
        <div className="cy-work-actions">
          <button type="submit" className="cy-btn cy-btn-primary cy-btn-sm" disabled={locked || stale || !editor.topic.trim() || !editor.summary.trim()}>{copy.save}</button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={locked} onClick={close}>{copy.cancel}</button>
        </div>
      </form> : <>
        {ep.entities.length > 0 && <div className="cy-episode-entities">
          {ep.entities.map(ent => <span key={ent} className="cy-episode-entity">{ent}</span>)}
        </div>}
        <p className="cy-work-result">{ep.summary}</p>
        <p className="cy-work-muted cy-work-memory-meta">
          {ep.manual && <span>{t("手动保存", "Saved manually")}</span>}
          {!sources.length && <span className="cy-mono">{copy.episodeMessages} #{ep.seq_start}..#{ep.seq_end}</span>}
          <span>{clock.format(ep.updated_at)}</span>
        </p>
        {sources.length > 0 && <details className="cy-episode-sources">
          <summary>{t("来源消息", "Source messages")} ({sources.length})</summary>
          <div className="cy-work-actions">{sources.map(seq =>
            <button type="button" key={seq} className="cy-btn cy-btn-sm" disabled={!onOpenSource}
              onClick={() => onOpenSource?.(ep.chat_id, seq)}>#{seq}</button>)}</div>
        </details>}
        {pendingDelete != null ? <div className="cy-memory-confirm">
          <p>{copy.confirmDeleteEpisode}</p>
          <div className="cy-work-actions">
            <button type="button" className="cy-btn cy-btn-sm" autoFocus disabled={locked} onClick={close}>{copy.cancel}</button>
            <button type="button" className="cy-btn cy-btn-sm cy-work-btn-danger" disabled={locked || stale}
              onClick={() => void apply("delete")}>{t("确认删除", "Confirm delete")}</button>
          </div>
        </div> : <div className="cy-work-actions">
          <button type="button" data-action="edit" className="cy-btn cy-btn-sm" disabled={locked}
            onClick={() => { setError(""); setEditor({ at: ep.updated_at, topic: ep.topic, summary: ep.summary, entities: ep.entities.join("\n") }); }}>
            <IconEdit size={12} />{revisions ? t("纠正", "Correct") : copy.edit}
          </button>
          <button type="button" className="cy-btn cy-btn-sm" disabled={locked} onClick={() => void apply("status")}>
            {ep.status === "active" ? copy.episodeMarkResolved : copy.episodeReopen}
          </button>
          <button type="button" data-action="delete" className="cy-btn cy-btn-sm cy-work-btn-danger" disabled={locked}
            onClick={() => { setError(""); setPendingDelete(ep.updated_at); }}>{copy.episodeDelete}</button>
        </div>}
      </>}
    </article>
  );
}
