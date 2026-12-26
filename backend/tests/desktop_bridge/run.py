"""Offline protocol integration checks for native and MCP desktop sessions (Python 3.11+).

    python -B backend/tests/desktop_bridge/run.py
    python -B backend/tests/desktop_bridge/run.py --backend path/to/subwake-backend.exe

Only the selected backend binary is launched. The standard library test acts as
the MCP host, app card and assistant. No vendor application or model is required.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager, suppress
import json
import os
from pathlib import Path
from queue import Empty, Queue
import subprocess
import tempfile
from threading import Thread
import time
import tomllib
import urllib.error
import urllib.request
import uuid


BACKEND = Path(__file__).resolve().parents[2]
KINDS = ("chatgpt-desktop", "claude-desktop", "antigravity-desktop")
WORKERS = "/acp-workers"
CARD = "ui://subwake/desktop.html"


def check(ok, message):
    if not ok:
        raise AssertionError(message)


def wait_for(fn, label, timeout=12):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if result := fn():
            return result
        time.sleep(0.06)
    raise TimeoutError(label)


@contextmanager
def process(exe, root, kind=None):
    # Scope the connection registry, project, state and all client homes to this run.
    env = {key: os.environ[key] for key in ("SystemRoot", "WINDIR", "COMPUTERNAME", "SystemDrive")
           if key in os.environ}
    for key in ("TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CODEX_HOME", "SUBWAKE_HOME"):
        env[key] = str(root)
    mode = ["--desktop-mcp", kind] if kind else ["--bind", "127.0.0.1:0"]
    stream = subprocess.PIPE if kind else subprocess.DEVNULL
    proc = subprocess.Popen([exe, "--data-dir", root / "data", *mode],
                            stdin=stream, stdout=stream, cwd=root, env=env,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    try:
        yield proc
    finally:
        if proc.stdin:
            with suppress(BrokenPipeError):
                proc.stdin.close()
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=4)
        if proc.stdout:
            proc.stdout.close()


@contextmanager
def backend(exe, root):
    with process(exe, root) as proc:
        path = root / "data/connection-v1.json"
        wait_for(lambda: path.exists() or proc.poll() is not None, "backend startup")
        check(proc.poll() is None, "isolated backend exited on startup")
        conn = json.loads(path.read_text(encoding="utf-8"))
        url = conn["base_url"]
        check(conn["pid"] == proc.pid and url.startswith("http://127.0.0.1:"), "wrong backend")

        def api(route, body=None, reject=()):
            headers = {"Authorization": "Bearer " + conn["token"], "Content-Type": "application/json"}
            data = None if body is None else json.dumps(body).encode()
            request = urllib.request.Request(url + route, data, headers)
            client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            try:
                with client.open(request, timeout=25) as response:
                    value = json.load(response)
            except urllib.error.HTTPError as error:
                info = json.load(error)["error"]
                if error.code not in reject:
                    raise AssertionError(f"{route} HTTP {error.code}: {info['message']}") from None
                return info
            check(not reject, route + " should have been rejected")
            return value

        check(api("/health")["status"] == "ready", "backend health")
        try:
            yield api
        finally:
            if proc.poll() is None:
                with suppress(OSError):
                    api("/admin/quit", {})


class Mcp:
    """One stdio host connection, multiplexing any number of independent cards."""

    def __init__(self, kind, proc):
        self.kind = kind
        self.proc = proc
        self.responses = Queue()
        self.sequence = 0
        Thread(target=self._read, daemon=True).start()
        result = self.request("initialize", {
            "protocolVersion": "2025-11-25",
            "capabilities": {"extensions": {"io.modelcontextprotocol/ui": {
                "mimeTypes": ["text/html;profile=mcp-app"]}}},
            "clientInfo": {"name": "subwake-offline-test", "version": "1.0"},
        })
        check("tools" in result["capabilities"], "tools capability missing")
        self.write({"method": "notifications/initialized", "params": {}})
        tools = {t["name"]: t["_meta"]["ui"] for t in self.request("tools/list", {})["tools"]}
        check({"subwake_connect", "subwake_poll", "subwake_ack", "subwake_reply", "subwake_pause"} <= tools.keys(),
              "incomplete desktop MCP tool list")
        check(tools["subwake_connect"]["resourceUri"] == CARD, "connect did not associate its UI resource")
        for tool in ("subwake_poll", "subwake_ack", "subwake_pause"):
            check(tools[tool]["visibility"] == ["app"], tool + " not scoped to the app")
        content = self.request("resources/read", {"uri": CARD})["contents"][0]
        check(content["uri"] == CARD and content["mimeType"] == "text/html;profile=mcp-app"
              and "subwake_poll" in content["text"], "missing app card resource")

    def _read(self):
        for line in self.proc.stdout:
            self.responses.put(line)
        self.responses.put(None)

    def write(self, payload):
        data = json.dumps({"jsonrpc": "2.0", **payload}, ensure_ascii=False).encode("utf-8")
        self.proc.stdin.write(data + b"\n")
        self.proc.stdin.flush()

    def request(self, method, params, reject=False):
        self.sequence += 1
        self.write({"id": self.sequence, "method": method, "params": params})
        name = self.kind + " " + params.get("name", method)
        while True:
            try:
                line = self.responses.get(timeout=8)
            except Empty:
                raise TimeoutError(name) from None
            check(line is not None, name + " exited before responding")
            response = json.loads(line)
            if "id" not in response and "method" in response:
                continue
            check(response.get("id") == self.sequence, name + " response ID mismatch")
            result = response.get("result") or {}
            check("error" not in response, name + " JSON-RPC failure")
            failed = result.get("isError") is True
            check(failed == reject, name + (" unexpectedly succeeded" if reject else " failed"))
            return result

    def tool(self, name, args, reject=False, session=None):
        params = {"name": name, "arguments": args}
        if session is not None:
            params["_meta"] = {"openai/session": session}
        return self.request("tools/call", params, reject)


class Card:
    def __init__(self, api, host, title):
        self.api = api
        self.host = host
        self.session = uuid.uuid4().hex if host.kind == "chatgpt-desktop" else None
        result = host.tool("subwake_connect", {"title": title}, session=self.session)
        meta = result["_meta"]["subwake"]
        self.auth = {key: meta[key] for key in ("channel", "capability")}
        check(all(self.auth.values()) and meta["title"] == title, "incomplete connection metadata")
        check(meta["capability"] not in json.dumps(result.get("content")), "card capability in model content")
        check(self.poll()["state"] == "unbound", "unexpected initial card state")
        status = api(WORKERS + "/desktop-status")
        check(meta["capability"] not in json.dumps(status), "card capability in desktop status")
        command = "peer:" + meta["channel"]
        matches = [(r["kind"], peer["title"]) for r in status["detected"]
                   for peer in r["desktop_channels"] if peer["command"] == command]
        check(matches == [(host.kind, title)], "connected channel missing or listed under wrong app")
        registration = {"name": title, "kind": host.kind, "command": command, "protocol": "desktop"}
        worker = api(WORKERS, registration)
        self.worker = worker["id"]
        self.route = WORKERS + "/" + self.worker
        check(self.probe(), "bound channel probe failed")
        check(self.poll()["state"] == "idle", "bound channel should be idle")
        api(WORKERS, {**registration, "name": "Duplicate " + title}, reject=(400, 409))
        self.history([])

    def probe(self):
        return self.api(self.route + "/probe", {})["probe"]["ok"]

    def poll(self):
        return self.host.tool("subwake_poll", self.auth, session=self.session)["structuredContent"]

    def pending(self, prompt, future=None):
        def receive():
            if future is not None and future.done():
                future.result()
                raise AssertionError("worker settled before the card received its request")
            packet = self.poll()
            check(packet["state"] in ("idle", "pending"), "channel became unavailable")
            return packet if packet["state"] == "pending" else None

        packet = wait_for(receive, "card delivery")
        check(packet["text"] == prompt and packet["request_id"], "wrong channel or altered prompt")
        self.no_replay()
        return packet["request_id"]

    def no_replay(self):
        packet = self.poll()
        check(packet["state"] != "pending" and not packet.get("text"), "duplicate delivery")

    def ack(self, request_id, accept=True):
        self.host.tool("subwake_ack", {**self.auth, "request_id": request_id, "accepted": accept},
                       session=self.session)

    def reply(self, request_id, text, reject=False):
        self.host.tool("subwake_reply", {"request_id": request_id, "text": text},
                       reject=reject, session=self.session)

    def history(self, turns):
        snapshot = self.api(self.route + "/desktop-messages")
        check(snapshot["online"] and not snapshot["busy"], "connected channel should be idle")
        actual = [(m["role"], m["text"]) for m in snapshot["messages"]]
        expected = [entry for q, a in turns for entry in (("user", q), ("assistant", a))]
        check(actual == expected, "desktop transcript mixed, lost or duplicated messages")


def exercise(api, project, host, other):
    a = Card(api, host, host.kind + " 甲")
    b = Card(api, host, host.kind + " 乙")
    check(a.worker != b.worker and a.auth["channel"] != b.auth["channel"], "channels merged")
    question_a = "甲通道\n保留这一行，🙂"
    question_b = "乙通道\n不同的问题"
    answer_a = "甲的回复\n第二行"
    answer_b = "乙的回复\n与甲隔离"
    run = a.route + "/run"
    # Test the direct desktop interface without creating a project/task for it.
    params = {"timeout_seconds": 15}
    api(run, {**params, "prompt": "must not send", "read_only": True}, reject=(400, 409))
    a.no_replay()

    # One direct worker request and one normal scheduled chat must both reach
    # their own cards before either reply is submitted. Complete in reverse order.
    chat = api("/chats", {"title": "Bridge test", "project_id": project,
                          "settings": {"acp_worker_id": b.worker}})
    path = "/chats/" + chat["id"]
    submission = {"request_id": uuid.uuid4().hex, "input": {"text": question_b, "files": []}}
    with ThreadPoolExecutor(max_workers=1) as pool:
        turn = pool.submit(api, run, {**params, "prompt": question_a})
        chat_run = api(path + "/runs", submission)
        check(api(path + "/runs", submission)["id"] == chat_run["id"], "chat input wasn't deduplicated")
        id_a = a.pending(question_a, turn)
        id_b = b.pending(question_b)
        check(id_a != id_b, "overlapping request IDs")
        for card in (a, b):
            snapshot = api(card.route + "/desktop-messages")
            check(snapshot["busy"] and not snapshot["messages"], "unaccepted request reached history")
        a.reply(id_a, "not yet acknowledged", reject=True)
        a.ack(id_a)
        b.ack(id_b)
        a.no_replay()
        b.no_replay()
        api(run, {**params, "prompt": "unexpected concurrent request"}, reject=(409,))
        other.tool("subwake_reply", {"request_id": id_a, "text": "wrong app"}, reject=True)
        if a.session:
            b.reply(id_a, "wrong host conversation", reject=True)
        b.reply(id_b, answer_b)

        def completed():
            state = api("/runs/" + chat_run["id"])["state"]
            check(state not in ("failed", "cancelled"), "direct chat failed")
            return state == "succeeded"

        wait_for(completed, "chat completion")
        check(not turn.done(), "B's reply incorrectly resolved A")
        a.reply(id_a, answer_a)
        a.reply(id_a, "duplicate response", reject=True)
        outcome = turn.result()["outcome"]
        check(outcome["protocol_used"] == "desktop" and outcome["output_text"] == answer_a,
              "incorrect direct worker reply")
        messages = api(path + "/messages")["messages"]
        replies = [m["item"]["text"] for m in messages if m["item"]["type"] == "assistant"]
        check(replies == [answer_b], "incorrect scheduled chat reply")
        a.history([(question_a, answer_a)])
        b.history([(question_b, answer_b)])
        b.no_replay()
        print(host.kind, "PASS MCP card, binding, concurrency, app isolation, deduplication, history", flush=True)

        follow_up = ("继续甲对话", "甲的第二轮回复")
        continued = pool.submit(api, run, {**params, "prompt": follow_up[0]})
        next_id = a.pending(follow_up[0], continued)
        check(next_id != id_a, "follow-up reused a completed request")
        a.ack(next_id)
        a.reply(next_id, follow_up[1])
        result = continued.result()["outcome"]
        check(result["resumed_existing_session"] and result["output_text"] == follow_up[1],
              "bound conversation did not resume")
        declined = "本次拒收，不应自动重发"
        rejected = pool.submit(api, run, {**params, "prompt": declined}, (409,))
        request = a.pending(declined, rejected)
        a.ack(request, False)
        rejected.result()
        a.no_replay()
        a.no_replay()
        a.history([(question_a, answer_a), follow_up])
        b.history([(question_b, answer_b)])
        # A definitive refusal must not poison future sends. A response can
        # still arrive after the host has unmounted an already acknowledged card.
        last = pool.submit(api, run, {**params, "prompt": "拒收后的新请求"})
        final_id = a.pending("拒收后的新请求", last)
        a.ack(final_id)
        host.tool("subwake_pause", a.auth, session=a.session)
        a.reply(final_id, "已回传")
        check(last.result()["outcome"]["output_text"] == "已回传", "late reply lost on teardown")
        check(not a.probe(), "card teardown did not stop new deliveries")
        paused = host.tool("subwake_pause", b.auth, session=b.session)
        check(paused["structuredContent"]["state"] == "offline", "pause was not acknowledged")
        check(not b.probe(), "paused card still appears online")
        check(not api(b.route + "/desktop-messages")["online"], "paused state not reported")
        print(host.kind, "PASS follow-up, explicit rejection, no replay and pause", flush=True)


def check_config(api, exe, root):
    rows = {r["kind"]: r for r in api(WORKERS + "/desktop-status")["detected"]}
    for kind in KINDS:
        raw = rows[kind]["desktop_config"]
        if kind == "chatgpt-desktop":
            servers = tomllib.loads(raw)["mcp_servers"]
        else:
            servers = json.loads(raw)["mcpServers"]
        spec = servers["subwake_desktop"]
        args = spec["args"]
        check(Path(spec["command"]).samefile(exe) and args[args.index("--desktop-mcp") + 1] == kind
              and Path(args[args.index("--data-dir") + 1]).samefile(root / "data"),
              "exported bridge configuration targets the wrong application or data directory")
        check(not rows[kind]["desktop_channels"], "isolated backend started with existing channels")


def check_harness_sessions(api, root):
    """Use a private on-disk fixture. There are no vendor accounts or executable engines here."""
    kind = "claude-desktop"
    app = root / "Claude-Data/claude_pzs8sxrjxfjjc"
    org = app / "claude-code-sessions/test-account/test-org"
    project = root / ".claude/projects/example"
    engine = app / "claude-code/2.1.1/0123456789ab"
    for folder in (org, project, engine):
        folder.mkdir(parents=True)
    # This file only represents an installed engine during discovery. No
    # inference or process launch is attempted in this offline fixture.
    (engine / "claude.exe").touch()
    ids = []
    for n in range(3):
        session, transcript = str(uuid.uuid4()), str(uuid.uuid4())
        listing = org / f"local_{session}.json"
        data = {"sessionId": listing.stem, "cliSessionId": transcript, "cwd": str(root),
                "title": "Sample", "lastActivityAt": 1000 - n, "isArchived": n == 2}
        listing.write_text(json.dumps(data), encoding="utf-8")
        ids.append((session, transcript, listing, data))
        if n == 1:
            continue
        with (project / f"{transcript}.jsonl").open("w", encoding="utf-8") as file:
            for i in range(126):
                message = {"role": "assistant", "content": [{"type": "thinking", "thinking": "discard"},
                                                            {"type": "text", "text": f"message {i}"}]}
                row = {"type": "assistant", "sessionId": transcript, "message": message}
                for entry in (row, {**row, "sessionId": "other"}, {**row, "isSidechain": True}):
                    file.write(json.dumps(entry) + "\n")
    route = WORKERS + "/desktop-sessions/" + kind
    check(not api(route + "?search=absent")["items"], "title search ignored")
    rows = api(route + "?search=Sample")["items"]
    check(len(rows) == 2 and rows[1]["missing_transcript"], "archived and missing entries confused")
    check(rows[0]["command"] != rows[1]["command"], "same-name entries merged")
    request = {"kind": kind, "protocol": "desktop", "name": "Direct", "command": rows[0]["command"]}
    for bad in (rows[1]["command"], "harness:chatgpt-desktop:" + ids[0][0], "harness:claude-desktop:../bad"):
        api(WORKERS, {**request, "command": bad}, reject=(400, 409))
    worker = api(WORKERS, request)
    api(WORKERS, {**request, "name": "Duplicate"}, reject=(409,))
    preview = WORKERS + "/" + worker["id"] + "/desktop-messages"
    values = []
    result = api(preview)
    for _ in range(3):
        check(result["direct"] and result["online"], "expected direct binding")
        check("discard" not in json.dumps(result), "private blocks reached the client")
        values = [m["text"] for m in result["messages"]] + values
        if not result.get("next_cursor"):
            break
        result = api(preview + "?cursor=" + result["next_cursor"])
    check(values == [f"message {n}" for n in range(126)], "missing, out-of-order or duplicated history")
    # The app-wide binding uses POST history and open, unlike a direct
    # session binding. Verify both paths against the same synthetic listing.
    app_worker = api(WORKERS, {**request, "name": "Application", "command": f"harness:{kind}:app"})
    base = WORKERS + "/" + app_worker["id"]
    session = {"command": request["command"]}
    recent = api(base + "/desktop-history", session)
    page = recent
    items = []
    for _ in range(3):
        items = [m["text"] for m in page["messages"]] + items
        if not page.get("next_cursor"):
            break
        page = api(base + "/desktop-history", {**session, "cursor": page["next_cursor"]})
    check(items == values, "application history and direct history disagree")
    api(base + "/desktop-history", {**session, "cursor": "invalid"}, reject=(400,))
    api(base + "/desktop-history", {"command": "harness:chatgpt-desktop:" + ids[0][0]}, reject=(400, 409))
    chat = api(base + "/desktop-chat", {**session, "title": "Open from history"})
    again = api(base + "/desktop-chat", {**session, "title": "Reopened"})
    check(chat["id"] == again["id"] and again["title"] == "Open from history", "reopen created a duplicate chat")
    check(chat["settings"]["acp_worker_id"] == app_worker["id"], "history lost its application")
    history = api("/chats/" + chat["id"] + "/messages")["messages"]
    check(len(history) == len(recent["messages"]) and "discard" not in json.dumps(history),
          "open must copy only the latest public page once")
    print("PASS application history paging, isolation and idempotent open", flush=True)
    _, _, listing, data = ids[0]
    twin = project.parent / "another" / (data["cliSessionId"] + ".jsonl")
    twin.parent.mkdir()
    twin.touch()
    check(api(route)["items"][0]["ambiguous_transcript"], "multiple transcript files not flagged")
    api(preview, reject=(409,))
    twin.unlink()
    alias = org / f"local_{uuid.uuid4()}.json"
    alias.write_text(json.dumps({**data, "sessionId": alias.stem, "lastActivityAt": 2000}), encoding="utf-8")
    alternate = api(route)["items"][0]["command"]
    check(alternate != request["command"], "newest session listing not used")
    api(WORKERS, {**request, "command": alternate, "name": "Alias"}, reject=(409,))
    listing.write_text(json.dumps({**data, "cliSessionId": str(uuid.uuid4())}), encoding="utf-8")
    api(preview, reject=(409,))
    print("PASS native desktop identity, scoped history, paging, filter, stale transcript", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    binary = "subwake-backend.exe" if os.name == "nt" else "subwake-backend"
    parser.add_argument("--backend", type=Path, default=BACKEND / "target/debug" / binary)
    args = parser.parse_args()
    exe = args.backend.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="subwake-bridge-") as temp, ExitStack() as stack:
        root = Path(temp)
        workspace = root / "project"
        workspace.mkdir()
        api = stack.enter_context(backend(exe, root))
        check_config(api, exe, root)
        project = api("/projects", {"root": str(workspace), "title": "Desktop bridge"})["id"]
        hosts = [Mcp(kind, stack.enter_context(process(exe, root, kind))) for kind in KINDS]
        for index, host in enumerate(hosts):
            exercise(api, project, host, hosts[(index + 1) % len(hosts)])
        check_harness_sessions(api, root)
    print("All offline desktop protocol checks passed.")


if __name__ == "__main__":
    main()
