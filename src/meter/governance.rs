use super::{
    Reply,
    price::{dollars, one, valid_sale},
};
use crate::{ApiError, AppState, Principal, now};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use regex::{RegexSet, RegexSetBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{Arc, LazyLock, Mutex},
};

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub(super) struct Rules {
    #[serde(default)]
    description: String,
    #[serde(default)]
    tags: Vec<String>,
    expires_at: Option<i64>,
    pub max_requests: Option<i64>,
    pub max_cost: Option<f64>,
    pub rpm: Option<i64>,
    pub tpm: Option<i64>,
    pub max_concurrency: Option<i64>,
    #[serde(default)]
    allowed_models: Vec<String>,
    #[serde(default)]
    allowed_upstreams: Vec<i64>,
    #[serde(default)]
    excluded_upstreams: Vec<i64>,
    #[serde(default)]
    upstream_weights: BTreeMap<i64, f64>,
    #[serde(default = "one")]
    pub sale_multiplier: f64,
}

// Compile a whitelist once for planning, quota admission and the final send.
// Entries are keyed only by the full pattern list. Never cache a key's access,
// expiry, membership, counters, or even a policy revision between requests.
type PatternEntry = (Vec<String>, Arc<RegexSet>);
static PATTERNS: LazyLock<Mutex<VecDeque<PatternEntry>>> = LazyLock::new(Mutex::default);
const PATTERN_CAPACITY: usize = 16;

impl Rules {
    fn validate(&self) -> Result<Option<Arc<RegexSet>>, ApiError> {
        if self
            .expires_at
            .is_some_and(|v| !(0..=253_402_300_799).contains(&v))
            || self.max_requests.is_some_and(|v| v < 0)
            || self
                .max_cost
                .is_some_and(|v| !(0.0..=1_000_000_000.0).contains(&v) || (v > 0.0 && v < 1e-9))
            || [self.rpm, self.tpm, self.max_concurrency]
                .into_iter()
                .flatten()
                .any(|v| v < 1)
            || !valid_sale(self.sale_multiplier)
        {
            return Err(ApiError::bad(
                "Invalid expiry, quota, limit or sale multiplier",
            ));
        }
        if self.description.chars().count() > 512
            || self.tags.len() > 32
            || self.tags.iter().any(|v| {
                v.trim().is_empty() || v.chars().count() > 64 || v.chars().any(char::is_control)
            })
        {
            return Err(ApiError::bad("Invalid description or tags"));
        }
        if self.allowed_upstreams.len() > 500
            || self.excluded_upstreams.len() > 500
            || self.upstream_weights.len() > 500
            || self
                .allowed_upstreams
                .iter()
                .chain(&self.excluded_upstreams)
                .chain(self.upstream_weights.keys())
                .any(|&id| id <= 0)
            || self
                .upstream_weights
                .values()
                .any(|w| !(0.000001..=1000.0).contains(w))
        {
            return Err(ApiError::bad("Invalid upstream IDs or weights"));
        }
        if self.allowed_models.is_empty() {
            return Ok(None);
        }
        if self.allowed_models.len() > 64
            || self.allowed_models.iter().any(|expr| {
                expr.trim().is_empty()
                    || expr == "re:"
                    || expr.len() > 256
                    || expr.chars().any(char::is_control)
            })
        {
            return Err(ApiError::bad(
                "Expected up to 64 model patterns of at most 256 bytes",
            ));
        }
        {
            let cache = PATTERNS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((_, set)) = cache.iter().find(|(keys, _)| keys == &self.allowed_models) {
                return Ok(Some(set.clone()));
            }
        }
        // Compile outside the lock so a complex expression does not block readers.
        let exprs = self.allowed_models.iter().map(|expr| {
            if let Some(re) = expr.strip_prefix("re:") {
                return re.to_owned();
            }
            let glob = regex::escape(expr).replace(r"\*", ".*").replace(r"\?", ".");
            format!(r"\A{glob}\z")
        });
        let compiled = RegexSetBuilder::new(exprs)
            .size_limit(1 << 20)
            .dfa_size_limit(1 << 20)
            .nest_limit(32)
            .build()
            .map(Arc::new)
            .map_err(|_| ApiError::bad("Invalid or excessively complex model pattern"))?;
        let mut cache = PATTERNS.lock().unwrap_or_else(|e| e.into_inner());
        if !cache.iter().any(|(keys, _)| keys == &self.allowed_models) {
            if cache.len() == PATTERN_CAPACITY {
                cache.pop_front();
            }
            cache.push_back((self.allowed_models.clone(), compiled.clone()));
        }
        Ok(Some(compiled))
    }
}

pub(crate) struct Access {
    pub(super) rules: Rules,
    pub(super) revision: i64,
    patterns: Option<Arc<RegexSet>>,
}
impl Access {
    pub fn allows_model(&self, model: &str) -> bool {
        self.patterns.as_ref().is_none_or(|re| re.is_match(model))
    }
    pub fn weight(&self, upstream_id: i64) -> Option<f64> {
        let r = &self.rules;
        if r.excluded_upstreams.contains(&upstream_id)
            || (!r.allowed_upstreams.is_empty() && !r.allowed_upstreams.contains(&upstream_id))
        {
            return None;
        }
        Some(r.upstream_weights.get(&upstream_id).copied().unwrap_or(1.0))
    }
    pub(super) fn check_expiry(&self, at: i64) -> Result<(), ApiError> {
        if self.rules.expires_at.is_some_and(|t| t <= at) {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "key_expired",
                "API key has expired",
            ));
        }
        Ok(())
    }
}

pub(crate) async fn access(s: &AppState, p: Principal) -> Result<Access, ApiError> {
    let (policy, revision): (String, i64) = sqlx::query_as(
        "SELECT coalesce(m.policy,'{}'),coalesce(m.revision,0) FROM downstream_keys k
        LEFT JOIN meter_keys m ON m.key_id=k.id WHERE k.id=$1 AND k.group_id=$2 AND k.enabled=TRUE",
    )
    .bind(p.id)
    .bind(p.group_id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(ApiError::unauthorized)?;
    let rules: Rules = serde_json::from_str(&policy).map_err(|_| ApiError::internal())?;
    let access = Access {
        patterns: rules.validate()?,
        revision,
        rules,
    };
    access.check_expiry(now())?;
    Ok(access)
}

#[derive(sqlx::FromRow)]
struct Counters {
    key_id: i64,
    policy: String,
    revision: i64,
    used_requests: i64,
    used_nanos: i64,
    held_nanos: i64,
    active: i64,
    reset_at: Option<i64>,
}
impl Counters {
    fn view(self) -> Result<Value, ApiError> {
        let policy: Rules = serde_json::from_str(&self.policy).map_err(|_| ApiError::internal())?;
        Ok(
            json!({"key_id":self.key_id,"policy":policy,"revision":self.revision,
            "used_requests":self.used_requests,"used_cost":dollars(self.used_nanos),
            "held_cost":dollars(self.held_nanos),"active":self.active,"reset_at":self.reset_at}),
        )
    }
}

async fn views(db: &crate::db::Pool, key_id: Option<i64>) -> Result<Vec<Value>, ApiError> {
    let sql = "SELECT k.id AS key_id,coalesce(m.policy,'{}') AS policy,
        coalesce(m.revision,0) AS revision,coalesce(m.used_requests,0) AS used_requests,
        coalesce(m.used_nanos,0) AS used_nanos,coalesce(m.held_nanos,0) AS held_nanos,
        coalesce(m.active,0) AS active,m.reset_at
        FROM downstream_keys k LEFT JOIN meter_keys m ON m.key_id=k.id";
    let rows = if let Some(id) = key_id {
        sqlx::query_as::<_, Counters>(&format!("{sql} WHERE k.id=$1"))
            .bind(id)
            .fetch_all(db)
            .await?
    } else {
        sqlx::query_as::<_, Counters>(&format!("{sql} ORDER BY k.id"))
            .fetch_all(db)
            .await?
    };
    rows.into_iter().map(Counters::view).collect()
}
pub(super) async fn policies(State(s): State<AppState>) -> Reply {
    Ok(Json(json!({"data":views(&s.db,None).await?})))
}
pub(super) async fn policy(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    views(&s.db, Some(id))
        .await?
        .pop()
        .map(Json)
        .ok_or_else(|| ApiError::not_found("Unknown key"))
}
#[derive(Deserialize)]
pub(super) struct Revision {
    revision: Option<i64>,
}

fn encode(r: &Rules) -> Result<String, ApiError> {
    r.validate()?;
    serde_json::to_string(r).map_err(|_| ApiError::internal())
}
async fn check_upstreams(db: &mut crate::db::Connection, r: &Rules) -> Result<(), ApiError> {
    let ids: BTreeSet<_> = r
        .allowed_upstreams
        .iter()
        .chain(&r.excluded_upstreams)
        .chain(r.upstream_weights.keys())
        .copied()
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let present: i64 = sqlx::query_scalar(
        dialect!("SELECT count(*) FROM upstreams WHERE id IN (SELECT value FROM json_each($1))","SELECT count(*) FROM upstreams WHERE id IN (SELECT value::bigint FROM jsonb_array_elements_text($1::jsonb) AS valueset(value))"),
    )
    .bind(serde_json::to_string(&ids).map_err(|_| ApiError::internal())?)
    .fetch_one(db)
    .await?;
    if present as usize != ids.len() {
        return Err(ApiError::bad("Policy references an unknown upstream"));
    }
    Ok(())
}
async fn write_policy(
    db: &mut crate::db::Connection,
    id: i64,
    encoded: &str,
    revision: Option<i64>,
) -> Result<(), ApiError> {
    let current: Option<i64> = sqlx::query_scalar(
        "SELECT coalesce(m.revision,0) FROM downstream_keys k
        LEFT JOIN meter_keys m ON m.key_id=k.id WHERE k.id=$1",
    )
    .bind(id)
    .fetch_optional(&mut *db)
    .await?;
    let Some(current) = current else {
        return Err(ApiError::not_found("Unknown key"));
    };
    if revision.is_some_and(|rev| rev != current) {
        return Err(ApiError::conflict(
            "Key policy changed, reload before retrying",
        ));
    }
    sqlx::query(
        "INSERT INTO meter_keys(key_id,policy,revision) VALUES($1,$2,1)
        ON CONFLICT(key_id) DO UPDATE SET policy=excluded.policy,revision=meter_keys.revision+1",
    )
    .bind(id)
    .bind(encoded)
    .execute(db)
    .await?;
    Ok(())
}
pub(super) async fn update(
    State(s): State<AppState>,
    Path(id): Path<i64>,
    Query(rev): Query<Revision>,
    Json(r): Json<Rules>,
) -> Reply {
    let encoded = encode(&r)?;
    let mut tx = crate::db::write(&s.db).await?;
    check_upstreams(&mut tx, &r).await?;
    write_policy(&mut tx, id, &encoded, rev.revision).await?;
    tx.commit().await?;
    policy(State(s), Path(id)).await
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Enable,
    Disable,
    Delete,
    ResetUsage,
    SetPolicy,
    SetGroup,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Batch {
    ids: Vec<i64>,
    action: Action,
    policy: Option<Rules>,
    group_id: Option<i64>,
}

pub(super) async fn reset(s: State<AppState>, Path(id): Path<i64>) -> Reply {
    batch(
        s,
        Json(Batch {
            ids: vec![id],
            action: Action::ResetUsage,
            policy: None,
            group_id: None,
        }),
    )
    .await
}
pub(super) async fn batch(State(s): State<AppState>, Json(b): Json<Batch>) -> Reply {
    if b.ids.is_empty() || b.ids.len() > 500 || b.ids.iter().any(|id| *id <= 0) {
        return Err(ApiError::bad("Expected 1 to 500 positive key IDs"));
    }
    let ids: BTreeSet<i64> = b.ids.into_iter().collect();
    let encoded = b.policy.as_ref().map(encode).transpose()?;
    let mut tx = crate::db::write(&s.db).await?;
    if matches!(b.action, Action::SetPolicy) {
        check_upstreams(
            &mut tx,
            b.policy
                .as_ref()
                .ok_or_else(|| ApiError::bad("Missing policy"))?,
        )
        .await?;
    }
    let at = now();
    for &id in &ids {
        let changed = match b.action {
            Action::Enable | Action::Disable => {
                sqlx::query("UPDATE downstream_keys SET enabled=$1 WHERE id=$2")
                    .bind(matches!(b.action, Action::Enable))
                    .bind(id)
                    .execute(&mut *tx)
                    .await?
            }
            Action::Delete => {
                sqlx::query("DELETE FROM downstream_keys WHERE id=$1")
                    .bind(id)
                    .execute(&mut *tx)
                    .await?
            }
            Action::SetGroup => {
                sqlx::query("UPDATE downstream_keys SET group_id=$1 WHERE id=$2")
                    .bind(
                        b.group_id
                            .ok_or_else(|| ApiError::bad("Missing group_id"))?,
                    )
                    .bind(id)
                    .execute(&mut *tx)
                    .await?
            }
            Action::SetPolicy => {
                write_policy(
                    &mut tx,
                    id,
                    encoded
                        .as_deref()
                        .ok_or_else(|| ApiError::bad("Missing policy"))?,
                    None,
                )
                .await?;
                continue;
            }
            Action::ResetUsage => {
                let result=sqlx::query("INSERT INTO meter_keys(key_id,reset_at) SELECT id,$1 FROM downstream_keys WHERE id=$2
                 ON CONFLICT(key_id) DO UPDATE SET used_requests=0,used_nanos=0,held_nanos=0,reset_at=excluded.reset_at
                 WHERE active=0").bind(at).bind(id).execute(&mut *tx).await?;
                if result.rows_affected() == 0
                    && sqlx::query_scalar::<_, i64>("SELECT active FROM meter_keys WHERE key_id=$1")
                        .bind(id)
                        .fetch_optional(&mut *tx)
                        .await?
                        .is_some()
                {
                    return Err(ApiError::conflict(
                        "Cannot reset a key with active requests",
                    ));
                }
                sqlx::query("UPDATE meter_requests SET held_nanos=0 WHERE key_id=$1 AND held_nanos>0 AND state!='active'")
                    .bind(id).execute(&mut *tx).await?;
                result
            }
        };
        if changed.rows_affected() == 0 {
            return Err(ApiError::not_found("Unknown key"));
        }
    }
    tx.commit().await?;
    Ok(Json(json!({"ok":true,"changed":ids.len()})))
}
