-- Historical rows have no verifiable message linkage. Do not infer ownership
-- or generate fictitious citations from the newest message in an old run.
ALTER TABLE work_memories ADD COLUMN authority TEXT NOT NULL DEFAULT 'legacy'
    CHECK (authority IN ('legacy','manual','direct','agent','dream'));
ALTER TABLE work_memories ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0);
ALTER TABLE work_memories ADD COLUMN source_message_seq INTEGER;
CREATE INDEX work_memories_source ON work_memories(source_message_seq) WHERE source_message_seq IS NOT NULL;
CREATE INDEX work_memories_expiry ON work_memories(expires_at) WHERE expires_at IS NOT NULL;

-- Only the key and its scope survive a forget, never the text or a copy of the
-- user's instruction. Rows remain useful if the original message is restored.
CREATE TABLE work_memory_suppressions (
    chat_scope TEXT NOT NULL,
    project_scope TEXT NOT NULL,
    responsibility_scope TEXT NOT NULL,
    pref_key TEXT NOT NULL,
    cutoff_seq INTEGER NOT NULL,
    PRIMARY KEY (chat_scope,project_scope,responsibility_scope,pref_key)
);
CREATE TABLE work_memory_exclusions (source_message_seq INTEGER PRIMARY KEY);

-- A generation may advance more than once in a write transaction. Readers
-- compare only for equality and independently account for wall-clock expiry.
CREATE TABLE work_memory_state (
    id INTEGER PRIMARY KEY CHECK(id=1),
    generation INTEGER NOT NULL
);
INSERT INTO work_memory_state(id,generation) VALUES(1,1);
CREATE TRIGGER work_memory_created AFTER INSERT ON work_memories BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER work_memory_updated AFTER UPDATE ON work_memories BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER work_memory_deleted AFTER DELETE ON work_memories BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;

-- A stored lookup by title is no longer unambiguous after a rename, new
-- duplicate or pause. Scheduling timestamps alone must not flush the cache.
CREATE TRIGGER memory_project_added AFTER INSERT ON projects BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER memory_project_removed AFTER DELETE ON projects BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER memory_project_changed AFTER UPDATE OF title,workspace_trusted ON projects
WHEN old.title IS NOT new.title OR old.workspace_trusted IS NOT new.workspace_trusted BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER memory_responsibility_added AFTER INSERT ON responsibilities BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER memory_responsibility_removed AFTER DELETE ON responsibilities BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER memory_responsibility_changed AFTER UPDATE OF plan,paused,project_id,chat_id ON responsibilities
WHEN old.plan IS NOT new.plan OR old.paused IS NOT new.paused OR old.project_id IS NOT new.project_id
 OR old.chat_id IS NOT new.chat_id BEGIN
    UPDATE work_memory_state SET generation=generation+1 WHERE id=1;
END;
