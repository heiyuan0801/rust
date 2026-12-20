//! One durable reservation per logical request, independent of attempts and
//! stream lifetime. SQLite triggers pair every transition with quota counters.
mod governance;
mod market;
pub(crate) mod price;
mod reconcile;
mod reports;
mod usage;

use crate::{ApiError, AppState, Principal, now};
use axum::{
    Json, Router,
    http::StatusCode,
    routing::{get, post},
};
pub(crate) use governance::{Access, access};
use price::{Price, nanos};
use serde::Deserialize;
use serde_json::Value;
use usage::Usage;

/// Cross-protocol responses use the same cumulative provider snapshots as
/// ticket settlement. The adapter has its own counters and never mutates a ticket.
#[derive(Default)]
pub(crate) struct ProviderUsage(Usage);

impl ProviderUsage {
    pub fn observe_event(&mut self, value: &Value) {
        self.0.observe_event(value);
    }

    /// Uncached input, output, cache reads and cache writes respectively.
    pub fn snapshot(&mut self, v: &Value) -> (u64, u64, u64, u64) {
        self.0.event(v);
        let u = &self.0;
        (
            u.input.unwrap_or_default() as u64,
            u.output.unwrap_or_default() as u64,
            u.read.unwrap_or_default() as u64,
            u.write.unwrap_or_default() as u64,
        )
    }
}

type Reply = Result<Json<Value>, ApiError>;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/key-policies", get(governance::policies))
        .route(
            "/keys/{id}/policy",
            get(governance::policy).put(governance::update),
        )
        .route("/keys/{id}/reset-usage", post(governance::reset))
        .route("/keys/batch", post(governance::batch))
        .route(
            "/prices",
            get(market::list).put(market::upsert).delete(market::remove),
        )
        .route("/marketplace", get(market::marketplace))
        .route("/usage", get(reports::usage))
        .route("/usage/requests", get(reports::requests))
        .route("/usage/requests/{id}/reconcile", post(reconcile::resolve))
}

// Called once under the process's exclusive gateway.lock. Unknown charges
// remain held for review. No abandoned request occupies a concurrency slot.
pub(crate) async fn recover(db: &crate::db::Pool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE meter_requests SET state='interrupted',finished_at=$1 WHERE state='active'",
    )
    .bind(now())
    .execute(db)
    .await?;
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct OutputLimits {
    #[serde(alias = "maxOutputTokens")]
    max_output_tokens: Option<i64>,
    max_completion_tokens: Option<i64>,
    max_tokens: Option<i64>,
    #[serde(alias = "candidateCount")]
    candidate_count: Option<i64>,
    n: Option<i64>,
    best_of: Option<i64>,
    file_bytes: Option<i64>,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Budget {
    #[serde(alias = "generationConfig")]
    generation_config: OutputLimits,
    response: OutputLimits,
    #[serde(flatten)]
    limits: OutputLimits,
}
pub(crate) fn estimate(body: &[u8]) -> Result<(i64, i64), ApiError> {
    let budget: Budget = if body.is_empty() {
        Budget::default()
    } else {
        serde_json::from_slice(body).map_err(|_| ApiError::bad("Invalid output limits"))?
    };
    let mut output = None;
    let mut copies = 1;
    for b in [&budget.limits, &budget.generation_config, &budget.response] {
        for v in [b.max_output_tokens, b.max_completion_tokens, b.max_tokens]
            .into_iter()
            .flatten()
        {
            if !(0..=1_000_000_000).contains(&v) {
                return Err(ApiError::bad("Invalid token limit"));
            }
            output = Some(v.max(output.unwrap_or(0)));
        }
        copies = copies
            .max(b.n.unwrap_or(1))
            .max(b.best_of.unwrap_or(1))
            .max(b.candidate_count.unwrap_or(1));
    }
    let input = body.len() as i64
        + budget
            .limits
            .file_bytes
            .unwrap_or(0)
            .clamp(0, 10_000_000_000);
    let output = output.unwrap_or(4096).saturating_mul(copies);
    if input + output.min(10_000_000_001) > 10_000_000_000 {
        return Err(ApiError::bad("Estimated tokens out of range"));
    }
    Ok((input, output))
}

fn limited(code: &str, message: &str) -> ApiError {
    ApiError::new(StatusCode::TOO_MANY_REQUESTS, code, message)
}

pub(crate) async fn authorize(
    s: &AppState,
    p: Principal,
    request_id: &str,
    model: &str,
    body: &[u8],
) -> Result<Ticket, ApiError> {
    reserve(s, p, request_id, model, Some(body)).await
}

/// File transfers and status reads still consume an API call. Never charge
/// usage embedded in a previously generated response a second time.
pub(crate) async fn authorize_resource(
    s: &AppState,
    p: Principal,
    request_id: &str,
    model: &str,
) -> Result<Ticket, ApiError> {
    reserve(s, p, request_id, model, None).await
}

async fn reserve(
    s: &AppState,
    p: Principal,
    request_id: &str,
    model: &str,
    body: Option<&[u8]>,
) -> Result<Ticket, ApiError> {
    let billable = body.is_some();
    let a = access(s, p).await?;
    if !a.allows_model(model) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "model_denied",
            "Model denied by key policy",
        ));
    }
    let rules = &a.rules;
    let (input, output) =
        if let Some(payload) = body.filter(|_| rules.tpm.is_some() || rules.max_cost.is_some()) {
            estimate(payload)?
        } else {
            (0, 0)
        };
    let tokens = input + output;
    // Compile patterns and inspect potentially large payloads before locking.
    // Re-check both membership and the policy revision inside the write lock.
    let mut tx = crate::db::admission(&s.db, p.id).await?;
    let at = now();
    a.check_expiry(at)?;
    // Read pricing together with the counters in a single writer round trip.
    // A NULL model key never joins a tariff for resource operations.
    let (used, charged, held, active, revision, raw): (i64, i64, i64, i64, i64, Option<String>) =
        sqlx::query_as(
            "SELECT coalesce(m.used_requests,0),coalesce(m.used_nanos,0),coalesce(m.held_nanos,0),
         coalesce(m.active,0),coalesce(m.revision,0),p.price
         FROM downstream_keys k LEFT JOIN meter_keys m ON m.key_id=k.id
         LEFT JOIN meter_prices p ON p.model=$1
         WHERE k.id=$2 AND k.group_id=$3 AND k.enabled=TRUE",
        )
        .bind(billable.then_some(model))
        .bind(p.id)
        .bind(p.group_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(ApiError::unauthorized)?;
    if revision != a.revision {
        return Err(ApiError::conflict("Key policy changed, retry the request"));
    }
    if rules.max_requests.is_some_and(|limit| used >= limit) {
        return Err(limited("request_quota", "Key request quota exceeded"));
    }
    if rules.max_concurrency.is_some_and(|limit| active >= limit) {
        return Err(limited("concurrency_limit", "Too many active requests"));
    }
    if let Some(tpm) = rules.tpm.filter(|_| billable) {
        let (requests, consumed): (i64, i64) = sqlx::query_as(dialect!(
            "SELECT count(*),coalesce(sum(coalesce(total_tokens,token_reserve)),0)
             FROM meter_requests WHERE key_id=$1 AND created_at>$2",
            "SELECT count(*),coalesce(sum(coalesce(total_tokens,token_reserve))::bigint,0)
             FROM meter_requests WHERE key_id=$1 AND created_at>$2"
        ))
        .bind(p.id)
        .bind(at - 60)
        .fetch_one(&mut *tx)
        .await?;
        if rules.rpm.is_some_and(|limit| requests >= limit) {
            return Err(limited("rpm_limit", "Requests per minute exceeded"));
        }
        if consumed.saturating_add(tokens) > tpm {
            return Err(limited(
                "tpm_limit",
                "Token reservation exceeds the minute limit",
            ));
        }
    } else if let Some(rpm) = rules.rpm {
        // The covering (key_id, created_at) index can check the Nth entry
        // without reading tokens or materializing historical request rows.
        let reached: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM meter_requests WHERE key_id=$1 AND created_at>$2
             LIMIT 1 OFFSET $3)",
        )
        .bind(p.id)
        .bind(at - 60)
        .bind(rpm - 1)
        .fetch_one(&mut *tx)
        .await?;
        if reached {
            return Err(limited("rpm_limit", "Requests per minute exceeded"));
        }
    }
    let price: Option<Price> = raw
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| ApiError::internal())?;
    let sale = rules.sale_multiplier * price.as_ref().map_or(1.0, |p| p.sale_multiplier);
    let reserve = if let Some(limit) = rules.max_cost.filter(|_| billable) {
        let limit = nanos(limit);
        let balance = limit.saturating_sub(charged).saturating_sub(held);
        if balance <= 0 {
            return Err(limited("cost_quota", "Key cost quota exhausted"));
        }
        let price = price.as_ref().ok_or_else(|| {
            ApiError::new(
                StatusCode::FORBIDDEN,
                "unpriced_model",
                "A priced model is required for this budget",
            )
        })?;
        let reserve = price.reserve(input, output, sale)?;
        if reserve > balance {
            return Err(limited(
                "cost_quota",
                "Estimated charge exceeds the remaining budget",
            ));
        }
        reserve
    } else {
        0
    };
    let receipt = sqlx::query_scalar::<_, i64>(
        "INSERT INTO meter_requests(request_id,key_id,group_id,model,created_at,token_reserve,
             held_nanos,price,sale_multiplier,billable)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",
    )
    .bind(request_id)
    .bind(p.id)
    .bind(p.group_id)
    .bind(model)
    .bind(at)
    .bind(tokens)
    .bind(reserve)
    .bind(raw)
    .bind(sale)
    .bind(billable)
    .fetch_one(&mut *tx)
    .await?;
    // Arm before the cancellable COMMIT. Use the random request ID as well as
    // the row ID so a rolled-back insert can never cancel another reservation.
    let ticket = Ticket {
        db: s.db.clone(),
        id: receipt,
        request_id: request_id.into(),
        usage: Usage::default(),
        sale,
        price,
        billable,
        tpm: rules.tpm.is_some(),
        purchase: Default::default(),
        armed: true,
        observed: false,
    };
    tx.commit().await?;
    Ok(ticket)
}

pub(crate) struct Ticket {
    db: crate::db::Pool,
    id: i64,
    request_id: String,
    usage: Usage,
    sale: f64,
    price: Option<Price>,
    billable: bool,
    tpm: bool,
    purchase: crate::cost::Purchase,
    armed: bool,
    observed: bool,
}

impl Ticket {
    pub(crate) fn output_tokens(&self) -> Option<i64> {
        self.usage.output
    }
    pub(crate) fn workload(&mut self, image: bool) {
        self.purchase.image = image;
    }
    pub(crate) fn purchase(&mut self, mut p: crate::cost::Purchase) {
        // A requested image batch size is not proof that images were delivered.
        if p.image {
            p.units = 0;
        }
        self.purchase = p;
    }
    pub(crate) fn image_count(&mut self, n: i64) {
        self.purchase.count(n);
    }
    pub(crate) fn image_response(&mut self, bytes: &[u8]) {
        if self.purchase.image
            && let Some(n) = crate::cost::image_units(bytes)
        {
            self.image_count(n)
        }
    }

    pub fn needs_usage(&self) -> bool {
        self.billable && (self.tpm || self.price.as_ref().is_some_and(Price::metered))
    }
    /// Adopt a selected candidate's cumulative counters. A discarded candidate
    /// must never mark this ticket as observed, even when it returned usage.
    pub fn observe_snapshot(&mut self, usage: &ProviderUsage) {
        if self.billable {
            self.observed = true;
            self.usage = usage.0;
        }
    }
    pub fn observe(&mut self, bytes: &[u8]) {
        if !self.billable {
            return;
        }
        self.observed = true;
        self.usage.observe(bytes);
    }
    pub async fn finish(
        mut self,
        upstream_id: i64,
        multiplier: Option<f64>,
        status: u16,
    ) -> Result<(), ApiError> {
        let success = (200..300).contains(&status);
        let state = if success { "completed" } else { "failed" };
        let u = &self.usage;
        let price = self
            .price
            .as_ref()
            .filter(|_| success || u.total().is_some());
        let multiplier = multiplier.filter(|v| v.is_finite() && *v >= 0.0);
        let buy = &self.purchase;
        let actual_price =
            if self.billable && !buy.missing_count() && (success || u.total().is_some()) {
                buy.price.as_ref().or(price)
            } else {
                None
            };
        let factor = if buy.price.is_some() {
            buy.factor
        } else {
            multiplier
        };
        let cost = actual_price.and_then(|p| p.charge(u, factor?));
        let snapshot = buy
            .price
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| ApiError::internal())?;
        let revenue = price.and_then(|p| p.charge(u, self.sale));
        let unresolved = (success || self.observed) && revenue.is_none();
        sqlx::query(
            "UPDATE meter_requests SET state=$1,upstream_id=$2,finished_at=$3,status=$4,
           input_tokens=$5,output_tokens=$6,cache_read_tokens=$7,cache_write_tokens=$8,total_tokens=$9,
           purchase_multiplier=$10,cost_nanos=$11,revenue_nanos=$12,
           purchase_price=$13,cost_source=$14,workload=$15,units=$16,estimated_cost_nanos=$17,
           held_nanos=CASE WHEN $18 THEN held_nanos ELSE 0 END,
           token_reserve=CASE WHEN $19 THEN token_reserve ELSE 0 END
           WHERE id=$20 AND request_id=$21 AND state='active'",
        )
        .bind(state)
        .bind((upstream_id > 0).then_some(upstream_id))
        .bind(now())
        .bind(i64::from(status))
        .bind(u.input)
        .bind(u.output)
        .bind(u.read)
        .bind(u.write)
        .bind(u.total())
        .bind(multiplier)
        .bind(cost)
        .bind(revenue)
        .bind(snapshot)
        .bind((!buy.source.is_empty()).then_some(buy.source))
        .bind(buy.kind())
        .bind(if buy.image { buy.units } else { 1 })
        .bind(buy.estimated)
        .bind(unresolved)
        .bind(success || self.observed)
        .bind(self.id)
        .bind(&self.request_id)
        .execute(&self.db)
        .await?;
        self.armed = false;
        Ok(())
    }
}
impl Drop for Ticket {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let db = self.db.clone();
        let id = self.id;
        let rid = self.request_id.clone();
        let observed = self.observed;
        let quote = self.purchase.clone();
        handle.spawn(async move {
            for _ in 0..3 {
                let result = sqlx::query(
                    "UPDATE meter_requests SET state='cancelled',finished_at=$1,
                     purchase_price=$2,cost_source=$3,workload=$4,units=$5,estimated_cost_nanos=$6,purchase_multiplier=$7,
                     held_nanos=CASE WHEN $8 THEN held_nanos ELSE 0 END,
                     token_reserve=CASE WHEN $9 THEN token_reserve ELSE 0 END
                     WHERE id=$10 AND request_id=$11 AND state='active'",
                )
                .bind(now())
                .bind(quote.price.as_ref().and_then(|p|serde_json::to_string(p).ok()))
                .bind((!quote.source.is_empty()).then_some(quote.source))
                .bind(quote.kind()).bind(if quote.image{quote.units}else{1}).bind(quote.estimated)
                .bind(quote.factor)
                .bind(observed)
                .bind(observed)
                .bind(id)
                .bind(&rid)
                .execute(&db)
                .await;
                if result.is_ok() || db.is_closed() {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            tracing::error!("Could not release cancelled request reservation");
        });
    }
}

#[cfg(all(test, not(feature = "postgres")))]
mod tests;
