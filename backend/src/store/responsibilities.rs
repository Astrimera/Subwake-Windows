use super::{NewChat, Store, Submission, emit, event, insert_chat, requests, require_chat};
use crate::error::{Fault, Result};
use crate::types::{ChatSettings, Input, digest, id, nonempty, now};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Acquire, SqliteConnection};
use std::collections::HashMap;

const MINUTE: i64 = 60_000;
const DAY: i64 = 24 * 60 * MINUTE;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkTrigger {
    Manual,
    Interval {
        minutes: u32,
    },
    Calendar {
        days: Vec<u8>,
        hour: u8,
        minute: u8,
        offset_minutes: i32,
    },
    Github {
        owner: String,
        repo: String,
        branch: String,
        minutes: u32,
    },
}

impl WorkTrigger {
    fn validate(&self) -> Result<()> {
        match self {
            Self::Manual => {}
            Self::Interval { minutes } if (1..=1440).contains(minutes) => {}
            Self::Calendar {
                days,
                hour,
                minute,
                offset_minutes,
            } if !days.is_empty()
                && days.len() <= 7
                && days.iter().all(|day| *day <= 6)
                && *hour <= 23
                && *minute <= 59
                && (-840..=840).contains(offset_minutes) => {}
            Self::Github {
                owner,
                repo,
                branch,
                minutes,
            } if valid_slug(owner) && valid_slug(repo) && (5..=1440).contains(minutes) => {
                nonempty(branch, 180, "GitHub branch")?;
                if branch.chars().any(|c| {
                    c.is_whitespace() || c.is_control() || matches!(c, '\\' | '?' | '#' | '*')
                }) || branch
                    .split('/')
                    .any(|part| part.is_empty() || part == "." || part == "..")
                {
                    return Err(Fault::invalid("invalid GitHub branch"));
                }
            }
            _ => return Err(Fault::invalid("invalid responsibility trigger")),
        }
        Ok(())
    }

    fn same_github_branch(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::Github {
                    owner,
                    repo,
                    branch,
                    ..
                },
                Self::Github {
                    owner: other_owner,
                    repo: other_repo,
                    branch: other_branch,
                    ..
                },
            ) => {
                owner.eq_ignore_ascii_case(other_owner)
                    && repo.eq_ignore_ascii_case(other_repo)
                    && branch == other_branch
            }
            _ => false,
        }
    }

    fn first_at(&self, ts: i64) -> Option<i64> {
        match self {
            Self::Github { .. } => Some(ts),
            _ => self.next_after(ts),
        }
    }

    pub(super) fn next_after(&self, ts: i64) -> Option<i64> {
        match self {
            Self::Manual => None,
            Self::Interval { minutes } | Self::Github { minutes, .. } => {
                Some(ts + i64::from(*minutes) * MINUTE)
            }
            Self::Calendar {
                days,
                hour,
                minute,
                offset_minutes,
            } => {
                let offset = i64::from(*offset_minutes) * MINUTE;
                let today = (ts + offset).div_euclid(DAY);
                let minute_of_day = i64::from(*hour) * 60 + i64::from(*minute);
                (today..=today + 7).find_map(|day| {
                    let weekday = (day + 4).rem_euclid(7) as u8;
                    let at = day * DAY + minute_of_day * MINUTE - offset;
                    (at > ts && days.contains(&weekday)).then_some(at)
                })
            }
        }
    }
}

fn valid_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WorkPlan {
    pub title: String,
    pub objective: String,
    pub deliverable: String,
    pub trigger: WorkTrigger,
    pub model_id: Option<String>,
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_intensity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_precision: Option<String>,
}

impl WorkPlan {
    pub(crate) fn validate(&self) -> Result<()> {
        nonempty(&self.title, 180, "responsibility title")?;
        nonempty(&self.objective, 6000, "responsibility objective")?;
        nonempty(&self.deliverable, 2500, "responsibility deliverable")?;
        crate::intensity::ModelIntensity::parse_optional(self.model_intensity.as_deref())?;
        crate::intensity::TaskPrecision::parse_optional(self.task_precision.as_deref())?;
        self.trigger.validate()
    }

    fn settings(&self, mut settings: ChatSettings) -> ChatSettings {
        if settings.model_id != self.model_id {
            settings.service_tier = None;
        }
        settings.model_id = self.model_id.clone();
        settings.effort = self.effort.clone();
        if self.model_intensity.is_some() {
            settings.model_intensity = self.model_intensity.clone();
        }
        if self.task_precision.is_some() {
            settings.task_precision = self.task_precision.clone();
        }
        settings
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NewResponsibility {
    pub request_id: String,
    pub project_id: Option<String>,
    pub plan: WorkPlan,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateResponsibility {
    pub revision: i64,
    pub plan: Option<WorkPlan>,
    pub paused: Option<bool>,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct Responsibility {
    pub id: String,
    #[sqlx(rename = "create_key")]
    pub request_id: String,
    pub project_id: Option<String>,
    pub chat_id: String,
    #[sqlx(json)]
    pub plan: WorkPlan,
    pub paused: bool,
    pub revision: i64,
    pub next_at: Option<i64>,
    pub github_head: Option<String>,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct WorkRun {
    pub seq: i64,
    pub responsibility_id: String,
    pub cause: String,
    pub source_url: Option<String>,
    pub run_id: Option<String>,
    pub run_state: Option<String>,
    pub error: Option<String>,
    pub result: Option<String>,
    pub result_seq: Option<i64>,
    pub created_at: i64,
}

#[derive(Serialize)]
pub struct ResponsibilityView {
    #[serde(flatten)]
    pub responsibility: Responsibility,
    pub runs: Vec<WorkRun>,
}

const RUNS_SELECT: &str = "SELECT x.seq,x.responsibility_id,x.cause,x.source_url,x.run_id,
            r.state AS run_state,coalesce(r.error,x.error) AS error,
            substr(json_extract(m.item,'$.text'),1,600) AS result,m.seq AS result_seq,x.created_at
       FROM responsibility_runs x
       LEFT JOIN runs r ON r.id=x.run_id
       LEFT JOIN messages m ON m.seq=(
         SELECT seq FROM messages WHERE run_id=x.run_id AND json_extract(item,'$.type')='assistant'
         ORDER BY seq DESC LIMIT 1
       )";

pub(super) async fn require(db: &mut SqliteConnection, key: &str) -> Result<Responsibility> {
    sqlx::query_as("SELECT * FROM responsibilities WHERE id=?")
        .bind(key)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| Fault::missing("responsibility"))
}

async fn busy(db: &mut SqliteConnection, chat: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM runs WHERE chat_id=? AND state NOT IN ('succeeded','failed','cancelled'))")
        .bind(chat).fetch_one(db).await?)
}

impl Store {
    pub async fn responsibilities(&self) -> Result<Vec<ResponsibilityView>> {
        let rows: Vec<Responsibility> =
            sqlx::query_as("SELECT * FROM responsibilities ORDER BY updated_at DESC,id")
                .fetch_all(&self.pool)
                .await?;
        let runs: Vec<WorkRun> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{RUNS_SELECT} WHERE x.seq IN (
               SELECT seq FROM (
                 SELECT seq,row_number() OVER(PARTITION BY responsibility_id ORDER BY seq DESC) AS rn
                 FROM responsibility_runs
               ) WHERE rn<=5
             ) ORDER BY x.seq DESC"
        ))).fetch_all(&self.pool).await?;
        let mut grouped: HashMap<String, Vec<WorkRun>> = HashMap::new();
        for run in runs {
            grouped
                .entry(run.responsibility_id.clone())
                .or_default()
                .push(run);
        }
        Ok(rows
            .into_iter()
            .map(|responsibility| {
                let runs = grouped.remove(&responsibility.id).unwrap_or_default();
                ResponsibilityView {
                    responsibility,
                    runs,
                }
            })
            .collect())
    }

    pub async fn create_responsibility(&self, input: NewResponsibility) -> Result<Responsibility> {
        input.plan.validate()?;
        nonempty(&input.request_id, 160, "request_id")?;
        let hash = digest(&serde_json::to_vec(&input)?);
        let mut tx = self.write().await?;
        if let Some((existing, old_hash)) = sqlx::query_as::<_, (String, String)>(
            "SELECT id,create_hash FROM responsibilities WHERE create_key=?",
        )
        .bind(&input.request_id)
        .fetch_optional(&mut *tx)
        .await?
        {
            if old_hash != hash {
                return Err(Fault::conflict(
                    "request_id already represents another responsibility",
                ));
            }
            return require(&mut tx, &existing).await;
        }

        let settings = input.plan.settings(ChatSettings::default());
        requests::validate_chat_settings(&mut tx, &settings).await?;
        let chat = insert_chat(
            &mut tx,
            NewChat {
                title: Some(input.plan.title.clone()),
                project_id: input.project_id.clone(),
                settings,
                ..NewChat::default()
            },
            None,
        )
        .await?;
        let key = id();
        let ts = now();
        let result = sqlx::query_as(
            "INSERT INTO responsibilities(id,project_id,chat_id,create_key,create_hash,plan,next_at,created_at,updated_at)
             VALUES(?,?,?,?,?,?,?,?,?) RETURNING *"
        ).bind(&key).bind(input.project_id).bind(&chat.id).bind(input.request_id).bind(hash)
          .bind(serde_json::to_string(&input.plan)?).bind(input.plan.trigger.first_at(ts))
          .bind(ts).bind(ts).fetch_one(&mut *tx).await?;
        emit(&mut tx, "responsibility.changed", json!({"id":key})).await?;
        self.commit(tx).await?;
        Ok(result)
    }

    pub async fn update_responsibility(
        &self,
        key: &str,
        change: UpdateResponsibility,
    ) -> Result<Responsibility> {
        let mut tx = self.write().await?;
        let old = require(&mut tx, key).await?;
        if old.revision != change.revision {
            return Err(Fault::conflict(
                "responsibility changed; reload before editing",
            ));
        }
        let paused = change.paused.unwrap_or(old.paused);
        let provided_plan = change.plan.is_some();
        let plan = change.plan.unwrap_or_else(|| old.plan.clone());
        plan.validate()?;
        let ts = now();
        let trigger_changed = plan.trigger != old.plan.trigger;
        let next = if paused {
            None
        } else if trigger_changed || old.paused {
            plan.trigger.first_at(ts)
        } else {
            old.next_at
        };
        let source_changed = trigger_changed && !plan.trigger.same_github_branch(&old.plan.trigger);
        let head = if source_changed {
            None
        } else {
            old.github_head
        };
        let error = if source_changed { None } else { old.last_error };
        if provided_plan {
            let chat = require_chat(&mut tx, &old.chat_id).await?;
            let settings = plan.settings(chat.settings);
            requests::validate_chat_settings(&mut tx, &settings).await?;
            sqlx::query("UPDATE chats SET title=?,settings=?,updated_at=? WHERE id=?")
                .bind(&plan.title)
                .bind(serde_json::to_string(&settings)?)
                .bind(ts)
                .bind(&old.chat_id)
                .execute(&mut *tx)
                .await?;
            event(
                &mut tx,
                "chat.updated",
                Some(&old.chat_id),
                None,
                None,
                json!({}),
            )
            .await?;
        }
        let result = sqlx::query_as(
            "UPDATE responsibilities SET plan=?,paused=?,revision=revision+1,next_at=?,github_head=?,last_error=?,updated_at=?
             WHERE id=? RETURNING *"
        ).bind(serde_json::to_string(&plan)?).bind(paused).bind(next).bind(head).bind(error)
          .bind(ts).bind(key).fetch_one(&mut *tx).await?;
        emit(&mut tx, "responsibility.changed", json!({"id":key})).await?;
        self.commit(tx).await?;
        Ok(result)
    }

    pub async fn background_service_needed(&self) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM responsibilities WHERE paused=0 AND next_at IS NOT NULL
             UNION ALL
             SELECT 1 FROM responsibilities w JOIN runs r ON r.chat_id=w.chat_id
             WHERE r.state NOT IN ('succeeded','failed','cancelled')
             UNION ALL
             SELECT 1 FROM runs r WHERE r.state NOT IN ('succeeded','failed','cancelled')
               AND (r.awaiting_reports<>0 OR EXISTS(
                   SELECT 1 FROM delegation_reports report WHERE report.wake_run_id=r.id
               ) OR (r.task_id IS NOT NULL AND NOT EXISTS(
                   SELECT 1 FROM task_dependencies d JOIN tasks p ON p.id=d.prerequisite
                   WHERE d.task_id=r.task_id AND p.state IN ('failed','cancelled')
               )))
             UNION ALL
             SELECT 1 FROM delegation_reports report JOIN tasks t ON t.id=report.task_id
               JOIN chats source ON source.id=t.source_chat_id
             WHERE report.delivered_at IS NULL AND source.archived=0)",
        )
        .fetch_one(&self.pool)
        .await?)
    }

    pub async fn run_responsibility(&self, key: &str, request: &str) -> Result<WorkRun> {
        nonempty(request, 160, "request_id")?;
        let trigger = format!("manual:{request}");
        let mut tx = self.write().await?;
        let item = require(&mut tx, key).await?;
        if let Some(previous) = receipt(&mut tx, key, &trigger).await? {
            return Ok(previous);
        }
        if busy(&mut tx, &item.chat_id).await? {
            return Err(Fault::conflict(
                "this responsibility already has work in progress",
            ));
        }
        let result = submit(&mut tx, &item, &trigger, "manual", None, now()).await?;
        self.commit(tx).await?;
        Ok(result)
    }

    pub async fn due_responsibilities(&self, ts: i64) -> Result<Vec<Responsibility>> {
        Ok(sqlx::query_as(
            "SELECT w.* FROM responsibilities w WHERE w.paused=0 AND w.next_at<=?
             AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.chat_id=w.chat_id AND r.state NOT IN ('succeeded','failed','cancelled'))
             ORDER BY w.next_at LIMIT 16"
        ).bind(ts).fetch_all(&self.pool).await?)
    }

    // Complete the captured due slot only if the same configuration is still current.
    // A GitHub poll may have finished after the owner paused or edited the responsibility.
    pub async fn complete_due(
        &self,
        snapshot: Responsibility,
        observation: Option<Result<String>>,
        ts: i64,
    ) -> Result<()> {
        let mut tx = self.write().await?;
        let item = require(&mut tx, &snapshot.id).await?;
        let Some(due) = snapshot.next_at else {
            return Ok(());
        };
        if item.paused
            || item.revision != snapshot.revision
            || item.next_at != Some(due)
            || busy(&mut tx, &item.chat_id).await?
        {
            return Ok(());
        }
        let mut error = None;
        let mut head = item.github_head.clone();
        match (&item.plan.trigger, observation) {
            (
                WorkTrigger::Github {
                    owner,
                    repo,
                    branch,
                    ..
                },
                Some(Ok(sha)),
            ) => {
                if head.as_deref().is_some_and(|old| old != sha) {
                    let key = format!(
                        "github:{}",
                        digest(
                            format!(
                                "{}/{}/{branch}:{sha}",
                                owner.to_ascii_lowercase(),
                                repo.to_ascii_lowercase()
                            )
                            .as_bytes()
                        )
                    );
                    let source = format!("https://github.com/{owner}/{repo}/commit/{sha}");
                    if receipt(&mut tx, &item.id, &key).await?.is_none() {
                        submit(&mut tx, &item, &key, "github", Some(&source), ts).await?;
                    }
                }
                head = Some(sha);
            }
            (WorkTrigger::Github { .. }, Some(Err(fault))) => error = Some(fault.message),
            (WorkTrigger::Github { .. }, None) | (WorkTrigger::Manual, _) => {
                return Err(Fault::internal(
                    "invalid scheduled responsibility observation",
                ));
            }
            _ => {
                let key = format!("schedule:{due}");
                if receipt(&mut tx, &item.id, &key).await?.is_none() {
                    submit(&mut tx, &item, &key, "schedule", None, ts).await?;
                }
            }
        };
        sqlx::query("UPDATE responsibilities SET next_at=?,github_head=?,last_error=? WHERE id=?")
            .bind(item.plan.trigger.next_after(ts))
            .bind(head)
            .bind(error)
            .bind(&item.id)
            .execute(&mut *tx)
            .await?;
        emit(&mut tx, "responsibility.changed", json!({"id":item.id})).await?;
        self.commit(tx).await
    }
}

async fn receipt(db: &mut SqliteConnection, key: &str, trigger: &str) -> Result<Option<WorkRun>> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{RUNS_SELECT} WHERE x.responsibility_id=? AND x.trigger_key=?"
    )))
    .bind(key)
    .bind(trigger)
    .fetch_optional(db)
    .await?)
}

async fn submit(
    db: &mut SqliteConnection,
    item: &Responsibility,
    trigger: &str,
    cause: &str,
    source_url: Option<&str>,
    ts: i64,
) -> Result<WorkRun> {
    let mut savepoint = db.begin().await?;
    let chat = require_chat(&mut savepoint, &item.chat_id).await?;
    let source = source_url.map_or_else(String::new, |url| format!("\nSource change: {url}"));
    let input = format!(
        "Subwake ongoing responsibility: {}\n\nObjective:\n{}\n\nExpected deliverable:\n{}{}\n\n\
         Continue from the prior work in this conversation and the current scoped notes. \
         Check the current evidence and state which revision or files you used. \
         Lead with the outcome, link supporting files or checks, and surface any decisions needed from the user. \
         When the workflow is reusable, include the steps and checks you performed.",
        item.plan.title, item.plan.objective, item.plan.deliverable, source
    );
    let outcome = requests::insert_submission(
        &mut savepoint,
        &chat,
        None,
        false,
        Submission {
            request_id: format!(
                "responsibility:{}",
                digest(format!("{}:{trigger}", item.id).as_bytes())
            ),
            input: Input {
                text: input,
                files: Vec::new(),
            },
            model_id: item.plan.model_id.clone(),
            effort: item.plan.effort.clone(),
            max_steps: None,
        },
    )
    .await;
    let (run, error) = match outcome {
        Ok(run) => {
            savepoint.commit().await?;
            (Some(run.id), None)
        }
        Err(fault) => {
            savepoint.rollback().await?;
            (None, Some(fault.message))
        }
    };

    sqlx::query(
        "INSERT INTO responsibility_runs(responsibility_id,trigger_key,cause,source_url,run_id,error,created_at)
         VALUES(?,?,?,?,?,?,?)"
    ).bind(&item.id).bind(trigger).bind(cause).bind(source_url).bind(run).bind(error).bind(ts)
      .execute(&mut *db).await?;
    sqlx::query("UPDATE responsibilities SET updated_at=? WHERE id=?")
        .bind(ts)
        .bind(&item.id)
        .execute(&mut *db)
        .await?;
    emit(db, "responsibility.changed", json!({"id":item.id})).await?;
    receipt(db, &item.id, trigger)
        .await?
        .ok_or_else(|| Fault::internal("missing responsibility receipt"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_uses_selected_days_and_saved_offset() {
        let schedule = WorkTrigger::Calendar {
            days: vec![5],
            hour: 9,
            minute: 0,
            offset_minutes: 480,
        };
        let friday_01_utc = DAY + 60 * MINUTE;
        assert_eq!(schedule.next_after(0), Some(friday_01_utc));
        assert_eq!(
            schedule.next_after(friday_01_utc),
            Some(friday_01_utc + 7 * DAY)
        );
    }

    #[tokio::test]
    async fn github_baselines_retries_and_deduplicates_branch_heads() -> anyhow::Result<()> {
        let (_storage, store) = crate::store::regressions::fresh().await?;
        let project = tempfile::tempdir()?;
        let project = store
            .create_project("Fixture".into(), project.path().to_string_lossy().into())
            .await?;
        let work = store
            .create_responsibility(NewResponsibility {
                request_id: "github-work".into(),
                project_id: Some(project.id),
                plan: WorkPlan {
                    title: "Watch a fixture branch".into(),
                    objective: "Review the branch update.".into(),
                    deliverable: "Summarize the result.".into(),
                    model_id: None,
                    effort: None,
                    model_intensity: None,
                    task_precision: None,
                    trigger: WorkTrigger::Github {
                        owner: "example".into(),
                        repo: "fixture".into(),
                        branch: "main".into(),
                        minutes: 5,
                    },
                },
            })
            .await?;
        let mut ts = now();
        let initial = "a".repeat(40);
        let updated = "b".repeat(40);
        store
            .complete_due(work, Some(Ok(initial.clone())), ts)
            .await?;
        assert!(store.responsibilities().await?[0].runs.is_empty());
        for sha in [
            Err(Fault::upstream("fixture unavailable")),
            Ok(updated.clone()),
            Ok(initial),
            Ok(updated.clone()),
        ] {
            ts += 5 * MINUTE;
            let due = store.due_responsibilities(ts).await?.pop().unwrap();
            store.complete_due(due, Some(sha), ts).await?;
            // Keep successive polls independent of the model execution in this store-only test.
            sqlx::query("UPDATE runs SET state='succeeded' WHERE state='queued'")
                .execute(&store.pool)
                .await?;
        }
        let items = store.responsibilities().await?;
        let work = &items[0];
        assert!(work.responsibility.last_error.is_none());
        assert_eq!(
            work.responsibility.github_head.as_deref(),
            Some(updated.as_str())
        );
        assert_eq!(work.runs.len(), 2);
        assert!(
            work.runs
                .iter()
                .all(|run| run.run_state.as_deref() == Some("succeeded"))
        );
        let expected_url = format!("https://github.com/example/fixture/commit/{updated}");
        assert_eq!(
            work.runs[1].source_url.as_deref(),
            Some(expected_url.as_str())
        );

        let due = store
            .due_responsibilities(ts + 5 * MINUTE)
            .await?
            .pop()
            .unwrap();
        store
            .update_responsibility(
                &due.id,
                UpdateResponsibility {
                    revision: due.revision,
                    plan: None,
                    paused: Some(true),
                },
            )
            .await?;
        store
            .complete_due(due, Some(Ok("c".repeat(40))), ts + 5 * MINUTE)
            .await?;
        assert_eq!(store.responsibilities().await?[0].runs.len(), 2);
        Ok(())
    }
}
