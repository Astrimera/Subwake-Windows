CREATE TABLE model_services (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    api_key_env TEXT,
    secret BLOB,
    key_epoch TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
ALTER TABLE models ADD COLUMN service_id TEXT REFERENCES model_services(id) ON DELETE RESTRICT;
CREATE INDEX models_service_id ON models(service_id);
CREATE VIEW model_registry AS
SELECT m.id,m.spec,m.service_id,m.created_at,
       CASE WHEN m.service_id IS NULL THEN m.secret ELSE s.secret END AS secret,
       CASE WHEN m.service_id IS NULL THEN json_extract(m.spec,'$.api_key_env') ELSE s.api_key_env END AS api_key_env,
       COALESCE(s.key_epoch,m.key_epoch) AS key_epoch
FROM models m LEFT JOIN model_services s ON s.id=m.service_id;

CREATE TABLE model_capabilities (
    model_id TEXT PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
    probed TEXT NOT NULL,
    overrides TEXT NOT NULL
);

CREATE TABLE roles (
    id TEXT PRIMARY KEY,
    spec TEXT NOT NULL
);

CREATE TABLE mcp_oauth_tokens (
    server_id TEXT PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
    resource TEXT NOT NULL,
    payload BLOB NOT NULL,
    revision TEXT NOT NULL
);

CREATE TABLE legacy_imports (
    source_key TEXT PRIMARY KEY,
    import_id TEXT NOT NULL
);

CREATE INDEX events_kind_seq ON events(kind,seq);
