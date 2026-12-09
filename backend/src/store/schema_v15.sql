CREATE TABLE IF NOT EXISTS file_snapshots (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL REFERENCES chats(id),
    run_id TEXT NOT NULL REFERENCES runs(id),
    call_id TEXT NOT NULL,
    after_message_seq INTEGER NOT NULL,
    workspace_root TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    action TEXT NOT NULL,
    before_sha256 TEXT,
    after_sha256 TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS file_snapshots_chat_seq ON file_snapshots(chat_id, seq);
CREATE INDEX IF NOT EXISTS file_snapshots_run_seq ON file_snapshots(run_id, seq);

CREATE TABLE IF NOT EXISTS chat_plans (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id),
    run_id TEXT,
    explanation TEXT,
    items TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_worktrees (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id),
    project_root TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    branch_name TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS work_memories_fts USING fts5(
    memory_id UNINDEXED,
    kind,
    text,
    source,
    tokenize='unicode61'
);
INSERT INTO work_memories_fts(memory_id, kind, text, source)
    SELECT id, kind, text, source FROM work_memories;
