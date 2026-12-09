use super::Body;
use crate::engine::Service;
use crate::error::Result;
use crate::files::{SAVE_REQUEST_LIMIT, Upload};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderValue, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> Router<Arc<Service>> {
    Router::new()
        .route(
            "/chats/{id}/files",
            get(files).merge(post(upload).layer(DefaultBodyLimit::max(23 * 1024 * 1024))),
        )
        .route("/chats/{id}/workspace-file", post(register))
        .route("/files/{id}", get(metadata))
        .route("/files/{id}/content", get(content))
        .route(
            "/files/{id}/svg",
            get(read_svg).merge(
                axum::routing::put(save_svg).layer(DefaultBodyLimit::max(SAVE_REQUEST_LIMIT)),
            ),
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceFile {
    path: String,
}

#[derive(Deserialize)]
struct Revision {
    revision: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveSvg {
    revision: String,
    text: String,
}

#[derive(Deserialize)]
struct FileQuery {
    cursor: Option<String>,
    limit: Option<i64>,
}

async fn files(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<FileQuery>,
) -> Result<Json<Value>> {
    s.store.chat(&id).await?;
    let page = s
        .store
        .files(&id, query.cursor.as_deref(), query.limit.unwrap_or(100))
        .await?;
    Ok(Json(
        json!({"files":page.rows,"next_cursor":page.next_cursor}),
    ))
}
async fn upload(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<Upload>,
) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.upload(&id, body).await?)))
}
async fn register(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<WorkspaceFile>,
) -> Result<Json<Value>> {
    let chat = s.store.chat(&id).await?;
    Ok(Json(json!(s.store.publish(&chat, None, &body.path).await?)))
}
async fn metadata(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(json!(s.store.file(&id).await?)))
}
async fn content(State(s): State<Arc<Service>>, Path(id): Path<String>) -> Result<Response> {
    let file = s.store.file(&id).await?;
    let bytes = s.store.file_bytes(&file).await?;
    let mut response = bytes.into_response();
    let media = match file.media_type.as_str() {
        "image/png" => "image/png",
        "image/jpeg" => "image/jpeg",
        "image/webp" => "image/webp",
        "image/gif" => "image/gif",
        "text/plain" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(media));
    response.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment"),
    );
    Ok(response)
}
async fn read_svg(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Query(query): Query<Revision>,
) -> Result<Json<Value>> {
    Ok(Json(s.store.read_svg(&id, query.revision).await?))
}
async fn save_svg(
    State(s): State<Arc<Service>>,
    Path(id): Path<String>,
    Body(body): Body<SaveSvg>,
) -> Result<Json<Value>> {
    let lock = s.writes.clone().lock_owned().await;
    Ok(Json(
        s.store
            .save_svg(&id, body.revision, body.text, lock)
            .await?,
    ))
}
