mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::{
    collections::{HashSet, VecDeque},
    sync::{Arc, Mutex},
};
use support::{Answer, Backend, Server, array, call, chat_sse, id, last_chat_tool};

const TITLE: &str = "星图周报";
const QUESTION: &str = "星图周报进度怎样？";
const INDEX: &str = "[commitment_index]";
const FOCUS: &str = "[commitment_focus]";

#[derive(Default)]
struct Script {
    replies: VecDeque<Answer>,
    requests: Vec<Value>,
}

async fn turn(
    backend: &Backend,
    model: &str,
    script: &Mutex<Script>,
    request: &str,
    input: Value,
    replies: impl IntoIterator<Item = Answer>,
) -> Result<Vec<Value>> {
    script.lock().unwrap().replies.extend(replies);
    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id":request,"model_id":model,"input":input}),
        )
        .await?;
    let result = backend
        .poll(&format!("/runs/{}", id(&run)), |r| {
            matches!(
                r["state"].as_str(),
                Some("succeeded" | "failed" | "cancelled" | "waiting_approval")
            )
        })
        .await?;
    assert_eq!(result["state"], "succeeded", "{result}");
    let mut script = script.lock().unwrap();
    assert!(script.replies.is_empty());
    Ok(std::mem::take(&mut script.requests))
}

fn index(request: &Value) -> Value {
    let messages = array(&request["messages"]);
    let trigger = messages
        .iter()
        .rposition(|m| m["content"] == QUESTION)
        .expect("current question");
    let mut refs = messages.iter().enumerate().filter_map(|(i, m)| {
        let (_, data) = m["content"].as_str()?.split_once(INDEX)?;
        assert_eq!(m["role"], "user");
        assert!(
            m["content"]
                .as_str()
                .unwrap()
                .starts_with("<reference_context_update")
        );
        assert!(i < trigger);
        assert!(messages[i + 1..trigger].iter().all(|m| {
            m["content"]
                .as_str()
                .is_some_and(|s| s.starts_with("<reference_context_update"))
        }));
        let line = data.trim_start().lines().next().unwrap();
        assert!(line.len() <= 1024, "commitment index exceeded 1 KiB");
        Some(serde_json::from_str::<Value>(line).unwrap())
    });
    let result = refs
        .next()
        .expect("missing commitment index at the trigger");
    assert!(refs.next().is_none());
    result
}

#[tokio::test]
async fn coordinator_matches_before_limiting_and_does_not_guess_between_namesakes() -> Result<()> {
    let script = Arc::new(Mutex::new(Script::default()));
    let captured = script.clone();
    let provider = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let captured = captured.clone();
            async move {
                let mut script = captured.lock().unwrap();
                script.requests.push(body);
                chat_sse(script.replies.pop_front().unwrap_or(Answer::Text("收到。")))
            }
        }),
    ))
    .await?;
    let temp = tempfile::tempdir()?;
    let backend = Backend::start(&temp.path().join("data"), &temp.path().join("home")).await?;
    backend
        .put("/summary-settings", json!({"automatic":false}))
        .await?;
    backend
        .put("/memory/dream-settings", json!({"enabled":false}))
        .await?;
    backend
        .put(
            "/agent-architecture",
            json!({"architecture":"codex","compact_after_tokens":32768,"retain_recent_tokens":8192}),
        )
        .await?;
    let model = backend
        .add_model(&provider.url, "coordinator", "chat_completions")
        .await?;
    turn(
        &backend,
        &model,
        &script,
        "origin",
        json!({"text":"一小时后提醒我处理清单中的各项工作。"}),
        [],
    )
    .await?;
    let input = backend.get("/chats/top/inputs").await?["inputs"][0]["seq"].clone();
    let reminder = |part: u32, title: &str| {
        backend.post(
            "/commitments",
            json!({
                "request_id":format!("create-{part}"), "origin_input_seq":input,
                "part_key":part, "title":title,"delay_minutes":90 - part
            }),
        )
    };
    let first = reminder(1, TITLE).await?;
    let cid = id(&first);
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    for i in 2..=9 {
        reminder(i, &format!("购买咖啡豆-{i}")).await?;
    }
    let page = backend.get("/commitments?filter=active&limit=5").await?;
    assert_eq!(array(&page["commitments"]).len(), 5);
    assert!(array(&page["commitments"]).iter().all(|c| id(c) != cid));

    let requests = turn(
        &backend,
        &model,
        &script,
        "unique",
        json!({"text":QUESTION}),
        [
            call("clock-a", "manage_commitment", json!({"action":"time"})),
            call(
                "inspect",
                "manage_commitment",
                json!({"action":"get","id":cid}),
            ),
            call("clock-b", "manage_commitment", json!({"action":"time"})),
        ],
    )
    .await?;
    assert_eq!(requests.len(), 4);
    let found = index(&requests[0]);
    assert_eq!(found["ambiguous"], false);
    assert_eq!(found["total"], 1);
    assert_eq!(found["matches"][0]["title"], TITLE);
    assert_eq!(found["matches"][0]["cid"], cid);
    let initial = requests[0]["messages"].to_string();
    assert!(initial.contains(FOCUS));
    assert!(!initial.contains("购买咖啡豆"));
    for (pair, expected) in requests.windows(2).zip(["clock-a", "inspect", "clock-b"]) {
        let prefix = array(&pair[0]["messages"]);
        let next = array(&pair[1]["messages"]);
        assert_eq!(pair[0]["tools"], pair[1]["tools"]);
        assert!(next.starts_with(prefix), "prefix changed after {expected}");
        assert_eq!(next.len(), prefix.len() + 2);
        assert_eq!(next[prefix.len()]["tool_calls"][0]["id"], expected);
        let (tool, output) = last_chat_tool(&pair[1]).expect("tool result");
        assert_eq!(tool, expected);
        assert_eq!(output["ok"], true, "{output}");
    }

    let mut ids = HashSet::from([cid.to_owned()]);
    for i in 10..=15 {
        ids.insert(id(&reminder(i, TITLE).await?).to_owned());
    }
    let repeated = turn(
        &backend,
        &model,
        &script,
        "namesakes",
        json!({"text":QUESTION}),
        [],
    )
    .await?;
    let ambiguous = index(&repeated[0]);
    assert_eq!(ambiguous["ambiguous"], true);
    assert_eq!(ambiguous["total"], 7);
    let candidates = array(&ambiguous["matches"]);
    assert!((2..=5).contains(&candidates.len()));
    for row in candidates {
        assert_eq!(row["title"], TITLE);
        assert!(
            ids.remove(row["cid"].as_str().unwrap()),
            "duplicate or unrelated match"
        );
    }
    assert!(!repeated[0]["messages"].to_string().contains(FOCUS));

    // A plausible guessed ID and current version still do not identify which
    // namesake the user intended. A subsequent explicit card reply does.
    let stop = |call_id| {
        call(
            call_id,
            "manage_commitment",
            json!({
                "action":"stop","id":cid,"expected_rev":first["rev"],"expected_change_seq":first["change_seq"]
            }),
        )
    };
    let guessed = turn(
        &backend,
        &model,
        &script,
        "guess",
        json!({"text":"把星图周报的提醒停掉。"}),
        [stop("guess-stop")],
    )
    .await?;
    assert_eq!(last_chat_tool(&guessed[1]).unwrap().1["ok"], false);
    let detail = format!("/commitments/{cid}");
    assert_eq!(backend.get(&detail).await?["state"], "waiting");
    let quoted = turn(
        &backend,
        &model,
        &script,
        "quoted",
        json!({
            "text":"把星图周报的提醒停掉。",
            "commitment_ref":{"cid":cid, "bound_rev":first["rev"],"change_seq":first["change_seq"]}
        }),
        [stop("selected-stop")],
    )
    .await?;
    assert_eq!(last_chat_tool(&quoted[1]).unwrap().1["ok"], true);
    assert_eq!(backend.get(&detail).await?["state"], "closed");

    let other = turn(
        &backend,
        &model,
        &script,
        "elsewhere",
        json!({"text":"月食是怎样形成的？"}),
        [],
    )
    .await?;
    for data in [
        &other[0]["messages"],
        &backend.get("/chats/top/messages").await?["messages"],
    ] {
        let transcript = data.to_string();
        for marker in [INDEX, FOCUS, "[commitment_ref]"] {
            assert!(!transcript.contains(marker), "transient {marker} leaked");
        }
    }
    backend.stop().await
}
