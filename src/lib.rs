//! Shared HTTP entry point. Administrative and inference routes have separate
//! authenticators. Both refuse cross-site access and keep responses uncacheable.
#[macro_use]
mod db;
mod access;
mod admin;
mod archive;
mod billing;
mod breaker;
mod cost;
mod dispatch;
mod fleet;
mod insights;
pub mod mcp;
mod meter;
mod monitor;
mod ops;
mod policy;
mod pool;
mod pricing;
mod probe;
mod status;
pub use policy::{Policy, Strategy};
mod catalog;
mod error;
mod proxy;
mod secrets;
mod ui;
pub mod update;
mod upstreams;

use anyhow::{Result, ensure};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
pub use error::ApiError;
pub use secrets::random_id;
use serde_json::json;
#[cfg(not(feature = "postgres"))]
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use std::{
    path::Path as FsPath,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use tokio::task::JoinHandle;

#[derive(Clone)]
pub struct AppState {
    db: crate::db::Pool,
    #[cfg(feature = "postgres")]
    _lease: Arc<db::pg::Lease>,
    vault: Arc<secrets::Vault>,
    admin_hash: [u8; 32],
    http: reqwest::Client,
    runtime: Arc<catalog::Runtime>,
    dispatch: Arc<dispatch::Dispatch>,
    status_page: Arc<status::Cache>,
    updates: Arc<update::Manager>,
    local_base: Arc<std::sync::OnceLock<String>>,
}
impl AppState {
    pub fn set_local_base(&self, base: String) {
        let _ = self.local_base.set(base);
    }
    pub(crate) fn local_base(&self) -> Option<&str> {
        self.local_base.get().map(String::as_str)
    }
}
#[derive(Clone, Copy, sqlx::FromRow)]
pub struct Principal {
    pub id: i64,
    pub group_id: i64,
}
#[derive(Clone)]
pub struct Candidate {
    pub credential_id: i64,
    pub(crate) purchase: cost::Purchase,
    pub model: String,
    pub protocol: String,
    pub client: reqwest::Client,
    pub(crate) selection: dispatch::Selection,
    pub id: i64,
    pub base_url: String,
    pub api_key: String,
    pub(crate) has_custom_ua: bool,
    pub(crate) redactions: Vec<String>,
    pub(crate) decision: catalog::Decision,
}
pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

#[cfg(feature = "postgres")]
pub async fn import_sqlite(home: &FsPath) -> Result<()> {
    let (db, _, _, _lease) = db::pg::connect(home, true).await?;
    db.close().await;
    Ok(())
}

pub async fn initialize(home: &FsPath) -> Result<(AppState, JoinHandle<()>)> {
    #[cfg(feature = "postgres")]
    let (db, vault, admin_hash, lease) = db::pg::connect(home, false).await?;
    #[cfg(not(feature = "postgres"))]
    let (db, vault, admin_hash) = {
        let file = home.join("gateway.db");
        let (vault, admin_hash) = secrets::init(home, !file.try_exists()?)?;
        let options = SqliteConnectOptions::new()
            .filename(&file)
            .create_if_missing(true)
            .busy_timeout(Duration::from_secs(5))
            .journal_mode(SqliteJournalMode::Wal)
            .foreign_keys(true);
        let db = SqlitePoolOptions::new()
            .max_connections(6)
            .connect_with(options)
            .await?;
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&db)
            .await?;
        ensure!(version <= 5, "Database belongs to a newer gateway version");
        if version == 0 {
            let mut tx = db.begin().await?;
            sqlx::raw_sql(include_str!("../migrations/001_initial.sql"))
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
        }
        if version < 2 {
            let mut tx = db.begin().await?;
            sqlx::raw_sql(include_str!("../migrations/002_routing.sql"))
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
        }
        if version < 3 {
            let mut tx = db.begin().await?;
            for migration in [
                include_str!("../migrations/003_gateway.sql"),
                include_str!("../migrations/003_meter.sql"),
                include_str!("../migrations/003_ops.sql"),
                include_str!("../migrations/003_protocols.sql"),
                "PRAGMA user_version=3;",
            ] {
                sqlx::raw_sql(migration).execute(&mut *tx).await?;
            }
            tx.commit().await?;
        }
        if version < 4 {
            let mut tx = db.begin().await?;
            sqlx::raw_sql(include_str!("../migrations/004_monitor.sql"))
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
        }
        if version < 5 {
            let mut tx = db.begin().await?;
            for sql in [
                include_str!("../migrations/005_timing.sql"),
                include_str!("../migrations/005_cost.sql"),
                include_str!("../migrations/005_archive.sql"),
                "PRAGMA user_version=5;",
            ] {
                sqlx::raw_sql(sql).execute(&mut *tx).await?;
            }
            tx.commit().await?;
        }
        dispatch::cache::init(&db).await?;
        (db, vault, admin_hash)
    };
    meter::recover(&db).await?;
    // Refuse to start with a replacement master key and quietly overwrite data.
    if let Some((url, ciphertext)) =
        sqlx::query_as::<_, (String, Vec<u8>)>("SELECT base_url,secret FROM upstreams LIMIT 1")
            .fetch_optional(&db)
            .await?
    {
        ensure!(
            vault.open(&ciphertext, &url).is_ok(),
            "Cannot read credentials with this master.key"
        );
    }
    let http = reqwest::Client::builder()
        .no_proxy()
        .retry(reqwest::retry::never())
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(60))
        .user_agent(fleet::DEFAULT_USER_AGENT)
        .build()?;
    let (runtime, writer) = catalog::Runtime::start(db.clone());
    Ok((
        AppState {
            db,
            #[cfg(feature = "postgres")]
            _lease: Arc::new(lease),
            vault: Arc::new(vault),
            admin_hash,
            http,
            runtime: Arc::new(runtime),
            dispatch: Default::default(),
            status_page: Default::default(),
            updates: Arc::new(update::Manager::new(home)),
            local_base: Arc::new(std::sync::OnceLock::new()),
        },
        writer,
    ))
}

fn bearer(headers: &HeaderMap) -> Result<&str, ApiError> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let value = values
        .next()
        .and_then(|h| h.to_str().ok())
        .ok_or_else(ApiError::unauthorized)?;
    if values.next().is_some() {
        return Err(ApiError::unauthorized());
    }
    let (scheme, token) = value.split_once(' ').ok_or_else(ApiError::unauthorized)?;
    if !scheme.eq_ignore_ascii_case("bearer")
        || token.is_empty()
        || token.len() > 512
        || token.bytes().any(|x| x <= 32)
    {
        return Err(ApiError::unauthorized());
    }
    Ok(token)
}

async fn auth_admin(
    State(s): State<AppState>,
    req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let value = secrets::hash(bearer(req.headers())?);
    if !bool::from(value.ct_eq(&s.admin_hash)) {
        return access::limited(&s, &value, req, next).await;
    }
    Ok(next.run(req).await)
}
async fn auth_downstream(
    State(s): State<AppState>,
    mut req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let headers = req.headers();
    let mut credentials = headers
        .get_all("x-api-key")
        .iter()
        .chain(headers.get_all("x-goog-api-key").iter());
    let hash = if let Some(value) = credentials
        .next()
        .filter(|_| !headers.contains_key(header::AUTHORIZATION))
    {
        if credentials.next().is_some() {
            return Err(ApiError::unauthorized());
        }
        let token = value.to_str().map_err(|_| ApiError::unauthorized())?;
        if token.is_empty() || token.len() > 512 || token.bytes().any(|c| c <= 32) {
            return Err(ApiError::unauthorized());
        }
        secrets::hash(token)
    } else {
        secrets::hash(bearer(headers)?)
    };
    req.headers_mut().remove("x-api-key");
    req.headers_mut().remove("x-goog-api-key");
    let principal = sqlx::query_as::<_, Principal>(
        "SELECT id,group_id FROM downstream_keys WHERE enabled=TRUE AND token_hash=$1",
    )
    .bind(hash.as_slice())
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(ApiError::unauthorized)?;
    req.headers_mut().remove(header::AUTHORIZATION);
    req.extensions_mut().insert(principal);
    Ok(next.run(req).await)
}

// A local administrator can exercise a downstream policy without recovering
// the plaintext key. Only explicit, metered inference calls are accepted here.
async fn playground(
    State(s): State<AppState>,
    mut req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let path = req
        .extensions()
        .get::<axum::extract::OriginalUri>()
        .map(|v| v.path())
        .unwrap_or("");
    if req.method() != axum::http::Method::POST
        || !(matches!(
            path,
            "/admin/playground/chat/completions"
                | "/admin/playground/responses"
                | "/admin/playground/messages"
                | "/admin/playground/images/generations"
                | "/admin/playground/images/edits"
                | "/admin/playground/images/variations"
        ) || path
            .strip_prefix("/admin/playground/v1beta/models/")
            .is_some_and(|action| {
                action.split_once(':').is_some_and(|(name, verb)| {
                    !name.is_empty()
                        && name
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                        && matches!(verb, "generateContent" | "streamGenerateContent")
                })
            }))
        || req
            .headers()
            .get("x-confirm-billing")
            .and_then(|v| v.to_str().ok())
            != Some("true")
    {
        return Err(ApiError::bad("Confirm a billable playground request"));
    }
    let id = req
        .headers()
        .get("x-test-key-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<i64>().ok())
        .ok_or_else(|| ApiError::bad("Select an enabled downstream key"))?;
    let principal = sqlx::query_as::<_, Principal>(
        "SELECT id,group_id FROM downstream_keys WHERE enabled=TRUE AND id=$1",
    )
    .bind(id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| ApiError::bad("Selected key unavailable"))?;
    req.headers_mut().remove(header::AUTHORIZATION);
    req.extensions_mut().insert(principal);
    Ok(next.run(req).await)
}

async fn protect(req: Request, next: Next) -> Response {
    if let Some(origin) = req.headers().get(header::ORIGIN) {
        let host = req
            .headers()
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let same_origin = !host.is_empty()
            && (origin.as_bytes() == format!("http://{host}").as_bytes()
                || origin.as_bytes() == format!("https://{host}").as_bytes());
        if !same_origin {
            return ApiError::new(
                StatusCode::FORBIDDEN,
                "origin_denied",
                "Cross-origin calls are disabled",
            )
            .into_response();
        }
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    if !h.contains_key(header::CACHE_CONTROL) {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    res
}

/// Read an environment variable by its canonical `PRISMGATE_*` name,
/// falling back to the legacy `WG_*` name for seamless upgrades.
pub fn env_var(primary: &str, legacy: &str) -> Option<String> {
    std::env::var(primary)
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var(legacy).ok().filter(|v| !v.is_empty()))
}

/// OS-string variant of [`env_var`] for filesystem paths.
pub fn env_var_os(primary: &str, legacy: &str) -> Option<std::ffi::OsString> {
    std::env::var_os(primary)
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os(legacy).filter(|v| !v.is_empty()))
}

async fn health(State(s): State<AppState>) -> impl IntoResponse {
    if s.db.is_closed() {
        return ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "database_offline",
            "Database connection closed",
        )
        .into_response();
    }
    Json(json!({"status":"ok","version":env!("CARGO_PKG_VERSION"),"service":"prismgate","database":crate::db::ENGINE})).into_response()
}

pub fn router(s: AppState) -> Router {
    let management = admin::routes()
        .merge(upstreams::routes())
        .merge(monitor::routes())
        .merge(fleet::routes())
        .merge(pool::routes())
        .merge(dispatch::routes())
        .merge(access::routes())
        .merge(meter::routes())
        .merge(archive::routes())
        .merge(cost::routes())
        .merge(insights::routes())
        .merge(ops::routes())
        .merge(update::routes())
        .nest(
            "/playground",
            proxy::routes()
                .nest("/v1beta", proxy::beta_routes())
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
                .route_layer(middleware::from_fn_with_state(s.clone(), playground)),
        )
        .layer(DefaultBodyLimit::max(25 * 1024 * 1024))
        .route_layer(middleware::from_fn_with_state(s.clone(), auth_admin));
    let inference = catalog::routes()
        .merge(proxy::routes())
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .route_layer(middleware::from_fn_with_state(s.clone(), auth_downstream));
    let beta = proxy::beta_routes()
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .route_layer(middleware::from_fn_with_state(s.clone(), auth_downstream));
    let codex = proxy::codex_routes()
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .route_layer(middleware::from_fn_with_state(s.clone(), auth_downstream));
    Router::new()
        .merge(ops::public_routes())
        .nest("/v1beta", beta.clone())
        .nest("/gemini/v1", beta.clone())
        .nest("/gemini/v1beta", beta)
        .merge(
            proxy::compat_routes()
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
                .route_layer(middleware::from_fn_with_state(s.clone(), auth_downstream)),
        )
        .nest("/backend-api/codex", codex)
        .route("/health", get(health))
        .route("/health/groups", get(status::public))
        .merge(mcp::routes())
        .nest("/admin", management)
        .nest("/v1", inference)
        .fallback(ui::serve)
        .layer(middleware::from_fn(protect))
        .with_state(s)
}
