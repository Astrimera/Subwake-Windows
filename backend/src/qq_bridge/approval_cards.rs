use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::now;
use serde_json::Value;
use sqlx::SqliteConnection;

type Reply = (String, Option<String>);

#[derive(sqlx::FromRow)]
struct Card {
    id: String,
    chat_id: String,
    kind: String,
    detail: String,
    state: String,
    remote_message_id: Option<String>,
}

async fn cards_for(
    db: &mut SqliteConnection,
    user: &str,
    target_chat_id: &str,
    at: i64,
) -> Result<Vec<Card>> {
    if target_chat_id == "top" {
        Ok(sqlx::query_as(
            "SELECT a.id,r.chat_id,json_extract(a.detail,'$.kind') AS kind,a.detail,a.state,o.remote_message_id
             FROM approvals a JOIN runs r ON r.id=a.run_id
             JOIN qq_bridge_outgoing o ON o.dedup_key='approval_card:' || a.id
             WHERE o.qq_user=? AND COALESCE(o.target_chat_id, 'top')='top'
               AND o.status='sent' AND o.updated_at <= ?
               AND (a.state='pending' OR a.resolved_at >= ?)
               AND EXISTS (SELECT 1 FROM qq_bridge_config c, json_each(c.allowed_users) u
                           WHERE c.id=1 AND c.enabled AND c.forward_approvals AND u.value=o.qq_user)
             ORDER BY a.created_at,a.id",
        )
        .bind(user)
        .bind(at)
        .bind(at)
        .fetch_all(db)
        .await?)
    } else {
        Ok(sqlx::query_as(
            "SELECT a.id,r.chat_id,json_extract(a.detail,'$.kind') AS kind,a.detail,a.state,o.remote_message_id
             FROM approvals a JOIN runs r ON r.id=a.run_id
             JOIN qq_bridge_outgoing o ON o.dedup_key='approval_card:' || a.id
             WHERE o.qq_user=? AND o.target_chat_id=? AND r.chat_id=?
               AND o.status='sent' AND o.updated_at <= ?
               AND (a.state='pending' OR a.resolved_at >= ?)
               AND EXISTS (
                   SELECT 1 FROM qq_bridge_config c
                   JOIN qq_bridge_chat_bindings b ON b.qq_user = o.qq_user AND b.chat_id = r.chat_id
                   JOIN chats ch ON ch.id = b.chat_id AND ch.archived = 0
                   WHERE c.id=1 AND c.enabled
                     AND (json_extract(a.detail,'$.kind') = 'question' OR b.forward_approvals = 1)
               )
             ORDER BY a.created_at,a.id",
        )
        .bind(user)
        .bind(target_chat_id)
        .bind(target_chat_id)
        .bind(at)
        .bind(at)
        .fetch_all(db)
        .await?)
    }
}

pub(super) async fn pending_count(
    store: &Store,
    user: &str,
    target_chat_id: &str,
) -> Result<usize> {
    let mut db = store.pool.acquire().await?;
    Ok(cards_for(&mut db, user, target_chat_id, i64::MAX).await?.len())
}

#[derive(Clone, Copy)]
enum Intent<'a> {
    Permission(bool),
    Answer(&'a str),
    Natural(&'a str, Option<bool>),
}

fn parse(text: &str) -> Result<(Intent<'_>, &str)> {
    let (command, rest) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
    let rest = rest.trim();
    match command.to_ascii_lowercase().as_str() {
        "/approve" => Ok((Intent::Permission(true), rest)),
        "/deny" => Ok((Intent::Permission(false), rest)),
        "/answer" => {
            let (prefix, answer) = rest
                .split_once(char::is_whitespace)
                .filter(|(_, answer)| !answer.trim().is_empty())
                .ok_or_else(|| Fault::invalid("用法：/answer <编号前缀> <你的回答>"))?;
            Ok((Intent::Answer(answer.trim()), prefix))
        }
        _ => {
            let decision = match text.to_ascii_lowercase().as_str() {
                "同意" | "批准" | "允许" | "确认" | "通过" | "好的" | "ok" | "yes" | "y" => {
                    Some(true)
                }
                "拒绝" | "不同意" | "不允许" | "否" | "no" | "n" => Some(false),
                _ => None,
            };
            Ok((Intent::Natural(text, decision), ""))
        }
    }
}

enum Selection<'a> {
    Chat,
    Notice(String),
    Card(&'a Card),
}

fn select<'a>(
    cards: &'a [Card],
    intent: &Intent<'_>,
    prefix: &str,
    quotes: &[String],
    target_chat_id: &str,
) -> Selection<'a> {
    let text_reply = matches!(intent, Intent::Natural(_, None));
    if matches!(intent, Intent::Natural(text, _) if text.starts_with('/')) {
        return Selection::Chat;
    }
    let mut candidates = cards
        .iter()
        .filter(|c| match quotes {
            [] => true,
            [id] => c.remote_message_id.as_ref() == Some(id),
            _ => false,
        })
        .collect::<Vec<_>>();
    let addressed = !prefix.is_empty() || !quotes.is_empty();
    if !prefix.is_empty() {
        let prefix = prefix.to_ascii_lowercase();
        candidates.retain(|c| c.id.starts_with(&prefix));
    }
    if text_reply
        && !candidates
            .iter()
            .any(|c| c.kind == "question" && (addressed || c.chat_id == target_chat_id))
    {
        return Selection::Chat;
    }
    // An unnumbered response is valid only if there is exactly one delivered request
    // of any kind. In particular, never infer a target from the order cards arrived.
    match candidates.as_slice() {
        [] if !addressed && matches!(intent, Intent::Natural(_, _)) => Selection::Chat,
        [] => Selection::Notice("没有匹配的已送达待处理卡片。请检查编号或引用的消息。".into()),
        [card] if card.state != "pending" => Selection::Notice("这张卡片已经处理。".into()),
        [card] => Selection::Card(card),
        _ => {
            let mut response = "有多张匹配的卡片，请引用其中一张或用完整编号回复。".to_owned();
            for c in candidates {
                let label = if c.kind == "question" {
                    "询问"
                } else {
                    "审批"
                };
                response.push_str(&format!("\n{label} {}", c.id));
            }
            Selection::Notice(response)
        }
    }
}

async fn resolve(
    db: &mut SqliteConnection,
    user: &str,
    card: &Card,
    intent: Intent<'_>,
) -> Result<Option<Reply>> {
    let (run, result) = match (card.kind.as_str(), intent) {
        ("usage_pause", Intent::Permission(resume) | Intent::Natural(_, Some(resume))) => {
            let run = Store::decide_in(db, &card.id, resume).await?;
            let text = if resume { "已继续任务，工具权限仍单独检查。" } else { "已停止本次任务。" };
            (run, ("approval".into(), Some(text.into())))
        }
        ("permission", Intent::Permission(allow) | Intent::Natural(_, Some(allow))) => {
            let run = Store::decide_in(db, &card.id, allow).await?;
            let verb = if allow { "已批准" } else { "已拒绝" };
            (
                run,
                ("approval".into(), Some(format!("{verb}审批 {}。", card.id))),
            )
        }
        ("question", Intent::Answer(answer) | Intent::Natural(answer, _)) => {
            let detail: Value = serde_json::from_str(&card.detail)?;
            let answer = answer
                .parse::<usize>()
                .ok()
                .and_then(|n| n.checked_sub(1))
                .and_then(|i| detail["options"].get(i))
                .and_then(Value::as_str)
                .unwrap_or(answer);
            let run = Store::answer_in(db, &card.id, answer).await?;
            let note = matches!(intent, Intent::Answer(_))
                .then(|| format!("已提交对询问 {} 的回答。", card.id));
            (run, ("question".into(), note))
        }
        ("permission" | "usage_pause", Intent::Natural(_, None)) => return Ok(None),
        _ => {
            return Ok(Some((
                "approval".into(),
                Some("回复与卡片类型不匹配，请按卡片上的说明操作。".into()),
            )));
        }
    };
    set_state(db, &format!("run_target:{}", run.id), user).await?;
    Ok(Some(result))
}

async fn set_state(db: &mut SqliteConnection, key: &str, value: &str) -> Result<()> {
    sqlx::query("INSERT INTO qq_bridge_state(key,value,updated_at) VALUES(?,?,?)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
        .bind(key).bind(value).bind(now()).execute(db).await?;
    Ok(())
}

async fn receipt(db: &mut SqliteConnection, key: &str) -> Result<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT value FROM qq_bridge_state WHERE key=?")
            .bind(key)
            .fetch_optional(db)
            .await?,
    )
}

async fn received_at(
    db: &mut SqliteConnection,
    key: &str,
    user: &str,
    sent_at: Option<i64>,
) -> Result<i64> {
    let received: i64 = sqlx::query_scalar(
        "SELECT created_at FROM qq_bridge_incoming WHERE dedup_key=? AND qq_user=?",
    )
    .bind(key)
    .bind(user)
    .fetch_one(db)
    .await?;
    Ok(sent_at.map_or(received, |sent| received.min(sent)))
}

pub(super) async fn handle(
    store: &Store,
    user: &str,
    target_chat_id: &str,
    text: &str,
    quotes: &[String],
    key: &str,
    sent_at: Option<i64>,
) -> Result<Option<Reply>> {
    let mut tx = store.write().await?;
    if !super::inbox::matches_pending(&mut tx, key, user, target_chat_id).await? {
        return Ok(None);
    }
    let receipt_key = format!("card_reply:{key}");
    if let Some(previous) = receipt(&mut tx, &receipt_key).await? {
        return Ok(serde_json::from_str(&previous)?);
    }
    let at = received_at(&mut tx, key, user, sent_at).await?;
    let cards = cards_for(&mut tx, user, target_chat_id, at).await?;
    let result = match parse(text) {
        Err(error) => Some(("question".into(), Some(error.message))),
        Ok((intent, prefix)) => match select(&cards, &intent, prefix, quotes, target_chat_id) {
            Selection::Chat => None,
            Selection::Notice(msg) => Some(("approval".into(), Some(msg))),
            Selection::Card(card) => resolve(&mut tx, user, card, intent).await?,
        },
    };
    // A replay must keep the original interpretation even if another card has arrived.
    set_state(&mut tx, &receipt_key, &serde_json::to_string(&result)?).await?;
    store.commit(tx).await?;
    Ok(result)
}

pub(super) async fn cancel_target(
    store: &Store,
    user: &str,
    target_chat_id: &str,
    key: &str,
    sent_at: Option<i64>,
) -> Result<Option<String>> {
    let mut tx = store.write().await?;
    if !super::inbox::matches_pending(&mut tx, key, user, target_chat_id).await? {
        return Ok(None);
    }
    let receipt_key = format!("cancel_target:{key}");
    let allowed: bool = if target_chat_id == "top" {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM qq_bridge_config c, json_each(c.allowed_users) u
                           WHERE c.id=1 AND c.enabled AND u.value=?)",
        )
        .bind(user)
        .fetch_one(&mut *tx)
        .await?
    } else {
        sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1 FROM qq_bridge_config c
                JOIN qq_bridge_chat_bindings b ON b.qq_user = ? AND b.chat_id = ?
                JOIN chats ch ON ch.id = b.chat_id AND ch.archived = 0
                WHERE c.id=1 AND c.enabled
            )",
        )
        .bind(user)
        .bind(target_chat_id)
        .fetch_one(&mut *tx)
        .await?
    };
    if !allowed {
        return Ok(None);
    }
    if let Some(previous) = receipt(&mut tx, &receipt_key).await? {
        return Ok(serde_json::from_str(&previous)?);
    }
    let at = received_at(&mut tx, key, user, sent_at).await?;
    let target: Option<String> = sqlx::query_scalar(
        "SELECT id FROM runs WHERE chat_id=? AND created_at<=?
           AND state IN ('queued','running','waiting_workers','waiting_approval')
           AND cancel_requested=0 ORDER BY seq DESC LIMIT 1",
    )
    .bind(target_chat_id)
    .bind(at)
    .fetch_optional(&mut *tx)
    .await?;
    set_state(&mut tx, &receipt_key, &serde_json::to_string(&target)?).await?;
    store.commit(tx).await?;
    Ok(target)
}
