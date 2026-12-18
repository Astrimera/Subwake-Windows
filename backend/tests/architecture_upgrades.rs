mod support;

use anyhow::Result;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use support::{Answer, Backend, Server, array, call, chat_sse, id, stream};

#[tokio::test]
async fn frozen_prefix_preserves_cache_while_emitting_dynamic_memory_delta() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let seen_sys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_msgs: Arc<Mutex<Vec<Vec<Value>>>> = Arc::new(Mutex::new(Vec::new()));
    let step = Arc::new(AtomicUsize::new(0));

    let sys_c = seen_sys.clone();
    let msgs_c = seen_msgs.clone();
    let step_c = step.clone();
    let server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let sys_c = sys_c.clone();
            let msgs_c = msgs_c.clone();
            let step_c = step_c.clone();
            async move {
                let msgs = body["messages"].as_array().cloned().unwrap_or_default();
                let sys = msgs
                    .first()
                    .and_then(|m| m["content"].as_str())
                    .unwrap_or("")
                    .to_owned();
                sys_c.lock().unwrap().push(sys);
                msgs_c.lock().unwrap().push(msgs);
                match step_c.fetch_add(1, Ordering::SeqCst) {
                    0 => chat_sse(call(
                        "mem-1",
                        "long_term_memory",
                        json!({
                            "action": "remember",
                            "key": "cache-test-pref",
                            "kind": "preference",
                            "text": "Always use snake_case in SQL tables."
                        }),
                    )),
                    _ => chat_sse(Answer::Text("Memory saved without breaking prompt prefix.")),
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

    let run = backend
        .post(
            "/chats/top/runs",
            json!({"request_id": "freeze-1", "input": {"text": "Remember our SQL style."}}),
        )
        .await?;
    let done = backend
        .poll(&format!("/runs/{}", id(&run)), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(done["state"], "succeeded");

    let sys_list = seen_sys.lock().unwrap();
    assert_eq!(sys_list.len(), 2);
    // Top-level system instructions MUST remain byte-identical across step 0 and step 1!
    assert_eq!(
        sys_list[0], sys_list[1],
        "top-level system instructions mutated after long_term_memory(remember)!"
    );

    let msg_lists = seen_msgs.lock().unwrap();
    let has_advisory_memory = msg_lists[1].iter().any(|m| {
        m["role"] == "user"
            && m["content"].as_str().is_some_and(|c| {
                c.contains("<reference_context_update authority=\"advisory_only\">")
                    && c.contains("Always use snake_case in SQL tables.")
            })
    });
    assert!(
        has_advisory_memory,
        "step 1 must deliver changed memory via role=user advisory <reference_context_update>: {:?}",
        msg_lists[1]
    );
    let has_developer_memory = msg_lists[1].iter().any(|m| {
        m["role"] == "developer"
            && m["content"]
                .as_str()
                .is_some_and(|c| c.contains("Always use snake_case in SQL tables."))
    });
    assert!(
        !has_developer_memory,
        "memory delta must NEVER be elevated to role=developer: {:?}",
        msg_lists[1]
    );

    backend.stop().await?;
    Ok(())
}

#[tokio::test]
async fn snapshots_turn_diff_rewind_and_chat_fork_end_to_end() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("project");
    std::fs::create_dir_all(&workspace)?;
    std::fs::write(workspace.join("hello.txt"), "line1\nline2\n")?;

    let step = Arc::new(AtomicUsize::new(0));
    let step_c = step.clone();
    let server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(_): Json<Value>| {
            let step_c = step_c.clone();
            async move {
                match step_c.fetch_add(1, Ordering::SeqCst) {
                    0 => {
                        let patch = "\
*** Begin Patch
*** Update File: hello.txt
@@
 line1
-line2
+line2_modified
*** Add File: created.txt
+brand new file
*** End Patch
";
                        chat_sse(call("p1", "apply_patch", json!({"patch": patch})))
                    }
                    2 => chat_sse(call("w2", "write_file", json!({"path":"second.txt","text":"saved despite checkpoint failure"}))),
                    _ => chat_sse(Answer::Text("Updated hello.txt and added created.txt.")),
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
    backend
        .patch(
            "/permissions",
            json!({"write": "allow", "shell": "allow", "mcp": "ask"}),
        )
        .await?;
    let project = backend
        .post(
            "/projects",
            json!({"title": "SnapProj", "root": workspace.to_string_lossy()}),
        )
        .await?;
    let chat = backend
        .post(
            "/chats",
            json!({"title": "Quick Snap", "project_id": id(&project), "mode": "quick"}),
        )
        .await?;
    let chat_id = id(&chat).to_owned();

    let attachment = backend.post(&format!("/chats/{chat_id}/files"),
        json!({"name":"note.txt","data_base64":"bm90ZQ=="})).await?;
    let run = backend
        .post(
            &format!("/chats/{chat_id}/runs"),
            json!({"request_id": "snap-1", "input": {"text": "Edit files", "files":[id(&attachment)]}}),
        )
        .await?;
    let run_id = id(&run).to_owned();
    let done = backend
        .poll(&format!("/runs/{run_id}"), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(done["state"], "succeeded");
    assert_eq!(
        std::fs::read_to_string(workspace.join("hello.txt"))?,
        "line1\nline2_modified\n"
    );
    assert!(workspace.join("created.txt").exists());

    // 1. Verify TurnDiffTracker reports net unified diff across both files.
    let diff = backend.get(&format!("/runs/{run_id}/diff")).await?;
    assert_eq!(array(&diff["files"]).len(), 2, "{diff}");
    assert!(
        diff["unified_diff"]
            .as_str()
            .unwrap_or("")
            .contains("+line2_modified"),
        "{diff}"
    );

    // 2. Verify conversation Fork duplicates history cleanly into a new chat.
    let msgs = backend.get(&format!("/chats/{chat_id}/messages")).await?;
    let first_seq = array(&msgs["messages"])[0]["seq"].as_i64().unwrap();
    let mid_call = array(&msgs["messages"])
        .iter()
        .find(|m| m["item"]["calls"].as_array().is_some_and(|calls| !calls.is_empty()))
        .unwrap()["seq"]
        .as_i64()
        .unwrap();
    let revision = chat["history_revision"].as_i64().unwrap_or(0);
    for (seq, version, error) in [
        (first_seq, revision + 1, "history changed"),
        (mid_call, revision, "split a tool exchange"),
        (i64::MAX, revision, "history changed"),
    ] {
        let err = backend
            .post(
                &format!("/chats/{chat_id}/fork"),
                json!({"at_message_seq":seq, "as_quick":true, "expected_history_revision":version}),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains(error), "{err}");
    }
    let last = array(&msgs["messages"]).last().unwrap()["seq"].clone();
    let complete = backend
        .post(
            &format!("/chats/{chat_id}/fork"),
            json!({"at_message_seq":last,"as_quick":true,"expected_history_revision":revision}),
        )
        .await?;
    assert_eq!(complete["mode"], "quick");
    let full = backend.get(&format!("/chats/{}/messages", id(&complete))).await?;
    assert_eq!(array(&full["messages"]).len(), array(&msgs["messages"]).len());
    backend.post(&format!("/chats/{chat_id}/files"),
        json!({"name":"private-later.txt","data_base64":"bGF0ZXI="})).await?;
    let forked = backend
        .post(
            &format!("/chats/{chat_id}/fork"),
            json!({"at_message_seq": first_seq, "title": "Branch A"}),
        )
        .await?;
    let forked_id = id(&forked).to_owned();
    assert_ne!(forked_id, chat_id);
    let forked_msgs = backend.get(&format!("/chats/{forked_id}/messages")).await?;
    assert_eq!(array(&forked_msgs["messages"]).len(), 1);

    let fork_files = backend.get(&format!("/chats/{forked_id}/files")).await?;
    let fork_files = array(&fork_files["files"]);
    assert_eq!(fork_files.len(), 1);
    let cloned = id(&fork_files[0]);
    assert_ne!(cloned, id(&attachment));
    assert_eq!(forked_msgs["messages"][0]["item"]["files"][0], cloned);
    assert!(fork_files[0]["workspace_path"].is_null());
    let bytes = backend.client.get(format!("{}/files/{cloned}/content", backend.url))
        .bearer_auth(&backend.token).send().await?.error_for_status()?.bytes().await?;
    assert_eq!(&bytes[..], b"note");

    std::fs::write(workspace.join("hello.txt"), "new edits by user")?;
    let conflict = backend.post(&format!("/chats/{chat_id}/rewind"),
        json!({"target_message_seq":first_seq,"mode":"both"})).await.unwrap_err();
    assert!(conflict.to_string().contains("409"), "{conflict}");
    assert_eq!(std::fs::read_to_string(workspace.join("hello.txt"))?, "new edits by user");
    assert!(workspace.join("created.txt").exists());
    std::fs::write(workspace.join("hello.txt"), "line1\nline2_modified\n")?;

    // A user only approved the listed file versions, even if an additional
    // write has no conflict on disk.
    let stale = backend.post(&format!("/chats/{chat_id}/rewind"),
        json!({"target_message_seq":first_seq,"mode":"files","expected_snapshot_seqs":[-1]}))
        .await.unwrap_err();
    assert!(stale.to_string().contains("409"), "{stale}");
    assert!(workspace.join("created.txt").exists());
    assert_eq!(std::fs::read_to_string(workspace.join("hello.txt"))?, "line1\nline2_modified\n");

    // 3. Verify Rewind restores hello.txt, removes created.txt, and trims messages.
    let rewound = backend
        .post(
            &format!("/chats/{chat_id}/rewind"),
            json!({"target_message_seq": first_seq, "mode": "both"}),
        )
        .await?;
    assert_eq!(rewound["ok"], true, "{rewound}");
    assert_eq!(
        std::fs::read_to_string(workspace.join("hello.txt"))?,
        "line1\nline2\n"
    );
    assert!(!workspace.join("created.txt").exists());
    let after_msgs = backend.get(&format!("/chats/{chat_id}/messages")).await?;
    assert_eq!(array(&after_msgs["messages"]).len(), 1);

    // A disk failure after editing reports the missing recovery point while retaining the edit.
    let snapshots = tmp.path().join("data").join("snapshots");
    std::fs::rename(&snapshots, snapshots.with_extension("backup"))?;
    std::fs::write(&snapshots, "blocked storage directory")?;
    let second = backend.post(&format!("/chats/{chat_id}/runs"), json!({"request_id":"snapshot-failure","input":{"text":"Save another file"}})).await?;
    backend.poll(&format!("/runs/{}",id(&second)), |r| r["state"] == "succeeded").await?;
    assert_eq!(std::fs::read_to_string(workspace.join("second.txt"))?, "saved despite checkpoint failure");
    let history = backend.get(&format!("/chats/{chat_id}/messages")).await?;
    assert!(array(&history["messages"]).iter().any(|m| m["item"]["output"]["checkpoint"]["available"] == false), "{history}");

    // Reopen a legacy data directory whose fork copied metadata without blob bytes.
    backend.stop().await?;
    let data = tmp.path().join("data");
    let db = sqlx::SqlitePool::connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(data.join("subwake.sqlite3"))).await?;
    sqlx::query("UPDATE events SET data=json_remove(data,'$.attachments_version') WHERE kind='chat.forked' AND chat_id=?")
        .bind(&forked_id).execute(&db).await?;
    sqlx::query("UPDATE files SET workspace_path='wrong-live-file.svg' WHERE id=?").bind(cloned).execute(&db).await?;
    sqlx::query("INSERT INTO files(id,chat_id,run_id,name,media_type,bytes,sha256,workspace_path,created_at)
        SELECT 'legacy-orphan',?,NULL,name,media_type,bytes,sha256,workspace_path,created_at FROM files WHERE chat_id=? AND name='private-later.txt'")
        .bind(&forked_id).bind(&chat_id).execute(&db).await?;
    db.close().await;
    std::fs::remove_file(data.join("files").join(cloned).join("note.txt"))?;
    let recovered = Backend::start(&data, &tmp.path().join("home")).await?;
    let files = recovered.get(&format!("/chats/{forked_id}/files")).await?;
    assert_eq!(array(&files["files"]).len(), 1);
    assert!(files["files"][0]["workspace_path"].is_null());
    let bytes = recovered.client.get(format!("{}/files/{cloned}/content", recovered.url))
        .bearer_auth(&recovered.token).send().await?.error_for_status()?.bytes().await?;
    assert_eq!(&bytes[..], b"note");
    recovered.stop().await?;
    Ok(())
}

#[tokio::test]
async fn plan_mode_hooks_ssrf_block_and_worktree_isolation_end_to_end() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let workspace = tmp.path().join("repo");
    std::fs::create_dir_all(&workspace)?;
    std::fs::write(workspace.join("README.md"), "# Git Repo\n")?;
    // Initialize a real git repository for worktree isolation testing.
    for args in [
        &["init"][..],
        &["config", "user.email", "test@subwake.local"][..],
        &["config", "user.name", "Subwake Test"][..],
        &["add", "."][..],
        &["commit", "-m", "initial"][..],
    ] {
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(&workspace)
            .status()?;
        assert!(status.success(), "git {:?} failed", args);
    }

    let step = Arc::new(AtomicUsize::new(0));
    let step_c = step.clone();
    let server = Server::start(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let step_c = step_c.clone();
            async move {
                let s = step_c.fetch_add(1, Ordering::SeqCst);
                let msgs = body["messages"].as_array().cloned().unwrap_or_default();
                let sys = msgs
                    .first()
                    .and_then(|m| m["content"].as_str())
                    .unwrap_or("");
                if sys.contains("execution worker") {
                    return chat_sse(Answer::Text("Isolated worktree worker finished."));
                }
                match s {
                    0 => chat_sse(call(
                        "plan-1",
                        "update_plan",
                        json!({
                            "explanation": "Initial plan",
                            "plan": [
                                {"step": "Inspect repo", "status": "in_progress"},
                                {"step": "Implement fix", "status": "pending"}
                            ]
                        }),
                    )),
                    1 => chat_sse(call(
                        "ssrf-1",
                        "web_fetch",
                        json!({"url": "http://127.0.0.1:9/secret"}),
                    )),
                    2 => stream(vec![json!({"choices":[{"index":0,"delta":{"tool_calls":[
                        {"index":0,"id":"hook-1","type":"function","function":{"name":"read_file","arguments":r#"{"path":"README.md"}"#}},
                        {"index":1,"id":"hook-2","type":"function","function":{"name":"read_file","arguments":r#"{"path":"README.md"}"#}},
                        {"index":2,"id":"hook-3","type":"function","function":{"name":"list_files","arguments":"{}"}}
                    ]},"finish_reason":"tool_calls"}]})],true),
                    _ => chat_sse(Answer::Text("Plan mode and hook checks complete.")),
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

    // Register a PreToolUse hook blocking `read_file` with exit code 2.
    #[cfg(windows)]
    let block_cmd = "[Console]::Error.WriteLine('read_file blocked by test hook'); exit 2";
    #[cfg(unix)]
    let block_cmd = "echo read_file blocked by test hook >&2; exit 2";
    #[cfg(windows)]
    let post_cmd = r#"Write-Output '{"additionalContext":"parallel audit fixture"}'"#;
    #[cfg(unix)]
    let post_cmd = r#"echo '{"additionalContext":"parallel audit fixture"}'"#;
    let saved_hooks = backend
        .put(
            "/hooks",
            json!({
                "rules": [{
                    "event": "PreToolUse",
                    "matcher": "read_file",
                    "command": block_cmd,
                    "timeout_seconds": 10,
                    "enabled": true
                }, {"event":"PostToolUse","matcher":"list_files","command":post_cmd}]
            }),
        )
        .await?;
    assert_eq!(array(&saved_hooks["rules"]).len(), 2);

    let project = backend
        .post(
            "/projects",
            json!({"title": "GitProj", "root": workspace.to_string_lossy()}),
        )
        .await?;
    let project_id = id(&project).to_owned();

    // Create a Quick chat in Plan Mode.
    let chat = backend
        .post(
            "/chats",
            json!({
                "title": "Plan Session",
                "project_id": project_id,
                "mode": "quick",
                "settings": {"collaboration_mode": "plan"}
            }),
        )
        .await?;
    let chat_id = id(&chat).to_owned();

    let run = backend
        .post(
            &format!("/chats/{chat_id}/runs"),
            json!({"request_id": "plan-run", "input": {"text": "Make a plan"}}),
        )
        .await?;
    let done = backend
        .poll(&format!("/runs/{}", id(&run)), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(done["state"], "succeeded");

    // Verify `update_plan` persisted to GET /chats/{id}/plan.
    let plan = backend.get(&format!("/chats/{chat_id}/plan")).await?;
    assert_eq!(array(&plan["plan"]["items"]).len(), 2, "{plan}");

    // Verify `web_fetch` blocked localhost SSRF and PreToolUse hook blocked `read_file`.
    let msgs = backend.get(&format!("/chats/{chat_id}/messages")).await?;
    let msgs_str = serde_json::to_string(&msgs)?;
    assert!(
        msgs_str.contains("localhost") || msgs_str.contains("private"),
        "expected SSRF error in messages: {msgs_str}"
    );
    assert!(
        msgs_str.matches("read_file blocked by test hook").count() == 2 && msgs_str.contains("parallel audit fixture"),
        "expected PreToolUse hook block in messages: {msgs_str}"
    );

    // Verify Git Worktree isolation via task delegation.
    let manager = backend
        .post("/chats", json!({"title": "Manager", "project_id": project_id}))
        .await?;
    let task = backend
        .post(
            &format!("/chats/{}/tasks", id(&manager)),
            json!({
                "request_id": "wt-task-1",
                "title": "Worktree worker",
                "brief": "Run isolated work",
                "project_id": project_id,
                "isolation": "worktree"
            }),
        )
        .await?;
    let task_id = id(&task).to_owned();
    let wt_info = backend.get(&format!("/tasks/{task_id}/worktree")).await?;
    let wt_path = wt_info["worktree"]["worktree"]["worktree_path"]
        .as_str()
        .expect("worktree_path should be created");
    assert!(std::path::Path::new(wt_path).is_dir(), "worktree dir missing: {wt_path}");

    let _ = backend
        .poll(&format!("/tasks/{task_id}"), |t| {
            matches!(t["task"]["state"].as_str(), Some("review" | "completed" | "failed"))
        })
        .await?;
    let target_chat = task["target_chat_id"].as_str().unwrap();
    let active_path = format!("/chats/{target_chat}?include_workspace=true");
    let active_checkout = backend.get(&active_path).await?;
    assert_eq!(active_checkout["workspace"]["task_id"], task_id);
    assert_eq!(active_checkout["workspace"]["path"], wt_path);
    let register = format!("/chats/{target_chat}/workspace-file");
    let db = sqlx::SqlitePool::connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(tmp.path().join("data/subwake.sqlite3"))).await?;
    sqlx::query("UPDATE projects SET workspace_trusted=0 WHERE id=?").bind(&project_id).execute(&db).await?;
    let untrusted = backend.post(&register, json!({"path":"README.md"})).await.unwrap_err();
    assert!(untrusted.to_string().contains("409"), "{untrusted}");
    sqlx::query("UPDATE projects SET workspace_trusted=1 WHERE id=?").bind(&project_id).execute(&db).await?;
    db.close().await;
    let displaced = std::path::Path::new(wt_path).with_extension("displaced");
    std::fs::rename(wt_path, &displaced)?;
    assert!(backend.get(&active_path).await.is_err());
    let unavailable = backend.post(&register, json!({"path":"README.md"})).await.unwrap_err();
    assert!(unavailable.to_string().contains("409"), "{unavailable}");
    std::fs::rename(&displaced, wt_path)?;

    let pending = std::path::Path::new(wt_path).join("uncommitted.txt");
    std::fs::write(&pending, "keep my changes")?;
    let info = backend.get(&format!("/tasks/{task_id}/worktree")).await?;
    assert_eq!(info["worktree"]["git"]["dirty_files"], 1);
    assert_eq!(info["worktree"]["git"]["ignored_files"], 0);
    assert_eq!(info["worktree"]["git"]["branch"], wt_info["worktree"]["worktree"]["branch_name"]);
    let declined = backend.post(&format!("/tasks/{task_id}/worktree/cleanup"),
        json!({"delete_branch":true})).await.unwrap_err();
    assert!(declined.to_string().contains("409"), "{declined}");
    assert_eq!(std::fs::read_to_string(&pending)?, "keep my changes");
    let git = |dir: &std::path::Path, args: &[&str]| -> Result<()> {
        assert!(std::process::Command::new("git").current_dir(dir).args(args).status()?.success());
        Ok(())
    };
    git(std::path::Path::new(wt_path), &["add","uncommitted.txt"])?;
    git(std::path::Path::new(wt_path), &["commit","-m","worker result"])?;
    let unmerged = backend.post(&format!("/tasks/{task_id}/worktree/cleanup"),
        json!({"delete_branch":true})).await.unwrap_err();
    assert!(unmerged.to_string().contains("409"), "{unmerged}");
    assert!(pending.is_file());
    let branch = wt_info["worktree"]["worktree"]["branch_name"].as_str().unwrap();
    git(&workspace, &["merge","--ff-only",branch])?;
    let cleaned = backend
        .post(
            &format!("/tasks/{task_id}/worktree/cleanup"),
            json!({"delete_branch": true}),
        )
        .await?;
    assert_eq!(cleaned["ok"], true, "{cleaned}");
    let closed_view = backend.get(&active_path).await?;
    assert_eq!(closed_view["workspace"]["state"], "cleaned");
    assert!(closed_view["workspace"].get("path").is_none());
    let closed = backend.post(&register, json!({"path":"README.md"})).await.unwrap_err();
    assert!(closed.to_string().contains("409"), "{closed}");

    backend.stop().await?;
    Ok(())
}
