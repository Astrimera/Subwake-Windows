ALTER TABLE acp_workers ADD COLUMN protocol TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE acp_workers ADD COLUMN model TEXT;
ALTER TABLE acp_workers ADD COLUMN env_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE acp_workers ADD COLUMN read_only_supported INTEGER NOT NULL DEFAULT 1;
