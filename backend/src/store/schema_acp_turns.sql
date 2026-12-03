ALTER TABLE acp_sessions ADD COLUMN project_id TEXT;
ALTER TABLE acp_sessions ADD COLUMN pending_prompt_hash TEXT;

-- A real CodeY task identifies its project even for sessions saved before v14.
-- Older external task keys carry no verified project information.
UPDATE acp_sessions SET project_id = (
    SELECT c.project_id FROM tasks t JOIN chats c ON c.id = t.target_chat_id
    WHERE t.id = acp_sessions.task_id
);
