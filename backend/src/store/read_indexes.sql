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
