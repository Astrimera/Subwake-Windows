ALTER TABLE tasks ADD COLUMN supervisor_run_id TEXT REFERENCES runs(id);
UPDATE tasks AS task
   SET supervisor_run_id = (
        SELECT r.id FROM calls c JOIN runs r ON c.run_id=r.id
        WHERE c.id=substr(task.request_key,6)
          AND r.chat_id=task.source_chat_id AND r.task_id IS task.parent_task_id
   )
   WHERE task.request_key LIKE 'tool:%';
CREATE INDEX tasks_supervisor ON tasks(supervisor_run_id);

ALTER TABLE runs ADD COLUMN awaiting_reports INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN turn_start_step INTEGER NOT NULL DEFAULT 0;
UPDATE runs SET awaiting_reports=1 WHERE state='waiting_workers';

DROP INDEX runs_chat_owner;
CREATE UNIQUE INDEX runs_chat_owner ON runs(chat_id)
    WHERE started_at IS NOT NULL AND awaiting_reports=0
      AND state NOT IN ('succeeded','failed','cancelled');

CREATE TABLE delegation_reports (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    child_run_id TEXT NOT NULL REFERENCES runs(id),
    report_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('progress','result','blocked','failed','cancelled')),
    detail TEXT NOT NULL,
    wake_run_id TEXT REFERENCES runs(id),
    delivered_at INTEGER,
    retry_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(child_run_id, report_key)
);
CREATE INDEX delegation_reports_inbox ON delegation_reports(retry_at,seq)
    WHERE delivered_at IS NULL;
CREATE INDEX delegation_reports_wake ON delegation_reports(wake_run_id)
    WHERE wake_run_id IS NOT NULL;
