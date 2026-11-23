import io
from contextlib import ExitStack, closing
import json
import os
import sqlite3
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import tempfile
import threading
import time
import unittest
import uuid

from runtime_test_support import RuntimeProcess


@unittest.skipUnless(os.environ.get("CODEY_NATIVE_TEST") == "1", "set CODEY_NATIVE_TEST=1 to run the native backend")
class NativeHistoryTests(unittest.TestCase):
    def test_agent_searches_reads_and_sends_user_input_to_another_backend_with_model_override(self):
        root = Path(__file__).resolve().parent.parent
        target_id = None
        counts = {}
        requests = []
        project_directory = None
        message_id = str(uuid.uuid4())
        exact_text = "CODEY_EXACT_HISTORY_USER_MESSAGE\n保留原文与换行"
        primary, secondary = "gpt-6.1-sol", "gpt-6.1-terra"

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                thread = self.headers.get("thread-id")
                index = counts.get(thread, 0)
                counts[thread] = index + 1
                requests.append({"thread": thread, "body": body})
                response_id = str(uuid.uuid4())
                if thread != target_id and index == 0:
                    args = json.dumps({"thread_id": target_id, "text": exact_text, "model": secondary,
                                       "effort": "high", "id": message_id}, ensure_ascii=False)
                    script = '\n'.join([
                        'text(await tools.codey__search_threads({project:' + json.dumps(project_directory) + '}));',
                        'text(await tools.codey__read_thread({thread_id:' + json.dumps(target_id) + '}));',
                        'text(await tools.codey__send_to_thread(' + args + '));',
                        'text(await tools.codey__send_to_thread(' + args + '));',
                    ])
                    item = {"type": "custom_tool_call", "call_id": response_id, "name": "exec", "input": script}
                else:
                    item = {"type": "message", "role": "assistant", "id": response_id,
                            "content": [{"type": "output_text", "text": "CODEY_HISTORY_NATIVE_OK"}]}
                events = [{"type": "response.created", "response": {"id": response_id}},
                          {"type": "response.output_item.done", "item": item},
                          {"type": "response.completed", "response": {"id": response_id,
                           "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}}]
                data = ''.join('data: ' + json.dumps(event, ensure_ascii=False) + '\n\n' for event in events).encode('utf8')
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        previous = {key: os.environ.get(key) for key in ("CODEX_HOME", "NO_PROXY")}
        services = []
        try:
            with tempfile.TemporaryDirectory() as temporary, ExitStack() as cleanup:
                directory = Path(temporary)
                project_directory = str(directory)
                home = directory / "home"
                home.mkdir()
                os.environ.update(CODEX_HOME=str(home), NO_PROXY="127.0.0.1,localhost")
                provider = '{name="history_test",base_url="http://127.0.0.1:' + str(server.server_port) + '/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=0}'
                command = [str(root / "codex-rs/target/debug/codex.exe"), "app-server"]
                for setting in ['model_provider="history_test"', 'model_providers.history_test=' + provider,
                                'model="' + primary + '"', 'approval_policy="never"', 'sandbox_mode="danger-full-access"',
                                'features.multi_agent_v2={enabled=true,non_code_mode_only=false}', 'features.code_mode=true',
                                'features.plugins=false', 'features.recommended_plugins=false', 'features.apps=false',
                                'features.enable_request_compression=false',
                                'model_catalog_json=' + json.dumps(str(root / "codex-rs/models-manager/models.json"))]:
                    command.extend(["-c", setting])
                for name in ("original", "coordinator"):
                    service = RuntimeProcess(command, directory / name, io.BytesIO())
                    services.append(service)
                    cleanup.callback(service.close)
                    service.start()
                    service.initialize()
                original, coordinator = services

                def wait_for(predicate):
                    deadline = time.monotonic() + 35
                    while time.monotonic() < deadline:
                        if predicate():
                            return
                        time.sleep(.05)
                    self.fail("native history workflow did not complete")

                target_id = original.rpc("thread/start", {"cwd": str(directory)})["thread"]["id"]
                original.rpc("thread/name/set", {"threadId": target_id, "name": "历史搜索测试"})
                original.rpc("turn/start", {"threadId": target_id, "input": [{"type": "text", "text": "CODEY_HISTORY_BODY_NEEDLE", "text_elements": []}]})
                wait_for(lambda: original.threads[target_id].get("status") == "completed")
                recent = coordinator.request("/api/history/search", {})
                self.assertIn(target_id, [entry["thread"]["id"] for entry in recent["data"]])
                scoped = coordinator.request("/api/history/search", {"project": str(directory)})
                self.assertIn(target_id, [entry["thread"]["id"] for entry in scoped["data"]])
                coordinator.rpc("project/create", {"name": "CodeYHistoryProject", "roots": [{"path": str(directory)}], "idempotencyKey": str(uuid.uuid4())})
                named = coordinator.request("/api/history/search", {"project": "CodeYHistoryProject"})
                self.assertIn(target_id, [entry["thread"]["id"] for entry in named["data"]])
                found = coordinator.request("/api/history/search", {"query": "CODEY_HISTORY_BODY_NEEDLE"})
                deadline = time.monotonic() + 20
                while not found["data"] and found.get("pending") and time.monotonic() < deadline:
                    time.sleep(.1)
                    found = coordinator.request("/api/history/search", {
                        "query": "CODEY_HISTORY_BODY_NEEDLE", "cursor": found["nextCursor"]})
                self.assertIn(target_id, [entry["thread"]["id"] for entry in found["data"]])
                self.assertEqual(coordinator.request("/api/history/read", {"thread_id": target_id})["thread"]["id"], target_id)
                source_id = coordinator.rpc("thread/start", {"cwd": str(directory)})["thread"]["id"]
                coordinator.rpc("turn/start", {"threadId": source_id, "input": [{"type": "text", "text": "Run the history tool workflow.", "text_elements": []}]})
                wait_for(lambda: coordinator.threads[source_id].get("status") == "completed" and counts.get(target_id, 0) >= 2)
                wait_for(lambda: original.threads[target_id].get("status") == "completed")
                self.assertEqual(counts[target_id], 2, "retry duplicated the target turn")
                target_request = [request["body"] for request in requests if request["thread"] == target_id][-1]
                self.assertEqual(target_request["model"], secondary)
                self.assertEqual(target_request["reasoning"]["effort"], "high")
                users = [item for item in target_request["input"] if item.get("role") == "user"]
                self.assertEqual(users[-1]["content"], [{"type": "input_text", "text": exact_text}])
                self.assertIn("CODEY_HISTORY_BODY_NEEDLE", json.dumps(users))
                history = original.rpc("thread/read", {"threadId": target_id, "includeTurns": True})
                self.assertIn(message_id, json.dumps(history))
                source_history = coordinator.rpc("thread/read", {"threadId": source_id, "includeTurns": True})
                with closing(sqlite3.connect(coordinator.directory / "history.sqlite3")) as db:
                    status, response = db.execute("SELECT status,response FROM deliveries WHERE id=?", (message_id,)).fetchone()
                self.assertEqual(status, "delivered")
                self.assertEqual(json.loads(response)["model"], secondary)
                self.assertNotIn("History request failed", json.dumps(source_history))
                self.assertNotIn("Historical conversation tools require", json.dumps(source_history))
                original.rpc("thread/archive", {"threadId": target_id})
                archived = coordinator.request("/api/history/search", {"query": "历史搜索测试", "archived": True})
                self.assertIn(target_id, [entry["thread"]["id"] for entry in archived["data"]])
                cold = coordinator.request("/api/history/send", {"thread_id": target_id, "id": str(uuid.uuid4()), "text": "CODEY_ARCHIVED_RESUME"})
                self.assertEqual(cold["status"], "delivered")
                wait_for(lambda: coordinator.threads.get(target_id, {}).get("status") == "completed")
        finally:
            server.shutdown()
            server.server_close()
            server_thread.join(timeout=5)
            for key, value in previous.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value


if __name__ == "__main__":
    unittest.main()
