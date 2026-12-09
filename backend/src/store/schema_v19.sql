-- Schema v19: Memory & Dreaming integrity upgrades
-- 1. Include responsibility_id in `work_memories_agent_key` so different
--    responsibilities using the same agent_key never overwrite each other.
-- 2. Mechanical AFTER DELETE triggers keeping `work_memories_fts` and
--    `personal_episodes_fts` 100% orphan-free across direct deletes & cascades.
-- 3. Purge any pre-existing orphaned FTS5 rows immediately.

DROP INDEX IF EXISTS work_memories_agent_key;
CREATE UNIQUE INDEX work_memories_agent_key
    ON work_memories(
        COALESCE(scope_chat_id, ''),
        COALESCE(project_id, ''),
        COALESCE(responsibility_id, ''),
        agent_key
    )
    WHERE agent_key IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS work_memories_fts_ad
AFTER DELETE ON work_memories
BEGIN
    DELETE FROM work_memories_fts WHERE memory_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS personal_episodes_fts_ad
AFTER DELETE ON personal_episodes
BEGIN
    DELETE FROM personal_episodes_fts WHERE episode_id = old.id;
END;

DELETE FROM work_memories_fts
WHERE memory_id NOT IN (SELECT id FROM work_memories);

DELETE FROM personal_episodes_fts
WHERE episode_id NOT IN (SELECT id FROM personal_episodes);
