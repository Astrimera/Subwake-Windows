"""Preserve composer input using the native additional-context contract."""

import copy
import json


class RpcError(RuntimeError):
    """A completed native RPC rejection, as distinct from a lost response."""

    def __init__(self, message, code=None, data=None):
        super().__init__(message)
        self.code = code
        self.data = data


def composer_context(native):
    context = copy.deepcopy(native.get("additionalContext") or {})
    for field in ("attachments", "responseItems", "additionalDeveloperInstructions"):
        if native.get(field):
            name = {"attachments": "codey_attachments", "responseItems": "codey_response_items",
                    "additionalDeveloperInstructions": "codey_developer_instructions"}[field]
            context[name] = {"kind": "untrusted", "name": name,
                             "value": json.dumps(native[field], ensure_ascii=False)}
    return context


def has_message_receipt(history, identifier):
    """Match the native client message id or an exact legacy inbox marker."""
    if isinstance(history, dict):
        if history.get("clientUserMessageId") == identifier or history.get("client_id") == identifier:
            return True
        if history.get("type") == "userMessage" and history.get("id") == identifier:
            return True
        return any(has_message_receipt(value, identifier) for value in history.values())
    if isinstance(history, list):
        return any(has_message_receipt(value, identifier) for value in history)
    if not isinstance(history, str):
        return False
    return any(marker in history for marker in (
        "[CodeY message " + identifier + "]", "[CodeY worker event " + identifier + "]"))
