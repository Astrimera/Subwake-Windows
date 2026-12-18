//! Derive ephemeral coordinator context from one applied trigger. Never bind a
//! worker result by title or search unrelated tasks on a report-only wakeup.
use crate::error::{Fault, Result};
use crate::store::{CommitmentRef, Store, secret_history::scrub_inline_secrets};
use crate::types::{Item, Run, digest};
use futures::TryStreamExt;
use serde_json::{Value, json};
use sqlx::SqliteConnection;

const INDEX_BYTES: usize = 1024;
const MAX_MATCHES: usize = 5;

#[derive(Clone, Default)]
pub(crate) struct Focus {
    pub seq: i64,
    pub later: usize,
    pub report_hash: Option<String>,
    pub explicit: bool,
    pub index: Option<Item>,
    pub detail: Option<Item>,
    pub query: Option<String>,
    pub project: Option<String>,
    /// Only the current reply has advanced the cited revision. Its tool
    /// results are already in the transcript following the original quote.
    pub own_progress: bool,
}

impl Focus {
    pub(crate) fn fingerprint(&self) -> Result<String> {
        Ok(digest(&serde_json::to_vec(&(
            self.seq,
            self.later,
            &self.report_hash,
            self.explicit,
            &self.index,
            &self.detail,
            &self.query,
            &self.project,
        ))?))
    }
}

pub(crate) fn clip(s: &str, bytes: usize) -> String {
    let clean = scrub_inline_secrets(s);
    let text = clean.as_deref().unwrap_or(s);
    text[..text.floor_char_boundary(bytes)].to_owned()
}

fn escaped(value: &Value) -> String {
    value
        .to_string()
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
}

#[derive(sqlx::FromRow)]
struct Trigger {
    seq: i64,
    text: String,
    commitment_ref: Option<String>,
    request_key: String,
    user_authored: bool,
    later: i64,
}

async fn trigger(db: &mut SqliteConnection, run_id: &str) -> Result<Option<Trigger>> {
    Ok(sqlx::query_as(
        "SELECT m.seq, COALESCE(json_extract(m.item,'$.text'),'') AS text,
                i.commitment_ref, i.request_key, i.user_authored,
                (SELECT COUNT(*) FROM messages later WHERE later.chat_id=m.chat_id
                   AND later.seq>m.seq AND json_extract(later.item,'$.type')='user') AS later
           FROM inputs i JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
          WHERE i.run_id=? AND i.rewound=0 AND i.deleted_item_hash IS NULL
            AND (i.user_authored=1 OR i.request_key GLOB 'delegation-report:*'
                 OR i.request_key GLOB 'responsibility:*' OR i.request_key GLOB 'followup:*')
          ORDER BY i.message_seq DESC LIMIT 1",
    )
    .bind(run_id)
    .fetch_optional(db)
    .await?)
}

#[derive(sqlx::FromRow)]
struct Match {
    cid: String,
    title: String,
    kind: String,
    state: String,
    rev: i64,
    change_seq: i64,
    due_at: i64,
    project: Option<String>,
    scope_id: Option<String>,
    score: i64,
}

#[derive(Default)]
struct Matches {
    best: Vec<Match>,
    count: usize,
    top_count: usize,
}

impl Matches {
    fn unique(&self) -> Option<&Match> {
        self.best
            .first()
            .filter(|m| m.score > 0 && self.top_count == 1)
    }

    fn index(&self) -> Option<Item> {
        if self.best.is_empty() {
            return None;
        }
        let ambiguous = self.unique().is_none() && self.count > 1;
        let hint = if ambiguous {
            "Ask which one before acting. Show distinct projects and times."
        } else {
            "Candidates only. Check the source before acting."
        };
        let mut rows = vec![];
        let mut index = None;
        for m in &self.best {
            let mut row = json!({"cid":m.cid,"title":clip(&m.title,64),"kind":m.kind,
                "rev":m.rev,"change_seq":m.change_seq,"state":m.state,"due_at":m.due_at});
            if let Some(scope) = m.project.as_deref().or(m.scope_id.as_deref()) {
                row["scope"] = json!(clip(scope, 36));
            }
            rows.push(row);
            let block = escaped(&json!({"matches":rows,"ambiguous":ambiguous,"total":self.count}));
            let text = format!(
                "<reference_context_update authority=\"advisory_only\">\n[commitment_index]\n{block}\n{hint}\n</reference_context_update>"
            );
            if text.len() > INDEX_BYTES {
                break;
            }
            index = Some(Item::Notice { text });
        }
        index
    }
}

// SQL performs the scope and title matching over the whole eligible set.
// The limit is applied in the reader only after scoring and counting ties.
async fn search(db: &mut SqliteConnection, trigger: &Trigger) -> Result<Matches> {
    let text = trigger.text.trim().to_ascii_lowercase();
    let overview = [
        "待办",
        "有哪些提醒",
        "哪些事还",
        "我的提醒",
        "我的事项",
        "跟进列表",
        "all reminders",
        "pending tasks",
        "what's pending",
    ]
    .iter()
    .any(|q| text.contains(q));
    let retrospective = [
        "昨天",
        "历史",
        "已完成",
        "上周",
        "交付",
        "上一次",
        "上次",
        "结果",
        "进展",
        "进度",
        "finished",
        "yesterday",
        "result",
        "history",
    ]
    .iter()
    .any(|q| text.contains(q));
    // A phrase match can surface a candidate, but it never resolves a write
    // or an authoritative focus. Restrict it to explicit follow-up queries.
    let terms = if retrospective && !overview {
        crate::store::episodes::extract_query_terms(&text)
            .into_iter()
            .filter(|s| {
                if s.is_ascii() {
                    s.len() >= 4
                        && !matches!(
                            s.as_str(),
                            "history" | "yesterday" | "progress" | "result" | "finished"
                        )
                } else {
                    s.chars().count() >= 3
                }
            })
            .take(16)
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    let mut stream = sqlx::query_as::<_, Match>(
        "WITH candidates AS (
           SELECT c.id AS cid,c.title,c.kind,c.state,c.rev,c.change_seq,c.due_at,
                  p.title AS project,c.scope_id,c.updated_at,
                  instr(?1,lower(c.id))>0 AS exact_id,
                  (length(c.title)>1 AND instr(?1,lower(c.title))>0) AS by_title,
                  (COALESCE(length(c.scope_id)>1 AND instr(?1,lower(c.scope_id))>0,0)
                    OR COALESCE(length(p.title)>1 AND instr(?1,lower(p.title))>0,0)
                    OR COALESCE(instr(?1,'项目'||lower(p.title))>0,0)
                    OR COALESCE(instr(?1,lower(p.title)||'项目')>0,0)) AS by_scope,
                  (c.due_at>0 AND instr(?1,strftime('%H:%M',c.due_at/1000,'unixepoch','localtime'))>0) AS by_time
             FROM commitments c LEFT JOIN projects p ON p.id=c.scope_id
            WHERE c.owner_chat_id='top' AND c.source_removed=0 AND c.origin_message_seq<>?2
              AND (c.state IN ('active','waiting','needs_user','paused')
                   OR (?3 AND c.kind<>'reminder' AND c.state IN ('done','expired'))
                   OR instr(?1,lower(c.id))>0)
         ) SELECT *, (100*exact_id + 4*by_title + 2*by_scope + by_time) AS score
           FROM candidates WHERE exact_id OR by_title OR by_scope OR ?4 OR (?5 AND by_time)
              OR EXISTS(SELECT 1 FROM json_each(?6) WHERE instr(lower(candidates.title),value)>0)
          ORDER BY score DESC,updated_at DESC,cid"
    )
    .bind(&text)
    .bind(trigger.seq)
    .bind(retrospective)
    .bind(overview)
    .bind(text.contains("提醒") || text.contains("remind"))
    .bind(serde_json::to_string(&terms)?)
    .fetch(db);
    let mut set = Matches::default();
    while let Some(row) = stream.try_next().await? {
        set.count += 1;
        if set.best.first().is_none_or(|m| m.score == row.score) {
            set.top_count += 1;
        }
        if set.best.len() < MAX_MATCHES {
            set.best.push(row);
        }
    }
    Ok(set)
}

pub(crate) async fn validate_target(
    db: &mut SqliteConnection,
    run_id: &str,
    cid: &str,
) -> Result<()> {
    if cid.is_empty() {
        return Ok(());
    }
    let Some(input) = trigger(db, run_id).await? else {
        return Ok(());
    };
    if !input.user_authored || input.commitment_ref.is_some() {
        return Ok(());
    }
    let duplicates: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM commitments a JOIN commitments b ON lower(a.title)=lower(b.title)
          WHERE a.id=? AND b.id<>a.id AND b.owner_chat_id=a.owner_chat_id AND b.source_removed=0
            AND b.state IN ('active','waiting','needs_user','paused'))"
    )
    .bind(cid)
    .fetch_one(&mut *db)
    .await?;
    if duplicates
        && search(db, &input)
            .await?
            .unique()
            .is_none_or(|m| m.cid != cid)
    {
        return Err(Fault::conflict(
            "Multiple commitments share this title. Ask for the project, time or an explicit card before editing.",
        ));
    }
    Ok(())
}

// Resolve the provenance of a report using its immutable inbox sequence.
// A shared target run does not identify a particular dispatch.
async fn on_report(
    db: &mut SqliteConnection,
    run: &Run,
    t: &Trigger,
    focus: &mut Focus,
) -> Result<Option<CommitmentRef>> {
    let report_seq = t
        .request_key
        .split(':')
        .nth(1)
        .and_then(|v| v.parse::<i64>().ok());
    let owner: Option<(String, String, Option<String>, String)> = sqlx::query_as(
        "SELECT d.child_run_id,d.task_id,c.project_id,COALESCE(json_extract(t.spec,'$.title'),'')
           FROM delegation_reports d JOIN tasks t ON t.id=d.task_id
           JOIN chats c ON c.id=t.target_chat_id
          WHERE d.seq=? AND d.wake_run_id=? AND t.source_chat_id=? AND c.archived=0",
    )
    .bind(report_seq)
    .bind(&run.id)
    .bind(&run.chat_id)
    .fetch_optional(&mut *db)
    .await?;
    let Some((child, task, project, title)) = owner else {
        return Ok(None);
    };
    let exact: Option<(String, i64, i64)> = sqlx::query_as(
        "SELECT c.id,c.rev,c.change_seq FROM commitment_links l
         JOIN commitments c ON c.id=l.cid
         JOIN inputs i ON i.seq=l.target_input_seq AND i.run_id=l.target_run_id
         JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id AND m.chat_id=l.target_chat_id
         WHERE l.role='dispatch' AND l.target_run_id=?1 AND l.task_id=?2
           AND l.bound_rev=c.rev AND l.current=1 AND c.source_removed=0
           AND i.rewound=0 AND i.deleted_item_hash IS NULL
           AND NOT EXISTS(SELECT 1 FROM inputs other WHERE other.run_id=i.run_id
                AND other.seq<>i.seq AND other.rewound=0 AND other.request_key NOT GLOB 'delegation-report:*')"
    )
    .bind(child)
    .bind(task)
    .fetch_optional(&mut *db)
    .await?;
    focus.project = project;
    if !title.trim().is_empty() {
        focus.query = Some(clip(&title, 512));
    }
    Ok(exact.map(|(cid, bound_rev, change_seq)| CommitmentRef {
        cid,
        bound_rev,
        change_seq,
    }))
}

async fn scheduled(db: &mut SqliteConnection, run: &Run) -> Result<Option<CommitmentRef>> {
    let bound: Option<(String, i64, i64)> = sqlx::query_as(
        "SELECT c.id,c.rev,c.change_seq FROM commitments c
         JOIN commitment_links l ON l.cid=c.id AND c.rev=l.bound_rev
               AND l.role='cycle' AND c.cycle_key=l.cycle_key
         WHERE l.target_run_id=?1 AND c.kind='recurring' AND c.source_removed=0
           AND c.state NOT IN ('closed','expired')",
    )
    .bind(&run.id)
    .fetch_optional(db)
    .await?;
    Ok(bound.map(|(cid, bound_rev, change_seq)| CommitmentRef {
        cid,
        bound_rev,
        change_seq,
    }))
}

impl Store {
    /// A native window has lost message IDs. Recover the exact direct input
    /// and its offset without treating scheduled or worker events as queries.
    pub(crate) async fn plain_coordinator_input(
        &self,
        run: &Run,
    ) -> Result<Option<(i64, usize, String)>> {
        let mut db = self.pool.acquire().await?;
        Ok(trigger(&mut db, &run.id)
            .await?
            .filter(|t| t.user_authored && t.commitment_ref.is_none() && !t.text.trim().is_empty())
            .map(|t| (t.seq, t.later as usize, t.text)))
    }

    pub(crate) async fn coordinator_focus(&self, run: &Run) -> Result<Option<Focus>> {
        let mut tx = self.pool.begin().await?;
        let Some(t) = trigger(&mut tx, &run.id).await? else {
            return Ok(None);
        };
        let mut focus = Focus {
            seq: t.seq,
            later: t.later as usize,
            report_hash: (!t.user_authored).then(|| digest(t.text.as_bytes())),
            ..Default::default()
        };
        let binding = if !t.user_authored {
            if t.request_key.starts_with("delegation-report:") {
                on_report(&mut tx, run, &t, &mut focus).await?
            } else {
                scheduled(&mut tx, run).await?
            }
        } else if run.chat_id != "top" {
            return Ok(None);
        } else if let Some(raw) = &t.commitment_ref {
            focus.explicit = true;
            Some(serde_json::from_str(raw)?)
        } else {
            let set = search(&mut tx, &t).await?;
            if set.count == 0 {
                return Ok(None);
            }
            focus.index = set.index();
            set.unique().map(|m| CommitmentRef {
                cid: m.cid.clone(),
                bound_rev: m.rev,
                change_seq: m.change_seq,
            })
        };
        if let Some(card) = binding {
            card.render(&mut tx, &mut focus).await?;
        }
        tx.commit().await?;
        Ok(Some(focus))
    }
}
