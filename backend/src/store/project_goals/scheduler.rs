use super::super::responsibilities::MAX_WAKEUP_HOPS;
use super::*;

pub(super) async fn allocate_slots(db: &mut SqliteConnection) -> Result<()> {
    // All reservations, including the two older follow-up paths, share 32 slots.
    // Reuse a project's reservation for its earliest deadline without evicting others.
    sqlx::query(
        "DELETE FROM project_goal_slots WHERE NOT EXISTS(SELECT 1 FROM project_goals
      WHERE project_id=project_goal_slots.project_id AND state IN ('waiting','deferred'))",
    )
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "INSERT OR IGNORE INTO project_goal_slots(project_id,due_at)
        SELECT project_id,min(due_at) FROM project_goals WHERE state='deferred'
        AND project_id NOT IN (SELECT project_id FROM project_goal_slots)
        GROUP BY project_id ORDER BY min(due_at),min(updated_at),project_id
        LIMIT MAX(0,32-(SELECT COUNT(*) FROM responsibility_followups WHERE status='pending')
            -(SELECT COUNT(*) FROM commitment_links WHERE role='recheck' AND current=1)
            -(SELECT COUNT(*) FROM project_goal_slots))",
    )
    .execute(&mut *db)
    .await?;
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM project_goals WHERE state='deferred'
        AND project_id IN (SELECT project_id FROM project_goal_slots)",
    )
    .fetch_all(&mut *db)
    .await?;
    for key in ids {
        transition(db, &key, "waiting", "已预约复查").await?;
    }
    sqlx::query(
        "UPDATE project_goal_slots SET due_at=(SELECT min(due_at) FROM project_goals
        WHERE state='waiting' AND project_id=project_goal_slots.project_id)
        WHERE due_at<>(SELECT min(due_at) FROM project_goals
        WHERE state='waiting' AND project_id=project_goal_slots.project_id)",
    )
    .execute(&mut *db)
    .await?;
    Ok(())
}

// A terminal run is not proof that its interactive processes exited.
// Native tools record a structured status. Codex stores the exec protocol
// header. Never treat a line of user-controlled stdout as a status field.
pub(super) async fn unresolved(db: &mut SqliteConnection, key: &str, epoch: i64) -> Result<bool> {
    let unknown:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM project_goal_turns d JOIN calls c ON c.run_id=d.worker_run
        WHERE d.goal_id=? AND d.epoch=? AND d.reconciled_at IS NULL AND (c.state IN ('uncertain','running')
        OR json_extract(c.output,'$.outcome_unknown')=1))")
        .bind(key).bind(epoch).fetch_one(&mut *db).await?;
    if unknown {
        return Ok(true);
    }
    let rows:Vec<(String,Option<String>,Option<String>,Option<String>,Option<String>,Option<String>)>=sqlx::query_as(
        "SELECT c.run_id, json_extract(c.output,'$.session_id'), json_extract(c.output,'$.status'),
            json_extract(c.output,'$.__codex_wire_type'), substr(json_extract(c.output,'$.output'),1,180),
            json_extract(CASE WHEN json_valid(c.call->>'$.arguments') THEN c.call->>'$.arguments' ELSE '{}' END,'$.session_id') || ''
         FROM project_goal_turns d JOIN calls c ON c.run_id=d.worker_run WHERE d.goal_id=? AND d.epoch=? AND d.reconciled_at IS NULL AND
         json_extract(c.call,'$.name') IN ('exec_command','write_stdin') AND c.state='done' ORDER BY c.seq")
        .bind(key).bind(epoch).fetch_all(&mut *db).await?;
    let mut active = std::collections::HashSet::new();
    for (run, id, state, codex, text, requested) in rows {
        if codex.is_some() {
            if let Some(line) = text.as_deref().and_then(|s| s.lines().nth(2)) {
                if let Some(id) = line.strip_prefix("Process running with session ID ") {
                    active.insert((run, id.trim().to_owned()));
                } else if line.starts_with("Process exited with code ")
                    && let Some(id) = requested
                {
                    active.remove(&(run, id));
                }
            }
        } else if let Some(id) = id {
            if state.as_deref() == Some("exited") {
                active.remove(&(run, id));
            } else {
                active.insert((run, id));
            }
        }
    }
    Ok(!active.is_empty())
}

async fn drain(db: &mut SqliteConnection, g: &Goal) -> Result<()> {
    let pending: Vec<Run> = sqlx::query_as(
        "SELECT r.* FROM project_goal_turns d JOIN runs r ON r.id=d.run_id OR r.id=d.worker_run
        WHERE d.goal_id=? AND r.state NOT IN ('succeeded','failed','cancelled')",
    )
    .bind(&g.id)
    .fetch_all(&mut *db)
    .await?;
    let mut live = false;
    for r in pending {
        if r.state == "needs_recovery" {
            if g.resume_state.as_deref() == Some("stopped") {
                continue;
            }
            return transition(
                db,
                &g.id,
                "dirty",
                "上次工具执行结果不明确，请先在执行与恢复中核对",
            )
            .await;
        }
        if r.state == "running" {
            live = true;
            continue;
        }
        super::super::recovery::request_cancel_in(db, &r).await?;
    }
    if live {
        return Ok(());
    }
    let uncertain = unresolved(db, &g.id, g.epoch - 1).await?;
    let to = g.resume_state.as_deref().unwrap_or("blocked");
    if uncertain && to != "stopped" {
        transition(
            db,
            &g.id,
            "dirty",
            "先核对旧进程和外部操作的结果，禁止自动重试",
        )
        .await
    } else {
        transition(db, &g.id, to, &g.reason).await
    }
}

async fn enqueue_decision(db: &mut SqliteConnection, g: &Goal) -> Result<()> {
    if g.rounds >= g.budget
        || g.tokens_used >= g.token_budget
        || g.stagnant >= 3
        || g.depth >= MAX_WAKEUP_HOPS
    {
        return transition(
            db,
            &g.id,
            "blocked",
            if g.stagnant >= 3 {
                "连续三轮没有新证据，已暂停自动跟进"
            } else if g.depth >= MAX_WAKEUP_HOPS {
                "已达到连续唤醒上限，需重新授权"
            } else {
                "本目标决策预算已用完"
            },
        )
        .await;
    }
    if !valid_source(db, g).await? {
        return transition(db, &g.id, "blocked", "原始委托、负责人或项目已失效").await;
    }
    let manager = require_chat(db, &g.manager).await?;
    if manager.settings.acp_worker_id.is_some()
        || manager.settings.collaboration_mode.as_deref() == Some("plan")
    {
        return transition(db, &g.id, "blocked", "负责人当前处于计划模式或绑定外部会话").await;
    }
    let turn = g.rounds + 1;
    let ts = now();
    let submission = Submission {
        request_id: format!("project-goal:{}:{}:{turn}", g.id, g.epoch),
        input: Input {
            text: "项目负责人后台检查".into(),
            ..Default::default()
        },
        model_id: None,
        effort: None,
        max_steps: None,
        step_budget: Some(1),
    };
    let run =
        super::super::requests::insert_report_submission(db, &manager, None, submission).await?;
    sqlx::query("INSERT INTO project_goal_turns(run_id,goal_id,epoch,turn,project_id,created_at) VALUES(?,?,?,?,?,?)")
        .bind(&run.id).bind(&g.id).bind(g.epoch).bind(turn).bind(&g.project_id).bind(ts).execute(&mut *db).await?;
    sqlx::query("UPDATE runs SET silent=1,hop_count=?,wakeup_cause=? WHERE id=?")
        .bind(g.depth)
        .bind(json!({"trigger_rule":"project_goal","goal_id":g.id,"epoch":g.epoch}).to_string())
        .bind(&run.id)
        .execute(&mut *db)
        .await?;
    sqlx::query("UPDATE project_goals SET last_turn=?,rounds=? WHERE id=?")
        .bind(ts)
        .bind(turn)
        .bind(&g.id)
        .execute(&mut *db)
        .await?;
    transition(db, &g.id, "deciding", "负责人正在核对进度").await
}

impl Store {
    async fn review_goal(&self, key: &str) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        let g = get(&mut tx, key).await?;
        if g.state != "checking" {
            return Ok(());
        }
        let (task, worker): (String, String) = sqlx::query_as(
            "SELECT task_id,worker_run FROM project_goal_turns
            WHERE goal_id=? AND epoch=? AND turn=? AND task_id IS NOT NULL",
        )
        .bind(key)
        .bind(g.epoch)
        .bind(g.rounds)
        .fetch_one(&mut *tx)
        .await?;
        let t = tasks::require_task(&mut tx, &task).await?;
        let e = super::super::task_review::evidence(&mut tx, &t, &worker).await?;
        tx.commit().await?;
        let missing = |name: &str| e[name].as_array().is_some_and(|x| !x.is_empty());
        let incomplete = missing("missing_checks") || missing("missing_artifacts");
        let reason = if incomplete {
            format!(
                "验收未通过。缺少检查 {}，缺少交付物 {}。核对并补做。",
                e["missing_checks"], e["missing_artifacts"]
            )
        } else {
            match self
                .review_task(
                    &task,
                    &worker,
                    Some(&g.manager),
                    "已逐项核对当前目标的执行记录和交付物",
                )
                .await
            {
                Ok(_) => return Ok(()),
                Err(err) => err.message,
            }
        };
        let mut tx = self.write().await?;
        let cur = get(&mut tx, key).await?;
        if cur.rev != g.rev || cur.state != "checking" {
            return Ok(());
        }
        let meaningful: Vec<_> = e["check_results"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| v["status"] == "passed")
            .map(|v| v["id"].clone())
            .collect();
        let hashes: Vec<_> = e["artifacts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| g.artifacts.iter().any(|p| v["path"] == *p))
            .map(|v| v["sha256"].clone())
            .collect();
        let hash = digest(&serde_json::to_vec(&(&meaningful, &hashes))?);
        let progress = (!meaningful.is_empty() || !hashes.is_empty()) && g.evidence_hash != hash;
        sqlx::query("UPDATE project_goals SET stagnant=CASE WHEN ? THEN 0 ELSE stagnant+1 END, evidence_hash=? WHERE id=?")
            .bind(progress).bind(hash).bind(key).execute(&mut *tx).await?;
        transition(
            &mut tx,
            key,
            if incomplete { "ready" } else { "blocked" },
            &reason,
        )
        .await?;
        self.commit(tx).await
    }

    pub(crate) async fn poll_project_goals(&self, ts: i64) -> Result<()> {
        let any:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM project_goals WHERE state IN
            ('ready','checking','draining','deciding','working','deferred') OR (state='waiting' AND due_at<=?))")
            .bind(ts).fetch_one(&self.pool).await?;
        if !any {
            return Ok(());
        }
        let mut tx = self.write().await?;
        let rows: Vec<Goal> = sqlx::query_as(
            "SELECT * FROM project_goals WHERE state IN
            ('draining','deciding','working','checking') OR (state='waiting' AND due_at<=?)",
        )
        .bind(ts)
        .fetch_all(&mut *tx)
        .await?;
        let mut review = Vec::new();
        for g in rows {
            if g.state == "draining" {
                drain(&mut tx, &g).await?;
                continue;
            }
            if !enabled() || !valid_source(&mut tx, &g).await? {
                control::invalidate(&mut tx, &g, "blocked", "跟进已关闭或委托已失效", false)
                    .await?;
                continue;
            }
            match g.state.as_str() {
                "checking" if unresolved(&mut tx, &g.id, g.epoch).await? => {
                    transition(
                        &mut tx,
                        &g.id,
                        "dirty",
                        "请先核对未结束的进程或不明确的执行结果",
                    )
                    .await?
                }
                "checking" => review.push(g.id),
                "waiting" => transition(&mut tx, &g.id, "ready", "复查到期").await?,
                "deciding" | "working" => {
                    let state:Option<String>=sqlx::query_scalar("SELECT r.state FROM project_goal_turns d JOIN runs r
                      ON r.id=CASE WHEN ?='working' THEN d.worker_run ELSE d.run_id END WHERE d.goal_id=? AND d.epoch=? AND d.turn=?")
                        .bind(&g.state).bind(&g.id).bind(g.epoch).bind(g.rounds).fetch_optional(&mut *tx).await?;
                    match state.as_deref() {
                        Some("running" | "waiting_approval" | "waiting_workers" | "queued") => {}
                        Some("needs_recovery") => {
                            transition(&mut tx, &g.id, "dirty", "任务有待恢复的操作，请先核对")
                                .await?
                        }
                        Some("succeeded") if g.state == "working" => {
                            transition(&mut tx, &g.id, "checking", "恢复后重新核对证据").await?
                        }
                        _ => {
                            transition(
                                &mut tx,
                                &g.id,
                                "blocked",
                                "本轮未能继续，请检查运行记录后恢复",
                            )
                            .await?
                        }
                    }
                }
                _ => {}
            }
        }
        if enabled() {
            allocate_slots(&mut tx).await?;
            // At most one decision per project, one writer per workspace. A
            // queued human turn always goes first. Age eventually wins priority.
            let ready:Vec<Goal>=sqlx::query_as("SELECT g.* FROM project_goals g WHERE g.state='ready'
             AND NOT EXISTS(SELECT 1 FROM runs r WHERE (r.chat_id=g.manager OR r.chat_id=g.source_chat)
                AND r.state NOT IN ('succeeded','failed','cancelled'))
             AND NOT EXISTS(SELECT 1 FROM project_goals other WHERE other.project_id=g.project_id
                AND other.state IN ('deciding','working','checking','draining','dirty'))
             ORDER BY COALESCE((SELECT max(q.last_turn) FROM project_goals q WHERE q.project_id=g.project_id),0),
               max(g.updated_at,g.last_turn)-g.priority*30000, g.id")
                .fetch_all(&mut *tx).await?;
            let mut selected = std::collections::HashSet::new();
            for g in ready {
                if !selected.insert(g.project_id.clone()) {
                    continue;
                }
                sqlx::query("SAVEPOINT enqueue_goal")
                    .execute(&mut *tx)
                    .await?;
                if let Err(e) = enqueue_decision(&mut tx, &g).await {
                    sqlx::query("ROLLBACK TO enqueue_goal")
                        .execute(&mut *tx)
                        .await?;
                    transition(&mut tx, &g.id, "blocked", &e.message).await?;
                }
                sqlx::query("RELEASE enqueue_goal")
                    .execute(&mut *tx)
                    .await?;
                if selected.len() >= 4 {
                    break;
                }
            }
        }
        self.commit(tx).await?;
        for key in review {
            self.review_goal(&key).await?;
        }
        Ok(())
    }
}
