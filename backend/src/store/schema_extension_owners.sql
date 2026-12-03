CREATE TABLE independent_mcp_servers (
    server_id TEXT PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
    spec TEXT NOT NULL
) WITHOUT ROWID;

INSERT INTO independent_mcp_servers(server_id,spec)
SELECT m.id,m.spec FROM mcp_servers m
WHERE NOT EXISTS (
    SELECT 1 FROM plugins p, json_each(p.spec,'$.mcp_servers') j WHERE j.value=m.id
);
