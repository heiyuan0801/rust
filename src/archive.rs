//! Append-only snapshots of settled requests. The original ledger remains the
//! sole source for limits and statistics; archives never replay charges.
use crate::{ApiError, AppState, now, secrets};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State, rejection::JsonRejection},
    http::header,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[cfg(all(test, not(feature = "postgres")))]
mod tests;

type Reply = Result<Json<Value>, ApiError>;
type Input<T> = Result<Json<T>, JsonRejection>;
const MAX_ROWS: usize = 1_000;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const DAY: i64 = 86_400;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/archives", get(list).post(create))
        .route("/archives/preview", post(preview))
        .route("/archives/{id}/download", get(download))
        .route("/archives/policy", get(policy).put(set_policy))
        .layer(DefaultBodyLimit::max(2_048))
}

fn read<T>(input: Input<T>) -> Result<T, ApiError> {
    input
        .map(|Json(v)| v)
        .map_err(|_| ApiError::bad("归档参数无效"))
}
fn changed() -> ApiError {
    ApiError::conflict("可归档账单已变化，请重新预览")
}
fn validate(before: i64) -> Result<(), ApiError> {
    if before <= 0 || before > now() {
        return Err(ApiError::bad("请选择不晚于当前时间的截止日期"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cutoff {
    before: i64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Confirm {
    before: i64,
    sha256: String,
    confirm: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pagination {
    before_id: Option<i64>,
    limit: Option<i64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    enabled: bool,
    retention_days: i64,
    confirm: bool,
}

#[derive(Serialize, Deserialize, Default)]
struct Summary {
    before: i64,
    rows: usize,
    has_more: bool,
    first_at: Option<i64>,
    last_at: Option<i64>,
    total_tokens: i64,
    cost: Option<f64>,
    revenue: Option<f64>,
    profit: Option<f64>,
    priced_rows: usize,
    bytes: usize,
    sha256: String,
}

#[derive(Serialize)]
struct Archive {
    id: i64,
    created_at: i64,
    source: String,
    #[serde(flatten)]
    summary: Summary,
}

// Only export billing fields. Never pass through future columns, raw price
// documents, headers, station URLs, prompts, credential hints or token hashes.
#[derive(Serialize, sqlx::FromRow)]
struct Line {
    id: i64,
    request_id: String,
    key_id: i64,
    group_id: i64,
    upstream_id: Option<i64>,
    model: String,
    created_at: i64,
    finished_at: i64,
    state: String,
    status: Option<i64>,
    billable: bool,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    cache_read_tokens: Option<i64>,
    cache_write_tokens: Option<i64>,
    total_tokens: Option<i64>,
    sale_multiplier: f64,
    purchase_multiplier: Option<f64>,
    #[serde(serialize_with = "price_fields")]
    price: Option<String>,
    #[serde(serialize_with = "price_fields")]
    purchase_price: Option<String>,
    cost_source: Option<String>,
    workload: Option<String>,
    units: Option<i64>,
    estimated_cost_nanos: Option<i64>,
    cost_nanos: Option<i64>,
    revenue_nanos: Option<i64>,
    resolution: Option<String>,
    resolved_at: Option<i64>,
}

fn price_fields<S: serde::Serializer>(raw: &Option<String>, ser: S) -> Result<S::Ok, S::Error> {
    let Some(raw) = raw else {
        return ser.serialize_none();
    };
    let mut parsed: Value = serde_json::from_str(raw).map_err(serde::ser::Error::custom)?;
    if let Some(map) = parsed.as_object_mut() {
        map.retain(|name, v| {
            if name == "model" {
                return v
                    .as_str()
                    .is_some_and(|name| name.len() <= 512 && !name.chars().any(char::is_control));
            }
            matches!(
                name.as_str(),
                "input"
                    | "output"
                    | "cache_read"
                    | "cache_write"
                    | "per_request"
                    | "per_image"
                    | "sale_multiplier"
                    | "multiplier"
            ) && (v.is_number() || v.is_null())
        });
    } else if !parsed.is_null() {
        return Err(serde::ser::Error::custom("Invalid price snapshot"));
    }
    parsed.serialize(ser)
}

struct Batch {
    ids: Vec<i64>,
    summary: Summary,
    content: String,
}

fn digest(text: &str) -> String {
    secrets::hash(text)
        .iter()
        .map(|n| format!("{n:02x}"))
        .collect()
}

async fn collect(s: &AppState, before: i64) -> Result<Batch, ApiError> {
    // A single ordered read sees a coherent SQLite snapshot. Size and line
    // count are both bounded, and the queue shrinks after each successful batch.
    let mut rows=sqlx::query_as::<_,Line>(
        "SELECT m.id,m.request_id,m.key_id,m.group_id,m.upstream_id,m.model,m.created_at,
                m.finished_at,m.state,m.status,m.billable,m.input_tokens,m.output_tokens,
                m.cache_read_tokens,m.cache_write_tokens,m.total_tokens,m.sale_multiplier,
                m.purchase_multiplier,m.price,m.purchase_price,m.cost_source,m.workload,
                m.units,m.estimated_cost_nanos,m.cost_nanos,m.revenue_nanos,m.resolution,m.resolved_at
           FROM billing_archive_entries AS q JOIN meter_requests AS m ON m.id=q.meter_id
          WHERE q.archive_id IS NULL AND q.finished_at<$1 AND q.finished_at=m.finished_at
            AND m.state!='active' AND m.held_nanos=0
          ORDER BY q.finished_at,q.meter_id LIMIT $2")
        .bind(before).bind(MAX_ROWS as i64+1).fetch(&s.db);
    let mut ids = Vec::new();
    let mut content = String::new();
    let mut summary = Summary {
        before,
        ..Default::default()
    };
    let mut cost = None;
    let mut revenue = None;
    let mut profit = None;
    while let Some(row) = rows.try_next().await? {
        if ids.len() == MAX_ROWS {
            summary.has_more = true;
            break;
        }
        let line = serde_json::to_string(&row).map_err(|_| ApiError::internal())?;
        if content.len() + line.len() + 1 > MAX_BYTES {
            if ids.is_empty() {
                return Err(ApiError::bad("单条账单超过归档大小上限"));
            }
            summary.has_more = true;
            break;
        }
        content.push_str(&line);
        content.push('\n');
        summary.first_at.get_or_insert(row.finished_at);
        summary.last_at = Some(row.finished_at);
        summary.total_tokens = summary
            .total_tokens
            .checked_add(row.total_tokens.unwrap_or(0))
            .ok_or_else(ApiError::internal)?;
        // Sum nanodollars before formatting. A missing quote is distinct from
        // zero, and profit exists only when BOTH amounts on a row are known.
        if let Some(c) = row.cost_nanos {
            *cost.get_or_insert(0i128) += i128::from(c);
        }
        if let Some(r) = row.revenue_nanos {
            *revenue.get_or_insert(0i128) += i128::from(r);
        }
        if let Some((c, r)) = row.cost_nanos.zip(row.revenue_nanos) {
            *profit.get_or_insert(0i128) += i128::from(r) - i128::from(c);
            summary.priced_rows += 1;
        }
        ids.push(row.id);
    }
    let usd = |n: i128| n as f64 / 1_000_000_000.0;
    summary.cost = cost.map(usd);
    summary.revenue = revenue.map(usd);
    summary.profit = profit.map(usd);
    summary.bytes = content.len();
    summary.rows = ids.len();
    summary.sha256 = digest(&content);
    Ok(Batch {
        ids,
        summary,
        content,
    })
}

fn binding(created_at: i64, source: &str, summary: &str) -> String {
    format!("billing-archive/v1:{created_at}:{source}:{summary}")
}

async fn persist(
    s: &AppState,
    batch: Batch,
    scheduled_days: Option<i64>,
) -> Result<Archive, ApiError> {
    if batch.ids.is_empty() {
        return Err(changed());
    }
    let source = if scheduled_days.is_some() {
        "scheduled"
    } else {
        "manual"
    };
    let created_at = now();
    let metadata = serde_json::to_string(&batch.summary).map_err(|_| ApiError::internal())?;
    let sealed = s
        .vault
        .seal(&batch.content, &binding(created_at, source, &metadata))?;
    let ids = serde_json::to_string(&batch.ids).map_err(|_| ApiError::internal())?;
    // No JSON encoding or encryption while holding a write lock. Claims and
    // the immutable ciphertext commit atomically, even if a scheduler races us.
    let mut tx = crate::db::write(&s.db).await?;
    if let Some(days) = scheduled_days {
        let updated = sqlx::query(
            "UPDATE billing_archive_policy SET next_run=$1
            WHERE id=1 AND enabled=TRUE AND retention_days=$2 AND next_run<=$3",
        )
        .bind(created_at + 60)
        .bind(days)
        .bind(created_at)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(changed());
        }
    }
    let id = sqlx::query_scalar::<_, i64>(
        "INSERT INTO billing_archives(created_at,source,summary,payload) VALUES($1,$2,$3,$4) RETURNING id",
    )
    .bind(created_at)
    .bind(source)
    .bind(&metadata)
    .bind(sealed)
    .fetch_one(&mut *tx)
    .await?;
    let claimed=sqlx::query(dialect!("UPDATE billing_archive_entries SET archive_id=$1
        WHERE archive_id IS NULL AND finished_at<$2 AND meter_id IN (SELECT value FROM json_each($3))","UPDATE billing_archive_entries SET archive_id=$1
        WHERE archive_id IS NULL AND finished_at<$2 AND meter_id IN (SELECT value::bigint FROM jsonb_array_elements_text($3::jsonb) AS valueset(value))"))
        .bind(id).bind(batch.summary.before).bind(ids).execute(&mut *tx).await?;
    if claimed.rows_affected() != batch.ids.len() as u64 {
        return Err(changed());
    }
    tx.commit().await?;
    Ok(Archive {
        id,
        source: source.into(),
        created_at,
        summary: batch.summary,
    })
}

async fn preview(State(s): State<AppState>, input: Input<Cutoff>) -> Reply {
    let q = read(input)?;
    validate(q.before)?;
    Ok(Json(json!(collect(&s, q.before).await?.summary)))
}
async fn create(State(s): State<AppState>, input: Input<Confirm>) -> Reply {
    let q = read(input)?;
    validate(q.before)?;
    if !q.confirm || q.sha256.len() != 64 || !q.sha256.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::bad("请先预览账单并确认归档"));
    }
    let batch = collect(&s, q.before).await?;
    if batch.summary.sha256 != q.sha256 {
        return Err(changed());
    }
    Ok(Json(json!(persist(&s, batch, None).await?)))
}
async fn list(State(s): State<AppState>, Query(q): Query<Pagination>) -> Reply {
    let limit = q.limit.unwrap_or(30);
    if !(1..=100).contains(&limit) || q.before_id.is_some_and(|id| id <= 0) {
        return Err(ApiError::bad("归档分页参数无效"));
    }
    let mut rows=sqlx::query_as::<_,(i64,i64,String,String)>(
        "SELECT id,created_at,source,summary FROM billing_archives WHERE id<$1 ORDER BY id DESC LIMIT $2")
        .bind(q.before_id.unwrap_or(i64::MAX)).bind(limit+1).fetch_all(&s.db).await?;
    let has_more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let data = rows
        .into_iter()
        .map(|(id, created_at, source, raw)| {
            let summary = serde_json::from_str(&raw).map_err(|_| ApiError::internal())?;
            Ok(Archive {
                id,
                created_at,
                source,
                summary,
            })
        })
        .collect::<Result<Vec<_>, ApiError>>()?;
    Ok(Json(json!({"data":data,"has_more":has_more})))
}
async fn download(State(s): State<AppState>, Path(id): Path<i64>) -> Result<Response, ApiError> {
    let (at, source, raw, sealed): (i64, String, String, Vec<u8>) = sqlx::query_as(
        "SELECT created_at,source,summary,payload FROM billing_archives WHERE id=$1",
    )
    .bind(id)
    .fetch_one(&s.db)
    .await?;
    let corrupted = || ApiError::conflict("归档校验失败，已停止下载");
    let summary: Summary = serde_json::from_str(&raw).map_err(|_| corrupted())?;
    let text = s
        .vault
        .open(&sealed, &binding(at, &source, &raw))
        .map_err(|_| corrupted())?;
    if text.len() != summary.bytes
        || text.lines().count() != summary.rows
        || digest(&text) != summary.sha256
    {
        return Err(corrupted());
    }
    Ok((
        [
            (
                header::CONTENT_TYPE,
                "application/x-ndjson; charset=utf-8".to_string(),
            ),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"prismgate-billing-{id}.ndjson\""),
            ),
        ],
        text,
    )
        .into_response())
}
async fn policy(State(s): State<AppState>) -> Reply {
    let (enabled, retention_days): (bool, i64) =
        sqlx::query_as("SELECT enabled,retention_days FROM billing_archive_policy WHERE id=1")
            .fetch_one(&s.db)
            .await?;
    Ok(Json(
        json!({"enabled":enabled,"retention_days":retention_days}),
    ))
}
async fn set_policy(State(s): State<AppState>, input: Input<Settings>) -> Reply {
    let p = read(input)?;
    if !p.confirm || !(1..=3650).contains(&p.retention_days) {
        return Err(ApiError::bad("请确认归档设置，账龄应为 1 至 3650 天"));
    }
    sqlx::query(
        "UPDATE billing_archive_policy SET enabled=$1, retention_days=$2, next_run=0 WHERE id=1",
    )
    .bind(p.enabled)
    .bind(p.retention_days)
    .execute(&s.db)
    .await?;
    policy(State(s)).await
}
async fn scheduled(s: &AppState) -> Result<(), ApiError> {
    let at = now();
    let Some(days) = sqlx::query_scalar::<_, i64>(
        "SELECT retention_days FROM billing_archive_policy
        WHERE id=1 AND enabled=TRUE AND next_run<=$1",
    )
    .bind(at)
    .fetch_optional(&s.db)
    .await?
    else {
        return Ok(());
    };
    let batch = collect(s, at - days * DAY).await?;
    if !batch.ids.is_empty() {
        persist(s, batch, Some(days)).await?;
    }
    Ok(())
}
pub(crate) async fn tick(s: &AppState) {
    if scheduled(s).await.is_err() {
        tracing::warn!("Billing archive sweep failed or another archive won the claim");
    }
}
