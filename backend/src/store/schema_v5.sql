CREATE TABLE chatgpt_accounts (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    email TEXT,
    plan_type TEXT,
    user_id TEXT,
    source TEXT NOT NULL CHECK (source IN ('oauth','codex_import')),
    tokens BLOB NOT NULL,
    expires_at INTEGER NOT NULL,
    quota TEXT,
    quota_updated_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
