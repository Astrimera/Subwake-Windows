import copy
import hashlib
import json
import re
import sqlite3
from pathlib import Path
import tempfile
import threading
import time
import unittest
import uuid

from coordinator import Coordinator
from native_input import RpcError


class Backend:
    def __init__(self, directory):
        self.directory = directory
        self.lock = threading.RLock()
        self.ready = True
        self.status = "running"
        self.generation = 1
        self.run_id = uuid.uuid4().hex
        self.models = [{"id": "test", "isDefault": True, "defaultReasoningEffort": "medium",
                        "supportedReasoningEfforts": [{"reasoningEffort": "medium"}, {"reasoningEffort": "high"}]}]
        self.custom_models = None
        self.threads = {}
        self.calls = []
        self.sent = []
        self.history = []
        self.tasks = []
        self.timeout_next = False
        self.steer_race_next = False
        self.coordinator = None

    def snapshot(self):
        return {"tasks": self.tasks}

    def load_models(self, *, on_miss=False):
        self.calls.append(("load_models", {"on_miss": on_miss}))
        return self.models

    def send(self, message):
        self.sent.append(message)

    def emit(self, method, params):
        thread_id = params.get("threadId")
        if method in ("turn/started", "turn/completed"):
            self.threads[thread_id].update(turn=params["turn"], status="model" if method == "turn/started" else params["turn"]["status"])
        self.coordinator.notify({"method": method, "params": params})

    def rpc(self, method, params):
        self.calls.append((method, copy.deepcopy(params)))
        if method in ("thread/start", "thread/resume"):
            identifier = params.get("threadId") or str(uuid.uuid4())
            thread = {"id": identifier, "cwd": str(self.directory), "model": "test"}
            self.threads[identifier] = thread
            return {"thread": thread}
        if method == "thread/read":
            return {"thread": {"turns": self.history}}
        if method in ("turn/start", "turn/steer"):
            for entry in params.get("additionalContext", {}).values():
                if entry.get("name") and not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", entry["name"]):
                    raise RpcError("additional context name must match [a-z][a-z0-9_]{0,63}", -32600)
            if method == "turn/steer" and self.steer_race_next:
                self.steer_race_next = False
                self.emit("turn/completed", {"threadId": params["threadId"], "turn": {"id": params["expectedTurnId"], "status": "completed"}})
                raise RuntimeError("no active turn to steer")
            self.history.append(params)
            if self.timeout_next:
                self.timeout_next = False
                raise TimeoutError("simulated response loss after delivery")
            identifier = str(uuid.uuid4())
            if method == "turn/start":
                self.emit("turn/started", {"threadId": params["threadId"], "turn": {"id": identifier, "status": "inProgress"}})
            return {"turn": {"id": identifier}}
        return {}


class CoordinatorTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = Path(self.temporary.name)
        self.backend = Backend(self.directory)
        self.coordinator = Coordinator(self.backend)
        self.backend.coordinator = self.coordinator
        self.coordinator.start()
        self.session_id = self.coordinator.create(str(self.directory))["id"]

    def tearDown(self):
        self.coordinator.close()
        self.temporary.cleanup()

    def wait_for(self, predicate):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.02)
        self.fail("coordinator did not reach the expected state")

    def message(self, text="implement the feature"):
        identifier = str(uuid.uuid4())
        self.coordinator.message(self.session_id, text, identifier)
        return identifier

    def started(self):
        self.message()
        self.wait_for(lambda: any(method == "turn/start" for method, _ in self.backend.calls))
        return next(params["threadId"] for method, params in self.backend.calls if method == "turn/start")

    def test_messages_are_durable_and_idempotent(self):
        self.coordinator.settings(self.session_id, {"paused": True})
        identifier = self.message()
        self.coordinator.message(self.session_id, "implement the feature", identifier)
        self.assertEqual(len(self.coordinator.snapshot(self.session_id)["messages"]), 1)
        self.assertFalse(self.backend.calls)
        with self.assertRaises(ValueError):
            self.coordinator.message(self.session_id, "different", identifier)
        self.coordinator.close()
        self.coordinator = Coordinator(self.backend)
        self.backend.coordinator = self.coordinator
        self.coordinator.start()
        self.assertEqual(self.coordinator.snapshot(self.session_id)["messages"][0]["text"], "implement the feature")
        self.coordinator.settings(self.session_id, {"paused": False})
        self.wait_for(lambda: any(method == "turn/start" for method, _ in self.backend.calls))

    def test_active_conversation_accepts_changes_by_steering(self):
        thread = self.started()
        self.message("prioritize Windows")
        self.wait_for(lambda: any(method == "turn/steer" for method, _ in self.backend.calls))
        params = next(params for method, params in self.backend.calls if method == "turn/steer")
        self.assertEqual(params["threadId"], thread)
        self.assertIn("prioritize Windows", params["input"][0]["text"])
        self.assertEqual(params["expectedTurnId"], self.backend.threads[thread]["turn"]["id"])

    def test_worker_completion_wakes_idle_coordinator_once(self):
        root = self.started()
        self.backend.emit("thread/started", {"thread": {"id": "child", "parentThreadId": root, "name": "implementation"}})
        self.backend.emit("turn/completed", {"threadId": root, "turn": {"id": "root-turn", "status": "completed"}})
        event = {"threadId": "child", "turn": {"id": "child-turn", "status": "completed"}}
        self.backend.threads["child"] = {}
        self.backend.emit("turn/completed", event)
        self.backend.emit("turn/completed", event)
        self.wait_for(lambda: len([method for method, _ in self.backend.calls if method == "turn/start"]) == 2)
        time.sleep(0.15)
        self.assertEqual(len([method for method, _ in self.backend.calls if method == "turn/start"]), 2)
        self.assertEqual(len(self.coordinator.snapshot(self.session_id)["agents"]), 2)

    def test_steer_race_requeues_the_message_for_a_new_turn(self):
        self.started()
        self.backend.steer_race_next = True
        identifier = self.message("new instruction after completion")
        self.wait_for(lambda: len([method for method, _ in self.backend.calls if method == "turn/start"]) == 2)
        self.wait_for(lambda: next(message for message in self.coordinator.snapshot(self.session_id)["messages"] if message["id"] == identifier)["status"] == "delivered")
        self.assertEqual(len([item for item in self.backend.history if item["clientUserMessageId"] == identifier]), 1)

    def test_default_settings_replace_previous_explicit_effort(self):
        self.started()
        self.coordinator.settings(self.session_id, {"model": "test", "effort": "high"})
        self.coordinator.settings(self.session_id, {"model": "", "effort": ""})
        current = self.coordinator.snapshot(self.session_id)["sessions"][0]
        self.assertEqual(current["model"], "test")
        self.assertEqual(current["effort"], "medium")
        updates = [params for method, params in self.backend.calls if method == "turn/settings/update"]
        self.assertEqual(updates[-1]["effort"], "medium")
        with self.assertRaises(ValueError):
            self.coordinator.settings(self.session_id, {"model": "unknown"})

    def test_new_model_is_resolved_from_refreshed_catalog_and_sent_to_native_turn(self):
        new_model = {"id": "gpt-new", "defaultReasoningEffort": "high",
                     "supportedReasoningEfforts": [{"reasoningEffort": "high"}]}
        def refresh(*, on_miss=False):
            self.assertTrue(on_miss)
            self.backend.models = [*self.backend.models, new_model]
            return self.backend.models
        self.backend.load_models = refresh
        self.coordinator.settings(self.session_id, {"model": "gpt-new", "effort": "high"})
        self.message()
        self.wait_for(lambda: any(method == "turn/start" for method, _ in self.backend.calls))
        params = next(params for method, params in self.backend.calls if method == "turn/start")
        self.assertEqual((params["model"], params["effort"]), ("gpt-new", "high"))
        with self.assertRaisesRegex(ValueError, "不支持思考等级"):
            self.coordinator.settings(self.session_id, {"model": "gpt-new", "effort": "unsupported"})

    def test_native_failure_reason_is_visible_in_the_session(self):
        root = self.started()
        self.backend.emit("turn/completed", {"threadId": root, "turn": {
            "id": "failed-turn", "status": "failed", "error": {"message": "Model authentication expired"}}})
        self.wait_for(lambda: self.coordinator.snapshot(self.session_id)["sessions"][0]["status"] == "failed")
        self.assertEqual(self.coordinator.snapshot(self.session_id)["sessions"][0]["error"], "Model authentication expired")

    def test_native_composer_keeps_rich_input_spans_images_and_file_context(self):
        source = [{"type": "text", "text": "Read @file", "text_elements": [{"byteRange": {"start": 5, "end": 10}, "placeholder": "@file"}]},
                  {"type": "localImage", "path": str(self.directory / "image.png")}]
        context = {"input": source, "attachments": [{"path": str(self.directory / "input.txt")}],
                   "additionalContext": {"selection": {"kind": "untrusted", "value": "selected text"}}}
        identifier = str(uuid.uuid4())
        self.coordinator.message(self.session_id, "Read @file", identifier, context)
        self.wait_for(lambda: any(method == "turn/start" for method, _ in self.backend.calls))
        params = next(params for method, params in self.backend.calls if method == "turn/start")
        self.assertEqual(params["input"][1:], source)
        self.assertIn(identifier, params["input"][0]["text"])
        self.assertEqual(params["additionalContext"]["selection"]["value"], "selected text")
        self.assertTrue(any(method == "thread/attachment/add" for method, _ in self.backend.calls))
        self.coordinator.message(self.session_id, "Read @file", identifier, context)
        with self.assertRaises(ValueError):
            self.coordinator.message(self.session_id, "Read @file", identifier, {"input": []})

    def test_native_permission_changes_are_persisted_for_future_turns(self):
        policy = {"type": "readOnly", "networkAccess": False}
        self.coordinator.settings(self.session_id, {"sandboxPolicy": policy, "approvalPolicy": "on-request", "cwd": str(self.directory)})
        self.started()
        params = next(params for method, params in self.backend.calls if method == "turn/start")
        self.assertEqual(params["sandboxPolicy"], policy)
        self.assertEqual(params["approvalPolicy"], "on-request")
        self.coordinator.settings(self.session_id, {"sandboxPolicy": {"type": "dangerFullAccess"}, "approvalPolicy": "never"})
        updates = [params for method, params in self.backend.calls if method == "turn/settings/update"]
        self.assertFalse(any("sandboxPolicy" in params for params in updates))

    def test_shutdown_wakes_long_poll_before_closing_the_database(self):
        revision = self.coordinator.snapshot()["revision"]
        failures = []
        def poll():
            try:
                self.coordinator.snapshot(after=revision, wait=15)
            except RuntimeError as error:
                failures.append(str(error))
        waiting = threading.Thread(target=poll)
        waiting.start()
        self.coordinator.close()
        waiting.join(timeout=2)
        self.assertFalse(waiting.is_alive())
        self.assertEqual(failures, ["CodeY coordinator stopped"])
        self.coordinator = Coordinator(self.backend)
        self.backend.coordinator = self.coordinator

    def test_native_subagent_activity_registers_workers_without_thread_started(self):
        root = self.started()
        self.backend.emit("item/started", {"threadId": root, "item": {
            "type": "subAgentActivity", "id": "spawn", "agentThreadId": "child",
            "agentPath": "/root/worker", "kind": "started", "model": "test"}})
        self.wait_for(lambda: len(self.coordinator.snapshot(self.session_id)["agents"]) == 2)
        child = next(agent for agent in self.coordinator.snapshot(self.session_id)["agents"] if agent["thread_id"] == "child")
        self.assertEqual(child["parentThreadId"], root)
        self.backend.emit("turn/completed", {"threadId": root, "turn": {"id": "root-turn", "status": "completed"}})
        self.wait_for(lambda: self.coordinator.snapshot(self.session_id)["sessions"][0]["status"] == "waiting_agents")

    def test_worker_snapshot_keeps_assignment_public_summary_and_latest_reply(self):
        root = self.started()
        worker, other = str(uuid.uuid4()), str(uuid.uuid4())
        assignments = self.directory / "agent-assignments"
        assignments.mkdir()
        (assignments / (worker + ".json")).write_text(
            json.dumps({"task_summary": "Compare the published data"}), encoding="utf8")
        for identifier, name in ((worker, "analysis"), (other, "review")):
            self.backend.emit("item/started", {"threadId": root, "item": {
                "type": "subAgentActivity", "id": "spawn-" + name, "agentThreadId": identifier,
                "agentPath": "/root/" + name, "kind": "started", "model": "worker-model"}})
        self.backend.tasks = [{"root_thread_id": root, "owner": other, "title": "Review the source", "updated_at": 1}]
        self.backend.threads[worker] = {"model": "current-worker-model"}
        self.backend.emit("item/completed", {"threadId": worker, "item": {
            "type": "reasoning", "id": "public", "summary": ["Checked the available figures"], "content": ["PRIVATE_FIXTURE"]}})
        self.backend.emit("item/completed", {"threadId": worker, "item": {
            "type": "agentMessage", "id": "completed", "text": "The datasets agree."}})
        self.backend.emit("item/agentMessage/delta", {"threadId": worker, "itemId": "streaming", "delta": "A newer draft"})
        self.backend.emit("item/completed", {"threadId": other, "item": {
            "type": "subAgentActivity", "id": "interaction", "agentThreadId": worker,
            "agentPath": "/root/analysis", "kind": "interacted"}})
        self.backend.emit("item/completed", {"threadId": other, "item": {
            "type": "agentMessage", "id": "reviewed", "text": "The reference is valid."}})

        def agents():
            return {agent["thread_id"]: agent for agent in self.coordinator.snapshot(self.session_id)["agents"]}

        self.wait_for(lambda: agents().get(other, {}).get("latest_reply") == "The reference is valid.")
        saved = agents()
        self.assertEqual(saved[worker]["parentThreadId"], root)
        self.assertEqual(saved[worker]["task_summary"], "Compare the published data")
        self.assertEqual(saved[worker]["model"], "current-worker-model")
        self.assertEqual(saved[worker]["reasoning_summary"], "Checked the available figures")
        self.assertEqual(saved[worker]["latest_reply"], "The datasets agree.")
        self.assertNotIn("PRIVATE_FIXTURE", json.dumps(saved))
        self.assertEqual(saved[other]["task_summary"], "Review the source")
        self.assertNotIn("reasoning_summary", saved[other])
        self.coordinator.close()
        self.coordinator = Coordinator(self.backend)
        self.backend.coordinator = self.coordinator
        self.assertEqual(agents()[worker]["task_summary"], "Compare the published data")
        self.assertEqual(agents()[worker]["latest_reply"], "The datasets agree.")

    def test_uncertain_delivery_is_reconciled_without_repeating_work(self):
        self.backend.timeout_next = True
        self.message()
        self.wait_for(lambda: self.coordinator.snapshot(self.session_id)["messages"][0]["status"] == "delivered")
        self.assertEqual(len([method for method, _ in self.backend.calls if method == "turn/start"]), 1)

    def test_streaming_messages_finish_with_authoritative_item_text(self):
        root = self.started()
        self.backend.emit("item/agentMessage/delta", {"threadId": root, "itemId": "reply", "delta": "partial"})
        self.backend.emit("item/completed", {"threadId": root, "item": {"id": "reply", "type": "agentMessage", "text": "verified result"}})
        self.wait_for(lambda: any(message["text"] == "verified result" for message in self.coordinator.snapshot(self.session_id)["messages"]))
        self.assertEqual(len([message for message in self.coordinator.snapshot(self.session_id)["messages"] if message["role"] == "assistant"]), 1)

    def test_approval_replies_are_bound_to_current_backend(self):
        root = self.started()
        request = {"id": 12, "method": "item/commandExecution/requestApproval", "params": {"threadId": root, "command": "test"}}
        self.coordinator.notify(request)
        self.wait_for(lambda: self.coordinator.snapshot(self.session_id)["requests"])
        identifier = self.coordinator.snapshot(self.session_id)["requests"][0]["id"]
        self.coordinator.reply(identifier, {"decision": "decline"})
        self.assertEqual(self.backend.sent[-1], {"id": 12, "result": {"decision": "decline"}})
        self.coordinator.notify({**request, "id": 13})
        self.wait_for(lambda: self.coordinator.snapshot(self.session_id)["requests"])
        identifier = self.coordinator.snapshot(self.session_id)["requests"][0]["id"]
        self.backend.run_id = uuid.uuid4().hex
        with self.assertRaises(ValueError):
            self.coordinator.reply(identifier, {"decision": "accept"})

    def test_artifact_preview_requires_owned_verified_output(self):
        root = self.started()
        path = self.directory / "result.txt"
        path.write_text("verified", encoding="utf8")
        self.backend.tasks = [{"root_thread_id": root, "outputs": [{"path": str(path), "sha1": hashlib.sha1(b"verified").hexdigest()}]}]
        self.assertEqual(self.coordinator.artifact(self.session_id, str(path))["text"], "verified")
        path.write_text("changed", encoding="utf8")
        with self.assertRaises(ValueError):
            self.coordinator.artifact(self.session_id, str(path))
        with self.assertRaises(ValueError):
            self.coordinator.artifact(self.session_id, str(path.parent))

    def test_worker_completion_is_delivered_during_an_active_coordinator_turn(self):
        root = self.started()
        self.backend.emit("thread/started", {"thread": {"id": "child", "parentThreadId": root}})
        self.backend.threads["child"] = {}
        self.backend.emit("turn/completed", {"threadId": "child", "turn": {"id": "child-turn", "status": "completed"}})
        self.wait_for(lambda: any(method == "turn/steer" for method, _ in self.backend.calls))
        delivery = next(params for method, params in self.backend.calls if method == "turn/steer")
        self.assertIn("CodeY worker event", delivery["input"][0]["text"])

    def test_slow_delivery_does_not_block_other_sessions_or_streaming_events(self):
        blocked, release = threading.Event(), threading.Event()
        original = self.backend.rpc

        def rpc(method, params):
            if method == "turn/start" and "blocked input" in json.dumps(params["input"]):
                blocked.set()
                release.wait(5)
            return original(method, params)

        self.backend.rpc = rpc
        self.message("blocked input")
        try:
            self.assertTrue(blocked.wait(3))
            root = self.coordinator.snapshot(self.session_id)["sessions"][0]["thread_id"]
            self.backend.emit("item/agentMessage/delta", {"threadId": root, "itemId": "partial", "delta": "live"})
            self.wait_for(lambda: any(m["text"] == "live" for m in self.coordinator.snapshot(self.session_id)["messages"]))
            second = self.coordinator.create(str(self.directory))["id"]
            self.coordinator.message(second, "independent input", str(uuid.uuid4()))
            self.wait_for(lambda: any(method == "turn/start" and "independent input" in json.dumps(params["input"])
                                     for method, params in self.backend.calls))
            self.assertFalse(release.is_set())
        finally:
            release.set()

    def test_resolved_requests_and_interrupted_streams_are_finalized(self):
        root = self.started()
        request = {"id": 23, "method": "item/tool/requestUserInput", "params": {"threadId": root, "questions": []}}
        self.coordinator.notify(request)
        self.wait_for(lambda: self.coordinator.snapshot(self.session_id)["requests"])
        self.backend.emit("serverRequest/resolved", {"threadId": root, "requestId": 23})
        self.wait_for(lambda: not self.coordinator.snapshot(self.session_id)["requests"])
        self.coordinator.notify({**request, "id": 24})
        self.backend.emit("item/agentMessage/delta", {"threadId": root, "itemId": "partial", "delta": "partial"})
        self.wait_for(lambda: any(m["status"] == "streaming" for m in self.coordinator.snapshot(self.session_id)["messages"]))
        self.backend.emit("turn/completed", {"threadId": root, "turn": {"id": "ended", "status": "interrupted"}})
        self.wait_for(lambda: not self.coordinator.snapshot(self.session_id)["requests"])
        self.assertFalse(any(m["status"] == "streaming" for m in self.coordinator.snapshot(self.session_id)["messages"]))

    def test_incremental_snapshots_do_not_resend_unchanged_messages_or_store_delta_events(self):
        root = self.started()
        before = self.coordinator.snapshot(self.session_id)
        for text in ["first", " second", " third"]:
            self.backend.emit("item/agentMessage/delta", {"threadId": root, "itemId": "answer", "delta": text})
        self.wait_for(lambda: any(m["text"] == "first second third" for m in self.coordinator.snapshot(self.session_id)["messages"]))
        patch = self.coordinator.snapshot(self.session_id, after=before["revision"], base=before["stateToken"])
        self.assertFalse(patch["full"])
        self.assertEqual([m["text"] for m in patch["messages"]], ["first second third"])
        self.assertNotIn("models", patch)
        self.assertNotIn("tasks", patch)
        self.assertEqual(self.coordinator.database.execute("SELECT count(*) FROM events WHERE kind='update'").fetchone()[0], 0)
        unchanged = self.coordinator.snapshot(self.session_id, after=patch["revision"], base=patch["stateToken"])
        self.assertEqual(unchanged["messages"], [])
        self.assertNotIn("events", unchanged)

    def test_definite_send_failure_is_visible_and_retry_preserves_message_identity(self):
        original = self.backend.rpc
        rejected = threading.Event()

        def rpc(method, params):
            if method == "turn/start" and not rejected.is_set():
                rejected.set()
                raise RpcError("input rejected", -32600)
            return original(method, params)

        self.backend.rpc = rpc
        identifier = self.message()
        self.wait_for(lambda: self.coordinator.snapshot(self.session_id)["messages"][0]["status"] == "failed")
        self.coordinator.retry_message(self.session_id, identifier)
        self.wait_for(lambda: self.coordinator.snapshot(self.session_id)["messages"][0]["status"] == "delivered")
        self.assertEqual(self.backend.history[-1]["clientUserMessageId"], identifier)

    def test_sidebar_preferences_and_recent_order_survive_reopening(self):
        self.coordinator.settings(self.session_id, {"paused": True})
        other = self.coordinator.create(str(self.directory))["id"]
        self.coordinator.settings(other, {"paused": True})
        self.coordinator.message(self.session_id, "First task", str(uuid.uuid4()))
        self.coordinator.message(other, "Second task", str(uuid.uuid4()))
        self.coordinator.settings(self.session_id, {"title": "Saved task", "pinned": True})
        sidebar = self.coordinator.sidebar()
        self.assertEqual(sidebar["sessions"][0]["id"], other)
        saved = next(item for item in sidebar["sessions"] if item["id"] == self.session_id)
        self.assertTrue(saved["pinned"])
        self.assertEqual(saved["title"], "Saved task")
        self.coordinator.close()
        self.coordinator = Coordinator(self.backend)
        self.backend.coordinator = self.coordinator
        saved = next(item for item in self.coordinator.sidebar()["sessions"] if item["id"] == self.session_id)
        self.assertEqual(saved["title"], "Saved task")
        self.assertTrue(saved["pinned"])

    def test_existing_conversations_use_their_latest_user_message_for_recent_order(self):
        self.coordinator.settings(self.session_id, {"paused": True})
        identifier = self.message()
        with self.coordinator.lock, self.coordinator.database:
            self.coordinator.database.execute("UPDATE messages SET created=created+100 WHERE id=?", (identifier,))
            self.coordinator.database.execute("UPDATE sessions SET updated=created")
        self.coordinator.close()
        self.coordinator = Coordinator(self.backend)
        self.backend.coordinator = self.coordinator
        saved = self.coordinator.sidebar()["sessions"][0]
        self.assertGreater(saved["updated"], saved["created"] + 90)

    def test_unread_counts_completed_coordinator_replies_once(self):
        root = self.started()
        before = self.coordinator.sidebar()["revision"]
        self.backend.emit("item/agentMessage/delta", {"threadId": root, "itemId": "reply", "delta": "partial"})
        self.wait_for(lambda: any(message["text"] == "partial" for message in self.coordinator.snapshot(self.session_id)["messages"]))
        self.assertEqual(self.coordinator.sidebar()["sessions"][0]["unread_count"], 0)
        reply = {"threadId": root, "item": {"id": "reply", "type": "agentMessage", "text": "complete"}}
        self.backend.emit("item/completed", reply)
        self.wait_for(lambda: self.coordinator.sidebar()["sessions"][0]["unread_count"] == 1)
        self.assertGreater(self.coordinator.sidebar()["revision"], before)
        self.backend.emit("item/completed", reply)
        self.backend.threads["child"] = {}
        self.backend.emit("thread/started", {"thread": {"id": "child", "parentThreadId": root}})
        self.backend.emit("item/completed", {"threadId": "child", "item": {"id": "worker-reply", "type": "agentMessage", "text": "worker result"}})
        self.wait_for(lambda: any(message["role"] == "worker" for message in self.coordinator.snapshot(self.session_id)["messages"]))
        self.assertEqual(self.coordinator.sidebar()["sessions"][0]["unread_count"], 1)

    def test_read_cursor_is_monotonic_and_does_not_consume_a_later_reply(self):
        root = self.started()
        def reply(identifier):
            self.backend.emit("item/completed", {"threadId": root, "item": {
                "id": identifier, "type": "agentMessage", "text": identifier}})
        reply("one")
        self.wait_for(lambda: self.coordinator.sidebar()["sessions"][0]["message_sequence"] == 1)
        seen = self.coordinator.snapshot(self.session_id)["sessions"][0]["message_sequence"]
        reply("two")
        self.wait_for(lambda: self.coordinator.sidebar()["sessions"][0]["message_sequence"] == 2)
        self.assertEqual(self.coordinator.read_messages(self.session_id, seen)["unread_count"], 1)
        self.assertEqual(self.coordinator.read_messages(self.session_id, 0)["last_read_sequence"], 1)
        for invalid in (3, -1, True, "2"):
            with self.assertRaises(ValueError):
                self.coordinator.read_messages(self.session_id, invalid)
        self.coordinator.close()
        self.coordinator = Coordinator(self.backend)
        self.backend.coordinator = self.coordinator
        saved = self.coordinator.sidebar()["sessions"][0]
        self.assertEqual(saved["unread_count"], 1)
        self.assertEqual(saved["last_read_sequence"], 1)
        self.assertEqual(self.coordinator.read_messages(self.session_id, 2)["unread_count"], 0)

    def test_sidebar_reflects_live_workers_even_after_coordinator_finishes(self):
        root = self.started()
        self.assertTrue(self.coordinator.sidebar()["sessions"][0]["running"])
        before = self.coordinator.sidebar()["revision"]
        self.backend.threads["child"] = {}
        self.backend.emit("thread/started", {"thread": {"id": "child", "parentThreadId": root}})
        self.backend.emit("turn/started", {"threadId": "child", "turn": {"id": "worker-turn", "status": "inProgress"}})
        self.wait_for(lambda: self.coordinator.sidebar()["sessions"][0]["active_agent_count"] == 1)
        self.assertGreater(self.coordinator.sidebar()["revision"], before)
        with self.coordinator.changed, self.coordinator.database:
            self.backend.threads[root]["status"] = "completed"
            self.coordinator.database.execute("UPDATE sessions SET status='completed' WHERE id=?", (self.session_id,))
        saved = self.coordinator.sidebar()["sessions"][0]
        self.assertTrue(saved["running"])
        self.assertEqual(saved["status"], "waiting_agents")
        self.assertEqual(self.coordinator.snapshot(self.session_id)["sessions"][0]["running"], saved["running"])

    def test_interrupted_partial_reply_is_notified_and_sessions_are_isolated(self):
        root = self.started()
        other = self.coordinator.create(str(self.directory))["id"]
        self.backend.emit("item/agentMessage/delta", {"threadId": root, "itemId": "partial", "delta": "saved partial answer"})
        self.backend.emit("turn/completed", {"threadId": root, "turn": {"id": "stopped", "status": "interrupted"}})
        self.wait_for(lambda: next(session for session in self.coordinator.sidebar()["sessions"] if session["id"] == self.session_id)["unread_count"] == 1)
        other_summary = next(session for session in self.coordinator.sidebar()["sessions"] if session["id"] == other)
        self.assertEqual(other_summary["unread_count"], 0)
        self.assertFalse(other_summary["running"])
        self.assertEqual(self.coordinator.read_messages(other, 0)["unread_count"], 0)

    def test_legacy_messages_are_preserved_without_becoming_new_notifications(self):
        with tempfile.TemporaryDirectory() as directory:
            backend = Backend(Path(directory))
            with sqlite3.connect(backend.directory / "coordinator.sqlite3") as database:
                database.executescript("""
                    CREATE TABLE sessions (id TEXT PRIMARY KEY,title TEXT NOT NULL,cwd TEXT NOT NULL,
                        thread_id TEXT,model TEXT,effort TEXT,paused INTEGER NOT NULL DEFAULT 0,
                        status TEXT NOT NULL DEFAULT 'idle',turn_id TEXT,error TEXT,created REAL NOT NULL);
                    CREATE TABLE messages (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,thread_id TEXT,
                        role TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,created REAL NOT NULL);
                """)
                database.execute("INSERT INTO sessions(id,title,cwd,created) VALUES('legacy','Old chat',?,1)", (directory,))
                database.execute("INSERT INTO messages VALUES('old-reply','legacy',NULL,'assistant','Old answer','completed',2)")
            database.close()
            coordinator = Coordinator(backend)
            try:
                self.assertEqual(coordinator.sidebar()["sessions"][0]["unread_count"], 0)
                self.assertEqual(coordinator.snapshot("legacy")["messages"][0]["text"], "Old answer")
            finally:
                coordinator.close()

    def test_missing_runtime_agents_are_displayed_as_interrupted_without_losing_recovery_state(self):
        root = self.started()
        with self.coordinator.changed, self.coordinator.database:
            self.coordinator.database.execute("UPDATE sessions SET status='completed' WHERE id=?", (self.session_id,))
            self.backend.threads[root]["status"] = "completed"
            self.coordinator.database.execute("INSERT INTO agents(thread_id,session_id,parent_id,data) VALUES(?,?,?,?)",
                ("stale-worker", self.session_id, root, json.dumps({"thread_id": "stale-worker", "status": "model"})))
        summary = self.coordinator.sidebar()["sessions"][0]
        self.assertFalse(summary["running"])
        self.assertEqual(summary["active_agent_count"], 0)
        worker = next(agent for agent in self.coordinator.snapshot(self.session_id)["agents"] if agent["thread_id"] == "stale-worker")
        self.assertEqual(worker["status"], "interrupted")
        with self.coordinator.lock:
            saved = self.coordinator.database.execute("SELECT data FROM agents WHERE thread_id='stale-worker'").fetchone()[0]
        self.assertEqual(json.loads(saved)["status"], "model")

    def test_global_session_is_unique_unbound_and_persistent(self):
        identifier = self.coordinator.global_session()["id"]
        self.assertEqual(self.coordinator.global_session()["id"], identifier)
        session = self.coordinator.session(identifier)
        self.assertEqual(session["scope"], "global")
        self.assertNotEqual(session["cwd"], str(self.directory))
        self.coordinator.settings(identifier, {"cwd": str(self.directory)})
        self.assertEqual(self.coordinator.session(identifier)["cwd"], session["cwd"])
        self.coordinator.close()
        self.coordinator = Coordinator(self.backend)
        self.backend.coordinator = self.coordinator
        self.assertEqual(self.coordinator.global_session()["id"], identifier)

    def test_global_dispatch_uses_durable_user_inbox_and_reports_replies_once(self):
        parent = self.coordinator.global_session()["id"]
        self.coordinator.settings(parent, {"paused": True})
        self.coordinator.settings(self.session_id, {"paused": True})
        with self.coordinator.changed, self.coordinator.database:
            self.coordinator.database.execute("UPDATE sessions SET thread_id='global-thread' WHERE id=?", (parent,))
        identifier = str(uuid.uuid4())
        body = {"thread_id": "codey:" + self.session_id, "caller_thread_id": "global-thread", "id": identifier,
                "text": "Complete the existing project work"}
        self.coordinator.send_to_session(body)
        self.coordinator.send_to_session(body)
        with self.coordinator.changed, self.coordinator.database:
            self.coordinator.database.execute("INSERT INTO messages(id,session_id,role,text,status,created) VALUES('report',?,'assistant','Verified result','completed',?)", (self.session_id, time.time()))
            self.assertTrue(self.coordinator.register_reply(self.session_id, "report"))
            self.assertFalse(self.coordinator.register_reply(self.session_id, "report"))
            reports = self.coordinator.database.execute("SELECT text FROM inbox WHERE session_id=? AND kind='worker'", (parent,)).fetchall()
            self.assertEqual(len(reports), 1)
            self.assertEqual(json.loads(reports[0][0])["text"], "Verified result")
        self.assertEqual(len(self.coordinator.snapshot(self.session_id)["messages"]), 2)

    def test_input_attachments_and_output_images_have_message_scoped_previews(self):
        from conversation_media import references
        self.coordinator.settings(self.session_id, {"paused": True})
        path = self.directory / "attachment.txt"
        path.write_text("attached content", encoding="utf8")
        identifier = str(uuid.uuid4())
        self.coordinator.message(self.session_id, "Read this file", identifier,
                                 {"attachments": [{"fsPath": str(path), "label": "Original name.txt"}]})
        view = self.coordinator.snapshot(self.session_id)
        self.assertEqual(view["messages"][0]["attachments"][0]["name"], "Original name.txt")
        self.assertEqual(self.coordinator.media(self.session_id, identifier, 0)["text"], "attached content")
        other = self.coordinator.create(str(self.directory))["id"]
        with self.assertRaises(ValueError):
            self.coordinator.media(other, identifier, 0)
        with self.assertRaises(ValueError):
            self.coordinator.media(self.session_id, identifier, -1)
        refs = references("![Result](<" + str(self.directory / "result (1).png") + ">)")
        self.assertEqual(refs[0]["kind"], "image")
        from conversation_media import preview
        self.assertEqual(preview({"name": "inline", "image_url": "data:image/png;base64,YQ=="})["image_url"], "data:image/png;base64,YQ==")

    def test_history_tools_route_codey_ids_through_the_coordinator(self):
        from history import History
        history = History(self.backend)
        try:
            self.coordinator.settings(self.session_id, {"paused": True})
            target = "codey:" + self.session_id
            self.assertIn(target, [entry["thread"]["id"] for entry in history.search({"codey": True})["data"]])
            history.send({"thread_id": target, "text": "Exact assignment", "id": str(uuid.uuid4())})
            self.assertEqual(history.read({"thread_id": target})["messages"][0]["text"], "Exact assignment")
            with self.assertRaises(ValueError):
                history.read({"thread_id": "codey:missing"})
        finally:
            history.close()


if __name__ == "__main__":
    unittest.main()
