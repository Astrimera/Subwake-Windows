import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: 'export * from "./memoryPreferences"; export { workApi } from "./responsibilities";',
    resolveDir: fileURLToPath(new URL("../src/lib", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", platform: "node",
});
const { episodeArchive, memoryChanged, memoryConflict, memoryDateTime, memoryDraft, visibleMemory, workApi } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const fields = {
  kind: "preference", text: "Summarize in Chinese", project_id: null, responsibility_id: null,
  source: "User preference via Subwake", source_chat_id: "top", source_run_id: "fixture",
  expires_at: 300, scope_chat_id: null,
};
const record = {
  ...fields, agent_key: "language", id: "p1", authority: "direct", revision: 3, source_message_seq: 42,
  created_at: 197, updated_at: 280,
};
function capture(t) {
  const calls = [];
  const previous = globalThis.window;
  globalThis.window = { subwake: { v1Request(method, path, body) { calls.push({ method, path, body }); return {}; } } };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  return calls;
}

it("sends a memory correction and forget against the revision that was opened, omitting server provenance", async t => {
  const calls = capture(t);
  const draft = memoryDraft(record, true);
  assert.deepEqual(draft, { ...fields, agent_key: "language" });
  assert.equal(memoryDraft({ ...record, agent_key: "" }, true).agent_key, null);
  assert.equal("agent_key" in memoryDraft({ ...record, kind: "procedure" }, true), false);
  await workApi.editMemory(record.id, { ...draft, text: "中文要点" }, record.revision);
  await workApi.forget(record.id, record.revision);
  assert.deepEqual(calls, [
    { method: "PUT", path: "/work-memories/p1", body: { ...draft, text: "中文要点", expected_revision: 3 } },
    { method: "DELETE", path: "/work-memories/p1?expected_revision=3", body: undefined },
  ]);
});

it("checks revisions after refresh even if text and timestamp match, and distinguishes key conflicts", () => {
  assert.equal(memoryChanged(record, { ...record }, true), false);
  assert.equal(memoryChanged(record, { ...record, revision: 4 }, true), true);
  assert.equal(memoryChanged(record, { ...record, id: "p2" }, true), true);
  assert.equal(memoryChanged(record, undefined, true), true);
  assert.equal(memoryChanged({ ...record, revision: undefined }, { ...record, revision: undefined }, true), true);
  assert.equal(memoryChanged(record, { ...record, updated_at: 281 }, false), true);
  assert.equal(memoryConflict("409 memory key already exists in this scope"), "key");
  assert.equal(memoryConflict("memory revision changed; reload before editing"), "revision");
  assert.equal(memoryConflict("episode changed; reload before editing"), "revision");
  assert.equal(memoryConflict("backend unavailable"), undefined);
});

it("filters by expiry boundary, scope, source and key; renders local wall time", () => {
  assert.equal(visibleMemory(record, "active", "ATLAS", "Project · Atlas", 299), true);
  assert.equal(visibleMemory(record, "active", "", "", 300), false);
  assert.equal(visibleMemory(record, "expired", "LANGUAGE", "", 300), true);
  assert.equal(visibleMemory(record, "all", "Subwake", "", 301), true);
  assert.equal(visibleMemory(record, "all", "unrelated", "", 301), false);
  assert.equal(visibleMemory({ ...record, expires_at: null }, "expired", "", "", 301), false);
  assert.equal(memoryDateTime(new Date(2026, 6, 7, 18, 30).getTime()), "2026-07-07T18:30");
  assert.equal(memoryDateTime(null), "");
});

it("guards episode edits, lifecycle changes and deletion with the original update time", async t => {
  const calls = capture(t);
  await workApi.updateEpisode("ep-1", { summary: "修订内容" }, 310);
  await workApi.updateEpisode("ep-1", { status: "resolved" }, 311);
  await workApi.deleteEpisode("ep-1", 312);
  assert.deepEqual(calls, [
    { method: "PATCH", path: "/memory/episodes/ep-1", body: { summary: "修订内容", expected_updated_at: 310 } },
    { method: "PATCH", path: "/memory/episodes/ep-1", body: { status: "resolved", expected_updated_at: 311 } },
    { method: "DELETE", path: "/memory/episodes/ep-1?expected_updated_at=312", body: undefined },
  ]);
});

it("reaches older episodes by stable page size, deduplicates moved records and stops superseded reads", async t => {
  const calls = capture(t);
  globalThis.window.subwake.v1Request = (method, path) => {
    calls.push(path);
    const offset = Number(new URL(path, "http://localhost").searchParams.get("offset") || 0);
    return {
      health: { active_episodes: 100, resolved_episodes: 104 },
      episodes: Array.from({ length: Math.min(100, 204 - offset) }, (_, index) =>
        ({ id: String(offset && !index ? offset - 1 : offset + index), updated_at: offset + 1 })),
    };
  };
  const first = await episodeArchive(1, () => true);
  assert.equal(first.episodes.length, 100);
  const all = await episodeArchive(3, () => true);
  assert.equal(all.episodes.length, 202);
  assert.equal(all.episodes.find(row => row.id === "99").updated_at, 101);
  assert.equal(all.episodes.at(-1).id, "203");
  assert.deepEqual(calls, [
    "/memory/episodes?chat_id=top&limit=100",
    "/memory/episodes?chat_id=top&limit=100",
    "/memory/episodes?chat_id=top&limit=100&offset=100",
    "/memory/episodes?chat_id=top&limit=100&offset=200",
  ]);
  await episodeArchive(4, () => false);
  assert.equal(calls.length, 5);
});

it("keeps all new query parameters and fields out of requests to older backends", async t => {
  const calls = capture(t);
  const draft = memoryDraft(record, false);
  await workApi.remember("n1", draft);
  await workApi.editMemory(record.id, draft);
  await workApi.forget(record.id);
  await workApi.updateEpisode("ep-1", { status: "active" });
  await workApi.deleteEpisode("ep-1");
  assert.deepEqual(calls, [
    { method: "POST", path: "/work-memories", body: { request_id: "n1", memory: fields } },
    { method: "PUT", path: "/work-memories/p1", body: fields },
    { method: "DELETE", path: "/work-memories/p1", body: undefined },
    { method: "PATCH", path: "/memory/episodes/ep-1", body: { status: "active" } },
    { method: "DELETE", path: "/memory/episodes/ep-1", body: undefined },
  ]);
});
