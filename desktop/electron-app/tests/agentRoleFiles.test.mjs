import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import helpers from "../electron/agentRoleFiles.cjs";

const { writeRoleFile, removeRoleFile } = helpers;
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "subwake-toml-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, file: join(root, "first.toml"), second: join(root, "second.toml") };
}

it("creates a role once even when two windows submit the same name", async t => {
  const { root, file } = await fixture(t);
  const created = await Promise.allSettled(["first", "second"].map(text => writeRoleFile(file, text)));
  assert.equal(created[0].status, "fulfilled");
  assert.match(created[1].reason.message, /ROLE_FILE_EXISTS/);
  assert.equal(await readFile(file, "utf8"), "first");
  const baseline = created[0].value;
  const edited = await Promise.allSettled(["v1", "v2"].map(text => writeRoleFile(file, text, baseline)));
  assert.equal(edited[0].status, "fulfilled");
  assert.match(edited[1].reason.message, /ROLE_FILE_CHANGED/);
  assert.equal(await readFile(file, "utf8"), "v1");
  assert.deepEqual(await readdir(root), ["first.toml"]);
});

it("checks file identity and outside changes on save and delete", async t => {
  const { file, second } = await fixture(t);
  const firstRev = await writeRoleFile(file, "same");
  const secondRev = await writeRoleFile(second, "same");
  await assert.rejects(() => writeRoleFile(second, "other", firstRev), /ROLE_FILE_CHANGED/);
  await assert.rejects(() => removeRoleFile(file, secondRev), /ROLE_FILE_CHANGED/);
  await writeFile(file, "external");
  await assert.rejects(() => removeRoleFile(file, firstRev), /ROLE_FILE_CHANGED/);
  await assert.rejects(() => writeRoleFile(file, "other", firstRev), /ROLE_FILE_CHANGED/);
  assert.equal(await readFile(file, "utf8"), "external");
  await removeRoleFile(second, secondRev);
  await assert.rejects(() => writeRoleFile(second, "other", secondRev), /ROLE_FILE_CHANGED/);
  await assert.rejects(() => readFile(second), { code: "ENOENT" });
});
