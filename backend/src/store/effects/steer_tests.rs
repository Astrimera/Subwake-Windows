use super::{CallStart, Store, ToolAccess};
use crate::store::regressions::{assistant, claim, fresh, prompt};
use crate::types::{Call, Item, Run};
use anyhow::Result;
use serde_json::{Value, json};

async fn begin(store: &Store, chat: &str) -> Result<Run> {
    store.submit(chat, prompt("open", "original")).await?;
    let run = claim(store).await?;
    store.apply_inputs(&run).await?;
    Ok(run)
}

async fn steer(store: &Store, run: &Run) -> Result<()> {
    store
        .steer(&run.id, "edit", prompt("ignored", "do not publish").input)
        .await?;
    Ok(())
}

#[tokio::test]
async fn steer_preserves_reads_and_pairs_skipped_calls_before_applying_user() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "top").await?;
    let top = store.chat("top").await?;
    let calls = ["read_chat", "follow_up_chat", "ask_user"]
        .map(|name| Call {
            id: format!("id-{name}"),
            name: name.into(),
            arguments: "{}".into(),
        })
        .to_vec();
    let item = Item::Assistant {
        text: String::new(),
        calls: calls.clone(),
        provider_items: vec![],
    };
    // The correction arrived while the model was producing tool calls.
    steer(&store, &run).await?;
    store.record_reply(&run, &item, &calls, Value::Null).await?;
    let read = store.next_call(&run).await?.unwrap();
    assert!(!store.skip_before_hook(&run, &read, &json!({})).await?);
    let start = store
        .start_call(
            &run,
            &read,
            ToolAccess::Ordinary,
            &top.settings,
            &json!({}),
            false,
        )
        .await?;
    assert!(matches!(start, CallStart::Started));
    store.finish_call(&run, &read, &json!({"ok":true})).await?;
    let dispatch = store.next_call(&run).await?.unwrap();
    assert!(store.skip_before_hook(&run, &dispatch, &json!({})).await?);
    let question = store.next_call(&run).await?.unwrap();
    assert!(
        store
            .ask_if_current(
                &run,
                &question,
                json!({"kind":"question","question":"publish?"})
            )
            .await?
            .is_none()
    );
    assert!(store.approvals(true).await?.is_empty());
    assert!(store.next_call(&run).await?.is_none());
    assert_eq!(
        store.inputs("top", None, 10).await?.last().unwrap().state,
        "pending"
    );
    store.apply_inputs(&run).await?;
    let history = store.messages("top", None, 10).await?;
    assert_eq!(history.len(), 6);
    for (i, call) in calls.iter().enumerate() {
        let Item::Tool {
            call_id, output, ..
        } = &history[2 + i].item
        else {
            panic!("tool result missing");
        };
        assert_eq!(call_id, &call.id);
        assert_eq!(output["ok"], i == 0);
        if i > 0 {
            assert_eq!(output["reason"], "new_user_input");
            assert_eq!(output["skipped"], true);
        }
    }
    assert!(matches!(&history[5].item, Item::User {text,..} if text == "do not publish"));
    Ok(())
}

#[tokio::test]
async fn steer_rechecked_after_hook_and_restart_before_notice() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "top").await?;
    assistant(&store, &run, Some("ask_user")).await?;
    let call = store.next_call(&run).await?.unwrap();
    let args = json!({"mode":"notice", "text":"old plan"});
    assert!(!store.skip_before_hook(&run, &call, &args).await?);
    steer(&store, &run).await?;
    store.recover().await?;
    let resumed = claim(&store).await?;
    let call = store.next_call(&resumed).await?.unwrap();
    let top = store.chat("top").await?;
    let start = store
        .start_call(
            &resumed,
            &call,
            ToolAccess::Ordinary,
            &top.settings,
            &args,
            false,
        )
        .await?;
    assert!(matches!(start, CallStart::Reload));
    assert!(store.next_call(&resumed).await?.is_none());
    let starts: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM events WHERE run_id=? AND kind='tool.started'")
            .bind(&run.id)
            .fetch_one(&store.pool)
            .await?;
    assert_eq!(starts, 0);
    Ok(())
}

#[tokio::test]
async fn steer_prevents_execution_even_after_permission_granted() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "top").await?;
    let top = store.chat("top").await?;
    assistant(&store, &run, Some("create_project")).await?;
    let call = store.next_call(&run).await?.unwrap();
    let args = json!({"title":"initial"});
    let start = store
        .start_call(
            &run,
            &call,
            ToolAccess::Confirm,
            &top.settings,
            &args,
            false,
        )
        .await?;
    assert!(matches!(start, CallStart::NeedsApproval));
    let card = store.approvals(true).await?.remove(0);
    steer(&store, &run).await?;
    store.decide(card["id"].as_str().unwrap(), true).await?;
    let resumed = claim(&store).await?;
    let call = store.next_call(&resumed).await?.unwrap();
    assert!(call.approved);
    let start = store
        .start_call(
            &resumed,
            &call,
            ToolAccess::Confirm,
            &top.settings,
            &args,
            false,
        )
        .await?;
    assert!(matches!(start, CallStart::Reload));
    assert!(store.next_call(&resumed).await?.is_none());
    assert!(store.approvals(true).await?.is_empty());
    let history = store.messages("top", None, 10).await?;
    assert!(
        matches!(&history.last().unwrap().item, Item::Tool {output,..} if output["skipped"] == true)
    );
    Ok(())
}

#[tokio::test]
async fn steer_ignores_reports_rewound_other_runs_and_keeps_real_outcomes() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let run = begin(&store, "top").await?;
    let top = store.chat("top").await?;
    assistant(&store, &run, Some("delegate_task")).await?;
    let call = store.next_call(&run).await?.unwrap();
    let other = store
        .submit("top", prompt("second", "another task"))
        .await?;
    steer(&store, &other).await?;
    let mut tx = store.write().await?;
    let notice = Item::Notice {
        text: "child completed".into(),
    };
    crate::store::inputs::enqueue(
        &mut tx,
        &run,
        "report",
        &serde_json::to_string(&notice)?,
        false,
    )
    .await?;
    let user = Item::from(prompt("old", "removed").input);
    crate::store::inputs::enqueue(&mut tx, &run, "old", &serde_json::to_string(&user)?, true)
        .await?;
    sqlx::query("UPDATE inputs SET rewound=1 WHERE run_id=? AND request_key='old'")
        .bind(&run.id)
        .execute(&mut *tx)
        .await?;
    store.commit(tx).await?;
    let start = store
        .start_call(
            &run,
            &call,
            ToolAccess::Ordinary,
            &top.settings,
            &json!({}),
            false,
        )
        .await?;
    assert!(matches!(start, CallStart::Started));
    steer(&store, &run).await?;
    assert!(
        store
            .skip_before_hook(&run, &call, &json!({}))
            .await
            .is_err()
    );
    store.finish_call(&run, &call, &json!({"ok":true})).await?;
    let history = store.messages("top", None, 10).await?;
    assert_eq!(history.len(), 3);
    assert!(
        matches!(&history.last().unwrap().item, Item::Tool {output,..} if output["ok"] == true)
    );
    Ok(())
}

#[tokio::test]
async fn steer_keeps_non_coordinator_behavior() -> Result<()> {
    let (_temp, store) = fresh().await?;
    let chat = store.create_chat(Default::default()).await?;
    let run = begin(&store, &chat.id).await?;
    assistant(&store, &run, Some("update_plan")).await?;
    let call = store.next_call(&run).await?.unwrap();
    steer(&store, &run).await?;
    let start = store
        .start_call(
            &run,
            &call,
            ToolAccess::Ordinary,
            &chat.settings,
            &json!({}),
            false,
        )
        .await?;
    assert!(matches!(start, CallStart::Started));
    Ok(())
}
