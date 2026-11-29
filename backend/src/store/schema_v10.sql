-- Rebuild the parent and its two referencing tables with foreign keys enabled.
CREATE TABLE responsibilities_v10 (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id),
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
INSERT INTO responsibilities_v10
SELECT id,project_id,chat_id,create_key,create_hash,plan,paused,revision,next_at,
       github_head,last_error,created_at,updated_at FROM responsibilities;

CREATE TABLE responsibility_runs_v10 (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    responsibility_id TEXT NOT NULL REFERENCES responsibilities_v10(id),
    trigger_key TEXT NOT NULL,
    cause TEXT NOT NULL,
    source_url TEXT,
    run_id TEXT REFERENCES runs(id),
    error TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(responsibility_id, trigger_key)
);
INSERT INTO responsibility_runs_v10
SELECT seq,responsibility_id,trigger_key,cause,source_url,run_id,error,created_at
FROM responsibility_runs;
DELETE FROM sqlite_sequence WHERE name='responsibility_runs_v10';
INSERT INTO sqlite_sequence(name,seq)
SELECT 'responsibility_runs_v10',seq FROM sqlite_sequence WHERE name='responsibility_runs';

CREATE TABLE work_memories_v10 (
    id TEXT PRIMARY KEY,
    request_key TEXT NOT NULL UNIQUE,
    create_hash TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id),
    responsibility_id TEXT REFERENCES responsibilities_v10(id),
    source TEXT NOT NULL,
    source_chat_id TEXT REFERENCES chats(id),
    source_run_id TEXT REFERENCES runs(id),
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    scope_chat_id TEXT REFERENCES chats(id),
    agent_key TEXT
);
INSERT INTO work_memories_v10
SELECT id,request_key,create_hash,kind,text,project_id,responsibility_id,source,
       source_chat_id,source_run_id,expires_at,created_at,updated_at,scope_chat_id,agent_key
FROM work_memories;

DROP TABLE work_memories;
DROP TABLE responsibility_runs;
DROP TABLE responsibilities;
ALTER TABLE responsibilities_v10 RENAME TO responsibilities;
ALTER TABLE responsibility_runs_v10 RENAME TO responsibility_runs;
ALTER TABLE work_memories_v10 RENAME TO work_memories;

CREATE INDEX responsibilities_due ON responsibilities(next_at) WHERE paused=0 AND next_at IS NOT NULL;
CREATE INDEX responsibility_runs_recent ON responsibility_runs(responsibility_id,seq DESC);
CREATE INDEX work_memories_scope ON work_memories(responsibility_id,project_id,updated_at DESC);
CREATE INDEX work_memories_chat ON work_memories(scope_chat_id,updated_at DESC);
CREATE UNIQUE INDEX work_memories_agent_key
    ON work_memories(COALESCE(scope_chat_id,''),COALESCE(project_id,''),agent_key)
    WHERE agent_key IS NOT NULL;
