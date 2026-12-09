ALTER TABLE projects ADD COLUMN manager_chat_id TEXT REFERENCES chats(id);

UPDATE projects SET manager_chat_id=(
    SELECT c.id FROM chats c
    WHERE c.project_id=projects.id AND c.kind='project' AND c.mode='workspace' AND c.archived=0
        AND NOT EXISTS(SELECT 1 FROM responsibilities w WHERE w.chat_id=c.id)
        AND json_extract(c.settings,'$.permission_ceiling') IS NULL
    ORDER BY EXISTS(SELECT 1 FROM runs r WHERE r.chat_id=c.id AND r.state NOT IN ('succeeded','failed','cancelled')) DESC,
        EXISTS(SELECT 1 FROM tasks t WHERE t.target_chat_id=c.id AND t.source_chat_id='top' AND t.state IN ('open','review')) DESC,
        c.pinned DESC,c.updated_at DESC,c.id
    LIMIT 1
);
