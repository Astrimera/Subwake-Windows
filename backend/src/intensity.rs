use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::provider::preferences::ModelPreferences;
use crate::provider::registry::{Model, ModelAuth, select_models};
use crate::store::{Store, emit};
use crate::types::ChatSettings;
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;
use std::collections::BTreeMap;

const PREF_KEY: &str = "intensity_settings";
const MAX_OVERRIDE_LEN: usize = 4_000;
const CATALOG_PROMPT_LIMIT: usize = 24;
const MODEL_ROUTING_REFERENCE: &str = include_str!("model_routing_reference.tsv");

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ModelIntensity {
    UltraLow,
    Low,
    Value,
    #[default]
    Balanced,
    Strong,
    Flagship,
    Max,
}

impl ModelIntensity {
    pub const ALL: [Self; 7] = [
        Self::UltraLow,
        Self::Low,
        Self::Value,
        Self::Balanced,
        Self::Strong,
        Self::Flagship,
        Self::Max,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::UltraLow => "ultra_low",
            Self::Low => "low",
            Self::Value => "value",
            Self::Balanced => "balanced",
            Self::Strong => "strong",
            Self::Flagship => "flagship",
            Self::Max => "max",
        }
    }

    pub fn level(self) -> u8 {
        match self {
            Self::UltraLow => 1,
            Self::Low => 2,
            Self::Value => 3,
            Self::Balanced => 4,
            Self::Strong => 5,
            Self::Flagship => 6,
            Self::Max => 7,
        }
    }

    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ultra_low" => Ok(Self::UltraLow),
            "low" => Ok(Self::Low),
            "value" => Ok(Self::Value),
            "balanced" => Ok(Self::Balanced),
            "strong" => Ok(Self::Strong),
            "flagship" => Ok(Self::Flagship),
            "max" => Ok(Self::Max),
            _ => Err(Fault::invalid("unsupported model_intensity value")),
        }
    }

    pub fn parse_optional(raw: Option<&str>) -> Result<Option<Self>> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            Some(value) => Self::parse(value).map(Some),
            None => Ok(None),
        }
    }

    pub fn builtin_prompt(self) -> &'static str {
        match self {
            Self::UltraLow => {
                "Strict cost minimization (Tier 1/7). Always select the cheapest, lightest, or free/local model in the catalog (for example mini, nano, flash, or lowest unit-price entries) and the lowest viable reasoning effort (none/minimal/low). Keep token usage minimal and avoid spawning extra subagents when one pass suffices. Upgrade one tier only when a hard capability gap (such as missing tools or vision) or repeated failure makes the cheapest model unable to complete the job."
            }
            Self::Low => {
                "Economy-first model routing (Tier 2/7). Default to inexpensive, fast, high-efficiency models and low reasoning effort for exploration, file reads, routine edits, summaries, and standard subtasks. Only escalate temporarily to a mid-tier model for a genuinely difficult localized bottleneck, then return to economical models."
            }
            Self::Value => {
                "Value-oriented model routing (Tier 3/7). Assign routine research, mechanical edits, and straightforward checks to cheap models, and use moderately priced workhorse models with low-to-medium reasoning effort for core implementation or synthesis. Keep expensive top-tier models rare and strictly reserved for critical decisions."
            }
            Self::Balanced => {
                "Balanced tiered model routing (Tier 4/7). Match model cost and reasoning effort to task difficulty: use inexpensive lightweight models for quick lookups and boilerplate, capable mainstream models for standard coding and analysis, and stronger higher-priced models with higher effort when tackling complex architecture, subtle debugging, or high-stakes reviews."
            }
            Self::Strong => {
                "Quality-first model routing (Tier 5/7). Default to strong upper-mid or premium models with medium-to-high reasoning effort for planning, implementation, debugging, and verification. Offload only purely mechanical or bulk information-gathering work to cheaper models."
            }
            Self::Flagship => {
                "Flagship-priority model routing (Tier 6/7). Prefer high-tier, premium/expensive flagship models with high reasoning effort (high or xhigh when available) across core planning, implementation, thorough code review, and critical verification. Do not downgrade core reasoning quality just to save API cost."
            }
            Self::Max => {
                "Peak capability regardless of cost (Tier 7/7). Consistently select the strongest, highest-tier / top-priced model in the catalog with the highest available reasoning effort (xhigh, max, or ultra when supported) across coordination, implementation, and independent verification. For high-stakes decisions or complex changes, consider using an independent top-tier review pass to cross-check critical work."
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum TaskPrecision {
    Rapid,
    Quick,
    #[default]
    Standard,
    Thorough,
    Meticulous,
    Proactive,
    Obsessive,
}

impl TaskPrecision {
    pub const ALL: [Self; 7] = [
        Self::Rapid,
        Self::Quick,
        Self::Standard,
        Self::Thorough,
        Self::Meticulous,
        Self::Proactive,
        Self::Obsessive,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rapid => "rapid",
            Self::Quick => "quick",
            Self::Standard => "standard",
            Self::Thorough => "thorough",
            Self::Meticulous => "meticulous",
            Self::Proactive => "proactive",
            Self::Obsessive => "obsessive",
        }
    }

    pub fn level(self) -> u8 {
        match self {
            Self::Rapid => 1,
            Self::Quick => 2,
            Self::Standard => 3,
            Self::Thorough => 4,
            Self::Meticulous => 5,
            Self::Proactive => 6,
            Self::Obsessive => 7,
        }
    }

    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "rapid" => Ok(Self::Rapid),
            "quick" => Ok(Self::Quick),
            "standard" => Ok(Self::Standard),
            "thorough" => Ok(Self::Thorough),
            "meticulous" => Ok(Self::Meticulous),
            "proactive" => Ok(Self::Proactive),
            "obsessive" => Ok(Self::Obsessive),
            _ => Err(Fault::invalid("unsupported task_precision value")),
        }
    }

    pub fn parse_optional(raw: Option<&str>) -> Result<Option<Self>> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            Some(value) => Self::parse(value).map(Some),
            None => Ok(None),
        }
    }

    pub fn builtin_prompt(self) -> &'static str {
        match self {
            Self::Rapid => {
                "Rapid minimal delivery (Tier 1/7). Prioritize speed above all else: deliver the direct answer or smallest working change that satisfies the literal prompt immediately. Skip extra verification passes, slow test suites, unrelated refactoring, and any unrequested extras."
            }
            Self::Quick => {
                "Quick delivery with light check (Tier 2/7). Complete the explicitly stated goal promptly with a focused minimal diff and at most a fast sanity check (such as checking syntax, types, or the primary path). Avoid scope expansion, speculative abstractions, or extra polishing rounds."
            }
            Self::Standard => {
                "Standard balanced delivery (Tier 3/7). Fulfill all explicit requirements cleanly, handle common edge cases, and run the relevant build or targeted tests to verify correctness. Keep the solution maintainable and well-scoped without inventing unsolicited features."
            }
            Self::Thorough => {
                "Thorough detail refinement & testing (Tier 4/7). Carefully inspect and polish implementation details, edge cases, error handling, contracts, and UX/code consistency. Write or update targeted tests, run comprehensive checks and regressions, and proactively fix subtle flaws found along the way."
            }
            Self::Meticulous => {
                "Meticulous audit, comprehensive testing & self-review (Tier 5/7). After finishing the initial working solution, deliberately switch to a strict reviewer mindset and audit every detail: boundary conditions, failure recovery, state/concurrency safety, performance, ergonomics, and regression risks. Close test coverage gaps, refine rough edges, and re-run all relevant checks until clean."
            }
            Self::Proactive => {
                "Proactive scenario craft & iterative refinement (Tier 6/7). First satisfy and rigorously verify every explicit requirement. Then step back into the real-world usage scenario and actively think through high-value things the prompt did not spell out (such as defensive error states, ergonomics, discoverability, boundary resilience, consistency across related touchpoints, and missing tests). Without breaking explicit constraints or introducing risky unasked side effects, plan and complete 1-2 deliberate self-iteration cycles of refinement and full regression verification, and summarize both the requested work and the proactive upgrades."
            }
            Self::Obsessive => {
                "Obsessive extreme craftsmanship & continuous autonomous self-iteration (Tier 7/7). Treat a version that merely satisfies the literal prompt as baseline v1, never the finish line. Continuously examine the task's real-world scenario to conceive high-value details, edge cases, workflow polish, fault tolerance, ergonomics, clarity, architectural cohesion, and test blind spots that the prompt never mentioned. Execute multiple autonomous iteration loops (ideate -> refine -> critically audit -> run full checks/tests -> iterate again) within user constraints and safety boundaries until every detail reaches craft-grade completeness with all checks passing. Clearly report both the baseline deliverable and the key iterative improvements discovered and verified."
            }
        }
    }
}

/// Maps legacy single-axis `task_intensity` values to the two-axis system.
pub fn legacy_pair(raw: Option<&str>) -> Option<(ModelIntensity, TaskPrecision)> {
    match raw?.trim().to_ascii_lowercase().as_str() {
        "light" => Some((ModelIntensity::Low, TaskPrecision::Rapid)),
        "basic" => Some((ModelIntensity::Value, TaskPrecision::Quick)),
        "standard" => Some((ModelIntensity::Balanced, TaskPrecision::Standard)),
        "deep" => Some((ModelIntensity::Strong, TaskPrecision::Thorough)),
        "very_high" => Some((ModelIntensity::Flagship, TaskPrecision::Proactive)),
        "extreme" => Some((ModelIntensity::Max, TaskPrecision::Obsessive)),
        _ => None,
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct GlobalIntensitySettings {
    pub default_model_intensity: ModelIntensity,
    pub default_task_precision: TaskPrecision,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_prompt_overrides: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub precision_prompt_overrides: BTreeMap<String, String>,
    pub revision: i64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct IntensitySettingsUpdate {
    pub default_model_intensity: Option<ModelIntensity>,
    pub default_task_precision: Option<TaskPrecision>,
    pub model_prompt_overrides: Option<BTreeMap<String, String>>,
    pub precision_prompt_overrides: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct IntensityTierCatalogEntry {
    pub id: &'static str,
    pub level: u8,
    pub builtin_prompt: &'static str,
}

#[derive(Clone, Debug, Serialize)]
pub struct IntensityCatalog {
    pub model_intensities: Vec<IntensityTierCatalogEntry>,
    pub task_precisions: Vec<IntensityTierCatalogEntry>,
}

#[derive(Clone, Debug, Serialize)]
pub struct IntensitySettingsResponse {
    pub settings: GlobalIntensitySettings,
    pub catalog: IntensityCatalog,
}

pub fn catalog() -> IntensityCatalog {
    IntensityCatalog {
        model_intensities: ModelIntensity::ALL
            .into_iter()
            .map(|tier| IntensityTierCatalogEntry {
                id: tier.as_str(),
                level: tier.level(),
                builtin_prompt: tier.builtin_prompt(),
            })
            .collect(),
        task_precisions: TaskPrecision::ALL
            .into_iter()
            .map(|tier| IntensityTierCatalogEntry {
                id: tier.as_str(),
                level: tier.level(),
                builtin_prompt: tier.builtin_prompt(),
            })
            .collect(),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EffectiveIntensity {
    pub model: ModelIntensity,
    pub precision: TaskPrecision,
}

impl GlobalIntensitySettings {
    pub fn model_prompt(&self, tier: ModelIntensity) -> &str {
        self.model_prompt_overrides
            .get(tier.as_str())
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| tier.builtin_prompt())
    }

    pub fn precision_prompt(&self, tier: TaskPrecision) -> &str {
        self.precision_prompt_overrides
            .get(tier.as_str())
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| tier.builtin_prompt())
    }

    pub fn resolve(
        &self,
        task_model: Option<&str>,
        task_precision: Option<&str>,
        chat: &ChatSettings,
    ) -> EffectiveIntensity {
        let legacy = legacy_pair(chat.task_intensity.as_deref());
        let model = ModelIntensity::parse_optional(task_model)
            .ok()
            .flatten()
            .or_else(|| {
                ModelIntensity::parse_optional(chat.model_intensity.as_deref())
                    .ok()
                    .flatten()
            })
            .or_else(|| legacy.map(|(m, _)| m))
            .unwrap_or(self.default_model_intensity);
        let precision = TaskPrecision::parse_optional(task_precision)
            .ok()
            .flatten()
            .or_else(|| {
                TaskPrecision::parse_optional(chat.task_precision.as_deref())
                    .ok()
                    .flatten()
            })
            .or_else(|| legacy.map(|(_, p)| p))
            .unwrap_or(self.default_task_precision);
        EffectiveIntensity { model, precision }
    }
}

fn sanitize_overrides(
    raw: BTreeMap<String, String>,
    valid: fn(&str) -> Result<()>,
) -> Result<BTreeMap<String, String>> {
    let mut clean = BTreeMap::new();
    for (key, value) in raw {
        let norm = key.trim().to_ascii_lowercase();
        valid(&norm)?;
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.len() > MAX_OVERRIDE_LEN || trimmed.contains('\0') {
            return Err(Fault::invalid(format!(
                "custom prompt for {norm} exceeds {MAX_OVERRIDE_LEN} bytes or contains NUL"
            )));
        }
        clean.insert(norm, trimmed.to_owned());
    }
    Ok(clean)
}

pub(crate) async fn read_global(db: &mut SqliteConnection) -> Result<GlobalIntensitySettings> {
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
        .bind(PREF_KEY)
        .fetch_optional(db)
        .await?;
    Ok(match raw {
        Some(value) => serde_json::from_str(&value)?,
        None => GlobalIntensitySettings::default(),
    })
}

impl Store {
    /// Codex exposes its own spawn tool rather than the legacy routing tools.
    pub(crate) async fn render_codex_intensity_prompt(
        &self,
        chat: &ChatSettings,
        task_model: Option<&str>,
        task_precision: Option<&str>,
        current_model_id: &str,
        can_spawn: bool,
    ) -> Result<String> {
        let mut db = self.pool.acquire().await?;
        let global = read_global(&mut db).await?;
        let effective = global.resolve(task_model, task_precision, chat);
        let mut result = format!(
            "<subwake_task_intensity>\nThis current policy supersedes any earlier subwake_task_intensity policy in this conversation.\nModel intensity: {} ({}/7). {}\nTask precision: {} ({}/7). {}\n",
            effective.model.as_str(), effective.model.level(), global.model_prompt(effective.model),
            effective.precision.as_str(), effective.precision.level(), global.precision_prompt(effective.precision),
        );
        if can_spawn {
            let mut models = select_models(&mut db).await?;
            for model in &mut models {
                if !model.spec.efforts.is_empty() {
                    let profile = crate::provider::capabilities::read(&mut db, model).await?;
                    model.spec.efforts.retain(|effort| profile.permits_effort(effort));
                }
            }
            let prefs = ModelPreferences::read(&mut db).await?;
            let catalog = format_model_catalog_hint(&models, &prefs, current_model_id);
            result.push_str("For each spawn_agent call, independently match the subtask to a configured model and explicitly pass its id in the model field. Omitting model inherits the parent model and effort, so do not omit it merely for convenience. Respect explicit user model and effort requests. Choose reasoning_effort only from that model's efforts list; omit it for route-default. Do not add agents solely because a model scores highly. Scores are provisional and ordered: algorithms, math, data/statistics, research verification, research design, writing, UI/UX, frontend, browser verification, backend API, databases, architecture, debugging, tests, review, ops, visual/documents, artifacts, autonomous work, coordination. Subscription pricing does not indicate remaining quota.\n");
            result.push_str("Use model_constraint=same_model when the user requires that model, and exact_route when the user requires that configured connection. For automatic recommendations leave the constraint at preferred. Supply required_capabilities when the subtask needs them. If a tool reports a route is unavailable, use the reported reason before considering a different dispatch.\n");
            if !global.model_prompt_overrides.get(effective.model.as_str()).is_some_and(|s| !s.trim().is_empty()) {
                result.push_str(codex_tier_guidance(effective.model));
                result.push('\n');
            }
            if !catalog.is_empty() {
                result.push_str("Configured models:\n");
                result.push_str(&catalog);
                result.push('\n');
            } else if let Some(model) = models.first() {
                result.push_str(&format!("Only configured model: id={} name={:?} model={} efforts=[{}]. If no effort is listed, omit reasoning_effort.\n", model.id, model.spec.name, model.spec.model, model.spec.efforts.join(",")));
            }
            let observations = recent_codex_route_failures(&mut db).await?;
            if !observations.is_empty() {
                result.push_str("Recent route failures (last 15 minutes; availability may have changed):\n");
                for (id, reason) in observations {
                    if models.iter().any(|model| model.id == id) {
                        result.push_str(&format!("- id={id}: {reason}\n"));
                    }
                }
                result.push_str("Prefer another suitable configured route instead of repeatedly selecting a route with a recent billing, access, or quota failure. A retry can be appropriate after the issue is resolved; honor an explicit user request. These observations are not a permanent block.\n");
            }
        }
        result.push_str("</subwake_task_intensity>");
        Ok(result)
    }

    pub async fn intensity_settings(&self) -> Result<GlobalIntensitySettings> {
        read_global(&mut *self.pool.acquire().await?).await
    }

    pub async fn intensity_settings_view(&self) -> Result<IntensitySettingsResponse> {
        Ok(IntensitySettingsResponse {
            settings: self.intensity_settings().await?,
            catalog: catalog(),
        })
    }

    pub async fn update_intensity_settings(
        &self,
        update: IntensitySettingsUpdate,
    ) -> Result<IntensitySettingsResponse> {
        let mut tx = self.write().await?;
        let mut current = read_global(&mut tx).await?;
        let before = current.clone();
        if let Some(model) = update.default_model_intensity {
            current.default_model_intensity = model;
        }
        if let Some(precision) = update.default_task_precision {
            current.default_task_precision = precision;
        }
        if let Some(overrides) = update.model_prompt_overrides {
            current.model_prompt_overrides =
                sanitize_overrides(overrides, |k| ModelIntensity::parse(k).map(|_| ()))?;
        }
        if let Some(overrides) = update.precision_prompt_overrides {
            current.precision_prompt_overrides =
                sanitize_overrides(overrides, |k| TaskPrecision::parse(k).map(|_| ()))?;
        }
        if current != before {
            current.revision += 1;
            sqlx::query(
                "INSERT INTO preferences(key,value) VALUES(?,?)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            )
            .bind(PREF_KEY)
            .bind(serde_json::to_string(&current)?)
            .execute(&mut *tx)
            .await?;
            emit(
                &mut tx,
                "intensity.settings_changed",
                serde_json::to_value(&current)?,
            )
            .await?;
        }
        self.commit(tx).await?;
        Ok(IntensitySettingsResponse {
            settings: current,
            catalog: catalog(),
        })
    }

    pub(crate) async fn render_intensity_prompt(
        &self,
        tier: Tier,
        chat: &ChatSettings,
        task_model: Option<&str>,
        task_precision: Option<&str>,
        current_model_id: &str,
    ) -> Result<String> {
        let mut db = self.pool.acquire().await?;
        let global = read_global(&mut db).await?;
        let effective = global.resolve(task_model, task_precision, chat);
        let mut models = select_models(&mut db).await?;
        for model in &mut models {
            if !model.spec.efforts.is_empty() {
                let profile = crate::provider::capabilities::read(&mut db, model).await?;
                model
                    .spec
                    .efforts
                    .retain(|effort| profile.permits_effort(effort));
            }
        }
        let prefs = ModelPreferences::read(&mut db).await?;
        Ok(format_intensity_prompt(
            tier,
            effective,
            &global,
            &models,
            &prefs,
            current_model_id,
        ))
    }
}

fn codex_tier_guidance(tier: ModelIntensity) -> &'static str {
    match tier {
        ModelIntensity::UltraLow => "For this tier use the cheapest suitable model and lowest viable effort; escalate only for a demonstrated capability gap or failure.",
        ModelIntensity::Low => "For this tier prefer inexpensive models and low effort; use a stronger model for a concrete difficult bottleneck.",
        ModelIntensity::Value => "For this tier use economical models for mechanical work and capable workhorse models at low or medium effort for substantive work; reserve premium models for critical needs.",
        ModelIntensity::Balanced => "For this tier use a lightweight model for mechanical work, a mainstream model at low or medium effort for routine coding, and premium models or higher effort for genuinely difficult requirements, capability gaps, or failed attempts requiring stronger reasoning.",
        ModelIntensity::Strong => "For this tier prefer strong upper-mid or premium models with medium to high effort for substantial work; lighter models remain suitable for mechanical checks.",
        ModelIntensity::Flagship => "For this tier prefer flagship models with high or xhigh effort for core planning, implementation and review; lighter models may handle purely mechanical work.",
        ModelIntensity::Max => "For this tier prioritize the strongest suitable model and its highest available effort for delegated work, including simple work when explicitly requested; availability and explicit user constraints still apply.",
    }
}

fn codex_route_failure(error: &str) -> Option<&'static str> {
    if error.contains("HTTP 402") { Some("HTTP 402 (billing or payment)") }
    else if error.contains("HTTP 401") { Some("HTTP 401 (authentication)") }
    else if error.contains("HTTP 403") { Some("HTTP 403 (access denied)") }
    else if error.contains("HTTP 429") || error.to_ascii_lowercase().contains("usage limit has been reached") { Some("usage or rate limit") }
    else { None }
}

async fn recent_codex_route_failures(db: &mut SqliteConnection) -> Result<Vec<(String, &'static str)>> {
    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT model_id,state,error FROM runs WHERE state IN ('failed','succeeded') AND updated_at>=? ORDER BY updated_at DESC,seq DESC LIMIT 512"
    ).bind(crate::types::now() - 15 * 60 * 1000).fetch_all(db).await?;
    let mut seen = std::collections::HashSet::new();
    Ok(rows.into_iter().filter_map(|(id, state, error)| {
        if !seen.insert(id.clone()) || state != "failed" { return None; }
        codex_route_failure(error.as_deref().unwrap_or("")).map(|reason| (id, reason))
    }).collect())
}

pub(crate) fn format_intensity_prompt(
    tier: Tier,
    effective: EffectiveIntensity,
    global: &GlobalIntensitySettings,
    models: &[Model],
    prefs: &ModelPreferences,
    current_model_id: &str,
) -> String {
    let model_directive = global.model_prompt(effective.model);
    let precision_directive = global.precision_prompt(effective.precision);
    let model_role_rule = model_role_guidance(tier, effective.model);
    let precision_role_rule = precision_role_guidance(tier, effective.precision);
    let catalog_lines = format_model_catalog_hint(models, prefs, current_model_id);
    let catalog_block = if catalog_lines.is_empty() {
        String::new()
    } else {
        format!(
            "\nConfigured models (known API prices first):\n\
             Match the task to its two or three most relevant scores. Visual design uses UI/UX and visual/documents; UI implementation uses frontend and browser verification; backend work uses backend API, debugging and test design. Scores are provisional, 1-10, and a missing score means unknown. When candidates are similarly suitable, use the user's ranked preference and compare known cost. Respect configured specialist bindings and explicit user constraints. Pick an unrated model only for a concrete reason such as a required capability or availability. Prices and ratings do not indicate remaining subscription quota.\n\
             For every tool call that selects a model, use ONLY an effort listed in efforts=[...]. For efforts=route-default, omit effort or send null. Score baselines and reference_standard are informational; reference_standard is shown only if the current route permits that level. Do not use an advisory effort just because it appears in a reference.\n\
             Score order: algorithms, math, data/statistics, research verification, research design, writing, UI/UX, frontend implementation, browser verification, backend API, databases, architecture, debugging, test design, independent review, ops/delivery, visual/documents, artifact creation, long autonomous work, coordination. A question mark is unverified and a dash indicates unsupported input.\n{catalog_lines}"
        )
    };

    format!(
        "\n<task_intensity_policy>\n\
         <model_intensity tier=\"{}\" level=\"{}/7\">\n\
         {model_directive}\n\
         {model_role_rule}{catalog_block}\n\
         </model_intensity>\n\
         <task_precision tier=\"{}\" level=\"{}/7\">\n\
         {precision_directive}\n\
         {precision_role_rule}\n\
         </task_precision>\n\
         </task_intensity_policy>",
        effective.model.as_str(),
        effective.model.level(),
        effective.precision.as_str(),
        effective.precision.level(),
    )
}

// Note: Avoid cross-tier identity phrases ("Global Coordinator", "workstream manager",
// "execution worker") in role rules so tier identity markers remain unambiguous.
fn model_role_guidance(tier: Tier, level: ModelIntensity) -> &'static str {
    match tier {
        Tier::Coordinator => match level {
            ModelIntensity::UltraLow | ModelIntensity::Low => {
                "When delegating with delegate_task, spawn_agent, or start_manager, inspect available models (via the catalog above or list_models) and pass economical model_id and lower effort values; pass a lower model_intensity on routine subtasks when helpful. Switch your own step model with set_model only if needed."
            }
            ModelIntensity::Value | ModelIntensity::Balanced => {
                "When delegating, use the catalog above to choose a model for the actual subtask. For a bounded task, choose a suitable mainstream model and use low or medium effort where available. Use a lighter model for mechanical checks. Reserve premium or high effort for a clearly difficult requirement, a concrete capability gap, or a failed attempt that needs stronger reasoning. A transient provider error alone calls for a similarly suitable available model. Do not add review agents merely because a model scores highly."
            }
            ModelIntensity::Strong | ModelIntensity::Flagship | ModelIntensity::Max => {
                "When delegating with delegate_task, spawn_agent, or start_manager, actively choose strong/top-tier model_id and high reasoning effort from the catalog above or list_models for planning, implementation, and review rather than leaving high-stakes work on a weak entry."
            }
        },
        Tier::Manager | Tier::Responsibility => match level {
            ModelIntensity::UltraLow | ModelIntensity::Low => {
                "When dispatching subagents via spawn_agent or follow_up_task, pick the most cost-effective capable model_id and low effort from the catalog above or list_models, keeping agent fan-out lean."
            }
            ModelIntensity::Value | ModelIntensity::Balanced => {
                "When dispatching subagents, use the catalog above to choose a model for the actual subtask. For a bounded task, choose a suitable mainstream model and use low or medium effort where available. Use a lighter model for mechanical checks. Reserve premium or high effort for a clearly difficult requirement, a concrete capability gap, or a failed attempt that needs stronger reasoning. A transient provider error alone calls for a similarly suitable available model. Do not add review agents merely because a model scores highly."
            }
            ModelIntensity::Strong | ModelIntensity::Flagship | ModelIntensity::Max => {
                "When dispatching subagents via spawn_agent or follow_up_task, select premium/flagship model_id and high effort for core implementation, debugging, and dedicated verification passes."
            }
        },
        Tier::Worker | Tier::Quick => match level {
            ModelIntensity::UltraLow | ModelIntensity::Low => {
                "Stay cost-efficient: avoid unnecessary model escalations, keep reasoning concise, and if you were started on an overly expensive model for a trivial task you may step down with set_model."
            }
            ModelIntensity::Value | ModelIntensity::Balanced => {
                "Keep your assigned model for normal steps; call list_models and set_model only if a clear capability mismatch or hard reasoning bottleneck warrants switching."
            }
            ModelIntensity::Strong | ModelIntensity::Flagship | ModelIntensity::Max => {
                "Prioritize reasoning accuracy over token savings; if your current model lacks the depth or capabilities needed for this task, call list_models and upgrade with set_model and higher effort."
            }
        },
    }
}

fn precision_role_guidance(tier: Tier, level: TaskPrecision) -> &'static str {
    match tier {
        Tier::Coordinator => match level {
            TaskPrecision::Rapid | TaskPrecision::Quick => {
                "Keep task briefs crisp and lightweight without heavy check matrices; accept satisfactory results promptly once the core request is met."
            }
            TaskPrecision::Standard => {
                "Include clear objectives and essential verification checks when dispatching, and review returned evidence before accepting."
            }
            TaskPrecision::Thorough | TaskPrecision::Meticulous => {
                "Require concrete verification checks, edge-case coverage, and tests in task briefs. Before calling review_task, scrutinize the returned evidence and use follow_up_task if checks or details look incomplete."
            }
            TaskPrecision::Proactive | TaskPrecision::Obsessive => {
                "Do not settle for a minimal literal first pass. Instruct project leads and subagents to verify the baseline thoroughly, brainstorm high-value unstated scenario details, and iterate before returning. On review, critically evaluate whether another follow_up_task refinement pass would meaningfully elevate quality, resilience, or ergonomics before accepting."
            }
        },
        Tier::Manager | Tier::Responsibility => match level {
            TaskPrecision::Rapid | TaskPrecision::Quick => {
                "Organize minimal direct execution without spawning extra review subagents; return as soon as the core requirement is completed."
            }
            TaskPrecision::Standard => {
                "Break down work cleanly, require core checks from subagents, verify evidence, and deliver a solid result."
            }
            TaskPrecision::Thorough | TaskPrecision::Meticulous => {
                "Enforce careful detail polish, edge-case handling, and automated testing. When warranted, assign an independent verification/review pass or send follow_up_task revisions before accepting and reporting up."
            }
            TaskPrecision::Proactive | TaskPrecision::Obsessive => {
                "Treat the first passing implementation as baseline v1. Proactively identify unspoken scenario gaps, UX/API roughness, error-recovery edge cases, and missing tests; drive iterative follow_up_task or dedicated review/polish subagents across multiple refinement passes until craft-grade quality is verified."
            }
        },
        Tier::Worker => match level {
            TaskPrecision::Rapid | TaskPrecision::Quick => {
                "Go straight to the minimal working change. Skip slow full-suite runs unless explicitly required by acceptance checks, and avoid touching unrelated files."
            }
            TaskPrecision::Standard => {
                "Implement the full requirement cleanly, verify with the relevant build or targeted tests, and report concrete evidence."
            }
            TaskPrecision::Thorough | TaskPrecision::Meticulous => {
                "Inspect surrounding conventions, tighten edge cases and error paths, add or update tests, perform a thorough self-review of your diff, and re-run checks until everything passes cleanly."
            }
            TaskPrecision::Proactive | TaskPrecision::Obsessive => {
                "After achieving a working baseline v1, actively pause and critique your own work from the end-user/operator perspective: identify unspoken scenario needs, subtle polish points, defensive guards, and test blind spots. Implement high-value refinements iteratively within task constraints, re-verify all checks after each pass, and report both baseline completion and the iterative enhancements verified."
            }
        },
        Tier::Quick => match level {
            TaskPrecision::Rapid | TaskPrecision::Quick => {
                "Respond directly and concisely; if editing files, make the minimal targeted change without extra rounds of checking or unsolicited expansion."
            }
            TaskPrecision::Standard => {
                "Provide a thorough, accurate answer or cleanly verified change covering the stated request and obvious edge cases."
            }
            TaskPrecision::Thorough | TaskPrecision::Meticulous => {
                "Double-check details, edge cases, failure modes, and tests carefully before concluding; self-review your answer or edits to eliminate subtle gaps."
            }
            TaskPrecision::Proactive | TaskPrecision::Obsessive => {
                "Go beyond a literal minimum answer or first-pass edit: think through unstated needs in this scenario, surface or implement high-value refinements and edge-case protections within constraints, iterate and verify thoroughly, and highlight the extra polish delivered."
            }
        },
    }
}

fn format_model_catalog_hint(
    models: &[Model],
    prefs: &ModelPreferences,
    current_model_id: &str,
) -> String {
    if models.len() <= 1 {
        return String::new();
    }
    let mut ranked: Vec<(Option<f64>, Option<usize>, &Model)> = models
        .iter()
        .map(|model| {
            let cost = combined_price(model);
            let pref_rank = prefs
                .preferences
                .iter()
                .position(|slot| slot.as_deref() == Some(model.id.as_str()))
                .map(|idx| idx + 1);
            (cost, pref_rank, model)
        })
        .collect();
    // Sort priced models cheapest -> most expensive, then unpriced by preference rank & name.
    ranked.sort_by(|a, b| match (a.0, b.0) {
        (Some(pa), Some(pb)) => pa
            .partial_cmp(&pb)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.unwrap_or(usize::MAX).cmp(&b.1.unwrap_or(usize::MAX)))
            .then_with(|| a.2.id.cmp(&b.2.id)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => {
            a.1.unwrap_or(usize::MAX)
                .cmp(&b.1.unwrap_or(usize::MAX))
                .then_with(|| a.2.spec.name.cmp(&b.2.spec.name))
        }
    });

    let reference: BTreeMap<_, _> = MODEL_ROUTING_REFERENCE
        .lines()
        .filter_map(|line| line.split_once('\t'))
        .collect();
    let mut lines = Vec::new();
    for (_, pref_rank, model) in ranked.into_iter().take(CATALOG_PROMPT_LIMIT) {
        let price_label = match (
            model.spec.auth,
            model.spec.input_price,
            model.spec.output_price,
        ) {
            (ModelAuth::Chatgpt, _, _) => "price=subscription quota=unknown".to_owned(),
            (_, Some(i), Some(o)) if i == 0.0 && o == 0.0 => "price=free".to_owned(),
            (_, Some(i), Some(o)) => format!("price=in:{i}/out:{o}"),
            (_, Some(i), None) => format!("price=in:{i}"),
            (_, None, Some(o)) => format!("price=out:{o}"),
            (_, None, None) => "price=unlisted".to_owned(),
        };
        let efforts = if model.spec.efforts.is_empty() {
            "efforts=route-default".to_owned()
        } else {
            format!("efforts=[{}]", model.spec.efforts.join(","))
        };
        let rank_tag = pref_rank.map(|r| format!(" pref=#{r}")).unwrap_or_default();
        let current_tag = if model.id == current_model_id {
            " [current]"
        } else {
            ""
        };
        let vision_tag = if model.spec.image_input {
            " vision"
        } else {
            ""
        };
        let slug = model.spec.model.to_ascii_lowercase();
        let ratings = reference
            .get(slug.as_str())
            .copied()
            .unwrap_or("scores=unrated");
        let (ratings, legacy) = ratings
            .split_once(" legacy_effort=")
            .unwrap_or((ratings, ""));
        let ratings = ratings.split(" score_effort=").next().unwrap_or(ratings);
        let standard = legacy.split('/').nth(2).filter(|level| {
            model
                .spec
                .efforts
                .iter()
                .any(|effort| effort.as_str() == *level)
        });
        let reference_effort = standard
            .map(|level| format!(" reference_standard={level}"))
            .unwrap_or_default();
        lines.push(format!(
            "- id={} name={:?} model={} ({price_label}, {efforts}{vision_tag}{rank_tag}){current_tag} {ratings}{reference_effort}",
            model.id, model.spec.name, model.spec.model
        ));
    }
    lines.join("\n")
}

fn combined_price(model: &Model) -> Option<f64> {
    if model.spec.auth == ModelAuth::Chatgpt {
        return None;
    }
    match (model.spec.input_price, model.spec.output_price) {
        (Some(i), Some(o)) => Some(i + o),
        (Some(i), None) => Some(i),
        (None, Some(o)) => Some(o),
        (None, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::registry::{ModelSpec, Wire};

    #[test]
    fn codex_guidance_varies_by_tier_and_classifies_route_failures() {
        let advice: Vec<_> = ModelIntensity::ALL.into_iter().map(codex_tier_guidance).collect();
        assert_eq!(advice.iter().collect::<std::collections::HashSet<_>>().len(), 7);
        assert!(advice[3].contains("mainstream") && advice[3].contains("genuinely difficult"));
        assert!(advice[5].contains("flagship") && advice[6].contains("highest available effort"));
        for code in [401, 402, 403, 429] {
            assert!(codex_route_failure(&format!("model service returned HTTP {code}")).is_some());
        }
        assert!(codex_route_failure("The usage limit has been reached").is_some());
        assert_eq!(codex_route_failure("model service returned HTTP 503"), None);
        assert_eq!(codex_route_failure("invalid reasoning effort"), None);
    }

    fn sample_model(
        id: &str,
        name: &str,
        slug: &str,
        input_price: Option<f64>,
        output_price: Option<f64>,
        efforts: &[&str],
    ) -> Model {
        Model {
            id: id.into(),
            spec: ModelSpec {
                name: name.into(),
                model: slug.into(),
                url: "http://127.0.0.1:8000/v1".into(),
                wire: Wire::ChatCompletions,
                auth: ModelAuth::Api,
                context_tokens: 128_000,
                efforts: efforts.iter().map(|s| (*s).to_owned()).collect(),
                service_tiers: vec![],
                image_input: false,
                input_price,
                output_price,
                api_key_env: None,
                stream: true,
                verbosity: None,
                truncation_bytes: None,
                auto_compact_tokens: None,
            },
            encrypted_key: false,
            service_id: None,
            key_epoch: "epoch".into(),
        }
    }

    #[test]
    fn resolves_precedence_and_legacy_fallback() {
        let global = GlobalIntensitySettings {
            default_model_intensity: ModelIntensity::Value,
            default_task_precision: TaskPrecision::Thorough,
            ..Default::default()
        };
        // Global default when chat has nothing
        let empty_chat = ChatSettings::default();
        assert_eq!(
            global.resolve(None, None, &empty_chat),
            EffectiveIntensity {
                model: ModelIntensity::Value,
                precision: TaskPrecision::Thorough,
            }
        );

        // Legacy task_intensity maps when explicit axes absent
        let legacy_chat = ChatSettings {
            task_intensity: Some("extreme".into()),
            ..Default::default()
        };
        assert_eq!(
            global.resolve(None, None, &legacy_chat),
            EffectiveIntensity {
                model: ModelIntensity::Max,
                precision: TaskPrecision::Obsessive,
            }
        );

        // Explicit chat axes override legacy, and task axes override chat
        let explicit_chat = ChatSettings {
            task_intensity: Some("extreme".into()),
            model_intensity: Some("low".into()),
            task_precision: Some("meticulous".into()),
            ..Default::default()
        };
        assert_eq!(
            global.resolve(None, None, &explicit_chat),
            EffectiveIntensity {
                model: ModelIntensity::Low,
                precision: TaskPrecision::Meticulous,
            }
        );
        assert_eq!(
            global.resolve(Some("flagship"), Some("rapid"), &explicit_chat),
            EffectiveIntensity {
                model: ModelIntensity::Flagship,
                precision: TaskPrecision::Rapid,
            }
        );
    }

    #[test]
    fn prompt_contains_cheapest_first_catalog_and_no_cross_tier_markers() {
        let global = GlobalIntensitySettings::default();
        let models = vec![
            sample_model(
                "m-exp",
                "Opus Max",
                "opus-max",
                Some(15.0),
                Some(75.0),
                &["high", "xhigh"],
            ),
            sample_model(
                "m-cheap",
                "Mini Fast",
                "mini-fast",
                Some(0.15),
                Some(0.6),
                &["low"],
            ),
            sample_model(
                "m-mid",
                "Main Pro",
                "main-pro",
                Some(2.5),
                Some(10.0),
                &["medium", "high"],
            ),
        ];
        let prefs = ModelPreferences {
            preferences: [Some("m-mid".into()), None, None, None, None],
        };
        for tier in [Tier::Coordinator, Tier::Manager, Tier::Worker, Tier::Quick] {
            for model in ModelIntensity::ALL {
                for precision in TaskPrecision::ALL {
                    let rendered = format_intensity_prompt(
                        tier,
                        EffectiveIntensity { model, precision },
                        &global,
                        &models,
                        &prefs,
                        "m-mid",
                    );
                    assert!(!rendered.contains("Global Coordinator"));
                    assert!(!rendered.contains("workstream manager"));
                    assert!(!rendered.contains("execution worker"));
                    let cheap_pos = rendered.find("id=m-cheap").unwrap();
                    let mid_pos = rendered.find("id=m-mid").unwrap();
                    let exp_pos = rendered.find("id=m-exp").unwrap();
                    assert!(cheap_pos < mid_pos && mid_pos < exp_pos);
                    assert!(rendered.contains("id=m-mid"));
                    assert!(rendered.contains("[current]"));
                }
            }
        }
    }

    #[test]
    fn routing_prompt_distinguishes_reference_scores_and_subscription_cost() {
        let mut newer = sample_model(
            "new",
            "New Sol",
            "gpt-6.2-sol",
            Some(0.0),
            Some(0.0),
            &["low", "medium"],
        );
        newer.spec.auth = ModelAuth::Chatgpt;
        let sonnet = sample_model("sonnet", "Sonnet", "claude-sonnet-5-5", None, None, &[]);
        let older = sample_model("old", "Old Sol", "gpt-6-sol", None, None, &["low"]);
        let prefs = ModelPreferences {
            preferences: [Some("new".into()), None, None, None, None],
        };
        let rendered = format_model_catalog_hint(&[newer, older, sonnet], &prefs, "new");
        let new_row = rendered.lines().find(|row| row.contains("id=new")).unwrap();
        let old_row = rendered.lines().find(|row| row.contains("id=old")).unwrap();
        assert!(new_row.contains("price=subscription quota=unknown"));
        assert!(new_row.contains("pref=#1"));
        assert!(new_row.contains("scores=7,7,7,"));
        assert!(new_row.contains("reference_standard=medium"));
        let sonnet_row = rendered
            .lines()
            .find(|row| row.contains("id=sonnet"))
            .unwrap();
        assert!(sonnet_row.contains("efforts=route-default"));
        assert!(!sonnet_row.contains("reference_standard="));
        assert!(!rendered.contains("legacy_effort="));
        assert!(old_row.contains("scores=unrated"));
    }

    #[test]
    fn custom_override_replaces_builtin_prompt() {
        let mut global = GlobalIntensitySettings::default();
        global
            .precision_prompt_overrides
            .insert("obsessive".into(), "CUSTOM_OBSESSIVE_RULE".into());
        assert_eq!(
            global.precision_prompt(TaskPrecision::Obsessive),
            "CUSTOM_OBSESSIVE_RULE"
        );
        assert_ne!(
            global.precision_prompt(TaskPrecision::Rapid),
            "CUSTOM_OBSESSIVE_RULE"
        );
    }
}
