CREATE TABLE agent_credentials (
    id TEXT PRIMARY KEY,
    cred_key TEXT NOT NULL,
    label TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'login'
        CHECK (kind IN ('login','api_token','cookie','env','other')),
    service_url TEXT,
    username TEXT,
    secret_blob BLOB,
    notes TEXT NOT NULL DEFAULT '',
    project_id TEXT REFERENCES projects(id),
    scope_chat_id TEXT REFERENCES chats(id),
    source TEXT NOT NULL,
    source_chat_id TEXT REFERENCES chats(id),
    source_run_id TEXT REFERENCES runs(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_used_at INTEGER
);
CREATE INDEX agent_credentials_scope
    ON agent_credentials(project_id, scope_chat_id, updated_at DESC);
CREATE UNIQUE INDEX agent_credentials_unique_key
    ON agent_credentials(COALESCE(scope_chat_id,''), COALESCE(project_id,''), cred_key);

ALTER TABLE chatgpt_accounts ADD COLUMN is_active INTEGER NOT NULL DEFAULT 0;
UPDATE chatgpt_accounts
   SET is_active = 1
 WHERE id = (
    SELECT id FROM chatgpt_accounts ORDER BY updated_at DESC, id DESC LIMIT 1
 );
CREATE INDEX chatgpt_accounts_active
    ON chatgpt_accounts(is_active DESC, updated_at DESC);
