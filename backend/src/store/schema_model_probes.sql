CREATE TABLE model_connection_probes (
    model_id TEXT PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
    active_probe TEXT,
    binding TEXT,
    ok INTEGER,
    checked_at INTEGER
) WITHOUT ROWID;
