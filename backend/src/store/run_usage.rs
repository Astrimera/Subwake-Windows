//! Durable, counter-only accounting for completed model calls.
//! The replay log is bounded and may be pruned while a worker is parked.
//! Neither that log nor conversation history is the source of the live guard.
use super::{Store, events::run_event, usage_guard};
use crate::engine::context::calibration::UsageMetrics;
use crate::error::Result;
use crate::types::{Call, Run};
use futures::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqliteConnection;
use std::collections::HashMap;

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Totals {
    #[serde(skip_serializing_if = "Option::is_none")]
    transport: Option<Trace>,
    #[serde(skip_serializing_if = "is_zero")]
    delta_requests: u64,
    #[serde(skip_serializing_if = "is_zero")]
    reconnects: u64,
    requests: u64,
    input: u64,
    output: u64,
    /// Subset of the above totals spent preparing context for the acting model.
    context_requests: u64,
    context_tokens: u64,
    /// Only include a denominator when the provider actually reported cache data.
    measured_input: u64,
    cached: u64,
    missing_input: u64,
    missing_output: u64,
    partial: bool,
}

fn is_zero(v: &u64) -> bool { *v == 0 }

#[derive(Clone, Deserialize, Serialize)]
struct Trace {
    prefix: String,
    transport: String,
    bytes: u64,
    retries: u32,
    time: i64,
}

impl Totals {
    fn sample(usage: &Value) -> Self {
        let metrics = UsageMetrics::extract(usage);
        let input = metrics.input_tokens.unwrap_or_default();
        let cached = metrics.cached_tokens.filter(|&value| value <= input);
        let transport: Option<Trace> = usage.get("subwake_transport")
            .and_then(|v| serde_json::from_value(v.clone()).ok());
        Self {
            delta_requests: u64::from(transport.as_ref().is_some_and(|v| v.transport == "ws_delta")),
            reconnects: u64::from(transport.as_ref().is_some_and(|v| matches!(v.transport.as_str(), "http_fallback" | "ws_reconnect"))),
            transport,
            requests: 1,
            input,
            output: metrics.output_tokens.unwrap_or_default(),
            context_requests: 0,
            context_tokens: 0,
            measured_input: if cached.is_some() { input } else { 0 },
            cached: cached.unwrap_or_default(),
            missing_input: u64::from(input == 0),
            missing_output: u64::from(metrics.output_tokens.is_none()),
            partial: false,
        }
    }

    fn merge(&mut self, other: &Self) {
        if let Some(trace) = &other.transport
            && self.transport.as_ref().is_none_or(|last| last.time <= trace.time)
        {
            self.transport = Some(trace.clone());
        }
        self.delta_requests = self.delta_requests.saturating_add(other.delta_requests);
        self.reconnects = self.reconnects.saturating_add(other.reconnects);
        self.requests = self.requests.saturating_add(other.requests);
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.context_requests = self.context_requests.saturating_add(other.context_requests);
        self.context_tokens = self.context_tokens.saturating_add(other.context_tokens);
        self.measured_input = self.measured_input.saturating_add(other.measured_input);
        self.cached = self.cached.saturating_add(other.cached);
        self.missing_input = self.missing_input.saturating_add(other.missing_input);
        self.missing_output = self.missing_output.saturating_add(other.missing_output);
        self.partial |= other.partial;
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Counters {
    through_step: i64,
    totals: Totals,
    last: Totals,
    visual: Option<usage_guard::Window>,
}

impl Counters {
    async fn load(db: &mut SqliteConnection, id: &str) -> Result<Option<Self>> {
        Ok(
            sqlx::query_scalar::<_, String>("SELECT counters FROM run_usage WHERE run_id=?")
                .bind(id)
                .fetch_optional(db)
                .await?
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?,
        )
    }

    fn advance(&mut self, step: i64, usage: &Value) {
        self.totals.partial |= self.through_step.saturating_add(1) != step;
        self.through_step = step;
        self.last = Totals::sample(usage);
        self.totals.merge(&self.last);
    }

    async fn save(
        &self,
        db: &mut SqliteConnection,
        id: &str,
        event: i64,
        message: Option<i64>,
    ) -> Result<()> {
        // Only a preceding run on the source chat can be the parent. This also
        // makes the usage tree acyclic even for legacy task assignments.
        sqlx::query(
            "INSERT INTO run_usage(run_id,chat_id,parent_run_id,last_event_seq,last_message_seq,history_revision,counters)
             SELECT r.id,r.chat_id,COALESCE((SELECT parent_id FROM usage_members WHERE run_id=r.id),p.id),?2,?3,c.history_revision,?4
             FROM runs r JOIN chats c ON c.id=r.chat_id
             LEFT JOIN tasks t ON t.id=r.task_id AND t.target_chat_id=r.chat_id
             LEFT JOIN runs p ON p.id=t.supervisor_run_id AND p.chat_id=t.source_chat_id AND p.seq<r.seq
             WHERE r.id=?1
             ON CONFLICT(run_id) DO UPDATE SET last_event_seq=excluded.last_event_seq,
                 last_message_seq=excluded.last_message_seq,history_revision=excluded.history_revision,
                 counters=excluded.counters WHERE excluded.last_event_seq>run_usage.last_event_seq",
        )
        .bind(id)
        .bind(event)
        .bind(message)
        .bind(serde_json::to_string(self)?)
        .execute(db)
        .await?;
        Ok(())
    }
}

/// Upgrade inside the same transaction used for other additive schema changes.
/// The index on (kind, seq) makes repeated opens a range check. Missing old
/// events are explicitly marked as partial; never estimate missing charges.
pub(super) async fn ensure(db: &mut SqliteConnection) -> Result<()> {
    sqlx::raw_sql(include_str!("run_usage.sql"))
        .execute(&mut *db)
        .await?;
    let mut pending = HashMap::<String, (Counters, i64, Option<i64>)>::new();
    {
        let mut rows = sqlx::query_as::<_, (String, i64, String, Option<String>)>(
            "SELECT e.run_id,e.seq,e.data,u.counters FROM events e
             JOIN runs r ON r.id=e.run_id AND r.chat_id=e.chat_id
             LEFT JOIN run_usage u ON u.run_id=e.run_id
             WHERE e.kind='model.completed'
             AND e.seq>COALESCE((SELECT MAX(last_event_seq) FROM run_usage),0)
             ORDER BY e.seq",
        )
        .fetch(&mut *db);
        while let Some((id, event, raw, previous)) = rows.try_next().await? {
            let Ok(data) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let (counters, last_event, last_message) = match pending.entry(id) {
                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::hash_map::Entry::Vacant(e) => {
                    let counters = previous
                        .as_deref()
                        .map(serde_json::from_str)
                        .transpose()?
                        .unwrap_or_default();
                    e.insert((counters, 0, None))
                }
            };
            let step = data["step"].as_i64().unwrap_or_default();
            counters.advance(step, &data["usage"]);
            if let Some(window) = data.get("visual_usage") {
                counters.visual = serde_json::from_value(window.clone()).ok();
            } else if counters.visual.is_some() {
                counters.visual = usage_guard::account(counters.visual.take(), &data["usage"], &[]);
            }
            *last_event = event;
            *last_message = data["message_seq"].as_i64();
        }
    }
    let replayed = !pending.is_empty();
    for (id, (counters, event, message)) in pending {
        counters.save(db, &id, event, message).await?;
    }
    if replayed {
        // A pre-upgrade completion can still have a visible last message
        // after a *middle* range was deleted. Never label it as a new run
        // on the edited history merely because we imported it today.
        sqlx::query(
            "WITH edits AS (
                SELECT chat_id, MAX(seq) AS edited FROM events
                WHERE kind IN ('chat.rewound','chat.messages_deleted','chat.messages_restored')
                AND NOT (kind='chat.rewound' AND COALESCE(json_extract(data,'$.mode'),'')='files')
                GROUP BY chat_id
             )
             UPDATE run_usage SET history_revision=-1 FROM edits
             WHERE run_usage.chat_id=edits.chat_id AND last_event_seq<edits.edited
               AND history_revision>=0",
        )
        .execute(&mut *db)
        .await?;
    }
    Ok(())
}

/// One transaction covers the completion event, counters, held call and pause.
/// A final or silent reply counts toward totals without manufacturing a tool.
pub(super) async fn record(
    db: &mut SqliteConnection,
    run: &Run,
    usage: &Value,
    calls: &[Call],
    message: Option<i64>,
) -> Result<bool> {
    // Compaction can return before the first acting step.
    let mut counters = Counters::load(db, &run.id).await?.unwrap_or_default();
    let root = super::usage_budget::charge(db, run, usage, None).await?;
    counters.advance(run.steps + 1, usage);
    counters.visual = usage_guard::account(counters.visual.take(), usage, calls);
    // Visual operations can be stopped before the next tool. Use exactly
    // the same task window as the pre-request guard. Never hold a final answer.
    let rate = if let Some(window) = &mut counters.visual
        && !calls.is_empty()
    {
        let rate = super::usage_budget::cache_window(db, &root).await?;
        let mode = super::usage_budget::read_cache_guard_settings(&mut *db)
            .await?
            .mode;
        if rate.low() && mode == super::usage_budget::CacheGuardMode::DailyReport {
            super::usage_budget::record_low_cache_incident(db, run, &root, "cache_hit_rate", &rate)
                .await?;
            window.paused = false;
        } else {
            window.paused = rate.low();
        }
        Some(rate)
    } else {
        None
    };
    let mut completed = json!({"message_seq":message, "step":run.steps+1,
        "model_id":run.model_id, "effort":run.effort, "usage":usage});
    if message.is_none() {
        completed["silent"] = json!(true);
    }
    if let Some(window) = &counters.visual {
        completed["visual_usage"] = json!(window);
    }
    let event = run_event(db, run, "model.completed", completed).await?;
    counters.save(db, &run.id, event, message).await?;
    usage_guard::pause_if_needed(db, run, counters.visual.as_ref(), rate.as_ref()).await
}

impl Store {
    /// Count a returned helper request even if its summary is subsequently
    /// discarded. It must not move the active-window marker, step number,
    /// latest visible message or root run. A late ledger result stays attached
    /// to the run which launched it, never the chat's current owner.
    pub(crate) async fn account_helper(&self, run: &Run, source: &'static str, usage: &Value) {
        if let Err(error) = self.record_helper(run, source, usage).await {
            // A metering failure cannot justify retrying a paid model call.
            tracing::warn!(
                code = error.code,
                source,
                "Auxiliary model usage could not be saved"
            );
        }
    }

    async fn record_helper(&self, run: &Run, source: &str, usage: &Value) -> Result<()> {
        let mut tx = self.write().await?;
        let existing = Counters::load(&mut tx, &run.id).await?;
        super::usage_budget::charge(&mut tx, run, usage, Some(source)).await?;
        let new = existing.is_none();
        let mut counters = existing.unwrap_or_default();
        let mut charge = Totals::sample(usage);
        if source != "receipt" {
            charge.context_requests = 1;
            charge.context_tokens = charge.input.saturating_add(charge.output);
        }
        counters.totals.merge(&charge);
        if let Some(window) = &mut counters.visual {
            window.account_helper(usage);
        }
        let seq = run_event(
            &mut tx,
            run,
            "context.usage",
            json!({
                "source":source, "counts":charge
            }),
        )
        .await?;
        if new {
            counters.save(&mut tx, &run.id, seq, None).await?;
        } else {
            sqlx::query("UPDATE run_usage SET counters=? WHERE run_id=?")
                .bind(serde_json::to_string(&counters)?)
                .bind(&run.id)
                .execute(&mut *tx)
                .await?;
        }
        self.commit(tx).await
    }

    /// Follow the recorded dispatch edges, never an entire project or all runs
    /// sharing the same chat. A history edit invalidates the displayed root.
    pub(crate) async fn latest_run_usage(&self, chat: &str) -> Result<Value> {
        let mut rows = sqlx::query_as::<_, (bool, String, i64, Option<String>, bool, String)>(
            "WITH RECURSIVE root(id, previous) AS (
                SELECT u.run_id, EXISTS(
                    SELECT 1 FROM messages m2 JOIN runs r2 ON r2.id=m2.run_id AND r2.silent=0
                    WHERE m2.chat_id=u.chat_id AND m2.seq>u.last_message_seq
                    AND m2.run_id IS NOT u.run_id
                    AND json_valid(m2.item) AND json_extract(m2.item,'$.type')='user'
                ) FROM run_usage u
                JOIN runs r ON r.id=u.run_id AND r.silent=0
                JOIN chats c ON c.id=u.chat_id AND c.history_revision=u.history_revision
                JOIN messages m ON m.seq=u.last_message_seq AND m.run_id=u.run_id
                WHERE u.chat_id=? ORDER BY u.last_event_seq DESC LIMIT 1
             ), tree(id) AS (
                SELECT id FROM root UNION ALL
                SELECT u.run_id FROM run_usage u JOIN tree ON u.parent_run_id=tree.id
             )
             SELECT t.id=root.id, u.counters, r.seq,
                    CASE WHEN t.id<>root.id AND r.silent=0 AND json_valid(a.spec)
                         THEN json_extract(a.spec,'$.title') END, root.previous, t.id
             FROM tree t JOIN run_usage u ON t.id=u.run_id
             JOIN runs r ON r.id=t.id LEFT JOIN tasks a ON a.id=r.task_id CROSS JOIN root",
        )
        .bind(chat)
        .fetch(&self.pool);
        let mut direct = None;
        let mut workers = Totals::default();
        let mut details = Vec::new();
        while let Some((root, data, seq, title, previous, id)) = rows.try_next().await? {
            let counters: Counters = serde_json::from_str(&data)?;
            if root {
                direct = Some((counters, previous, id));
            } else {
                workers.merge(&counters.totals);
                // Titles are resolved on demand, never duplicated in the
                // accounting table. Do not send briefs or raw event data.
                let label = title.map(|text| {
                    let clean = super::secret_history::scrub_inline_secrets(&text).unwrap_or(text);
                    clean.chars().take(96).collect::<String>()
                });
                details.push(json!({"seq":seq,"title":label,"counts":counters.totals}));
            }
        }
        drop(rows);
        let Some((direct, previous, id)) = direct else {
            return Ok(Value::Null);
        };
        let mut total = Totals::default();
        total.merge(&direct.totals);
        total.merge(&workers);
        let segment = self.segment_usage(&id).await?;
        Ok(json!({
            "task_budget":segment,
            "direct":direct.totals, "workers":workers, "worker_runs":details.len(),
            "worker_details":details, "previous":previous,
            "total":total, "last":direct.last, "visual":direct.visual
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::regressions::{claim, fresh, prompt};
    use crate::types::Item;

    #[tokio::test]
    async fn early_and_late_helper_costs_stay_with_their_owner() -> anyhow::Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("old", "fixture")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        let charge = json!({"input_tokens":100, "output_tokens":5, "cached_tokens":80,
            "debug":"never-store-this"});
        store.record_helper(&run, "checkpoint", &charge).await?;
        assert!(store.latest_run_usage("top").await?.is_null());
        let assistant = Item::Assistant {
            text: "first".into(),
            calls: vec![],
            provider_items: vec![],
        };
        store
            .record_reply(
                &run,
                &assistant,
                &[],
                json!({
                    "input_tokens":1000,"output_tokens":50,"cached_tokens":750
                }),
            )
            .await?;
        let a = store.latest_run_usage("top").await?;
        assert_eq!(a["previous"], false);
        assert_eq!(a["worker_details"], json!([]));
        assert_eq!(a["total"]["input"], 1100);
        assert_eq!(a["total"]["requests"], 2);
        assert_eq!(a["total"]["context_requests"], 1);
        assert_eq!(a["total"]["context_tokens"], 105);
        assert_eq!(a["last"]["input"], 1000);
        assert_eq!(a["last"]["context_requests"], 0);
        assert_eq!(a["total"]["partial"], false);
        assert_eq!(store.latest_context_usage("top").await?["used"], 1050);
        assert!(store.finish_answer(&run).await?);
        store.submit("top", prompt("new", "next")).await?;
        let next = claim(&store).await?;
        store.apply_inputs(&next).await?;
        assert_eq!(store.latest_run_usage("top").await?["previous"], true);
        store
            .record_reply(&next, &assistant, &[], json!({"input_tokens":450}))
            .await?;
        let b = store.latest_run_usage("top").await?;
        assert_eq!(b["previous"], false);
        store.record_helper(&run, "ledger", &charge).await?;
        assert_eq!(store.latest_run_usage("top").await?, b);
        let mut db = store.pool.acquire().await?;
        let counters = Counters::load(&mut db, &run.id).await?.unwrap();
        assert_eq!(counters.through_step, 1);
        assert_eq!(counters.totals.requests, 3);
        assert_eq!(counters.totals.context_tokens, 210);
        let events: Vec<String> =
            sqlx::query_scalar("SELECT data FROM events WHERE kind='context.usage'")
                .fetch_all(&mut *db)
                .await?;
        assert_eq!(events.len(), 2);
        assert!(events.iter().all(|raw| !raw.contains("never-store-this")));
        Ok(())
    }

    #[test]
    fn missing_cache_is_not_a_measured_miss_and_does_not_inflate_hits() {
        let mut totals = Totals::default();
        for sample in [
            json!({"input_tokens":100, "cached_tokens":0, "output_tokens":4}),
            json!({"prompt_tokens":900, "prompt_tokens_details":{"cached_tokens":900}, "completion_tokens":6}),
            json!({"input_tokens":100, "cached_tokens":101}),
            json!({"input_tokens":200}),
            Value::Null,
        ] {
            totals.merge(&Totals::sample(&sample));
        }
        assert_eq!(totals.requests, 5);
        assert_eq!(totals.input, 1300);
        assert_eq!(totals.measured_input, 1000);
        assert_eq!(totals.cached, 900);
        assert_eq!(totals.output, 10);
        assert_eq!(totals.missing_input, 1);
        assert_eq!(totals.missing_output, 3);
    }

    #[tokio::test]
    async fn upgrade_counts_only_retained_steps_once_and_drops_private_payloads()
    -> anyhow::Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("old", "fixture")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        let assistant = Item::Assistant {
            text: "private-reply-fixture".into(),
            calls: vec![],
            provider_items: vec![],
        };
        store.record_reply(&run, &assistant, &[], json!({
            "input_tokens":110,"output_tokens":17,"cached_tokens":25,"debug":"never-keep-this"
        })).await?;
        let mut tx = store.write().await?;
        // Recreate pre-upgrade storage after the first two completions have expired.
        sqlx::query("DROP TABLE run_usage")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE events SET data=json_set(data,'$.step',3) WHERE kind='model.completed'",
        )
        .execute(&mut *tx)
        .await?;
        ensure(&mut tx).await?;
        ensure(&mut tx).await?;
        let raw: String = sqlx::query_scalar("SELECT counters FROM run_usage")
            .fetch_one(&mut *tx)
            .await?;
        assert!(!raw.contains("private-reply-fixture") && !raw.contains("never-keep-this"));
        let stored: Counters = serde_json::from_str(&raw)?;
        assert!(stored.totals.partial);
        assert_eq!(stored.totals.requests, 1);
        assert_eq!(stored.totals.input, 110);
        assert_eq!(stored.totals.cached, 25);
        tx.commit().await?;
        let summary = store.latest_run_usage("top").await?;
        assert_eq!(summary["total"]["input"], 110);
        assert_eq!(summary["worker_runs"], 0);
        sqlx::query("UPDATE chats SET history_revision=history_revision+1 WHERE id='top'")
            .execute(&store.pool)
            .await?;
        assert!(store.latest_run_usage("top").await?.is_null());
        Ok(())
    }

    #[tokio::test]
    async fn edited_history_stays_invalidated_during_upgrade_and_event_expiration()
    -> anyhow::Result<()> {
        let (_dir, store) = fresh().await?;
        store.submit("top", prompt("old", "fixture")).await?;
        let run = claim(&store).await?;
        store.apply_inputs(&run).await?;
        let assistant = Item::Assistant {
            text: "still visible".into(),
            calls: vec![],
            provider_items: vec![],
        };
        store
            .record_reply(&run, &assistant, &[], Value::Null)
            .await?;
        let usage = store.latest_context_usage("top").await?;
        assert_eq!(usage["model_id"], run.model_id);
        assert!(usage["used"].is_null());
        let mut tx = store.write().await?;
        sqlx::query("DROP TABLE run_usage")
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE chats SET history_revision=1 WHERE id='top'")
            .execute(&mut *tx)
            .await?;
        super::super::events::event(
            &mut tx,
            "chat.messages_deleted",
            Some("top"),
            None,
            None,
            json!({"model_id":run.model_id,"tokens_after":37,"private":"never-archive"}),
        )
        .await?;
        super::super::events::event(
            &mut tx,
            "chat.rewound",
            Some("top"),
            None,
            None,
            json!({"mode":"files"}),
        )
        .await?;
        super::super::events::event(
            &mut tx,
            "model.completed",
            Some("top"),
            None,
            None,
            json!({"silent":true,"usage":{"input_tokens":1655}}),
        )
        .await?;
        ensure(&mut tx).await?;
        sqlx::query(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1001)
             INSERT INTO events(kind,data,created_at) SELECT 'other.chat','{}',i FROM n",
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        let current = store.latest_context_usage("top").await?;
        assert!(store.latest_run_usage("top").await?.is_null());
        assert_eq!(current["used"], 37);
        assert_eq!(current["history_only"], true);
        assert!(store.prune_old_events(1000).await? > 0);
        assert_eq!(store.latest_context_usage("top").await?, current);
        let raw: String = sqlx::query_scalar("SELECT measurement FROM archived_context_windows")
            .fetch_one(&store.pool)
            .await?;
        assert!(!raw.contains("never-archive"));
        sqlx::query("UPDATE chats SET history_revision=2 WHERE id='top'")
            .execute(&store.pool)
            .await?;
        assert!(store.latest_context_usage("top").await?.is_null());
        Ok(())
    }
}
