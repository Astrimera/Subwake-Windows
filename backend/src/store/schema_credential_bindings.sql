-- An immutable receipt ties a run to one responsibility. A later task follow-up
-- can change the supervisor without retroactively changing an older run's grant.
CREATE TABLE responsibility_run_context (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    responsibility_id TEXT NOT NULL REFERENCES responsibilities(id) ON DELETE CASCADE
) WITHOUT ROWID;
INSERT OR IGNORE INTO responsibility_run_context
    SELECT run_id,responsibility_id FROM responsibility_runs WHERE run_id IS NOT NULL;
CREATE TRIGGER responsibility_context_on_delivery AFTER INSERT ON responsibility_runs
WHEN NEW.run_id IS NOT NULL BEGIN
    INSERT OR IGNORE INTO responsibility_run_context VALUES(NEW.run_id,NEW.responsibility_id);
END;
CREATE TRIGGER responsibility_context_on_delegation AFTER INSERT ON runs
WHEN NEW.task_id IS NOT NULL BEGIN
    INSERT INTO responsibility_run_context
    SELECT NEW.id,ctx.responsibility_id FROM tasks t JOIN runs parent ON parent.id=t.supervisor_run_id
      JOIN responsibility_run_context ctx ON ctx.run_id=parent.id
      JOIN chats child ON child.id=NEW.chat_id
    WHERE t.id=NEW.task_id AND child.id=t.target_chat_id AND parent.chat_id=t.source_chat_id;
END;

-- Resolve legacy short names only when the original project selects one record.
-- An ambiguous or missing name remains visible in the editor for manual rebinding.
UPDATE responsibilities AS work SET plan=json_set(plan,'$.credential_ids',json((
    SELECT json_group_array(id) FROM (
        SELECT min(c.id) AS id FROM agent_credentials c
        WHERE c.scope_chat_id IS NULL AND (c.project_id IS NULL OR c.project_id=work.project_id)
          AND c.cred_key IN (SELECT value FROM json_each(work.plan,'$.credential_keys'))
        GROUP BY c.cred_key HAVING count(*)=1
    )
))) WHERE json_array_length(plan,'$.credential_keys')>0;
