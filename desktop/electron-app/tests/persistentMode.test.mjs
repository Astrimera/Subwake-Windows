import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/lib/persistentMode.ts", import.meta.url))],
  bundle: true, format: "esm", platform: "node", write: false,
});
const { persistentCommand, previousEffort, rememberEffort, moveDraftEfforts } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);

it("distinguishes mode-only commands, task text and ordinary messages", () => {
  assert.deepEqual(persistentCommand("/persistent"), { enabled: true, task: "" });
  assert.deepEqual(persistentCommand(" /Persistent off "), { enabled: false, task: "" });
  assert.deepEqual(persistentCommand("/persistent 检查\n并验证"), { enabled: true, task: "检查\n并验证" });
  assert.equal(persistentCommand("/persistent-project"), null);
  assert.equal(persistentCommand("explain /persistent"), null);
});

it("restores only a supported ordinary level for the same draft, model and harness", () => {
  let data;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: { getItem: () => data, setItem: (_, value) => { data = value; } },
  });
  try {
    const levels = ["high", "medium", "persistent"];
    rememberEffort("draft|native|A", "high");
    rememberEffort("draft|worker|A", "medium");
    moveDraftEfforts("draft", "chat");
    assert.equal(previousEffort("draft|native|A", levels), "");
    assert.equal(previousEffort("chat|native|A", levels), "high");
    assert.equal(previousEffort("chat|worker|A", levels), "medium");
    assert.equal(previousEffort("chat|native|B", levels), "");
    assert.equal(previousEffort("chat|native|A", ["low"]), "");
    assert.equal(previousEffort("chat|native|B", levels, "persistent"), "medium");
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  }
});
