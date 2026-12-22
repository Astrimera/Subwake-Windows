mod support;

use anyhow::Result;
use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use support::{Backend, Server, array};

fn fake_jwt(payload: Value) -> String {
    let hdr = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","typ":"JWT"}"#);
    let body = URL_SAFE_NO_PAD.encode(payload.to_string());
    format!("{hdr}.{body}.sig")
}

#[derive(Default)]
struct MockState {
    expected_challenge: Mutex<Option<String>>,
    refresh_count: Mutex<u32>,
    responses_attempts: Mutex<u32>,
    chatgpt_tiers_seen: Mutex<Vec<Option<String>>>,
    api_tiers_seen: Mutex<Vec<Option<String>>>,
}

#[cfg(windows)]
#[tokio::test]
async fn subscription_refresh_tracks_stable_cli_releases_and_keeps_a_working_catalog() -> Result<()>
{
    use axum::extract::Query;
    use std::collections::HashMap;

    #[derive(Default)]
    struct Catalog {
        npm: Option<&'static str>,
        github: Option<&'static str>,
        empty: bool,
        versions: Vec<String>,
    }

    type Shared = Arc<Mutex<Catalog>>;
    async fn release(
        State(state): State<Shared>,
        axum::extract::Path(source): axum::extract::Path<String>,
        headers: HeaderMap,
    ) -> axum::response::Response {
        assert!(!headers.contains_key(header::AUTHORIZATION));
        assert!(!headers.contains_key("ChatGPT-Account-ID"));
        let state = state.lock().unwrap();
        let version = match source.as_str() {
            "npm" => state
                .npm
                .map(|v| json!({"name":"@openai/codex","version":v})),
            "github" => state
                .github
                .map(|v| json!({"tag_name":format!("rust-v{v}"),"draft":false,"prerelease":false})),
            _ => None,
        };
        match version {
            Some(body) => Json(body).into_response(),
            None => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        }
    }

    async fn models(
        State(state): State<Shared>,
        Query(params): Query<HashMap<String, String>>,
        headers: HeaderMap,
    ) -> Json<Value> {
        let version = &params["client_version"];
        assert_eq!(
            headers[header::USER_AGENT],
            format!("codex_cli_rs/{version}")
        );
        let mut state = state.lock().unwrap();
        state.versions.push(version.clone());
        if state.empty || version == "42.3.0" {
            return Json(json!({"models":[]}));
        }
        let mut models = vec![json!({"slug":"older","base_instructions":"existing instructions"})];
        if version == "42.2.0" {
            models.push(json!({"slug":"gpt-6.3-astra","visibility":"list",
                "context_window":272000, "max_context_window":872000,
                "effective_context_window_percent":95,
                "supported_reasoning_levels":[{"effort":"medium"},{"effort":"ultra"}]}));
        }
        Json(json!({"models":models}))
    }

    let shared = Shared::default();
    shared.lock().unwrap().npm = Some("42.1.0");
    let server = Server::start(
        Router::new()
            .route("/codex-version/{source}", get(release))
            .route("/codex/models", get(models))
            .with_state(shared.clone()),
    )
    .await?;
    let temp = tempfile::tempdir()?;
    let data = temp.path().join("data");
    let home = temp.path().join("home");
    std::fs::create_dir(&home)?;
    let env = [("SUBWAKE_TEST_CHATGPT_API_BASE", server.url.as_str())];
    let backend = Backend::start_with_env(&data, &home, &env).await?;
    std::fs::write(
        home.join("auth.json"),
        serde_json::to_vec(&json!({
            "auth_mode":"chatgpt","tokens":{
                "account_id":"fixture","access_token":fake_jwt(json!({"exp":4102444800_i64})),
                "refresh_token":"fixture"
            }
        }))?,
    )?;
    let imported = backend
        .post("/auth/chatgpt/import-codex", json!({}))
        .await?;
    assert_eq!(imported["models_synced"], 1);
    assert_eq!(shared.lock().unwrap().versions, ["42.1.0"]);
    backend.stop().await?;

    {
        let mut state = shared.lock().unwrap();
        state.npm = Some("42.3.0-alpha.1");
        state.github = Some("42.2.0");
    }
    let backend = Backend::start_with_env(&data, &home, &env).await?;
    let refreshed = backend
        .poll("/models", |v| array(&v["models"]).len() == 2)
        .await?;
    let astra = array(&refreshed["models"])
        .iter()
        .find(|m| m["spec"]["model"] == "gpt-6.3-astra")
        .unwrap();
    assert_eq!(astra["spec"]["efforts"], json!(["medium", "ultra"]));
    assert_eq!(shared.lock().unwrap().versions, ["42.1.0", "42.2.0"]);

    let path = format!("/models/{}", astra["id"].as_str().unwrap());
    assert_eq!(astra["spec"]["context_tokens"], 272000);
    assert_eq!(astra["spec"]["context_policy"]["max_tokens"], 872000);
    let mut spec = astra["spec"].clone();
    spec["context_policy"]["max_tokens"] = json!(9999999);
    assert!(
        backend
            .put(
                &path,
                json!({"spec":spec,"context_selection":{"mode":"custom","tokens":872001}})
            )
            .await
            .is_err()
    );
    let maximum = backend
        .put(
            &path,
            json!({"spec":spec,"context_selection":{"mode":"maximum"}}),
        )
        .await?;
    assert_eq!(maximum["spec"]["context_tokens"], 872000);
    assert_eq!(maximum["spec"]["context_policy"]["max_tokens"], 872000);
    let sync = "/auth/chatgpt/models/sync";
    shared.lock().unwrap().npm = Some("42.3.0");
    let retried = backend.post(sync, json!({})).await?;
    assert_eq!(retried["client_version"], "42.2.0");
    let synced = array(&retried["models"])
        .iter()
        .find(|m| m["id"] == astra["id"])
        .unwrap();
    assert_eq!(synced["spec"]["context_tokens"], 872000);
    let custom = backend
        .put(
            &path,
            json!({"spec":spec,"context_selection":{"mode":"custom","tokens":400000}}),
        )
        .await?;
    assert_eq!(custom["spec"]["context_tokens"], 400000);
    {
        let mut state = shared.lock().unwrap();
        assert_eq!(state.versions, ["42.1.0", "42.2.0", "42.3.0", "42.2.0"]);
        state.npm = None;
        state.github = None;
    }
    let cached = backend.post(sync, json!({})).await?;
    assert_eq!(cached["client_version"], "42.2.0");
    let synced = array(&cached["models"])
        .iter()
        .find(|m| m["id"] == astra["id"])
        .unwrap();
    assert_eq!(synced["spec"]["context_tokens"], 400000);
    let reset = backend
        .put(
            &path,
            json!({"spec":spec,"context_selection":{"mode":"default"}}),
        )
        .await?;
    assert_eq!(reset["spec"]["context_tokens"], 272000);
    shared.lock().unwrap().empty = true;
    assert!(backend.post(sync, json!({})).await.is_err());
    let preserved = backend.get("/models").await?;
    assert!(
        array(&preserved["models"])
            .iter()
            .any(|m| m["id"] == astra["id"])
    );
    backend.stop().await
}

#[cfg(windows)]
#[tokio::test]
async fn chatgpt_oauth_login_codex_import_quota_and_inference_with_401_refresh() -> Result<()> {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs() as i64;
    let initial_access = fake_jwt(json!({
        "iss": "https://auth.openai.com",
        "sub": "user-123",
        "exp": now_secs + 3600,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-pro-001",
            "chatgpt_plan_type": "pro",
            "chatgpt_user_id": "user-123"
        },
        "https://api.openai.com/profile": {
            "email": "pro@example.test"
        }
    }));
    let refreshed_access = fake_jwt(json!({
        "iss": "https://auth.openai.com",
        "sub": "user-123",
        "exp": now_secs + 7200,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-pro-001",
            "chatgpt_plan_type": "pro",
            "chatgpt_user_id": "user-123"
        },
        "https://api.openai.com/profile": {
            "email": "pro@example.test"
        }
    }));
    let id_token = fake_jwt(json!({
        "iss": "https://auth.openai.com",
        "sub": "user-123",
        "email": "pro@example.test",
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-pro-001",
            "chatgpt_plan_type": "pro",
            "chatgpt_user_id": "user-123"
        }
    }));

    let state = Arc::new(MockState::default());
    let init_tok = initial_access.clone();
    let ref_tok = refreshed_access.clone();
    let id_tok = id_token.clone();

    let changes_catalog = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let catalog_switch = changes_catalog.clone();
    let mock_router = Router::new()
        .route(
            "/oauth/token",
            post({
                let state = state.clone();
                let init_tok = init_tok.clone();
                let ref_tok = ref_tok.clone();
                let id_tok = id_tok.clone();
                move |headers: HeaderMap, body: Bytes| {
                    let state = state.clone();
                    let init_tok = init_tok.clone();
                    let ref_tok = ref_tok.clone();
                    let id_tok = id_tok.clone();
                    async move {
                        let ct = headers
                            .get(header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        if ct.contains("application/x-www-form-urlencoded") {
                            let text = String::from_utf8_lossy(&body);
                            let mut verifier = None;
                            let mut grant = None;
                            for (k, v) in reqwest::Url::parse(&format!("http://x/?{text}"))
                                .unwrap()
                                .query_pairs()
                            {
                                if k == "code_verifier" {
                                    verifier = Some(v.into_owned());
                                } else if k == "grant_type" {
                                    grant = Some(v.into_owned());
                                }
                            }
                            assert_eq!(grant.as_deref(), Some("authorization_code"));
                            let verifier = verifier.expect("missing code_verifier");
                            let actual_challenge =
                                URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
                            let expected = state.expected_challenge.lock().unwrap().clone();
                            assert_eq!(Some(actual_challenge), expected);
                            return (
                                StatusCode::OK,
                                Json(json!({
                                    "access_token": init_tok,
                                    "refresh_token": "rt_initial_001",
                                    "id_token": id_tok,
                                })),
                            )
                                .into_response();
                        }
                        let payload: Value = serde_json::from_slice(&body).unwrap();
                        assert_eq!(payload["grant_type"], "refresh_token");
                        *state.refresh_count.lock().unwrap() += 1;
                        (
                            StatusCode::OK,
                            Json(json!({
                                "access_token": ref_tok,
                                "refresh_token": "rt_rotated_002",
                                "id_token": id_tok,
                            })),
                        )
                            .into_response()
                    }
                }
            }),
        )
        .route(
            "/codex/models",
            get(move |headers: HeaderMap| {
                let slug = if catalog_switch.load(std::sync::atomic::Ordering::SeqCst) { "replacement" } else { "gpt-5.4" };
                async move {
                assert_eq!(
                    headers
                        .get("ChatGPT-Account-ID")
                        .and_then(|v| v.to_str().ok()),
                    Some("acct-pro-001")
                );
                assert_eq!(
                    headers.get("originator").and_then(|v| v.to_str().ok()),
                    Some("codex_cli_rs")
                );
                Json(json!({
                    "models": [
                        {
                            "slug": slug,
                            "display_name": "GPT-5.4",
                            "visibility": "list",
                            "context_window": 272000,
                            "supported_reasoning_levels": [{"effort":"low"},{"effort":"medium"},{"effort":"high"}],
                            "service_tiers": [
                                {"id": "priority", "name": "Fast", "description": "2x speed"},
                                {"id": "ultrafast", "name": "Ultrafast", "description": "Fastest responses"}
                            ],
                            "input_modalities": ["text","image"]
                        },
                        {
                            "slug": "hidden-model",
                            "display_name": "Hidden",
                            "visibility": "hide"
                        }
                    ]
                }))
            }}),
        )
        .route(
            "/wham/usage",
            get(|headers: HeaderMap| async move {
                let (plan, used) = match headers
                    .get("ChatGPT-Account-ID")
                    .and_then(|v| v.to_str().ok())
                {
                    Some("acct-pro-001") => ("pro", 12),
                    Some("acct-plus-002") => ("plus", 27),
                    _ => panic!("missing or unknown quota account"),
                };
                Json(json!({
                    "plan_type": plan,
                    "rate_limit": {
                        "allowed": true,
                        "limit_reached": false,
                        "primary_window": {
                            "used_percent": used,
                            "limit_window_seconds": 18000,
                            "reset_at": 1800000000
                        },
                        "secondary_window": {
                            "used_percent": 34,
                            "limit_window_seconds": 604800,
                            "reset_at": 1800500000
                        }
                    },
                    "credits": {
                        "has_credits": true,
                        "unlimited": false,
                        "balance": "15.00"
                    }
                }))
            }),
        )
        .route(
            "/codex/responses",
            post({
                let state = state.clone();
                let ref_tok = ref_tok.clone();
                move |State(_): State<()>, headers: HeaderMap, Json(body): Json<Value>| {
                    let state = state.clone();
                    let ref_tok = ref_tok.clone();
                    async move {
                        assert_eq!(body["stream"], true);
                        assert_eq!(body["store"], false);
                        assert_eq!(
                            headers
                                .get("ChatGPT-Account-ID")
                                .and_then(|v| v.to_str().ok()),
                            Some("acct-pro-001")
                        );
                        let mut attempts = state.responses_attempts.lock().unwrap();
                        *attempts += 1;
                        let auth_hdr = headers
                            .get(header::AUTHORIZATION)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        if *attempts == 1 {
                            return (
                                StatusCode::UNAUTHORIZED,
                                Json(json!({"error":{"message":"expired"}})),
                            )
                                .into_response();
                        }
                        assert_eq!(auth_hdr, format!("Bearer {ref_tok}"));
                        state.chatgpt_tiers_seen.lock().unwrap().push(
                            body.get("service_tier")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        );
                        let sse = concat!(
                            "event: response.output_text.delta\n",
                            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hello from ChatGPT Pro!\"}\n\n",
                            "event: response.completed\n",
                            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Hello from ChatGPT Pro!\"}]}],\"usage\":{\"input_tokens\":10,\"output_tokens\":5}}}\n\n"
                        );
                        (
                            StatusCode::OK,
                            [
                                (header::CONTENT_TYPE, "text/event-stream"),
                                (header::HeaderName::from_static("x-codex-primary-used-percent"), "23"),
                                (header::HeaderName::from_static("x-codex-primary-window-minutes"), "300"),
                            ],
                            sse,
                        )
                            .into_response()
                    }
                }
            }),
        )
        .route(
            "/v1/responses",
            post({
                let state = state.clone();
                move |Json(body): Json<Value>| {
                    let state = state.clone();
                    async move {
                        state.api_tiers_seen.lock().unwrap().push(
                            body.get("service_tier")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        );
                        Json(json!({
                            "status": "completed",
                            "output": [{
                                "type": "message",
                                "role": "assistant",
                                "content": [{"type": "output_text", "text": "Hello from API model!"}]
                            }],
                            "usage": {"input_tokens": 5, "output_tokens": 4}
                        }))
                    }
                }
            }),
        )
        .with_state(());

    let mock_server = Server::start(mock_router).await?;

    let temp = tempfile::tempdir()?;
    let data_dir = temp.path().join("data");
    let codex_home = temp.path().join("codex-home");
    std::fs::create_dir_all(&data_dir)?;
    std::fs::create_dir_all(&codex_home)?;

    // Place a Codex auth.json inside codex_home to verify detection & later import
    let codex_auth_path = codex_home.join("auth.json");
    let codex_auth_raw = serde_json::to_string_pretty(&json!({
        "auth_mode": "chatgpt",
        "OPENAI_API_KEY": null,
        "tokens": {
            "id_token": id_token,
            "access_token": initial_access,
            "refresh_token": "rt_codex_file_001",
            "account_id": "acct-pro-001",
            "oauth_provenance": {
                "issuer": mock_server.url,
                "client_id": "app_EMoamEEZ73f0CkXaXp7hrann"
            }
        }
    }))?;
    std::fs::write(&codex_auth_path, &codex_auth_raw)?;

    let backend = Backend::start_with_env(
        &data_dir,
        &codex_home,
        &[
            ("SUBWAKE_TEST_CHATGPT_ISSUER", &mock_server.url),
            ("SUBWAKE_TEST_CHATGPT_API_BASE", &mock_server.url),
            ("SUBWAKE_TEST_CHATGPT_CALLBACK_PORT", "0"),
        ],
    )
    .await?;

    // The subscription features remain available after the supervisor migration.
    let caps = backend.get("/capabilities").await?;
    assert_eq!(caps["schema_version"], 26);
    assert!(array(&caps["features"]).contains(&json!("chatgpt_auth")));
    assert!(array(&caps["features"]).contains(&json!("chatgpt_multi_account")));
    assert!(array(&caps["features"]).contains(&json!("chatgpt_service_tier")));

    // 2. Initial disconnected status detects Codex auth.json available
    let status0 = backend.get("/auth/chatgpt").await?;
    assert_eq!(status0["connected"], false);
    assert_eq!(status0["codex_import_available"], true);

    // 3. Browser OAuth PKCE flow
    let start = backend.post("/auth/chatgpt/login/start", json!({})).await?;
    let auth_url = reqwest::Url::parse(start["authorization_url"].as_str().unwrap())?;
    let mut state_param = None;
    let mut redirect_uri = None;
    let mut challenge_param = None;
    for (k, v) in auth_url.query_pairs() {
        if k == "state" {
            state_param = Some(v.into_owned());
        } else if k == "redirect_uri" {
            redirect_uri = Some(v.into_owned());
        } else if k == "code_challenge" {
            challenge_param = Some(v.into_owned());
        }
    }
    *state.expected_challenge.lock().unwrap() = challenge_param;
    let callback_url = format!(
        "{}?code=test-auth-code-123&state={}",
        redirect_uri.unwrap(),
        state_param.unwrap()
    );
    let cb_resp = backend.client.get(&callback_url).send().await?;
    assert!(cb_resp.status().is_success());

    // 4. Connected status + synced model + quota
    let status1 = backend.get("/auth/chatgpt").await?;
    assert_eq!(status1["connected"], true);
    assert_eq!(status1["account"]["email"], "pro@example.test");
    assert_eq!(status1["account"]["plan_type"], "pro");
    assert_eq!(status1["account"]["source"], "oauth");
    assert_eq!(status1["quota"]["primary"]["used_percent"], 12.0);
    assert_eq!(status1["quota"]["secondary"]["used_percent"], 34.0);
    assert_eq!(status1["quota"]["credits"]["balance"], "15.00");

    let models = backend.get("/models").await?;
    let model_list = array(&models["models"]);
    assert_eq!(model_list.len(), 1);
    assert_eq!(model_list[0]["spec"]["model"], "gpt-5.4");
    assert_eq!(model_list[0]["spec"]["auth"], "chatgpt");
    let tiers = array(&model_list[0]["spec"]["service_tiers"]);
    assert_eq!(tiers.len(), 2);
    assert_eq!(tiers[0]["id"], "priority");
    assert_eq!(tiers[1]["id"], "ultrafast");
    let model_id = model_list[0]["id"].as_str().unwrap().to_owned();

    // 5. Run a quick chat turn with service_tier="fast" & task_intensity="deep"
    //    -> triggers 401 refresh + retry, sends service_tier="priority", captures live header quota
    let chat = backend
        .post(
            "/chats",
            json!({
                "mode": "quick",
                "title": "Pro Test",
                "settings": {
                    "model_id": model_id,
                    "service_tier": "fast",
                    "task_intensity": "deep"
                }
            }),
        )
        .await?;
    assert_eq!(chat["settings"]["service_tier"], "fast");
    assert_eq!(chat["settings"]["task_intensity"], "deep");
    let chat_id = chat["id"].as_str().unwrap();
    let run = backend
        .post(
            &format!("/chats/{chat_id}/runs"),
            json!({
                "request_id": "req-chatgpt-001",
                "input": {"text": "hi", "files": []},
                "model_id": model_id,
                "effort": "medium"
            }),
        )
        .await?;
    let run_id = run["id"].as_str().unwrap();
    let final_run = backend
        .poll(&format!("/runs/{run_id}"), |r| r["state"] == "succeeded")
        .await?;
    assert_eq!(final_run["state"], "succeeded");
    assert_eq!(*state.refresh_count.lock().unwrap(), 1);
    assert_eq!(*state.responses_attempts.lock().unwrap(), 2);
    assert_eq!(
        *state.chatgpt_tiers_seen.lock().unwrap(),
        vec![Some("priority".to_owned())]
    );

    // 5b. Switch to a non-ChatGPT API model on the SAME chat (which still has service_tier="fast")
    //     -> backend MUST NOT send service_tier to non-ChatGPT API models!
    let api_model = backend
        .post(
            "/models",
            json!({
                "spec": {
                    "name": "Custom API",
                    "model": "custom-1",
                    "url": format!("{}/v1", mock_server.url),
                    "wire": "responses",
                    "context_tokens": 32768,
                    "efforts": [],
                    "image_input": false,
                    "stream": false
                },
                "api_key": "sk-test-api"
            }),
        )
        .await?;
    let api_model_id = api_model["id"].as_str().unwrap().to_owned();
    let api_run = backend
        .post(
            &format!("/chats/{chat_id}/runs"),
            json!({
                "request_id": "req-api-001",
                "input": {"text": "hi api", "files": []},
                "model_id": api_model_id
            }),
        )
        .await?;
    let api_run_id = api_run["id"].as_str().unwrap();
    let api_final = backend
        .poll(&format!("/runs/{api_run_id}"), |r| {
            r["state"] == "succeeded"
        })
        .await?;
    assert_eq!(api_final["state"], "succeeded");
    assert_eq!(*state.api_tiers_seen.lock().unwrap(), vec![None]);

    let msgs = backend.get(&format!("/chats/{chat_id}/messages")).await?;
    let last_msg = array(&msgs["messages"]).last().unwrap().clone();
    assert_eq!(last_msg["item"]["text"], "Hello from API model!");

    // Header rate-limit update was captured live
    let status2 = backend.get("/auth/chatgpt").await?;
    assert_eq!(status2["quota"]["primary"]["used_percent"], 23.0);

    // Managed models accept a display alias, including updates from clients
    // that omit managed fields. An unchanged sync preserves the capability epoch.
    let managed_path = format!("/models/{model_id}");
    let mut edits = model_list[0]["spec"].clone();
    assert!(
        backend
            .post("/models", json!({"spec": edits}))
            .await
            .is_err()
    );
    edits.as_object_mut().unwrap().remove("auth");
    edits.as_object_mut().unwrap().remove("service_tiers");
    edits["name"] = json!("Local alias");
    let renamed = backend.put(&managed_path, json!({"spec": edits})).await?;
    assert_eq!(renamed["spec"]["auth"], "chatgpt");
    assert_eq!(
        renamed["spec"]["service_tiers"],
        model_list[0]["spec"]["service_tiers"]
    );
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(data_dir.join("subwake.sqlite3")),
    )
    .await?;
    let epoch = || {
        sqlx::query_scalar::<_, String>("SELECT key_epoch FROM models WHERE id=?")
            .bind(model_id.as_str())
            .fetch_one(&db)
    };
    let original_epoch = epoch().await?;
    let refreshed = backend.post("/auth/chatgpt/models/sync", json!({})).await?;
    assert_eq!(refreshed["models"][0]["spec"]["name"], "Local alias");
    assert_eq!(epoch().await?, original_epoch);
    edits["url"] = json!("https://models.example.test/v1");
    assert!(
        backend
            .put(&managed_path, json!({"spec": edits}))
            .await
            .is_err()
    );

    let saved_chat = backend
        .post(
            "/chats",
            json!({"settings":{"model_id":model_id,"service_tier":"priority"}}),
        )
        .await?;
    backend
        .put(
            "/summary-settings",
            json!({"model_id": model_id,"automatic":false}),
        )
        .await?;
    changes_catalog.store(true, std::sync::atomic::Ordering::SeqCst);
    backend.post("/auth/chatgpt/models/sync", json!({})).await?;
    let chat_path = format!("/chats/{}", saved_chat["id"].as_str().unwrap());
    let retained = backend.get(&chat_path).await?;
    assert_eq!(retained["settings"]["model_id"], model_id);
    assert_eq!(retained["settings"]["service_tier"], "priority");
    assert_eq!(backend.get("/summary-settings").await?["model_id"], model_id);
    assert!(array(&backend.get("/models").await?["models"]).iter().all(|m| m["id"] != model_id));
    changes_catalog.store(false, std::sync::atomic::Ordering::SeqCst);
    let restored = backend.post("/auth/chatgpt/models/sync", json!({})).await?;
    assert_eq!(restored["models"][0]["id"], model_id);
    assert_eq!(restored["models"][0]["spec"]["name"], "Local alias");
    assert_eq!(epoch().await?, original_epoch);
    db.close().await;

    // 6. Disconnect removes account & ChatGPT models (leaves custom API model intact)
    backend.delete("/auth/chatgpt").await?;
    let status3 = backend.get("/auth/chatgpt").await?;
    assert_eq!(status3["connected"], false);
    assert!(backend.get(&chat_path).await?["settings"]["model_id"].is_null());
    assert!(backend.get("/summary-settings").await?["model_id"].is_null());
    assert_eq!(array(&backend.get("/models").await?["models"]).len(), 1);

    // 7. One-click Codex import restores account, models, and quota without modifying Codex auth.json
    let imported = backend
        .post("/auth/chatgpt/import-codex", json!({}))
        .await?;
    assert_eq!(imported["account"]["email"], "pro@example.test");
    assert_eq!(imported["account"]["source"], "codex_import");
    assert_eq!(imported["models_synced"], 1);
    assert_eq!(imported["quota"]["primary"]["used_percent"], 12.0);
    assert_eq!(std::fs::read_to_string(&codex_auth_path)?, codex_auth_raw);

    // 8. Importing a second custom auth.json ADDS a second account instead of overwriting the first
    let second_access = fake_jwt(json!({
        "iss": "https://auth.openai.com",
        "sub": "user-456",
        "exp": now_secs + 3600,
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-plus-002",
            "chatgpt_plan_type": "plus",
            "chatgpt_user_id": "user-456"
        },
        "https://api.openai.com/profile": {
            "email": "plus@example.test"
        }
    }));
    let second_id_token = fake_jwt(json!({
        "iss": "https://auth.openai.com",
        "sub": "user-456",
        "email": "plus@example.test",
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acct-plus-002",
            "chatgpt_plan_type": "plus",
            "chatgpt_user_id": "user-456"
        }
    }));
    let second_auth_path = temp.path().join("second-auth.json");
    std::fs::write(
        &second_auth_path,
        serde_json::to_string_pretty(&json!({
            "auth_mode": "chatgpt",
            "tokens": {
                "id_token": second_id_token,
                "access_token": second_access,
                "refresh_token": "rt_second_002",
                "account_id": "acct-plus-002",
                "oauth_provenance": {
                    "issuer": mock_server.url,
                    "client_id": "app_EMoamEEZ73f0CkXaXp7hrann"
                }
            }
        }))?,
    )?;
    let imported2 = backend
        .post(
            "/auth/chatgpt/import-codex",
            json!({"path": second_auth_path, "sync_models": false}),
        )
        .await?;
    assert_eq!(imported2["account"]["email"], "plus@example.test");
    assert_eq!(imported2["updated_existing"], false);
    assert_eq!(imported2["account_count"], 2);
    assert_eq!(imported2["quota"]["primary"]["used_percent"], 27.0);

    let multi = backend.get("/auth/chatgpt").await?;
    assert_eq!(multi["connected"], true);
    assert_eq!(multi["account"]["email"], "plus@example.test");
    let acc_list = array(&multi["accounts"]);
    assert_eq!(acc_list.len(), 2);
    let first_row_id = acc_list
        .iter()
        .find(|a| a["email"] == "pro@example.test")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let second_row_id = acc_list
        .iter()
        .find(|a| a["email"] == "plus@example.test")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Switch back to the first account
    let activated = backend
        .post(
            &format!("/auth/chatgpt/accounts/{first_row_id}/activate"),
            json!({}),
        )
        .await?;
    assert_eq!(activated["active_account_id"], first_row_id);
    let after_switch = backend.get("/auth/chatgpt").await?;
    assert_eq!(after_switch["account"]["email"], "pro@example.test");
    assert_eq!(array(&after_switch["accounts"]).len(), 2);

    // Removing the active account automatically promotes the remaining second account
    let removed = backend
        .delete(&format!("/auth/chatgpt/accounts/{first_row_id}"))
        .await?;
    assert_eq!(removed["connected"], true);
    assert_eq!(removed["active_account_id"], second_row_id);
    let after_remove = backend.get("/auth/chatgpt").await?;
    assert_eq!(after_remove["account"]["email"], "plus@example.test");
    assert_eq!(array(&after_remove["accounts"]).len(), 1);

    // The desktop's additional file picker must leave the selected profile
    // (and its published model catalog) alone, including duplicate imports.
    let active_catalog = backend.get("/models").await?;
    for existing in [false, true] {
        let kept = backend
            .post(
                "/auth/chatgpt/import-codex",
                json!({"keep_active": true, "sync_models": true}),
            )
            .await?;
        assert_eq!(kept["account"]["is_active"], false);
        assert_eq!(kept["updated_existing"], existing);
        assert_eq!(kept["models_synced"], 0);
        assert_eq!(kept["quota"]["primary"]["used_percent"], 12.0);
        let status = backend.get("/auth/chatgpt").await?;
        assert_eq!(status["active_account_id"], second_row_id);
        assert_eq!(status["quota"]["primary"]["used_percent"], 27.0);
        assert_eq!(array(&status["accounts"]).len(), 2);
        assert_eq!(backend.get("/models").await?["models"], active_catalog["models"]);
    }
    let refreshed = backend
        .post(
            "/auth/chatgpt/import-codex",
            json!({"keep_active":true, "path":second_auth_path, "sync_models":false}),
        )
        .await?;
    assert_eq!(refreshed["updated_existing"], true);
    assert_eq!(refreshed["account"]["is_active"], true);
    let status = backend.get("/auth/chatgpt").await?;
    assert_ne!(status["active_account_id"], second_row_id);
    assert_eq!(status["active_account_id"], refreshed["account"]["id"]);
    assert_eq!(array(&status["accounts"]).len(), 2);

    backend.stop().await?;
    Ok(())
}
