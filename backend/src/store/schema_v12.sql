CREATE TABLE IF NOT EXISTS qq_bridge_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    auto_start INTEGER NOT NULL DEFAULT 1,
    auto_launch_napcat INTEGER NOT NULL DEFAULT 0,
    forward_approvals INTEGER NOT NULL DEFAULT 1,
    sync_all_replies INTEGER NOT NULL DEFAULT 1,
    qq_account TEXT NOT NULL DEFAULT '',
    allowed_users TEXT NOT NULL DEFAULT '[]',
    onebot_url TEXT NOT NULL DEFAULT 'http://127.0.0.1:13001',
    listen_port INTEGER NOT NULL DEFAULT 13002,
    napcat_dir TEXT NOT NULL DEFAULT '',
    send_roots TEXT NOT NULL DEFAULT '[]',
    onebot_token_blob BLOB,
    event_secret_blob BLOB,
    max_attachments INTEGER NOT NULL DEFAULT 10,
    max_attachment_mb INTEGER NOT NULL DEFAULT 50,
    updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS qq_bridge_incoming (
    dedup_key TEXT PRIMARY KEY,
    qq_user TEXT NOT NULL,
    message_id TEXT,
    text_preview TEXT NOT NULL DEFAULT '',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    action TEXT NOT NULL DEFAULT 'chat',
    run_id TEXT,
    status TEXT NOT NULL DEFAULT 'received',
    error TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS qq_bridge_incoming_created_idx
    ON qq_bridge_incoming(created_at DESC);

CREATE TABLE IF NOT EXISTS qq_bridge_outgoing (
    id TEXT PRIMARY KEY,
    dedup_key TEXT UNIQUE NOT NULL,
    qq_user TEXT NOT NULL,
    kind TEXT NOT NULL,
    text_content TEXT,
    file_path TEXT,
    display_name TEXT,
    source_seq INTEGER,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    remote_message_id TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS qq_bridge_outgoing_status_idx
    ON qq_bridge_outgoing(status, created_at);

CREATE TABLE IF NOT EXISTS qq_bridge_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
