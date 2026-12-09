use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::fmt;

pub(crate) const ROUTE_REQUIRES_ACTION: i64 = 253_402_300_799_999;

#[derive(Clone, Debug)]
pub struct Fault {
    status: StatusCode,
    transient_transport: bool,
    retry_after_ms: Option<i64>,
    provider_status: Option<StatusCode>,
    pub code: &'static str,
    pub message: String,
}

pub type Result<T> = std::result::Result<T, Fault>;

impl Fault {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            transient_transport: false,
            retry_after_ms: None,
            provider_status: None,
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
    pub fn provider_http(status: StatusCode) -> Self {
        let hint = match status.as_u16() {
            400 | 422 => {
                " Check whether the model, protocol and reasoning effort match this service before retrying."
            }
            401 => {
                " The service rejected authentication. Repair or select a different credential before retrying."
            }
            403 => {
                " The service denied access. Check whether this credential can use this specific model before retrying."
            }
            404 => {
                " The service could not find the model or endpoint. Check the configured model ID and API URL before retrying."
            }
            501 | 505 => {
                " The endpoint does not support this request or protocol. Check the route configuration before retrying."
            }
            _ => "",
        };
        Self {
            provider_status: Some(status),
            ..Self::upstream(format!(
                "model service returned HTTP {}.{hint}",
                status.as_u16()
            ))
        }
    }
    pub fn provider_billing(status: Option<StatusCode>) -> Self {
        let http = status
            .map(|status| format!(" (HTTP {})", status.as_u16()))
            .unwrap_or_default();
        Self {
            provider_status: status,
            ..Self::new(
                StatusCode::BAD_GATEWAY,
                "provider_billing",
                format!(
                    "Model service reported a billing or exhausted-credit problem{http}. Restore billing or choose a separately funded route before retrying."
                ),
            )
        }
    }
    pub(crate) fn retryable_provider_status(status: StatusCode) -> bool {
        matches!(status.as_u16(), 408 | 500 | 502 | 503 | 504 | 520..=524)
    }
    pub(crate) fn delegation_credentials_blocked(&self) -> bool {
        self.code == "provider_billing" || self.provider_status == Some(StatusCode::UNAUTHORIZED)
    }
    pub(crate) fn delegation_unavailable_until(&self, now: i64) -> Option<i64> {
        if self.code == "provider_billing" {
            return Some(ROUTE_REQUIRES_ACTION);
        }
        if self.is_rate_limited() {
            return Some(now.saturating_add(self.retry_after_ms.unwrap_or(120_000).max(1_000)));
        }
        if self.transient_transport
            || self
                .provider_status
                .is_some_and(Self::retryable_provider_status)
        {
            return Some(now.saturating_add(30_000));
        }
        match self.provider_status?.as_u16() {
            401 | 403 | 404 | 501 | 505 => Some(ROUTE_REQUIRES_ACTION),
            _ => None,
        }
    }
    pub fn rate_limited(message: impl Into<String>, retry_after_ms: Option<i64>) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            transient_transport: false,
            retry_after_ms,
            provider_status: Some(StatusCode::TOO_MANY_REQUESTS),
            code: "rate_limited",
            message: message.into(),
        }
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
