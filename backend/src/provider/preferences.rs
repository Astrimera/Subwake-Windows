use crate::error::{Fault, Result};
use crate::store::{Store, emit};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;
use std::collections::HashSet;

#[derive(Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelPreferences {
    pub preferences: [Option<String>; 5],
}

impl ModelPreferences {
    pub(crate) async fn read(db: &mut SqliteConnection) -> Result<Self> {
        let raw: Option<String> =
            sqlx::query_scalar("SELECT value FROM preferences WHERE key='model_preferences'")
                .fetch_optional(db)
                .await?;
        Ok(Self {
            preferences: match raw {
                Some(value) => serde_json::from_str(&value)?,
                None => Default::default(),
            },
        })
    }

    async fn persist(&self, db: &mut SqliteConnection) -> Result<()> {
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES('model_preferences',?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(serde_json::to_string(&self.preferences)?)
        .execute(&mut *db)
        .await?;
        emit(db, "model.preferences_changed", json!(self)).await
    }

    pub(crate) async fn remove_model(db: &mut SqliteConnection, id: &str) -> Result<()> {
        let mut order = Self::read(db).await?;
        if let Some(slot) = order
            .preferences
            .iter_mut()
            .find(|slot| slot.as_deref() == Some(id))
        {
            *slot = None;
            order.persist(db).await?;
        }
        Ok(())
    }
}

impl Store {
    pub async fn model_preferences(&self) -> Result<ModelPreferences> {
        ModelPreferences::read(&mut *self.pool.acquire().await?).await
    }

    pub async fn set_model_preferences(&self, order: ModelPreferences) -> Result<ModelPreferences> {
        let mut tx = self.write().await?;
        let mut seen = HashSet::new();
        for id in order.preferences.iter().flatten() {
            if !seen.insert(id) {
                return Err(Fault::invalid(
                    "each model can occupy only one priority slot",
                ));
            }
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM model_registry WHERE id=?)")
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await?;
            if !exists {
                return Err(Fault::invalid("a selected model is no longer registered"));
            }
        }
        if order != ModelPreferences::read(&mut tx).await? {
            order.persist(&mut tx).await?;
        }
        self.commit(tx).await?;
        Ok(order)
    }
}
