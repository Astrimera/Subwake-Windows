import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cacheAttachment, writeNewCopy } from "../electron/localPathSafety.cjs";

async function temp(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "subwake-attachment-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test("Open and Reveal reuse identical bytes, preserving local edits even at equal size", async t => {
  const root = await temp(t);
  const bytes = Buffer.from("0123456789");
  const open = () => cacheAttachment(root, "first", "资料 甲.版本一.txt", bytes);
  const first = await open();
  assert.equal(await open(), first);
  await writeFile(first, "1234567890");
  const [next, again, reveal] = await Promise.all([open(), open(), open()]);
  assert.notEqual(next, first);
  assert.equal(again, next);
  assert.equal(reveal, next);
  assert.equal(path.extname(next), ".txt");
  assert.equal(await readFile(first, "utf8"), "1234567890");
  assert.deepEqual(await readFile(next), bytes);
  assert.equal((await readdir(path.dirname(first))).length, 2);
  assert.notEqual(await cacheAttachment(root, "second", "资料 甲.版本一.txt", bytes), next);
});

test("Save As preserves existing files, including a concurrent save", async t => {
  const root = await temp(t);
  const target = path.join(root, "封面.png");
  const bytes = Buffer.from([0, 7, 9, 0x80, 0xff]);
  const writes = await Promise.allSettled([writeNewCopy(target, bytes), writeNewCopy(target, bytes)]);
  assert.equal(writes.filter(w => w.status === "fulfilled").length, 1);
  assert.equal(writes.find(w => w.status === "rejected").reason.code, "EEXIST");
  await assert.rejects(writeNewCopy(target, Buffer.from("other")), { code: "EEXIST" });
  assert.deepEqual(await readFile(target), bytes);
});

test("cached files stay under their own temporary directory", async t => {
  const root = await temp(t);
  const bytes = Buffer.from("xyz");
  await assert.rejects(cacheAttachment(root, "first", "../other", bytes));
  await assert.rejects(cacheAttachment(root, "..", "safe.txt", bytes));
  const folder = path.join(root, "subwake-v1-files", "first");
  await mkdir(path.join(folder, "name.txt"), { recursive: true });
  const result = await cacheAttachment(root, "first", "name.txt", bytes);
  assert.equal(path.basename(result), "name (2).txt");
  assert.deepEqual(await readFile(result), bytes);
});
