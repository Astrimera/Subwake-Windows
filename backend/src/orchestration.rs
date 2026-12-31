use crate::agents::Tier;
use crate::error::{Fault, Result};
use crate::provider::registry::{Model, select_models};
use crate::store::{Store, emit};
use serde::{Deserialize, Serialize};
use sqlx::SqliteConnection;
use std::collections::BTreeMap;

const PREF_KEY: &str = "orchestration_settings";
const MAX_LIST_ITEMS: usize = 24;
const MAX_ITEM_LEN: usize = 200;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum TaskKind {
    Implementation,
    AdvisorPlan,
    AdvisorCopy,
    CodeReview,
    BrowserResearch,
}

impl TaskKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Implementation => "implementation",
            Self::AdvisorPlan => "advisor_plan",
            Self::AdvisorCopy => "advisor_copy",
            Self::CodeReview => "code_review",
            Self::BrowserResearch => "browser_research",
        }
    }

    pub fn label_zh(self) -> &'static str {
        match self {
            Self::Implementation => "模块实现",
            Self::AdvisorPlan => "独立方案顾问",
            Self::AdvisorCopy => "文案与交互顾问",
            Self::CodeReview => "独立代码审查",
            Self::BrowserResearch => "浏览器与深度调研",
        }
    }

    pub fn orchestration_role(self) -> OrchestrationRole {
        match self {
            Self::Implementation => OrchestrationRole::Worker,
            Self::AdvisorPlan | Self::AdvisorCopy => OrchestrationRole::Advisor,
            Self::CodeReview => OrchestrationRole::Reviewer,
            Self::BrowserResearch => OrchestrationRole::BrowserResearch,
        }
    }

    pub fn enforces_read_only(self) -> bool {
        matches!(
            self,
            Self::AdvisorPlan | Self::AdvisorCopy | Self::CodeReview
        )
    }

    pub fn denies_shell(self) -> bool {
        matches!(self, Self::AdvisorPlan | Self::AdvisorCopy)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum OrchestrationRole {
    Lead,
    Advisor,
    Worker,
    Reviewer,
    BrowserResearch,
}

impl OrchestrationRole {
    pub const ALL: [Self; 5] = [
        Self::Lead,
        Self::Advisor,
        Self::Worker,
        Self::Reviewer,
        Self::BrowserResearch,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lead => "lead",
            Self::Advisor => "advisor",
            Self::Worker => "worker",
            Self::Reviewer => "reviewer",
            Self::BrowserResearch => "browser_research",
        }
    }

    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "lead" => Ok(Self::Lead),
            "advisor" => Ok(Self::Advisor),
            "worker" => Ok(Self::Worker),
            "reviewer" => Ok(Self::Reviewer),
            "browser_research" => Ok(Self::BrowserResearch),
            _ => Err(Fault::invalid("unsupported orchestration role key")),
        }
    }

    pub fn label_en(self) -> &'static str {
        match self {
            Self::Lead => "Lead / Orchestrator (UX, decomposition, small edits, final synthesis)",
            Self::Advisor => "Advisor (blind independent plans, copy & UX consultation, read-only)",
            Self::Worker => "Heavy Module Builder (interface-frozen backend, algorithms, data/perf)",
            Self::Reviewer => "Independent Code Reviewer (two-tier blocking gate, read-only)",
            Self::BrowserResearch => "Browser & Deep Research Specialist (multi-step web/app flows)",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct RoleModelBinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

impl RoleModelBinding {
    fn clear_model(&mut self, model_id: &str) -> bool {
        if self.model_id.as_deref() == Some(model_id) {
            self.model_id = None;
            self.effort = None;
            return true;
        }
        false
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct RoleModelBindings {
    pub lead: RoleModelBinding,
    pub advisor: RoleModelBinding,
    pub worker: RoleModelBinding,
    pub reviewer: RoleModelBinding,
    pub browser_research: RoleModelBinding,
}

impl RoleModelBindings {
    pub fn get(&self, role: OrchestrationRole) -> &RoleModelBinding {
        match role {
            OrchestrationRole::Lead => &self.lead,
            OrchestrationRole::Advisor => &self.advisor,
            OrchestrationRole::Worker => &self.worker,
            OrchestrationRole::Reviewer => &self.reviewer,
            OrchestrationRole::BrowserResearch => &self.browser_research,
        }
    }

    fn all_mut(&mut self) -> [&mut RoleModelBinding; 5] {
        [
            &mut self.lead,
            &mut self.advisor,
            &mut self.worker,
            &mut self.reviewer,
            &mut self.browser_research,
        ]
    }

    fn clear_model(&mut self, model_id: &str) -> bool {
        let mut changed = false;
        for slot in self.all_mut() {
            if slot.clear_model(model_id) {
                changed = true;
            }
        }
        changed
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct ReviewGateConfig {
    pub enabled: bool,
    pub max_rounds: u8,
    pub default_effort: String,
    pub high_risk_effort: String,
    pub high_risk_patterns: Vec<String>,
    pub blocking_categories: Vec<String>,
}

impl Default for ReviewGateConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_rounds: 2,
            default_effort: "high".into(),
            high_risk_effort: "xhigh".into(),
            high_risk_patterns: default_high_risk_patterns(),
            blocking_categories: default_blocking_categories(),
        }
    }
}

impl ReviewGateConfig {
    pub fn matched_high_risk_patterns(&self, paths: &[String], text: &str) -> Vec<String> {
        let lower_paths: Vec<String> = paths.iter().map(|p| p.to_ascii_lowercase()).collect();
        let lower_text = text.to_ascii_lowercase();
        let mut matched = Vec::new();
        for pattern in &self.high_risk_patterns {
            let needle = pattern.trim().to_ascii_lowercase();
            if needle.is_empty() {
                continue;
            }
            if lower_paths.iter().any(|p| p.contains(&needle)) || lower_text.contains(&needle) {
                matched.push(pattern.clone());
            }
        }
        matched
    }
}

fn default_high_risk_patterns() -> Vec<String> {
    [
        "auth",
        "login",
        "permission",
        "rbac",
        "billing",
        "payment",
        "price",
        "money",
        "finance",
        "secret",
        "token",
        "webhook",
        "notify",
        "email",
        "migration",
        "schema",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

fn default_blocking_categories() -> Vec<String> {
    [
        "算错钱或核心计算逻辑错误",
        "丢数据或数据损坏",
        "越权、认证绕过或权限边界失效",
        "对外发错消息或误触发外部副作用",
        "导致发布事故或核心流程不可用",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

fn default_ask_first_checklist() -> Vec<String> {
    [
        "删除数据或不可逆清空状态",
        "停服或中断正在运行的服务",
        "花钱或产生额外固定费用",
        "对外发消息（公开评论、通知他人等）",
        "未经要求擅自改变产品方向或推翻现有视觉风格",
        "新建、轮换或吊销密钥凭据",
        "修改系统或协作权限",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

fn default_true() -> bool {
    true
}

/// Applies only to automatic mid-run commentary. Explicit reports, requests
/// for help, approvals and terminal results always use the normal delivery path.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgressWakeups {
    #[default]
    Adaptive,
    All,
    ManualOnly,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct OrchestrationSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub progress_wakeups: ProgressWakeups,
    pub roles: RoleModelBindings,
    pub review_gate: ReviewGateConfig,
    pub ask_first_checklist: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_rules: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub role_rules: BTreeMap<String, String>,
    pub revision: i64,
}

impl Default for OrchestrationSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            progress_wakeups: ProgressWakeups::default(),
            roles: RoleModelBindings::default(),
            review_gate: ReviewGateConfig::default(),
            ask_first_checklist: default_ask_first_checklist(),
            global_rules: None,
            role_rules: BTreeMap::new(),
            revision: 0,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct OrchestrationSettingsUpdate {
    pub expected_revision: Option<i64>,
    pub enabled: Option<bool>,
    pub progress_wakeups: Option<ProgressWakeups>,
    pub roles: Option<RoleModelBindings>,
    pub review_gate: Option<ReviewGateConfig>,
    pub ask_first_checklist: Option<Vec<String>>,
    pub global_rules: Option<String>,
    pub role_rules: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedTaskRoute {
    pub model_id: Option<String>,
    pub effort: Option<String>,
    pub high_risk_matches: Vec<String>,
}

fn normalize_opt_str(value: Option<String>, limit: usize, field: &str) -> Result<Option<String>> {
    match value {
        None => Ok(None),
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.len() > limit || trimmed.contains('\0') {
                return Err(Fault::invalid(format!(
                    "{field} exceeds {limit} bytes or contains NUL"
                )));
            }
            Ok(Some(trimmed.to_owned()))
        }
    }
}

fn sanitize_string_list(items: Vec<String>, field: &str) -> Result<Vec<String>> {
    if items.len() > MAX_LIST_ITEMS {
        return Err(Fault::invalid(format!(
            "{field} accepts at most {MAX_LIST_ITEMS} items"
        )));
    }
    let mut clean = Vec::new();
    for raw in items {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.len() > MAX_ITEM_LEN || trimmed.contains('\0') {
            return Err(Fault::invalid(format!(
                "{field} item exceeds {MAX_ITEM_LEN} bytes or contains NUL"
            )));
        }
        if !clean.iter().any(|existing: &String| existing == trimmed) {
            clean.push(trimmed.to_owned());
        }
    }
    Ok(clean)
}

fn sanitize_role_rules(raw: BTreeMap<String, String>) -> Result<BTreeMap<String, String>> {
    let mut clean = BTreeMap::new();
    for (key, value) in raw {
        let role = OrchestrationRole::parse(&key)?;
        let trimmed = value.trim();
        if trimmed.is_empty() {
            continue;
        }
        crate::store::prompt_injection::validate_prompt_text(
            &format!("role rule for {}", role.as_str()), trimmed,
        )?;
        clean.insert(role.as_str().to_owned(), trimmed.to_owned());
    }
    Ok(clean)
}

async fn validate_binding(
    db: &mut SqliteConnection,
    binding: &mut RoleModelBinding,
    label: &str,
) -> Result<()> {
    binding.model_id = normalize_opt_str(binding.model_id.take(), 128, label)?;
    binding.effort = normalize_opt_str(binding.effort.take(), 32, &format!("{label}.effort"))?;
    if let Some(model_id) = binding.model_id.as_deref() {
        let registered: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM model_registry WHERE id=?)")
                .bind(model_id)
                .fetch_one(&mut *db)
                .await?;
        if !registered {
            return Err(Fault::invalid(format!(
                "model bound to {label} is not registered"
            )));
        }
        if let Some(effort) = binding.effort.as_deref() {
            crate::provider::capabilities::selection::choose(
                db,
                &[],
                Some(model_id),
                None,
                Some(effort),
            )
            .await?;
        }
    } else {
        binding.effort = None;
    }
    Ok(())
}

fn validate_review_gate(gate: &mut ReviewGateConfig) -> Result<()> {
    if !(1..=5).contains(&gate.max_rounds) {
        return Err(Fault::invalid("review_gate.max_rounds must be in 1..=5"));
    }
    gate.default_effort =
        normalize_opt_str(Some(gate.default_effort.clone()), 32, "review_gate.default_effort")?
            .unwrap_or_else(|| "high".into());
    gate.high_risk_effort = normalize_opt_str(
        Some(gate.high_risk_effort.clone()),
        32,
        "review_gate.high_risk_effort",
    )?
    .unwrap_or_else(|| "xhigh".into());
    gate.high_risk_patterns = sanitize_string_list(
        std::mem::take(&mut gate.high_risk_patterns),
        "review_gate.high_risk_patterns",
    )?;
    gate.blocking_categories = sanitize_string_list(
        std::mem::take(&mut gate.blocking_categories),
        "review_gate.blocking_categories",
    )?;
    Ok(())
}

pub(crate) async fn read_global(db: &mut SqliteConnection) -> Result<OrchestrationSettings> {
    let raw: Option<String> =
        sqlx::query_scalar("SELECT value FROM preferences WHERE key=?")
            .bind(PREF_KEY)
            .fetch_optional(db)
            .await?;
    Ok(match raw {
        Some(value) => serde_json::from_str(&value)?,
        None => OrchestrationSettings::default(),
    })
}

pub(crate) async fn remove_model(db: &mut SqliteConnection, model_id: &str) -> Result<()> {
    let mut current = read_global(db).await?;
    if current.roles.clear_model(model_id) {
        current.revision += 1;
        sqlx::query(
            "INSERT INTO preferences(key,value) VALUES(?,?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(PREF_KEY)
        .bind(serde_json::to_string(&current)?)
        .execute(&mut *db)
        .await?;
        emit(
            db,
            "orchestration.settings_changed",
            serde_json::to_value(&current)?,
        )
        .await?;
    }
    Ok(())
}

pub(crate) fn resolve_task_route(
    settings: &OrchestrationSettings,
    models: &[Model],
    task_kind: TaskKind,
    high_risk_paths: &[String],
    brief: &str,
) -> ResolvedTaskRoute {
    let high_risk_matches = if task_kind == TaskKind::CodeReview && settings.review_gate.enabled {
        settings
            .review_gate
            .matched_high_risk_patterns(high_risk_paths, brief)
    } else {
        Vec::new()
    };
    if !settings.enabled {
        return ResolvedTaskRoute {
            model_id: None,
            effort: None,
            high_risk_matches,
        };
    }
    let binding = settings.roles.get(task_kind.orchestration_role());
    let bound_model = binding
        .model_id
        .as_deref()
        .and_then(|id| models.iter().find(|m| m.id == id));
    let model_id = bound_model.map(|m| m.id.clone());
    let desired_effort = if task_kind == TaskKind::CodeReview && settings.review_gate.enabled {
        if !high_risk_matches.is_empty() {
            Some(settings.review_gate.high_risk_effort.as_str())
        } else {
            binding
                .effort
                .as_deref()
                .or(Some(settings.review_gate.default_effort.as_str()))
        }
    } else {
        binding.effort.as_deref()
    };
    let effort = match (bound_model, desired_effort) {
        (Some(model), Some(level)) if model.spec.efforts.iter().any(|e| e == level) => {
            Some(level.to_owned())
        }
        // If high-risk effort (e.g. xhigh) isn't supported by this model, fall back to default_effort (e.g. high).
        (Some(model), Some(_))
            if task_kind == TaskKind::CodeReview
                && model
                    .spec
                    .efforts
                    .iter()
                    .any(|e| e == &settings.review_gate.default_effort) =>
        {
            Some(settings.review_gate.default_effort.clone())
        }
        _ => None,
    };
    ResolvedTaskRoute {
        model_id,
        effort,
        high_risk_matches,
    }
}

pub(crate) fn select_compatible_review_effort(
    settings: &OrchestrationSettings,
    model: &Model,
    is_high_risk: bool,
) -> Option<String> {
    if !settings.enabled || !settings.review_gate.enabled {
        return None;
    }
    if is_high_risk
        && model
            .spec
            .efforts
            .iter()
            .any(|e| e == &settings.review_gate.high_risk_effort)
    {
        return Some(settings.review_gate.high_risk_effort.clone());
    }
    if model
        .spec
        .efforts
        .iter()
        .any(|e| e == &settings.review_gate.default_effort)
    {
        return Some(settings.review_gate.default_effort.clone());
    }
    None
}

impl Store {
    pub async fn orchestration_settings(&self) -> Result<OrchestrationSettings> {
        read_global(&mut *self.pool.acquire().await?).await
    }

    pub async fn update_orchestration_settings(
        &self,
        update: OrchestrationSettingsUpdate,
    ) -> Result<OrchestrationSettings> {
        let mut tx = self.write().await?;
        let mut current = read_global(&mut tx).await?;
        if update.expected_revision.is_some_and(|rev| rev != current.revision) {
            return Err(Fault::conflict("settings have changed elsewhere"));
        }
        let before = current.clone();
        if let Some(enabled) = update.enabled {
            current.enabled = enabled;
        }
        if let Some(wakeups) = update.progress_wakeups {
            current.progress_wakeups = wakeups;
        }
        if let Some(mut roles) = update.roles {
            validate_binding(&mut tx, &mut roles.lead, "roles.lead").await?;
            validate_binding(&mut tx, &mut roles.advisor, "roles.advisor").await?;
            validate_binding(&mut tx, &mut roles.worker, "roles.worker").await?;
            validate_binding(&mut tx, &mut roles.reviewer, "roles.reviewer").await?;
            validate_binding(
                &mut tx,
                &mut roles.browser_research,
                "roles.browser_research",
            )
            .await?;
            current.roles = roles;
        }
        if let Some(mut gate) = update.review_gate {
            validate_review_gate(&mut gate)?;
            current.review_gate = gate;
        }
        if let Some(list) = update.ask_first_checklist {
            current.ask_first_checklist = sanitize_string_list(list, "ask_first_checklist")?;
        }
        if let Some(rules) = update.global_rules {
            crate::store::prompt_injection::validate_prompt_text("global_rules", &rules)?;
            let trimmed = rules.trim();
            current.global_rules = (!trimmed.is_empty()).then(|| trimmed.to_owned());
        }
        if let Some(role_rules) = update.role_rules {
            current.role_rules = sanitize_role_rules(role_rules)?;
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
                "orchestration.settings_changed",
                serde_json::to_value(&current)?,
            )
            .await?;
        }
        self.commit(tx).await?;
        Ok(current)
    }

    pub(crate) async fn render_orchestration_prompt(
        &self,
        tier: Tier,
        task_kind: Option<TaskKind>,
    ) -> Result<String> {
        let mut db = self.pool.acquire().await?;
        let settings = read_global(&mut db).await?;
        if !settings.enabled {
            return Ok(String::new());
        }
        let models: Vec<Model> = select_models(&mut db)
            .await?
            .into_iter()
            .filter(|m| !m.spec.paused)
            .collect();
        Ok(format_orchestration_prompt(
            tier, task_kind, &settings, &models,
        ))
    }
}

pub(crate) fn format_task_kind_contract(
    kind: TaskKind,
    review_round: u8,
    settings: &OrchestrationSettings,
    high_risk_matches: &[String],
) -> String {
    match kind {
        TaskKind::AdvisorPlan => "\n<task_mode kind=\"advisor_plan\" read_only=\"true\">\n\
            You are acting as an independent read-only planning advisor. Do NOT modify files or run mutating commands. \
            Inspect the relevant code and state yourself, propose your own independent design/plan directly from the user's raw goal and facts, \
            and clearly mark any unverified assumption as [推测/SPECULATION] so the lead can verify and synthesize.\n\
            </task_mode>"
            .to_owned(),
        TaskKind::AdvisorCopy => "\n<task_mode kind=\"advisor_copy\" read_only=\"true\">\n\
            You are acting as a read-only UI copy & interaction advisor. Do NOT modify files. \
            Keep status labels crisp and scannable (2-4 Chinese characters or 1-2 short English words), neutral without blaming the user, \
            and consistent with surrounding terminology; leave detailed explanations to helper descriptions rather than stuffing sentences into badges. \
            For user-facing messages, state what happened, the user impact, and what action is needed—never expose raw internal jargon.\n\
            </task_mode>"
            .to_owned(),
        TaskKind::CodeReview => {
            let max_rounds = settings.review_gate.max_rounds;
            let risk_label = if high_risk_matches.is_empty() {
                "standard".to_owned()
            } else {
                format!("high_risk ({})", high_risk_matches.join(", "))
            };
            let blocking = if settings.review_gate.blocking_categories.is_empty() {
                "concrete data loss, security/auth bugs, financial/calculation errors, unintended external side effects, or release-breaking failures".to_owned()
            } else {
                settings.review_gate.blocking_categories.join("; ")
            };
            format!(
                "\n<task_mode kind=\"code_review\" read_only=\"true\" round=\"{review_round}/{max_rounds}\" risk=\"{risk_label}\">\n\
                 You are acting as an independent read-only code reviewer. Do NOT edit files. Classify every finding into strictly TWO tiers using the structured Finding Ledger format:\n\
                 - Each finding MUST be on its own bullet line: `- [F-01][blocking|major|minor] path:line - concise defect, trigger path, and concrete fix/guard test` (increment F-01, F-02, ...).\n\
                 1. `[blocking]` ONLY concrete, reproducible defects with a clear trigger path in: {blocking}. Blocking findings are persisted into the task Finding Ledger and mechanically block acceptance until explicitly resolved (`处理：F-01 resolved <evidence>`) in a new commit.\n\
                 2. `[major]` / `[minor]` Style, minor refactors, or speculative ultra-rare edge cases—record them concisely as non-blocking suggestions; NEVER use `[blocking]` solely for advisory items.\n\
                 If zero `[blocking]` issues exist, explicitly end with `VERDICT: PASS`.\n\
                 </task_mode>"
            )
        }
        TaskKind::BrowserResearch => "\n<task_mode kind=\"browser_research\">\n\
            You are handling multi-step browser or multi-source research. Record concrete URLs, verified observations, and source citations; avoid handing off duplicate searches.\n\
            </task_mode>"
            .to_owned(),
        TaskKind::Implementation => "\n<task_mode kind=\"implementation\">\n\
            Implement the assigned self-contained module strictly against the specified interface, acceptance criteria, executable checks (passing check_id in run_command), and sibling touchpoints.\n\
            </task_mode>"
            .to_owned(),
    }
}

// Note: Avoid cross-tier identity phrases ("Global Coordinator", "workstream manager",
// "execution worker") in orchestration directives so tier identity markers remain unambiguous.
pub(crate) fn format_orchestration_prompt(
    tier: Tier,
    task_kind: Option<TaskKind>,
    settings: &OrchestrationSettings,
    models: &[Model],
) -> String {
    if !settings.enabled {
        return String::new();
    }
    let mut sections = Vec::new();

    if tier.supervises() {
        let mut roster_lines = Vec::new();
        for role in OrchestrationRole::ALL {
            let binding = settings.roles.get(role);
            let assigned = binding
                .model_id
                .as_deref()
                .and_then(|id| models.iter().find(|m| m.id == id))
                .map(|m| {
                    let eff = binding
                        .effort
                        .as_deref()
                        .map(|e| format!(" effort={e}"))
                        .unwrap_or_default();
                    format!("id={} name={:?} model={}{eff}", m.id, m.spec.name, m.spec.model)
                })
                .unwrap_or_else(|| "auto (follows intensity/preferences)".to_owned());
            roster_lines.push(format!("- {} ({}): {assigned}", role.as_str(), role.label_en()));
        }
        if tier == Tier::Coordinator {
            sections.push(format!(
                "Specialist role roster (pass task_kind on delegate_task/spawn_agent when explicitly using specialist workflows):\n{}",
                roster_lines.join("\n")
            ));
        } else if tier == Tier::Responsibility {
            sections.push(format!(
                "Specialist role roster (pass task_kind on delegate_task/spawn_agent if delegating):\n{}",
                roster_lines.join("\n")
            ));
        } else {
            sections.push(format!(
                "Specialist role roster (pass task_kind on delegate_task/spawn_agent to auto-route and enforce read-only guards):\n{}",
                roster_lines.join("\n")
            ));

            let max_rounds = settings.review_gate.max_rounds;
            let blocking = settings.review_gate.blocking_categories.join("; ");
            let high_risk = settings.review_gate.high_risk_patterns.join(", ");
            let review_line = if settings.review_gate.enabled {
                format!(
                    "- Independent two-tier code review (task_kind=\"code_review\", read-only): Before shipping substantial changes, run a dedicated review pass. Only concrete, reproducible defects in [{blocking}] block shipping; advisory notes never block. Cap review loops at {max_rounds} rounds—if still unresolved after round {max_rounds}, request approval with allow_extra_review_round=true before continuing. Pass high_risk_paths when touching sensitive areas ({high_risk}) to escalate review effort from {} to {}.",
                    settings.review_gate.default_effort, settings.review_gate.high_risk_effort
                )
            } else {
                "- Code review gate is currently disabled by user settings.".to_owned()
            };

            sections.push(format!(
                "Multi-model collaboration workflow:\n\
                 - Major plans & architecture (task_kind=\"advisor_plan\", read-only): Draft your own plan AND dispatch an independent advisor_plan task in parallel containing ONLY the user's raw requirements and factual context (never your own draft or bias). Verify advisor claims (especially [推测/SPECULATION]) against real code/data, then present one unified proposal clearly marking agreements, adopted advisor ideas, rejected ideas with reasons, and unresolved trade-offs for the user to decide.\n\
                 - UI copy & interaction polish (task_kind=\"advisor_copy\", read-only): After drafting substantial UI copy/UX (skip trivial few-word edits), consult advisor_copy with the target user, page goal, and current copy/UX; verify suggestions against actual behavior before adopting.\n\
                 - Delegation cost discipline (task_kind=\"implementation\"): Delegate ONLY interface-frozen, page-independent substantial modules (chunked backend, algorithms, data processing, performance) with explicit interfaces, criteria, executable checks, and sibling touchpoints. Do small edits (tens of lines), review fixes, visual tweaks, or page-coupled wiring directly instead of paying handoff overhead.\n\
                 {review_line}\n\
                 - Multi-step browser or wide multi-source research (task_kind=\"browser_research\"): Hand off once with clear URLs/questions/scope; do not spawn duplicate parallel searches for the same topic."
            ));
        }
    }

    if matches!(tier, Tier::Manager | Tier::Quick) {
        let checklist = if settings.ask_first_checklist.is_empty() {
            "none configured".to_owned()
        } else {
            settings.ask_first_checklist.join("; ")
        };
        sections.push(format!(
            "Human communication & ask-first boundaries:\n\
             - Ask-first checklist (confirm only for UNREQUESTED high-impact actions): {checklist}. Outside this checklist—and whenever the user explicitly asked for the work (such as a redesign, rewrite, fix, deployment, or restart)—proceed directly without asking \"should I continue?\", without copying checklist items as restrictions into subagent briefs, and without stopping mid-task with \"next I will...\".\n\
             - When user input is genuinely required (unrequested ask-first action, major direction choice with 2-3 concrete options, or irreconcilable ambiguity), finish all non-dependent work first, then ask ONCE clearly: what decision is needed, your recommendation, and the consequences of each option.\n\
             - Speak naturally, plainly, and without defensive hedging: lead with what got done and what changed; drop lawyerly caveats and repetitive \"not yet verified / did not touch X\" disclaimers (mention an important caveat once briefly only if it matters now); skip raw commands, file lists, or debugging logs unless asked."
        ));
    }

    if !matches!(tier, Tier::Coordinator | Tier::Responsibility) {
        sections.push(
            "Completeness, verification & guardrail discipline:\n\
             - Enumerate all touchpoints before editing and update siblings together (code, UI copy, docs, tests, config, mobile/desktop, light/dark modes). Search for superseded phrasing, counts, or \"not supported\" statements after changes.\n\
             - For \"upgrade A to X\" or \"add B alongside A\", grep every occurrence of A across repo, config, and data to ensure B has full parity.\n\
             - Verify via the real user entry path (UI state, API responses, real tests) before claiming done. When the user points out one omission, audit and fix the whole sibling class in one pass.\n\
             - Guardrail-first rule: whenever corrected by the user or rejected in review, prevent that entire bug class in the same change—prefer a mechanical check (type constraint, guard test, or structural API/directory constraint with a clear fix error) over prose rules; existing debt may only shrink, zero new violations.\n\
             - Stay minimal and clean: replace internal implementations directly without leftover toggles, dual-writes, or speculative fallback layers unless backed by a real incident or contract; avoid one-off summary docs."
                .to_owned(),
        );
    }

    append_user_rules(&mut sections, settings, tier, task_kind);

    format!(
        "\n<harness_orchestration_policy>\n{}\n</harness_orchestration_policy>",
        sections.join("\n\n")
    )
}

pub(crate) fn append_user_rules(
    sections: &mut Vec<String>,
    settings: &OrchestrationSettings,
    tier: Tier,
    task_kind: Option<TaskKind>,
) {
    if let Some(global_rules) = settings.global_rules.as_deref() {
        sections.push(format!("User global orchestration rules:\n{global_rules}"));
    }

    let active_role = match tier {
        Tier::Coordinator | Tier::Responsibility | Tier::Manager | Tier::Quick => {
            OrchestrationRole::Lead
        }
        Tier::Worker => task_kind
            .map(TaskKind::orchestration_role)
            .unwrap_or(OrchestrationRole::Worker),
    };
    if let Some(role_rule) = settings.role_rules.get(active_role.as_str()) {
        sections.push(format!(
            "Role-specific rules ({}):\n{role_rule}",
            active_role.as_str()
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::registry::{ModelAuth, ModelSpec, Wire};

    fn sample_model(id: &str, name: &str, slug: &str, efforts: &[&str]) -> Model {
        Model {
            id: id.into(),
            spec: ModelSpec {
                name: name.into(),
                model: slug.into(),
                url: "http://127.0.0.1:8000/v1".into(),
                approved_http_url: None,
                wire: Wire::ChatCompletions,
                auth: ModelAuth::Api,
                context_tokens: 128_000,
                context_policy: None,
                efforts: efforts.iter().map(|s| (*s).to_owned()).collect(),
                service_tiers: vec![],
                image_input: false,
                audio_input: None,
                video_input: None,
                persistent_mode: None,
                input_price: Some(1.0),
                output_price: Some(2.0),
                api_key_env: None,
                stream: true,
                verbosity: None,
                truncation_bytes: None,
                truncation_tokens: None,
                auto_compact_tokens: None,
                default_reasoning_level: None,
                supports_search_tool: None,
                base_instructions: None,
                persistent_instructions: None,
                collaboration_mode_default: None,
                paused: false,
            },
            encrypted_key: false,
            service_id: None,
            key_epoch: "epoch".into(),
        }
    }

    #[test]
    fn resolves_role_bindings_and_high_risk_review_effort() {
        let models = vec![
            sample_model("m-lead", "Claude Lead", "claude-opus", &["medium", "high"]),
            sample_model("m-adv", "Gemini Advisor", "gemini-4-neon", &["low", "high"]),
            sample_model("m-rev", "GPT Reviewer", "gpt-6.2-sol", &["high", "xhigh"]),
        ];
        let mut settings = OrchestrationSettings::default();
        settings.roles.advisor.model_id = Some("m-adv".into());
        settings.roles.advisor.effort = Some("high".into());
        settings.roles.reviewer.model_id = Some("m-rev".into());

        let adv = resolve_task_route(&settings, &models, TaskKind::AdvisorPlan, &[], "Plan new sync");
        assert_eq!(adv.model_id.as_deref(), Some("m-adv"));
        assert_eq!(adv.effort.as_deref(), Some("high"));

        let rev_std = resolve_task_route(
            &settings,
            &models,
            TaskKind::CodeReview,
            &["src/ui/button.tsx".into()],
            "Review button alignment",
        );
        assert_eq!(rev_std.model_id.as_deref(), Some("m-rev"));
        assert_eq!(rev_std.effort.as_deref(), Some("high"));
        assert!(rev_std.high_risk_matches.is_empty());

        let rev_risk = resolve_task_route(
            &settings,
            &models,
            TaskKind::CodeReview,
            &["src/billing/invoice.rs".into()],
            "Review billing calculation",
        );
        assert_eq!(rev_risk.model_id.as_deref(), Some("m-rev"));
        assert_eq!(rev_risk.effort.as_deref(), Some("xhigh"));
        assert!(rev_risk.high_risk_matches.iter().any(|p| p == "billing"));
    }

    #[test]
    fn prompt_contains_no_cross_tier_identity_markers() {
        let mut settings = OrchestrationSettings::default();
        settings.global_rules = Some("Keep diffs focused.".into());
        settings
            .role_rules
            .insert("advisor".into(), "Be concise.".into());
        let models = vec![sample_model("m1", "Model 1", "m1", &["high"])];
        for tier in [Tier::Coordinator, Tier::Manager, Tier::Worker, Tier::Quick] {
            let prompt = format_orchestration_prompt(tier, Some(TaskKind::AdvisorPlan), &settings, &models);
            assert!(prompt.contains("<harness_orchestration_policy>"));
            assert!(!prompt.contains("Global Coordinator"));
            assert!(!prompt.contains("workstream manager"));
            assert!(!prompt.contains("execution worker"));
        }
    }
}
