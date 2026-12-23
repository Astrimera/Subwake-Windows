pub mod probe;
pub mod selection;

use super::registry::Model;
use crate::{
    error::{Fault, Result},
    store::{Store, emit},
    types::digest,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Observation {
    pub status: String,
    pub detail: String,
    pub checked_at: i64,
    #[serde(default)]
    pub rejected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_to: Option<String>,
}

#[derive(Default, Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
struct Probed {
    binding: String,
    account: Option<String>,
    persistent_wire: Option<String>,
    checks: BTreeMap<String, Observation>,
}

#[derive(Default, Serialize)]
pub struct Capabilities {
    pub overrides: BTreeMap<String, bool>,
    pub checks: BTreeMap<String, Observation>,
}

impl Capabilities {
    pub fn rejection(&self, level: &str) -> Option<&Observation> {
        let key = format!("effort:{level}");
        self.checks.get(&key).filter(|v| v.rejected && self.overrides.get(&key) != Some(&true))
    }

    pub fn supports(&self, feature: &str) -> bool {
        self.overrides.get(feature).copied().unwrap_or_else(|| {
            self.checks
                .get(feature)
                .is_some_and(|item| item.status == "verified")
        })
    }

    pub fn use_if_verified(&self, feature: &str, otherwise: bool) -> bool {
        self.overrides
            .get(feature)
            .copied()
            .unwrap_or(otherwise || self.supports(feature))
    }

    pub fn permits_effort(&self, level: &str) -> bool {
        self.overrides.get(&format!("effort:{level}")) != Some(&false)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OverrideInput {
    pub overrides: BTreeMap<String, bool>,
}

pub fn validate_feature(feature: &str) -> Result<()> {
    if matches!(feature, "text" | "streaming" | "tools" | "vision") {
        return Ok(());
    }
    if let Some(effort) = feature.strip_prefix("effort:") {
        return crate::types::nonempty(effort, 32, "capability effort");
    }
    Err(Fault::invalid("unknown model capability"))
}

pub(super) fn fingerprint(model: &Model) -> Result<String> {
    Ok(digest(&serde_json::to_vec(&(
        &model.spec,
        &model.key_epoch,
        &model.service_id,
    ))?))
}

async fn account(db: &mut SqliteConnection, model: &Model) -> Result<Option<String>> {
    if model.spec.auth.is_api() { return Ok(None); }
    Ok(sqlx::query_scalar("SELECT id FROM chatgpt_accounts ORDER BY is_active DESC,updated_at DESC,id DESC LIMIT 1")
        .fetch_optional(db).await?)
}

pub async fn read(db: &mut SqliteConnection, model: &Model) -> Result<Capabilities> {
    let saved: Option<(String, String)> =
        sqlx::query_as("SELECT probed,overrides FROM model_capabilities WHERE model_id=?")
            .bind(&model.id)
            .fetch_optional(&mut *db)
            .await?;
    let Some((probe, overrides)) = saved else {
        return Ok(Capabilities::default());
    };
    let mut probe: Probed = serde_json::from_str(&probe)?;
    // Older builds probed the public mode name as a raw Responses effort.
    // Keep unrelated observations and explicit overrides intact.
    if model.spec.wire == super::Wire::Responses
        && probe.persistent_wire.as_deref() != Some(crate::store::persistent::responses_effort("persistent"))
    {
        probe.checks.remove("effort:persistent");
    }
    let mut overrides: BTreeMap<String, bool> = serde_json::from_str(&overrides)?;
    overrides.retain(|feature, _| {
        feature
            .strip_prefix("effort:")
            .is_none_or(|level| model.spec.efforts.iter().any(|allowed| allowed == level))
    });
    Ok(Capabilities {
        checks: if probe.binding == fingerprint(model)? && probe.account == account(db, model).await? {
            probe.checks
        } else {
            BTreeMap::new()
        },
        overrides,
    })
}

impl Store {
    pub async fn model_profile(&self, model: &Model) -> Result<Capabilities> {
        read(&mut *self.pool.acquire().await?, model).await
    }

    pub async fn capabilities(&self, id: &str) -> Result<Capabilities> {
        let mut db = self.pool.acquire().await?;
        let model = super::registry::select_model(&mut db, Some(id), None).await?;
        read(&mut db, &model).await
    }

    pub async fn set_capability_overrides(
        &self,
        id: &str,
        input: OverrideInput,
    ) -> Result<Capabilities> {
        if input.overrides.len() > 28 {
            return Err(Fault::invalid("too many capability overrides"));
        }
        for feature in input.overrides.keys() {
            validate_feature(feature)?
        }
        let mut tx = self.write().await?;
        let model = super::registry::select_model(&mut tx, Some(id), None).await?;
        for feature in input.overrides.keys() {
            if let Some(level) = feature.strip_prefix("effort:")
                && !model
                    .spec
                    .efforts
                    .iter()
                    .any(|registered| registered == level)
            {
                return Err(Fault::invalid(
                    "add the effort to the model configuration first",
                ));
            }
        }
        sqlx::query(
            "INSERT INTO model_capabilities(model_id,probed,overrides) VALUES(?,'{}',?)
            ON CONFLICT(model_id) DO UPDATE SET overrides=excluded.overrides",
        )
        .bind(id)
        .bind(serde_json::to_string(&input.overrides)?)
        .execute(&mut *tx)
        .await?;
        let result = read(&mut tx, &model).await?;
        emit(&mut tx, "model.capabilities_changed", json!({"id":id})).await?;
        self.commit(tx).await?;
        Ok(result)
    }

    pub(crate) async fn record_probes(
        &self,
        selected: &super::RegistryReply,
        checks: BTreeMap<String, Observation>,
    ) -> Result<Capabilities> {
        let model = &selected.model;
        let mut tx = self.write().await?;
        let current = super::registry::select_model(&mut tx, Some(&model.id), None).await?;
        let binding = fingerprint(&current)?;
        let account = account(&mut tx, &current).await?;
        // The engine may have applied the user's streaming/vision overrides.
        let mut effective = current.clone();
        let previous = read(&mut tx, &current).await?;
        effective.spec.stream = previous.overrides.get("streaming").copied().unwrap_or(effective.spec.stream);
        effective.spec.image_input = previous.use_if_verified("vision", effective.spec.image_input);
        if (fingerprint(model)? != binding && fingerprint(&effective)? != fingerprint(model)?)
            || account.as_deref() != selected.chatgpt.as_ref().map(|a| a.row_id.as_str())
        {
            return Err(Fault::conflict(
                "model connection changed during capability testing",
            ));
        }
        let mut previous = previous.checks;
        for (key, observation) in checks {
            // A timeout or authentication failure does not revise an explicit rejection.
            if observation.status == "failed" && !observation.rejected
                && previous.get(&key).is_some_and(|o| o.rejected) { continue; }
            previous.insert(key, observation);
        }
        let probed = Probed {
            binding,
            account,
            persistent_wire: Some(crate::store::persistent::responses_effort("persistent").into()),
            checks: previous,
        };
        sqlx::query(
            "INSERT INTO model_capabilities(model_id,probed,overrides) VALUES(?,?,'{}')
            ON CONFLICT(model_id) DO UPDATE SET probed=excluded.probed",
        )
        .bind(&model.id)
        .bind(serde_json::to_string(&probed)?)
        .execute(&mut *tx)
        .await?;
        let result = read(&mut tx, &current).await?;
        emit(
            &mut tx,
            "model.capabilities_changed",
            json!({"id":model.id}),
        )
        .await?;
        self.commit(tx).await?;
        Ok(result)
    }
}
