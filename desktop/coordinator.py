"""Durable conversational coordination over CodeY's native app-server."""

from __future__ import annotations

import copy
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import queue
import sqlite3
import threading
import time
import uuid

from native_input import RpcError, composer_context, has_message_receipt
from capability_reference import WORKBOOK_NAME, read_capabilities
from conversation_media import references, metadata, preview


ACTIVE = {"model", "tool", "waiting_agents", "waiting_user", "inProgress"}
WORKER_PROGRESS_INTERVAL = 10 * 60
AGENT_SUMMARY_LIMIT = 1600
TASK_INTENSITIES = {
    "light": "Light (轻度)", "basic": "Basic (基础)", "standard": "Standard (标准)",
    "deep": "Deep (深入)", "very_high": "Very high (超高)", "extreme": "Extreme (极致)",
}
NATIVE_SETTINGS = {"approvalPolicy", "approvalsReviewer", "sandboxPolicy", "permissions", "serviceTier", "disabledPluginIds", "cwd"}


def agent_runtime_status(agent, running, run_id):
    current = running.get(agent["thread_id"])
    if current is not None:
        return current.get("status", agent.get("status"))
    if agent.get("status") in ACTIVE and agent.get("runtime_instance") != run_id:
        return "interrupted"
    return agent.get("status")


def agent_excerpt(text):
    text = text.strip()
    if len(text) > AGENT_SUMMARY_LIMIT:
        return text[:AGENT_SUMMARY_LIMIT].rstrip() + "…"
    return text


def request_result(method, params, body):
    if method.endswith("requestUserInput"):
        answers = body.get("answers", {})
        expected = {question["id"] for question in params.get("questions", [])}
        if set(answers) != expected or any(not isinstance(answer, str) for answer in answers.values()):
            raise ValueError("请回答每个问题")
        return {"answers": {key: {"answers": [value]} for key, value in answers.items()}}
    if "requestApproval" in method:
        if body.get("decision") not in ("accept", "decline"):
            raise ValueError("请选择批准本次或拒绝")
        return {"decision": body["decision"]}
    raise ValueError("该请求需要通过原生客户端处理")


class Coordinator:
    def __init__(self, supervisor):
        self.supervisor = supervisor
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)
        self.incoming = queue.SimpleQueue()
        self.stop = threading.Event()
        self.loaded = {}
        self.retry_at = {}
        self.session_locks = {}
        self.dispatching = set()
        self.dispatchers = ThreadPoolExecutor(max_workers=8, thread_name_prefix="codey-delivery")
        self.database = sqlite3.connect(supervisor.directory / "coordinator.sqlite3", check_same_thread=False)
        self.database.row_factory = sqlite3.Row
        self.database.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL,
                thread_id TEXT, model TEXT, effort TEXT, paused INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'idle', turn_id TEXT, error TEXT,
                created REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS inbox (
                id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
                kind TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
                generation INTEGER, error TEXT, created REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
                thread_id TEXT, role TEXT NOT NULL, text TEXT NOT NULL,
                status TEXT NOT NULL, created REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS agents (
                thread_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
                parent_id TEXT, data TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS requests (
                id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
                generation INTEGER NOT NULL, native_id TEXT NOT NULL,
                method TEXT NOT NULL, params TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
                kind TEXT NOT NULL, text TEXT NOT NULL, created REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS model_preferences (
                rank INTEGER PRIMARY KEY CHECK(rank BETWEEN 1 AND 5),
                model_id TEXT NOT NULL UNIQUE
            );
            CREATE TABLE IF NOT EXISTS session_links (
                parent_id TEXT NOT NULL REFERENCES sessions(id), child_id TEXT NOT NULL REFERENCES sessions(id),
                created REAL NOT NULL, PRIMARY KEY(parent_id,child_id)
            );
        """)
        with self.database:
            columns = {row[1] for row in self.database.execute("PRAGMA table_info(sessions)")}
            if "options" not in columns:
                self.database.execute("ALTER TABLE sessions ADD COLUMN options TEXT NOT NULL DEFAULT '{}'")
            if "task_intensity" not in columns:
                self.database.execute("ALTER TABLE sessions ADD COLUMN task_intensity TEXT NOT NULL DEFAULT 'standard'")
            if "pinned" not in columns:
                self.database.execute("ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
            if "updated" not in columns:
                self.database.execute("ALTER TABLE sessions ADD COLUMN updated REAL NOT NULL DEFAULT 0")
            if "scope" not in columns:
                self.database.execute("ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'project'")
            self.database.execute("CREATE UNIQUE INDEX IF NOT EXISTS sessions_global_unique ON sessions(scope) WHERE scope='global'")
            for name in ("message_sequence", "last_read_sequence"):
                if name not in columns:
                    self.database.execute("ALTER TABLE sessions ADD COLUMN " + name + " INTEGER NOT NULL DEFAULT 0")
            self.database.execute("""UPDATE sessions SET updated=max(updated,created,COALESCE(
                (SELECT max(messages.created) FROM messages WHERE messages.session_id=sessions.id AND role='user'),created))""")
            columns = {row[1] for row in self.database.execute("PRAGMA table_info(inbox)")}
            if "context" not in columns:
                self.database.execute("ALTER TABLE inbox ADD COLUMN context TEXT")
            columns = {row[1] for row in self.database.execute("PRAGMA table_info(messages)")}
            if "updated_revision" not in columns:
                self.database.execute("ALTER TABLE messages ADD COLUMN updated_revision INTEGER NOT NULL DEFAULT 0")
            if "notification_sequence" not in columns:
                self.database.execute("ALTER TABLE messages ADD COLUMN notification_sequence INTEGER NOT NULL DEFAULT 0")
            if "phase" not in columns:
                self.database.execute("ALTER TABLE messages ADD COLUMN phase TEXT")
            self.database.executescript("""
                CREATE INDEX IF NOT EXISTS messages_session_created ON messages(session_id,created);
                CREATE INDEX IF NOT EXISTS messages_session_revision ON messages(session_id,updated_revision);
                CREATE INDEX IF NOT EXISTS worker_latest_reply ON messages(session_id,thread_id,created DESC)
                    WHERE role='worker' AND status='completed' AND text<>'';
                CREATE INDEX IF NOT EXISTS messages_session_notifications ON messages(session_id,notification_sequence)
                    WHERE notification_sequence>0;
                CREATE INDEX IF NOT EXISTS messages_worker_progress ON messages(session_id,created DESC)
                    WHERE role='progress';
                CREATE INDEX IF NOT EXISTS events_session_visible ON events(session_id,seq DESC) WHERE text<>'';
                CREATE INDEX IF NOT EXISTS inbox_session_status ON inbox(session_id,status,created);
                CREATE INDEX IF NOT EXISTS requests_session_resolved ON requests(session_id,resolved);
                CREATE INDEX IF NOT EXISTS agents_session ON agents(session_id);
            """)
            self.database.execute("UPDATE inbox SET status='uncertain' WHERE status='dispatching'")
            self.database.execute("UPDATE requests SET resolved=1")
            self.database.execute("UPDATE messages SET status='failed' WHERE id IN (SELECT id FROM inbox WHERE status='error')")
        self.started_revision = int(time.time() * 1000) * 1000
        self.revision = self.started_revision
        self.sidebar_revision = self.started_revision
        self.session_revisions = {}
        self.snapshot_metadata = {}
        self.thread = threading.Thread(target=self.run, name="CodeY coordinator", daemon=True)

    def start(self):
        self.thread.start()

    def close(self):
        self.stop.set()
        self.incoming.put(None)
        with self.changed:
            self.changed.notify_all()
        if self.thread.is_alive():
            self.thread.join(timeout=10)
        self.dispatchers.shutdown(wait=True, cancel_futures=True)
        if not self.thread.is_alive():
            with self.lock:
                self.database.close()

    def notify(self, message, pending=None):
        method = message.get("method", "")
        if method.startswith("item/reasoning/") or method.endswith("/outputDelta"):
            return
        if method and method not in {"thread/started", "turn/started", "turn/completed", "item/started",
                                     "item/completed", "item/agentMessage/delta", "serverRequest/resolved",
                                     "error", "codey/backend/restarted"} and "id" not in message:
            return
        self.incoming.put((copy.deepcopy(message), copy.deepcopy({
            key: pending[key] for key in ("method", "params") if pending and key in pending
        }), self.supervisor.generation))

    def event(self, session_id, kind, text=""):
        cursor = self.database.execute(
            "INSERT INTO events(session_id,kind,text,created) VALUES(?,?,?,?)",
            (session_id, kind, text, time.time()))
        self.touch(session_id)
        if kind in {"session_created", "message_queued", "message_delivered", "session_changed", "turn_completed",
                    "settings_changed", "request_answered", "error", "runtime_recovered"}:
            self.sidebar_revision = self.revision

    def session_summaries(self, sessions):
        with self.supervisor.lock:
            running = copy.deepcopy(self.supervisor.threads)
        members = {}
        for row in self.database.execute("SELECT session_id,thread_id,data FROM agents"):
            agent = json.loads(row["data"])
            agent["status"] = agent_runtime_status(agent, running, self.supervisor.run_id)
            members.setdefault(row["session_id"], []).append(agent)
        pending = dict(self.database.execute(
            "SELECT session_id,count(*) FROM inbox WHERE status IN ('queued','uncertain','dispatching') GROUP BY session_id"))
        requests = {row[0] for row in self.database.execute("SELECT DISTINCT session_id FROM requests WHERE resolved=0")}
        for session in sessions:
            agents = members.get(session["id"], [])
            root = next((agent for agent in agents if agent["thread_id"] == session["thread_id"]), {})
            workers = [agent for agent in agents if agent["thread_id"] != session["thread_id"] and agent.get("status") in ACTIVE]
            if not session["paused"]:
                if session["id"] in requests:
                    session["status"] = "waiting_user"
                elif root.get("status") in ACTIVE:
                    session["status"] = root["status"]
                elif workers and session["status"] in {"idle", "completed", "interrupted"}:
                    session["status"] = "waiting_agents"
            session["running"] = bool(workers or (not session["paused"] and root.get("status") in ACTIVE))
            session["active_agent_count"] = len(workers)
            session["pending_count"] = pending.get(session["id"], 0)
            session["unread_count"] = session["message_sequence"] - session["last_read_sequence"]
        return sessions

    def sidebar(self, after=-1, wait=0):
        with self.changed:
            if after == self.sidebar_revision and wait:
                self.changed.wait_for(lambda: self.sidebar_revision != after or self.stop.is_set(), timeout=min(wait, 15))
            if self.stop.is_set():
                raise RuntimeError("CodeY coordinator stopped")
            sessions = [dict(row) for row in self.database.execute(
                "SELECT id,title,cwd,thread_id,pinned,updated,created,status,paused,error,message_sequence,last_read_sequence,scope "
                "FROM sessions ORDER BY updated DESC,created DESC")]
            self.session_summaries(sessions)
            return {"revision": self.sidebar_revision, "sessions": sessions}

    def touch(self, session_id, message_id=None, sidebar=False):
        self.revision += 1
        if session_id:
            self.session_revisions[session_id] = self.revision
        else:
            for identifier in self.session_revisions:
                self.session_revisions[identifier] = self.revision
        if message_id:
            self.database.execute("UPDATE messages SET updated_revision=? WHERE id=?", (self.revision, message_id))
        if sidebar:
            self.sidebar_revision = self.revision
        self.changed.notify_all()

    def register_reply(self, session_id, message_id):
        message = self.database.execute(
            "SELECT role,text,status,notification_sequence FROM messages WHERE id=? AND session_id=?", (message_id, session_id)).fetchone()
        if not message or message["role"] not in ("assistant", "progress") or not message["text"].strip():
            return False
        if message["status"] == "streaming" or message["notification_sequence"]:
            return False
        self.database.execute("UPDATE sessions SET message_sequence=message_sequence+1 WHERE id=?", (session_id,))
        self.database.execute("""UPDATE messages SET notification_sequence=(
            SELECT message_sequence FROM sessions WHERE id=?) WHERE id=?""", (session_id, message_id))
        if message["role"] == "assistant":
            self.forward_reply(session_id, message_id, message["text"])
        return True

    def forward_reply(self, child_id, message_id, text):
        for row in self.database.execute("SELECT parent_id FROM session_links WHERE child_id=?", (child_id,)).fetchall():
            parent = row[0]
            identifier = "session-report:" + child_id + ":" + message_id
            source = self.session(child_id)
            payload = json.dumps({"source_session_id": child_id, "source_title": source["title"],
                                  "message_id": message_id, "text": text[-24000:]}, ensure_ascii=False)
            self.database.execute("INSERT OR IGNORE INTO inbox(id,session_id,kind,text,created) VALUES(?,?,'worker',?,?)",
                                  (identifier, parent, payload, time.time()))
            self.event(parent, "session_report", "收到 " + source["title"] + " 的消息")

    def global_session(self, model=None, effort=None):
        with self.changed, self.database:
            existing = self.database.execute("SELECT id FROM sessions WHERE scope='global'").fetchone()
            if existing:
                return {"id": existing[0]}
            directory = self.supervisor.directory / "global-workspace"
            directory.mkdir(exist_ok=True)
            identifier = str(uuid.uuid4())
            self.database.execute("""INSERT INTO sessions(id,title,cwd,model,effort,created,updated,scope)
                VALUES(?,'顶层 CodeY',?,?,?,?,?,'global')""",
                (identifier, str(directory.resolve()), model or None, effort or None, time.time(), time.time()))
            self.event(identifier, "session_created")
            return {"id": identifier}

    def send_to_session(self, body):
        target = body["thread_id"].removeprefix("codey:")
        identifier = str(uuid.UUID(body["id"]))
        if not isinstance(body.get("text"), str) or not body["text"].strip() or len(body["text"]) > 48000:
            raise ValueError("消息需要包含 1 至 48000 个字符")
        with self.changed, self.database:
            child = self.session(target)
            parent = self.database.execute("SELECT id FROM sessions WHERE thread_id=? AND scope='global'",
                                           (body.get("caller_thread_id"),)).fetchone()
            if parent and parent[0] != target and child["scope"] != "global":
                self.database.execute("INSERT OR IGNORE INTO session_links VALUES(?,?,?)", (parent[0], target, time.time()))
        settings = {key: body[key] for key in ("model", "effort") if body.get(key) is not None}
        if settings:
            self.settings(target, settings)
        return {**self.message(target, body.get("text", ""), identifier, body.get("context")), "thread_id": "codey:" + target}

    def read_messages(self, session_id, through_sequence):
        with self.changed, self.database:
            session = self.session(session_id)
            if type(through_sequence) is not int or not 0 <= through_sequence <= session["message_sequence"]:
                raise ValueError("已读位置无效，请使用会话快照中的消息序号")
            sequence = max(session["last_read_sequence"], through_sequence)
            if sequence != session["last_read_sequence"]:
                self.database.execute("UPDATE sessions SET last_read_sequence=? WHERE id=?", (sequence, session_id))
                self.touch(session_id, sidebar=True)
            return {"ok": True, "last_read_sequence": sequence, "unread_count": session["message_sequence"] - sequence}

    def session_lock(self, session_id):
        with self.lock:
            return self.session_locks.setdefault(session_id, threading.RLock())

    def session(self, session_id):
        value = self.database.execute("SELECT * FROM sessions WHERE id=?", (session_id,)).fetchone()
        if value is None:
            raise ValueError("会话不存在")
        return dict(value)

    def create(self, cwd, model=None, effort=None):
        directory = Path(cwd).expanduser()
        if not directory.is_absolute() or not directory.is_dir():
            raise ValueError("请选择已有的绝对项目路径")
        identifier = str(uuid.uuid4())
        with self.changed, self.database:
            self.database.execute(
                "INSERT INTO sessions(id,title,cwd,model,effort,created,updated) VALUES(?,?,?,?,?,?,?)",
                (identifier, directory.name or str(directory), str(directory.resolve()), model or None, effort or None, time.time(), time.time()))
            self.event(identifier, "session_created")
        return {"id": identifier}

    def message(self, session_id, text, message_id, context=None):
        if not isinstance(text, str) or not text.strip() or len(text) > 48000:
            raise ValueError("消息需要包含 1 至 48000 个字符")
        identifier = str(uuid.UUID(message_id))
        if context is not None and not isinstance(context, dict):
            raise ValueError("原生输入上下文格式无效")
        if context is not None and "taskIntensity" in context:
            intensity = context["taskIntensity"]
            if not isinstance(intensity, str) or intensity not in TASK_INTENSITIES:
                raise ValueError("请选择有效的任务强度")
        encoded_context = json.dumps(context, ensure_ascii=False, sort_keys=True) if context is not None else None
        with self.changed, self.database:
            session = self.session(session_id)
            existing = self.database.execute("SELECT * FROM inbox WHERE id=?", (identifier,)).fetchone()
            if existing:
                if existing["session_id"] != session_id or existing["text"] != text or existing["context"] != encoded_context:
                    raise ValueError("消息标识与已有内容冲突")
                return {"id": identifier, "status": existing["status"]}
            self.database.execute(
                "INSERT INTO inbox(id,session_id,kind,text,context,created) VALUES(?,?,'user',?,?,?)",
                (identifier, session_id, text, encoded_context, time.time()))
            self.database.execute(
                "INSERT INTO messages(id,session_id,role,text,status,created) VALUES(?,?,'user',?,'queued',?)",
                (identifier, session_id, text, time.time()))
            self.database.execute("UPDATE sessions SET error=NULL WHERE id=?", (session_id,))
            self.database.execute("UPDATE sessions SET updated=? WHERE id=?", (time.time(), session_id))
            if session["scope"] != "global" and session["title"] == Path(session["cwd"]).name and not self.database.execute(
                    "SELECT 1 FROM messages WHERE session_id=? AND role='user' AND id<>? LIMIT 1", (session_id, identifier)).fetchone():
                title = text.strip().splitlines()[0][:60]
                self.database.execute("UPDATE sessions SET title=? WHERE id=?", (title, session_id))
            self.event(session_id, "message_queued")
            self.touch(session_id, identifier)
        self.incoming.put("wake")
        return {"id": identifier, "status": "queued"}

    def settings(self, session_id, body):
        if "paused" in body and not (set(body) - {"paused", "session_id"}):
            return self.update_settings(session_id, body)
        with self.session_lock(session_id):
            return self.update_settings(session_id, body)

    def retry_message(self, session_id, identifier):
        with self.changed, self.database:
            self.session(session_id)
            row = self.database.execute("SELECT status FROM inbox WHERE id=? AND session_id=? AND kind='user'",
                                        (identifier, session_id)).fetchone()
            if row is None or row["status"] != "error":
                raise ValueError("只有明确发送失败的消息可以重新发送")
            self.database.execute("UPDATE inbox SET status='queued',error=NULL WHERE id=?", (identifier,))
            self.database.execute("UPDATE messages SET status='queued' WHERE id=?", (identifier,))
            self.database.execute("UPDATE sessions SET error=NULL WHERE id=?", (session_id,))
            self.touch(session_id, identifier)
        self.incoming.put("wake")
        return {"id": identifier, "status": "queued"}

    def update_settings(self, session_id, body):
        with self.lock:
            value = self.session(session_id)
        changes = {key: body[key] for key in ("model", "effort") if key in body}
        options = {key: body[key] for key in NATIVE_SETTINGS if key in body}
        if "task_intensity" in body:
            intensity = body["task_intensity"]
            if not isinstance(intensity, str) or intensity not in TASK_INTENSITIES:
                raise ValueError("请选择有效的任务强度")
        title = body.get("title")
        if title is not None and (not isinstance(title, str) or not title.strip() or len(title.strip()) > 120):
            raise ValueError("会话名称需要包含 1 至 120 个字符")
        if "pinned" in body and not isinstance(body["pinned"], bool):
            raise ValueError("置顶设置需要是布尔值")
        if title is not None and value["thread_id"]:
            value = self.ensure_thread(value)
            self.supervisor.rpc("thread/name/set", {"threadId": value["thread_id"], "name": "CodeY · " + title.strip()})
        if "cwd" in options:
            if value["scope"] == "global":
                options["cwd"] = value["cwd"]
            directory = Path(options["cwd"])
            if not directory.is_absolute() or not directory.is_dir():
                raise ValueError("请选择已有的绝对项目路径")
            options["cwd"] = str(directory.resolve())
        if options.get("permissions") and options.get("sandboxPolicy"):
            raise ValueError("权限配置需要选择一种原生表示")
        if changes:
            model_id = changes.get("model", value["model"])
            requested_effort = changes.get("effort")

            def resolve(models):
                selected = model_id or next((entry["id"] for entry in models if entry.get("isDefault")), value["model"])
                model = next((entry for entry in models if entry["id"] == selected), None)
                if model is None:
                    raise ValueError(f"当前后端的模型列表没有 {selected or '默认模型'}")
                effort = requested_effort or model.get("defaultReasoningEffort")
                if "effort" in changes:
                    supported = {item.get("reasoningEffort") or item.get("effort") for item in model.get("supportedReasoningEfforts", [])}
                    if not effort or (supported and effort not in supported):
                        raise ValueError(f"模型 {selected} 不支持思考等级 {effort or '默认'}")
                return selected, effort

            try:
                model_id, effort = resolve(self.supervisor.models)
            except ValueError:
                model_id, effort = resolve(self.supervisor.load_models(on_miss=True))
            if "model" in changes:
                changes["model"] = model_id
            if "effort" in changes:
                changes["effort"] = effort
        if (changes or options) and value["thread_id"]:
            value = self.ensure_thread(value)
            params = {"threadId": value["thread_id"], **changes, **options}
            self.supervisor.rpc("thread/settings/update", params)
            with self.supervisor.lock:
                active_turn = copy.deepcopy(self.supervisor.threads.get(value["thread_id"], {}).get("turn", {}))
            live = {key: choice for key, choice in {**changes, **options}.items() if key in {"model", "effort", "serviceTier", "approvalsReviewer"}}
            if live and active_turn.get("status") == "inProgress":
                try:
                    self.supervisor.rpc("turn/settings/update", {"threadId": value["thread_id"], "turnId": active_turn["id"], **live})
                except RuntimeError as error:
                    if "no active turn" not in str(error) and "expected active turn id" not in str(error):
                        raise
        with self.changed, self.database:
            if title is not None:
                self.database.execute("UPDATE sessions SET title=? WHERE id=?", (title.strip(), session_id))
            if "task_intensity" in body:
                self.database.execute("UPDATE sessions SET task_intensity=? WHERE id=?", (body["task_intensity"], session_id))
            if "pinned" in body:
                self.database.execute("UPDATE sessions SET pinned=? WHERE id=?", (body["pinned"], session_id))
            if "paused" in body:
                self.database.execute("UPDATE sessions SET paused=? WHERE id=?", (bool(body["paused"]), session_id))
            for key, choice in changes.items():
                self.database.execute("UPDATE sessions SET " + key + "=? WHERE id=?", (choice, session_id))
            if options:
                stored = json.loads(value.get("options") or "{}")
                if "sandboxPolicy" in options:
                    stored.pop("permissions", None)
                if "permissions" in options:
                    stored.pop("sandboxPolicy", None)
                stored.update(options)
                self.database.execute("UPDATE sessions SET options=?,cwd=? WHERE id=?",
                    (json.dumps(stored), options.get("cwd", value["cwd"]), session_id))
            self.event(session_id, "settings_changed")
        if "paused" in body and body["paused"] and value["turn_id"]:
            self.supervisor.rpc("turn/interrupt", {"threadId": value["thread_id"], "turnId": value["turn_id"]})
        self.incoming.put("wake")
        return {"ok": True}

    def reply(self, request_id, body):
        with self.lock:
            record = self.database.execute("SELECT * FROM requests WHERE id=? AND resolved=0", (request_id,)).fetchone()
            if record is None or record["generation"] != self.supervisor.run_id:
                raise ValueError("此请求已结束，请查看最新状态")
            params = json.loads(record["params"])
            result = request_result(record["method"], params, body)
            self.supervisor.send({"id": json.loads(record["native_id"]), "result": result})
            with self.database:
                self.database.execute("UPDATE requests SET resolved=1 WHERE id=?", (request_id,))
                self.event(record["session_id"], "request_answered")
        return {"ok": True}

    def snapshot(self, session_id=None, after=-1, wait=0, base=None):
        with self.changed:
            latest = self.database.execute("SELECT id FROM sessions ORDER BY created DESC LIMIT 1").fetchone()
            poll_session = session_id or (latest[0] if latest else None)
            selected_revision = lambda: self.session_revisions.get(poll_session, self.started_revision)
            if after == selected_revision() and wait:
                self.changed.wait_for(lambda: selected_revision() != after or self.stop.is_set(), timeout=min(wait, 15))
            if self.stop.is_set():
                raise RuntimeError("CodeY coordinator stopped")
            sessions = self.session_summaries([dict(row) for row in self.database.execute("SELECT * FROM sessions ORDER BY created DESC")])
            selected = session_id if any(session["id"] == session_id for session in sessions) else (sessions[0]["id"] if sessions else None)
            revision = self.session_revisions.get(selected, self.started_revision)
            full = after < self.started_revision or after > revision
            if full:
                messages = [dict(row) for row in self.database.execute(
                    "SELECT * FROM (SELECT * FROM messages WHERE session_id=? ORDER BY created DESC LIMIT 500) ORDER BY created",
                    (selected,))]
            else:
                messages = [dict(row) for row in self.database.execute(
                    "SELECT * FROM messages WHERE session_id=? AND updated_revision>? ORDER BY created", (selected, after))]
            for message in messages:
                message["attachments"] = metadata(self.message_references(message))
            root = next((session["thread_id"] for session in sessions if session["id"] == selected), None)
            tasks = [task for task in self.supervisor.snapshot()["tasks"] if task.get("root_thread_id") == root]
            task_titles = {}
            for task in sorted(tasks, key=lambda task: task.get("updated_at", 0)):
                if task.get("owner") and task.get("title"):
                    task_titles[task["owner"]] = task["title"]
            agents = []
            with self.supervisor.lock:
                running = copy.deepcopy(self.supervisor.threads)
            for row in self.database.execute("""SELECT data, (
                SELECT substr(text, 1, ?) FROM messages
                WHERE session_id=agents.session_id AND thread_id=agents.thread_id
                    AND role='worker' AND status='completed' AND text<>''
                ORDER BY created DESC, id DESC LIMIT 1
            ) AS latest_reply FROM agents WHERE session_id=?""", (AGENT_SUMMARY_LIMIT + 1, selected)):
                agent = json.loads(row["data"])
                current = running.get(agent["thread_id"], {})
                agent["status"] = agent_runtime_status(agent, running, self.supervisor.run_id)
                if current.get("turn"):
                    agent["turn_id"] = current["turn"]["id"]
                if current.get("model"):
                    agent["model"] = current["model"]
                if "effort" in current or "reasoningEffort" in current:
                    agent["reasoningEffort"] = current.get("effort", current.get("reasoningEffort"))
                if agent["thread_id"] != root:
                    if not agent.get("task_summary") and agent["thread_id"] in task_titles:
                        agent["task_summary"] = agent_excerpt(task_titles[agent["thread_id"]])
                    if row["latest_reply"]:
                        agent["latest_reply"] = agent_excerpt(row["latest_reply"])
                agents.append(agent)
            requests = [dict(row) for row in self.database.execute(
                "SELECT id,method,params FROM requests WHERE session_id=? AND resolved=0", (selected,))]
            for request in requests:
                request["params"] = json.loads(request["params"])
            inbox = [dict(row) for row in self.database.execute(
                "SELECT id,kind,status,error FROM inbox WHERE session_id=? AND status IN ('queued','uncertain','error')", (selected,))]
            events = [dict(row) for row in self.database.execute(
                "SELECT * FROM events WHERE session_id=? AND text<>'' ORDER BY seq DESC LIMIT 40", (selected,))]
            runtime = {key: value for key, value in running.get(root, {}).items() if key in {
                "status", "tool", "activity", "retrying", "retries", "retry_error", "started_at", "updated_at", "last_progress_at"}}
            progress = runtime.get("last_progress_at", runtime.get("updated_at", time.time() * 1000))
            runtime["silent_seconds"] = max(0, int(time.time() - progress / 1000))
            runtime["stalled"] = runtime.get("status") == "model" and runtime["silent_seconds"] >= 60
            last_user = self.database.execute("SELECT max(created) FROM messages WHERE session_id=? AND role='user' AND status<>'failed'", (selected,)).fetchone()[0]
            last_reply = self.database.execute("SELECT max(created) FROM messages WHERE session_id=? AND role='assistant' AND text<>''", (selected,)).fetchone()[0]
            awaiting_reply = last_user if last_user and last_user > (last_reply or 0) else None
            value = {"revision": revision, "full": full, "sessions": sessions, "selected": selected, "tasks": tasks,
                    "messages": messages, "agents": agents, "requests": requests, "inbox": inbox,
                    "events": events, "runtime": self.supervisor.status, "activity": runtime,
                    "awaitingReplySince": awaiting_reply, "models": copy.deepcopy(self.supervisor.models)}
            previous = self.snapshot_metadata.get(base, {})
            fingerprints = {"selected": selected}
            for key in ("sessions", "tasks", "agents", "requests", "inbox", "events", "models"):
                fingerprints[key] = hashlib.sha256(json.dumps(value[key], sort_keys=True, ensure_ascii=False).encode()).digest()
                if not full and previous.get("selected") == selected and previous.get(key) == fingerprints[key]:
                    del value[key]
            token = uuid.uuid4().hex
            self.snapshot_metadata[token] = fingerprints
            while len(self.snapshot_metadata) > 64:
                self.snapshot_metadata.pop(next(iter(self.snapshot_metadata)))
            value["stateToken"] = token
            return value

    def artifact(self, session_id, path):
        with self.lock:
            self.session(session_id)
        snapshot = self.snapshot(session_id)
        output = next((output for task in snapshot["tasks"] for output in task.get("outputs", []) if output["path"] == path), None)
        if output is None:
            raise ValueError("产物不属于当前会话")
        import hashlib
        digest = hashlib.sha1()
        with Path(path).open("rb") as stream:
            while chunk := stream.read(1024 * 1024):
                digest.update(chunk)
        if digest.hexdigest() != output["sha1"]:
            raise ValueError("产物已在验收后发生变化，请重新验证")
        from conversation_media import IMAGES
        return preview({"name": Path(path).name, "path": path, "kind": "image" if Path(path).suffix.lower() in IMAGES else "file"})

    def message_references(self, message):
        context = None
        if message["role"] == "user":
            row = self.database.execute("SELECT context FROM inbox WHERE id=?", (message["id"],)).fetchone()
            context = json.loads(row[0]) if row and row[0] else None
        return references(message["text"], context)

    def media(self, session_id, message_id, index, open_file=False):
        with self.lock:
            message = self.database.execute("SELECT * FROM messages WHERE id=? AND session_id=?", (message_id, session_id)).fetchone()
            if message is None:
                raise ValueError("附件不属于当前会话")
            entries = self.message_references(dict(message))
            if type(index) is not int or not 0 <= index < len(entries):
                raise ValueError("附件不存在")
            entry = entries[index]
        if open_file:
            if not entry.get("path") or not Path(entry["path"]).is_file():
                raise ValueError("附件文件不存在")
            return {"path": str(Path(entry["path"]).resolve())}
        return preview(entry)

    def agent_assignment(self, thread_id):
        try:
            filename = str(uuid.UUID(thread_id)) + ".json"
            record = json.loads((self.supervisor.directory / "agent-assignments" / filename).read_text(encoding="utf8"))
            summary = record.get("task_summary") if isinstance(record, dict) else None
            return agent_excerpt(summary) if isinstance(summary, str) else ""
        except (OSError, ValueError):
            return ""

    def observe(self, message, pending, generation):
        if generation != self.supervisor.generation:
            return
        method = message.get("method") or pending.get("method", "")
        params = message.get("params") or pending.get("params") or {}
        result = message.get("result") or {}
        if method == "codey/backend/restarted":
            self.database.execute("UPDATE requests SET resolved=1")
            self.event("", "runtime_recovered")
            return
        thread = result.get("thread") or params.get("thread")
        thread_id = params.get("threadId") or (thread or {}).get("id")
        if not thread_id:
            return
        root = self.database.execute("SELECT id FROM sessions WHERE thread_id=?", (thread_id,)).fetchone()
        member = self.database.execute("SELECT session_id,data FROM agents WHERE thread_id=?", (thread_id,)).fetchone()
        if thread and not root and not member:
            parent_id = thread.get("parentThreadId")
            parent = self.database.execute("SELECT session_id FROM agents WHERE thread_id=?", (parent_id,)).fetchone()
            if parent:
                member = {"session_id": parent[0], "data": "{}"}
        if not root and not member:
            return
        session_id = root[0] if root else member["session_id"]
        agent = json.loads(member["data"]) if member else {"thread_id": thread_id}
        agent["thread_id"] = thread_id
        previous_status = agent.get("status")
        agent["runtime_instance"] = self.supervisor.run_id
        message_id = None
        new_reply = False
        if thread:
            agent.update({key: thread[key] for key in ("name", "model", "reasoningEffort", "cwd", "parentThreadId", "agentRole") if key in thread})
        if method == "turn/started":
            turn = params["turn"]
            agent.update(status="model", turn_id=turn["id"])
            if root:
                self.database.execute("UPDATE sessions SET status='model',turn_id=?,error=NULL WHERE id=?", (turn["id"], session_id))
        elif method == "turn/completed":
            turn = params["turn"]
            agent.update(status=turn["status"], turn_id=turn["id"])
            failure = turn.get("error")
            error_text = failure.get("message") if isinstance(failure, dict) else failure
            agent["error"] = error_text
            self.database.execute("UPDATE requests SET resolved=1 WHERE session_id=? AND resolved=0 AND json_extract(params,'$.threadId')=?",
                                  (session_id, thread_id))
            streaming = [row[0] for row in self.database.execute(
                "SELECT id FROM messages WHERE thread_id=? AND status='streaming'", (thread_id,))]
            for identifier in streaming:
                self.database.execute("UPDATE messages SET status=? WHERE id=?", (turn["status"], identifier))
                self.touch(session_id, identifier, sidebar=self.register_reply(session_id, identifier))
            if root:
                self.database.execute("UPDATE sessions SET status=?,turn_id=NULL,error=? WHERE id=?", (turn["status"], error_text, session_id))
            else:
                event_id = "worker:" + thread_id + ":" + turn["id"]
                text = json.dumps({"agent": thread_id, "status": turn["status"], "error": turn.get("error")}, ensure_ascii=False)
                self.database.execute(
                    "INSERT OR IGNORE INTO inbox(id,session_id,kind,text,created) VALUES(?,?,'worker',?,?)",
                    (event_id, session_id, text, time.time()))
            self.event(session_id, "turn_completed", (agent.get("name") or ("协调代理" if root else "执行代理")) + " · " + turn["status"])
        elif method == "item/agentMessage/delta":
            key = thread_id + ":" + params["itemId"]
            message_id = key
            self.database.execute(
                "INSERT INTO messages(id,session_id,thread_id,role,text,status,created) VALUES(?,?,?,?,'','streaming',?) ON CONFLICT(id) DO NOTHING",
                (key, session_id, thread_id, "assistant" if root else "worker", time.time()))
            self.database.execute("UPDATE messages SET text=text||? WHERE id=?", (params["delta"], key))
        elif method in ("item/started", "item/completed"):
            item = params.get("item", {})
            if item.get("type") == "subAgentActivity":
                if item.get("kind") != "started":
                    return
                child_id = item["agentThreadId"]
                child_row = self.database.execute("SELECT data FROM agents WHERE thread_id=?", (child_id,)).fetchone()
                child = json.loads(child_row[0]) if child_row else {"thread_id": child_id, "status": "model"}
                child.update(parentThreadId=thread_id, name=item.get("agentPath"), runtime_instance=self.supervisor.run_id)
                if not child.get("task_summary"):
                    summary = self.agent_assignment(child_id)
                    if summary:
                        child["task_summary"] = summary
                for key in ("model", "reasoningEffort"):
                    if item.get(key):
                        child[key] = item[key]
                self.database.execute(
                    "INSERT INTO agents(thread_id,session_id,parent_id,data) VALUES(?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET data=excluded.data",
                    (child_id, session_id, thread_id, json.dumps(child, ensure_ascii=False)))
                if method == "item/started":
                    self.event(session_id, "agent_dispatched", "已派发 " + (item.get("agentPath") or child_id))
            elif item.get("type") == "agentMessage":
                key = thread_id + ":" + item["id"]
                message_id = key
                self.database.execute("""
                    INSERT INTO messages(id,session_id,thread_id,role,text,status,created,phase)
                    VALUES(?,?,?,?,?,?,?,?)
                    ON CONFLICT(id) DO UPDATE SET text=excluded.text,status=excluded.status,
                        phase=COALESCE(excluded.phase,messages.phase)
                    """,
                    (key, session_id, thread_id, "assistant" if root else "worker", item.get("text", ""),
                     "completed" if method == "item/completed" else "streaming", time.time(), item.get("phase")))
                new_reply = self.register_reply(session_id, key)
            elif item.get("type") == "reasoning" and not root and method == "item/completed":
                summary = agent_excerpt("\n\n".join(item.get("summary") or []))
                if summary:
                    agent["reasoning_summary"] = summary
            elif item.get("type") not in ("reasoning", "userMessage"):
                agent["activity"] = item.get("command") or item.get("tool") or item.get("type")
                with self.supervisor.lock:
                    current_turn = self.supervisor.threads.get(thread_id, {}).get("turn", {})
                if current_turn.get("status") == "inProgress" and current_turn.get("id") == params.get("turnId"):
                    agent["status"] = "tool" if method == "item/started" else "model"
                if method == "item/completed":
                    self.event(session_id, "tool_completed", str(agent["activity"])[:500])
                    if item.get("prompt"):
                        self.event(session_id, "assignment", item["prompt"])
        elif method == "serverRequest/resolved":
            self.database.execute("UPDATE requests SET resolved=1 WHERE native_id=? AND generation=?",
                                  (json.dumps(params.get("requestId")), self.supervisor.run_id))
        elif method == "error":
            if params.get("willRetry"):
                agent.update(status="model", retrying=True, retry_error=params.get("error", {}).get("message"))
            else:
                agent["error"] = params.get("error", {}).get("message")
        elif "id" in message and "method" in message:
            if "requestApproval" in method or method.endswith("requestUserInput"):
                native_id = json.dumps(message["id"])
                key = self.supervisor.run_id + ":" + native_id
                self.database.execute(
                    "INSERT OR IGNORE INTO requests(id,session_id,generation,native_id,method,params) VALUES(?,?,?,?,?,?)",
                    (key, session_id, self.supervisor.run_id, native_id, method, json.dumps(params, ensure_ascii=False)))
                agent["status"] = "waiting_user"
        self.database.execute(
            "INSERT INTO agents(thread_id,session_id,parent_id,data) VALUES(?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET data=excluded.data",
            (thread_id, session_id, agent.get("parentThreadId"), json.dumps(agent, ensure_ascii=False)))
        self.touch(session_id, message_id, sidebar=new_reply or previous_status != agent.get("status") or
                   method in {"thread/started", "turn/started", "turn/completed", "serverRequest/resolved"})

    def model_preference_options(self, *, include_native=True):
        registry = self.supervisor.custom_models
        options = {
            item["id"]: {"id": item["id"], "name": item["name"], "model": item["model"],
                         "source": "api", "efforts": item.get("efforts", [])}
            for item in (registry.list() if registry else [])
        }
        if include_native:
            with self.supervisor.lock:
                for item in self.supervisor.models:
                    identifier = item.get("id")
                    if (identifier and not item.get("hidden") and identifier != "codey-unconfigured"
                            and not identifier.startswith("codey-custom-")):
                        options[identifier] = {"id": identifier, "name": item.get("displayName") or identifier,
                                               "model": identifier, "source": "openai", "efforts": [
                                                   preset.get("reasoningEffort") or preset["effort"] for preset in
                                                   (item.get("supportedReasoningEfforts") or [])]}
        return options

    def model_preferences(self):
        preferences = [None] * 5
        with self.lock:
            for rank, identifier in self.database.execute("SELECT rank, model_id FROM model_preferences"):
                preferences[rank - 1] = identifier
        return preferences

    def save_model_preferences(self, preferences):
        if not isinstance(preferences, list) or len(preferences) != 5:
            raise ValueError("偏好设置需要 5 个优先位，未使用的位置可留空。")
        identifiers = [identifier for identifier in preferences if identifier is not None]
        if any(not isinstance(identifier, str) or not identifier for identifier in identifiers):
            raise ValueError("请选择有效的模型或留空。")
        if len(identifiers) != len(set(identifiers)):
            raise ValueError("每个模型只能占用一个优先位。")
        options = self.model_preference_options()
        with self.lock, self.database:
            existing = set(self.model_preferences())
            if any(identifier not in options and identifier not in existing for identifier in identifiers):
                raise ValueError("部分模型已不可用，请刷新后重新选择。")
            self.database.execute("DELETE FROM model_preferences")
            self.database.executemany("INSERT INTO model_preferences(rank, model_id) VALUES(?, ?)",
                                      [(rank, identifier) for rank, identifier in enumerate(preferences, 1)
                                       if identifier is not None])
        return {"modelPreferences": preferences}

    def model_preferences_context(self, options):
        ranked = [{"rank": rank, "model_id": identifier, "provider_model_id": options[identifier]["model"]}
                  for rank, identifier in enumerate(self.model_preferences(), 1) if identifier in options]
        return (
            "Current CodeY user model preferences, as ranked model IDs (1 is highest): "
            + json.dumps(ranked, ensure_ascii=False)
            + ". Use the highest ranked available preferred model when several models are comparably suited "
              "to the specific assignment, including when delegating work or coordination. "
              "Choose the more capable or better suited model when capability or fit differs materially. "
              "An empty list means no preference. Use the current list in place of earlier ranks. "
              "A preference does not override an explicit user model choice or determine reasoning effort."
        )

    def ensure_thread(self, session):
        with self.session_lock(session["id"]):
            with self.lock:
                session = self.session(session["id"])
            return self.load_thread(session)

    @staticmethod
    def reference_tool():
        return {
            "type": "function",
            "name": "read_codey_reference",
            "description": "Read a bundled CodeY guide. For models (effort) or capabilities (1–10 scores), supply connected upstream model IDs to get only those rows.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "guide": {"type": "string", "enum": ["coordinator", "global", "models", "capabilities"]},
                    "model_ids": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["guide"],
                "additionalProperties": False,
            },
        }

    @staticmethod
    def read_reference(arguments):
        files = {"coordinator": "coordinator-guide.md", "global": "global-coordinator-guide.md",
                 "models": "model-and-reasoning.md", "capabilities": WORKBOOK_NAME}
        guide = arguments.get("guide") if isinstance(arguments, dict) else None
        if not isinstance(guide, str) or guide not in files:
            return False, "Select the coordinator, global, models, or capabilities guide."
        model_ids = arguments.get("model_ids")
        if guide in ("models", "capabilities") and (not isinstance(model_ids, list) or not model_ids
                                                   or any(not isinstance(model, str) for model in model_ids)):
            return False, "Provide the upstream model IDs to look up."
        path = Path(__file__).resolve().parent / "references" / files[guide]
        if guide == "capabilities":
            return read_capabilities(path, model_ids)
        try:
            text = path.read_text(encoding="utf8")
        except (OSError, UnicodeError):
            return False, "The installed CodeY reference could not be read."
        if guide == "models":
            prefixes = tuple("| `" + model + "`" for model in model_ids)
            text = "\n".join(line for line in text.splitlines()
                             if not line.startswith("| `") or line.startswith(prefixes))
        return True, text

    def load_thread(self, session):
        identifier = session["id"]
        generation = self.supervisor.generation
        if self.loaded.get(identifier) == generation:
            return session
        desktop = Path(__file__).resolve().parent
        reference_dir = (desktop / "references").as_posix()
        prompt = (desktop / "coordinator_prompt.md").read_text(encoding="utf8")
        if session["scope"] == "global":
            prompt += "\n" + (desktop / "global_coordinator_prompt.md").read_text(encoding="utf8")
        prompt = prompt.replace("{reference_dir}", reference_dir)
        if session["thread_id"]:
            with self.supervisor.lock:
                owned = copy.deepcopy(self.supervisor.threads.get(session["thread_id"]))
            result = {"thread": owned} if owned else self.supervisor.rpc("thread/resume", {
                "threadId": session["thread_id"], "developerInstructions": prompt})
        else:
            params = {"cwd": session["cwd"], "developerInstructions": prompt, "dynamicTools": [self.reference_tool()]}
            if session["model"]:
                params["model"] = session["model"]
            result = self.supervisor.rpc("thread/start", params)
        thread = result["thread"]
        self.supervisor.rpc("thread/name/set", {"threadId": thread["id"], "name": "CodeY · " + session["title"]})
        options = json.loads(session.get("options") or "{}")
        if options:
            self.supervisor.rpc("thread/settings/update", {"threadId": thread["id"], **options})
        with self.changed, self.database:
            self.database.execute("UPDATE sessions SET thread_id=?,model=COALESCE(model,?),error=NULL WHERE id=?", (thread["id"], thread.get("model"), identifier))
            self.database.execute(
                "INSERT OR REPLACE INTO agents(thread_id,session_id,data) VALUES(?,?,?)",
                (thread["id"], identifier, json.dumps({"thread_id": thread["id"], "name": "CodeY", "cwd": session["cwd"], "model": thread.get("model"), "status": "idle"})))
            self.event(identifier, "connected")
            self.loaded[identifier] = generation
            return self.session(identifier)

    def dispatch(self):
        if not self.supervisor.ready or self.supervisor.status != "running" or self.stop.is_set():
            return
        with self.lock:
            sessions = self.database.execute("""SELECT sessions.id,
                EXISTS(SELECT 1 FROM inbox WHERE session_id=sessions.id AND status IN ('queued','uncertain')) AS pending
                FROM sessions WHERE paused=0""").fetchall()
            for session in sessions:
                identifier = session["id"]
                if identifier in self.dispatching or (not session["pending"] and self.loaded.get(identifier) == self.supervisor.generation):
                    continue
                if time.monotonic() < self.retry_at.get(identifier, 0):
                    continue
                self.dispatching.add(identifier)
                self.dispatchers.submit(self.deliver_session, identifier)

    def deliver_session(self, session_id):
        try:
            with self.session_lock(session_id):
                self.dispatch_session(session_id)
        except Exception as error:
            with self.changed, self.database:
                self.event(session_id, "error", str(error))
                self.retry_at[session_id] = time.monotonic() + 1
        finally:
            with self.lock:
                self.dispatching.discard(session_id)

    def dispatch_session(self, session_id):
        if not self.supervisor.ready or self.supervisor.status != "running":
            return
        with self.lock:
            sessions = [dict(row) for row in self.database.execute("SELECT * FROM sessions WHERE id=? AND thread_id IS NOT NULL AND paused=0", (session_id,))]
        for session in sessions:
            if self.loaded.get(session["id"]) == self.supervisor.generation or time.monotonic() < self.retry_at.get(session["id"], 0):
                continue
            with self.lock:
                active = any(json.loads(row[0]).get("status") in ACTIVE for row in self.database.execute("SELECT data FROM agents WHERE session_id=?", (session["id"],)))
            if session["status"] not in ACTIVE and not active:
                continue
            try:
                session = self.ensure_thread(session)
                with self.supervisor.lock:
                    running = self.supervisor.threads.get(session["thread_id"], {}).get("status") in ACTIVE
                if not running:
                    with self.changed, self.database:
                        self.database.execute("INSERT OR IGNORE INTO inbox(id,session_id,kind,text,created) VALUES(?,?,'worker',?,?)",
                            ("recovery:" + self.supervisor.run_id + ":" + session["id"], session["id"],
                             "The coordinator service resumed. Inspect persisted goals, task leases, agent states and receipts. Continue outstanding work and reconcile interrupted operations.", time.time()))
                        self.event(session["id"], "recovery_queued", "正在核对中断前的工作")
            except (OSError, RuntimeError, TimeoutError) as error:
                self.retry_at[session["id"]] = time.monotonic() + 5
                with self.changed, self.database:
                    self.database.execute("UPDATE sessions SET error=? WHERE id=?", (str(error), session["id"]))
                    self.event(session["id"], "error", str(error))
        with self.lock:
            jobs = [dict(row) for row in self.database.execute(
                "SELECT inbox.* FROM inbox JOIN sessions ON sessions.id=inbox.session_id WHERE sessions.id=? AND sessions.paused=0 AND inbox.status IN ('queued','uncertain') ORDER BY inbox.created", (session_id,))]
        for job in jobs:
            if self.stop.is_set():
                return
            if time.monotonic() < self.retry_at.get(job["id"], 0):
                continue
            with self.lock:
                session = self.session(job["session_id"])
            if session["paused"]:
                return
            method = None
            try:
                session = self.ensure_thread(session)
                if job["status"] == "uncertain":
                    self.retry_at[job["id"]] = time.monotonic() + 2
                    history = self.supervisor.rpc("thread/read", {"threadId": session["thread_id"], "includeTurns": True})
                    found = has_message_receipt(history, job["id"])
                    if found:
                        self.delivered(job)
                        continue
                    if job["generation"] == self.supervisor.run_id:
                        continue
                with self.supervisor.lock:
                    runtime = copy.deepcopy(self.supervisor.threads.get(session["thread_id"], {}))
                active = runtime.get("status") in ACTIVE and runtime.get("turn", {}).get("status") == "inProgress"
                text = "[CodeY message " + job["id"] + "]\n" + job["text"]
                if job["kind"] == "worker":
                    text = "[CodeY worker event " + job["id"] + "]\nExecution status data\n" + job["text"] + "\nReview the worker's results and acceptance checks, then update the user or request follow-up work."
                native = json.loads(job.get("context") or "{}")
                user_input = [{"type": "text", "text": text, "text_elements": []}]
                if native.get("input"):
                    user_input = [{"type": "text", "text": "[CodeY message " + job["id"] + "]", "text_elements": []}] + native["input"]
                params = {"threadId": session["thread_id"], "input": user_input, "clientUserMessageId": job["id"]}
                extra = composer_context(native)
                include_native = True
                if os.environ.get("CODEY_COORDINATOR_CONNECTED_MODELS_ONLY"):
                    try:
                        account = self.supervisor.rpc("account/read", {"refreshToken": False}, timeout=2).get("account")
                        include_native = (account or {}).get("type") in ("chatgpt", "apiKey")
                    except (OSError, RuntimeError, TimeoutError):
                        include_native = False
                models = self.model_preference_options(include_native=include_native)
                catalog = [{"model_id": entry["id"], "provider_model_id": entry["model"],
                            "name": entry["name"], "reasoning_efforts": entry["efforts"]}
                           for entry in models.values()]
                extra["codey_available_models"] = {
                    "kind": "application",
                    "value": "Current connected CodeY model routes for delegation: "
                             + json.dumps(catalog, ensure_ascii=False)
                             + " Use the exact model_id for tool calls, including custom API routes. "
                               "Use this list in place of any earlier catalog or example model IDs. "
                               "Use codey.list_models (tools.codey__list_models in Code Mode) to refresh "
                               "the list during a turn. If a route lists no reasoning efforts, omit that argument.",
                }
                extra["codey_model_preferences"] = {"kind": "application", "value": self.model_preferences_context(models)}
                intensity = native.get("taskIntensity", session["task_intensity"])
                extra["codey_task_intensity"] = {
                    "kind": "application",
                    "value": "User-selected task intensity: " + TASK_INTENSITIES[intensity] + ". "
                             "Use it as the overall level of analysis, execution and verification. "
                             "When delegating, consult the CodeY model and reasoning reference at this level. "
                             "Choose models and supported reasoning efforts suitable for each assignment. "
                             "Honor this task intensity separately from the Coordinator's own model settings.",
                }
                params["additionalContext"] = extra
                for attachment in native.get("attachments") or []:
                    import hashlib
                    identity = hashlib.sha256(json.dumps(attachment, sort_keys=True).encode()).hexdigest()
                    self.supervisor.rpc("thread/attachment/add", {"threadId": session["thread_id"], "attachmentType": "codey-file",
                        "identityKey": identity, "payload": attachment})
                method = "turn/steer" if active else "turn/start"
                if active:
                    params["expectedTurnId"] = runtime["turn"]["id"]
                else:
                    params.update(json.loads(session.get("options") or "{}"))
                    if "disabledPluginIds" in native:
                        params["disabledPluginIds"] = native["disabledPluginIds"]
                    if session["model"]:
                        params["model"] = session["model"]
                    if session["effort"]:
                        params["effort"] = session["effort"]
                with self.changed, self.database:
                    self.database.execute("UPDATE inbox SET status='dispatching',generation=? WHERE id=?", (self.supervisor.run_id, job["id"]))
                self.supervisor.rpc(method, params)
                self.delivered(job)
            except (OSError, RuntimeError, TimeoutError) as error:
                with self.changed, self.database:
                    if method == "turn/steer" and ("no active turn to steer" in str(error) or "expected active turn id" in str(error)):
                        self.database.execute("UPDATE inbox SET status='queued',error=NULL WHERE id=?", (job["id"],))
                        self.retry_at[job["id"]] = time.monotonic() + 0.25
                        self.event(session["id"], "message_requeued")
                        continue
                    uncertain = not isinstance(error, RpcError) and (method is not None or isinstance(error, TimeoutError))
                    self.database.execute("UPDATE inbox SET status=?,error=? WHERE id=?", ("uncertain" if uncertain else "error", str(error), job["id"]))
                    self.database.execute("UPDATE messages SET status=? WHERE id=?", ("uncertain" if uncertain else "failed", job["id"]))
                    self.touch(session["id"], job["id"])
                    self.database.execute("UPDATE sessions SET error=? WHERE id=?", (str(error), session["id"]))
                    self.event(session["id"], "error", str(error))

    def delivered(self, job):
        with self.changed, self.database:
            self.database.execute("UPDATE inbox SET status='delivered',error=NULL WHERE id=?", (job["id"],))
            self.database.execute("UPDATE messages SET status='delivered' WHERE id=?", (job["id"],))
            self.event(job["session_id"], "message_delivered")
            self.touch(job["session_id"], job["id"])

    def report_worker_progress(self, now):
        with self.changed, self.database:
            with self.supervisor.lock:
                if not self.supervisor.ready or self.supervisor.status != "running":
                    return
                active_workers = {
                    thread_id: (thread["started_at"] / 1000, thread.get("status"))
                    for thread_id, thread in self.supervisor.threads.items()
                    if (thread.get("turn") or {}).get("status") == "inProgress" and thread.get("started_at")
                }
            if not active_workers:
                return
            by_session = {}
            for row in self.database.execute("""
                SELECT agents.thread_id, agents.session_id FROM agents JOIN sessions ON sessions.id=agents.session_id
                WHERE agents.thread_id<>sessions.thread_id AND sessions.paused=0
            """):
                worker = active_workers.get(row["thread_id"])
                if worker is not None:
                    by_session.setdefault(row["session_id"], []).append(worker)
            for session_id, workers in by_session.items():
                started = min(started for started, _ in workers)
                if now - started < WORKER_PROGRESS_INTERVAL:
                    continue
                previous = self.database.execute("""
                    SELECT max(created) FROM messages WHERE session_id=? AND role='progress'
                """, (session_id,)).fetchone()[0]
                if previous is not None and now - previous < WORKER_PROGRESS_INTERVAL:
                    continue
                minutes = int((now - started) // 60)
                finished = self.database.execute("""
                    SELECT count(DISTINCT json_extract(text,'$.agent')) FROM inbox
                    WHERE session_id=? AND kind='worker' AND created>?
                        AND json_extract(text,'$.status')='completed'
                """, (session_id, max(started, previous or started))).fetchone()[0]
                waiting = sum(status == "waiting_user" for _, status in workers)
                running = len(workers) - waiting
                stages = []
                if finished:
                    stages.append(f"{finished} 个子代理已完成一轮")
                if running:
                    stages.append(f"{running} 个子代理仍在处理")
                if waiting:
                    stages.append(f"{waiting} 个子代理等待你确认或回复")
                text = f"子代理任务已持续 {minutes} 分钟，" + "，".join(stages) + "。"
                identifier = str(uuid.uuid4())
                self.database.execute("""
                    INSERT INTO messages(id,session_id,role,text,status,created)
                    VALUES(?,?,'progress',?,'completed',?)
                """, (identifier, session_id, text, now))
                self.touch(session_id, identifier, sidebar=self.register_reply(session_id, identifier))

    def run(self):
        next_progress_check = 0
        while not self.stop.is_set():
            try:
                received = self.incoming.get(timeout=0.25)
                batch = [received]
                deadline = time.monotonic() + 0.05
                while len(batch) < 1000 and time.monotonic() < deadline and not self.stop.is_set():
                    try:
                        batch.append(self.incoming.get(timeout=max(0, deadline - time.monotonic())))
                    except queue.Empty:
                        break
                with self.changed, self.database:
                    for received in batch:
                        if isinstance(received, tuple):
                            self.observe(*received)
            except queue.Empty:
                pass
            except Exception as error:
                with self.changed, self.database:
                    self.event("", "error", str(error))
            try:
                self.dispatch()
                if not self.stop.is_set() and time.monotonic() >= next_progress_check:
                    next_progress_check = time.monotonic() + 1
                    self.report_worker_progress(time.time())
            except Exception as error:
                with self.changed, self.database:
                    self.event("", "error", str(error))
                self.stop.wait(1)
