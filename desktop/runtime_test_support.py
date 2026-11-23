"""Black-box tests for the compiled CodeY runtime and native app-server."""

import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import threading
import time
from urllib.parse import urlencode, urlsplit
from urllib.request import ProxyHandler, Request, build_opener
import uuid


ROOT = Path(__file__).resolve().parent.parent
OPENER = build_opener(ProxyHandler({}))


class RuntimeProcess:
    def __init__(self, command, directory, output=None, *, standalone=False):
        self.command = [str(ROOT / "codex-rs/target/debug/codey-runtime.exe")]
        if standalone:
            self.command.append("--standalone")
        self.command += ["--native", command[0], "--runtime", str(directory), "--", *command[1:]]
        self.directory = directory
        self.standalone = standalone
        self.output = output
        self.process = None
        self.reader = None
        self.responses = {}
        self.url = self.token = None

    def start(self):
        self.process = subprocess.Popen(
            self.command, cwd=ROOT, stdin=subprocess.DEVNULL if self.standalone else subprocess.PIPE,
            stdout=subprocess.DEVNULL if self.standalone else subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if not self.standalone:
            self.reader = threading.Thread(target=self.read_output, daemon=True)
            self.reader.start()
        deadline = time.monotonic() + 50
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(f"CodeY runtime exited with {self.process.returncode}; see {self.directory / 'service.log'}")
            try:
                receipt = json.loads((self.directory / "connection.json").read_text(encoding="utf8"))
                if receipt.get("pid") != self.process.pid or receipt.get("runtimeKind") != "rust":
                    time.sleep(.05)
                    continue
                address = urlsplit(receipt["url"])
                self.url = f"{address.scheme}://{address.netloc}"
                self.token = address.fragment
                health = self.request("/api/health")
                if not self.standalone or health["runtime"] == "running":
                    return
            except (OSError, ValueError):
                pass
            time.sleep(.05)
        raise TimeoutError("CodeY runtime did not start")

    def read_output(self):
        for line in self.process.stdout:
            if self.output is not None:
                self.output.write(line)
            message = json.loads(line)
            response = self.responses.get(message.get("id")) if "method" not in message else None
            if response is not None:
                response.put(message)

    def send(self, message):
        self.process.stdin.write(json.dumps(message).encode() + b"\n")
        self.process.stdin.flush()

    def rpc(self, method, params=None):
        params = params or {}
        if self.standalone:
            return self.request("/api/rpc", {"method": method, "params": params})
        identifier = str(uuid.uuid4())
        response = queue.Queue()
        self.responses[identifier] = response
        try:
            self.send({"id": identifier, "method": method, "params": params})
            result = response.get(timeout=35)
            if "error" in result:
                raise RuntimeError(result["error"]["message"])
            return result.get("result")
        finally:
            self.responses.pop(identifier, None)

    def initialize(self):
        self.rpc("initialize", {"clientInfo": {"name": "codey_test", "version": "1"},
                                "capabilities": {"experimentalApi": True}})
        self.send({"method": "initialized"})

    def request(self, route, value=None):
        body = None if value is None else json.dumps(value).encode()
        request = Request(self.url + route, data=body, headers={
            "Authorization": "Bearer " + self.token, "Origin": self.url, "Content-Type": "application/json",
        })
        with OPENER.open(request, timeout=35) as response:
            return json.load(response)

    def snapshot(self):
        return self.request("/api/state")

    @property
    def threads(self):
        return {thread["id"]: thread for thread in self.snapshot()["threads"]}

    def terminate_native(self):
        os.kill(self.snapshot()["pid"], signal.SIGTERM)

    def close(self):
        if not self.process:
            return
        if self.process.poll() is None:
            try:
                if self.standalone and self.url:
                    self.request("/api/coordinator/shutdown", {})
                elif self.process.stdin:
                    self.process.stdin.close()
                self.process.wait(timeout=15)
            except (OSError, subprocess.TimeoutExpired):
                self.process.kill()
                self.process.wait(timeout=10)
        if self.reader:
            self.reader.join(timeout=5)
        for pipe in (self.process.stdin, self.process.stdout):
            if pipe is not None and not pipe.closed:
                pipe.close()


class CoordinatorClient:
    def __init__(self, runtime):
        self.runtime = runtime

    def snapshot(self, session=None):
        return self.runtime.request("/api/coordinator/state?" + urlencode({"session": session} if session else {}))

    def session(self, session):
        return next(value for value in self.snapshot(session)["sessions"] if value["id"] == session)

    def create(self, cwd, model=None):
        return self.runtime.request("/api/coordinator/session", {"cwd": cwd, "model": model})

    def message(self, session, text, identifier, context=None):
        return self.runtime.request("/api/coordinator/message",
                                    {"session_id": session, "text": text, "id": identifier, "context": context})

    def artifact(self, session, path):
        return self.runtime.request("/api/coordinator/artifact?" + urlencode({"session": session, "path": path}))
