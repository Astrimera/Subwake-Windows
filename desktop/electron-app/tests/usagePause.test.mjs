import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
    contents: `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server.browser";
      import { ApprovalCard } from "./components/ApprovalCard";
      import { mapV1ApprovalToPendingRequest } from "./lib/v1Adapters";
      export const render = detail => renderToStaticMarkup(createElement(ApprovalCard, {
        request: mapV1ApprovalToPendingRequest({ id: "pause", chat_id: "top", detail })
      }));
    `,
  },
  bundle: true, write: false, format: "esm", loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const { render } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

it("shows usage separately from permission and offers resume or stop", () => {
  const detail = {
    kind: "usage_pause", trigger: "fresh", limit: 1_000_000,
    usage: { steps: 29, input: 1_140_000, cached: 141_000, output: 1_000, missing: 0 },
  };
  const card = render(detail);
  assert.match(card, /未缓存输入 999,000，缓存输入 141,000，输出 1,000/);
  const partial = render({ ...detail, usage: { ...detail.usage, unknown_cache: 90_000 } });
  assert.match(partial, /未缓存输入 909,000/);
  assert.match(partial, /90,000 个输入 token 未返回缓存统计/);
  assert.match(card, /继续任务/);
  assert.match(card, /停止任务/);
  assert.doesNotMatch(card, /批准本次|批准并保存规则|checkbox|commandExecution/);
  assert.match(render({ ...detail, trigger: "total", limit: 10_000_000 }), /总用量已达 10,000,000/);
  assert.match(render({ ...detail, trigger: "missing", limit: 100 }), /100 轮未返回输入用量/);
  const tool = render({ kind: "permission", tool: "run_command", summary: "Review this tool" });
  assert.match(tool, /批准本次/);
  assert.doesNotMatch(tool, /继续任务|停止任务/);
});
