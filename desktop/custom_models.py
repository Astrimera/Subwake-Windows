"""Persistent CodeY model entries and the Responses API relay."""

import base64
import ctypes
from ctypes import wintypes
import hashlib
import json
from pathlib import Path
import re
import threading
import urllib.error
import urllib.request
from urllib.parse import urlsplit, urlunsplit
import uuid

from approval_output import approval_schema, rejects_approval_format, set_approval_format, validate_responses_approval
from chat_completions import chat_request, completion_chunks, response_events, text_only_request

EFFORTS = {"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}
ENDPOINTS = {"responses": "/responses", "chat_completions": "/chat/completions"}
KIMI_CHAT_HOSTS = {"api.moonshot.ai", "api.moonshot.cn", "api.kimi.ai", "api.kimi.com"}


class UpstreamModelError(Exception):
    def __init__(self, status, detail=None):
        self.status = status if 400 <= status <= 599 else 502
        message = f"自定义模型 API 返回 HTTP {status}"
        super().__init__(f"{message}：{detail}" if detail else message)


def upstream_error_details(error):
    try:
        result = json.loads(error.read(16384))
        details = result.get("error") if isinstance(result, dict) else None
        if isinstance(details, str):
            return {"message": details}
        return details if isinstance(details, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}
    finally:
        error.close()


def upstream_error_message(details, api_key):
    message = details.get("message")
    if not isinstance(message, str):
        return None
    if api_key:
        message = message.replace(api_key, "[已隐藏]")
    message = re.sub(r"(?i)\b(?:bearer\s+|sk-)[a-z0-9_./+=-]+|data:[^,\s]+,[^\s'\"]+", "[已隐藏]", message)
    message = re.sub(r"[A-Za-z0-9_/+=-]{96,}", "[已隐藏]", message)
    return " ".join(message.split())[:400] or None


class ChatReasoning:
    def __init__(self, entry, *, deepseek=False):
        # A reply remains readable after restart but cannot be replayed under another model or credential.
        scope = [entry[key] for key in ("id", "url", "model", "credential")]
        self.scope = hashlib.sha256(json.dumps(scope).encode("utf8")).hexdigest()
        self.prefix = "codey-deepseek:" if deepseek else "codey-chat-reasoning:"

    def encode(self, reasoning, has_text):
        payload = json.dumps([self.scope, reasoning, has_text], ensure_ascii=False)
        return self.prefix + protect(payload)

    def decode(self, value):
        if not isinstance(value, str) or not value.startswith(self.prefix):
            return None
        try:
            scope, reasoning, has_text = json.loads(protect(value[len(self.prefix):], decrypt=True))
        except (OSError, ValueError, TypeError, RecursionError):
            return None
        if scope == self.scope and isinstance(reasoning, str) and isinstance(has_text, bool):
            return reasoning, has_text
        return None


def protect(value, decrypt=False):
    if not value:
        return ""

    class Blob(ctypes.Structure):
        _fields_ = [("length", wintypes.DWORD), ("data", ctypes.c_void_p)]

    source = base64.b64decode(value) if decrypt else value.encode("utf8")
    buffer = ctypes.create_string_buffer(source)
    original = Blob(len(source), ctypes.addressof(buffer))
    output = Blob()
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    function = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    function.argtypes = (ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
                         ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(Blob))
    function.restype = wintypes.BOOL
    if not function(ctypes.byref(original), None, None, None, None, 1, ctypes.byref(output)):
        raise OSError("Windows 无法读取或保存受保护的数据")
    release = ctypes.WinDLL("kernel32").LocalFree
    release.argtypes = (ctypes.c_void_p,)
    release.restype = ctypes.c_void_p
    try:
        data = ctypes.string_at(output.data, output.length)
        return data.decode("utf8") if decrypt else base64.b64encode(data).decode("ascii")
    finally:
        release(output.data)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class CustomModels:
    def __init__(self, path):
        self.path = Path(path)
        self.lock = threading.Lock()

    def read(self):
        try:
            return json.loads(self.path.read_text(encoding="utf8"))
        except FileNotFoundError:
            return []

    def list(self):
        return [{key: value for key, value in entry.items() if key != "credential"} for entry in self.read()]

    @staticmethod
    def configuration(body, *, discover=False):
        def field(key, maximum):
            value = body.get(key, "")
            if not isinstance(value, str) or len(value) > maximum or any(ord(c) < 32 or ord(c) == 127 for c in value):
                raise ValueError(f"{key} 格式无效")
            return value.strip()

        model, name, url = field("model", 240), field("name", 120), field("url", 2048)
        parts = urlsplit(url)
        if (parts.scheme not in {"http", "https"} or not parts.hostname
                or parts.username is not None or parts.fragment or parts.query
                or any(character.isspace() for character in url)):
            raise ValueError("请填写有效的 HTTP(S) API 地址")
        if not model and not discover:
            raise ValueError("请填写模型 ID")
        try:
            parts.port
        except ValueError as error:
            raise ValueError("API 地址端口无效") from error
        path = parts.path.rstrip("/")
        explicit = next((kind for kind, suffix in ENDPOINTS.items() if path.endswith(suffix)), None)
        protocol = body.get("protocol") or explicit or "responses"
        if not isinstance(protocol, str) or protocol not in ENDPOINTS:
            raise ValueError("请选择支持的 API 协议")
        if explicit and explicit != protocol:
            raise ValueError("API 地址和所选协议不一致")
        base_path = path.removesuffix(ENDPOINTS[protocol]) if explicit else path
        url = urlunsplit((parts.scheme, parts.netloc, base_path + ENDPOINTS[protocol], "", ""))
        catalog_url = urlunsplit((parts.scheme, parts.netloc, base_path + "/models", "", ""))
        window = body.get("context_window", 32768)
        if type(window) is not int or not 1024 <= window <= 10_000_000:
            raise ValueError("上下文长度需要在 1,024 到 10,000,000 之间")
        efforts = body.get("efforts", [])
        if not isinstance(efforts, list) or any(not isinstance(item, str) or item not in EFFORTS for item in efforts):
            raise ValueError("思考等级格式无效")
        api_key = field("api_key", 4096)
        if not api_key.isascii():
            raise ValueError("API Key 需要是 ASCII 文本")
        return {"model": model, "name": name or model, "url": url, "protocol": protocol,
                "context_window": window, "efforts": list(dict.fromkeys(efforts)),
                "vision": body.get("vision") is True}, catalog_url, api_key

    def add(self, body, *, verify=False, discover=False):
        config, catalog_url, api_key = self.configuration(body, discover=discover)
        model, url = config["model"], config["url"]

        def make_entry(identifier, display_name, context_window, effort_levels, vision):
            return {**config, "id": "codey-custom-" + uuid.uuid4().hex, "name": display_name, "model": identifier,
                    "context_window": context_window, "efforts": list(dict.fromkeys(effort_levels)), "vision": vision}

        if model:
            entry = {**config, "id": "codey-custom-" + uuid.uuid4().hex}
            if verify:
                self.check_connection(entry, api_key)
            candidates = [entry]
        else:
            candidates = []
            for item in self.discover_models(catalog_url, api_key):
                identifier = item["id"]
                title = item.get("name")
                title = title.strip() if isinstance(title, str) else ""
                limit = item.get("context_window")
                modalities = item.get("input_modalities")
                effort = item.get("effort")
                supported = effort.get("supported_levels") if isinstance(effort, dict) else None
                candidates.append(make_entry(
                    identifier, title[:120] or identifier,
                    limit if type(limit) is int and 1024 <= limit <= 10_000_000 else config["context_window"],
                    [level for level in supported if isinstance(level, str) and level in EFFORTS]
                    if isinstance(supported, list) else config["efforts"],
                    "image" in modalities if isinstance(modalities, list) else config["vision"],
                ))

        with self.lock:
            entries = self.read()
            existing = {(item["url"], item["model"]) for item in entries}
            added = [item for item in candidates if (item["url"], item["model"]) not in existing]
            if model and not added:
                raise ValueError("此 API 地址与模型已添加")
            if added:
                credential = protect(api_key)
                self.write([*entries, *({**item, "credential": credential} for item in added)])
        return entry if model else added

    @staticmethod
    def find_entry(entries, identifier):
        entry = next((item for item in entries if item["id"] == identifier), None)
        if entry is None:
            raise ValueError("自定义模型不存在")
        return entry

    def details(self, identifier):
        entry = self.find_entry(self.read(), identifier)
        return {**{key: value for key, value in entry.items() if key != "credential"},
                "api_key": protect(entry.get("credential"), decrypt=True)}

    def update(self, body):
        identifier = body["id"]
        original = self.find_entry(self.read(), identifier)
        stored_credential = original.get("credential", "")
        stored_key = protect(stored_credential, decrypt=True)
        config, _, api_key = self.configuration({**original, "api_key": stored_key, **body})
        updated = {**original, **config}
        changed_connection = any(updated[key] != original.get(key) for key in ("url", "model", "protocol"))
        if changed_connection and stored_key and api_key == stored_key:
            def origin(url):
                parsed = urlsplit(url)
                return parsed.scheme, parsed.hostname, parsed.port or (443 if parsed.scheme == "https" else 80)
            if origin(updated["url"]) != origin(original["url"]):
                raise ValueError("API 地址换了服务端，请填写该服务的 API Key，或清空以使用无需认证的接口。")
        if changed_connection or api_key != stored_key:
            self.check_connection(updated, api_key)
        updated["credential"] = stored_credential if api_key == stored_key else protect(api_key)
        with self.lock:
            entries = self.read()
            if self.find_entry(entries, identifier) != original:
                raise ValueError("模型配置刚刚发生变化，请重新打开后修改。")
            if any(entry["id"] != identifier and (entry["url"], entry["model"]) ==
                   (updated["url"], updated["model"]) for entry in entries):
                raise ValueError("此 API 地址与模型已添加")
            if updated != original:
                self.write([updated if entry["id"] == identifier else entry for entry in entries])
        return {key: value for key, value in updated.items() if key != "credential"}

    @staticmethod
    def discover_models(url, api_key):
        headers = {"Accept": "application/json"}
        if api_key:
            headers["Authorization"] = "Bearer " + api_key
        request = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.build_opener(NoRedirect()).open(request, timeout=12) as response:
                result = json.loads(response.read(4 * 1024 * 1024))
        except urllib.error.HTTPError as failure:
            failure.close()
            if failure.code in {401, 403}:
                raise ValueError(f"无法读取模型列表（HTTP {failure.code}）。请检查 API Key 和权限。") from None
            raise ValueError(f"自动获取模型失败（HTTP {failure.code}）。请核对 API 地址，或在高级设置中填写模型 ID。") from None
        except (OSError, ValueError, RecursionError):
            raise ValueError("无法读取模型列表。请核对网络和 API 地址。") from None
        entries = result.get("data") if isinstance(result, dict) else None
        models = {}
        for item in entries if isinstance(entries, list) else []:
            identifier = item.get("id") if isinstance(item, dict) else None
            if (isinstance(identifier, str) and 0 < len(identifier) <= 240
                    and not any(character.isspace() or ord(character) < 32 or ord(character) == 127
                                for character in identifier)):
                models.setdefault(identifier, item)
        if not models:
            raise ValueError("服务商未返回可识别的模型。可在高级设置中填写模型 ID。")
        return models.values()

    @staticmethod
    def check_connection(entry, api_key):
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if api_key:
            headers["Authorization"] = "Bearer " + api_key
        prompt = "Reply with OK."
        chat = entry["protocol"] == "chat_completions"
        payload = {"model": entry["model"], "stream": False}
        if chat:
            payload.update(messages=[{"role": "user", "content": prompt}], max_tokens=64)
        else:
            payload.update(input=prompt, max_output_tokens=64, store=False)
        request = urllib.request.Request(entry["url"], data=json.dumps(payload).encode("utf8"), headers=headers)
        try:
            with urllib.request.build_opener(NoRedirect()).open(request, timeout=12) as response:
                result = json.loads(response.read(1048576))
        except urllib.error.HTTPError as failure:
            failure.close()
            raise ValueError(f"API 连接测试失败（HTTP {failure.code}）。请核对模型 ID、地址、Key 和额度。") from None
        except (OSError, ValueError):
            raise ValueError("API 连接测试失败。请核对网络、接口地址和协议。") from None
        if (not isinstance(result, dict) or result.get("error") or
                not result.get("choices" if chat else "id")):
            raise ValueError("API 未返回所选协议的模型响应。请核对模型和协议。")

    def remove(self, identifier):
        with self.lock:
            entries = self.read()
            remaining = [entry for entry in entries if entry["id"] != identifier]
            if len(remaining) == len(entries):
                raise ValueError("自定义模型不存在")
            self.write(remaining)

    def write(self, entries):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        staged = self.path.with_suffix(".tmp")
        try:
            staged.write_text(json.dumps(entries, ensure_ascii=False), encoding="utf8")
            staged.replace(self.path)
        finally:
            staged.unlink(missing_ok=True)

    def relay(self, body):
        entry = next((entry for entry in self.read() if entry["id"] == body.get("model")), None)
        if entry is None:
            raise ValueError("自定义模型已移除，请选择其他模型")
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
        if key := protect(entry["credential"], decrypt=True):
            headers["Authorization"] = "Bearer " + key
        body["model"] = entry["model"]
        body["store"] = False
        chat = entry.get("protocol", "responses") == "chat_completions"
        host = urlsplit(entry["url"]).hostname
        deepseek = chat and host == "api.deepseek.com"
        approval = approval_schema(body)
        minimax_review = (approval is not None and chat and host in {"api.minimax.io", "api.minimaxi.com"}
                          and entry["model"].casefold().startswith("minimax-m3"))
        approval_format = "json_schema"
        if approval is not None and chat:
            if host in {"api.deepseek.com", "api.z.ai"}:
                approval_format = "json_object"
            elif host == "api.anthropic.com" and not body["text"]["format"].get("strict"):
                approval_format = "text"
        replay_reasoning = deepseek or minimax_review or (approval is not None and chat and host in KIMI_CHAT_HOSTS)
        reasoning = ChatReasoning(entry, deepseek=deepseek) if replay_reasoning else None
        if not reasoning:
            body["input"] = [item for item in body.get("input", []) if item.get("type") != "reasoning"]
        if "include" in body:
            body["include"] = [item for item in body["include"] if item != "reasoning.encrypted_content"]
        if not entry["efforts"] or entry["efforts"] == ["none"]:
            body.pop("reasoning", None)
        if chat:
            body, mapping = chat_request(body, reasoning.decode if reasoning else None)
        if minimax_review:
            body["reasoning_split"] = True
        if approval is not None and approval_format != "json_schema":
            set_approval_format(body, approval_format, chat=chat)

        def send(payload):
            request = urllib.request.Request(entry["url"], data=json.dumps(payload).encode("utf8"), headers=headers)
            handlers = [NoRedirect()]
            if urlsplit(entry["url"]).hostname in {"127.0.0.1", "localhost", "::1"}:
                handlers.append(urllib.request.ProxyHandler({}))
            return urllib.request.build_opener(*handlers).open(request, timeout=300)

        while True:
            try:
                upstream = send(body)
                break
            except urllib.error.HTTPError as exc:
                details = upstream_error_details(exc)
                format_error = exc.code in (400, 422) and rejects_approval_format(details)
                if host == "openrouter.ai" and exc.code == 404:
                    format_error = str(details.get("message") or "").lower().startswith(
                        "no endpoints found that can handle the requested parameters")
                if approval is not None and approval_format != "text" and format_error:
                    approval_format = "json_object" if approval_format == "json_schema" else "text"
                    set_approval_format(body, approval_format, chat=chat)
                    continue
                if (chat and exc.code == 400 and body.get("tools") and body.get("tool_choice", "auto") in ("auto", "none")
                        and (details.get("code"), details.get("param")) == ("unsupported_parameter", "tools")):
                    body = text_only_request(body)
                    mapping = {}
                    continue
                raise UpstreamModelError(exc.code, upstream_error_message(details, key)) from None
        if chat:
            return upstream, "text/event-stream", response_events(
                upstream, mapping, reasoning.encode if reasoning else None, approval=approval)
        if approval is not None:
            events = validate_responses_approval(completion_chunks(upstream), approval)
            return upstream, "text/event-stream", (("data: " + json.dumps(frame) + "\n\n").encode() for frame in events)
        return upstream, upstream.headers.get("Content-Type", "text/event-stream"), iter(lambda: upstream.read1(65536), b"")
