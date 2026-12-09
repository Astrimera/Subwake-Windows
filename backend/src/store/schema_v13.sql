-- Rebuild responsibilities (dropping UNIQUE on chat_id so multiple responsibilities route directly to 'top')
-- along with its two referencing tables while foreign_keys remain enabled.
CREATE TABLE responsibilities_v13 (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id),
    chat_id TEXT NOT NULL REFERENCES chats(id),
    create_key TEXT NOT NULL UNIQUE,
    create_hash TEXT NOT NULL,
    plan TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    next_at INTEGER,
    github_head TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    probe_fingerprint TEXT,
    limited_until INTEGER,
    pending_events TEXT,
    webhook_secret_blob BLOB
);
INSERT INTO responsibilities_v13
SELECT id,project_id,chat_id,create_key,create_hash,plan,paused,revision,next_at,
       github_head,last_error,created_at,updated_at,NULL,NULL,NULL,NULL
FROM responsibilities;

CREATE TABLE responsibility_runs_v13 (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    responsibility_id TEXT NOT NULL REFERENCES responsibilities_v13(id),
    trigger_key TEXT NOT NULL,
    cause TEXT NOT NULL,
    source_url TEXT,
    run_id TEXT REFERENCES runs(id),
    error TEXT,
    created_at INTEGER NOT NULL,
    hop_count INTEGER NOT NULL DEFAULT 0,
    silent INTEGER NOT NULL DEFAULT 0,
    payload_summary TEXT,
    UNIQUE(responsibility_id, trigger_key)
);
INSERT INTO responsibility_runs_v13
SELECT seq,responsibility_id,trigger_key,cause,source_url,run_id,error,created_at,0,0,NULL
FROM responsibility_runs;
DELETE FROM sqlite_sequence WHERE name='responsibility_runs_v13';
INSERT INTO sqlite_sequence(name,seq)
SELECT 'responsibility_runs_v13',seq FROM sqlite_sequence WHERE name='responsibility_runs';

CREATE TABLE work_memories_v13 (
    id TEXT PRIMARY KEY,
    request_key TEXT NOT NULL UNIQUE,
    create_hash TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id),
    responsibility_id TEXT REFERENCES responsibilities_v13(id),
    source TEXT NOT NULL,
    source_chat_id TEXT REFERENCES chats(id),
    source_run_id TEXT REFERENCES runs(id),
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    scope_chat_id TEXT REFERENCES chats(id),
    agent_key TEXT
);
INSERT INTO work_memories_v13
SELECT id,request_key,create_hash,kind,text,project_id,responsibility_id,source,
       source_chat_id,source_run_id,expires_at,created_at,updated_at,scope_chat_id,agent_key
FROM work_memories;

DROP TABLE work_memories;
DROP TABLE responsibility_runs;
DROP TABLE responsibilities;
ALTER TABLE responsibilities_v13 RENAME TO responsibilities;
ALTER TABLE responsibility_runs_v13 RENAME TO responsibility_runs;
ALTER TABLE work_memories_v13 RENAME TO work_memories;

CREATE INDEX responsibilities_due ON responsibilities(next_at) WHERE paused=0 AND next_at IS NOT NULL;
CREATE INDEX responsibilities_chat ON responsibilities(chat_id);
CREATE INDEX responsibility_runs_recent ON responsibility_runs(responsibility_id,seq DESC);
CREATE INDEX work_memories_scope ON work_memories(responsibility_id,project_id,updated_at DESC);
CREATE INDEX work_memories_chat ON work_memories(scope_chat_id,updated_at DESC);
CREATE UNIQUE INDEX work_memories_agent_key
    ON work_memories(COALESCE(scope_chat_id,''),COALESCE(project_id,''),agent_key)
    WHERE agent_key IS NOT NULL;

ALTER TABLE runs ADD COLUMN hop_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN wakeup_cause TEXT;
ALTER TABLE runs ADD COLUMN silent INTEGER NOT NULL DEFAULT 0;

ALTER TABLE tasks ADD COLUMN verified_commit TEXT;

CREATE TABLE IF NOT EXISTS responsibility_followups (
    id TEXT PRIMARY KEY,
    responsibility_id TEXT,
    chat_id TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    hop_count INTEGER NOT NULL DEFAULT 1,
    created_run_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    fired_run_id TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS responsibility_followups_due_idx
    ON responsibility_followups(status, due_at);

CREATE TABLE IF NOT EXISTS agent_notices (
    id TEXT PRIMARY KEY,
    dedupe_key TEXT UNIQUE,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    about TEXT,
    chat_id TEXT,
    run_id TEXT,
    responsibility_id TEXT,
    acknowledged INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_notices_updated_idx
    ON agent_notices(acknowledged, updated_at DESC);

CREATE TABLE IF NOT EXISTS im_channels (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    endpoint_url TEXT NOT NULL,
    secret_blob BLOB,
    notify_kinds TEXT NOT NULL DEFAULT '["ask","notice"]',
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS review_findings (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    finding_code TEXT NOT NULL,
    severity TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    resolution_note TEXT,
    resolved_commit TEXT,
    round INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(task_id, finding_code)
);
CREATE INDEX IF NOT EXISTS review_findings_task_idx
    ON review_findings(task_id, status);

CREATE TABLE IF NOT EXISTS acp_workers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    command TEXT NOT NULL,
    args_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS acp_sessions (
    task_id TEXT PRIMARY KEY,
    worker_id TEXT NOT NULL,
    external_session_id TEXT NOT NULL,
    last_checkpoint TEXT,
    updated_at INTEGER NOT NULL
);
