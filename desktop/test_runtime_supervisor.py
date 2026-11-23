import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from runtime_supervisor import Supervisor
from custom_models import CustomModels
from chat_completions import chat_request


BACKEND = r'''
import json,sys,uuid,os,time
from pathlib import Path
for line in sys.stdin:
    request=json.loads(line)
    method=request.get("method")
    if Path(__file__).with_name("hang-"+str(os.getpid())).exists():
        continue
    params=request.get("params") or {}
    if method=="initialize": result={"userAgent":"CodeY-test"}
    elif method=="model/list": result={"data":[{"id":"test-model","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]}
    elif method=="thread/list": result={"data":[]}
    elif method=="proxy-bypass": result={"no_proxy":os.environ.get("NO_PROXY","")}
    elif method=="stop-reading":
        print(json.dumps({"id":request["id"],"result":{}}),flush=True)
        time.sleep(60)
        continue
    elif method=="thread/resume": result={"thread":{"id":params["threadId"],"cwd":"test"}}
    elif method=="turn/start":
        turn={"id":uuid.uuid4().hex,"items":[],"status":"inProgress","error":None}
        print(json.dumps({"method":"turn/started","params":{"threadId":params["threadId"],"turn":turn}}),flush=True)
        result={"turn":turn}
    elif method=="thread/settings/update": result={}
    elif method=="turn/settings/update": result={"status":"applied"}
    elif method=="server-request":
        print(json.dumps({"id":request["id"],"method":"item/tool/requestUserInput","params":{}}),flush=True)
        result={}
    elif method=="turn/interrupt":
        turn={"id":params["turnId"],"items":[],"status":"interrupted","error":None}
        print(json.dumps({"method":"turn/completed","params":{"threadId":params["threadId"],"turn":turn}}),flush=True)
        result={}
    else: result={}
    if "id" in request: print(json.dumps({"id":request["id"],"result":result}),flush=True)
'''


class ChatFormattingTests(unittest.TestCase):
    def test_injected_tool_context_can_omit_call_identifier(self):
        for identifier in ({}, {"call_id": None}):
            request, _ = chat_request({"model": "local-test", "input": [
                {"type": "function_call_output", "output": "Desktop tool context", **identifier},
                {"type": "message", "role": "user", "content": "Hello"}]})
            self.assertEqual(request["messages"], [
                {"role": "user", "content": "Prior tool output:\nDesktop tool context"},
                {"role": "user", "content": "Hello"}])

    def test_matched_tool_result_keeps_its_identifier(self):
        request, _ = chat_request({"model": "local-test", "input": [
            {"type": "function_call", "name": "calculate", "call_id": "call-test", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "call-test", "output": "42"}]})
        self.assertEqual(request["messages"][-1], {"role": "tool", "tool_call_id": "call-test", "content": "42"})


class RuntimeTests(unittest.TestCase):
    def test_model_progress_is_not_refreshed_by_history_queries_and_old_retry_events(self):
        self.supervisor.observe({"method": "thread/started", "params": {"thread": {"id": "progress-thread"}}})
        self.supervisor.observe({"method": "turn/started", "params": {"threadId": "progress-thread", "turn": {"id": "current", "status": "inProgress"}}})
        with self.supervisor.lock:
            self.supervisor.threads["progress-thread"]["last_progress_at"] = (time.time() - 90) * 1000
        self.supervisor.observe({"result": {"thread": {"id": "progress-thread"}}}, {"method": "thread/read", "params": {"threadId": "progress-thread"}})
        self.supervisor.observe({"method": "error", "params": {"threadId": "progress-thread", "turnId": "old", "willRetry": True, "error": {"message": "old retry"}}})
        state = next(thread for thread in self.supervisor.snapshot()["threads"] if thread["id"] == "progress-thread")
        self.assertTrue(state["stalled"])
        self.assertFalse(state.get("retrying"))
        self.supervisor.observe({"method": "item/reasoning/summaryTextDelta", "params": {"threadId": "progress-thread", "turnId": "current", "delta": "progress"}})
        state = next(thread for thread in self.supervisor.snapshot()["threads"] if thread["id"] == "progress-thread")
        self.assertFalse(state["stalled"])

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = Path(self.temporary.name)
        backend = self.directory / "backend.py"
        backend.write_text(BACKEND, encoding="utf8")
        self.output = io.BytesIO()
        self.supervisor = Supervisor([sys.executable, "-u", str(backend)], self.directory / "runtime",
                                     self.output, ping_interval=0.1, ping_timeout=1)
        self.supervisor.start()
        self.supervisor.initialize_params = {"clientInfo": {"name": "test"}, "capabilities": {"experimentalApi": True}}
        self.supervisor.rpc("initialize", self.supervisor.initialize_params)
        self.supervisor.ready = True
        self.supervisor.status = "running"

    def tearDown(self):
        self.supervisor.close()
        self.temporary.cleanup()

    def wait_for(self, predicate, timeout=8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            self.supervisor.stop.wait(0.02)
        self.fail("runtime condition did not complete")

    def test_rpc_and_model_catalog(self):
        self.supervisor.load_models()
        self.assertEqual(self.supervisor.models[0]["id"], "test-model")
        self.assertEqual(self.supervisor.rpc("turn/settings/update", {"threadId": "thread", "turnId": "turn"})["status"], "applied")

    def test_backend_bypasses_proxies_for_local_services(self):
        bypass = self.supervisor.rpc("proxy-bypass")["no_proxy"].split(",")
        self.assertTrue({"127.0.0.1", "localhost", "::1"}.issubset(bypass))

    def test_local_model_relay_avoids_configured_proxy(self):
        class Endpoint(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"LOCAL_MODEL_RELAY_OK")

        endpoint = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
        threading.Thread(target=endpoint.serve_forever, daemon=True).start()
        try:
            models = CustomModels(self.directory / "models.json")
            entry = models.add({"model": "local-test", "url": f"http://127.0.0.1:{endpoint.server_port}/v1"})
            with patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:1", "NO_PROXY": ""}), patch("urllib.request.proxy_bypass", return_value=False):
                upstream, _, chunks = models.relay({"model": entry["id"], "input": []})
                with upstream:
                    self.assertEqual(b"".join(chunks), b"LOCAL_MODEL_RELAY_OK")
        finally:
            endpoint.shutdown()
            endpoint.server_close()

    def test_catalog_refresh_publishes_all_pages_and_preserves_previous_on_failure(self):
        first = {"data": [{"id": "old-model"}], "nextCursor": "next"}
        last = {"data": [{"id": "new-model"}]}
        with patch.object(self.supervisor, "rpc", side_effect=[first, last, first, TimeoutError()]) as rpc:
            models = self.supervisor.load_models(on_miss=True)
            self.assertEqual([entry["id"] for entry in models], ["old-model", "new-model"])
            self.assertEqual(rpc.call_args.args[1]["cursor"], "next")
            self.assertEqual(self.supervisor.load_models(on_miss=True), models)
            self.assertEqual(rpc.call_count, 2)
            self.assertEqual(self.supervisor.load_models(), models)
        self.supervisor.observe({"result": last}, {"method": "model/list", "params": {"cursor": "next"}})
        self.assertEqual(self.supervisor.models, models)

    def test_state_endpoint_requires_local_token(self):
        url = self.supervisor.url + "/api/state"
        with self.assertRaises(HTTPError) as error:
            urlopen(url)
        self.assertEqual(error.exception.code, 403)
        error.exception.close()
        request = Request(url, headers={"Authorization": "Bearer " + self.supervisor.token})
        with urlopen(request) as response:
            self.assertEqual(json.load(response)["status"], "running")

    def test_cross_origin_control_is_rejected(self):
        request = Request(self.supervisor.url + "/api/restart", data=b"{}",
                          headers={"Authorization": "Bearer " + self.supervisor.token, "Origin": "https://example.com"})
        with self.assertRaises(HTTPError) as error:
            urlopen(request)
        self.assertEqual(error.exception.code, 403)
        error.exception.close()
        self.assertEqual(self.supervisor.restarts, 0)

    def test_process_exit_restarts_and_recovers_active_thread(self):
        self.supervisor.rpc("turn/start", {"threadId": "thread", "input": []})
        self.wait_for(lambda: "thread" in self.supervisor.threads)
        previous = self.supervisor.child.pid
        previous_run = self.supervisor.run_id
        self.supervisor.child.kill()
        self.wait_for(lambda: self.supervisor.restarts == 1 and self.supervisor.status == "running")
        self.wait_for(lambda: self.supervisor.threads["thread"]["status"] == "model")
        self.assertNotEqual(previous, self.supervisor.child.pid)
        self.assertIn(previous_run, self.supervisor.recovered_runs)

    def test_client_response_ids_survive_forwarding(self):
        self.supervisor.input_message({"id": 123, "method": "thread/list", "params": {}})
        self.wait_for(lambda: b'"id":123' in self.output.getvalue())
        messages = [json.loads(line) for line in self.output.getvalue().splitlines()]
        self.assertTrue(any(message.get("id") == 123 and "result" in message for message in messages))

    def test_unresponsive_live_process_is_restarted(self):
        previous = self.supervisor.child.pid
        (self.directory / ("hang-" + str(previous))).touch()
        self.wait_for(lambda: self.supervisor.restarts == 1 and self.supervisor.status == "running")
        self.assertNotEqual(previous, self.supervisor.child.pid)
        self.assertEqual(self.supervisor.rpc("thread/list"), {"data": []})

    def test_full_stdin_pipe_keeps_watchdog_and_panel_responsive(self):
        self.supervisor.rpc("stop-reading")
        child = self.supervisor.child
        sender = threading.Thread(target=self.supervisor.input_message, args=({
            "id": 901, "method": "blocked-request", "params": {"text": "x" * 1_000_000}},), daemon=True)
        sender.start()
        time.sleep(0.1)
        try:
            acquired = self.supervisor.lock.acquire(timeout=0.2)
            if acquired:
                self.supervisor.lock.release()
            self.assertTrue(acquired, "a full child stdin pipe must not hold the supervisor state lock")
            request = Request(self.supervisor.url + "/api/state",
                              headers={"Authorization": "Bearer " + self.supervisor.token})
            with urlopen(request, timeout=0.5) as response:
                self.assertEqual(json.load(response)["pid"], child.pid)
            self.wait_for(lambda: self.supervisor.child.pid != child.pid and self.supervisor.status == "running")
            self.assertEqual(self.supervisor.snapshot()["status"], "running")
            self.assertEqual(self.supervisor.rpc("thread/list"), {"data": []})
        finally:
            if sender.is_alive():
                child.kill()
            sender.join(timeout=5)

    def test_null_capabilities_are_normalized(self):
        self.supervisor.input_message({"id": 400, "method": "initialize", "params": {"capabilities": None}})
        self.wait_for(lambda: b'"id":400' in self.output.getvalue())
        self.assertTrue(self.supervisor.initialize_params["capabilities"]["experimentalApi"])

    def test_panel_settings_are_reflected_in_runtime_state(self):
        self.supervisor.rpc("thread/settings/update", {"threadId": "thread", "model": "test-model", "effort": "high"})
        state = self.supervisor.threads["thread"]
        self.assertEqual(state["model"], "test-model")
        self.assertEqual(state["effort"], "high")

    def test_child_is_recovered_through_its_parent(self):
        self.supervisor.threads["child"] = {"id": "child", "status": "model", "source": {"subagent": {}}}
        self.supervisor.child.kill()
        self.wait_for(lambda: self.supervisor.restarts == 1 and self.supervisor.status == "running")
        self.wait_for(lambda: self.supervisor.threads["child"]["status"] == "interrupted")

    def test_server_requests_do_not_consume_client_response_ids(self):
        self.supervisor.input_message({"id": 500, "method": "server-request", "params": {}})
        self.wait_for(lambda: len([line for line in self.output.getvalue().splitlines() if json.loads(line).get("id") == 500]) == 2)
        self.assertNotIn(500, self.supervisor.pending)

    def test_idle_roots_are_reloaded_after_restart(self):
        self.supervisor.threads["idle"] = {"id": "idle", "status": "completed"}
        self.supervisor.child.kill()
        self.wait_for(lambda: self.supervisor.restarts == 1 and self.supervisor.status == "running")
        self.wait_for(lambda: self.supervisor.threads["idle"].get("cwd") == "test")
        self.assertEqual(self.supervisor.threads["idle"]["status"], "idle")

    def test_late_tool_notifications_keep_completed_turn_idle(self):
        self.supervisor.observe({"method": "turn/started", "params": {"threadId": "thread", "turn": {"id": "done", "status": "inProgress"}}})
        self.supervisor.observe({"method": "turn/completed", "params": {"threadId": "thread", "turn": {"id": "done", "status": "completed"}}})
        self.supervisor.observe({"method": "item/completed", "params": {"threadId": "thread", "turnId": "done", "item": {}}})
        self.assertEqual(self.supervisor.threads["thread"]["status"], "completed")

    def test_initialization_timeout_preserves_the_client_request(self):
        self.supervisor.ready = False
        (self.directory / ("hang-" + str(self.supervisor.child.pid))).touch()
        self.supervisor.input_message({"id": 700, "method": "initialize", "params": {"clientInfo": {"name": "test"}}})
        self.wait_for(lambda: any(json.loads(line).get("id") == 700 for line in self.output.getvalue().splitlines()))
        response = next(json.loads(line) for line in self.output.getvalue().splitlines() if json.loads(line).get("id") == 700)
        self.assertIn("result", response)
        self.assertEqual(self.supervisor.restarts, 1)

    def test_failed_resume_and_readonly_metadata_do_not_claim_ownership(self):
        pending = {"method": "thread/resume", "params": {"threadId": "external"}}
        self.supervisor.observe({"error": {"message": "thread already has an active writer"}}, pending)
        self.supervisor.observe({"result": {"thread": {"id": "external", "cwd": "other"}}}, {"method": "thread/read", "params": {"threadId": "external"}})
        self.assertNotIn("external", self.supervisor.threads)

    def test_status_writer_retries_temporary_reader_contention(self):
        path = self.directory / "atomic.json"
        Supervisor.write_json(path, {"value": 1})
        reader = path.open(encoding="utf8")
        release = threading.Timer(0.05, reader.close)
        release.start()
        try:
            Supervisor.write_json(path, {"value": 2})
        finally:
            release.join()
            reader.close()
        self.assertEqual(json.loads(path.read_text(encoding="utf8"))["value"], 2)
        self.assertEqual(list(self.directory.glob("atomic.json.*.tmp")), [])


if __name__ == "__main__":
    unittest.main()
