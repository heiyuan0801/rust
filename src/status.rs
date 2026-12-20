//! A read-only, unauthenticated view. Only group display names and aggregated
//! observations cross the public boundary. No probes or remote requests here.
use crate::{ApiError, AppState, Policy, breaker::Target, fleet::Options, now};
use axum::{Json, extract::State};
use serde::Serialize;
use sqlx::Row;
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
    time::Instant,
};
use tokio::sync::Mutex;

#[derive(Default)]
pub(crate) struct Cache(Mutex<Option<(Instant, Arc<Report>)>>);

#[derive(Serialize, Clone)]
pub(crate) struct Report {
    as_of: i64,
    start: i64,
    groups: Vec<Group>,
}
#[derive(Serialize, Clone, Default)]
struct Group {
    name: String,
    state: &'static str,
    sites: usize,
    ready: usize,
    history: [Option<u8>; 24],
    success_rate: Option<f64>,
    latency_ms: Option<i64>,
    last_observed: Option<i64>,
    #[serde(skip)]
    observed: bool,
    #[serde(skip)]
    degraded: bool,
    #[serde(skip)]
    samples: i64,
    #[serde(skip)]
    success: i64,
    #[serde(skip)]
    elapsed: i64,
}

pub(crate) async fn public(State(s): State<AppState>) -> Result<Json<Report>, ApiError> {
    let mut cache = s.status_page.0.lock().await;
    if let Some((at, report)) = cache.as_ref()
        && at.elapsed().as_secs() < 10
    {
        return Ok(Json(report.as_ref().clone()));
    }
    let report = snapshot(&s, now()).await?;
    *cache = Some((Instant::now(), Arc::new(report.clone())));
    Ok(Json(report))
}

async fn snapshot(s: &AppState, at: i64) -> Result<Report, ApiError> {
    let start = at.div_euclid(3600) * 3600 - 23 * 3600;
    let mut groups = BTreeMap::new();
    let rows = sqlx::query(
        "SELECT g.id,g.name,g.policy,u.id AS site,u.models,u.options
          FROM groups g LEFT JOIN upstream_groups ug ON ug.group_id=g.id
          LEFT JOIN upstreams u ON u.id=ug.upstream_id AND u.enabled=TRUE ORDER BY g.id",
    )
    .fetch_all(&s.db)
    .await?;
    let credentials = crate::pool::grouped(s, None).await?;
    for row in rows {
        let group_id: i64 = row.try_get("id")?;
        let g = groups.entry(group_id).or_insert(Group {
            name: row.try_get("name")?,
            ..Default::default()
        });
        let Some(upstream_id) = row.try_get::<Option<i64>, _>("site")? else {
            continue;
        };
        let policy = Policy::decode(row.try_get("policy")?)?;
        let opts = Options::parse(row.try_get("options")?)?;
        let models: Vec<String> =
            serde_json::from_str(row.try_get("models")?).map_err(|_| ApiError::internal())?;
        let aliases: HashSet<_> = opts.aliases.values().collect();
        let disabled: HashSet<_> = opts.disabled_models.iter().collect();
        let (mut count, mut ready) = (0, 0);
        for m in &models {
            if disabled.contains(m)
                || (!aliases.contains(m) && (opts.aliases_only || opts.aliases.contains_key(m)))
            {
                continue;
            }
            count += 1;
            let t = Target {
                group_id,
                upstream_id,
                model: m.clone(),
            };
            let h = s.runtime.breakers.snapshot(&t, &policy, at);
            if h.retry_at.is_some() || h.busy {
                continue;
            }
            let mut key_ready = false;
            for key in credentials
                .get(&upstream_id)
                .into_iter()
                .flatten()
                .filter(|k| k.enabled)
            {
                let kh = s.key_health(&t, key.id, &policy);
                if key.billing.blocked_reason.is_none() && kh.retry_at.is_none() && !kh.busy {
                    key_ready = true;
                    g.degraded |= matches!(kh.state.as_str(), "degraded" | "half_open");
                    g.observed |= kh.state == "healthy";
                }
            }
            if key_ready {
                ready += 1;
                g.degraded |= matches!(h.state.as_str(), "degraded" | "half_open");
                g.observed |= h.state == "healthy";
            }
        }
        if count == 0 {
            continue;
        }
        g.sites += 1;
        if !s.dispatch.has_capacity(upstream_id, &opts, &policy, at) {
            ready = 0;
        }
        if ready > 0 {
            g.ready += 1
        }
        g.degraded |= ready < count;
    }
    // One observation per logical request, even if it took multiple attempts.
    // Include probes, and requests from before the metering ledger was added.
    let rows=sqlx::query(dialect!("WITH samples AS (
        SELECT group_id, created_at AS ts, state='completed' AS ok,
          coalesce((SELECT sum(elapsed_ms) FROM attempts a WHERE a.request_id=r.request_id),max(0,(finished_at-created_at)*1000)) AS ms FROM meter_requests r
        WHERE created_at>=$1 AND billable=TRUE AND state IN ('completed','failed','interrupted')
          AND (status IS NULL OR status NOT BETWEEN 400 AND 499 OR status IN (408,429))
        UNION ALL
        SELECT group_id,created_at,reason='ok',latency_ms FROM routing_events
          WHERE created_at>=$1 AND kind IN ('probe','manual_probe')
        UNION ALL
        SELECT a.group_id, max(a.created_at), max(a.reason='ok'),sum(a.elapsed_ms)
          FROM attempts a WHERE a.created_at>=$1 AND a.reason!='cancelled'
          AND (a.status NOT BETWEEN 400 AND 499 OR a.status IN (408,429))
          AND NOT EXISTS(SELECT 1 FROM meter_requests r WHERE r.request_id=a.request_id)
          GROUP BY a.group_id,a.request_id
        ) SELECT group_id,(ts-$1)/3600 AS bucket,count(*) AS samples,sum(ok) AS success,
          sum(CASE WHEN ok THEN ms ELSE 0 END) AS ms,max(ts) AS latest
          FROM samples WHERE ts<=$2 GROUP BY group_id,bucket","WITH samples AS (
        SELECT group_id, created_at AS ts, state='completed' AS ok,
          coalesce((SELECT sum(elapsed_ms)::bigint FROM attempts a WHERE a.request_id=r.request_id),greatest(0,(finished_at-created_at)*1000)) AS ms FROM meter_requests r
        WHERE created_at>=$1 AND billable=TRUE AND state IN ('completed','failed','interrupted')
          AND (status IS NULL OR status NOT BETWEEN 400 AND 499 OR status IN (408,429))
        UNION ALL
        SELECT group_id,created_at,reason='ok',latency_ms FROM routing_events
          WHERE created_at>=$1 AND kind IN ('probe','manual_probe')
        UNION ALL
        SELECT a.group_id, max(a.created_at), bool_or(a.reason='ok'),sum(a.elapsed_ms)
          FROM attempts a WHERE a.created_at>=$1 AND a.reason!='cancelled'
          AND (a.status NOT BETWEEN 400 AND 499 OR a.status IN (408,429))
          AND NOT EXISTS(SELECT 1 FROM meter_requests r WHERE r.request_id=a.request_id)
          GROUP BY a.group_id,a.request_id
        ) SELECT group_id,(ts-$1)/3600 AS bucket,count(*) AS samples,count(*) FILTER(WHERE ok) AS success,
          sum(CASE WHEN ok THEN ms ELSE 0 END)::bigint AS ms,max(ts) AS latest
          FROM samples WHERE ts<=$2 GROUP BY group_id,bucket"))
        .bind(start).bind(at).fetch_all(&s.db).await?;
    for row in rows {
        let Some(g) = groups.get_mut(&row.try_get::<i64, _>("group_id")?) else {
            continue;
        };
        let idx = row.try_get::<i64, _>("bucket")? as usize;
        let count: i64 = row.try_get("samples")?;
        let success: i64 = row.try_get("success")?;
        let last: i64 = row.try_get("latest")?;
        g.history[idx] = Some(if success == count {
            100
        } else {
            if success == 0 {
                0
            } else {
                (100 * success / count).clamp(1, 99) as u8
            }
        });
        g.samples += count;
        g.success += success;
        g.elapsed += row.try_get::<i64, _>("ms")?;
        g.last_observed = Some(g.last_observed.unwrap_or(0).max(last));
    }
    for g in groups.values_mut() {
        if g.samples > 0 {
            let percent = (1000.0 * g.success as f64 / g.samples as f64).round() / 10.0;
            g.success_rate = Some(if g.success > 0 && g.success < g.samples {
                percent.clamp(0.1, 99.9)
            } else {
                percent
            })
        }
        if g.success > 0 {
            g.latency_ms = Some(g.elapsed / g.success)
        }
        g.state = if g.sites == 0 {
            "empty"
        } else if g.ready == 0 {
            "down"
        } else if g.degraded {
            "partial"
        } else if !g.observed {
            "unknown"
        } else {
            "healthy"
        };
    }
    Ok(Report {
        as_of: at,
        start,
        groups: groups.into_values().collect(),
    })
}

#[cfg(all(test, not(feature = "postgres")))]
impl Cache {
    pub(crate) async fn clear_test(&self) {
        *self.0.lock().await = None;
    }
}
