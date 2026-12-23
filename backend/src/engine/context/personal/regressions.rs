use super::*;
use crate::store::{Store, Submission, insert_message};
use crate::types::Call;
use serde_json::json;

fn user(text: &str) -> Item {
    Item::User {
        text: text.into(),
        files: vec![],
        injected_prefix: None,
    }
}
#[test]
fn worker_resume_keeps_an_append_only_prefix_and_paired_calls() -> Result<()> {
    let update = |s: &str| Item::Notice { text: s.into() };
    let mut messages = vec![
        row(1, "other", user("prior conversation")),
        row(2, "a", user("supervise")),
        row(3, "a", invocation("c")),
        row(4, "a", update("unrelated notice")),
        row(5, "a", update("first result")),
        row(6, "a", result("c", 30)),
    ];
    let assemble = |messages: &[Message], reports: &[i64], correction: i64| {
        let last = reports.last().copied();
        let mut cleaned = build_clean_recent_window(messages, "a", 4096, 4096, last, vec![], &mut None)?;
        insert_resume_hint(
            &mut cleaned,
            &reports.iter().copied().collect(),
            correction,
            advisory("resume"),
        )?;
        assemble_personal_history(cleaned, vec![], None, false)
    };
    let first = assemble(&messages, &[5], 2)?;
    assert!(matches!(first[0], Item::User { .. }));
    assert!(matches!(first[2], Item::Assistant { .. }));
    assert!(matches!(first[3], Item::Tool { .. }));
    assert!(matches!(&first[5], Item::Notice { text } if text.contains("resume")));
    messages.push(row(7, "a", answer("noted")));
    messages.push(row(8, "a", update("second result")));
    let second = assemble(&messages, &[5, 8], 2)?;
    assert_eq!(json!(first), json!(&second[..first.len()]));
    messages.push(row(9, "a", user("new restriction")));
    messages.push(row(10, "a", update("third result")));
    let third = assemble(&messages, &[5, 8, 10], 9)?;
    assert!(matches!(&third[third.len()-2], Item::Notice { text } if text.contains("resume")));
    assert!(matches!(&third[third.len()-1], Item::Notice { text } if text == "third result"));
    Ok(())
}

#[test]
fn native_recall_only_targets_the_original_visible_input() {
    let history = [user("OrbitMap"), answer("ok"), user("继续"), user("Unrelated")];
    assert_eq!(
        plain_window_query(&history, 1, "继续"),
        Some((2, "OrbitMap".into()))
    );
    assert_eq!(plain_window_query(&history, 1, "Different task"), None);
    assert_eq!(plain_window_query(&history[3..], 1, "继续"), None);
}

fn answer(text: &str) -> Item {
    Item::Assistant {
        text: text.into(),
        calls: vec![],
        provider_items: vec![],
    }
}
fn invocation(id: &str) -> Item {
    Item::Assistant {
        text: String::new(),
        calls: vec![Call {
            id: id.into(),
            name: "read_file".into(),
            arguments: "{}".into(),
        }],
        provider_items: vec![],
    }
}
fn result(id: &str, bytes: usize) -> Item {
    Item::Tool {
        call_id: id.into(),
        name: "read_file".into(),
        output: json!({"ok":true,"text":"x".repeat(bytes)}),
    }
}
fn row(seq: i64, run: &str, item: Item) -> Message {
    Message {
        seq,
        run_id: Some(run.into()),
        item,
        chat_id: "top".into(),
        created_at: seq,
    }
}
fn user_order(items: &[(i64, Item)]) -> Vec<i64> {
    items
        .iter()
        .filter_map(|(s, i)| matches!(i, Item::User { .. }).then_some(*s))
        .collect()
}

#[test]
fn report_recalls_own_task_but_respects_later_cross_run_corrections() {
    let mut m = vec![
        row(1, "a", user("publish A")),
        row(2, "a", answer("waiting")),
        row(3, "b", user("do not publish A")),
        row(4, "b", answer("OK")),
    ];
    for s in 5..35 {
        m.push(row(s, "b", answer("progress")));
    }
    m.push(row(35, "b", user("check project B")));
    m.push(row(
        36,
        "a",
        Item::Notice {
            text: "report".into(),
        },
    ));
    let items = build_clean_recent_window(&m, "a", 24576, 8192, Some(36), vec![], &mut None).unwrap();
    assert_eq!(user_order(&items), [1, 3, 35]);
    assert!(matches!(items.last(), Some((36, Item::Notice { .. }))));
    assert_eq!(recall_query(&m, "a"), Some((1, "publish A".into())));
    assert_eq!(recall_query(&m, "report-only"), None);
    m.push(row(37, "a", user("继续")));
    assert_eq!(recall_query(&m, "a"), Some((37, "publish A".into())));
}

#[test]
fn huge_last_result_and_interleaved_input_do_not_split_exchange_or_discard_edits() {
    let m = vec![
        row(1, "a", user("original")),
        row(2, "a", user("keep staging")),
        row(3, "a", invocation("c")),
        row(4, "b", user("newer restriction")),
        row(5, "a", result("c", 64000)),
    ];
    let items = build_clean_recent_window(&m, "a", 2048, 1024, None, vec![], &mut None).unwrap();
    assert_eq!(user_order(&items), [1, 2, 4]);
    let idx = items.iter().position(|(s, _)| *s == 3).unwrap();
    assert!(
        matches!(&items[idx+1],(5,Item::Tool{call_id,output,..}) if call_id=="c" && output["truncated"]==true && output["message_seq"]==5)
    );
    assert!(group_bytes(&items) <= 3072);
    assert!(build_clean_recent_window(&m, "a", 2048, 25, None, vec![], &mut None).is_err());
}

#[test]
fn quoted_steer_inside_an_exchange_follows_its_complete_results() {
    let m = vec![
        row(1, "a", user("look at A")),
        row(2, "a", invocation("c")),
        row(3, "a", user("change A")),
        row(4, "a", result("c", 64000)),
    ];
    let grouped = build_clean_recent_window(&m, "a", 0, 2048, None, vec![], &mut None).unwrap();
    assert_eq!(
        grouped.iter().map(|(seq, _)| *seq).collect::<Vec<_>>(),
        [1, 2, 4, 3]
    );
    let result =
        assemble_personal_history(grouped, vec![advisory("quoted A")], Some(3), true).unwrap();
    assert!(
        matches!(&result[2],Item::Tool{call_id,output,..} if call_id=="c" && output["truncated"]==true)
    );
    assert!(matches!(&result[3],Item::Notice{text} if text.contains("quoted A")));
    assert!(matches!(&result[4],Item::User{text,..} if text=="change A"));
}

#[test]
fn latest_exchange_has_priority_over_optional_history_and_recall() {
    let messages = vec![
        row(1, "other", user(&"old".repeat(900))),
        row(2, "a", user("look at A")),
        row(3, "a", invocation("c")),
        row(4, "a", result("c", 7200)),
        row(
            5,
            "a",
            Item::Notice {
                text: "report".into(),
            },
        ),
    ];
    let exchange = latest_exchange_bytes(&messages, "a", Some(5));
    assert_eq!(
        exchange,
        item_content_bytes(&messages[2].item) + item_content_bytes(&messages[3].item)
    );
    let mandatory = item_content_bytes(&messages[1].item) + item_content_bytes(&messages[4].item);
    let prior = dialogue_budget(8192, 8192, mandatory, 0, exchange);
    let window =
        build_clean_recent_window(&messages, "a", prior, 8192 - prior, Some(5), vec![], &mut None).unwrap();
    assert!(
        matches!(&window[2], (4, Item::Tool { output, .. }) if output["text"].as_str().unwrap().len() == 7200)
    );
    assert_eq!(window.last().unwrap().0, 5);
}

#[test]
fn newer_user_input_can_borrow_space_from_optional_history() {
    let m = vec![
        row(1, "a", user("publish")),
        row(2, "a", invocation("c")),
        row(3, "a", result("c", 64000)),
        row(
            4,
            "b",
            user(&format!("{} do not publish", "x".repeat(32000))),
        ),
        row(
            5,
            "a",
            Item::Notice {
                text: "report".into(),
            },
        ),
    ];
    let latest = item_content_bytes(&m[3].item);
    let exchange = latest_exchange_bytes(&m, "a", Some(5));
    let prior = dialogue_budget(65536, 65536, 100, latest, exchange);
    assert_eq!(prior, latest);
    let items = build_clean_recent_window(&m, "a", prior, 65536 - prior, Some(5), vec![], &mut None).unwrap();
    assert_eq!(user_order(&items), [1, 4]);
    assert!(items.iter().any(|(s, item)| *s == 4
        && matches!(item, Item::User {text,..} if text.ends_with("do not publish"))));
    assert_eq!(items.last().unwrap().0, 5);
    assert!(group_bytes(&items) <= 65536);
    let prior = dialogue_budget(8192, 8192, 100, latest, exchange);
    assert!(build_clean_recent_window(&m, "a", prior, 8192 - prior, Some(5), vec![], &mut None).is_err());
}

#[test]
fn trace_pressure_advances_in_batches_without_losing_corrections() -> Result<()> {
    let mut trace = vec![row(1, "a", user("initial task"))];
    let mut cut = None;
    let mut previous = Vec::new();
    let mut changes = 0;
    for i in 1..=90 {
        let id = i.to_string();
        trace.push(row(3 * i, "a", invocation(&id)));
        trace.push(row(3 * i + 1, "a", result(&id, 1100)));
        if i == 30 {
            trace.push(row(3 * i + 2, "a", user("do not publish")));
        }
        trace.retain(|m| matches!(m.item, Item::User { .. }) || Some(m.seq) > cut);
        let before = cut;
        let budget = 32_000 + (i % 3) as usize * 251;
        let items = build_clean_recent_window(&trace, "a", 0, budget, None, vec![], &mut cut)?;
        assert!(group_bytes(&items) <= budget);
        assert!(items.iter().any(|(s, _)| *s == 3 * i + 1));
        assert_eq!(user_order(&items), if i < 30 { vec![1] } else { vec![1, 92] });
        if cut == before {
            assert_eq!(json!(previous), json!(&items[..previous.len()]));
        } else {
            assert!(cut > before);
            changes += 1;
        }
        previous = items;
    }
    assert!((1..=16).contains(&changes), "cut advanced {changes} times");
    Ok(())
}

#[test]
fn user_revisions_survive_cumulative_tool_pressure() {
    let mut m = vec![
        row(1, "a", user("original")),
        row(2, "a", user("first change")),
        row(3, "a", user("later change")),
    ];
    for i in 0..24 {
        m.push(row(4 + 2 * i, "a", invocation(&i.to_string())));
        m.push(row(5 + 2 * i, "a", result(&i.to_string(), 32768)));
    }
    let items = build_clean_recent_window(&m, "a", 24576, 620000, None, vec![], &mut None).unwrap();
    assert_eq!(user_order(&items), [1, 2, 3]);
    assert!(items.iter().any(|(s, _)| *s == 51));
    assert!(!items.iter().any(|(s, _)| *s == 4));
    assert!(group_bytes(&items) <= 620000);
}

#[test]
fn prior_pair_is_retained_and_confirmed_answer_is_not_duplicated() {
    let mut m = vec![
        row(1, "old", user("which target?")),
        row(2, "old", answer("test")),
    ];
    for s in 3..39 {
        m.push(row(s, "other", answer("progress")));
    }
    m.extend([
        row(39, "a", user("continue")),
        row(40, "a", invocation("q")),
        row(41, "a", result("q", 10)),
    ]);
    let refs = vec![(41, advisory("do not duplicate"))];
    let items = build_clean_recent_window(&m, "a", 24576, 8192, None, refs, &mut None).unwrap();
    assert_eq!(user_order(&items), [1, 39]);
    assert_eq!(items[1].0, 2);
    assert_eq!(items.iter().filter(|(s, _)| *s == 41).count(), 1);
    assert_eq!(items.len(), 23);
}

#[tokio::test]
async fn independent_pages_survive_300_rows_and_exclude_pending_input() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dunce::canonicalize(dir.path())?).await?;
    store.save_model(None,serde_json::from_value(json!({"spec":{
        "name":"Local fixture","model":"fixture","url":"http://127.0.0.1:9/v1","wire":"responses","efforts":["low"]
    }}))?).await?;
    let submit = |key: &str, text: &str| {
        serde_json::from_value::<Submission>(json!({"request_id":key,"input":{"text":text}}))
            .unwrap()
    };
    let old = store.submit("top", submit("old", "old user")).await?;
    store.apply_inputs(&old).await?;
    let mut db = store.pool.begin().await?;
    insert_message(&mut db, "top", Some(&old.id), &answer("old answer"), 2).await?;
    for _ in 0..80 {
        let mut progress = invocation("progress");
        if let Item::Assistant { text, .. } = &mut progress {
            *text = "still working".into();
        }
        insert_message(&mut db, "top", Some(&old.id), &progress, 3).await?;
    }
    sqlx::query("UPDATE runs SET state='succeeded' WHERE id=?")
        .bind(&old.id)
        .execute(&mut *db)
        .await?;
    db.commit().await?;
    let a = store.submit("top", submit("A", "A task")).await?;
    store.apply_inputs(&a).await?;
    store
        .steer(&a.id, "change", submit("change", "A correction").input)
        .await?;
    store.apply_inputs(&a).await?;
    store
        .steer(&a.id, "pending", submit("pending", "not applied yet").input)
        .await?;
    let mut db = store.pool.begin().await?;
    for i in 0..151 {
        let c = i.to_string();
        insert_message(&mut db, "top", Some(&a.id), &invocation(&c), 10 + i * 2).await?;
        insert_message(&mut db, "top", Some(&a.id), &result(&c, 12), 11 + i * 2).await?;
    }
    db.commit().await?;
    let snap = source::load(&store, &a, 620000, None).await?;
    assert!(snap.cut.is_some());
    let texts: Vec<_> = snap.messages.iter().filter_map(user_text).collect();
    assert_eq!(texts, ["old user", "A task", "A correction"]);
    let mut cut = snap.cut;
    let items = build_clean_recent_window(&snap.messages, &a.id, 24576, 620000, None, vec![], &mut cut)?;
    assert!(matches!(&items[2].1,Item::Assistant{text,..} if text=="old answer"));
    assert_eq!(user_order(&items).len(), 3);
    assert_eq!(
        items
            .iter()
            .filter(|(_, i)| matches!(i, Item::Tool { .. }))
            .count(),
        120
    );
    // The following 30 exchanges fill the freed page without shifting its start.
    let mut db = store.pool.begin().await?;
    for i in 151..181 {
        let c = i.to_string();
        insert_message(&mut db, "top", Some(&a.id), &invocation(&c), 10 + i * 2).await?;
        insert_message(&mut db, "top", Some(&a.id), &result(&c, 12), 11 + i * 2).await?;
    }
    db.commit().await?;
    let more = source::load(&store, &a, 620000, cut).await?;
    assert_eq!(more.cut, cut);
    let after = build_clean_recent_window(&more.messages, &a.id, 24576, 620000, None, vec![], &mut cut)?;
    assert_eq!(json!(items), json!(&after[..items.len()]));
    assert_eq!(after.iter().filter(|(_, i)| matches!(i, Item::Tool { .. })).count(), 150);
    let world = super::super::world_state::WorldStateRegistry::default();
    let mut chat = store.chat("top").await?;
    world.keep_trace_cut(&chat, &a, cut.unwrap()).await;
    assert_eq!(world.trace_cut(&chat, &a).await, cut);
    assert_eq!(world.trace_cut(&chat, &old).await, None);
    let mut switched = a.clone();
    switched.model_id.push_str("-other");
    assert_eq!(world.trace_cut(&chat, &switched).await, None);
    chat.history_revision += 1;
    assert_eq!(world.trace_cut(&chat, &a).await, None);
    world.reset_chat("top").await;
    chat.history_revision -= 1;
    assert_eq!(world.trace_cut(&chat, &a).await, None);
    Ok(())
}
