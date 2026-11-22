"""Native Windows entry and workspace for a local CodeY account."""

from contextlib import closing
import hashlib
import hmac
import json
import os
from pathlib import Path
import queue
import re
import secrets
import sqlite3
import subprocess
import sys
import threading
import time
import tkinter as tk
from tkinter import filedialog, messagebox, simpledialog, ttk
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4

from custom_models import NoRedirect


DESKTOP = Path(__file__).resolve().parent
ROOT = DESKTOP.parent
PASSWORD_ROUNDS = 600_000
STATUS = {
    "queued": "已排队", "uncertain": "正在确认送达", "failed": "失败",
    "completed": "完成", "running": "运行中", "in_progress": "处理中",
    "working": "执行中", "idle": "空闲", "stopped": "已停止",
}


def open_account(directory, email, password, *, create=False):
    email = email.strip().casefold()
    if len(email) > 254 or not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise ValueError("请输入完整的邮箱地址。")
    if not password or len(password) > 256 or (create and len(password) < 8):
        raise ValueError("请输入 CodeY 密码。新建账号至少需要 8 个字符。")

    directory.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(directory / "accounts.sqlite3")) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS accounts (
            email TEXT PRIMARY KEY, salt BLOB NOT NULL, digest BLOB NOT NULL
        )""")
        if create:
            salt = secrets.token_bytes(16)
            digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PASSWORD_ROUNDS)
            try:
                db.execute("INSERT INTO accounts VALUES (?, ?, ?)", (email, salt, digest))
            except sqlite3.IntegrityError:
                raise ValueError("该邮箱已有本机账号，请选择登录。") from None
        else:
            row = db.execute("SELECT salt, digest FROM accounts WHERE email = ?", (email,)).fetchone()
            salt = row[0] if row else bytes(16)
            digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PASSWORD_ROUNDS)
            if not hmac.compare_digest(digest, row[1] if row else bytes(32)) or row is None:
                raise ValueError("邮箱或 CodeY 密码不正确。")
    return email, directory / hashlib.sha256(email.encode()).hexdigest()


class CoordinatorClient:
    def __init__(self, connection):
        url = urlsplit(connection)
        if (url.scheme != "http" or url.netloc != f"127.0.0.1:{url.port}"
                or url.path not in ("", "/") or url.query or not url.fragment):
            raise ValueError("本机协调服务地址无效。")
        self.origin = f"http://{url.netloc}"
        self.token = url.fragment
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def request(self, path, body=None, *, timeout=30):
        headers = {"Authorization": f"Bearer {self.token}"}
        data = None
        if body is not None:
            headers.update(Origin=self.origin, **{"Content-Type": "application/json"})
            data = json.dumps(body, ensure_ascii=False).encode()
        req = Request(self.origin + path, data=data, headers=headers)
        try:
            with self.opener.open(req, timeout=timeout) as response:
                return json.load(response)
        except HTTPError as error:
            with error:
                try:
                    detail = json.load(error).get("error")
                except (ValueError, AttributeError):
                    detail = None
            raise RuntimeError(detail or f"协调服务返回 HTTP {error.code}。") from None


def start_coordinator(profile, root=ROOT):
    runtime = profile / "runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    home = profile / "codex-home"
    home.mkdir(exist_ok=True)
    workspace = profile / "workspace"
    workspace.mkdir(exist_ok=True)

    def connected():
        try:
            config = json.loads((runtime / "connection.json").read_text(encoding="utf8"))
            client = CoordinatorClient(config["url"])
            if client.request("/api/health", timeout=1).get("runtime") == "running":
                return client
        except (OSError, ValueError, RuntimeError, KeyError):
            pass
        return None

    client = connected()
    if client is not None:
        return client, workspace
    native = root / "codex-rs" / "target" / "debug" / "codex.exe"
    if not native.is_file():
        raise FileNotFoundError(f"找不到 CodeY 后端：{native}")
    env = dict(os.environ, CODEX_HOME=str(home), CODEY_RUNTIME_DIR=str(runtime),
               CODEY_AGENT_DIR=str(root / "desktop" / "agents"),
               PATH=str(native.parent) + os.pathsep + os.environ.get("PATH", ""))
    command = [sys.executable, str(root / "desktop" / "runtime_supervisor.py"), "--standalone",
               "--native", str(native), "--runtime", str(runtime), "--", "app-server",
               "-c", "features.multi_agent_v2={enabled=true,non_code_mode_only=false}",
               "-c", "features.code_mode=true", "-c", "features.step_model_switching=true"]
    server = subprocess.Popen(command, cwd=root, env=env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    deadline = time.monotonic() + 55
    while time.monotonic() < deadline:
        client = connected()
        if client is not None:
            return client, workspace
        if server.poll() not in (None, 0):
            break
        time.sleep(0.25)
    raise RuntimeError(f"本机协调服务启动失败。日志位于 {runtime / 'service.log'}")


class CodeYWindow:
    def __init__(self, root):
        self.root = root
        self.results = queue.SimpleQueue()
        self.client = None
        self.generation = 0
        self.root.after(80, self.receive)
        self.root.title("CodeY | 登录")
        self.root.option_add("*Font", ("Microsoft YaHei UI", 10))
        self.show_login()

    def background(self, work, success, failure=None):
        generation = self.generation

        def run():
            try:
                self.results.put((generation, success, work()))
            except Exception as error:
                self.results.put((generation, failure or self.show_error, str(error)))

        threading.Thread(target=run, daemon=True).start()

    def receive(self):
        while not self.results.empty():
            generation, callback, result = self.results.get_nowait()
            if generation == self.generation:
                callback(result)
        self.root.after(80, self.receive)

    def show_error(self, text):
        messagebox.showerror("CodeY", text, parent=self.root)

    def reset(self):
        self.generation += 1
        for widget in self.root.winfo_children():
            widget.destroy()

    def show_login(self):
        self.reset()
        self.client = None
        self.root.title("CodeY | 登录")
        self.root.geometry("540x450")
        self.root.minsize(500, 415)
        frame = ttk.Frame(self.root, padding=32)
        frame.pack(expand=True, fill="both")
        ttk.Label(frame, text="CodeY", font=("Segoe UI", 28, "bold")).pack(anchor="w")
        ttk.Label(frame, text="本机邮箱账号", font=("Microsoft YaHei UI", 13, "bold")).pack(anchor="w", pady=(12, 2))
        ttk.Label(frame, text="创建后可配置自己的模型 API。邮箱仅在本机使用，不发送验证码。",
                  wraplength=440).pack(anchor="w", pady=(0, 14))
        self.email = tk.StringVar()
        self.password = tk.StringVar()
        self.field(frame, "邮箱", self.email).focus_set()
        self.field(frame, "CodeY 密码", self.password, show="*").bind(
            "<Return>", lambda event: self.login(False))
        actions = ttk.Frame(frame)
        actions.pack(fill="x", pady=10)
        self.sign_in = ttk.Button(actions, text="登录", command=lambda: self.login(False))
        self.sign_in.pack(side="left")
        self.sign_up = ttk.Button(actions, text="创建本机账号", command=lambda: self.login(True))
        self.sign_up.pack(side="left", padx=8)
        ttk.Separator(frame).pack(fill="x", pady=11)
        self.gpt = ttk.Button(frame, text="用 GPT 登录", command=self.launch_gpt)
        self.gpt.pack(anchor="w")
        self.login_status = ttk.Label(frame, text="", wraplength=440)
        self.login_status.pack(anchor="w", pady=(8, 0))

    @staticmethod
    def field(parent, label, variable, **options):
        ttk.Label(parent, text=label).pack(anchor="w")
        entry = ttk.Entry(parent, textvariable=variable, **options)
        entry.pack(fill="x", pady=(2, 9))
        return entry

    def launch_gpt(self):
        try:
            subprocess.Popen([str(ROOT / "CodeY.exe"), "--gpt"], cwd=ROOT)
        except OSError as error:
            self.show_error(str(error))
        else:
            self.root.destroy()

    def login(self, create):
        if str(self.sign_in["state"]) == "disabled":
            return
        email, password = self.email.get(), self.password.get()
        directory = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "CodeY" / "accounts"
        for button in (self.sign_in, self.sign_up, self.gpt):
            button.configure(state="disabled")
        self.login_status.configure(text="正在打开本机工作区…")

        def work():
            name, profile = open_account(directory, email, password, create=create)
            client, workspace = start_coordinator(profile)
            models = client.request("/api/custom-models")["models"]
            return name, client, workspace, models

        def failure(error):
            self.password.set("")
            self.login_status.configure(text=error)
            for button in (self.sign_in, self.sign_up, self.gpt):
                button.configure(state="normal")

        self.background(work, self.show_workspace, failure)

    def show_workspace(self, state):
        self.reset()
        email, self.client, self.default_workspace, self.models = state
        self.session = None
        self.new_chat = False
        self.sessions = []
        self.requests = []
        self.busy = False
        self.polling = False
        self.pending_message = None
        self.root.title("CodeY | 本机工作区")
        self.root.geometry("1120x720")
        self.root.minsize(850, 540)
        header = ttk.Frame(self.root, padding=(14, 9))
        header.pack(fill="x")
        ttk.Label(header, text="CodeY", font=("Segoe UI", 17, "bold")).pack(side="left")
        ttk.Label(header, text=email).pack(side="left", padx=12)
        ttk.Button(header, text="退出本机账户", command=self.show_login).pack(side="right")
        ttk.Button(header, text="API 模型", command=self.model_settings).pack(side="right", padx=6)

        panels = ttk.Panedwindow(self.root, orient="horizontal")
        panels.pack(expand=True, fill="both", padx=12, pady=(0, 10))
        sidebar = ttk.Frame(panels, width=190, padding=(0, 0, 6, 0))
        center = ttk.Frame(panels, width=560, padding=(8, 0))
        detail = ttk.Frame(panels, width=275, padding=(6, 0, 0, 0))
        for pane, weight in ((sidebar, 1), (center, 4), (detail, 2)):
            panels.add(pane, weight=weight)
        ttk.Button(sidebar, text="新建会话", command=self.begin_chat).pack(fill="x", pady=(0, 7))
        self.session_list = tk.Listbox(sidebar, width=21, borderwidth=0, exportselection=False)
        self.session_list.pack(expand=True, fill="both")
        self.session_list.bind("<<ListboxSelect>>", self.select_session)

        options = ttk.Frame(center)
        options.pack(fill="x", pady=(0, 6))
        self.model = ttk.Combobox(options, state="readonly", width=27)
        self.model.pack(side="left", fill="x", expand=True)
        ttk.Button(options, text="工作目录…", command=self.choose_directory).pack(side="right")
        self.cwd = tk.StringVar(value=str(self.default_workspace))
        ttk.Label(center, textvariable=self.cwd, wraplength=520).pack(anchor="w", pady=(0, 4))
        self.transcript = self.text_panel(center, 46)
        self.input = tk.Text(center, height=4, wrap="word", padx=9, pady=6)
        self.input.pack(fill="x", pady=(9, 4))
        self.input.bind("<Control-Return>", self.send)
        controls = ttk.Frame(center)
        controls.pack(fill="x")
        self.status = ttk.Label(controls, text="就绪", wraplength=360)
        self.status.pack(side="left", fill="x", expand=True)
        self.send_button = ttk.Button(controls, text="发送", command=self.send)
        self.send_button.pack(side="right")

        ttk.Label(detail, text="子代理与任务", font=("Microsoft YaHei UI", 11, "bold")).pack(anchor="w", pady=(0, 9))
        self.details = self.text_panel(detail, 26)
        self.approval = ttk.Button(detail, text="处理待确认请求", command=self.respond_to_request, state="disabled")
        self.approval.pack(fill="x", pady=(9, 0))
        self.refresh_models()
        self.poll(self.generation)
        if not self.models:
            self.model_settings()

    @staticmethod
    def text_panel(parent, width):
        frame = ttk.Frame(parent)
        frame.pack(expand=True, fill="both")
        text = tk.Text(frame, width=width, wrap="word", padx=9, pady=6, state="disabled")
        scrollbar = ttk.Scrollbar(frame, command=text.yview)
        text.configure(yscrollcommand=scrollbar.set)
        text.pack(side="left", expand=True, fill="both")
        scrollbar.pack(side="right", fill="y")
        text.last_display = None
        return text

    @staticmethod
    def replace_text(widget, value):
        if value == widget.last_display:
            return
        was_at_bottom = widget.yview()[1] > 0.98
        view = widget.yview()[0]
        widget.configure(state="normal")
        widget.delete("1.0", "end")
        widget.insert("1.0", value)
        widget.configure(state="disabled")
        widget.yview_moveto(1 if was_at_bottom else view)
        widget.last_display = value

    def refresh_models(self, selected=None):
        previous = self.model.current()
        self.model.configure(values=[f"{item['name']} · {item['model']}" for item in self.models])
        if self.models:
            index = next((i for i, model in enumerate(self.models) if model["id"] == selected),
                         max(0, min(previous, len(self.models) - 1)))
            self.model.current(index)

    def model_settings(self):
        client = self.client
        dialog = tk.Toplevel(self.root)
        dialog.title("添加 API 模型")
        dialog.transient(self.root)
        dialog.resizable(False, False)
        panel = ttk.Frame(dialog, padding=20)
        panel.pack(fill="both")
        variables = {key: tk.StringVar() for key in ("name", "model", "url", "api_key", "effort")}
        self.field(panel, "显示名称（选填）", variables["name"])
        self.field(panel, "模型 ID", variables["model"]).focus_set()
        self.field(panel, "API Base URL", variables["url"], width=54)
        self.field(panel, "API Key（无需鉴权的服务可留空）", variables["api_key"], show="*")
        ttk.Label(panel, text="协议").pack(anchor="w")
        protocol = ttk.Combobox(panel, values=("Responses", "Chat Completions"), state="readonly")
        protocol.current(0)
        protocol.pack(fill="x", pady=(2, 10))
        ttk.Label(panel, text="思考等级（模型支持时选填）").pack(anchor="w")
        ttk.Combobox(panel, values=("", "low", "medium", "high", "xhigh"), state="readonly",
                     textvariable=variables["effort"]).pack(fill="x", pady=(2, 10))
        note = ttk.Label(panel, text="", wraplength=390)
        note.pack(fill="x")
        actions = ttk.Frame(panel)
        actions.pack(fill="x", pady=(8, 0))

        def save():
            body = {key: value.get() for key, value in variables.items() if key != "effort"}
            body["protocol"] = ("responses", "chat_completions")[protocol.current()]
            effort = variables["effort"].get()
            body["efforts"] = [effort] if effort else []
            save_button.configure(state="disabled")

            def saved(item):
                self.models.append(item)
                self.refresh_models(item["id"])
                if dialog.winfo_exists():
                    variables["api_key"].set("")
                    dialog.destroy()

            def failure(error):
                if dialog.winfo_exists():
                    note.configure(text=error)
                    save_button.configure(state="normal")
                else:
                    self.show_error(error)

            self.background(lambda: client.request("/api/custom-models/add", body, timeout=55), saved, failure)

        ttk.Button(actions, text="关闭", command=dialog.destroy).pack(side="right")
        save_button = ttk.Button(actions, text="保存模型", command=save)
        save_button.pack(side="right", padx=7)
        dialog.grab_set()

    def choose_directory(self):
        choice = filedialog.askdirectory(initialdir=self.cwd.get(), parent=self.root)
        if choice:
            self.cwd.set(choice)

    def begin_chat(self):
        if self.busy:
            return
        self.session = None
        self.new_chat = True
        self.pending_message = None
        self.cwd.set(str(self.default_workspace))
        self.session_list.selection_clear(0, "end")
        self.replace_text(self.transcript, "")
        self.replace_text(self.details, "")
        self.requests = []
        self.approval.configure(state="disabled")
        self.input.focus_set()

    def select_session(self, _event):
        selected = self.session_list.curselection()
        if self.busy or not selected:
            return
        session = self.sessions[selected[0]]
        self.new_chat = False
        self.session = session["id"]
        self.pending_message = None
        self.cwd.set(session["cwd"])
        self.refresh_models(session.get("model"))
        self.replace_text(self.transcript, "")
        self.replace_text(self.details, "")
        self.requests = []
        self.approval.configure(state="disabled")

    def send(self, _event=None):
        text = self.input.get("1.0", "end-1c").strip()
        if self.busy or not text:
            return "break"
        index = self.model.current()
        if index < 0:
            self.model_settings()
            return "break"
        client, folder, model = self.client, self.cwd.get(), self.models[index]["id"]
        old = self.pending_message
        if old is None or old["text"] != text or old["model"] != model or old["cwd"] != folder:
            old = {"text": text, "id": str(uuid4()), "session": self.session, "model": model, "cwd": folder}
            self.pending_message = old
        self.busy = True
        self.send_button.configure(state="disabled")
        self.status.configure(text="正在发送…")

        def work():
            if old["session"] is None:
                old["session"] = client.request("/api/coordinator/session", {"cwd": folder, "model": model})["id"]
            session = old["session"]
            client.request("/api/coordinator/settings", {"session_id": session, "model": model, "cwd": folder})
            client.request("/api/coordinator/message", {"session_id": session, "text": text, "id": old["id"]})
            return session

        def done(session):
            self.session, self.new_chat = session, False
            if self.input.get("1.0", "end-1c").strip() == text:
                self.input.delete("1.0", "end")
            self.pending_message = None
            self.busy = False
            self.send_button.configure(state="normal")
            self.status.configure(text="已发送")

        def failure(error):
            self.busy = False
            self.send_button.configure(state="normal")
            self.status.configure(text=error)

        self.background(work, done, failure)
        return "break"

    def poll(self, generation):
        if generation != self.generation:
            return
        if not self.polling:
            self.polling = True
            client, session = self.client, self.session
            path = "/api/coordinator/state?" + urlencode({"session": session or "", "after": -1})

            def received(data):
                self.polling = False
                if self.session == session and not self.busy:
                    self.render(data)

            def failed(error):
                self.polling = False
                if not self.busy:
                    self.status.configure(text=error)

            self.background(lambda: client.request(path, timeout=8), received, failed)
        self.root.after(2300, lambda: self.poll(generation))

    def render(self, data):
        sessions = data.get("sessions", [])
        if sessions != self.sessions:
            self.sessions = sessions
            self.session_list.delete(0, "end")
            for item in sessions:
                self.session_list.insert("end", item["title"])
        if self.new_chat:
            return
        restoring = self.session is None
        if restoring:
            self.session = data.get("selected")
        current = next((item for item in sessions if item["id"] == self.session), None)
        if current is None:
            return
        if restoring:
            self.cwd.set(current["cwd"])
            self.refresh_models(current.get("model"))
        index = sessions.index(current)
        if tuple(self.session_list.curselection()) != (index,):
            self.session_list.selection_clear(0, "end")
            self.session_list.selection_set(index)
        self.replace_text(self.transcript, "\n\n".join(
            ("你" if item["role"] == "user" else "CodeY") + "\n" + item["text"]
            for item in data["messages"] if item["role"] in ("user", "assistant") and item["text"]
        ))
        agents = []
        for agent in data["agents"]:
            if agent["thread_id"] == current.get("thread_id"):
                continue
            summary = [agent.get("name") or agent.get("role") or "子代理",
                       STATUS.get(agent.get("status"), agent.get("status", ""))]
            for label, key in (("模型", "model"), ("任务", "task_summary"),
                               ("推理摘要", "reasoning_summary"), ("最近回复", "latest_reply")):
                if agent.get(key):
                    summary.append(f"{label}  {agent[key]}")
            agents.append("\n".join(summary))
        self.replace_text(self.details, "\n\n".join(agents))
        self.requests = data.get("requests", [])
        self.approval.configure(state="normal" if self.requests else "disabled")
        failures = [item.get("error") for item in data.get("inbox", []) if item.get("error")]
        status = current.get("error") or (failures[-1] if failures else None)
        self.status.configure(text=status or ("CodeY 正在处理…" if data.get("awaitingReplySince") else "就绪"))

    def respond_to_request(self):
        if not self.requests:
            return
        request = self.requests[0]
        params = request["params"]
        body = {"request_id": request["id"]}
        if request["method"].endswith("requestUserInput"):
            answers = {}
            for question in params.get("questions", []):
                options = "\n".join(option["label"] for option in question.get("options") or [])
                answer = simpledialog.askstring(question.get("header", "CodeY 提问"),
                                                 question["question"] + ("\n" + options if options else ""),
                                                 parent=self.root)
                if answer is None:
                    return
                answers[question["id"]] = answer
            body["answers"] = answers
        else:
            detail = params.get("command") or params.get("reason") or request["method"]
            decision = messagebox.askyesnocancel("CodeY 操作确认", str(detail), parent=self.root)
            if decision is None:
                return
            body["decision"] = "accept" if decision else "decline"
        client = self.client
        self.background(lambda: client.request("/api/coordinator/reply", body), lambda _: None)


if __name__ == "__main__":
    root = tk.Tk()
    window = CodeYWindow(root)
    root.mainloop()
