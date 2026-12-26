//! QQ groups are separate public coordinator sessions. Nothing here writes
//! to private chats, approval routes, contact bindings, or the private outbox.
mod runner;
pub(super) use runner::run;

use super::{
    config::{QqBridgeConfig, truncate_chars, validate_qq_id},
    runtime::json_id,
};
use crate::error::{Fault, Result};
use crate::store::{Store, emit, prompt_injection::read_settings, secret_history::scrub_inline_secrets};
use crate::types::{digest, id, now};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;

const CONTEXT_MESSAGES: i64 = 32;
const CONTEXT_AGE_MS: i64 = 24 * 60 * 60 * 1000;
const ACTIVE_LIMIT: i64 = 12;
const RETRY_LIMIT: i64 = 32;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Intake {
    Accepted,
    Duplicate,
    Deferred,
}

fn speaker_message(agent: &str, sender: &str, nickname: &str, text: &str) -> Value {
    let key = digest(format!("{agent}:{sender}").as_bytes());
    json!({"speaker": &key[..12], "nickname":nickname, "message":text})
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Edit {
    account: String,
    group_id: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    instructions: String,
    enabled: bool,
    trigger_mode: String,
    #[serde(default)]
    members: Vec<String>,
    id: Option<String>,
    revision: Option<i64>,
}

#[derive(sqlx::FromRow, Serialize)]
struct Agent {
    id: String,
    account: String,
    group_id: String,
    label: String,
    instructions: String,
    enabled: bool,
    trigger_mode: String,
    #[sqlx(json)]
    members: Vec<String>,
    revision: i64,
    #[serde(skip)]
    memory: String,
    #[sqlx(json)]
    #[serde(skip)]
    plan: Value,
}

#[derive(sqlx::FromRow, Serialize)]
struct Turn {
    seq: i64,
    agent_id: String,
    sender: String,
    nickname: String,
    text: String,
    state: String,
    model: Option<String>,
    reply: Option<String>,
    error: Option<String>,
    created_at: i64,
}

fn number(value: &str, field: &str) -> Result<String> {
    let value = validate_qq_id(value, field)?;
    if value.starts_with('0') {
        return Err(Fault::invalid("QQ 号码不能以 0 开头"));
    }
    Ok(value)
}

async fn require_developer(db: &mut SqliteConnection) -> Result<()> {
    if !read_settings(db).await?.developer_mode {
        return Err(Fault::conflict("请先开启开发者模式"));
    }
    Ok(())
}

pub(super) async fn has_active(store: &Store, account: &str) -> Result<bool> {
    if account.is_empty() {
        return Ok(false);
    }
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM qq_group_agents WHERE account=? AND enabled=1)",
    )
    .bind(account)
    .fetch_one(&store.pool)
    .await?;
    Ok(active && read_settings(&store.pool).await?.developer_mode)
}

// In the same write transaction as revocation. A fast disable/enable must
// never resurrect a pending reply. A send already handed off is ambiguous.
pub(crate) async fn cancel(db: &mut SqliteConnection, agent: Option<&str>) -> Result<()> {
    sqlx::query(
        "UPDATE qq_group_turns SET state=CASE state
             WHEN 'sending' THEN 'uncertain' ELSE 'cancelled' END, error=NULL
        WHERE (state IN ('queued','running','sending') OR (state='failed' AND error='group_queue_full'))
          AND (? IS NULL OR agent_id=?)",
    )
    .bind(agent)
    .bind(agent)
    .execute(&mut *db)
    .await?;
    // Drop passive speech when the group or bridge is reconfigured.
    sqlx::query("DELETE FROM qq_group_context WHERE ? IS NULL OR agent_id=?")
        .bind(agent)
        .bind(agent)
        .execute(db)
        .await?;
    Ok(())
}

pub(crate) async fn list(store: &Store) -> Result<Value> {
    let mut tx = store.pool.begin().await?;
    require_developer(&mut tx).await?;
    let groups =
        sqlx::query_as::<_, Agent>("SELECT * FROM qq_group_agents ORDER BY created_at,group_id")
            .fetch_all(&mut *tx)
            .await?;
    tx.commit().await?;
    let profile = store
        .coordinator_model()
        .await
        .ok()
        .map(|(model, effort, _)| json!({"model":model.spec.name,"effort":effort}));
    Ok(json!({"groups":groups,"coordinator":profile}))
}

pub(crate) async fn detail(store: &Store, key: &str) -> Result<Value> {
    let mut tx = store.pool.begin().await?;
    require_developer(&mut tx).await?;
    let agent = sqlx::query_as::<_, Agent>("SELECT * FROM qq_group_agents WHERE id=?")
        .bind(key)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Fault::missing("QQ group"))?;
    let mut turns = sqlx::query_as::<_, Turn>(
        "SELECT * FROM qq_group_turns WHERE agent_id=? ORDER BY seq DESC LIMIT 20",
    )
    .bind(key)
    .fetch_all(&mut *tx)
    .await?;
    turns.reverse();
    Ok(json!({"agent":agent,"memory":agent.memory,"plan":agent.plan,"turns":turns}))
}

pub(crate) async fn upsert(store: &Store, mut edit: Edit) -> Result<Value> {
    let mut tx = store.write().await?;
    require_developer(&mut tx).await?;
    let account = number(&edit.account, "机器人 QQ")?;
    let group = number(&edit.group_id, "群号")?;
    let instructions = edit.instructions.trim();
    if instructions.chars().count() > 1000 || scrub_inline_secrets(instructions).is_some() {
        return Err(Fault::invalid("分身职责最多 1000 字，请勿填写密钥"));
    }
    if !matches!(edit.trigger_mode.as_str(), "mention" | "all")
        || edit.label.chars().count() > 60
        || edit.members.len() > 100
    {
        return Err(Fault::invalid(
            "请检查触发方式、群备注（最多 60 字）和成员名单（最多 100 人）",
        ));
    }
    for member in &mut edit.members {
        *member = number(member, "群成员")?;
        if member == &account {
            return Err(Fault::invalid("不能将机器人自己列为群成员"));
        }
    }
    edit.members.sort();
    edit.members.dedup();
    let members = serde_json::to_string(&edit.members)?;
    let configured: Option<String> =
        sqlx::query_scalar("SELECT qq_account FROM qq_bridge_config WHERE id=1")
            .fetch_optional(&mut *tx)
            .await?;
    if configured.as_ref() != Some(&account) {
        return Err(Fault::conflict("请先保存当前机器人 QQ 号"));
    }
    if let Some(key) = edit.id {
        let changed = sqlx::query(
            "UPDATE qq_group_agents
                SET label=?,instructions=?,enabled=?,trigger_mode=?,members=?,revision=revision+1
                 WHERE id=? AND account=? AND group_id=? AND revision=?",
        )
        .bind(edit.label.trim())
        .bind(instructions)
        .bind(edit.enabled)
        .bind(&edit.trigger_mode)
        .bind(&members)
        .bind(&key)
        .bind(&account)
        .bind(&group)
        .bind(edit.revision)
        .execute(&mut *tx)
        .await?;
        if changed.rows_affected() != 1 {
            return Err(Fault::conflict("群设置已更改，请刷新后重试"));
        }
        cancel(&mut tx, Some(&key)).await?;
    } else {
        let inserted = sqlx::query(
            "INSERT INTO qq_group_agents
                (id,account,group_id,label,instructions,enabled,trigger_mode,members,created_at)
                VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(account,group_id) DO NOTHING",
        )
        .bind(id())
        .bind(&account)
        .bind(&group)
        .bind(edit.label.trim())
        .bind(instructions)
        .bind(edit.enabled)
        .bind(&edit.trigger_mode)
        .bind(&members)
        .bind(now())
        .execute(&mut *tx)
        .await?;
        if inserted.rows_affected() != 1 {
            return Err(Fault::conflict("这个群已经接入，请直接编辑已有分身"));
        }
    }
    store.commit(tx).await?;
    list(store).await
}

pub(crate) async fn remove(store: &Store, key: &str) -> Result<Value> {
    let mut tx = store.write().await?;
    require_developer(&mut tx).await?;
    sqlx::query("DELETE FROM qq_group_agents WHERE id=?")
        .bind(key)
        .execute(&mut *tx)
        .await?;
    store.commit(tx).await?;
    list(store).await
}

// Only structured 'at' elements or actual CQ segments count. Text segments
// containing literal CQ-like strings, @all and quoted messages never qualify.
fn parse(message: &Value, account: &str) -> (bool, String) {
    let mut mention = false;
    let mut text = String::new();
    if let Some(parts) = message.as_array() {
        for part in parts {
            match part["type"].as_str() {
                Some("at") if json_id(part["data"].get("qq")).as_deref() == Some(account) => {
                    mention = true
                }
                Some("text") => text.push_str(part["data"]["text"].as_str().unwrap_or_default()),
                _ => {}
            }
        }
    } else if let Some(mut raw) = message.as_str() {
        while let Some((before, rest)) = raw.split_once("[CQ:") {
            text.push_str(before);
            let Some((code, after)) = rest.split_once(']') else {
                raw = &raw[before.len()..];
                break;
            };
            if let Some(args) = code.strip_prefix("at,") {
                mention |= args
                    .split(',')
                    .any(|kv| kv.strip_prefix("qq=") == Some(account));
            }
            raw = after;
        }
        text.push_str(raw);
        text = text
            .replace("&#91;", "[")
            .replace("&#93;", "]")
            .replace("&amp;", "&");
    }
    (mention, text.trim().to_owned())
}

pub(super) async fn ingest(store: &Store, cfg: &QqBridgeConfig, event: &Value) -> Result<Intake> {
    let account = &cfg.qq_account;
    if !cfg.enabled || account.is_empty() || json_id(event.get("self_id")).as_ref() != Some(account)
    {
        return Ok(Intake::Accepted);
    }
    let (Some(group), Some(sender), Some(mid)) = (
        json_id(event.get("group_id")),
        json_id(event.get("user_id")),
        json_id(event.get("message_id")),
    ) else {
        return Ok(Intake::Accepted);
    };
    if &sender == account
        || number(&sender, "sender").is_err()
        || number(&group, "group").is_err()
        || mid.len() > 128
        || mid == "0"
    {
        return Ok(Intake::Accepted);
    }
    let message = event
        .get("message")
        .filter(|v| !v.is_null())
        .unwrap_or(&event["raw_message"]);
    let (mentioned, text) = parse(message, account);
    if text.is_empty() || text.chars().count() > 4000 {
        return Ok(Intake::Accepted);
    }
    // Reject unrelated groups before taking the write lock. Trigger mode
    // selects how to handle an authorized message, not whether we receive it.
    let key: Option<String> = sqlx::query_scalar(
        "SELECT id FROM qq_group_agents WHERE account=? AND group_id=? AND enabled=1",
    )
    .bind(account)
    .bind(&group)
    .fetch_optional(&store.pool)
    .await?;
    let Some(key) = key else {
        return Ok(Intake::Accepted);
    };
    let mut tx = store.write().await?;
    if !read_settings(&mut *tx).await?.developer_mode {
        return Ok(Intake::Accepted);
    }
    let agent = sqlx::query_as::<_, Agent>(
        "SELECT a.* FROM qq_group_agents a
        JOIN qq_bridge_config c ON c.id=1 AND c.qq_account=a.account
        WHERE a.id=? AND c.enabled=1 AND a.enabled=1",
    )
    .bind(&key)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(agent) = agent else {
        return Ok(Intake::Accepted);
    };
    if !agent.members.is_empty() && !agent.members.contains(&sender) {
        return Ok(Intake::Accepted);
    }
    let nickname = ["card", "nickname"]
        .into_iter()
        .filter_map(|k| event["sender"][k].as_str())
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or_default();
    let nickname = scrub_inline_secrets(nickname).unwrap_or_else(|| nickname.to_owned());
    let nickname = truncate_chars(&nickname, 48);
    let text = scrub_inline_secrets(&text).unwrap_or(text);
    let at = now();
    if agent.trigger_mode == "mention" {
        sqlx::query("DELETE FROM qq_group_context WHERE agent_id=? AND created_at<?")
            .bind(&key)
            .bind(at - CONTEXT_AGE_MS)
            .execute(&mut *tx)
            .await?;
    }
    if agent.trigger_mode == "mention" && !mentioned {
        let body = speaker_message(&key, &sender, &nickname, &text);
        sqlx::query(
            "INSERT INTO qq_group_context(agent_id,message_id,body,created_at)
             SELECT ?,?,?,? WHERE NOT EXISTS (
               SELECT 1 FROM qq_group_turns WHERE agent_id=? AND message_id=?)
             ON CONFLICT(agent_id,message_id) DO NOTHING",
        )
        .bind(&key)
        .bind(&mid)
        .bind(body.to_string())
        .bind(at)
        .bind(&key)
        .bind(&mid)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM qq_group_context WHERE seq IN (
                SELECT seq FROM qq_group_context WHERE agent_id=? AND turn_seq IS NULL
                ORDER BY seq DESC LIMIT -1 OFFSET ?)",
        )
        .bind(&key)
        .bind(CONTEXT_MESSAGES)
        .execute(&mut *tx)
        .await?;
        // No worker wakeup, UI event or model request for background speech.
        tx.commit().await?;
        return Ok(Intake::Accepted);
    }
    let duplicate: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM qq_group_context WHERE agent_id=?1 AND message_id=?2
                       UNION ALL SELECT 1 FROM qq_group_turns WHERE agent_id=?1 AND message_id=?2)",
    )
    .bind(&key)
    .bind(&mid)
    .fetch_one(&mut *tx)
    .await?;
    if duplicate {
        return Ok(Intake::Duplicate);
    }
    // Preserve FIFO position and pinned passive context in the existing journal.
    // Only this pre-execution failure is retryable, never a failed/ambiguous send.
    let (active, waiting): (i64, i64) = sqlx::query_as(
        "SELECT COUNT(*) FILTER (WHERE state IN ('queued','running','sending')),
                COUNT(*) FILTER (WHERE state='failed' AND error='group_queue_full')
           FROM qq_group_turns WHERE agent_id=?",
    )
    .bind(&key)
    .fetch_one(&mut *tx)
    .await?;
    let deferred = active + waiting >= ACTIVE_LIMIT;
    if deferred {
        let retained = waiting < RETRY_LIMIT;
        emit(&mut tx, "qq_bridge.changed", json!({
            "reason":"group_queue_full","agent_id":key,"auto_retry":retained
        })).await?;
        if !retained {
            store.commit(tx).await?;
            return Err(Fault::rate_limited("QQ 群重试队列已满，请稍后重新投递", Some(5000)));
        }
    }
    let inserted = sqlx::query(
        "INSERT INTO qq_group_turns(agent_id,message_id,sender,nickname,text,state,error,created_at)
         VALUES (?,?,?,?,?,?,?,?)",
    )
    .bind(&key)
    .bind(&mid)
    .bind(sender)
    .bind(nickname)
    .bind(text)
    .bind(if deferred { "failed" } else { "queued" })
    .bind(deferred.then_some("group_queue_full"))
    .bind(at)
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() != 0 {
        // A later message must never change the context of a queued turn.
        // Retain a bounded history without evicting batches still in flight.
        sqlx::query(
            "DELETE FROM qq_group_context WHERE seq IN (
                SELECT c.seq FROM qq_group_context c JOIN qq_group_turns t ON t.seq=c.turn_seq
                WHERE c.agent_id=? AND t.state NOT IN ('queued','running','sending')
                  AND t.error IS NOT 'group_queue_full'
                ORDER BY c.seq DESC LIMIT -1 OFFSET ?)",
        )
        .bind(&key)
        .bind(CONTEXT_MESSAGES)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE qq_group_context SET turn_seq=? WHERE agent_id=? AND turn_seq IS NULL")
            .bind(inserted.last_insert_rowid())
            .bind(&key)
            .execute(&mut *tx)
            .await?;
        // Bound disk retention as well as model input. Keep active work and
        // a window of message IDs for duplicate suppression.
        sqlx::query(
        "DELETE FROM qq_group_turns WHERE agent_id=?
            AND seq <= (SELECT seq FROM qq_group_turns WHERE agent_id=? ORDER BY seq DESC LIMIT 1 OFFSET 500)
            AND state NOT IN ('queued','running','sending') AND error IS NOT 'group_queue_full'",
    )
        .bind(&key)
        .bind(&key)
        .execute(&mut *tx).await?;
        store.commit(tx).await?;
    }
    Ok(if deferred { Intake::Deferred } else { Intake::Accepted })
}
