//! Per-worker, per-service native CLI configuration. The only source of a
//! credential is the model service store. Neither worker metadata nor files
//! contain provider secrets.
mod files;
mod runtime;

mod sessions;
use super::{
    AcpWorker,
    adapters::{EffectiveProtocol, effective_protocol},
};
use crate::{
    error::{Fault, Result},
    provider::{
        RegistryReply,
        registry::{Model, ModelSpec},
    },
    store::{Store, emit},
    types::{id, now},
};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(deny_unknown_fields)]
pub(crate) struct Profile {
    pub service_id: String,
    pub model: String,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub extras: BTreeMap<String, Value>,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Action {
    Preview,
    Parse,
    Test,
    Apply,
    Restore,
    Remove,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ConfigRequest {
    action: Action,
    expected_updated_at: i64,
    profile: Option<Profile>,
    content: Option<String>,
}
impl ConfigRequest {
    pub(crate) fn is_test(&self) -> bool {
        self.action == Action::Test
    }
    fn draft(&self) -> Result<&Profile> {
        self.profile
            .as_ref()
            .ok_or_else(|| Fault::invalid("请选择供应商和模型。"))
    }
}

fn supported(worker: &AcpWorker) -> bool {
    matches!(worker.kind.as_str(), "codex" | "claude" | "gemini")
        && effective_protocol(&worker.kind, &worker.protocol) == EffectiveProtocol::Cli
}

fn check_worker(worker: &AcpWorker, request: &ConfigRequest) -> Result<()> {
    if !supported(worker) {
        return Err(Fault::invalid("此代理不支持独立 API 设置。"));
    }
    if worker.updated_at != request.expected_updated_at {
        return Err(Fault::conflict("CLI 配置已变更，请刷新后重试。"));
    }
    Ok(())
}
fn base(raw: &str) -> Result<Url> {
    Url::parse(raw).map_err(|_| Fault::invalid("服务地址无效。"))
}
fn view(p: &Profile, name: &str) -> Result<Value> {
    let mut data = serde_json::to_value(p)?;
    data["service_name"] = json!(name);
    Ok(data)
}

impl Store {
    async fn active_cli_profile(&self, worker: &AcpWorker) -> Result<Option<Profile>> {
        if !supported(worker) {
            return Ok(None);
        }
        let row: Option<String> = sqlx::query_scalar(
            "SELECT profile FROM cli_provider_profiles WHERE worker_id=? AND active=1",
        )
        .bind(&worker.id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(|s| serde_json::from_str(&s)).transpose()?)
    }

    pub(crate) async fn cli_active_profiles(&self) -> Result<BTreeMap<String, Value>> {
        let rows:Vec<(String,String,String)>=sqlx::query_as("SELECT p.worker_id,p.profile,s.name FROM cli_provider_profiles p JOIN model_services s ON s.id=p.service_id WHERE p.active=1").fetch_all(&self.pool).await?;
        rows.into_iter()
            .map(|(worker, raw, name)| Ok((worker, view(&serde_json::from_str(&raw)?, &name)?)))
            .collect()
    }

    pub(crate) async fn cli_profile_catalog(&self, w: &AcpWorker) -> Result<Option<Value>> {
        let Some(p) = self.active_cli_profile(w).await? else {
            return Ok(None);
        };
        let levels = super::choices::levels(&w.kind);
        let mut items =
            vec![json!({"id":p.model,"label":p.model,"efforts":levels,"default_effort":p.effort})];
        for m in self.models().await? {
            if m.service_id.as_ref() == Some(&p.service_id)
                && matches!(
                    (w.kind.as_str(), m.spec.wire),
                    (
                        "codex",
                        crate::provider::registry::Wire::Responses
                            | crate::provider::registry::Wire::ChatCompletions
                    ) | ("claude", crate::provider::registry::Wire::Anthropic)
                        | ("gemini", crate::provider::registry::Wire::Gemini)
                )
                && !items.iter().any(|v| v["id"] == m.spec.model)
                && super::choices::valid_model(&m.spec.model)
            {
                items.push(json!({"id":m.spec.model,"label":m.spec.name,"efforts":levels}));
            }
        }
        Ok(Some(
            json!({"default_model":p.model,"items":items,"supported":true,"custom":true,"source":"configured","efforts":levels}),
        ))
    }

    pub(crate) async fn cli_config(&self, worker_id: &str) -> Result<Value> {
        let mut db = self.pool.begin().await?;
        let w: AcpWorker = sqlx::query_as("SELECT * FROM acp_workers WHERE id=?")
            .bind(worker_id)
            .fetch_optional(&mut *db)
            .await?
            .ok_or_else(|| Fault::missing("CLI"))?;
        if !supported(&w) {
            return Err(Fault::invalid("此代理不支持独立 API 设置。"));
        }
        let mut profiles = vec![];
        let mut active = Value::Null;
        let mut content = String::new();
        let rows:Vec<(String,bool,String,String)>=sqlx::query_as(
            "SELECT p.profile,p.active,s.name,s.url FROM cli_provider_profiles p
             JOIN model_services s ON s.id=p.service_id WHERE p.worker_id=? ORDER BY p.active DESC, s.name"
        ).bind(worker_id).fetch_all(&mut *db).await?;
        db.commit().await?;
        for (raw, enabled, name, url) in rows {
            let profile: Profile = serde_json::from_str(&raw)?;
            let v = view(&profile, &name)?;
            if enabled {
                content = files::render(&w.kind, &profile, &base(&url)?)?;
                active = v.clone();
            }
            profiles.push(v);
        }
        Ok(
            json!({"active":active,"profiles":profiles,"content":content,"file_name":files::file_name(&w.kind),"updated_at":w.updated_at}),
        )
    }

    pub(crate) async fn configure_cli(
        &self,
        worker_id: &str,
        input: &ConfigRequest,
    ) -> Result<Value> {
        let worker = self.acp_worker(worker_id).await?;
        check_worker(&worker, input)?;
        if matches!(input.action, Action::Preview | Action::Parse | Action::Test) {
            let p = input.draft()?;
            let url: String = sqlx::query_scalar("SELECT url FROM model_services WHERE id=?")
                .bind(&p.service_id)
                .fetch_optional(&self.pool)
                .await?
                .ok_or_else(|| Fault::missing("model service"))?;
            let url = base(&url)?;
            let p = if input.action == Action::Parse {
                files::parse(
                    &worker.kind,
                    p,
                    &url,
                    input
                        .content
                        .as_deref()
                        .ok_or_else(|| Fault::invalid("配置文件不能为空。"))?,
                )?
            } else {
                p.clone()
            };
            let mut data = self.cli_config(worker_id).await?;
            data["content"] = json!(files::render(&worker.kind, &p, &url)?);
            data["draft"] = json!(p);
            return Ok(data);
        }
        let _guard = self
            .cli_runtime
            .worker_lifetime(worker_id)?
            .try_write_owned()
            .map_err(|_| Fault::conflict("CLI 正在运行，请等任务结束再切换。"))?;
        let mut tx = self.write().await?;
        let rev = sqlx::query(
            "UPDATE acp_workers SET updated_at=MAX(updated_at+1, ?) WHERE id=? AND updated_at=?",
        )
        .bind(now())
        .bind(worker_id)
        .bind(input.expected_updated_at)
        .execute(&mut *tx)
        .await?;
        if rev.rows_affected() != 1 {
            return Err(Fault::conflict("CLI 配置已变更，请刷新后重试。"));
        }
        let old: Option<String> = sqlx::query_scalar(
            "SELECT service_id FROM cli_provider_profiles WHERE worker_id=? AND active=1",
        )
        .bind(worker_id)
        .fetch_optional(&mut *tx)
        .await?;
        if input.action == Action::Remove {
            let p = input.draft()?;
            if old.as_ref() == Some(&p.service_id) {
                return Err(Fault::conflict("请先切换供应商或恢复原配置。"));
            }
            sqlx::query("DELETE FROM cli_provider_profiles WHERE worker_id=? AND service_id=?")
                .bind(worker_id)
                .bind(&p.service_id)
                .execute(&mut *tx)
                .await?;
        } else {
            let target = if input.action == Action::Apply {
                Some(input.draft()?)
            } else {
                None
            };
            let scope = target.map_or("", |p| p.service_id.as_str());
            sessions::switch(&mut tx, worker_id, old.as_deref().unwrap_or(""), scope).await?;
            sqlx::query("UPDATE cli_provider_profiles SET active=0 WHERE worker_id=? AND active=1")
                .bind(worker_id)
                .execute(&mut *tx)
                .await?;
            if let Some(p) = target {
                runtime::check_launcher(&worker)?;
                let service = crate::provider::services::service(&mut tx, &p.service_id).await?;
                let content = files::render(&worker.kind, p, &base(&service.url)?)?;
                sqlx::query("INSERT INTO cli_provider_profiles(worker_id,service_id,profile,active)
                    VALUES(?,?,?,1) ON CONFLICT(worker_id,service_id) DO UPDATE SET profile=excluded.profile,active=1")
                    .bind(worker_id).bind(&p.service_id).bind(serde_json::to_string(p)?).execute(&mut *tx).await?;
                runtime::write_config(&self.root, &worker, p, &content)?;
            }
        }
        emit(&mut tx, "acp_workers.changed", json!({"id":worker_id})).await?;
        self.commit(tx).await?;
        self.cli_config(worker_id).await
    }

    pub(crate) async fn cli_test_model(
        &self,
        worker_id: &str,
        input: &ConfigRequest,
    ) -> Result<RegistryReply> {
        let worker = self.acp_worker(worker_id).await?;
        check_worker(&worker, input)?;
        let p = input.draft()?;
        let (url, secret) = self.model_service_credentials(&p.service_id).await?;
        let url = if worker.kind == "codex" {
            base(&files::endpoint(&worker.kind, &url)?)?
        } else {
            url
        };
        let wire = match worker.kind.as_str() {
            "codex" => "responses",
            "claude" => "anthropic",
            "gemini" => "gemini",
            _ => return Err(Fault::invalid("unsupported CLI")),
        };
        let mut spec: ModelSpec = serde_json::from_value(json!({"name":p.model,"model":p.model,
            "url":url.as_str(),"wire":wire,"image_input":false}))?;
        spec.approved_http_url = Some(url.to_string());
        Ok(RegistryReply {
            model: Model {
                id: id(),
                spec,
                encrypted_key: false,
                key_epoch: id(),
                service_id: Some(p.service_id.clone()),
            },
            secret,
            chatgpt: None,
        })
    }
}
