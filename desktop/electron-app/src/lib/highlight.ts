/* Zero-dependency lightweight syntax highlighter for common engineering languages. */

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const KEYWORDS_BY_FAMILY: Record<string, Set<string>> = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue",
    "default", "delete", "do", "else", "enum", "export", "extends", "false",
    "finally", "for", "from", "function", "if", "implements", "import", "in",
    "instanceof", "interface", "let", "new", "null", "of", "private", "protected",
    "public", "readonly", "return", "static", "super", "switch", "this", "throw",
    "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else",
    "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop",
    "match", "mod", "move", "mut", "pub", "ref", "return", "Self", "self", "static",
    "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while",
  ]),
  py: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def",
    "del", "elif", "else", "except", "False", "finally", "for", "from", "global",
    "if", "import", "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass",
    "raise", "return", "True", "try", "while", "with", "yield",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
    "CREATE", "TABLE", "INDEX", "IF", "NOT", "EXISTS", "JOIN", "LEFT", "INNER", "ON",
    "ORDER", "BY", "DESC", "ASC", "LIMIT", "GROUP", "AND", "OR", "IN", "NULL", "AS",
    "DISTINCT", "PRIMARY", "KEY", "TEXT", "INTEGER", "REAL", "BLOB", "PRAGMA",
  ]),
  shell: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "case",
    "esac", "function", "return", "export", "local", "echo", "cd", "git", "npm", "cargo",
    "python", "node", "param", "foreach", "try", "catch", "throw",
  ]),
};

function resolveFamily(lang: string): string {
  const l = lang.trim().toLowerCase();
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "javascript", "typescript"].includes(l)) return "js";
  if (["rs", "rust"].includes(l)) return "rust";
  if (["py", "python"].includes(l)) return "py";
  if (["json", "jsonc"].includes(l)) return "json";
  if (["sql", "sqlite"].includes(l)) return "sql";
  if (["sh", "bash", "zsh", "shell", "ps1", "powershell", "pwsh"].includes(l)) return "shell";
  if (["css", "scss"].includes(l)) return "css";
  if (["html", "xml", "svg"].includes(l)) return "xml";
  if (["diff", "patch"].includes(l)) return "diff";
  if (["toml", "yaml", "yml", "ini"].includes(l)) return "config";
  return "plain";
}

export function highlightCode(code: string, lang = ""): string {
  const family = resolveFamily(lang);
  if (family === "plain") return escapeHtml(code);

  if (family === "diff") {
    return code
      .split("\n")
      .map((line) => {
        const safe = escapeHtml(line);
        if (line.startsWith("+++") || line.startsWith("---")) return `<span class="hl-meta">${safe}</span>`;
        if (line.startsWith("+")) return `<span class="hl-add">${safe}</span>`;
        if (line.startsWith("-")) return `<span class="hl-del">${safe}</span>`;
        if (line.startsWith("@@")) return `<span class="hl-kw">${safe}</span>`;
        return safe;
      })
      .join("\n");
  }

  if (family === "xml") {
    return escapeHtml(code)
      .replace(/(&lt;!--[\s\S]*?--&gt;)/g, '<span class="hl-cmt">$1</span>')
      .replace(/(&lt;\/?[a-zA-Z0-9_:-]+)/g, '<span class="hl-kw">$1</span>')
      .replace(/(&quot;[^&]*?&quot;)/g, '<span class="hl-str">$1</span>');
  }

  if (family === "json") {
    return escapeHtml(code).replace(
      /(&quot;(?:\\.|[^\\&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
      (match, str, colon, lit, num) => {
        if (str) {
          return colon
            ? `<span class="hl-prop">${str}</span>${colon}`
            : `<span class="hl-str">${str}</span>`;
        }
        if (lit) return `<span class="hl-kw">${lit}</span>`;
        if (num) return `<span class="hl-num">${num}</span>`;
        return match;
      }
    );
  }

  const keywords = KEYWORDS_BY_FAMILY[family];
  const tokenRe =
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b/g;

  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(code)) !== null) {
    if (match.index > last) {
      out += escapeHtml(code.slice(last, match.index));
    }
    const [full, cmt, str, num, ident] = match;
    if (cmt) {
      if (cmt.startsWith("#") && (family === "js" || family === "rust" || family === "css")) {
        out += escapeHtml(full);
      } else {
        out += `<span class="hl-cmt">${escapeHtml(cmt)}</span>`;
      }
    } else if (str) {
      out += `<span class="hl-str">${escapeHtml(str)}</span>`;
    } else if (num) {
      out += `<span class="hl-num">${escapeHtml(num)}</span>`;
    } else if (ident) {
      const isKw =
        keywords &&
        (keywords.has(ident) || (family === "sql" && keywords.has(ident.toUpperCase())));
      if (isKw) {
        out += `<span class="hl-kw">${escapeHtml(ident)}</span>`;
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(ident) && (family === "js" || family === "rust" || family === "py")) {
        out += `<span class="hl-type">${escapeHtml(ident)}</span>`;
      } else {
        out += escapeHtml(ident);
      }
    }
    last = tokenRe.lastIndex;
  }
  if (last < code.length) {
    out += escapeHtml(code.slice(last));
  }
  return out;
}
