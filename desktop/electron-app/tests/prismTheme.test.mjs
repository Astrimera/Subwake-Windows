import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const stylesDir = path.join(appRoot, "src", "styles");
const require = createRequire(import.meta.url);
const ts = require("typescript");

function loadTsModule(relPath) {
  const fullPath = path.join(appRoot, relPath);
  const src = fs.readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const mod = { exports: {} };
  vm.runInNewContext(outputText, {
    module: mod,
    exports: mod.exports,
    require,
  });
  return mod.exports;
}

function splitTopLevelCommas(selectorList) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorList.length; i++) {
    const ch = selectorList[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      parts.push(selectorList.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(selectorList.slice(start));
  return parts.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
}

function extractCssSelectors(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = [];
  let i = 0;
  while (i < clean.length) {
    const open = clean.indexOf("{", i);
    if (open === -1) break;
    const header = clean.slice(i, open).trim();
    if (header.startsWith("@keyframes") || header.startsWith("@-webkit-keyframes")) {
      let depth = 1;
      let j = open + 1;
      while (j < clean.length && depth > 0) {
        if (clean[j] === "{") depth++;
        else if (clean[j] === "}") depth--;
        j++;
      }
      i = j;
      continue;
    }
    if (header.startsWith("@")) {
      i = open + 1;
      continue;
    }
    const close = clean.indexOf("}", open);
    if (close === -1) break;
    out.push(...splitTopLevelCommas(header));
    i = close + 1;
  }
  return out;
}

function contrastRatioWithWhite(hex) {
  const norm = hex.replace(/^#/, "");
  const r = parseInt(norm.slice(0, 2), 16) / 255;
  const g = parseInt(norm.slice(2, 4), 16) / 255;
  const b = parseInt(norm.slice(4, 6), 16) / 255;
  const lin = (n) => (n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4));
  const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return 1.05 / (lum + 0.05);
}

describe("Prism Dark & Light theme integrity", () => {
  it("matches every [data-theme=\"light\"] CSS target with [data-theme=\"prism-light\"]", () => {
    const files = fs.readdirSync(stylesDir).filter((f) => f.endsWith(".css"));
    const lightTargets = new Map();
    const prismLightTargets = new Set();

    for (const f of files) {
      if (f === "tokens.css") continue;
      const css = fs.readFileSync(path.join(stylesDir, f), "utf8");
      const selectors = extractCssSelectors(css);
      for (const s of selectors) {
        if (s.includes('[data-theme="prism-light"]')) {
          prismLightTargets.add(
            s.replace(/\[data-theme="prism-light"\]\s*/g, "").trim()
          );
        }
      }
      for (const s of selectors) {
        if (s.includes('[data-theme="light"]')) {
          const target = s.replace(/\[data-theme="light"\]\s*/g, "").trim();
          // Skip :is([data-theme="light"], [data-theme="prism-light"]) combined rules
          if (s.includes('[data-theme="prism-light"]')) continue;
          // Primary/mint CTA buttons deliberately use :not(:disabled) & :disabled in Prism
          if (target === ".cy-btn-primary" || target === ".cy-btn-mint") continue;
          if (!lightTargets.has(target)) lightTargets.set(target, []);
          lightTargets.get(target).push(f);
        }
      }
    }

    const unmatched = [];
    for (const [target, srcFiles] of lightTargets.entries()) {
      if (!prismLightTargets.has(target)) {
        unmatched.push(`${srcFiles.join(",")}: ${target}`);
      }
    }

    assert.deepEqual(
      unmatched,
      [],
      `Found [data-theme="light"] selectors missing [data-theme="prism-light"] counterparts:\n${unmatched.join("\n")}`
    );
  });

  it("overrides Dot composer pill & bubble chat header for both Prism tones in chat.css", () => {
    const chatCss = fs.readFileSync(path.join(stylesDir, "chat.css"), "utf8");

    const dotBaseIdx = chatCss.indexOf(".cy-composer-shell.is-dot {");
    const prismDotIdx = chatCss.indexOf('[data-theme="prism"] .cy-composer-shell.is-dot {');
    const prismLightDotIdx = chatCss.indexOf(
      '[data-theme="prism-light"] .cy-composer-shell.is-dot {'
    );
    const prismLightDotFocusedIdx = chatCss.indexOf(
      '[data-theme="prism-light"] .cy-composer-shell.is-dot.is-focused {'
    );
    assert.ok(dotBaseIdx > 0, "base Dot composer rule should exist");
    assert.ok(prismDotIdx > dotBaseIdx, "prism Dot composer must override base dark background");
    assert.ok(
      prismLightDotIdx > dotBaseIdx,
      "prism-light Dot composer must override base dark background"
    );
    assert.ok(
      prismLightDotFocusedIdx > dotBaseIdx,
      "prism-light focused Dot composer must override base dark background"
    );

    const bubbleHeaderBaseIdx = chatCss.indexOf(".cy-chat-bubbles .cy-chat-header {");
    const prismBubbleHeaderIdx = chatCss.indexOf(
      '[data-theme="prism"] .cy-chat-bubbles .cy-chat-header {'
    );
    const prismLightBubbleHeaderIdx = chatCss.indexOf(
      '[data-theme="prism-light"] .cy-chat-bubbles .cy-chat-header {'
    );
    assert.ok(bubbleHeaderBaseIdx > 0);
    assert.ok(prismBubbleHeaderIdx > bubbleHeaderBaseIdx);
    assert.ok(prismLightBubbleHeaderIdx > bubbleHeaderBaseIdx);

    // Ensure static cyan/pink blobs do not smother the live WebGL fluid canvas
    const prismBubblesBlock = chatCss.slice(
      chatCss.indexOf('[data-theme="prism"] .cy-chat-workspace.cy-chat-bubbles {'),
      chatCss.indexOf(".cy-chat-bubbles .cy-chat-header {")
    );
    assert.ok(
      !prismBubblesBlock.includes("radial-gradient("),
      "prism bubble workspace should not paint hardcoded radial-gradient blobs over WebGL"
    );

    // Assistant bubble hover in prism dark must preserve frosted purple glass
    const assistantHoverMatch = chatCss.match(
      /\[data-theme="prism"\]\s+\.cy-chat-bubbles\s+\.cy-msg-row:hover\s+\.cy-msg-assistant-bubble\s*\{([^}]*)\}/
    );
    assert.ok(assistantHoverMatch, "prism assistant bubble hover rule should exist");
    assert.ok(
      assistantHoverMatch[1].includes("background:"),
      "prism assistant bubble hover must set translucent background so it does not snap to #262933"
    );
  });

  it("keeps disabled primary buttons un-glowing and preserves custom accent in prism-flow.css & base.css", () => {
    const prismFlow = fs.readFileSync(path.join(stylesDir, "prism-flow.css"), "utf8");
    const baseCss = fs.readFileSync(path.join(stylesDir, "base.css"), "utf8");

    assert.ok(
      !prismFlow.match(/\[data-theme="prism(?:-light)?"\]\s+\.cy-btn-primary\s*[,{]/),
      "prism-flow.css must scope .cy-btn-primary with :not(:disabled)"
    );
    assert.ok(
      !baseCss.match(/\[data-theme="prism(?:-light)?"\]\s+\.cy-btn-primary\s*[,{]/),
      "base.css must scope .cy-btn-primary with :not(:disabled)"
    );
    assert.ok(
      prismFlow.includes('[data-accent-custom="1"][data-theme="prism"] .cy-btn-primary:not(:disabled)'),
      "prism-flow.css must preserve custom accent gradients on primary buttons"
    );
    assert.ok(
      prismFlow.includes('[data-theme="prism"] .cy-spatial-viewport'),
      "prism-flow.css must explicitly layer .cy-spatial-viewport above .cy-prism-atmosphere"
    );
  });

  it("derives WCAG-AA contrast-safe jewel stops for all Prism presets and extreme custom colors", () => {
    const { PRISM_COLOR_PRESETS, toPrismAccentStop } = loadTsModule("src/lib/prismSettings.ts");

    for (const tone of ["dark", "light"]) {
      for (const preset of PRISM_COLOR_PRESETS[tone]) {
        for (const hex of preset.colors) {
          const stop = toPrismAccentStop(hex);
          assert.match(stop, /^#[0-9a-f]{6}$/);
          const ratio = contrastRatioWithWhite(stop);
          assert.ok(
            ratio >= 4.5,
            `Preset ${tone}/${preset.id} color ${hex} -> ${stop} contrast ${ratio.toFixed(2)} < 4.5`
          );
        }
      }
    }

    for (const edgeHex of ["#ffffff", "#ffff00", "#00ff88", "#ffd1dc", "#111111", "#808080"]) {
      const stop = toPrismAccentStop(edgeHex);
      const ratio = contrastRatioWithWhite(stop);
      assert.ok(
        ratio >= 4.5,
        `Edge color ${edgeHex} -> ${stop} contrast ${ratio.toFixed(2)} < 4.5`
      );
    }
  });

  it("guards TitleBar popover against closing when opening native color pickers and collapses Settings Prism studio", () => {
    const titleBarSrc = fs.readFileSync(
      path.join(appRoot, "src", "components", "TitleBar.tsx"),
      "utf8"
    );
    const settingsSrc = fs.readFileSync(
      path.join(appRoot, "src", "components", "pages", "SettingsPage.tsx"),
      "utf8"
    );
    const shellCss = fs.readFileSync(path.join(stylesDir, "shell.css"), "utf8");

    assert.ok(
      titleBarSrc.includes('active.type === "color"'),
      "TitleBar onBlur must ignore blur while an <input type=\"color\"> inside the popover is active"
    );
    assert.ok(
      settingsSrc.includes('if (themePref !== "prism")') &&
        settingsSrc.includes("setPrismStudioExpanded(false)"),
      "SettingsPage must collapse Prism Studio when switching away from Prism theme"
    );
    assert.ok(
      shellCss.includes("max-height: calc(100vh - var(--titlebar-h) - 16px);") &&
        shellCss.includes("overflow-y: auto;"),
      "TitleBar popover must scroll safely on compact window heights"
    );
  });
});
