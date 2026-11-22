"""Transport and validate Guardian's approval verdict on custom model routes."""

import json
import re


APPROVAL_FIELDS = {"outcome", "risk_level", "user_authorization", "rationale"}
INVALID_VERDICT = "Automatic approval returned an invalid or incomplete JSON verdict"


def approval_schema(request):
    fmt = (request.get("text") or {}).get("format") or {}
    if fmt.get("type") != "json_schema":
        return None
    schema = fmt.get("schema") or {}
    fields = schema.get("properties") or {}
    # Match the native approval contract, not arbitrary structured-output requests.
    if (schema.get("type") == "object" and schema.get("additionalProperties") is False
            and schema.get("required") == ["outcome"] and fields.keys() == APPROVAL_FIELDS
            and fields["outcome"] == {"type": "string", "enum": ["allow", "deny"]}
            and all(spec.get("type") == "string" and spec.keys() <= {"type", "enum"}
                    for spec in fields.values())):
        return schema
    return None


def set_approval_format(request, mode, *, chat):
    if chat:
        if mode == "json_object":
            request["response_format"] = {"type": mode}
        else:
            request.pop("response_format", None)
        return
    text = dict(request.get("text") or {})
    if mode == "json_object":
        text["format"] = {"type": mode}
    else:
        text.pop("format", None)
    if text:
        request["text"] = text
    else:
        request.pop("text", None)


def rejects_approval_format(details):
    param = str(details.get("param") or "").lower()
    code = str(details.get("code") or "").lower()
    message = str(details.get("message") or "").lower()
    output_format = r"response[_ .-]format|text\.format|json[_ .-](?:schema|object|mode)|structured outputs?|响应格式|输出格式|结构化输出"
    if param != "text" and not re.search(output_format, f"{param} {message}"):
        return False
    return (code in {"unsupported_parameter", "unsupported_value", "unknown_parameter", "invalid_json_schema"}
            or bool(re.search(r"unsupported|not supported|not available|unavailable|unknown|unrecognized|"
                              r"not (?:allowed|compatible|enabled)|invalid schema|cannot be used|"
                              r"(?:only|must) (?:be|use|support)|requires?\s+.*strict|不支持|不可用", message)))


def validate_approval(text, schema):
    def unique_object(pairs):
        value = dict(pairs)
        if len(value) != len(pairs):
            raise ValueError(INVALID_VERDICT)
        return value

    try:
        verdict = json.loads(text, object_pairs_hook=unique_object)
    except (TypeError, ValueError, RecursionError) as error:
        raise ValueError(INVALID_VERDICT) from error
    fields = schema["properties"]
    if (not isinstance(verdict, dict) or not set(schema["required"]) <= verdict.keys()
            or not verdict.keys() <= fields.keys()
            or any(not isinstance(value, str) or ("enum" in fields[key] and value not in fields[key]["enum"])
                   for key, value in verdict.items())):
        raise ValueError(INVALID_VERDICT)


def validate_responses_approval(events, schema):
    """Hold verdict text until a complete assistant message passes the native schema."""
    response_id = None
    messages = []
    tool_call = False
    try:
        for frame in events:
            kind = frame["type"]
            item = frame.get("item") or {}
            response = frame.get("response") or {}
            response_id = response.get("id") or response_id
            if kind in {"response.failed", "response.incomplete", "error"}:
                yield frame
                return
            if kind == "response.completed":
                if not tool_call:
                    if len(messages) != 1 or response.get("status") not in (None, "completed"):
                        raise ValueError(INVALID_VERDICT)
                    message = messages[0]["item"]
                    content = message["content"]
                    if (message.get("role") != "assistant" or message.get("status") not in (None, "completed")
                            or any(part["type"] != "output_text" for part in content)):
                        raise ValueError(INVALID_VERDICT)
                    validate_approval("".join(part["text"] for part in content), schema)
                    yield messages[0]
                yield frame
                return
            if kind.startswith(("response.output_text.", "response.refusal.", "response.content_part.")):
                continue
            if item.get("type") == "message" and kind in {"response.output_item.added", "response.output_item.done"}:
                if kind == "response.output_item.done":
                    messages.append(frame)
                continue
            if kind == "response.output_item.done" and item.get("type") in {"function_call", "custom_tool_call"}:
                tool_call = True
            yield frame
    except (AttributeError, KeyError, OSError, TypeError, ValueError, RecursionError):
        pass
    yield {"type": "response.failed", "response": {"id": response_id,
           "error": {"code": "upstream_error", "message": INVALID_VERDICT}}}
