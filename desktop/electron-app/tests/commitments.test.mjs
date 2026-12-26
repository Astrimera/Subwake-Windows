import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL("../src/lib/commitments.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node",
});
const {
  asLocalDateTime, parseReminderTime, reminderQuote, reminderActionBody, reminderApi, reminderPreset,
  reminderPresetAt, reminderTimeChoices,
  saveReminderDraft, loadReminderDraft,
  listReminders, listDeliveries, unreadDelivery, usesLocalDelivery, canAcceptFollowup, followupRows, followupSnapshot,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const item = {
  id: "local", kind: "reminder", title: "Check report", change_seq: 10, rev: 5,
  due_at: 300, state: "waiting", muted: false, origin_message_seq: 14,
};
const oldCard = {
  seq: 501, cid: "local", bound_rev: 1, change_seq: 2, due_at: 100,
  title: "Check report", acked_at: null, superseded_at: null,
};

function mockBridge(t, v1Request) {
  const prior = globalThis.window;
  globalThis.window = { subwake: { v1Request } };
  t.after(() => {
    if (prior === undefined) delete globalThis.window;
    else globalThis.window = prior;
  });
}

it("quotes one reminder version without copying delivery text or its global cursor into the wire reference", () => {
  assert.deepEqual(reminderQuote(oldCard), {
    title: oldCard.title, dueAt: 100, ref: { cid: item.id, bound_rev: 1, change_seq: 2 },
  });
  assert.deepEqual(reminderQuote(item).ref, { cid: item.id, bound_rev: 5, change_seq: 10 });
  assert.equal(unreadDelivery(oldCard), true);
  assert.equal(unreadDelivery({ ...oldCard, acked_at: 200 }), false);
  assert.equal(unreadDelivery({ ...oldCard, superseded_at: 300 }), false);
});

it("keeps all unread cycles independently addressable and suppresses only the exact current duplicate", () => {
  const duty = { ...item, id: "d", kind: "recurring", origin_message_seq: 0 };
  const first = { ...oldCard, kind: duty.kind, cid: duty.id, bound_rev: 5, change_seq: 8, visible_at: 170 };
  const next = { ...first, seq: 510, change_seq: 10, visible_at: 310 };
  const completed = { ...item, id: "report", kind: "work", state: "done", updated_at: 303 };
  const active = { ...completed, id: "review", state: "needs_user" };
  const erased = { ...active, id: "erased", source_removed: true };
  const items = new Map([item, duty, completed, active, erased].map(row => [row.id, row]));
  const events = [first, next, oldCard, { ...next, cid: erased.id }];
  const current = followupRows(items, events, false);
  assert.deepEqual(current.map(row => [row.item.id, row.delivery?.seq]),
    [["review", undefined], ["d", 510], ["d", 501]]);
  assert.deepEqual(followupRows(items, events, true).map(row => row.item.id), ["report"]);
  const acknowledged = [{ ...first, acked_at: 340 }, next];
  assert.deepEqual(followupRows(items, acknowledged, false).map(row => row.delivery?.seq), [undefined, 510]);
  assert.deepEqual(followupRows(items, acknowledged, true).map(row => row.item.id), ["report", "d"]);
  assert.deepEqual(reminderQuote(first), {
    ref: { cid: duty.id, bound_rev: 5, change_seq: 8 }, title: first.title, dueAt: 170, kind: "recurring",
  });
});

it("offers acceptance only for a complete and current set of verified artifacts", () => {
  const slot = { dispatch_id: "artifact", required: true, verdict: "verified", evidence_kind: "file", evidence_id: "a" };
  const row = {
    ...item, kind: "work", criteria_mode: "user_accept", state: "needs_user",
    sealed: true, required_count: 1, dispatches: [slot], valid_until: 100,
  };
  assert.equal(canAcceptFollowup(row, 99), true);
  assert.equal(canAcceptFollowup(row, 100), false);
  for (const patch of [
    { source_removed: true }, { sealed: false }, { required_count: 2 },
    { criteria_mode: "same_version" }, { state: "done" }, { state: "active" },
    { dispatches: [] }, { dispatches: [{ ...slot, verdict: "reported" }] },
    { dispatches: [{ ...slot, evidence_id: null }] }, { dispatches: [{ ...slot, evidence_kind: "note" }] },
  ]) assert.equal(canAcceptFollowup({ ...row, ...patch }, 99), false);
});

it("suppresses generic run notifications only for local recurring deliveries", () => {
  assert.equal(usesLocalDelivery(JSON.stringify({ local_cid: "bound", missed: 1 })), true);
  for (const cause of [null, undefined, "invalid", "null", '{"local_cid":null}', '{"local_cid":""}', '{"text":"local_cid"}']) {
    assert.equal(usesLocalDelivery(cause), false);
  }
});

it("exports open work and unread cards independently of the visible tab and always excludes removed sources", () => {
  const rows = [
    { ...item, state: "posted" }, { ...item, kind: "work", state: "needs_user", id: "review" },
    { ...item, kind: "work", state: "done", id: "done" }, { ...item, id: "archived", state: "closed" },
    { ...item, kind: "recurring", id: "paused", state: "paused" },
    { ...item, id: "removed", source_removed: true, title: "never-export" },
  ];
  const cards = [oldCard, { ...oldCard, cid: "done", acked_at: 20 }, { ...oldCard, cid: "removed" }];
  const snapshot = followupSnapshot(rows, cards, "current");
  assert.deepEqual(snapshot.commitments.map(row => row.id), ["local", "review", "paused"]);
  assert.deepEqual(snapshot.deliveries, [oldCard]);
  const history = followupSnapshot(rows, cards, "all");
  assert.equal(history.commitments.length, 5);
  assert.equal(history.deliveries.length, 2);
  assert.doesNotMatch(JSON.stringify(history), /never-export|removed/);
});

it("sends acceptance and stops with the version pair, distinct identities and no scheduling fields", async t => {
  const bodies = [];
  mockBridge(t, (method, path, body) => {
    assert.equal(path, "/commitments/w1/actions");
    assert.equal(method, "POST");
    assert.equal(body.expected_rev, 5);
    assert.equal(body.expected_change_seq, 10);
    assert.ok(!("run_at_ms" in body) && !("offset_minutes" in body));
    bodies.push(body);
    return { ...item, kind: "work", id: "w1" };
  });
  for (const action of ["accept", "stop", "stop_execution"]) {
    await reminderApi.change("w1", reminderActionBody({ ...item, kind: "work" }, action));
  }
  assert.deepEqual(bodies.map(body => body.action), ["accept", "stop", "stop_execution"]);
  assert.equal(new Set(bodies.map(body => body.request_id)).size, 3);
});

it("keeps only the quoted revision in coordinator drafts and forgets cleared references", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let value = null;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    setItem: (_, data) => { value = data; }, getItem: () => value, removeItem: () => { value = null; },
  } });
  try {
    const quote = reminderQuote({ ...item, kind: "work", title: "sensitive title" });
    saveReminderDraft(quote);
    assert.ok(!value.includes("sensitive title"));
    assert.deepEqual(loadReminderDraft(), { ...quote, title: "", dueAt: 0 });
    saveReminderDraft(null);
    assert.equal(loadReminderDraft(), null);
    for (const bad of ["{", '{"cid":"bad/path","bound_rev":1,"change_seq":2}', '{"cid":"ok","bound_rev":0,"change_seq":1}']) {
      value = bad;
      assert.equal(loadReminderDraft(), null);
    }
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
});

it("offers editable local reminder times across day boundaries without shortening a snooze", () => {
  const late = new Date(2026, 11, 31, 23, 55).getTime();
  assert.equal(reminderPreset(late, 10), "2027-01-01T00:05");
  assert.equal(reminderPreset(late + 100, 60), "2027-01-01T00:56");
  assert.equal(reminderPreset(late, "tomorrow"), "2027-01-01T09:00");
});

it("preserves the exact preset through DST folds and offers each valid local occurrence", () => {
  const original = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    const now = Date.parse("2026-11-01T01:55-04:00");
    const second = Date.parse("2026-11-01T01:05-05:00");
    const first = second - 3_600_000;
    const preset = reminderPresetAt(now, 10);
    assert.equal(preset, second);
    assert.equal(parseReminderTime(preset, now), second);
    const action = reminderActionBody(item, "snooze", preset);
    assert.equal(action.run_at_ms, second);
    assert.equal(action.offset_minutes, -300);
    const local = "2026-11-01T01:05";
    assert.deepEqual(reminderTimeChoices(local), [first, second]);
    assert.equal(parseReminderTime(local, now), second);
    assert.equal(parseReminderTime(local, first - 1), first);
    assert.equal(parseReminderTime(first, now), null);
    assert.equal(parseReminderTime(local, second), null);
    assert.equal(parseReminderTime(now + 30 * 86_400_000 + 1, now), null);
    assert.deepEqual(reminderTimeChoices("2026-03-08T02:10"), []);
    process.env.TZ = "Australia/Lord_Howe";
    const fold = reminderTimeChoices("2026-04-05T01:40");
    assert.equal(fold.length, 2);
    assert.equal(fold[1] - fold[0], 1_800_000);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

it("uses the chosen date's local offset, checks schedule limits and rejects normalized invalid dates", () => {
  const now = new Date(2026, 1, 21, 14, 30).getTime();
  const due = new Date(2026, 1, 22, 14, 30).getTime();
  assert.equal(asLocalDateTime(due), "2026-02-22T14:30");
  assert.equal(parseReminderTime(asLocalDateTime(due), now), due);
  for (const invalid of ["", "not a date", "2026-02-30T12:00", "2026-04-15T12:00", asLocalDateTime(now)]) {
    assert.equal(parseReminderTime(invalid, now), null);
  }
  const action = reminderActionBody(item, "reschedule", due);
  assert.equal(action.offset_minutes, -new Date(due).getTimezoneOffset());
  assert.equal(action.run_at_ms, due);
  assert.equal(action.expected_change_seq, 10);
  assert.equal(action.expected_rev, 5);
  const mute = reminderActionBody(item, "mute");
  assert.notEqual(mute.request_id, action.request_id);
  assert.equal(mute.offset_minutes, undefined);
  assert.equal(mute.run_at_ms, undefined);
});

it("requests popup ownership and ACK separately for exactly one card", async t => {
  const paths = [];
  mockBridge(t, (method, path, body) => {
    assert.equal(method, "POST");
    assert.deepEqual(body, {});
    paths.push(path);
    return path.endsWith("ack") ? { ok: true } : { claimed: false };
  });
  assert.equal((await reminderApi.claim(oldCard)).claimed, false);
  assert.deepEqual(paths, ["/commitment-deliveries/local/2/claim-popup"]);
  await reminderApi.ack(oldCard);
  assert.deepEqual(paths, ["/commitment-deliveries/local/2/claim-popup", "/commitment-deliveries/local/2/ack"]);
});

it("pages cards by global seq including gaps, and uses an offset for the commitment list", async t => {
  const requests = [];
  mockBridge(t, (method, path) => {
    assert.equal(method, "GET");
    requests.push(path);
    if (path.startsWith("/commitments?")) {
      const first = path.includes("offset=0");
      return { commitments: Array.from({ length: first ? 100 : 2 }, (_, index) =>
        ({ ...item, id: "item-" + (index + (first ? 0 : 99)) })) };
    }
    const first = path.includes("after=0");
    return { deliveries: Array.from({ length: first ? 100 : 1 }, (_, index) =>
      ({ ...oldCard, seq: first ? (index + 1) * 3 : 600 })) };
  });
  assert.equal((await listReminders(true)).length, 101);
  assert.equal((await listDeliveries(false)).at(-1).seq, 600);
  assert.deepEqual(requests, [
    "/commitments?filter=all&limit=100&offset=0",
    "/commitments?filter=all&limit=100&offset=100",
    "/commitment-deliveries?after=0&limit=100&unread_only=true",
    "/commitment-deliveries?after=300&limit=100&unread_only=true",
  ]);
});
