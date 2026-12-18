import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const { outputFiles } = buildSync({
  stdin: {
    resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
    contents: `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server.browser";
      import { WorkProposalCard } from "./components/WorkProposalCard";
      export { readWorkProposal, workApi } from "./lib/responsibilities";
      export const render = props => renderToStaticMarkup(createElement(WorkProposalCard, props));
    `,
  },
  bundle: true, write: false, format: "esm", loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"' },
});
const { readWorkProposal, workApi, render } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function capture(t) {
  const requests = [];
  const previous = globalThis.window;
  globalThis.window = { subwake: {
    v1Request(method, path, body) {
      requests.push({ method, path, body });
      return {};
    },
  } };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  return requests;
}

const plan = {
  title: "Check report",
  trigger: { kind: "interval", minutes: 45 },
  silent_when_idle: true,
};

it("offers delivery only on editable supported proposals and shows the actual saved destination", t => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: { hasAttribute: () => false } };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const proposal = { request_id: "draft", plan };
  assert.doesNotMatch(render({ proposal }), /结果通知/);
  const draft = render({ proposal, recurringSupported: true });
  assert.match(draft, /role="combobox"[^>]+aria-label="结果通知"/);
  assert.match(draft, /沿用原通知/);
  const created = render({ proposal, recurringSupported: true, created: { plan, local_delivery: "each" } });
  assert.doesNotMatch(created, /role="combobox"/);
  assert.match(created, /本机跟进卡 · 每期/);
});

it("renders an activated schedule without confirmation even before the list refreshes", () => {
  const draft = { request_id: "chat-plan-" + "a".repeat(64), plan, local_time: true };
  const output = { status: "created", draft, responsibility_id: "r1", chat_id: "c1", next_at: 1850000000000 };
  const proposal = readWorkProposal(output);
  assert.equal(proposal.local_time, false);
  const html = render({ proposal, recurringSupported: true, onManage() {} });
  assert.match(html, /事项已创建/);
  assert.match(html, /管理定时任务/);
  assert.match(html, /打开事项对话/);
  assert.match(html, /首次计划时间/);
  assert.doesNotMatch(html, /确认创建|编辑草案|结果通知/);
  const latest = render({ proposal, created: { plan, paused: true, chat_id: "c1", next_at: null } });
  assert.match(latest, /事项已暂停/);
  assert.doesNotMatch(latest, /确认创建|首次计划时间|下次触发/);
  assert.equal(readWorkProposal({ ...output, chat_id: null }), null);
  const legacy = readWorkProposal({ status: "awaiting_user_confirmation", draft: { ...draft, receipt: proposal.receipt } });
  assert.equal(legacy.receipt, undefined);
  assert.match(render({ proposal: legacy }), /确认创建/);
});

it("keeps a removed schedule as history without a trigger date or reactivation controls", () => {
  const draft = { request_id: "chat-plan-" + "7".repeat(64), plan };
  const proposal = readWorkProposal({
    status: "created", draft, responsibility_id: "r1", chat_id: "c1", next_at: 1850000000000,
  });
  const props = { proposal, listedAfterReceipt: true, recurringSupported: true, onManage() {} };
  const deleted = render(props);
  assert.match(deleted, /事项已删除/);
  assert.match(deleted, /管理定时任务/);
  assert.doesNotMatch(deleted, /确认创建|编辑草案|打开事项对话|首次计划时间|下次触发|结果通知/);
  assert.match(render({ ...props, listedAfterReceipt: false }), /事项已创建/);
  assert.match(render({ ...props, created: { plan, paused: true } }), /事项已暂停/);
  assert.match(render({ proposal: draft, listedAfterReceipt: true }), /确认创建/);
});

it("keeps local delivery opt-in and separate from the model's schedule proposal", async t => {
  const requests = capture(t);
  const request_id = "chat-plan-" + "7".repeat(64);
  const draft = readWorkProposal({
    status: "awaiting_user_confirmation",
    draft: { request_id, plan, reviewedDelivery: "each", local_delivery: "changes" },
  });
  assert.equal(draft.reviewedDelivery, undefined);
  assert.equal(draft.local_delivery, undefined);
  const body = { request_id, project_id: null, plan };
  await workApi.create(request_id, null, draft.plan);
  await workApi.create(request_id, null, draft.plan, "off");
  await workApi.create(request_id, null, draft.plan, "changes");
  await workApi.create(request_id, null, draft.plan, "each");
  assert.deepEqual(requests[0], { method: "POST", path: "/responsibilities", body });
  assert.deepEqual(requests[1].body, body);
  assert.deepEqual(requests[2].body, { ...body, local_delivery: "changes" });
  assert.deepEqual(requests[3].body, { ...body, local_delivery: "each" });
  assert.equal("local_delivery" in plan, false);
});

it("leaves delivery alone on pause, resume, schedule edits, and stopped tracking", async t => {
  const requests = capture(t);
  const item = { id: "job/7", revision: 12, local_delivery: "each" };
  await workApi.update(item, { paused: true });
  await workApi.update(item, { paused: false });
  await workApi.update(item, { plan, local_delivery: "each" });
  await workApi.update({ ...item, local_delivery: "stopped" }, { plan });
  await workApi.update(item, { plan, local_delivery: "stopped" });
  assert.deepEqual(requests.map(r => r.body), [
    { revision: 12, paused: true },
    { revision: 12, paused: false },
    { revision: 12, plan },
    { revision: 12, plan },
    { revision: 12, plan },
  ]);
});

it("changes result delivery only with an explicit choice and a guarded revision", async t => {
  const requests = capture(t);
  const item = { id: "job/7", revision: 13, local_delivery: "stopped" };
  for (const local_delivery of ["off", "changes", "each"]) {
    await workApi.update(item, { plan, local_delivery });
    assert.deepEqual(requests.at(-1), {
      method: "PUT", path: "/responsibilities/job%2F7",
      body: { revision: 13, plan, local_delivery },
    });
  }
});
