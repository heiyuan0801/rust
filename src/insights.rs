//! Administrative reporting separates customer requests from individual upstream
//! attempts. No prompts, headers, credential values or provider bodies are read.
use crate::{ApiError, AppState, now};
use axum::{
    Json, Router,
    extract::{Query, State},
    routing::get,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/insights", get(report))
}
#[derive(Deserialize, Default)]
struct Filter {
    hours: Option<i64>,
    group_id: Option<i64>,
    upstream_id: Option<i64>,
    model: Option<String>,
    workload: Option<String>,
}
#[derive(sqlx::FromRow)]
struct Attempt {
    request_id: String,
    created_at: i64,
    model: String,
    upstream_id: i64,
    group_id: i64,
    status: i64,
    reason: String,
    ttft_ms: Option<i64>,
    output_tps: Option<f64>,
    elapsed_ms: i64,
    final_state: Option<String>,
    workload: String,
}
#[derive(Default)]
struct Metrics {
    attempts: u64,
    success: u64,
    ttft: Vec<i64>,
    tps: Vec<f64>,
    duration: Vec<i64>,
}
fn percentile<T: Copy>(data: &[T], p: usize) -> Option<T> {
    if data.is_empty() {
        None
    } else {
        Some(data[(data.len() * p).div_ceil(100) - 1])
    }
}
impl Metrics {
    fn add(&mut self, a: &Attempt, ok: bool) {
        if a.reason == "cancelled" {
            return;
        }
        self.attempts += 1;
        if ok {
            self.success += 1;
            self.duration.push(a.elapsed_ms);
            if let Some(t) = a.ttft_ms {
                self.ttft.push(t)
            }
            if let Some(t) = a.output_tps {
                self.tps.push(t)
            }
        }
    }
    fn finish(mut self) -> Value {
        self.ttft.sort_unstable();
        self.duration.sort_unstable();
        self.tps.sort_by(f64::total_cmp);
        json!({"attempts":self.attempts,"success":self.success,"ttft_samples":self.ttft.len(),"tps_samples":self.tps.len(),
            "ttft_p50":percentile(&self.ttft,50),"ttft_p95":percentile(&self.ttft,95),"elapsed_p95":percentile(&self.duration,95),
            "tps_p50":percentile(&self.tps,50),"tps_p95":percentile(&self.tps,95)})
    }
}
fn cause(reason: &str, status: i64) -> &'static str {
    match reason {
        "cancelled" => "cancelled",
        "low_balance" => "balance",
        "rate_limited" | "concurrency_limit" | "queue_timeout" => "capacity",
        "credential_cooling" | "circuit_open" | "half_open_busy" => "circuit",
        "invalid_credentials" | "upstream_auth" => "authentication",
        "first_byte_timeout" | "upstream_timeout" | "stream_timeout" | "body_timeout" => "timeout",
        "transport_error" => "connection",
        "invalid_response" | "empty_response" | "incomplete_stream" | "stream_error" => "response",
        "client_error" if status == 400 || status == 422 => "parameters",
        _ if status == 429 => "capacity",
        _ if status == 401 || status == 403 => "authentication",
        _ if status == 402 => "balance",
        _ if status >= 500 => "upstream",
        _ => "other",
    }
}
#[derive(Serialize, sqlx::FromRow)]
struct Bucket {
    bucket: i64,
    requests: i64,
    succeeded: i64,
    failed: i64,
    cancelled: i64,
    tokens: i64,
    images: i64,
    priced: i64,
    known_cost: i64,
    cost_nanos: Option<i64>,
    revenue_nanos: Option<i64>,
    profit_nanos: Option<i64>,
}
fn filters<'a>(q: &'a Filter, sql: &mut sqlx::QueryBuilder<'a, crate::db::Db>, prefix: &str) {
    if let Some(group) = q.group_id {
        sql.push(" AND ")
            .push(prefix)
            .push("group_id=")
            .push_bind(group);
    }
    if let Some(site) = q.upstream_id {
        sql.push(" AND ")
            .push(prefix)
            .push("upstream_id=")
            .push_bind(site);
    }
    if let Some(ref model) = q.model {
        sql.push(" AND ")
            .push(prefix)
            .push("model=")
            .push_bind(model);
    }
}
async fn report(
    State(s): State<AppState>,
    Query(q): Query<Filter>,
) -> Result<Json<Value>, ApiError> {
    let hours = q.hours.unwrap_or(24);
    if !matches!(hours, 1 | 6 | 24 | 168 | 720)
        || !matches!(q.workload.as_deref(), None | Some("text" | "image"))
        || q.model
            .as_ref()
            .is_some_and(|m| m.is_empty() || m.len() > 512)
    {
        return Err(ApiError::bad("Invalid analytics filter"));
    }
    let at = now();
    let step = match hours {
        1 => 300,
        6 => 900,
        24 => 3600,
        168 => 21600,
        _ => 86400,
    };
    let start = at - hours * 3600 + 1;
    let mut query = sqlx::QueryBuilder::<crate::db::Db>::new("SELECT ((created_at-");
    query.push_bind(start).push(")/").push_bind(step).push(dialect!(") AS bucket,count(*) AS requests,
       count(*) FILTER(WHERE state='completed') AS succeeded, count(*) FILTER(WHERE state IN ('failed','interrupted')) AS failed,
       count(*) FILTER(WHERE state='cancelled') AS cancelled,coalesce(sum(total_tokens),0) AS tokens,
       coalesce(sum(CASE WHEN workload='image' AND state='completed' THEN units ELSE 0 END),0) AS images,
       count(*) FILTER(WHERE cost_nanos IS NOT NULL AND revenue_nanos IS NOT NULL) AS priced,
       count(*) FILTER(WHERE cost_nanos IS NOT NULL) AS known_cost,
       sum(cost_nanos) AS cost_nanos,sum(revenue_nanos) AS revenue_nanos,sum(revenue_nanos-cost_nanos) AS profit_nanos
       FROM meter_requests WHERE billable=TRUE AND created_at>=",") AS bucket,count(*) AS requests,
       count(*) FILTER(WHERE state='completed') AS succeeded, count(*) FILTER(WHERE state IN ('failed','interrupted')) AS failed,
       count(*) FILTER(WHERE state='cancelled') AS cancelled,coalesce(sum(total_tokens)::bigint,0) AS tokens,
       coalesce(sum(CASE WHEN workload='image' AND state='completed' THEN units ELSE 0 END)::bigint,0) AS images,
       count(*) FILTER(WHERE cost_nanos IS NOT NULL AND revenue_nanos IS NOT NULL) AS priced,
       count(*) FILTER(WHERE cost_nanos IS NOT NULL) AS known_cost,
       sum(cost_nanos)::bigint AS cost_nanos,sum(revenue_nanos)::bigint AS revenue_nanos,sum(revenue_nanos-cost_nanos)::bigint AS profit_nanos
       FROM meter_requests WHERE billable=TRUE AND created_at>=")).push_bind(start).push(" AND created_at<=").push_bind(at);
    filters(&q, &mut query, "");
    if let Some(ref k) = q.workload {
        query.push(" AND workload=").push_bind(k);
    }
    let buckets = query
        .push(" GROUP BY 1 ORDER BY 1")
        .build_query_as::<Bucket>()
        .fetch_all(&s.db)
        .await?;
    let mut query=sqlx::QueryBuilder::<crate::db::Db>::new("SELECT a.request_id,a.created_at,a.model,a.upstream_id,a.group_id,a.status,a.reason,a.ttft_ms,a.output_tps,a.elapsed_ms,
        r.state AS final_state, coalesce(r.workload,'text') AS workload FROM attempts a LEFT JOIN meter_requests r ON r.request_id=a.request_id
        WHERE a.created_at>=");
    query
        .push_bind(start)
        .push(" AND a.created_at<=")
        .push_bind(at);
    filters(&q, &mut query, "a.");
    if let Some(ref k) = q.workload {
        query.push(" AND coalesce(r.workload,'text')=").push_bind(k);
    }
    let mut samples = query
        .push(" ORDER BY a.created_at DESC,a.id DESC LIMIT 20001")
        .build_query_as::<Attempt>()
        .fetch_all(&s.db)
        .await?;
    let capped = samples.len() > 20000;
    samples.truncate(20000);
    let mut summary = Metrics::default();
    let mut sites = HashMap::<i64, Metrics>::new();
    let mut models = HashMap::<String, Metrics>::new();
    let mut causes = BTreeMap::<&str, usize>::new();
    let mut errors = Vec::new();
    let mut rescued = HashSet::new();
    for a in &samples {
        let ok = (200..300).contains(&a.status) && a.reason == "ok";
        summary.add(a, ok);
        sites.entry(a.upstream_id).or_default().add(a, ok);
        models.entry(a.model.clone()).or_default().add(a, ok);
        if ok || a.reason == "cancelled" {
            continue;
        }
        let recovery = a.final_state.as_deref() == Some("completed");
        if recovery {
            rescued.insert(&a.request_id);
        }
        let kind = cause(&a.reason, a.status);
        *causes.entry(kind).or_default() += 1;
        if errors.len() < 100 {
            errors.push(json!({"request_id":a.request_id,"at":a.created_at,"model":a.model,"upstream_id":a.upstream_id,
              "group_id":a.group_id,"status":a.status,"reason":a.reason,"category":kind,"recovered":recovery,
              "elapsed_ms":a.elapsed_ms,"workload":a.workload,"final_state":a.final_state}));
        }
    }
    let mut sql = sqlx::QueryBuilder::<crate::db::Db>::new(
        "SELECT reason,count(*) AS n FROM dispatch_log WHERE kind='skipped' AND created_at>=",
    );
    sql.push_bind(start).push(" AND created_at<=").push_bind(at);
    filters(&q, &mut sql, "");
    if let Some(ref k) = q.workload {
        sql.push(" AND workload=").push_bind(k);
    }
    let skipped = sql
        .push(" GROUP BY reason ORDER BY n DESC")
        .build_query_as::<(String, i64)>()
        .fetch_all(&s.db)
        .await?;
    let mut by_site = sites.into_iter().collect::<Vec<_>>();
    by_site.sort_by_key(|(id, m)| (std::cmp::Reverse(m.attempts), *id));
    let mut by_model = models.into_iter().collect::<Vec<_>>();
    by_model.sort_by(|(a, m), (b, n)| n.attempts.cmp(&m.attempts).then(a.cmp(b)));
    Ok(Json(json!({
        "start":start,"end":at,"step":step,"buckets":buckets,
        "metrics":summary.finish(),"capped":capped,"rescued":rescued.len(),"causes":causes,"errors":errors,"skipped":skipped,
        "sites":by_site.into_iter().take(100).map(|(id,m)|json!({"id":id,"metrics":m.finish()})).collect::<Vec<_>>(),
        "models":by_model.into_iter().take(100).map(|(name,m)|json!({"name":name,"metrics":m.finish()})).collect::<Vec<_>>()
    })))
}
