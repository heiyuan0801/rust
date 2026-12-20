//! Resolve models from the same group membership used for actual requests.
//! A synchronous completion hook feeds an asynchronous, bounded audit writer.
use crate::{ApiError, AppState, Principal, now};
use crate::{
    Policy,
    breaker::{Breakers, Lease, Target},
    monitor::Work,
};
use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::get,
};
use serde_json::{Value, json};

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

use tokio::{sync::mpsc, task::JoinHandle};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/models", get(list))
        .route("/models/{*model}", get(detail))
}

#[derive(serde::Serialize)]
struct ModelList {
    object: &'static str,
    data: Vec<ModelInfo>,
}
#[derive(serde::Serialize)]
struct ModelInfo {
    id: String,
    object: &'static str,
    created: u64,
    owned_by: &'static str,
}
fn model_info(id: String) -> ModelInfo {
    ModelInfo {
        id,
        object: "model",
        created: 0,
        owned_by: "wangguan-rs",
    }
}
async fn list(
    State(s): State<AppState>,
    Extension(p): Extension<Principal>,
) -> Result<Json<ModelList>, ApiError> {
    let ids = s.visible_models(p).await?;
    Ok(Json(ModelList {
        object: "list",
        data: ids.into_iter().map(model_info).collect(),
    }))
}
pub(crate) fn missing() -> ApiError {
    ApiError::new(
        StatusCode::NOT_FOUND,
        "model_not_found",
        "Model unavailable to this key",
    )
}
async fn detail(
    State(s): State<AppState>,
    Extension(p): Extension<Principal>,
    Path(model): Path<String>,
) -> Result<Json<ModelInfo>, ApiError> {
    if !s.model_visible(p, &model).await? {
        return Err(missing());
    }
    Ok(Json(model_info(model)))
}

#[derive(Clone, Copy)]
pub(crate) struct Decision {
    pub policy: Policy,
    pub multiplier: Option<f64>,
    pub price_source: &'static str,
}
#[derive(Default)]
pub(crate) struct AttemptMetrics {
    pub ttft_ms: Option<i64>,
    pub output_tps: Option<f64>,
    pub output_tokens: Option<i64>,
}

struct Attempt {
    metrics: AttemptMetrics,
    decision: Decision,
    request_id: String,
    principal: Principal,
    upstream_id: i64,
    model: String,
    endpoint: String,
    status: u16,
    reason: String,
    elapsed_ms: i64,
    stream: bool,
    created_at: i64,
}
impl Attempt {
    async fn insert(&self, db: &mut crate::db::Connection) -> Result<(), sqlx::Error> {
        sqlx::query("INSERT INTO attempts(request_id,key_id,group_id,upstream_id,model,endpoint,status,reason,elapsed_ms,stream,created_at,strategy,multiplier,price_source,ttft_ms,output_tps,output_tokens)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)")
            .bind(&self.request_id).bind(self.principal.id).bind(self.principal.group_id)
            .bind(self.upstream_id).bind(&self.model).bind(&self.endpoint)
            .bind(i64::from(self.status)).bind(&self.reason).bind(self.elapsed_ms).bind(self.stream)
            .bind(self.created_at).bind(self.decision.policy.strategy.name()).bind(self.decision.multiplier).bind(self.decision.price_source)
            .bind(self.metrics.ttft_ms).bind(self.metrics.output_tps).bind(self.metrics.output_tokens)
            .execute(db).await?;
        Ok(())
    }
}

enum Audit {
    Dispatch(crate::dispatch::Log),
    Request(Attempt),
    Event {
        target: Target,
        kind: &'static str,
        reason: String,
        latency: i64,
        at: i64,
    },
}
impl Audit {
    async fn insert(&self, db: &mut crate::db::Connection) -> Result<(), sqlx::Error> {
        match self {
            Self::Dispatch(d) => d.insert(db).await,
            Self::Request(a) => a.insert(db).await,
            Self::Event {
                target,
                kind,
                reason,
                latency,
                at,
            } => {
                sqlx::query("INSERT INTO routing_events(created_at,group_id,upstream_id,model,kind,reason,latency_ms)
                         VALUES($1,$2,$3,$4,$5,$6,$7)").bind(at).bind(target.group_id).bind(target.upstream_id)
                         .bind(&target.model).bind(kind).bind(reason).bind(latency).execute(db).await?;
                Ok(())
            }
        }
    }
}
const CAPACITY: usize = 4096;
#[derive(Default)]
struct Counters {
    persisted: AtomicU64,
    dropped: AtomicU64,
    failed: AtomicU64,
}
async fn persist(db: &crate::db::Pool, batch: &[Audit]) -> Result<(), sqlx::Error> {
    if batch.len() == 1 {
        return batch[0].insert(&mut *db.acquire().await?).await;
    }
    let mut tx = db.begin().await?;
    for entry in batch {
        entry.insert(&mut tx).await?;
    }
    tx.commit().await
}
pub(crate) struct Runtime {
    started: Instant,
    counters: Arc<Counters>,
    audit: mpsc::Sender<Audit>,
    pub breakers: Breakers,
    pub work: Work,
}
impl Runtime {
    pub fn audit_stats(&self) -> Value {
        json!({"queued":CAPACITY-self.audit.capacity(),"capacity":CAPACITY,
            "written":self.counters.persisted.load(Ordering::Relaxed),
            "dropped":self.counters.dropped.load(Ordering::Relaxed),
            "failed":self.counters.failed.load(Ordering::Relaxed),
            "uptime_seconds":self.started.elapsed().as_secs()})
    }
    fn enqueue(&self, record: Audit) {
        if self.audit.try_send(record).is_err() {
            let count = self.counters.dropped.fetch_add(1, Ordering::Relaxed) + 1;
            if count.is_power_of_two() {
                tracing::warn!(count, "Audit queue full or closed")
            }
        }
    }
    pub fn log(&self, entry: crate::dispatch::Log) {
        self.enqueue(Audit::Dispatch(entry))
    }
    pub fn start(db: crate::db::Pool) -> (Self, JoinHandle<()>) {
        let (audit, mut rx) = mpsc::channel::<Audit>(CAPACITY);
        let counters = Arc::<Counters>::default();
        let stats = counters.clone();
        let worker = tokio::spawn(async move {
            let mut count = 0;
            let mut batch = Vec::with_capacity(64);
            // Drain what is ready without a timer. Preserve FIFO ordering, and
            // never hold a SQLite writer while waiting for the next event.
            loop {
                batch.clear();
                let n = rx.recv_many(&mut batch, 64).await;
                if n == 0 {
                    break;
                }
                if persist(&db, &batch).await.is_err() {
                    stats.failed.fetch_add(n as u64, Ordering::Relaxed);
                    tracing::error!(n, "Unable to persist audit batch");
                } else {
                    stats.persisted.fetch_add(n as u64, Ordering::Relaxed);
                }
                count += n;
                if count >= 1000 {
                    count -= 1000;
                    let _=sqlx::query("DELETE FROM dispatch_log WHERE id<=(SELECT max(id)-50000 FROM dispatch_log)").execute(&db).await;
                    if sqlx::query("DELETE FROM routing_events WHERE id <= (SELECT max(id)-4096 FROM routing_events)").execute(&db).await.is_err() {
                        tracing::warn!("Could not prune old health records");
                    }
                    if sqlx::query(
                        "DELETE FROM attempts WHERE id <= (SELECT max(id)-100000 FROM attempts)",
                    )
                    .execute(&db)
                    .await
                    .is_err()
                    {
                        tracing::warn!("Could not prune old request records");
                    }
                }
            }
        });
        (
            Self {
                started: Instant::now(),
                counters,
                breakers: Breakers::default(),
                work: Work::default(),
                audit,
            },
            worker,
        )
    }
}

impl AppState {
    pub(crate) fn event(&self, target: &Target, kind: &'static str, reason: &str, ms: u64) {
        let event = Audit::Event {
            target: target.clone(),
            kind,
            reason: reason.to_owned(),
            latency: i64::try_from(ms).unwrap_or(i64::MAX),
            at: now(),
        };
        self.runtime.enqueue(event);
    }
    pub(crate) fn finish_health(&self, t: &Target, lease: Lease, reason: &str, ms: u64) {
        if let Some(transition) = self.runtime.breakers.finish(lease, reason, ms, now()) {
            self.event(t, transition, reason, ms);
        }
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record(
        &self,
        request_id: &str,
        principal: &Principal,
        id: i64,
        model: &str,
        endpoint: &str,
        status: u16,
        reason: &str,
        elapsed_ms: u64,
        stream: bool,
        decision: Decision,
        metrics: AttemptMetrics,
    ) {
        let row = Attempt {
            metrics,
            decision,
            request_id: request_id.to_owned(),
            principal: *principal,
            upstream_id: id,
            model: model.to_owned(),
            endpoint: endpoint.to_owned(),
            status,
            reason: reason.to_owned(),
            elapsed_ms: elapsed_ms.min(i64::MAX as u64) as i64,
            stream,
            created_at: now(),
        };
        self.runtime.enqueue(Audit::Request(row));
    }
}
