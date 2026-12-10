-- Schema v20: Per-chat / Project Manager QQ Bridge bindings
-- Allows binding another person's QQ account directly to a designated Project
-- Manager / project chat with strict per-chat isolation from the top
-- coordinator (`top`) and all other chats.

CREATE TABLE IF NOT EXISTS qq_bridge_chat_bindings (
    qq_user TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    label TEXT NOT NULL DEFAULT '',
    forward_approvals INTEGER NOT NULL DEFAULT 0,
    sync_all_replies INTEGER NOT NULL DEFAULT 1,
    watermark_seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS qq_bridge_chat_bindings_chat_idx
    ON qq_bridge_chat_bindings(chat_id);

ALTER TABLE qq_bridge_incoming ADD COLUMN target_chat_id TEXT;
ALTER TABLE qq_bridge_outgoing ADD COLUMN target_chat_id TEXT;
