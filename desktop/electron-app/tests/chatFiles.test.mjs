import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const {
  classifyExtension,
  inspectLocalPaths,
  previewLocalFile,
} = require(path.join(appRoot, "electron", "chatFileInspector.cjs"));

describe("electron/chatFileInspector.cjs", () => {
  it("inspects folders, nested children, images, and missing or unsafe paths safely", async (t) => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "subwake-chatfiles-"));
    t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));

    const mapsDir = path.join(tmp, "Maps");
    await fs.promises.mkdir(mapsDir);
    // Minimal 1x1 PNG header bytes
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const mapImg = path.join(mapsDir, "World Map.png");
    await fs.promises.writeFile(mapImg, pngBytes);
    const docFile = path.join(tmp, "Lucas PAN - Reflection Guide.docx");
    await fs.promises.writeFile(docFile, Buffer.from("PK\x03\x04dummy-docx"));
    const qgzFile = path.join(tmp, "Shanghai - UTM 51N.qgz");
    await fs.promises.writeFile(qgzFile, Buffer.from("qgz-binary"));
    const missingFile = path.join(tmp, "not-found.pdf");

    const results = await inspectLocalPaths(
      [tmp, mapImg, missingFile, "\\\\server\\share\\evil.txt", "C:\\tmp\\CON.txt"],
      { includeThumbnails: true, includeChildren: true }
    );

    assert.equal(results.length, 5);
    // Folder inspected with sorted children (Maps first, then files)
    assert.equal(results[0].exists, true);
    assert.equal(results[0].isDir, true);
    assert.equal(results[0].category, "folder");
    assert.equal(results[0].childCount, 3);
    assert.equal(results[0].dirCount, 1);
    assert.equal(results[0].fileCount, 2);
    assert.equal(results[0].children[0].name, "Maps");
    assert.equal(results[0].children[0].isDir, true);
    assert.equal(results[0].children[0].childCount, 1);
    assert.equal(results[0].children[1].name, "Lucas PAN - Reflection Guide.docx");
    assert.equal(results[0].children[1].category, "document");

    // Image thumbnail generated via bounded fallback
    assert.equal(results[1].exists, true);
    assert.equal(results[1].category, "image");
    assert.ok(results[1].thumbnailUrl?.startsWith("data:image/png;base64,"));

    // Missing & unsafe paths never throw and report exists=false
    assert.equal(results[2].exists, false);
    assert.equal(results[3].exists, false);
    if (process.platform === "win32") {
      assert.equal(results[4].exists, false);
    }
  });

  it("previews text, code, svg, and raster images while marking binary files non-previewable", async (t) => {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "subwake-preview-"));
    t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));

    const mdPath = path.join(tmp, "notes.md");
    await fs.promises.writeFile(mdPath, "# Hello\nWorld\n", "utf8");
    const svgPath = path.join(tmp, "diagram.svg");
    await fs.promises.writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf8");
    const binPath = path.join(tmp, "archive.zip");
    await fs.promises.writeFile(binPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]));

    const mdPreview = await previewLocalFile(mdPath);
    assert.equal(mdPreview.previewable, true);
    assert.equal(mdPreview.text, "# Hello\nWorld\n");
    assert.equal(mdPreview.mime, "text/markdown");

    const svgPreview = await previewLocalFile(svgPath);
    assert.equal(svgPreview.previewable, true);
    assert.equal(svgPreview.mime, "image/svg+xml");
    assert.ok(svgPreview.text?.includes("<svg"));

    const binPreview = await previewLocalFile(binPath);
    assert.equal(binPreview.previewable, false);
    assert.equal(binPreview.text, undefined);
  });

  it("classifies file extensions accurately", () => {
    assert.equal(classifyExtension("docx", "a.docx", false), "document");
    assert.equal(classifyExtension("pdf", "a.pdf", false), "pdf");
    assert.equal(classifyExtension("xlsx", "a.xlsx", false), "spreadsheet");
    assert.equal(classifyExtension("zip", "a.zip", false), "archive");
    assert.equal(classifyExtension("jpg", "map.jpg", false), "image");
    assert.equal(classifyExtension("rs", "main.rs", false), "code");
    assert.equal(classifyExtension("", "Maps", true), "folder");
  });
});

describe("chat file IPC contract", () => {
  it("registers inspect, preview, and drag handlers guarded by assertTrustedSender in main.cjs and exposes them in preload.cjs", () => {
    const mainSrc = fs.readFileSync(path.join(appRoot, "electron", "main.cjs"), "utf8");
    const preloadSrc = fs.readFileSync(path.join(appRoot, "electron", "preload.cjs"), "utf8");

    for (const channel of [
      "subwake:inspect-local-paths",
      "subwake:preview-local-file",
      "subwake:start-file-drag",
    ]) {
      const idx = mainSrc.indexOf(`"${channel}"`);
      assert.ok(idx >= 0, `main.cjs missing channel ${channel}`);
      const slice = mainSrc.slice(idx, idx + 320);
      assert.ok(
        slice.includes("assertTrustedSender(event)"),
        `main.cjs channel ${channel} must call assertTrustedSender(event)`
      );
      assert.ok(preloadSrc.includes(`"${channel}"`), `preload.cjs missing channel ${channel}`);
    }

    assert.ok(
      preloadSrc.includes("webUtils") && preloadSrc.includes("webUtils.getPathForFile"),
      "preload.cjs must expose webUtils.getPathForFile for Electron 32+ drag-and-drop"
    );
  });
});
