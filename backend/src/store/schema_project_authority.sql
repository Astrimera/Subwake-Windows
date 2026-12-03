ALTER TABLE projects ADD COLUMN workspace_trusted INTEGER NOT NULL DEFAULT 1 CHECK (workspace_trusted IN (0, 1));

-- Previous coordinator registrations did not require a user grant. Retain their
-- IDs, chats and tasks, but require the directory to be confirmed before reuse.
UPDATE projects SET workspace_trusted = 0 WHERE id IN (
    SELECT json_extract(data, '$.project_id') FROM events
    WHERE kind = 'project.saved' AND run_id IS NOT NULL
);
