-- Attach an execution to the exact dispatch that claimed it. The provider may
-- reuse call IDs and the same run may receive more inputs after the claim.
ALTER TABLE calls ADD COLUMN work_link TEXT;
ALTER TABLE calls ADD COLUMN work_started_at INTEGER;
ALTER TABLE calls ADD COLUMN work_attempt INTEGER NOT NULL DEFAULT 0;
CREATE INDEX calls_work_link ON calls(work_link) WHERE work_link IS NOT NULL;
CREATE INDEX pending_card_edits ON inputs(json_extract(commitment_ref,'$.cid'))
    WHERE commitment_ref IS NOT NULL AND rewound=0 AND user_authored=1;
