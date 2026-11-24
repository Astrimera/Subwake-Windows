CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    root TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY,
    spec TEXT NOT NULL,
    secret BLOB,
    key_epoch TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('top', 'project', 'standalone', 'agent')),
    title TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id),
    parent_id TEXT REFERENCES chats(id),
    depth INTEGER NOT NULL DEFAULT 0,
    settings TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    read_seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    source_chat_id TEXT NOT NULL REFERENCES chats(id),
    target_chat_id TEXT NOT NULL REFERENCES chats(id),
    parent_task_id TEXT REFERENCES tasks(id),
    request_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    spec TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open','review','completed','failed','cancelled')),
    active_run_id TEXT,
    result_message_seq INTEGER REFERENCES messages(seq),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(source_chat_id, request_key)
);

CREATE TABLE IF NOT EXISTS task_dependencies (
    task_id TEXT NOT NULL REFERENCES tasks(id),
    prerequisite TEXT NOT NULL REFERENCES tasks(id),
    PRIMARY KEY(task_id, prerequisite)
);

CREATE TABLE IF NOT EXISTS runs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    chat_id TEXT NOT NULL REFERENCES chats(id),
    task_id TEXT REFERENCES tasks(id),
    request_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN (
        'queued','running','waiting_approval','waiting_workers','needs_recovery',
        'succeeded','failed','cancelled'
    )),
    model_id TEXT NOT NULL,
    effort TEXT,
    steps INTEGER NOT NULL DEFAULT 0,
    max_steps INTEGER NOT NULL,
    answer_ready INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(chat_id, request_key)
);
CREATE INDEX IF NOT EXISTS runs_chat_seq ON runs(chat_id, seq);
CREATE INDEX IF NOT EXISTS runs_state_seq ON runs(state, seq);
CREATE UNIQUE INDEX IF NOT EXISTS runs_chat_owner ON runs(chat_id)
    WHERE started_at IS NOT NULL AND state NOT IN ('succeeded','failed','cancelled');

CREATE VIEW IF NOT EXISTS task_records AS
SELECT t.*, r.state AS run_state, r.model_id AS run_model_id, r.effort AS run_effort,
       substr(json_extract(m.item,'$.text'),1,1800) AS result_excerpt,
       (SELECT COUNT(*) FROM task_dependencies d JOIN tasks p ON p.id=d.prerequisite
        WHERE d.task_id=t.id AND p.state<>'completed') AS blocked_dependencies
FROM tasks t LEFT JOIN runs r ON r.id=t.active_run_id
LEFT JOIN messages m ON m.seq=t.result_message_seq;

CREATE TABLE IF NOT EXISTS inputs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id),
    request_key TEXT NOT NULL,
    item TEXT NOT NULL,
    user_authored INTEGER NOT NULL,
    message_seq INTEGER REFERENCES messages(seq),
    created_at INTEGER NOT NULL,
    UNIQUE(run_id, request_key)
);
CREATE INDEX IF NOT EXISTS inputs_pending ON inputs(run_id, seq) WHERE message_seq IS NULL;

CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL REFERENCES chats(id),
    run_id TEXT REFERENCES runs(id),
    item TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_chat_seq ON messages(chat_id, seq);

CREATE TABLE IF NOT EXISTS calls (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL REFERENCES runs(id),
    call TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','running','approval','waiting','uncertain','done')),
    approved INTEGER NOT NULL DEFAULT 0,
    wait_task TEXT REFERENCES tasks(id),
    output TEXT
);
CREATE INDEX IF NOT EXISTS calls_run_seq ON calls(run_id, seq);

CREATE TABLE IF NOT EXISTS task_followups (
    task_id TEXT NOT NULL REFERENCES tasks(id),
    request_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(id),
    PRIMARY KEY(task_id, request_key)
);

CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    call_id TEXT NOT NULL REFERENCES calls(id),
    run_id TEXT NOT NULL REFERENCES runs(id),
    detail TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','approved','denied','cancelled')),
    answer TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS approvals_call_pending ON approvals(call_id) WHERE state='pending';

CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    chat_id TEXT,
    run_id TEXT,
    task_id TEXT,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id),
    run_id TEXT REFERENCES runs(id),
    name TEXT NOT NULL,
    media_type TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    workspace_path TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    spec TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    spec TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugins (
    id TEXT PRIMARY KEY,
    spec TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS preferences (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS summaries (
    chat_id TEXT NOT NULL REFERENCES chats(id),
    kind TEXT NOT NULL,
    through_seq INTEGER NOT NULL,
    through_offset INTEGER NOT NULL,
    attempted_seq INTEGER NOT NULL,
    text TEXT NOT NULL,
    model_id TEXT NOT NULL,
    error TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(chat_id, kind)
);
