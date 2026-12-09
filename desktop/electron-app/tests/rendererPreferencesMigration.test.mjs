import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const entry = new URL("../src/lib/migrateRendererPreferences.ts", import.meta.url);
const bundle = buildSync({ entryPoints: [fileURLToPath(entry)], write: false, format: "esm" });
const { migrateRendererPreferences } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

function storageFrom(entries) {
  const values = new Map(Object.entries(entries));
  return {
    get length() { return values.size; },
    key(i) { return Array.from(values.keys()).sort()[i] ?? null; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
    removeItem(key) { values.delete(key); },
  };
}

it("migrates known settings, session drafts and notes before rendering without replacing newer choices", () => {
  const storage = storageFrom({
    "codey-locale": "zh-CN",
    "codey-theme": "light",
    "subwake-theme": "",
    "codey-active-page": "codey",
    "codey-draft:codey-history:archived/1": "history draft",
    "codey-draft:new:quick": "queued",
    'codey:svg-notes:["abc","art.svg"]': "[]",
    "codey-unrelated": "other",
  });
  migrateRendererPreferences(() => storage);
  assert.equal(storage.getItem("subwake-locale"), "zh-CN");
  assert.equal(storage.getItem("subwake-theme"), "");
  assert.equal(storage.getItem("subwake-active-page"), "subwake");
  assert.equal(storage.getItem("subwake-draft:subwake-history:archived/1"), "history draft");
  assert.equal(storage.getItem("subwake-draft:new:quick"), "queued");
  assert.equal(storage.getItem('subwake:svg-notes:["abc","art.svg"]'), "[]");
  assert.equal(storage.getItem("subwake-unrelated"), null);
  storage.removeItem("subwake-draft:new:quick");
  migrateRendererPreferences(() => storage);
  assert.equal(storage.getItem("subwake-draft:new:quick"), null);
});

it("keeps old data when storage is unavailable and retries an interrupted migration", () => {
  migrateRendererPreferences(() => { throw new Error("access denied"); });
  const storage = storageFrom({ "codey-aside-mode": "wide", "codey-locale": "en-US" });
  const write = storage.setItem;
  storage.setItem = (key, value) => {
    if (key === "subwake-locale") throw new Error("quota exceeded");
    write(key, value);
  };
  migrateRendererPreferences(() => storage);
  assert.equal(storage.getItem("codey-locale"), "en-US");
  storage.setItem = write;
  storage.setItem("subwake-aside-mode", "normal");
  migrateRendererPreferences(() => storage);
  assert.equal(storage.getItem("subwake-aside-mode"), "normal");
  assert.equal(storage.getItem("subwake-locale"), "en-US");
});
