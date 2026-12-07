-- Schema v17:
-- 1. P1: Mark isolated background responsibility execution chats without recreating `chats`.
-- 2. P2: Episodic conversation slices (`personal_episodes`) + FTS5 index for `top` hybrid recall
--        and Sleep-Time ("Dreaming") memory consolidation.

ALTER TABLE chats ADD COLUMN is_responsibility INTEGER NOT NULL DEFAULT 0 CHECK (is_responsibility IN (0, 1));
CREATE INDEX IF NOT EXISTS chats_is_responsibility ON chats(is_responsibility, archived, updated_at);

-- Tag any pre-existing dedicated responsibility chats (leaving `top` untouched).
UPDATE chats
SET is_responsibility = 1
WHERE id IN (SELECT chat_id FROM responsibilities WHERE chat_id <> 'top')
  AND kind = 'standalone';

CREATE TABLE IF NOT EXISTS personal_episodes (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    entities TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
    seq_start INTEGER NOT NULL,
    seq_end INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS personal_episodes_chat_seq ON personal_episodes(chat_id, seq_end DESC);
CREATE INDEX IF NOT EXISTS personal_episodes_chat_status ON personal_episodes(chat_id, status, updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS personal_episodes_fts USING fts5(
    episode_id UNINDEXED,
    topic,
    entities,
    summary,
    tokenize='unicode61'
);
