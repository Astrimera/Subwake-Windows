import type { ComposerAttachment } from "../types/protocol";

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
  } catch {
    // The in-memory draft remains usable when storage is full.
  }
}

export class ComposerDraft {
  private readonly listeners = new Set<() => void>();
  private state: { content: DraftContent; sending: boolean };

  constructor(private readonly key: string) {
    this.state = { content: loadContent(key), sending: false };
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(content: DraftContent, sending = this.state.sending) {
    const old = this.state.content;
    if (old.text !== content.text) persist(TEXT_PREFIX + this.key, content.text || null);
    if (old.attachments !== content.attachments) {
      const files = content.attachments.map(({ id, name, path, kind, size }) => ({ id, name, path, kind, size }));
      persist(FILES_PREFIX + this.key, files.length ? JSON.stringify(files) : null);
    }
    this.state = { content, sending };
    this.listeners.forEach((listener) => listener());
  }

  setText = (change: string | ((prev: string) => string)) => {
    const content = this.state.content;
    const text = typeof change === "function" ? change(content.text) : change;
    if (text !== content.text) this.update({ ...content, text });
  };

  setAttachments = (change: (prev: ComposerAttachment[]) => ComposerAttachment[]) => {
    const content = this.state.content;
    this.update({ ...content, attachments: change(content.attachments) });
  };

  addMention(entry: MentionedFileEntry) {
    const content = this.state.content;
    const mentions = new Map(content.mentions);
    mentions.set(entry.relativePath, entry);
    this.update({ ...content, mentions });
  }

  beginSend(content: DraftContent) {
    if (this.state.sending || this.state.content !== content) return false;
    this.update(content, true);
    return true;
  }

  finishSend(sent: DraftContent, accepted: boolean) {
    const current = this.state.content;
    this.update(accepted && sent === current ? { text: "", attachments: [], mentions: new Map() } : current, false);
  }
}

const drafts = new Map<string, ComposerDraft>();

export function getComposerDraft(key: string): ComposerDraft {
  let draft = drafts.get(key);
  if (!draft) {
    draft = new ComposerDraft(key);
    drafts.set(key, draft);
  }
  return draft;
}
