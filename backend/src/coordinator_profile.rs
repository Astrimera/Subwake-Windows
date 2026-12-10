use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::store::{Store, emit, event};
use crate::types::now;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;
use std::path::Path;

const PREF_KEY: &str = "coordinator_profile";
const MAX_NAME_CHARS: usize = 32;

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct CoordinatorProfile {
    pub name: String,
    pub configured_at: i64,
    pub revision: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoordinatorProfileUpdate {
    pub name: String,
}

#[derive(Deserialize)]
struct SeedFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    coordinator_name: Option<String>,
    #[serde(default)]
    configured_at: Option<i64>,
    #[serde(default)]
    installed_at: Option<i64>,
}

pub fn validate_name(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(Fault::invalid("coordinator name cannot be empty"));
    }
    if trimmed.chars().count() > MAX_NAME_CHARS {
        return Err(Fault::invalid(format!(
            "coordinator name must be at most {MAX_NAME_CHARS} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(Fault::invalid(
            "coordinator name cannot contain control characters",
        ));
    }
    Ok(trimmed.to_owned())
}

fn read_seed_file(path: &Path) -> Option<(String, i64)> {
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    let cleaned = text.trim_start_matches('\u{feff}');
    let parsed: SeedFile = serde_json::from_str(cleaned).ok()?;
    let raw_name = parsed.name.or(parsed.coordinator_name)?;
    let valid_name = validate_name(&raw_name).ok()?;
    let ts = parsed.configured_at.or(parsed.installed_at).unwrap_or(0);
    Some((valid_name, ts))
}

fn load_installer_seed(data_dir: &Path) -> Option<(String, i64)> {
    let mut best: Option<(String, i64)> = None;
    let mut consider = |candidate: Option<(String, i64)>| {
        if let Some((name, ts)) = candidate {
            match &best {
                None => best = Some((name, ts)),
                Some((_, best_ts)) if ts > *best_ts => best = Some((name, ts)),
                _ => {}
            }
        }
    };

    // 1. Explicit data-dir seed file written by the installer (highest priority on tie).
    consider(read_seed_file(&data_dir.join("coordinator-profile.json")));

    // 2. Install-dir config next to or one level above the backend executable.
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        consider(read_seed_file(&exe_dir.join("install-config.json")));
        if let Some(parent) = exe_dir.parent() {
            consider(read_seed_file(&parent.join("install-config.json")));
        }
    }

    // 3. Explicit environment override (e.g. from Subwake.exe launcher or CLI).
    if let Ok(env_name) = std::env::var("SUBWAKE_COORDINATOR_NAME")
        && let Ok(valid) = validate_name(&env_name)
    {
        let env_ts = std::env::var("SUBWAKE_COORDINATOR_CONFIGURED_AT")
            .ok()
            .and_then(|raw| raw.trim().parse::<i64>().ok())
            .unwrap_or(0);
        consider(Some((valid, env_ts)));
    }

    best
}

pub(crate) async fn read_global(db: &mut SqliteConnection) -> Result<CoordinatorProfile> {
    let raw: Option<String> =
        sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
            .bind(PREF_KEY)
            .fetch_optional(db)
            .await?;
    Ok(match raw {
        Some(value) => serde_json::from_str(&value)?,
        None => CoordinatorProfile::default(),
    })
}

pub(crate) async fn initialize(db: &mut SqliteConnection, data_dir: &Path) -> Result<()> {
    // Clean any legacy/accidental `agent_mode` override on `top` (Global Coordinator)
    // and `is_responsibility` chats, which run their own independent Personal Memory /
    // Sleep-Time Dreaming architecture and must never be switched into workspace Codex mode.
    sqlx::query(
        "UPDATE chats
         SET settings = json_remove(settings, '$.agent_mode')
         WHERE (id = 'top' OR is_responsibility = 1)
           AND json_extract(settings, '$.agent_mode') IS NOT NULL",
    )
    .execute(&mut *db)
    .await?;

    let mut current = read_global(db).await?;
    if let Some((seed_name, seed_ts)) = load_installer_seed(data_dir) {
        let should_apply = current.name.trim().is_empty()
            || (seed_ts > 0 && seed_ts > current.configured_at && seed_name != current.name);
        if should_apply {
            current.name = seed_name;
            current.configured_at = if seed_ts > 0 { seed_ts } else { now() };
            current.revision += 1;
            sqlx::query(
                "INSERT INTO preferences(key,value) VALUES(?,?)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            )
            .bind(PREF_KEY)
            .bind(serde_json::to_string(&current)?)
            .execute(&mut *db)
            .await?;
            sqlx::query("UPDATE chats SET title=?,updated_at=? WHERE id='top'")
                .bind(&current.name)
                .bind(now())
                .execute(&mut *db)
                .await?;
            return Ok(());
        }
    }
    if !current.name.trim().is_empty() {
        sqlx::query(
            "UPDATE chats SET title=? WHERE id='top' AND title = '顶层 Subwake'",
        )
        .bind(&current.name)
        .execute(&mut *db)
        .await?;
    }
    Ok(())
}

impl Store {
    pub async fn coordinator_profile(&self) -> Result<CoordinatorProfile> {
        read_global(&mut *self.pool.acquire().await?).await
    }

    pub async fn coordinator_name(&self) -> Result<Option<String>> {
        let profile = self.coordinator_profile().await?;
        let trimmed = profile.name.trim();
        if trimmed.is_empty() {
            Ok(None)
        } else {
            Ok(Some(trimmed.to_owned()))
        }
    }

    pub async fn update_coordinator_profile(
        &self,
        update: CoordinatorProfileUpdate,
    ) -> Result<CoordinatorProfile> {
        let clean = validate_name(&update.name)?;
        let mut tx = self.write().await?;
        let mut current = read_global(&mut tx).await?;
        let ts = now();
        if current.name != clean {
            current.name = clean.clone();
            current.configured_at = ts;
            current.revision += 1;
            sqlx::query(
                "INSERT INTO preferences(key,value) VALUES(?,?)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            )
            .bind(PREF_KEY)
            .bind(serde_json::to_string(&current)?)
            .execute(&mut *tx)
            .await?;
            sqlx::query("UPDATE chats SET title=?,updated_at=? WHERE id='top'")
                .bind(&clean)
                .bind(ts)
                .execute(&mut *tx)
                .await?;
            event(&mut tx, "chat.updated", Some("top"), None, None, json!({})).await?;
            emit(
                &mut tx,
                "coordinator.profile_changed",
                serde_json::to_value(&current)?,
            )
            .await?;
        }
        self.commit(tx).await?;
        // Persist seed file in data_dir so future startups stay consistent with UI updates.
        let seed_path = self.root.join("coordinator-profile.json");
        let _ = std::fs::write(
            &seed_path,
            serde_json::to_string_pretty(&json!({
                "name": current.name,
                "configured_at": current.configured_at,
            }))
            .unwrap_or_default(),
        );
        Ok(current)
    }
}

// Note: Avoid cross-tier identity phrases ("Global Coordinator", "workstream manager",
// "execution worker") so tier identity markers remain unambiguous.
pub(crate) fn format_identity_prompt(tier: Tier, coordinator_name: Option<&str>) -> String {
    let Some(name) = coordinator_name.map(str::trim).filter(|s| !s.is_empty()) else {
        return String::new();
    };
    match tier {
        Tier::Coordinator => format!(
            "\n<coordinator_identity>\nYour custom name chosen by the user is \"{name}\". Always identify yourself as \"{name}\" when introducing or referring to yourself, and respond naturally whenever the user calls you \"{name}\".\n</coordinator_identity>"
        ),
        Tier::Manager | Tier::Worker | Tier::Responsibility => format!(
            "\n<coordinator_identity>\nThe user's top-level executive assistant is named \"{name}\". Refer to that top-level coordinator as \"{name}\" when mentioning them.\n</coordinator_identity>"
        ),
        Tier::Quick => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_name_and_omits_cross_tier_markers() {
        assert!(validate_name("").is_err());
        assert!(validate_name("   \t  ").is_err());
        assert!(validate_name("bad\nname").is_err());
        assert!(validate_name(&"a".repeat(33)).is_err());
        assert_eq!(validate_name("  阿醒  ").unwrap(), "阿醒");

        for tier in [Tier::Coordinator, Tier::Manager, Tier::Worker, Tier::Quick] {
            let prompt = format_identity_prompt(tier, Some("阿醒"));
            assert!(!prompt.contains("Global Coordinator"));
            assert!(!prompt.contains("workstream manager"));
            assert!(!prompt.contains("execution worker"));
        }
        assert!(format_identity_prompt(Tier::Coordinator, Some("阿醒")).contains("阿醒"));
        assert!(format_identity_prompt(Tier::Quick, Some("阿醒")).is_empty());
    }
}
