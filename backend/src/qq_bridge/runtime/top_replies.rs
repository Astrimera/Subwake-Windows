//! Select automatic Coordinator private replies before either QQ transport sees them.
//! Approval cards, explicit sends and project chat bindings have their own routes.
use super::{Item, Message, Result, Store, mirrored_reply_text};
use crate::store::responsibilities::{is_scheduled_wakeup_cause, is_silent_reply};

#[cfg(test)]
mod tests;

pub(super) enum Decision {
    Wait,
    Skip,
    Send { key: String, text: String },
}

#[derive(sqlx::FromRow)]
struct Turn {
    notice: Option<String>,
    state: String,
    silent: bool,
    wakeup_cause: Option<String>,
    user_seq: i64,
    from_qq: bool,
    desktop_report: bool,
    report: bool,
}

async fn turn(store: &Store, run_id: &str, seq: i64) -> Result<Turn> {
    // A QQ follow-up can steer an existing run. Route by the latest user
    // input before this reply, ignoring tool results and child wake-ups.
    Ok(sqlx::query_as(
        "SELECT r.state, r.silent, r.wakeup_cause,
                (SELECT json_extract(item,'$.qq_notice') FROM messages
                 WHERE seq=?2 AND run_id=r.id AND chat_id='top') AS notice,
                COALESCE((SELECT MAX(message_seq) FROM inputs WHERE run_id=r.id
                          AND user_authored=1 AND rewound=0 AND message_seq<?2),0) AS user_seq,
                (COALESCE((SELECT request_key FROM inputs WHERE run_id=r.id
                           AND user_authored=1 AND rewound=0 AND message_seq<?2
                           ORDER BY message_seq DESC LIMIT 1),r.request_key) GLOB 'qq:*'
                 AND EXISTS(SELECT 1 FROM qq_bridge_state WHERE key='run_target:'||r.id)) AS from_qq,
                r.request_key GLOB 'delegation-report:*' AS report,
                EXISTS(SELECT 1 FROM delegation_reports d JOIN tasks task ON task.id=d.task_id
                       JOIN inputs i ON i.run_id=task.supervisor_run_id
                       WHERE d.wake_run_id=r.id AND i.user_authored=1 AND i.rewound=0
                         AND i.request_key NOT GLOB 'qq:*') AS desktop_report
         FROM runs r WHERE r.id=?1",
    )
    .bind(run_id)
    .bind(seq)
    .fetch_one(&store.pool)
    .await?)
}

pub(super) async fn select(store: &Store, msg: &Message) -> Result<Decision> {
    use Decision::*;
    if msg.chat_id != "top" {
        return Ok(Skip);
    }
    let Item::Assistant { text, calls, .. } = &msg.item else {
        return Ok(Skip);
    };
    if text.trim().is_empty() || is_silent_reply(text) {
        return Ok(Skip);
    }
    let text = mirrored_reply_text(text);
    if text.is_empty() {
        return Ok(Skip);
    }
    // Outbox keys identify a stored message and part, never its wording or role.
    let key = format!("top_msg:{}", msg.seq);
    let Some(run_id) = msg.run_id.as_deref() else {
        // Standalone proactive notifications have no model turn to classify.
        return Ok(Send { key, text });
    };
    let t = turn(store, run_id, msg.seq).await?;
    let question = match t.notice.as_deref() {
        Some("send") => false,
        Some("question") => true,
        _ => return Ok(Skip),
    };
    // An interactive question already has a card with options and a reply ID.
    if question
        && calls
            .iter()
            .any(|c| matches!(c.name.as_str(), "ask_user" | "request_user_input"))
    {
        return Ok(Skip);
    }
    if t.silent || store.local_delivery_only(run_id).await? {
        return Ok(Skip);
    }
    let scheduled = is_scheduled_wakeup_cause(t.wakeup_cause.as_deref());
    // A QQ approval can set run_target without changing a desktop request's origin.
    if !(t.from_qq
        || question
        || (t.user_seq == 0 && (scheduled || (t.report && !t.desktop_report))))
    {
        return Ok(Skip);
    }
    // A scheduled check may still finish as a silent heartbeat.
    if scheduled && matches!(t.state.as_str(), "running" | "queued") {
        return Ok(Wait);
    }
    Ok(Send { key, text })
}
