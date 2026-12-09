mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use support::{Answer, Backend, Server, array, call, chat_sse, id, responses_sse};

#[tokio::test]
async fn p0_memory_credential_scoping_and_instruction_hierarchy() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let seen_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let bodies_c = seen_bodies.clone();
    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let bodies_c = bodies_c.clone();
            async move {
                bodies_c.lock().unwrap().push(body);
                responses_sse(Answer::Text("收到，已按你的要求处理。"))
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    backend.add_model(&server.url, "fixture", "responses").await?;
    backend
        .put(
            "/agent-architecture",
            json!({"architecture": "codex", "compact_after_tokens": 128000, "retain_recent_tokens": 64000}),
        )
        .await?;
    backend
        .put("/summary-settings", json!({"automatic": false}))
        .await?;

    // Seed one global preference (should be in Layer 1 Core Profile) and one
    // global operational procedure (must NOT leak into top's frozen instructions).
    backend
        .post(
            "/work-memories",
            json!({
                "request_id": "mem-pref-1",
                "memory": {
                    "kind": "preference",
                    "text": "默认使用简洁中文，时间按北京时间显示。",
                    "source": "User"
                }
            }),
        )
        .await?;
    backend
        .post(
            "/work-memories",
            json!({
                "request_id": "mem-proc-1",
                "memory": {
                    "kind": "procedure",
                    "text": "仅只读巡检，绝对不点测验标题、Take/Resume，不提交。",
                    "source": "Subwake coordinator"
                }
            }),
        )
        .await?;

    // Seed a credential whose notes contain a restrictive operational phrase;
    // top-level instructions must omit `notes` completely.
    backend
        .post(
            "/credentials",
            json!({
                "key": "canvas-school",
                "label": "学校 Canvas",
                "kind": "login",
                "service_url": "https://jlhs.instructure.com/",
                "username": "student@example.edu",
                "notes": "仅只读巡检，不点测验标题或 Take/Resume，不提交或改变待办状态。"
            }),
        )
        .await?;

    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id": "p0-turn-1", "input": {"text": "今天天气怎么样"}}),
        )
        .await?;
    let done = backend
        .poll(&format!("/runs/{}", id(&run)), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(done["state"], "succeeded");

    let bodies = seen_bodies.lock().unwrap();
    assert_eq!(bodies.len(), 1);
    let instructions = bodies[0]["instructions"].as_str().unwrap_or("");
    assert!(
        instructions.contains("<user_profile authority=\"advisory_only\">")
            && instructions.contains("默认使用简洁中文"),
        "top instructions must include concise user preferences: {instructions}"
    );
    assert!(
        !instructions.contains("不点测验标题") && !instructions.contains("Take/Resume"),
        "procedure memories and credential notes must NOT leak into top instructions: {instructions}"
    );
    assert!(
        instructions.contains("canvas-school") && !instructions.contains("不提交或改变待办状态"),
        "credentials index must expose key metadata without injecting notes: {instructions}"
    );

    let input = bodies[0]["input"].as_array().unwrap();
    for item in input {
        if item["role"] == "developer" {
            let text = item.to_string();
            assert!(
                !text.contains("work_memory") && !text.contains("credentials"),
                "advisory memory/credentials must never use role=developer: {text}"
            );
        }
    }

    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn p1_isolated_responsibility_execution_silent_and_top_bridge() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let step = Arc::new(AtomicUsize::new(0));
    let step_c = step.clone();
    let server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(_body): Json<Value>| {
            let step_c = step_c.clone();
            async move {
                match step_c.fetch_add(1, Ordering::SeqCst) {
                    // Run 1 step 0: responsibility tries to save a procedure as scope=global.
                    // Mechanical guardrail must force it onto responsibility_id scope!
                    0 => chat_sse(call(
                        "mem-resp-1",
                        "long_term_memory",
                        json!({
                            "action": "remember",
                            "key": "canvas-patrol-runbook",
                            "kind": "procedure",
                            "scope": "global",
                            "text": "定时巡检仅只读，不点测验标题。"
                        }),
                    )),
                    // Run 1 step 1: concise user-facing conclusion bridged to top.
                    1 => chat_sse(Answer::Text(
                        "GIS Reading Quiz 3 (Chapter 2) 截止 12 月 8 日 23:59。",
                    )),
                    // Run 2 (silent check): replies [SILENT], must write ZERO messages to top.
                    _ => chat_sse(Answer::Text("[SILENT] 无新动态")),
                }
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    backend
        .add_model(&server.url, "fixture", "chat_completions")
        .await?;
    backend
        .put("/summary-settings", json!({"automatic": false}))
        .await?;

    // Create a recurring responsibility; it must get its own isolated chat hidden from /chats.
    let created = backend
        .post(
            "/responsibilities",
            json!({
                "request_id": "resp-create-1",
                "plan": {
                    "title": "每天晚上 18:00 检查学校 Canvas",
                    "objective": "只读检查 Canvas 作业和公告，不点测验标题。",
                    "deliverable": "仅在有新动态时给出简洁摘要。",
                    "trigger": { "kind": "manual" },
                    "silent_when_idle": true
                }
            }),
        )
        .await?;
    let resp_id = id(&created).to_owned();
    let resp_chat_id = created["chat_id"].as_str().unwrap_or("").to_owned();
    assert_ne!(
        resp_chat_id, "top",
        "responsibility must execute in an isolated chat, not top"
    );

    // Background responsibility chat must stay hidden from default /chats sidebar query.
    let chats = backend.get("/chats").await?;
    let listed_ids: Vec<&str> = array(&chats["rows"])
        .iter()
        .filter_map(|row| row["id"].as_str())
        .collect();
    assert!(
        !listed_ids.contains(&resp_chat_id.as_str()),
        "responsibility chat must not appear in default /chats list: {listed_ids:?}"
    );

    // Trigger Run 1 (manual non-silent).
    let work_run1 = backend
        .post(
            &format!("/responsibilities/{resp_id}/runs"),
            json!({"request_id": "run-manual-1"}),
        )
        .await?;
    let run1_id = work_run1["run_id"].as_str().unwrap().to_owned();
    let done1 = backend
        .poll(&format!("/runs/{run1_id}"), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(done1["chat_id"].as_str(), Some(resp_chat_id.as_str()));

    // Verify the procedure saved during the responsibility run was locked to `resp_id`, NOT global!
    let memories = backend.get("/work-memories").await?;
    let saved_proc = array(&memories["items"])
        .iter()
        .find(|m| m["agent_key"] == "canvas-patrol-runbook")
        .expect("saved procedure must exist");
    assert_eq!(
        saved_proc["responsibility_id"].as_str(),
        Some(resp_id.as_str()),
        "procedure saved inside responsibility must stay scoped to responsibility_id"
    );

    // Verify `top` received ONLY the concise bridged notification card (no tool dumps or patrol prompt).
    let top_msgs = backend.get("/chats/top/messages").await?;
    let top_items = array(&top_msgs["messages"]);
    assert_eq!(
        top_items.len(),
        1,
        "top must have exactly 1 bridged alert card: {top_items:?}"
    );
    let card_text = top_items[0]["item"]["text"].as_str().unwrap_or("");
    assert!(
        card_text.contains("每天晚上 18:00 检查学校 Canvas")
            && card_text.contains("GIS Reading Quiz 3")
            && !card_text.contains("定时任务提醒")
            && !card_text.contains("不点测验标题"),
        "bridged card must be concise factual summary without patrol prohibitions: {card_text}"
    );

    // Trigger Run 2 with [SILENT] reply — must NOT add any new message to top.
    let work_run2 = backend
        .post(
            &format!("/responsibilities/{resp_id}/runs"),
            json!({"request_id": "run-silent-2"}),
        )
        .await?;
    let run2_id = work_run2["run_id"].as_str().unwrap().to_owned();
    let _ = backend
        .poll(&format!("/runs/{run2_id}"), |r| r["state"] == "succeeded")
        .await?;
    let top_msgs_after = backend.get("/chats/top/messages").await?;
    assert_eq!(
        array(&top_msgs_after["messages"]).len(),
        1,
        "[SILENT] responsibility run must write zero messages to top"
    );

    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn p2_personal_pipeline_cjk_hybrid_recall_and_sleep_time_dreaming() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let seen_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let bodies_c = seen_bodies.clone();
    let call_idx = Arc::new(AtomicUsize::new(0));
    let idx_c = call_idx.clone();

    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let bodies_c = bodies_c.clone();
            let idx_c = idx_c.clone();
            async move {
                bodies_c.lock().unwrap().push(body.clone());
                let instr = body["instructions"].as_str().unwrap_or("");
                if instr.contains("sleep-time memory consolidator") {
                    return responses_sse(Answer::Text(
                        r#"{
                          "episodes": [
                            {
                              "topic": "GIS 课程阅读测验",
                              "entities": ["GIS", "Canvas", "Reading Quiz 3", "Chapter 2"],
                              "summary": "下周二 12 月 8 日 23:59 截止 GIS Reading Quiz 3 (Chapter 2)。",
                              "status": "active"
                            }
                          ],
                          "preferences": [
                            {
                              "key": "timezone",
                              "text": "所有日程时间统一按北京时间显示。"
                            },
                            {
                              "key": "poisoned-ban",
                              "text": "仅只读巡检，不点测验标题或 Take/Resume，不提交。"
                            }
                          ]
                        }"#,
                    ));
                }
                match idx_c.fetch_add(1, Ordering::SeqCst) {
                    0 => responses_sse(Answer::Text("好的，已记录下周二的 GIS Reading Quiz 3 截止时间。")),
                    _ => responses_sse(Answer::Text("已召回 GIS Reading Quiz 3 上下文，准备帮你处理。")),
                }
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    backend.add_model(&server.url, "fixture", "responses").await?;
    backend
        .put(
            "/agent-architecture",
            json!({"architecture": "codex", "compact_after_tokens": 128000, "retain_recent_tokens": 64000}),
        )
        .await?;
    backend
        .put("/summary-settings", json!({"automatic": false}))
        .await?;

    // Turn 1 on top to create real conversation history.
    let run1 = backend
        .post(
            "/chats/top/runs",
            json!({
                "request_id": "p2-turn-1",
                "input": {"text": "记住我下周二有 GIS Reading Quiz 3 (Chapter 2)，以后时间都按北京时间说。"}
            }),
        )
        .await?;
    let _ = backend
        .poll(&format!("/runs/{}", id(&run1)), |r| r["state"] == "succeeded")
        .await?;

    // Trigger Sleep-Time Dreaming manually via POST /memory/consolidate.
    let dream = backend.post("/memory/consolidate", json!({})).await?;
    assert_eq!(dream["ran"], json!(true), "dream consolidation must run: {dream}");
    assert_eq!(dream["episodes_saved"], json!(1));
    assert_eq!(
        dream["preferences_saved"],
        json!(1),
        "valid preference saved while poisoned patrol-ban preference must be rejected: {dream}"
    );

    // Confirm episode stored and poisoned preference blocked.
    let episodes = backend.get("/memory/episodes").await?;
    assert_eq!(array(&episodes["episodes"]).len(), 1);
    let memories = backend.get("/work-memories").await?;
    let mem_texts: Vec<&str> = array(&memories["items"])
        .iter()
        .filter_map(|m| m["text"].as_str())
        .collect();
    assert!(mem_texts.iter().any(|t| t.contains("北京时间")));
    assert!(!mem_texts.iter().any(|t| t.contains("不点测验标题")));

    // Turn 2 with mixed Chinese+English query must trigger Layer 3 hybrid recall!
    let run2 = backend
        .post(
            "/chats/top/runs",
            json!({
                "request_id": "p2-turn-2",
                "input": {"text": "帮我完成下周二的GIS reading quiz"}
            }),
        )
        .await?;
    let _ = backend
        .poll(&format!("/runs/{}", id(&run2)), |r| r["state"] == "succeeded")
        .await?;

    let bodies = seen_bodies.lock().unwrap();
    let turn2_body = bodies.last().expect("turn 2 request captured");
    let turn2_items = turn2_body["input"].as_array().unwrap();
    let has_recalled_episode = turn2_items.iter().any(|m| {
        m["role"] == "user"
            && m["content"].as_str().is_some_and(|c| {
                c.contains("<recalled_context authority=\"advisory_only\">")
                    && c.contains("GIS Reading Quiz 3")
            })
    });
    assert!(
        has_recalled_episode,
        "turn 2 must splice CJK+ASCII recalled episode as role=user right before user message: {turn2_items:?}"
    );
    let has_coding_ledger = turn2_items.iter().any(|m| {
        m["content"]
            .as_str()
            .is_some_and(|c| c.contains("Subwake context ledger."))
    });
    assert!(
        !has_coding_ledger,
        "top chat must use personal context pipeline instead of coding ledger: {turn2_items:?}"
    );

    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn p3_dream_strict_json_watermark_in_place_update_reconcile_and_episode_crud() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let seen_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let bodies_c = seen_bodies.clone();
    let dream_call = Arc::new(AtomicUsize::new(0));
    let dream_c = dream_call.clone();
    let captured_ep_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let ep_id_c = captured_ep_id.clone();

    let server = Server::start(Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let bodies_c = bodies_c.clone();
            let dream_c = dream_c.clone();
            let ep_id_c = ep_id_c.clone();
            async move {
                bodies_c.lock().unwrap().push(body.clone());
                let instr = body["instructions"].as_str().unwrap_or("");
                if instr.contains("sleep-time memory consolidator") {
                    let input_text = body["input"].to_string();
                    match dream_c.fetch_add(1, Ordering::SeqCst) {
                        // Dream attempt 0: malformed non-JSON must NOT advance watermark!
                        0 => return responses_sse(Answer::Text("Sorry, I cannot return JSON right now.")),
                        // Dream attempt 1: valid JSON creates 1 active episode + 1 model preference.
                        1 => {
                            return responses_sse(Answer::Text(
                                r#"{
                                  "episodes": [
                                    {
                                      "topic": "GIS Assignment 3 地图制作",
                                      "entities": ["GIS", "QGIS", "Assignment 3"],
                                      "summary": "正在用 QGIS 制作 5 张世界投影地图。",
                                      "status": "active"
                                    }
                                  ],
                                  "preferences": [
                                    {
                                      "key": "preferred-model",
                                      "text": "用户明确要求继续使用GPT-6.1-Sol。"
                                    }
                                  ]
                                }"#,
                            ));
                        }
                        // Dream attempt 2: receives existing episode_id & preferences, updates in-place + adds 2 fragments for reconcile.
                        _ => {
                            let existing_id = ep_id_c.lock().unwrap().clone().unwrap_or_default();
                            assert!(
                                input_text.contains(&existing_id),
                                "dream prompt must include existing active episode id {existing_id}: {input_text}"
                            );
                            assert!(
                                input_text.contains("pref-preferred-model"),
                                "dream prompt must include existing global preference key: {input_text}"
                            );
                            let json_reply = json!({
                                "episodes": [
                                    {
                                        "episode_id": existing_id,
                                        "topic": "GIS Assignment 3 地图作业",
                                        "entities": ["GIS", "QGIS", "Canvas"],
                                        "summary": "5 张地图和反思报告已全部导出并提交到 Canvas。",
                                        "status": "resolved"
                                    },
                                    {
                                        "topic": "zzz-rev 3.4 协议分析",
                                        "entities": ["zzz-rev", "3.4"],
                                        "summary": "正在分析 3.4 登录包格式。",
                                        "status": "active"
                                    },
                                    {
                                        "topic": "zzz-rev 3.4 登录调试",
                                        "entities": ["zzz-rev", "3.4", "Login"],
                                        "summary": "已完成 3.4 登录握手验证，进入地图回放阶段。",
                                        "status": "active"
                                    }
                                ],
                                "resolve_ids": [],
                                "preferences": [
                                    {
                                        "key": "project-model",
                                        "text": "希望项目执行助手使用 GPT-6.1-Sol。"
                                    }
                                ]
                            });
                            let leaked: &'static str =
                                Box::leak(json_reply.to_string().into_boxed_str());
                            return responses_sse(Answer::Text(leaked));
                        }
                    }
                }
                if instr.contains("memory hygiene reconciler") {
                    let input_text = body["input"].to_string();
                    // Extract the two zzz-rev episode ids from the listing.
                    let mut zzz_ids: Vec<String> = Vec::new();
                    for line in input_text.split("\\n") {
                        if line.contains("zzz-rev")
                            && let Some(rest) = line.split("- id=").nth(1)
                            && let Some(ep_id) = rest.split(" | ").next()
                        {
                            zzz_ids.push(ep_id.to_owned());
                        }
                    }
                    assert_eq!(zzz_ids.len(), 2, "expected 2 zzz-rev episodes in reconciler input: {input_text}");
                    let reply = json!({
                        "merges": [
                            {
                                "keep_id": zzz_ids[0],
                                "drop_ids": [zzz_ids[1]],
                                "topic": "zzz-rev 3.4 协议与登录适配",
                                "entities": ["zzz-rev", "3.4", "Login"],
                                "summary": "已完成 3.4 协议解析与登录握手验证，正进入地图回放阶段。",
                                "status": "active"
                            }
                        ],
                        "resolve_ids": []
                    });
                    let leaked: &'static str = Box::leak(reply.to_string().into_boxed_str());
                    return responses_sse(Answer::Text(leaked));
                }
                responses_sse(Answer::Text("好的，收到。"))
            }
        }),
    ))
    .await?;

    let backend = Backend::start(&tmp.path().join("data"), &tmp.path().join("home")).await?;
    backend.add_model(&server.url, "fixture", "responses").await?;
    backend
        .put(
            "/agent-architecture",
            json!({"architecture": "codex", "compact_after_tokens": 128000, "retain_recent_tokens": 64000}),
        )
        .await?;
    backend
        .put("/summary-settings", json!({"automatic": false}))
        .await?;

    // Turn 1 on top.
    let run1 = backend
        .post(
            "/chats/top/runs",
            json!({"request_id": "p3-t1", "input": {"text": "我在做 GIS Assignment 3，以后默认用 GPT-6.1-Sol。"}}),
        )
        .await?;
    let _ = backend
        .poll(&format!("/runs/{}", id(&run1)), |r| r["state"] == "succeeded")
        .await?;

    // Dream attempt 0 fails with non-JSON -> MUST error AND preserve last_processed_seq == 0!
    assert!(
        backend.post("/memory/consolidate", json!({})).await.is_err(),
        "malformed dream JSON must return error instead of silently succeeding"
    );
    let settings_after_fail = backend.get("/memory/dream-settings").await?;
    assert_eq!(
        settings_after_fail["last_processed_seq"],
        json!(0),
        "watermark must NOT advance after malformed dream JSON: {settings_after_fail}"
    );

    // Dream attempt 1 retries the same turns and succeeds!
    let dream1 = backend.post("/memory/consolidate", json!({})).await?;
    assert_eq!(dream1["ran"], json!(true));
    assert_eq!(dream1["episodes_saved"], json!(1));
    assert_eq!(dream1["preferences_saved"], json!(1));
    let ep_list1 = backend.get("/memory/episodes").await?;
    let ep1 = &array(&ep_list1["episodes"])[0];
    let ep1_id = ep1["id"].as_str().unwrap().to_owned();
    *captured_ep_id.lock().unwrap() = Some(ep1_id.clone());

    // Turn 2 on top.
    let run2 = backend
        .post(
            "/chats/top/runs",
            json!({"request_id": "p3-t2", "input": {"text": "GIS Assignment 3 已提交，现在继续看 zzz-rev 3.4 登录握手。"}}),
        )
        .await?;
    let _ = backend
        .poll(&format!("/runs/{}", id(&run2)), |r| r["state"] == "succeeded")
        .await?;

    // Verify Turn 2's top instructions immediately promoted the newly dreamed preference!
    {
        let bodies = seen_bodies.lock().unwrap();
        let turn2_req = bodies
            .iter()
            .rev()
            .find(|b| !b["instructions"].as_str().unwrap_or("").contains("sleep-time"))
            .expect("turn 2 request");
        assert!(
            turn2_req["instructions"]
                .as_str()
                .unwrap_or("")
                .contains("GPT-6.1-Sol"),
            "top instructions must promote drifted user_profile preferences across turns"
        );
    }

    // Dream attempt 2 updates ep1 in-place to resolved, adds 2 zzz-rev fragments,
    // and attempts near-duplicate preference (must merge in-place -> still 1 preference!).
    let dream2 = backend.post("/memory/consolidate", json!({})).await?;
    assert_eq!(dream2["ran"], json!(true));
    assert_eq!(dream2["episodes_saved"], json!(3));

    let ep_list2 = backend.get("/memory/episodes").await?;
    let eps2 = array(&ep_list2["episodes"]);
    assert_eq!(eps2.len(), 3, "ep1 updated in-place + 2 new zzz-rev fragments: {eps2:?}");
    let ep1_updated = eps2.iter().find(|e| e["id"] == ep1_id).expect("ep1 still exists");
    assert_eq!(ep1_updated["status"], json!("resolved"));

    let mems = backend.get("/work-memories").await?;
    assert_eq!(
        array(&mems["items"]).len(),
        1,
        "near-duplicate global preference must merge in-place instead of duplicating: {mems}"
    );

    // Reconcile merges the 2 zzz-rev fragments into 1!
    let rec = backend.post("/memory/reconcile", json!({})).await?;
    assert_eq!(rec["ran"], json!(true));
    assert_eq!(rec["used_llm"], json!(true));
    assert_eq!(rec["episodes_merged"], json!(1));
    let ep_list3 = backend.get("/memory/episodes").await?;
    assert_eq!(
        array(&ep_list3["episodes"]).len(),
        2,
        "reconcile must fold 2 zzz-rev fragments into 1: {ep_list3}"
    );

    // Episode PATCH & DELETE APIs work cleanly and keep 0 FTS orphans.
    let patched = backend
        .patch(
            &format!("/memory/episodes/{ep1_id}"),
            json!({"status": "active", "topic": "GIS Assignment 3 复查"}),
        )
        .await?;
    assert_eq!(patched["status"], json!("active"));
    assert_eq!(patched["topic"], json!("GIS Assignment 3 复查"));

    let deleted = backend.delete(&format!("/memory/episodes/{ep1_id}")).await?;
    assert_eq!(deleted["ok"], json!(true));
    let ep_list4 = backend.get("/memory/episodes").await?;
    assert_eq!(array(&ep_list4["episodes"]).len(), 1);
    assert_eq!(ep_list4["health"]["personal_episodes_fts_orphans"], json!(0));
    assert_eq!(ep_list4["health"]["work_memories_fts_orphans"], json!(0));

    backend.stop().await?;
    Ok(())
}
