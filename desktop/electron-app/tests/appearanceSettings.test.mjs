import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

async function loadTsModule(relativePath) {
  const entry = path.resolve(APP_ROOT, relativePath);
  const result = buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node20",
  });
  const js = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(js, "utf8").toString("base64")}`;
  return import(dataUrl);
}

const {
  ACCENT_COLOR_PRESETS,
  DEFAULT_ACCENT_COLOR,
  computeAccentPalette,
} = await loadTsModule("src/lib/appearanceSettings.ts");

function parseHex(hex) {
  const s = hex.replace(/^#/, "");
  return {
    r: parseInt(s.slice(0, 2), 16),
    g: parseInt(s.slice(2, 4), 16),
    b: parseInt(s.slice(4, 6), 16),
  };
}

function luminance({ r, g, b }) {
  const lin = (c) => {
    const n = c / 255;
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(hexA, hexB) {
  const l1 = luminance(parseHex(hexA));
  const l2 = luminance(parseHex(hexB));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function saturationHsl(hex) {
  const { r, g, b } = parseHex(hex);
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  if (d === 0) return 0;
  const l = (max + min) / 2;
  return (d / (1 - Math.abs(2 * l - 1))) * 100;
}

describe("appearanceSettings custom accent color math", () => {
  it("preserves pastel blush #fff0f7 faithfully without exploding into neon magenta", () => {
    const light = computeAccentPalette("#fff0f7", "light");
    assert.equal(light.bubbleHex, "#fff0f7");
    assert.notEqual(light.fgUserBubble, "#ffffff", "pale blush bubble must use dark readable text");
    assert.ok(
      contrast(light.bubbleHex, light.fgUserBubble) >= 7.0,
      `expected strong text contrast on #fff0f7, got ${contrast(light.bubbleHex, light.fgUserBubble)}`
    );
    assert.notEqual(
      light.shadowUserBubble,
      "none",
      "pale pastel bubble on white canvas should get a delicate hairline edge"
    );
    assert.ok(
      contrast(light.accentMain, "#ffffff") >= 3.1,
      `UI accent ${light.accentMain} must stay legible on white`
    );
    assert.ok(
      saturationHsl(light.accentMain) <= 45,
      `derived UI accent ${light.accentMain} must stay soft dusty rose, not neon magenta (S=${saturationHsl(light.accentMain).toFixed(1)}%)`
    );
    // Prism stops must also remain pastel (high luminance) rather than neon magenta
    const prismHexes = light.prismCustomGrad.match(/#[0-9a-f]{6}/gi) ?? [];
    assert.equal(prismHexes.length, 3);
    for (const stop of prismHexes) {
      assert.ok(
        luminance(parseHex(stop)) > 0.8,
        `Prism gradient stop ${stop} for #fff0f7 should stay pastel`
      );
    }

    const dark = computeAccentPalette("#fff0f7", "dark");
    assert.equal(dark.bubbleHex, "#fff0f7");
    assert.equal(dark.accentMain, "#fff0f7", "pale blush already has high contrast on dark mode");
    assert.ok(contrast(dark.bubbleHex, dark.fgUserBubble) >= 7.0);
  });

  it("keeps pure neutral picks (#000000, #808080, #ffffff) strictly achromatic without red tint", () => {
    for (const neutral of ["#000000", "#444444", "#808080", "#ffffff"]) {
      for (const theme of ["light", "dark", "prism", "prism-light"]) {
        const pal = computeAccentPalette(neutral, theme);
        assert.equal(pal.bubbleHex, neutral);
        for (const key of ["bubbleHex", "bubbleHoverHex", "accentMain", "accentHover", "accentLink", "sendDisabledLight"]) {
          const rgb = parseHex(pal[key]);
          const spread = Math.max(rgb.r, rgb.g, rgb.b) - Math.min(rgb.r, rgb.g, rgb.b);
          assert.ok(
            spread <= 2,
            `${neutral} on ${theme}: ${key}=${pal[key]} leaked chromatic tint (spread=${spread})`
          );
        }
        const minContrast = neutral === "#808080" ? 3.8 : 7.0;
        assert.ok(
          contrast(pal.bubbleHex, pal.fgUserBubble) >= minContrast,
          `${neutral} on ${theme}: bubble text contrast too low (${contrast(pal.bubbleHex, pal.fgUserBubble).toFixed(2)})`
        );
      }
    }

    // Pure white on light & pure black on dark get subtle hairline separation
    assert.notEqual(computeAccentPalette("#ffffff", "light").shadowUserBubble, "none");
    assert.notEqual(computeAccentPalette("#000000", "dark").shadowUserBubble, "none");
  });

  it("honors deep custom colors like #1e293b without washing them out", () => {
    const light = computeAccentPalette("#1e293b", "light");
    assert.equal(light.bubbleHex, "#1e293b");
    assert.equal(light.accentMain, "#1e293b");
    assert.equal(light.fgUserBubble, "#ffffff");

    const dark = computeAccentPalette("#1e293b", "dark");
    assert.equal(dark.bubbleHex, "#1e293b");
    assert.equal(dark.fgUserBubble, "#ffffff");
    assert.notEqual(dark.shadowUserBubble, "none");
    assert.ok(contrast(dark.accentMain, "#10121a") >= 4.0);
  });

  it("preserves default violet and all 8 preset colors with white bubble text", () => {
    const defLight = computeAccentPalette(DEFAULT_ACCENT_COLOR, "light");
    assert.equal(defLight.isDefault, true);
    assert.equal(defLight.bubbleHex, "#9b5cf6");
    assert.equal(defLight.fgUserBubble, "#ffffff");
    assert.equal(defLight.shadowUserBubble, "none");

    const defDark = computeAccentPalette(DEFAULT_ACCENT_COLOR, "dark");
    assert.equal(defDark.bubbleHex, "#8c52eb");
    assert.equal(defDark.fgUserBubble, "#ffffff");

    for (const preset of ACCENT_COLOR_PRESETS) {
      if (preset.hex === DEFAULT_ACCENT_COLOR) continue;
      for (const theme of ["light", "dark"]) {
        const pal = computeAccentPalette(preset.hex, theme);
        assert.equal(pal.bubbleHex, preset.hex);
        assert.equal(pal.fgUserBubble, "#ffffff");
        assert.equal(pal.shadowUserBubble, "none");
      }
    }
  });
});
