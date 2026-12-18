import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "node:test";
import vm from "node:vm";
import { WINDOWS_RESERVED_DEVICE_RE } from "../electron/localPathSafety.cjs";

const main = readFileSync(new URL("../electron/main.cjs", import.meta.url), "utf8");
const preload = readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8");
const content = JSON.stringify({
  format: "subwake.followups.v1", scope: "current", exported_at: new Date().toISOString(),
  commitments: [{ title: "本机跟进" }], deliveries: [],
});

// Exercise the real preload and save handlers with a synthetic dialog, no Electron window or disk writes.
function fixture(result) {
  const dialogs = [], writes = [], handlers = new Map();
  let bridge;
  const limits = main.match(/^const MAX_(?:MARKDOWN|FOLLOWUPS)_SAVE_BYTES = .*;$/gm);
  const save = main.slice(main.indexOf("function sanitizeSaveFileName"), main.indexOf("function getAutomationsManager"));
  const ipc = main.slice(main.indexOf('ipcMain.handle("subwake:save-markdown"'), main.indexOf('ipcMain.handle("subwake:automations-list"'));
  vm.runInNewContext([...limits, save, ipc].join("\n"), {
    path, Buffer, WINDOWS_RESERVED_DEVICE_RE, mainWindow: {},
    assertTrustedSender(event) { assert.ok(event.trusted, "untrusted sender"); },
    ipcMain: { handle(channel, fn) { handlers.set(channel, fn); } },
    dialog: { showSaveDialog(_owner, options) { dialogs.push(options); return result; } },
    fs: { promises: { writeFile(...args) { writes.push(args); } } },
  });
  vm.runInNewContext(preload, { require: () => ({
    contextBridge: { exposeInMainWorld(_key, value) { bridge = value; } },
    ipcRenderer: { invoke: (channel, payload) => handlers.get(channel)({ trusted: true }, payload) },
  }) });
  return { bridge, dialogs, writes, handlers };
}

it("exports validated JSON only to the selected path and retains Markdown behavior", async () => {
  const json = fixture({ filePath: "selected.json" });
  const result = await json.bridge.saveFollowupsFile("../report.json", content);
  assert.equal(result.path, "selected.json");
  assert.equal(json.dialogs[0].defaultPath, "report.json");
  assert.equal(json.dialogs[0].filters[0].extensions.join(","), "json");
  assert.deepEqual(json.writes, [["selected.json", content, "utf8"]]);
  const md = fixture({ filePath: "selected.md" });
  await md.bridge.saveMarkdownFile("report", "# Markdown");
  assert.equal(md.dialogs[0].defaultPath, "report.md");
  assert.deepEqual(md.writes, [["selected.md", "# Markdown", "utf8"]]);
});

it("prevents writes on cancel, missing destination and unexpected extension", async () => {
  for (const choice of [{ canceled: true, filePath: "existing.json" }, {}]) {
    const { bridge, writes } = fixture(choice);
    assert.equal((await bridge.saveFollowupsFile("report", content)).canceled, true);
    assert.equal(writes.length, 0);
  }
  const { bridge, writes } = fixture({ filePath: "notes.txt" });
  await assert.rejects(bridge.saveFollowupsFile("report", content), /\.json/);
  assert.equal(writes.length, 0);
});

it("rejects malformed, oversized UTF-8, and untrusted requests before opening a dialog", async () => {
  const { bridge, handlers, dialogs, writes } = fixture({ filePath: "selected.json" });
  await assert.rejects(bridge.saveFollowupsFile("report", "{"), /JSON/);
  await assert.rejects(bridge.saveFollowupsFile("report", "{}"), /Invalid/);
  await assert.rejects(bridge.saveFollowupsFile("report", "文".repeat(6 * 1024 * 1024)), /16 MiB/);
  await assert.rejects(handlers.get("subwake:save-followups")({}, { content }), /untrusted/);
  assert.equal(dialogs.length, 0);
  assert.equal(writes.length, 0);
});
