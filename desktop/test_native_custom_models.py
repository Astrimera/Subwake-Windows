"""Exercise the settings API and native Responses routing, including subagents."""

from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
import urllib.request
import uuid

from coordinator import Coordinator
from runtime_supervisor import Supervisor


@unittest.skipUnless(os.name == "nt" and os.environ.get("CODEY_NATIVE_TEST"), "run on Windows with CODEY_NATIVE_TEST=1")
class CustomModelTests(unittest.TestCase):
    def test_add_select_spawn_and_remove_custom_model(self):
        root = Path(__file__).resolve().parent.parent
        calls = []
        custom_id = None

        class Endpoint(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path != "/external/v1/models" or self.headers.get("Authorization") != "Bearer vendor-test-key":
                    self.send_error(401)
                    return
                catalog = {"data": [
                    {"id": "vendor/model", "name": "External test", "effort": {"supported_levels": ["low", "high"]}},
                    {"id": "vendor/alternate", "context_window": 65536, "input_modalities": ["text", "image"]},
                    {"id": "vendor/model"},
                ]}
                payload = json.dumps(catalog).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append((self.path, self.headers.get("Authorization"), body))
                identifier = str(uuid.uuid4())
                if self.path == "/chat/v1/chat/completions":
                    if body["model"] == "vendor/text-only" and "tools" in body:
                        self.send_response(400)
                        self.end_headers()
                        self.wfile.write(b'{"error":{"code":"unsupported_parameter","param":"tools"}}')
                        return
                    receipt = any(m["role"] == "tool" and "NATIVE_CHAT_TOOL_OK" in m["content"] for m in body["messages"])
                    if receipt or body["model"] == "vendor/text-only":
                        deltas = [({"content": "CHAT_"}, None), ({"content": "OK"}, "stop")]
                    else:
                        name = next(t["function"]["name"] for t in body["tools"] if t["function"]["name"] == "exec")
                        args = json.dumps({"input": 'text("NATIVE_CHAT_TOOL_OK")'})
                        deltas = [({"tool_calls": [{"index": 0, "id": "probe_1", "function": {"name": name, "arguments": args[:8]}}]}, None),
                                  ({"tool_calls": [{"index": 0, "function": {"arguments": args[8:]}}]}, "tool_calls")]
                    data = "".join("data: " + json.dumps({"choices": [{"delta": delta, "finish_reason": finish}]}) + "\n\n"
                                   for delta, finish in deltas).encode() + b"data: [DONE]\n\n"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                if self.path.startswith("/default/") and len([call for call in calls if call[0].startswith("/default/")]) == 1:
                    command = '\n'.join([
                        'const catalog = await tools.codey__list_models({});',
                        'text(catalog);',
                        'if (!JSON.stringify(catalog).includes(' + json.dumps(custom_id) + ')) exit();',
                        'text(await tools.codey__spawn_agent({task_name:"verify_custom",message:"Reply with CUSTOM_MODEL_OK",fork_turns:"none",model:' + json.dumps(custom_id) + ',reasoning_effort:"low"}));',
                    ])
                    item = {"type": "custom_tool_call", "call_id": identifier, "name": "exec", "input": command}
                    for tool in body.get("tools", []):
                        if tool.get("type") == "namespace" and any(child.get("name") == "exec" for child in tool.get("tools", [])):
                            item["namespace"] = tool["name"]
                else:
                    text = "CUSTOM_MODEL_OK" if body["model"] == "vendor/model" else "NATIVE_MODEL_OK"
                    item = {"type": "message", "role": "assistant", "id": identifier,
                            "content": [{"type": "output_text", "text": text}]}
                events = [{"type": "response.created", "response": {"id": identifier}},
                          {"type": "response.output_item.done", "item": item},
                          {"type": "response.completed", "response": {"id": identifier, "usage": {
                              "input_tokens": 10, "output_tokens": 5, "total_tokens": 15}}}]
                data = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        previous = os.environ.get("CODEX_HOME")
        try:
            with tempfile.TemporaryDirectory() as temporary, ExitStack() as cleanup:
                directory = Path(temporary)
                home = directory / "home"
                home.mkdir()
                os.environ["CODEX_HOME"] = str(home)
                origin = f"http://127.0.0.1:{server.server_port}"
                provider = '{name="model_test",base_url="' + origin + '/default/v1",wire_api="responses",requires_openai_auth=false}'
                command = [str(root / "codex-rs/target/debug/codex.exe"), "app-server"]
                for option in ['model_provider="model_test"', 'model_providers.model_test=' + provider,
                               'model="gpt-6.1-sol"', 'approval_policy="never"', 'sandbox_mode="read-only"',
                               'features.multi_agent_v2={enabled=true,non_code_mode_only=false}', 'features.code_mode=true',
                               'features.step_model_switching=true',
                               'features.code_mode_host_grpc=true', 'features.plugins=false', 'features.apps=false',
                               'features.enable_request_compression=false',
                               'model_catalog_json=' + json.dumps(str(root / "codex-rs/models-manager/models.json"))]:
                    command.extend(["-c", option])
                wire = io.BytesIO()
                registry = directory / "custom-models.json"
                supervisor = Supervisor(command, directory / "runtime", wire, custom_models_path=registry)
                cleanup.callback(supervisor.close)
                supervisor.coordinator = Coordinator(supervisor)
                supervisor.start()
                supervisor.initialize_params = {"clientInfo": {"name": "codey_custom_model_test", "version": "1"},
                                                "capabilities": {"experimentalApi": True}}
                supervisor.rpc("initialize", supervisor.initialize_params)
                supervisor.send({"method": "initialized"})
                supervisor.ready, supervisor.status = True, "running"
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

                def request(path, body=None):
                    http_request = urllib.request.Request(supervisor.url + path,
                        data=None if body is None else json.dumps(body).encode(), headers={
                            "Authorization": "Bearer " + supervisor.token, "Origin": supervisor.url,
                            "Content-Type": "application/json"})
                    with opener.open(http_request, timeout=20) as response:
                        return json.load(response)

                settings = {"url": origin + "/external/v1/responses", "api_key": "vendor-test-key"}
                model, alternate = request("/api/custom-models/connect", settings)
                custom_id = model["id"]
                self.assertEqual(model["name"], "External test")
                self.assertEqual(model["efforts"], ["low", "high"])
                self.assertEqual(alternate["context_window"], 65536)
                self.assertTrue(alternate["vision"])
                self.assertEqual(request("/api/custom-models/connect", settings), [])
                self.assertNotIn("vendor-test-key", registry.read_text())
                self.assertEqual(request("/api/custom-models")["models"], [model, alternate])
                available = {item["id"] for item in supervisor.rpc("model/list")["data"]}
                self.assertTrue({custom_id, alternate["id"]} <= available)
                request("/api/custom-models/remove", {"id": alternate["id"]})

                coordinator = supervisor.coordinator
                coordinator.start()
                session = coordinator.create(str(directory), "gpt-6.1-sol")["id"]
                coordinator.message(session, "Choose the configured custom model for the worker", str(uuid.uuid4()))

                def wait_for(predicate):
                    deadline = time.monotonic() + 40
                    while time.monotonic() < deadline:
                        if predicate():
                            return
                        time.sleep(.05)
                    self.fail(f"Expected native result. Routes: {[(path, body['model']) for path, _, body in calls]}")

                wait_for(lambda: any(message["role"] == "worker" and message["text"] == "CUSTOM_MODEL_OK"
                                     for message in coordinator.snapshot(session)["messages"]))
                thread_id = coordinator.session(session)["thread_id"]
                wait_for(lambda: coordinator.session(session)["turn_id"] is None
                         and not coordinator.snapshot(session)["inbox"]
                         and supervisor.threads[thread_id]["turn"]["status"] != "inProgress")
                coordinator.settings(session, {"model": custom_id, "effort": "high"})
                coordinator.message(session, "Use the custom model in this same conversation", str(uuid.uuid4()))
                wait_for(lambda: any(message["role"] == "assistant" and message["text"] == "CUSTOM_MODEL_OK"
                                     for message in coordinator.snapshot(session)["messages"]))
                self.assertTrue(all(auth == "Bearer vendor-test-key" for path, auth, _ in calls if path.startswith("/external/")))
                self.assertTrue(all(auth != "Bearer vendor-test-key" for path, auth, _ in calls if path.startswith("/default/")))
                external = [body for path, _, body in calls if path.startswith("/external/")]
                self.assertTrue(all(body["model"] == "vendor/model" and body["store"] is False for body in external))
                self.assertEqual({body["reasoning"]["effort"] for body in external}, {"low", "high"})
                self.assertNotIn(b"vendor-test-key", wire.getvalue())

                # A regular chat can select a model without an advertised reasoning level.
                plain = request("/api/custom-models/add", {"model": "vendor/plain", "url": origin + "/plain/v1"})
                thread = supervisor.rpc("thread/start", {"cwd": str(directory), "ephemeral": True})["thread"]
                supervisor.rpc("turn/start", {"threadId": thread["id"], "model": plain["id"], "effort": "none",
                    "input": [{"type": "text", "text": "Check a manual model selection", "text_elements": []}]})
                wait_for(lambda: supervisor.threads[thread["id"]].get("turn", {}).get("status") == "completed")
                plain_requests = [body for path, _, body in calls if path == "/plain/v1/responses"]
                self.assertTrue(plain_requests)
                self.assertTrue(all(body["model"] == "vendor/plain" and "reasoning" not in body for body in plain_requests))
                request("/api/custom-models/remove", {"id": plain["id"]})
                chat = request("/api/custom-models/add", {"model": "vendor/chat", "url": origin + "/chat/v1",
                                                          "protocol": "chat_completions"})
                self.assertEqual(chat["url"], origin + "/chat/v1/chat/completions")
                chat_thread = supervisor.rpc("thread/start", {"cwd": str(directory), "ephemeral": True})["thread"]["id"]
                supervisor.rpc("turn/start", {"threadId": chat_thread, "model": chat["id"],
                    "input": [{"type": "text", "text": "Run the harmless tool check", "text_elements": []}]})
                wait_for(lambda: supervisor.threads[chat_thread].get("turn", {}).get("status") == "completed")
                chat_requests = [body for path, _, body in calls if path == "/chat/v1/chat/completions"]
                self.assertEqual(len(chat_requests), 2)
                self.assertIn(b"CHAT_OK", wire.getvalue())
                self.assertEqual(chat_requests[1]["model"], "vendor/chat")
                request("/api/custom-models/remove", {"id": chat["id"]})
                simple = request("/api/custom-models/add", {"model": "vendor/text-only", "url": chat["url"]})
                simple_thread = supervisor.rpc("thread/start", {"cwd": str(directory), "ephemeral": True})["thread"]["id"]
                supervisor.rpc("turn/start", {"threadId": simple_thread, "model": simple["id"],
                    "input": [{"type": "text", "text": "Reply briefly", "text_elements": []}]})
                wait_for(lambda: supervisor.threads[simple_thread].get("turn", {}).get("status") == "completed")
                text_requests = [body for _, _, body in calls if body["model"] == "vendor/text-only"]
                self.assertEqual([bool(body.get("tools")) for body in text_requests], [True, False])
                self.assertTrue(all("stream_options" not in body for body in text_requests))
                request("/api/custom-models/remove", {"id": simple["id"]})
                request("/api/custom-models/remove", {"id": custom_id})
                self.assertEqual(request("/api/custom-models")["models"], [])
                self.assertNotIn(custom_id, {item["id"] for item in supervisor.rpc("model/list")["data"]})
        finally:
            server.shutdown()
            server.server_close()
            if previous is None:
                os.environ.pop("CODEX_HOME", None)
            else:
                os.environ["CODEX_HOME"] = previous
