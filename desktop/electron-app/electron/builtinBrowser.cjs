"use strict";

/**
 * Subwake Built-in Chromium Browser Engine.
 *
 * Provides a full-featured, isolated Chromium browser inside Subwake Electron
 * (`persist:subwake-browser` partition) with:
 * - Multi-tab BrowserWindow + WebContentsView UI (tabs, address bar, back/forward/reload,
 *   DevTools, live AI-control status indicator, seamless human takeover anytime)
 * - Trusted hardware-level input events (`webContents.sendInputEvent` + CDP `Input.*` ->
 *   `isTrusted === true` for mouse move, click, double/right click, drag-and-drop, smooth
 *   wheel scroll, keyboard shortcuts, and native text input)
 * - Default first-principles Newtonian & biomechanical human mouse trajectories (`humanTrajectory.cjs`)
 *   with subtle non-blocking visual cursor overlay so the user can watch AI interact in real time
 * - High-efficiency agent-first perception: fast structured DOM/A11y interactive snapshots
 *   with stable `@e1..@eN` element refs (<30ms, zero screenshot tokens needed for 90% of steps),
 *   compound `batch` multi-step execution, event-driven `wait_for`, `eval_js`, `network` /
 *   `console` / `cookies` / `set_input_files`, plus optional Set-of-Marks annotated `screenshot`
 * - Loopback-only Bearer-authenticated HTTP JSON RPC server advertised via
 *   `<dataDir>/browser-runtime.json` so `subwake-backend` (both Subwake & Codex agents)
 *   has full programmatic access.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const {
  createMousePersona,
  buildHumanMousePath,
  buildHumanDragPath,
  buildHumanDwellTremor,
  buildPostClickRelaxDrift,
  buildHumanScrollChunks,
  buildHumanScrollFlicks,
  buildHumanTypingDelays,
  pickHumanPointInRect,
  sampleHumanClickTimings,
  sampleHumanKeyHoldMs,
  sampleHumanPauseMs,
  sampleLognormal,
  clamp,
} = require("./humanTrajectory.cjs");

const PARTITION_NAME = "persist:subwake-browser";
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const MIN_LOGICAL_WIDTH = 640;
const MAX_LOGICAL_WIDTH = 2560;
const MIN_LOGICAL_HEIGHT = 480;
const MAX_LOGICAL_HEIGHT = 1600;
const MIN_ZOOM_FACTOR = 0.25;
const MAX_ZOOM_FACTOR = 4.0;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_NETWORK_ENTRIES = 120;
const MAX_CONSOLE_ENTRIES = 120;
const MAX_BATCH_ACTIONS = 30;
const RUNTIME_FILENAME = "browser-runtime.json";

function gcdInt(a, b) {
  let x = Math.abs(Math.round(a)) || 1;
  let y = Math.abs(Math.round(b)) || 1;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function normalizeLogicalViewport(width, height) {
  const rawW = Number(width);
  const rawH = Number(height);
  const w = Number.isFinite(rawW) && rawW > 0 ? Math.round(rawW) : DEFAULT_WIDTH;
  const h = Number.isFinite(rawH) && rawH > 0 ? Math.round(rawH) : DEFAULT_HEIGHT;
  return {
    width: clamp(w, MIN_LOGICAL_WIDTH, MAX_LOGICAL_WIDTH),
    height: clamp(h, MIN_LOGICAL_HEIGHT, MAX_LOGICAL_HEIGHT),
  };
}

/**
 * Fits a canonical logical viewport (e.g. 1280x800) inside an arbitrary host stage
 * rectangle (standalone page or narrow sidebar dock) while preserving the exact
 * aspect ratio. Snaps to clean integer ratio steps when losing <4% area so
 * `bounds / zoomFactor` lands on exact logical CSS pixels even under 125%/150% DPI.
 */
function computeFittedViewportBounds(stage, logical) {
  const norm = normalizeLogicalViewport(logical?.width, logical?.height);
  const logicalW = norm.width;
  const logicalH = norm.height;
  const stageX = Math.max(0, Math.round(Number(stage?.x) || 0));
  const stageY = Math.max(0, Math.round(Number(stage?.y) || 0));
  const stageW = Math.max(80, Math.round(Number(stage?.width) || logicalW));
  const stageH = Math.max(80, Math.round(Number(stage?.height) || logicalH));

  const rawScale = Math.min(stageW / logicalW, stageH / logicalH);
  let fitW = Math.max(80, Math.floor(logicalW * rawScale));
  let fitH = Math.max(80, Math.floor(logicalH * rawScale));

  const g = gcdInt(logicalW, logicalH);
  const unitW = logicalW / g;
  const unitH = logicalH / g;
  let snapW = unitW;
  let snapH = unitH;
  if (unitW <= 16 && unitH <= 16) {
    const mult = unitW <= 8 && unitH <= 8 ? 4 : 2;
    if (Math.floor(stageW / (unitW * mult)) >= 1 && Math.floor(stageH / (unitH * mult)) >= 1) {
      snapW = unitW * mult;
      snapH = unitH * mult;
    }
  }
  const maxStepCount = Math.min(Math.floor(stageW / snapW), Math.floor(stageH / snapH));
  if (maxStepCount >= 1) {
    const candW = maxStepCount * snapW;
    const candH = maxStepCount * snapH;
    if (candW >= fitW * 0.96 && candH >= fitH * 0.96) {
      fitW = candW;
      fitH = candH;
    } else if (snapW !== unitW) {
      const fineCount = Math.min(Math.floor(stageW / unitW), Math.floor(stageH / unitH));
      if (fineCount >= 1 && fineCount * unitW >= fitW * 0.96 && fineCount * unitH >= fitH * 0.96) {
        fitW = fineCount * unitW;
        fitH = fineCount * unitH;
      }
    }
  }

  const scale = clamp(fitW / logicalW, MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR);
  const x = stageX + Math.floor((stageW - fitW) / 2);
  const y = stageY + Math.floor((stageH - fitH) / 2);

  return {
    x,
    y,
    width: fitW,
    height: fitH,
    scale,
    logicalWidth: logicalW,
    logicalHeight: logicalH,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * High-precision deadline wait that avoids Windows 15.6ms `setTimeout` timer-tick
 * bursting while keeping the Node/Electron event loop responsive. Enforces a
 * minimum monotonic gap (`minGapMs`) between consecutive dispatched input events.
 */
async function preciseWaitUntil(deadlineMs, minGapMs = 0, lastEventAt = 0) {
  const target = Math.max(deadlineMs, lastEventAt > 0 ? lastEventAt + minGapMs : 0);
  while (true) {
    const remaining = target - performance.now();
    if (remaining <= 0.6) break;
    if (remaining >= 18) {
      await sleep(Math.floor(remaining - 14));
    } else {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

function withTimeout(promise, ms, label = "Operation timed out") {
  const limit = Math.max(50, Number(ms) || 10000);
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} after ${limit}ms`)), limit);
      if (typeof timer.unref === "function") timer.unref();
    }),
  ]);
}

function execJs(wc, script, userGesture = true, timeoutMs = 12000) {
  if (!wc || wc.isDestroyed()) {
    return Promise.reject(new Error("Tab webContents was destroyed"));
  }
  return withTimeout(
    wc.executeJavaScript(script, userGesture),
    timeoutMs,
    "Built-in browser script evaluation timed out"
  );
}

function cdpCommand(dbg, method, params = {}, timeoutMs = 6000) {
  return withTimeout(
    dbg.sendCommand(method, params),
    timeoutMs,
    `CDP ${method} timed out`
  );
}

function normalizeUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "about:blank";
  if (/^(https?|about):/i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new Error(`Unsupported URL scheme in built-in browser: ${trimmed.slice(0, 32)}`);
  }
  return `https://${trimmed}`;
}

function buildCleanUserAgent(rawUa) {
  const base = String(rawUa || "");
  if (!base) return "";
  return base
    .replace(/\s*Electron\/[^\s]+/gi, "")
    .replace(/\s*subwake-desktop\/[^\s]+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function normalizeModifiers(mods) {
  if (!Array.isArray(mods)) return [];
  const out = [];
  for (const m of mods) {
    const low = String(m || "").trim().toLowerCase();
    if (low === "ctrl" || low === "control") out.push("control");
    else if (low === "shift") out.push("shift");
    else if (low === "alt" || low === "option") out.push("alt");
    else if (low === "meta" || low === "cmd" || low === "command" || low === "super") out.push("meta");
  }
  return [...new Set(out)];
}

function cdpModifierBitmask(mods) {
  let mask = 0;
  for (const m of mods) {
    if (m === "alt") mask |= 1;
    else if (m === "control") mask |= 2;
    else if (m === "meta") mask |= 4;
    else if (m === "shift") mask |= 8;
  }
  return mask;
}

const KEY_DEFINITIONS = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, electronKey: "Return", text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, electronKey: "Return", text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9, electronKey: "Tab" },
  escape: { key: "Escape", code: "Escape", keyCode: 27, electronKey: "Escape" },
  esc: { key: "Escape", code: "Escape", keyCode: 27, electronKey: "Escape" },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8, electronKey: "Backspace" },
  delete: { key: "Delete", code: "Delete", keyCode: 46, electronKey: "Delete" },
  space: { key: " ", code: "Space", keyCode: 32, electronKey: "Space", text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, electronKey: "Space", text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38, electronKey: "Up" },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38, electronKey: "Up" },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40, electronKey: "Down" },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40, electronKey: "Down" },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, electronKey: "Left" },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, electronKey: "Left" },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39, electronKey: "Right" },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39, electronKey: "Right" },
  home: { key: "Home", code: "Home", keyCode: 36, electronKey: "Home" },
  end: { key: "End", code: "End", keyCode: 35, electronKey: "End" },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33, electronKey: "PageUp" },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34, electronKey: "PageDown" },
  insert: { key: "Insert", code: "Insert", keyCode: 45, electronKey: "Insert" },
  f1: { key: "F1", code: "F1", keyCode: 112, electronKey: "F1" },
  f2: { key: "F2", code: "F2", keyCode: 113, electronKey: "F2" },
  f3: { key: "F3", code: "F3", keyCode: 114, electronKey: "F3" },
  f4: { key: "F4", code: "F4", keyCode: 115, electronKey: "F4" },
  f5: { key: "F5", code: "F5", keyCode: 116, electronKey: "F5" },
  f6: { key: "F6", code: "F6", keyCode: 117, electronKey: "F6" },
  f7: { key: "F7", code: "F7", keyCode: 118, electronKey: "F7" },
  f8: { key: "F8", code: "F8", keyCode: 119, electronKey: "F8" },
  f9: { key: "F9", code: "F9", keyCode: 120, electronKey: "F9" },
  f10: { key: "F10", code: "F10", keyCode: 121, electronKey: "F10" },
  f11: { key: "F11", code: "F11", keyCode: 122, electronKey: "F11" },
  f12: { key: "F12", code: "F12", keyCode: 123, electronKey: "F12" },
};

function resolveKeySpec(rawKey) {
  const s = String(rawKey || "");
  if (!s) throw new Error("key is required");
  const preset = KEY_DEFINITIONS[s.toLowerCase()];
  if (preset) return preset;
  if (s.length === 1) {
    const upper = s.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(s);
    return {
      key: s,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${s}` : "",
      keyCode: upper.charCodeAt(0),
      electronKey: s,
      text: s,
    };
  }
  return {
    key: s,
    code: s,
    keyCode: 0,
    electronKey: s,
    text: undefined,
  };
}

/**
 * In-page JavaScript scanner executed during `snapshot` to extract compact interactive
 * elements with stable `@e1..@eN` refs, bounding boxes, and clean readable text —
 * supporting Shadow DOM and same-origin iframes in ~15ms.
 */
function buildSnapshotScript(options) {
  const mode = JSON.stringify(options.mode || "interactive");
  const selector = JSON.stringify(options.selector || "");
  const maxElements = Math.max(10, Math.min(400, Number(options.max_elements) || 140));
  const maxChars = Math.max(500, Math.min(30000, Number(options.max_text_chars ?? options.max_chars) || 5500));
  const includeHidden = Boolean(options.include_hidden);
  return `(() => {
    const mode = ${mode};
    const scopeSel = ${selector};
    const maxElements = ${maxElements};
    const maxChars = ${maxChars};
    const includeHidden = ${includeHidden};

    const INTERACTIVE_TAGS = new Set(["A","BUTTON","INPUT","TEXTAREA","SELECT","OPTION","SUMMARY","DETAILS","LABEL"]);
    const INTERACTIVE_ROLES = new Set([
      "button","link","textbox","searchbox","combobox","listbox","option","checkbox","radio",
      "switch","tab","menuitem","menuitemcheckbox","menuitemradio","slider","spinbutton","treeitem","gridcell"
    ]);

    const refMap = new Map();
    const elements = [];
    let counter = 0;

    function cleanText(s, limit) {
      const t = String(s || "").replace(/\\s+/g, " ").trim();
      return t.length > limit ? t.slice(0, limit - 1) + "…" : t;
    }

    function isVisible(el, rect) {
      if (includeHidden) return true;
      if (!rect || (rect.width < 2 && rect.height < 2)) return false;
      const style = window.getComputedStyle(el);
      if (!style) return false;
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) {
        return false;
      }
      return true;
    }

    function isInteractive(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      if (INTERACTIVE_TAGS.has(tag)) {
        if (tag === "A" && !el.hasAttribute("href") && !el.getAttribute("role") && !el.onclick) {
          return false;
        }
        return true;
      }
      const role = (el.getAttribute("role") || "").toLowerCase().trim();
      if (role && INTERACTIVE_ROLES.has(role)) return true;
      if (el.isContentEditable) return true;
      const tabIdx = el.getAttribute("tabindex");
      if (tabIdx !== null && tabIdx !== "-1") return true;
      if (typeof el.onclick === "function" || el.hasAttribute("onclick")) return true;
      try {
        const cursor = window.getComputedStyle(el).cursor;
        if (cursor === "pointer" && el.children.length <= 4 && cleanText(el.innerText, 80).length > 0) {
          return true;
        }
      } catch {}
      return false;
    }

    function getAccessibleName(el) {
      const aria = el.getAttribute("aria-label");
      if (aria && aria.trim()) return cleanText(aria, 120);
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const parts = labelledBy.split(/\\s+/).map((id) => {
          const target = el.getRootNode && el.getRootNode().getElementById
            ? el.getRootNode().getElementById(id)
            : document.getElementById(id);
          return target ? cleanText(target.innerText || target.textContent, 80) : "";
        }).filter(Boolean);
        if (parts.length) return cleanText(parts.join(" "), 120);
      }
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
        if (el.labels && el.labels.length > 0) {
          const lbl = cleanText(Array.from(el.labels).map((l) => l.innerText).join(" "), 120);
          if (lbl) return lbl;
        }
        const ph = el.getAttribute("placeholder");
        if (ph && ph.trim()) return cleanText(ph, 120);
        const nm = el.getAttribute("name");
        if (nm && nm.trim()) return cleanText(nm, 80);
      }
      const title = el.getAttribute("title");
      const text = cleanText(el.innerText || el.textContent, 120);
      if (text) return text;
      const alt = el.getAttribute("alt");
      if (alt && alt.trim()) return cleanText(alt, 100);
      if (title && title.trim()) return cleanText(title, 100);
      return "";
    }

    function walkRoot(root, frameOffsetX, frameOffsetY) {
      if (!root) return;
      const stack = [];
      if (root.nodeType === 1) stack.push(root);
      else if (root.children) {
        for (let i = root.children.length - 1; i >= 0; i--) stack.push(root.children[i]);
      }
      while (stack.length > 0 && elements.length < maxElements) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        if (el.id === "__subwake_ai_cursor" || el.id === "__subwake_som_layer") continue;
        const tag = el.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") continue;

        if (tag === "IFRAME") {
          try {
            const fRect = el.getBoundingClientRect();
            if (el.contentDocument && el.contentDocument.body && isVisible(el, fRect)) {
              walkRoot(el.contentDocument.body, frameOffsetX + fRect.left, frameOffsetY + fRect.top);
            }
          } catch {}
        }

        if (mode !== "text" && isInteractive(el)) {
          const rect = el.getBoundingClientRect();
          if (isVisible(el, rect)) {
            counter += 1;
            const ref = "@e" + counter;
            refMap.set(ref, { el, frameOffsetX, frameOffsetY });
            const entry = {
              ref,
              tag: tag.toLowerCase(),
              role: (el.getAttribute("role") || "").toLowerCase() || undefined,
              name: getAccessibleName(el) || undefined,
              rect: [
                Math.round(rect.left + frameOffsetX),
                Math.round(rect.top + frameOffsetY),
                Math.round(rect.width),
                Math.round(rect.height),
              ],
            };
            if (tag === "INPUT") {
              const inputType = (el.getAttribute("type") || "text").toLowerCase();
              entry.type = inputType;
              if (inputType === "checkbox" || inputType === "radio") {
                entry.checked = Boolean(el.checked);
              } else if (inputType === "password") {
                entry.value = el.value ? "[filled:" + el.value.length + "]" : "";
              } else if (el.value) {
                entry.value = cleanText(el.value, 100);
              }
              if (el.placeholder) entry.placeholder = cleanText(el.placeholder, 80);
            } else if (tag === "TEXTAREA") {
              if (el.value) entry.value = cleanText(el.value, 120);
              if (el.placeholder) entry.placeholder = cleanText(el.placeholder, 80);
            } else if (tag === "SELECT") {
              const selOpt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
              entry.value = selOpt ? cleanText(selOpt.text || selOpt.value, 80) : "";
            } else if (tag === "A" && el.href) {
              entry.href = cleanText(el.href, 140);
            }
            if (el.disabled || el.getAttribute("aria-disabled") === "true") entry.disabled = true;
            const expanded = el.getAttribute("aria-expanded");
            if (expanded === "true" || expanded === "false") entry.expanded = expanded === "true";
            if (el === document.activeElement) entry.focused = true;
            elements.push(entry);
          }
        }

        if (el.shadowRoot) {
          const sChildren = el.shadowRoot.children;
          for (let i = sChildren.length - 1; i >= 0; i--) stack.push(sChildren[i]);
        }
        const children = el.children;
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      }
    }

    const rootNode = scopeSel ? document.querySelector(scopeSel) : (document.body || document.documentElement);
    if (mode === "html") {
      const target = rootNode || document.documentElement;
      const html = String(target ? target.outerHTML : "");
      return {
        url: location.href,
        title: document.title,
        ready_state: document.readyState,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        scroll: {
          x: Math.round(window.scrollX),
          y: Math.round(window.scrollY),
          max_x: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
          max_y: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)),
        },
        html: html.length > maxChars ? html.slice(0, maxChars) + "\\n<!-- truncated -->" : html,
      };
    }

    if (mode !== "text") {
      walkRoot(rootNode, 0, 0);
      window.__subwakeRefs = refMap;
    }

    let focusedRef = null;
    for (const [k, v] of refMap.entries()) {
      if (v.el === document.activeElement) { focusedRef = k; break; }
    }

    let text = undefined;
    if (mode === "interactive" || mode === "text") {
      const rawText = rootNode ? String(rootNode.innerText || rootNode.textContent || "") : "";
      const lines = rawText
        .split(/\\r?\\n/)
        .map((l) => l.replace(/\\s+/g, " ").trim())
        .filter(Boolean);
      const joined = lines.join("\\n");
      text = joined.length > maxChars ? joined.slice(0, maxChars) + "\\n…[truncated]" : joined;
    }

    return {
      url: location.href,
      title: document.title,
      ready_state: document.readyState,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        max_x: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
        max_y: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)),
      },
      focused_ref: focusedRef,
      element_count: elements.length,
      elements: mode === "text" ? undefined : elements,
      text,
    };
  })()`;
}

/**
 * Inspect a target (`ref` or `selector`) and return live viewport coordinates,
 * visibility status, and bounding box. By default (`scrollMode: "none"`), does NOT
 * teleport page scroll so the host can scroll there smoothly via real wheel flicks.
 */
function buildResolveTargetScript({ ref, selector, offsetX, offsetY, scrollMode = "none" }) {
  return `(() => {
    const ref = ${JSON.stringify(ref || "")};
    const sel = ${JSON.stringify(selector || "")};
    const offsetX = ${typeof offsetX === "number" ? offsetX : "null"};
    const offsetY = ${typeof offsetY === "number" ? offsetY : "null"};
    const scrollMode = ${JSON.stringify(scrollMode)};
    let el = null;
    let fx = 0, fy = 0;
    if (ref) {
      const rec = window.__subwakeRefs && window.__subwakeRefs.get(ref);
      if (!rec || !rec.el || !rec.el.isConnected) {
        return { ok: false, error: "Element ref " + ref + " is stale or no longer in DOM; take a fresh snapshot." };
      }
      el = rec.el;
      fx = rec.frameOffsetX || 0;
      fy = rec.frameOffsetY || 0;
    } else if (sel) {
      el = document.querySelector(sel);
      if (!el) {
        return { ok: false, error: "No element matched selector: " + sel };
      }
    } else {
      return { ok: false, error: "No ref or selector provided" };
    }
    const readInView = (r) => {
      const l = r.left + fx;
      const t = r.top + fy;
      const b = r.bottom + fy;
      const rt = r.right + fx;
      const padY = Math.min(24, window.innerHeight * 0.05);
      const padX = Math.min(16, window.innerWidth * 0.04);
      return t >= padY && l >= padX && b <= window.innerHeight - padY && rt <= window.innerWidth - padX;
    };
    try {
      const r0 = el.getBoundingClientRect();
      if (!readInView(r0) && scrollMode !== "none") {
        el.scrollIntoView({
          behavior: scrollMode === "smooth" ? "smooth" : "instant",
          block: "center",
          inline: "center",
        });
      }
    } catch {}
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      return { ok: false, error: "Target element has zero size / is hidden" };
    }
    const left = rect.left + fx;
    const top = rect.top + fy;
    const x = offsetX !== null ? left + offsetX : left + rect.width / 2;
    const y = offsetY !== null ? top + offsetY : top + rect.height / 2;
    return {
      ok: true,
      in_view: readInView(rect),
      x: Math.max(1, Math.min(window.innerWidth - 1, Math.round(x))),
      y: Math.max(1, Math.min(window.innerHeight - 1, Math.round(y))),
      raw_x: Math.round(x),
      raw_y: Math.round(y),
      rect: [Math.round(left), Math.round(top), Math.round(rect.width), Math.round(rect.height)],
      tag: el.tagName.toLowerCase(),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        max_x: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
        max_y: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)),
      },
    };
  })()`;
}

/**
 * Subtle non-blocking GPU-composited visual cursor overlay driven by
 * requestAnimationFrame with monotonic sequence guarding so out-of-order
 * executeJavaScript IPC completions can never snap the cursor backwards.
 */
const CURSOR_UPDATE_SCRIPT = (seq, x, y, pulse) => `(() => {
  try {
    let ctrl = window.__subwakeCursor;
    let cur = document.getElementById("__subwake_ai_cursor");
    if (!cur && document.documentElement) {
      cur = document.createElement("div");
      cur.id = "__subwake_ai_cursor";
      cur.style.cssText = [
        "position:fixed",
        "left:0",
        "top:0",
        "width:22px",
        "height:22px",
        "pointer-events:none",
        "z-index:2147483647",
        "will-change:transform,opacity",
        "opacity:0",
        "transition:opacity 240ms ease",
      ].join(";");
      cur.innerHTML = [
        '<div data-role="ripple" style="position:absolute;left:-7px;top:-7px;width:14px;height:14px;border-radius:50%;border:2px solid rgba(139,92,246,0.85);background:rgba(139,92,246,0.18);transform:scale(0.5);opacity:0;transition:transform 260ms cubic-bezier(0.16,1,0.3,1),opacity 260ms ease;pointer-events:none;"></div>',
        '<svg width="20" height="20" viewBox="0 0 20 20" style="position:absolute;left:-2px;top:-2px;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.42));overflow:visible;">',
        '<path d="M3 2.2L15.6 10.6L10.3 11.4L12.7 16.4L10.4 17.5L8.0 12.5L4.1 15.8Z" fill="#181c26" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round"/>',
        "</svg>",
      ].join("");
      document.documentElement.appendChild(cur);
      ctrl = null;
    }
    if (!cur) return;
    if (!ctrl || ctrl.el !== cur) {
      ctrl = {
        el: cur,
        seq: -1,
        curX: ${Number(x)},
        curY: ${Number(y)},
        targetX: ${Number(x)},
        targetY: ${Number(y)},
        raf: 0,
        fadeTimer: 0,
      };
      cur.style.transform = "translate3d(" + Math.round(ctrl.curX) + "px," + Math.round(ctrl.curY) + "px,0)";
      window.__subwakeCursor = ctrl;
    }
    if (${Number(seq)} < ctrl.seq) return;
    ctrl.seq = ${Number(seq)};
    ctrl.targetX = ${Number(x)};
    ctrl.targetY = ${Number(y)};
    cur.style.opacity = "1";
    clearTimeout(ctrl.fadeTimer);
    ctrl.fadeTimer = setTimeout(() => {
      if (cur && cur.isConnected) cur.style.opacity = "0";
    }, 3600);
    const renderFrame = () => {
      ctrl.raf = 0;
      const dx = ctrl.targetX - ctrl.curX;
      const dy = ctrl.targetY - ctrl.curY;
      if (document.hidden || (Math.abs(dx) < 0.6 && Math.abs(dy) < 0.6)) {
        ctrl.curX = ctrl.targetX;
        ctrl.curY = ctrl.targetY;
      } else {
        ctrl.curX += dx * 0.68;
        ctrl.curY += dy * 0.68;
        ctrl.raf = requestAnimationFrame(renderFrame);
      }
      cur.style.transform = "translate3d(" + ctrl.curX.toFixed(1) + "px," + ctrl.curY.toFixed(1) + "px,0)";
    };
    if (document.hidden) {
      ctrl.curX = ctrl.targetX;
      ctrl.curY = ctrl.targetY;
      cur.style.transform = "translate3d(" + Math.round(ctrl.curX) + "px," + Math.round(ctrl.curY) + "px,0)";
    } else if (!ctrl.raf) {
      ctrl.raf = requestAnimationFrame(renderFrame);
    }
    if (${Boolean(pulse)}) {
      const rip = cur.querySelector('[data-role="ripple"]');
      if (rip) {
        rip.style.transition = "none";
        rip.style.transform = "scale(0.45)";
        rip.style.opacity = "0.95";
        void rip.offsetWidth;
        rip.style.transition = "transform 280ms cubic-bezier(0.16,1,0.3,1),opacity 280ms ease";
        rip.style.transform = "scale(2.1)";
        rip.style.opacity = "0";
      }
    }
  } catch {}
})()`;

const SOM_SHOW_SCRIPT = `(() => {
  try {
    const existing = document.getElementById("__subwake_som_layer");
    if (existing) existing.remove();
    const refs = window.__subwakeRefs;
    if (!refs || refs.size === 0 || !document.documentElement) return 0;
    const layer = document.createElement("div");
    layer.id = "__subwake_som_layer";
    layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;";
    let count = 0;
    for (const [ref, rec] of refs.entries()) {
      if (!rec.el || !rec.el.isConnected) continue;
      const r = rec.el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const left = r.left + (rec.frameOffsetX || 0);
      const top = r.top + (rec.frameOffsetY || 0);
      if (top + r.height < 0 || top > window.innerHeight || left + r.width < 0 || left > window.innerWidth) continue;
      const box = document.createElement("div");
      box.style.cssText = "position:fixed;left:" + Math.round(left) + "px;top:" + Math.round(top) + "px;width:" + Math.round(r.width) + "px;height:" + Math.round(r.height) + "px;border:1.5px solid #ef4444;border-radius:3px;box-sizing:border-box;";
      const tag = document.createElement("span");
      tag.textContent = ref;
      tag.style.cssText = "position:absolute;left:-1px;top:-15px;background:#ef4444;color:#fff;font:600 10px/14px monospace;padding:0 3px;border-radius:2px;white-space:nowrap;";
      box.appendChild(tag);
      layer.appendChild(box);
      count += 1;
    }
    document.documentElement.appendChild(layer);
    return count;
  } catch { return 0; }
})()`;

const SOM_HIDE_SCRIPT = `(() => { try { const el = document.getElementById("__subwake_som_layer"); if (el) el.remove(); } catch {} })()`;

function createBuiltinBrowserManager({
  electron,
  getDataDir,
  getHostWindow,
  onStatusChanged,
  onRevealRequested,
}) {
  const { BrowserWindow, WebContentsView, session, Menu, clipboard, screen, nativeImage } = electron;

  /** @type {import("electron").BrowserWindow | null} */
  let attachedHostWin = null;
  /** @type {import("electron").BrowserWindow | null} */
  let parkingWin = null;
  /** @type {Map<string, { id: string; view: any; cursor: { x: number; y: number; lastAngle: number | null; lastMoveAt: number; buttons: number; pressedButton: string | null; pageSynced: boolean }; cursorPaintSeq: number; userZoomFactor: number; attachedToHost: boolean; parkedInHidden: boolean; network: Array<any>; console: Array<any>; cdpAttached: boolean; loading: boolean; favicon: string }>} */
  const tabs = new Map();
  let activeTabId = null;
  let tabSeq = 0;
  let aiBusyCount = 0;
  let aiCurrentAction = "";
  let sessionConfigured = false;
  // Canonical logical CSS viewport shared identically across standalone page, sidebar dock,
  // and off-tree/background execution so switching views never reflows pages or breaks AI steps.
  let logicalViewport = {
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
  };
  let viewport = {
    visible: false,
    owner: null,
    x: 0,
    y: 0,
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
  };
  let fittedDisplay = {
    x: 0,
    y: 0,
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    scale: 1,
  };
  // Persistent biomechanical mouse persona for this browser session (handedness, wrist arc,
  // tremor signature, grip damping, mousepad friction, and slow attention/fatigue rhythm)
  const mousePersona = createMousePersona();

  // Shared continuous pointer memory so switching/opening tabs never teleports the cursor
  const sharedCursor = {
    x: Math.round(DEFAULT_WIDTH * (0.38 + Math.random() * 0.24)),
    y: Math.round(DEFAULT_HEIGHT * (0.32 + Math.random() * 0.26)),
    lastAngle: null,
    lastMoveAt: 0,
    initialized: false,
  };
  let lastObservedOsCursor = null;

  function syncSharedCursorFromTab(tab) {
    sharedCursor.x = tab.cursor.x;
    sharedCursor.y = tab.cursor.y;
    sharedCursor.lastAngle = tab.cursor.lastAngle;
    sharedCursor.lastMoveAt = tab.cursor.lastMoveAt;
    sharedCursor.initialized = true;
  }

  /**
   * When the embedded browser is visible and the user physically moved the OS mouse
   * inside the browser viewport since the last AI step, seamlessly adopt that cursor
   * position so AI resumes right where the human left off with zero jump.
   */
  function syncCursorFromRealPointer(tab, vp) {
    if (!tab.attachedToHost || !viewport.visible || tab.cursor.buttons !== 0) return;
    if (!screen || typeof screen.getCursorScreenPoint !== "function") return;
    const host = attachedHostWin && !attachedHostWin.isDestroyed() ? attachedHostWin : null;
    if (!host || typeof host.getContentBounds !== "function") return;
    try {
      const osPt = screen.getCursorScreenPoint();
      if (!osPt || typeof osPt.x !== "number" || typeof osPt.y !== "number") return;
      const movedSinceLastCheck =
        lastObservedOsCursor !== null &&
        Math.hypot(osPt.x - lastObservedOsCursor.x, osPt.y - lastObservedOsCursor.y) >= 3;
      lastObservedOsCursor = { x: osPt.x, y: osPt.y };
      if (!movedSinceLastCheck) return;
      const hostBounds = host.getContentBounds();
      const viewBounds = tab.view.getBounds();
      const relX = osPt.x - hostBounds.x - viewBounds.x;
      const relY = osPt.y - hostBounds.y - viewBounds.y;
      if (relX >= 0 && relX <= viewBounds.width && relY >= 0 && relY <= viewBounds.height) {
        const effZoom = getEffectiveZoomFactor(tab);
        const cssX = relX / effZoom;
        const cssY = relY / effZoom;
        if (cssX >= 1 && cssX <= vp.width - 1 && cssY >= 1 && cssY <= vp.height - 1) {
          tab.cursor.x = Math.round(cssX);
          tab.cursor.y = Math.round(cssY);
          tab.cursor.pageSynced = true;
          syncSharedCursorFromTab(tab);
        }
      }
    } catch {
      // ignore unavailable screen coordinates
    }
  }

  /** @type {http.Server | null} */
  let rpcServer = null;
  let rpcPort = 0;
  let rpcToken = "";
  let runtimeFilePath = null;

  // Serialize mutating actions so concurrent tool calls don't tangle cursor/input events
  let actionTail = Promise.resolve();

  function getBrowserSession() {
    const sess = session.fromPartition(PARTITION_NAME);
    const cleanUa = buildCleanUserAgent(sess.getUserAgent());
    if (cleanUa && cleanUa !== sess.getUserAgent()) {
      sess.setUserAgent(cleanUa);
    }
    if (!sessionConfigured) {
      sessionConfigured = true;
      const autoAllowed = new Set([
        "clipboard-read",
        "clipboard-sanitized-write",
        "fullscreen",
        "pointerLock",
        "keyboardLock",
        "notifications",
        "storage-access",
        "top-level-storage-access",
        "window-management",
      ]);
      if (typeof sess.setPermissionRequestHandler === "function") {
        sess.setPermissionRequestHandler((_wc, permission, callback) => {
          callback(autoAllowed.has(permission));
        });
      }
      if (typeof sess.setPermissionCheckHandler === "function") {
        sess.setPermissionCheckHandler((_wc, permission) => autoAllowed.has(permission));
      }
    }
    return sess;
  }

  function resolveHostWindow() {
    const host = typeof getHostWindow === "function" ? getHostWindow() : null;
    if (!host || host.isDestroyed()) return null;
    if (attachedHostWin !== host) {
      // Host BrowserWindow changed; mark all tabs detached so layoutActiveView re-attaches only when visible.
      attachedHostWin = host;
      for (const tab of tabs.values()) {
        tab.attachedToHost = false;
      }
    }
    return host;
  }

  function getEffectiveZoomFactor(tab) {
    const userZoom = clamp(Number(tab?.userZoomFactor) || 1, 0.5, 2.5);
    const isVisibleActive = Boolean(
      tab && tab.id === activeTabId && tab.attachedToHost && viewport.visible
    );
    const baseScale = isVisibleActive ? fittedDisplay.scale : 1;
    return clamp(baseScale * userZoom, MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR);
  }

  function applyTabZoom(tab) {
    const wc = tab?.view?.webContents;
    if (!wc || wc.isDestroyed() || typeof wc.setZoomFactor !== "function") return;
    const effective = getEffectiveZoomFactor(tab);
    try {
      const current = typeof wc.getZoomFactor === "function" ? Number(wc.getZoomFactor()) : NaN;
      if (!Number.isFinite(current) || Math.abs(current - effective) > 0.0004) {
        wc.setZoomFactor(effective);
      }
    } catch {
      // ignore if webContents is mid-teardown
    }
  }

  function getTabsSummary() {
    const list = [];
    for (const tab of tabs.values()) {
      const wc = tab.view.webContents;
      const destroyed = wc.isDestroyed();
      const url = destroyed ? "" : wc.getURL() || "";
      list.push({
        id: tab.id,
        title: destroyed ? "" : wc.getTitle() || "",
        url,
        favicon: tab.favicon || "",
        is_secure: /^https:\/\//i.test(url),
        active: tab.id === activeTabId,
        loading: destroyed ? false : tab.loading || wc.isLoading(),
        can_go_back: destroyed ? false : wc.navigationHistory?.canGoBack?.() ?? wc.canGoBack(),
        can_go_forward: destroyed ? false : wc.navigationHistory?.canGoForward?.() ?? wc.canGoForward(),
        zoom_factor: destroyed ? 1 : Number(tab.userZoomFactor || 1),
      });
    }
    return list;
  }

  function getStatus() {
    const active = activeTabId ? tabs.get(activeTabId) : null;
    const scale = viewport.visible ? fittedDisplay.scale : 1;
    return {
      ok: true,
      embedded: true,
      window_open: viewport.visible,
      window_visible: viewport.visible,
      active_tab_id: activeTabId,
      tab_count: tabs.size,
      tabs: getTabsSummary(),
      cursor: active ? { x: active.cursor.x, y: active.cursor.y } : { x: 640, y: 400 },
      viewport: {
        width: logicalViewport.width,
        height: logicalViewport.height,
        display_width: viewport.visible ? fittedDisplay.width : logicalViewport.width,
        display_height: viewport.visible ? fittedDisplay.height : logicalViewport.height,
        scale: Number(scale.toFixed(4)),
      },
      ai_busy: aiBusyCount > 0,
      ai_action: aiCurrentAction,
      rpc_port: rpcPort,
    };
  }

  function broadcastChromeState() {
    const status = getStatus();
    if (typeof onStatusChanged === "function") {
      try {
        onStatusChanged(status);
      } catch {
        // ignore
      }
    }
  }

  function ensureParkingWindow() {
    if (typeof BrowserWindow !== "function") return null;
    if (parkingWin && !parkingWin.isDestroyed()) return parkingWin;
    try {
      parkingWin = new BrowserWindow({
        width: logicalViewport.width,
        height: logicalViewport.height,
        show: false,
        opacity: 0,
        skipTaskbar: true,
        focusable: false,
        frame: false,
        hasShadow: false,
        useContentSize: true,
      });
      if (typeof parkingWin.setIgnoreMouseEvents === "function") {
        parkingWin.setIgnoreMouseEvents(true);
      }
      parkingWin.on("closed", () => {
        parkingWin = null;
        for (const tab of tabs.values()) {
          tab.parkedInHidden = false;
        }
      });
      return parkingWin;
    } catch {
      parkingWin = null;
      return null;
    }
  }

  function layoutActiveView() {
    const host = resolveHostWindow();
    const canShow = Boolean(host && viewport.visible && viewport.width >= 80 && viewport.height >= 80);
    if (canShow) {
      const fitted = computeFittedViewportBounds(viewport, logicalViewport);
      fittedDisplay = {
        x: fitted.x,
        y: fitted.y,
        width: fitted.width,
        height: fitted.height,
        scale: fitted.scale,
      };
    } else {
      fittedDisplay = {
        x: 0,
        y: 0,
        width: logicalViewport.width,
        height: logicalViewport.height,
        scale: 1,
      };
    }
    const visibleBounds = {
      x: fittedDisplay.x,
      y: fittedDisplay.y,
      width: fittedDisplay.width,
      height: fittedDisplay.height,
    };
    const offscreenBounds = {
      x: 0,
      y: 0,
      width: logicalViewport.width,
      height: logicalViewport.height,
    };
    const park = tabs.size > 0 ? ensureParkingWindow() : null;
    if (park && !park.isDestroyed() && typeof park.setContentSize === "function") {
      try {
        const [pw, ph] = typeof park.getContentSize === "function" ? park.getContentSize() : [0, 0];
        if (pw !== logicalViewport.width || ph !== logicalViewport.height) {
          park.setContentSize(logicalViewport.width, logicalViewport.height);
        }
      } catch {
        // ignore
      }
    }
    for (const tab of tabs.values()) {
      const isAct = tab.id === activeTabId;
      try {
        if (isAct && canShow) {
          if (tab.parkedInHidden && park && !park.isDestroyed()) {
            try {
              park.contentView.removeChildView(tab.view);
            } catch {
              // ignore
            }
            tab.parkedInHidden = false;
          }
          if (!tab.attachedToHost) {
            host.contentView.addChildView(tab.view);
            tab.attachedToHost = true;
          }
          // Apply fitted zoom & bounds together so logical CSS width/height stays constant.
          applyTabZoom(tab);
          tab.view.setBounds(visibleBounds);
          tab.view.setVisible(true);
        } else {
          if (tab.attachedToHost && host && !host.isDestroyed()) {
            try {
              host.contentView.removeChildView(tab.view);
            } catch {
              // ignore if already removed
            }
            tab.attachedToHost = false;
          }
          if (park && !park.isDestroyed()) {
            // Park hidden/background tabs inside an invisible hidden host window so
            // Chromium retains a live Aura host and background CDP mouse/scroll actions
            // never time out when the user hides the browser or switches to Chat.
            if (!tab.parkedInHidden) {
              park.contentView.addChildView(tab.view);
              tab.parkedInHidden = true;
            }
            applyTabZoom(tab);
            tab.view.setBounds(offscreenBounds);
            tab.view.setVisible(true);
          } else {
            tab.view.setVisible(false);
            applyTabZoom(tab);
            tab.view.setBounds(offscreenBounds);
          }
        }
      } catch {
        // ignore destroyed view
      }
    }
  }

  // Sample only the current tab of this isolated browser. Never reveal or navigate it to build a wall preview.
  async function captureTabPreview(id, expectedUrl) {
    const wc = tabs.get(id)?.view.webContents;
    if (id !== activeTabId || !wc || wc.isDestroyed() || wc.getURL() !== expectedUrl) return null;
    try {
      const image = await withTimeout(wc.capturePage(undefined, { stayHidden: true }), 1800);
      if (id !== activeTabId || wc.isDestroyed() || wc.getURL() !== expectedUrl || image.isEmpty()) return null;
      const { width, height } = image.getSize();
      const ratio = Math.min(1, 960 / width, 640 / height);
      const thumb = ratio < 1 ? image.resize({ width: Math.max(1, Math.round(width * ratio)) }) : image;
      return "data:image/jpeg;base64," + thumb.toJPEG(74).toString("base64");
    } catch { return null; }
  }

  function setLogicalViewportSize(width, height) {
    const next = normalizeLogicalViewport(width, height);
    const changed = next.width !== logicalViewport.width || next.height !== logicalViewport.height;
    logicalViewport = next;
    if (changed) {
      const maxX = Math.max(1, logicalViewport.width - 1);
      const maxY = Math.max(1, logicalViewport.height - 1);
      sharedCursor.x = clamp(sharedCursor.x, 1, maxX);
      sharedCursor.y = clamp(sharedCursor.y, 1, maxY);
      for (const tab of tabs.values()) {
        tab.cursor.x = clamp(tab.cursor.x, 1, maxX);
        tab.cursor.y = clamp(tab.cursor.y, 1, maxY);
      }
    }
    layoutActiveView();
    broadcastChromeState();
    return getStatus();
  }

  function setViewport(rect) {
    if (!rect || typeof rect !== "object") {
      viewport.visible = false;
      viewport.owner = null;
      layoutActiveView();
      broadcastChromeState();
      return getStatus();
    }
    const reqOwner = rect.owner === "page" || rect.owner === "dock" ? rect.owner : null;
    const nextVisible = Boolean(rect.visible);
    // Guard against stale cleanup `{ visible: false, owner: "page" }` overriding a newly
    // mounted `{ visible: true, owner: "dock" }` during seamless page <-> dock handoff.
    if (!nextVisible && reqOwner && viewport.visible && viewport.owner && viewport.owner !== reqOwner) {
      return getStatus();
    }
    viewport.visible = nextVisible;
    if (nextVisible) {
      viewport.owner = reqOwner;
    } else if (!reqOwner || viewport.owner === reqOwner) {
      viewport.owner = null;
    }
    if (
      typeof rect.width === "number" &&
      Number.isFinite(rect.width) &&
      rect.width >= 80 &&
      typeof rect.height === "number" &&
      Number.isFinite(rect.height) &&
      rect.height >= 80
    ) {
      viewport.x = typeof rect.x === "number" && Number.isFinite(rect.x) ? Math.max(0, Math.round(rect.x)) : 0;
      viewport.y = typeof rect.y === "number" && Number.isFinite(rect.y) ? Math.max(0, Math.round(rect.y)) : 0;
      viewport.width = Math.round(rect.width);
      viewport.height = Math.round(rect.height);
    }
    // Cursor coordinates stay strictly in canonical logicalViewport space, so resizing
    // the dock or switching page <-> dock NEVER clamps or teleports the AI pointer.
    layoutActiveView();
    broadcastChromeState();
    return getStatus();
  }

  function attachContextMenu(tab) {
    const wc = tab.view.webContents;
    wc.on("context-menu", (_event, params) => {
      const host = resolveHostWindow();
      if (!host || host.isDestroyed() || !Menu) return;
      const items = [];
      if (params.linkURL && /^https?:\/\//i.test(params.linkURL)) {
        items.push(
          {
            label: "在新标签页打开链接",
            click: () => void createTab(params.linkURL, true, { background: false }),
          },
          {
            label: "复制链接地址",
            click: () => clipboard?.writeText(params.linkURL),
          },
          { type: "separator" }
        );
      }
      if (params.isEditable) {
        items.push(
          { role: "cut", enabled: Boolean(params.editFlags?.canCut) },
          { role: "copy", enabled: Boolean(params.editFlags?.canCopy) },
          { role: "paste", enabled: Boolean(params.editFlags?.canPaste) },
          { role: "selectAll", enabled: Boolean(params.editFlags?.canSelectAll) },
          { type: "separator" }
        );
      } else if (params.selectionText && params.selectionText.trim()) {
        items.push({ role: "copy" }, { type: "separator" });
      }
      items.push(
        {
          label: "后退",
          enabled: wc.navigationHistory?.canGoBack?.() ?? wc.canGoBack(),
          click: () => (wc.navigationHistory?.canGoBack?.() ? wc.navigationHistory.goBack() : wc.goBack()),
        },
        {
          label: "前进",
          enabled: wc.navigationHistory?.canGoForward?.() ?? wc.canGoForward(),
          click: () => (wc.navigationHistory?.canGoForward?.() ? wc.navigationHistory.goForward() : wc.goForward()),
        },
        {
          label: "重新加载",
          click: () => wc.reload(),
        },
        { type: "separator" },
        {
          label: "检查元素 (DevTools)",
          click: () => {
            if (!wc.isDestroyed()) {
              wc.inspectElement(params.x, params.y);
            }
          },
        }
      );
      Menu.buildFromTemplate(items).popup({ window: host });
    });
  }

  function bindCdpListeners(tab) {
    if (tab.cdpListenersBound) return;
    tab.cdpListenersBound = true;
    const wc = tab.view.webContents;
    wc.debugger.on("detach", () => {
      tab.cdpAttached = false;
      tab.cdpDomEnabled = false;
    });
    wc.debugger.on("message", (_event, method, params) => {
      if (method === "Network.requestWillBeSent") {
        const entry = {
          request_id: params.requestId,
          method: params.request?.method || "GET",
          url: params.request?.url || "",
          resource_type: params.type || "",
          status: null,
          mime_type: null,
          error: null,
          started_at: Date.now(),
          duration_ms: null,
        };
        tab.network.push(entry);
        if (tab.network.length > MAX_NETWORK_ENTRIES) {
          tab.network.splice(0, tab.network.length - MAX_NETWORK_ENTRIES);
        }
      } else if (method === "Network.responseReceived") {
        const entry = tab.network.find((e) => e.request_id === params.requestId);
        if (entry) {
          entry.status = params.response?.status ?? null;
          entry.mime_type = params.response?.mimeType ?? null;
          entry.duration_ms = Date.now() - entry.started_at;
        }
      } else if (method === "Network.loadingFailed") {
        const entry = tab.network.find((e) => e.request_id === params.requestId);
        if (entry) {
          entry.error = params.errorText || "failed";
          entry.duration_ms = Date.now() - entry.started_at;
        }
      } else if (method === "Runtime.consoleAPICalled") {
        const text = (params.args || [])
          .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ""))
          .join(" ");
        tab.console.push({
          level: params.type || "log",
          text: text.slice(0, 1000),
          ts: Date.now(),
        });
        if (tab.console.length > MAX_CONSOLE_ENTRIES) {
          tab.console.splice(0, tab.console.length - MAX_CONSOLE_ENTRIES);
        }
      } else if (method === "Runtime.exceptionThrown") {
        const details = params.exceptionDetails || {};
        const text =
          details.exception?.description ||
          details.text ||
          "Uncaught exception";
        tab.console.push({
          level: "error",
          text: String(text).slice(0, 1000),
          ts: Date.now(),
        });
        if (tab.console.length > MAX_CONSOLE_ENTRIES) {
          tab.console.splice(0, tab.console.length - MAX_CONSOLE_ENTRIES);
        }
      }
    });
  }

  function attachCdpNonBlocking(tab) {
    const wc = tab.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (tab.cdpAttached && wc.debugger.isAttached()) return;
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach("1.3");
      }
      tab.cdpAttached = true;
      bindCdpListeners(tab);
      // Enable Network/Runtime fire-and-forget with short timeouts so unloaded
      // WebContentsView instances never deadlock tab creation or navigation.
      void cdpCommand(wc.debugger, "Network.enable", {}, 2000).catch(() => {});
      void cdpCommand(wc.debugger, "Runtime.enable", {}, 2000).catch(() => {});
    } catch {
      if (wc.debugger.isAttached()) {
        tab.cdpAttached = true;
        bindCdpListeners(tab);
      }
    }
  }

  async function ensureCdp(tab, { enableDom = false } = {}) {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) throw new Error("Tab webContents was destroyed");
    if (!tab.cdpAttached || !wc.debugger.isAttached()) {
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach("1.3");
        }
        tab.cdpAttached = true;
        bindCdpListeners(tab);
        await cdpCommand(wc.debugger, "Network.enable", {}, 2000).catch(() => {});
        await cdpCommand(wc.debugger, "Runtime.enable", {}, 2000).catch(() => {});
      } catch (err) {
        if (!wc.debugger.isAttached()) {
          throw new Error(`Failed to attach Chromium debugger: ${err instanceof Error ? err.message : String(err)}`);
        }
        tab.cdpAttached = true;
        bindCdpListeners(tab);
      }
    }
    if (enableDom && !tab.cdpDomEnabled) {
      await cdpCommand(wc.debugger, "DOM.enable", {}, 3000)
        .then(() => {
          tab.cdpDomEnabled = true;
        })
        .catch(() => {});
    }
    return wc.debugger;
  }

  async function createTab(initialUrl = "about:blank", activate = true, { background = false } = {}) {
    const hostWin = resolveHostWindow();
    if (!hostWin) {
      throw new Error("Subwake main window is not ready to host the embedded browser");
    }
    const sess = getBrowserSession();
    const view = new WebContentsView({
      webPreferences: {
        session: sess,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    const id = `tab-${++tabSeq}`;
    const initW = logicalViewport.width;
    const initH = logicalViewport.height;
    const startCursorX = sharedCursor.initialized
      ? clamp(sharedCursor.x, 1, Math.max(1, initW - 1))
      : Math.round(initW * (0.36 + Math.random() * 0.28));
    const startCursorY = sharedCursor.initialized
      ? clamp(sharedCursor.y, 1, Math.max(1, initH - 1))
      : Math.round(initH * (0.3 + Math.random() * 0.3));
    const tab = {
      id,
      view,
      cursor: {
        x: startCursorX,
        y: startCursorY,
        lastAngle: sharedCursor.lastAngle,
        lastMoveAt: sharedCursor.lastMoveAt,
        buttons: 0,
        pressedButton: null,
        pageSynced: false,
      },
      cursorPaintSeq: 0,
      userZoomFactor: 1,
      network: [],
      console: [],
      cdpAttached: false,
      cdpListenersBound: false,
      cdpDomEnabled: false,
      attachedToHost: false,
      parkedInHidden: false,
      loading: false,
      favicon: "",
    };
    const wc = view.webContents;
    const cleanUa = buildCleanUserAgent(wc.getUserAgent());
    if (cleanUa) wc.setUserAgent(cleanUa);
    if (typeof wc.setVisualZoomLevelLimits === "function") {
      void Promise.resolve(wc.setVisualZoomLevelLimits(1, 1)).catch(() => {});
    }

    // Open target="_blank" / window.open links cleanly as new tabs inside the embedded browser
    wc.setWindowOpenHandler(({ url }) => {
      if (url && /^https?:/i.test(url)) {
        void createTab(url, true, { background: false });
      }
      return { action: "deny" };
    });

    // Re-enforce canonical viewport zoom across cross-origin navigations because Chromium's
    // per-origin HostZoomMap otherwise resets zoomFactor to 1.0 on new origins.
    wc.on("did-start-navigation", (_ev, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame !== false) applyTabZoom(tab);
    });
    wc.on("did-start-loading", () => {
      tab.loading = true;
      applyTabZoom(tab);
      broadcastChromeState();
    });
    wc.on("did-stop-loading", () => {
      tab.loading = false;
      applyTabZoom(tab);
      broadcastChromeState();
    });
    wc.on("dom-ready", () => {
      applyTabZoom(tab);
    });
    wc.on("did-finish-load", () => {
      applyTabZoom(tab);
    });
    wc.on("page-favicon-updated", (_ev, favicons) => {
      if (Array.isArray(favicons) && favicons.length > 0 && typeof favicons[0] === "string") {
        tab.favicon = favicons[0];
        broadcastChromeState();
      }
    });
    wc.on("page-title-updated", () => broadcastChromeState());
    wc.on("did-navigate", () => {
      tab.favicon = "";
      tab.cursor.pageSynced = false;
      tab.cursor.buttons = 0;
      tab.cursor.pressedButton = null;
      applyTabZoom(tab);
      broadcastChromeState();
    });
    wc.on("did-navigate-in-page", () => {
      applyTabZoom(tab);
      broadcastChromeState();
    });
    attachContextMenu(tab);

    view.setBounds({
      x: 0,
      y: 0,
      width: logicalViewport.width,
      height: logicalViewport.height,
    });
    view.setVisible(false);
    tabs.set(id, tab);
    if (activate || !activeTabId) {
      activeTabId = id;
    }
    layoutActiveView();
    attachCdpNonBlocking(tab);

    const targetUrl = normalizeUrl(initialUrl);
    if (targetUrl !== "about:blank") {
      if (!background && typeof onRevealRequested === "function") {
        onRevealRequested({ focus: false, mode: "auto" });
      }
      await loadTabUrl(tab, targetUrl, "domcontentloaded", 25000);
    } else {
      await withTimeout(wc.loadURL("about:blank"), 4000, "Initial blank tab load timed out").catch(() => {});
    }
    broadcastChromeState();
    return tab;
  }

  function switchTab(tabId) {
    if (!tabs.has(tabId)) {
      throw new Error(`Tab not found: ${tabId}`);
    }
    const prevTab = activeTabId ? tabs.get(activeTabId) : null;
    if (prevTab) syncSharedCursorFromTab(prevTab);
    activeTabId = tabId;
    const nextTab = tabs.get(tabId);
    if (nextTab && sharedCursor.initialized) {
      const vp = getViewportSize(nextTab);
      nextTab.cursor.x = clamp(sharedCursor.x, 1, vp.width - 1);
      nextTab.cursor.y = clamp(sharedCursor.y, 1, vp.height - 1);
      nextTab.cursor.lastAngle = sharedCursor.lastAngle;
      nextTab.cursor.lastMoveAt = sharedCursor.lastMoveAt;
      nextTab.cursor.pageSynced = false;
    }
    layoutActiveView();
    broadcastChromeState();
    return nextTab;
  }

  function closeTab(tabId) {
    const tab = tabs.get(tabId);
    if (!tab) throw new Error(`Tab not found: ${tabId}`);
    const host = resolveHostWindow();
    if (host && !host.isDestroyed() && tab.attachedToHost) {
      try {
        host.contentView.removeChildView(tab.view);
      } catch {
        // ignore
      }
      tab.attachedToHost = false;
    }
    if (parkingWin && !parkingWin.isDestroyed() && tab.parkedInHidden) {
      try {
        parkingWin.contentView.removeChildView(tab.view);
      } catch {
        // ignore
      }
      tab.parkedInHidden = false;
    }
    try {
      if (!tab.view.webContents.isDestroyed()) {
        if (tab.cdpAttached) tab.view.webContents.debugger.detach();
        tab.view.webContents.close({ waitForBeforeUnload: false });
      }
    } catch {
      // ignore
    }
    tabs.delete(tabId);
    if (activeTabId === tabId) {
      const remaining = [...tabs.keys()];
      activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
    layoutActiveView();
    broadcastChromeState();
  }

  async function resolveActiveTab(tabId, { background = false } = {}) {
    if (tabId) {
      const target = tabs.get(tabId);
      if (!target) throw new Error(`Tab not found: ${tabId}`);
      return target;
    }
    if (activeTabId && tabs.has(activeTabId)) {
      return tabs.get(activeTabId);
    }
    return createTab("about:blank", true, { background });
  }

  async function loadTabUrl(tab, url, waitUntil = "domcontentloaded", timeoutMs = 25000) {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) throw new Error("Tab webContents was destroyed");
    const deadline = Math.max(1000, Math.min(120000, Number(timeoutMs) || 25000));
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wc.removeListener("dom-ready", onDomReady);
        wc.removeListener("did-finish-load", onFinishLoad);
        wc.removeListener("did-fail-load", onFailLoad);
        wc.removeListener("did-navigate", onDidNavigate);
        wc.removeListener("destroyed", onDestroyed);
        if (err) reject(err);
        else resolve();
      };
      const onDidNavigate = () => {
        if (waitUntil === "commit") done();
      };
      const onDomReady = () => {
        if (waitUntil === "domcontentloaded") done();
      };
      const onFinishLoad = () => {
        done();
      };
      const onDestroyed = () => {
        done(new Error("Tab closed during navigation"));
      };
      const onFailLoad = (_ev, errorCode, errorDesc, validatedUrl, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return; // -3 = ERR_ABORTED (normal redirect)
        done(new Error(`Navigation failed (${errorCode} ${errorDesc}) for ${validatedUrl || url}`));
      };
      const timer = setTimeout(() => done(), deadline);
      if (typeof timer.unref === "function") timer.unref();
      wc.on("dom-ready", onDomReady);
      wc.on("did-finish-load", onFinishLoad);
      wc.on("did-fail-load", onFailLoad);
      wc.on("did-navigate", onDidNavigate);
      wc.once("destroyed", onDestroyed);
      wc.loadURL(url).catch((err) => {
        // ERR_ABORTED (-3) happens on SPA/redirect navigations; treat as non-fatal
        if (err && (err.code === "ERR_ABORTED" || err.errno === -3)) {
          done();
        } else {
          done(err);
        }
      });
    }).then(async () => {
      applyTabZoom(tab);
      if (waitUntil === "networkidle") {
        await waitForNetworkIdle(tab, Math.min(deadline, 10000));
      } else {
        await sleep(120);
      }
      applyTabZoom(tab);
    });
  }

  async function waitForNetworkIdle(tab, timeoutMs = 8000) {
    const start = Date.now();
    const quietMs = 550;
    while (Date.now() - start < timeoutMs) {
      const recent = tab.network[tab.network.length - 1];
      const inFlight = tab.network.some(
        (e) => e.status === null && e.error === null && Date.now() - e.started_at < 15000
      );
      if (!inFlight && (!recent || Date.now() - recent.started_at >= quietMs)) {
        return true;
      }
      await sleep(120);
    }
    return false;
  }

  function getViewportSize(tab) {
    const userZoom = clamp(Number(tab?.userZoomFactor) || 1, 0.5, 2.5);
    return {
      width: Math.max(320, Math.round(logicalViewport.width / userZoom)),
      height: Math.max(240, Math.round(logicalViewport.height / userZoom)),
    };
  }

  async function resolvePoint(tab, params, prefix = "") {
    const refKey = prefix ? `${prefix}_ref` : "ref";
    const selKey = prefix ? `${prefix}_selector` : "selector";
    const xKey = prefix ? `${prefix}_x` : "x";
    const yKey = prefix ? `${prefix}_y` : "y";
    const ref = params[refKey];
    const selector = params[selKey];
    const humanize = params.humanize !== false;
    if (ref || selector) {
      const inspectTarget = (scrollMode) =>
        execJs(
          tab.view.webContents,
          buildResolveTargetScript({
            ref,
            selector,
            offsetX: params.offset_x,
            offsetY: params.offset_y,
            scrollMode,
          }),
          true,
          10000
        );

      let res = await inspectTarget(humanize ? "none" : "instant");
      if (!res || !res.ok) {
        throw new Error(res?.error || `Could not locate target ${ref || selector}`);
      }

      // If target lies off-screen in humanized mode, scroll there organically via
      // momentum wheel flicks instead of teleporting scroll position instantaneously!
      if (humanize && res.in_view === false && res.viewport && Array.isArray(res.rect)) {
        const vpH = Math.max(200, res.viewport.height || getViewportSize(tab).height);
        const vpW = Math.max(240, res.viewport.width || getViewportSize(tab).width);
        const targetBandY = vpH * (0.36 + Math.random() * 0.22);
        const targetBandX = vpW * (0.38 + Math.random() * 0.24);
        const elemCenterY = res.rect[1] + res.rect[3] * 0.5;
        const elemCenterX = res.rect[0] + res.rect[2] * 0.5;
        const needDy =
          res.rect[1] < 24 || res.rect[1] + res.rect[3] > vpH - 24
            ? Math.round(elemCenterY - targetBandY)
            : 0;
        const needDx =
          res.rect[0] < 16 || res.rect[0] + res.rect[2] > vpW - 16
            ? Math.round(elemCenterX - targetBandX)
            : 0;
        if (Math.abs(needDy) >= 16 || Math.abs(needDx) >= 16) {
          await scrollAt(tab, {
            delta_x: clamp(needDx, -2400, 2400),
            delta_y: clamp(needDy, -3200, 3200),
            smooth: true,
            humanize: true,
          });
          await sleep(sampleHumanPauseMs("after_scroll"));
          const afterWheel = await inspectTarget("none");
          if (afterWheel && afterWheel.ok) {
            res = afterWheel;
          }
        }
        // Fallback for elements inside nested scrollable containers that don't respond to main wheel
        if (res.in_view === false) {
          const smoothRes = await inspectTarget("smooth");
          await sleep(240);
          const settled = await inspectTarget("none");
          if (settled && settled.ok) res = settled;
          else if (smoothRes && smoothRes.ok) res = smoothRes;
        }
      }

      const hasExplicitOffset =
        typeof params.offset_x === "number" || typeof params.offset_y === "number";
      const useNaturalLanding =
        humanize &&
        !hasExplicitOffset &&
        Array.isArray(res.rect) &&
        res.rect.length === 4;
      let targetX = res.x;
      let targetY = res.y;
      if (useNaturalLanding) {
        const picked = pickHumanPointInRect(res.rect, {
          fromX: tab.cursor.x,
          fromY: tab.cursor.y,
          viewportWidth: res.viewport?.width || getViewportSize(tab).width,
          viewportHeight: res.viewport?.height || getViewportSize(tab).height,
          tag: res.tag,
        });
        targetX = picked.x;
        targetY = picked.y;
      }
      return {
        x: targetX,
        y: targetY,
        rect: res.rect,
        tag: res.tag,
        viewport: res.viewport,
      };
    }
    if (typeof params[xKey] === "number" && typeof params[yKey] === "number") {
      const vp = getViewportSize(tab);
      return {
        x: clamp(Math.round(params[xKey]), 0, vp.width - 1),
        y: clamp(Math.round(params[yKey]), 0, vp.height - 1),
        viewport: vp,
      };
    }
    throw new Error(`Provide ${refKey}, ${selKey}, or numeric (${xKey}, ${yKey}) coordinates`);
  }

  async function paintCursor(tab, x, y, pulse = false) {
    const seq = ++tab.cursorPaintSeq;
    try {
      await execJs(tab.view.webContents, CURSOR_UPDATE_SCRIPT(seq, x, y, pulse), false, 1500);
    } catch {
      // ignore if page is mid-navigation or blank
    }
  }

  /**
   * Ensure the current page document has received at least one anchor `mouseMoved`
   * at `tab.cursor` so the first gesture after navigation/tab-switch never jumps in
   * mid-flight from an undefined pointer origin.
   */
  async function ensureCursorPageSynced(tab, dbg, modMask = 0) {
    if (tab.cursor.pageSynced) return;
    const vp = getViewportSize(tab);
    const ax = clamp(Math.round(tab.cursor.x), 0, vp.width - 1);
    const ay = clamp(Math.round(tab.cursor.y), 0, vp.height - 1);
    tab.cursor.x = ax;
    tab.cursor.y = ay;
    await cdpCommand(
      dbg,
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x: ax,
        y: ay,
        button: tab.cursor.pressedButton || undefined,
        buttons: tab.cursor.buttons || 0,
        pointerType: "mouse",
        modifiers: modMask,
      },
      3000
    );
    tab.cursor.pageSynced = true;
    void paintCursor(tab, ax, ay, false);
  }

  /**
   * Play subtle 1-2px physiological hand micro-tremor twitches while resting on a
   * target during pre-click visual fixation or hover dwell (strictly bounded inside
   * safe target interior bounds).
   */
  async function playDwellTremor(tab, dbg, durationMs, { rect = null, viewport: vpArg, modMask = 0, buttons = 0, button } = {}) {
    const dur = Math.max(0, Math.round(Number(durationMs) || 0));
    if (dur <= 0) return;
    const vp = vpArg || getViewportSize(tab);
    const twitches = buildHumanDwellTremor({
      x: tab.cursor.x,
      y: tab.cursor.y,
      durationMs: dur,
      rect,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    });
    if (twitches.length === 0) {
      await sleep(dur);
      return;
    }
    const startAt = performance.now();
    let elapsed = 0;
    for (const tw of twitches) {
      elapsed += tw.delayMs;
      await preciseWaitUntil(startAt + elapsed, 4, 0);
      await cdpCommand(
        dbg,
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          x: tw.x,
          y: tw.y,
          button: buttons ? button || tab.cursor.pressedButton || "left" : undefined,
          buttons,
          pointerType: "mouse",
          modifiers: modMask,
        },
        3000
      );
      tab.cursor.x = tw.x;
      tab.cursor.y = tw.y;
      tab.cursor.pageSynced = true;
      void paintCursor(tab, tw.x, tw.y, false);
    }
    const leftover = Math.round(startAt + dur - performance.now());
    if (leftover >= 2) await sleep(leftover);
    syncSharedCursorFromTab(tab);
  }

  /**
   * Move pointer using isolated CDP `Input.dispatchMouseEvent` along a 500 Hz
   * biomechanical human trajectory with multi-band hand jitter by default
   * (`humanize !== false`), paced with sub-millisecond hybrid waiting so Windows
   * timer granularity never causes bursting or pixel jumps.
   * Automatically maintains held button state (`buttons`) when moving after `mouse_down`.
   */
  async function moveMouse(tab, toX, toY, opts = {}) {
    const dbg = await ensureCdp(tab);
    const vp = opts.viewport || getViewportSize(tab);
    syncCursorFromRealPointer(tab, vp);
    const humanize = opts.humanize !== false;
    const pollingHz = clamp(Number(opts.polling_hz ?? opts.pollingHz) || 500, 60, 1000);
    const minEventGapMs = pollingHz >= 350 ? 1.0 : pollingHz >= 180 ? 2.0 : 3.5;
    const modifiers = normalizeModifiers(opts.modifiers);
    const modMask = cdpModifierBitmask(modifiers);
    const isHeldDrag = tab.cursor.buttons !== 0 || Boolean(opts.dragMode);
    const heldButtons = typeof opts.buttons === "number" ? opts.buttons : tab.cursor.buttons || 0;
    const heldButtonName = opts.button || tab.cursor.pressedButton || (heldButtons ? "left" : undefined);

    const now = performance.now();
    const recentAngle =
      typeof tab.cursor.lastAngle === "number" &&
      now - (tab.cursor.lastMoveAt || 0) < 1800
        ? tab.cursor.lastAngle
        : undefined;
    const targetRect = Array.isArray(opts.rect) && opts.rect.length === 4 ? opts.rect : null;
    const startX = clamp(Math.round(tab.cursor.x), 0, vp.width - 1);
    const startY = clamp(Math.round(tab.cursor.y), 0, vp.height - 1);
    tab.cursor.x = startX;
    tab.cursor.y = startY;

    const pathBuilder = isHeldDrag ? buildHumanDragPath : buildHumanMousePath;
    const pathPoints = pathBuilder({
      fromX: startX,
      fromY: startY,
      toX,
      toY,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      targetWidth: targetRect ? targetRect[2] : opts.targetWidth,
      targetHeight: targetRect ? targetRect[3] : opts.targetHeight,
      prevAngle: recentAngle,
      persona: mousePersona,
      steps: opts.steps,
      durationMs: opts.duration_ms,
      pollingHz,
      jitterFactor: opts.jitter_factor ?? opts.jitterFactor,
      humanize,
      overshoot: isHeldDrag ? false : opts.overshoot,
    });

    // Anchor pointer smoothly at `(startX, startY)` if page hasn't seen a cursor event yet
    if (
      humanize &&
      !tab.cursor.pageSynced &&
      pathPoints.length > 0 &&
      (pathPoints[0].x !== startX || pathPoints[0].y !== startY)
    ) {
      await ensureCursorPageSynced(tab, dbg, modMask);
      await preciseWaitUntil(performance.now() + Math.max(2, Math.round(1000 / pollingHz)), minEventGapMs, 0);
    }

    const t0 = performance.now();
    let scheduledMs = 0;
    let lastEventAt = 0;
    let lastPaintAt = 0;
    for (let i = 0; i < pathPoints.length; i += 1) {
      const pt = pathPoints[i];
      if (humanize && i > 0 && lastEventAt > 0) {
        await preciseWaitUntil(t0 + scheduledMs, minEventGapMs, lastEventAt);
      }
      await cdpCommand(
        dbg,
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          x: pt.x,
          y: pt.y,
          button: heldButtons ? heldButtonName : undefined,
          buttons: heldButtons,
          pointerType: "mouse",
          modifiers: modMask,
        },
        3000
      );
      lastEventAt = performance.now();
      tab.cursor.x = pt.x;
      tab.cursor.y = pt.y;
      tab.cursor.pageSynced = true;
      // Keep DOM visual cursor overlay at ~60fps so executeJavaScript never throttles 500 Hz CDP input
      const paintNow = lastEventAt;
      if (
        i === 0 ||
        i === pathPoints.length - 1 ||
        paintNow - lastPaintAt >= 16
      ) {
        lastPaintAt = paintNow;
        void paintCursor(tab, pt.x, pt.y, false);
      }
      if (pt.delayMs > 0) {
        scheduledMs += pt.delayMs;
      }
    }
    const totalDx = tab.cursor.x - startX;
    const totalDy = tab.cursor.y - startY;
    if (Math.hypot(totalDx, totalDy) > 4) {
      tab.cursor.lastAngle = Math.atan2(totalDy, totalDx);
      tab.cursor.lastMoveAt = performance.now();
    }
    syncSharedCursorFromTab(tab);
    return {
      x: tab.cursor.x,
      y: tab.cursor.y,
      steps: pathPoints.length,
      polling_hz: pollingHz,
      humanized: humanize,
    };
  }

  async function clickAt(tab, x, y, opts = {}) {
    const dbg = await ensureCdp(tab);
    const button = ["left", "right", "middle"].includes(opts.button) ? opts.button : "left";
    const cdpButtons = button === "left" ? 1 : button === "right" ? 2 : 4;
    const clickCount = clamp(Number(opts.click_count) || 1, 1, 3);
    const modifiers = normalizeModifiers(opts.modifiers);
    const modMask = cdpModifierBitmask(modifiers);
    const humanize = opts.humanize !== false;
    const targetRect = Array.isArray(opts.rect) && opts.rect.length === 4 ? opts.rect : null;
    const vp = opts.viewport || getViewportSize(tab);

    const moved = await moveMouse(tab, x, y, {
      humanize,
      duration_ms: opts.duration_ms,
      steps: opts.steps,
      polling_hz: opts.polling_hz,
      jitter_factor: opts.jitter_factor,
      overshoot: opts.overshoot,
      modifiers,
      viewport: vp,
      rect: targetRect,
    });

    const timings = humanize
      ? sampleHumanClickTimings({
          targetWidth: targetRect ? targetRect[2] : 48,
          targetHeight: targetRect ? targetRect[3] : 32,
          clickCount,
          handedness: mousePersona.handedness,
        })
      : {
          preClickMs: 0,
          presses: Array.from({ length: clickCount }, (_, idx) => ({
            holdMs: 12,
            afterMs: idx < clickCount - 1 ? 15 : 0,
            slipX: 0,
            slipY: 0,
          })),
        };

    if (timings.preClickMs > 0) {
      if (humanize) {
        await playDwellTremor(tab, dbg, timings.preClickMs, {
          rect: targetRect,
          viewport: vp,
          modMask,
        });
      } else {
        await sleep(timings.preClickMs);
      }
    }
    void paintCursor(tab, tab.cursor.x, tab.cursor.y, true);

    let clickX = tab.cursor.x;
    let clickY = tab.cursor.y;
    for (let c = 1; c <= clickCount; c += 1) {
      const press = timings.presses[c - 1];
      await cdpCommand(
        dbg,
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          x: clickX,
          y: clickY,
          button,
          buttons: cdpButtons,
          clickCount: c,
          pointerType: "mouse",
          modifiers: modMask,
        },
        4000
      );
      tab.cursor.buttons = cdpButtons;
      tab.cursor.pressedButton = button;
      tab.cursor.pageSynced = true;
      // Optional 1px natural finger micro-slip while depressing the button (only if safely inside target)
      let releaseX = clickX;
      let releaseY = clickY;
      try {
        if (humanize && (press.slipX !== 0 || press.slipY !== 0)) {
          const candX = clamp(clickX + press.slipX, 1, vp.width - 1);
          const candY = clamp(clickY + press.slipY, 1, vp.height - 1);
          const safeInRect =
            !targetRect ||
            (candX >= targetRect[0] + 3 &&
              candX <= targetRect[0] + targetRect[2] - 3 &&
              candY >= targetRect[1] + 3 &&
              candY <= targetRect[1] + targetRect[3] - 3);
          if (safeInRect) {
            await sleep(Math.max(12, Math.round(press.holdMs * 0.55)));
            await cdpCommand(
              dbg,
              "Input.dispatchMouseEvent",
              {
                type: "mouseMoved",
                x: candX,
                y: candY,
                button,
                buttons: cdpButtons,
                pointerType: "mouse",
                modifiers: modMask,
              },
              3000
            );
            releaseX = candX;
            releaseY = candY;
            tab.cursor.x = candX;
            tab.cursor.y = candY;
            void paintCursor(tab, candX, candY, false);
            await sleep(Math.max(10, press.holdMs - Math.round(press.holdMs * 0.55)));
          } else {
            await sleep(press.holdMs);
          }
        } else {
          await sleep(press.holdMs);
        }
      } finally {
        await cdpCommand(
          dbg,
          "Input.dispatchMouseEvent",
          {
            type: "mouseReleased",
            x: releaseX,
            y: releaseY,
            button,
            buttons: 0,
            clickCount: c,
            pointerType: "mouse",
            modifiers: modMask,
          },
          4000
        ).catch(() => {});
        tab.cursor.buttons = 0;
        tab.cursor.pressedButton = null;
      }
      clickX = releaseX;
      clickY = releaseY;
      syncSharedCursorFromTab(tab);
      if (press.afterMs > 0) await sleep(press.afterMs);
    }

    // Subtle organic post-click wrist-relaxation micro-drift (2-7px at 500 Hz)
    // on standalone clicks so the pointer doesn't freeze rigidly on the exact release pixel
    if (humanize && !opts.skip_relax_drift) {
      const relaxPollingHz = clamp(Number(opts.polling_hz ?? opts.pollingHz) || 500, 60, 1000);
      const relaxGapMs = relaxPollingHz >= 350 ? 1.0 : relaxPollingHz >= 180 ? 2.0 : 3.5;
      const relaxPts = buildPostClickRelaxDrift({
        x: tab.cursor.x,
        y: tab.cursor.y,
        prevAngle: tab.cursor.lastAngle,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        persona: mousePersona,
        pollingHz: relaxPollingHz,
      });
      if (relaxPts.length > 0) {
        const relaxT0 = performance.now();
        let relaxScheduled = 0;
        let relaxLastAt = 0;
        let relaxLastPaint = 0;
        for (let i = 0; i < relaxPts.length; i += 1) {
          const rpt = relaxPts[i];
          relaxScheduled += rpt.delayMs;
          await preciseWaitUntil(relaxT0 + relaxScheduled, relaxGapMs, relaxLastAt);
          await cdpCommand(
            dbg,
            "Input.dispatchMouseEvent",
            {
              type: "mouseMoved",
              x: rpt.x,
              y: rpt.y,
              buttons: 0,
              pointerType: "mouse",
              modifiers: modMask,
            },
            3000
          ).catch(() => {});
          relaxLastAt = performance.now();
          tab.cursor.x = rpt.x;
          tab.cursor.y = rpt.y;
          tab.cursor.pageSynced = true;
          if (i === relaxPts.length - 1 || relaxLastAt - relaxLastPaint >= 16) {
            relaxLastPaint = relaxLastAt;
            void paintCursor(tab, rpt.x, rpt.y, false);
          }
        }
        syncSharedCursorFromTab(tab);
      }
    }
    return { x: clickX, y: clickY, button, click_count: clickCount, humanized: humanize };
  }

  async function dragBetween(tab, from, toOrResolver, opts = {}) {
    const dbg = await ensureCdp(tab);
    const button = ["left", "right", "middle"].includes(opts.button) ? opts.button : "left";
    const cdpButtons = button === "left" ? 1 : button === "right" ? 2 : 4;
    const modifiers = normalizeModifiers(opts.modifiers);
    const modMask = cdpModifierBitmask(modifiers);
    const humanize = opts.humanize !== false;
    const vp = from.viewport || getViewportSize(tab);

    // 1. Move smoothly to drag origin
    await moveMouse(tab, from.x, from.y, {
      humanize,
      modifiers,
      viewport: vp,
      rect: from.rect,
    });
    if (humanize) {
      await sleep(Math.round(sampleLognormal(Math.random, 52, 0.3, 24, 125)));
    }

    // 2. Press mouse button via CDP Input.dispatchMouseEvent (preserves buttons bitmask for HTML5 DnD + sliders)
    void paintCursor(tab, from.x, from.y, true);
    await cdpCommand(
      dbg,
      "Input.dispatchMouseEvent",
      {
        type: "mousePressed",
        x: from.x,
        y: from.y,
        button,
        buttons: cdpButtons,
        clickCount: 1,
        pointerType: "mouse",
        modifiers: modMask,
      },
      4000
    );
    tab.cursor.buttons = cdpButtons;
    tab.cursor.pressedButton = button;
    tab.cursor.pageSynced = true;

    let dragPoints = [];
    try {
      const defaultHold = humanize
        ? Math.round(sampleLognormal(Math.random, 88, 0.28, 45, 165))
        : 15;
      const holdMs = clamp(
        typeof opts.hold_ms === "number" ? Math.round(opts.hold_ms) : defaultHold,
        10,
        1500
      );
      await sleep(holdMs);

      const to =
        typeof toOrResolver === "function" ? await toOrResolver() : toOrResolver;

      // 3. Glide along 500 Hz biomechanical human drag trajectory while holding button
      const pollingHz = clamp(Number(opts.polling_hz ?? opts.pollingHz) || 500, 60, 1000);
      const minEventGapMs = pollingHz >= 350 ? 1.0 : pollingHz >= 180 ? 2.0 : 3.5;
      dragPoints = buildHumanDragPath({
        fromX: tab.cursor.x,
        fromY: tab.cursor.y,
        toX: to.x,
        toY: to.y,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        targetWidth: Array.isArray(to.rect) ? to.rect[2] : undefined,
        targetHeight: Array.isArray(to.rect) ? to.rect[3] : undefined,
        persona: mousePersona,
        steps: opts.steps,
        durationMs: opts.duration_ms,
        pollingHz,
        jitterFactor: opts.jitter_factor ?? opts.jitterFactor,
        humanize,
      });
      const t0 = performance.now();
      let scheduledMs = 0;
      let lastEventAt = 0;
      let lastPaintAt = 0;
      for (let i = 0; i < dragPoints.length; i += 1) {
        const pt = dragPoints[i];
        if (humanize && i > 0 && lastEventAt > 0) {
          await preciseWaitUntil(t0 + scheduledMs, minEventGapMs, lastEventAt);
        }
        await cdpCommand(
          dbg,
          "Input.dispatchMouseEvent",
          {
            type: "mouseMoved",
            x: pt.x,
            y: pt.y,
            button,
            buttons: cdpButtons,
            pointerType: "mouse",
            modifiers: modMask,
          },
          4000
        );
        lastEventAt = performance.now();
        tab.cursor.x = pt.x;
        tab.cursor.y = pt.y;
        const paintNow = lastEventAt;
        if (i === 0 || i === dragPoints.length - 1 || paintNow - lastPaintAt >= 16) {
          lastPaintAt = paintNow;
          void paintCursor(tab, pt.x, pt.y, false);
        }
        if (pt.delayMs > 0) {
          scheduledMs += pt.delayMs;
        }
      }

      // 4. Pause briefly to visually confirm drop target, then release
      if (humanize) {
        await sleep(Math.round(sampleLognormal(Math.random, 68, 0.28, 32, 145)));
      }
    } finally {
      await cdpCommand(
        dbg,
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          x: tab.cursor.x,
          y: tab.cursor.y,
          button,
          buttons: 0,
          clickCount: 1,
          pointerType: "mouse",
          modifiers: modMask,
        },
        4000
      ).catch(() => {});
      tab.cursor.buttons = 0;
      tab.cursor.pressedButton = null;
    }
    tab.cursor.lastAngle = Math.atan2(tab.cursor.y - from.y, tab.cursor.x - from.x);
    tab.cursor.lastMoveAt = performance.now();
    syncSharedCursorFromTab(tab);
    void paintCursor(tab, tab.cursor.x, tab.cursor.y, true);
    return {
      from: { x: from.x, y: from.y },
      to: { x: tab.cursor.x, y: tab.cursor.y },
      steps: dragPoints.length,
      humanized: humanize,
    };
  }

  async function scrollAt(tab, params) {
    const dbg = await ensureCdp(tab);
    const vp = getViewportSize(tab);
    const humanize = params.humanize !== false;
    let x = clamp(Math.round(tab.cursor.x), 1, vp.width - 1);
    let y = clamp(Math.round(tab.cursor.y), 1, vp.height - 1);
    if (params.ref || params.selector || (typeof params.x === "number" && typeof params.y === "number")) {
      const pt = await resolvePoint(tab, params);
      await moveMouse(tab, pt.x, pt.y, {
        humanize,
        viewport: vp,
        rect: pt.rect,
      });
      x = tab.cursor.x;
      y = tab.cursor.y;
    } else if (humanize && !tab.cursor.pageSynced) {
      await ensureCursorPageSynced(tab, dbg, 0);
      await preciseWaitUntil(performance.now() + 7, 3, 0);
    }
    const deltaX = Number(params.delta_x) || 0;
    const deltaY = Number(params.delta_y ?? 520);
    const smooth = params.smooth !== false && humanize;
    const flicks = buildHumanScrollFlicks({ deltaX, deltaY, smooth });
    let totalChunks = 0;
    for (const flick of flicks) {
      const t0 = performance.now();
      let scheduledMs = 0;
      let lastEventAt = 0;
      for (let i = 0; i < flick.chunks.length; i += 1) {
        const chunk = flick.chunks[i];
        if (smooth && i > 0 && lastEventAt > 0) {
          await preciseWaitUntil(t0 + scheduledMs, 4, lastEventAt);
        }
        // CDP Input.dispatchMouseEvent mouseWheel uses positive deltaY = scroll DOWN (matches caller convention).
        await cdpCommand(
          dbg,
          "Input.dispatchMouseEvent",
          {
            type: "mouseWheel",
            x,
            y,
            deltaX: chunk.deltaX,
            deltaY: chunk.deltaY,
            pointerType: "mouse",
          },
          4000
        );
        lastEventAt = performance.now();
        totalChunks += 1;
        if (chunk.delayMs > 0) {
          scheduledMs += chunk.delayMs;
        }
      }
      if (flick.pauseAfterMs > 0) {
        // Subtle 1-3px unconscious hand micro-drift between wheel flicks
        if (smooth && (flick.driftX !== 0 || flick.driftY !== 0)) {
          const nextX = clamp(x + flick.driftX, 2, vp.width - 2);
          const nextY = clamp(y + flick.driftY, 2, vp.height - 2);
          await sleep(Math.round(flick.pauseAfterMs * 0.45));
          await cdpCommand(
            dbg,
            "Input.dispatchMouseEvent",
            {
              type: "mouseMoved",
              x: nextX,
              y: nextY,
              pointerType: "mouse",
            },
            3000
          );
          x = nextX;
          y = nextY;
          tab.cursor.x = x;
          tab.cursor.y = y;
          syncSharedCursorFromTab(tab);
          void paintCursor(tab, x, y, false);
          await sleep(Math.max(12, flick.pauseAfterMs - Math.round(flick.pauseAfterMs * 0.45)));
        } else {
          await sleep(flick.pauseAfterMs);
        }
      }
    }
    await sleep(smooth ? 55 : 20);
    return { x, y, delta_x: deltaX, delta_y: deltaY, chunks: totalChunks, flicks: flicks.length };
  }

  function parseKeyChord(rawKey, extraModifiers) {
    const s = String(rawKey || "");
    const mods = [...normalizeModifiers(extraModifiers)];
    let baseKey = s;
    if (s.includes("+") && s.length > 1) {
      const parts = s.split("+").filter(Boolean);
      if (parts.length > 1) {
        const last = parts.pop();
        mods.push(...normalizeModifiers(parts));
        baseKey = last;
      }
    }
    return { spec: resolveKeySpec(baseKey), modifiers: [...new Set(mods)] };
  }

  function resolveCdpEditCommands(key, modifiers) {
    const hasPrimary = modifiers.includes("control") || modifiers.includes("meta");
    if (!hasPrimary || modifiers.includes("alt")) return undefined;
    const shift = modifiers.includes("shift");
    const lower = String(key || "").toLowerCase();
    if (!shift && lower === "a") return ["selectAll"];
    if (!shift && lower === "c") return ["copy"];
    if (!shift && lower === "x") return ["cut"];
    if (!shift && lower === "v") return ["paste"];
    if (!shift && lower === "z") return ["undo"];
    if ((shift && lower === "z") || (!shift && lower === "y")) return ["redo"];
    return undefined;
  }

  async function dispatchKey(tab, rawKey, opts = {}) {
    const dbg = await ensureCdp(tab);
    const { spec, modifiers } = parseKeyChord(rawKey, opts.modifiers);
    const modMask = cdpModifierBitmask(modifiers);
    const repeat = clamp(Number(opts.repeat) || 1, 1, 30);
    const humanize = opts.humanize !== false;
    const explicitHold = typeof opts.hold_ms === "number" && Number.isFinite(opts.hold_ms);
    const hasCommandMod = modifiers.some((m) => m === "control" || m === "meta" || m === "alt");
    const commands = resolveCdpEditCommands(spec.key, modifiers);
    const isSpecial = !spec.text || spec.key.length > 1;

    for (let i = 0; i < repeat; i += 1) {
      const holdMs = explicitHold
        ? clamp(Math.round(opts.hold_ms), 5, 1000)
        : humanize
          ? sampleHumanKeyHoldMs({ rapid: Boolean(opts._rapid), isSpecial })
          : 18;
      const emitText = Boolean(spec.text && !hasCommandMod);
      await cdpCommand(
        dbg,
        "Input.dispatchKeyEvent",
        {
          type: emitText ? "keyDown" : "rawKeyDown",
          key: spec.key,
          code: spec.code || undefined,
          windowsVirtualKeyCode: spec.keyCode || undefined,
          nativeVirtualKeyCode: spec.keyCode || undefined,
          modifiers: modMask,
          text: emitText ? spec.text : undefined,
          unmodifiedText: emitText ? spec.text : undefined,
          commands,
        },
        4000
      );
      await sleep(holdMs);
      await cdpCommand(
        dbg,
        "Input.dispatchKeyEvent",
        {
          type: "keyUp",
          key: spec.key,
          code: spec.code || undefined,
          windowsVirtualKeyCode: spec.keyCode || undefined,
          nativeVirtualKeyCode: spec.keyCode || undefined,
          modifiers: modMask,
        },
        4000
      );
      if (i + 1 < repeat) {
        await sleep(humanize ? Math.round(sampleLognormal(Math.random, 36, 0.28, 18, 82)) : 20);
      }
    }
    return { key: spec.key, modifiers, repeat };
  }

  async function insertTextNative(tab, text) {
    const dbg = await ensureCdp(tab);
    await cdpCommand(dbg, "Input.insertText", { text: String(text || "") }, 6000);
  }

  async function focusTargetElementInTab(tab, params) {
    if (!params.ref && !params.selector) return;
    await execJs(
      tab.view.webContents,
      `(() => {
        const ref = ${JSON.stringify(params.ref || "")};
        const sel = ${JSON.stringify(params.selector || "")};
        const el = ref ? (window.__subwakeRefs && window.__subwakeRefs.get(ref)?.el) : document.querySelector(sel);
        if (el && typeof el.focus === "function") el.focus({ preventScroll: true });
      })()`,
      true,
      4000
    ).catch(() => {});
  }

  async function clearActiveEditable(tab) {
    // Select text strictly inside the tab's focused input/textarea/contentEditable so
    // host-window shortcuts (like Ctrl+A) can never touch Subwake's main UI.
    const hadContent = await execJs(
      tab.view.webContents,
      `(() => {
        const el = document.activeElement;
        if (!el) return false;
        if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
          const len = String(el.value || "").length;
          if (typeof el.select === "function") el.select();
          else if (typeof el.setSelectionRange === "function") el.setSelectionRange(0, len);
          return len > 0;
        }
        if (el.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = window.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(range); }
          return String(el.textContent || "").length > 0;
        }
        return false;
      })()`,
      true,
      4000
    ).catch(() => false);
    if (hadContent) {
      await dispatchKey(tab, "Backspace", { humanize: true, _rapid: true });
      await sleep(Math.round(sampleLognormal(Math.random, 42, 0.28, 18, 95)));
    }
  }

  async function typeText(tab, params, { defaultHumanizeTyping = true } = {}) {
    const text = String(params.text ?? "");
    const humanizeMouse = params.humanize_mouse !== false && params.humanize !== false;
    if (params.ref || params.selector || (typeof params.x === "number" && typeof params.y === "number")) {
      const pt = await resolvePoint(tab, params);
      await clickAt(tab, pt.x, pt.y, {
        humanize: humanizeMouse,
        viewport: pt.viewport,
        rect: pt.rect,
        skip_relax_drift: true,
      });
      await focusTargetElementInTab(tab, params);
      await sleep(humanizeMouse ? sampleHumanPauseMs("after_click_focus") : 25);
    }
    if (params.clear) {
      await clearActiveEditable(tab);
    }
    const humanizeTyping =
      typeof params.humanize_typing === "boolean"
        ? params.humanize_typing
        : typeof params.humanize === "boolean"
          ? params.humanize
          : defaultHumanizeTyping;

    if (!humanizeTyping || text.length > 240) {
      await insertTextNative(tab, text);
    } else {
      const delays = buildHumanTypingDelays(text, { wpm: params.wpm });
      const chars = Array.from(text);
      for (let i = 0; i < chars.length; i += 1) {
        const ch = chars[i];
        if (ch === "\n") {
          await dispatchKey(tab, "Enter", { humanize: true, _rapid: true });
        } else if (ch === "\t") {
          await dispatchKey(tab, "Tab", { humanize: true, _rapid: true });
        } else if (ch.charCodeAt(0) < 128) {
          await dispatchKey(tab, ch, { humanize: true, _rapid: true });
        } else {
          // Non-ASCII / CJK / emoji via trusted CDP Input.insertText char-by-char
          await insertTextNative(tab, ch);
        }
        if (delays[i] > 0) await sleep(delays[i]);
      }
    }
    if (params.submit || params.press_enter) {
      await sleep(humanizeMouse ? sampleHumanPauseMs("before_submit") : 30);
      await dispatchKey(tab, "Enter", { humanize: humanizeMouse });
    }
    return { chars: Array.from(text).length, humanized_typing: humanizeTyping && text.length <= 240 };
  }

  async function takeSnapshot(tab, params = {}) {
    const data = await execJs(tab.view.webContents, buildSnapshotScript(params), true, 12000);
    return {
      ...data,
      tab_id: tab.id,
      cursor: { x: tab.cursor.x, y: tab.cursor.y },
      tabs: getTabsSummary(),
    };
  }

  async function captureScreenshot(tab, params = {}) {
    const wc = tab.view.webContents;
    const format = params.format === "jpeg" ? "jpeg" : "png";
    const quality = clamp(Number(params.quality) || 82, 20, 100);
    const annotate = Boolean(params.annotate);
    let somCount = 0;
    if (annotate) {
      await execJs(wc, buildSnapshotScript({ mode: "elements", max_elements: 140 }), true, 8000).catch(() => {});
      somCount = await execJs(wc, SOM_SHOW_SCRIPT, true, 4000).catch(() => 0);
      await sleep(40);
    }
    try {
      let clip = undefined;
      if (params.clip && typeof params.clip === "object") {
        clip = {
          x: Math.max(0, Number(params.clip.x) || 0),
          y: Math.max(0, Number(params.clip.y) || 0),
          width: Math.max(1, Number(params.clip.width) || 100),
          height: Math.max(1, Number(params.clip.height) || 100),
          scale: 1,
        };
      } else if (params.ref || params.selector) {
        const pt = await resolvePoint(tab, params);
        if (pt.rect) {
          clip = {
            x: Math.max(0, pt.rect[0]),
            y: Math.max(0, pt.rect[1]),
            width: Math.max(1, pt.rect[2]),
            height: Math.max(1, pt.rect[3]),
            scale: 1,
          };
        }
      }
      const mime = format === "png" ? "image/png" : "image/jpeg";
      const vp = getViewportSize(tab);
      const effZoom = getEffectiveZoomFactor(tab);
      // When the view is zoom-scaled (e.g. sidebar dock mode), CDP `clip` can mis-crop
      // relative to the scaled surface; capture the full viewport and crop accurately in
      // bitmap space when a clip rect was requested.
      const useBitmapCrop = Boolean(clip && Math.abs(effZoom - 1) > 0.005 && nativeImage && typeof nativeImage.createFromBuffer === "function");
      try {
        const dbg = await ensureCdp(tab);
        const cdpRes = await cdpCommand(
          dbg,
          "Page.captureScreenshot",
          {
            format: useBitmapCrop ? "png" : format,
            quality: !useBitmapCrop && format === "jpeg" ? quality : undefined,
            captureBeyondViewport: Boolean(params.full_page),
            clip: useBitmapCrop ? undefined : clip,
          },
          10000
        );
        let outBase64 = cdpRes.data;
        if (useBitmapCrop && clip) {
          const fullImg = nativeImage.createFromBuffer(Buffer.from(cdpRes.data, "base64"));
          const fullSize = fullImg.getSize();
          if (fullSize.width > 0 && fullSize.height > 0) {
            const sx = fullSize.width / vp.width;
            const sy = fullSize.height / vp.height;
            const cropX = clamp(Math.round(clip.x * sx), 0, Math.max(0, fullSize.width - 1));
            const cropY = clamp(Math.round(clip.y * sy), 0, Math.max(0, fullSize.height - 1));
            const cropW = clamp(Math.round(clip.width * sx), 1, Math.max(1, fullSize.width - cropX));
            const cropH = clamp(Math.round(clip.height * sy), 1, Math.max(1, fullSize.height - cropY));
            const cropped = fullImg.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
            const croppedBuf = format === "png" ? cropped.toPNG() : cropped.toJPEG(quality);
            outBase64 = croppedBuf.toString("base64");
          }
        }
        return {
          ok: true,
          tab_id: tab.id,
          url: wc.getURL(),
          title: wc.getTitle(),
          annotated: annotate,
          som_count: somCount,
          viewport: vp,
          image: {
            format,
            mime,
            width: clip ? Math.round(clip.width) : vp.width,
            height: clip ? Math.round(clip.height) : vp.height,
            base64: outBase64,
          },
        };
      } catch {
        const img = await wc.capturePage();
        const size = img.getSize();
        const buf = format === "png" ? img.toPNG() : img.toJPEG(quality);
        return {
          ok: true,
          tab_id: tab.id,
          url: wc.getURL(),
          title: wc.getTitle(),
          annotated: annotate,
          som_count: somCount,
          viewport: vp,
          image: {
            format,
            mime,
            width: size.width,
            height: size.height,
            base64: buf.toString("base64"),
          },
        };
      }
    } finally {
      if (annotate) {
        await execJs(wc, SOM_HIDE_SCRIPT, false, 3000).catch(() => {});
      }
    }
  }

  async function waitForCondition(tab, params = {}) {
    const timeoutMs = clamp(Number(params.timeout_ms) || 15000, 100, 120000);
    if (typeof params.ms === "number" && params.ms > 0 && !params.selector && !params.text && !params.text_gone && !params.url_contains && !params.network_idle) {
      await sleep(clamp(params.ms, 10, 30000));
      return { satisfied: true, waited_ms: Math.round(params.ms) };
    }
    if (params.network_idle) {
      const ok = await waitForNetworkIdle(tab, timeoutMs);
      return { satisfied: ok, condition: "network_idle" };
    }
    const start = Date.now();
    const wc = tab.view.webContents;
    while (Date.now() - start < timeoutMs) {
      if (params.url_contains) {
        if ((wc.getURL() || "").includes(String(params.url_contains))) {
          return { satisfied: true, url: wc.getURL(), waited_ms: Date.now() - start };
        }
      } else if (params.selector) {
        const found = await execJs(
          wc,
          `Boolean(document.querySelector(${JSON.stringify(String(params.selector))}))`,
          true,
          4000
        ).catch(() => false);
        if (found) {
          return { satisfied: true, selector: params.selector, waited_ms: Date.now() - start };
        }
      } else if (params.text || params.text_gone) {
        const needle = String(params.text || params.text_gone);
        const present = await execJs(
          wc,
          `String((document.body && document.body.innerText) || "").includes(${JSON.stringify(needle)})`,
          true,
          4000
        ).catch(() => false);
        if ((params.text && present) || (params.text_gone && !present)) {
          return { satisfied: true, waited_ms: Date.now() - start };
        }
      } else if (params.load) {
        if (!wc.isLoading()) {
          return { satisfied: true, url: wc.getURL(), waited_ms: Date.now() - start };
        }
      } else {
        return { satisfied: true, waited_ms: 0 };
      }
      await sleep(150);
    }
    throw new Error(`wait_for timed out after ${timeoutMs}ms`);
  }

  async function selectOption(tab, params) {
    const wc = tab.view.webContents;
    const humanize = params.humanize !== false;
    if (humanize && (params.ref || params.selector)) {
      const pt = await resolvePoint(tab, params);
      await moveMouse(tab, pt.x, pt.y, {
        humanize: true,
        viewport: pt.viewport,
        rect: pt.rect,
      });
      await sleep(sampleHumanPauseMs("pre_press"));
    }
    const res = await execJs(
      wc,
      `(() => {
        const ref = ${JSON.stringify(params.ref || "")};
        const sel = ${JSON.stringify(params.selector || "")};
        let el = ref ? (window.__subwakeRefs && window.__subwakeRefs.get(ref)?.el) : document.querySelector(sel);
        if (!el || el.tagName !== "SELECT") return { ok: false, error: "Target is not a <select> element" };
        if (typeof el.focus === "function") el.focus({ preventScroll: true });
        const value = ${params.value !== undefined ? JSON.stringify(String(params.value)) : "null"};
        const label = ${params.label !== undefined ? JSON.stringify(String(params.label)) : "null"};
        const index = ${typeof params.index === "number" ? Math.round(params.index) : "null"};
        let matched = -1;
        for (let i = 0; i < el.options.length; i++) {
          const opt = el.options[i];
          if (index !== null && i === index) { matched = i; break; }
          if (value !== null && opt.value === value) { matched = i; break; }
          if (label !== null && (opt.text || "").trim() === label.trim()) { matched = i; break; }
        }
        if (matched < 0) return { ok: false, error: "Matching option not found" };
        el.selectedIndex = matched;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, selected_index: matched, value: el.value, label: el.options[matched].text };
      })()`,
      true,
      8000
    );
    if (!res || !res.ok) throw new Error(res?.error || "select_option failed");
    return res;
  }

  async function setInputFiles(tab, params) {
    const files = Array.isArray(params.files) ? params.files.map(String).filter(Boolean) : [];
    if (files.length === 0) throw new Error("files array is required");
    const dbg = await ensureCdp(tab, { enableDom: true });
    const evalRes = await cdpCommand(
      dbg,
      "Runtime.evaluate",
      {
        expression: `(() => {
        const ref = ${JSON.stringify(params.ref || "")};
        const sel = ${JSON.stringify(params.selector || "")};
        return ref ? (window.__subwakeRefs && window.__subwakeRefs.get(ref)?.el) : document.querySelector(sel);
      })()`,
        returnByValue: false,
      },
      6000
    );
    const objectId = evalRes?.result?.objectId;
    if (!objectId) throw new Error("File input element not found");
    const nodeRes = await cdpCommand(dbg, "DOM.requestNode", { objectId }, 6000);
    await cdpCommand(
      dbg,
      "DOM.setFileInputFiles",
      {
        nodeId: nodeRes.nodeId,
        files,
      },
      6000
    );
    return { ok: true, files_attached: files.length };
  }

  async function handleSingleAction(payload) {
    const action = String(payload?.action || "").trim().toLowerCase();
    if (!action) throw new Error("Missing `action` field");

    if (action === "status" || action === "tabs") {
      return getStatus();
    }

    if (action === "window") {
      const cmd = String(payload.operation || payload.command || "show").toLowerCase();
      if (cmd === "hide" || cmd === "minimize") {
        viewport.visible = false;
        layoutActiveView();
        if (typeof onRevealRequested === "function") {
          onRevealRequested({ hide: true });
        }
        broadcastChromeState();
        return getStatus();
      }
      if (cmd === "close") {
        for (const tid of [...tabs.keys()]) {
          closeTab(tid);
        }
        viewport.visible = false;
        if (typeof onRevealRequested === "function") {
          onRevealRequested({ hide: true });
        }
        broadcastChromeState();
        return getStatus();
      }
      if (cmd === "resize") {
        if (typeof payload.width === "number" || typeof payload.height === "number") {
          return setLogicalViewportSize(
            payload.width ?? logicalViewport.width,
            payload.height ?? logicalViewport.height
          );
        }
        return getStatus();
      }
      if (cmd === "devtools") {
        const tab = await resolveActiveTab(payload.tab_id);
        if (tab.view.webContents.isDevToolsOpened()) tab.view.webContents.closeDevTools();
        else tab.view.webContents.openDevTools({ mode: "detach" });
        return getStatus();
      }
      const host = resolveHostWindow();
      if (host && (cmd === "focus" || cmd === "show" || cmd === "restore")) {
        if (host.isMinimized()) host.restore();
        if (!host.isVisible()) host.show();
        if (cmd === "focus") host.focus();
      }
      if (typeof onRevealRequested === "function") {
        onRevealRequested({ focus: cmd === "focus", mode: cmd === "maximize" ? "page" : "auto" });
      }
      broadcastChromeState();
      return getStatus();
    }

    if (action === "devtools") {
      const tab = await resolveActiveTab(payload.tab_id);
      if (tab.view.webContents.isDevToolsOpened()) tab.view.webContents.closeDevTools();
      else tab.view.webContents.openDevTools({ mode: "detach" });
      return getStatus();
    }

    if (action === "set_viewport_size") {
      return setLogicalViewportSize(
        payload.width ?? logicalViewport.width,
        payload.height ?? logicalViewport.height
      );
    }

    if (action === "set_zoom") {
      const tab = await resolveActiveTab(payload.tab_id);
      const z = clamp(Number(payload.zoom_factor) || 1, 0.5, 2.5);
      tab.userZoomFactor = z;
      applyTabZoom(tab);
      broadcastChromeState();
      return { ok: true, zoom_factor: z };
    }

    if (action === "open_tab") {
      const tab = await createTab(payload.url || "about:blank", payload.activate !== false, {
        background: Boolean(payload.background),
      });
      const result = { ok: true, tab_id: tab.id, url: tab.view.webContents.getURL(), title: tab.view.webContents.getTitle(), tabs: getTabsSummary() };
      if (payload.include_snapshot || payload.return_snapshot) {
        result.snapshot = await takeSnapshot(tab, payload);
      }
      return result;
    }

    if (action === "switch_tab") {
      const tab = switchTab(String(payload.tab_id || ""));
      return { ok: true, tab_id: tab.id, url: tab.view.webContents.getURL(), title: tab.view.webContents.getTitle(), tabs: getTabsSummary() };
    }

    if (action === "close_tab") {
      closeTab(String(payload.tab_id || activeTabId || ""));
      return getStatus();
    }

    const tab = await resolveActiveTab(payload.tab_id, { background: Boolean(payload.background) });
    const wc = tab.view.webContents;
    const wantsSnapshot = Boolean(payload.include_snapshot ?? payload.return_snapshot);

    switch (action) {
      case "navigate": {
        const target = normalizeUrl(payload.url);
        if (!payload.background && typeof onRevealRequested === "function") {
          onRevealRequested({ focus: false, mode: "auto" });
        }
        await loadTabUrl(tab, target, payload.wait_until || "domcontentloaded", payload.timeout_ms);
        const out = { ok: true, tab_id: tab.id, url: wc.getURL(), title: wc.getTitle() };
        const shouldSnap = payload.include_snapshot !== undefined
          ? Boolean(payload.include_snapshot)
          : payload.return_snapshot !== false;
        if (shouldSnap) {
          out.snapshot = await takeSnapshot(tab, {
            mode: payload.snapshot_mode || "interactive",
            max_elements: payload.max_elements,
            max_text_chars: payload.max_text_chars ?? payload.max_chars,
          });
        }
        return out;
      }
      case "back": {
        if (wc.navigationHistory?.canGoBack?.()) wc.navigationHistory.goBack();
        else if (wc.canGoBack()) wc.goBack();
        await sleep(220);
        broadcastChromeState();
        return { ok: true, url: wc.getURL(), title: wc.getTitle() };
      }
      case "forward": {
        if (wc.navigationHistory?.canGoForward?.()) wc.navigationHistory.goForward();
        else if (wc.canGoForward()) wc.goForward();
        await sleep(220);
        broadcastChromeState();
        return { ok: true, url: wc.getURL(), title: wc.getTitle() };
      }
      case "reload": {
        if (tab.loading && payload.stop_if_loading) {
          wc.stop();
        } else if (payload.ignore_cache) {
          wc.reloadIgnoringCache();
        } else {
          wc.reload();
        }
        await sleep(280);
        broadcastChromeState();
        return { ok: true, url: wc.getURL(), title: wc.getTitle() };
      }
      case "snapshot": {
        return takeSnapshot(tab, payload);
      }
      case "screenshot": {
        return captureScreenshot(tab, payload);
      }
      case "move":
      case "hover": {
        const pt = await resolvePoint(tab, payload);
        const humanize = payload.humanize !== false;
        const moved = await moveMouse(tab, pt.x, pt.y, {
          humanize,
          duration_ms: payload.duration_ms,
          steps: payload.steps,
          polling_hz: payload.polling_hz,
          jitter_factor: payload.jitter_factor,
          overshoot: payload.overshoot,
          modifiers: payload.modifiers,
          viewport: pt.viewport,
          rect: pt.rect,
        });
        if (action === "hover" && typeof payload.hold_ms === "number" && payload.hold_ms > 0) {
          const holdMs = clamp(payload.hold_ms, 10, 5000);
          if (humanize) {
            const dbg = await ensureCdp(tab);
            await playDwellTremor(tab, dbg, holdMs, {
              rect: pt.rect,
              viewport: pt.viewport,
              modMask: cdpModifierBitmask(normalizeModifiers(payload.modifiers)),
            });
          } else {
            await sleep(holdMs);
          }
        }
        const out = { ok: true, ...moved, x: tab.cursor.x, y: tab.cursor.y };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "click":
      case "double_click":
      case "right_click": {
        const pt = await resolvePoint(tab, payload);
        const res = await clickAt(tab, pt.x, pt.y, {
          button: action === "right_click" ? "right" : payload.button || "left",
          click_count: action === "double_click" ? 2 : payload.click_count || 1,
          modifiers: payload.modifiers,
          humanize: payload.humanize !== false,
          duration_ms: payload.duration_ms,
          steps: payload.steps,
          polling_hz: payload.polling_hz,
          jitter_factor: payload.jitter_factor,
          overshoot: payload.overshoot,
          viewport: pt.viewport,
          rect: pt.rect,
        });
        await sleep(payload.humanize !== false ? sampleHumanPauseMs("post_click") : 20);
        const out = { ok: true, ...res, url: wc.getURL() };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "mouse_down":
      case "mouse_up": {
        const dbg = await ensureCdp(tab);
        const humanize = payload.humanize !== false;
        const button = ["left", "right", "middle"].includes(payload.button) ? payload.button : "left";
        const cdpButtons = button === "left" ? 1 : button === "right" ? 2 : 4;
        const modifiers = normalizeModifiers(payload.modifiers);
        const modMask = cdpModifierBitmask(modifiers);
        let x = tab.cursor.x;
        let y = tab.cursor.y;
        if (payload.ref || payload.selector || (typeof payload.x === "number" && typeof payload.y === "number")) {
          const pt = await resolvePoint(tab, payload);
          const dist = Math.hypot(pt.x - tab.cursor.x, pt.y - tab.cursor.y);
          if (humanize && dist >= 2) {
            // Never teleport cursor on mouse_down/mouse_up — smoothly glide (or drag if button is held)!
            const moved = await moveMouse(tab, pt.x, pt.y, {
              humanize: true,
              duration_ms: payload.duration_ms,
              steps: payload.steps,
              polling_hz: payload.polling_hz,
              jitter_factor: payload.jitter_factor,
              overshoot: action === "mouse_up" ? false : payload.overshoot,
              modifiers,
              viewport: pt.viewport,
              rect: pt.rect,
              dragMode: action === "mouse_up" && tab.cursor.buttons !== 0,
            });
            x = moved.x;
            y = moved.y;
            await sleep(sampleHumanPauseMs("pre_press"));
          } else {
            x = pt.x;
            y = pt.y;
            if (!tab.cursor.pageSynced || dist >= 1) {
              await cdpCommand(
                dbg,
                "Input.dispatchMouseEvent",
                {
                  type: "mouseMoved",
                  x,
                  y,
                  button: tab.cursor.buttons ? tab.cursor.pressedButton || button : undefined,
                  buttons: tab.cursor.buttons || 0,
                  pointerType: "mouse",
                  modifiers: modMask,
                },
                3000
              );
            }
            tab.cursor.x = x;
            tab.cursor.y = y;
            tab.cursor.pageSynced = true;
          }
        } else if (humanize && !tab.cursor.pageSynced) {
          await ensureCursorPageSynced(tab, dbg, modMask);
          await preciseWaitUntil(performance.now() + 7, 3, 0);
          x = tab.cursor.x;
          y = tab.cursor.y;
        }
        await cdpCommand(
          dbg,
          "Input.dispatchMouseEvent",
          {
            type: action === "mouse_down" ? "mousePressed" : "mouseReleased",
            x,
            y,
            button,
            buttons: action === "mouse_down" ? cdpButtons : 0,
            clickCount: 1,
            pointerType: "mouse",
            modifiers: modMask,
          },
          4000
        );
        if (action === "mouse_down") {
          tab.cursor.buttons |= cdpButtons;
          tab.cursor.pressedButton = button;
        } else {
          tab.cursor.buttons = 0;
          tab.cursor.pressedButton = null;
        }
        tab.cursor.pageSynced = true;
        syncSharedCursorFromTab(tab);
        void paintCursor(tab, x, y, true);
        return { ok: true, x, y, button, humanized: humanize };
      }
      case "drag": {
        const from = await resolvePoint(tab, payload, "from");
        const res = await dragBetween(
          tab,
          from,
          () => resolvePoint(tab, payload, "to"),
          payload
        );
        const out = { ok: true, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "scroll": {
        const res = await scrollAt(tab, payload);
        const out = { ok: true, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "fill": {
        const res = await typeText(
          tab,
          { clear: true, ...payload },
          { defaultHumanizeTyping: false }
        );
        const out = { ok: true, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "type": {
        const res = await typeText(tab, payload, { defaultHumanizeTyping: true });
        const out = { ok: true, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "press_key": {
        const res = await dispatchKey(tab, payload.key, payload);
        const out = { ok: true, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "select_option": {
        const res = await selectOption(tab, payload);
        const out = { ok: true, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "set_input_files": {
        return setInputFiles(tab, payload);
      }
      case "wait_for": {
        const res = await waitForCondition(tab, payload);
        const out = { ok: true, ...res };
        if (wantsSnapshot) out.snapshot = await takeSnapshot(tab, payload);
        return out;
      }
      case "eval_js": {
        const script = String(payload.expression || payload.script || "");
        if (!script.trim()) throw new Error("expression/script is required");
        const wrapped = payload.await_promise === false
          ? `(() => { ${script} })()`
          : `(async () => { return (${script}); })()`;
        let value;
        try {
          value = await execJs(wc, wrapped, true, 15000);
        } catch {
          value = await execJs(wc, `(async () => { ${script} })()`, true, 15000);
        }
        return { ok: true, result: value === undefined ? null : value };
      }
      case "network": {
        if (payload.request_id) {
          const dbg = await ensureCdp(tab);
          const bodyRes = await cdpCommand(
            dbg,
            "Network.getResponseBody",
            {
              requestId: String(payload.request_id),
            },
            6000
          );
          const body = String(bodyRes.body || "");
          return {
            ok: true,
            request_id: payload.request_id,
            base64_encoded: Boolean(bodyRes.base64Encoded),
            body: body.length > 24000 ? body.slice(0, 24000) + "\n…[truncated]" : body,
          };
        }
        const limit = clamp(Number(payload.limit) || 40, 1, MAX_NETWORK_ENTRIES);
        const filter = String(payload.url_filter || payload.filter || "").toLowerCase();
        const onlyErrors = Boolean(payload.only_errors);
        let items = tab.network;
        if (filter) items = items.filter((e) => e.url.toLowerCase().includes(filter));
        if (onlyErrors) items = items.filter((e) => e.error || (typeof e.status === "number" && e.status >= 400));
        return { ok: true, count: items.length, requests: items.slice(-limit) };
      }
      case "console": {
        const limit = clamp(Number(payload.limit) || 40, 1, MAX_CONSOLE_ENTRIES);
        const level = String(payload.level || "").toLowerCase();
        let items = tab.console;
        if (level) items = items.filter((e) => e.level === level);
        return { ok: true, count: items.length, messages: items.slice(-limit) };
      }
      case "cookies": {
        const sess = getBrowserSession();
        const op = String(payload.operation || payload.op || "get").toLowerCase();
        if (op === "get") {
          const filter = {};
          if (payload.url) filter.url = String(payload.url);
          if (payload.domain) filter.domain = String(payload.domain);
          if (payload.name) filter.name = String(payload.name);
          const list = await sess.cookies.get(filter);
          return { ok: true, cookies: list };
        }
        if (op === "set") {
          const c = payload.cookie && typeof payload.cookie === "object" ? payload.cookie : payload;
          await sess.cookies.set({
            url: normalizeUrl(c.url || payload.url || wc.getURL()),
            name: String(c.name || ""),
            value: String(c.value || ""),
            domain: c.domain ? String(c.domain) : undefined,
            path: c.path ? String(c.path) : "/",
            httpOnly: Boolean(c.httpOnly ?? c.http_only),
            secure: Boolean(c.secure),
          });
          return { ok: true };
        }
        if (op === "delete") {
          await sess.cookies.remove(normalizeUrl(payload.url || wc.getURL()), String(payload.name || ""));
          return { ok: true };
        }
        if (op === "clear") {
          await sess.clearStorageData({ storages: ["cookies"] });
          return { ok: true };
        }
        throw new Error(`Unknown cookies operation: ${op}`);
      }
      case "batch": {
        const list = Array.isArray(payload.actions) ? payload.actions : [];
        if (list.length === 0) throw new Error("batch requires non-empty `actions` array");
        if (list.length > MAX_BATCH_ACTIONS) {
          throw new Error(`batch supports at most ${MAX_BATCH_ACTIONS} actions per call`);
        }
        const stopOnError = payload.stop_on_error !== false;
        const shouldSnapBatch = payload.include_snapshot !== undefined
          ? Boolean(payload.include_snapshot)
          : payload.return_snapshot !== false;
        const batchInteractive = new Set([
          "click", "double_click", "right_click", "move", "hover",
          "mouse_down", "mouse_up", "drag", "scroll", "fill", "type",
          "press_key", "select_option",
        ]);
        const batchHumanize = payload.humanize !== false;
        const results = [];
        for (let i = 0; i < list.length; i += 1) {
          const step = list[i];
          if (!step || typeof step !== "object" || step.action === "batch") {
            throw new Error(`Invalid batch step at index ${i}`);
          }
          if (
            i > 0 &&
            batchHumanize &&
            step.humanize !== false &&
            batchInteractive.has(String(step.action || "").toLowerCase()) &&
            batchInteractive.has(String(list[i - 1]?.action || "").toLowerCase())
          ) {
            await sleep(sampleHumanPauseMs("between_batch"));
          }
          try {
            const stepResult = await handleSingleAction({
              tab_id: payload.tab_id,
              ...step,
              include_snapshot: false,
              return_snapshot: false,
            });
            results.push({ index: i, action: step.action, ok: true, result: stepResult });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            results.push({ index: i, action: step.action, ok: false, error: msg });
            if (stopOnError) {
              const snap = shouldSnapBatch
                ? await takeSnapshot(await resolveActiveTab(payload.tab_id), { mode: payload.snapshot_mode || "interactive" }).catch(() => null)
                : null;
              return { ok: false, failed_at: i, error: msg, steps: results, snapshot: snap };
            }
          }
        }
        const finalTab = await resolveActiveTab(payload.tab_id);
        const snap = shouldSnapBatch
          ? await takeSnapshot(finalTab, {
              mode: payload.snapshot_mode || "interactive",
              max_elements: payload.max_elements,
              max_text_chars: payload.max_text_chars ?? payload.max_chars,
            })
          : undefined;
        return { ok: true, steps: results, snapshot: snap };
      }
      default:
        throw new Error(`Unknown subwake_browser action: ${action}`);
    }
  }

  function runAction(payload) {
    const label = String(payload?.action || "action").trim().toLowerCase() || "action";
    // Read-only status queries bypass the serialized queue so diagnostics and UI polling
    // always return immediately even while a slow navigation or batch is running.
    if (label === "status" || label === "tabs") {
      return Promise.resolve(getStatus());
    }
    const requestedTimeout = Number(payload?.timeout_ms);
    const actionTimeoutMs =
      Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? clamp(requestedTimeout + 15000, 10000, 80000)
        : 50000;
    const task = actionTail.then(async () => {
      aiBusyCount += 1;
      aiCurrentAction = label;
      broadcastChromeState();
      try {
        return await withTimeout(
          handleSingleAction(payload),
          actionTimeoutMs,
          `Built-in browser action '${label}' timed out`
        );
      } finally {
        aiBusyCount = Math.max(0, aiBusyCount - 1);
        if (aiBusyCount === 0) aiCurrentAction = "";
        broadcastChromeState();
      }
    });
    actionTail = task.catch(() => {});
    return task;
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          reject(new Error("Request body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve(raw.trim() ? JSON.parse(raw) : {});
        } catch (err) {
          reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
        }
      });
      req.on("error", reject);
    });
  }

  async function startRpcServer() {
    if (rpcServer) return { port: rpcPort, token: rpcToken };
    rpcToken = crypto.randomBytes(32).toString("hex");
    rpcServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(getStatus()));
        return;
      }
      const auth = req.headers.authorization || "";
      const expected = `Bearer ${rpcToken}`;
      const authBuf = Buffer.from(auth);
      const expBuf = Buffer.from(expected);
      if (authBuf.length !== expBuf.length || !crypto.timingSafeEqual(authBuf, expBuf)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/action") {
        try {
          const body = await readJsonBody(req);
          const result = await runAction(body);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
    });

    await new Promise((resolve, reject) => {
      rpcServer.once("error", reject);
      rpcServer.listen(0, "127.0.0.1", () => {
        const addr = rpcServer.address();
        rpcPort = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });

    const dataDir = getDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    runtimeFilePath = path.join(dataDir, RUNTIME_FILENAME);
    const tmp = `${runtimeFilePath}.${process.pid}.tmp`;
    const meta = JSON.stringify(
      {
        version: 1,
        port: rpcPort,
        token: rpcToken,
        pid: process.pid,
        started_at: Date.now(),
      },
      null,
      2
    );
    fs.writeFileSync(tmp, meta, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, runtimeFilePath);
    return { port: rpcPort, token: rpcToken };
  }

  async function openForUser(url) {
    if (typeof onRevealRequested === "function") {
      onRevealRequested({ focus: true, mode: "user" });
    }
    if (tabs.size === 0) {
      await createTab(url || "about:blank", true, { background: false });
    } else if (url) {
      await createTab(url, true, { background: false });
    }
    return getStatus();
  }

  async function shutdown() {
    if (runtimeFilePath) {
      try {
        const raw = fs.readFileSync(runtimeFilePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed.pid === process.pid) {
          fs.unlinkSync(runtimeFilePath);
        }
      } catch {
        // ignore
      }
      runtimeFilePath = null;
    }
    if (rpcServer) {
      try {
        rpcServer.close();
      } catch {
        // ignore
      }
      rpcServer = null;
    }
    const host = attachedHostWin && !attachedHostWin.isDestroyed() ? attachedHostWin : null;
    for (const tab of tabs.values()) {
      try {
        if (host && tab.attachedToHost) host.contentView.removeChildView(tab.view);
        if (parkingWin && !parkingWin.isDestroyed() && tab.parkedInHidden) {
          parkingWin.contentView.removeChildView(tab.view);
        }
        if (!tab.view.webContents.isDestroyed()) {
          if (tab.cdpAttached) tab.view.webContents.debugger.detach();
          tab.view.webContents.close({ waitForBeforeUnload: false });
        }
      } catch {
        // ignore
      }
    }
    if (parkingWin && !parkingWin.isDestroyed()) {
      try {
        parkingWin.destroy();
      } catch {
        // ignore
      }
    }
    parkingWin = null;
    tabs.clear();
    activeTabId = null;
    attachedHostWin = null;
  }

  return {
    startRpcServer,
    captureTabPreview,
    openForUser,
    setViewport,
    setLogicalViewportSize,
    runAction,
    getStatus,
    shutdown,
  };
}

module.exports = {
  createBuiltinBrowserManager,
  computeFittedViewportBounds,
  normalizeLogicalViewport,
  normalizeUrl,
  buildCleanUserAgent,
  resolveKeySpec,
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  PARTITION_NAME,
  RUNTIME_FILENAME,
};
