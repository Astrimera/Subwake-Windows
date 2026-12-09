ALTER TABLE chats ADD COLUMN mode TEXT NOT NULL DEFAULT 'workspace'
    CHECK (mode IN ('workspace','quick'));

CREATE TABLE chat_imports (
    source_key TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE
);
