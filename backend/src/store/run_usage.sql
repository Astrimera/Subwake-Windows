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

-- A bounded, task-local window of measured input. Historical totals mix cold
-- starts, helpers and unknown cache data, so never reconstruct samples from them.
CREATE TABLE IF NOT EXISTS usage_cache_samples (
    seq INTEGER PRIMARY KEY,
    root_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES usage_members(run_id) ON DELETE CASCADE,
    input INTEGER NOT NULL CHECK (input > 0),
    cached INTEGER NOT NULL CHECK (cached BETWEEN 0 AND input)
);
CREATE INDEX IF NOT EXISTS usage_cache_by_root ON usage_cache_samples(root_id,seq);
CREATE INDEX IF NOT EXISTS usage_cache_by_run ON usage_cache_samples(run_id);

-- A small fallback for inactive chats. Only written when the event log is
-- trimmed. Carries the display measurement, never provider data or messages.
CREATE TABLE IF NOT EXISTS archived_context_windows (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    history_revision INTEGER NOT NULL,
    measurement TEXT NOT NULL CHECK (json_valid(measurement))
);

-- Unreported low-cache incidents recorded in daily_report mode.
-- Aggregated per (chat_id, trigger) while reported_at IS NULL.
CREATE TABLE IF NOT EXISTS cache_guard_incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL,
    occurrences INTEGER NOT NULL DEFAULT 1,
    samples INTEGER NOT NULL,
    avg_input INTEGER NOT NULL,
    measured_input INTEGER NOT NULL,
    cached INTEGER NOT NULL,
    min_hit_percent INTEGER NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    reported_at INTEGER
);
CREATE INDEX IF NOT EXISTS cache_guard_incidents_unreported
    ON cache_guard_incidents(reported_at, chat_id, trigger);
