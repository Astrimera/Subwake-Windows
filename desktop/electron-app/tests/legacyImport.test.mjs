import { it } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const result = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/lib/legacyImport.ts", import.meta.url))],
  bundle: true, format: "esm", write: false,
});
const { hasImportableEntries, legacyRowText, legacyStatusMeta } = await import(
  "data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64")
);

it("legacy project and model duplicates have the same localized receipt and cannot be re-imported", () => {
  const rows = ["already_registered", "already_imported", "requires_configuration", "skipped", "unknown"].map(status => ({ status }));
  assert.equal(legacyStatusMeta(rows[0].status).label, "v1.legacyStatusReused");
  assert.deepEqual(legacyStatusMeta(rows[0].status), legacyStatusMeta(rows[1].status));
  assert.equal(hasImportableEntries(rows), false);
  assert.equal(hasImportableEntries([]), false);
  assert.equal(hasImportableEntries([...rows, { status: "ready" }]), true);
});

it("only translates validation receipts and preserves valid project names and paths", () => {
  const row = { name: "entry 2", detail: "legacy model URL is invalid", status: "requires_configuration" };
  const tr = (k, v) => v ? "row " + v.n : k;
  assert.deepEqual(legacyRowText(row, tr), { name: "row 2", detail: "v1.legacyAddressInvalid" });
  const valid = { ...row, status: "ready" };
  assert.equal(legacyRowText(valid, tr), valid);
});

it("a model missing its old key can still be imported while a broken entry cannot", () => {
  assert.equal(hasImportableEntries([{ status: "requires_credential" }]), true);
  assert.equal(hasImportableEntries([{ status: "requires_configuration" }]), false);
  assert.notEqual(legacyStatusMeta("requires_credential").label, legacyStatusMeta("requires_configuration").label);
});
