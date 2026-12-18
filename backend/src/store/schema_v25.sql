-- Rebuild the three v24 tables to extend their CHECK constraints. Keep
-- outstanding timers, historical receipts, delivery IDs and popup claims.
ALTER TABLE commitment_deliveries RENAME TO deliveries_v24;
ALTER TABLE commitment_links RENAME TO links_v24;
ALTER TABLE commitments RENAME TO commitments_v24;

CREATE TABLE commitments (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'reminder' CHECK(kind IN ('reminder','work','recurring')),
    owner_chat_id TEXT NOT NULL DEFAULT 'top' CHECK(owner_chat_id='top'),
    origin_input_seq INTEGER NOT NULL,
    origin_message_seq INTEGER NOT NULL,
    part_key TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('waiting','posted','active','needs_user','done','closed','expired','paused')),
    rev INTEGER NOT NULL DEFAULT 1,
    change_seq INTEGER NOT NULL DEFAULT 1,
    muted INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL DEFAULT 0,
    offset_minutes INTEGER,
    source_removed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    scope_id TEXT,
    criteria TEXT NOT NULL DEFAULT '',
    criteria_mode TEXT NOT NULL DEFAULT 'verified',
    notify_policy TEXT NOT NULL DEFAULT 'changes',
    valid_until INTEGER,
    parent_id TEXT REFERENCES commitments(id),
    sealed INTEGER NOT NULL DEFAULT 0,
    required_count INTEGER NOT NULL DEFAULT 0,
    responsibility_id TEXT,
    cycle_key TEXT NOT NULL DEFAULT 'once',
    summary TEXT NOT NULL DEFAULT '',
    revision_source INTEGER,
    last_fingerprint TEXT NOT NULL DEFAULT '',
    UNIQUE(origin_input_seq,part_key)
);

CREATE TABLE commitment_links (
    cid TEXT NOT NULL REFERENCES commitments(id),
    bound_rev INTEGER NOT NULL,
    change_seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    followup_id TEXT UNIQUE REFERENCES responsibility_followups(id),
    source_input_seq INTEGER,
    request_id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    cycle_key TEXT NOT NULL DEFAULT 'once',
    dispatch_id TEXT,
    required INTEGER NOT NULL DEFAULT 0,
    current INTEGER NOT NULL DEFAULT 1,
    call_id TEXT,
    target_input_seq INTEGER,
    target_chat_id TEXT,
    target_run_id TEXT,
    task_id TEXT,
    evidence_kind TEXT,
    evidence_id TEXT,
    observed_at INTEGER,
    verdict TEXT,
    version TEXT,
    summary TEXT NOT NULL DEFAULT ''
);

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
    kind TEXT NOT NULL DEFAULT 'reminder',
    payload TEXT NOT NULL DEFAULT '{}',
    UNIQUE(cid,change_seq),
    UNIQUE(cid,milestone_key)
);

INSERT INTO commitments(id,kind,owner_chat_id,origin_input_seq,origin_message_seq,
    part_key,title,state,rev,change_seq,muted,due_at,offset_minutes,source_removed,created_at,updated_at)
    SELECT * FROM commitments_v24;
INSERT INTO commitment_links(cid,bound_rev,change_seq,role,followup_id,source_input_seq,request_id,
    request_hash,result,created_at) SELECT * FROM links_v24;
INSERT INTO commitment_deliveries(seq,cid,bound_rev,change_seq,milestone_key,title,muted,due_at,
    visible_at,acked_at,popup_claimed_at,superseded_at) SELECT * FROM deliveries_v24;

-- A desktop may already have consumed a higher cursor than any remaining row.
-- Never reuse such a cursor, including when the old table is empty.
INSERT INTO sqlite_sequence(name,seq)
    SELECT 'commitment_deliveries',seq FROM sqlite_sequence WHERE name='deliveries_v24'
    AND NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='commitment_deliveries');
UPDATE sqlite_sequence SET seq=MAX(seq,COALESCE(
    (SELECT seq FROM sqlite_sequence WHERE name='deliveries_v24'),0))
    WHERE name='commitment_deliveries';

DROP TABLE deliveries_v24;
DROP TABLE links_v24;
DROP TABLE commitments_v24;

CREATE INDEX commitments_recent ON commitments(updated_at DESC,id);
CREATE INDEX commitments_state ON commitments(state,due_at);
CREATE INDEX commitments_deadlines ON commitments(valid_until) WHERE kind='work' AND valid_until IS NOT NULL;
CREATE INDEX commitments_recurring ON commitments(responsibility_id) WHERE kind='recurring';
CREATE INDEX commitment_links_versions ON commitment_links(cid,bound_rev,change_seq);
CREATE UNIQUE INDEX commitment_links_timers ON commitment_links(cid,bound_rev) WHERE followup_id IS NOT NULL;
CREATE INDEX commitment_links_sources ON commitment_links(source_input_seq) WHERE source_input_seq IS NOT NULL;
CREATE UNIQUE INDEX commitment_dispatches ON commitment_links(cid,bound_rev,cycle_key,dispatch_id)
    WHERE current=1 AND dispatch_id IS NOT NULL;
CREATE INDEX commitment_target_runs ON commitment_links(target_run_id,target_input_seq) WHERE target_run_id IS NOT NULL;
CREATE INDEX commitment_calls ON commitment_links(call_id) WHERE call_id IS NOT NULL;
CREATE INDEX commitment_tasks ON commitment_links(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX commitment_checks ON commitment_links(cid,bound_rev) WHERE role='recheck' AND current=1;
CREATE INDEX commitment_deliveries_unread ON commitment_deliveries(seq)
    WHERE acked_at IS NULL AND superseded_at IS NULL;

-- A desktop can hold a version of an active item for which no notification
-- was ever posted. Preserve just enough to resolve that card after a silent
-- observation moves the live version forward. This is not a dispatch or a
-- grant. No source body or file contents are copied into the receipt.
CREATE TRIGGER commitment_snapshot BEFORE UPDATE OF change_seq ON commitments
WHEN OLD.kind IN ('work','recurring') AND OLD.source_removed=0 AND NEW.source_removed=0
    AND NEW.change_seq>OLD.change_seq
    AND NOT EXISTS (SELECT 1 FROM commitment_links l WHERE l.cid=OLD.id
        AND l.bound_rev=OLD.rev AND l.change_seq=OLD.change_seq
        AND l.role IN ('create','revise','stop','mute','unmute','snapshot'))
BEGIN
    INSERT INTO commitment_links
        (cid,bound_rev,change_seq,cycle_key,role,request_id,result,current,created_at)
    VALUES (OLD.id,OLD.rev,OLD.change_seq,OLD.cycle_key,'snapshot',lower(hex(randomblob(16))),
        json_object('title',OLD.title,'criteria',OLD.criteria,'due_at',OLD.due_at,
                    'state',OLD.state,'muted',json(OLD.muted),'summary',OLD.summary),
        0,OLD.updated_at);
END;
