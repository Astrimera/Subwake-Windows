import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/lib/quickChatIndex.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const { quickChatIndex, quickChatSections } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);

const project = { id: "local", label: "Work", cwd: "F:\\Projects\\Work" };
const worker = { id: "desktop-1", name: "Desktop" };
const remote = {
  key: "desktop-1|abc",
  worker,
  session: { title: "Remote", busy: true },
  project: "root1",
  projectName: "Work",
  root: "f:/projects/work/",
  updated: 1700000003000,
};
const host = {
  worker,
  projects: new Map([["root1", { name: "Work", roots: [remote.root] }]]),
  rows: [remote],
};
const local = { id: "a", title: "Draft", project_id: "local", updated: 1700000001 };
const loose = { id: "b", title: "Unassigned", updated: 1700000002 };
const filters = { query: "", project: "", archived: false };
const opts = { filtered: false, projectsClosed: false, allProjects: false };
const ids = (items) => items.map((s) => s.id);

describe("Quick chat navigation", () => {
  it("orders seconds and milliseconds together and merges equivalent Windows project roots", () => {
    const index = quickChatIndex([local, loose], [project], [host], {}, filters);
    assert.deepEqual(ids(index.items), ["linked:desktop-1|abc", "b", "a"]);
    assert.equal(index.groups.size, 1);
    assert.deepEqual(ids(index.groups.get("local").sessions), ["linked:desktop-1|abc", "a"]);
    assert.equal(index.counts.get(worker.id), 1);
    assert.deepEqual(ids(quickChatSections(index, {}, { local: true }, opts).recent), ["b"]);
    assert.equal(quickChatSections(index, {}, { local: true }, { ...opts, projectsClosed: true }).recent.length, 3);
  });

  it("uses a single linked session, preserves local renames, pins and live status, and counts local CLI sessions", () => {
    const linked = { ...host, rows: [{ ...remote, local: local.id }] };
    const external = { ...loose, acp_worker_id: "cli-1" };
    const index = quickChatIndex([local, external], [project], [linked], { [remote.key]: true }, filters);
    assert.deepEqual(ids(index.items), ["a", "b"]);
    assert.equal(index.items[0].title, local.title);
    assert.equal(index.items[0].running, true);
    assert.equal(index.counts.get(worker.id), 1);
    assert.equal(index.counts.get("cli-1"), 1);
    const sections = quickChatSections(index, {}, {}, opts);
    assert.deepEqual(ids(sections.pinned), ["a"]);
    assert.deepEqual(ids(sections.recent), ["b"]);
    assert.equal(local.updated, 1700000001);
  });

  it("keeps projects from separate sources distinct and includes empty folders", () => {
    const second = { ...worker, id: "desktop-2" };
    const other = {
      worker: second,
      rows: [{ ...remote, key: "b", worker: second }],
      projects: new Map([...host.projects, ["extra", { name: "Empty", roots: [] }]]),
    };
    const index = quickChatIndex([], [], [host, other], {}, filters);
    assert.equal(index.groups.size, 3);
    assert.equal(index.groups.get("desktop-2|extra").sessions.length, 0);
    const filtered = quickChatIndex([], [], [host, other], {}, { ...filters, host: second.id });
    assert.deepEqual(ids(filtered.items), ["linked:b"]);
    assert.equal(quickChatIndex([], [], [host], {}, { ...filters, query: "unknown" }).items.length, 0);
  });

  it("flattens matches without losing pinned, archived or unassigned filters", () => {
    const sessions = [
      local,
      { ...loose, pinned: true },
      { ...loose, id: "c", archived: true },
      { ...local, id: "d", chat_kind: "agent" },
      { ...local, id: "e", is_responsibility: true },
    ];
    const index = quickChatIndex(sessions, [], [], {}, { ...filters, project: "__standalone__" });
    assert.deepEqual(ids(index.items), ["b"]);
    assert.deepEqual(ids(quickChatSections(index, {}, {}, { ...opts, filtered: true }).recent), ["b"]);
    assert.deepEqual(ids(quickChatIndex(sessions, [], [], {}, { ...filters, archived: true }).items), ["c"]);
    assert.deepEqual(ids(quickChatIndex(sessions, [], [], {}, { ...filters, project: "local" }).items), ["a"]);
  });

  it("keeps pinned roots visible and keeps hidden project chats in Recents", () => {
    const sessions = Array.from({ length: 10 }, (_, i) => ({
      id: String(i),
      project_id: "p" + i,
      updated: 100 - i,
    }));
    const index = quickChatIndex(sessions, [], [], {}, filters);
    const compact = quickChatSections(index, { p9: true }, { p8: true }, opts);
    assert.equal(compact.folders[0][0], "p9");
    assert.equal(compact.hidden, 4);
    assert.ok(ids(compact.recent).includes("8"));
    const all = quickChatSections(index, {}, { p8: true }, { ...opts, allProjects: true });
    assert.equal(all.folders.length, 10);
    assert.equal(all.recent.length, 9);
  });
});
