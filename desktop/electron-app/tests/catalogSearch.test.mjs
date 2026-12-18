import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const modules = buildSync({
  stdin: {
    contents: 'export * from "./projectMentions"; export * from "./catalogSearch";',
    resolveDir: fileURLToPath(new URL("../src/lib/", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "node20",
});
const { catalogSearch, detectMentionAtCursor, insertFileMention, matchedPathIndices } =
  await import("data:text/javascript;base64," + Buffer.from(modules.outputFiles[0].contents).toString("base64"));

describe("Composer file mentions", () => {
  it("finds Chinese and path mentions without consuming e-mail, userinfo or quoted tokens", () => {
    for (const address of ["dev@example.org", "https://name@host", '@"已选 文件"', "路径 @test end"]) {
      assert.equal(detectMentionAtCursor(address, address.length), null);
    }
    const input = "请读@目录\\文件";
    assert.deepEqual(detectMentionAtCursor(input, input.length), {
      start: 2, end: input.length, query: "目录\\文件",
    });
    assert.equal(detectMentionAtCursor("@", 1).query, "");
    assert.equal(detectMentionAtCursor("@" + "a".repeat(129), 130), null);
  });

  it("replaces the full token when editing midway and preserves following punctuation", () => {
    const text = "请读@file.md，核对内容";
    const trigger = detectMentionAtCursor(text, 5);
    assert.deepEqual(insertFileMention(text, trigger, "账单/五月 报表.md"), {
      text: '请读@"账单/五月 报表.md"，核对内容',
      cursor: '请读@"账单/五月 报表.md"'.length,
    });
    const tail = "check @read now";
    const out = insertFileMention(tail, detectMentionAtCursor(tail, 11), "doc.md");
    assert.equal(out.text, "check @doc.md now");
    assert.equal(out.cursor, out.text.indexOf("now"));
  });

  it("highlights Unicode characters, repeated names and Windows separators", () => {
    assert.deepEqual(matchedPathIndices("📁/Docs/docs/a", "DOCS\\a"), [7, 8, 9, 10, 11, 12]);
    assert.deepEqual(matchedPathIndices("readme", ""), []);
  });
});

describe("Catalog filtering", () => {
  it("matches all tokens across model name, code, provider and protocol in either order", () => {
    const matches = catalogSearch("  红杉  SHARED-７  responses ");
    assert(matches("同名", "shared-7", "红杉 A", "Responses"));
    assert(!matches("同名", "shared-7", "山雀 B", "Responses"));
    assert(!matches("同名", "shared-7", "红杉 A", "Chat Completions"));
    assert(catalogSearch("  ")(null, undefined));
  });
});
