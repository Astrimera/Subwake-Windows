-- Old rechecks still start model runs. Local reminders are always delivered
-- locally, even if a damaged or stale timer has lost its binding.
ALTER TABLE responsibility_followups ADD COLUMN purpose TEXT NOT NULL DEFAULT 'model_recheck'
    CHECK(purpose IN ('model_recheck','local_reminder'));
ALTER TABLE inputs ADD COLUMN commitment_ref TEXT;

-- Message pointers are historical handles. History deletion invalidates the
-- materialized title and timer in the same transaction instead of refusing
-- deletion or silently reviving a scheduled action on undo.
CREATE TABLE commitments (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'reminder' CHECK(kind='reminder'),
    owner_chat_id TEXT NOT NULL DEFAULT 'top' CHECK(owner_chat_id='top'),
    origin_input_seq INTEGER NOT NULL,
    origin_message_seq INTEGER NOT NULL,
    part_key TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('waiting','posted','closed')),
    rev INTEGER NOT NULL DEFAULT 1,
    change_seq INTEGER NOT NULL DEFAULT 1,
    muted INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL,
    offset_minutes INTEGER,
    source_removed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(origin_input_seq,part_key)
);
CREATE INDEX commitments_recent ON commitments(updated_at DESC, id);
CREATE INDEX commitments_state ON commitments(state,due_at);

-- A reissue (same source + same part, different request ID) points to the
-- original receipt, not another timer. Mute changes do not replace the timer.
CREATE TABLE commitment_links (
    cid TEXT NOT NULL REFERENCES commitments(id),
    bound_rev INTEGER NOT NULL,
    change_seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('create','reschedule','snooze','stop','mute','unmute','replay')),
    followup_id TEXT UNIQUE REFERENCES responsibility_followups(id),
    source_input_seq INTEGER,
    request_id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX commitment_links_versions ON commitment_links(cid,bound_rev,change_seq);
CREATE UNIQUE INDEX commitment_links_timers ON commitment_links(cid,bound_rev) WHERE followup_id IS NOT NULL;
CREATE INDEX commitment_links_sources ON commitment_links(source_input_seq) WHERE source_input_seq IS NOT NULL;

CREATE TABLE commitment_deliveries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    cid TEXT NOT NULL REFERENCES commitments(id),
    bound_rev INTEGER NOT NULL,
    change_seq INTEGER NOT NULL,
    milestone_key TEXT NOT NULL,
    title TEXT NOT NULL,
    muted INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    visible_at INTEGER NOT NULL,
    acked_at INTEGER,
    popup_claimed_at INTEGER,
    superseded_at INTEGER,
    UNIQUE(cid,change_seq),
    UNIQUE(cid,milestone_key)
);
CREATE INDEX commitment_deliveries_unread ON commitment_deliveries(seq)
    WHERE acked_at IS NULL AND superseded_at IS NULL;
