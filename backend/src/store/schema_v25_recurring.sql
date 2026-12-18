-- Existing jobs keep their original result route. "stopped" is a local-only
-- subscription that was closed independently of the underlying job.
ALTER TABLE responsibilities ADD COLUMN local_delivery TEXT NOT NULL DEFAULT 'off'
    CHECK(local_delivery IN ('off','changes','each','stopped'));
ALTER TABLE responsibility_runs ADD COLUMN local_cid TEXT;
CREATE INDEX responsibility_runs_local ON responsibility_runs(run_id) WHERE local_cid IS NOT NULL;
CREATE UNIQUE INDEX recurring_live ON commitments(responsibility_id)
    WHERE kind='recurring' AND state<>'closed';
CREATE INDEX recurring_run_links ON commitment_links(target_run_id)
    WHERE role='cycle';
