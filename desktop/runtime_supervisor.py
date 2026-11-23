"""CodeY app-server stdio supervisor and loopback agent control panel."""

from __future__ import annotations

import argparse
import copy
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import secrets
import subprocess
import sys
import threading
import time
import traceback
import uuid
from urllib.parse import parse_qs, urlsplit

from custom_models import CustomModels, UpstreamModelError
from native_input import RpcError


RECOVERY_MESSAGE = (
    "CodeY runtime recovery: the backend process restarted while this task was active. "
    "Review the persisted conversation, agent task board, and execution receipts. "
    "Reconcile the results of interrupted tools before repeating operations with side effects. "
    "Resume the user's outstanding task and restore dependent agents as needed."
)


class Supervisor:
    def __init__(self, command, directory, output=None, ping_interval=15, ping_timeout=45, custom_models_path=None):
        self.command = command
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.output = output or sys.stdout.buffer
        self.lock = threading.RLock()
        self.output_lock = threading.Lock()
        self.restart_lock = threading.Lock()
        self.stop = threading.Event()
        self.pending = {}
        self.threads = {}
        self.models = []
        self.model_refresh_lock = threading.Lock()
        self.last_model_refresh = None
        self.child = None
        self.generation = 0
        self.run_id = None
        self.recovered_runs = []
        self.initialize_params = None
        self.ready = False
        self.status = "starting"
        self.error = None
        self.token = secrets.token_urlsafe(32)
        self.inference_token = secrets.token_urlsafe(32)
        self.custom_models = CustomModels(custom_models_path) if custom_models_path else None
        self.prefix = "codey-" + uuid.uuid4().hex + "-"
        self.ping_interval = ping_interval
        self.ping_timeout = ping_timeout
        self.server = None
        self.restarts = 0
        self.readers = {}
        self.writer_queue = None
        self.write_error = None
        self.coordinator = None
        self.record_cache = {}
        from history import History
        self.history = History(self)

    def emit(self, message):
        data = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf8") + b"\n"
        with self.output_lock:
            self.output.write(data)
            self.output.flush()

    def start(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.http_handler())
        self.server.daemon_threads = False
        self.url = "http://127.0.0.1:" + str(self.server.server_port)
        connection = {"url": self.url + "/#" + self.token, "pid": os.getpid(), "instance": self.prefix}
        self.write_json(self.directory / "connection.json", connection)
        self.connection_registry = self.directory.parent / "runtime-connections" / (self.prefix + ".json")
        self.connection_registry.parent.mkdir(exist_ok=True)
        self.write_json(self.connection_registry, connection)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.start_worker()
        threading.Thread(target=self.monitor, daemon=True).start()

    @staticmethod
    def write_json(path, value):
        temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
        temporary.write_text(json.dumps(value, ensure_ascii=False), encoding="utf8")
        for attempt in range(21):
            try:
                os.replace(temporary, path)
                return
            except PermissionError:
                if attempt == 20:
                    temporary.unlink(missing_ok=True)
                    raise
                time.sleep(0.025)

    def start_worker(self):
        env = os.environ.copy()
        bypass = [entry.strip() for entry in env.get("NO_PROXY", env.get("no_proxy", "")).split(",") if entry.strip()]
        env["NO_PROXY"] = ",".join(dict.fromkeys([*bypass, "127.0.0.1", "localhost", "::1"]))
        self.run_id = uuid.uuid4().hex
        env["CODEY_RUN_ID"] = self.run_id
        env["CODEY_RUNTIME_DIR"] = str(self.directory)
        env["CODEY_HISTORY_CONNECTION_FILE"] = str(self.connection_registry)
        env["CODEY_RECOVERED_RUNS"] = ",".join(self.recovered_runs)
        if self.custom_models:
            env["CODEY_CUSTOM_MODELS_FILE"] = str(self.custom_models.path.resolve())
            env["CODEY_CUSTOM_MODELS_RELAY"] = self.url + "/custom-models"
            env["CODEY_CUSTOM_MODELS_TOKEN"] = self.inference_token
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        child = subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, env=env, creationflags=flags)
        messages = queue.Queue(maxsize=64)
        with self.lock:
            self.child = child
            self.writer_queue = messages
            self.write_error = None
            self.generation += 1
            generation = self.generation
            self.ready = False
            self.status = "starting"
            self.started_at = time.monotonic()
        readers = [threading.Thread(target=self.read_worker, args=(child, generation), daemon=True),
                   threading.Thread(target=self.read_errors, args=(child,), daemon=True),
                   threading.Thread(target=self.write_worker, args=(child, generation, messages), daemon=True)]
        self.readers[child.pid] = readers
        for reader in readers:
            reader.start()

    def read_errors(self, child):
        for data in iter(child.stderr.readline, b""):
            # Native stderr already follows Codex's own logging policy.
            sys.stderr.buffer.write(data)
            sys.stderr.buffer.flush()

    def send(self, message):
        encoded = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf8") + b"\n"
        with self.lock:
            if self.child is None or self.child.poll() is not None:
                raise RuntimeError("CodeY backend is restarting")
            if self.write_error:
                raise RuntimeError(self.write_error)
            try:
                self.writer_queue.put_nowait(encoded)
            except queue.Full as error:
                raise RuntimeError("CodeY backend input queue is full") from error

    def write_worker(self, child, generation, messages):
        # Pipe writes can block when the backend stops reading. The state lock
        # stays available so the watchdog can terminate that backend.
        while not self.stop.is_set():
            encoded = messages.get()
            if encoded is None:
                return
            with self.lock:
                if generation != self.generation:
                    return
            try:
                child.stdin.write(encoded)
                child.stdin.flush()
            except (OSError, ValueError) as error:
                with self.lock:
                    if generation == self.generation:
                        self.write_error = "Backend input pipe failed: " + str(error)
                return

    def rpc(self, method, params=None, timeout=30):
        key = self.prefix + uuid.uuid4().hex
        pending = {"event": threading.Event(), "response": None, "internal": True,
                   "method": method, "params": copy.deepcopy(params or {})}
        with self.lock:
            self.pending[key] = pending
        try:
            self.send({"id": key, "method": method, "params": params or {}})
            if not pending["event"].wait(timeout):
                raise TimeoutError("Backend did not answer " + method)
            response = pending["response"]
            if "error" in response:
                error = response["error"]
                if response.get("transportError"):
                    raise RuntimeError(error.get("message", "Backend connection lost"))
                raise RpcError(error.get("message", "Backend request failed"), error.get("code"), error.get("data"))
            self.observe(response, pending)
            return response.get("result", {})
        finally:
            with self.lock:
                self.pending.pop(key, None)

    def input_message(self, message):
        method = message.get("method")
        params = message.get("params") or {}
        if method == "initialize":
            params["capabilities"] = params.get("capabilities") or {}
            params["capabilities"]["experimentalApi"] = True
            self.initialize_params = copy.deepcopy(params)
            message["params"] = params
        if method in ("turn/start", "turn/steer") and os.environ.get("CODEY_UNCONFIGURED") == "1" and "id" in message:
            self.emit({"id": message["id"], "error": {"code": -32602, "message": "请先在 CodeY 中配置至少一个模型。"}})
            return
        if "id" in message and method:
            with self.lock:
                self.pending[message["id"]] = {"internal": False, "method": method, "params": copy.deepcopy(params)}
        if method in ("turn/start", "turn/steer"):
            thread_id = params.get("threadId")
            with self.lock:
                if thread_id in self.threads:
                    self.threads[thread_id]["status"] = "model"
        try:
            self.send(message)
        except (OSError, RuntimeError) as error:
            if "id" in message:
                with self.lock:
                    self.pending.pop(message["id"], None)
                self.emit({"id": message["id"], "error": {"code": -32001, "message": str(error)}})

    def read_worker(self, child, generation):
        for data in iter(child.stdout.readline, b""):
            with self.lock:
                if generation != self.generation:
                    return
            try:
                message = json.loads(data)
            except (ValueError, UnicodeError):
                with self.output_lock:
                    self.output.write(data)
                    self.output.flush()
                continue
            with self.lock:
                pending = self.pending.get(message.get("id")) if "method" not in message else None
                if pending and pending.get("internal"):
                    pending["response"] = message
                    pending["event"].set()
                    continue
                if pending:
                    self.pending.pop(message["id"], None)
            if pending and pending.get("method") == "model/list" and os.environ.get("CODEY_API_ONLY") == "1":
                result = message.get("result", {})
                if "data" in result:
                    result["data"] = [model for model in result["data"]
                                      if str(model.get("model") or model.get("id", "")).startswith("codey-custom-")]
            params = message.get("params") or {}
            if (self.coordinator and message.get("method") == "item/tool/call" and "id" in message
                    and params.get("tool") == "read_codey_reference" and not params.get("namespace")):
                success, text = self.coordinator.read_reference(params.get("arguments"))
                self.send({"id": message["id"], "result": {
                    "success": success, "contentItems": [{"type": "inputText", "text": text}],
                }})
                continue
            self.observe(message, pending)
            self.emit(message)

    def observe(self, message, pending=None):
        self.history.observe(message)
        if self.coordinator:
            self.coordinator.notify(message, pending)
        if "error" in message:
            return
        method = message.get("method") or (pending or {}).get("method", "")
        params = message.get("params") or (pending or {}).get("params") or {}
        result = message.get("result") or {}
        with self.lock:
            if (method == "model/list" and "data" in result and not result.get("nextCursor")
                    and not any(params.get(key) for key in ("cursor", "includeHidden", "modelProvider"))):
                self.models = result["data"]
            if method == "account/updated" and self.coordinator and self.ready:
                threading.Thread(target=self.load_models, daemon=True).start()
            if method == "thread/unsubscribe" and "error" not in message:
                self.threads.pop(params.get("threadId"), None)
                return
            if pending and not pending.get("internal") and pending["method"] == "initialize" and "error" not in message:
                self.ready = True
                self.status = "running"
                threading.Thread(target=self.load_models, daemon=True).start()
            thread = result.get("thread") or params.get("thread")
            thread_id = params.get("threadId") or (thread or {}).get("id")
            if thread_id:
                registration = method in ("thread/start", "thread/resume", "thread/started", "turn/start", "turn/started", "thread/settings/update", "turn/settings/update")
                if thread_id not in self.threads and not registration:
                    return
                state = self.threads.setdefault(thread_id, {"id": thread_id})
                if thread:
                    for key in ("name", "cwd", "agentPath", "agentRole", "source", "model", "reasoningEffort", "ephemeral"):
                        if key in thread:
                            state[key] = thread[key]
                if isinstance(result, dict):
                    for key in ("model", "reasoningEffort"):
                        if result.get(key) is not None:
                            state[key] = result[key]
                if method in ("thread/settings/update", "turn/settings/update") and "error" not in message:
                    for key in ("model", "effort"):
                        if key in params:
                            state[key] = params[key]
                state["updated_at"] = int(time.time() * 1000)
                current_turn = state.get("turn", {})
                current_event = not params.get("turnId") or params["turnId"] == current_turn.get("id")
                if "method" in message and (method in ("turn/started", "turn/completed") or
                        current_event and (method.startswith("item/") or method == "error")):
                    state["last_progress_at"] = state["updated_at"]
                if current_event and (method.startswith("item/") or method in ("turn/started", "turn/completed")):
                    state.pop("retry_error", None)
                    state["retrying"] = False
                if method == "turn/started":
                    state["turn"] = copy.deepcopy(params["turn"])
                    state["status"] = "model"
                    state["started_at"] = state["updated_at"]
                    state["retries"] = 0
                    state.pop("activity", None)
                elif method == "turn/completed":
                    state["turn"] = copy.deepcopy(params["turn"])
                    state["status"] = params["turn"].get("status", "completed")
                elif method == "item/started" and state.get("turn", {}).get("status") == "inProgress" and params.get("turnId") == state["turn"].get("id"):
                    item = params.get("item", {})
                    state["status"] = "tool" if item.get("type") not in ("agentMessage", "reasoning") else "model"
                    if item.get("tool") in ("wait", "waitAgent", "wait_agent"):
                        state["status"] = "waiting_agents"
                    state["tool"] = item.get("type")
                    state["activity"] = item.get("command") or item.get("tool") or item.get("type")
                elif method == "item/completed" and state.get("turn", {}).get("status") == "inProgress" and params.get("turnId") == state["turn"].get("id"):
                    state["status"] = "model"
                elif "requestApproval" in method or method.endswith("requestUserInput"):
                    state["status"] = "waiting_user"
                elif method == "serverRequest/resolved":
                    if state.get("status") == "waiting_user":
                        state["status"] = "model"
                elif method == "error" and params.get("willRetry") and current_event:
                    state["retrying"] = True
                    state["retries"] = state.get("retries", 0) + 1
                    state["retry_error"] = params.get("error", {}).get("message")

    def load_models(self, *, on_miss=False):
        # A model picker can see the native catalog change while this process
        # still holds the list it loaded at startup. Refresh only on a miss.
        with self.model_refresh_lock:
            with self.lock:
                generation = self.generation
                previous = self.last_model_refresh
                if on_miss and previous and previous[0] == generation and time.monotonic() - previous[1] < 5:
                    return self.models
            try:
                models = []
                cursor = None
                seen_cursors = set()
                deadline = time.monotonic() + 10
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError("Model catalog refresh timed out")
                    params = {"includeHidden": False}
                    if cursor is not None:
                        params["cursor"] = cursor
                    result = self.rpc("model/list", params, timeout=remaining)
                    models.extend(result["data"])
                    cursor = result.get("nextCursor")
                    if not cursor:
                        break
                    if cursor in seen_cursors:
                        raise RuntimeError("Model catalog returned a repeated cursor")
                    seen_cursors.add(cursor)
                with self.lock:
                    if generation == self.generation:
                        self.models = models
            except (KeyError, OSError, RuntimeError, TimeoutError):
                pass
            with self.lock:
                if on_miss:
                    self.last_model_refresh = generation, time.monotonic()
                return self.models

    def stop_worker(self):
        with self.lock:
            child = self.child
            messages = self.writer_queue
        if child is None:
            return
        try:
            messages.put_nowait(None)
        except queue.Full:
            pass
        if child.poll() is None:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(child.pid), "/T", "/F"], capture_output=True,
                               creationflags=subprocess.CREATE_NO_WINDOW, timeout=15)
            else:
                child.kill()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=10)
        for reader in self.readers.pop(child.pid, []):
            reader.join(timeout=5)
        for stream in (child.stdin, child.stdout, child.stderr):
            try:
                stream.close()
            except OSError:
                pass

    def restart(self, reason):
        if self.stop.is_set():
            return
        if not self.restart_lock.acquire(blocking=False):
            return
        try:
            with self.lock:
                self.status = "recovering"
                self.error = reason
                self.ready = False
                known = copy.deepcopy(list(self.threads.values()))
                active = [thread for thread in known if thread.get("status") in ("model", "tool", "waiting_user", "waiting_agents")]
                self.recovered_runs.append(self.run_id)
                self.recovered_runs = self.recovered_runs[-128:]
            self.stop_worker()
            if self.stop.is_set():
                return
            initialize_waiters = []
            with self.lock:
                for key, pending in list(self.pending.items()):
                    response = {"id": key, "transportError": True, "error": {"code": -32001, "message": "CodeY backend restarted. Check the current thread state before retrying."}}
                    if pending.get("internal"):
                        pending["response"] = response
                        pending["event"].set()
                    else:
                        if pending.get("method") == "initialize":
                            initialize_waiters.append(key)
                        else:
                            self.emit(response)
                        self.pending.pop(key, None)
            active_ids = {state["id"] for state in active}
            for state in active:
                with self.lock:
                    self.threads[state["id"]]["status"] = "interrupted"
                turn = state.get("turn")
                if turn:
                    turn["status"] = "interrupted"
                    turn["error"] = None
                    self.emit({"method": "turn/completed", "params": {"threadId": state["id"], "turn": turn}})
            self.start_worker()
            self.restarts += 1
            if self.initialize_params is None:
                return
            initialized = self.rpc("initialize", self.initialize_params)
            if initialize_waiters:
                for key in initialize_waiters:
                    self.emit({"id": key, "result": initialized})
            else:
                self.send({"method": "initialized"})
            self.ready = True
            self.status = "recovering"
            self.error = None
            self.load_models()
            for state in known:
                source = state.get("source") or {}
                child = (state.get("agentPath") or "/root") != "/root" or isinstance(source, dict) and "subagent" in source
                if child or state.get("ephemeral"):
                    continue
                try:
                    resumed = self.rpc("thread/resume", {"threadId": state["id"]})
                    self.emit({"method": "thread/started", "params": {"thread": resumed["thread"]}})
                    if state["id"] in active_ids:
                        self.rpc("turn/start", {"threadId": state["id"], "input": [{"type": "text", "text": RECOVERY_MESSAGE, "text_elements": []}]})
                    else:
                        with self.lock:
                            self.threads[state["id"]]["status"] = "idle"
                            self.threads[state["id"]].pop("turn", None)
                except (OSError, RuntimeError, TimeoutError) as error:
                    with self.lock:
                        self.threads[state["id"]]["status"] = "external_writer" if "active writer" in str(error) else "recovery_failed"
                        self.threads[state["id"]]["error"] = str(error)
            self.status = "running"
            if self.coordinator:
                self.coordinator.notify({"method": "codey/backend/restarted"})
        finally:
            self.restart_lock.release()

    def monitor(self):
        while not self.stop.wait(self.ping_interval):
            try:
                with self.lock:
                    exited = self.child.poll() is not None
                    ready = self.ready
                    write_error = self.write_error
                if exited:
                    self.restart("Backend process exited")
                elif write_error:
                    self.restart(write_error)
                elif ready:
                    self.rpc("thread/list", {"limit": 1}, timeout=self.ping_timeout)
                elif self.initialize_params and time.monotonic() - self.started_at > self.ping_timeout:
                    self.restart("Backend initialization timed out")
            except (OSError, RuntimeError, TimeoutError) as error:
                if self.stop.is_set():
                    return
                try:
                    self.restart(str(error))
                except (OSError, RuntimeError, TimeoutError) as restart_error:
                    self.error = str(restart_error)
                    self.status = "recovery_failed"

    def loose_workspace(self):
        """Working directory for chats that do not belong to a project."""
        directory = (self.directory / "loose-workspace").resolve()
        directory.mkdir(parents=True, exist_ok=True)
        return directory

    def snapshot(self):
        with self.lock:
            value = {"status": self.status, "error": self.error, "restarts": self.restarts,
                     "pid": self.child.pid, "run_id": self.run_id, "threads": copy.deepcopy(list(self.threads.values())),
                     "models": copy.deepcopy(self.models), "tasks": [], "agents": []}
        now = time.time() * 1000
        for state in value["threads"]:
            state["silent_seconds"] = max(0, int((now - state.get("last_progress_at", state.get("updated_at", now))) / 1000))
            state["stalled"] = state.get("status") == "model" and state["silent_seconds"] >= 60
        for folder, key in (("tasks", "tasks"), ("agents", "agents")):
            for path in (self.directory / folder).glob("*.json"):
                try:
                    stamp = path.stat()
                    signature = (stamp.st_mtime_ns, stamp.st_size)
                    with self.lock:
                        cached = self.record_cache.get(path)
                    if cached and cached[0] == signature:
                        record = copy.deepcopy(cached[1])
                    else:
                        record = json.loads(path.read_text(encoding="utf8"))
                        with self.lock:
                            self.record_cache[path] = (signature, copy.deepcopy(record))
                    if key == "tasks":
                        for task in record.get("tasks", []):
                            task["root_thread_id"] = path.stem
                            value[key].append(task)
                    else:
                        value[key].append(record)
                except (OSError, ValueError):
                    continue
        return value

    def http_handler(self):
        supervisor = self

        class Handler(BaseHTTPRequestHandler):
            def setup(self):
                super().setup()
                self.connection.settimeout(35)
            def log_message(self, *args):
                pass

            def respond(self, status, body, content_type="application/json; charset=utf-8"):
                data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode("utf8")
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def authorized(self):
                return secrets.compare_digest(self.headers.get("Authorization", ""), "Bearer " + supervisor.token)

            def do_GET(self):
                route = urlsplit(self.path)
                if route.path in ("/", "/agents"):
                    self.respond(200, Path(__file__).with_name("agents.html").read_bytes(), "text/html; charset=utf-8")
                elif route.path == "/codey.png":
                    self.respond(200, Path(__file__).with_name("assets").joinpath("codey.png").read_bytes(), "image/png")
                elif route.path == "/api/coordinator/state" and self.authorized() and supervisor.coordinator:
                    query = parse_qs(route.query)
                    try:
                        self.respond(200, supervisor.coordinator.snapshot(
                            query.get("session", [None])[0], int(query.get("after", ["-1"])[0]), wait=15,
                            base=query.get("base", [None])[0]))
                    except (ValueError, OSError, RuntimeError) as error:
                        self.respond(400, {"error": str(error)})
                elif route.path == "/api/coordinator/sessions" and self.authorized() and supervisor.coordinator:
                    query = parse_qs(route.query)
                    try:
                        self.respond(200, supervisor.coordinator.sidebar(int(query.get("after", ["-1"])[0]), wait=15))
                    except (ValueError, OSError, RuntimeError) as error:
                        self.respond(400, {"error": str(error)})
                elif route.path == "/api/coordinator/artifact" and self.authorized() and supervisor.coordinator:
                    query = parse_qs(route.query)
                    try:
                        self.respond(200, supervisor.coordinator.artifact(query["session"][0], query["path"][0]))
                    except (KeyError, ValueError, OSError) as error:
                        self.respond(400, {"error": str(error)})
                elif route.path == "/api/state" and self.authorized():
                    self.respond(200, supervisor.snapshot())
                elif route.path == "/api/model-connections" and self.authorized() and supervisor.coordinator:
                    try:
                        status = supervisor.rpc("account/read", {"refreshToken": False}, timeout=2)
                        kind = (status.get("account") or {}).get("type")
                        self.respond(200, {"chatgpt": kind == "chatgpt", "openai": kind in ("chatgpt", "apiKey"),
                                           "models": supervisor.custom_models.list(),
                                           "preferenceModels": list(supervisor.coordinator.model_preference_options(
                                               include_native=kind in ("chatgpt", "apiKey")).values()),
                                           "modelPreferences": supervisor.coordinator.model_preferences(),
                                           "workspace": str(Path(__file__).resolve().parent.parent),
                                           "looseWorkspace": str(supervisor.loose_workspace())})
                    except (OSError, RuntimeError, TimeoutError):
                        self.respond(503, {"error": "暂时无法读取模型连接状态"})
                elif route.path == "/api/custom-models" and self.authorized() and supervisor.coordinator and supervisor.custom_models:
                    self.respond(200, {"models": supervisor.custom_models.list()})
                elif route.path == "/api/health" and self.authorized():
                    self.respond(200, {"runtime": supervisor.status, "pid": supervisor.child.pid})
                else:
                    self.respond(HTTPStatus.FORBIDDEN, {"error": "Access denied"})

            def do_POST(self):
                if self.path == "/custom-models/responses" and supervisor.custom_models:
                    self.relay_model()
                    return
                if not self.authorized() or self.headers.get("Origin") != supervisor.url:
                    self.respond(HTTPStatus.FORBIDDEN, {"error": "Access denied"})
                    return
                length = int(self.headers.get("Content-Length", "0"))
                limit = 64 * 1024 * 1024 if self.path in ("/api/coordinator/message", "/api/history/send") else 65536
                if not 0 < length <= limit:
                    self.respond(400, {"error": "Invalid request size"})
                    return
                try:
                    body = json.loads(self.rfile.read(length))
                    if not isinstance(body, dict):
                        raise ValueError("请求内容需要是对象")
                    if self.path == "/api/model-connections/chatgpt" and supervisor.coordinator:
                        if body.get("action") == "start":
                            result = supervisor.rpc("account/login/start", {"type": "chatgpt"}, timeout=8)
                            if result.get("type") != "chatgpt":
                                raise ValueError("ChatGPT 登录不可用")
                            result = {"authUrl": result["authUrl"], "loginId": result["loginId"]}
                        elif body.get("action") == "cancel":
                            login_id = str(uuid.UUID(body["loginId"]))
                            result = supervisor.rpc("account/login/cancel", {"loginId": login_id}, timeout=3)
                        else:
                            raise ValueError("不支持的 ChatGPT 登录操作")
                        self.respond(200, result)
                    elif self.path == "/api/model-preferences" and supervisor.coordinator:
                        self.respond(200, supervisor.coordinator.save_model_preferences(body.get("preferences")))
                    elif self.path == "/api/custom-models/details" and supervisor.coordinator and supervisor.custom_models:
                        self.respond(200, supervisor.custom_models.details(body["id"]))
                    elif self.path in {"/api/custom-models/add", "/api/custom-models/connect",
                                      "/api/custom-models/update", "/api/custom-models/remove"} and supervisor.coordinator and supervisor.custom_models:
                        if self.path.endswith("/update"):
                            result = supervisor.custom_models.update(body)
                        elif not self.path.endswith("/remove"):
                            connecting = self.path.endswith("/connect")
                            result = supervisor.custom_models.add(body, verify=connecting, discover=connecting)
                        else:
                            supervisor.custom_models.remove(body["id"])
                            result = {"ok": True}
                        supervisor.load_models()
                        self.respond(200, result)
                    elif self.path.startswith("/api/history/"):
                        action = self.path.removeprefix("/api/history/")
                        if action == "rpc":
                            from history import HISTORY_RPC
                            if body.get("method") not in HISTORY_RPC:
                                raise ValueError("不支持的历史对话操作")
                            result = supervisor.rpc(body["method"], body.get("params", {}))
                        elif action == "requests":
                            with supervisor.history.lock:
                                result = {"requests": [copy.deepcopy(request) for request in supervisor.history.requests.values()
                                    if request["thread_id"] == body.get("thread_id") and request["generation"] == supervisor.run_id]}
                        elif action in {"search", "read", "send", "reply"}:
                            result = getattr(supervisor.history, action)(body)
                        else:
                            raise ValueError("不支持的历史对话操作")
                        self.respond(200, result)
                    elif self.path == "/api/restart":
                        threading.Thread(target=supervisor.restart, args=("User requested restart",), daemon=True).start()
                        self.respond(202, {"status": "recovering"})
                    elif self.path == "/api/rpc":
                        allowed = {"turn/interrupt", "thread/settings/update", "turn/settings/update", "thread/start", "thread/read", "thread/resume", "thread/unsubscribe", "turn/start", "model/list"}
                        if body.get("method") not in allowed:
                            self.respond(400, {"error": "Unsupported operation"})
                            return
                        self.respond(200, supervisor.rpc(body["method"], body.get("params", {})))
                    elif self.path.startswith("/api/coordinator/") and supervisor.coordinator:
                        coordinator = supervisor.coordinator
                        if self.path == "/api/coordinator/session":
                            result = coordinator.create(body["cwd"], body.get("model"), body.get("effort"))
                        elif self.path == "/api/coordinator/global":
                            result = coordinator.global_session(body.get("model"), body.get("effort"))
                        elif self.path in ("/api/coordinator/media", "/api/coordinator/open"):
                            result = coordinator.media(body["session_id"], body["message_id"], body["index"],
                                                       open_file=self.path.endswith("/open"))
                        elif self.path == "/api/coordinator/message":
                            result = coordinator.message(body["session_id"], body["text"], body["id"], body.get("context"))
                        elif self.path == "/api/coordinator/settings":
                            result = coordinator.settings(body["session_id"], body)
                        elif self.path == "/api/coordinator/read":
                            result = coordinator.read_messages(body["session_id"], body["through_sequence"])
                        elif self.path == "/api/coordinator/retry":
                            result = coordinator.retry_message(body["session_id"], body["id"])
                        elif self.path == "/api/coordinator/reply":
                            result = coordinator.reply(body["request_id"], body)
                        elif self.path == "/api/coordinator/shutdown":
                            self.respond(202, {"ok": True})
                            supervisor.stop.set()
                            return
                        else:
                            raise ValueError("未知协调操作")
                        self.respond(200, result)
                    else:
                        self.respond(404, {"error": "Unknown route"})
                except (KeyError, TypeError, ValueError, OSError, RuntimeError, TimeoutError) as error:
                    result = {"error": str(error), "definite": isinstance(error, (RpcError, ValueError))}
                    if isinstance(error, RpcError):
                        result.update(code=error.code, data=error.data)
                    self.respond(400, result)

            def relay_model(self):
                with (supervisor.directory / "model-relay.log").open("a", encoding="utf8") as diagnostic:
                    diagnostic.write(json.dumps({"event": "request", "version": self.request_version,
                        "length": self.headers.get("Content-Length"),
                        "encoding": self.headers.get("Content-Encoding"),
                        "transfer": self.headers.get("Transfer-Encoding")}) + "\n")
                if not secrets.compare_digest(self.headers.get("Authorization", ""), "Bearer " + supervisor.inference_token):
                    self.respond(403, {"error": {"message": "Access denied"}})
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= 128 * 1024 * 1024:
                        raise ValueError("Unsupported request size")
                    body = json.loads(self.rfile.read(length))
                    if not isinstance(body, dict):
                        raise ValueError("Invalid Responses request")
                    upstream, content_type, chunks = supervisor.custom_models.relay(body)
                except UpstreamModelError as error:
                    self.respond(error.status, {"error": {"message": str(error)}})
                    return
                except ValueError as error:
                    self.respond(400, {"error": {"message": str(error)}})
                    return
                except OSError:
                    self.respond(502, {"error": {"message": "无法连接自定义模型 API"}})
                    return
                except (KeyError, TypeError, AttributeError) as error:
                    with (supervisor.directory / "model-relay.log").open("a", encoding="utf8") as diagnostic:
                        field = error.args[0] if isinstance(error, KeyError) and error.args and isinstance(error.args[0], str) and error.args[0].isidentifier() else None
                        diagnostic.write(json.dumps({"event": "conversion_error", "type": type(error).__name__,
                            "field": field, "stack": [(Path(frame.filename).name, frame.lineno) for frame in traceback.extract_tb(error.__traceback__)]}) + "\n")
                    self.respond(400, {"error": {"message": "自定义模型请求格式转换失败"}})
                    return
                with upstream:
                    self.send_response(upstream.status)
                    self.send_header("Content-Type", content_type)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    try:
                        for chunk in chunks:
                            self.wfile.write(chunk)
                            self.wfile.flush()
                    except OSError:
                        pass

        return Handler

    def close(self):
        self.stop.set()
        with self.lock:
            for key, pending in self.pending.items():
                if pending.get("internal"):
                    pending["response"] = {"id": key, "transportError": True, "error": {"message": "CodeY runtime stopped"}}
                    pending["event"].set()
        self.stop_worker()
        if self.coordinator:
            self.coordinator.stop.set()
            self.coordinator.incoming.put(None)
            with self.coordinator.changed:
                self.coordinator.changed.notify_all()
        if self.server:
            self.server.shutdown()
            self.server.server_close()
        if self.coordinator:
            self.coordinator.close()
        self.history.close()
        if hasattr(self, "connection_registry"):
            self.connection_registry.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--native", required=True)
    parser.add_argument("--runtime", required=True)
    parser.add_argument("--standalone", action="store_true")
    parser.add_argument("arguments", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    arguments = args.arguments[1:] if args.arguments[:1] == ["--"] else args.arguments
    if args.standalone:
        run_standalone(args.native, arguments, args.runtime)
        return
    models_path = Path(args.runtime).parent / "coordinator-runtime" / "custom-models.json"
    supervisor = Supervisor([args.native] + arguments, args.runtime, custom_models_path=models_path)
    supervisor.start()
    try:
        for line in sys.stdin.buffer:
            try:
                message = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            supervisor.input_message(message)
    finally:
        supervisor.close()


def run_standalone(native, arguments, directory):
    from coordinator import Coordinator
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    sys.stderr = (directory / "service.log").open("a", encoding="utf8", buffering=1)
    service_lock = (directory / "service.lock").open("a+b")
    try:
        if os.fstat(service_lock.fileno()).st_size == 0:
            service_lock.write(b"0")
            service_lock.flush()
        service_lock.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(service_lock.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(service_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        service_lock.close()
        return
    output = open(os.devnull, "wb")
    os.environ["CODEY_COORDINATOR_CONNECTED_MODELS_ONLY"] = "1"
    supervisor = Supervisor([native] + arguments, directory, output, custom_models_path=directory / "custom-models.json")
    supervisor.coordinator = Coordinator(supervisor)
    try:
        supervisor.start()
        supervisor.initialize_params = {"clientInfo": {"name": "codey_coordinator", "version": "1"},
                                        "capabilities": {"experimentalApi": True}}
        supervisor.rpc("initialize", supervisor.initialize_params, timeout=45)
        supervisor.send({"method": "initialized"})
        supervisor.load_models()
        supervisor.coordinator.start()
        supervisor.ready = True
        supervisor.status = "running"
        while not supervisor.stop.wait(1):
            pass
    finally:
        supervisor.close()
        output.close()
        service_lock.close()


if __name__ == "__main__":
    main()
