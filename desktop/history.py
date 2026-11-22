"""Native history discovery and user-message delivery for CodeY."""

from __future__ import annotations

import copy
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
import json
from pathlib import Path, PureWindowsPath
import sqlite3
import threading
import time
import urllib.error
import urllib.request
import uuid
from urllib.parse import urlsplit

from native_input import RpcError, composer_context, has_message_receipt


SOURCES = ["cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
           "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"]
HISTORY_RPC = {"thread/read", "thread/resume", "thread/unarchive", "thread/items/list", "thread/loaded/list",
               "thread/turns/list", "thread/attachment/add", "turn/start", "model/list"}


def peer_request(connection, path, body=None, timeout=35):
    address = urlsplit(connection["url"])
    if address.scheme != "http" or address.hostname != "127.0.0.1" or not address.fragment:
        raise ValueError("历史对话后端地址无效")
    origin = address.scheme + "://" + address.netloc
    request = urllib.request.Request(origin + path,
        data=None if body is None else json.dumps(body).encode("utf8"),
        headers={"Authorization": "Bearer " + address.fragment, "Origin": origin,
                 "Content-Type": "application/json"})
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        result = json.loads(error.read())
        message = result.get("error", "历史对话请求失败")
        if result.get("definite"):
            raise RpcError(message, result.get("code"), result.get("data")) from error
        raise RuntimeError(message) from error


class History:
    def __init__(self, supervisor):
        self.supervisor = supervisor
        self.lock = threading.RLock()
        self.database = sqlite3.connect(supervisor.directory / "history.sqlite3", check_same_thread=False)
        self.database.row_factory = sqlite3.Row
        self.database.execute("""CREATE TABLE IF NOT EXISTS deliveries (
            id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, payload TEXT NOT NULL,
            status TEXT NOT NULL, run_id TEXT, response TEXT, created REAL NOT NULL)""")
        self.database.execute("CREATE TABLE IF NOT EXISTS searches (id TEXT PRIMARY KEY, state TEXT NOT NULL, created REAL NOT NULL)")
        self.requests = {}
        self.search_workers = ThreadPoolExecutor(max_workers=2, thread_name_prefix="codey-history-search")
        self.content_searches = {}

    def close(self):
        self.search_workers.shutdown(wait=True, cancel_futures=True)
        with self.lock:
            self.database.close()

    def content_page(self, params, search_id):
        key = json.dumps([search_id, params], sort_keys=True)
        with self.lock:
            task = self.content_searches.get(key)
            if task is None:
                task = self.search_workers.submit(self.supervisor.rpc, "thread/search", params, timeout=300)
                self.content_searches[key] = task
                completed = [cached for cached, future in self.content_searches.items() if future.done() and cached != key]
                for cached in completed[:-32]:
                    self.content_searches.pop(cached, None)
        try:
            return task.result(timeout=.05)
        except FutureTimeout:
            if task.done():
                return task.result()
            return None

    def owner(self, thread_id):
        with self.supervisor.lock:
            local = thread_id in self.supervisor.threads
        if local and self.is_loaded(None, thread_id):
            return None, self.supervisor.run_id
        parent = self.supervisor.directory.parent
        paths = set((parent / "runtime-connections").glob("*.json"))
        paths.update((parent / name / "connection.json" for name in ("runtime", "coordinator-runtime")))
        for path in sorted(paths):
            try:
                connection = json.loads(path.read_text(encoding="utf8"))
                if connection.get("instance") == self.supervisor.prefix:
                    continue
                state = peer_request(connection, "/api/state", timeout=1)
                threads = state.get("threads", [])
                if isinstance(threads, dict):
                    threads = list(threads.values())
                if any(thread.get("id") == thread_id for thread in threads) and self.is_loaded(connection, thread_id):
                    return connection, state.get("run_id")
            except (OSError, ValueError, RuntimeError):
                continue
        return None, self.supervisor.run_id

    def is_loaded(self, owner, thread_id):
        cursor = None
        while True:
            page = self.rpc(owner, "thread/loaded/list", {"limit": 100, "cursor": cursor})
            if thread_id in page.get("data", []):
                return True
            cursor = page.get("nextCursor")
            if not cursor:
                return False

    def rpc(self, owner, method, params):
        if owner is None:
            return self.supervisor.rpc(method, params)
        return peer_request(owner, "/api/history/rpc", {"method": method, "params": params})

    def project_paths(self, project, archived):
        if not project:
            return []
        if PureWindowsPath(project).is_absolute() or Path(project).is_absolute():
            return sorted({project, str(Path(project).resolve())}) if Path(project).is_absolute() else [project]
        term = project.casefold()
        roots = set()
        cursor = None
        while True:
            page = self.supervisor.rpc("project/list", {"limit": 100, "cursor": cursor})
            for entry in page.get("data", []):
                paths = [root["path"] for root in entry.get("roots", [])]
                if term in entry.get("name", "").casefold() or any(term in path.casefold() for path in paths):
                    roots.update(paths)
            next_cursor = page.get("nextCursor")
            if not next_cursor or next_cursor == cursor:
                break
            cursor = next_cursor
        cursor = None
        while True:
            page = self.supervisor.rpc("thread/list", {"limit": 100, "cursor": cursor, "archived": archived,
                "sourceKinds": SOURCES, "modelProviders": [], "sortKey": "updated_at", "useStateDbOnly": True})
            roots.update(thread["cwd"] for thread in page.get("data", []) if term in thread.get("cwd", "").casefold())
            next_cursor = page.get("nextCursor")
            if not next_cursor or next_cursor == cursor:
                break
            cursor = next_cursor
        return sorted(roots)

    def search(self, body):
        if body.get("codey"):
            if not self.supervisor.coordinator:
                raise ValueError("此后端未连接 CodeY 协调服务")
            query = str(body.get("query") or "").casefold()
            project = str(body.get("project") or "").casefold()
            sessions = self.supervisor.coordinator.sidebar()["sessions"]
            data = [{"thread": {"id": "codey:" + session["id"], "name": session["title"],
                     "cwd": None if session["scope"] == "global" else session["cwd"],
                     "scope": session["scope"], "status": session["status"], "running": session["running"]}, "snippet": ""}
                    for session in sessions if query in session["title"].casefold() and project in session["cwd"].casefold()]
            return {"data": data[:body.get("limit", 100)], "nextCursor": None}
        query = body.get("query", "")
        project = body.get("project", "")
        if not isinstance(query, str) or not isinstance(project, str):
            raise ValueError("搜索词和项目需要是文本")
        project = project.strip()
        limit = body.get("limit", 30)
        if not isinstance(limit, int) or not 1 <= limit <= 100:
            raise ValueError("每页需要包含 1 至 100 个对话")
        params = {"limit": limit, "cursor": body.get("cursor"), "archived": bool(body.get("archived", False)),
                  "sourceKinds": SOURCES, "includeAttachedThreads": True, "sortKey": "updated_at"}
        if not query.strip():
            params["includeAttachedThreads"] = False
            params["modelProviders"] = []
            params["useStateDbOnly"] = True
            if project:
                paths = self.project_paths(project, params["archived"])
                if not paths:
                    return {"data": [], "nextCursor": None}
                params["cwd"] = paths
            result = self.supervisor.rpc("thread/list", params)
            return {"data": [{"thread": entry, "snippet": entry.get("preview", "")} for entry in result.get("data", [])],
                    "nextCursor": result.get("nextCursor")}
        query = query.strip()
        state = {"query": query, "project": project, "search_id": str(uuid.uuid4()), "archived": params["archived"], "seen": [], "streams": {
            name: {"cursor": None, "done": False, "buffer": []} for name in ("title", "content")}}
        if body.get("cursor"):
            with self.lock:
                saved = self.database.execute("SELECT state FROM searches WHERE id=?", (body["cursor"],)).fetchone()
            if not saved:
                raise ValueError("搜索页已过期，请重新搜索")
            state = json.loads(saved[0])
            state.setdefault("search_id", str(uuid.uuid4()))
            if state["query"] != query or state.get("project", "") != project or state["archived"] != params["archived"]:
                raise ValueError("搜索页与当前筛选条件不同")
        if project:
            paths = state.get("project_paths")
            if paths is None:
                paths = self.project_paths(project, params["archived"])
                state["project_paths"] = paths
            if not paths:
                return {"data": [], "nextCursor": None, "pending": False}
            params["cwd"] = paths
        entries = []
        seen = set(state["seen"])
        while len(entries) < limit:
            for name, stream in state["streams"].items():
                if not stream["buffer"] and not stream["done"]:
                    request = {**params, "cursor": stream["cursor"], "searchTerm": query}
                    if name == "title":
                        request["modelProviders"] = []
                        request["useStateDbOnly"] = True
                        page = self.supervisor.rpc("thread/list", request)
                    else:
                        request.pop("cwd", None)
                        request["limit"] = 100
                        page = self.content_page(request, state["search_id"])
                    stream["pending"] = page is None
                    if page is None:
                        continue
                    stream["buffer"] = [{"thread": item["thread"], "snippet": item.get("snippet", "")} if "thread" in item
                                        else {"thread": item, "snippet": item.get("preview", "")} for item in page.get("data", [])]
                    if project:
                        allowed = {path.replace("\\", "/").rstrip("/").casefold() for path in params["cwd"]}
                        stream["buffer"] = [entry for entry in stream["buffer"] if
                            entry["thread"].get("cwd", "").replace("\\", "/").rstrip("/").casefold() in allowed]
                    next_cursor = page.get("nextCursor")
                    stream["done"] = not next_cursor or next_cursor == stream["cursor"]
                    stream["cursor"] = next_cursor
            available = [stream for stream in state["streams"].values() if stream["buffer"]]
            if not available:
                if all(stream["done"] for stream in state["streams"].values()) or any(stream.get("pending") for stream in state["streams"].values()):
                    break
                continue
            stream = max(available, key=lambda source: (source["buffer"][0]["thread"].get("updatedAt", 0), source["buffer"][0]["thread"]["id"]))
            entry = stream["buffer"].pop(0)
            if entry["thread"]["id"] not in seen:
                seen.add(entry["thread"]["id"])
                entries.append(entry)
        cursor = None
        if any(stream["buffer"] or not stream["done"] for stream in state["streams"].values()):
            state["seen"] = list(seen)
            cursor = str(uuid.uuid4())
            with self.lock, self.database:
                self.database.execute("DELETE FROM searches WHERE created<?", (time.time() - 86400,))
                self.database.execute("INSERT INTO searches VALUES(?,?,?)", (cursor, json.dumps(state), time.time()))
        return {"data": entries, "nextCursor": cursor,
                "pending": any(stream.get("pending") for stream in state["streams"].values()), "retryAfterMs": 1000}

    def read(self, body):
        if str(body.get("thread_id", "")).startswith("codey:"):
            with self.supervisor.coordinator.lock:
                self.supervisor.coordinator.session(body["thread_id"][6:])
            return self.supervisor.coordinator.snapshot(body["thread_id"][6:])
        thread_id = str(uuid.UUID(body["thread_id"]))
        owner, _ = self.owner(thread_id)
        thread = self.rpc(owner, "thread/read", {"threadId": thread_id, "includeTurns": False})["thread"]
        page = self.rpc(owner, "thread/turns/list", {"threadId": thread_id, "cursor": body.get("cursor"),
            "limit": 15, "sortDirection": "desc", "itemsView": "full"})
        turns = list(reversed(page.get("data", [])))
        with self.lock:
            requests = [copy.deepcopy(request) for request in self.requests.values()
                        if request["thread_id"] == thread_id and request["generation"] == self.supervisor.run_id]
        if owner:
            requests = peer_request(owner, "/api/history/requests", {"thread_id": thread_id})["requests"]
        return {"thread": thread, "turns": turns, "nextCursor": page.get("nextCursor"), "requests": requests}

    def send(self, body):
        if str(body.get("thread_id", "")).startswith("codey:"):
            return self.supervisor.coordinator.send_to_session(body)
        thread_id = str(uuid.UUID(body["thread_id"]))
        identifier = str(uuid.UUID(body["id"]))
        text = body.get("text", "")
        context = body.get("context") or {}
        if not isinstance(text, str) or not text.strip() or len(text) > 48000 or not isinstance(context, dict):
            raise ValueError("消息需要包含 1 至 48000 个字符，并使用有效输入上下文")
        model, effort = body.get("model"), body.get("effort")
        if (model is not None and not isinstance(model, str)) or (effort is not None and not isinstance(effort, str)):
            raise ValueError("模型和思考等级需要是文本")
        if not isinstance(body.get("options") or {}, dict):
            raise ValueError("发送选项格式无效")
        if "input" in context and (not isinstance(context["input"], list) or not context["input"]):
            raise ValueError("原生消息输入不能为空")
        payload = json.dumps({"thread_id": thread_id, "text": text, "context": context,
                              "model": model, "effort": effort, "options": body.get("options") or {}},
                             sort_keys=True, ensure_ascii=False)
        owner, run_id = self.owner(thread_id)
        with self.lock, self.database:
            self.database.execute("INSERT OR IGNORE INTO deliveries VALUES(?,?,?,'queued',NULL,NULL,?)",
                                  (identifier, thread_id, payload, time.time()))
            row = self.database.execute("SELECT * FROM deliveries WHERE id=?", (identifier,)).fetchone()
            if row["payload"] != payload:
                raise ValueError("消息标识已用于另一条消息或模型配置")
            if row["status"] == "delivered":
                return json.loads(row["response"])
            previous_status, previous_run = row["status"], row["run_id"]
            if previous_status == "dispatching":
                if previous_run == run_id:
                    return {"id": identifier, "thread_id": thread_id, "status": "uncertain"}
                previous_status = "uncertain"
            self.database.execute("UPDATE deliveries SET status='dispatching',run_id=? WHERE id=?", (run_id, identifier))
        submitted = False
        try:
            if previous_status == "uncertain":
                history = self.rpc(owner, "thread/read", {"threadId": thread_id, "includeTurns": True})
                if has_message_receipt(history, identifier):
                    return self.delivered(identifier, {"id": identifier, "thread_id": thread_id, "status": "delivered"})
                if previous_run == run_id:
                    return self.uncertain(identifier, thread_id)
            if model or effort:
                catalog = self.rpc(owner, "model/list", {"includeHidden": True}).get("data", [])
                selected = next((entry for entry in catalog if entry["id"] == model), None)
                if model and selected is None:
                    raise ValueError("请选择当前后端支持的模型")
                if selected and effort:
                    supported = {entry.get("reasoningEffort") or entry.get("effort")
                                 for entry in selected.get("supportedReasoningEfforts", [])}
                    if supported and effort not in supported:
                        raise ValueError("请选择该模型支持的思考等级")
            if not self.is_loaded(owner, thread_id):
                try:
                    self.rpc(owner, "thread/resume", {"threadId": thread_id, "excludeTurns": True})
                except RuntimeError as error:
                    if "archived" not in str(error).lower():
                        raise
                    self.rpc(owner, "thread/unarchive", {"threadId": thread_id})
                    self.rpc(owner, "thread/resume", {"threadId": thread_id, "excludeTurns": True})
            params = {"threadId": thread_id, "clientUserMessageId": identifier,
                      "input": context.get("input") or [{"type": "text", "text": text, "text_elements": []}]}
            if model:
                params["model"] = model
            if effort:
                params["effort"] = effort
            options = body.get("options") or {}
            for key in ("approvalPolicy", "approvalsReviewer", "sandboxPolicy", "permissions", "serviceTier", "cwd"):
                if key in options:
                    params[key] = options[key]
            for key in ("additionalContext", "disabledPluginIds"):
                if key in context:
                    params[key] = context[key]
            extra = composer_context(context)
            if extra:
                params["additionalContext"] = extra
            for attachment in context.get("attachments") or []:
                import hashlib
                identity = hashlib.sha256(json.dumps(attachment, sort_keys=True).encode()).hexdigest()
                self.rpc(owner, "thread/attachment/add", {"threadId": thread_id, "attachmentType": "codey-file",
                    "identityKey": identity, "payload": attachment})
            submitted = True
            result = self.rpc(owner, "turn/start", params)
            return self.delivered(identifier, {"id": identifier, "thread_id": thread_id, "status": "delivered",
                "turn": result.get("turn"), "model": model, "effort": effort})
        except (RpcError, ValueError):
            with self.lock, self.database:
                self.database.execute("UPDATE deliveries SET status='failed' WHERE id=?", (identifier,))
            raise
        except (OSError, RuntimeError, TimeoutError):
            with self.lock, self.database:
                self.database.execute("UPDATE deliveries SET status=? WHERE id=?",
                    ("uncertain" if submitted else "queued", identifier))
            if submitted:
                return self.uncertain(identifier, thread_id)
            raise

    def delivered(self, identifier, result):
        with self.lock, self.database:
            self.database.execute("UPDATE deliveries SET status='delivered',response=? WHERE id=?",
                                  (json.dumps(result), identifier))
        return result

    def uncertain(self, identifier, thread_id):
        with self.lock, self.database:
            self.database.execute("UPDATE deliveries SET status='uncertain' WHERE id=?", (identifier,))
        return {"id": identifier, "thread_id": thread_id, "status": "uncertain"}

    def observe(self, message):
        method, params = message.get("method", ""), message.get("params") or {}
        thread_id = params.get("threadId")
        with self.lock:
            if "id" in message and ("requestApproval" in method or method.endswith("requestUserInput")):
                identifier = self.supervisor.run_id + ":" + json.dumps(message["id"])
                self.requests[identifier] = {"id": identifier, "thread_id": thread_id, "method": method,
                    "params": params, "native_id": message["id"], "generation": self.supervisor.run_id}
            if method == "turn/completed":
                self.requests = {key: request for key, request in self.requests.items() if request["thread_id"] != thread_id}
            if method == "serverRequest/resolved":
                self.requests = {key: request for key, request in self.requests.items()
                                 if request["thread_id"] != thread_id or request["native_id"] != params.get("requestId")}

    def reply(self, body):
        from coordinator import request_result
        thread_id = str(uuid.UUID(body["thread_id"]))
        owner, _ = self.owner(thread_id)
        if owner:
            return peer_request(owner, "/api/history/reply", body)
        with self.lock:
            request = self.requests.get(body["request_id"])
            if not request or request["thread_id"] != thread_id or request["generation"] != self.supervisor.run_id:
                raise ValueError("此请求已结束，请刷新对话")
            result = request_result(request["method"], request["params"], body)
            self.supervisor.send({"id": request["native_id"], "result": result})
            self.requests.pop(body["request_id"])
        return {"ok": True}
