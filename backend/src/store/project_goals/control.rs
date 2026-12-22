use super::*;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Change {
    action: String,
    request_id: String,
    project_id: String,
    goal_id: String,
    part_key: String,
    expected_rev: Option<i64>,
    expected_epoch: Option<i64>,
    title: String,
    objective: String,
    scope: String,
    acceptance: String,
    checks: Option<Vec<String>>,
    artifacts: Option<Vec<String>>,
    priority: Option<i64>,
    budget: Option<i64>,
    token_budget: Option<i64>,
    source_chat: Option<String>,
    cancel_running: bool,
    offset: usize,
}

fn validate(c: &Change) -> Result<()> {
    nonempty(&c.title, 160, "goal title")?;
    nonempty(&c.objective, 12000, "objective")?;
    if c.scope.len() > 1000 || c.acceptance.len() > 3000 {
        return Err(Fault::invalid("scope or acceptance description too long"));
    }
    for list in [&c.checks, &c.artifacts].into_iter().flatten() {
        if list.len() > 12 {
            return Err(Fault::invalid("too many acceptance requirements"));
        }
        for v in list {
            nonempty(v, 1000, "acceptance requirement")?;
        }
    }
    if let Some(paths) = &c.artifacts {
        for p in paths {
            crate::files::paths::relative(p)?;
        }
    }
    Ok(())
}

pub(super) fn mentions(g: &Goal, text: &str) -> bool {
    let t = text.replace('\\', "/").to_lowercase();
    std::iter::once(g.title.as_str())
        .chain(std::iter::once(g.id.as_str()))
        .chain(g.scope.split([',', '，', '\n', '、']))
        .map(str::trim)
        .any(|s| !s.is_empty() && t.contains(&s.replace('\\', "/").to_lowercase()))
}

fn redirect(text: &str) -> bool {
    let lower = text.to_lowercase();
    [
        "改为",
        "调整为",
        "改成",
        "改一下",
        "换为",
        "先别",
        "别再",
        "改用",
        "不再",
        "换成",
        "换回",
        "停下",
        "暂缓",
        "不用再",
        "暂停",
        "停掉",
        "取消",
        "我接管",
        "不要继续",
        "停止",
        "不做了",
        "接手",
        "取代",
        "instead",
        "take over",
        "stop ",
        "cancel ",
        "pause ",
        "switch to",
    ]
    .iter()
    .any(|k| lower.contains(k))
}

fn authorizes(action: &str, text: &str) -> bool {
    let t = text.to_lowercase();
    let keywords: &[&str] = match action {
        "create" => &[
            "跟进",
            "跟踪",
            "持续关注",
            "持续推进",
            "盯着",
            "盯到",
            "一直盯",
            "跟到",
            "follow up",
            "follow through",
            "keep track",
            "track until",
            "monitor until",
        ],
        "take_over" => &["我接手", "我接管", "take over"],
        "pause" => &["暂停", "暂缓", "先别", "pause ", "put on hold"],
        "stop" => &[
            "停止",
            "别再",
            "不用再",
            "不再",
            "取消",
            "停掉",
            "stop ",
            "cancel ",
        ],
        "revise" => &[
            "改为",
            "改成",
            "修改目标",
            "改目标",
            "换成",
            "改用",
            "调整为",
            "revise ",
            "change ",
            "instead",
        ],
        "resume" => &[
            "交回",
            "交还",
            "恢复跟进",
            "继续跟进",
            "恢复目标",
            "resume ",
            "hand back",
        ],
        _ => return false,
    };
    if [
        "不要跟",
        "不需要跟",
        "不用跟",
        "不用再跟",
        "不必跟",
        "别跟",
        "无需跟",
        "不要继续",
        "不要恢复",
        "不要停止",
        "不要取消",
        "不想跟",
        "don't ",
        "do not ",
    ]
    .iter()
    .any(|k| t.contains(k))
    {
        return false;
    }
    if action == "create"
        && (redirect(
            &t.replace("负责人接手", "负责人")
                .replace("负责人来接手", "负责人"),
        ) || [
            "怎么跟进",
            "如何跟进",
            "怎么让",
            "是否可以",
            "跟进功能",
            "跟进模式",
            "跟进有什么",
            "无需负责人",
            "不要让负责人",
            "不用让负责人",
            "别让负责人",
            "跟进情况",
            "跟进了",
            "跟进的项目",
            "跟进的目标",
            "有哪些",
            "是否在",
            "有在跟进",
            "跟进吗",
            "跟进？",
        ]
        .iter()
        .any(|k| t.contains(k)))
    {
        return false;
    }
    keywords.iter().any(|k| t.contains(k))
}

pub(super) async fn invalidate(
    db: &mut SqliteConnection,
    g: &Goal,
    to: &str,
    reason: &str,
    cancel: bool,
) -> Result<()> {
    let inflight:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM project_goal_turns d JOIN runs r
     ON r.id=d.worker_run OR r.id=d.run_id WHERE d.goal_id=? AND r.state NOT IN ('succeeded','failed','cancelled'))")
     .bind(&g.id).fetch_one(&mut *db).await?;
    sqlx::query("UPDATE project_goals SET epoch=epoch+1, resume_state=?, due_at=NULL WHERE id=?")
        .bind(if inflight { Some(to) } else { None })
        .bind(&g.id)
        .execute(&mut *db)
        .await?;
    if inflight {
        // Mark only our own executions. Cancellation/recovery actions run outside
        // the input transaction so an approval cannot wake an obsolete turn.
        sqlx::query(
            "UPDATE runs SET cancel_requested=1 WHERE state='running' AND (id IN
          (SELECT run_id FROM project_goal_turns WHERE goal_id=?1) OR (?2 AND id IN
          (SELECT worker_run FROM project_goal_turns WHERE goal_id=?1)))",
        )
        .bind(&g.id)
        .bind(cancel)
        .execute(&mut *db)
        .await?;
    }
    transition(db, &g.id, if inflight { "draining" } else { to }, reason).await
}

async fn observe(
    db: &mut SqliteConnection,
    pid: &str,
    chat: &str,
    seq: i64,
    text: &str,
) -> Result<()> {
    let goals: Vec<Goal> = sqlx::query_as(
        "SELECT * FROM project_goals WHERE project_id=? AND state NOT IN
        ('done','stopped','taken_over','paused','dirty','draining')",
    )
    .bind(pid)
    .fetch_all(&mut *db)
    .await?;
    if goals.is_empty() {
        return Ok(());
    }
    let unambiguous_source = goals
        .iter()
        .filter(|g| g.source_chat.as_deref() == Some(chat))
        .count()
        == 1;
    for g in goals {
        let linked: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM project_goal_turns d JOIN tasks t ON t.id=d.task_id
            WHERE d.goal_id=? AND d.epoch=? AND t.target_chat_id=?)",
        )
        .bind(&g.id)
        .bind(g.epoch)
        .bind(chat)
        .fetch_one(&mut *db)
        .await?;
        let hit = mentions(&g, text)
            || (unambiguous_source
                && g.source_chat.as_deref() == Some(chat)
                && !authorizes("create", text));
        if !linked && !hit {
            continue;
        }
        let inserted=sqlx::query("INSERT OR IGNORE INTO project_goal_activity(goal_id,epoch,input_seq,chat_id) VALUES(?,?,?,?)")
            .bind(&g.id).bind(g.epoch).bind(seq).bind(chat).execute(&mut *db).await?;
        if inserted.rows_affected() == 0 {
            continue;
        }
        if linked || redirect(text) {
            event(db, &g, &format!("input:{seq}"), "conflict", text).await?;
            let taking = linked || text.contains("我接管") || text.contains("我接手");
            invalidate(
                db,
                &g,
                if taking { "taken_over" } else { "blocked" },
                if taking {
                    "用户正在接管，交回后再继续"
                } else {
                    "收到可能改变目标的新指令，请核对后改目标或恢复"
                },
                false,
            )
            .await?;
        } else if matches!(g.state.as_str(), "waiting" | "deferred")
            && (g.source_chat.as_deref() == Some(chat)
                || [
                    "收到",
                    "已到",
                    "有反馈",
                    "有进展",
                    "已更新",
                    "已完成",
                    "出结果",
                    "可以复查",
                    "已修复",
                    "feedback received",
                    "ready for review",
                ]
                .iter()
                .any(|k| text.to_lowercase().contains(k)))
            && !text.contains(['?', '？'])
            && !text.contains("了吗")
        {
            // A relevant user update may bring a check forward, but does not
            // reset depth, budgets or grant new authority.
            transition(db, &g.id, "ready", "收到相关消息，提前核对进度").await?;
        }
    }
    Ok(())
}

pub(crate) async fn on_input(
    db: &mut SqliteConnection,
    run: &Run,
    seq: i64,
    item: &str,
) -> Result<()> {
    let pid: Option<String> = sqlx::query_scalar("SELECT project_id FROM chats WHERE id=?")
        .bind(&run.chat_id)
        .fetch_one(&mut *db)
        .await?;
    if let Some(p) = pid {
        let value: Value = serde_json::from_str(item)?;
        observe(
            db,
            &p,
            &run.chat_id,
            seq,
            value["text"].as_str().unwrap_or(""),
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn check_worker_chat(db: &mut SqliteConnection, chat: &str) -> Result<()> {
    let owned:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM project_goal_turns d JOIN tasks t ON t.id=d.task_id
        JOIN project_goals g ON g.id=d.goal_id WHERE t.target_chat_id=? AND g.state NOT IN ('done','stopped'))")
        .bind(chat).fetch_one(db).await?;
    if owned {
        return Err(Fault::conflict(
            "该会话正在执行项目目标，请先接管目标或修改委托",
        ));
    }
    Ok(())
}

pub(crate) async fn before_forward(
    db: &mut SqliteConnection,
    actor: &Run,
    target: &crate::types::Chat,
) -> Result<()> {
    check_worker_chat(db, &target.id).await?;
    let Some(pid) = &target.project_id else {
        return Ok(());
    };
    if actor.chat_id != "top" {
        return Ok(());
    }
    let origin:Option<(i64,String)>=sqlx::query_as("SELECT seq,COALESCE(json_extract(item,'$.text'),'') FROM inputs
      WHERE run_id=? AND user_authored=1 AND rewound=0 AND deleted_item_hash IS NULL AND message_seq IS NOT NULL ORDER BY seq DESC LIMIT 1")
      .bind(&actor.id).fetch_optional(&mut *db).await?;
    if let Some((seq, text)) = origin {
        let owned:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM project_goal_actions a JOIN project_goals g ON a.goal_id=g.id
            WHERE a.source_input=? AND g.project_id=?)").bind(seq).bind(pid).fetch_one(&mut *db).await?;
        if owned {
            return Err(Fault::conflict("该指令已由项目负责人跟进，请勿重复转发"));
        }
        sqlx::query(
            "INSERT OR IGNORE INTO project_goal_forwarded(project_id,input_seq) VALUES(?,?)",
        )
        .bind(pid)
        .bind(seq)
        .execute(&mut *db)
        .await?;
        observe(db, pid, &target.id, seq, &text).await?;
    }
    Ok(())
}

pub(crate) async fn stop_project(db: &mut SqliteConnection, pid: &str) -> Result<()> {
    let keys: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM project_goals WHERE project_id=? AND state NOT IN ('done','stopped')",
    )
    .bind(pid)
    .fetch_all(&mut *db)
    .await?;
    for key in keys {
        let g = get(db, &key).await?;
        invalidate(db, &g, "stopped", "项目已移除或目录已更改", false).await?;
    }
    Ok(())
}

impl Store {
    pub async fn change_goal(
        &self,
        actor: Option<&Run>,
        call: Option<&str>,
        args: Value,
    ) -> Result<Value> {
        let mut c: Change = serde_json::from_value(args.clone())
            .map_err(|e| Fault::invalid(format!("invalid project goal: {e}")))?;
        c.source_chat = c.source_chat.filter(|v| !v.trim().is_empty());
        let mut handoff = false;
        let owner = if let Some(a) = actor {
            if a.task_id.is_some() || a.wakeup_cause.is_some() {
                return Err(Fault::invalid("project goals require a direct user turn"));
            }
            let chat = self.chat(&a.chat_id).await?;
            handoff = a.chat_id != "top" && !self.is_project_manager(&a.chat_id).await?;
            if handoff {
                if c.action != "create"
                    || !can_handoff(&chat)
                    || c.source_chat.as_ref().is_some_and(|s| s != &chat.id)
                {
                    return Err(Fault::invalid(
                        "普通对话只能将当前项目的任务交给本项目负责人",
                    ));
                }
                c.source_chat = Some(chat.id);
            }
            chat.project_id
        } else {
            None
        };
        if c.action == "list" {
            let project = if owner.is_some() || c.project_id.is_empty() {
                owner
            } else {
                Some(
                    projects::resolve_project_id(&mut *self.pool.acquire().await?, &c.project_id)
                        .await?,
                )
            };
            let mut list = self.project_goals(project.as_deref()).await?;
            if actor.is_some()
                && let Some(goals) = list["goals"].as_array_mut()
            {
                let total = goals.len();
                let rows:Vec<_>=goals.iter().skip(c.offset).take(25).map(|g|json!({
                    "id":g["id"],"rev":g["rev"],"project_id":g["project_id"],"title":g["title"],
                    "state":g["state"],"reason":sanitize(g["reason"].as_str().unwrap_or(""),180),
                    "summary":sanitize(g["summary"].as_str().unwrap_or(""),240),"priority":g["priority"],"due_at":g["due_at"]
                })).collect();
                list["goals"] = json!(rows);
                list["total"] = json!(total);
                list["offset"] = json!(c.offset);
            }
            return Ok(list);
        }
        if !enabled() && !matches!(c.action.as_str(), "stop" | "pause" | "take_over") {
            return Err(Fault::conflict("项目自动跟进已关闭"));
        }
        let mut tx = self.write().await?;
        let mut input = None;
        let mut original = String::new();
        if let Some(a) = actor {
            super::super::effects::assert_active(&mut tx, a).await?;
            let src:Option<(i64,String,bool)>=sqlx::query_as("SELECT seq,COALESCE(json_extract(item,'$.text'),''),user_authored=1 AND message_seq IS NOT NULL
              AND deleted_item_hash IS NULL AND commitment_ref IS NULL FROM inputs WHERE run_id=? AND rewound=0
              AND (user_authored=1 OR request_key GLOB 'delegation-report:*') ORDER BY seq DESC LIMIT 1")
                .bind(&a.id).fetch_optional(&mut *tx).await?;
            let Some((seq, text, true)) = src else {
                return Err(Fault::conflict("需要当前用户的直接委托"));
            };
            input = Some(seq);
            original = text;
            c.request_id = format!(
                "tool:{}:{}",
                a.id,
                call.ok_or_else(|| Fault::invalid("missing call"))?
            );
            c.part_key = c.part_key.trim().to_owned();
            if c.part_key.is_empty() {
                c.part_key = "1".into();
            }
            nonempty(&c.part_key, 96, "part_key")?;
            let other: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM commitments WHERE origin_input_seq=? AND part_key=?)",
            )
            .bind(seq)
            .bind(&c.part_key)
            .fetch_one(&mut *tx)
            .await?;
            if other {
                return Err(Fault::conflict("该指令已绑定总控事项"));
            }
        } else {
            nonempty(&c.request_id, 128, "request_id")?;
            c.request_id = format!("ui:{}", c.request_id);
        }
        let hash = digest(&serde_json::to_vec(&(&args, input))?);
        let old: Option<(String, String)> = sqlx::query_as(
            "SELECT goal_id,request_hash FROM project_goal_actions
         WHERE request_key=? OR (source_input=? AND source_part=?) LIMIT 1",
        )
        .bind(&c.request_id)
        .bind(input)
        .bind(&c.part_key)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((key, h)) = old {
            if h != hash {
                return Err(Fault::conflict("操作标识已用于其他目标或参数"));
            }
            return Ok(json!({"goal":get(&mut tx,&key).await?,"replayed":true}));
        }
        if super::super::secret_history::scrub_inline_secrets(&args.to_string()).is_some() {
            return Err(Fault::invalid("请勿在跟进目标中填写凭据"));
        }
        if !(-2..=2).contains(&c.priority.unwrap_or(0))
            || !(1..=64).contains(&c.budget.unwrap_or(12))
            || !(1000..=100_000_000).contains(&c.token_budget.unwrap_or(1_000_000))
            || (actor.is_some()
                && (c.budget.is_some() || c.token_budget.is_some() || c.cancel_running))
        {
            return Err(Fault::invalid("invalid priority or budget"));
        }
        let key = if c.action == "create" {
            validate(&c)?;
            if actor.is_some() && !authorizes("create", &original) {
                return Err(Fault::invalid("仅在用户明确要求持续跟进时创建项目目标"));
            }
            if handoff
                && !["负责人", "项目经理", "project manager"]
                    .iter()
                    .any(|k| original.to_lowercase().contains(k))
            {
                return Err(Fault::invalid("请明确让项目负责人跟进当前对话"));
            }
            if let Some(a) = actor
                && owner.is_some()
                && c.source_chat.is_none()
                && [
                    "这个对话",
                    "本对话",
                    "当前对话",
                    "这个聊天",
                    "本聊天",
                    "this conversation",
                    "this chat",
                ]
                .iter()
                .any(|k| original.to_lowercase().contains(k))
            {
                c.source_chat = Some(a.chat_id.clone());
            }
            if c.project_id.is_empty() {
                c.project_id = owner.clone().unwrap_or_default()
            }
            let pid = projects::resolve_project_id(&mut tx, &c.project_id).await?;
            if owner.as_ref().is_some_and(|o| o != &pid) {
                return Err(Fault::invalid("choose your own project"));
            }
            if let Some(seq)=input && sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM project_goal_forwarded WHERE project_id=? AND input_seq=?)")
                .bind(&pid).bind(seq).fetch_one(&mut *tx).await? {
                return Err(Fault::conflict("该需求已转发到项目，不能重复发起跟进"))
            }
            let p = projects::require_registered(&mut tx, &pid).await?;
            if !p.workspace_trusted {
                return Err(Fault::invalid("请先在桌面授权项目目录"));
            }
            if let Some(source) = &c.source_chat {
                let chat = require_chat(&mut tx, source).await?;
                if chat.project_id.as_ref() != Some(&pid) || chat.archived {
                    return Err(Fault::invalid("请选择当前项目的对话"));
                }
            }
            let m = projects::project_manager(
                &mut tx,
                NewChat {
                    project_id: Some(pid.clone()),
                    ..Default::default()
                },
                None,
            )
            .await?;
            if m.settings.acp_worker_id.is_some() {
                return Err(Fault::invalid("跟进需要内置负责人引擎"));
            }
            let key = id();
            sqlx::query("INSERT INTO project_goals(id,project_id,manager,root,title,objective,scope,acceptance,checks,artifacts,
              source_chat,source_input,source_part,state,priority,budget,token_budget,created_at,updated_at,cursor)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'ready',?,?,?,?,?,COALESCE((SELECT MAX(seq) FROM inputs),0))")
              .bind(&key).bind(&pid).bind(m.id).bind(p.root).bind(c.title.trim()).bind(c.objective.trim())
              .bind(c.scope.trim()).bind(c.acceptance.trim()).bind(json!(c.checks.unwrap_or_default()).to_string())
              .bind(json!(c.artifacts.unwrap_or_default()).to_string()).bind(&c.source_chat).bind(input).bind(&c.part_key)
              .bind(c.priority.unwrap_or(0)).bind(c.budget.unwrap_or(12)).bind(c.token_budget.unwrap_or(1_000_000)).bind(now()).bind(now()).execute(&mut *tx).await?;
            transition(&mut tx, &key, "ready", "等待负责人安排第一步").await?;
            key
        } else {
            let g = get(&mut tx, &c.goal_id).await?;
            if owner.as_ref().is_some_and(|o| o != &g.project_id) {
                return Err(Fault::invalid("choose your own project"));
            }
            // Stopping the same mandate must win over a simultaneous status
            // update, but cannot revoke a replacement mandate behind a stale UI.
            let same_authority = actor.is_none()
                && c.expected_epoch == Some(g.epoch)
                && matches!(c.action.as_str(), "stop" | "pause" | "take_over" | "revise");
            if c.expected_rev != Some(g.rev) && !same_authority {
                return Err(Fault::conflict("目标已更新，请刷新后重试"));
            }
            if matches!(g.state.as_str(), "done" | "stopped") {
                return Err(Fault::conflict("目标已结束"));
            }
            if actor.is_some() && (!mentions(&g, &original) || !authorizes(&c.action, &original)) {
                return Err(Fault::invalid("请明确指定目标并由用户发起更改"));
            }
            if g.state == "dirty" && !matches!(c.action.as_str(), "reconciled" | "stop") {
                return Err(Fault::conflict("需要先核对未明确的执行结果"));
            }
            if g.state == "draining" && c.action != "stop" {
                return Err(Fault::conflict("旧操作尚未停稳"));
            }
            match c.action.as_str() {
                "pause" | "take_over" | "stop" => {
                    let to = match c.action.as_str() {
                        "pause" => "paused",
                        "take_over" => "taken_over",
                        _ => "stopped",
                    };
                    invalidate(
                        &mut tx,
                        &g,
                        to,
                        match to {
                            "paused" => "已暂停",
                            "taken_over" => "已交由用户接管",
                            _ => "已停止自动跟进",
                        },
                        c.cancel_running,
                    )
                    .await?;
                }
                "accept" if g.state == "needs_review" && actor.is_none() => {
                    transition(&mut tx, &g.id, "done", "用户已验收").await?;
                }
                "priority" => {
                    sqlx::query(
                        "UPDATE project_goals SET priority=?,rev=rev+1,updated_at=? WHERE id=?",
                    )
                    .bind(c.priority.unwrap_or(0))
                    .bind(now())
                    .bind(&g.id)
                    .execute(&mut *tx)
                    .await?;
                    changed(&mut tx, &g.id).await?;
                }
                "revise" | "resume" | "reconciled" => {
                    if (g.state == "dirty") != (c.action == "reconciled")
                        || (g.state == "taken_over" && c.action != "resume")
                    {
                        return Err(Fault::conflict("请先核对在途结果或交回目标"));
                    }
                    if c.action == "resume"
                        && !matches!(
                            g.state.as_str(),
                            "taken_over" | "paused" | "blocked" | "needs_review"
                        )
                    {
                        return Err(Fault::conflict("该目标无需恢复"));
                    }
                    if c.action=="reconciled" && sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM project_goal_turns d
                        JOIN runs r ON r.id=d.worker_run WHERE d.goal_id=? AND r.state='needs_recovery')")
                        .bind(&g.id).fetch_one(&mut *tx).await?{
                        return Err(Fault::conflict("请先在执行与恢复中核对未知操作，并跳过已处理的调用"))
                    }
                    if c.action == "reconciled" {
                        sqlx::query("UPDATE project_goal_turns SET reconciled_at=? WHERE goal_id=? AND reconciled_at IS NULL")
                            .bind(now()).bind(&g.id).execute(&mut *tx).await?;
                    }
                    if c.action == "revise" {
                        validate(&c)?;
                        sqlx::query("UPDATE project_goals SET version=version+1,title=?,objective=?,scope=?,acceptance=?,checks=?,
                          artifacts=?,summary='',evidence_hash='',source_input=?,source_part=?,
                          reference_after=COALESCE((SELECT MAX(seq) FROM messages),0) WHERE id=?")
                            .bind(c.title.trim()).bind(c.objective.trim()).bind(c.scope.trim()).bind(c.acceptance.trim())
                            .bind(json!(c.checks.as_ref().unwrap_or(&g.checks)).to_string())
                            .bind(json!(c.artifacts.as_ref().unwrap_or(&g.artifacts)).to_string()).bind(input).bind(&c.part_key).bind(&g.id)
                            .execute(&mut *tx).await?;
                    }
                    let current = get(&mut tx, &g.id).await?;
                    if !valid_source(&mut tx, &current).await? {
                        return Err(Fault::conflict("委托来源或项目已失效"));
                    }
                    sqlx::query("UPDATE project_goals SET depth=0,stagnant=0,rounds=0,priority=COALESCE(?,priority),budget=COALESCE(?,budget),tokens_used=0,token_budget=COALESCE(?,token_budget),
                      cursor=COALESCE((SELECT MAX(seq) FROM inputs),0) WHERE id=?")
                        .bind(c.priority).bind(c.budget).bind(c.token_budget).bind(&g.id).execute(&mut *tx).await?;
                    invalidate(
                        &mut tx,
                        &g,
                        "ready",
                        if c.action == "reconciled" {
                            "已核对在途结果，等待重新评估"
                        } else {
                            "已更新授权，等待核对项目现状"
                        },
                        false,
                    )
                    .await?;
                }
                _ => return Err(Fault::invalid("操作与当前目标状态不匹配")),
            }
            g.id
        };
        sqlx::query("INSERT INTO project_goal_actions(request_key,request_hash,goal_id,action,source_input,source_part,created_at)
          VALUES(?,?,?,?,?,?,?)").bind(&c.request_id).bind(hash).bind(&key).bind(&c.action).bind(input).bind(&c.part_key).bind(now()).execute(&mut *tx).await?;
        let result = get(&mut tx, &key).await?;
        self.commit(tx).await?;
        Ok(json!({"goal":result}))
    }
}
