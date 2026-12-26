//! Offline replay of scripted decisions. Model interpretation is out of scope.
//! Only a disposable Store exists here. No background service, notification
//! transport, model client or real scheduler is started.
use crate::store::{
    Store,
    regressions::{assistant, claim, fresh, prompt},
};
use crate::types::{Item, Run, now};
use anyhow::Result;
use serde_json::json;

async fn turn(store: &Store, key: &str, text: &str, files: Vec<String>) -> Result<Run> {
    let mut request = prompt(key, text);
    request.input.files = files;
    store.submit("top", request).await?;
    let run = claim(store).await?;
    store.apply_inputs(&run).await?;
    Ok(run)
}

async fn finish(store: &Store, run: &Run) -> Result<()> {
    assistant(store, run, None).await?;
    assert!(store.finish_answer(run).await?);
    Ok(())
}

async fn activity(store: &Store) -> Result<(i64, i64, i64, i64)> {
    Ok(sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM runs), (SELECT COUNT(*) FROM messages),
                (SELECT COUNT(*) FROM agent_notices), (SELECT COUNT(*) FROM qq_bridge_outgoing)",
    )
    .fetch_one(&store.pool)
    .await?)
}

// Two jobs refer to identically named attachments. Each check must use the
// exact object supplied on that job's own input, regardless of report order.
async fn track(
    store: &Store,
    project: &str,
    report_version: &str,
    first: i64,
) -> Result<(String, Vec<String>)> {
    let mut files = vec![];
    for (name, version) in [("desktop.json", "v2"), ("report.json", report_version)] {
        let body = serde_json::to_vec(&json!({"version":version}))?;
        files.push(
            store
                .store_file("top", None, name.into(), None, body)
                .await?
                .id,
        );
    }
    let title = format!("核对{project}版本");
    let run = turn(
        store,
        project,
        &format!("{title}，十分钟后查桌面包，再过一分钟查报告，只有不一致时才提醒。"),
        files.clone(),
    )
    .await?;
    let mut entry = store
        .create_commitment(
            json!({
                "kind":"work", "request_id":project, "title":title, "criteria":"版本一致",
                "required":["desktop","report"], "criteria_mode":"same_version",
                "valid_until":first+180_000, "notify_policy":"exceptions"
            }),
            Some(&run),
        )
        .await?;
    for (n, slot) in ["desktop", "report"].iter().enumerate() {
        let receipt = store
            .schedule_work_recheck(
                &run,
                &format!("{project}-{slot}"),
                json!({
                    "reason":"核对指定清单", "run_at_ms":first+60_000*n as i64,
                    "commitment":{"cid":entry["id"], "bound_rev":entry["rev"],
                        "change_seq":entry["change_seq"], "dispatch_id":slot, "file_id":files[n]}
                }),
            )
            .await?;
        entry["change_seq"] = receipt["change_seq"].clone();
    }
    finish(store, &run).await?;
    Ok((entry["id"].as_str().unwrap().to_owned(), files))
}

#[derive(Debug, Default, PartialEq)]
struct Errors {
    wrong_binding: usize,
    missed: usize,
    duplicate: usize,
    unexpected: usize,
}

#[tokio::test]
async fn isolated_replay_disambiguates_and_delivers_only_expected_changes() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let first = now() + 600_000;
    let second = first + 60_000;
    let mut errors = Errors::default();
    let run = turn(
        &store,
        "two",
        "十分钟后和十一分钟后各提醒我一次看周报，第二次不要弹窗。",
        vec![],
    )
    .await?;
    let mut reminders = vec![];
    for (part, at) in [(1, first), (2, second)] {
        let args = json!({"request_id":format!("slot-{part}"),"part_key":part,
            "title":"周报","run_at_ms":at});
        let entry = store.create_commitment(args.clone(), Some(&run)).await?;
        assert_eq!(store.create_commitment(args, Some(&run)).await?, entry);
        reminders.push(entry["id"].as_str().unwrap().to_owned());
    }
    finish(&store, &run).await?;
    assert_ne!(reminders[0], reminders[1]);
    let second_card = store.commitment(&reminders[1]).await?;
    store
        .act_on_commitment(
            &reminders[1],
            json!({
                "request_id":"mute", "action":"mute", "expected_rev":second_card["rev"],
                "expected_change_seq":second_card["change_seq"]
            }),
            None,
        )
        .await?;

    let ambiguous = turn(&store, "unknown", "把周报停了", vec![]).await?;
    let focus = store.coordinator_focus(&ambiguous).await?.unwrap();
    assert!(focus.detail.is_none());
    assert!(matches!(focus.index,Some(Item::Notice{text}) if text.contains("\"ambiguous\":true")));
    for cid in &reminders {
        let current = store.commitment(cid).await?;
        let guess = json!({
            "request_id":format!("guess-{cid}"),"action":"stop","expected_rev":current["rev"],
            "expected_change_seq":current["change_seq"]
        });
        let guessed = store.act_on_commitment(cid, guess, Some(&ambiguous)).await;
        assert_eq!(guessed.unwrap_err().code, "conflict");
        errors.wrong_binding += usize::from(store.commitment(cid).await? != current);
    }
    finish(&store, &ambiguous).await?;
    let (quiet, quiet_files) = track(&store, "甲项目", "v2", first).await?;
    let (alert, alert_files) = track(&store, "乙项目", "v1", first).await?;
    assert_eq!(
        store.commitments("all", 10, 0).await?["commitments"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
    let baseline = activity(&store).await?;
    assert_eq!(baseline, (4, 8, 0, 0));

    // Include a clock rollback and a polling burst. Count new deliveries
    // using the durable cross-item cursor, never a per-item revision.
    let mut cursor = 0;
    let mut seen = std::collections::HashSet::new();
    for ts in [first - 1, first, first - 1, second]
        .into_iter()
        .chain([second; 10])
    {
        for timer in store.due_followups(ts).await? {
            store.fire_followup(timer.clone(), ts).await?;
            store.fire_followup(timer, ts).await?;
        }
        store.poll_work_rechecks(ts).await?;
        let page = store.commitment_deliveries(cursor, 10).await?;
        for card in page["deliveries"].as_array().unwrap() {
            cursor = card["seq"].as_i64().unwrap();
            let cid = card["cid"].as_str().unwrap();
            errors.duplicate += usize::from(!seen.insert(cid.to_owned()));
            let expected = if cid == reminders[0] {
                (first, true)
            } else if cid == reminders[1] {
                (second, false)
            } else if cid == alert {
                errors.wrong_binding += usize::from(card["payload"]["outcome"] != "mismatch");
                (second, true)
            } else {
                errors.unexpected += 1;
                continue;
            };
            errors.wrong_binding += usize::from(ts != expected.0);
            let seq = card["change_seq"].as_i64().unwrap();
            for attempt in 0..2 {
                let claimed = store.claim_commitment_popup(cid, seq).await?["claimed"] == true;
                let wanted = expected.1 && attempt == 0;
                errors.unexpected += usize::from(claimed && !wanted);
                errors.missed += usize::from(!claimed && wanted);
            }
        }
        if ts == first {
            for cid in [&quiet, &alert] {
                assert_eq!(store.commitment(cid).await?["state"], "waiting");
            }
        }
    }
    errors.missed += reminders
        .iter()
        .chain([&alert])
        .filter(|cid| !seen.contains(*cid))
        .count();
    for (cid, files, state) in [
        (&quiet, quiet_files, "done"),
        (&alert, alert_files, "needs_user"),
    ] {
        let detail = store.commitment(cid).await?;
        assert_eq!(detail["state"], state);
        for (i, file) in files.iter().enumerate() {
            errors.wrong_binding +=
                usize::from(detail["dispatches"][i]["evidence_id"] != file.as_str());
        }
    }
    assert_eq!(errors, Errors::default());
    // Only the unmuted reminder posts to the coordinator. No model or IM work.
    assert_eq!(activity(&store).await?, (baseline.0, baseline.1 + 1, baseline.2, baseline.3));
    Ok(())
}
