-- Logical clock for destructive history edits. It is independent of model changes,
-- read receipts and ordinary appends, and survives pruning the event stream.
ALTER TABLE chats ADD COLUMN history_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE inputs ADD COLUMN deleted_item_hash TEXT;
-- Receipts that never became a message still occupy a position in the chat.
-- Existing databases only have timestamps. New inputs capture a stable high
-- water mark at enqueue time, including across deletions and later undo.
ALTER TABLE inputs ADD COLUMN accepted_after INTEGER NOT NULL DEFAULT 0;
UPDATE inputs AS i SET accepted_after=COALESCE((
    SELECT MAX(m.seq) FROM messages m
    WHERE m.chat_id=(SELECT chat_id FROM runs WHERE id=i.run_id)
        AND m.created_at<=i.created_at),0)
WHERE i.message_seq IS NULL AND i.rewound=0;
CREATE INDEX inputs_message_seq ON inputs(message_seq) WHERE message_seq IS NOT NULL;
CREATE INDEX events_chat_kind_seq ON events(chat_id,kind,seq);

-- Per-chat undo stack. Deleted rows live outside all normal transcript, tool,
-- search and context queries. Reuse their original sequences on undo.
CREATE TABLE chat_deletions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    message_count INTEGER NOT NULL,
    tool_count INTEGER NOT NULL,
    read_seq INTEGER NOT NULL,
    tail_seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX chat_deletion_stack ON chat_deletions(chat_id, id DESC);

CREATE TABLE deleted_messages (
    batch INTEGER NOT NULL REFERENCES chat_deletions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    run_id TEXT,
    item TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    partial INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (batch,seq)
);
CREATE TABLE deleted_inputs (
    batch INTEGER NOT NULL REFERENCES chat_deletions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    message_seq INTEGER,
    item TEXT NOT NULL,
    PRIMARY KEY (batch,seq)
);
CREATE TABLE deleted_calls (
    batch INTEGER NOT NULL REFERENCES chat_deletions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    call TEXT NOT NULL,
    state TEXT NOT NULL,
    approved INTEGER NOT NULL,
    wait_task TEXT,
    output TEXT,
    PRIMARY KEY (batch,seq)
);
CREATE TABLE deleted_approvals (
    batch INTEGER NOT NULL REFERENCES chat_deletions(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    detail TEXT NOT NULL,
    state TEXT NOT NULL,
    answer TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER,
    PRIMARY KEY (batch,id)
);
-- Dependent task pointers, plan, episodic summaries and provider envelopes.
CREATE TABLE deleted_history_links (
    batch INTEGER NOT NULL REFERENCES chat_deletions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    link_id TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (batch,kind,link_id)
);
