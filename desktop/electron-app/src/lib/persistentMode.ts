// The choice of mode lives with the chat on the backend. Only keep the
// displaced preference locally, scoped to a chat, harness and model.
const storageKey = "subwake.previous-efforts.v1";
type Preference = [string, string];

function preferences(): Preference[] {
  try {
    const rows = JSON.parse(localStorage.getItem(storageKey) || "[]");
    return Array.isArray(rows) ? rows.filter(row => Array.isArray(row) &&
      typeof row[0] === "string" && typeof row[1] === "string") : [];
  } catch { return []; }
}

function persist(rows: Preference[]) {
  try { localStorage.setItem(storageKey, JSON.stringify(rows.slice(-128))); }
  catch { /* Storage restrictions should never block a mode change. */ }
}

export function rememberEffort(identity: string, level: string) {
  if (level === "persistent") return;
  const rows = preferences().filter(([key]) => key !== identity);
  rows.push([identity, level]);
  persist(rows);
}

export function moveDraftEfforts(draft: string, chat: string) {
  const rows = preferences();
  const prefix = draft + "|";
  if (!rows.some(([key]) => key.startsWith(prefix))) return;
  persist(rows.map(([key, value]) => [
    key.startsWith(prefix) ? chat + key.slice(draft.length) : key, value,
  ]));
}

export function previousEffort(identity: string, levels: readonly string[], inherited?: string | null) {
  const previous = preferences().find(([key]) => key === identity)?.[1];
  if (previous && previous !== "persistent" && levels.includes(previous)) return previous;
  if (inherited !== "persistent") return "";
  return levels.includes("medium") ? "medium" : levels.find(level => level !== "persistent") || "";
}

export function persistentCommand(text: string) {
  const match = /^\/persistent(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const tail = match[1]?.trim() || "";
  const off = /^off$/i.test(tail);
  return { enabled: !off, task: off || /^on$/i.test(tail) ? "" : tail };
}
