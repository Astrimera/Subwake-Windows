"use strict";

// The SDK is a N-API addon. This boundary contains SDK calls only; CodeY owns
// authorization, durable intake, queues, retries and user-facing state in Rust.
const { Kernel } = require("./sdk.cjs");
const { createConnection } = require("node:net");
const output = createConnection(process.argv[4]);
const kernel = new Kernel(require(process.argv[2]), process.argv[3], emit);
let buffered = "";
let active = 0;
let queuedBytes = 0;
function emit(value) {
  const line = JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v) + "\n";
  queuedBytes += Buffer.byteLength(line);
  if (queuedBytes > 8 * 1024 * 1024) process.exit(72);
  output.write(line, () => { queuedBytes -= Buffer.byteLength(line); });
}
output.on("close", () => process.exit(0));
output.on("error", () => process.exit(0));
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (;;) {
    const end = buffered.indexOf("\n");
    if (end < 0) break;
    if (end >= 1024 * 1024) process.exit(73);
    const line = buffered.slice(0, end);
    buffered = buffered.slice(end + 1);
    let request;
    try { request = JSON.parse(line); } catch { process.exit(74); }
    if (!Number.isSafeInteger(request.id) || request.id < 1 || ++active > 32) process.exit(75);
    Promise.resolve().then(() => kernel.call(request.method, request.params || {}))
      .then((result) => emit({ type: "response", id: request.id, ok: true, result }))
      .catch((error) => emit({ type: "response", id: request.id, ok: false,
        error: /^[a-z_]{1,64}$/.test(error?.code) ? error.code : "native_sdk_request_failed" }))
      .finally(() => { active--; });
  }
  if (buffered.length >= 1024 * 1024) process.exit(73);
});
// The backend owns this process. A closed parent pipe must never leave a live
// logged-in QQ worker behind. SDK teardown inside native callbacks is unsafe.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.on("uncaughtException", () => process.exit(76));
process.on("unhandledRejection", () => process.exit(77));
output.once("connect", () => emit({ type: "ready", protocol: 1, node: process.versions.node }));
