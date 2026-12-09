"""Opt-in native integration test using a local scripted Responses server."""

import io
import json
import os
from pathlib import Path
import queue
import subprocess
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from runtime_test_support import RuntimeProcess


@unittest.skipUnless(os.environ.get("CODEY_NATIVE_TEST"), "set CODEY_NATIVE_TEST=1 to run the built native CLI")
class NativeRuntimeTests(unittest.TestCase):
    def test_direct_cli_resume_keeps_codey_tools_out_of_reserved_namespace(self):
        root = Path(__file__).resolve().parent.parent
        native = root / "codex-rs/target/debug/codex.exe"
        extensions = {"agent_tasks", "agent_memory", "run_skill", "set_agent_model", "list_models", "search_threads", "read_thread", "send_to_thread"}
        builtins = {"spawn_agent", "send_message", "followup_task", "wait_agent",
                    "interrupt_agent", "list_agents"}
        requests = []
        violations = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                tools = list(body.get("tools", []))
                for item in body.get("input", []):
                    if item.get("type") == "additional_tools":
                        tools.extend(item["tools"])
                namespaces = {}
                for tool in tools:
                    if tool.get("type") == "namespace":
                        namespaces.setdefault(tool["name"], set()).update(
                            child["name"] for child in tool.get("tools", []))
                requests.append(namespaces)
                invalid = namespaces.get("collaboration", set()) - builtins
                if invalid:
                    violations.extend(sorted(invalid))
                    self.send_response(400)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    error = {"error": {"message": "Function 'collaboration."
                             + sorted(invalid)[0] + "' is not allowed in reserved namespace 'collaboration'",
                             "type": "invalid_request_error", "param": "tools"}}
                    self.wfile.write(json.dumps(error).encode("utf8"))
                    return
                response_id = "namespace-check-" + str(len(requests))
                events = [
                    {"type": "response.created", "response": {"id": response_id}},
                    {"type": "response.output_item.done", "item": {
                        "type": "message", "role": "assistant", "id": "done-" + response_id,
                        "content": [{"type": "output_text", "text": "CODEY_NAMESPACE_OK"}]}},
                    {"type": "response.completed", "response": {"id": response_id,
                        "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}},
                ]
                data = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode("utf8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            home = directory / "home"
            home.mkdir()
            catalog = json.loads((root / "codex-rs/models-manager/models.json").read_text(encoding="utf8"))
            for model in catalog["models"]:
                model["tool_mode"] = "direct"
            catalog_path = directory / "models.json"
            catalog_path.write_text(json.dumps(catalog), encoding="utf8")
            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            server.daemon_threads = True
            server_thread = threading.Thread(target=server.serve_forever, daemon=True)
            server_thread.start()
            config = '\n'.join([
                'model="gpt-6.1-sol"', 'model_provider="scripted"',
                'model_catalog_json=' + json.dumps(str(catalog_path)),
                'approval_policy="never"', 'sandbox_mode="read-only"',
                '[features]', 'multi_agent_v2={enabled=true,non_code_mode_only=true}',
                'code_mode=false', 'plugins=false', 'recommended_plugins=false', 'apps=false',
                '[model_providers.scripted]', 'name="CodeY namespace test"',
                'base_url="http://127.0.0.1:' + str(server.server_port) + '/v1"',
                'wire_api="responses"', 'requires_openai_auth=false', 'supports_websockets=false',
                'request_max_retries=0', 'stream_max_retries=0',
            ])
            (home / "config.toml").write_text(config, encoding="utf8")
            env = os.environ.copy()
            env["CODEX_HOME"] = str(home)
            env["CODEY_RUNTIME_DIR"] = str(home / "runtime")
            env["CODEY_AGENT_DIR"] = str(home / "codey-agents")
            env["NO_PROXY"] = "127.0.0.1,localhost"

            def execute(*arguments):
                result = subprocess.run([str(native), "exec", "--json", "--skip-git-repo-check",
                                         *arguments], cwd=directory, env=env, input="",
                                        capture_output=True, text=True, encoding="utf8", timeout=60)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                messages = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
                self.assertTrue(any(message.get("type") == "turn.completed" for message in messages), messages)
                self.assertIn("CODEY_NAMESPACE_OK", result.stdout)
                return messages

            try:
                for responses_lite in (False, True):
                    with self.subTest(responses_lite=responses_lite):
                        for model in catalog["models"]:
                            model["use_responses_lite"] = responses_lite
                        catalog_path.write_text(json.dumps(catalog), encoding="utf8")
                        messages = execute("Reply with the readiness marker.")
                        thread_id = next(message["thread_id"] for message in messages
                                         if message.get("type") == "thread.started")
                        rollouts = list((home / "sessions").rglob("*" + thread_id + "*.jsonl"))
                        self.assertEqual(len(rollouts), 1)
                        records = [json.loads(line) for line in rollouts[0].read_text(encoding="utf8").splitlines()]
                        legacy = {"type": "response_item", "timestamp": "2026-11-12T00:00:00Z",
                                  "ordinal": max(record.get("ordinal", -1) for record in records) + 1,
                                  "payload": {"type": "additional_tools", "role": "developer", "tools": [
                                      {"type": "namespace", "name": "collaboration", "tools": [
                                          {"type": "function", "name": name, "description": "Legacy declaration",
                                           "parameters": {"type": "object", "properties": {}}}
                                          for name in sorted(extensions | {"spawn_agent"})]}]}}
                        with rollouts[0].open("a", encoding="utf8") as stream:
                            stream.write(json.dumps(legacy) + "\n")
                        execute("resume", thread_id, "Reply with the readiness marker again.")
                        self.assertIn("Legacy declaration", rollouts[0].read_text(encoding="utf8"))
            finally:
                server.shutdown()
                server.server_close()
                server_thread.join(timeout=5)
            self.assertFalse(violations)
            self.assertEqual(len(requests), 4)
            for namespaces in requests:
                self.assertEqual(namespaces.get("codey"), extensions | builtins, namespaces)
                self.assertNotIn("collaboration", namespaces)

    def test_nested_cli_inherits_selected_permissions_and_honors_explicit_override(self):
        root = Path(__file__).resolve().parent.parent
        native = root / "codex-rs/target/debug/codex.exe"
        requests = []
        root_thread = None
        root_count = 0
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            home = directory / "home"
            home.mkdir()
            driver = directory / "nested_cli.py"
            results_path = directory / "nested-results.json"
            driver.write_text('\n'.join([
                'import json, os, subprocess',
                'from pathlib import Path',
                'results = []',
                'setup = subprocess.run([' + repr(str(native)) + ', "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "CODEY_NESTED_PERMISSION_PROBE"], input="", capture_output=True, text=True, encoding="utf8", timeout=30)',
                'if setup.returncode: raise RuntimeError(setup.stderr)',
                'setup_events = [json.loads(line) for line in setup.stdout.splitlines() if line.strip()]',
                'target = next(event["thread_id"] for event in setup_events if event.get("type") == "thread.started")',
                'network_enabled = {"type":"managed", "file_system":{"type":"restricted", "entries":[{"path":{"type":"special", "value":{"kind":"root"}}, "access":"read"}]}, "network":"enabled"}',
                'for options, profile, followup in (([], None, ["resume", target]), (["--sandbox", "read-only"], None, []), ([], network_enabled, [])):',
                '    environment = os.environ.copy()',
                '    if profile is not None:',
                '        environment["CODEY_PARENT_PERMISSION_PROFILE"] = json.dumps(profile)',
                '    result = subprocess.run([' + repr(str(native))
                + ', "exec", "--json", "--skip-git-repo-check", *options, *followup, "CODEY_NESTED_PERMISSION_PROBE"],'
                + ' input="", capture_output=True, text=True, encoding="utf8", timeout=30, env=environment)',
                '    results.append({"code": result.returncode, "stdout": result.stdout, "stderr": result.stderr})',
                'destination = Path(' + repr(str(results_path)) + ')',
                'staged = destination.with_suffix(".tmp")',
                'staged.write_text(json.dumps(results), encoding="utf8")',
                'staged.replace(destination)',
                'print("NESTED_PERMISSION_PROBE_DONE")',
            ]), encoding="utf8")
            command = "& '" + os.sys.executable.replace("'", "''") + "' '" + str(driver).replace("'", "''") + "'"

            class Handler(BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass

                def do_POST(self):
                    nonlocal root_thread, root_count
                    self.rfile.read(int(self.headers["Content-Length"]))
                    thread = self.headers.get("thread-id")
                    if root_thread is None:
                        root_thread = thread
                    is_root = thread == root_thread
                    requests.append(thread)
                    response_id = "permission-probe-" + str(len(requests))
                    events = [{"type": "response.created", "response": {"id": response_id}}]
                    if is_root and root_count == 0:
                        item = {"type": "custom_tool_call", "call_id": "nested-permission-command", "name": "exec",
                                "input": 'text(await tools.exec_command({cmd:' + json.dumps(command) + '}));'}
                    else:
                        item = {"type": "message", "role": "assistant", "id": "done-" + response_id,
                                "content": [{"type": "output_text", "text": "PERMISSION_PROBE_OK"}]}
                    if is_root:
                        root_count += 1
                    events.append({"type": "response.output_item.done", "item": item})
                    events.append({"type": "response.completed", "response": {"id": response_id,
                        "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}})
                    data = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode("utf8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)

            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            server.daemon_threads = True
            server_thread = threading.Thread(target=server.serve_forever, daemon=True)
            server_thread.start()
            (home / "config.toml").write_text('\n'.join([
                'model="gpt-6.1-sol"', 'model_provider="scripted"',
                'approval_policy="never"', 'sandbox_mode="read-only"',
                'model_catalog_json=' + json.dumps(str(root / "codex-rs/models-manager/models.json")),
                '[features]', 'plugins=false', 'recommended_plugins=false', 'apps=false', 'code_mode=true',
                '[model_providers.scripted]', 'name="CodeY nested permissions"',
                'base_url="http://127.0.0.1:' + str(server.server_port) + '/v1"',
                'wire_api="responses"', 'requires_openai_auth=false', 'supports_websockets=false',
                'request_max_retries=0', 'stream_max_retries=0',
            ]), encoding="utf8")
            previous = {name: os.environ.get(name) for name in ("CODEX_HOME", "CODEY_RUNTIME_DIR", "NO_PROXY")}
            os.environ.update(CODEX_HOME=str(home), CODEY_RUNTIME_DIR=str(directory / "runtime"), NO_PROXY="127.0.0.1,localhost")
            supervisor = RuntimeProcess([str(native), "app-server"], directory / "runtime", io.BytesIO())
            try:
                supervisor.start()
                supervisor.initialize()
                thread = supervisor.rpc("thread/start", {"cwd": str(directory), "sandbox": "danger-full-access", "approvalPolicy": "never"})["thread"]
                supervisor.rpc("turn/start", {"threadId": thread["id"], "input": [{"type": "text", "text": "Run the nested permission probe.", "text_elements": []}]})
                deadline = time.monotonic() + 60
                while not results_path.exists() and time.monotonic() < deadline:
                    time.sleep(.1)
                self.assertTrue(results_path.exists(), "nested CLI driver did not complete")
                results = json.loads(results_path.read_text(encoding="utf8"))
                for result, (expected, network) in zip(results, (("disabled", None), ("managed", "restricted"), ("managed", "enabled")), strict=True):
                    self.assertEqual(result["code"], 0, result["stdout"] + result["stderr"])
                    messages = [json.loads(line) for line in result["stdout"].splitlines() if line.strip()]
                    identifier = next(message["thread_id"] for message in messages if message.get("type") == "thread.started")
                    rollouts = list((home / "sessions").rglob("*" + identifier + "*.jsonl"))
                    self.assertEqual(len(rollouts), 1)
                    records = [json.loads(line) for line in rollouts[0].read_text(encoding="utf8").splitlines()]
                    context = next(record["payload"] for record in reversed(records) if record.get("type") == "turn_context")
                    self.assertEqual(context["permission_profile"]["type"], expected)
                    if expected == "managed":
                        self.assertEqual(context["permission_profile"]["network"], network)
            finally:
                supervisor.close()
                server.shutdown()
                server.server_close()
                server_thread.join(timeout=5)
                for name, value in previous.items():
                    if value is None:
                        os.environ.pop(name, None)
                    else:
                        os.environ[name] = value

    def test_packaged_bridge_flushes_small_rpc_messages(self):
        root = Path(__file__).resolve().parent.parent
        with tempfile.TemporaryDirectory() as temporary:
            env = os.environ.copy()
            env["CODEX_HOME"] = temporary
            env["CODEY_RUNTIME_DIR"] = str(Path(temporary) / "runtime")
            bridge = os.environ.get("CODEY_BRIDGE_UNDER_TEST") or str(root / "desktop/CodeYBackend.exe")
            startup = subprocess.run([bridge, "app-server", "--print-startup-config", "--startup-client-info",
                                      '{"name":"codey_bridge_test","version":"1"}'],
                                     input="", capture_output=True, text=True, encoding="utf8", env=env, timeout=15)
            self.assertEqual(startup.returncode, 0, startup.stderr)
            config = json.loads(startup.stdout)
            self.assertIn("appServerVersion", config)
            self.assertIn("configRequirements", config)
            command = [bridge, "app-server", "-c",
                       "model_catalog_json=" + json.dumps(str(root / "codex-rs/models-manager/models.json")),
                       "-c", "features.plugins=false", "-c", "features.recommended_plugins=false"]
            process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=subprocess.PIPE, text=True, encoding="utf8", env=env)
            messages = queue.Queue()
            reader = threading.Thread(target=lambda: [messages.put(json.loads(line)) for line in process.stdout], daemon=True)
            errors = threading.Thread(target=lambda: list(process.stderr), daemon=True)
            reader.start()
            errors.start()
            def request(identifier, method, params):
                process.stdin.write(json.dumps({"id": identifier, "method": method, "params": params}) + "\n")
                process.stdin.flush()
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    message = messages.get(timeout=max(0.1, deadline - time.monotonic()))
                    if message.get("id") == identifier:
                        self.assertNotIn("error", message)
                        return message["result"]
                self.fail("packaged bridge did not flush its RPC response")
            try:
                request(1, "initialize", {"clientInfo": {"name": "codey_bridge_test", "version": "1"}})
                process.stdin.write('{"method":"initialized"}\n')
                process.stdin.flush()
                result = request(2, "model/list", {})
                self.assertGreater(len(result["data"]), 0)
            finally:
                process.stdin.close()
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True)
                    process.wait(timeout=5)
                reader.join(timeout=5)
                errors.join(timeout=5)
                process.stdout.close()
                process.stderr.close()
            self.assertEqual(process.returncode, 0)

    def test_tools_worktrees_skills_receipts_and_live_model_selection(self):
        root = Path(__file__).resolve().parent.parent
        native = root / "codex-rs/target/debug/codex.exe"
        self.assertTrue(native.is_file())
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            home = directory / "home"
            source = directory / "source"
            source.mkdir()
            home.mkdir()
            for args in (["init"], ["config", "user.name", "CodeY test"],
                         ["config", "user.email", "codey-test@example.invalid"]):
                subprocess.run(["git", "-C", str(source), *args], check=True, capture_output=True)
            (source / "tracked.txt").write_text("initial", encoding="utf8")
            subprocess.run(["git", "-C", str(source), "add", "."], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(source), "commit", "-m", "initial"], check=True, capture_output=True)
            (source / "tracked.txt").write_text("dirty", encoding="utf8")
            skill = source / ".agents/skills/native-smoke/SKILL.md"
            skill.parent.mkdir(parents=True)
            skill.write_text("---\nname: native-smoke\ndescription: Native CodeY test skill\nagent: default\n---\nReport the marker CODEY_SKILL_LOADED.\n", encoding="utf8")
            roles = home / "codey-agents"
            roles.mkdir()
            check = "Write-Output CodeYChecked"
            (roles / "checker.toml").write_text(
                'name="checker"\ndescription="Native test worker"\ndeveloper_instructions="Verify the assigned task."\n'
                '[codey]\nisolation="worktree"\ncontext="summary"\nmemory="local"\nskills=["native-smoke"]\n'
                'completion_checks=[' + json.dumps(check) + ']\n', encoding="utf8")
            requests = []
            counts = {}
            request_lock = threading.Lock()
            pause_root = threading.Event()
            paused_request = threading.Event()
            release_request = threading.Event()
            primary = "gpt-6.1-sol"
            secondary = "gpt-6.1-terra"
            command = "[System.IO.File]::WriteAllText('task-output.txt','verified')"
            root_script = "\n".join([
                'const task = await tools.codey__agent_tasks({action:"create",title:"native task",checks:[' + json.dumps(command) + ']});',
                'const claimed = await tools.codey__agent_tasks({action:"claim",task_id:task.id});',
                'text(await tools.exec_command({cmd:' + json.dumps(command) + '}));',
                'text(await tools.codey__agent_tasks({action:"complete",task_id:task.id,lease:claimed.lease,outputs:["task-output.txt"],result:"verified"}));',
                'text(await tools.collaboration__spawn_agent({task_name:"isolated",message:"Check CODEY_SKILL_LOADED and tracked.txt",agent_type:"checker",fork_turns:"summary",context_summary:"Inspect the source snapshot",model:' + json.dumps(primary) + ',reasoning_effort:"high"}));',
                'text(await tools.codey__run_skill({task_name:"skilled",skill:"native-smoke",message:"Run the preloaded skill",model:' + json.dumps(primary) + ',reasoning_effort:"high"}));',
                'text(await tools.codey__set_agent_model({model:' + json.dumps(secondary) + ',reasoning_effort:"high"}));',
            ])

            class Handler(BaseHTTPRequestHandler):
                def log_message(self, *args):
                    pass

                def do_POST(self):
                    body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    thread = self.headers.get("thread-id", "root")
                    with request_lock:
                        requests.append({"thread": thread, "body": body})
                        index = counts.get(thread, 0)
                        counts[thread] = index + 1
                        is_root = thread == requests[0]["thread"]
                    if is_root and pause_root.is_set():
                        pause_root.clear()
                        paused_request.set()
                        release_request.wait(60)
                        return
                    response_id = "response-" + thread + "-" + str(index)
                    events = [{"type": "response.created", "response": {"id": response_id}}]
                    if index == 0:
                        if is_root:
                            script = root_script
                        else:
                            script = 'text(await tools.exec_command({cmd:' + json.dumps(check) + '}));'
                            if "Role memory directory" in json.dumps(body):
                                script += 'text(await tools.collaboration__agent_memory({action:"append",text:"Verified test finding"}));'
                        item = {
                            "type": "custom_tool_call", "call_id": "codey-native-" + thread,
                            "name": "exec", "input": script}
                        for tool in body.get("tools", []):
                            if tool.get("type") == "namespace" and any(child.get("name") == "exec" for child in tool.get("tools", [])):
                                item["namespace"] = tool["name"]
                        events.append({"type": "response.output_item.done", "item": item})
                    else:
                        events.append({"type": "response.output_item.done", "item": {
                            "type": "message", "role": "assistant", "id": "done-" + thread,
                            "content": [{"type": "output_text", "text": "CodeY native test finished."}]}})
                    events.append({"type": "response.completed", "response": {"id": response_id,
                        "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}})
                    data = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode("utf8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)

            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            server.daemon_threads = True
            threading.Thread(target=server.serve_forever, daemon=True).start()
            previous = {name: os.environ.get(name) for name in ("CODEX_HOME", "CODEY_AGENT_DIR")}
            os.environ["CODEX_HOME"] = str(home)
            os.environ["CODEY_AGENT_DIR"] = str(roles)
            provider = '{name="CodeY test",base_url="http://127.0.0.1:' + str(server.server_port) + '/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false,stream_idle_timeout_ms=500,request_max_retries=0,stream_max_retries=0}'
            arguments = [str(native), "app-server"]
            settings = ['model_provider="codey_test"', 'model_providers.codey_test=' + provider,
                        'model="' + primary + '"', 'approval_policy="never"', 'sandbox_mode="danger-full-access"',
                        'features.multi_agent_v2={enabled=true,non_code_mode_only=false}', 'features.code_mode=true',
                        'features.step_model_switching=true',
                        'features.plugins=false',
                        'features.recommended_plugins=false', 'features.apps=false',
                        'features.code_mode_host_grpc=true', 'features.enable_request_compression=false',
                        'model_catalog_json=' + json.dumps(str(root / "codex-rs/models-manager/models.json"))]
            for setting in settings:
                arguments.extend(["-c", setting])
            output = io.BytesIO()
            supervisor = RuntimeProcess(arguments, directory / "runtime", output)
            try:
                supervisor.start()
                supervisor.initialize()
                started = supervisor.rpc("thread/start", {"cwd": str(source), "model": primary})
                thread_id = started["thread"]["id"]
                supervisor.rpc("turn/start", {"threadId": thread_id, "input": [
                    {"type": "text", "text": "Run the native CodeY integration checks.", "text_elements": []}]})
                deadline = time.monotonic() + 120
                while time.monotonic() < deadline:
                    snapshot = supervisor.snapshot()
                    if len(counts) >= 3 and all(count >= 2 for count in counts.values()) and all(
                            thread.get("status") == "completed" for thread in snapshot["threads"]):
                        break
                    if len(counts) == 1 and counts.get(thread_id, 0) >= 2 and supervisor.threads.get(thread_id, {}).get("status") == "completed":
                        last = requests[-1]["body"]
                        self.fail(json.dumps({"tools": [(tool.get("type"), tool.get("name")) for tool in requests[0]["body"].get("tools", [])],
                            "results": [item for item in last.get("input", []) if "output" in item.get("type", "")]}))
                    time.sleep(0.1)
                snapshot = supervisor.snapshot()
                self.assertEqual(len(counts), 3, {"requests": counts, "output": output.getvalue().decode("utf8", errors="replace")[-12000:]})
                self.assertEqual(len(snapshot["tasks"]), 1)
                self.assertEqual(snapshot["tasks"][0]["state"], "completed")
                self.assertEqual(snapshot["tasks"][0]["outputs"][0]["bytes"], 8)
                root_requests = [item["body"] for item in requests if item["thread"] == thread_id]
                self.assertIn("Follow this turn's tool declarations", json.dumps(root_requests[0]))
                self.assertEqual(root_requests[1]["model"], secondary)
                children = [agent for agent in snapshot["agents"] if agent["thread_id"] != thread_id]
                checkout = next(Path(agent["cwd"]) for agent in children if Path(agent["cwd"]) != source)
                self.assertEqual((checkout / "tracked.txt").read_text(encoding="utf8"), "dirty")
                self.assertTrue((checkout / ".agents/skills/native-smoke/SKILL.md").is_file())
                self.assertEqual((source / "tracked.txt").read_text(encoding="utf8"), "dirty")
                self.assertTrue(list((home / "agent-memory-local").rglob("MEMORY.md")))
                self.assertTrue(all(thread.get("status") == "completed" for thread in snapshot["threads"]), snapshot["threads"])

                pause_root.set()
                supervisor.rpc("turn/start", {"threadId": thread_id, "input": [
                    {"type": "text", "text": "Exercise native process recovery.", "text_elements": []}]})
                self.assertTrue(paused_request.wait(15), "native backend did not reach the paused model request")
                before = supervisor.snapshot()
                request_count = counts[thread_id]
                supervisor.terminate_native()
                deadline = time.monotonic() + 45
                while time.monotonic() < deadline:
                    state = supervisor.snapshot()
                    recovered = next((thread for thread in state["threads"] if thread["id"] == thread_id), {})
                    if state["restarts"] == 1 and state["status"] == "running" and counts[thread_id] > request_count and recovered.get("status") == "completed":
                        break
                    time.sleep(0.1)
                state = supervisor.snapshot()
                self.assertEqual(state["restarts"], 1)
                self.assertNotEqual(state["pid"], before["pid"])
                self.assertNotEqual(state["run_id"], before["run_id"])
                self.assertEqual(supervisor.threads[thread_id]["status"], "completed", supervisor.snapshot())
                recovered_request = next(item["body"] for item in reversed(requests) if item["thread"] == thread_id)
                self.assertEqual(recovered_request["model"], secondary)
                self.assertIn("CodeY runtime recovery", json.dumps(recovered_request))
                self.assertEqual(supervisor.snapshot()["tasks"][0]["state"], "completed")

                # A stalled HTTP request must fail its own turn while another
                # thread remains usable on the same native backend process.
                paused_request.clear()
                pause_root.set()
                supervisor.rpc("turn/start", {"threadId": thread_id, "input": [
                    {"type": "text", "text": "Exercise the response header timeout.", "text_elements": []}]})
                self.assertTrue(paused_request.wait(15))
                backend_pid = supervisor.snapshot()["pid"]
                sibling = supervisor.rpc("thread/start", {"cwd": str(source), "model": primary})["thread"]["id"]
                supervisor.rpc("turn/start", {"threadId": sibling, "input": [
                    {"type": "text", "text": "Complete the independent healthy task.", "text_elements": []}]})
                deadline = time.monotonic() + 30
                while time.monotonic() < deadline:
                    if supervisor.threads[thread_id].get("status") == "failed" and supervisor.threads[sibling].get("status") == "completed":
                        break
                    time.sleep(0.1)
                self.assertEqual(supervisor.threads[thread_id]["status"], "failed", supervisor.snapshot())
                self.assertEqual(supervisor.threads[sibling]["status"], "completed", supervisor.snapshot())
                state = supervisor.snapshot()
                self.assertEqual(state["pid"], backend_pid)
                self.assertEqual(state["restarts"], 1)
            finally:
                release_request.set()
                supervisor.close()
                server.shutdown()
                server.server_close()
                for name, value in previous.items():
                    if value is None:
                        os.environ.pop(name, None)
                    else:
                        os.environ[name] = value


if __name__ == "__main__":
    unittest.main()
