//! Cache parsed, group-scoped routing data, never downstream authorizations or
//! live capacity/health. Writers change the epoch in their own SQLite transaction.
use crate::{
    ApiError, AppState, Policy, Strategy,
    fleet::{self, Options},
    now,
    pool::{self, Credential},
};
use sqlx::Row;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};

const MAX_GROUPS: usize = 32;
const MAX_COST: usize = 32 * 1024 * 1024;
#[cfg(not(feature = "postgres"))]
pub(crate) async fn init(db: &crate::db::Pool) -> Result<(), sqlx::Error> {
    let mut tx = db.begin().await?;
    sqlx::raw_sql("CREATE TABLE IF NOT EXISTS route_epoch (id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL);
        INSERT OR IGNORE INTO route_epoch(id,generation) VALUES (1,0);")
        .execute(&mut *tx).await?;
    // This includes changes from billing jobs, account synchronization, import
    // and restore. Avoid invalidating for hourly counters or request logs.
    for table in [
        "upstreams",
        "credentials",
        "groups",
        "upstream_groups",
        "gateway_defaults",
        "procurement_rates",
        "image_policies",
        "meter_prices",
    ] {
        for op in ["INSERT", "UPDATE", "DELETE"] {
            sqlx::raw_sql(&format!(
                "CREATE TRIGGER IF NOT EXISTS invalidate_{table}_{op} AFTER {op} ON {table}
                BEGIN UPDATE route_epoch SET generation=generation+1 WHERE id=1; END;"
            ))
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await
}

#[derive(Default)]
pub(crate) struct Cache {
    current: Mutex<HashMap<i64, Arc<Group>>>,
    reload: [tokio::sync::Mutex<()>; 16],
    pub hits: AtomicU64,
    pub misses: AtomicU64,
}
pub(super) struct Station {
    pub id: i64,
    pub revision: i64,
    pub enabled: bool,
    pub priority: i64,
    pub opts: Options,
    pub base: String,
    pub models: Vec<String>,
    pub keys: Vec<Credential>,
    pub multi: bool,
    transport: Option<Vec<u8>>,
    connection: OnceLock<(reqwest::Client, Vec<String>, bool)>,
}
impl Station {
    pub(super) fn visible(&self, access: &crate::meter::Access) -> bool {
        self.enabled && self.keys.iter().any(|k| k.enabled) && access.weight(self.id).is_some()
    }

    pub fn transport(&self, s: &AppState) -> Result<(reqwest::Client, Vec<String>, bool), ApiError> {
        let Some(raw) = self.transport.as_deref() else {
            return Ok((s.http.clone(), Vec::new(), false));
        };
        if let Some(c) = self.connection.get() {
            return Ok(c.clone());
        }
        let conn = (
            fleet::client(s, &self.base, Some(raw))?,
            fleet::redactions(s, &self.base, Some(raw))?,
            fleet::has_custom_user_agent(s, &self.base, Some(raw))?,
        );
        Ok(self.connection.get_or_init(|| conn).clone())
    }
}
pub(super) struct Group {
    pub book: crate::cost::Book,
    pub policy: Policy,
    pub stations: Vec<Station>,
    // External alias -> ordered (station index, actual model index).
    pub index: BTreeMap<String, Vec<(usize, usize)>>,
    generation: i64,
    expires: i64,
    cost: usize,
}
impl Cache {
    pub(crate) fn groups(&self) -> usize {
        self.current.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
    fn lookup(&self, id: i64, generation: i64) -> Option<Arc<Group>> {
        let entries = self.current.lock().unwrap_or_else(|e| e.into_inner());
        let item = entries.get(&id)?;
        if item.generation != generation || item.expires <= now() {
            return None;
        }
        self.hits.fetch_add(1, Ordering::Relaxed);
        Some(item.clone())
    }
    pub(super) async fn read(&self, s: &AppState, id: i64) -> Result<Arc<Group>, ApiError> {
        const EPOCH: &str = "SELECT generation FROM route_epoch WHERE id=1";
        let epoch = sqlx::query_scalar(EPOCH).fetch_one(&s.db).await?;
        if let Some(hit) = self.lookup(id, epoch) {
            return Ok(hit);
        }
        // Coalesce concurrent misses. Do not wait for a load with a connection checked out.
        let _guard = self.reload[id as usize % self.reload.len()].lock().await;
        if let Some(hit) = self.lookup(id, epoch) {
            return Ok(hit);
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        let mut tx = crate::db::snapshot(&s.db).await?;
        let (generation,raw,default):(i64,String,String)=sqlx::query_as("SELECT e.generation,g.policy,d.strategy
          FROM groups g CROSS JOIN route_epoch e CROSS JOIN gateway_defaults d WHERE g.id=$1 AND e.id=1 AND d.id=1")
          .bind(id).fetch_one(&mut *tx).await?;
        let mut policy = Policy::decode(&raw)?;
        if policy.strategy == Strategy::Inherit {
            policy.strategy = serde_json::from_value(serde_json::Value::String(default))
                .map_err(|_| ApiError::internal())?;
        }
        let rows=sqlx::query("SELECT u.id,u.options,u.enabled,u.models,u.base_url,u.transport,u.revision,u.priority
            FROM upstream_groups g JOIN upstreams u ON g.upstream_id=u.id WHERE g.group_id=$1 ORDER BY u.priority,u.id")
            .bind(id).fetch_all(&mut *tx).await?;
        let mut creds = pool::grouped_in(&mut tx, Some(id)).await?;
        let book = crate::cost::Book::read(&mut tx, id).await?;
        tx.commit().await?;
        let mut group = Group {
            policy,
            stations: Vec::with_capacity(rows.len()),
            index: BTreeMap::new(),
            generation,
            expires: now() + 300,
            cost: book.cost,
            book,
        };
        for row in rows {
            let id = row.try_get("id")?;
            let opts = Options::parse(row.try_get("options")?)?;
            let models: Vec<String> =
                serde_json::from_str(row.try_get("models")?).map_err(|_| ApiError::internal())?;
            let keys = creds.remove(&id).unwrap_or_default();
            let multi = keys.iter().filter(|k| k.enabled).count() > 1;
            let i = group.stations.len();
            let disabled: HashSet<_> = opts.disabled_models.iter().map(String::as_str).collect();
            let mut positions = HashMap::new();
            for (j, name) in models.iter().enumerate() {
                group.cost += name.len() * 2 + 160;
                if disabled.contains(name.as_str()) {
                    continue;
                }
                if !opts.aliases_only && !opts.aliases.contains_key(name) {
                    group.index.entry(name.clone()).or_default().push((i, j));
                }
                if !opts.aliases.is_empty() {
                    positions.insert(name.as_str(), j);
                }
            }
            for (alias, actual) in &opts.aliases {
                group.cost += alias.len() + 160;
                if let Some(j) = positions.get(actual.as_str()) {
                    group.index.entry(alias.clone()).or_default().push((i, *j));
                }
            }
            for key in &keys {
                group.cost += key.secret.len() + key.label.len() + 512;
                if let Some(deadline) = key.billing.price_expiry() {
                    group.expires = group.expires.min(deadline)
                }
            }
            let transport: Option<Vec<u8>> = row.try_get("transport")?;
            group.cost += row.try_get::<&str, _>("options")?.len()
                + transport.as_ref().map_or(0, |v| v.len() * 3 + 4096)
                + 1024;
            group.stations.push(Station {
                id,
                opts,
                models,
                keys,
                multi,
                transport,
                connection: OnceLock::new(),
                enabled: row.try_get("enabled")?,
                revision: row.try_get("revision")?,
                priority: row.try_get("priority")?,
                base: row.try_get("base_url")?,
            });
        }
        let group = Arc::new(group);
        let mut entries = self.current.lock().unwrap_or_else(|e| e.into_inner());
        entries.retain(|_, g| g.generation >= generation && g.expires > now());
        if group.cost <= MAX_COST {
            let mut total = entries.values().map(|item| item.cost).sum::<usize>();
            while !entries.is_empty()
                && (entries.len() >= MAX_GROUPS || total + group.cost > MAX_COST)
            {
                let victim = *entries.iter().min_by_key(|(_, g)| g.expires).unwrap().0;
                if let Some(old) = entries.remove(&victim) {
                    total = total.saturating_sub(old.cost)
                }
            }
            entries.insert(id, group.clone());
        }
        Ok(group)
    }
}

#[cfg(all(test, not(feature = "postgres")))]
mod tests {
    use super::*;
    use crate::Principal;
    use serde_json::json;

    #[tokio::test]
    async fn cold_read_coalesces_and_committed_changes_invalidate_the_next_read() {
        let dir = tempfile::tempdir().unwrap();
        let (s, writer) = crate::initialize(dir.path()).await.unwrap();
        let db = &s.db;
        let base = "https://mock.invalid/v1";
        let secret = s.vault.seal("test-secret", base).unwrap();
        sqlx::raw_sql("INSERT INTO groups(id,name) VALUES(1,'A'),(2,'B');
            INSERT INTO downstream_keys(id,name,group_id,token_hash,key_hint) VALUES(1,'local',1,x'01','hint');")
            .execute(db).await.unwrap();
        sqlx::query("INSERT INTO upstreams(id,name,base_url,secret,key_hint,models,options,billing_provider)
            VALUES (1,'mock',?,?,'hint','[\"real\"]',?,'sub2api')").bind(base).bind(secret)
            .bind(json!({"aliases_only":true,"aliases":{"external":"real","retired":"gone"}}).to_string()).execute(db).await.unwrap();
        sqlx::query("INSERT INTO upstream_groups VALUES(1,1)")
            .execute(db)
            .await
            .unwrap();
        let p = Principal { id: 1, group_id: 1 };
        let result = futures_util::future::join_all((0..12).map(|_| s.visible_models(p))).await;
        for names in result {
            assert_eq!(names.unwrap(), ["external"]);
        }
        let cache = &s.dispatch.cache;
        assert_eq!(cache.misses.load(Ordering::Relaxed), 1);
        let mut tx = db.begin().await.unwrap();
        sqlx::query("UPDATE upstreams SET enabled=0")
            .execute(&mut *tx)
            .await
            .unwrap();
        assert_eq!(s.visible_models(p).await.unwrap(), ["external"]);
        tx.rollback().await.unwrap();
        assert_eq!(s.visible_models(p).await.unwrap(), ["external"]);
        assert_eq!(cache.misses.load(Ordering::Relaxed), 1);
        sqlx::query("UPDATE upstreams SET enabled=0")
            .execute(db)
            .await
            .unwrap();
        assert!(s.visible_models(p).await.unwrap().is_empty());
        sqlx::query("UPDATE upstreams SET enabled=1,quote=?,checked_at=unixepoch()")
            .bind(
                json!({
                    "currency":"USD","source":"usage","balance":1,"effective_ratio":0.25
                })
                .to_string(),
            )
            .execute(db)
            .await
            .unwrap();
        let plan = s.plan(p, "external", "", "req").await.unwrap();
        assert_eq!(plan[0].decision.multiplier, Some(0.25));
        assert!(cache.read(&s, 1).await.unwrap().expires <= now() + 300);
        sqlx::query("UPDATE upstreams SET quote=json_set(quote,'$.balance',0)")
            .execute(db)
            .await
            .unwrap();
        assert!(s.plan(p, "external", "", "req").await.is_err());
        assert!(s.admit(&plan[0], "req").await.is_err());
        sqlx::query(
            "UPDATE upstreams SET quote=json_set(quote,'$.balance',1),checked_at=unixepoch()-601",
        )
        .execute(db)
        .await
        .unwrap();
        let plan = s.plan(p, "external", "", "new").await.unwrap();
        assert_eq!(plan[0].decision.multiplier, None);
        sqlx::query("UPDATE groups SET policy=? WHERE id=1")
            .bind(json!({"strategy":"inherit"}).to_string())
            .execute(db)
            .await
            .unwrap();
        sqlx::query("UPDATE gateway_defaults SET strategy='weighted'")
            .execute(db)
            .await
            .unwrap();
        assert_eq!(
            cache.read(&s, 1).await.unwrap().policy.strategy,
            Strategy::Weighted
        );
        sqlx::query("UPDATE downstream_keys SET enabled=0")
            .execute(db)
            .await
            .unwrap();
        assert!(s.visible_models(p).await.is_err());
        assert!(s.admit(&plan[0], "revoked").await.is_err());
        sqlx::query("UPDATE downstream_keys SET enabled=1")
            .execute(db)
            .await
            .unwrap();
        sqlx::query("DELETE FROM upstream_groups")
            .execute(db)
            .await
            .unwrap();
        assert!(s.visible_models(p).await.unwrap().is_empty());
        writer.abort();
    }
    #[tokio::test]
    async fn retired_credential_is_not_opened_for_an_untried_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let (s, writer) = crate::initialize(dir.path()).await.unwrap();
        let base = "https://local.invalid/v1";
        let secret = s.vault.seal("main", base).unwrap();
        sqlx::query("INSERT INTO groups VALUES (1,'A',0,'{}',1)")
            .execute(&s.db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO upstreams(id,name,base_url,secret,key_hint,models) VALUES(1,'a',?,?,'hint','[\"m\"]')")
            .bind(base).bind(secret).execute(&s.db).await.unwrap();
        sqlx::raw_sql("INSERT INTO upstream_groups VALUES (1,1);
           INSERT INTO downstream_keys(id,name,group_id,token_hash,key_hint) VALUES (1,'A',1,x'01','hint');
           INSERT INTO credentials(upstream_id,label,secret,key_hint) VALUES (1,'bad',x'00','hint');").execute(&s.db).await.unwrap();
        let p = Principal { id: 1, group_id: 1 };
        let mut plan = s.plan_relay(p, "m", "", "test").await.unwrap();
        assert_eq!(plan.next().unwrap().unwrap().api_key, "main");
        assert!(plan.next().unwrap().is_err());
        sqlx::query("UPDATE credentials SET enabled=0")
            .execute(&s.db)
            .await
            .unwrap();
        assert_eq!(s.plan(p, "m", "", "test").await.unwrap().len(), 1);
        writer.abort();
    }
}
