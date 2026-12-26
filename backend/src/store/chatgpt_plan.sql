-- Keep new grants separate from every legacy token. Only non-secret display
-- metadata is copied once, so a previous Codex login cannot authorize a request.
CREATE TABLE IF NOT EXISTS chatgpt_plan_profiles (
    id TEXT PRIMARY KEY,
    client_id TEXT UNIQUE,
    subject TEXT,
    email TEXT,
    plan_type TEXT,
    status TEXT NOT NULL CHECK (status IN
      ('legacy', 'pending', 'connected', 'consent', 'reauthorize', 'signed_out')),
    credentials BLOB,
    expires_at INTEGER,
    limited INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 0,
    generation TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS chatgpt_plan_active
    ON chatgpt_plan_profiles(is_active) WHERE is_active = 1;
CREATE TABLE IF NOT EXISTS chatgpt_plan_order (
    model_id TEXT PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
    position INTEGER NOT NULL
);
-- Model IDs are reused across profiles. Preserve the original selection
-- through tool waits and restarts, without putting account details in Run.
CREATE TABLE IF NOT EXISTS chatgpt_plan_runs (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL,
    generation TEXT NOT NULL
);
INSERT OR IGNORE INTO chatgpt_plan_profiles
    (id,email,plan_type,status,is_active,generation,created_at,updated_at)
    SELECT id,email,plan_type,'legacy',
           id=(SELECT id FROM chatgpt_accounts WHERE is_active=1 ORDER BY updated_at DESC,id LIMIT 1),
           lower(hex(randomblob(16))),created_at,updated_at
    FROM chatgpt_accounts
    WHERE NOT EXISTS (SELECT 1 FROM preferences WHERE key='chatgpt_plan_v1');
-- A crash between stopping requests and completing remote revocation must
-- never restore a signed-out session, even as an OAuth login hint.
UPDATE chatgpt_plan_profiles SET credentials=NULL
    WHERE status='signed_out' AND credentials IS NOT NULL;
-- Retain IDs, aliases, context policies, preferences and all chat bindings.
-- Archived catalog entries can be restored by a verified account-specific list.
INSERT OR IGNORE INTO unavailable_subscription_models(model_id,missing_since)
    SELECT id,unixepoch()*1000 FROM models
    WHERE json_extract(spec,'$.auth')='chatgpt'
      AND NOT EXISTS (SELECT 1 FROM preferences WHERE key='chatgpt_plan_v1');
UPDATE models SET key_epoch=lower(hex(randomblob(16))),
    spec=json_set(spec,'$.url','https://api.openai.com/v1','$.wire','responses',
        '$.stream',json('true'),'$.audio_input',json('false'),'$.video_input',json('false'))
    WHERE json_extract(spec,'$.auth')='chatgpt'
      AND NOT EXISTS (SELECT 1 FROM preferences WHERE key='chatgpt_plan_v1');
INSERT OR IGNORE INTO preferences(key,value) VALUES('chatgpt_plan_v1','1');

-- Three measured zero-read, zero-write continuations at most per chat.
-- The key epoch rotates when the selected plan account changes.
CREATE TABLE IF NOT EXISTS chatgpt_plan_cache_streak (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    key_epoch TEXT NOT NULL,
    history_revision INTEGER NOT NULL,
    newest INTEGER NOT NULL,
    prior INTEGER NOT NULL,
    oldest INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
