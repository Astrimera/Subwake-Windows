use super::{
    Agent, CONTEXT_AGE_MS, CONTEXT_MESSAGES, Turn, cancel, json_id, read_settings, speaker_message,
    truncate_chars,
};
use crate::engine::{Service, group::Session};
use crate::error::{Fault, Result};
use crate::qq_bridge::{config::load_config, onebot::OneBotClient};
use crate::store::Store;
use crate::types::Item;
use futures::FutureExt;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    task::JoinSet,
    time::{sleep, timeout},
};

async fn recover(store: &Store) -> Result<()> {
    let mut tx = store.write().await?;
    if read_settings(&mut *tx).await?.developer_mode {
        // Model and tools have no externally committed side effects until
        // delivery. Never automatically repeat a potentially delivered send.
        sqlx::query("UPDATE qq_group_turns SET state='queued' WHERE state='running'")
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE qq_group_turns SET state='uncertain' WHERE state='sending'")
            .execute(&mut *tx)
            .await?;
    } else {
        cancel(&mut tx, None).await?;
    }
    tx.commit().await?;
    Ok(())
}

async fn claim(store: &Store) -> Result<Option<(Agent, Turn)>> {
    let next: Option<i64> = sqlx::query_scalar(
        "SELECT q.seq FROM qq_group_turns q
        JOIN qq_group_agents a ON a.id=q.agent_id AND a.enabled=1
        JOIN qq_bridge_config c ON c.id=1 AND c.enabled=1 AND c.qq_account=a.account
        WHERE (q.state='queued' OR (q.state='failed' AND q.error='group_queue_full'))
          AND NOT EXISTS (SELECT 1 FROM qq_group_turns p
            WHERE p.agent_id=q.agent_id AND p.state IN ('running','sending'))
        ORDER BY q.seq LIMIT 1",
    )
    .fetch_optional(&store.pool)
    .await?;
    let Some(seq) = next else {
        return Ok(None);
    };
    let mut tx = store.write().await?;
    if !read_settings(&mut *tx).await?.developer_mode {
        return Ok(None);
    }
    let Some(turn) = sqlx::query_as::<_, Turn>(
        "UPDATE qq_group_turns SET state='running',error=NULL WHERE seq=?
         AND (state='queued' OR (state='failed' AND error='group_queue_full')) RETURNING *",
    )
    .bind(seq)
    .fetch_optional(&mut *tx)
    .await?
    else {
        return Ok(None);
    };
    let agent = sqlx::query_as::<_, Agent>("SELECT * FROM qq_group_agents WHERE id=?")
        .bind(&turn.agent_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Some((agent, turn)))
}

fn message(turn: &Turn, context: &mut HashMap<i64, Vec<Value>>) -> Item {
    let mut body = speaker_message(&turn.agent_id, &turn.sender, &turn.nickname, &turn.text);
    if let Some(mut before) = context.remove(&turn.seq) {
        before.reverse();
        body["recent_group_messages"] = Value::Array(before);
    }
    Item::User {
        text: body.to_string(),
        files: vec![],
        injected_prefix: None,
    }
}

async fn session(store: &Store, agent: &Agent, turn: &Turn) -> Result<Session> {
    // Keep passive speech with the question it preceded. The sequence bound
    // also excludes later arrivals with identical timestamps, even on restart.
    let recent = sqlx::query_as::<_, (i64, String)>(
        "SELECT c.turn_seq,c.body FROM qq_group_context c
           JOIN qq_group_turns t ON t.seq=c.turn_seq AND t.agent_id=c.agent_id
           WHERE c.agent_id=? AND c.turn_seq<=? AND c.created_at>=?
             AND (c.turn_seq=? OR t.state='sent')
           ORDER BY c.turn_seq DESC,c.seq DESC LIMIT ?",
    )
    .bind(&agent.id)
    .bind(turn.seq)
    .bind(turn.created_at - CONTEXT_AGE_MS)
    .bind(turn.seq)
    .bind(CONTEXT_MESSAGES)
    .fetch_all(&store.pool)
    .await?;
    let mut context = HashMap::<i64, Vec<Value>>::new();
    let mut bytes = 0;
    for (seq, body) in recent {
        if bytes + body.len() > 16_000 {
            break;
        }
        bytes += body.len();
        context
            .entry(seq)
            .or_default()
            .push(serde_json::from_str(&body)?);
    }
    let previous = sqlx::query_as::<_, Turn>(
        "SELECT * FROM qq_group_turns WHERE agent_id=? AND seq<?
           AND state='sent' ORDER BY seq DESC LIMIT 32",
    )
    .bind(&agent.id)
    .bind(turn.seq)
    .fetch_all(&store.pool)
    .await?;
    let mut history = Vec::new();
    for prior in previous {
        let text = prior.reply.as_deref().unwrap_or_default();
        bytes += prior.text.len() + text.len() + prior.nickname.len() + 100;
        if bytes > 32000 {
            break;
        }
        history.push(Item::Assistant {
            text: text.to_owned(),
            calls: vec![],
            provider_items: vec![],
        });
        history.push(message(&prior, &mut context));
    }
    history.reverse();
    history.push(message(turn, &mut context));
    Ok(Session {
        key: format!("qq-group-{}", agent.id),
        instructions: agent.instructions.clone(),
        history,
        memory: agent.memory.clone(),
        plan: agent.plan.clone(),
    })
}

async fn active(store: &Store, seq: i64) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM qq_group_turns
         WHERE seq=? AND state IN ('running','sending'))",
    )
    .bind(seq)
    .fetch_one(&store.pool)
    .await?)
}

async fn revoked(store: &Store, seq: i64) {
    loop {
        sleep(Duration::from_millis(250)).await;
        if !active(store, seq).await.unwrap_or(false) {
            return;
        }
    }
}

// Keep failure phases distinguishable without storing a provider response
// body, a prompt, or an account identifier in the error field.
fn model_fault(mut err: Fault) -> Fault {
    err.code = if err.is_rate_limited() {
        "model_rate_limited"
    } else if err.is_transient_transport()
        || err.message.to_ascii_lowercase().contains("unavailable")
    {
        "model_unavailable"
    } else if matches!(err.code, "invalid_request" | "not_found") {
        "model_config"
    } else {
        "model_error"
    };
    err
}

async fn handle(
    service: &Service,
    client: &OneBotClient,
    agent: &Agent,
    turn: &Turn,
) -> Result<()> {
    let store = &service.store;
    let input = session(store, agent, turn).await?;
    let answer = input
        .respond(service, || active(store, turn.seq))
        .await
        .map_err(model_fault)?;
    let reply = truncate_chars(&answer.text, 3000);
    let delivery = store.qq_delivery_lock.lock().await;
    let cfg = load_config(store).await?;
    if !cfg.enabled || cfg.qq_account != agent.account {
        return Err(Fault::conflict("QQ account changed"));
    }
    let native = client.native.selected();
    let login = client
        .call_action(
            &cfg.onebot_url,
            &cfg.onebot_token,
            "get_login_info",
            json!({}),
        )
        .await?;
    if json_id(login.get("user_id")).as_ref() != Some(&agent.account) {
        return Err(Fault::conflict("QQ login mismatch"));
    }
    let mut tx = store.write().await?;
    if !read_settings(&mut *tx).await?.developer_mode || client.native.selected() != native {
        return Err(Fault::conflict("QQ group disabled"));
    }
    let changed = sqlx::query(
        "UPDATE qq_group_turns SET state='sending',reply=?,model=?
        WHERE seq=? AND state='running'
        AND EXISTS(SELECT 1 FROM qq_group_agents a
        JOIN qq_bridge_config c ON c.id=1 AND c.qq_account=a.account
            WHERE a.id=qq_group_turns.agent_id AND a.enabled=1 AND a.revision=?
            AND c.enabled=1 AND c.onebot_url=?)",
    )
    .bind(&reply)
    .bind(&answer.model)
    .bind(turn.seq)
    .bind(agent.revision)
    .bind(&cfg.onebot_url)
    .execute(&mut *tx)
    .await?;
    if changed.rows_affected() != 1 {
        return Err(Fault::conflict("QQ group changed"));
    }
    tx.commit().await?;
    if !active(store, turn.seq).await? {
        return Ok(());
    }
    let receipt = client
        .send_group_text(&cfg, &agent.group_id, turn.seq, &reply, native)
        .await?;
    drop(delivery);
    if receipt.is_none() {
        return Err(Fault::upstream("QQ receipt missing"));
    }
    let mut tx = store.write().await?;
    let changed =
        sqlx::query("UPDATE qq_group_turns SET state='sent' WHERE seq=? AND state='sending'")
            .bind(turn.seq)
            .execute(&mut *tx)
            .await?;
    if changed.rows_affected() == 1 {
        sqlx::query("UPDATE qq_group_agents SET plan=?,memory=? WHERE id=? AND revision=?")
            .bind(serde_json::to_string(&answer.plan)?)
            .bind(answer.memory)
            .bind(&agent.id)
            .bind(agent.revision)
            .execute(&mut *tx)
            .await?;
    }
    store.commit(tx).await
}

async fn process(service: Arc<Service>, client: OneBotClient, agent: Agent, turn: Turn) {
    let seq = turn.seq;
    let task =
        std::panic::AssertUnwindSafe(handle(&service, &client, &agent, &turn)).catch_unwind();
    let failure = tokio::select! {
        biased;
        _ = service.shutdown.cancelled() => return,
        _ = revoked(&service.store, seq) => "cancelled",
        result = timeout(Duration::from_secs(360), task) => match result {
            Ok(Ok(Ok(()))) => return,
            Ok(Ok(Err(err))) if err.code == "provider_error" => "qq_connection",
            Ok(Ok(Err(err))) => err.code,
            Ok(Err(_)) => "worker_error",
            Err(_) => "timeout",
        }
    };
    // Persist only the error category. Provider and transport errors may
    // include sensitive payloads, and cannot be echoed back to the group.
    if sqlx::query(
        "UPDATE qq_group_turns SET state=CASE state
           WHEN 'sending' THEN 'uncertain' ELSE 'failed' END,error=?
        WHERE seq=? AND state IN ('running','sending')",
    )
    .bind(failure)
    .bind(seq)
    .execute(&service.store.pool)
    .await
    .is_err()
    {
        tracing::warn!(seq, "Could not record QQ group failure");
    }
}

// Filter in the SDK process too, before serializing QQ traffic or media.
// Rust independently authorizes every accepted event and outgoing reply.
async fn sync_native(
    store: &Store,
    client: &OneBotClient,
    last: &mut Option<(u64, String, Vec<String>)>,
) -> Result<()> {
    let generation = client.native.generation();
    let snapshot = client.native.snapshot().await;
    let Some(account) = snapshot["uin"]
        .as_str()
        .filter(|_| snapshot["phase"] == "logged_in")
    else {
        *last = None;
        return Ok(());
    };
    let mut groups = sqlx::query_scalar::<_, String>(
        "SELECT a.group_id FROM qq_group_agents a
        JOIN qq_bridge_config c ON c.id=1 AND c.qq_account=a.account
        WHERE c.enabled=1 AND a.account=? AND a.enabled=1 ORDER BY a.group_id",
    )
    .bind(account)
    .fetch_all(&store.pool)
    .await?;
    if !groups.is_empty() && !read_settings(&store.pool).await?.developer_mode {
        groups.clear();
    }
    let state = (generation, account.to_owned(), groups);
    if last.as_ref() != Some(&state) {
        timeout(
            Duration::from_secs(2),
            client
                .native
                .call("set_groups", json!({"account":account,"groups":state.2})),
        )
        .await
        .map_err(|_| Fault::upstream("QQ group subscription timeout"))??;
        *last = Some(state);
    }
    Ok(())
}

pub(in crate::qq_bridge) async fn run(service: Arc<Service>, client: OneBotClient) {
    let mut jobs = JoinSet::new();
    let mut last = None;
    while recover(&service.store).await.is_err() {
        tokio::select! {
            _ = service.shutdown.cancelled() => return,
            _ = sleep(Duration::from_secs(2)) => {}
        }
    }
    while !service.shutdown.is_cancelled() {
        if client.native.selected()
            && sync_native(&service.store, &client, &mut last)
                .await
                .is_err()
        {
            last = None;
        }
        if service.qq_bridge.listening().await {
            while jobs.len() < 3 {
                match claim(&service.store).await {
                    Ok(Some((agent, turn))) => {
                        jobs.spawn(process(service.clone(), client.clone(), agent, turn));
                    }
                    Ok(None) => break,
                    Err(_) => {
                        tracing::warn!("QQ group queue unavailable");
                        break;
                    }
                }
            }
        }
        tokio::select! {
            _ = service.shutdown.cancelled() => break,
            result = jobs.join_next(), if !jobs.is_empty() => if let Some(Err(err)) = result {
                tracing::warn!(%err,"QQ group worker stopped unexpectedly");
            },
            _ = sleep(Duration::from_millis(400)) => {},
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::qq_bridge::{
        config::{QqBridgeConfigPatch, apply_patch},
        groups,
    };

    #[test]
    fn provider_failure_categories_do_not_depend_on_the_qq_connection() {
        assert_eq!(
            model_fault(Fault::upstream_transport("Unavailable")).code,
            "model_unavailable"
        );
        assert_eq!(
            model_fault(Fault::rate_limited("Busy", None)).code,
            "model_rate_limited"
        );
        assert_eq!(model_fault(Fault::invalid("No model")).code, "model_config");
        assert_eq!(
            model_fault(Fault::upstream("Invalid response")).code,
            "model_error"
        );
    }

    #[tokio::test]
    async fn full_queue_retries_once_in_order_and_refuses_excess_overflow() -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().to_owned()).await?;
        store.set_developer_mode(true).await?;
        let cfg = apply_patch(
            &store,
            QqBridgeConfigPatch {
                enabled: Some(true),
                qq_account: Some("100001".into()),
                ..Default::default()
            },
        ).await?;
        let edit = serde_json::from_value(json!({
            "group_id":"600001","account":"100001","enabled":true,"trigger_mode":"all"
        }))?;
        groups::upsert(&store, edit).await?;
        let event = |mid: i64| json!({
            "self_id":"100001","user_id":200002,"group_id":600001,
            "message_id":mid,"message":"fixture"
        });
        let limit = groups::ACTIVE_LIMIT + groups::RETRY_LIMIT;
        for mid in 1..=limit {
            let expected = if mid <= groups::ACTIVE_LIMIT {
                groups::Intake::Accepted
            } else {
                groups::Intake::Deferred
            };
            assert_eq!(groups::ingest(&store, &cfg, &event(mid)).await?, expected);
        }
        for mid in [1, limit] {
            assert_eq!(groups::ingest(&store, &cfg, &event(mid)).await?, groups::Intake::Duplicate);
        }
        let overflow = groups::ingest(&store, &cfg, &event(limit + 1)).await.unwrap_err();
        assert!(overflow.is_rate_limited());
        let alerts: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM events WHERE kind='qq_bridge.changed'
                AND json_extract(data,'$.reason')='group_queue_full'",
        ).fetch_one(&store.pool).await?;
        assert_eq!(alerts, groups::RETRY_LIMIT + 1);
        recover(&store).await?;
        for seq in 1..=limit {
            let (_, turn) = claim(&store).await?.unwrap();
            assert_eq!(turn.seq, seq);
            assert!(turn.error.is_none());
            sqlx::query("UPDATE qq_group_turns SET state='sent' WHERE seq=?")
                .bind(seq).execute(&store.pool).await?;
        }
        assert!(claim(&store).await?.is_none());
        assert_eq!(groups::ingest(&store, &cfg, &event(limit + 1)).await?, groups::Intake::Accepted);
        Ok(())
    }

    #[tokio::test]
    async fn recovery_and_both_settings_routes_respect_revocation() -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().to_owned()).await?;
        store.set_developer_mode(true).await?;
        let cfg = apply_patch(
            &store,
            QqBridgeConfigPatch {
                enabled: Some(true),
                qq_account: Some("100000001".into()),
                ..Default::default()
            },
        )
        .await?;
        let edit = serde_json::from_value(json!({
            "group_id":"600000001","account":"100000001","enabled":true,
            "trigger_mode":"mention","instructions":"Be the meeting recorder."
        }))?;
        groups::upsert(&store, edit).await?;
        let event = |mid| {
            json!({"self_id":"100000001","user_id":200000002,"group_id":600000001,
            "message_id":mid,"message":"[CQ:at,qq=100000001] message"})
        };
        for mid in 1..=15 {
            groups::ingest(&store, &cfg, &event(mid)).await?;
        }
        let query = "SELECT state FROM qq_group_turns ORDER BY seq";
        let states = || sqlx::query_scalar::<_, String>(query).fetch_all(&store.pool);
        assert_eq!(states().await?.iter().filter(|s| *s == "queued").count(), 12);
        assert_eq!(states().await?.len(), 15);
        let (agent, turn) = claim(&store).await?.unwrap();
        assert_eq!(agent.instructions, "Be the meeting recorder.");
        assert!(claim(&store).await?.is_none());
        recover(&store).await?;
        assert_eq!(claim(&store).await?.unwrap().1.seq, turn.seq);
        sqlx::query("UPDATE qq_group_turns SET state='sending' WHERE seq=?")
            .bind(turn.seq)
            .execute(&store.pool)
            .await?;
        recover(&store).await?;
        assert_eq!(states().await?[0], "uncertain");
        let mut settings = store.prompt_injection_settings().await?;
        settings.developer_mode = false;
        store.set_prompt_injection_settings(settings).await?;
        assert!(states().await?[1..].iter().all(|s| s == "cancelled"));
        assert!(!groups::has_active(&store, &cfg.qq_account).await?);
        groups::ingest(&store, &cfg, &event(16)).await?;
        store.set_developer_mode(true).await?;
        assert!(claim(&store).await?.is_none());
        groups::ingest(&store, &cfg, &event(17)).await?;
        assert!(claim(&store).await?.is_some());
        apply_patch(
            &store,
            QqBridgeConfigPatch {
                qq_account: Some("100000009".into()),
                ..Default::default()
            },
        )
        .await?;
        assert_eq!(states().await?.last().unwrap(), "cancelled");
        groups::ingest(&store, &cfg, &event(18)).await?;
        assert_eq!(states().await?.len(), 16);
        Ok(())
    }
}
