import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useI18n } from "../../i18n";
import { makeRequestId } from "../../lib/ipc";
import { workApi, type MemoryDraft, type MemoryKind, type WorkMemory, type ResponsibilityView } from "../../lib/responsibilities";
import {
  memoryChanged, memoryConflict, memoryDateTime, memoryDraft, memoryExpired, visibleMemory, type MemoryFilter,
} from "../../lib/memoryPreferences";
import type { V1Chat, V1Project } from "../../types/protocol";
import { CustomSelect } from "../CustomSelect";
import { IconEdit, IconPlus, IconSearch } from "../Icons";
import "../../styles/memory-library.css";

type Labels = Record<MemoryKind | "coreMemoriesTitle" | "source" | "manualSource" | "expires" | "expired" |
  "allProjects" | "thisChat" | "memoryType" | "memoryText" | "sourceConversation" | "noSourceConversation" |
  "addMemory" | "save" | "saved" | "cancel" | "edit" | "removeMemory" | "project", string>;

interface Props {
  copy: Labels;
  editor: MemoryEditor | null;
  setEditor: Dispatch<SetStateAction<MemoryEditor | null>>;
  setSaving: (saving: boolean) => void;
  memories: WorkMemory[];
  revisions: boolean;
  busy: boolean;
  refresh: () => Promise<void>;
  projects: V1Project[];
  chats: V1Chat[];
  items: ResponsibilityView[];
  memoryChat?: Pick<V1Chat, "id" | "project_id">;
  onOpenChat: (id: string) => void;
  onOpenSource?: (chatId: string, seq: number) => void;
}

export type MemoryEditor = { base?: WorkMemory; key: string; draft: MemoryDraft; conflicted?: boolean };

export function MemoryLibrary({
  copy, memories, revisions, busy, refresh, editor, setEditor, setSaving, projects, chats, items, memoryChat, onOpenChat, onOpenSource,
}: Props) {
  const { locale } = useI18n();
  const t = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<MemoryFilter>("all");
  const [forget, setForget] = useState<WorkMemory | null>(null);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [now, setNow] = useState(Date.now);
  const form = useRef<HTMLFormElement>(null);
  const library = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const lock = busy;
  const latest = editor?.base && memories.find(m => m.id === editor.base!.id);
  const stale = editor?.base && (editor.conflicted || memoryChanged(editor.base, latest, revisions));
  const draft = editor?.draft;
  const scopeName = t("适用范围", "Applies to");
  const clock = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const authority = {
    manual: t("手动保存", "Saved manually"), direct: t("明确要求", "Your request"),
    agent: t("助手记录", "Recorded by agent"), dream: t("自动提炼", "Consolidated"),
    legacy: t("历史记录", "Earlier record"),
  };
  const labels = {
    all: t("全部", "All"), active: t("有效", "Current"), expired: copy.expired,
  };
  const staleMessage = t("这条记忆已更新。请核对最新版本再操作。", "This memory has changed. Check the latest version first.");

  // An open panel can cross an expiry time without receiving an event.
  useEffect(() => {
    const next = memories.reduce((time, m) => m.expires_at != null && m.expires_at > now
      ? Math.min(time, m.expires_at) : time, Infinity);
    const sync = () => setNow(Date.now());
    const timer = Number.isFinite(next) ? window.setTimeout(sync, Math.min(2_000_000_000, Math.max(1, next - Date.now()))) : undefined;
    window.addEventListener("focus", sync);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", sync); };
  }, [memories, now]);

  useEffect(() => {
    form.current?.scrollIntoView({ block: "nearest" });
    form.current?.querySelector("textarea")?.focus({ preventScroll: true });
  }, [editor?.key]);

  function scope(memory: WorkMemory) {
    if (memory.responsibility_id) {
      const item = items.find(row => row.id === memory.responsibility_id);
      return t("事项", "Responsibility") + " · " + (item?.plan.title || t("未加载", "Unavailable"));
    }
    if (memory.scope_chat_id) {
      const chat = chats.find(row => row.id === memory.scope_chat_id);
      return t("对话", "Chat") + " · " + (chat?.title || (memoryChat?.id === memory.scope_chat_id ? copy.thisChat : t("未加载", "Unavailable")));
    }
    if (memory.project_id) {
      return copy.project + " · " + (projects.find(p => p.id === memory.project_id)?.title || t("未加载", "Unavailable"));
    }
    return copy.allProjects;
  }

  function start(base?: WorkMemory) {
    setError("");
    setFeedback("");
    setForget(null);
    const initial: MemoryDraft = base || {
      kind: "preference", text: "", source: copy.manualSource, expires_at: null,
      project_id: memoryChat?.project_id || null, responsibility_id: null,
      source_chat_id: memoryChat?.id || null, source_run_id: null,
      scope_chat_id: memoryChat?.project_id ? null : memoryChat?.id || null,
    };
    setEditor({ base, key: makeRequestId(), draft: memoryDraft(initial, revisions) });
  }

  function dismiss() {
    const id = editor?.base?.id || forget?.id;
    const selector = id ? `[data-memory-id="${CSS.escape(id)}"] [data-action="${forget ? "forget" : "edit"}"]`
      : '[data-action="add"]';
    setError("");
    setEditor(null);
    setForget(null);
    requestAnimationFrame(() => (library.current?.querySelector<HTMLButtonElement>(selector)
      || search.current || library.current?.querySelector<HTMLButtonElement>('[data-action="add"]'))?.focus());
  }

  function patch(changes: Partial<MemoryDraft>) {
    setError("");
    setEditor(old => old && { ...old, draft: { ...old.draft, ...changes } });
  }

  async function submit(action: "save" | "forget") {
    if (lock) return;
    const base = action === "forget" ? forget : editor?.base;
    if (action === "forget" ? !base : !editor || stale) return;
    if (base && memoryChanged(base, memories.find(m => m.id === base.id), revisions)) return;
    setFeedback("");
    setError("");
    setSaving(true);
    try {
      const revision = revisions ? base?.revision : undefined;
      if (action === "forget" && base) {
        await workApi.forget(base.id, revision);
        setFeedback(t("已忘记这条记忆，对话原文已保留。", "Memory forgotten. The original conversation remains."));
      } else if (editor) {
        const input = memoryDraft(editor.draft, revisions);
        if (revisions && base?.kind === "preference" && input.kind !== "preference") input.agent_key = null;
        if (input.expires_at != null && (!Number.isFinite(input.expires_at) || input.expires_at <= Date.now())) {
          setError(t("请设置未来的到期时间，或清空时间以长期保留。", "Choose a future expiry or clear it to keep this memory."));
          return;
        }
        if (base) await workApi.editMemory(base.id, input, revision);
        else await workApi.remember(editor.key, input);
        setFeedback(copy.saved);
        if (!base) { setQuery(""); setFilter("all"); }
      }
      await refresh();
      dismiss();
    } catch (failure) {
      const message = (failure instanceof Error ? failure.message : String(failure))
        .replace(/^Error invoking remote method '[^']+': Error: /, "");
      const conflict = memoryConflict(message);
      if (conflict === "key") {
        setError(t("这个范围内已有同名偏好。请修改原记录或更换偏好键。", "That key is in use here. Edit the existing preference or choose another key."));
      } else if (conflict === "revision" && base) {
        if (action === "save") setEditor(old => old && { ...old, conflicted: true });
        else { setForget(null); setError(staleMessage); }
        await refresh();
      } else setError(message);
    } finally { setSaving(false); }
  }

  const rows = memories.filter(memory => visibleMemory(memory, filter, query, scope(memory), now));
  const searchLabel = t("搜索内容、来源或范围", "Search text, source or scope");
  const editLabel = revisions ? t("纠正", "Correct") : copy.edit;
  const scopeChat = draft?.scope_chat_id || memoryChat?.id || editor?.base?.scope_chat_id;
  const scopeChatTitle = chats.find(c => c.id === scopeChat)?.title;
  const keyLabel = t("偏好键（可选）", "Preference key (optional)");

  return (
    <section className="cy-memory-library" ref={library} aria-label={copy.coreMemoriesTitle}>
      <header className="cy-memory-heading">
        <h2>{copy.coreMemoriesTitle} <span>{rows.length}</span></h2>
        {!editor && <button className="cy-btn cy-btn-primary cy-btn-sm" type="button" disabled={lock}
          data-action="add" onClick={() => start()}><IconPlus size={14} />{copy.addMemory}</button>}
      </header>
      {editor && draft && <form className="cy-work-editor" ref={form}
        onSubmit={e => { e.preventDefault(); void submit("save"); }}
        onKeyDown={e => { if (!lock && e.key === "Escape" && !e.nativeEvent.isComposing && !e.defaultPrevented) dismiss(); }}>
        <h2>{editor.base ? t("修改记忆", "Edit memory") : copy.addMemory}</h2>
        <label className="cy-work-field"><span>{copy.memoryType}</span>
          <CustomSelect value={draft.kind} disabled={lock || Boolean(draft.responsibility_id)} ariaLabel={copy.memoryType}
            options={(["preference", "decision", "procedure", ...(draft.responsibility_id ? ["adjustment"] : [])] as MemoryKind[])
              .map(kind => ({ value: kind, label: copy[kind] }))}
            onChange={kind => patch({ kind: kind as MemoryKind })} />
        </label>
        <label className="cy-work-field"><span>{scopeName}</span>
          <CustomSelect ariaLabel={scopeName} value={draft.responsibility_id ? "@work" : draft.scope_chat_id ? "@chat" : draft.project_id || ""}
            disabled={lock || Boolean(draft.responsibility_id)}
            options={[
              ...(draft.responsibility_id && editor.base ? [{ value: "@work", label: scope(editor.base) }] : []),
              ...(!memoryChat || (editor.base && !editor.base.project_id && !editor.base.scope_chat_id)
                ? [{ value: "", label: copy.allProjects }] : []),
              ...(scopeChat ? [{ value: "@chat", label: scopeChatTitle ? t("对话", "Chat") + " · " + scopeChatTitle : copy.thisChat }] : []),
              ...projects.filter(p => !memoryChat || p.id === memoryChat.project_id).map(p => ({ value: p.id, label: copy.project + " · " + p.title })),
            ]}
            onChange={value => patch({
              project_id: value === "@chat" ? memoryChat?.project_id || editor.base?.project_id || null : value || null,
              scope_chat_id: value === "@chat" ? scopeChat || null : null, source_chat_id: null, source_run_id: null,
            })} />
        </label>
        <label className="cy-work-field is-wide"><span>{copy.memoryText}</span>
          <textarea required rows={3} maxLength={440} value={draft.text} disabled={lock} onChange={e => patch({ text: e.target.value })} />
        </label>
        <label className="cy-work-field"><span>{copy.source}</span>
          <input required maxLength={85} value={draft.source} disabled={lock} onChange={e => patch({ source: e.target.value })} />
        </label>
        <label className="cy-work-field"><span>{copy.sourceConversation}</span>
          <CustomSelect value={draft.source_chat_id || ""} ariaLabel={copy.sourceConversation} disabled={lock || Boolean(draft.responsibility_id)}
            options={[
              { value: "", label: copy.noSourceConversation },
              ...(draft.source_chat_id && !chats.some(c => c.id === draft.source_chat_id)
                ? [{ value: draft.source_chat_id, label: copy.sourceConversation }] : []),
              ...chats.filter(c => !draft.project_id || c.kind === "top" || c.project_id === draft.project_id)
                .map(c => ({ value: c.id, label: c.title })),
            ]}
            onChange={value => patch({ source_chat_id: value || null, source_run_id: null })} />
        </label>
        {revisions && draft.kind === "preference" && <label className="cy-work-field"><span>{keyLabel}</span>
          <input name="agent_key" maxLength={100} pattern="[a-z0-9\-]+" title={t("仅限小写英文字母、数字和短横线", "Use lowercase letters, digits and hyphens")}
            placeholder={t("如 language、reply-style", "e.g. language, reply-style")} value={draft.agent_key || ""} disabled={lock}
            onChange={e => patch({ agent_key: e.target.value })} />
        </label>}
        <label className="cy-work-field"><span>{copy.expires} · {t("留空长期保留", "Leave blank to keep")}</span>
          <input type="datetime-local" value={memoryDateTime(draft.expires_at)} disabled={lock}
            onChange={e => patch({ expires_at: e.target.value ? new Date(e.target.value).getTime() : null })} />
        </label>
        {revisions && <p className="cy-work-muted is-wide">{t("手动保存的内容优先于自动提炼。", "Manual edits take priority over automatic summaries.")}</p>}
        {stale && <div className="cy-memory-conflict is-wide" role="alert">
          <p>{latest ? staleMessage : t("这条记忆已移除，当前修改无法保存。", "This memory was removed. Your changes cannot be saved.")}</p>
          {latest && <>
            <p>{scope(latest)} · {latest.text}</p>
            <button type="button" className="cy-btn cy-btn-sm" disabled={lock}
              onClick={() => start(latest)}>{t("载入最新版本", "Load latest version")}</button>
          </>}
        </div>}
        {error && <p className="cy-work-error is-wide" role="alert">{error}</p>}
        <div className="cy-work-actions is-wide">
          <button type="submit" className="cy-btn cy-btn-primary" disabled={lock || stale || !draft.text.trim() || !draft.source.trim()}>{copy.save}</button>
          <button type="button" className="cy-btn" disabled={lock} onClick={dismiss}>{copy.cancel}</button>
        </div>
      </form>}
      {!editor && <>
        {feedback && <p className="cy-work-feedback" role="status">{feedback}</p>}
        {error && <p className="cy-work-error" role="alert">{error}</p>}
        {memories.length > 0 && <div className="cy-memory-toolbar">
          <label className="cy-memory-search">
            <IconSearch size={16} />
            <input ref={search} type="search" aria-label={searchLabel} placeholder={searchLabel} value={query} disabled={lock}
              onChange={e => { setForget(null); setQuery(e.target.value); }} />
          </label>
          <div className="cy-memory-filters" role="group" aria-label={t("有效期", "Validity")}>
            {(["all", "active", "expired"] as const).map(key =>
              <button type="button" key={key} aria-pressed={filter === key} disabled={lock}
                onClick={() => { setForget(null); setFilter(key); }}>{labels[key]}</button>)}
          </div>
        </div>}
        <div className="cy-work-memory-list">
          {rows.length === 0 && <p className="cy-work-empty">
            {memories.length ? t("没有匹配的记忆。", "No matching memories.") : t("可以在这里添加长期偏好、决策和流程。", "Add preferences, decisions and workflows here.")}
          </p>}
          {rows.map(memory => {
            const expired = memoryExpired(memory, now);
            const confirming = memory.id === forget?.id;
            const update = confirming && memoryChanged(forget, memory, revisions);
            const sourceSeq = memory.source_message_seq;
            const sourceChat = memory.source_chat_id;
            const authorityName = revisions && memory.authority && authority[memory.authority];
            const scopeLabel = scope(memory);
            return <article key={memory.id} className="cy-work-card is-memory" data-memory-id={memory.id} data-expired={expired}>
              <header className="cy-work-memory-head">
                <h3 className="cy-work-memory-kind" data-kind={memory.kind}>{copy[memory.kind]}</h3>
                <span className="cy-memory-scope" title={scopeLabel}>{scopeLabel}</span>
              </header>
              <p className="cy-work-result">{memory.text}</p>
              <div className="cy-work-muted cy-work-memory-meta">
                {authorityName && <span>{authorityName}</span>}
                {revisions && memory.revision != null && <span>{t("版本", "Revision")} {memory.revision}</span>}
                {memory.expires_at != null && <span className="cy-memory-expiry">
                  {expired ? copy.expired : copy.expires} {clock.format(memory.expires_at)}
                </span>}
              </div>
              <p className="cy-work-muted cy-memory-attribution">
                {copy.source} · {memory.source === "Responsibility follow-up" ? t("事项补充要求", memory.source)
                  : memory.source === "Sleep-time consolidator" ? t("空闲整理", memory.source)
                  : memory.source === "User preference via Subwake" ? t("用户在总控中设定", memory.source)
                  : memory.source}
              </p>
              {confirming ? <div className="cy-memory-confirm" onKeyDown={e => {
                if (e.key === "Escape" && !lock) { e.preventDefault(); dismiss(); }
              }}>
                <p role="alert">{update ? staleMessage : t("忘记后将保留对话原文。", "Forgetting leaves the original conversation intact.")}</p>
                <div className="cy-work-actions">
                  <button className="cy-btn cy-btn-sm" type="button" autoFocus disabled={lock} onClick={dismiss}>{copy.cancel}</button>
                  {!update && <button className="cy-btn cy-btn-sm cy-work-btn-danger" type="button" disabled={lock}
                    onClick={() => void submit("forget")}>{t("确认忘记", "Confirm forget")}</button>}
                </div>
              </div> : <div className="cy-work-actions">
                {sourceChat && <button type="button" className="cy-btn cy-btn-sm"
                  onClick={() => sourceSeq && onOpenSource ? onOpenSource(sourceChat, sourceSeq) : onOpenChat(sourceChat)}>
                  {sourceSeq && onOpenSource ? t("原话", "Source") + " #" + sourceSeq : copy.sourceConversation}
                </button>}
                <button type="button" className="cy-btn cy-btn-sm" data-action="edit" disabled={lock} onClick={() => start(memory)}>
                  <IconEdit size={12} />{editLabel}
                </button>
                <button type="button" className="cy-btn cy-btn-sm cy-btn-ghost" data-action="forget" disabled={lock} onClick={() => {
                  setError("");
                  setFeedback("");
                  setForget(memory);
                }}>{copy.removeMemory}</button>
              </div>}
            </article>;
          })}
        </div>
      </>}
    </section>
  );
}
