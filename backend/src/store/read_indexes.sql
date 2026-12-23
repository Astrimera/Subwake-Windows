-- Keep the partial predicates identical to find_chats so SQLite can count
-- unread messages without decoding tool payloads or provider history.
CREATE INDEX IF NOT EXISTS messages_unread ON messages(chat_id,seq,run_id)
WHERE json_valid(item)
  AND json_extract(item,'$.type') IN ('assistant','notice')
  AND COALESCE(json_extract(item,'$.text'),'') <> '';

CREATE INDEX IF NOT EXISTS messages_with_text ON messages(chat_id,seq)
WHERE json_valid(item)
  AND json_extract(item,'$.type') IN ('user','assistant','notice')
  AND COALESCE(json_extract(item,'$.text'),'') <> '';

CREATE INDEX IF NOT EXISTS delegation_reports_task_seq ON delegation_reports(task_id,seq);

-- The scheduler only needs pending wait edges. Completed tools can outnumber
-- live waits by orders of magnitude in a long-running workspace.
CREATE INDEX IF NOT EXISTS calls_waiting_tasks ON calls(run_id,wait_task)
WHERE state='waiting';

-- Focus on user turns without parsing older tool payloads on every step.
-- The same partial index serves both earlier corrections in the active run
-- and the latest visible user turn outside it, including attachment-only input.
CREATE INDEX IF NOT EXISTS messages_user_turns ON messages(chat_id,seq,run_id)
WHERE json_valid(item) AND json_extract(item,'$.type')='user';
