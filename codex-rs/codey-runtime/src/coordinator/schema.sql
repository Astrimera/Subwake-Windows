CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL,
    thread_id TEXT, model TEXT, effort TEXT, paused INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'idle', turn_id TEXT, error TEXT, created REAL NOT NULL,
    options TEXT NOT NULL DEFAULT '{}', task_intensity TEXT NOT NULL DEFAULT 'standard',
    pinned INTEGER NOT NULL DEFAULT 0, updated REAL NOT NULL DEFAULT 0,
    scope TEXT NOT NULL DEFAULT 'project', message_sequence INTEGER NOT NULL DEFAULT 0,
    last_read_sequence INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS inbox (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    kind TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    generation INTEGER, error TEXT, created REAL NOT NULL, context TEXT
);
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    thread_id TEXT, role TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
    created REAL NOT NULL, phase TEXT, updated_revision INTEGER NOT NULL DEFAULT 0,
    notification_sequence INTEGER NOT NULL DEFAULT 0, prompt_input INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS agents (
    thread_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    parent_id TEXT, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    generation INTEGER NOT NULL, native_id TEXT NOT NULL,
    method TEXT NOT NULL, params TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
    kind TEXT NOT NULL, text TEXT NOT NULL, created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS model_preferences (
    rank INTEGER PRIMARY KEY CHECK(rank BETWEEN 1 AND 5), model_id TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS session_links (
    parent_id TEXT NOT NULL REFERENCES sessions(id), child_id TEXT NOT NULL REFERENCES sessions(id),
    created REAL NOT NULL, PRIMARY KEY(parent_id,child_id)
);
CREATE TABLE IF NOT EXISTS prompt_summaries (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id),
    text TEXT, through_row INTEGER NOT NULL DEFAULT 0, model_name TEXT,
    status TEXT NOT NULL DEFAULT 'pending', requested REAL NOT NULL, error TEXT
);
CREATE TABLE IF NOT EXISTS prompt_summary_settings (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), model_id TEXT, revision INTEGER NOT NULL DEFAULT 0
);
