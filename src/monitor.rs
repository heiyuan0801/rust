//! Bounded background work. Never hold a database connection over upstream I/O.
use crate::{ApiError, AppState, Policy, breaker::Target, now, pricing::SYNC_SECONDS, probe};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, post, put},
};
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use std::{
    collections::HashSet,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::time::{MissedTickBehavior, interval};

type Reply = Result<Json<Value>, ApiError>;
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/routing", get(routing))
        .route("/groups/{id}/policy", put(save_policy))
        .route("/groups/{id}/probe", post(manual_probe))
        .route("/groups/{id}/reset", post(reset))
        .route("/upstreams/{id}/billing", post(sync_billing))
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
pub(crate) enum Job {
    Billing(i64),
    Models(i64),
    Probe(i64),
}
#[derive(Default)]
pub(crate) struct Work(Mutex<HashSet<Job>>);
pub(crate) struct Guard<'a>(&'a Work, Job);
impl Work {
    pub fn claim(&self, job: Job) -> Result<Guard<'_>, ApiError> {
        if !self.0.lock().unwrap_or_else(|e| e.into_inner()).insert(job) {
            return Err(ApiError::conflict("Check already in progress"));
        }
        Ok(Guard(self, job))
    }
}
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        self.0
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.1);
    }
}

#[derive(Deserialize)]
struct Revision {
    revision: Option<i64>,
}
async fn save_policy(
    State(s): State<AppState>,
    Path(id): Path<i64>,
    Query(rev): Query<Revision>,
    Json(policy): Json<Policy>,
) -> Reply {
    policy.validate()?;
    let raw = serde_json::to_string(&policy).map_err(|_| ApiError::internal())?;
    let revision: i64 = sqlx::query_scalar(
        "UPDATE groups SET policy=$1,policy_revision=policy_revision+1
        WHERE id=$2 AND ($3 IS NULL OR policy_revision=$4) RETURNING policy_revision",
    )
    .bind(raw)
    .bind(id)
    .bind(rev.revision)
    .bind(rev.revision)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| ApiError::conflict("Group changed, reload before retrying"))?;
    Ok(Json(json!({"policy":policy,"policy_revision":revision})))
}
async fn sync_billing(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    let billing = s.refresh_billing(id, false).await?;
    Ok(Json(json!({"billing":billing})))
}

#[derive(Deserialize)]
struct Filter {
    group_id: Option<i64>,
}
#[derive(Serialize, sqlx::FromRow)]
struct Event {
    id: i64,
    group_id: i64,
    upstream_id: i64,
    model: String,
    created_at: i64,
    kind: String,
    reason: String,
    latency_ms: i64,
}
async fn routing(
    State(s): State<AppState>,
    scope: Option<axum::Extension<crate::access::Scope>>,
    Query(f): Query<Filter>,
) -> Reply {
    let workspace = scope.map(|axum::Extension(v)| v.0);
    let rows=sqlx::query(dialect!("SELECT ug.group_id,g.policy,u.id,u.enabled,u.models,u.probe_model,u.options,
        (SELECT json_group_object(ps.model,ps.started_at) FROM probe_schedule ps WHERE ps.group_id=g.id AND ps.upstream_id=u.id) AS times
        FROM upstream_groups ug JOIN groups g ON g.id=ug.group_id JOIN upstreams u ON u.id=ug.upstream_id
        WHERE ($1 IS NULL OR g.id=$2) ORDER BY g.id,u.priority,u.id","SELECT ug.group_id,g.policy,u.id,u.enabled,u.models,u.probe_model,u.options,
        (SELECT COALESCE(json_object_agg(ps.model,ps.started_at)::text, '{}') FROM probe_schedule ps WHERE ps.group_id=g.id AND ps.upstream_id=u.id) AS times
        FROM upstream_groups ug JOIN groups g ON g.id=ug.group_id JOIN upstreams u ON u.id=ug.upstream_id
        WHERE ($1 IS NULL OR g.id=$2) ORDER BY g.id,u.priority,u.id"))
        .bind(f.group_id).bind(f.group_id).fetch_all(&s.db).await?;
    let at = now();
    let mut data = Vec::new();
    let pool = crate::pool::grouped(&s, f.group_id).await?;
    for row in rows {
        let group_id = row.try_get("group_id")?;
        let upstream_id = row.try_get("id")?;
        let enabled: bool = row.try_get("enabled")?;
        let policy = Policy::decode(row.try_get("policy")?)?;
        let opts = crate::fleet::Options::parse(row.try_get("options")?)?;
        let Some(keys) = pool.get(&upstream_id) else {
            continue;
        };
        let models: Vec<String> =
            serde_json::from_str(row.try_get("models")?).map_err(|_| ApiError::internal())?;
        let chosen: &str = row.try_get("probe_model")?;
        let times: Value =
            serde_json::from_str(row.try_get("times")?).map_err(|_| ApiError::internal())?;
        for (index, model) in models.into_iter().enumerate() {
            let probe_model = policy.probe_all_models
                || if chosen.is_empty() {
                    index == 0
                } else {
                    model == chosen
                };
            let last_probe_at = times.get(&model).and_then(Value::as_i64);
            let t = Target {
                group_id,
                upstream_id,
                model,
            };
            let mut health = s.runtime.breakers.snapshot(&t, &policy, at);
            let mut available = 0;
            let mut states = vec![];
            let mut blocked = Some("no_credentials");
            let mut next = None;
            for key in keys.iter().filter(|k| k.enabled) {
                let kh = s.key_health(&t, key.id, &policy);
                let reason = key
                    .billing
                    .blocked_reason
                    .or(if kh.retry_at.is_some() || kh.busy {
                        Some("credential_cooling")
                    } else {
                        None
                    });
                if reason.is_none() {
                    available += 1;
                }
                if key.billing.blocked_reason.is_none()
                    && kh.retry_at.is_some()
                    && next
                        .as_ref()
                        .is_none_or(|h: &crate::breaker::Health| kh.retry_at < h.retry_at)
                {
                    next = Some(kh.clone());
                }
                blocked = reason;
                if keys.len() > 1 {
                    states
                        .push(json!({"credential_id":key.id,"health":kh,"blocked_reason":reason}));
                }
            }
            if available > 0 {
                blocked = None;
            } else if let Some(h) = next {
                health = h;
            }
            if !enabled || opts.disabled_models.contains(&t.model) {
                blocked = Some("disabled")
            } else if health.retry_at.is_some() {
                blocked = Some("open")
            } else if health.busy {
                blocked = Some("half_open_busy")
            }
            data.push(json!({"group_id":group_id,"upstream_id":upstream_id,"model":t.model,"health":health,
                "probe_model":probe_model,"last_probe_at":last_probe_at,"blocked_reason":blocked,
                "available_credentials":available,"credentials":states}));
        }
    }
    let events = sqlx::query_as::<_, Event>(
        "SELECT * FROM routing_events WHERE ($1 IS NULL OR group_id=$2) AND ($3 IS NULL OR group_id IN (SELECT group_id FROM workspace_groups WHERE workspace_id=$4)) ORDER BY id DESC LIMIT 100",
    )
    .bind(f.group_id)
    .bind(f.group_id)
    .bind(workspace).bind(workspace)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({"data":data,"events":events,"server_time":at})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    upstream_id: i64,
    model: String,
}

async fn reset(
    State(s): State<AppState>,
    Path(group_id): Path<i64>,
    Json(input): Json<Selection>,
) -> Reply {
    sqlx::query(dialect!("SELECT 1 FROM upstream_groups ug JOIN upstreams u ON u.id=ug.upstream_id JOIN json_each(u.models) m
        WHERE ug.group_id=$1 AND u.id=$2 AND m.value=$3","SELECT 1 FROM upstream_groups ug JOIN upstreams u ON u.id=ug.upstream_id CROSS JOIN LATERAL jsonb_array_elements_text(u.models::jsonb) AS m(value)
        WHERE ug.group_id=$1 AND u.id=$2 AND m.value=$3"))
        .bind(group_id).bind(input.upstream_id).bind(&input.model).fetch_one(&s.db).await?;
    let target = Target {
        group_id,
        upstream_id: input.upstream_id,
        model: input.model,
    };
    let ids = crate::pool::keys(&s, target.upstream_id)
        .await?
        .into_iter()
        .map(|k| k.id)
        .collect::<Vec<_>>();
    s.reset_keys(&target, &ids);
    s.runtime.breakers.reset(&target);
    s.event(&target, "reset", "manual", 0);
    Ok(Json(json!({"ok":true})))
}
async fn manual_probe(
    State(s): State<AppState>,
    Path(group_id): Path<i64>,
    Json(input): Json<Selection>,
) -> Reply {
    s.probe_site(input.upstream_id, &input.model, Some(group_id))
        .await
}

impl AppState {
    // One billable call per site for all groups due at once. Manual calls affect only the selected group.
    async fn probe_site(&self, id: i64, model: &str, manual: Option<i64>) -> Reply {
        let _guard = self.runtime.work.claim(Job::Probe(id))?;
        let rows=sqlx::query("SELECT u.base_url,u.models,u.probe_model,u.probe_endpoint,u.options,u.transport,
            u.revision,g.id AS group_id,g.policy,g.policy_revision,ps.started_at
            FROM upstreams u JOIN upstream_groups ug ON ug.upstream_id=u.id JOIN groups g ON g.id=ug.group_id
            LEFT JOIN probe_schedule ps ON ps.group_id=g.id AND ps.upstream_id=u.id AND ps.model=$1
            WHERE u.enabled=TRUE AND u.id=$2 AND ($3 IS NULL OR g.id=$4)")
            .bind(model).bind(id).bind(manual).bind(manual).fetch_all(&self.db).await?;
        let first = rows
            .first()
            .ok_or_else(|| ApiError::not_found("No enabled upstream in this group"))?;
        let at = now();
        let opts = crate::fleet::Options::parse(first.try_get("options")?)?;
        let models: Vec<String> =
            serde_json::from_str(first.try_get("models")?).map_err(|_| ApiError::internal())?;
        let choice: &str = first.try_get("probe_model")?;
        let default = if choice.is_empty() {
            models.first().map(String::as_str).unwrap_or("")
        } else {
            choice
        };
        if !models.iter().any(|m| m == model) || opts.disabled_models.iter().any(|m| m == model) {
            return Err(ApiError::bad("Model unavailable"));
        }
        let endpoint: &str = if opts.protocol == "openai" {
            first.try_get("probe_endpoint")?
        } else {
            &opts.protocol
        };
        let base: &str = first.try_get("base_url")?;
        let client = crate::fleet::client(self, base, first.try_get("transport")?)?;
        let revision: i64 = first.try_get("revision")?;
        let mut keys = crate::pool::keys(self, id).await?;
        keys.retain(|k| {
            k.enabled && k.billing.blocked_reason.is_none() && k.billing.status != "pending"
        });
        if keys.is_empty() {
            return Err(ApiError::conflict(
                "No available credentials for this probe",
            ));
        }
        let mut selected = None;
        let mut checks = Vec::new();
        for row in &rows {
            let group_id = row.try_get("group_id")?;
            let policy = Policy::decode(row.try_get("policy")?)?;
            let policy_revision: i64 = row.try_get("policy_revision")?;
            if manual.is_none() {
                let last: Option<i64> = row.try_get("started_at")?;
                if !policy.probe_enabled
                    || (!policy.probe_all_models && model != default)
                    || last.is_some_and(|t| t > at - policy.probe_interval_minutes * 60)
                {
                    continue;
                }
            }
            let target = Target {
                group_id,
                upstream_id: id,
                model: model.to_owned(),
            };
            let Some(lease) = self.runtime.breakers.begin(&target, &policy, at) else {
                continue;
            };
            keys.sort_by_key(|k| {
                let h = self.key_health(&target, k.id, &policy);
                (h.state != "half_open", h.last_checked_at)
            });
            let Some((key, key_lease)) = keys
                .iter()
                .filter(|k| selected.is_none_or(|cid| cid == k.id))
                .find_map(|key| {
                    self.dispatch
                        .keys
                        .begin(&crate::dispatch::key_target(&target, key.id), &policy, at)
                        .map(|l| (key, l))
                })
            else {
                continue;
            };
            let scheduled=sqlx::query("INSERT INTO probe_schedule(group_id,upstream_id,model,started_at)
                SELECT g.id,u.id,$1,$2 FROM upstreams u JOIN upstream_groups ug ON ug.upstream_id=u.id
                JOIN groups g ON g.id=ug.group_id WHERE u.id=$3 AND g.id=$4 AND u.revision=$5 AND g.policy_revision=$6
                AND (($7=0 AND u.primary_enabled=TRUE) OR EXISTS(SELECT 1 FROM credentials WHERE id=$8 AND upstream_id=u.id AND revision=$9 AND enabled=TRUE))
                ON CONFLICT(group_id,upstream_id,model) DO UPDATE SET started_at=excluded.started_at")
                .bind(model).bind(at).bind(id).bind(group_id).bind(revision).bind(policy_revision)
                .bind(key.id).bind(key.id).bind(key.revision).execute(&self.db).await?;
            if scheduled.rows_affected() == 1 {
                selected = Some(key.id);
                checks.push((target, lease, key_lease));
            }
        }
        let credential = keys
            .iter()
            .find(|k| Some(k.id) == selected)
            .ok_or_else(|| ApiError::conflict("Probe is cooling down or not due"))?;
        let key = self.vault.open(&credential.secret, base)?;
        let start = Instant::now();
        let reason = probe::run(&client, base, &key, model, endpoint, opts.probe_stream).await;
        let ms = start.elapsed().as_millis() as u64;
        self.dispatch.observe_probe(id, reason, ms);
        for (target, lease, key_lease) in checks {
            self.event(
                &target,
                if manual.is_some() {
                    "manual_probe"
                } else {
                    "probe"
                },
                reason,
                ms,
            );
            let transition = self.dispatch.keys.finish(key_lease, reason, ms, now());
            if keys.len() > 1
                && let Some(kind) = transition
            {
                self.event(
                    &target,
                    if kind == "opened" {
                        "key_opened"
                    } else {
                        "key_recovered"
                    },
                    reason,
                    ms,
                )
            }
            self.finish_health(
                &target,
                lease,
                if keys.len() > 1 && reason != "ok" {
                    "ignored"
                } else {
                    reason
                },
                ms,
            );
        }
        Ok(Json(
            json!({"ok":reason=="ok","reason":reason,"latency_ms":ms,"credential_id":credential.id}),
        ))
    }
    async fn sync_due(&self) -> Result<(), ApiError> {
        let ids: Vec<i64> = sqlx::query_scalar(
            "SELECT id FROM upstreams WHERE enabled=TRUE AND primary_enabled=TRUE AND billing_provider!='none'
            AND (attempted_at IS NULL OR attempted_at<=$1) ORDER BY attempted_at,id",
        )
        .bind(now() - SYNC_SECONDS)
        .fetch_all(&self.db)
        .await?;
        stream::iter(ids)
            .for_each_concurrent(4, |id| async move {
                let _ = self.refresh_billing(id, true).await;
            })
            .await;
        Ok(())
    }
    async fn probe_due(&self) -> Result<(), ApiError> {
        let rows:Vec<(i64,String)>=sqlx::query_as(dialect!("WITH due AS (
             SELECT u.id,m.value AS model,min(coalesce(ps.started_at,0)) AS last
             FROM upstreams u JOIN upstream_groups ug ON ug.upstream_id=u.id JOIN groups g ON g.id=ug.group_id
             JOIN json_each(u.models) m
             LEFT JOIN probe_schedule ps ON ps.group_id=g.id AND ps.upstream_id=u.id AND ps.model=m.value
             WHERE u.enabled=TRUE AND json_extract(g.policy,'$.probe_enabled')=1
             AND (json_extract(g.policy,'$.probe_all_models')=1 OR m.value=coalesce(nullif(u.probe_model,''),json_extract(u.models,'$[0]')))
             AND m.value NOT IN (SELECT value FROM json_each(u.options,'$.disabled_models'))
             AND (ps.started_at IS NULL OR ps.started_at<=$1-60*json_extract(g.policy,'$.probe_interval_minutes'))
             GROUP BY u.id,m.value)
             SELECT id,model FROM due ORDER BY last,id,model","WITH due AS (
             SELECT u.id,m.value AS model,min(coalesce(ps.started_at,0)) AS last
             FROM upstreams u JOIN upstream_groups ug ON ug.upstream_id=u.id JOIN groups g ON g.id=ug.group_id
             CROSS JOIN LATERAL jsonb_array_elements_text(u.models::jsonb) AS m(value)
             LEFT JOIN probe_schedule ps ON ps.group_id=g.id AND ps.upstream_id=u.id AND ps.model=m.value
             WHERE u.enabled=TRUE AND (g.policy::jsonb->>'probe_enabled')::boolean
             AND ((g.policy::jsonb->>'probe_all_models')::boolean OR m.value=coalesce(nullif(u.probe_model,''),(u.models::jsonb->>0)))
             AND m.value NOT IN (SELECT value FROM jsonb_array_elements_text(u.options::jsonb->'disabled_models') AS disabled(value))
             AND (ps.started_at IS NULL OR ps.started_at<=$1-60*(g.policy::jsonb->>'probe_interval_minutes')::bigint)
             GROUP BY u.id,m.value)
             SELECT id,model FROM due ORDER BY last,id,model")).bind(now()).fetch_all(&self.db).await?;
        // At most one billable check per station per tick. Avoid a cooling
        // first model starving its peers when full-catalog checks are enabled.
        let mut sites = std::collections::BTreeMap::<i64, Vec<String>>::new();
        for (site, model) in rows {
            sites.entry(site).or_default().push(model)
        }
        stream::iter(sites)
            .for_each_concurrent(4, |(id, mut models)| async move {
                let shift = (now() as usize / 5) % models.len();
                models.rotate_left(shift);
                let _ = self.probe_site(id, &models[0], None).await;
            })
            .await;
        Ok(())
    }
    async fn observers(&self) {
        let mut ticker = interval(Duration::from_secs(60));
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            let _ = tokio::join!(
                crate::fleet::tick(self, false),
                crate::ops::tick(self),
                crate::archive::tick(self)
            );
        }
    }
    pub async fn run_scheduler(self) {
        tokio::join!(self.observers(), self.routing_checks());
    }
    async fn routing_checks(&self) {
        let mut ticker = interval(Duration::from_secs(5));
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            let (billing, probes, keys) =
                tokio::join!(self.sync_due(), self.probe_due(), crate::pool::tick(self));
            if billing.is_err() || probes.is_err() || keys.is_err() {
                tracing::warn!("Unable to enumerate scheduled checks");
            }
        }
    }
}
