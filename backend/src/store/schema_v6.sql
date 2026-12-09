CREATE TABLE responsibilities (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    chat_id TEXT NOT NULL UNIQUE REFERENCES chats(id),
    create_key TEXT NOT NULL UNIQUE,
    create_hash TEXT NOT NULL,
    plan TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    next_at INTEGER,
    github_head TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX responsibilities_due ON responsibilities(next_at) WHERE paused=0 AND next_at IS NOT NULL;

CREATE TABLE responsibility_runs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    responsibility_id TEXT NOT NULL REFERENCES responsibilities(id),
    trigger_key TEXT NOT NULL,
    cause TEXT NOT NULL,
    source_url TEXT,
    run_id TEXT REFERENCES runs(id),
    error TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(responsibility_id, trigger_key)
);
CREATE INDEX responsibility_runs_recent ON responsibility_runs(responsibility_id,seq DESC);

CREATE TABLE work_memories (
    id TEXT PRIMARY KEY,
    request_key TEXT NOT NULL UNIQUE,
    create_hash TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id),
    responsibility_id TEXT REFERENCES responsibilities(id),
    source TEXT NOT NULL,
    source_chat_id TEXT REFERENCES chats(id),
    source_run_id TEXT REFERENCES runs(id),
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX work_memories_scope ON work_memories(responsibility_id,project_id,updated_at DESC);
CREATE INDEX messages_run_result ON messages(run_id,seq DESC) WHERE run_id IS NOT NULL;
