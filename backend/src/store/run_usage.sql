-- Additive to v26. Old binaries ignore these rows. On re-open, replay only
-- completions written by a binary without this table before pruning events.
-- The parent is captured at first charge. Reassigning a task later must not
-- attribute its past calls to a different supervisor.
CREATE TABLE IF NOT EXISTS run_usage (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    parent_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    last_event_seq INTEGER NOT NULL UNIQUE,
    last_message_seq INTEGER,
    history_revision INTEGER NOT NULL,
    counters TEXT NOT NULL CHECK (json_valid(counters))
);
CREATE INDEX IF NOT EXISTS run_usage_chat ON run_usage(chat_id, last_event_seq DESC);
CREATE INDEX IF NOT EXISTS run_usage_delegated ON run_usage(parent_run_id)
    WHERE parent_run_id IS NOT NULL;

-- Active protection segment. Lifetime counters live in run_usage and never reset.
CREATE TABLE IF NOT EXISTS usage_members (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    root_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    fresh INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    missing INTEGER NOT NULL DEFAULT 0,
    context_tokens INTEGER NOT NULL DEFAULT 0,
    last_cached INTEGER NOT NULL DEFAULT 0,
    last_output INTEGER NOT NULL DEFAULT 0,
    segment INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS usage_members_root ON usage_members(root_id);

-- A small fallback for inactive chats. Only written when the event log is
-- trimmed. Carries the display measurement, never provider data or messages.
CREATE TABLE IF NOT EXISTS archived_context_windows (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    history_revision INTEGER NOT NULL,
    measurement TEXT NOT NULL CHECK (json_valid(measurement))
);
