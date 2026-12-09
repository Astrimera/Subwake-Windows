use super::config::{CodexConfig, CodexMcpTransport};
use crate::error::{Fault, Result};
use crate::store::Store;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

pub(super) fn record_origins(
    layer: &toml::Value,
    path: &Path,
    sources: &mut BTreeMap<String, std::path::PathBuf>,
) {
    if let Some(servers) = layer.get("mcp_servers").and_then(toml::Value::as_table) {
        sources.extend(servers.keys().map(|name| (name.clone(), path.to_owned())));
    }
}

impl CodexConfig {
    pub(super) fn mcp_binding(&self, name: &str) -> Option<Value> {
        let cfg = self.mcp_servers.get(name)?;
        let source = self
            .mcp_sources
            .get(name)
            .map(|p| p.display().to_string())
            .or_else(|| {
                cfg.subwake_server_id
                    .as_ref()
                    .map(|id| format!("catalog:{id}"))
            })?;
        let destination = match &cfg.transport {
            CodexMcpTransport::Stdio { command, .. } => command.clone(),
            CodexMcpTransport::StreamableHttp { url, .. } => {
                let mut url = reqwest::Url::parse(url).ok()?;
                url.set_query(None);
                url.set_fragment(None);
                let _ = url.set_password(None);
                let _ = url.set_username("");
                url.to_string()
            }
        };
        let fingerprint =
            crate::types::digest(&serde_json::to_vec(&(cfg, &source, &self.project_root)).ok()?);
        Some(
            json!({"server":name, "source":source, "destination":destination, "fingerprint":fingerprint}),
        )
    }

    pub(super) async fn apply_project_consent(
        &mut self,
        store: &Store,
        project: &str,
    ) -> Result<()> {
        let approved: HashMap<String, String> = sqlx::query_as::<_, (String, String)>(
            "SELECT server,fingerprint FROM project_mcp_consents WHERE project_id=?",
        )
        .bind(project)
        .fetch_all(&store.pool)
        .await?
        .into_iter()
        .collect();
        for name in &self.project_mcp_names {
            let Some(cfg) = self.mcp_servers.get(name) else {
                continue;
            };
            if !cfg.enabled {
                continue;
            }
            let binding = self.mcp_binding(name);
            if binding
                .as_ref()
                .and_then(|b| b["fingerprint"].as_str())
                .zip(approved.get(name))
                .is_some_and(|(current, grant)| current == grant)
            {
                continue;
            }
            if let Some(detail) = binding {
                self.pending_project_mcp.insert(name.clone(), detail);
            }
            self.mcp_servers
                .get_mut(name)
                .expect("configured server")
                .enabled = false;
        }
        Ok(())
    }
}

pub(super) async fn authorize(
    store: &Store,
    project: &str,
    name: &str,
    binding: &Value,
) -> Result<()> {
    let fingerprint = binding["fingerprint"]
        .as_str()
        .ok_or_else(|| Fault::invalid("missing server fingerprint"))?;
    let mut tx = store.write().await?;
    sqlx::query(
        "INSERT INTO project_mcp_consents(project_id,server,fingerprint) VALUES(?,?,?)
                ON CONFLICT(project_id,server) DO UPDATE SET fingerprint=excluded.fingerprint",
    )
    .bind(project)
    .bind(name)
    .bind(fingerprint)
    .execute(&mut *tx)
    .await?;
    crate::store::emit(
        &mut tx,
        "extensions.changed",
        json!({"project_id":project,"server":name}),
    )
    .await?;
    store.commit(tx).await
}
