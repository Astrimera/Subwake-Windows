"""Translate native Responses turns to Chat Completions and stream native events back."""

import hashlib
import json
import re
import uuid

from approval_output import INVALID_VERDICT, validate_approval


def function_name(namespace, name):
    if not namespace and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", name) and not name.startswith("cy_"):
        return name
    digest = hashlib.sha256(json.dumps([namespace, name]).encode()).hexdigest()[:12]
    label = re.sub(r"[^a-zA-Z0-9_-]", "_", f"{namespace or ''}_{name}").strip("_")
    return f"cy_{label[:47]}_{digest}"


def tool_definitions(tools, mapping, namespace=None):
    for tool in tools:
        kind = tool["type"]
        if kind == "namespace":
            yield from tool_definitions(tool["tools"], mapping, tool["name"])
        elif kind in ("custom", "function"):
            name = function_name(namespace, tool["name"])
            mapping[name] = (namespace, tool["name"], kind)
            if kind == "custom":
                schema = {"type": "object", "properties": {"input": {"type": "string"}},
                          "required": ["input"], "additionalProperties": False}
            else:
                schema = tool.get("parameters", {"type": "object", "properties": {}})
            yield {"type": "function", "function": {"name": name, "description": tool.get("description", ""),
                                                    "parameters": schema}}


def content_parts(content):
    if isinstance(content, str):
        return content
    parts = []
    for item in content or []:
        if item["type"] in ("input_text", "output_text", "text"):
            parts.append({"type": "text", "text": item["text"]})
        elif item["type"] == "input_image":
            image = {"url": item["image_url"]}
            if item.get("detail") in ("low", "high", "auto"):
                image["detail"] = item["detail"]
            parts.append({"type": "image_url", "image_url": image})
        elif item["type"] == "input_audio":
            parts.append({"type": "input_audio", "input_audio": item["input_audio"]})
    if all(part["type"] == "text" for part in parts):
        return "\n".join(part["text"] for part in parts)
    return parts


def chat_request(body, decode_reasoning=None):
    mapping = {}
    tools = list(tool_definitions(body.get("tools", []), mapping))
    messages = []
    if body.get("instructions"):
        messages.append({"role": "system", "content": body["instructions"]})
    pending_ids = set()
    tool_images = []
    for item in body["input"]:
        kind = item.get("type", "message")
        if kind in ("message", "agent_message"):
            content = content_parts(item.get("content"))
            if content:
                role = item.get("role", "user") if kind == "message" else "user"
                messages.append({"role": "system" if role == "developer" else role, "content": content})
        elif kind == "reasoning" and decode_reasoning:
            replay = decode_reasoning(item.get("encrypted_content"))
            if replay is not None:
                reasoning, has_text = replay
                if not has_text or not messages or messages[-1]["role"] != "assistant":
                    messages.append({"role": "assistant", "content": None})
                messages[-1]["reasoning_content"] = reasoning
        elif kind in ("function_call", "custom_tool_call"):
            name = function_name(item.get("namespace"), item["name"])
            args = item.get("arguments") if kind == "function_call" else json.dumps({"input": item["input"]})
            call = {"type": "function", "id": item["call_id"], "function": {"name": name, "arguments": args}}
            if not messages or not {"tool_calls", "reasoning_content"}.intersection(messages[-1]):
                messages.append({"role": "assistant", "content": None})
            messages[-1].setdefault("tool_calls", []).append(call)
            pending_ids.add(call["id"])
        elif kind in ("function_call_output", "custom_tool_call_output"):
            value = content_parts(item["output"])
            if isinstance(value, list):
                tool_images.extend(part for part in value if part["type"] != "text")
                value = "\n".join(part["text"] for part in value if part["type"] == "text")
            call_id = item.get("call_id")
            if call_id in pending_ids:
                messages.append({"role": "tool", "tool_call_id": call_id, "content": value})
                pending_ids.remove(call_id)
            else:
                messages.append({"role": "user", "content": "Prior tool output:\n" + value})
            if tool_images and not pending_ids:
                messages.append({"role": "user", "content": tool_images})
                tool_images = []
        elif kind == "additional_tools":
            # Preserve the runtime's tool documentation without registering historical tools for execution.
            role = "system" if item.get("role") in ("developer", "system") else "user"
            messages.append({"role": role, "content": "Tool documentation:\n" + json.dumps(item["tools"], ensure_ascii=False)})
    request = {"model": body["model"], "messages": messages, "stream": True}
    if tools:
        request["tools"] = tools
        choice = body.get("tool_choice", "auto")
        if isinstance(choice, dict):
            choice = {"type": "function", "function": {"name": function_name(choice.get("namespace"), choice["name"])}}
        if choice != "auto":
            request["tool_choice"] = choice
    if effort := (body.get("reasoning") or {}).get("effort"):
        request["reasoning_effort"] = effort
    if "max_output_tokens" in body:
        request["max_completion_tokens"] = body["max_output_tokens"]
    fmt = (body.get("text") or {}).get("format")
    if fmt and fmt["type"] == "json_schema":
        request["response_format"] = {"type": "json_schema", "json_schema": {k: v for k, v in fmt.items() if k != "type"}}
    elif fmt and fmt["type"] == "json_object":
        request["response_format"] = fmt
    return request, mapping


def text_only_request(request):
    """Preserve history when the endpoint explicitly rejects optional function tools."""
    plain = dict(request)
    plain.pop("tools", None)
    plain.pop("tool_choice", None)
    messages = []
    for message in request["messages"]:
        if "tool_calls" in message:
            messages.append({"role": "assistant", "content": "Prior tool calls:\n" + json.dumps(message["tool_calls"], ensure_ascii=False)})
        elif message["role"] == "tool":
            messages.append({"role": "user", "content": "Prior tool result (" + message["tool_call_id"] + "):\n" + message["content"]})
        else:
            messages.append(message)
    messages.insert(0, {"role": "system", "content": "This endpoint supports text replies only. No tools are available for this request. Report that limitation when a task requires a tool."})
    plain["messages"] = messages
    return plain


def completion_chunks(response):
    if response.headers.get_content_type() == "application/json":
        yield json.load(response)
        return
    data = []
    for line in response:
        line = line.rstrip(b"\r\n")
        if line.startswith(b"data:"):
            data.append(line[5:].lstrip(b" "))
        elif not line and data:
            payload = b"\n".join(data)
            if payload == b"[DONE]":
                return
            yield json.loads(payload)
            data.clear()
    if data and data != [b"[DONE]"]:
        yield json.loads(b"\n".join(data))


def event(kind, **fields):
    return ("data: " + json.dumps({"type": "response." + kind, **fields}, ensure_ascii=False) + "\n\n").encode()


def response_events(response, mapping, encode_reasoning=None, *, approval=None):
    response_id = "resp_" + uuid.uuid4().hex
    message = {"id": "msg_" + uuid.uuid4().hex, "type": "message", "role": "assistant", "content": []}
    text = []
    reasoning = []
    calls = {}
    finish = None
    usage = None
    yield event("created", response={"id": response_id})
    try:
        for chunk in completion_chunks(response):
            if chunk.get("error"):
                raise ValueError("Chat Completions 服务在流中返回错误")
            usage = chunk.get("usage") or usage
            for choice in chunk.get("choices", []):
                if choice.get("index", 0) != 0:
                    continue
                delta = choice.get("delta") or choice.get("message") or {}
                if encode_reasoning and isinstance(delta.get("reasoning_content"), str):
                    reasoning.append(delta["reasoning_content"])
                if approval is not None and delta.get("refusal"):
                    raise ValueError(INVALID_VERDICT)
                value = delta.get("content") or delta.get("refusal")
                if value:
                    if not isinstance(value, str):
                        raise ValueError("Chat Completions 返回了不支持的文本格式")
                    if not text and approval is None:
                        yield event("output_item.added", output_index=0, item=message)
                    text.append(value)
                    if approval is None:
                        yield event("output_text.delta", output_index=0, content_index=0, item_id=message["id"], delta=value)
                for ordinal, fragment in enumerate(delta.get("tool_calls") or []):
                    call = calls.setdefault(fragment.get("index", ordinal), {"id": "", "name": "", "arguments": []})
                    if fragment.get("id"):
                        call["id"] = fragment["id"]
                    function = fragment.get("function") or {}
                    call["name"] += function.get("name") or ""
                    call["arguments"].append(function.get("arguments") or "")
                finish = choice.get("finish_reason") or finish
        if not finish:
            raise ValueError("Chat Completions 流在结束标记前断开")
        if approval is not None:
            if finish in ("length", "content_filter") or (finish == "tool_calls" and calls):
                text.clear()
            elif finish == "stop" and not calls:
                validate_approval("".join(text), approval)
            else:
                raise ValueError(INVALID_VERDICT)
        if text:
            message["content"] = [{"type": "output_text", "text": "".join(text)}]
            yield event("output_item.done", output_index=0, item=message)
        if finish == "content_filter":
            if not text:
                message["content"] = [{"type": "output_text", "text": "服务方的内容筛选拦截了本次回复。请调整上下文后再试。"}]
                yield event("output_item.done", output_index=0, item=message)
            yield event("completed", response={"id": response_id})
            return
        if finish == "length":
            yield event("incomplete", response={"id": response_id, "incomplete_details": {"reason": "max_output_tokens"}})
            return
        items = []
        for index in sorted(calls):
            call = calls[index]
            if call["name"] not in mapping:
                raise ValueError("Chat Completions 返回了未注册的工具名称")
            namespace, name, kind = mapping[call["name"]]
            arguments = "".join(call["arguments"])
            item = {"type": "custom_tool_call" if kind == "custom" else "function_call", "name": name,
                    "call_id": call["id"] or "call_" + uuid.uuid4().hex}
            if namespace:
                item["namespace"] = namespace
            if kind == "custom":
                item["input"] = json.loads(arguments)["input"]
                if not isinstance(item["input"], str):
                    raise ValueError("Chat Completions 工具输入格式无效")
            else:
                item["arguments"] = arguments
            items.append(item)
        next_index = int(bool(text))
        if reasoning:
            # The native client persists this opaque reasoning item alongside the reply and tool calls.
            item = {"id": "rs_" + uuid.uuid4().hex, "type": "reasoning", "summary": [],
                    "encrypted_content": encode_reasoning("".join(reasoning), bool(text))}
            yield event("output_item.done", output_index=next_index, item=item)
            next_index += 1
        for index, item in enumerate(items, start=next_index):
            yield event("output_item.done", output_index=index, item=item)
        completed = {"id": response_id}
        if usage:
            completed["usage"] = {"input_tokens": usage.get("prompt_tokens", 0), "output_tokens": usage.get("completion_tokens", 0),
                                  "total_tokens": usage.get("total_tokens", 0)}
        yield event("completed", response=completed)
    except (OSError, KeyError, TypeError, ValueError) as exc:
        reason = str(exc) if type(exc) is ValueError and str(exc).startswith(("Chat Completions", INVALID_VERDICT)) else "Chat Completions 响应格式无效或连接中断"
        yield event("failed", response={"id": response_id, "error": {"code": "upstream_error", "message": reason}})
