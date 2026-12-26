use super::{
    catalog::McpEntry,
    mcp_modern::{HeaderRule, encoded_parameters, header_rules},
    mcp_transport::{Connection, RpcError, RpcResult},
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

/// MCP servers exposing more than this many tools use deferred/on-demand schema
/// loading (`mcp_search_tools` + `mcp_call`) so large catalogs (e.g. 100+ tools)
/// do not inflate every single prompt prefix by thousands of tokens.
const DIRECT_MCP_TOOL_THRESHOLD: usize = 20;
const MAX_DISCOVERED_TOOLS_PER_SERVER: usize = 256;

struct Target {
    server: String,
    server_name: String,
    tool: String,
    headers: Vec<HeaderRule>,
}

struct DeferredTool {
    server: String,
    server_name: String,
    tool: String,
    description: String,
    parameters: Value,
    headers: Vec<HeaderRule>,
}

#[derive(Default)]
pub struct McpSet {
    peers: BTreeMap<String, Connection>,
    server_names: BTreeMap<String, String>,
    names: BTreeMap<String, Target>,
    deferred: BTreeMap<String, Vec<DeferredTool>>,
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
        let mut discovered = Vec::new();
        while let Some(joined) = jobs.join_next().await {
            let Ok((server, result)) = joined else {
                continue;
            };
            let Ok(Ok((connection, definitions))) = result else {
                loaded.unavailable.push(server.spec.name);
                continue;
            };
            discovered.push((server, connection, definitions));
        }
        // Sort by server ID for deterministic direct vs deferred partitioning.
        discovered.sort_by(|a, b| a.0.id.cmp(&b.0.id));
        for (server, connection, definitions) in discovered {
            let defer_server = definitions.len() > DIRECT_MCP_TOOL_THRESHOLD
                || loaded.definitions.len() + definitions.len() > 96;
            if defer_server {
                let mut entries: Vec<DeferredTool> = definitions
                    .into_iter()
                    .map(|(definition, tool, headers)| DeferredTool {
                        server: server.id.clone(),
                        server_name: server.spec.name.clone(),
                        tool,
                        description: definition.description,
                        parameters: definition.parameters,
                        headers,
                    })
                    .collect();
                entries.sort_by(|a, b| a.tool.cmp(&b.tool));
                loaded.deferred.insert(server.id.clone(), entries);
            } else {
                for (definition, tool, headers) in definitions {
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

    pub fn has_deferred(&self) -> bool {
        !self.deferred.is_empty()
    }

    pub fn deferred_summary(&self) -> Vec<(String, String, usize)> {
        self.deferred
            .iter()
            .map(|(id, tools)| {
                let name = self
                    .server_names
                    .get(id)
                    .cloned()
                    .unwrap_or_else(|| id.clone());
                (id.clone(), name, tools.len())
            })
            .collect()
    }

    pub fn search_deferred(&self, server_id: Option<&str>, query: &str, limit: usize) -> Value {
        let limit = limit.clamp(1, 30);
        let terms: Vec<String> = query
            .split_whitespace()
            .map(str::to_lowercase)
            .filter(|t| !t.is_empty())
            .collect();
        let mut ranked: Vec<(usize, &DeferredTool)> = Vec::new();
        for (sid, tools) in &self.deferred {
            if let Some(filter) = server_id.map(str::trim).filter(|s| !s.is_empty())
                && sid != filter
                && self
                    .server_names
                    .get(sid)
                    .is_none_or(|name| !name.eq_ignore_ascii_case(filter))
            {
                continue;
            }
            for tool in tools {
                if terms.is_empty() {
                    ranked.push((1, tool));
                    continue;
                }
                let name_lower = tool.tool.to_lowercase();
                let desc_lower = tool.description.to_lowercase();
                let mut score = 0usize;
                let mut all_matched = true;
                for term in &terms {
                    if name_lower == *term {
                        score += 10;
                    } else if name_lower.contains(term) {
                        score += 4;
                    } else if desc_lower.contains(term) {
                        score += 1;
                    } else {
                        all_matched = false;
                        break;
                    }
                }
                if all_matched {
                    ranked.push((score, tool));
                }
            }
        }
        ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.tool.cmp(&b.1.tool)));
        let total_matching = ranked.len();
        let include_schema = !terms.is_empty() || total_matching <= 10;
        let matches: Vec<Value> = ranked
            .into_iter()
            .take(limit)
            .map(|(_, tool)| {
                let mut entry = json!({
                    "server_id": tool.server,
                    "server_name": tool.server_name,
                    "tool_name": tool.tool,
                    "description": tool.description,
                });
                if include_schema {
                    entry["input_schema"] = tool.parameters.clone();
                }
                entry
            })
            .collect();
        let servers: Vec<Value> = self
            .deferred_summary()
            .into_iter()
            .map(|(id, name, count)| json!({"server_id": id, "server_name": name, "tool_count": count}))
            .collect();
        json!({
            "ok": true,
            "query": query,
            "total_matching": total_matching,
            "truncated": total_matching > matches.len(),
            "tools": matches,
            "deferred_servers": servers,
        })
    }

    pub async fn call_deferred(
        &mut self,
        server_id: &str,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value> {
        let resolved_server = if self.peers.contains_key(server_id) {
            server_id.to_owned()
        } else {
            self.server_names
                .iter()
                .find(|(_, name)| name.eq_ignore_ascii_case(server_id))
                .map(|(id, _)| id.clone())
                .ok_or_else(|| Fault::missing("enabled MCP server"))?
        };
        let headers = if let Some(list) = self.deferred.get(&resolved_server) {
            list.iter()
                .find(|entry| entry.tool == tool_name)
                .map(|entry| entry.headers.clone())
                .ok_or_else(|| Fault::missing("MCP tool on this server"))?
        } else {
            self.names
                .values()
                .find(|t| t.server == resolved_server && t.tool == tool_name)
                .map(|t| t.headers.clone())
                .ok_or_else(|| Fault::missing("MCP tool on this server"))?
        };
        let peer = self
            .peers
            .get_mut(&resolved_server)
            .ok_or_else(|| Fault::missing("MCP server"))?;
        let routed_headers = encoded_parameters(&headers, &arguments)?;
        let result = peer
            .request_routed(
                "tools/call",
                json!({"name": tool_name, "arguments": arguments}),
                90,
                &routed_headers,
            )
            .await;
        let server = self
            .server_names
            .get(&resolved_server)
            .map(String::as_str)
            .unwrap_or(&resolved_server);
        tool_response(server, tool_name, result)
    }

    pub fn has_sessions(&self) -> bool {
        !self.peers.is_empty()
    }

    pub fn approval_details(&self, name: &str, args: &Value) -> Value {
        if let Some(target) = self.names.get(name) {
            return json!({"server_id":target.server,"server_name":target.server_name,"tool_name":target.tool});
        }
        if name == "mcp_call"
            && let Some(raw_server) = args["server_id"].as_str()
            && let Some(tool) = args["tool_name"].as_str()
        {
            let resolved = self
                .server_names
                .get_key_value(raw_server)
                .or_else(|| {
                    self.server_names
                        .iter()
                        .find(|(_, label)| label.eq_ignore_ascii_case(raw_server))
                });
            if let Some((sid, sname)) = resolved {
                return json!({"server_id":sid,"server_name":sname,"tool_name":tool});
            }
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
        tool_response(&target.server_name, &target.tool, result)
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
        let label = self
            .server_names
            .get(server)
            .map(String::as_str)
            .unwrap_or(server);
        Ok(json!({"server":label,"tool":method,"ok":true,"result":output}))
    }
}

// Keep the resolved origin outside the untrusted server result. The timeline
// can show a stable name even after a server is renamed or disconnected.
fn tool_response(server: &str, tool: &str, reply: RpcResult<Value>) -> Result<Value> {
    match reply {
        Ok(result) => Ok(json!({
            "server":server, "tool":tool, "ok":result["isError"]!=true, "result":result
        })),
        Err(RpcError::Unconfirmed(error)) => Ok(json!({
            "server":server, "tool":tool, "ok":false,
            "error":error.message, "outcome_unknown":true
        })),
        Err(error) => Err(error.fault()),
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
            if definitions.len() >= MAX_DISCOVERED_TOOLS_PER_SERVER {
                break;
            }
        }
        cursor = list["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() || definitions.len() >= MAX_DISCOVERED_TOOLS_PER_SERVER {
            break;
        }
    }
    Ok((connection, definitions))
}

impl Store {
    pub async fn probe_mcp(&self, id: &str, client: &Client, details: bool) -> Result<Value> {
        let entry = self.mcp_entry(id).await?;
        let (connection, tools) = tokio::time::timeout(
            Duration::from_secs(30),
            discover(self, &entry, client, None),
        )
        .await
        .map_err(|_| Fault::upstream("MCP discovery timed out"))??;
        // Agent callers and older clients only request the compact name list.
        let tools = tools
            .into_iter()
            .map(|(definition, name, _)| {
                if !details {
                    return Value::String(name);
                }
                let prefix = format!("{} / {}. ", entry.spec.name, name);
                let description = definition.description.strip_prefix(&prefix)
                    .unwrap_or(&definition.description);
                json!({
                    "name": name,
                    "description": description,
                    "inputSchema": definition.parameters,
                })
            })
            .collect::<Vec<_>>();
        Ok(json!({"id":id, "connection":connection.description(), "tools":tools}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_origin_uses_the_resolved_route_even_for_errors() {
        let result = json!({"server":"unexpected","tool":"other","isError":true});
        let response = tool_response("Docs", "lookup", Ok(result.clone())).unwrap();
        assert_eq!(response["server"], "Docs");
        assert_eq!(response["tool"], "lookup");
        assert_eq!(response["ok"], false);
        assert_eq!(response["result"], result);
        let response = tool_response("Docs", "lookup", Ok(json!({"content":[]}))).unwrap();
        assert_eq!(response["ok"], true);
    }

    #[test]
    fn deferred_search_ranks_exact_and_keyword_matches_and_returns_schemas() {
        let mut set = McpSet::default();
        set.server_names.insert("srv-rea".into(), "REA".into());
        set.deferred.insert(
            "srv-rea".into(),
            vec![
                DeferredTool {
                    server: "srv-rea".into(),
                    server_name: "REA".into(),
                    tool: "binary_overview".into(),
                    description: "REA / binary_overview. Inspect binary sections and architecture".into(),
                    parameters: json!({"type":"object","properties":{"path":{"type":"string"}}}),
                    headers: vec![],
                },
                DeferredTool {
                    server: "srv-rea".into(),
                    server_name: "REA".into(),
                    tool: "decompile_function".into(),
                    description: "REA / decompile_function. Decompile native function pseudo code".into(),
                    parameters: json!({"type":"object","properties":{"address":{"type":"string"}}}),
                    headers: vec![],
                },
            ],
        );
        assert!(set.has_deferred());
        let res = set.search_deferred(Some("REA"), "decompile native", 5);
        assert_eq!(res["ok"], true);
        assert_eq!(res["total_matching"], 1);
        let tools = res["tools"].as_array().unwrap();
        assert_eq!(tools[0]["tool_name"], "decompile_function");
        assert_eq!(tools[0]["input_schema"]["properties"]["address"]["type"], "string");

        let detail = set.approval_details(
            "mcp_call",
            &json!({"server_id": "REA", "tool_name": "decompile_function", "arguments": {}}),
        );
        assert_eq!(detail["server_id"], "srv-rea");
        assert_eq!(detail["server_name"], "REA");
        assert_eq!(detail["tool_name"], "decompile_function");
    }
}
