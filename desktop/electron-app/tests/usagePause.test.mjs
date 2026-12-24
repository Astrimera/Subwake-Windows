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
      import { I18nProvider } from "./i18n";
      import { CacheGuardDetails } from "./components/RunUsageDetails";
      import { ApprovalCard } from "./components/ApprovalCard";
      import { mapV1ApprovalToPendingRequest } from "./lib/v1Adapters";
      export const meter = guard => renderToStaticMarkup(createElement(CacheGuardDetails, { guard }));
      export const render = (detail, english = false) => {
        const element = createElement(ApprovalCard, {
        request: mapV1ApprovalToPendingRequest({ id: "pause", chat_id: "top", detail })
        });
        return renderToStaticMarkup(english ? createElement(I18nProvider, {}, element) : element);
      };
    `,
  },
  bundle: true, write: false, format: "esm", loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const { render, meter } = await import(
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

const guard = {
  samples: 8, window_size: 8, measured_input: 1_024_000, cached: 819_199,
  avg_input: 128_000, min_hit_percent: 80,
  bands: [[32_000, 50], [64_000, 70], [128_000, 80]],
};

it("shows the same length and hit threshold for model and visual holds, separate from legacy totals", () => {
  const detail = { kind: "usage_pause", trigger: "cache_hit_rate", cache_guard: guard };
  for (const hold of [{ task_budget: true, budget: { members: 3 } }, { usage: { steps: 18 } }]) {
    const html = render({ ...detail, ...hold });
    assert.match(html, /最近 8 次有效请求平均输入 128,000 token/);
    assert.match(html, /79\.99%.*80%/);
    assert.match(html, /继续任务/);
    assert.match(html, /停止任务/);
    assert.doesNotMatch(html, /在途预留|总用量|批准本次|checkbox|undefined/);
  }
  const sibling = render({ ...detail, trigger: "paused" });
  assert.match(sibling, /其他运行正在等待/);
  assert.doesNotMatch(sibling, /低于|79\.99%/);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true, value: { getItem: () => "en-US" },
    });
    assert.match(render(detail, true), /128,000 input tokens.*79\.99%.*80% threshold/);
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  }
});

it("shows a rolling task window, short contexts and warm-up without total token ceilings", () => {
  assert.match(meter(guard), /任务用量保护.*最近 8 次命中率 79\.99%/);
  assert.match(meter(guard), /&lt; 32,000.*不暂停/);
  assert.match(meter(guard), /32,000–63,999.*50%.*64,000–127,999.*70%.*≥ 128,000.*80%/);
  assert.match(meter(guard), /平均输入长度.*128,000 tokens/);
  assert.match(meter(guard), /命中率低于 80%/);
  assert.doesNotMatch(meter(guard), /预计|10,000,000/);
  assert.match(meter({ ...guard, samples: 0, avg_input: 0, measured_input: 0, cached: 0 }), /采样中 0\/8/);
  assert.match(meter({ ...guard, avg_input: 12000, min_hit_percent: 0 }), /短上下文不暂停/);
});
