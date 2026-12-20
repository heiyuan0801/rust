//! Client errors never carry upstream bodies, SQL errors or credentials.
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;

#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: String,
    message: String,
}
impl ApiError {
    pub(crate) fn safe_message(&self) -> &str {
        &self.message
    }
    pub fn new(status: StatusCode, code: &str, message: &str) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
        }
    }
    pub fn bad(msg: &str) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid_request", msg)
    }
    pub fn not_found(msg: &str) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", msg)
    }
    pub fn conflict(msg: &str) -> Self {
        Self::new(StatusCode::CONFLICT, "conflict", msg)
    }
    pub fn upstream(msg: &str) -> Self {
        Self::new(StatusCode::BAD_GATEWAY, "upstream_error", msg)
    }
    pub fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "Internal gateway error",
        )
    }
    pub fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "invalid_api_key",
            "Missing or invalid API key",
        )
    }
}
impl From<sqlx::Error> for ApiError {
    fn from(err: sqlx::Error) -> Self {
        match err {
            sqlx::Error::RowNotFound => Self::not_found("Record not found"),
            sqlx::Error::Database(e) if e.is_unique_violation() => {
                Self::conflict("Name already exists")
            }
            sqlx::Error::Database(e) if e.is_foreign_key_violation() => {
                Self::conflict("Group is in use or no longer exists")
            }
            _ => {
                tracing::error!("Database operation failed");
                Self::internal()
            }
        }
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let kind = match self.status.as_u16() {
            401 | 403 => "authentication_error",
            429 => "rate_limit_error",
            400..=499 => "invalid_request_error",
            _ => "server_error",
        };
        (
            self.status,
            Json(json!({"error":{"type":kind,"code":self.code,"message":self.message}})),
        )
            .into_response()
    }
}
