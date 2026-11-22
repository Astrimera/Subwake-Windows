import copy
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
import uuid
from unittest.mock import patch

from history import History
from native_input import RpcError


class Backend:
    def __init__(self, directory):
        self.directory = directory
        self.lock = threading.RLock()
        self.run_id = "run-one"
        self.prefix = "history-test"
        self.threads = {}
        self.calls = []
        self.sent = []
        self.saved = []
        self.lose_response = False

    def send(self, message):
        self.sent.append(message)

    def rpc(self, method, params, timeout=30):
        self.calls.append((method, copy.deepcopy(params)))
        if method == "thread/resume":
            self.threads[params["threadId"]] = {"id": params["threadId"]}
            return {"thread": self.threads[params["threadId"]]}
        if method == "thread/read":
            return {"thread": {"id": params["threadId"], "turns": self.saved}}
        if method == "thread/loaded/list":
            return {"data": list(self.threads), "nextCursor": None}
        if method == "thread/turns/list":
            return {"data": [{"id": "new"}, {"id": "old"}], "nextCursor": "older"}
        if method == "model/list":
            return {"data": [{"id": "chosen-model", "supportedReasoningEfforts": [{"reasoningEffort": "high"}]}]}
        if method == "turn/start":
            self.saved.append(params)
            if self.lose_response:
                self.lose_response = False
                raise TimeoutError("response lost after acceptance")
            return {"turn": {"id": "accepted-turn", "status": "inProgress"}}
        return {"data": [], "nextCursor": "next"}


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.backend = Backend(Path(self.temporary.name))
        self.history = History(self.backend)
        self.thread = str(uuid.uuid4())

    def tearDown(self):
        self.history.close()
        self.temporary.cleanup()

    def message(self, **changes):
        return {"id": str(uuid.uuid4()), "thread_id": self.thread, "text": "Exact user text\n@file", **changes}

    def test_search_uses_native_full_text_and_preserves_pagination(self):
        result = self.history.search({"query": "消息内容", "archived": True})
        method, params = next((method, params) for method, params in self.backend.calls if method == "thread/search")
        self.assertEqual(method, "thread/search")
        self.assertEqual(params["searchTerm"], "消息内容")
        self.assertTrue(params["archived"])
        self.assertTrue(params["includeAttachedThreads"])
        self.assertIn("subAgentThreadSpawn", params["sourceKinds"])
        self.assertIsNone(params["cursor"])
        self.history.search({})
        self.assertEqual(self.backend.calls[-1][0], "thread/list")
        self.assertEqual(self.backend.calls[-1][1]["modelProviders"], [])
        self.assertFalse(self.backend.calls[-1][1]["includeAttachedThreads"])

    def test_project_directory_uses_native_cwd_filter_without_content_scan(self):
        self.history.search({"project": str(self.backend.directory)})
        method, params = self.backend.calls[-1]
        self.assertEqual(method, "thread/list")
        self.assertIn(str(self.backend.directory), params["cwd"])
        self.assertTrue(params["useStateDbOnly"])
        self.assertFalse(any(method == "thread/search" for method, _ in self.backend.calls))

    def test_project_name_resolves_registered_roots_and_historical_directories(self):
        def catalog(method, params, timeout=30):
            if method == "project/list":
                return {"data": [{"name": "DesktopTools", "roots": [{"path": "F:\\registered"}]}], "nextCursor": None}
            if "cwd" not in params:
                return {"data": [{"id": "related", "cwd": "F:\\DesktopTools-old"}, {"id": "other", "cwd": "F:\\other"}], "nextCursor": None}
            self.assertEqual(set(params["cwd"]), {"F:\\registered", "F:\\DesktopTools-old"})
            return {"data": [], "nextCursor": None}
        with patch.object(self.backend, "rpc", side_effect=catalog):
            self.history.search({"project": "desktoptools"})

    def test_project_body_search_keeps_matches_inside_the_selected_directory(self):
        def catalog(method, params, timeout=30):
            if method == "thread/list":
                return {"data": [], "nextCursor": None}
            self.assertNotIn("cwd", params)
            return {"data": [{"thread": {"id": "in", "cwd": "F:\\project"}, "snippet": "in"},
                             {"thread": {"id": "out", "cwd": "F:\\other"}, "snippet": "out"}], "nextCursor": None}
        with patch.object(self.backend, "rpc", side_effect=catalog):
            page = self.history.search({"project": "F:\\project", "query": "needle"})
            self.assertEqual([entry["thread"]["id"] for entry in page["data"]], ["in"])

    def test_title_and_body_results_merge_without_duplicates_across_pages(self):
        first = {"id": "a", "updatedAt": 3}
        second = {"id": "b", "updatedAt": 2}
        third = {"id": "c", "updatedAt": 1}
        def catalog(method, params, timeout=30):
            if method == "thread/list":
                return {"data": [first, third], "nextCursor": None}
            return {"data": [{"thread": first, "snippet": "body"}, {"thread": second, "snippet": "body"}], "nextCursor": None}
        with patch.object(self.backend, "rpc", side_effect=catalog):
            page = self.history.search({"query": "same", "limit": 1})
            self.assertEqual([entry["thread"]["id"] for entry in page["data"]], ["a"])
            more = self.history.search({"query": "same", "cursor": page["nextCursor"], "limit": 2})
            self.assertEqual([entry["thread"]["id"] for entry in more["data"]], ["b", "c"])
            self.assertIsNone(more["nextCursor"])
            with self.assertRaises(ValueError):
                self.history.search({"query": "changed", "cursor": page["nextCursor"]})

    def test_slow_full_text_returns_titles_then_continues_without_blocking(self):
        release = threading.Event()
        def catalog(method, params, timeout=30):
            if method == "thread/list":
                return {"data": [{"id": "title", "updatedAt": 2}], "nextCursor": None}
            release.wait(5)
            return {"data": [{"thread": {"id": "body", "updatedAt": 1}, "snippet": "body match"}], "nextCursor": None}
        with patch.object(self.backend, "rpc", side_effect=catalog):
            try:
                started = time.monotonic()
                page = self.history.search({"query": "match"})
                self.assertLess(time.monotonic() - started, 1)
                self.assertEqual([entry["thread"]["id"] for entry in page["data"]], ["title"])
                self.assertTrue(page["pending"])
                release.set()
                more = self.history.search({"query": "match", "cursor": page["nextCursor"]})
                self.assertEqual([entry["thread"]["id"] for entry in more["data"]], ["body"])
                self.assertFalse(more["pending"])
            finally:
                release.set()

    def test_message_is_native_user_input_with_atomic_model_selection(self):
        body = self.message(model="chosen-model", effort="high")
        first = self.history.send(body)
        self.assertEqual(first, self.history.send(body))
        starts = [params for method, params in self.backend.calls if method == "turn/start"]
        self.assertEqual(len(starts), 1)
        self.assertEqual(starts[0]["input"], [{"type": "text", "text": body["text"], "text_elements": []}])
        self.assertEqual(starts[0]["clientUserMessageId"], body["id"])
        self.assertEqual(starts[0]["model"], body["model"])
        self.assertEqual(starts[0]["effort"], body["effort"])
        self.assertNotIn("sandboxPolicy", starts[0])
        self.assertNotIn("parentTurnId", starts[0])
        with self.assertRaises(ValueError):
            self.history.send({**body, "model": "another-model"})

    def test_active_target_uses_same_start_or_steer_entry_point(self):
        self.backend.threads[self.thread] = {"id": self.thread, "status": "model"}
        self.history.send(self.message(model="chosen-model", effort="high"))
        self.assertFalse(any(method == "thread/resume" for method, _ in self.backend.calls))
        self.assertEqual(self.backend.calls[-1][0], "turn/start")

    def test_rich_input_and_explicit_composer_permissions_are_preserved(self):
        inputs = [{"type": "text", "text": "Read @file", "text_elements": [{"byteRange": {"start": 5, "end": 10}}]},
                  {"type": "localImage", "path": "image.png"}]
        self.history.send(self.message(context={"input": inputs, "attachments": [{"path": "input.txt"}],
            "additionalContext": {"selected": {"kind": "untrusted", "value": "selection"}}, "disabledPluginIds": ["disabled"]},
            options={"sandboxPolicy": {"type": "readOnly"}, "approvalPolicy": "on-request"}))
        params = self.backend.calls[-1][1]
        self.assertEqual(params["input"], inputs)
        self.assertEqual(params["sandboxPolicy"], {"type": "readOnly"})
        self.assertEqual(params["disabledPluginIds"], ["disabled"])
        self.assertEqual(params["additionalContext"]["selected"]["value"], "selection")
        self.assertTrue(any(method == "thread/attachment/add" for method, _ in self.backend.calls))

    def test_uncertain_delivery_is_reconciled_without_duplicate_input(self):
        self.backend.lose_response = True
        body = self.message()
        self.assertEqual(self.history.send(body)["status"], "uncertain")
        self.assertEqual(self.history.send(body)["status"], "delivered")
        self.assertEqual(len(self.backend.saved), 1)

    def test_uncertain_delivery_without_receipt_waits_for_reconciliation(self):
        self.backend.lose_response = True
        body = self.message()
        self.history.send(body)
        self.backend.saved.clear()
        self.assertEqual(self.history.send(body)["status"], "uncertain")
        self.assertEqual(len([method for method, _ in self.backend.calls if method == "turn/start"]), 1)

    def test_definite_rejection_can_be_retried_with_the_same_identifier(self):
        body = self.message()
        original = self.backend.rpc

        def rpc(method, params, timeout=30):
            if method == "turn/start":
                raise RpcError("invalid input", -32600)
            return original(method, params, timeout)

        self.backend.rpc = rpc
        with self.assertRaises(RpcError):
            self.history.send(body)
        self.assertEqual(self.history.database.execute("SELECT status FROM deliveries WHERE id=?", (body["id"],)).fetchone()[0], "failed")
        self.backend.rpc = original
        self.assertEqual(self.history.send(body)["status"], "delivered")
        self.assertEqual(len(self.backend.saved), 1)

    def test_owner_routing_uses_existing_backend_and_keeps_exact_text(self):
        body = self.message(model="chosen-model", effort="high")
        peer = {"url": "http://127.0.0.1:1234/#test-token"}
        with patch.object(self.history, "owner", return_value=(peer, "peer-run")), patch("history.peer_request") as request:
            request.side_effect = [self.backend.rpc("model/list", {}), {"data": [self.thread]}, {"turn": {"id": "peer-turn"}}]
            self.assertEqual(self.history.send(body)["turn"]["id"], "peer-turn")
            params = request.call_args.args[2]["params"]
            self.assertEqual(params["input"][0]["text"], body["text"])
        self.assertFalse(any(method == "thread/resume" for method, _ in self.backend.calls))

    def test_read_is_non_mutating_and_returns_history_cursor(self):
        result = self.history.read({"thread_id": self.thread, "cursor": "before"})
        self.assertEqual([turn["id"] for turn in result["turns"]], ["old", "new"])
        self.assertEqual(result["nextCursor"], "older")
        self.assertEqual(self.backend.calls[-1][1]["itemsView"], "full")
        self.assertFalse(any(method == "thread/resume" for method, _ in self.backend.calls))

    def test_native_user_questions_and_approval_remain_answerable(self):
        self.backend.threads[self.thread] = {"id": self.thread}
        self.history.observe({"id": 7, "method": "item/tool/requestUserInput", "params": {
            "threadId": self.thread, "questions": [{"id": "choice", "question": "Which?"}]}})
        request = self.history.read({"thread_id": self.thread})["requests"][0]
        self.history.reply({"thread_id": self.thread, "request_id": request["id"], "answers": {"choice": "one"}})
        self.assertEqual(self.backend.sent[-1], {"id": 7, "result": {"answers": {"choice": {"answers": ["one"]}}}})
        with self.assertRaises(ValueError):
            self.history.reply({"thread_id": self.thread, "request_id": request["id"], "answers": {"choice": "one"}})

    def test_durable_receipt_survives_service_restart(self):
        body = self.message()
        result = self.history.send(body)
        self.history.close()
        self.history = History(self.backend)
        self.assertEqual(self.history.send(body), result)
        self.assertEqual(len(self.backend.saved), 1)


if __name__ == "__main__":
    unittest.main()
