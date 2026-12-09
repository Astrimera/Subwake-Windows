use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::fmt;

#[derive(Clone, Debug)]
pub struct Fault {
    status: StatusCode,
    provider_status: Option<StatusCode>,
    provider_account: Option<String>,
    transient_transport: bool,
    retry_after_ms: Option<i64>,
    pub code: &'static str,
    pub message: String,
}

pub type Result<T> = std::result::Result<T, Fault>;

impl Fault {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            provider_status: None,
            provider_account: None,
            transient_transport: false,
            retry_after_ms: None,
            code,
            message: message.into(),
        }
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid_request", message)
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, "conflict", message)
    }
    pub fn missing(entity: &str) -> Self {
        Self::new(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("{entity} not found"),
        )
    }
    pub fn upstream(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_GATEWAY, "provider_error", message)
    }
    pub fn upstream_transport(message: impl Into<String>) -> Self {
        Self {
            transient_transport: true,
            ..Self::upstream(message)
        }
    }
    pub(crate) fn with_provider_response(mut self, status: StatusCode, account: Option<&str>) -> Self {
        self.provider_status = Some(status);
        self.provider_account = account.map(str::to_owned);
        self
    }
    pub(crate) fn provider_response(&self) -> Option<(StatusCode, Option<&str>)> {
        Some((self.provider_status?, self.provider_account.as_deref()))
    }
    pub fn rate_limited(message: impl Into<String>, retry_after_ms: Option<i64>) -> Self {
        let mut fault = Self::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited", message);
        fault.retry_after_ms = retry_after_ms;
        fault
    }
    pub fn is_transient_transport(&self) -> bool {
        self.transient_transport
    }
    pub fn is_rate_limited(&self) -> bool {
        self.code == "rate_limited" || self.status == StatusCode::TOO_MANY_REQUESTS
    }
    pub fn retry_after_ms(&self) -> Option<i64> {
        self.retry_after_ms
    }
    pub fn internal(error: impl fmt::Display) -> Self {
        let raw = error.to_string();
        let clean = crate::store::secret_history::scrub_inline_secrets(&raw).unwrap_or(raw);
        tracing::error!(error = %clean, "Subwake operation failed");
        let summary: String = clean
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .chars()
            .take(240)
            .collect();
        let message = if summary.is_empty() {
            "Subwake operation failed".to_owned()
        } else {
            format!("Subwake internal error: {summary}")
        };
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", message)
    }
}

impl fmt::Display for Fault {
    fn fmt(&self, fmt: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(fmt, "{}", self.message)
    }
}

impl std::error::Error for Fault {}

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({"error":{"code":self.code,"message":self.message}})),
        )
            .into_response()
    }
}

impl From<sqlx::Error> for Fault {
    fn from(error: sqlx::Error) -> Self {
        Self::internal(error)
    }
}

impl From<serde_json::Error> for Fault {
    fn from(error: serde_json::Error) -> Self {
        Self::internal(error)
    }
}
