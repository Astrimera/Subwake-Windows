use crate::coordinator::Coordinator;
use crate::history::HISTORY_RPC;
use crate::models::Upstream;
use crate::supervisor::{Rejection, Supervisor};
use crate::{key, str_field};
use anyhow::{Context, Result, bail, ensure};
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use subtle::ConstantTimeEq;

const WORKER_RPC: &[&str] = &[
    "turn/interrupt",
    "thread/settings/update",
    "turn/settings/update",
    "thread/start",
    "thread/read",
    "thread/resume",
    "thread/unsubscribe",
    "turn/start",
    "model/list",
];

pub fn router(runtime: Arc<Supervisor>) -> Router {
    Router::new().fallback(route).with_state(runtime)
}

fn authenticated(headers: &HeaderMap, token: &str) -> bool {
    headers.get(header::AUTHORIZATION).map(|value| {
        value
            .as_bytes()
            .ct_eq(format!("Bearer {token}").as_bytes())
            .into()
    }) == Some(true)
}

fn response(status: StatusCode, value: Value) -> Response {
    (status, axum::Json(value)).into_response()
}

async fn route(State(runtime): State<Arc<Supervisor>>, request: Request) -> Response {
    let mut result = handle(&runtime, request).await;
    result.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    result.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    result
}

async fn handle(runtime: &Arc<Supervisor>, request: Request) -> Response {
    let route = request.uri().path().to_owned();
    let path = route.as_str();
    if request.method() == Method::GET {
        let desktop = runtime.project.join("desktop");
        let asset = match path {
            "/" | "/agents" => Some((desktop.join("agents.html"), "text/html; charset=utf-8")),
            "/codey.png" => Some((desktop.join("assets").join("codey.png"), "image/png")),
            _ => None,
        };
        if let Some((file, kind)) = asset {
            return match tokio::fs::read(file).await {
                Ok(bytes) => ([(header::CONTENT_TYPE, kind)], Body::from(bytes)).into_response(),
                Err(_) => StatusCode::NOT_FOUND.into_response(),
            };
        }
    }
    let relay = path == "/custom-models/responses";
    let token = if relay {
        &runtime.inference_token
    } else {
        &runtime.token
    };
    if !authenticated(request.headers(), token)
        || request.method() == Method::POST
            && !relay
            && request
                .headers()
                .get(header::ORIGIN)
                .and_then(|value| value.to_str().ok())
                != Some(&runtime.origin)
    {
        let value = if relay {
            json!({"error":{"message":"Access denied"}})
        } else {
            json!({"error":"Access denied"})
        };
        return response(StatusCode::FORBIDDEN, value);
    }
    let result = if request.method() == Method::POST {
        let path = path.to_owned();
        let limit = match path.as_str() {
            "/custom-models/responses" => 128 * 1024 * 1024,
            "/api/coordinator/message" | "/api/history/send" => 64 * 1024 * 1024,
            "/api/coordinator/svg/save" => crate::svg::SAVE_REQUEST_LIMIT,
            _ => 65536,
        };
        let body = match to_bytes(request.into_body(), limit)
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        {
            Some(body) if body.is_object() => body,
            _ => {
                let error = "请求内容需要是 JSON 对象，并且大小不超过接口限制";
                return response(
                    StatusCode::BAD_REQUEST,
                    if relay {
                        json!({"error":{"message":error}})
                    } else {
                        json!({"error":error})
                    },
                );
            }
        };
        if relay {
            return match runtime.registry.relay(body).await {
                Ok(result) => result,
                Err(error) => {
                    let status = error
                        .downcast_ref::<Upstream>()
                        .map_or(StatusCode::BAD_REQUEST, |error| error.status);
                    response(status, json!({"error":{"message":error.to_string()}}))
                }
            };
        }
        post(runtime, &path, &body).await
    } else if request.method() == Method::GET {
        let query: Value = Value::Object(
            url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
                .map(|(key, value)| (key.into_owned(), json!(value)))
                .collect(),
        );
        get(runtime, path, &query)
            .await
            .map(|value| (StatusCode::OK, value))
    } else {
        return response(
            StatusCode::METHOD_NOT_ALLOWED,
            json!({"error":"Unsupported HTTP method"}),
        );
    };
    match result {
        Ok((status, value)) => response(status, value),
        Err(error) => {
            if let Some(native) = error.downcast_ref::<Rejection>() {
                return response(
                    StatusCode::BAD_REQUEST,
                    json!({"error":native.to_string(),"definite":true,
                    "code":native.0["code"],"data":native.0["data"]}),
                );
            }
            let status = if path == "/api/model-connections" {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::BAD_REQUEST
            };
            response(status, json!({"error":error.to_string(),"definite":false}))
        }
    }
}

fn coordinator(runtime: &Supervisor) -> Result<&Coordinator> {
    runtime
        .coordinator
        .as_deref()
        .context("此后端未连接 CodeY 协调服务")
}

async fn get(runtime: &Supervisor, path: &str, query: &Value) -> Result<Value> {
    let after = query["after"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::parse)
        .transpose()?;
    match path {
        "/api/health" => Ok(runtime.health().await),
        "/api/state" => Ok(runtime.snapshot().await),
        "/api/coordinator/state" => {
            coordinator(runtime)?
                .snapshot(runtime, query["session"].as_str(), after)
                .await
        }
        "/api/coordinator/sessions" => coordinator(runtime)?.sidebar(runtime, after).await,
        "/api/coordinator/artifact" => {
            coordinator(runtime)?
                .artifact(runtime, &key(query, "session")?, &key(query, "path")?)
                .await
        }
        "/api/custom-models" => Ok(json!({"models":runtime.registry.list()?})),
        "/api/model-connections" => {
            let account = runtime
                .account()
                .await
                .context("暂时无法读取模型连接状态")?;
            let service = coordinator(runtime)?;
            let openai = matches!(account.as_str(), "chatgpt" | "apiKey");
            let loose = runtime.loose_workspace()?;
            Ok(
                json!({"chatgpt":account=="chatgpt","openai":openai,"models":runtime.registry.list()?,
                "preferenceModels":runtime.preference_models(openai).await?,"modelPreferences":service.preferences().await?,
                "promptSummaryModel":crate::prompts::setting(service).await?,
                "workspace":runtime.project,"looseWorkspace":loose}),
            )
        }
        _ => bail!("Unknown route"),
    }
}

async fn post(runtime: &Arc<Supervisor>, path: &str, body: &Value) -> Result<(StatusCode, Value)> {
    let value = match path {
        "/api/model-connections/chatgpt" => {
            coordinator(runtime)?;
            match str_field(body, "action") {
                "start" => {
                    let result = runtime
                        .rpc_timeout(
                            "account/login/start",
                            json!({"type":"chatgpt"}),
                            Duration::from_secs(8),
                        )
                        .await?;
                    ensure!(result["type"] == "chatgpt", "ChatGPT 登录不可用");
                    json!({"authUrl":result["authUrl"],"loginId":result["loginId"]})
                }
                "cancel" => {
                    let login_id = uuid::Uuid::parse_str(&key(body, "loginId")?)?.to_string();
                    runtime
                        .rpc_timeout(
                            "account/login/cancel",
                            json!({"loginId":login_id}),
                            Duration::from_secs(3),
                        )
                        .await?
                }
                _ => bail!("不支持的 ChatGPT 登录操作"),
            }
        }
        "/api/model-preferences" => {
            coordinator(runtime)?
                .save_preferences(runtime, body)
                .await?
        }
        "/api/prompt-summary-settings" => {
            crate::prompts::save(runtime, coordinator(runtime)?, body).await?
        }
        "/api/custom-models/details" => {
            coordinator(runtime)?;
            runtime.registry.details(&key(body, "id")?)?
        }
        "/api/custom-models/add"
        | "/api/custom-models/connect"
        | "/api/custom-models/update"
        | "/api/custom-models/remove" => {
            coordinator(runtime)?;
            let result = match path {
                "/api/custom-models/update" => runtime.registry.update(body).await?,
                "/api/custom-models/remove" => runtime.registry.remove(&key(body, "id")?).await?,
                _ => {
                    runtime
                        .registry
                        .add(body, path.ends_with("/connect"))
                        .await?
                }
            };
            let _ = runtime.refresh_models().await;
            result
        }
        "/api/restart" => {
            let runtime = runtime.clone();
            tokio::spawn(async move {
                let _ = runtime.restart("User requested restart").await;
            });
            return Ok((StatusCode::ACCEPTED, json!({"status":"recovering"})));
        }
        "/api/history/rpc" | "/api/rpc" => {
            let methods = if path == "/api/rpc" {
                WORKER_RPC
            } else {
                HISTORY_RPC
            };
            let method = key(body, "method")?;
            ensure!(methods.contains(&method.as_str()), "Unsupported operation");
            runtime
                .rpc(
                    &method,
                    body.get("params").cloned().unwrap_or_else(|| json!({})),
                )
                .await?
        }
        "/api/history/search" => runtime.history.search(runtime, body).await?,
        "/api/history/read" => runtime.history.read(runtime, body).await?,
        "/api/history/send" => runtime.history.send(runtime, body).await?,
        "/api/history/reply" => runtime.history.reply(runtime, body).await?,
        "/api/history/requests" => {
            runtime
                .history
                .requests(runtime, &key(body, "thread_id")?)
                .await
        }
        "/api/coordinator/shutdown" => {
            coordinator(runtime)?;
            runtime.stop.cancel();
            return Ok((StatusCode::ACCEPTED, json!({"ok":true})));
        }
        "/api/coordinator/session" => coordinator(runtime)?.create(body).await?,
        "/api/coordinator/global" => coordinator(runtime)?.global(body).await?,
        "/api/coordinator/message" => {
            coordinator(runtime)?
                .message(&key(body, "session_id")?, body, true)
                .await?
        }
        "/api/coordinator/settings" => {
            coordinator(runtime)?
                .settings(runtime, &key(body, "session_id")?, body)
                .await?
        }
        "/api/coordinator/read" => {
            coordinator(runtime)?
                .read_messages(&key(body, "session_id")?, &body["through_sequence"])
                .await?
        }
        "/api/coordinator/retry" => {
            coordinator(runtime)?
                .retry(&key(body, "session_id")?, &key(body, "id")?)
                .await?
        }
        "/api/coordinator/reply" => coordinator(runtime)?.reply(runtime, body).await?,
        "/api/coordinator/summary" => crate::prompts::request(coordinator(runtime)?, body).await?,
        "/api/coordinator/media" | "/api/coordinator/open" => {
            coordinator(runtime)?
                .media(body, path.ends_with("/open"))
                .await?
        }
        "/api/coordinator/svg/read" | "/api/coordinator/svg/save" => {
            coordinator(runtime)?
                .svg(runtime, body, path.ends_with("/save"))
                .await?
        }
        _ => return Ok((StatusCode::NOT_FOUND, json!({"error":"Unknown route"}))),
    };
    Ok((StatusCode::OK, value))
}
