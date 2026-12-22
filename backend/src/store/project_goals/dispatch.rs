use super::*;

pub(crate) async fn reserve_dispatch(
    db: &mut SqliteConnection,
    run: &Run,
    spec: &TaskSpec,
) -> Result<()> {
    let Some((goal, epoch, turn)) = sqlx::query_as::<_, (String, i64, i64)>(
        "SELECT goal_id,epoch,turn FROM project_goal_turns WHERE run_id=?",
    )
    .bind(&run.id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(());
    };
    let g = get(db, &goal).await?;
    if !enabled()
        || g.epoch != epoch
        || g.state != "deciding"
        || !valid_source(db, &g).await?
        || run.chat_id != g.manager
        || g.rounds != turn
        || spec.request_id != format!("goal:{goal}:{epoch}:{turn}")
        || spec.project_id.as_ref() != Some(&g.project_id)
        || spec.target_chat_id.is_some()
        || spec.acp_worker_id.is_some()
        || spec.cli.is_some()
        || spec.lightweight
        || spec.isolation.is_some()
    {
        return Err(Fault::conflict("项目目标已变更或派工范围不匹配"));
    }
    let affected = sqlx::query(
        "UPDATE project_goal_turns SET action='dispatch' WHERE run_id=? AND action IS NULL",
    )
    .bind(&run.id)
    .execute(&mut *db)
    .await?
    .rows_affected();
    if affected != 1 {
        return Err(Fault::conflict("project decision already committed"));
    }
    if sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM project_goal_activity WHERE goal_id=? AND epoch=? AND input_seq>?)")
        .bind(&g.id).bind(g.epoch).bind(g.cursor).fetch_one(&mut *db).await? {
        return Err(Fault::conflict("项目出现新指令，派工已暂停"))
    }
    Ok(())
}

pub(crate) async fn bind_worker(
    db: &mut SqliteConnection,
    parent: &Run,
    task: &str,
    worker: &Run,
    depth: i64,
) -> Result<()> {
    let Some(goal) = sqlx::query_scalar::<_, String>(
        "UPDATE project_goal_turns SET task_id=?,worker_run=?
        WHERE run_id=? AND action='dispatch' AND worker_run IS NULL RETURNING goal_id",
    )
    .bind(task)
    .bind(&worker.id)
    .bind(&parent.id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(());
    };
    // Delivery belongs to the project inbox. Never leave a second waiter in
    // suspend_if_pending, or an ordinary parent to reactivate after a crash.
    sqlx::query("UPDATE tasks SET supervisor_run_id=NULL WHERE id=?")
        .bind(task)
        .execute(&mut *db)
        .await?;
    sqlx::query("UPDATE project_goals SET depth=? WHERE id=?")
        .bind(depth)
        .bind(&goal)
        .execute(&mut *db)
        .await?;
    transition(db, &goal, "working", "执行中，等待任务回报").await
}

pub(crate) async fn block_reason(
    db: &mut SqliteConnection,
    run: &Run,
    name: &str,
    args: &Value,
) -> Result<Option<&'static str>> {
    if run.task_id.is_none() {
        return Ok(None);
    }
    let Some((goal, epoch, worker)) = sqlx::query_as::<_, (String, i64, String)>(
        "SELECT goal_id,epoch,worker_run FROM project_goal_turns WHERE task_id=?",
    )
    .bind(&run.task_id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(None);
    };
    let g = get(db, &goal).await?;
    if !enabled()
        || g.epoch != epoch
        || worker != run.id
        || g.state != "working"
        || !valid_source(db, &g).await?
    {
        return Ok(Some("stale_project_goal"));
    }
    if !worker_tool(name) {
        return Ok(Some("project_goal_scope"));
    }
    for path in ["workdir", "cwd"]
        .iter()
        .filter_map(|k| args[*k].as_str())
        .filter(|s| !s.is_empty())
    {
        let root = std::path::Path::new(&g.root);
        let dir = root.join(path);
        if !dunce::canonicalize(dir).is_ok_and(|d| d.starts_with(root)) {
            return Ok(Some("project_goal_workdir"));
        }
    }
    Ok(None)
}

pub(crate) fn worker_tool(name: &str) -> bool {
    // Newly installed tools and connectors must never expand an existing assignment.
    matches!(
        name,
        "read_project_instructions"
            | "list_files"
            | "read_file"
            | "view_image"
            | "grep_files"
            | "find_files"
            | "apply_patch"
            | "write_file"
            | "run_command"
            | "exec_command"
            | "write_stdin"
            | "publish_artifact"
            | "update_plan"
            | "report_to_parent"
            | "ask_user"
            | "read_skill"
            | "web_fetch"
            | "web_search"
    )
}

pub(crate) async fn on_report(
    db: &mut SqliteConnection,
    run: &Run,
    seq: i64,
    kind: &str,
    text: &str,
) -> Result<bool> {
    let Some((key, epoch)) = sqlx::query_as::<_, (String, i64)>(
        "SELECT goal_id,epoch FROM project_goal_turns WHERE worker_run=?",
    )
    .bind(&run.id)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(false);
    };
    sqlx::query("UPDATE delegation_reports SET delivered_at=? WHERE seq=?")
        .bind(now())
        .bind(seq)
        .execute(&mut *db)
        .await?;
    let mut g = get(db, &key).await?;
    let current = g.epoch == epoch && g.state == "working";
    g.epoch = epoch;
    event(db, &g, &format!("report:{seq}"), kind, text).await?;
    if !current {
        return Ok(true);
    }
    let detail = sanitize(text, 1200);
    sqlx::query(
        "UPDATE project_goals SET summary=COALESCE(NULLIF(?,''),summary),updated_at=? WHERE id=?",
    )
    .bind(&detail)
    .bind(now())
    .bind(&g.id)
    .execute(&mut *db)
    .await?;
    match kind {
        "result" | "failed" | "cancelled" if scheduler::unresolved(db, &key, epoch).await? => {
            transition(
                db,
                &key,
                "dirty",
                "执行结果不明确或进程可能仍在运行，请核对后继续",
            )
            .await?
        }
        "result" => transition(db, &key, "checking", "正在核对任务证据").await?,
        "failed" | "cancelled" => {
            transition(
                db,
                &key,
                "blocked",
                if kind == "failed" {
                    "执行失败，请检查任务记录后恢复"
                } else {
                    "执行已取消，等待处理"
                },
            )
            .await?
        }
        "blocked" => transition(db, &key, "working", "等待任务审批或恢复").await?,
        _ => changed(db, &key).await?,
    }
    Ok(true)
}

pub(crate) async fn review_guard(
    db: &mut SqliteConnection,
    task: &str,
    worker: &str,
) -> Result<()> {
    let Some((key, epoch, target)) = sqlx::query_as::<_, (String, i64, String)>(
        "SELECT goal_id,epoch,worker_run FROM project_goal_turns WHERE task_id=?",
    )
    .bind(task)
    .fetch_optional(&mut *db)
    .await?
    else {
        return Ok(());
    };
    let g = get(db, &key).await?;
    if !enabled()
        || target != worker
        || epoch != g.epoch
        || g.state != "checking"
        || !valid_source(db, &g).await?
        || scheduler::unresolved(db, &key, epoch).await?
    {
        return Err(Fault::conflict("项目目标已变更，无法验收旧任务"));
    }
    Ok(())
}

pub(crate) async fn on_review(
    db: &mut SqliteConnection,
    task: &str,
    evidence: &Value,
) -> Result<()> {
    let Some(key) =
        sqlx::query_scalar::<_, String>("SELECT goal_id FROM project_goal_turns WHERE task_id=?")
            .bind(task)
            .fetch_optional(&mut *db)
            .await?
    else {
        return Ok(());
    };
    let g = get(db, &key).await?;
    let hash = digest(&serde_json::to_vec(&evidence)?);
    sqlx::query("UPDATE project_goals SET evidence_hash=?,stagnant=0 WHERE id=?")
        .bind(hash)
        .bind(&key)
        .execute(&mut *db)
        .await?;
    if g.checks.is_empty() && g.artifacts.is_empty() || !g.acceptance.is_empty() {
        transition(db, &key, "needs_review", "任务已交付，请核对结果后验收").await
    } else {
        transition(db, &key, "done", "本轮约定的检查和交付物已全部验收").await
    }
}

impl Store {
    // Let a command already in flight settle, then stop the turn before
    // requesting more model output. Invalidation also guards each call in SQL.
    pub(crate) async fn revoked_goal_worker(&self, run: &Run) -> Result<bool> {
        if run.task_id.is_none() {
            return Ok(false);
        }
        Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM project_goal_turns d JOIN project_goals g ON d.goal_id=g.id
            WHERE d.task_id=? AND (d.epoch<>g.epoch OR d.worker_run<>? OR g.state<>'working' OR ?))")
            .bind(&run.task_id).bind(&run.id).bind(!enabled()).fetch_one(&self.pool).await?)
    }

    pub(crate) async fn goal_decided(&self, run: &Run) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM project_goal_turns WHERE run_id=? AND action IS NOT NULL)",
        )
        .bind(&run.id)
        .fetch_one(&self.pool)
        .await?)
    }

    pub(crate) async fn is_goal_worker(&self, run: &Run) -> Result<bool> {
        if run.task_id.is_none() {
            return Ok(false);
        }
        Ok(
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM project_goal_turns WHERE task_id=?)")
                .bind(&run.task_id)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    pub(crate) async fn goal_snapshot(&self, run: &Run) -> Result<(Goal, Value)> {
        let mut tx = self.pool.begin().await?;
        let key:String=sqlx::query_scalar("SELECT d.goal_id FROM project_goal_turns d JOIN project_goals g ON d.goal_id=g.id
            WHERE d.run_id=? AND d.epoch=g.epoch AND g.state='deciding' AND d.action IS NULL AND d.turn=g.rounds")
            .bind(&run.id).fetch_optional(&mut *tx).await?.ok_or_else(||Fault::conflict("目标已更新"))?;
        let g = get(&mut tx, &key).await?;
        if !enabled() || !valid_source(&mut tx, &g).await? {
            return Err(Fault::conflict("项目跟进已暂停"));
        }
        let recent:Vec<(String,String)>=sqlx::query_as("SELECT kind,substr(detail,1,680) FROM project_goal_events WHERE goal_id=? AND epoch=? ORDER BY seq DESC LIMIT 8")
            .bind(&key).bind(g.epoch).fetch_all(&mut *tx).await?;
        let mut snapshot = json!({"goal":g.title,"objective":g.objective,"scope":g.scope,"manual_acceptance":g.acceptance,
            "checks":g.checks,"artifacts":g.artifacts,"summary":g.summary,"events_newest_first":recent,"remaining_rounds":g.budget-g.rounds});
        if let Some((task_id,worker))=sqlx::query_as::<_,(String,String)>(
            "SELECT task_id,worker_run FROM project_goal_turns WHERE goal_id=? AND epoch=? AND task_id IS NOT NULL ORDER BY turn DESC LIMIT 1")
            .bind(&g.id).bind(g.epoch).fetch_optional(&mut *tx).await?{
            let task=tasks::require_task(&mut tx,&task_id).await?;
            let evidence=super::super::task_review::evidence(&mut tx,&task,&worker).await?;
            let failed:Vec<_>=evidence["command_results"].as_array().into_iter().flatten()
                .filter(|c|c["exit_code"]!=0).take(3).map(|c|json!({
                    "exit_code":c["exit_code"],"check_id":c["check_id"],
                    "error":sanitize(c["stderr"].as_str().filter(|s|!s.is_empty()).or_else(||c["error"].as_str()).unwrap_or(""),480)
                })).collect();
            snapshot["previous_task"]=json!({"task_id":task_id,"worker_run":worker,
                "failed_commands":failed,"missing_checks":evidence["missing_checks"],
                "missing_artifacts":evidence["missing_artifacts"]});
        }
        // A shared manager can discuss unrelated goals. Only the matching
        // incoming changes below may cross from that chat into a private turn.
        if let Some(chat) = &g.source_chat
            && chat != &g.manager
        {
            let history:Vec<String>=sqlx::query_scalar("SELECT substr(json_extract(item,'$.text'),1,600) FROM messages
                WHERE chat_id=? AND seq>? AND json_extract(item,'$.type') IN ('user','assistant') AND json_extract(item,'$.text')<>'' ORDER BY seq DESC LIMIT 4")
                .bind(chat).bind(g.reference_after).fetch_all(&mut *tx).await?;
            snapshot["reference_chat_newest_first"] =
                json!(history.iter().map(|s| sanitize(s, 600)).collect::<Vec<_>>());
        }
        let delta:Vec<String>=sqlx::query_scalar("SELECT substr(json_extract(i.item,'$.text'),1,400) FROM project_goal_activity a JOIN inputs i ON i.seq=a.input_seq
            WHERE a.goal_id=? AND a.epoch=? AND i.seq>? AND i.rewound=0 AND i.deleted_item_hash IS NULL ORDER BY i.seq DESC LIMIT 16")
            .bind(&g.id).bind(g.epoch).bind(g.cursor).fetch_all(&mut *tx).await?;
        snapshot["recent_user_changes_for_conflict_check"] =
            json!(delta.iter().map(|s| sanitize(s, 400)).collect::<Vec<_>>());
        snapshot["watermark"] = json!(
            sqlx::query_scalar::<_, i64>("SELECT COALESCE(MAX(seq),0) FROM inputs")
                .fetch_one(&mut *tx)
                .await?
        );
        Ok((g, snapshot))
    }
    pub(crate) async fn apply_goal_decision(
        &self,
        run: &Run,
        g: &Goal,
        watermark: i64,
        args: &Value,
        usage: &Value,
    ) -> Result<()> {
        let act = args["action"].as_str().unwrap_or("");
        let note = sanitize(args["note"].as_str().unwrap_or(""), 1800);
        nonempty(&note, 1800, "decision note")?;
        let mut tx = self.write().await?;
        super::super::effects::assert_active(&mut tx, run).await?;
        let current = get(&mut tx, &g.id).await?;
        if !enabled()
            || current.epoch != g.epoch
            || current.state != "deciding"
            || current.rounds != g.rounds
            || !valid_source(&mut tx, g).await?
        {
            return Err(Fault::conflict("目标已过期"));
        }
        let fresh:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM project_goal_activity WHERE goal_id=? AND epoch=? AND input_seq>?)")
            .bind(&g.id).bind(g.epoch).bind(watermark).fetch_one(&mut *tx).await?;
        sqlx::query("UPDATE project_goal_turns SET usage=? WHERE run_id=?")
            .bind(runs::compact_usage_for_storage(usage).to_string())
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
        let used = usage_tokens(usage);
        sqlx::query(
            "UPDATE project_goals SET tokens_used=tokens_used+?,cursor=?,summary=? WHERE id=?",
        )
        .bind(used)
        .bind(watermark)
        .bind(&note)
        .bind(&g.id)
        .execute(&mut *tx)
        .await?;
        event(
            &mut tx,
            g,
            &format!("decision:{}", run.id),
            "decision",
            &note,
        )
        .await?;
        let act = if current.tokens_used + used >= current.token_budget {
            "limit"
        } else if fresh {
            "recheck"
        } else {
            act
        };
        if act != "dispatch" {
            sqlx::query("UPDATE project_goal_turns SET action=? WHERE run_id=?")
                .bind(act)
                .bind(&run.id)
                .execute(&mut *tx)
                .await?;
        }
        match act {
            "limit" => {
                transition(
                    &mut tx,
                    &g.id,
                    "blocked",
                    "目标用量已达到上限，等待重新授权",
                )
                .await?
            }
            "dispatch" => {
                let spec: TaskSpec = serde_json::from_value(json!({
                    "request_id":format!("goal:{}:{}:{}",g.id,g.epoch,g.rounds),"title":g.title,
                    "project_id":g.project_id,"target_tier":"worker",
                    "brief":format!("项目目标（版本 {}）\n{}\n工作范围：{}\n本轮安排：{}\n先检查已有进度，保留用户改动。仅处理此目标。不得自行创建后续委托、定时任务或扩大授权。按登记检查项和产物交付，无法验收说明原因。",g.version,g.objective,g.scope,note),
                    "checks":g.checks,"artifacts":g.artifacts,
                    "criteria":if g.acceptance.is_empty(){vec![]}else{vec![&g.acceptance]}
                }))?;
                // delegate acquires its own write transaction and repeats the
                // epoch check before creating a worker and pairing its receipt.
                self.commit(tx).await?;
                self.delegate(&g.manager, Some(run), spec).await?;
                return Ok(());
            }
            "wait" => {
                let delay = args["delay_minutes"]
                    .as_i64()
                    .filter(|n| (1..=10080).contains(n))
                    .ok_or_else(|| Fault::invalid("复查延迟须在 1 至 10080 分钟内"))?;
                sqlx::query("UPDATE project_goals SET due_at=?,depth=depth+1,stagnant=stagnant+1 WHERE id=?")
                    .bind(now()+60000*delay).bind(&g.id).execute(&mut *tx).await?;
                transition(&mut tx, &g.id, "deferred", "等待复查名额，尚未登记").await?;
                scheduler::allocate_slots(&mut tx).await?;
            }
            "blocked" => transition(&mut tx, &g.id, "blocked", &note).await?,
            "recheck" => transition(&mut tx, &g.id, "ready", "出现新输入，重新核对目标").await?,
            _ => return Err(Fault::invalid("无效的跟进决策")),
        }
        self.commit(tx).await
    }

    pub(crate) async fn finish_goal_turn(&self, run: &Run) -> Result<()> {
        let mut tx = self.write().await?;
        let current = runs::require_run(&mut tx, &run.id).await?;
        if current.terminal() {
            return Ok(());
        }
        let state = if current.cancel_requested {
            "cancelled"
        } else {
            "succeeded"
        };
        sqlx::query("UPDATE runs SET steps=1,silent=1 WHERE id=?")
            .bind(&run.id)
            .execute(&mut *tx)
            .await?;
        runs::change_state(&mut tx, &current, state, None).await?;
        self.commit(tx).await
    }
}
