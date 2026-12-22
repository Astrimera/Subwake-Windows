use super::*;
use crate::store::regressions::{claim, fresh, prompt};
use crate::types::Item;
use anyhow::Result;

async fn fixture() -> Result<(tempfile::TempDir, tempfile::TempDir, Store, String)> {
    let (data, s) = fresh().await?;
    let dir = tempfile::tempdir()?;
    let p = s
        .create_project("fixture".into(), dir.path().display().to_string())
        .await?;
    Ok((data, dir, s, p.id))
}
async fn goal(s: &Store, p: &str, name: &str, checks: Value) -> Result<String> {
    let body = json!({"request_id":name,"project_id":p,"title":name,"scope":name,"objective":"implement the requested fix","action":"create","checks":checks});
    let v = s.change_goal(None, None, body.clone()).await?;
    assert_eq!(v["goal"]["state"], "ready");
    assert_eq!(s.change_goal(None, None, body).await?["replayed"], true);
    Ok(v["goal"]["id"].as_str().unwrap().to_string())
}
async fn state(s: &Store, key: &str) -> Result<Goal> {
    Ok(get(&mut *s.pool.acquire().await?, key).await?)
}
async fn decision(s: &Store, key: &str, action: &str) -> Result<Run> {
    s.poll_project_goals(now()).await?;
    let r = claim(s).await?;
    let (g, snap) = s.goal_snapshot(&r).await?;
    assert_eq!(g.id, key);
    let args = json!({"action":action,"note":"do the next step","delay_minutes":1});
    s.apply_goal_decision(
        &r,
        &g,
        snap["watermark"].as_i64().unwrap(),
        &args,
        &json!({}),
    )
    .await?;
    assert!(s.goal_decided(&r).await?);
    s.finish_goal_turn(&r).await?;
    Ok(r)
}
async fn finish(s: &Store, r: &Run) -> Result<()> {
    s.apply_inputs(r).await?;
    s.record_reply(
        r,
        &Item::Assistant {
            text: "looks done".into(),
            calls: vec![],
            provider_items: vec![],
        },
        &[],
        json!({}),
    )
    .await?;
    s.finish_answer(r).await?;
    Ok(())
}

#[tokio::test]
async fn evidence_is_required_current_and_delivery_is_exclusive() -> Result<()> {
    let (_d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "check", json!(["echo checked"])).await?;
    let manager = decision(&s, &key, "dispatch").await?;
    let first = claim(&s).await?;
    assert!(s.is_goal_worker(&first).await?);
    assert_eq!(first.hop_count, 1);
    finish(&s, &first).await?;
    assert_eq!(state(&s, &key).await?.state, "checking");
    s.deliver_pending_reports().await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM runs WHERE chat_id=?")
            .bind(&manager.chat_id)
            .fetch_one(&s.pool)
            .await?,
        1
    );
    s.poll_project_goals(now()).await?;
    assert_eq!(state(&s, &key).await?.state, "ready");
    decision(&s, &key, "dispatch").await?;
    let second = claim(&s).await?;
    assert_eq!(second.hop_count, 2);
    let call = json!({"name":"run_command","arguments":json!({"command":"echo checked"}).to_string(),"id":"check-two"});
    sqlx::query("INSERT INTO calls(id,run_id,call,state,output) VALUES('good',?,?,'done',?)")
        .bind(&second.id)
        .bind(call.to_string())
        .bind(json!({"ok":true,"exit_code":0}).to_string())
        .execute(&s.pool)
        .await?;
    finish(&s, &second).await?;
    s.poll_project_goals(now()).await?;
    assert_eq!(state(&s, &key).await?.state, "done");
    assert_eq!(
        s.goal_detail(&key).await?["tasks"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    s.poll_project_goals(now() + 86_400_000).await?;
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM project_goal_turns")
            .fetch_one(&s.pool)
            .await?,
        2
    );
    Ok(())
}

#[tokio::test]
async fn pause_revokes_writes_and_late_results_after_restart() -> Result<()> {
    let (d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "legacy", json!([])).await?;
    decision(&s, &key, "dispatch").await?;
    let w = claim(&s).await?;
    let stale = state(&s, &key).await?;
    let pause =
        json!({"action":"pause","goal_id":key,"expected_rev":stale.rev,"request_id":"hold"});
    s.change_goal(None, None, pause).await?;
    assert!(
        block_reason(&mut *s.pool.acquire().await?, &w, "run_command", &json!({}))
            .await?
            .is_some()
    );
    finish(&s, &w).await?;
    s.pool.close().await;
    let s = Store::open(dunce::canonicalize(d.path())?).await?;
    s.poll_project_goals(now()).await?;
    let g = state(&s, &key).await?;
    assert_eq!(g.state, "paused");
    assert!(
        s.change_goal(
            None,
            None,
            json!({"action":"resume","goal_id":key,"expected_rev":stale.rev,"request_id":"old"})
        )
        .await
        .is_err()
    );
    s.change_goal(
        None,
        None,
        json!({"action":"resume","goal_id":key,"expected_rev":g.rev,"request_id":"new"}),
    )
    .await?;
    decision(&s, &key, "dispatch").await?;
    let r = claim(&s).await?;
    finish(&s, &r).await?;
    s.poll_project_goals(now()).await?;
    assert_eq!(state(&s, &key).await?.state, "needs_review");
    Ok(())
}

#[tokio::test]
async fn direct_input_freezes_only_the_related_goal() -> Result<()> {
    let (_d, _w, s, p) = fixture().await?;
    let a = goal(&s, &p, "界面", json!([])).await?;
    let b = goal(&s, &p, "文档", json!([])).await?;
    let chat = s
        .create_chat(serde_json::from_value(
            json!({"project_id":p,"mode":"quick"}),
        )?)
        .await?;
    s.submit(&chat.id, prompt("override", "界面改成新版，旧方案取消"))
        .await?;
    assert_eq!(state(&s, &a).await?.state, "blocked");
    assert_eq!(state(&s, &b).await?.state, "ready");
    assert_eq!(state(&s, &a).await?.manager, state(&s, &b).await?.manager);
    Ok(())
}

#[tokio::test]
async fn waits_sleep_until_due_and_do_not_reset_the_chain() -> Result<()> {
    let (_data, _dir, s, p) = fixture().await?;
    let key = goal(&s, &p, "delayed", json!([])).await?;
    for depth in 1..=3 {
        decision(&s, &key, "wait").await?;
        let g = state(&s, &key).await?;
        assert_eq!(g.state, "waiting");
        assert_eq!(g.depth, depth);
        s.poll_project_goals(g.due_at.unwrap() - 1).await?;
        assert_eq!(state(&s, &key).await?.state, "waiting");
        s.poll_project_goals(g.due_at.unwrap()).await?;
    }
    assert_eq!(state(&s, &key).await?.state, "blocked");
    Ok(())
}

async fn many(s: &Store, dir: &std::path::Path, count: usize) -> Result<Vec<String>> {
    let mut keys = vec![];
    for i in 0..count {
        let title = format!("workspace-{i:02}");
        let path = dir.join(&title);
        std::fs::create_dir(&path)?;
        let p = s
            .create_project(title.clone(), path.display().to_string())
            .await?;
        keys.push(goal(s, &p.id, &title, json!([])).await?);
    }
    Ok(keys)
}

#[tokio::test]
async fn twenty_projects_progress_once_without_occupying_top() -> Result<()> {
    use crate::store::RunLane;
    let (_d, s) = fresh().await?;
    let dir = tempfile::tempdir()?;
    let keys = many(&s, dir.path(), 20).await?;
    let first = state(&s, &keys[0]).await?;
    let urgent = goal(&s, &first.project_id, "urgent", json!([])).await?;
    sqlx::query("UPDATE project_goals SET priority=2 WHERE id=?")
        .bind(&urgent)
        .execute(&s.pool)
        .await?;
    for _ in 0..8 {
        s.poll_project_goals(now()).await?;
    }
    let counts: (i64, i64) =
        sqlx::query_as("SELECT count(*), count(DISTINCT project_id) FROM project_goal_turns")
            .fetch_one(&s.pool)
            .await?;
    assert_eq!(counts, (20, 20));
    assert_eq!(state(&s, &urgent).await?.state, "deciding");
    assert_eq!(state(&s, &keys[0]).await?.state, "ready");
    for _ in 0..4 {
        assert!(
            s.claim(std::iter::empty(), &[RunLane::Manager])
                .await?
                .is_some()
        );
    }
    let top = s.submit("top", prompt("ask", "进度怎么样？")).await?;
    assert_eq!(
        s.claim(std::iter::empty(), &[RunLane::Coordinator])
            .await?
            .unwrap()
            .run
            .id,
        top.id
    );
    Ok(())
}

#[tokio::test]
async fn slots_merge_per_project_survive_restart_and_idle_for_a_day() -> Result<()> {
    let (d, s) = fresh().await?;
    let dir = tempfile::tempdir()?;
    let keys = many(&s, dir.path(), 33).await?;
    let first = state(&s, &keys[0]).await?;
    let sibling = goal(&s, &first.project_id, "same-project", json!([])).await?;
    let future = now() + 2 * 86_400_000;
    sqlx::query("UPDATE project_goals SET state='deferred',due_at=?")
        .bind(future)
        .execute(&s.pool)
        .await?;
    sqlx::query("UPDATE project_goals SET due_at=? WHERE id=?")
        .bind(future + 1000)
        .bind(&keys[32])
        .execute(&s.pool)
        .await?;
    s.poll_project_goals(now()).await?;
    assert_eq!(state(&s, &keys[32]).await?.state, "deferred");
    assert_eq!(state(&s, &sibling).await?.state, "waiting");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM project_goal_slots")
            .fetch_one(&s.pool)
            .await?,
        32
    );
    let g = state(&s, &keys[1]).await?;
    s.change_goal(
        None,
        None,
        json!({"action":"stop","goal_id":g.id,"expected_rev":g.rev,"request_id":"release"}),
    )
    .await?;
    s.pool.close().await;
    let s = Store::open(dunce::canonicalize(d.path())?).await?;
    s.poll_project_goals(now() + 86_400_000).await?;
    assert_eq!(state(&s, &keys[32]).await?.state, "waiting");
    assert_eq!(state(&s, &keys[1]).await?.state, "stopped");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM project_goal_slots")
            .fetch_one(&s.pool)
            .await?,
        32
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM project_goal_turns")
            .fetch_one(&s.pool)
            .await?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn stale_approval_cannot_resume_a_replaced_goal() -> Result<()> {
    use crate::store::{CallStart, ToolAccess, regressions::assistant};
    let (_d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "old-check", json!([])).await?;
    decision(&s, &key, "dispatch").await?;
    let worker = claim(&s).await?;
    s.apply_inputs(&worker).await?;
    assistant(&s, &worker, Some("run_command")).await?;
    let call = s.next_call(&worker).await?.unwrap();
    let chat = s.chat(&worker.chat_id).await?;
    assert!(matches!(
        s.start_call(
            &worker,
            &call,
            ToolAccess::Shell,
            &chat.settings,
            &json!({}),
            false
        )
        .await?,
        CallStart::NeedsApproval
    ));
    let pending = s.approvals(true).await?;
    let g = state(&s, &key).await?;
    s.change_goal(
        None,
        None,
        json!({"action":"revise","title":"new-check","objective":"new objective",
        "request_id":"replace","expected_rev":g.rev,"goal_id":key}),
    )
    .await?;
    s.decide(pending[0]["id"].as_str().unwrap(), true).await?;
    assert!(s.approvals(true).await?.is_empty());
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT state FROM approvals WHERE run_id=?")
            .bind(&worker.id)
            .fetch_one(&s.pool)
            .await?,
        "cancelled"
    );
    s.poll_project_goals(now()).await?;
    assert_eq!(s.run(&worker.id).await?.state, "cancelled");
    let r = claim(&s).await?;
    let (g, snap) = s.goal_snapshot(&r).await?;
    assert_eq!(g.version, 2);
    assert!(!snap.to_string().contains("old-check"));
    Ok(())
}

#[tokio::test]
async fn hop_limit_and_round_limit_do_not_clear_on_reopen() -> Result<()> {
    let (d, _w, s, p) = fixture().await?;
    let a = goal(&s, &p, "depth", json!([])).await?;
    let b = goal(&s, &p, "budget", json!([])).await?;
    sqlx::query("UPDATE project_goals SET depth=8 WHERE id=?")
        .bind(&a)
        .execute(&s.pool)
        .await?;
    sqlx::query("UPDATE project_goals SET rounds=budget WHERE id=?")
        .bind(&b)
        .execute(&s.pool)
        .await?;
    s.pool.close().await;
    let s = Store::open(dunce::canonicalize(d.path())?).await?;
    for _ in 0..3 {
        s.poll_project_goals(now()).await?;
    }
    assert_eq!(state(&s, &a).await?.state, "blocked");
    assert_eq!(state(&s, &b).await?.state, "blocked");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM project_goal_turns")
            .fetch_one(&s.pool)
            .await?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn role_questions_and_duplicate_forwarding_are_not_authority() -> Result<()> {
    let (_d, _w, s, p) = fixture().await?;
    s.submit("top", prompt("q", "项目负责人和总控有何区别？"))
        .await?;
    let r = claim(&s).await?;
    s.apply_inputs(&r).await?;
    let mut args = json!({"action":"create","project_id":p,"title":"setup","objective":"fix setup","part_key":"install"});
    assert!(
        s.change_goal(Some(&r), Some("c"), args.clone())
            .await
            .is_err()
    );
    s.steer(
        &r.id,
        "new",
        Input {
            text: "持续跟进 setup 和 docs，分别验收".into(),
            ..Default::default()
        },
    )
    .await?;
    s.apply_inputs(&r).await?;
    let first = s.change_goal(Some(&r), Some("a"), args.clone()).await?;
    assert_eq!(
        s.change_goal(Some(&r), Some("b"), args.clone()).await?["replayed"],
        true
    );
    args["title"] = json!("docs");
    assert!(
        s.change_goal(Some(&r), Some("c"), args.clone())
            .await
            .is_err()
    );
    args["part_key"] = json!("docs");
    let second = s.change_goal(Some(&r), Some("c"), args.clone()).await?;
    assert_ne!(first["goal"]["id"], second["goal"]["id"]);
    let owner = s.chat(first["goal"]["manager"].as_str().unwrap()).await?;
    {
        let mut tx = s.write().await?;
        assert!(before_forward(&mut tx, &r, &owner).await.is_err());
        assert!(
            check_card_source(
                &mut tx,
                first["goal"]["source_input"].as_i64().unwrap(),
                "install"
            )
            .await
            .is_err()
        );
    }
    s.steer(
        &r.id,
        "next",
        Input {
            text: "请持续跟进界面布局".into(),
            ..Default::default()
        },
    )
    .await?;
    s.apply_inputs(&r).await?;
    let mut tx = s.write().await?;
    before_forward(&mut tx, &r, &owner).await?;
    s.commit(tx).await?;
    assert!(s.change_goal(Some(&r), Some("d"), args).await.is_err());
    let list = s
        .change_goal(Some(&r), None, json!({"action":"list"}))
        .await?;
    assert_eq!(list["total"], 2);
    assert!(list["goals"][0].get("objective").is_none());
    Ok(())
}

#[tokio::test]
async fn new_activity_is_isolated_and_never_grants_new_worker_tools() -> Result<()> {
    let (_d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "安装器", json!([])).await?;
    let chat = s
        .create_chat(serde_json::from_value(
            json!({"project_id":p,"mode":"quick"}),
        )?)
        .await?;
    s.submit(&chat.id, prompt("info", "界面 unrelated-secret-marker"))
        .await?;
    s.submit(&chat.id, prompt("more", "安装器已收到日志"))
        .await?;
    s.poll_project_goals(now()).await?;
    let r = s
        .claim(std::iter::empty(), &[crate::store::RunLane::Manager])
        .await?
        .unwrap()
        .run;
    let (g, snap) = s.goal_snapshot(&r).await?;
    assert_eq!(g.id, key);
    assert!(!snap.to_string().contains("unrelated-secret-marker"));
    assert!(snap.to_string().contains("已收到日志"));
    s.apply_goal_decision(
        &r,
        &g,
        snap["watermark"].as_i64().unwrap(),
        &json!({"action":"dispatch","note":"inspect"}),
        &json!({}),
    )
    .await?;
    s.finish_goal_turn(&r).await?;
    let w: Run = sqlx::query_as(
        "SELECT r.* FROM project_goal_turns d JOIN runs r ON r.id=d.worker_run WHERE d.run_id=?",
    )
    .bind(&r.id)
    .fetch_one(&s.pool)
    .await?;
    assert!(!s.revoked_goal_worker(&w).await?);
    let mut db = s.pool.acquire().await?;
    assert_eq!(
        block_reason(&mut db, &w, "mcp_call", &json!({})).await?,
        Some("project_goal_scope")
    );
    assert_eq!(
        block_reason(&mut db, &w, "run_command", &json!({"workdir":".."})).await?,
        Some("project_goal_workdir")
    );
    assert_eq!(
        block_reason(&mut db, &w, "run_command", &json!({})).await?,
        None
    );
    assert!(check_worker_chat(&mut db, &w.chat_id).await.is_err());
    drop(db);
    s.submit(&chat.id, prompt("switch", "安装器暂缓，等我确认"))
        .await?;
    assert!(s.revoked_goal_worker(&w).await?);
    Ok(())
}

#[tokio::test]
async fn interrupted_write_requires_a_recovery_decision_before_resuming() -> Result<()> {
    use crate::store::regressions::assistant;
    let (_d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "recovery", json!([])).await?;
    decision(&s, &key, "dispatch").await?;
    let w = claim(&s).await?;
    s.apply_inputs(&w).await?;
    assistant(&s, &w, Some("run_command")).await?;
    let call = s.next_call(&w).await?.unwrap();
    sqlx::query("UPDATE calls SET state='running' WHERE id=?")
        .bind(&call.id)
        .execute(&s.pool)
        .await?;
    s.recover().await?;
    s.poll_project_goals(now()).await?;
    let g = state(&s, &key).await?;
    assert_eq!(g.state, "dirty");
    let resume =
        json!({"action":"reconciled","goal_id":key,"request_id":"reconcile","expected_rev":g.rev});
    assert!(s.change_goal(None, None, resume.clone()).await.is_err());
    assert!(s.resolve_recovery(&w.id, &call.id, "retry").await.is_err());
    s.resolve_recovery(&w.id, &call.id, "skip").await?;
    s.change_goal(None, None, resume).await?;
    s.poll_project_goals(now()).await?;
    assert_eq!(s.run(&w.id).await?.state, "cancelled");
    assert_eq!(state(&s, &key).await?.state, "deciding");
    Ok(())
}

#[tokio::test]
async fn reported_token_limit_prevents_new_actions_and_model_calls() -> Result<()> {
    let (_d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "finite", json!([])).await?;
    sqlx::query("UPDATE project_goals SET token_budget=1000 WHERE id=?")
        .bind(&key)
        .execute(&s.pool)
        .await?;
    s.poll_project_goals(now()).await?;
    let r = claim(&s).await?;
    let (g, snap) = s.goal_snapshot(&r).await?;
    s.apply_goal_decision(
        &r,
        &g,
        snap["watermark"].as_i64().unwrap(),
        &json!({"action":"dispatch","note":"inspect"}),
        &json!({"input_tokens":600,"output_tokens":100,"total_tokens":700}),
    )
    .await?;
    s.finish_goal_turn(&r).await?;
    let w = claim(&s).await?;
    s.apply_inputs(&w).await?;
    let call = crate::types::Call {
        id: "final".into(),
        name: "run_command".into(),
        arguments: "{}".into(),
    };
    s.record_reply(
        &w,
        &Item::Assistant {
            text: String::new(),
            calls: vec![call.clone()],
            provider_items: vec![],
        },
        &[call],
        json!({"prompt_tokens":250,"completion_tokens":51}),
    )
    .await?;
    assert!(s.revoked_goal_worker(&w).await?);
    s.cancel_live(&w.id).await?;
    s.poll_project_goals(now()).await?;
    let g = state(&s, &key).await?;
    assert_eq!(g.state, "blocked");
    assert_eq!(g.tokens_used, 1001);
    assert_eq!(g.rounds, 1);
    Ok(())
}

#[tokio::test]
async fn live_terminal_holds_acceptance_but_a_proven_exit_does_not() -> Result<()> {
    let (_d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "process", json!([])).await?;
    decision(&s, &key, "dispatch").await?;
    let worker = claim(&s).await?;
    let mut db = s.pool.acquire().await?;
    for (name, output, active) in [
        (
            "exec_command",
            json!({"status":"running","session_id":"term1"}),
            true,
        ),
        (
            "write_stdin",
            json!({"status":"exited","session_id":"term1","exit_code":0}),
            false,
        ),
        (
            "exec_command",
            json!({"__codex_wire_type":"function_call_output","output":"Chunk ID: abcd\nWall time: 0.1 seconds\nProcess running with session ID 12\nOutput:\nProcess exited with code 0"}),
            true,
        ),
        (
            "write_stdin",
            json!({"__codex_wire_type":"function_call_output","output":"Chunk ID: abcd\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nProcess running with session ID 12"}),
            false,
        ),
    ] {
        let call = json!({"name":name,"id":id(),"arguments":json!({"session_id":12}).to_string()});
        sqlx::query("INSERT INTO calls(id,run_id,call,state,output) VALUES(?,?,?,'done',?)")
            .bind(id())
            .bind(&worker.id)
            .bind(call.to_string())
            .bind(output.to_string())
            .execute(&mut *db)
            .await?;
        assert_eq!(scheduler::unresolved(&mut db, &key, 1).await?, active);
    }
    Ok(())
}

#[tokio::test]
async fn relevant_update_advances_a_wait_without_renewing_authority() -> Result<()> {
    let (_d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "安装反馈", json!([])).await?;
    decision(&s, &key, "wait").await?;
    let before = state(&s, &key).await?;
    let chat = s
        .create_chat(serde_json::from_value(
            json!({"project_id":p,"mode":"quick"}),
        )?)
        .await?;
    s.submit(&chat.id, prompt("info", "安装反馈已收到吗？"))
        .await?;
    assert_eq!(state(&s, &key).await?.state, "waiting");
    s.submit(&chat.id, prompt("fact", "安装反馈已收到，可以复查"))
        .await?;
    let after = state(&s, &key).await?;
    assert_eq!(after.state, "ready");
    assert_eq!(
        (after.rounds, after.depth, after.epoch),
        (before.rounds, before.depth, before.epoch)
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM project_goal_slots")
            .fetch_one(&s.pool)
            .await?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn private_decision_is_not_a_steer_target_or_a_shared_history() -> Result<()> {
    let (_d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "one", json!([])).await?;
    s.poll_project_goals(now()).await?;
    let manager = claim(&s).await?;
    let next = s
        .steer(
            &manager.id,
            "user",
            Input {
                text: "unrelated project history".into(),
                ..Default::default()
            },
        )
        .await?;
    assert_ne!(manager.id, next.id);
    let (g, snap) = s.goal_snapshot(&manager).await?;
    assert_eq!(g.id, key);
    assert!(!snap.to_string().contains("unrelated project history"));
    s.apply_goal_decision(
        &manager,
        &g,
        snap["watermark"].as_i64().unwrap(),
        &json!({"action":"wait","note":"pending","delay_minutes":30}),
        &json!({}),
    )
    .await?;
    s.finish_goal_turn(&manager).await?;
    assert_eq!(claim(&s).await?.id, next.id);
    Ok(())
}

#[tokio::test]
async fn steering_an_assigned_worker_preserves_the_human_turn() -> Result<()> {
    let (_d, _w, s, p) = fixture().await?;
    let key = goal(&s, &p, "test-steer", json!([])).await?;
    decision(&s, &key, "dispatch").await?;
    let worker = claim(&s).await?;
    let direct = s
        .steer(
            &worker.id,
            "manual-turn",
            Input {
                text: "由我接手，请报告已完成的部分".into(),
                ..Default::default()
            },
        )
        .await?;
    assert_ne!(worker.id, direct.id);
    assert!(direct.task_id.is_none());
    assert!(s.revoked_goal_worker(&worker).await?);
    s.cancel_live(&worker.id).await?;
    s.poll_project_goals(now()).await?;
    assert_eq!(state(&s, &key).await?.state, "taken_over");
    assert_eq!(claim(&s).await?.id, direct.id);
    s.apply_inputs(&direct).await?;
    let applied:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM inputs WHERE run_id=? AND user_authored=1 AND message_seq IS NOT NULL)")
        .bind(&direct.id).fetch_one(&s.pool).await?;
    assert!(applied);
    Ok(())
}

#[tokio::test]
async fn project_chat_can_handoff_only_its_own_work_and_receipt_stays_attached() -> Result<()> {
    let (data, _w, s, p) = fixture().await?;
    let chat = s
        .create_chat(serde_json::from_value(
            json!({"project_id":p,"mode":"quick"}),
        )?)
        .await?;
    s.submit(&chat.id, prompt("info", "这个项目的负责人怎么跟进？"))
        .await?;
    let r = claim(&s).await?;
    s.apply_inputs(&r).await?;
    let body = json!({"action":"create","title":"升级回归","objective":"跟进到升级测试通过"});
    assert!(
        s.change_goal(Some(&r), Some("q"), body.clone())
            .await
            .is_err()
    );
    s.steer(
        &r.id,
        "handoff",
        Input {
            text: "让负责人开始跟进这个问题，直到升级测试通过".into(),
            ..Default::default()
        },
    )
    .await?;
    s.apply_inputs(&r).await?;
    let wrong = json!({"action":"create","source_chat":"top","title":"其他","objective":"other"});
    assert!(
        s.change_goal(Some(&r), Some("foreign"), wrong)
            .await
            .is_err()
    );
    let receipt = s
        .change_goal(Some(&r), Some("create"), body.clone())
        .await?;
    assert_eq!(receipt["goal"]["source_chat"], chat.id);
    assert_ne!(receipt["goal"]["manager"], chat.id);
    assert_eq!(
        s.change_goal(Some(&r), Some("new-call"), body).await?["replayed"],
        true
    );
    assert!(
        s.change_goal(Some(&r), Some("read"), json!({"action":"list"}))
            .await
            .is_err()
    );
    let msg: i64 = sqlx::query_scalar("SELECT MAX(message_seq) FROM inputs WHERE run_id=?")
        .bind(&r.id)
        .fetch_one(&s.pool)
        .await?;
    let list = s.project_goals(None).await?;
    assert_eq!(list["goals"][0]["origin_message"], msg);
    assert_eq!(list["goals"][0]["origin_chat"], chat.id);
    s.poll_project_goals(now()).await?;
    assert_eq!(list["goals"][0]["state"], "ready");
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM project_goal_turns")
            .fetch_one(&s.pool)
            .await?,
        0
    );
    finish(&s, &r).await?;
    s.pool.close().await;
    let s = Store::open(dunce::canonicalize(data.path())?).await?;
    s.poll_project_goals(now()).await?;
    let manager = claim(&s).await?;
    let (g, snap) = s.goal_snapshot(&manager).await?;
    assert_eq!(manager.chat_id, g.manager);
    assert!(
        snap["reference_chat_newest_first"]
            .to_string()
            .contains("升级测试通过")
    );
    assert_eq!(
        s.project_goals(None).await?["goals"][0]["origin_message"],
        msg
    );
    Ok(())
}
