import type { ComposerAttachment, LocalProject, NewChatTarget, SessionSummary } from "../types/protocol";

/** Mirrors validate_name in coordinator_profile.rs and nonempty for chat titles. */
export function measureChatTitle(raw: string, coordinator = false) {
  const title = raw.trim();
  const used = coordinator ? Array.from(title).length : new TextEncoder().encode(title).length;
  const limit = coordinator ? 32 : 256;
  const tooLong = used > limit;
  const invalid = coordinator ? /\p{Cc}/u.test(title) : title.includes("\0");
  return { title, used, limit, tooLong, invalid, valid: !!title && !tooLong && !invalid };
}

// Keep the first emoji/character intact even at the 60-character or 256-byte boundary.
export function titleFromDraft(text: string): string | undefined {
  const encoder = new TextEncoder();
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text.trim());
  let title = "", count = 0, bytes = 0;
  for (const { segment } of segments) {
    bytes += encoder.encode(segment).length;
    if (bytes > 256 || ++count > 60) break;
    title += segment;
  }
  return title || undefined;
}

export function newDraftKey(quick: boolean, target?: NewChatTarget | null): string {
  if (target?.kind === "project") {
    if (quick) return `new:quick:project:${target.projectId || target.cwd}`;
    return target.projectId ? `new:project-id:${target.projectId}` : `new:project:${target.cwd}`;
  }
  return quick ? "new:quick" : "new:loose";
}

// Versions before project relocation used the path as the workspace draft key.
export function adoptProjectDraft(target: NewChatTarget | null) {
  if (target?.kind !== "project" || !target.projectId) return;
  for (const quick of [false, true]) {
    const oldKey = newDraftKey(quick, { ...target, projectId: undefined });
    const newKey = newDraftKey(quick, target);
    for (const prefix of [TEXT_PREFIX, FILES_PREFIX, "subwake-draft-settings:"]) {
      try {
        const old = localStorage.getItem(prefix + oldKey);
        if (old !== null && localStorage.getItem(prefix + newKey) === null) {
          localStorage.setItem(prefix + newKey, old);
          localStorage.removeItem(prefix + oldKey);
        }
      } catch {
        // Private browsing or a full store must not prevent opening a draft.
      }
    }
    if (indexedKeys?.has(oldKey)) {
      trackDraft(oldKey, loadContent(oldKey));
      trackDraft(newKey, loadContent(newKey));
    }
  }
}

export interface MentionedFileEntry {
  name: string;
  path: string;
  relativePath: string;
}

interface DraftContent {
  text: string;
  attachments: ComposerAttachment[];
  mentions: Map<string, MentionedFileEntry>;
}

const TEXT_PREFIX = "subwake-draft:";
const FILES_PREFIX = "subwake-draft-attachments:";

function loadContent(key: string): DraftContent {
  const content: DraftContent = { text: "", attachments: [], mentions: new Map() };
  try {
    content.text = localStorage.getItem(TEXT_PREFIX + key) || "";
    const saved = JSON.parse(localStorage.getItem(FILES_PREFIX + key) || "[]");
    if (Array.isArray(saved)) {
      for (const file of saved) {
        if (!file || typeof file.id !== "string" || typeof file.name !== "string" ||
            (file.kind !== "image" && file.kind !== "file")) continue;
        content.attachments.push({
          id: file.id, name: file.name, kind: file.kind,
          size: typeof file.size === "number" ? file.size : undefined,
          path: typeof file.path === "string" ? file.path : undefined,
        });
      }
    }
  } catch {
    // Drafts still work in memory if storage is unavailable.
  }
  return content;
}

function persist(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

// The index records membership only. A keystroke inside an existing draft
// must not force a full sidebar and command palette render.
let indexedKeys: ReadonlySet<string> | undefined;
const indexListeners = new Set<() => void>();

export function observeDrafts(listener: () => void) {
  indexListeners.add(listener);
  return () => { indexListeners.delete(listener); };
}

function nonempty(content: DraftContent) {
  return !!content.text.trim() || content.attachments.length > 0;
}

export function unsentDraftKeys(): ReadonlySet<string> {
  if (indexedKeys) return indexedKeys;
  const keys = new Set<string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const storageKey = localStorage.key(i) || "";
      const prefix = [TEXT_PREFIX, FILES_PREFIX].find(p => storageKey.startsWith(p));
      if (!prefix) continue;
      const key = storageKey.slice(prefix.length);
      if (key && !keys.has(key) && nonempty(loadContent(key))) keys.add(key);
    }
  } catch {
    // When storage is unavailable, live in-memory edits are still reachable.
  }
  for (const [key, draft] of drafts) {
    if (nonempty(draft.snapshot().content) || draft.snapshot().oneShotPrefix.trim()) keys.add(key);
    else keys.delete(key);
  }
  indexedKeys = keys;
  return keys;
}

function trackDraft(key: string, content: DraftContent, oneShotPrefix = "") {
  if (!indexedKeys) return;
  const active = nonempty(content) || !!oneShotPrefix.trim();
  if (indexedKeys.has(key) === active) return;
  const next = new Set(indexedKeys);
  if (active) next.add(key);
  else next.delete(key);
  indexedKeys = next;
  for (const listener of indexListeners) listener();
}

export interface DraftLocation {
  key: string;
  quick: boolean;
  session?: SessionSummary;
  target?: NewChatTarget;
}

// Switching a project remounts the textarea. Focus only the matching visible
// editor after React has attached the new draft, never a hidden keepalive tab.
export function focusDraft(key: string) {
  requestAnimationFrame(() => {
    const editors = document.querySelectorAll<HTMLTextAreaElement>("textarea[data-draft-key]:enabled");
    const editor = Array.from(editors).find(el => el.dataset.draftKey === key && el.getClientRects().length);
    if (!editor) return;
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(editor.value.length, editor.value.length);
  });
}

// Only offer destinations belonging to the current backend. An archived,
// removed or unknown project must never silently become a standalone chat.
export function draftLocations(keys: ReadonlySet<string>, projects: LocalProject[], sessions: SessionSummary[]) {
  if (!keys.size) return [];
  const found: DraftLocation[] = [];
  const projectIds = new Set(projects.map(p => p.id));
  const targets: NewChatTarget[] = [{ kind: "loose" }, ...projects.map(project => ({
    kind: "project" as const, cwd: project.cwd, projectId: project.id, label: project.label,
  }))];
  for (const target of targets) {
    for (const quick of [false, true]) {
      const key = newDraftKey(quick, target);
      if (keys.has(key)) found.push({ key, target, quick });
    }
  }
  for (const session of sessions) {
    if (!keys.has(session.id) || session.archived || (session.project_id && !projectIds.has(session.project_id))) continue;
    found.push({ key: session.id, session, quick: session.mode === "quick" });
  }
  return found;
}

export class ComposerDraft {
  private readonly listeners = new Set<() => void>();
  private state: { content: DraftContent; sending: boolean; reading: number; storageError: boolean; oneShotPrefix: string };

  constructor(private readonly key: string) {
    this.state = { content: loadContent(key), sending: false, reading: 0, storageError: false, oneShotPrefix: "" };
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(content: DraftContent, sending = this.state.sending, reading = this.state.reading,
    oneShotPrefix = this.state.oneShotPrefix) {
    const old = this.state.content;
    let saved = true;
    if (old.text !== content.text || this.state.storageError) {
      saved = persist(TEXT_PREFIX + this.key, content.text || null);
    }
    if (old.attachments !== content.attachments || this.state.storageError) {
      const files = content.attachments.map(({ id, name, path, kind, size }) => ({ id, name, path, kind, size }));
      saved = persist(FILES_PREFIX + this.key, files.length ? JSON.stringify(files) : null) && saved;
    }
    this.state = { content, sending, reading, storageError: !saved, oneShotPrefix };
    trackDraft(this.key, content, oneShotPrefix);
    this.listeners.forEach((listener) => listener());
  }

  retrySave = () => this.update(this.state.content);

  // Keep this draft-only instruction in memory. It must not be written to
  // localStorage, or attached to the next chat when the editor remounts.
  setOneShotPrefix = (oneShotPrefix: string) => {
    if (oneShotPrefix === this.state.oneShotPrefix) return;
    this.state = { ...this.state, oneShotPrefix };
    trackDraft(this.key, this.state.content, oneShotPrefix);
    this.listeners.forEach((listener) => listener());
  };

  setText = (change: string | ((prev: string) => string)) => {
    const content = this.state.content;
    const text = typeof change === "function" ? change(content.text) : change;
    if (text !== content.text) this.update({ ...content, text });
  };

  setAttachments = (change: (prev: ComposerAttachment[]) => ComposerAttachment[]) => {
    const content = this.state.content;
    const attachments = change(content.attachments);
    if (attachments !== content.attachments) this.update({ ...content, attachments });
  };

  // File reads can outlive a view or overlap. Guard the draft itself so a
  // quick Enter never submits the text while its files are still loading.
  async readAttachments<T>(read: () => Promise<T>): Promise<T> {
    this.update(this.state.content, this.state.sending, this.state.reading + 1);
    try {
      return await read();
    } finally {
      this.update(this.state.content, this.state.sending, this.state.reading - 1);
    }
  }

  addMention(entry: MentionedFileEntry) {
    const content = this.state.content;
    const mentions = new Map(content.mentions);
    mentions.set(entry.relativePath, entry);
    this.update({ ...content, mentions });
  }

  beginSend(content: DraftContent) {
    if (this.state.sending || this.state.reading || this.state.content !== content) return false;
    this.update(content, true);
    return true;
  }

  finishSend(sent: DraftContent, accepted: boolean, sentPrefix?: string) {
    const current = this.state.content;
    const prefix = this.state.oneShotPrefix;
    this.update(accepted && sent === current ? { text: "", attachments: [], mentions: new Map() } : current,
      false, this.state.reading, accepted && sentPrefix === prefix ? "" : prefix);
  }
}

const drafts = new Map<string, ComposerDraft>();

export function clearPendingPrefixes() {
  for (const draft of drafts.values()) draft.setOneShotPrefix("");
}

export function getComposerDraft(key: string): ComposerDraft {
  let draft = drafts.get(key);
  if (!draft) {
    draft = new ComposerDraft(key);
    drafts.set(key, draft);
  }
  return draft;
}
