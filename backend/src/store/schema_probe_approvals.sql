CREATE TABLE responsibility_probe_slots (
    responsibility_id TEXT PRIMARY KEY REFERENCES responsibilities(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','approved','skipped','running')),
    checked_at INTEGER NOT NULL
);
