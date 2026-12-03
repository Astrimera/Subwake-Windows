ALTER TABLE responsibility_runs ADD COLUMN replay_input TEXT;

-- Retain the notice that started the recorded run, excluding later steering inputs.
UPDATE responsibility_runs
SET replay_input = (
    SELECT json_extract(i.item, '$.text')
    FROM runs r JOIN inputs i ON i.run_id = r.id AND i.request_key = r.request_key
    WHERE r.id = responsibility_runs.run_id AND i.user_authored = 0
      AND json_extract(i.item, '$.type') = 'notice'
)
WHERE run_id IS NOT NULL;
