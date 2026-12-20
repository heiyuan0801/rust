//! Eligibility, ranking and just-in-time admission are distinct phases.
//! Neither a preview nor an unattempted fallback takes a half-open or capacity slot.
pub(crate) mod cache;
use crate::{
    ApiError, AppState, Candidate, Policy, Principal, Strategy,
    breaker::{Breakers, Lease, Target},
    catalog::Decision,
    fleet::Options,
    meter, now, pool,
    pricing::Billing,
    secrets,
};
use axum::{
    Json, Router,
    extract::{Query, State},
    http::StatusCode,
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::QueryBuilder;
use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::time::{Instant, sleep};

type Reply = Result<Json<Value>, ApiError>;
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/dispatch/preview", post(preview))
        .route("/dispatch/logs", get(logs))
        .route("/dispatch/default", get(default_strategy).put(set_default))
}
#[derive(Default)]
pub(crate) struct Dispatch {
    pub keys: Breakers,
    pub cache: cache::Cache,
    pub waiting: AtomicUsize,
    pub timeouts: AtomicUsize,
    state: Mutex<Metrics>,
}
#[derive(Default)]
struct Metrics {
    cursors: HashMap<(i64, String, i64), usize>,
    bindings: HashMap<[u8; 32], (i64, i64, i64)>,
    sites: HashMap<i64, Station>,
}
#[derive(Default)]
struct Station {
    active: u32,
    permits: Arc<tokio::sync::Notify>,
    recent: VecDeque<i64>,
    latency: f64,
    ttft_ms: f64,
    output_tps: f64,
    ttft_samples: u32,
    tps_samples: u32,
    errors: f64,
    endpoint_failures: HashMap<String, i64>,
}
impl Dispatch {
    pub(crate) fn active(&self) -> usize {
        self.lock().sites.values().map(|v| v.active as usize).sum()
    }
    pub(crate) fn observe_probe(&self, upstream_id: i64, reason: &str, elapsed_ms: u64) {
        if matches!(reason, "ignored" | "client_error" | "cancelled") {
            return;
        }
        let mut state = self.lock();
        let site = state.sites.entry(upstream_id).or_default();
        let failure = if reason == "ok" { 0. } else { 1. };
        site.errors = site.errors * 0.8 + failure * 0.2;
        site.latency = if site.latency == 0. {
            elapsed_ms as f64
        } else {
            site.latency * 0.8 + elapsed_ms as f64 * 0.2
        };
    }
    // Use the same limits as request admission, without consuming a slot.
    pub(crate) fn has_capacity(&self, id: i64, opts: &Options, policy: &Policy, at: i64) -> bool {
        let metrics = self.lock();
        let Some(st) = metrics.sites.get(&id) else {
            return true;
        };
        if opts.concurrency > 0 && st.active >= opts.concurrency && policy.queue_ms == 0 {
            return false;
        }
        opts.rpm == 0
            || st
                .recent
                .iter()
                .rev()
                .nth(opts.rpm as usize - 1)
                .is_none_or(|&t| t <= at - 60)
    }
    fn lock(&self) -> MutexGuard<'_, Metrics> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}
fn credential_target_id(site: i64, cid: i64) -> i64 {
    if cid == 0 { -site } else { cid }
}
pub(crate) fn key_target(t: &Target, cid: i64) -> Target {
    Target {
        upstream_id: credential_target_id(t.upstream_id, cid),
        ..t.clone()
    }
}
#[derive(Clone)]
pub(crate) struct Selection {
    target: Target,
    revision: i64,
    cred_revision: i64,
    original: String,
    key_id: i64,
    sticky: Option<[u8; 32]>,
    rpm: u32,
    max: u32,
    multi: bool,
    attempts: Arc<AtomicUsize>,
    reason: &'static str,
    score: f64,
    pub(crate) fallback: bool,
}
#[derive(Serialize, Debug, sqlx::FromRow)]
pub(crate) struct Log {
    request_id: String,
    group_id: i64,
    upstream_id: i64,
    credential_id: i64,
    model: String,
    actual_model: String,
    strategy: String,
    kind: String,
    reason: String,
    multiplier: Option<f64>,
    price_source: String,
    score: Option<f64>,
    estimated_cost_nanos: Option<i64>,
    workload: String,
    cost_source: Option<String>,
    created_at: i64,
}
impl Log {
    pub async fn insert(&self, db: &mut crate::db::Connection) -> Result<(), sqlx::Error> {
        sqlx::query("INSERT INTO dispatch_log(request_id,group_id,upstream_id,credential_id,model,actual_model,strategy,kind,reason,multiplier,price_source,score,created_at,estimated_cost_nanos,workload,cost_source)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)").bind(&self.request_id).bind(self.group_id).bind(self.upstream_id)
            .bind(self.credential_id).bind(&self.model).bind(&self.actual_model).bind(&self.strategy).bind(&self.kind).bind(&self.reason)
            .bind(self.multiplier).bind(&self.price_source).bind(self.score).bind(self.created_at).bind(self.estimated_cost_nanos).bind(&self.workload).bind(&self.cost_source).execute(db).await?;
        Ok(())
    }
    fn entry(c: &Candidate, request_id: &str, kind: &str, reason: &str) -> Self {
        Self {
            request_id: request_id.into(),
            group_id: c.selection.target.group_id,
            upstream_id: c.id,
            credential_id: c.credential_id,
            model: c.selection.original.clone(),
            actual_model: c.model.clone(),
            strategy: c.decision.policy.strategy.name().into(),
            kind: kind.into(),
            reason: reason.into(),
            multiplier: c.decision.multiplier,
            price_source: c.decision.price_source.into(),
            score: Some(c.selection.score),
            estimated_cost_nanos: c.purchase.estimated,
            workload: c.purchase.kind().into(),
            cost_source: Some(c.purchase.source.into()),
            created_at: now(),
        }
    }
}
#[derive(Deserialize)]
struct Filters {
    group_id: Option<i64>,
    request_id: Option<String>,
    limit: Option<i64>,
}
async fn logs(
    State(s): State<AppState>,
    scope: Option<axum::Extension<crate::access::Scope>>,
    Query(q): Query<Filters>,
) -> Reply {
    let workspace = scope.map(|axum::Extension(v)| v.0);
    let mut sql = QueryBuilder::new("SELECT * FROM dispatch_log WHERE 1=1");
    if let Some(id) = q.group_id {
        sql.push(" AND group_id=").push_bind(id);
    }
    if let Some(r) = q.request_id {
        sql.push(" AND request_id=").push_bind(r);
    }
    if let Some(w) = workspace {
        sql.push(" AND group_id IN (SELECT group_id FROM workspace_groups WHERE workspace_id=")
            .push_bind(w)
            .push(")");
    }
    let rows = sql
        .push(" ORDER BY id DESC LIMIT ")
        .push_bind(q.limit.unwrap_or(100).clamp(1, 500))
        .build_query_as::<Log>()
        .fetch_all(&s.db)
        .await?;
    Ok(Json(json!({"data":rows})))
}
async fn default_strategy(State(s): State<AppState>) -> Reply {
    let val: String = sqlx::query_scalar("SELECT strategy FROM gateway_defaults WHERE id=1")
        .fetch_one(&s.db)
        .await?;
    Ok(Json(json!({"strategy":val})))
}
#[derive(Deserialize)]
struct DefaultStrategy {
    strategy: Strategy,
}
async fn set_default(State(s): State<AppState>, Json(d): Json<DefaultStrategy>) -> Reply {
    if d.strategy == Strategy::Inherit {
        return Err(ApiError::bad("Choose a concrete strategy"));
    }
    sqlx::query("UPDATE gateway_defaults SET strategy=$1 WHERE id=1")
        .bind(d.strategy.name())
        .execute(&s.db)
        .await?;
    default_strategy(State(s)).await
}
#[derive(Deserialize)]
struct Preview {
    workload: Option<String>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    units: Option<i64>,
    key_id: Option<i64>,
    group_id: i64,
    model: String,
}
async fn preview(State(s): State<AppState>, Json(q): Json<Preview>) -> Reply {
    if q.model.is_empty() || q.model.len() > 512 {
        return Err(ApiError::bad("Invalid model"));
    }
    let p = Principal {
        id: q.key_id.unwrap_or(0),
        group_id: q.group_id,
    };
    let access = if q.key_id.is_some() {
        Some(meter::access(&s, p).await?)
    } else {
        None
    };
    let estimate = crate::cost::Estimate {
        input: q.input_tokens.unwrap_or(1000),
        output: q.output_tokens.unwrap_or(1024),
        units: q.units.unwrap_or(1),
        image: match q.workload.as_deref().unwrap_or("text") {
            "image" => true,
            "text" => false,
            _ => return Err(ApiError::bad("Unknown workload")),
        },
    };
    if !(0..=1_000_000_000).contains(&estimate.input)
        || !(0..=1_000_000_000).contains(&estimate.output)
        || !(1..=1_000_000).contains(&estimate.units)
    {
        return Err(ApiError::bad("Invalid estimate"));
    }
    let (ordered, skipped) = s
        .rank(p, &q.model, "", "", "", access.as_ref(), true, estimate)
        .await?;
    let attempts = (!ordered.choices.is_empty()).then_some(ordered.policy.max_attempts);
    let plans = ordered
        .map(|item| item.map(|c| Log::entry(&c, "", "candidate", c.selection.reason)))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Json(
        json!({"data":plans,"skipped":skipped,"max_attempts":attempts}),
    ))
}
// Store only indexes while ranking. Opening an API key, building the client
// and copying request-specific strings are deferred until an actual attempt.
pub(crate) struct Plan {
    state: AppState,
    group: Arc<cache::Group>,
    policy: Policy,
    p: Principal,
    model: String,
    sticky: Option<[u8; 32]>,
    estimate: crate::cost::Estimate,
    choices: Vec<Ranked>,
    attempts: Arc<AtomicUsize>,
    position: usize,
    mirror: usize,
    round: usize,
    preview: bool,
}
struct Ranked {
    estimated: Option<i64>,
    fallback_order: usize,
    alias: String,
    station: usize,
    actual: usize,
    key: usize,
    priority: i64,
    degraded: bool,
    slow: bool,
    busy: bool,
    sticky: bool,
    rotation: usize,
    score: f64,
    reason: &'static str,
    endpoints: Arc<[usize]>,
}
impl Plan {
    fn materialize(&self, r: &Ranked) -> Result<Candidate, ApiError> {
        let site = &self.group.stations[r.station];
        let key = &site.keys[r.key];
        let actual = &site.models[r.actual];
        let endpoint = r.endpoints[self.mirror];
        let reason = if self.round > 0 {
            "same_site_retry"
        } else if self.mirror > 0 {
            "mirror"
        } else {
            r.reason
        };
        let (client, redactions, has_custom_ua, api_key) = if self.preview {
            (self.state.http.clone(), vec![], false, String::new())
        } else {
            let (client, redactions, has_custom_ua) = site.transport(&self.state)?;
            (
                client,
                redactions,
                has_custom_ua,
                self.state.vault.open(&key.secret, &site.base)?,
            )
        };
        Ok(Candidate {
            // The plan pins the immutable price book used for ranking. Only
            // materialized candidates need a full price snapshot for settlement.
            purchase: self.group.book.quote(
                site.id,
                &r.alias,
                actual,
                self.estimate,
                key.billing.multiplier,
            ),
            id: site.id,
            credential_id: key.id,
            model: actual.clone(),
            protocol: site.opts.protocol.clone(),
            api_key,
            has_custom_ua,
            client,
            redactions,
            base_url: if endpoint == 0 {
                site.base.clone()
            } else {
                site.opts.mirrors[endpoint - 1].clone()
            },
            decision: Decision {
                policy: self.policy.clone(),
                multiplier: key.billing.multiplier,
                price_source: key.billing.price_source,
            },
            selection: Selection {
                target: Target {
                    group_id: self.p.group_id,
                    upstream_id: site.id,
                    model: actual.clone(),
                },
                revision: site.revision,
                cred_revision: key.revision,
                original: self.model.clone(),
                key_id: self.p.id,
                sticky: self.sticky,
                rpm: site.opts.rpm,
                max: site.opts.concurrency,
                multi: site.multi,
                attempts: self.attempts.clone(),
                reason,
                score: r.score,
                fallback: r.fallback_order > 0,
            },
        })
    }
}
impl Iterator for Plan {
    type Item = Result<Candidate, ApiError>;
    fn next(&mut self) -> Option<Self::Item> {
        if self.choices.is_empty()
            || self.round > self.policy.same_site_retries as usize
            || self.attempts.load(Ordering::Relaxed) >= self.policy.max_attempts
        {
            return None;
        }
        let choice = &self.choices[self.position];
        let result = self.materialize(choice);
        self.mirror += 1;
        if self.mirror == choice.endpoints.len() {
            self.mirror = 0;
            self.position += 1;
            if self.position == self.choices.len() {
                self.position = 0;
                self.round += 1;
            }
        }
        Some(result)
    }
}
fn lottery(request_id: &str, id: i64) -> f64 {
    let hash = secrets::hash(&format!("{request_id}:{id}"));
    let bits = u32::from_le_bytes(hash[..4].try_into().unwrap());
    (bits as f64 + 1.0) / (u32::MAX as f64 + 2.0)
}
fn score(
    strategy: Strategy,
    price: Option<f64>,
    weight: f64,
    error: f64,
    latency: f64,
    ttft: Option<f64>,
    tps: Option<f64>,
    estimated_usd: Option<f64>,
    active: u32,
    sample: f64,
) -> f64 {
    let resp_ms = ttft.unwrap_or_else(|| if latency > 0. { latency } else { 500. });
    match strategy {
        Strategy::Priority | Strategy::Inherit => 0.,
        Strategy::LowestCost => price.unwrap_or(f64::MAX),
        Strategy::Adaptive => {
            (1. + error * 8.)
                * (1. + ttft.unwrap_or(latency) / 1000.)
                * (1. + active as f64)
                * (1. + price.unwrap_or(1.))
                / weight
        }
        Strategy::StableFirst => {
            error * 1000. + ttft.unwrap_or(latency) / 1000. + (1. + active as f64) / weight
        }
        Strategy::Fastest => {
            let tps_term = tps.map(|v| (1000. / v.max(1.)).min(200.)).unwrap_or(25.);
            (resp_ms / 1000. + tps_term / 100.)
                * (1. + error * 6.)
                * (1. + active as f64 * 0.25)
                / weight
        }
        Strategy::Balanced => {
            let price_term = estimated_usd
                .map(|usd| (usd * 100.).min(50.))
                .or(price)
                .unwrap_or(1.);
            let tps_term = tps.map(|v| (500. / v.max(1.)).min(100.)).unwrap_or(12.);
            (1. + price_term)
                * (1. + resp_ms / 1500. + tps_term / 100.)
                * (1. + error * 8.)
                * (1. + active as f64 * 0.2)
                / weight
        }
        Strategy::Weighted => -sample.ln() / weight,
        Strategy::Failover => -weight,
    }
}
fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "upstreams_unavailable",
        "All eligible upstreams are temporarily unavailable",
    )
}
impl AppState {
    pub(crate) async fn visible_models(&self, p: Principal) -> Result<Vec<String>, ApiError> {
        let access = meter::access(self, p).await?;
        let group = self.dispatch.cache.read(self, p.group_id).await?;
        let visible = group
            .stations
            .iter()
            .map(|site| site.visible(&access))
            .collect::<Vec<_>>();
        Ok(group
            .index
            .iter()
            .filter(|(name, slots)| {
                access.allows_model(name) && slots.iter().any(|&(i, _)| visible[i])
            })
            .map(|(name, _)| name.clone())
            .collect())
    }
    pub(crate) async fn model_visible(&self, p: Principal, model: &str) -> Result<bool, ApiError> {
        let access = meter::access(self, p).await?;
        if !access.allows_model(model) {
            return Ok(false);
        }
        let group = self.dispatch.cache.read(self, p.group_id).await?;
        Ok(group.index.get(model).is_some_and(|slots| {
            slots
                .iter()
                .any(|&(i, _)| group.stations[i].visible(&access))
        }))
    }
    // Resource bindings and long-lived sessions need random access. Ordinary
    // relay requests consume Plan lazily and typically open just one key.
    pub(crate) async fn plan(
        &self,
        p: Principal,
        model: &str,
        session: &str,
        request_id: &str,
    ) -> Result<Vec<Candidate>, ApiError> {
        self.plan_relay(p, model, session, request_id)
            .await?
            .collect()
    }
    pub(crate) async fn plan_relay(
        &self,
        p: Principal,
        model: &str,
        session: &str,
        request_id: &str,
    ) -> Result<Plan, ApiError> {
        self.plan_for(p, model, session, request_id, Default::default())
            .await
    }
    pub(crate) async fn plan_for(
        &self,
        p: Principal,
        model: &str,
        session: &str,
        request_id: &str,
        estimate: crate::cost::Estimate,
    ) -> Result<Plan, ApiError> {
        self.plan_for_request(p, model, session, "", request_id, estimate)
            .await
    }
    pub(crate) async fn plan_for_request(
        &self,
        p: Principal,
        model: &str,
        session: &str,
        cache_key: &str,
        request_id: &str,
        estimate: crate::cost::Estimate,
    ) -> Result<Plan, ApiError> {
        let access = meter::access(self, p).await?;
        let (ordered, skips) = self
            .rank(
                p,
                model,
                session,
                cache_key,
                request_id,
                Some(&access),
                false,
                estimate,
            )
            .await?;
        let known = skips
            .iter()
            .any(|d| !matches!(d.reason.as_str(), "disabled" | "key_denied"));
        for log in skips {
            self.runtime.log(log);
        }
        if ordered.choices.is_empty() {
            return Err(if known {
                unavailable()
            } else {
                crate::catalog::missing()
            });
        }
        Ok(ordered)
    }
    #[allow(clippy::too_many_arguments)]
    async fn rank(
        &self,
        p: Principal,
        model: &str,
        session: &str,
        cache_key: &str,
        request_id: &str,
        access: Option<&meter::Access>,
        preview: bool,
        estimate: crate::cost::Estimate,
    ) -> Result<(Plan, Vec<Log>), ApiError> {
        if access.is_some_and(|a| !a.allows_model(model)) {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "model_denied",
                "Model not permitted",
            ));
        }
        let group = self.dispatch.cache.read(self, p.group_id).await?;
        let policy = group.book.image.policy(estimate.image, group.policy.clone());
        let lane = if estimate.image {
            format!("\0image:{model}")
        } else {
            model.to_owned()
        };
        let at = now();
        let sticky_ttl = policy.effective_sticky_seconds();
        let (affinity_raw, prompt_cache_affinity) = if !session.is_empty() && session.len() <= 1024
        {
            (Some(session), false)
        } else if policy.prompt_cache_sticky && !cache_key.is_empty() && cache_key.len() <= 128 {
            (Some(cache_key), true)
        } else {
            (None, false)
        };
        let session_key = (sticky_ttl > 0)
            .then_some(affinity_raw)
            .flatten()
            .map(|token| {
                let kind = if prompt_cache_affinity { "pc" } else { "sid" };
                secrets::hash(&format!(
                    "{kind}:{}:{}:{}:{token}",
                    p.id,
                    p.group_id,
                    lane.len().to_string() + ":" + &lane
                ))
            });
        let mut model_chain: Vec<(usize, String)> = vec![(0, model.to_owned())];
        for (idx, fb) in policy.fallback_models(model).into_iter().enumerate() {
            if access.is_none_or(|a| a.allows_model(fb)) {
                model_chain.push((idx + 1, fb.to_owned()));
            }
        }
        let mut ranks = Vec::new();
        let mut skipped = Vec::new();
        let sample_id = if preview { "preview" } else { request_id };
        for (fallback_order, alias) in &model_chain {
            let fallback_order = *fallback_order;
            for &(station_index, actual_index) in group.index.get(alias).into_iter().flatten() {
                let row = &group.stations[station_index];
                let id = row.id;
                let opts = &row.opts;
                let actual = row.models[actual_index].as_str();
                let mut target = Target {
                    group_id: p.group_id,
                    upstream_id: id,
                    model: actual.into(),
                };
                let priority = row.priority;
                let weight = access.map_or(Some(1.), |a| a.weight(id));
                let site = self.runtime.breakers.routing_health(&target, &policy, at);
                let enabled = row.enabled;
                let (
                    active,
                    error,
                    latency,
                    ttft_ms,
                    output_tps,
                    ttft_samples,
                    tps_samples,
                    throttled,
                    rotation,
                    affinity,
                    shift,
                    endpoints,
                ) = {
                    let mut metrics = self.dispatch.lock();
                    if metrics.cursors.len() >= 8192 {
                        metrics.cursors.clear()
                    }
                    let rotation = metrics
                        .cursors
                        .get(&(p.group_id, lane.clone(), priority))
                        .copied()
                        .unwrap_or(0);
                    let shift = if row.multi {
                        metrics
                            .cursors
                            .get(&(p.group_id, lane.clone(), -id))
                            .copied()
                            .unwrap_or(0)
                    } else {
                        0
                    };
                    let affinity = (fallback_order == 0)
                        .then_some(session_key)
                        .flatten()
                        .and_then(|k| metrics.bindings.get(&k).copied())
                        .filter(|v| v.2 > at);
                    let st = metrics.sites.entry(id).or_default();
                    while st.recent.front().is_some_and(|v| *v <= at - 60) {
                        st.recent.pop_front();
                    }
                    (
                        st.active,
                        st.errors,
                        st.latency,
                        st.ttft_ms,
                        st.output_tps,
                        st.ttft_samples,
                        st.tps_samples,
                        opts.rpm > 0 && st.recent.len() >= opts.rpm as usize,
                        rotation,
                        affinity,
                        shift,
                        {
                            let mut index: Vec<usize> = (0..=opts.mirrors.len()).collect();
                            if !st.endpoint_failures.is_empty() {
                                index.sort_by_key(|&i| {
                                    let url = if i == 0 {
                                        &row.base
                                    } else {
                                        &opts.mirrors[i - 1]
                                    };
                                    st.endpoint_failures.get(url).is_some_and(|&v| v > at)
                                });
                            }
                            Arc::<[usize]>::from(index)
                        },
                    )
                };
                let busy = opts.concurrency > 0 && active >= opts.concurrency;
                let slow = (policy.slow_ttft_ms > 0
                    && ttft_samples > 0
                    && ttft_ms > policy.slow_ttft_ms as f64)
                    || (policy.min_tps > 0
                        && tps_samples > 0
                        && output_tps < policy.min_tps as f64);
                let mut station = Vec::with_capacity(row.keys.len());
                let sample = if policy.strategy == Strategy::Weighted {
                    lottery(sample_id, id)
                } else {
                    1.0
                };
                let permitted = group.book.image.permits(id, estimate.image);
                let quote = matches!(policy.strategy, Strategy::LowestCost | Strategy::Balanced)
                    .then(|| group.book.quote(id, alias, actual, estimate, None));
                let live_ttft = (ttft_samples > 0).then_some(ttft_ms);
                let live_tps = (tps_samples > 0 && output_tps > 0.0).then_some(output_tps);
                for (key_index, key) in row.keys.iter().enumerate() {
                    target.upstream_id = credential_target_id(id, key.id);
                    let kh = self.dispatch.keys.routing_health(&target, &policy, at);
                    let reason = if !enabled {
                        Some("disabled")
                    } else if weight.is_none() {
                        Some("key_denied")
                    } else if !permitted {
                        Some("workload_excluded")
                    } else if estimate.image && opts.protocol == "anthropic" {
                        Some("image_unsupported")
                    } else if !key.enabled {
                        Some("credential_disabled")
                    } else if key.billing.blocked_reason.is_some() {
                        key.billing.blocked_reason
                    } else if site.blocked() {
                        Some("circuit_open")
                    } else if kh.blocked() {
                        Some("credential_cooling")
                    } else if throttled {
                        Some("rate_limited")
                    } else if busy && policy.queue_ms == 0 {
                        Some("concurrency_limit")
                    } else {
                        None
                    };
                    if let Some(reason) = reason {
                        skipped.push(Log {
                            request_id: request_id.into(),
                            group_id: p.group_id,
                            upstream_id: id,
                            credential_id: key.id,
                            model: model.into(),
                            actual_model: actual.into(),
                            strategy: policy.strategy.name().into(),
                            kind: "skipped".into(),
                            reason: reason.into(),
                            multiplier: key.billing.multiplier,
                            price_source: key.billing.price_source.into(),
                            score: None,
                            estimated_cost_nanos: None,
                            workload: estimate.kind().into(),
                            cost_source: None,
                            created_at: at,
                        });
                        continue;
                    }
                    let degraded = site.degraded || kh.degraded;
                    let sticky =
                        affinity.is_some_and(|binding| binding.0 == id && binding.1 == key.id);
                    let estimated = quote
                        .as_ref()
                        .and_then(|q| q.estimate_for_key(estimate, key.billing.multiplier));
                    let estimated_usd = estimated.map(|n| n as f64 / 1e9);
                    let score = if policy.strategy == Strategy::LowestCost
                        && let Some(usd) = estimated_usd
                    {
                        usd
                    } else {
                        score(
                            policy.strategy,
                            key.billing.multiplier,
                            opts.weight as f64 * weight.unwrap_or(1.0),
                            error,
                            latency,
                            live_ttft,
                            live_tps,
                            estimated_usd,
                            active,
                            sample,
                        )
                    };
                    let reason = if fallback_order > 0 {
                        "model_fallback"
                    } else if degraded {
                        "recent_failure"
                    } else if busy {
                        "queued"
                    } else if slow {
                        "slow_demoted"
                    } else if sticky {
                        if prompt_cache_affinity {
                            "prompt_cache_affinity"
                        } else {
                            "session_affinity"
                        }
                    } else if site.state == "half_open" || kh.state == "half_open" {
                        "half_open"
                    } else {
                        policy.strategy.name()
                    };
                    station.push(Ranked {
                        estimated,
                        fallback_order,
                        alias: alias.clone(),
                        station: station_index,
                        actual: actual_index,
                        key: key_index,
                        score,
                        reason,
                        priority,
                        degraded,
                        slow,
                        busy,
                        sticky,
                        rotation,
                        endpoints: endpoints.clone(),
                    });
                }
                if !station.is_empty() {
                    let n = station.len();
                    station.rotate_left(shift % n);
                    ranks.push(station);
                }
            }
        }
        let compare = |a: &Ranked, b: &Ranked| {
            (
                a.fallback_order,
                a.priority,
                a.busy,
                a.degraded,
                a.slow,
                !a.sticky,
            )
                .cmp(&(
                    b.fallback_order,
                    b.priority,
                    b.busy,
                    b.degraded,
                    b.slow,
                    !b.sticky,
                ))
                .then_with(|| {
                    if policy.strategy == Strategy::LowestCost {
                        match (a.estimated, b.estimated) {
                            (Some(x), Some(y)) => x.cmp(&y),
                            (Some(_), None) => std::cmp::Ordering::Less,
                            (None, Some(_)) => std::cmp::Ordering::Greater,
                            (None, None) => a.score.total_cmp(&b.score),
                        }
                    } else {
                        a.score.total_cmp(&b.score)
                    }
                })
        };
        for site in &mut ranks {
            site.sort_by(compare);
        }
        ranks.sort_by(|a, b| compare(&a[0], &b[0]));
        if !matches!(
            policy.strategy,
            Strategy::Failover | Strategy::StableFirst | Strategy::Weighted
        ) {
            for tier in ranks.chunk_by_mut(|a, b| compare(&a[0], &b[0]).is_eq()) {
                let shift = tier[0][0].rotation % tier.len();
                tier.rotate_left(shift);
            }
        }
        if !preview {
            let mut m = self.dispatch.lock();
            for priority in ranks
                .iter()
                .map(|site| site[0].priority)
                .collect::<BTreeSet<_>>()
            {
                let c = m
                    .cursors
                    .entry((p.group_id, lane.clone(), priority))
                    .or_default();
                *c = c.wrapping_add(1);
            }
        }
        // Interleave credentials across stations before retrying mirrors or rounds.
        let mut choices = Vec::with_capacity(ranks.iter().map(Vec::len).sum());
        let mut sites = ranks.into_iter().map(Vec::into_iter).collect::<Vec<_>>();
        while !sites.is_empty() {
            sites.retain_mut(|it| {
                if let Some(c) = it.next() {
                    choices.push(c)
                }
                it.len() > 0
            });
        }
        Ok((
            Plan {
                state: self.clone(),
                group,
                policy,
                p,
                model: model.into(),
                sticky: session_key,
                estimate,
                choices,
                attempts: Default::default(),
                position: 0,
                mirror: 0,
                round: 0,
                preview,
            },
            skipped,
        ))
    }
}

struct Slot {
    dispatch: Arc<Dispatch>,
    site: i64,
}
impl Drop for Slot {
    fn drop(&mut self) {
        if let Some(s) = self.dispatch.lock().sites.get_mut(&self.site) {
            s.active = s.active.saturating_sub(1);
            s.permits.notify_one();
        }
    }
}
struct Waiting<'a>(&'a AtomicUsize);
impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}
impl Dispatch {
    async fn acquire(self: &Arc<Self>, id: i64, max: u32, queue_ms: u64) -> Option<Slot> {
        let end = Instant::now() + Duration::from_millis(queue_ms);
        let mut waiting = None;
        loop {
            let notified = {
                let mut state = self.lock();
                let site = state.sites.entry(id).or_default();
                if max == 0 || site.active < max {
                    site.active += 1;
                    return Some(Slot {
                        dispatch: self.clone(),
                        site: id,
                    });
                }
                if queue_ms == 0 {
                    return None;
                }
                if Instant::now() >= end {
                    self.timeouts.fetch_add(1, Ordering::Relaxed);
                    return None;
                }
                waiting.get_or_insert_with(|| {
                    self.waiting.fetch_add(1, Ordering::Relaxed);
                    Waiting(&self.waiting)
                });
                // Register before releasing the lock so concurrent completions
                // can't collapse multiple free slots into a single wake-up.
                let mut event = Box::pin(site.permits.clone().notified_owned());
                event.as_mut().enable();
                event
            };
            if tokio::time::timeout_at(end, notified).await.is_err() {
                self.timeouts.fetch_add(1, Ordering::Relaxed);
                return None;
            }
        }
    }
}
pub(crate) struct Permit {
    state: AppState,
    _slot: Slot,
    lease: Lease,
    credential: Lease,
    selection: Selection,
    cid: i64,
    endpoint: String,
    ttl: u64,
}
impl Permit {
    pub(crate) fn finish_with_timing(
        self,
        reason: &str,
        elapsed_ms: u64,
        ttft_ms: Option<i64>,
        output_tps: Option<f64>,
    ) {
        let t = &self.selection.target;
        let now = now();
        let key_result = self
            .state
            .dispatch
            .keys
            .finish(self.credential, reason, elapsed_ms, now);
        if self.selection.multi && key_result.is_some() {
            self.state.event(
                t,
                if key_result == Some("opened") {
                    "key_opened"
                } else {
                    "key_recovered"
                },
                reason,
                elapsed_ms,
            );
        }
        // A single failed key must not blacklist its siblings. The site lease is
        // still used for explicit probes, single-key sites and half-open trials.
        let site_result = if self.selection.multi && reason != "ok" {
            "ignored"
        } else {
            reason
        };
        self.state
            .finish_health(t, self.lease, site_result, elapsed_ms);
        if matches!(reason, "ignored" | "client_error" | "cancelled") {
            return;
        }
        let mut state = self.state.dispatch.lock();
        let site = state.sites.entry(t.upstream_id).or_default();
        let failure = if reason == "ok" { 0. } else { 1. };
        site.errors = site.errors * 0.8 + failure * 0.2;
        site.latency = if site.latency == 0. {
            elapsed_ms as f64
        } else {
            site.latency * 0.8 + elapsed_ms as f64 * 0.2
        };
        if reason == "ok" {
            if let Some(ms) = ttft_ms {
                let v = ms.max(0) as f64;
                site.ttft_ms = if site.ttft_samples == 0 {
                    v
                } else {
                    site.ttft_ms * 0.75 + v * 0.25
                };
                site.ttft_samples = site.ttft_samples.saturating_add(1);
            }
            if let Some(tps) = output_tps.filter(|v| v.is_finite() && *v > 0.0) {
                site.output_tps = if site.tps_samples == 0 {
                    tps
                } else {
                    site.output_tps * 0.75 + tps * 0.25
                };
                site.tps_samples = site.tps_samples.saturating_add(1);
            }
        }
        if matches!(
            reason,
            "transport_error" | "upstream_error" | "first_byte_timeout" | "upstream_timeout"
        ) {
            site.endpoint_failures.retain(|_, v| *v > now);
            site.endpoint_failures.insert(self.endpoint, now + 30);
        }
        if let Some(hash) = self.selection.sticky
            && !self.selection.fallback
        {
            if state.bindings.len() >= 8192 {
                state.bindings.retain(|_, v| v.2 > now);
            }
            if reason == "ok" && state.bindings.len() < 8192 {
                state
                    .bindings
                    .insert(hash, (t.upstream_id, self.cid, now + self.ttl as i64));
            } else if state
                .bindings
                .get(&hash)
                .is_some_and(|v| v.0 == t.upstream_id && v.1 == self.cid)
            {
                state.bindings.remove(&hash);
            }
        }
    }
}
impl AppState {
    async fn slot(&self, c: &Candidate) -> Option<Slot> {
        self.dispatch
            .acquire(c.id, c.selection.max, c.decision.policy.queue_ms)
            .await
    }
    pub(crate) async fn admit(&self, c: &Candidate, request_id: &str) -> Result<Permit, ApiError> {
        let sel = &c.selection;
        let policy = &c.decision.policy;
        let fail = |reason: &str| {
            self.runtime
                .log(Log::entry(c, request_id, "skipped", reason));
            unavailable()
        };
        let num = sel.attempts.load(Ordering::Relaxed);
        if num >= policy.max_attempts {
            return Err(unavailable());
        }
        if num > 0 && policy.retry_delay_ms > 0 {
            sleep(Duration::from_millis(policy.retry_delay_ms)).await;
        }
        let slot = self.slot(c).await.ok_or_else(|| fail("queue_timeout"))?;
        let p = Principal {
            id: sel.key_id,
            group_id: sel.target.group_id,
        };
        let access = meter::access(self, p).await?;
        if !access.allows_model(&sel.original) || access.weight(c.id).is_none() {
            return Err(fail("key_denied"));
        }
        let row=sqlx::query(&format!("SELECT k.quote,k.checked_at,k.attempted_at,k.billing_error,u.reserve,u.manual_multiplier,u.billing_provider FROM ({}) k
             JOIN upstreams u ON u.id=k.upstream_id JOIN upstream_groups g ON g.upstream_id=u.id
             WHERE u.id=$1 AND u.revision=$2 AND u.enabled=TRUE AND g.group_id=$3 AND k.credential_id=$4 AND k.cred_revision=$5 AND k.active=TRUE",pool::KEY_VIEW))
            .bind(c.id).bind(sel.revision).bind(p.group_id).bind(c.credential_id).bind(sel.cred_revision).fetch_optional(&self.db).await?
            .ok_or_else(||fail("configuration_changed"))?;
        let at = now();
        if let Some(reason) = Billing::read(&row, at)?.blocked_reason {
            return Err(fail(reason));
        }
        let lease = self
            .runtime
            .breakers
            .begin(&sel.target, policy, at)
            .ok_or_else(|| fail("circuit_open"))?;
        let credential = self
            .dispatch
            .keys
            .begin(&key_target(&sel.target, c.credential_id), policy, at)
            .ok_or_else(|| fail("credential_cooling"))?;
        if sel.rpm > 0 {
            let mut state = self.dispatch.lock();
            let site = state.sites.entry(c.id).or_default();
            while site.recent.front().is_some_and(|t| *t <= at - 60) {
                site.recent.pop_front();
            }
            if site.recent.len() >= sel.rpm as usize {
                return Err(fail("rate_limited"));
            }
            site.recent.push_back(at);
        }
        // Only advance a pool that actually accepted traffic. Advancing all
        // pools at planning time would permanently lock equal-sized pools
        // to the same indices as the station round-robin.
        if sel.multi {
            let mut m = self.dispatch.lock();
            let cursor = m
                .cursors
                .entry((
                    p.group_id,
                    if c.purchase.image {
                        format!("\0image:{}", sel.original)
                    } else {
                        sel.original.clone()
                    },
                    -c.id,
                ))
                .or_default();
            *cursor = cursor.wrapping_add(1);
        }
        sel.attempts.fetch_add(1, Ordering::Relaxed);
        self.runtime.log(Log::entry(
            c,
            request_id,
            if num == 0 { "selected" } else { "retry" },
            sel.reason,
        ));
        Ok(Permit {
            state: self.clone(),
            _slot: slot,
            lease,
            credential,
            selection: sel.clone(),
            cid: c.credential_id,
            endpoint: c.base_url.clone(),
            ttl: policy.effective_sticky_seconds(),
        })
    }
    pub(crate) fn reset_keys(&self, t: &Target, ids: &[i64]) {
        for id in ids {
            self.dispatch.keys.reset(&key_target(t, *id));
        }
    }
    pub(crate) fn key_health(&self, t: &Target, cid: i64, p: &Policy) -> crate::breaker::Health {
        self.dispatch.keys.snapshot(&key_target(t, cid), p, now())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn price_and_weights_are_not_conflated() {
        let rank = |strategy, price, weight, failure| {
            score(
                strategy, price, weight, failure, 100., None, None, None, 0, 0.5,
            )
        };
        assert!(
            rank(Strategy::LowestCost, Some(0.), 1., 0.)
                < rank(Strategy::LowestCost, Some(0.2), 100., 0.)
        );
        assert!(
            rank(Strategy::LowestCost, Some(100.), 1., 0.)
                < rank(Strategy::LowestCost, None, 100., 0.)
        );
        assert_eq!(
            rank(Strategy::Priority, Some(0.), 1., 0.),
            rank(Strategy::Priority, None, 10., 0.)
        );
        assert!(
            rank(Strategy::StableFirst, None, 10., 0.5) > rank(Strategy::StableFirst, None, 1., 0.)
        );
        assert!(
            rank(Strategy::Adaptive, Some(0.1), 1., 1.)
                > rank(Strategy::Adaptive, Some(1.), 1., 0.)
        );
        // Fastest prefers lower TTFT and higher TPS.
        let fast = score(
            Strategy::Fastest,
            None,
            1.,
            0.,
            500.,
            Some(120.),
            Some(80.),
            None,
            0,
            0.5,
        );
        let slow = score(
            Strategy::Fastest,
            None,
            1.,
            0.,
            500.,
            Some(1800.),
            Some(15.),
            None,
            0,
            0.5,
        );
        assert!(fast < slow);
        // Balanced trades off cost and latency/speed.
        let cheap_fast = score(
            Strategy::Balanced,
            Some(0.2),
            1.,
            0.,
            300.,
            Some(250.),
            Some(60.),
            Some(0.002),
            0,
            0.5,
        );
        let pricey_slow = score(
            Strategy::Balanced,
            Some(2.0),
            1.,
            0.,
            3000.,
            Some(2500.),
            Some(10.),
            Some(0.02),
            0,
            0.5,
        );
        assert!(cheap_fast < pricey_slow);
    }
}

#[cfg(test)]
mod queue_tests {
    use super::*;
    #[tokio::test]
    async fn simultaneous_releases_wake_waiters_and_cancellation_frees_slots() {
        let d = Arc::new(Dispatch::default());
        let a = d.acquire(1, 2, 0).await.unwrap();
        let b = d.acquire(1, 2, 0).await.unwrap();
        assert!(d.acquire(1, 2, 0).await.is_none());
        let waiter = || {
            let d = d.clone();
            tokio::spawn(async move { d.acquire(1, 2, 2000).await })
        };
        let (x, y, z) = (waiter(), waiter(), waiter());
        tokio::time::timeout(Duration::from_secs(1), async {
            while d.waiting.load(Ordering::Relaxed) != 3 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        z.abort();
        let _ = z.await;
        drop((a, b));
        let slots = tokio::time::timeout(Duration::from_secs(1), async {
            (x.await.unwrap().unwrap(), y.await.unwrap().unwrap())
        })
        .await
        .unwrap();
        assert_eq!(d.waiting.load(Ordering::Relaxed), 0);
        assert_eq!(d.active(), 2);
        assert!(d.acquire(1, 2, 5).await.is_none());
        assert_eq!(d.timeouts.load(Ordering::Relaxed), 1);
        drop(slots);
        assert_eq!(d.active(), 0);
    }
}
