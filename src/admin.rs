//! Management operations. Downstream secrets are shown only at creation.
use crate::{ApiError, AppState, secrets};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, patch},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/groups", get(groups).post(create_group))
        .route("/groups/{id}", patch(rename_group).delete(delete_group))
        .route("/keys", get(keys).post(create_key))
        .route("/keys/{id}", patch(edit_key).delete(delete_key))
        .route("/requests", get(requests))
        .route("/performance", get(performance))
}
type Reply = Result<Json<Value>, ApiError>;
fn name(raw: &str) -> Result<&str, ApiError> {
    let s = raw.trim();
    if s.is_empty() || s.chars().count() > 80 || s.chars().any(char::is_control) {
        return Err(ApiError::bad(
            "Name must contain 1 to 80 printable characters",
        ));
    }
    Ok(s)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GroupInput {
    name: String,
}
#[derive(Serialize, sqlx::FromRow)]
struct Group {
    id: i64,
    name: String,
    policy: String,
    policy_revision: i64,
    upstream_count: i64,
    key_count: i64,
    created_at: i64,
}

async fn groups(State(s): State<AppState>) -> Reply {
    let rows: Vec<Group> = sqlx::query_as(
        "SELECT g.*,
        (SELECT COUNT(*) FROM upstream_groups ug WHERE ug.group_id=g.id) AS upstream_count,
        (SELECT COUNT(*) FROM downstream_keys k WHERE k.group_id=g.id) AS key_count
        FROM groups g ORDER BY g.id",
    )
    .fetch_all(&s.db)
    .await?;
    let data = rows
        .into_iter()
        .map(|g| {
            let policy = crate::Policy::decode(&g.policy)?;
            Ok(
                json!({"id":g.id,"name":g.name,"policy":policy,"policy_revision":g.policy_revision,
            "key_count":g.key_count,"upstream_count":g.upstream_count,"created_at":g.created_at}),
            )
        })
        .collect::<Result<Vec<_>, ApiError>>()?;
    Ok(Json(json!({"data":data})))
}
async fn create_group(State(s): State<AppState>, Json(data): Json<GroupInput>) -> Reply {
    let name = name(&data.name)?;
    let id = sqlx::query_scalar::<_, i64>("INSERT INTO groups(name) VALUES($1) RETURNING id")
        .bind(name)
        .fetch_one(&s.db)
        .await?;
    Ok(Json(json!({"id":id,"name":name})))
}
async fn rename_group(
    State(s): State<AppState>,
    Path(id): Path<i64>,
    Json(data): Json<GroupInput>,
) -> Reply {
    let name = name(&data.name)?;
    let result = sqlx::query("UPDATE groups SET name=$1 WHERE id=$2")
        .bind(name)
        .bind(id)
        .execute(&s.db)
        .await?;
    if result.rows_affected() == 0 {
        return Err(ApiError::not_found("Unknown group"));
    }
    Ok(Json(json!({"id":id,"name":name})))
}
async fn delete_group(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    let r = sqlx::query("DELETE FROM groups WHERE id=$1")
        .bind(id)
        .execute(&s.db)
        .await?;
    if r.rows_affected() == 0 {
        return Err(ApiError::not_found("Unknown group"));
    }
    s.runtime.breakers.forget_group(id);
    Ok(Json(json!({"ok":true})))
}

#[derive(Serialize, sqlx::FromRow)]
struct KeyView {
    id: i64,
    name: String,
    group_id: i64,
    key_hint: String,
    enabled: bool,
    created_at: i64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewKey {
    name: String,
    group_id: i64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditKey {
    name: Option<String>,
    group_id: Option<i64>,
    enabled: Option<bool>,
}

async fn keys(State(s): State<AppState>) -> Reply {
    let data: Vec<KeyView> = sqlx::query_as(
        "SELECT id,name,group_id,key_hint,enabled,created_at FROM downstream_keys ORDER BY id",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({"data":data})))
}
async fn create_key(State(s): State<AppState>, Json(input): Json<NewKey>) -> Reply {
    let name = name(&input.name)?;
    let token = secrets::new_token("sk-wg-");
    let hint = format!("sk-wg-…{}", &token[token.len() - 4..]);
    let id = sqlx::query_scalar::<_, i64>(
        "INSERT INTO downstream_keys(name,group_id,token_hash,key_hint) VALUES($1,$2,$3,$4) RETURNING id",
    )
    .bind(name)
    .bind(input.group_id)
    .bind(secrets::hash(&token).as_slice())
    .bind(&hint)
    .fetch_one(&s.db)
    .await?;
    Ok(Json(
        json!({"id":id,"name":name,"group_id":input.group_id,"enabled":true,"key_hint":hint,"key":token}),
    ))
}
async fn edit_key(
    State(s): State<AppState>,
    Path(id): Path<i64>,
    Json(input): Json<EditKey>,
) -> Result<Json<KeyView>, ApiError> {
    let name = input.name.as_deref().map(name).transpose()?;
    if name.is_none() && input.group_id.is_none() && input.enabled.is_none() {
        return Err(ApiError::bad("Nothing to update"));
    }
    let key=sqlx::query_as::<_,KeyView>("UPDATE downstream_keys SET name=coalesce($1,name),group_id=coalesce($2,group_id),enabled=coalesce($3,enabled)
        WHERE id=$4 RETURNING id,name,group_id,key_hint,enabled,created_at")
        .bind(name).bind(input.group_id).bind(input.enabled).bind(id).fetch_one(&s.db).await?;
    Ok(Json(key))
}
async fn delete_key(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    let r = sqlx::query("DELETE FROM downstream_keys WHERE id=$1")
        .bind(id)
        .execute(&s.db)
        .await?;
    if r.rows_affected() == 0 {
        return Err(ApiError::not_found("Unknown key"));
    }
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
struct Filters {
    limit: Option<i64>,
    group_id: Option<i64>,
    before: Option<i64>,
    request_id: Option<String>,
}
#[derive(Serialize, sqlx::FromRow)]
struct AttemptView {
    id: i64,
    request_id: String,
    key_id: i64,
    group_id: i64,
    upstream_id: i64,
    model: String,
    endpoint: String,
    status: i64,
    reason: String,
    elapsed_ms: i64,
    ttft_ms: Option<i64>,
    output_tps: Option<f64>,
    output_tokens: Option<i64>,
    stream: bool,
    created_at: i64,
    strategy: String,
    multiplier: Option<f64>,
    price_source: String,
    upstream_name: Option<String>,
    group_name: Option<String>,
    key_name: Option<String>,
}
async fn requests(
    State(s): State<AppState>,
    scope: Option<axum::Extension<crate::access::Scope>>,
    Query(f): Query<Filters>,
) -> Reply {
    let workspace = scope.map(|axum::Extension(v)| v.0);
    let limit = f.limit.unwrap_or(50);
    if !(1..=200).contains(&limit) {
        return Err(ApiError::bad("Limit must be 1 to 200"));
    }
    let mut sql=sqlx::QueryBuilder::new("SELECT a.*,u.name AS upstream_name,g.name AS group_name,k.name AS key_name
       FROM attempts a LEFT JOIN upstreams u ON u.id=a.upstream_id LEFT JOIN groups g ON g.id=a.group_id
       LEFT JOIN downstream_keys k ON k.id=a.key_id WHERE a.id<");
    sql.push_bind(f.before.unwrap_or(i64::MAX));
    if let Some(group) = f.group_id {
        sql.push(" AND a.group_id=").push_bind(group);
    }
    if let Some(r) = f.request_id {
        sql.push(" AND a.request_id=").push_bind(r);
    }
    if let Some(w) = workspace {
        sql.push(" AND a.group_id IN (SELECT group_id FROM workspace_groups WHERE workspace_id=")
            .push_bind(w)
            .push(")");
    }
    let data = sql
        .push(" ORDER BY a.id DESC LIMIT ")
        .push_bind(limit)
        .build_query_as::<AttemptView>()
        .fetch_all(&s.db)
        .await?;
    Ok(Json(json!({"data":data})))
}

// Global admin only. Read a bounded set of attempts; no bodies, tenant names
// or raw credentials are exposed. Polling this route never calls an upstream.
async fn performance(State(s): State<AppState>) -> Reply {
    use std::sync::atomic::Ordering::Relaxed;
    let now = crate::now();
    let rows: Vec<(i64, bool)> = sqlx::query_as(
        "SELECT elapsed_ms,reason='ok' AND status BETWEEN 200 AND 299 FROM attempts
       WHERE created_at>$1 AND reason!='cancelled' ORDER BY created_at DESC LIMIT 2048",
    )
    .bind(now - 300)
    .fetch_all(&s.db)
    .await?;
    let mut ok: Vec<_> = rows
        .iter()
        .filter_map(|&(ms, ok)| ok.then_some(ms))
        .collect();
    ok.sort_unstable();
    let quantile = |percent: usize| {
        if ok.is_empty() {
            None
        } else {
            Some(ok[(ok.len() * percent).div_ceil(100) - 1])
        }
    };
    let cache = &s.dispatch.cache;
    Ok(Json(json!({
        "as_of":now,"active":s.dispatch.active(),"waiting":s.dispatch.waiting.load(Relaxed),
        "timeouts":s.dispatch.timeouts.load(Relaxed),
        "samples":rows.len(),"succeeded":ok.len(),"p50_ms":quantile(50),"p95_ms":quantile(95),
        "cache":{"hits":cache.hits.load(Relaxed),"misses":cache.misses.load(Relaxed),"groups":cache.groups()},
        "audit":s.runtime.audit_stats()
    })))
}
