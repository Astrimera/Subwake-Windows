use super::required;
use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::{Chat, Run, now};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListArgs {
    kind: Option<String>,
    scope_id: Option<String>,
    q: Option<String>,
    filter: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// Use the same host clock as the scheduler. Query on demand instead of
/// putting a changing timestamp in the cached instruction prefix.
pub(super) async fn local_clock(store: &Store, ms: i64) -> Result<(String, i64)> {
    Ok(sqlx::query_as(
        "SELECT strftime('%Y-%m-%dT%H:%M', ?1, 'unixepoch','localtime'),
                (unixepoch(?1,'unixepoch','localtime') - ?1) / 60",
    )
    .bind(ms.div_euclid(1000))
    .fetch_one(&store.pool)
    .await?)
}

/// Sample offsets on both sides of any daylight-saving transition and
/// round-trip each candidate. Gaps and repeated wall times need user input.
async fn parse_local_time(store: &Store, local: &str) -> Result<(i64, i64)> {
    if local.len() != 16 || !local.is_ascii() {
        return Err(Fault::invalid("use local_at in YYYY-MM-DDTHH:MM format"));
    }
    let candidates: Vec<(i64, i64)> = sqlx::query_as(
        "WITH base(t) AS (SELECT unixepoch(?1)),
              probes(s) AS (SELECT t-86400 FROM base UNION ALL SELECT t+86400 FROM base),
              offsets(z) AS (SELECT DISTINCT unixepoch(s,'unixepoch','localtime') - s FROM probes)
         SELECT (t-z)*1000, z/60 FROM base,offsets
         WHERE strftime('%Y-%m-%dT%H:%M', t-z,'unixepoch','localtime') = ?1",
    )
    .bind(local)
    .fetch_all(&store.pool)
    .await?;
    match candidates.as_slice() {
        [single] => Ok(*single),
        [] => Err(Fault::invalid(
            "local_at must be a valid local date and time in YYYY-MM-DDTHH:MM format",
        )),
        _ => Err(Fault::invalid(
            "ambiguous local time, clarify the UTC offset before using run_at_ms",
        )),
    }
}

async fn normalize_time(store: &Store, args: &mut Value) -> Result<()> {
    if let Some(local) = args.get("local_at") {
        if args.get("delay_minutes").is_some()
            || args.get("run_at_ms").is_some()
            || args.get("offset_minutes").is_some()
        {
            return Err(Fault::invalid(
                "use local_at alone for a local calendar time",
            ));
        }
        let (ms, offset) = parse_local_time(
            store,
            local
                .as_str()
                .ok_or_else(|| Fault::invalid("local_at must be a string"))?,
        )
        .await?;
        args.as_object_mut().unwrap().remove("local_at");
        args["run_at_ms"] = json!(ms);
        args["offset_minutes"] = json!(offset);
    }
    Ok(())
}

pub(super) async fn execute(
    store: &Store,
    chat: &Chat,
    run: &Run,
    call_id: &str,
    mut args: Value,
) -> Result<Value> {
    if chat.kind != "top" || chat.id != "top" || run.chat_id != chat.id || run.task_id.is_some() {
        return Err(Fault::invalid(
            "only the user's coordinator can manage local reminders",
        ));
    }
    let action = required(&args, "action")?.to_owned();
    let fields = args.as_object_mut().expect("action belongs to an object");
    fields.remove("action");
    fields.retain(|_, v| !v.is_null());
    let item = match action.as_str() {
        "time" => {
            let ms = now();
            let (local, offset) = local_clock(store, ms).await?;
            return Ok(json!({
                "ok":true, "action":action, "now_ms":ms, "local_now":local,
                "offset_minutes":offset,
            }));
        }
        "list" => {
            let q: ListArgs = serde_json::from_value(args)
                .map_err(|e| Fault::invalid(format!("invalid reminder list arguments: {e}")))?;
            let filter = q.filter.as_deref().unwrap_or("active");
            let limit = q.limit.unwrap_or(10);
            let offset = q.offset.unwrap_or(0);
            if !matches!(filter, "all" | "active" | "history")
                || !(1..=100).contains(&limit)
                || offset < 0
            {
                return Err(Fault::invalid(
                    "use filter=all|active|history, offset>=0 and limit=1..100",
                ));
            }
            let mut rows = if q.kind.is_none() && q.scope_id.is_none() && q.q.is_none() {
                store.commitments(filter, limit, offset).await?
            } else {
                store
                    .search_commitments(
                        filter,
                        limit,
                        offset,
                        q.kind.as_deref(),
                        q.scope_id.as_deref(),
                        q.q.as_deref(),
                    )
                    .await?
            };
            // Return local wall times even when a page spans an offset change.
            // Convert the selected snapshot in one call instead of reading
            // each mutable reminder again or asking the model to do date math.
            if let Some(items) = rows["commitments"].as_array_mut() {
                let local_times: Vec<String> = sqlx::query_scalar(
                    "SELECT strftime('%Y-%m-%dT%H:%M', json_extract(value,'$.due_at') / 1000,
                                     'unixepoch','localtime')
                     FROM json_each(?) ORDER BY key",
                )
                .bind(serde_json::to_string(items)?)
                .fetch_all(&store.pool)
                .await?;
                for (item, local) in items.iter_mut().zip(local_times) {
                    if item["due_at"].as_i64().is_some_and(|at| at > 0) {
                        item["due_local"] = json!(local);
                    }
                }
            }
            rows["ok"] = json!(true);
            rows["action"] = json!(action);
            return Ok(rows);
        }
        "get" => store.commitment(required(&args, "id")?).await?,
        "verify" => {
            store
                .verify_work(
                    run,
                    required(&args, "id")?,
                    args["expected_rev"]
                        .as_i64()
                        .ok_or_else(|| Fault::invalid("expected_rev required"))?,
                    args["expected_change_seq"]
                        .as_i64()
                        .ok_or_else(|| Fault::invalid("expected_change_seq required"))?,
                    required(&args, "dispatch_id")?,
                    required(&args, "call_id")?,
                )
                .await?
        }
        "create" | "reschedule" | "snooze" | "stop" | "stop_execution" | "revise" | "mute"
        | "unmute" => {
            // The store revalidates the live user input inside the write
            // transaction. The model cannot select another message or
            // supply a desktop request key.
            if fields.contains_key("origin_input_seq") || fields.contains_key("request_id") {
                return Err(Fault::invalid(
                    "reminder source and request ID are assigned internally",
                ));
            }
            fields.insert("request_id".into(), json!(format!("commitment:{call_id}")));
            normalize_time(store, &mut args).await?;
            if action == "create" {
                store.create_commitment(args, Some(run)).await?
            } else {
                let id = required(&args, "id")?.to_owned();
                args.as_object_mut().unwrap().remove("id");
                args["action"] = json!(action);
                store.act_on_commitment(&id, args, Some(run)).await?
            }
        }
        _ => return Err(Fault::invalid("unsupported commitment action")),
    };
    // A formatting problem must never turn a committed change into a
    // failed tool result. The exact epoch remains in the receipt.
    let due_local = if let Some(ms) = item["due_at"].as_i64().filter(|ms| *ms > 0) {
        local_clock(store, ms).await.ok().map(|(local, _)| local)
    } else {
        None
    };
    Ok(json!({"ok":true, "action":action, "commitment":item, "due_local":due_local}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_calendar_minutes_round_trip_without_guessing_invalid_times() -> anyhow::Result<()>
    {
        let dir = tempfile::tempdir()?;
        let store = Store::open(dunce::canonicalize(dir.path())?).await?;
        let mut args = json!({"title":"look at A","local_at":"2028-02-29T15:40"});
        normalize_time(&store, &mut args).await?;
        assert!(args.get("local_at").is_none());
        assert_eq!(args["title"], "look at A");
        let ms = args["run_at_ms"].as_i64().unwrap();
        let (actual, offset) = local_clock(&store, ms).await?;
        assert_eq!(actual, "2028-02-29T15:40");
        assert_eq!(args["offset_minutes"], offset);
        for mut invalid in [
            json!({"local_at":"2027-02-29T15:40"}),
            json!({"local_at":"2028-02-29T24:00"}),
            json!({"local_at":"2028-02-29T15:40","delay_minutes":30}),
            json!({"local_at":"2028-02-29T15:40","run_at_ms":ms}),
            json!({"local_at":"2028-02-29T15:40","offset_minutes":offset}),
        ] {
            assert!(
                normalize_time(&store, &mut invalid).await.is_err(),
                "{invalid}"
            );
        }
        Ok(())
    }
}
