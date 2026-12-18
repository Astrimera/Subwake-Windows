import type {
  ChatFileCategory,
  LocalFileInspectResult,
  PresentedChatFileItem,
  PresentedChatFilesPayload,
} from "../types/protocol";

const MAX_AUTO_PATHS = 8;

const WINDOWS_ABS_PATH_RE =
  /(?:^|[\s`"'(\[（【《：:])([A-Za-z]:\\(?:[^\r\n<>"|?*`'"()\[\]{}，。；：！？（）【】《》、]+[\\/])*[^\r\n<>"|?*`'"()\[\]{}，。；：！？（）【】《》、]+)/g;

const WINDOWS_FWD_PATH_RE =
  /(?:^|[\s`"'(\[（【《：:])([A-Za-z]:\/(?:[^\r\n<>"|?*`'"()\[\]{}，。；：！？（）【】《》、]+\/)*[^\r\n<>"|?*`'"()\[\]{}，。；：！？（）【】《》、]+)/g;

const FENCED_BLOCK_RE = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
const INLINE_CODE_RE = /`([^`\r\n]{3,260})`/g;
const DIRECTIVE_PATH_RE = /\[\[(?:qq|subwake)-(?:image|file):([^\r\n\]]+)\]\]/gi;
const LOCAL_MD_LINK_RE = /!?\[[^\]\n]*\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g;

const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

function cleanCandidatePath(raw: string): string | null {
  let value = raw.trim().replace(/^["'<>]+|["'<>]+$/g, "").trim();
  if (/^file:\/\//i.test(value)) {
    try {
      let decoded = decodeURIComponent(value.replace(/^file:\/\//i, ""));
      if (/^\/[A-Za-z]:[\\/]/.test(decoded)) decoded = decoded.slice(1);
      value = decoded;
    } catch {
      return null;
    }
  }
  if (!value || value.length < 3 || value.length > 512) return null;
  if (value.startsWith("\\\\") || value.startsWith("//")) return null;
  if (/^(?:https?|ftp|mailto|file|data|ws|wss):/i.test(value)) return null;

  // Strip line-number suffix like :42 or :42:10 (only after drive letter)
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    const rest = value.slice(3).replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, "");
    value = value.slice(0, 3) + rest;
  }

  // Strip trailing sentence punctuation unless it looks like an extension
  if (TRAILING_PUNCT_RE.test(value) && !/\.[A-Za-z0-9]{1,8}$/.test(value)) {
    value = value.replace(TRAILING_PUNCT_RE, "");
  }
  // Remove trailing slash/backslash except drive root
  if (value.length > 3) {
    value = value.replace(/[\\/]+$/, "");
  }
  if (!/^[A-Za-z]:[\\/].+/.test(value)) return null;
  // Reject obvious non-paths containing multiple consecutive spaces or wildcards
  if (/[<>"|?*]/.test(value) || /\s{2,}/.test(value)) return null;
  return value.replace(/\//g, "\\");
}

function normalizePathKey(p: string): string {
  return p.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

// Keep the spelling of the actual file for the backend. Both the project
// boundary and the live path are independently checked there on every save.
export function workspaceRelativeFile(root: string | undefined, target: string): string | null {
  if (!root || !/^[a-z]:[\\/]/i.test(root)) return null;
  const prefix = normalizePathKey(root) + "\\";
  const file = target.replace(/\//g, "\\");
  if (!file.toLowerCase().startsWith(prefix)) return null;
  const relative = file.slice(prefix.length);
  if (relative.split("\\").some(part => !part || part === "." || part === ".." ||
    /[. ]$|[\x00-\x1f:*?"<>|]/.test(part))) return null;
  return relative.replace(/\\/g, "/");
}

// File cards and inline Markdown links must resolve the same target. Only
// explicit local drives or files inside the message's own project qualify.
export function markdownFilePath(target: string, root?: string): string | null {
  let value = target.trim();
  if (!value || value.startsWith("#") || value.length > 2048) return null;
  if (/^file:/i.test(value)) {
    if (!/^file:\/\/\/?[a-z]:[\\/]/i.test(value)) return null;
    value = value.replace(/^file:\/\/\/?/i, "");
  }
  try {
    value = decodeURIComponent(value).replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, "");
  } catch {
    return null;
  }
  if (/[\x00-\x1f<>"|?*]/.test(value)) return null;
  if (/^[a-z]:[\\/]/i.test(value)) {
    if (value.slice(2).includes(":")) return null;
    return cleanCandidatePath(value);
  }
  if (!root || /^[\\/]/.test(value) || value.includes(":") || !/\.[a-z0-9]{1,14}$/i.test(value)) return null;
  const full = root.replace(/[\\/]+$/, "") + "\\" + value.replace(/^\.[\\/]/, "");
  return workspaceRelativeFile(root, full) ? cleanCandidatePath(full) : null;
}

/**
 * Parses structured `present_files` tool output. Returns null if the value
 * is not a valid `chat_files` payload with at least one item.
 */
export function readPresentedChatFiles(output: unknown): PresentedChatFilesPayload | null {
  if (!output || typeof output !== "object") return null;
  const rec = output as Record<string, unknown>;
  if (rec.kind !== "chat_files" || !Array.isArray(rec.items) || rec.items.length === 0) {
    return null;
  }
  const items: PresentedChatFileItem[] = [];
  for (const raw of rec.items) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.path !== "string" || !obj.path.trim()) continue;
    const rawChildren = Array.isArray(obj.children) ? obj.children : null;
    const children = rawChildren
      ? rawChildren
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object" && typeof (c as Record<string, unknown>).path === "string"))
          .map((c) => ({
            path: String(c.path),
            name: typeof c.name === "string" && c.name ? c.name : String(c.path),
            is_dir: Boolean(c.is_dir),
            exists: c.exists !== false,
            bytes: typeof c.bytes === "number" ? c.bytes : null,
            ext: typeof c.ext === "string" ? c.ext : "",
            category: typeof c.category === "string" ? (c.category as ChatFileCategory) : undefined,
            child_count: typeof c.child_count === "number" ? c.child_count : null,
          }))
      : null;

    items.push({
      path: obj.path,
      name: typeof obj.name === "string" && obj.name ? obj.name : obj.path,
      label: typeof obj.label === "string" ? obj.label : null,
      description: typeof obj.description === "string" ? obj.description : null,
      is_dir: Boolean(obj.is_dir),
      exists: obj.exists !== false,
      bytes: typeof obj.bytes === "number" ? obj.bytes : null,
      modified_at: typeof obj.modified_at === "number" ? obj.modified_at : null,
      ext: typeof obj.ext === "string" ? obj.ext : "",
      category: typeof obj.category === "string" ? (obj.category as ChatFileCategory) : undefined,
      child_count: typeof obj.child_count === "number" ? obj.child_count : null,
      dir_count: typeof obj.dir_count === "number" ? obj.dir_count : null,
      file_count: typeof obj.file_count === "number" ? obj.file_count : null,
      children,
    });
  }
  if (items.length === 0) return null;
  return {
    ok: rec.ok !== false,
    kind: "chat_files",
    title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : null,
    count: typeof rec.count === "number" ? rec.count : items.filter((i) => i.exists).length,
    items,
    missing: Array.isArray(rec.missing)
      ? rec.missing.filter((m): m is string => typeof m === "string")
      : [],
  };
}

/**
 * Extracts explicit absolute local Windows file/folder paths mentioned in an
 * assistant message (fenced path blocks, inline code, and prose) so Electron
 * can verify which ones actually exist on disk and render interactive file/folder cards.
 */
export function extractMentionedLocalPaths(markdownText: string, workspacePath?: string): string[] {
  if (!markdownText || markdownText.length < 4) return [];
  const results: string[] = [];
  const seen = new Set<string>();

  const push = (raw: string) => {
    if (results.length >= MAX_AUTO_PATHS) return;
    const cleaned = cleanCandidatePath(raw);
    if (!cleaned) return;
    const key = normalizePathKey(cleaned);
    if (seen.has(key)) return;
    seen.add(key);
    results.push(cleaned);
  };

  // 0. Explicit [[subwake-file:...]] / [[qq-file:...]] directives and markdown local links
  const pushWorkspaceFile = (target: string) => {
    if (results.length >= MAX_AUTO_PATHS) return;
    const path = markdownFilePath(target, workspacePath);
    if (path) push(path);
  };
  DIRECTIVE_PATH_RE.lastIndex = 0;
  let dm: RegExpExecArray | null;
  while ((dm = DIRECTIVE_PATH_RE.exec(markdownText)) !== null) {
    if (dm[1]) push(dm[1]);
  }
  const withoutLinks = markdownText.replace(LOCAL_MD_LINK_RE, (_, target: string) => {
    pushWorkspaceFile(target.trim().replace(/^<|>$/g, ""));
    return " ";
  });

  // 1. Plain/text fenced code blocks containing 1..6 path lines (e.g. ```text\nF:\...\n```)
  const withoutCodeBlocks = withoutLinks.replace(FENCED_BLOCK_RE, (_full, lang: string, body: string) => {
    const lowerLang = (lang || "").trim().toLowerCase();
    if (!lowerLang || lowerLang === "text" || lowerLang === "txt" || lowerLang === "plaintext" || lowerLang === "path") {
      const lines = body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length > 0 && lines.length <= 6) {
        for (const line of lines) {
          if (/^[A-Za-z]:[\\/]/.test(line)) {
            push(line);
          }
        }
      }
    }
    return "\n";
  });

  // 2. Inline code spans (supports paths with spaces, e.g. `F:\dir\My Report.docx`)
  const withoutInlineCode = withoutCodeBlocks.replace(INLINE_CODE_RE, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
      push(trimmed);
    } else if (/[\\/]/.test(trimmed)) {
      pushWorkspaceFile(trimmed);
    }
    return " ";
  });

  // 3. Plain prose absolute paths (backslashes and forward slashes)
  for (const re of [WINDOWS_ABS_PATH_RE, WINDOWS_FWD_PATH_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(withoutInlineCode)) !== null) {
      if (m[1]) {
        // Trim trailing whitespace + non-path words if prose continues after a space without extension
        let candidate = m[1].trim();
        // If prose continues after a space with non-extension plain words (e.g. "F:\foo\bar is ready"),
        // keep either full path ending with file extension OR first whitespace-delimited token
        if (candidate.includes(" ") && !/\.[A-Za-z0-9]{1,8}$/.test(candidate)) {
          candidate = candidate.split(/\s+/)[0];
        }
        push(candidate);
      }
      if (results.length >= MAX_AUTO_PATHS) break;
    }
  }

  return results;
}

export function normalizePresentedPathKey(path: string): string {
  return normalizePathKey(path);
}

export function inspectResultToPresentedItem(
  info: LocalFileInspectResult
): PresentedChatFileItem {
  return {
    path: info.path,
    name: info.name || info.path,
    label: null,
    description: null,
    is_dir: Boolean(info.isDir),
    exists: Boolean(info.exists),
    bytes: info.bytes ?? null,
    modified_at: info.modifiedAt ?? null,
    ext: info.ext || "",
    category: info.category,
    child_count: info.childCount ?? null,
    dir_count: info.dirCount ?? null,
    file_count: info.fileCount ?? null,
    children: info.children
      ? info.children.map((c) => ({
          path: c.path,
          name: c.name,
          is_dir: c.isDir,
          exists: c.exists,
          bytes: c.bytes ?? null,
          ext: c.ext || "",
          category: c.category,
          child_count: c.childCount ?? null,
        }))
      : null,
  };
}

const PREVIEWABLE_TEXT_EXTS = new Set([
  "txt",
  "md",
  "markdown",
  "log",
  "csv",
  "tsv",
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "js",
  "jsx",
  "ts",
  "tsx",
  "mjs",
  "cjs",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "swift",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "ps1",
  "bat",
  "cmd",
  "sql",
  "ini",
  "cfg",
  "conf",
  "env",
  "vue",
  "svelte",
]);

export function canInlinePreviewFile(category?: ChatFileCategory, ext?: string): boolean {
  if (category === "image" || category === "svg" || category === "code") return true;
  const lower = (ext || "").toLowerCase();
  return PREVIEWABLE_TEXT_EXTS.has(lower);
}

export function fileBadgeLabel(ext?: string, category?: ChatFileCategory): string {
  const clean = (ext || "").replace(/^\./, "").toUpperCase();
  if (clean && clean.length <= 5) return clean;
  switch (category) {
    case "folder":
      return "DIR";
    case "image":
      return "IMG";
    case "svg":
      return "SVG";
    case "pdf":
      return "PDF";
    case "document":
      return "DOC";
    case "spreadsheet":
      return "XLS";
    case "presentation":
      return "PPT";
    case "archive":
      return "ZIP";
    case "audio":
      return "AUD";
    case "video":
      return "VID";
    case "code":
      return "CODE";
    default:
      return "FILE";
  }
}

export function fileToneClass(category?: ChatFileCategory, ext?: string): string {
  const lower = (ext || "").toLowerCase();
  if (lower === "qgz" || lower === "qgs" || lower === "shp" || lower === "geojson") {
    return "is-geo";
  }
  switch (category) {
    case "folder":
      return "is-folder";
    case "image":
      return "is-image";
    case "svg":
      return "is-svg";
    case "pdf":
      return "is-pdf";
    case "document":
      return "is-doc";
    case "spreadsheet":
      return "is-sheet";
    case "presentation":
      return "is-slide";
    case "archive":
      return "is-archive";
    case "code":
      return "is-code";
    case "audio":
    case "video":
      return "is-media";
    default:
      return "is-generic";
  }
}
