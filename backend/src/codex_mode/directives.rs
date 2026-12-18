//! Codex uses a different tool vocabulary and a cacheable base prompt. Only
//! append the applicable user settings, never the native task protocol.
use crate::agents::Tier;
use crate::error::Result;
use crate::intensity::{
    EffectiveIntensity, GlobalIntensitySettings, ModelIntensity, TaskPrecision,
};
use crate::orchestration::{OrchestrationRole, OrchestrationSettings, TaskKind};
use crate::provider::registry::{Model, ModelSpec};
use crate::store::Store;
use crate::types::{Chat, Run};

pub(super) async fn append(
    parts: &mut Vec<String>,
    store: &Store,
    chat: &Chat,
    run: &Run,
    model: &ModelSpec,
    may_delegate: bool,
) -> Result<()> {
    let task = match &run.task_id {
        Some(id) => Some(store.task(id).await?.spec),
        None => None,
    };
    let global = store.intensity_settings().await?;
    let effective = global.resolve(
        task.as_ref()
            .and_then(|spec| spec.model_intensity.as_deref()),
        task.as_ref()
            .and_then(|spec| spec.task_precision.as_deref()),
        &chat.settings,
    );
    append_intensity(parts, &global, effective);
    if matches!(
        effective.precision,
        TaskPrecision::Proactive | TaskPrecision::Obsessive
    ) {
        parts.push(
            model
                .persistent_instructions
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(super::prompts::DEFAULT_PERSISTENT_INSTRUCTIONS)
                .to_owned(),
        );
    }
    let settings = store.orchestration_settings().await?;
    let tier = Tier::of(chat);
    let kind = task.and_then(|spec| spec.task_kind);
    append_policies(parts, &settings, tier, kind);
    if may_delegate {
        let prefs = store.model_preferences().await?;
        if prefs.preferences.iter().any(Option::is_some)
            || (settings.enabled
                && OrchestrationRole::ALL
                    .iter()
                    .any(|role| settings.roles.get(*role).model_id.is_some()))
        {
            let mut db = store.pool.acquire().await?;
            let models = crate::provider::registry::select_models(&mut db).await?;
            let mut lines = Vec::new();
            for entry in &models {
                let rank = prefs
                    .preferences
                    .iter()
                    .position(|id| id.as_ref() == Some(&entry.id));
                let roles = OrchestrationRole::ALL
                    .into_iter()
                    .filter(|role| {
                        settings.enabled
                            && settings.roles.get(*role).model_id.as_ref() == Some(&entry.id)
                    })
                    .collect::<Vec<_>>();
                if rank.is_none() && roles.is_empty() {
                    continue;
                }
                let caps = crate::provider::capabilities::read(&mut db, entry).await?;
                lines.push(route_line(entry, rank, &roles, &settings, |effort| {
                    caps.permits_effort(effort)
                }));
            }
            if !lines.is_empty() {
                parts.push(format!("<model_preferences>\nFor authorized delegation only. Respect user choices. When models fit equally well, prefer the lower rank number. Use the configured model ID and omit reasoning_effort unless supported.\n{}\n</model_preferences>", lines.join("\n")));
            }
        }
    }
    Ok(())
}

fn append_intensity(
    parts: &mut Vec<String>,
    global: &GlobalIntensitySettings,
    effective: EffectiveIntensity,
) {
    let EffectiveIntensity { model, precision } = effective;
    if model != ModelIntensity::Balanced
        || global.model_prompt_overrides.contains_key(model.as_str())
    {
        parts.push(format!(
            "<model_intensity tier=\"{}\" level=\"{}/7\">\n{}\n</model_intensity>",
            model.as_str(),
            model.level(),
            global.model_prompt(model)
        ));
    }
    if precision != TaskPrecision::Standard
        || global
            .precision_prompt_overrides
            .contains_key(precision.as_str())
    {
        parts.push(format!(
            "<task_precision tier=\"{}\" level=\"{}/7\">\n{}\n</task_precision>",
            precision.as_str(),
            precision.level(),
            global.precision_prompt(precision)
        ));
    }
}

fn append_policies(
    parts: &mut Vec<String>,
    settings: &OrchestrationSettings,
    tier: Tier,
    kind: Option<TaskKind>,
) {
    if !settings.enabled {
        return;
    }
    if matches!(tier, Tier::Manager | Tier::Quick)
        && !settings.ask_first_checklist.is_empty()
        && settings.ask_first_checklist != OrchestrationSettings::default().ask_first_checklist
    {
        parts.push(format!(
            "Ask the user first for these actions:\n- {}",
            settings.ask_first_checklist.join("\n- ")
        ));
    }
    crate::orchestration::append_user_rules(parts, settings, tier, kind);
}

fn route_line(
    entry: &Model,
    rank: Option<usize>,
    roles: &[OrchestrationRole],
    settings: &OrchestrationSettings,
    permits: impl Fn(&str) -> bool,
) -> String {
    let mut line = format!("id={} model={:?}", entry.id, entry.spec.model);
    if let Some(rank) = rank {
        line.push_str(&format!(" rank={}", rank + 1));
    }
    for role in roles {
        line.push_str(&format!(" role={}", role.as_str()));
        if let Some(effort) = &settings.roles.get(*role).effort
            && entry.spec.efforts.contains(effort)
            && permits(effort)
        {
            line.push_str(&format!(" effort={effort}"));
        }
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_default_tiers_can_have_user_directives() {
        let mut global = GlobalIntensitySettings::default();
        let effective = EffectiveIntensity {
            model: ModelIntensity::Balanced,
            precision: TaskPrecision::Standard,
        };
        let mut parts = Vec::new();
        append_intensity(&mut parts, &global, effective);
        assert!(parts.is_empty());
        global
            .model_prompt_overrides
            .insert("balanced".into(), "custom pick".into());
        global
            .precision_prompt_overrides
            .insert("standard".into(), "custom check".into());
        append_intensity(&mut parts, &global, effective);
        assert_eq!(parts.len(), 2);
        assert!(parts[0].contains("custom pick"));
        assert!(parts[1].contains("custom check"));
    }

    #[test]
    fn codex_rules_are_scoped_to_the_active_role() {
        let mut settings = OrchestrationSettings::default();
        let mut parts = Vec::new();
        append_policies(&mut parts, &settings, Tier::Quick, None);
        assert!(parts.is_empty());
        settings.global_rules = Some("global note".into());
        settings.ask_first_checklist = vec!["check with operator".into()];
        settings
            .role_rules
            .insert("lead".into(), "lead note".into());
        settings
            .role_rules
            .insert("worker".into(), "worker note".into());
        settings
            .role_rules
            .insert("reviewer".into(), "review note".into());
        for (tier, kind, expected) in [
            (Tier::Quick, None, "lead note"),
            (Tier::Worker, None, "worker note"),
            (Tier::Worker, Some(TaskKind::CodeReview), "review note"),
        ] {
            parts.clear();
            append_policies(&mut parts, &settings, tier, kind);
            assert!(parts.join(" ").contains("global note"));
            assert!(parts.join(" ").contains(expected));
            assert_eq!(parts.join(" ").matches(" note").count(), 2);
            assert_eq!(
                parts.join(" ").contains("check with operator"),
                tier == Tier::Quick
            );
        }
        settings.enabled = false;
        parts.clear();
        append_policies(&mut parts, &settings, Tier::Manager, None);
        assert!(parts.is_empty());
    }
}
