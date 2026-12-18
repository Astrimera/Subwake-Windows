//! Accept references to stored records, never model-provided verdicts.
//! Progress, acceptance and expiry race under the same writer lock.
use super::{Proof, Slot, artifact, record, required, work};
use crate::error::{Fault, Result};
use crate::store::{Store, commitments, requests};
use crate::types::{Call, Run, digest, now};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

#[derive(sqlx::FromRow)]
struct Receipt {
    id: String,
    #[sqlx(json)]
    call: Call,
    #[sqlx(json)]
    output: Value,
    seq: i64,
    created_at: i64,
}

// The ID returned to the model is only unique within a run at best. Accept
// a receipt only when the stored call and its exact visible result agree.
async fn receipt(
    db: &mut SqliteConnection,
    run: &str,
    provider_id: Option<&str>,
    internal_id: Option<&str>,
) -> Result<Option<Receipt>> {
    let rows: Vec<Receipt> = sqlx::query_as(
        "SELECT c.id,c.call,c.output,m.seq,m.created_at FROM calls c
         JOIN messages m ON m.run_id=c.run_id AND json_extract(m.item,'$.type')='tool'
           AND json_extract(m.item,'$.name')=json_extract(c.call,'$.name')
           AND json_extract(m.item,'$.call_id')=json_extract(c.call,'$.id')
           AND json_extract(m.item,'$.output')=json(c.output)
         WHERE c.run_id=?1 AND c.state='done' AND json_extract(c.output,'$.ok')=1
           AND (?2 IS NULL OR (json_extract(c.call,'$.id')=?2 AND
              (SELECT COUNT(*) FROM calls t WHERE t.run_id=c.run_id
               AND json_extract(t.call,'$.id')=?2)=1))
           AND (?3 IS NULL OR c.id=?3)
           AND json_extract(c.call,'$.name') IN ('read_file','read_task_artifact','read_attachment')
         LIMIT 2",
    )
    .bind(run)
    .bind(provider_id)
    .bind(internal_id)
    .fetch_all(db)
    .await?;
    Ok(if rows.len() == 1 {
        rows.into_iter().next()
    } else {
        None
    })
}

fn subject(slot: &str, object: &str, name: &str) -> bool {
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or(name);
    slot == object
        || slot == name
        || slot == leaf
        || leaf.rsplit_once('.').is_some_and(|(stem, _)| stem == slot)
}

// Return exactly one applied, current assignment. A run with mixed dispatches
// cannot prove which request owns an arbitrary report or check.
async fn assigned(
    db: &mut SqliteConnection,
    run: &str,
    before_start: bool,
) -> Result<Option<Slot>> {
    let rows: Vec<Slot> = sqlx::query_as(
        "SELECT l.* FROM commitment_links l JOIN commitments c ON c.id=l.cid
         JOIN inputs i ON i.seq=l.target_input_seq AND i.run_id=l.target_run_id
         JOIN tasks t ON t.id=l.task_id AND t.active_run_id=l.target_run_id
         LEFT JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id AND m.chat_id=l.target_chat_id
         WHERE l.target_run_id=? AND l.role='dispatch' AND l.current=1 AND l.required=1
           AND (m.seq IS NOT NULL OR (? AND i.message_seq IS NULL))
           AND i.rewound=0 AND i.deleted_item_hash IS NULL AND l.call_id IS NOT NULL
           AND c.rev=l.bound_rev AND c.kind='work' AND c.source_removed=0
           AND c.state IN ('active','waiting','needs_user')
           AND NOT EXISTS(SELECT 1 FROM commitment_links d WHERE d.role='dispatch'
               AND d.target_run_id=l.target_run_id AND d.request_id<>l.request_id)
           AND NOT EXISTS(SELECT 1 FROM inputs j WHERE j.run_id=l.target_run_id
               AND j.seq<>l.target_input_seq AND j.rewound=0 AND j.deleted_item_hash IS NULL
               AND (j.user_authored=1 OR json_extract(j.item,'$.type')='user'))
         LIMIT 2",
    )
    .bind(run)
    .bind(before_start)
    .fetch_all(db)
    .await?;
    Ok(if rows.len() == 1 {
        rows.into_iter().next()
    } else {
        None
    })
}

async fn capture(
    db: &mut SqliteConnection,
    slot: &Slot,
    run: &Run,
    source: &Receipt,
    input: Option<i64>,
) -> Result<bool> {
    let Ok(args) = serde_json::from_str::<Value>(&source.call.arguments) else {
        return Ok(false);
    };
    let Some(observation) = artifact::observe(&source.call.name, &args, &source.output) else {
        return Ok(false);
    };
    let id = &observation.object;
    let mut refs = json!({"calls":[source.id],"message":source.seq,"sha256":observation.digest});
    if let Some(seq) = input {
        refs["reply_seq"] = json!(seq);
    }
    if source.call.name == "read_file" {
        if input.is_some() || !subject(&slot.dispatch_id, id, id) {
            return Ok(false);
        }
        // Reading a build input is not the same as passing an acceptance
        // check or publishing a required output. Formal tasks must first
        // pass their own review. For a direct read use the project identity
        // so opening the same workspace in two chats cannot double count.
        let project: Option<String> = sqlx::query_scalar(
            "SELECT c.project_id FROM chats c JOIN tasks t ON t.target_chat_id=c.id
             WHERE c.id=? AND c.project_id IS NOT NULL AND t.id=? AND t.active_run_id=?
               AND COALESCE(json_array_length(t.spec,'$.checks'),0)=0
               AND COALESCE(json_array_length(t.spec,'$.artifacts'),0)=0",
        )
        .bind(&run.chat_id)
        .bind(&slot.task_id)
        .bind(&run.id)
        .fetch_optional(&mut *db)
        .await?;
        let Some(project) = project else {
            return Ok(false);
        };
        let path = id.replace('\\', "/");
        let clean = path
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .collect::<Vec<_>>()
            .join("/");
        let clean = if cfg!(windows) {
            clean.to_lowercase()
        } else {
            clean
        };
        refs["object"] = json!(format!("workspace:{project}:{clean}"));
    } else {
        let file: Option<(String, String, Option<String>)> =
            sqlx::query_as("SELECT name,chat_id,run_id FROM files WHERE id=? AND sha256=?")
                .bind(id)
                .bind(&observation.digest)
                .fetch_optional(&mut *db)
                .await?;
        let Some((name, chat, file_run)) = file else {
            return Ok(false);
        };
        if !subject(&slot.dispatch_id, id, &name) {
            return Ok(false);
        }
        match source.call.name.as_str() {
            "read_task_artifact" => {
                if slot.task_id.is_none()
                    || slot.task_id.as_deref() != args["task_id"].as_str()
                    || file_run.is_none()
                    || file_run != slot.target_run_id
                    || assigned(db, file_run.as_deref().unwrap_or_default(), false)
                        .await?
                        .is_none_or(|s| s.request_id != slot.request_id)
                {
                    return Ok(false);
                }
            }
            "read_attachment" => {
                if chat != run.chat_id || slot.target_run_id.is_some() && input.is_some() {
                    return Ok(false);
                }
                // Files outside the authorized initiating/revising input are
                // not evidence, even for an account with global file access.
                let origin:Option<i64>=sqlx::query_scalar(
                    "SELECT i.seq FROM commitments c JOIN commitment_links l ON l.cid=c.id
                     JOIN inputs i ON i.seq IN (c.origin_input_seq,c.revision_source,l.target_input_seq,?2)
                     JOIN messages m ON m.seq=i.message_seq AND m.run_id=i.run_id
                     WHERE l.request_id=?1 AND i.rewound=0 AND i.deleted_item_hash IS NULL
                       AND m.chat_id=?3 AND m.seq<?4
                       AND EXISTS (SELECT 1 FROM json_each(m.item,'$.files') WHERE value=?5)
                     ORDER BY i.seq DESC LIMIT 1",
                ).bind(&slot.request_id).bind(input).bind(&run.chat_id).bind(source.seq).bind(id)
                    .fetch_optional(&mut *db).await?;
                let Some(origin) = origin else {
                    return Ok(false);
                };
                refs["input"] = json!(origin);
            }
            _ => return Ok(false),
        }
        refs["files"] = json!([id]);
        refs["object"] = json!(format!("file:{id}"));
    }
    record(
        db,
        slot,
        Proof {
            kind: "tool",
            id: &source.id,
            verdict: "verified",
            version: observation.version.as_deref(),
            summary: format!(
                "已核对完整文件，SHA-256 前 12 位为 {}。",
                &observation.digest[..12]
            ),
            refs,
            observed_at: source.created_at,
        },
        now(),
    )
    .await
}

impl Store {
    pub(crate) async fn verify_work(
        &self,
        actor: &Run,
        cid: &str,
        expected_rev: i64,
        expected_change_seq: i64,
        dispatch_id: &str,
        call_id: &str,
    ) -> Result<Value> {
        let mut tx = self.write().await?;
        let (input, message) = commitments::source(&mut tx, Some(actor), None).await?;
        let w = work(&mut tx, cid)
            .await?
            .ok_or_else(|| Fault::missing("work"))?;
        if expected_rev != w.rev {
            return Err(Fault::conflict("work revision changed"));
        }
        let slot = required(&mut tx, &w)
            .await?
            .into_iter()
            .find(|s| s.dispatch_id == dispatch_id)
            .ok_or_else(|| Fault::missing("work dispatch"))?;
        let source = receipt(&mut tx, &actor.id, Some(call_id), None)
            .await?
            .filter(|s| s.seq > message)
            .ok_or_else(|| {
                Fault::conflict("expected one successful read receipt from this user turn")
            })?;
        if slot.evidence_kind.as_deref() == Some("tool")
            && slot.evidence_id.as_deref() == Some(&source.id)
        {
            return commitments::detail(&mut tx, cid).await;
        }
        if !w.open() || w.change_seq != expected_change_seq || w.overdue(now()) {
            return Err(Fault::conflict("work changed, closed or expired"));
        }
        if commitments::guard::editing_except(&mut tx, cid, expected_rev, Some(&actor.id)).await? {
            return Err(Fault::conflict(
                "verification paused for another reply to this work",
            ));
        }
        requests::validate_commitment_reply(
            &mut tx,
            &actor.id,
            cid,
            expected_rev,
            expected_change_seq,
        )
        .await?;
        if !capture(&mut tx, &slot, actor, &source, Some(input)).await? {
            return Err(Fault::conflict(
                "the read receipt does not prove this requirement; check the file identity, complete contents and required manifest version",
            ));
        }
        let result = commitments::detail(&mut tx, cid).await?;
        self.commit(tx).await?;
        Ok(result)
    }
}

// Triggered from the original persistence transaction, even if a child
// report would later be filtered or replayed after a restart.
pub(crate) async fn observe_call(
    db: &mut SqliteConnection,
    run: &Run,
    call_id: &str,
    message_seq: i64,
) -> Result<()> {
    if run.chat_id == "top" {
        return Ok(());
    }
    let Some(slot) = assigned(db, &run.id, false).await? else {
        return Ok(());
    };
    if slot.fixed() || commitments::guard::editing(db, &slot.cid, slot.bound_rev).await? {
        return Ok(());
    }
    let Some(source) = receipt(db, &run.id, None, Some(call_id)).await? else {
        return Ok(());
    };
    if source.seq == message_seq {
        capture(db, &slot, run, &source, None).await?;
    }
    Ok(())
}

pub(crate) async fn accept_recheck(
    db: &mut SqliteConnection,
    cid: &str,
    rev: i64,
    dispatch_id: &str,
    file_id: &str,
    name: &str,
    text: &str,
    ts: i64,
) -> Result<()> {
    let Some(w) = work(db, cid).await? else {
        return Ok(());
    };
    if w.rev != rev
        || !w.open()
        || !subject(dispatch_id, file_id, name)
        || commitments::guard::editing(db, cid, rev).await?
    {
        return Ok(());
    }
    let Some(slot) = required(db, &w)
        .await?
        .into_iter()
        .find(|s| s.dispatch_id == dispatch_id)
    else {
        return Ok(());
    };
    let hash = digest(text.as_bytes());
    let stored: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM files WHERE id=? AND name=? AND sha256=? AND bytes=?)",
    )
    .bind(file_id)
    .bind(name)
    .bind(&hash)
    .bind(text.len() as i64)
    .fetch_one(&mut *db)
    .await?;
    if !stored {
        return Ok(());
    }
    let version = artifact::version(text);
    record(
        db,
        &slot,
        Proof {
            kind: "file",
            id: file_id,
            verdict: "verified",
            version: version.as_deref(),
            summary: format!("已复核完整文件，SHA-256 前 12 位为 {}。", &hash[..12]),
            refs: json!({"object":format!("file:{file_id}"),"files":[file_id],"sha256":hash}),
            observed_at: ts,
        },
        ts,
    )
    .await?;
    Ok(())
}

pub(crate) async fn report(
    db: &mut SqliteConnection,
    cid: &str,
    bound_rev: i64,
    dispatch_id: &str,
    report_seq: i64,
    kind: &str,
) -> Result<()> {
    let row: Option<(String, i64)> = sqlx::query_as(
        "SELECT r.child_run_id,r.created_at FROM delegation_reports r
         JOIN commitment_links l ON l.target_run_id=r.child_run_id AND l.task_id=r.task_id
         WHERE r.seq=? AND r.kind=? AND l.cid=? AND l.bound_rev=? AND l.dispatch_id=?
           AND l.role='dispatch' AND l.current=1",
    )
    .bind(report_seq)
    .bind(kind)
    .bind(cid)
    .bind(bound_rev)
    .bind(dispatch_id)
    .fetch_optional(&mut *db)
    .await?;
    let Some((run, observed_at)) = row else {
        return Ok(());
    };
    let failure = matches!(kind, "failed" | "blocked" | "cancelled");
    let Some(slot) = assigned(db, &run, failure).await? else {
        return Ok(());
    };
    if slot.cid != cid
        || slot.bound_rev != bound_rev
        || slot.dispatch_id != dispatch_id
        || slot.fixed()
    {
        return Ok(());
    }
    if slot.evidence_kind.as_deref() == Some("report")
        && (slot
            .evidence_id
            .as_ref()
            .and_then(|s| s.parse::<i64>().ok())
            .is_some_and(|old| old >= report_seq)
            || kind == "progress"
            || failure && slot.verdict.as_deref() == Some("failed"))
    {
        return Ok(());
    }
    let summary = match kind {
        "failed" | "cancelled" | "blocked" => "执行未能交付，尚未核实。",
        "progress" => "已收到进展，等待核验。",
        "result" => "已收到回报，尚未核实成果。",
        _ => return Ok(()),
    };
    record(
        db,
        &slot,
        Proof {
            kind: "report",
            id: &report_seq.to_string(),
            verdict: if failure { "failed" } else { "reported" },
            version: None,
            summary: summary.into(),
            refs: json!({}),
            observed_at,
        },
        now(),
    )
    .await?;
    Ok(())
}

// Task review has already confirmed its declared checks and artifact names.
// Verify the backing record IDs against this dispatch before crediting it.
// An empty review or a worker's self-reported completion is insufficient.
pub(crate) async fn accept_review(
    db: &mut SqliteConnection,
    task_id: &str,
    expected_run: &str,
    head: Option<&str>,
    evidence: &Value,
) -> Result<()> {
    let Some(slot) = assigned(db, expected_run, false).await? else {
        return Ok(());
    };
    if slot.fixed()
        || slot.task_id.as_deref() != Some(task_id)
        || evidence["run_id"] != expected_run
        || !["missing_checks", "missing_artifacts"]
            .iter()
            .all(|k| evidence[*k].as_array().is_some_and(Vec::is_empty))
    {
        return Ok(());
    }
    let spec: Option<String> = sqlx::query_scalar(
        "SELECT t.spec FROM tasks t JOIN runs r ON r.id=t.active_run_id AND r.task_id=t.id
         WHERE t.id=? AND t.active_run_id=? AND t.state='completed' AND r.state='succeeded'",
    )
    .bind(task_id)
    .bind(expected_run)
    .fetch_optional(&mut *db)
    .await?;
    let Some(spec) = spec else { return Ok(()) };
    let spec: Value = serde_json::from_str(&spec)?;
    let mut calls = Vec::new();
    for check in evidence["check_results"].as_array().into_iter().flatten() {
        let Some(id) = check["matched_call_id"].as_str() else {
            return Ok(());
        };
        if check["status"] != "passed" || check["exit_code"] != 0 {
            return Ok(());
        }
        let valid:bool=sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM calls c JOIN messages m ON m.run_id=c.run_id
              AND json_extract(m.item,'$.type')='tool'
              AND json_extract(m.item,'$.name')='run_command'
              AND json_extract(m.item,'$.call_id')=json_extract(c.call,'$.id')
              AND json_extract(m.item,'$.output')=json(c.output)
             WHERE c.id=? AND c.run_id=? AND c.state='done' AND json_extract(c.call,'$.name')='run_command'
               AND json_extract(c.output,'$.ok')=1 AND json_extract(c.output,'$.exit_code')=0
               AND COALESCE(json_extract(c.output,'$.outcome_unknown'),0)=0)"
        ).bind(id).bind(expected_run).fetch_one(&mut *db).await?;
        if !valid {
            return Ok(());
        }
        calls.push(id);
    }
    let mut files = Vec::new();
    for path in spec["artifacts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let Some(file) = evidence["artifacts"]
            .as_array()
            .and_then(|list| list.iter().find(|f| f["path"] == path))
        else {
            return Ok(());
        };
        let Some(id) = file["id"].as_str() else {
            return Ok(());
        };
        let valid:bool=sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM files WHERE id=? AND run_id=? AND workspace_path=? AND sha256=?)"
        ).bind(id).bind(expected_run).bind(path).bind(file["sha256"].as_str()).fetch_one(&mut *db).await?;
        if !valid {
            return Ok(());
        }
        files.push(id);
    }
    if calls.is_empty() && files.is_empty() {
        return Ok(());
    }
    let ts = now();
    // HEAD at review time identifies the reviewed workspace. It does not
    // identify the version embedded in a package or report. A same-version
    // requirement always needs a direct read of the artifact itself.
    record(
        db,
        &slot,
        Proof {
            kind: "review",
            id: expected_run,
            verdict: "verified",
            version: None,
            summary: format!(
                "项目验收已核实 {} 项检查和 {} 份产物。",
                calls.len(),
                files.len()
            ),
            refs: json!({"object":format!("review:{expected_run}"),"calls":calls,"files":files,
            "workspace_head":head}),
            observed_at: ts,
        },
        ts,
    )
    .await?;
    Ok(())
}

/// Run inside the same history-edit transaction. A lost source must not
/// silently become valid after undo or continue matching in a cached card.
pub(crate) async fn invalidate_missing(db: &mut SqliteConnection) -> Result<()> {
    let missing: Vec<(String, i64, bool)> = sqlx::query_as(
        "SELECT DISTINCT c.id,l.bound_rev,(c.rev=l.bound_rev AND l.current=1)
           FROM commitments c JOIN commitment_links l ON l.cid=c.id
         WHERE c.kind='work' AND c.source_removed=0 AND l.role='dispatch'
           AND l.result<>'null' AND (
             (l.target_input_seq IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM inputs i WHERE i.seq=l.target_input_seq AND i.run_id=l.target_run_id
                 AND i.rewound=0 AND i.deleted_item_hash IS NULL))
             OR (l.source_input_seq IS NOT NULL AND NOT EXISTS(
               SELECT 1 FROM inputs i WHERE i.seq=l.source_input_seq AND i.user_authored=1
                 AND i.rewound=0 AND i.deleted_item_hash IS NULL AND i.message_seq IS NOT NULL))
             OR (l.call_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM calls WHERE id=l.call_id))
             OR (json_extract(l.result,'$.proof.input') IS NOT NULL AND NOT EXISTS(
               SELECT 1 FROM inputs i WHERE i.seq=json_extract(l.result,'$.proof.input')
                 AND i.rewound=0 AND i.deleted_item_hash IS NULL AND i.message_seq IS NOT NULL))
             OR (json_extract(l.result,'$.proof.reply_seq') IS NOT NULL AND NOT EXISTS(
               SELECT 1 FROM inputs i WHERE i.seq=json_extract(l.result,'$.proof.reply_seq')
                 AND i.rewound=0 AND i.deleted_item_hash IS NULL AND i.message_seq IS NOT NULL))
             OR (json_extract(l.result,'$.proof.message') IS NOT NULL AND NOT EXISTS(
               SELECT 1 FROM messages m WHERE m.seq=json_extract(l.result,'$.proof.message')))
             OR EXISTS(SELECT 1 FROM json_each(l.result,'$.proof.calls') ref
               WHERE NOT EXISTS(SELECT 1 FROM calls a WHERE a.id=ref.value AND a.state='done'))
             OR EXISTS(SELECT 1 FROM json_each(l.result,'$.proof.files') ref
               WHERE NOT EXISTS(SELECT 1 FROM files f WHERE f.id=ref.value)))",
    )
    .fetch_all(&mut *db)
    .await?;
    for (cid, rev, current) in missing {
        let ts = now();
        if current {
            commitments::invalidate(db, &cid, ts).await?;
            continue;
        }
        // A superseded observation no longer authorizes work. Strip old
        // artifacts/receipts without cancelling a separate, valid revision.
        sqlx::query(
            "UPDATE commitment_links SET result='null',summary='',version=NULL,
                evidence_id=NULL,evidence_kind=NULL,dispatch_id=NULL
             WHERE cid=? AND bound_rev=? AND current=0",
        )
        .bind(&cid)
        .bind(rev)
        .execute(&mut *db)
        .await?;
        sqlx::query(
            "UPDATE commitment_deliveries SET payload='{}',title='来源已删除',
                 superseded_at=COALESCE(superseded_at,?) WHERE cid=? AND bound_rev=?
                 AND bound_rev<>(SELECT rev FROM commitments WHERE id=?)",
        )
        .bind(ts)
        .bind(&cid)
        .bind(rev)
        .bind(&cid)
        .execute(&mut *db)
        .await?;
        sqlx::query(
            "UPDATE commitment_links SET result='null'
             WHERE cid=? AND role<>'dispatch' AND bound_rev=?
               AND bound_rev<>(SELECT rev FROM commitments WHERE id=?)",
        )
        .bind(&cid)
        .bind(rev)
        .bind(&cid)
        .execute(&mut *db)
        .await?;
        sqlx::query(
            "UPDATE commitments SET summary='',change_seq=change_seq+1,updated_at=?
              WHERE id=? AND rev=?+1 AND state='closed'",
        )
        .bind(ts)
        .bind(&cid)
        .bind(rev)
        .execute(&mut *db)
        .await?;
        commitments::signal(db, &cid).await?;
    }
    Ok(())
}
