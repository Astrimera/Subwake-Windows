"""Exercise global-to-project assignment through the built native tools."""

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
import uuid

from coordinator import Coordinator
from runtime_supervisor import Supervisor


@unittest.skipUnless(os.environ.get("CODEY_NATIVE_TEST"), "set CODEY_NATIVE_TEST=1")
class NativeGlobalTests(unittest.TestCase):
    def test_native_global_dispatch_and_project_report(self):
        root = Path(__file__).resolve().parent.parent
        requests = []
        target = {}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                thread = self.headers.get("thread-id")
                index = sum(entry[0] == thread for entry in requests)
                requests.append((thread, body))
                if thread == target["global_thread"] and index == 0:
                    script = 'text(await tools.codey__search_threads({codey:true}));\n' + \
                        'text(await tools.codey__send_to_thread({thread_id:' + json.dumps("codey:" + target["project"]) + ',text:"PROJECT_ASSIGNMENT"}));'
                    item = {"type": "custom_tool_call", "call_id": str(uuid.uuid4()), "name": "exec", "input": script}
                    for tool in body.get("tools", []):
                        if tool.get("type") == "namespace" and any(child.get("name") == "exec" for child in tool.get("tools", [])):
                            item["namespace"] = tool["name"]
                else:
                    serialized = json.dumps(body)
                    text = "PROJECT_RESULT" if thread != target["global_thread"] else "GLOBAL_RECEIVED" if "PROJECT_RESULT" in serialized else "GLOBAL_DISPATCHED"
                    item = {"type": "message", "role": "assistant", "id": str(uuid.uuid4()),
                            "content": [{"type": "output_text", "text": text}]}
                response = str(uuid.uuid4())
                events = [{"type": "response.created", "response": {"id": response}},
                          {"type": "response.output_item.done", "item": item},
                          {"type": "response.completed", "response": {"id": response,
                           "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}}]
                raw = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        previous = os.environ.get("CODEX_HOME")
        try:
            with tempfile.TemporaryDirectory() as temporary, ExitStack() as cleanup:
                directory = Path(temporary)
                home = directory / "home"
                home.mkdir()
                os.environ["CODEX_HOME"] = str(home)
                provider = '{name="global_test",base_url="http://127.0.0.1:' + str(server.server_port) + '/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false}'
                command = [str(root / "codex-rs/target/debug/codex.exe"), "app-server"]
                for setting in ['model_provider="global_test"', 'model_providers.global_test=' + provider,
                                'model="gpt-6.1-sol"', 'approval_policy="never"', 'sandbox_mode="read-only"',
                                'features.multi_agent_v2={enabled=true,non_code_mode_only=false}', 'features.code_mode=true',
                                'features.code_mode_host_grpc=true', 'features.plugins=false', 'features.apps=false',
                                'features.enable_request_compression=false',
                                'model_catalog_json=' + json.dumps(str(root / "codex-rs/models-manager/models.json"))]:
                    command.extend(["-c", setting])
                supervisor = Supervisor(command, directory / "runtime", io.BytesIO())
                supervisor.coordinator = Coordinator(supervisor)
                cleanup.callback(supervisor.close)
                supervisor.start()
                supervisor.initialize_params = {"clientInfo": {"name": "global_test", "version": "1"}, "capabilities": {"experimentalApi": True}}
                supervisor.rpc("initialize", supervisor.initialize_params)
                supervisor.send({"method": "initialized"})
                supervisor.load_models()
                supervisor.ready, supervisor.status = True, "running"
                coordinator = supervisor.coordinator
                target["project"] = coordinator.create(str(directory))["id"]
                global_id = coordinator.global_session()["id"]
                target["global_thread"] = coordinator.ensure_thread(coordinator.session(global_id))["thread_id"]
                coordinator.start()
                coordinator.message(global_id, "Dispatch the project and receive its result", str(uuid.uuid4()))
                deadline = time.monotonic() + 35
                while time.monotonic() < deadline:
                    if any(message["text"] == "GLOBAL_RECEIVED" for message in coordinator.snapshot(global_id)["messages"]):
                        break
                    time.sleep(.05)
                else:
                    self.fail("Global coordinator did not receive the native project result")
                project_messages = coordinator.snapshot(target["project"])["messages"]
                self.assertTrue(any(message["role"] == "user" and message["text"] == "PROJECT_ASSIGNMENT" for message in project_messages))
                self.assertTrue(any(message["text"] == "PROJECT_RESULT" for message in project_messages))
        finally:
            server.shutdown()
            server.server_close()
            if previous is None:
                os.environ.pop("CODEX_HOME", None)
            else:
                os.environ["CODEX_HOME"] = previous
