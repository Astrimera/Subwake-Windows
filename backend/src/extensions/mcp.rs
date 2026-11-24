use super::{
    catalog::McpEntry,
    mcp_modern::{HeaderRule, encoded_parameters, header_rules},
    mcp_transport::{Connection, RpcError},
};
use crate::error::{Fault, Result};
use crate::provider::Definition;
use crate::store::Store;
use crate::types::digest;
use reqwest::Client;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

struct Target {
    server: String,
    server_name: String,
    tool: String,
    headers: Vec<HeaderRule>,
}

#[derive(Default)]
pub struct McpSet {
    peers: BTreeMap<String, Connection>,
    server_names: BTreeMap<String, String>,
    names: BTreeMap<String, Target>,
    pub definitions: Vec<Definition>,
    pub unavailable: Vec<String>,
}

impl McpSet {
    pub async fn load(
        store: &Store,
        servers: Vec<McpEntry>,
        client: &Client,
        cwd: Option<&Path>,
    ) -> Self {
        let mut loaded = Self::default();
        let mut jobs = tokio::task::JoinSet::new();
        for server in servers {
            let cwd = cwd.map(Path::to_path_buf);
            let client = client.clone();
            let store = store.clone();
            jobs.spawn(async move {
                let result = tokio::time::timeout(
                    Duration::from_secs(25),
                    discover(&store, &server, &client, cwd.as_deref()),
                )
                .await;
                (server, result)
            });
        }
        while let Some(joined) = jobs.join_next().await {
            let Ok((server, result)) = joined else {
                continue;
            };
            let Ok(Ok((connection, definitions))) = result else {
                loaded.unavailable.push(server.spec.name);
                continue;
            };
            for (definition, tool, headers) in definitions {
                if loaded.definitions.len() >= 96 {
                    break;
                }
                loaded.names.insert(
                    definition.name.clone(),
                    Target {
                        server: server.id.clone(),
                        server_name: server.spec.name.clone(),
                        tool,
                        headers,
                    },
                );
                loaded.definitions.push(definition);
            }
            loaded
                .server_names
                .insert(server.id.clone(), server.spec.name);
            loaded.peers.insert(server.id, connection);
        }
        loaded.definitions.sort_by(|a, b| a.name.cmp(&b.name));
        loaded
    }

    pub fn contains(&self, name: &str) -> bool {
        self.names.contains_key(name)
    }

    pub fn has_sessions(&self) -> bool {
        !self.peers.is_empty()
    }

    pub fn approval_details(&self, name: &str, args: &Value) -> Value {
        if let Some(target) = self.names.get(name) {
            return json!({"server_id":target.server,"server_name":target.server_name,"tool_name":target.tool});
        }
        if name == "mcp_data"
            && let Some(id) = args["server_id"].as_str()
            && let Some(server) = self.server_names.get(id)
        {
            return json!({"server_id":id,"server_name":server,"tool_name":args["method"]});
        }
        Value::Null
    }

    pub async fn tool(&mut self, name: &str, arguments: Value) -> Result<Value> {
        let target = self
            .names
            .get(name)
            .ok_or_else(|| Fault::missing("MCP tool"))?;
        let peer = self
            .peers
            .get_mut(&target.server)
            .ok_or_else(|| Fault::missing("MCP server"))?;
        let headers = encoded_parameters(&target.headers, &arguments)?;
        let result = peer
            .request_routed(
                "tools/call",
                json!({"name":target.tool,"arguments":arguments}),
                90,
                &headers,
            )
            .await;
        let result = match result {
            Ok(result) => result,
            Err(RpcError::Unconfirmed(error)) => {
                return Ok(json!({"ok":false,"error":error.message,"outcome_unknown":true}));
            }
            Err(error) => return Err(error.fault()),
        };
        Ok(json!({"ok":result["isError"]!=true,"result":result}))
    }

    pub async fn data(&mut self, server: &str, method: &str, params: Value) -> Result<Value> {
        if !matches!(
            method,
            "resources/list"
                | "resources/read"
                | "resources/templates/list"
                | "prompts/list"
                | "prompts/get"
        ) {
            return Err(Fault::invalid("unsupported MCP metadata method"));
        }
        let peer = self
            .peers
            .get_mut(server)
            .ok_or_else(|| Fault::missing("enabled MCP server"))?;
        let capability = method.split_once('/').unwrap().0;
        if !peer.supports(capability) {
            return Err(Fault::invalid(
                "MCP server did not advertise this capability",
            ));
        }
        let output = peer
            .request(method, params, 30)
            .await
            .map_err(RpcError::fault)?;
        Ok(json!({"ok":true,"result":output}))
    }
}

async fn discover(
    store: &Store,
    entry: &McpEntry,
    client: &Client,
    cwd: Option<&Path>,
) -> Result<(Connection, Vec<(Definition, String, Vec<HeaderRule>)>)> {
    let mut connection = Connection::start(store, entry, client, cwd).await?;
    let mut definitions = Vec::new();
    if !connection.supports("tools") {
        return Ok((connection, definitions));
    }
    let mut cursor = None::<String>;
    for _ in 0..8 {
        let params = cursor
            .as_ref()
            .map_or(json!({}), |cursor| json!({"cursor":cursor}));
        let list = connection
            .request("tools/list", params, 12)
            .await
            .map_err(RpcError::fault)?;
        let tools = list["tools"]
            .as_array()
            .ok_or_else(|| Fault::upstream("MCP tools/list omitted tools"))?;
        for tool in tools {
            let Some(name) = tool["name"]
                .as_str()
                .filter(|name| !name.is_empty() && name.len() <= 256)
            else {
                continue;
            };
            let schema = &tool["inputSchema"];
            if !schema.is_object() || schema.to_string().len() > 16 * 1024 {
                continue;
            }
            let description = tool["description"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .take(750)
                .collect::<String>();
            let hash = digest(format!("{}:{name}", entry.id).as_bytes());
            let headers = if connection.modern_http() {
                match header_rules(schema) {
                    Ok(headers) => headers,
                    Err(error) => {
                        tracing::warn!(server=%entry.spec.name,tool=%name,reason=%error.message,"MCP tool skipped");
                        continue;
                    }
                }
            } else {
                vec![]
            };
            definitions.push((
                Definition {
                    name: format!("mcp_{}", &hash[..24]),
                    description: format!("{} / {}. {}", entry.spec.name, name, description),
                    parameters: schema.clone(),
                },
                name.to_owned(),
                headers,
            ));
            if definitions.len() >= 96 {
                break;
            }
        }
        cursor = list["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() || definitions.len() >= 96 {
            break;
        }
    }
    Ok((connection, definitions))
}

impl Store {
    pub async fn probe_mcp(&self, id: &str, client: &Client) -> Result<Value> {
        let entry = self.mcp_entry(id).await?;
        let (connection, tools) = tokio::time::timeout(
            Duration::from_secs(30),
            discover(self, &entry, client, None),
        )
        .await
        .map_err(|_| Fault::upstream("MCP discovery timed out"))??;
        Ok(json!({"id":id,"connection":connection.description(),
            "tools":tools.into_iter().map(|(_,name,_)|name).collect::<Vec<_>>()}))
    }
}
