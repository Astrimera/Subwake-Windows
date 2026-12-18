export interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

export function detectMentionAtCursor(value: string, cursor: number): MentionTrigger | null {
  if (cursor <= 0 || cursor > value.length) return null;
  const before = value.slice(0, cursor);
  const start = before.lastIndexOf("@");
  if (start < 0) return null;
  // Do not turn e-mail addresses or URL userinfo into project searches.
  if (start > 0 && !/[\s(\[{（【，。；：、\p{Script=Han}]/u.test(before[start - 1])) return null;
  const query = before.slice(start + 1);
  if (/[\s"<>|:*?]/.test(query) || query.length > 128) return null;
  const tail = value.slice(cursor).match(/^[\p{L}\p{N}_./\\-]*/u)?.[0] ?? "";
  return { start, end: cursor + tail.length, query };
}

export function insertFileMention(text: string, trigger: MentionTrigger, relativePath: string) {
  const after = text.slice(trigger.end);
  const token = /\s/.test(relativePath) ? '@"' + relativePath + '"' : "@" + relativePath;
  const needsSpace = !after || !/^[\s,.:;!?，。；：、！？)\]}）】]/.test(after);
  const prefix = text.slice(0, trigger.start) + token + (needsSpace ? " " : "");
  return { text: prefix + after, cursor: prefix.length + (after.startsWith(" ") ? 1 : 0) };
}

export function matchedPathIndices(path: string, query: string) {
  if (!query) return [];
  const needle = query.replace(/\\/g, "/").toLowerCase();
  const i = path.toLowerCase().lastIndexOf(needle);
  if (i < 0) return [];
  const start = Array.from(path.slice(0, i)).length;
  return Array.from(needle, (_, offset) => start + offset);
}
