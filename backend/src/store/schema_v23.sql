CREATE TABLE wechat_account (
    id INTEGER PRIMARY KEY CHECK(id=1),
    account BLOB NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    expired INTEGER NOT NULL DEFAULT 0,
    cursor BLOB,
    context BLOB,
    chat_id TEXT REFERENCES chats(id) ON DELETE SET NULL,
    generation TEXT NOT NULL
);

CREATE TABLE wechat_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    direction TEXT NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    chat_id TEXT,
    run_id TEXT,
    context BLOB,
    source_id TEXT,
    part INTEGER NOT NULL DEFAULT 0,
    UNIQUE(source_id, part)
);

CREATE INDEX wechat_messages_status_idx ON wechat_messages(status, seq);

-- Only message IDs can address attachments. CDN references live here encrypted
-- until ingestion completes. No filesystem paths or download URLs reach the UI.
CREATE TABLE wechat_attachments (
    message_id TEXT PRIMARY KEY REFERENCES wechat_messages(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    reference BLOB,
    content BLOB,
    CHECK((reference IS NULL) != (content IS NULL)),
    CHECK(content IS NULL OR length(content) BETWEEN 1 AND 8388608)
);
