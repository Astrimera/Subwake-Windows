import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/lib/historySearch.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", target: "node20",
});
const { historyProjectFilter, appendHistoryPage } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const projects = [
  { id: "long", title: "Test extended", root: "C:\\Samples\\two" },
  { id: "a", title: "Test", root: "C:\\Samples\\one" },
  { id: "b", title: "Test", root: "C:\\Samples\\one-old" },
];

describe("history search", () => {
  const match = input => historyProjectFilter(input, projects);
  it("uses the shared exact title across roots, never the first substring match", () => {
    assert.deepEqual(match("  TEST  "), { param: "Test" });
    assert.deepEqual(match("Test extended"), { param: "long" });
    assert.deepEqual(match("  "), {});
  });
  it("prefers exact paths and IDs and normalizes Windows separators and case", () => {
    assert.deepEqual(match("c:/samples/ONE/"), { param: "a" });
    assert.deepEqual(match("b"), { param: "b" });
    assert.deepEqual(match("one-old"), { param: "b" });
    assert.deepEqual(historyProjectFilter("/SRC", [
      { id: "1", title: "lower", root: "/src" },
      { id: "2", title: "upper", root: "/SRC" },
    ]), { param: "2" });
  });
  it("offers a choice on ambiguous fragments and forwards unknown filters", () => {
    assert.deepEqual(match("Te"), { choices: projects });
    assert.deepEqual(match("one"), { choices: projects.slice(1) });
    assert.deepEqual(match("unknown"), { param: "unknown" });
  });
  it("keeps cursor order and refreshes overlapping rows in place", () => {
    const pinned = { id: "first", updated_at: 1, pinned: true };
    const recent = { id: "second", updated_at: 999 };
    const refresh = { ...recent, unread: 2 };
    const older = { id: "third", updated_at: 20 };
    assert.deepEqual(appendHistoryPage([pinned, recent], [refresh, older]), [pinned, refresh, older]);
  });
});
