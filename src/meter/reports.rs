//! Summaries are calculated from logical requests. Missing money stays NULL.
//! Aggregate each bucket once, then fold integer counters and amounts for totals.
use super::{Reply, price::dollars};
use crate::{ApiError, AppState, now};
use axum::{
    Json,
    extract::{Query, State},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::QueryBuilder;

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(super) struct Filters {
    pub by: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub key_id: Option<i64>,
    pub group_id: Option<i64>,
    pub upstream_id: Option<i64>,
    pub model: Option<String>,
    pub before: Option<i64>,
    pub limit: Option<i64>,
    pub request_id: Option<String>,
    pub pending: Option<bool>,
}
impl Filters {
    fn window(&self) -> Result<(i64, i64), ApiError> {
        let to = self.to.unwrap_or_else(|| now() + 1);
        let from = self
            .from
            .unwrap_or_else(|| to.saturating_sub(30 * 86400).max(0));
        if from < 0 || from >= to || to > 253_402_300_800 {
            return Err(ApiError::bad("Invalid usage time range"));
        }
        Ok((from, to))
    }
    fn apply<'a>(&'a self, q: &mut QueryBuilder<'a, crate::db::Db>, (from, to): (i64, i64)) {
        q.push(" FROM meter_requests");
        if self.pending == Some(true) && self.request_id.is_none() {
            // The pending-only page looks back to epoch zero. Scan only the
            // partial index of nonzero holds instead of the entire ledger.
            q.push(dialect!(" INDEXED BY meter_holds", ""));
        }
        q.push(" WHERE created_at>=")
            .push_bind(from)
            .push(" AND created_at<")
            .push_bind(to);
        if self.pending == Some(true) {
            q.push(" AND held_nanos>0 AND state!='active'");
        }
        if let Some(id) = self.key_id {
            q.push(" AND key_id=").push_bind(id);
        }
        if let Some(id) = self.group_id {
            q.push(" AND group_id=").push_bind(id);
        }
        if let Some(id) = self.upstream_id {
            q.push(" AND upstream_id=").push_bind(id);
        }
        if let Some(m) = &self.model {
            q.push(" AND model=").push_bind(m);
        }
        if let Some(r) = &self.request_id {
            q.push(" AND request_id=").push_bind(r);
        }
    }
}
fn as_dollars<S: serde::Serializer>(amount: &Option<i64>, s: S) -> Result<S::Ok, S::Error> {
    amount.map(dollars).serialize(s)
}

#[derive(Default, Serialize, sqlx::FromRow)]
struct Summary {
    bucket: String,
    requests: i64,
    successes: i64,
    failures: i64,
    active: i64,
    resource_requests: i64,
    missing_usage: i64,
    unpriced: i64,
    unknown_cost: i64,
    priced_requests: i64,
    input_tokens: i64,
    output_tokens: i64,
    cache_read_tokens: i64,
    cache_write_tokens: i64,
    total_tokens: i64,
    #[serde(serialize_with = "as_dollars")]
    cost: Option<i64>,
    #[serde(serialize_with = "as_dollars")]
    revenue: Option<i64>,
    #[serde(serialize_with = "as_dollars")]
    profit: Option<i64>,
}

impl Summary {
    fn total(rows: &[Summary]) -> Result<Self, ApiError> {
        let mut sum = Self {
            bucket: "total".to_string(),
            ..Default::default()
        };
        for row in rows {
            sum.requests += row.requests;
            sum.successes += row.successes;
            sum.failures += row.failures;
            sum.active += row.active;
            sum.resource_requests += row.resource_requests;
            sum.missing_usage += row.missing_usage;
            sum.unpriced += row.unpriced;
            sum.unknown_cost += row.unknown_cost;
            sum.priced_requests += row.priced_requests;
            sum.input_tokens += row.input_tokens;
            sum.output_tokens += row.output_tokens;
            sum.cache_read_tokens += row.cache_read_tokens;
            sum.cache_write_tokens += row.cache_write_tokens;
            sum.total_tokens += row.total_tokens;
            // Preserve SQL SUM(NULL) and include profit only on rows where
            // BOTH amounts were known. Never subtract unrelated totals.
            for (value, dst) in [
                (row.cost, &mut sum.cost),
                (row.revenue, &mut sum.revenue),
                (row.profit, &mut sum.profit),
            ] {
                if let Some(value) = value {
                    *dst = Some(
                        dst.unwrap_or(0)
                            .checked_add(value)
                            .ok_or_else(ApiError::internal)?,
                    );
                }
            }
        }
        Ok(sum)
    }
}
const TOTALS:&str=dialect!(" AS bucket,count(*) AS requests,
 count(*) FILTER(WHERE state='completed') AS successes,
 count(*) FILTER(WHERE state IN ('failed','cancelled','interrupted')) AS failures,
 count(*) FILTER(WHERE state='active') AS active,
 count(*) FILTER(WHERE billable=FALSE) AS resource_requests,
 count(*) FILTER(WHERE state='completed' AND billable=TRUE AND (input_tokens IS NULL OR output_tokens IS NULL)) AS missing_usage,
 count(*) FILTER(WHERE state='completed' AND billable=TRUE AND price IS NULL) AS unpriced,
 count(*) FILTER(WHERE state='completed' AND billable=TRUE AND cost_nanos IS NULL) AS unknown_cost,
 count(*) FILTER(WHERE cost_nanos IS NOT NULL AND revenue_nanos IS NOT NULL) AS priced_requests,
 coalesce(sum(input_tokens),0) AS input_tokens,coalesce(sum(output_tokens),0) AS output_tokens,
 coalesce(sum(cache_read_tokens),0) AS cache_read_tokens,coalesce(sum(cache_write_tokens),0) AS cache_write_tokens,
 coalesce(sum(total_tokens),0) AS total_tokens,
 sum(cost_nanos) AS cost,sum(revenue_nanos) AS revenue,
 sum(revenue_nanos-cost_nanos) AS profit"," AS bucket,count(*) AS requests,
 count(*) FILTER(WHERE state='completed') AS successes,
 count(*) FILTER(WHERE state IN ('failed','cancelled','interrupted')) AS failures,
 count(*) FILTER(WHERE state='active') AS active,
 count(*) FILTER(WHERE billable=FALSE) AS resource_requests,
 count(*) FILTER(WHERE state='completed' AND billable=TRUE AND (input_tokens IS NULL OR output_tokens IS NULL)) AS missing_usage,
 count(*) FILTER(WHERE state='completed' AND billable=TRUE AND price IS NULL) AS unpriced,
 count(*) FILTER(WHERE state='completed' AND billable=TRUE AND cost_nanos IS NULL) AS unknown_cost,
 count(*) FILTER(WHERE cost_nanos IS NOT NULL AND revenue_nanos IS NOT NULL) AS priced_requests,
 coalesce(sum(input_tokens)::bigint,0) AS input_tokens,coalesce(sum(output_tokens)::bigint,0) AS output_tokens,
 coalesce(sum(cache_read_tokens)::bigint,0) AS cache_read_tokens,coalesce(sum(cache_write_tokens)::bigint,0) AS cache_write_tokens,
 coalesce(sum(total_tokens)::bigint,0) AS total_tokens,
 sum(cost_nanos)::bigint AS cost,sum(revenue_nanos)::bigint AS revenue,
 sum(revenue_nanos-cost_nanos)::bigint AS profit");

pub(super) async fn usage(State(s): State<AppState>, Query(f): Query<Filters>) -> Reply {
    let window = f.window()?;
    let bucket = match f.by.as_deref().unwrap_or("day") {
        "day" => dialect!(
            "date(created_at,'unixepoch')",
            "to_char(to_timestamp(created_at) AT TIME ZONE 'UTC','YYYY-MM-DD')"
        ),
        "hour" => dialect!(
            "strftime('%Y-%m-%dT%H:00:00Z',created_at,'unixepoch')",
            "to_char(to_timestamp(created_at) AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:00:00\"Z\"')"
        ),
        "model" => "model",
        "upstream" => "coalesce(cast(upstream_id AS TEXT),'unknown')",
        "key" => "cast(key_id AS TEXT)",
        "group" => "cast(group_id AS TEXT)",
        _ => return Err(ApiError::bad("Unknown usage dimension")),
    };
    let mut q = QueryBuilder::<crate::db::Db>::new("SELECT ");
    q.push(bucket).push(TOTALS);
    f.apply(&mut q, window);
    q.push(" GROUP BY bucket ORDER BY bucket");
    let data = q.build_query_as::<Summary>().fetch_all(&s.db).await?;
    let total = Summary::total(&data)?;
    Ok(Json(
        json!({"data":data,"total":total,"from":window.0,"to":window.1}),
    ))
}

#[derive(sqlx::FromRow, Serialize)]
struct Detail {
    id: i64,
    request_id: String,
    key_id: i64,
    group_id: i64,
    upstream_id: Option<i64>,
    model: String,
    created_at: i64,
    finished_at: Option<i64>,
    state: String,
    status: Option<i64>,
    billable: bool,
    resolved_at: Option<i64>,
    resolution: Option<String>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    cache_read_tokens: Option<i64>,
    cache_write_tokens: Option<i64>,
    total_tokens: Option<i64>,
    sale_multiplier: f64,
    purchase_multiplier: Option<f64>,
    workload: String,
    units: i64,
    cost_source: Option<String>,
    #[serde(skip)]
    purchase_price: Option<String>,
    #[serde(skip)]
    estimated_cost_nanos: Option<i64>,
    #[serde(skip)]
    price: Option<String>,
    #[serde(skip)]
    held_nanos: i64,
    #[serde(skip)]
    cost_nanos: Option<i64>,
    #[serde(skip)]
    revenue_nanos: Option<i64>,
}
impl Detail {
    fn view(self) -> Result<Value, ApiError> {
        let mut value = json!(&self);
        let price: Option<Value> = self
            .price
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| ApiError::internal())?;
        value["price"] = json!(price);
        value["purchase_price"] = self
            .purchase_price
            .as_deref()
            .map(serde_json::from_str::<Value>)
            .transpose()
            .map_err(|_| ApiError::internal())?
            .unwrap_or(Value::Null);
        value["estimated_cost"] = json!(self.estimated_cost_nanos.map(dollars));
        value["held_cost"] = json!(dollars(self.held_nanos));
        value["cost"] = json!(self.cost_nanos.map(dollars));
        value["revenue"] = json!(self.revenue_nanos.map(dollars));
        value["profit"] = json!(
            self.revenue_nanos
                .zip(self.cost_nanos)
                .map(|(r, c)| dollars(r - c))
        );
        Ok(value)
    }
}
pub(super) async fn requests(State(s): State<AppState>, Query(f): Query<Filters>) -> Reply {
    let limit = f.limit.unwrap_or(50);
    if !(1..=200).contains(&limit) {
        return Err(ApiError::bad("Limit must be 1 to 200"));
    }
    let window = f.window()?;
    // The default view asks for the newest requests. When those rows are
    // already inside the window this is one bounded rowid scan. Never assume
    // wall clock timestamps are monotone: retry with the exact range if needed.
    if f.to.is_none()
        && f.pending != Some(true)
        && f.request_id.is_none()
        && f.key_id.is_none()
        && f.group_id.is_none()
        && f.upstream_id.is_none()
        && f.model.is_none()
    {
        let rows = sqlx::query_as::<_, Detail>(
            "SELECT * FROM meter_requests WHERE id<=$1 ORDER BY id DESC LIMIT $2",
        )
        .bind(f.before.map_or(i64::MAX, |id| id.saturating_sub(1)))
        .bind(limit)
        .fetch_all(&s.db)
        .await?;
        if rows
            .iter()
            .all(|r| (window.0..window.1).contains(&r.created_at))
        {
            return details(rows);
        }
    }
    // Sort just the IDs for pagination. Fetch the price JSON and other
    // detail fields only for the requested page, not the whole time range.
    let mut q =
        QueryBuilder::<crate::db::Db>::new("SELECT * FROM meter_requests WHERE id IN (SELECT id");
    f.apply(&mut q, window);
    if let Some(before) = f.before {
        q.push(" AND id<").push_bind(before);
    }
    q.push(" ORDER BY id DESC LIMIT ")
        .push_bind(limit)
        .push(") ORDER BY id DESC");
    details(q.build_query_as::<Detail>().fetch_all(&s.db).await?)
}

fn details(rows: Vec<Detail>) -> Reply {
    let data = rows
        .into_iter()
        .map(Detail::view)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(json!({"data":data})))
}
