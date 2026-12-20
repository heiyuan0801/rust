//! The original admin remains the only global operator. Delegated tokens have
//! an explicit group scope, with a default-deny boundary at the admin router.
use crate::{ApiError, AppState, secrets};
use axum::{
    Json, Router,
    body::to_bytes,
    extract::{OriginalUri, Path, Request, State},
    http::{Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{get, patch, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;

type Reply = Result<Json<Value>, ApiError>;
pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/session",
            get(|| async { Json(json!({"role":"admin","name":"管理员","group_ids":null})) }),
        )
        .route("/access", get(list))
        .route("/workspaces", post(create))
        .route(
            "/workspaces/{id}",
            axum::routing::put(replace).delete(remove_project),
        )
        .route("/operators", post(issue))
        .route("/operators/{id}", patch(enable).delete(remove))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Project {
    name: String,
    group_ids: Vec<i64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Issue {
    name: String,
    workspace_id: i64,
    role: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Toggle {
    enabled: bool,
}
#[derive(Serialize, sqlx::FromRow)]
struct User {
    id: i64,
    name: String,
    role: String,
    workspace_id: i64,
    enabled: bool,
    created_at: i64,
}
fn valid(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= 80 && !s.chars().any(char::is_control)
}
async fn list(State(s): State<AppState>) -> Reply {
    let rows=sqlx::query(dialect!("SELECT w.id,w.name,(SELECT json_group_array(group_id) FROM workspace_groups WHERE workspace_id=w.id) AS ids FROM workspaces w ORDER BY id","SELECT w.id,w.name,(SELECT COALESCE(json_agg(group_id ORDER BY group_id)::text, '[]') FROM workspace_groups WHERE workspace_id=w.id) AS ids FROM workspaces w ORDER BY id")).fetch_all(&s.db).await?;
    let projects = rows
        .iter()
        .map(|r| {
            json!({"id":r.get::<i64,_>("id"),"name":r.get::<String,_>("name"),
        "group_ids":serde_json::from_str::<Vec<i64>>(r.get("ids")).unwrap_or_default()})
        })
        .collect::<Vec<_>>();
    let users = sqlx::query_as::<_, User>(
        "SELECT id,name,role,workspace_id,enabled,created_at FROM operators ORDER BY id",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({"workspaces":projects,"operators":users})))
}
async fn create(State(s): State<AppState>, Json(p): Json<Project>) -> Reply {
    store(&s, None, p).await
}
async fn replace(State(s): State<AppState>, Path(id): Path<i64>, Json(p): Json<Project>) -> Reply {
    store(&s, Some(id), p).await
}
async fn store(s: &AppState, id: Option<i64>, mut p: Project) -> Reply {
    if !valid(&p.name) || p.group_ids.len() > 1000 {
        return Err(ApiError::bad("Invalid workspace"));
    }
    p.group_ids.sort_unstable();
    p.group_ids.dedup();
    let mut tx = s.db.begin().await?;
    let id = match id {
        Some(id) => {
            sqlx::query("UPDATE workspaces SET name=$1 WHERE id=$2 RETURNING id")
                .bind(p.name.trim())
                .bind(id)
                .fetch_one(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM workspace_groups WHERE workspace_id=$1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            id
        }
        None => {
            sqlx::query_scalar::<_, i64>("INSERT INTO workspaces(name) VALUES($1) RETURNING id")
                .bind(p.name.trim())
                .fetch_one(&mut *tx)
                .await?
        }
    };
    sqlx::query(
        dialect!("INSERT INTO workspace_groups(workspace_id,group_id) SELECT $1,value FROM json_each($2)","INSERT INTO workspace_groups(workspace_id,group_id) SELECT $1,value::bigint FROM jsonb_array_elements_text($2::jsonb) AS valueset(value)"),
    )
    .bind(id)
    .bind(crate::upstreams::encode(&p.group_ids)?)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({"id":id})))
}
async fn remove_project(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    sqlx::query("DELETE FROM workspaces WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM operators WHERE workspace_id=$2) RETURNING id")
        .bind(id).bind(id).fetch_optional(&s.db).await?.ok_or_else(||ApiError::conflict("Remove project users first"))?;
    Ok(Json(json!({"ok":true})))
}
async fn issue(State(s): State<AppState>, Json(data): Json<Issue>) -> Reply {
    if !valid(&data.name) || !matches!(data.role.as_str(), "viewer" | "operator") {
        return Err(ApiError::bad("Invalid user or role"));
    }
    let token = secrets::new_token("wg-user-");
    let id = sqlx::query_scalar::<_, i64>(
        "INSERT INTO operators(name,workspace_id,role,token_hash) VALUES($1,$2,$3,$4) RETURNING id",
    )
    .bind(data.name.trim())
    .bind(data.workspace_id)
    .bind(&data.role)
    .bind(secrets::hash(&token).as_slice())
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({"id":id,"token":token})))
}
async fn enable(State(s): State<AppState>, Path(id): Path<i64>, Json(data): Json<Toggle>) -> Reply {
    sqlx::query("UPDATE operators SET enabled=$1 WHERE id=$2 RETURNING id")
        .bind(data.enabled)
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    Ok(Json(json!({"ok":true})))
}
async fn remove(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    sqlx::query("DELETE FROM operators WHERE id=$1 RETURNING id")
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    Ok(Json(json!({"ok":true})))
}
fn forbidden() -> ApiError {
    ApiError::new(
        StatusCode::FORBIDDEN,
        "workspace_scope",
        "Operation outside workspace permissions",
    )
}
#[derive(Clone, Copy)]
pub(crate) struct Scope(pub i64);
pub async fn limited(
    s: &AppState,
    hash: &[u8],
    mut req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let u=sqlx::query_as::<_,User>("SELECT id,name,role,workspace_id,enabled,created_at FROM operators WHERE token_hash=$1 AND enabled=TRUE")
        .bind(hash).fetch_optional(&s.db).await?.ok_or_else(ApiError::unauthorized)?;
    let ids: Vec<i64> =
        sqlx::query_scalar("SELECT group_id FROM workspace_groups WHERE workspace_id=$1")
            .bind(u.workspace_id)
            .fetch_all(&s.db)
            .await?;
    let path = req
        .extensions()
        .get::<OriginalUri>()
        .and_then(|o| o.path().strip_prefix("/admin/"))
        .ok_or_else(forbidden)?
        .to_string();
    if req.method() == Method::GET && path == "session" {
        return Ok(Json(
            json!({"role":u.role,"name":u.name,"workspace_id":u.workspace_id,"group_ids":ids}),
        )
        .into_response());
    }
    if req.method() != Method::GET {
        if u.role != "operator" {
            return Err(forbidden());
        }
        let parts = path.split('/').collect::<Vec<_>>();
        match parts.as_slice() {
            ["groups", gid, "reset"]
                if req.method() == Method::POST
                    && ids.contains(&gid.parse::<i64>().map_err(|_| forbidden())?) =>
            {
                return Ok(next.run(req).await);
            }
            ["keys", id] if req.method() == Method::PATCH => {
                let id = id.parse::<i64>().map_err(|_| forbidden())?;
                let body = to_bytes(req.into_body(), 1024)
                    .await
                    .map_err(|_| forbidden())?;
                let input: Toggle = serde_json::from_slice(&body).map_err(|_| forbidden())?;
                let row: (i64, String, i64, String, bool, i64) = sqlx::query_as(
                    "UPDATE downstream_keys SET enabled=$1 WHERE id=$2
                    AND group_id IN (SELECT group_id FROM workspace_groups WHERE workspace_id=$3)
                    RETURNING id,name,group_id,key_hint,enabled,created_at",
                )
                .bind(input.enabled)
                .bind(id)
                .bind(u.workspace_id)
                .fetch_optional(&s.db)
                .await?
                .ok_or_else(forbidden)?;
                return Ok(Json(json!({"id":row.0,"name":row.1,"group_id":row.2,"key_hint":row.3,"enabled":row.4,"created_at":row.5})).into_response());
            }
            _ => return Err(forbidden()),
        }
    }
    if !matches!(
        path.as_str(),
        "groups" | "upstreams" | "requests" | "keys" | "routing" | "dispatch/logs"
    ) {
        return Err(forbidden());
    }
    req.extensions_mut().insert(Scope(u.workspace_id));
    let response = next.run(req).await;
    if !response.status().is_success() {
        return Ok(response);
    }
    let data = to_bytes(response.into_body(), 32 * 1024 * 1024)
        .await
        .map_err(|_| ApiError::internal())?;
    let mut out: Value = serde_json::from_slice(&data).map_err(|_| ApiError::internal())?;
    let in_scope = |v: &Value| v.as_i64().is_some_and(|id| ids.contains(&id));
    for field in ["data", "events"] {
        let Some(rows) = out.get_mut(field).and_then(Value::as_array_mut) else {
            continue;
        };
        rows.retain_mut(|row| match path.as_str() {
            "groups" => in_scope(&row["id"]),
            "upstreams" => {
                let Some(groups) = row["group_ids"].as_array_mut() else {
                    return false;
                };
                groups.retain(in_scope);
                if groups.is_empty() {
                    return false;
                }
                row["key_hint"] = json!("****");
                true
            }
            _ => in_scope(&row["group_id"]),
        })
    }
    Ok(Json(out).into_response())
}
