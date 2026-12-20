//! Additional credentials belong to one upstream and cannot follow a URL change.
//! Credential 0 denotes the existing primary, preserving encrypted v1 records.
use crate::{
    ApiError, AppState, billing, now,
    pricing::{Billing, SYNC_SECONDS},
    upstreams::{encode, exposes_key, key_hint},
};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, patch, post},
};
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/upstreams/{id}/credentials", get(list).post(create))
        .route(
            "/upstreams/{id}/credentials/{cid}",
            patch(edit).delete(remove),
        )
        .route("/upstreams/{id}/credentials/{cid}/billing", post(sync))
}
#[derive(Serialize)]
pub(crate) struct Credential {
    pub id: i64,
    pub label: String,
    pub key_hint: String,
    pub enabled: bool,
    pub billing: Billing,
    #[serde(skip)]
    pub secret: Vec<u8>,
    #[serde(skip)]
    pub revision: i64,
}
impl Credential {
    pub fn read(row: &crate::db::DbRow, at: i64) -> Result<Self, ApiError> {
        Ok(Self {
            id: row.try_get("credential_id")?,
            label: row.try_get("label")?,
            key_hint: row.try_get("key_hint")?,
            enabled: row.try_get("active")?,
            billing: Billing::read(row, at)?,
            secret: row.try_get("secret")?,
            revision: row.try_get("cred_revision")?,
        })
    }
}
pub const KEY_VIEW:&str="SELECT u.id AS upstream_id,0 AS credential_id,'主密钥' AS label,u.key_hint,u.secret,
    u.primary_enabled AS active,u.quote,u.checked_at,u.attempted_at,u.billing_error,u.revision AS cred_revision
    FROM upstreams u UNION ALL SELECT c.upstream_id,c.id,c.label,c.key_hint,c.secret,c.enabled,c.quote,c.checked_at,c.attempted_at,c.billing_error,c.revision FROM credentials c";
pub(crate) async fn keys(s: &AppState, id: i64) -> Result<Vec<Credential>, ApiError> {
    let sql = format!(
        "SELECT k.*,u.billing_provider,u.reserve,u.manual_multiplier FROM ({KEY_VIEW}) k JOIN upstreams u ON u.id=k.upstream_id WHERE u.id=$1 ORDER BY k.credential_id"
    );
    let rows = sqlx::query(&sql).bind(id).fetch_all(&s.db).await?;
    if rows.is_empty() {
        return Err(ApiError::not_found("Unknown upstream"));
    }
    rows.iter().map(|r| Credential::read(r, now())).collect()
}
// Fetch one snapshot per request, not one round-trip for every site.
pub async fn grouped(
    s: &AppState,
    group: Option<i64>,
) -> Result<std::collections::HashMap<i64, Vec<Credential>>, ApiError> {
    grouped_in(&mut *s.db.acquire().await?, group).await
}
pub(crate) async fn grouped_in(
    db: &mut crate::db::Connection,
    group: Option<i64>,
) -> Result<std::collections::HashMap<i64, Vec<Credential>>, ApiError> {
    let filter = if group.is_some() {
        "JOIN upstream_groups ug ON ug.upstream_id=k.upstream_id AND ug.group_id=$1"
    } else {
        ""
    };
    let sql=format!("SELECT k.*,u.billing_provider,u.reserve,u.manual_multiplier FROM ({KEY_VIEW}) k JOIN upstreams u ON u.id=k.upstream_id
        {filter} ORDER BY k.upstream_id,k.credential_id");
    let mut q = sqlx::query(&sql);
    if let Some(id) = group {
        q = q.bind(id);
    }
    let rows = q.fetch_all(db).await?;
    let mut map = std::collections::HashMap::<i64, Vec<Credential>>::new();
    let at = now();
    for row in rows {
        map.entry(row.try_get("upstream_id")?)
            .or_default()
            .push(Credential::read(&row, at)?);
    }
    Ok(map)
}
type Reply = Result<Json<Value>, ApiError>;
async fn list(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    Ok(Json(json!({"data":keys(&s,id).await?})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    label: Option<String>,
    api_key: Option<String>,
    enabled: Option<bool>,
    base_url: Option<String>,
}
fn validate_label(label: &str, key: &str) -> Result<(), ApiError> {
    if label.trim().is_empty()
        || label.chars().count() > 80
        || label.chars().any(char::is_control)
        || exposes_key(label, key)
    {
        return Err(ApiError::bad("Invalid credential label"));
    }
    Ok(())
}
pub(crate) async fn add_credential(
    s: &AppState,
    upstream_id: i64,
    label: &str,
    api_key: &str,
    expected_base: &str,
) -> Result<i64, ApiError> {
    change(
        s,
        upstream_id,
        None,
        Edit {
            label: Some(label.to_owned()),
            api_key: Some(api_key.into()),
            enabled: Some(true),
            base_url: Some(expected_base.into()),
        },
    )
    .await
}
pub(crate) async fn rotate_credential(
    s: &AppState,
    upstream_id: i64,
    credential_id: i64,
    api_key: &str,
    expected_base: &str,
) -> Result<(), ApiError> {
    if credential_id <= 0 {
        return Err(ApiError::bad("An additional credential is required"));
    }
    change(
        s,
        upstream_id,
        Some(credential_id),
        Edit {
            label: None,
            api_key: Some(api_key.into()),
            enabled: None,
            base_url: Some(expected_base.into()),
        },
    )
    .await?;
    Ok(())
}
async fn change(s: &AppState, id: i64, cid: Option<i64>, input: Edit) -> Result<i64, ApiError> {
    let mut tx = crate::db::write(&s.db).await?;
    let (base, primary): (String, Vec<u8>) =
        sqlx::query_as("SELECT base_url, secret FROM upstreams WHERE id=$1")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    if input.base_url.as_deref().is_some_and(|b| b != base)
        || input.api_key.is_some() && input.base_url.is_none()
    {
        return Err(ApiError::conflict(
            "Confirm current base_url before attaching a credential",
        ));
    }
    if cid == Some(0) {
        if input.label.is_some() || input.api_key.is_some() {
            return Err(ApiError::bad("Edit primary key through upstream settings"));
        }
        let enabled = input
            .enabled
            .ok_or_else(|| ApiError::bad("Choose primary status"))?;
        sqlx::query("UPDATE upstreams SET primary_enabled=$1,revision=revision+1 WHERE id=$2")
            .bind(enabled)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        s.runtime.breakers.forget_upstream(id);
        s.dispatch.keys.forget_upstream(-id);
        return Ok(0);
    }
    let existing = sqlx::query_as::<_, (i64, String, Vec<u8>)>(
        "SELECT id,label,secret FROM credentials WHERE upstream_id=$1",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let old = cid
        .map(|n| {
            existing
                .iter()
                .find(|v| v.0 == n)
                .ok_or_else(|| ApiError::not_found("Credential not found"))
        })
        .transpose()?;
    if old.is_none() && existing.len() >= 63 {
        return Err(ApiError::bad("Maximum 64 credentials per upstream"));
    }
    let label = input
        .label
        .as_deref()
        .or_else(|| old.map(|x| x.1.as_str()))
        .unwrap_or("")
        .trim();
    let key = match input.api_key.as_ref() {
        Some(raw) => raw.to_owned(),
        None => s.vault.open(
            &old.ok_or_else(|| ApiError::bad("Missing api_key"))?.2,
            &base,
        )?,
    };
    validate_label(label, &key)?;
    let hint = key_hint(&key)?;
    let main = s.vault.open(&primary, &base)?;
    if exposes_key(label, &main) || key == main {
        return Err(ApiError::conflict("Check credential label and uniqueness"));
    }
    for (n, _, cipher) in &existing {
        let other = s.vault.open(cipher, &base)?;
        if exposes_key(label, &other) || Some(*n) != cid && key == other {
            return Err(ApiError::conflict("Check credential label and uniqueness"));
        }
    }
    let cipher = s.vault.seal(&key, &base)?;
    let saved = if let Some(n) = cid {
        sqlx::query("UPDATE credentials SET label=$1,enabled=coalesce($2,enabled),secret=$3,key_hint=$4,revision=revision+1 WHERE id=$5 AND upstream_id=$6")
            .bind(label).bind(input.enabled).bind(cipher).bind(hint).bind(n).bind(id).execute(&mut *tx).await?;
        if input.api_key.is_some() {
            sqlx::query("UPDATE credentials SET quote=NULL,checked_at=NULL,attempted_at=NULL,billing_error=NULL WHERE id=$1").bind(n).execute(&mut *tx).await?;
        }
        n
    } else {
        sqlx::query_scalar::<_, i64>(
            "INSERT INTO credentials(upstream_id,label,secret,key_hint,enabled) VALUES($1,$2,$3,$4,$5) RETURNING id",
        )
        .bind(id)
        .bind(label)
        .bind(cipher)
        .bind(hint)
        .bind(input.enabled.unwrap_or(true))
        .fetch_one(&mut *tx)
        .await?
    };
    sqlx::query("UPDATE upstreams SET revision=revision+1 WHERE id=$1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if input.api_key.is_some() || input.enabled.is_some() {
        s.dispatch.keys.forget_upstream(saved);
        s.runtime.breakers.forget_upstream(id);
    }
    Ok(saved)
}
async fn create(State(s): State<AppState>, Path(id): Path<i64>, Json(data): Json<Edit>) -> Reply {
    let id = change(&s, id, None, data).await?;
    Ok(Json(json!({"id":id})))
}
async fn edit(
    State(s): State<AppState>,
    Path((id, cid)): Path<(i64, i64)>,
    Json(data): Json<Edit>,
) -> Reply {
    let id = change(&s, id, Some(cid), data).await?;
    Ok(Json(json!({"id":id})))
}
async fn remove(State(s): State<AppState>, Path((id, cid)): Path<(i64, i64)>) -> Reply {
    if cid <= 0 {
        return Err(ApiError::bad("Primary credentials can only be disabled"));
    }
    let mut tx = s.db.begin().await?;
    sqlx::query("DELETE FROM credentials WHERE id=$1 AND upstream_id=$2 RETURNING id")
        .bind(cid)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    sqlx::query("UPDATE upstreams SET revision=revision+1 WHERE id=$1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    s.dispatch.keys.forget_upstream(cid);
    s.runtime.breakers.forget_upstream(id);
    Ok(Json(json!({"ok":true})))
}
async fn sync(State(s): State<AppState>, Path((id, cid)): Path<(i64, i64)>) -> Reply {
    let billing = if cid == 0 {
        s.refresh_billing(id, false).await?
    } else {
        refresh(&s, id, cid, false).await?
    };
    Ok(Json(json!({"billing":billing})))
}
async fn refresh(s: &AppState, id: i64, cid: i64, automatic: bool) -> Result<Billing, ApiError> {
    let _guard = s.runtime.work.claim(crate::monitor::Job::Billing(-cid))?;
    let row=sqlx::query("SELECT c.secret,c.revision,c.attempted_at,u.base_url,u.billing_provider,u.revision AS station FROM credentials c JOIN upstreams u ON u.id=c.upstream_id WHERE c.id=$1 AND u.id=$2 AND c.enabled=TRUE AND u.enabled=TRUE")
        .bind(cid).bind(id).fetch_one(&s.db).await?;
    let base: &str = row.try_get("base_url")?;
    let last: Option<i64> = row.try_get("attempted_at")?;
    if automatic && last.is_some_and(|t| t > now() - SYNC_SECONDS) {
        return Err(ApiError::conflict("Already refreshed"));
    }
    let provider: &str = row.try_get("billing_provider")?;
    if provider == "none" {
        return Err(ApiError::bad("Choose a billing provider first"));
    }
    let key = s.vault.open(row.try_get("secret")?, base)?;
    let client = crate::fleet::client_for(s, id, base).await?;
    let result = billing::fetch(&client, base, &key, provider).await;
    let (quote, error) = match result {
        Ok(q) => (Some(encode(&q)?), None),
        Err(e) => (None, Some(e)),
    };
    let at = now();
    let affected=sqlx::query("UPDATE credentials SET quote=coalesce($1,quote),checked_at=coalesce($2,checked_at),attempted_at=$3,
        billing_error=CASE WHEN billing_error='invalid_credentials' AND $4 IS NOT NULL THEN billing_error ELSE $5 END
        WHERE id=$6 AND revision=$7 AND enabled=TRUE AND EXISTS(SELECT 1 FROM upstreams WHERE id=$8 AND revision=$9 AND enabled=TRUE)")
        .bind(&quote).bind(quote.is_some().then_some(at)).bind(at).bind(error).bind(error).bind(cid)
        .bind(row.try_get::<i64,_>("revision")?).bind(id).bind(row.try_get::<i64,_>("station")?).execute(&s.db).await?;
    if affected.rows_affected() != 1 {
        return Err(ApiError::conflict("Credential changed"));
    }
    Ok(keys(s, id)
        .await?
        .into_iter()
        .find(|v| v.id == cid)
        .ok_or_else(|| ApiError::not_found("Credential changed"))?
        .billing)
}
pub async fn tick(s: &AppState) -> Result<(), ApiError> {
    let due=sqlx::query_as::<_,(i64,i64)>("SELECT c.upstream_id,c.id FROM credentials c JOIN upstreams u ON u.id=c.upstream_id
       WHERE c.enabled=TRUE AND u.enabled=TRUE AND u.billing_provider!='none' AND (c.attempted_at IS NULL OR c.attempted_at<=$1) ORDER BY c.attempted_at,c.id")
        .bind(now()-SYNC_SECONDS).fetch_all(&s.db).await?;
    stream::iter(due)
        .for_each_concurrent(4, |(id, cid)| async move {
            let _ = refresh(s, id, cid, true).await;
        })
        .await;
    Ok(())
}
