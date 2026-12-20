//! Administrative background operations. All network effects require an explicit
//! account/channel choice. Untrusted upstream bodies never become error messages.
use crate::{ApiError, AppState, now, random_id, secrets};
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use reqwest::{RequestBuilder, Url};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::time::Duration;

mod accounts;
mod backup;
mod balance;
mod notify;
mod oauth;
#[cfg(all(test, not(feature = "postgres")))]
mod tests;

type Reply = Result<Json<Value>, ApiError>;
type Input<T> = Result<Json<T>, JsonRejection>;

pub fn routes() -> Router<AppState> {
    let ops = Router::new()
        .merge(accounts::routes())
        .merge(oauth::routes())
        .merge(notify::routes())
        .merge(backup::routes());
    Router::new().nest("/ops", ops)
}

pub fn public_routes() -> Router<AppState> {
    Router::new().route("/oauth/callback", get(oauth::callback))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Confirm {
    confirm: bool,
}

fn parse<T>(body: Input<T>) -> Result<T, ApiError> {
    body.map(|Json(v)| v)
        .map_err(|_| ApiError::bad("Invalid operation parameters"))
}

fn confirm(ok: bool) -> Result<(), ApiError> {
    if ok {
        Ok(())
    } else {
        Err(ApiError::bad("Explicit confirmation required"))
    }
}

fn label(value: &str) -> Result<(), ApiError> {
    if value.trim().is_empty() || value.len() > 96 || value.chars().any(char::is_control) {
        return Err(ApiError::bad("Invalid label"));
    }
    Ok(())
}

fn token(value: &str) -> bool {
    !value.is_empty() && value.len() <= 16384 && value.bytes().all(|b| b.is_ascii_graphic())
}

fn https(raw: &str) -> Result<Url, ApiError> {
    let invalid = || ApiError::bad("Use a trusted HTTPS endpoint without credentials or fragment");
    let url = Url::parse(raw).map_err(|_| invalid())?;
    let scheme_ok = url.scheme() == "https"
        || (cfg!(test) && url.scheme() == "http" && url.host_str() == Some("127.0.0.1"));
    if !scheme_ok
        || raw.len() > 2048
        || !url.has_host()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(invalid());
    }
    Ok(url)
}

async fn site(s: &AppState, id: i64, base: &str) -> Result<(), ApiError> {
    https(base)?;
    let current: String = sqlx::query_scalar("SELECT base_url FROM upstreams WHERE id=$1")
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    if current != base {
        return Err(ApiError::conflict(
            "Site destination changed, reauthorize the account",
        ));
    }
    Ok(())
}

fn seal<T: Serialize>(s: &AppState, value: &T, binding: &str) -> Result<Vec<u8>, ApiError> {
    let raw = serde_json::to_string(value).map_err(|_| ApiError::internal())?;
    s.vault.seal(&raw, binding)
}

fn open<T: DeserializeOwned>(s: &AppState, data: &[u8], binding: &str) -> Result<T, ApiError> {
    let raw = s.vault.open(data, binding)?;
    serde_json::from_str(&raw).map_err(|_| ApiError::internal())
}

async fn read(req: RequestBuilder, limit: usize) -> Result<Vec<u8>, ApiError> {
    let failed = || ApiError::upstream("Remote request failed or was rejected");
    let mut response = req
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| failed())?;
    if !response.status().is_success()
        || response.content_length().is_some_and(|n| n > limit as u64)
    {
        return Err(failed());
    }
    let mut raw = vec![];
    while let Some(bytes) = response.chunk().await.map_err(|_| failed())? {
        if raw.len() + bytes.len() > limit {
            return Err(failed());
        }
        raw.extend_from_slice(&bytes);
    }
    Ok(raw)
}

async fn document(req: RequestBuilder) -> Result<Value, ApiError> {
    let body = read(req.header("Accept", "application/json"), 1_048_576).await?;
    serde_json::from_slice(&body).map_err(|_| ApiError::upstream("Invalid response document"))
}

async fn claim(s: &AppState, name: &str, ttl: i64) -> Result<String, ApiError> {
    let owner = random_id();
    let result = sqlx::query(
        "INSERT INTO ops_jobs(name,owner,expires_at) VALUES ($1,$2,$3)
        ON CONFLICT(name) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at
        WHERE ops_jobs.expires_at<=$4",
    )
    .bind(name)
    .bind(&owner)
    .bind(now() + ttl)
    .bind(now())
    .execute(&s.db)
    .await?;
    if result.rows_affected() != 1 {
        return Err(ApiError::conflict("Operation already running"));
    }
    Ok(owner)
}

async fn release(s: &AppState, name: &str, owner: &str) {
    let _ = sqlx::query("DELETE FROM ops_jobs WHERE name=$1 AND owner=$2")
        .bind(name)
        .bind(owner)
        .execute(&s.db)
        .await;
}

fn day(at: i64) -> String {
    chrono::DateTime::from_timestamp(at + 8 * 3600, 0)
        .unwrap_or_default()
        .format("%Y-%m-%d")
        .to_string()
}

/// Detached from the inference scheduler. One sweep at a time per database.
/// Abandoned leases expire after restart. Each network request is separately bounded.
pub async fn tick(s: &AppState) {
    let s = s.clone();
    tokio::spawn(async move {
        let Ok(owner) = claim(&s, "sweep", 240).await else {
            return;
        };
        let sweep = async {
            let _ = sqlx::query("DELETE FROM ops_sessions WHERE expires_at<=$1")
                .bind(now())
                .execute(&s.db)
                .await;
            let _ = sqlx::query("DELETE FROM ops_events WHERE created_at<$1 AND id NOT IN (SELECT event_id FROM ops_balance_state)")
                .bind(now() - 90 * 86400)
                .execute(&s.db)
                .await;
            let (a, b, c) = tokio::join!(
                accounts::scheduled(&s),
                notify::scheduled(&s),
                backup::scheduled(&s)
            );
            if a.is_err() || b.is_err() || c.is_err() {
                tracing::warn!("An operations sweep failed");
            }
        };
        if tokio::time::timeout(Duration::from_secs(225), sweep)
            .await
            .is_err()
        {
            tracing::warn!("Operations sweep timed out");
        }
        release(&s, "sweep", &owner).await;
    });
}
