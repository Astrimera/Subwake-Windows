ALTER TABLE work_memories ADD COLUMN scope_chat_id TEXT REFERENCES chats(id);
ALTER TABLE work_memories ADD COLUMN agent_key TEXT;
CREATE INDEX work_memories_chat ON work_memories(scope_chat_id,updated_at DESC);
CREATE UNIQUE INDEX work_memories_agent_key
    ON work_memories(COALESCE(scope_chat_id,''),COALESCE(project_id,''),agent_key)
    WHERE agent_key IS NOT NULL;
