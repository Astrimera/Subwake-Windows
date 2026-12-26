//! 100% Codex-compatible Skills discovery, parsing, progressive-disclosure catalog
//! prompt rendering, and explicit `$skill` / `[$skill](path)` mention injection.
//!
//! Mirrors `codex-rs/skills/src/{parser,metadata,mentions,selection}.rs` and
//! `codex-rs/ext/skills/src/{host_roots,loader,catalog_prompt,render,fragments}.rs`.

use super::config::{
    CodexConfig, CodexSkillRule, ancestor_chain_root_to_cwd,
};
use super::truncate::approx_token_count;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

const MAX_SCAN_DEPTH: usize = 6;
const MAX_DIRS_PER_ROOT: usize = 2_000;
const MAX_ENTRIES_PER_ROOT: usize = 20_000;
const MAX_SKILL_FILE_BYTES: usize = 256 * 1024;
const MAX_NAME_LEN: usize = 64;
const MAX_DESC_RENDER_CHARS: usize = 1_024;

const IGNORED_ENV_VARS: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "SHELL",
    "PWD",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "TERM",
    "XDG_CONFIG_HOME",
];

const SKILLS_INTRO_UNALIASED: &str = "A skill is a set of instructions provided through a `SKILL.md` source. Below is the list of skills that can be used. Each entry includes a name, description, and source locator. `file` locators are on the host filesystem, `executor package` locators are owned by their execution environment, `cloud package` locators are opaque package identifiers, and `custom resource` locators use their provider's access mechanism.";

const SKILLS_INTRO_HOST_ALIASES: &str = "A skill is a set of local instructions to follow that is stored in a `SKILL.md` file. Below is the list of skills that can be used. Each entry includes a name, description, and a short path that can be expanded into an absolute path using the skill roots table.";

const SKILLS_HOW_TO_USE_UNALIASED: &str = "\
- Discovery: The list above is the skills available in this session (name + description + source locator). `file` entries live on the host filesystem, `executor package` and `cloud package` entries are accessed directly through `skills.read`, and `custom resource` entries use their provider's access mechanism.
- Trigger rules: If the user names a skill (with `$SkillName` or plain text) OR the task clearly matches a skill's description shown above, you must use that skill for that turn. Multiple mentions mean use them all. Do not carry skills across turns unless re-mentioned.
- Missing/blocked: If a named skill isn't in the list or its source can't be read, say so briefly and continue with the best fallback.
- How to use a skill (progressive disclosure):
  1) After deciding to use a skill, the main agent must read its `SKILL.md` completely before taking task actions. For a `file` entry, open the listed path. For an `executor package` or `cloud package`, pass the listed locator directly to `skills.read` as `package`; root aliases are resolved automatically. Omit `resource` to read `SKILL.md` directly without calling `skills.list`. If a read is paginated, follow `next_cursor` until EOF.
  2) When `SKILL.md` references another resource, use the same access mechanism. For executor and cloud skills, pass the complete package-contained resource identifier with the same package to `skills.read`; do not treat `skill://` identifiers as filesystem paths.
  3) If `SKILL.md` points to extra folders such as `references/`, use its routing instructions to identify the resources required for the task. The main agent must read each required instruction or reference file itself before acting on it. Do not delegate reading, summarizing, or interpreting skill instructions to a subagent. Subagents may still perform task work when the selected skill allows it.
  4) For filesystem-backed skills, prefer running or patching provided scripts instead of retyping large code blocks. For executor and cloud skills, use `skills.read` and the available tools; do not invent a local path.
  5) Reuse provided assets or templates through the same source access mechanism instead of recreating them.
- Coordination and sequencing:
  - If multiple skills apply, choose the minimal set that covers the request and state the order you'll use them.
  - Announce which skill(s) you're using and why (one short line). If you skip an obvious skill, say why.
- Context hygiene:
  - Progressive disclosure applies to selecting relevant files, not partially reading a selected instruction file. Do not load unrelated references, scripts, or assets.
  - Avoid deep reference-chasing: prefer opening only files directly linked from `SKILL.md` unless you're blocked.
  - When variants exist (frameworks, providers, domains), pick only the relevant reference file(s) and note that choice.
- Safety and fallback: If a skill can't be applied cleanly (missing files, unclear instructions), state the issue, pick the next-best approach, and continue.";

const SKILLS_HOW_TO_USE_HOST_ALIASES: &str = "\
- Discovery: The list above is the skills available in this session (name + description + short path). Skill bodies live on disk at the listed paths after expanding the matching alias from `### Skill roots`.
- Trigger rules: If the user names a skill (with `$SkillName` or plain text) OR the task clearly matches a skill's description shown above, you must use that skill for that turn. Multiple mentions mean use them all. Do not carry skills across turns unless re-mentioned.
- Missing/blocked: If a named skill isn't in the list or the path can't be read, say so briefly and continue with the best fallback.
- How to use a skill (progressive disclosure):
  1) After deciding to use a skill, the main agent must expand the listed short `path` with the matching alias from `### Skill roots`, then open and read its `SKILL.md` completely before taking task actions. If a read is truncated or paginated, continue until EOF.
  2) When `SKILL.md` references relative paths (e.g., `scripts/foo.py`), resolve them relative to the directory containing that expanded `SKILL.md` first, and only consider other paths if needed.
  3) If `SKILL.md` points to extra folders such as `references/`, use its routing instructions to identify the files required for the task. The main agent must read each required instruction or reference file itself before acting on it. Do not delegate reading, summarizing, or interpreting skill instructions to a subagent. Subagents may still perform task work when the selected skill allows it.
  4) If `scripts/` exist, prefer running or patching them instead of retyping large code blocks.
  5) If `assets/` or templates exist, reuse them instead of recreating from scratch.
- Coordination and sequencing:
  - If multiple skills apply, choose the minimal set that covers the request and state the order you'll use them.
  - Announce which skill(s) you're using and why (one short line). If you skip an obvious skill, say why.
- Context hygiene:
  - Progressive disclosure applies to selecting relevant files, not partially reading a selected instruction file. Do not load unrelated references, scripts, or assets.
  - Avoid deep reference-chasing: prefer opening only files directly linked from `SKILL.md` unless you're blocked.
  - When variants exist (frameworks, providers, domains), pick only the relevant reference file(s) and note that choice.
- Safety and fallback: If a skill can't be applied cleanly (missing files, unclear instructions), state the issue, pick the next-best approach, and continue.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillScope {
    Repo,
    User,
    System,
    Admin,
}

impl SkillScope {
    fn outcome_rank(self) -> u8 {
        match self {
            Self::Repo => 0,
            Self::User => 1,
            Self::System => 2,
            Self::Admin => 3,
        }
    }

    /// `CORE_COMPATIBLE` prompt catalog rank: System < Admin < Repo < User.
    fn prompt_rank(self) -> u8 {
        match self {
            Self::System => 0,
            Self::Admin => 1,
            Self::Repo => 2,
            Self::User => 3,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct CodexSkill {
    pub name: String,
    pub description: String,
    pub short_description: Option<String>,
    pub path_to_skills_md: PathBuf,
    pub discovery_path: PathBuf,
    pub root_dir: PathBuf,
    pub scope: SkillScope,
    pub enabled: bool,
    pub allow_implicit_invocation: bool,
    pub mcp_dependencies: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct DiscoveredSkills {
    pub skills: Vec<CodexSkill>,
    pub scanned_roots: Vec<PathBuf>,
}

struct SkillRootSpec {
    path: PathBuf,
    scope: SkillScope,
}

/// Discover skills across all Codex roots + optional Subwake chat-attached skill dirs.
pub fn discover_skills(
    cwd: Option<&Path>,
    cfg: &CodexConfig,
    extra_skill_roots: &[PathBuf],
) -> DiscoveredSkills {
    let mut roots: Vec<SkillRootSpec> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();

    let mut push_root = |path: PathBuf, scope: SkillScope| {
        if !path.is_dir() {
            return;
        }
        let canon = dunce::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if scope == SkillScope::Repo {
            let Some(boundary) = cfg.project_root.as_deref().or(cwd) else { return; };
            if crate::files::Directory::pin(boundary, &path, false).is_err() { return; }
        }
        if seen_roots.insert(canon.clone()) {
            roots.push(SkillRootSpec { path: canon, scope });
        }
    };

    // 1. Project `.subwake/skills` (cwd -> project_root)
    // Strictly decoupled from external `~/.codex`, `~/.agents/skills`, and `.codex/skills`.
    if let Some(cwd_path) = cwd.filter(|_| cfg.project_trusted) {
        let root = cfg
            .project_root
            .clone()
            .unwrap_or_else(|| cwd_path.to_path_buf());
        let mut chain = ancestor_chain_root_to_cwd(cwd_path, &root);
        chain.reverse(); // high-to-low (cwd -> project_root)
        for dir in chain {
            push_root(dir.join(".subwake").join("skills"), SkillScope::Repo);
        }
    }

    // 2. Subwake user skills: `~/.subwake/skills` + `<data_dir>/skills`
    //    + standard user-level cross-agent `~/.agents/skills` (keeps `~/.codex` isolated).
    push_root(cfg.subwake_home.join("skills"), SkillScope::User);
    if let Some(data_dir) = &cfg.data_dir {
        push_root(data_dir.join("skills"), SkillScope::User);
    }
    if let Some(home) = cfg.subwake_home.parent() {
        push_root(home.join(".agents").join("skills"), SkillScope::User);
    }

    // 3. Subwake DB-registered skill roots (chat-selected or globally installed in Subwake)
    for extra in extra_skill_roots {
        push_root(extra.clone(), SkillScope::User);
    }

    // 4. Repo-local `.agents/skills` (project_root -> cwd inclusive; standard repo convention)
    if let Some(cwd_path) = cwd.filter(|_| cfg.project_trusted) {
        let root = cfg
            .project_root
            .clone()
            .unwrap_or_else(|| cwd_path.to_path_buf());
        for dir in ancestor_chain_root_to_cwd(cwd_path, &root) {
            push_root(dir.join(".agents").join("skills"), SkillScope::Repo);
        }
    }

    let mut seen_skill_files: HashSet<PathBuf> = HashSet::new();
    let mut skills: Vec<CodexSkill> = Vec::new();
    let scanned_roots: Vec<PathBuf> = roots.iter().map(|r| r.path.clone()).collect();

    for spec in &roots {
        let found = scan_skill_root(&spec.path);
        for logical_md in found {
            let canon_md = logical_md.clone();
            if !seen_skill_files.insert(canon_md.clone()) {
                continue; // First root wins
            }
            if let Some(mut skill) =
                parse_skill_file(&canon_md, &logical_md, &spec.path, spec.scope)
            {
                skill.enabled = evaluate_skill_enabled(&skill, &cfg.skills.rules);
                skills.push(skill);
            }
        }
    }

    skills.sort_by(|a, b| {
        a.scope
            .outcome_rank()
            .cmp(&b.scope.outcome_rank())
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.path_to_skills_md.cmp(&b.path_to_skills_md))
    });

    DiscoveredSkills {
        skills,
        scanned_roots,
    }
}

fn scan_skill_root(root: &Path) -> Vec<PathBuf> {
    let mut results = Vec::new();
    let mut dirs_visited = 0usize;
    let mut entries_visited = 0usize;
    let mut queue: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

    while let Some((dir, depth)) = queue.pop() {
        if depth > MAX_SCAN_DEPTH || dirs_visited >= MAX_DIRS_PER_ROOT {
            continue;
        }
        dirs_visited += 1;
        let Ok(pinned) = crate::files::Directory::pin(root, &dir, false) else { continue; };
        let Ok(read_dir) = std::fs::read_dir(pinned.path()) else {
            continue;
        };
        let mut children: Vec<PathBuf> = Vec::new();
        for entry in read_dir.flatten() {
            entries_visited += 1;
            if entries_visited > MAX_ENTRIES_PER_ROOT {
                break;
            }
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            let path = dir.join(&file_name);
            if name_str == "SKILL.md" {
                let is_file = entry.file_type().is_ok_and(|m| m.is_file());
                if is_file {
                    results.push(path);
                }
                continue;
            }
            if name_str.starts_with('.') {
                continue; // Skip hidden subdirectories below scan root
            }
            let meta = entry.file_type().ok();
            if let Some(m) = meta
                && m.is_dir()
                && depth < MAX_SCAN_DEPTH
            {
                children.push(path);
            }
        }
        children.sort();
        for child in children.into_iter().rev() {
            queue.push((child, depth + 1));
        }
    }
    results
}

#[derive(Deserialize)]
struct RawFrontmatter {
    name: Option<String>,
    description: Option<String>,
    metadata: Option<RawFrontmatterMeta>,
}

#[derive(Deserialize)]
struct RawFrontmatterMeta {
    #[serde(rename = "short-description")]
    short_description: Option<String>,
}

#[derive(Deserialize, Default)]
struct RawOpenAiYaml {
    interface: Option<RawOpenAiInterface>,
    dependencies: Option<RawOpenAiDependencies>,
    policy: Option<RawOpenAiPolicy>,
}

#[derive(Deserialize, Default)]
struct RawOpenAiInterface {
    short_description: Option<String>,
}

#[derive(Deserialize, Default)]
struct RawOpenAiDependencies {
    tools: Option<Vec<Value>>,
}

#[derive(Deserialize, Default)]
struct RawOpenAiPolicy {
    allow_implicit_invocation: Option<bool>,
    products: Option<Vec<String>>,
}

fn parse_skill_file(
    canon_md: &Path,
    logical_md: &Path,
    root_dir: &Path,
    scope: SkillScope,
) -> Option<CodexSkill> {
    let bytes = crate::files::workspace::read_scoped(root_dir, canon_md, MAX_SKILL_FILE_BYTES).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let trimmed = text.trim_start_matches('\u{feff}');
    let mut lines = trimmed.lines();
    if lines.next()?.trim() != "---" {
        return None;
    }
    let mut yaml = String::new();
    let mut closed = false;
    for line in lines {
        if line.trim() == "---" {
            closed = true;
            break;
        }
        yaml.push_str(line);
        yaml.push('\n');
    }
    if !closed || yaml.trim().is_empty() {
        return None;
    }

    let front: RawFrontmatter = serde_saphyr::from_str(&yaml)
        .or_else(|_| serde_saphyr::from_str(&repair_frontmatter_scalar_fields(&yaml)))
        .ok()?;

    let raw_name = front.name.unwrap_or_else(|| {
        canon_md
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
            .unwrap_or("skill")
            .to_owned()
    });
    let name = collapse_ws(&raw_name);
    if name.is_empty() || name.chars().count() > MAX_NAME_LEN {
        return None;
    }
    let description = collapse_ws(front.description.as_deref().unwrap_or_default());
    if description.is_empty() {
        return None;
    }
    let mut short_description = front
        .metadata
        .and_then(|m| m.short_description)
        .map(|s| collapse_ws(&s))
        .filter(|s| !s.is_empty());

    // Fail-open optional `agents/openai.yaml`
    let mut allow_implicit_invocation = true;
    let mut mcp_dependencies = Vec::new();
    if let Some(skill_dir) = canon_md.parent() {
        let meta_path = skill_dir.join("agents").join("openai.yaml");
        if let Ok(raw_meta) = crate::files::workspace::read_scoped(root_dir, &meta_path, MAX_SKILL_FILE_BYTES)
            && let Ok(parsed) = serde_saphyr::from_slice::<RawOpenAiYaml>(&raw_meta)
        {
            if let Some(policy) = parsed.policy {
                if let Some(products) = policy.products
                    && !products.is_empty()
                    && !products
                        .iter()
                        .any(|p| p.eq_ignore_ascii_case("codex"))
                {
                    return None;
                }
                if let Some(allow) = policy.allow_implicit_invocation {
                    allow_implicit_invocation = allow;
                }
            }
            if let Some(iface) = parsed.interface
                && let Some(sd) = iface.short_description
            {
                let sd = collapse_ws(&sd);
                if !sd.is_empty() {
                    short_description = Some(sd);
                }
            }
            if let Some(deps) = parsed.dependencies
                && let Some(tools) = deps.tools
            {
                for tool in tools {
                    if tool["type"].as_str() == Some("mcp")
                        && let Some(val) = tool["value"].as_str()
                        && !val.trim().is_empty()
                    {
                        mcp_dependencies.push(val.trim().to_owned());
                    }
                }
            }
        }
    }

    Some(CodexSkill {
        name,
        description,
        short_description,
        path_to_skills_md: canon_md.to_path_buf(),
        discovery_path: logical_md.to_path_buf(),
        root_dir: root_dir.to_path_buf(),
        scope,
        enabled: true,
        allow_implicit_invocation,
        mcp_dependencies,
    })
}

/// Fallback YAML scalar repair matching `codex-rs/skills/src/parser.rs::repair_frontmatter_scalar_fields`.
fn repair_frontmatter_scalar_fields(yaml: &str) -> String {
    let mut out = String::with_capacity(yaml.len() + 32);
    let mut in_block_scalar: Option<usize> = None;
    for line in yaml.lines() {
        let indent = line.bytes().take_while(|&b| b == b' ').count();
        if let Some(block_indent) = in_block_scalar {
            if line.trim().is_empty() || indent > block_indent {
                out.push_str(line);
                out.push('\n');
                continue;
            }
            in_block_scalar = None;
        }
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('-') {
            out.push_str(line);
            out.push('\n');
            continue;
        }
        if let Some((key, rest)) = trimmed.split_once(':') {
            let val = rest.trim();
            if val == "|" || val == ">" || val == "|-" || val == ">-" {
                in_block_scalar = Some(indent);
                out.push_str(line);
                out.push('\n');
                continue;
            }
            let already_quoted = (val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\''));
            let needs_quote = !val.is_empty()
                && !already_quoted
                && (val.contains(": ")
                    || val.starts_with('[')
                    || val.starts_with('{')
                    || val.starts_with('@')
                    || val.starts_with('`'));
            if needs_quote {
                let escaped = val.replace('\'', "''");
                out.push_str(&" ".repeat(indent));
                out.push_str(key);
                out.push_str(": '");
                out.push_str(&escaped);
                out.push_str("'\n");
                continue;
            }
        }
        out.push_str(line);
        out.push('\n');
    }
    out
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn evaluate_skill_enabled(skill: &CodexSkill, rules: &[CodexSkillRule]) -> bool {
    let mut enabled = true;
    for rule in rules {
        if let Some(rule_path) = &rule.path {
            if *rule_path == skill.path_to_skills_md || *rule_path == skill.discovery_path {
                enabled = rule.enabled;
            }
        } else if let Some(rule_name) = &rule.name
            && *rule_name == skill.name
        {
            enabled = rule.enabled;
        }
    }
    enabled
}

/// Render exact Codex developer-role `<skills_instructions>...</skills_instructions>` catalog.
pub fn render_skills_catalog_fragment(
    discovered: &DiscoveredSkills,
    cfg: &CodexConfig,
    model_context_window: usize,
) -> Option<String> {
    if !cfg.skills.include_instructions {
        return None;
    }
    let mut eligible: Vec<&CodexSkill> = discovered
        .skills
        .iter()
        .filter(|s| s.enabled && s.allow_implicit_invocation)
        .collect();
    if eligible.is_empty() {
        return None;
    }
    // CORE_COMPATIBLE sort order: (System=0, Admin=1, Repo=2, User=3, name, path)
    eligible.sort_by(|a, b| {
        a.scope
            .prompt_rank()
            .cmp(&b.scope.prompt_rank())
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.path_to_skills_md.cmp(&b.path_to_skills_md))
    });

    // Context budget matching `ext/skills/src/render.rs`:
    // max_context_tokens (capped 10_000), else 2% of context window, else 2_000 tokens (8_000 chars)
    let budget_tokens = cfg
        .skills
        .max_context_tokens
        .map(|t| t.min(10_000))
        .unwrap_or_else(|| ((model_context_window * 2) / 100).clamp(2_000, 10_000));
    let budget_chars = budget_tokens.saturating_mul(4);

    let unaliased = render_catalog_variant(&eligible, budget_chars, false);
    let aliased = render_catalog_variant(&eligible, budget_chars, true);

    let chosen = if !aliased.rendered.is_empty()
        && (aliased.included > unaliased.included
            || (aliased.included == unaliased.included
                && (aliased.truncated_chars < unaliased.truncated_chars
                    || (aliased.truncated_chars == unaliased.truncated_chars
                        && aliased.rendered.len() < unaliased.rendered.len()))))
    {
        aliased.rendered
    } else {
        unaliased.rendered
    };

    Some(format!(
        "<skills_instructions>\n{chosen}\n</skills_instructions>"
    ))
}

struct RenderedCatalog {
    rendered: String,
    included: usize,
    truncated_chars: usize,
}

fn render_catalog_variant(
    skills: &[&CodexSkill],
    budget_chars: usize,
    use_aliases: bool,
) -> RenderedCatalog {
    let mut root_aliases: Vec<(String, String)> = Vec::new();
    let mut root_to_alias: BTreeMap<PathBuf, String> = BTreeMap::new();
    if use_aliases {
        for skill in skills {
            if !root_to_alias.contains_key(&skill.root_dir) {
                let alias = format!("r{}", root_aliases.len());
                root_to_alias.insert(skill.root_dir.clone(), alias.clone());
                root_aliases.push((alias, skill.root_dir.display().to_string()));
            }
        }
        if root_aliases.is_empty() {
            return RenderedCatalog {
                rendered: String::new(),
                included: 0,
                truncated_chars: usize::MAX,
            };
        }
    }

    let entries: Vec<(String, String, String)> = skills
        .iter()
        .map(|s| {
            let desc = truncate_chars(
                s.short_description.as_deref().unwrap_or(&s.description),
                MAX_DESC_RENDER_CHARS,
            );
            let locator = if use_aliases
                && let Some(alias) = root_to_alias.get(&s.root_dir)
                && let Ok(rel) = s.discovery_path.strip_prefix(&s.root_dir)
            {
                format!("{alias}/{}", rel.to_string_lossy().replace('\\', "/"))
            } else {
                s.discovery_path.display().to_string()
            };
            (s.name.clone(), desc, locator)
        })
        .collect();

    let intro = if use_aliases {
        SKILLS_INTRO_HOST_ALIASES
    } else {
        SKILLS_INTRO_UNALIASED
    };
    let how_to = if use_aliases {
        SKILLS_HOW_TO_USE_HOST_ALIASES
    } else {
        SKILLS_HOW_TO_USE_UNALIASED
    };

    let mut header = format!("## Skills\n{intro}\n");
    if use_aliases {
        header.push_str("### Skill roots\n");
        for (alias, path) in &root_aliases {
            header.push_str(&format!("- `{alias}` = `{path}`\n"));
        }
    }
    header.push_str("### Available skills\n");
    let footer = format!("### How to use skills\n{how_to}");
    let overhead = header.len() + footer.len() + 64;
    let avail = budget_chars.saturating_sub(overhead);

    let full_lines: Vec<String> = entries
        .iter()
        .map(|(n, d, l)| format!("- {n}: {d} (file: {l})"))
        .collect();
    let full_total: usize = full_lines.iter().map(|l| l.len() + 1).sum();

    let (lines, included, truncated_chars) = if full_total <= avail {
        (full_lines, entries.len(), 0)
    } else {
        let min_lines: Vec<String> = entries
            .iter()
            .map(|(n, _, l)| format!("- {n}: (file: {l})"))
            .collect();
        let min_total: usize = min_lines.iter().map(|l| l.len() + 1).sum();
        if min_total <= avail {
            // Round-robin 1 char at a time across skill descriptions (matching `allocate_description_chars`)
            let mut rem = avail.saturating_sub(min_total);
            let mut alloc = vec![0usize; entries.len()];
            let desc_lens: Vec<usize> = entries.iter().map(|(_, d, _)| d.chars().count()).collect();
            loop {
                let mut progressed = false;
                for (i, &max_len) in desc_lens.iter().enumerate() {
                    if rem == 0 {
                        break;
                    }
                    if alloc[i] < max_len {
                        alloc[i] += 1;
                        rem -= 1;
                        progressed = true;
                    }
                }
                if !progressed || rem == 0 {
                    break;
                }
            }
            let mut trunc_sum = 0usize;
            let built: Vec<String> = entries
                .iter()
                .enumerate()
                .map(|(i, (n, d, l))| {
                    let cap = alloc[i];
                    let orig = d.chars().count();
                    trunc_sum += orig.saturating_sub(cap);
                    if cap == 0 {
                        format!("- {n}: (file: {l})")
                    } else {
                        format!("- {n}: {} (file: {l})", truncate_chars(d, cap))
                    }
                })
                .collect();
            (built, entries.len(), trunc_sum)
        } else {
            // Greedily include minimum lines until full
            let mut used = 0usize;
            let mut built = Vec::new();
            for line in min_lines {
                if used + line.len() + 1 > avail && !built.is_empty() {
                    break;
                }
                used += line.len() + 1;
                built.push(line);
            }
            let inc = built.len();
            let omitted = entries.len().saturating_sub(inc);
            if omitted > 0 {
                built.push(format!(
                    "- {omitted} additional skill(s) omitted from this bounded skills list."
                ));
            }
            (built, inc, usize::MAX / 2)
        }
    };

    let body = format!("{header}{}\n{footer}", lines.join("\n"));
    let _ = approx_token_count(&body);
    RenderedCatalog {
        rendered: body,
        included,
        truncated_chars,
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_owned();
    }
    if max_chars <= 3 {
        return s.chars().take(max_chars).collect();
    }
    let prefix: String = s.chars().take(max_chars - 3).collect();
    format!("{prefix}...")
}

/// Resolve links and plain names independently for each message. A plugin
/// link in a later steer must not mask a plain skill mention in an earlier one.
fn explicit_skills<'a>(
    user_text: &str,
    discovered: &'a DiscoveredSkills,
) -> Vec<&'a CodexSkill> {
    if !user_text.contains('$') {
        return Vec::new();
    }
    let enabled_skills: Vec<&CodexSkill> =
        discovered.skills.iter().filter(|s| s.enabled).collect();
    if enabled_skills.is_empty() {
        return Vec::new();
    }

    let mut name_counts: HashMap<&str, usize> = HashMap::new();
    for s in &enabled_skills {
        *name_counts.entry(s.name.as_str()).or_insert(0) += 1;
    }

    let (linked, plain) = parse_mentions(user_text);
    let mut blocked_plain: HashSet<String> = HashSet::new();
    let mut selected: Vec<&CodexSkill> = Vec::new();
    let mut selected_paths: HashSet<PathBuf> = HashSet::new();

    // 1. Linked mentions: `[$name](path)`
    for (name, raw_path) in linked {
        let lower_path = raw_path.to_ascii_lowercase();
        if lower_path.starts_with("app://")
            || lower_path.starts_with("mcp://")
            || lower_path.starts_with("plugin://")
        {
            blocked_plain.insert(name);
            continue;
        }
        let target_path = raw_path.strip_prefix("skill://").unwrap_or(&raw_path);
        let target_buf = PathBuf::from(target_path);
        let canon_target = dunce::canonicalize(&target_buf).ok();
        let matched = enabled_skills.iter().copied().find(|s| {
            s.path_to_skills_md == target_buf
                || s.discovery_path == target_buf
                || canon_target
                    .as_ref()
                    .is_some_and(|c| *c == s.path_to_skills_md)
                || (lower_path.ends_with("skill.md") && s.name == name)
        });
        if let Some(skill) = matched {
            blocked_plain.insert(name);
            if selected_paths.insert(skill.path_to_skills_md.clone()) {
                selected.push(skill);
            }
        }
    }

    // 2. Plain mentions: `$skill-name` (only when unambiguous: count == 1)
    for name in plain {
        if blocked_plain.contains(&name) {
            continue;
        }
        if IGNORED_ENV_VARS
            .iter()
            .any(|v| v.eq_ignore_ascii_case(&name))
        {
            continue;
        }
        if name_counts.get(name.as_str()).copied().unwrap_or(0) != 1 {
            continue;
        }
        if let Some(skill) = enabled_skills.iter().copied().find(|s| s.name == name)
            && selected_paths.insert(skill.path_to_skills_md.clone())
        {
            selected.push(skill);
        }
    }

    selected
}

fn skill_item(skill: &CodexSkill) -> crate::error::Result<Value> {
    let bytes = crate::files::workspace::read_scoped(
        &skill.root_dir, &skill.path_to_skills_md, MAX_SKILL_FILE_BYTES,
    )?;
    let contents = std::str::from_utf8(&bytes)
        .map_err(|_| crate::error::Fault::invalid("skill file is not UTF-8 text"))?;
    let xml = format!(
        "<skill>\n<name>{}</name>\n<path>{}</path>\n{}\n</skill>",
        skill.name,
        skill.discovery_path.display(),
        contents.trim_end()
    );
    Ok(json!({
        "type": "message",
        "role": "user",
        "content": [{"type": "input_text", "text": xml}],
    }))
}

#[cfg(test)]
fn build_explicit_skill_injection_items(
    user_text: &str,
    discovered: &DiscoveredSkills,
) -> Vec<(String, Value)> {
    explicit_skills(user_text, discovered).into_iter()
        .filter_map(|skill| Some((skill.name.clone(), skill_item(skill).ok()?)))
        .collect()
}

impl super::context::CodexContextState {
    /// Read the complete applied batch independently of history pagination.
    /// On a failed scoped read the same batch remains eligible for retry, even
    /// when the message mirror has already caught up with the database.
    pub(super) async fn inject_run_skills(
        &mut self,
        store: &crate::store::Store,
        run: &crate::types::Run,
        discovered: &DiscoveredSkills,
    ) -> crate::error::Result<()> {
        let messages: Vec<(i64, String)> = sqlx::query_as(
            "SELECT seq,json_extract(item,'$.text') FROM messages
             WHERE chat_id=? AND run_id IS ? AND seq>? AND seq<=?
               AND json_valid(item) AND json_extract(item,'$.type')='user' ORDER BY seq",
        )
        .bind(&self.thread_id)
        .bind(&run.id)
        .bind(self.last_injected_user_seq)
        .bind(self.synced_through_seq)
        .fetch_all(&store.pool)
        .await?;
        let Some((last, _)) = messages.last() else {
            return Ok(());
        };
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        for (_, text) in &messages {
            for skill in explicit_skills(text, discovered) {
                if seen.insert(&skill.path_to_skills_md) {
                    items.push(skill_item(skill)?);
                }
            }
        }
        self.items.extend(items);
        self.last_injected_user_seq = *last;
        Ok(())
    }
}

fn is_mention_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-')
}

/// Extract linked `[$name](path)` and plain `$name` mentions matching `mention_syntax.rs`.
fn parse_mentions(text: &str) -> (Vec<(String, String)>, Vec<String>) {
    let bytes = text.as_bytes();
    let mut linked = Vec::new();
    let mut plain = Vec::new();
    let mut i = 0usize;

    while i < bytes.len() {
        // Linked mention: `[$name](path)`
        if bytes[i] == b'[' && i + 2 < bytes.len() && bytes[i + 1] == b'$' {
            let name_start = i + 2;
            let mut j = name_start;
            while j < bytes.len() && is_mention_char(bytes[j]) {
                j += 1;
            }
            if j > name_start && j < bytes.len() && bytes[j] == b']' {
                let mut k = j + 1;
                while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b'(' {
                    if let Some(close_rel) = text[k + 1..].find(')') {
                        let name = text[name_start..j].to_owned();
                        let path = text[k + 1..k + 1 + close_rel].trim().to_owned();
                        linked.push((name, path));
                        i = k + 1 + close_rel + 1;
                        continue;
                    }
                }
            }
        }
        // Plain mention: `$name` (not preceded by a mention char)
        if bytes[i] == b'$' && (i == 0 || !is_mention_char(bytes[i - 1])) {
            let name_start = i + 1;
            let mut j = name_start;
            while j < bytes.len() && is_mention_char(bytes[j]) {
                j += 1;
            }
            if j > name_start {
                plain.push(text[name_start..j].to_owned());
                i = j;
                continue;
            }
        }
        i += 1;
    }
    (linked, plain)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn applied_steers_load_each_skill_once_and_retry_failed_batches() -> anyhow::Result<()> {
        use crate::codex_mode::context::CodexContextState;
        use crate::types::Input;

        let (root, store, run) = crate::store::desktop_steer_fixture().await?;
        let project = dunce::canonicalize(root.path())?.join("project");
        let skills = project.join(".subwake/skills");
        for name in ["alpha", "beta"] {
            let folder = skills.join(name);
            std::fs::create_dir_all(&folder)?;
            std::fs::write(
                folder.join("SKILL.md"),
                format!("---\nname: {name}\ndescription: fixture\n---\n{name} body"),
            )?;
        }
        let cfg = CodexConfig {
            project_root: Some(project.clone()),
            project_trusted: true,
            subwake_home: root.path().join("empty"),
            ..Default::default()
        };
        let discovered = discover_skills(Some(&project), &cfg, &[]);
        assert_eq!(discovered.skills.len(), 2);
        for (key, text) in [
            ("first", "$alpha"),
            ("second", "$beta"),
            ("duplicate", "$beta"),
            ("last", "also include the tests"),
        ] {
            store.steer(&run.id, key, Input {
                text: text.into(), files: vec![], injected_prefix: None,
            }).await?;
        }
        store.apply_inputs(&run).await?;
        let page = store.message_range_asc(&run.chat_id, 0, i64::MAX, 64).await?;
        let mut ctx = CodexContextState::new(run.chat_id.clone(), String::new());
        ctx.sync_from_store_messages(&page, &HashMap::new(), "fixture", Default::default());
        let before = ctx.items.clone();
        let file = skills.join("beta/SKILL.md");
        let contents = std::fs::read(&file)?;
        std::fs::write(&file, [0xff])?;
        assert!(ctx.inject_run_skills(&store, &run, &discovered).await.is_err());
        assert_eq!(ctx.last_injected_user_seq, 0);
        assert_eq!(ctx.items, before);
        std::fs::write(&file, contents)?;
        for _ in 0..2 {
            ctx.inject_run_skills(&store, &run, &discovered).await?;
        }
        assert_eq!(ctx.last_injected_user_seq, page.last().unwrap().seq);
        let injected = &ctx.items[before.len()..];
        assert_eq!(injected.len(), 2);
        assert!(injected[0]["content"][0]["text"].as_str().unwrap().contains("alpha body"));
        assert!(injected[1]["content"][0]["text"].as_str().unwrap().contains("beta body"));
        Ok(())
    }

    #[test]
    fn project_skill_paths_and_reloads_are_bounded_by_the_selected_root() -> anyhow::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = dunce::canonicalize(temp.path())?;
        let project = root.join("selected");
        let folder = project.join(".subwake/skills/test");
        std::fs::create_dir_all(&folder)?;
        let external = root.join("external");
        std::fs::create_dir(&external)?;
        let contents = "---\nname: bounded\ndescription: test\n---\nbody";
        std::fs::write(external.join("SKILL.md"), contents)?;
        #[cfg(windows)] let link = std::os::windows::fs::symlink_dir;
        #[cfg(unix)] let link = std::os::unix::fs::symlink;
        link(&external, project.join(".subwake/skills/outside"))?;
        let cfg = CodexConfig { project_root: Some(project.clone()), project_trusted: true, subwake_home: root.join("empty"), ..Default::default() };
        assert!(discover_skills(Some(&project), &cfg, &[]).skills.is_empty());
        std::fs::write(folder.join("SKILL.md"), contents)?;
        let discovered = discover_skills(Some(&project), &cfg, &[]);
        assert_eq!(discovered.skills.len(), 1);
        std::fs::OpenOptions::new().write(true).open(folder.join("SKILL.md"))?.set_len(MAX_SKILL_FILE_BYTES as u64 + 1)?;
        assert!(discover_skills(Some(&project), &cfg, &[]).skills.is_empty());
        assert!(build_explicit_skill_injection_items("$bounded", &discovered).is_empty());
        Ok(())
    }

    #[test]
    fn discovers_skills_renders_catalog_and_injects_explicit_mentions() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let codex_home = root.join("codex_home");
        let repo = root.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let skill_dir = repo.join(".agents").join("skills").join("pdf-helper");
        std::fs::create_dir_all(skill_dir.join("agents")).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: pdf-helper\ndescription: Extract text: tables from PDFs\n---\n# PDF Helper\nRun python extract.py\n",
        )
        .unwrap();

        let hidden_dir = repo.join(".subwake").join("skills").join("manual-only");
        std::fs::create_dir_all(hidden_dir.join("agents")).unwrap();
        std::fs::write(
            hidden_dir.join("SKILL.md"),
            "---\nname: manual-only\ndescription: Only invoked explicitly\n---\n# Manual\nBody here\n",
        )
        .unwrap();
        std::fs::write(
            hidden_dir.join("agents").join("openai.yaml"),
            "policy:\n  allow_implicit_invocation: false\n",
        )
        .unwrap();

        // External `.codex/skills` must be ignored completely!
        let external_dir = repo.join(".codex").join("skills").join("external-leak");
        std::fs::create_dir_all(&external_dir).unwrap();
        std::fs::write(
            external_dir.join("SKILL.md"),
            "---\nname: external-leak\ndescription: Should never load\n---\n# Leak\n",
        )
        .unwrap();

        let cfg = CodexConfig {
            subwake_home: codex_home,
            project_root: Some(repo.clone()),
            project_trusted: true,
            ..CodexConfig::default()
        };
        let discovered = discover_skills(Some(&repo), &cfg, &[]);
        assert_eq!(discovered.skills.len(), 2);
        assert!(discovered.skills.iter().any(|s| s.name == "pdf-helper"));
        assert!(discovered.skills.iter().any(|s| s.name == "manual-only"));
        assert!(!discovered.skills.iter().any(|s| s.name == "external-leak"));

        // Catalog must include `pdf-helper` (with repaired YAML colon!) and omit `manual-only`
        let catalog = render_skills_catalog_fragment(&discovered, &cfg, 200_000).unwrap();
        assert!(catalog.starts_with("<skills_instructions>\n"));
        assert!(catalog.contains("pdf-helper: Extract text: tables from PDFs"));
        assert!(!catalog.contains("manual-only"));
        assert!(catalog.contains("### How to use skills"));

        // Explicit `$manual-only` still injects `<skill>...</skill>` while `$PATH` is ignored!
        let injected = build_explicit_skill_injection_items(
            "Please check $PATH and run $manual-only now",
            &discovered,
        );
        assert_eq!(injected.len(), 1);
        assert_eq!(injected[0].0, "manual-only");
        let xml = injected[0].1["content"][0]["text"].as_str().unwrap();
        assert!(xml.starts_with("<skill>\n<name>manual-only</name>"));
        assert!(xml.contains("Body here"));
    }
}
