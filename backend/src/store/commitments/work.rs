//! The work set is published in a single transaction. No worker can
//! complete an assignment before all its required sources are known.
use super::*;
use crate::store::requests::validate_commitment_reply;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    title: String,
    criteria: String,
    required: Vec<String>,
    criteria_mode: Option<String>,
    notify_policy: Option<String>,
    valid_until: Option<i64>,
    scope_id: Option<String>,
}

impl Plan {
    fn validate(&self, ts: i64) -> Result<()> {
        nonempty(&self.title, 240, "title")?;
        nonempty(&self.criteria, 1600, "criteria")?;
        if let Some(scope) = &self.scope_id {
            nonempty(scope, 160, "scope_id")?;
        }
        let mut unique = HashSet::new();
        if self.required.is_empty() || self.required.len() > 32 {
            return Err(Fault::invalid("work needs 1..32 distinct required sources"));
        }
        for name in &self.required {
            nonempty(name, 240, "dispatch_id")?;
            if name.trim() != name
                || name.chars().any(char::is_control)
                || !unique.insert(name.to_lowercase())
            {
                return Err(Fault::invalid("provide distinct, unambiguous dispatch IDs"));
            }
        }
        if scrub_inline_secrets(&serde_json::to_string(self)?).is_some() {
            return Err(Fault::invalid(
                "remove credentials from the work definition",
            ));
        }
        if !matches!(self.mode(), "same_version" | "verified" | "user_accept")
            || (self.mode() == "same_version" && self.required.len() < 2)
            || !matches!(
                self.policy(),
                "changes" | "exceptions" | "completion" | "each"
            )
        {
            return Err(Fault::invalid(
                "invalid verification mode, source count or notification policy",
            ));
        }
        if self.valid_until.is_some_and(|end| end <= ts) {
            return Err(Fault::invalid(
                "work must have a future deadline when specified",
            ));
        }
        Ok(())
    }

    fn mode(&self) -> &str {
        self.criteria_mode.as_deref().unwrap_or("verified")
    }

    fn policy(&self) -> &str {
        self.notify_policy.as_deref().unwrap_or("changes")
    }

    // The full set exists before commit. No unsealed or empty batch can run.
    async fn reserve(&self, db: &mut SqliteConnection, item: &Commitment) -> Result<()> {
        for slot in &self.required {
            sqlx::query(
                "INSERT INTO commitment_links
                  (cid,bound_rev,change_seq,role,source_input_seq,request_id,created_at,dispatch_id,required)
                 VALUES (?,?,?,'dispatch',?,?,?,?,1)",
            )
            .bind(&item.id)
            .bind(item.rev)
            .bind(item.change_seq)
            .bind(item.revision_source)
            .bind(id())
            .bind(item.updated_at)
            .bind(slot)
            .execute(&mut *db)
            .await?;
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct Identity {
    request_id: String,
    origin_input_seq: Option<i64>,
    part_key: Option<Value>,
    parent_id: Option<String>,
}

#[derive(Deserialize)]
struct Change {
    request_id: String,
    action: String,
    expected_rev: i64,
    expected_change_seq: i64,
}

fn parse<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|e| Fault::invalid(e.to_string()))
}

fn plan(mut args: Value, keys: &[&str]) -> Result<Plan> {
    let map = args
        .as_object_mut()
        .ok_or_else(|| Fault::invalid("expected object"))?;
    for key in keys {
        map.remove(*key);
    }
    parse(args)
}

async fn receipt(
    db: &mut SqliteConnection,
    cid: &str,
    role: &str,
    input: Option<i64>,
    key: &str,
    hash: &str,
    execution: Option<Value>,
) -> Result<Value> {
    let mut result = detail(db, cid).await?;
    if let Some(execution) = execution {
        result["execution"] = execution;
    }
    sqlx::query(
        "INSERT INTO commitment_links
            (cid,bound_rev,change_seq,role,source_input_seq,request_id,request_hash,result,created_at,cycle_key)
         SELECT id,rev,change_seq,?,?,?,?,?,?,cycle_key FROM commitments WHERE id=?",
    )
    .bind(role).bind(input).bind(key).bind(hash).bind(result.to_string()).bind(now()).bind(cid)
    .execute(&mut *db).await?;
    signal(db, cid).await?;
    Ok(result)
}

impl Store {
    pub(super) async fn create_work_commitment(
        &self,
        args: Value,
        actor: Option<&Run>,
    ) -> Result<Value> {
        let req: Identity = parse(args.clone())?;
        let plan = plan(
            args,
            &[
                "kind",
                "request_id",
                "part_key",
                "parent_id",
                "origin_input_seq",
            ],
        )?;
        let part = match req.part_key {
            Some(Value::String(s)) => s.trim().to_owned(),
            Some(Value::Number(n)) if n.as_u64().is_some_and(|v| v > 0) => n.to_string(),
            None => "1".into(),
            _ => return Err(Fault::invalid("invalid work part_key")),
        };
        nonempty(&part, 96, "part_key")?;
        let mut tx = self.write().await?;
        let (input, message) = source(&mut tx, actor, req.origin_input_seq).await?;
        crate::store::project_goals::check_card_source(&mut tx, input, &part).await?;
        let hash = digest(&serde_json::to_vec(&(
            "work",
            input,
            &part,
            &plan,
            &req.parent_id,
        ))?);
        if let Some(old) = previous(&mut tx, &req.request_id, &hash).await? {
            return Ok(old);
        }
        let parent = match req.parent_id.as_deref() {
            Some(cid) => {
                let parent = get(&mut tx, cid).await?;
                if parent.source_removed
                    || parent.kind != "work"
                    || !matches!(parent.state.as_str(), "done" | "closed" | "expired")
                {
                    return Err(Fault::conflict(
                        "continue only a closed, expired or completed work item",
                    ));
                }
                Some(parent)
            }
            None => None,
        };
        if let Some(run) = actor {
            if let Some(p) = parent {
                validate_commitment_reply(&mut tx, &run.id, &p.id, p.rev, p.change_seq).await?;
            } else {
                validate_commitment_reply(&mut tx, &run.id, "", 0, 0).await?;
            }
        }
        if let Some(old) = sqlx::query_as::<_,Receipt>(
            "SELECT l.request_hash,l.result FROM commitments c JOIN commitment_links l ON l.cid=c.id
             WHERE c.origin_input_seq=? AND c.part_key=? AND l.role='create'",
        ).bind(input).bind(&part).fetch_optional(&mut *tx).await? {
            let result = old.replay(&hash)?;
            sqlx::query("INSERT INTO commitment_links (cid,bound_rev,change_seq,role,source_input_seq,
               request_id,request_hash,result,created_at)
               SELECT cid,bound_rev,change_seq,'replay',source_input_seq,?,request_hash,result,?
               FROM commitment_links WHERE cid=? AND role='create'")
               .bind(&req.request_id).bind(now()).bind(result["id"].as_str()).execute(&mut *tx).await?;
            tx.commit().await?;
            return Ok(result);
        }
        let ts = now();
        require_admission()?;
        plan.validate(ts)?;
        let item: Commitment = sqlx::query_as(
            "INSERT INTO commitments
            (id,kind,origin_input_seq,origin_message_seq,part_key,title,state,due_at,created_at,updated_at,
             scope_id,criteria,criteria_mode,notify_policy,valid_until,parent_id,sealed,required_count,revision_source)
             VALUES (?,'work',?,?,?,?,'waiting',?,?,?,?,?,?,?,?,?,1,?,?) RETURNING *",
        )
        .bind(id()).bind(input).bind(message).bind(part).bind(plan.title.trim())
        .bind(plan.valid_until.unwrap_or_default()).bind(ts).bind(ts)
        .bind(&plan.scope_id).bind(plan.criteria.trim()).bind(plan.mode()).bind(plan.policy())
        .bind(plan.valid_until).bind(&req.parent_id).bind(plan.required.len() as i64).bind(input)
        .fetch_one(&mut *tx).await?;
        plan.reserve(&mut tx, &item).await?;
        let result = receipt(
            &mut tx,
            &item.id,
            "create",
            Some(input),
            &req.request_id,
            &hash,
            None,
        )
        .await?;
        self.commit(tx).await?;
        Ok(result)
    }

    pub(super) async fn act_on_followup(
        &self,
        cid: &str,
        mut args: Value,
        actor: Option<&Run>,
    ) -> Result<Value> {
        let req: Change = parse(args.clone())?;
        let mut tx = self.write().await?;
        let input = match actor {
            Some(run) => Some(source(&mut tx, Some(run), None).await?.0),
            None => None,
        };
        let keys = [
            "request_id",
            "action",
            "expected_rev",
            "expected_change_seq",
        ];
        let revision: Option<Plan> = if req.action == "revise" {
            Some(plan(args, &keys)?)
        } else {
            let map = args.as_object_mut().unwrap();
            for key in keys {
                map.remove(key);
            }
            if !map.is_empty() {
                return Err(Fault::invalid("unexpected fields for this action"));
            }
            None
        };
        let hash = digest(&serde_json::to_vec(&(
            cid,
            input,
            &req.action,
            req.expected_rev,
            req.expected_change_seq,
            &revision,
        ))?);
        if let Some(old) = previous(&mut tx, &req.request_id, &hash).await? {
            return Ok(old);
        }
        let current = get(&mut tx, cid).await?;
        if current.rev != req.expected_rev || current.change_seq != req.expected_change_seq {
            return Err(Fault::conflict("commitment changed; reload before editing"));
        }
        if let Some(run) = actor {
            validate_commitment_reply(&mut tx, &run.id, cid, current.rev, current.change_seq)
                .await?;
        }
        let ts = now();
        if current.source_removed || matches!(current.state.as_str(), "done" | "closed" | "expired")
        {
            return Err(Fault::conflict("this commitment has ended"));
        }
        let mut execution = None;
        match req.action.as_str() {
            "mute" | "unmute" => {
                let mute = req.action == "mute";
                if mute != current.muted {
                    sqlx::query("UPDATE commitments SET muted=?,change_seq=change_seq+1,updated_at=? WHERE id=?")
                        .bind(mute).bind(ts).bind(cid).execute(&mut *tx).await?;
                    if mute {
                        sqlx::query("UPDATE commitment_deliveries SET muted=1 WHERE cid=? AND popup_claimed_at IS NULL")
                        .bind(cid).execute(&mut *tx).await?;
                    }
                }
            }
            "accept" if actor.is_none() && current.kind == "work" => {
                if current.criteria_mode != "user_accept" || current.state != "needs_user" {
                    return Err(Fault::conflict("not waiting for user acceptance"));
                }
                evidence::accept(&mut tx, cid, ts).await?;
            }
            "revise" if current.kind == "work" => {
                let replacement = revision.expect("parsed revision");
                require_admission()?;
                replacement.validate(ts)?;
                if current.valid_until.is_some_and(|at| at <= ts) {
                    return Err(Fault::conflict("deadline passed; create a continuation"));
                }
                retire(&mut tx, cid, ts).await?;
                retire_slots(&mut tx, cid).await?;
                let item:Commitment=sqlx::query_as(
                    "UPDATE commitments SET rev=rev+1,change_seq=change_seq+1,updated_at=?,summary='',
                       title=?,criteria=?,criteria_mode=?,notify_policy=?,valid_until=?,due_at=?,scope_id=?,
                       sealed=1,required_count=?,revision_source=?,state='waiting',last_fingerprint=''
                     WHERE id=? RETURNING *"
                ).bind(ts).bind(replacement.title.trim()).bind(replacement.criteria.trim())
                .bind(replacement.mode()).bind(replacement.policy()).bind(replacement.valid_until)
                .bind(replacement.valid_until.unwrap_or_default()).bind(&replacement.scope_id)
                .bind(replacement.required.len() as i64).bind(input).bind(cid)
                .fetch_one(&mut *tx).await?;
                replacement.reserve(&mut tx, &item).await?;
            }
            "stop" | "stop_execution" => {
                if current.kind == "recurring" {
                    if req.action == "stop_execution" {
                        return Err(Fault::invalid(
                            "pause a recurring responsibility through its own controls",
                        ));
                    }
                    recurring::stop_tracking(&mut tx, cid, ts).await?;
                }
                retire(&mut tx, cid, ts).await?;
                retire_slots(&mut tx, cid).await?;
                sqlx::query("UPDATE commitments SET state='closed',rev=rev+1,change_seq=change_seq+1,updated_at=? WHERE id=?")
                    .bind(ts).bind(cid).execute(&mut *tx).await?;
                if req.action == "stop_execution" {
                    execution = Some(guard::stop_execution(&mut tx, cid, current.rev).await?);
                }
            }
            _ => return Err(Fault::invalid("action not allowed for this commitment")),
        }
        let result = receipt(
            &mut tx,
            cid,
            &req.action,
            input,
            &req.request_id,
            &hash,
            execution,
        )
        .await?;
        self.commit(tx).await?;
        Ok(result)
    }

    pub(crate) async fn expire_work(&self, ts: i64) -> Result<()> {
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM commitments WHERE kind='work' AND source_removed=0
             AND valid_until<=? AND state IN ('waiting','active','needs_user') ORDER BY valid_until,id LIMIT 32",
        )
        .bind(ts)
        .fetch_all(&self.pool)
        .await?;
        for cid in ids {
            let mut tx = self.write().await?;
            let item = get(&mut tx, &cid).await?;
            if !item.source_removed
                && matches!(item.state.as_str(), "waiting" | "active" | "needs_user")
                && item.valid_until.is_some_and(|end| end <= ts)
            {
                evidence::expire(&mut tx, &cid, ts).await?;
                self.commit(tx).await?;
            }
        }
        Ok(())
    }
}

async fn retire_slots(db: &mut SqliteConnection, cid: &str) -> Result<()> {
    sqlx::query(
        "UPDATE commitment_links SET current=0 WHERE cid=? AND role IN ('dispatch','recheck')",
    )
    .bind(cid)
    .execute(db)
    .await?;
    Ok(())
}

#[derive(sqlx::FromRow, Serialize)]
struct Dispatch {
    #[serde(skip)]
    cid: String,
    dispatch_id: String,
    required: bool,
    target_chat_id: Option<String>,
    target_run_id: Option<String>,
    task_id: Option<String>,
    evidence_id: Option<String>,
    evidence_file_id: Option<String>,
    evidence_kind: Option<String>,
    observed_at: Option<i64>,
    verdict: Option<String>,
    version: Option<String>,
    summary: String,
}

// Fetch bindings in one snapshot for the whole page. The current facts
// remain inspectable after stop, while a revision starts with clean slots.
pub(super) async fn with_dispatches(
    db: &mut SqliteConnection,
    rows: Vec<Commitment>,
) -> Result<Vec<Value>> {
    let ids: Vec<_> = rows
        .iter()
        .filter(|r| r.kind == "work" && !r.source_removed)
        .map(|r| &r.id)
        .collect();
    let mut groups = HashMap::<String, Vec<Dispatch>>::new();
    let mut checks = HashMap::<String, i64>::new();
    if !ids.is_empty() {
        let ids = serde_json::to_string(&ids)?;
        let dispatches: Vec<Dispatch> = sqlx::query_as(
            "SELECT l.*, f.id AS evidence_file_id
             FROM commitment_links l JOIN commitments c ON l.cid=c.id
             LEFT JOIN files f ON f.id=json_extract(l.result,'$.proof.files[0]')
             WHERE l.cid IN (SELECT value FROM json_each(?)) AND l.role='dispatch'
               AND l.dispatch_id IS NOT NULL AND ((l.current=1 AND l.bound_rev=c.rev)
                 OR (c.state='closed' AND l.bound_rev=c.rev-1))
             ORDER BY l.rowid",
        )
        .bind(&ids)
        .fetch_all(&mut *db)
        .await?;
        for slot in dispatches {
            groups.entry(slot.cid.clone()).or_default().push(slot);
        }
        checks = sqlx::query_as::<_, (String, i64)>(
            "SELECT cid,min(json_extract(result,'$.due_at')) AS at FROM commitment_links
             WHERE role='recheck' AND current=1 AND cid IN (SELECT value FROM json_each(?))
             GROUP BY cid HAVING at IS NOT NULL",
        )
        .bind(ids)
        .fetch_all(&mut *db)
        .await?
        .into_iter()
        .collect();
    }
    rows.into_iter()
        .map(|row| {
            let mut item = serde_json::to_value(&row)?;
            if row.kind == "work" {
                item["dispatches"] =
                    serde_json::to_value(groups.remove(&row.id).unwrap_or_default())?;
                item["next_check_at"] = json!(checks.get(&row.id));
            }
            Ok(item)
        })
        .collect()
}
