-- Kept separate from private chats, runs, tool approvals and the private QQ outbox.
CREATE TABLE IF NOT EXISTS qq_group_agents (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    group_id TEXT NOT NULL,
    label TEXT NOT NULL,
    instructions TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL,
    trigger_mode TEXT NOT NULL CHECK (trigger_mode IN ('mention','all')),
    members TEXT NOT NULL,
    memory TEXT NOT NULL DEFAULT '',
    plan TEXT NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    UNIQUE (account, group_id)
);

CREATE TABLE IF NOT EXISTS qq_group_turns (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES qq_group_agents(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    nickname TEXT NOT NULL,
    text TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued','running','sending','sent','failed','cancelled','uncertain')),
    model TEXT,
    reply TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (agent_id, message_id)
);
CREATE INDEX IF NOT EXISTS qq_group_history ON qq_group_turns(agent_id,seq);
CREATE INDEX IF NOT EXISTS qq_group_queue ON qq_group_turns(state,seq)
    WHERE state IN ('queued','running','sending');

-- Ordinary messages stay out of the reply queue. NULL until a mention pins
-- the batch in the same transaction that queues the turn.
CREATE TABLE IF NOT EXISTS qq_group_context (
    seq INTEGER PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES qq_group_agents(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    turn_seq INTEGER REFERENCES qq_group_turns(seq) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (agent_id, message_id)
);
CREATE INDEX IF NOT EXISTS qq_group_context_window ON qq_group_context(agent_id,turn_seq,seq);
CREATE INDEX IF NOT EXISTS qq_group_context_turn ON qq_group_context(turn_seq);
