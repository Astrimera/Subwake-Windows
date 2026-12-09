"""Native coordination integration against a local scripted model service."""

import io
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import tempfile
import threading
import time
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from runtime_test_support import CoordinatorClient, RuntimeProcess


@unittest.skipUnless(os.environ.get("CODEY_NATIVE_TEST"), "set CODEY_NATIVE_TEST=1 for the native integration")
class NativeCoordinatorTests(unittest.TestCase):
    def test_catalog_refresh_does_not_block_stream_and_sse_retries_are_observable(self):
        root = Path(__file__).resolve().parent.parent
        catalog = (root / "codex-rs/models-manager/models.json").read_bytes()
        catalog_blocked, release_catalog, release_stream = threading.Event(), threading.Event(), threading.Event()
        attempts = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if attempts:
                    catalog_blocked.set()
                    release_catalog.wait(10)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("ETag", '"catalog-2"' if attempts else '"catalog-1"')
                self.send_header("Content-Length", str(len(catalog)))
                self.end_headers()
                try:
                    self.wfile.write(catalog)
                except OSError:
                    pass

            def do_POST(self):
                attempts.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                response = str(uuid.uuid4())
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("X-Models-Etag", '"catalog-2"')
                self.end_headers()
                events = [{"type": "response.created", "response": {"id": response}}]
                if len(attempts) != 2:
                    events += [{"type": "response.output_item.done", "item": {
                        "type": "message", "role": "assistant", "id": response,
                        "content": [{"type": "output_text", "text": "STREAM_FINISHED"}]}},
                        {"type": "response.completed", "response": {"id": response,
                         "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}}]
                try:
                    self.wfile.write("".join("data: " + json.dumps(event) + "\n\n" for event in events).encode())
                    self.wfile.flush()
                    if len(attempts) == 2:
                        release_stream.wait(10)
                except OSError:
                    pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        previous = os.environ.get("CODEX_HOME")
        supervisor = None
        try:
            with tempfile.TemporaryDirectory() as temporary, ExitStack() as cleanup:
                directory = Path(temporary)
                home = directory / "home"
                home.mkdir()
                os.environ["CODEX_HOME"] = str(home)
                origin = "http://127.0.0.1:" + str(server.server_port)
                provider = '{name="stream_test",base_url="' + origin + '/v1",model_catalog_url="' + origin + '/models",experimental_bearer_token="native-test",wire_api="responses",requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=1,stream_idle_timeout_ms=500}'
                command = [str(root / "codex-rs/target/debug/codex.exe"), "app-server"]
                for setting in ['model_provider="stream_test"', 'model_providers.stream_test=' + provider,
                                'model="gpt-6.1-sol"', 'approval_policy="never"', 'sandbox_mode="read-only"',
                                'features.api_key_model_discovery=true', 'features.guardian_approval=false',
                                'features.plugins=false', 'features.recommended_plugins=false', 'features.apps=false',
                                'features.enable_request_compression=false']:
                    command.extend(["-c", setting])
                output = io.BytesIO()
                supervisor = RuntimeProcess(command, directory / "runtime", output)
                cleanup.callback(supervisor.close)
                cleanup.callback(release_stream.set)
                cleanup.callback(release_catalog.set)
                supervisor.start()
                supervisor.initialize()
                supervisor.rpc("model/list")
                thread = supervisor.rpc("thread/start", {"cwd": str(directory)})["thread"]["id"]
                first_turn = supervisor.rpc("turn/start", {"threadId": thread, "input": [{"type": "text", "text": "First"}]})["turn"]["id"]
                self.assertTrue(catalog_blocked.wait(5), "the response etag must trigger catalog discovery")

                def completed(turn_id):
                    deadline = time.monotonic() + 4
                    while time.monotonic() < deadline:
                        state = supervisor.threads[thread]
                        if state.get("turn", {}).get("id") == turn_id and state.get("status") == "completed":
                            return True
                        time.sleep(.02)
                    return False

                self.assertTrue(completed(first_turn), "blocked catalog discovery delayed the response stream")
                self.assertFalse(release_catalog.is_set())
                release_catalog.set()
                retry_turn = supervisor.rpc("turn/start", {"threadId": thread, "input": [{"type": "text", "text": "Retry"}]})["turn"]["id"]
                self.assertTrue(completed(retry_turn), "SSE idle retry did not finish")
                notifications = [json.loads(line) for line in output.getvalue().splitlines()]
                self.assertTrue(any(item.get("method") == "error" and item.get("params", {}).get("willRetry")
                                    for item in notifications))
                self.assertEqual(len(attempts), 3)
                self.assertEqual(supervisor.threads[thread].get("retries"), 1)
                self.assertFalse(supervisor.threads[thread].get("retrying"))
        finally:
            release_catalog.set()
            release_stream.set()
            server.shutdown()
            server.server_close()
            if previous is None:
                os.environ.pop("CODEX_HOME", None)
            else:
                os.environ["CODEX_HOME"] = previous

    def test_parallel_workers_steering_receipts_and_persistent_conversation(self):
        root = Path(__file__).resolve().parent.parent
        requests = []
        summaries = []
        counts = {}
        lock = threading.Lock()
        release_workers = threading.Event()
        primary = "gpt-6.1-sol"
        correction_sent = threading.Event()
        check = "Write-Output CodeYCoordinatorChecked"
        root_script = "\n".join([
            'const a = await tools.codey__agent_tasks({action:"create",title:"实现任务",checks:[' + json.dumps(check) + ']});',
            'const b = await tools.codey__agent_tasks({action:"create",title:"验证任务",checks:[' + json.dumps(check) + ']});',
            'text(await tools.codey__spawn_agent({task_name:"worker_a",task_summary:"Implement feature",message:"CODEY_TASK="+a.id+" implement the assignment",fork_turns:"none",model:' + json.dumps(primary) + ',reasoning_effort:"high"}));',
            'text(await tools.codey__spawn_agent({task_name:"worker_b",message:"CODEY_TASK="+b.id+" verify the assignment",fork_turns:"none",model:' + json.dumps(primary) + ',reasoning_effort:"high"}));',
        ])

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                thread = self.headers.get("thread-id")
                serialized = json.dumps(body, ensure_ascii=False)
                summary = "Update a short description of a user's CodeY conversation" in serialized
                if summary and not thread:
                    thread = "prompt-summary"
                with lock:
                    if summary:
                        index = len(summaries)
                        summaries.append(body)
                        is_root = False
                    else:
                        requests.append({"thread": thread, "body": body})
                        index = counts.get(thread, 0)
                        counts[thread] = index + 1
                        is_root = thread == requests[0]["thread"]
                script = None
                text = "执行结果已完成。"
                if summary:
                    text = "实现并验证项目功能"
                    if "CODEY_PRIORITIZE_WINDOWS" in serialized:
                        text += "，优先验证 Windows"
                elif is_root and index == 0:
                    script = root_script
                elif is_root and "CODEY_PRIORITIZE_WINDOWS" in serialized and not correction_sent.is_set():
                    correction_sent.set()
                    script = 'text(await tools.codey__followup_task({target:"/root/worker_a",message:"CODEY_PRIORITIZE_WINDOWS"}));'
                elif is_root:
                    text = "两个任务已通过验证，产物已就绪。" if "CodeY worker event" in serialized else "已安排两个执行代理，可以继续告诉我你的要求。"
                elif index == 0:
                    release_workers.wait(20)
                    task = re.search(r"CODEY_TASK=([0-9a-f-]+)", serialized).group(1)
                    artifact = "output-" + thread[-8:] + ".txt"
                    script = "\n".join([
                        'const lease = await tools.codey__agent_tasks({action:"claim",task_id:' + json.dumps(task) + '});',
                        'text(await tools.exec_command({cmd:' + json.dumps(check) + '}));',
                        'text(await tools.exec_command({cmd:' + json.dumps("[System.IO.File]::WriteAllText('" + artifact + "','verified')") + '}));',
                        'text(await tools.codey__agent_tasks({action:"complete",task_id:' + json.dumps(task) + ',lease:lease.lease,outputs:[' + json.dumps(artifact) + '],result:"verified"}));',
                    ])
                events = [{"type": "response.created", "response": {"id": "response-" + str(index)}}]
                if script:
                    item = {"type": "custom_tool_call", "call_id": thread + "-" + str(index), "name": "exec", "input": script}
                    for tool in body.get("tools", []):
                        if tool.get("type") == "namespace" and any(child.get("name") == "exec" for child in tool.get("tools", [])):
                            item["namespace"] = tool["name"]
                    events.append({"type": "response.output_item.done", "item": item})
                else:
                    events.append({"type": "response.output_item.done", "item": {
                        "type": "message", "role": "assistant", "id": thread + "-message-" + str(index),
                        "content": [{"type": "output_text", "text": text}]}})
                events.append({"type": "response.completed", "response": {"id": "response-" + str(index),
                    "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}})
                data = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        previous = {key: os.environ.get(key) for key in ("CODEX_HOME", "CODEY_AGENT_DIR")}
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            home = directory / "home"
            home.mkdir()
            (home / "auth.json").write_text(json.dumps({"OPENAI_API_KEY": "codey-synthetic-test"}), encoding="utf8")
            source = directory / "source"
            source.mkdir()
            os.environ["CODEX_HOME"] = str(home)
            os.environ["CODEY_AGENT_DIR"] = str(directory / "roles")
            provider = '{name="coordinator_test",base_url="http://127.0.0.1:' + str(server.server_port) + '/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=0}'
            command = [str(root / "codex-rs/target/debug/codex.exe"), "app-server"]
            for setting in ['model_provider="coordinator_test"', 'model_providers.coordinator_test=' + provider,
                            'model="' + primary + '"', 'approval_policy="never"', 'sandbox_mode="danger-full-access"',
                            'features.multi_agent_v2={enabled=true,non_code_mode_only=false}', 'features.code_mode=true',
                            'features.code_mode_host_grpc=true', 'features.plugins=false', 'features.recommended_plugins=false',
                            'cli_auth_credentials_store="file"',
                            'features.apps=false', 'features.enable_request_compression=false',
                            'model_catalog_json=' + json.dumps(str(root / "codex-rs/models-manager/models.json"))]:
                command.extend(["-c", setting])
            supervisor = RuntimeProcess(command, directory / "runtime", standalone=True)
            coordinator = CoordinatorClient(supervisor)
            def wait_for(predicate, timeout=35):
                deadline = time.monotonic() + timeout
                while time.monotonic() < deadline:
                    if predicate():
                        return
                    time.sleep(0.05)
                snapshot = coordinator.snapshot()
                snapshot.pop("models", None)
                snapshot["model_request_counts"] = counts
                (root / "desktop/logs/coordinator-native-state.json").write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf8")
                self.fail(json.dumps(snapshot, ensure_ascii=False, default=str)[-12000:])
            try:
                supervisor.start()
                supervisor.request("/api/custom-models/add", {
                    "model": "codey-summary-test", "url": f"http://127.0.0.1:{server.server_port}/v1",
                    "input_price": .01, "output_price": .01,
                })
                session_id = coordinator.create(str(source), primary)["id"]
                attachment = source / "input.txt"
                attachment.write_text("Native attachment contract regression", encoding="utf8")
                coordinator.message(session_id, "实现并验证这个项目功能。", str(uuid.uuid4()), {
                    "input": [{"type": "text", "text": "实现并验证这个项目功能。", "text_elements": []}],
                    "attachments": [{"path": str(attachment)}], "responseItems": [{"type": "message", "content": []}],
                    "additionalDeveloperInstructions": "Inspect the attached project context."})
                wait_for(lambda: len(counts) == 3 and any("已安排" in message["text"] for message in coordinator.snapshot(session_id)["messages"]))
                by_name = {agent["name"]: agent for agent in coordinator.snapshot(session_id)["agents"] if agent.get("name")}
                self.assertEqual(by_name["/root/worker_a"]["task_summary"], "Implement feature")
                self.assertIn("verify the assignment", by_name["/root/worker_b"]["task_summary"])
                self.assertEqual(by_name["/root/worker_a"]["model"], primary)
                coordinator.message(session_id, "CODEY_PRIORITIZE_WINDOWS", str(uuid.uuid4()))
                wait_for(correction_sent.is_set)
                release_workers.set()
                wait_for(lambda: len(coordinator.snapshot(session_id)["tasks"]) == 2 and all(task["state"] == "completed" for task in coordinator.snapshot(session_id)["tasks"]))
                wait_for(lambda: any("产物已就绪" in message["text"] for message in coordinator.snapshot(session_id)["messages"]))
                wait_for(lambda: (coordinator.session(session_id).get("prompt_summary") or {}).get("text") ==
                         "实现并验证项目功能，优先验证 Windows")
                self.assertTrue(all(not request.get("tools") for request in summaries))
                child_requests = [item for item in requests if item["thread"] != requests[0]["thread"]]
                self.assertTrue(any("CODEY_PRIORITIZE_WINDOWS" in json.dumps(item["body"]) for item in child_requests))
                for task in coordinator.snapshot(session_id)["tasks"]:
                    self.assertEqual(coordinator.artifact(session_id, task["outputs"][0]["path"])["text"], "verified")
                original_thread = coordinator.snapshot(session_id)["sessions"][0]["thread_id"]
                supervisor.close()
                supervisor.start()
                self.assertIn("优先验证 Windows", coordinator.session(session_id)["prompt_summary"]["text"])
                coordinator.message(session_id, "STATUS_AFTER_RESTART", str(uuid.uuid4()))
                wait_for(lambda: not coordinator.snapshot(session_id)["inbox"])
                self.assertEqual(coordinator.snapshot(session_id)["sessions"][0]["thread_id"], original_thread)
            finally:
                release_workers.set()
                supervisor.close()
                server.shutdown()
                server.server_close()
                for key, value in previous.items():
                    if value is None:
                        os.environ.pop(key, None)
                    else:
                        os.environ[key] = value


if __name__ == "__main__":
    unittest.main()
