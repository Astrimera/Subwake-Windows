import React, { useCallback, useEffect, useMemo, useRef } from "react";
import DOMPurify from "dompurify";
import { Marked, Renderer, type Tokens } from "marked";
import { useI18n } from "../i18n";
import { cn } from "../lib/format";
import { highlightCode } from "../lib/highlight";
import { cleanCandidatePath, localLinkPath } from "../lib/chatFiles";
import { desktopBridge } from "../lib/ipc";

export interface MarkdownContentProps {
  content: string;
  className?: string;
  workspacePath?: string;
}

const CODE_COLLAPSE_LINE_THRESHOLD = 30;
const MAX_LOCAL_PATH_LENGTH = 220;

const WELL_KNOWN_FILENAMES = new Set([
  "makefile",
  "dockerfile",
  "containerfile",
  "justfile",
  "procfile",
  "gemfile",
  "rakefile",
  "vagrantfile",
  "license",
  "readme",
  "changelog",
  "cargo.toml",
  "cargo.lock",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".npmrc",
  ".nvmrc",
  ".env",
  ".env.local",
  ".env.example",
  ".env.development",
  ".env.production",
  ".prettierrc",
  ".eslintrc",
]);

const MIME_PREFIXES = new Set([
  "application",
  "audio",
  "font",
  "image",
  "message",
  "model",
  "multipart",
  "text",
  "video",
]);

const PATH_FILE_EXT_RE =
  /\.(?:tsx?|jsx?|mjs|cjs|mts|cts|rs|py|go|java|kt|kts|swift|rb|php|c|cc|cpp|cxx|h|hh|hpp|cs|fs|scala|lua|r|dart|zig|ex|exs|erl|clj|hs|ml|json|jsonc|json5|toml|ya?ml|xml|html?|css|scss|sass|less|mdx?|txt|rst|adoc|sql|sh|bash|zsh|fish|ps1|bat|cmd|svg|png|jpe?g|gif|webp|ico|bmp|pdf|csv|tsv|ini|cfg|conf|lock|log|map|vue|svelte|astro|graphql|gql|proto|gradle|cmake|tf|tfvars|hcl|nix|prisma|wasm|dts)$/i;

const BARE_FILE_EXT_RE =
  /^[A-Za-z0-9_][A-Za-z0-9._-]+\.(?:tsx?|jsx?|mjs|cjs|mts|cts|rs|py|go|java|kt|swift|rb|php|cc|cpp|cxx|hpp|cs|json|jsonc|toml|ya?ml|xml|html?|css|scss|less|mdx?|txt|sql|sh|bash|zsh|ps1|bat|cmd|svg|png|jpe?g|gif|webp|ico|pdf|csv|ini|cfg|conf|lock|vue|svelte|astro|graphql|gql|proto|gradle|cmake|prisma)$/i;

const LINE_SUFFIX_RE = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/;

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isSafeExternalHref(href: string): boolean {
  return /^https?:\/\//i.test(href.trim());
}

function isAllowedHref(href: string): boolean {
  const trimmed = href.trim();
  return /^(?:https?:\/\/|mailto:|#)/i.test(trimmed);
}

function extractLocalFilePath(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > MAX_LOCAL_PATH_LENGTH) return null;
  if (/[\r\n\t]/.test(trimmed)) return null;
  if (/^(?:https?|ftp|mailto|file|data|javascript|vbscript|blob|about|ws|wss):/i.test(trimmed)) {
    return null;
  }
  if (/^--?[A-Za-z0-9]/.test(trimmed)) return null;
  if (/[<>"|?*()[\]{}'`;,=]/.test(trimmed)) return null;
  // Reject UNC / Windows device paths and protocol-relative URLs
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return null;
  if (trimmed.startsWith("/") && /\s/.test(trimmed)) return cleanCandidatePath(trimmed);

  const stripped = trimmed.replace(LINE_SUFFIX_RE, "");
  if (!stripped || stripped.length < 2) return null;

  // 1. Windows absolute path (supports spaces inside folder/file names, e.g. F:\dir\My Report.docx)
  if (/^[A-Za-z]:[\\/][^\r\n<>"|?*:]+$/.test(stripped) && !/\s{2,}/.test(stripped)) {
    return trimmed;
  }

  if (/\s/.test(trimmed)) return null;

  // Non-Windows paths must not contain extra colons after stripping :line(:col)
  if (stripped.includes(":")) return null;

  // 2. Relative / POSIX path containing "/" or "\"
  if (stripped.includes("/") || stripped.includes("\\")) {
    const segments = stripped.split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0) return null;
    const firstSeg = segments[0].toLowerCase();
    const lastSeg = segments[segments.length - 1];
    const lastLower = lastSeg.toLowerCase();

    // Avoid MIME types like application/json or text/plain
    if (segments.length === 2 && !stripped.startsWith(".") && MIME_PREFIXES.has(firstSeg)) {
      return null;
    }

    // Explicit relative paths (./foo, ../bar)
    if (/^\.\.?[\\/]/.test(stripped)) {
      return /^[A-Za-z0-9._-]+$/.test(lastSeg) ? trimmed : null;
    }

    // Paths ending in a recognized file extension or well-known filename
    if (PATH_FILE_EXT_RE.test(lastSeg) || WELL_KNOWN_FILENAMES.has(lastLower)) {
      // Avoid scoped npm package names like @types/react (handled because no ext),
      // and avoid bare domain-like paths like example.com/foo.html? No, keep @ excluded if 2 segs
      if (segments[0].startsWith("@") && segments.length < 3) return null;
      return trimmed;
    }

    return null;
  }

  // 3. Bare filename without directory separator (e.g. Cargo.toml, README.md, App.tsx)
  if (stripped.includes("@")) return null;
  const lower = stripped.toLowerCase();
  if (WELL_KNOWN_FILENAMES.has(lower)) {
    return trimmed;
  }
  if (BARE_FILE_EXT_RE.test(stripped)) {
    return trimmed;
  }

  return null;
}

function resolveLocalPath(rawPath: string, workspacePath?: string): string {
  const cleaned = rawPath.trim().replace(LINE_SUFFIX_RE, "");
  if (!cleaned) return "";
  // Reject UNC / device paths
  if (cleaned.startsWith("\\\\") || cleaned.startsWith("//")) return "";
  // Windows absolute path
  if (/^[A-Za-z]:[\\/]/.test(cleaned)) {
    return cleaned.replace(/\//g, "\\");
  }
  // POSIX absolute path
  if (cleaned.startsWith("/")) {
    return cleaned;
  }
  const base = (workspacePath || "").trim();
  if (!base) {
    return cleaned;
  }
  const useBackslash = /^[A-Za-z]:[\\/]/.test(base) || base.includes("\\");
  const sep = useBackslash ? "\\" : "/";
  const normalizedBase = base.replace(/[\\/]+$/, "");
  const baseParts = normalizedBase.split(/[\\/]+/);
  const relParts = cleaned.split(/[\\/]+/);
  const minLen = /^[A-Za-z]:$/.test(baseParts[0] || "") ? 1 : base.startsWith("/") ? 1 : 0;
  const stack = [...baseParts];

  for (const part of relParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > minLen) {
        stack.pop();
      }
      continue;
    }
    stack.push(part);
  }

  const joined = stack.join(sep);
  return /^[A-Za-z]:$/.test(joined) ? `${joined}${sep}` : joined;
}

const PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    "a",
    "b",
    "blockquote",
    "br",
    "button",
    "code",
    "del",
    "div",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "input",
    "kbd",
    "li",
    "mark",
    "ol",
    "p",
    "pre",
    "s",
    "span",
    "strong",
    "sub",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "ul",
  ],
  FORBID_TAGS: [
    "script",
    "style",
    "iframe",
    "object",
    "embed",
    "form",
    "textarea",
    "select",
    "svg",
    "math",
    "base",
    "meta",
    "link",
  ],
  ALLOWED_ATTR: [
    "class",
    "href",
    "target",
    "rel",
    "title",
    "colspan",
    "rowspan",
    "data-copy-code",
    "data-toggle-code",
    "data-local-path",
    "type",
    "aria-label",
    "align",
    "start",
    "checked",
    "disabled",
  ],
  ADD_URI_SAFE_ATTR: [
    "target",
    "rel",
    "colspan",
    "rowspan",
    "data-copy-code",
    "data-toggle-code",
    "data-local-path",
    "type",
    "aria-label",
    "align",
    "start",
    "checked",
    "disabled",
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#)/i,
};

interface MarkdownRenderLabels {
  copyLabel: string;
  expandLabel: string;
  openLocalPathHint: string;
  formatLineCount: (count: number) => string;
}

function renderMarkdownToSafeHtml(
  content: string,
  labels: MarkdownRenderLabels
): string {
  if (!content) return "";

  const parser = new Marked({
    gfm: true,
    breaks: true,
    async: false,
  });

  const safeCopyLabel = escapeAttr(labels.copyLabel);
  const safeExpandLabel = escapeAttr(labels.expandLabel);
  const safeOpenHint = escapeAttr(labels.openLocalPathHint);

  parser.use({
    renderer: {
      code({ text, lang }: Tokens.Code): string {
        const cleanLang = (lang || "").trim().split(/\s+/)[0] || "";
        const displayLang = cleanLang || "text";
        const highlighted = highlightCode(text, cleanLang);
        const langClass = cleanLang
          ? ` language-${escapeAttr(cleanLang.toLowerCase().replace(/[^a-z0-9_-]/g, ""))}`
          : "";
        const lineCount = text.length > 0 ? text.split(/\r?\n/).length : 0;
        const linesLabel = lineCount > 1 ? labels.formatLineCount(lineCount) : "";
        const isCollapsible = lineCount > CODE_COLLAPSE_LINE_THRESHOLD;
        const blockClass = isCollapsible
          ? "cy-code-block is-collapsible is-collapsed"
          : "cy-code-block";

        return (
          `<div class="${blockClass}">` +
          `<div class="cy-code-header">` +
          `<span class="cy-code-meta">` +
          `<span class="cy-code-lang">${escapeAttr(displayLang)}</span>` +
          (linesLabel
            ? `<span class="cy-code-lines">· ${escapeAttr(linesLabel)}</span>`
            : "") +
          `</span>` +
          `<div class="cy-code-actions">` +
          (isCollapsible
            ? `<button type="button" class="cy-code-toggle" data-toggle-code="1" aria-label="${safeExpandLabel}">` +
              `<span class="cy-code-toggle-label">${safeExpandLabel}</span>` +
              `</button>`
            : "") +
          `<button type="button" class="cy-code-copy" data-copy-code="1" aria-label="${safeCopyLabel}">` +
          `<span class="cy-code-copy-label">${safeCopyLabel}</span>` +
          `</button>` +
          `</div>` +
          `</div>` +
          `<div class="cy-code-body">` +
          `<pre class="cy-code-pre"><code class="cy-code-inner${langClass}">${highlighted}</code></pre>` +
          (isCollapsible
            ? `<button type="button" class="cy-code-expand-bar" data-toggle-code="1" aria-label="${safeExpandLabel}">` +
              `<span class="cy-code-expand-bar-pill">` +
              `<span class="cy-code-expand-bar-label">${safeExpandLabel}</span>` +
              `<span class="cy-code-expand-bar-count">${escapeAttr(linesLabel)}</span>` +
              `</span>` +
              `</button>`
            : "") +
          `</div>` +
          `</div>`
        );
      },

      codespan({ text }: Tokens.Codespan): string {
        const rawPath = extractLocalFilePath(text);
        if (rawPath) {
          return `<code class="cy-local-path-code" data-local-path="${escapeAttr(rawPath)}" title="${safeOpenHint}">${escapeAttr(text)}</code>`;
        }
        return `<code>${escapeAttr(text)}</code>`;
      },

      link(this: Renderer, token: Tokens.Link): string {
        const label = this.parser.parseInline(token.tokens);
        const href = (token.href || "").trim();
        const local = localLinkPath(href);
        if (local) {
          return `<code class="cy-local-path-code" data-local-path="${escapeAttr(local)}" title="${safeOpenHint}">${label}</code>`;
        }
        if (!isAllowedHref(href)) {
          return label;
        }
        const titleAttr = token.title ? ` title="${escapeAttr(token.title)}"` : "";
        const externalAttrs = isSafeExternalHref(href)
          ? ` target="_blank" rel="noopener noreferrer"`
          : "";
        return `<a href="${escapeAttr(href)}"${titleAttr}${externalAttrs}>${label}</a>`;
      },

      table(this: Renderer, token: Tokens.Table): string {
        const rawTable = Renderer.prototype.table.call(this, token);
        return `<div class="cy-md-table-wrap">${rawTable}</div>`;
      },

      image({ text }: Tokens.Image): string {
        // Inline remote images are not rendered directly; show accessible alt text.
        return text ? `<span class="cy-md-img-alt">${escapeAttr(text)}</span>` : "";
      },
    },
  });

  const rawHtml = parser.parse(content, { async: false });
  return DOMPurify.sanitize(rawHtml, PURIFY_CONFIG);
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.pointerEvents = "none";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export const MarkdownContent = React.memo(function MarkdownContent({
  content,
  className,
  workspacePath,
}: MarkdownContentProps) {
  const { t } = useI18n();
  const copyLabel = t("app.copy");
  const copiedLabel = t("app.copied");
  const expandLabel = t("chat.codeExpand");
  const collapseLabel = t("chat.codeCollapse");
  const openLocalPathHint = t("chat.openLocalPathHint");
  const timersRef = useRef<Map<HTMLElement, number>>(new Map());

  const safeHtml = useMemo(
    () =>
      renderMarkdownToSafeHtml(content, {
        copyLabel,
        expandLabel,
        openLocalPathHint,
        formatLineCount: (count) => t("chat.codeLines", { count }),
      }),
    [content, copyLabel, expandLabel, openLocalPathHint, t]
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;

      const toggleBtn = target.closest("button[data-toggle-code]") as HTMLButtonElement | null;
      if (toggleBtn) {
        event.preventDefault();
        event.stopPropagation();
        const block = toggleBtn.closest(".cy-code-block");
        if (block) {
          const nowCollapsed = block.classList.toggle("is-collapsed");
          const nextLabel = nowCollapsed ? expandLabel : collapseLabel;
          const headerToggle = block.querySelector(".cy-code-toggle") as HTMLButtonElement | null;
          if (headerToggle) {
            headerToggle.classList.toggle("is-expanded", !nowCollapsed);
            headerToggle.setAttribute("aria-label", nextLabel);
            const labelEl = headerToggle.querySelector(".cy-code-toggle-label");
            if (labelEl) {
              labelEl.textContent = nextLabel;
            }
          }
          const expandBar = block.querySelector(".cy-code-expand-bar") as HTMLButtonElement | null;
          if (expandBar) {
            expandBar.setAttribute("aria-label", nextLabel);
          }
        }
        return;
      }

      const copyBtn = target.closest("button[data-copy-code]") as HTMLButtonElement | null;
      if (copyBtn) {
        event.preventDefault();
        event.stopPropagation();
        const block = copyBtn.closest(".cy-code-block");
        const codeEl = block?.querySelector("pre > code");
        const codeText = codeEl?.textContent ?? "";

        void copyTextToClipboard(codeText).then((copied) => {
          if (!copied) return;
          const prevTimer = timersRef.current.get(copyBtn);
          if (prevTimer !== undefined) {
            window.clearTimeout(prevTimer);
          }
          copyBtn.classList.add("is-copied");
          const labelEl = copyBtn.querySelector(".cy-code-copy-label");
          if (labelEl) {
            labelEl.textContent = copiedLabel;
          }
          copyBtn.setAttribute("aria-label", copiedLabel);

          const timer = window.setTimeout(() => {
            copyBtn.classList.remove("is-copied");
            const restoreLabel = copyBtn.querySelector(".cy-code-copy-label");
            if (restoreLabel) {
              restoreLabel.textContent = copyLabel;
            }
            copyBtn.setAttribute("aria-label", copyLabel);
            timersRef.current.delete(copyBtn);
          }, 1800);
          timersRef.current.set(copyBtn, timer);
        });
        return;
      }

      const localPathEl = target.closest("code[data-local-path]") as HTMLElement | null;
      if (localPathEl) {
        const selected = window.getSelection?.()?.toString();
        if (selected && selected.length > 0) return;
        const rawPath = (localPathEl.getAttribute("data-local-path") || "").trim();
        if (rawPath) {
          event.preventDefault();
          event.stopPropagation();
          const resolved = resolveLocalPath(rawPath, workspacePath);
          if (resolved) {
            void desktopBridge.openPathSafe(resolved, event.shiftKey).catch(() => {});
          }
        }
        return;
      }

      const link = target.closest("a[href]") as HTMLAnchorElement | null;
      if (link) {
        const href = (link.getAttribute("href") || "").trim();
        event.preventDefault();
        if (isSafeExternalHref(href)) {
          void desktopBridge.openExternal(href).catch(() => {});
        }
      }
    },
    [collapseLabel, copiedLabel, copyLabel, expandLabel, workspacePath]
  );

  return (
    <div
      className={cn("cy-md", className)}
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: safeHtml }}
    />
  );
});
