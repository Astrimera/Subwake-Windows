// The form owns simple top-level string settings. Everything else belongs to
// the raw editor. Scan ranges so changing one value preserves all other bytes.
interface Field {
  key: string;
  line: number;
  start: number;
  end: number;
  comment: number;
  next: number;
  value: string | null;
}

function readString(raw: string): string | null {
  if (/^'[^']*'$/.test(raw)) return raw.slice(1, -1);
  if (!raw.startsWith('"') || raw.startsWith('"""')) return null;
  try {
    const value = JSON.parse(raw);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function scanHeader(text: string) {
  const fields: Field[] = [];
  let quote = "";
  let nesting = 0;
  let section = text.length;
  let valid = true;
  let next = text.startsWith("\uFEFF") ? 1 : 0;
  while (next < text.length) {
    const line = next;
    const lf = text.indexOf("\n", line);
    next = lf < 0 ? text.length : lf + 1;
    const end = lf < 0 ? next : text[lf - 1] === "\r" ? lf - 1 : lf;
    const row = text.slice(line, end);
    const top = !quote && !nesting;
    if (top && /^\s*\[/.test(row)) {
      section = line;
      break;
    }
    const match = top && /^\s*([A-Za-z0-9_-]+|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+')\s*=\s*/.exec(row);
    let comment = end;
    for (let i = line; i < end; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === "\\" && quote[0] === '"') {
          i++;
        } else if (text.startsWith(quote, i)) {
          i += quote.length - 1;
          // TOML allows one or two literal quotes at a multiline string's end.
          if (quote.length === 3) {
            if (text[i + 1] === ch) i++;
            if (text[i + 1] === ch) i++;
          }
          quote = "";
        }
      } else if (ch === "#") {
        comment = i;
        break;
      } else if (ch === '"' || ch === "'") {
        quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      } else if (ch === "[" || ch === "{") nesting++;
      else if (ch === "]" || ch === "}") nesting--;
    }
    if (quote.length === 1 || nesting < 0) {
      valid = false;
      break;
    }
    if (match) {
      const start = line + match[0].length;
      const raw = text.slice(start, comment).trimEnd();
      fields.push({
        key: match[1].replace(/["']/g, ""), line, start, end: start + raw.length, comment, next,
        value: quote || nesting ? null : readString(raw),
      });
    }
  }
  return { fields, section, valid: valid && !quote && !nesting };
}

export function parseTopLevelTomlStrings(content: string): Record<string, string> {
  const { fields } = scanHeader(content);
  return Object.fromEntries(fields.filter(field => field.value !== null)
    .map(field => [field.key, field.value as string]));
}

export function upsertTopLevelTomlString(content: string, key: string, value: string | null): string {
  const { fields, section, valid } = scanHeader(content);
  const matches = fields.filter(field => field.key === key);
  const target = matches[0];
  if (!valid || matches.length > 1 || target?.value === null || !/^[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error("Cannot safely update this entry. Check it in the raw config.toml editor.");
  }
  if (target) {
    if (value) return content.slice(0, target.start) + JSON.stringify(value) + content.slice(target.end);
    const keepComment = content[target.comment] === "#";
    const indent = keepComment ? /^\s*/.exec(content.slice(target.line, target.start))?.[0] ?? "" : "";
    return content.slice(0, target.line) + indent + content.slice(keepComment ? target.comment : target.next);
  }
  if (!value) return content;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const header = content.slice(0, section);
  const separate = header.trim() && !header.endsWith("\n") ? eol : "";
  return header + separate + key + " = " + JSON.stringify(value) + eol + content.slice(section);
}
