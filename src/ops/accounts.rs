//! Site account management, account-scoped credentials and scheduled tasks.
use super::*;
use axum::routing::patch;
use futures_util::{StreamExt, stream};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/accounts", get(accounts).post(create))
        .route("/accounts/{id}", patch(edit).delete(remove))
        .route("/accounts/{id}/sync", post(sync))
        .route("/accounts/{id}/tokens", get(tokens))
        .route("/accounts/{id}/checkin", post(checkin))
        .route("/accounts/{id}/notices", post(notices))
        .route("/accounts/{id}/refresh", post(refresh))
        .route("/checkins", get(checkins))
        .route("/notices", get(list_notices))
        .route("/notices/{id}/read", post(mark_read))
        .route("/newapi/verify", post(verify))
}

#[derive(sqlx::FromRow, Serialize)]
pub(super) struct Account {
    pub id: i64,
    pub upstream_id: i64,
    pub base_url: String,
    pub label: String,
    pub provider: String,
    pub user_id: i64,
    verified_user_id: Option<i64>,
    #[serde(skip)]
    pub secret: Vec<u8>,
    pub enabled: bool,
    auto_checkin: bool,
    auto_sync: bool,
    auto_notice: bool,
    pub credential_id: Option<i64>,
    expires_at: Option<i64>,
    last_sync: Option<i64>,
    last_notice: Option<i64>,
    last_refresh: Option<i64>,
    last_error: Option<String>,
    balance: Option<f64>,
    created_at: i64,
    imported_count: i64,
    currency: Option<String>,
}

const SELECT:&str = "SELECT a.*,
    (SELECT COUNT(*) FROM ops_keys k WHERE k.account_id=a.id AND k.credential_id IS NOT NULL) AS imported_count,
    CASE WHEN provider='sub2api' THEN 'USD' WHEN provider IN ('oneapi','newapi') THEN 'QUOTA' ELSE NULL END AS currency
    FROM ops_accounts a";

pub(super) fn binding(site: i64, base: &str, provider: &str, label: &str, user: i64) -> String {
    format!(
        "ops:account:{site}:{provider}:{user}:{}:{base}:{label}",
        base.len()
    )
}

impl Account {
    pub fn aad(&self) -> String {
        binding(
            self.upstream_id,
            &self.base_url,
            &self.provider,
            &self.label,
            self.user_id,
        )
    }
    fn root(&self) -> &str {
        self.base_url.strip_suffix("/v1").unwrap_or(&self.base_url)
    }
    fn sub(&self) -> bool {
        self.provider == "sub2api"
    }
}

fn panel(provider: &str) -> bool {
    matches!(provider, "newapi" | "oneapi" | "sub2api")
}

async fn accounts(State(s): State<AppState>) -> Reply {
    let accounts = sqlx::query_as::<_, Account>(&format!("{SELECT} ORDER BY a.id"))
        .fetch_all(&s.db)
        .await?;
    Ok(Json(json!({"data":accounts})))
}

async fn load(s: &AppState, id: i64) -> Result<Account, ApiError> {
    Ok(sqlx::query_as(&format!("{SELECT} WHERE a.id=$1"))
        .bind(id)
        .fetch_one(&s.db)
        .await?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewAccount {
    upstream_id: i64,
    base_url: String,
    label: String,
    provider: String,
    access_token: String,
    #[serde(default)]
    user_id: i64,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    auto_sync: bool,
    #[serde(default)]
    auto_checkin: bool,
    #[serde(default)]
    auto_notice: bool,
    confirm: bool,
}

async fn create(State(s): State<AppState>, input: Input<NewAccount>) -> Reply {
    let a = parse(input)?;
    confirm(a.confirm)?;
    label(&a.label)?;
    if !panel(&a.provider)
        || !token(&a.access_token)
        || a.user_id < 0
        || (a.auto_checkin && a.provider == "sub2api")
        || a.label.contains(&a.access_token)
    {
        return Err(ApiError::bad(
            "Invalid panel settings or unsupported check-in",
        ));
    }
    site(&s, a.upstream_id, &a.base_url).await?;
    let secret = s.vault.seal(
        &a.access_token,
        &binding(a.upstream_id, &a.base_url, &a.provider, &a.label, a.user_id),
    )?;
    let id:i64=sqlx::query_scalar("INSERT INTO ops_accounts(upstream_id,base_url,label,provider,user_id,secret,
        enabled,auto_sync,auto_checkin,auto_notice) SELECT id,base_url,$1,$2,$3,$4,$5,$6,$7,$8 FROM upstreams
        WHERE id=$9 AND base_url=$10 RETURNING id")
        .bind(a.label).bind(a.provider).bind(a.user_id).bind(secret).bind(a.enabled)
        .bind(a.auto_sync).bind(a.auto_checkin).bind(a.auto_notice)
        .bind(a.upstream_id).bind(a.base_url).fetch_one(&s.db).await?;
    Ok(Json(json!({"id":id})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    base_url: String,
    enabled: Option<bool>,
    auto_sync: Option<bool>,
    auto_checkin: Option<bool>,
    auto_notice: Option<bool>,
    access_token: Option<String>,
    confirm: bool,
}

async fn edit(State(s): State<AppState>, Path(id): Path<i64>, input: Input<Edit>) -> Reply {
    let p = parse(input)?;
    confirm(p.confirm)?;
    let a = load(&s, id).await?;
    if p.base_url != a.base_url {
        return Err(ApiError::conflict("Account destination mismatch"));
    }
    if p.enabled != Some(false) {
        site(&s, a.upstream_id, &p.base_url).await?;
    }
    if !panel(&a.provider)
        && (p.access_token.is_some()
            || p.auto_sync.is_some()
            || p.auto_notice.is_some()
            || p.auto_checkin.is_some())
        || a.sub() && p.auto_checkin == Some(true)
    {
        return Err(ApiError::bad("Unsupported account option"));
    }
    let secret = p
        .access_token
        .map(|v| {
            if !token(&v) || a.label.contains(&v) {
                return Err(ApiError::bad("Invalid panel token"));
            }
            s.vault.seal(&v, &a.aad())
        })
        .transpose()?;
    let result=sqlx::query("UPDATE ops_accounts SET enabled=coalesce($1,enabled),auto_sync=coalesce($2,auto_sync),
        auto_checkin=coalesce($3,auto_checkin),auto_notice=coalesce($4,auto_notice),secret=coalesce($5,secret)
        WHERE id=$6 AND NOT EXISTS(SELECT 1 FROM ops_jobs WHERE name=$7 AND expires_at>$8)")
        .bind(p.enabled).bind(p.auto_sync).bind(p.auto_checkin).bind(p.auto_notice).bind(secret)
        .bind(id).bind(format!("account:{id}")).bind(now()).execute(&s.db).await?;
    if result.rows_affected() != 1 {
        return Err(ApiError::conflict("Account is busy or changed"));
    }
    Ok(Json(json!({"ok":true})))
}

async fn remove(State(s): State<AppState>, Path(id): Path<i64>, input: Input<Confirm>) -> Reply {
    confirm(parse(input)?.confirm)?;
    let result = sqlx::query(
        "DELETE FROM ops_accounts WHERE id=$1 AND NOT EXISTS
        (SELECT 1 FROM ops_jobs WHERE name=$2 AND expires_at>$3)",
    )
    .bind(id)
    .bind(format!("account:{id}"))
    .bind(now())
    .execute(&s.db)
    .await?;
    if result.rows_affected() != 1 {
        return Err(ApiError::conflict("Account is busy or missing"));
    }
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Action {
    base_url: String,
    confirm: bool,
}
#[derive(Copy, Clone)]
enum Task {
    Sync,
    Checkin,
    Notices,
    Refresh,
}

macro_rules! action {
    ($name:ident,$kind:ident) => {
        async fn $name(
            State(s): State<AppState>,
            Path(id): Path<i64>,
            input: Input<Action>,
        ) -> Reply {
            let arg = parse(input)?;
            confirm(arg.confirm)?;
            run(&s, id, &arg.base_url, Task::$kind, false).await
        }
    };
}
action!(sync, Sync);
action!(checkin, Checkin);
action!(notices, Notices);
action!(refresh, Refresh);

async fn run(s: &AppState, id: i64, base: &str, task: Task, automatic: bool) -> Reply {
    let name = format!("account:{id}");
    let owner = claim(s, &name, 180).await?;
    let result = tokio::time::timeout(
        Duration::from_secs(155),
        run_claimed(s, id, base, task, automatic),
    )
    .await
    .unwrap_or_else(|_| Err(ApiError::upstream("Account operation timed out")));
    release(s, &name, &owner).await;
    result
}

async fn run_claimed(s: &AppState, id: i64, base: &str, task: Task, automatic: bool) -> Reply {
    let a = load(s, id).await?;
    if !a.enabled || a.base_url != base {
        return Err(ApiError::conflict(
            "Account disabled or destination changed",
        ));
    }
    if automatic {
        let on: bool = sqlx::query_scalar("SELECT enabled FROM upstreams WHERE id=$1")
            .bind(a.upstream_id)
            .fetch_one(&s.db)
            .await?;
        let due = match task {
            Task::Sync => a.auto_sync && a.last_sync.is_none_or(|t| t <= now() - 900),
            Task::Checkin => a.auto_checkin,
            Task::Notices => a.auto_notice && a.last_notice.is_none_or(|t| t <= now() - 1800),
            Task::Refresh => {
                a.expires_at.is_some_and(|t| t <= now() + 300)
                    && a.last_refresh.is_none_or(|t| t <= now() - 60)
            }
        };
        if !on || !due {
            return Ok(Json(json!({"skipped":true})));
        }
    }
    site(s, a.upstream_id, base).await?;
    if panel(&a.provider) == matches!(task, Task::Refresh)
        || (a.sub() && matches!(task, Task::Checkin))
    {
        return Err(ApiError::bad("Operation unsupported for account type"));
    }
    let (column, code) = match task {
        Task::Sync => (Some("last_sync"), "sync_failed"),
        Task::Notices => (Some("last_notice"), "notice_failed"),
        Task::Refresh => (Some("last_refresh"), "refresh_failed"),
        Task::Checkin => (None, "checkin_failed"),
    };
    if let Some(column) = column {
        let update = format!("UPDATE ops_accounts SET {column}=$1 WHERE id=$2");
        sqlx::query(&update)
            .bind(now())
            .bind(id)
            .execute(&s.db)
            .await?;
    }
    let result = match task {
        Task::Refresh => oauth::refresh(s, &a).await,
        Task::Sync => sync_keys(s, &a, &s.vault.open(&a.secret, &a.aad())?).await,
        Task::Checkin => daily(s, &a, &s.vault.open(&a.secret, &a.aad())?).await,
        Task::Notices => fetch_notices(s, &a, &s.vault.open(&a.secret, &a.aad())?).await,
    };
    let failed = result.is_err() || result.as_ref().is_ok_and(|v| v.0["status"] == "failed");
    sqlx::query(
        "UPDATE ops_accounts SET last_error=
        CASE WHEN $1 THEN $2 WHEN last_error=$3 THEN NULL ELSE last_error END WHERE id=$4",
    )
    .bind(failed)
    .bind(code)
    .bind(code)
    .bind(id)
    .execute(&s.db)
    .await?;
    if failed {
        let _ = notify::event(
            s,
            code,
            Some(a.upstream_id),
            Some(id),
            &format!("Account #{id}: {code}"),
            &format!("{code}:{id}:{}", now() / 3600),
        )
        .await;
    }
    result
}

pub(super) async fn scheduled(s: &AppState) -> Result<(), ApiError> {
    let jobs=sqlx::query_as::<_,(i64,String,bool,bool,bool,bool)>("SELECT a.id,a.base_url,
        (a.auto_sync AND coalesce(a.last_sync,0)<=$1),
        (a.auto_checkin AND NOT EXISTS(SELECT 1 FROM ops_checkins c WHERE c.account_id=a.id AND c.day=$2)),
        (a.auto_notice AND coalesce(a.last_notice,0)<=$3),
        (a.expires_at IS NOT NULL AND a.expires_at<=$4 AND coalesce(a.last_refresh,0)<=$5)
        FROM ops_accounts a JOIN upstreams u ON u.id=a.upstream_id WHERE a.enabled AND u.enabled AND a.base_url=u.base_url
        ORDER BY coalesce(a.last_refresh,a.last_sync,0)")
        .bind(now()-900).bind(day(now())).bind(now()-1800).bind(now()+300).bind(now()-60)
        .fetch_all(&s.db).await?;
    stream::iter(jobs)
        .for_each_concurrent(4, |(id, base, sync, checkin, notice, refresh)| async move {
            for (due, task) in [
                (refresh, Task::Refresh),
                (checkin, Task::Checkin),
                (sync, Task::Sync),
                (notice, Task::Notices),
            ] {
                if due {
                    let _ = run(s, id, &base, task, true).await;
                }
            }
        })
        .await;
    Ok(())
}

fn auth(req: RequestBuilder, key: &str, user: i64) -> RequestBuilder {
    let req = req.bearer_auth(key);
    if user > 0 {
        req.header("New-Api-User", user)
    } else {
        req
    }
}

fn invalid() -> ApiError {
    ApiError::upstream("Panel returned invalid data or rejected authorization")
}

async fn payload(req: RequestBuilder, sub: bool) -> Result<Value, ApiError> {
    let response = document(req).await?;
    if response["success"] == false
        || response.get("error").is_some_and(|e| !e.is_null())
        || (sub && response.get("code").is_some_and(|c| *c != 0 && *c != 200))
        || (!sub && response["success"] != true)
    {
        return Err(invalid());
    }
    Ok(response.get("data").unwrap_or(&response).clone())
}

fn numeric(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.parse().ok())
        .filter(|n| n.is_finite())
}

fn items(v: &Value) -> Option<&Vec<Value>> {
    v.as_array()
        .or_else(|| v["items"].as_array())
        .or_else(|| v["list"].as_array())
        .or_else(|| v["data"].as_array())
}

#[derive(Serialize, sqlx::FromRow)]
struct TokenInfo {
    remote_id: i64,
    credential_id: Option<i64>,
    status: String,
    expires_at: Option<i64>,
    updated_at: i64,
}

async fn tokens(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    load(&s, id).await?;
    let rows:Vec<TokenInfo>=sqlx::query_as("SELECT i.remote_id,k.credential_id,i.status,i.expires_at,i.updated_at FROM ops_inventory i
        LEFT JOIN ops_keys k ON k.account_id=i.account_id AND k.remote_id=i.remote_id WHERE i.account_id=$1
        UNION ALL SELECT k.remote_id,k.credential_id,'not_seen',NULL,k.updated_at FROM ops_keys k
        WHERE k.account_id=$2 AND NOT EXISTS(SELECT 1 FROM ops_inventory i WHERE i.account_id=k.account_id AND i.remote_id=k.remote_id)
        ORDER BY 1")
        .bind(id).bind(id).fetch_all(&s.db).await?;
    Ok(Json(json!({"data":rows})))
}

fn expiry(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| {
            let date = value.as_str()?;
            date.parse::<i64>().ok().or_else(|| {
                chrono::DateTime::parse_from_rfc3339(date)
                    .ok()
                    .map(|t| t.timestamp())
            })
        })
        .filter(|t| *t > 0)
}

async fn sync_keys(s: &AppState, a: &Account, access: &str) -> Reply {
    let call = |path: &str| auth(s.http.get(format!("{}{path}", a.root())), access, a.user_id);
    let profile = payload(
        call(if a.sub() {
            "/api/v1/auth/me"
        } else {
            "/api/user/self"
        }),
        a.sub(),
    )
    .await?;
    let owner = profile["id"].as_i64().filter(|n| *n > 0);
    if (a.user_id > 0 && owner != Some(a.user_id))
        || (a.verified_user_id.is_some() && owner != a.verified_user_id)
    {
        return Err(invalid());
    }
    let balance = if a.sub() {
        numeric(&profile["balance"])
    } else {
        numeric(&profile["quota"]).map(|n| {
            if a.provider == "oneapi" {
                n - numeric(&profile["used_quota"]).unwrap_or_default()
            } else {
                n
            }
        })
    };
    sqlx::query("UPDATE ops_accounts SET balance=$1,verified_user_id=coalesce(verified_user_id,$2) WHERE id=$3")
        .bind(balance).bind(owner)
        .bind(a.id)
        .execute(&s.db)
        .await?;
    let mut added = 0;
    let mut skipped = 0;
    let mut rotated = 0;
    let mut seen = std::collections::HashSet::new();
    let mut inventory = vec![];
    // Never import the primary key twice or assume ownership of a manually
    // configured duplicate. Only mappings created by this account can rotate.
    let mut current = std::collections::HashMap::new();
    let keys = sqlx::query_as::<_, (i64, Vec<u8>)>(&format!(
        "SELECT credential_id,secret FROM ({}) AS sources WHERE upstream_id=$1",
        crate::pool::KEY_VIEW
    ))
    .bind(a.upstream_id)
    .fetch_all(&s.db)
    .await?;
    for (id, cipher) in keys {
        let key = s.vault.open(&cipher, &a.base_url)?;
        current.insert(id, secrets::hash(&key));
    }
    for page in 0..5 {
        let path = if a.sub() {
            format!("/api/v1/keys?page={}&page_size=100", page + 1)
        } else {
            format!("/api/token/?p={page}&size=100")
        };
        let list = payload(call(&path), a.sub()).await?;
        let entries = items(&list).ok_or_else(invalid)?;
        let count = seen.len();
        for item in entries.iter().take(100) {
            let Some(remote_id) = item["id"].as_i64().filter(|id| *id > 0) else {
                skipped += 1;
                continue;
            };
            if !seen.insert(remote_id) {
                continue;
            }
            if item.get("user_id").is_some_and(|v| v.as_i64() != owner) {
                return Err(invalid());
            }
            let expires = expiry(&item["expired_time"]).or_else(|| expiry(&item["expires_at"]));
            let active = item
                .get("status")
                .is_none_or(|v| *v == 1 || *v == "active" || *v == "enabled")
                && item["enabled"] != false
                && !expires.is_some_and(|x| x <= now());
            let key = item["key"]
                .as_str()
                .or_else(|| item["api_key"].as_str())
                .unwrap_or_default()
                .trim();
            let masked = !token(key)
                || key.len() < 8
                || key.len() > 4096
                || key.contains('*')
                || key.contains("...")
                || key == access;
            let state = if !active {
                "inactive"
            } else if masked {
                "masked"
            } else {
                "active"
            };
            inventory.push((remote_id, state, expires));
            if !active || masked {
                skipped += 1;
                continue;
            }
            let full = if !a.sub() && !key.starts_with("sk-") {
                format!("sk-{key}")
            } else {
                key.to_owned()
            };
            if full == access {
                skipped += 1;
                continue;
            }
            let fp = secrets::hash(&full);
            let old: Option<(Option<i64>, Option<Vec<u8>>)> = sqlx::query_as(
                "SELECT credential_id,fingerprint FROM ops_keys WHERE account_id=$1 AND remote_id=$2",
            )
            .bind(a.id)
            .bind(remote_id)
            .fetch_optional(&s.db)
            .await?;
            if current.values().any(|v| *v == fp) || (old.is_none() && current.len() >= 64) {
                skipped += 1;
                continue;
            }
            let id = match old {
                Some((Some(id), old_fp))
                    if old_fp.as_deref() != Some(fp.as_slice())
                        && current
                            .get(&id)
                            .is_some_and(|v| Some(v.as_slice()) == old_fp.as_deref()) =>
                {
                    crate::pool::rotate_credential(s, a.upstream_id, id, &full, &a.base_url)
                        .await?;
                    rotated += 1;
                    id
                }
                Some(_) => {
                    skipped += 1;
                    continue;
                }
                None => {
                    let label = format!("panel-{}-{remote_id}", a.id);
                    let id =
                        crate::pool::add_credential(s, a.upstream_id, &label, &full, &a.base_url)
                            .await?;
                    added += 1;
                    id
                }
            };
            current.insert(id, fp);
            sqlx::query(dialect!("INSERT INTO ops_keys(account_id,remote_id,credential_id,fingerprint) VALUES($1,$2,$3,$4)
                ON CONFLICT(account_id,remote_id) DO UPDATE SET credential_id=excluded.credential_id,fingerprint=excluded.fingerprint,updated_at=unixepoch()","INSERT INTO ops_keys(account_id,remote_id,credential_id,fingerprint) VALUES($1,$2,$3,$4)
                ON CONFLICT(account_id,remote_id) DO UPDATE SET credential_id=excluded.credential_id,fingerprint=excluded.fingerprint,updated_at=floor(extract(epoch FROM clock_timestamp()))::bigint"))
                .bind(a.id).bind(remote_id).bind(id).bind(fp.as_slice()).execute(&s.db).await?;
        }
        if entries.len() < 100 || seen.len() == count {
            break;
        }
    }
    // Replace only after all pages were read successfully.
    let mut tx = s.db.begin().await?;
    sqlx::query("DELETE FROM ops_inventory WHERE account_id=$1")
        .bind(a.id)
        .execute(&mut *tx)
        .await?;
    let at = now();
    for (remote, state, expires) in inventory {
        sqlx::query("INSERT INTO ops_inventory(account_id,remote_id,status,expires_at,updated_at) VALUES($1,$2,$3,$4,$5)")
            .bind(a.id).bind(remote).bind(state).bind(expires).bind(at).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(Json(
        json!({"added":added,"rotated":rotated,"skipped":skipped,"balance":balance,"currency":a.currency}),
    ))
}

#[derive(sqlx::FromRow, Serialize)]
struct Checkin {
    account_id: i64,
    day: String,
    status: String,
    reward: Option<f64>,
    unit: Option<String>,
    created_at: i64,
}

fn reward(value: &Value) -> (Option<f64>, Option<&'static str>) {
    for field in ["quota_awarded", "reward", "reward_amount", "points"] {
        let item = &value[field];
        let raw = item.as_str().unwrap_or_default();
        let amount = numeric(item)
            .or_else(|| {
                let text = raw.trim().replace(',', "");
                if text.len() > 128 {
                    return None;
                }
                static AMOUNT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
                    regex::Regex::new(r"[-+]?\d+(?:\.\d+)?").expect("constant amount pattern")
                });
                AMOUNT.find(&text)?.as_str().parse::<f64>().ok()
            })
            .filter(|n| n.is_finite() && *n >= 0.0);
        if amount.is_some() {
            let unit = if field == "points" || raw.contains("积分") {
                "POINTS"
            } else if raw.contains('$') || raw.contains("USD") {
                "USD"
            } else if field == "quota_awarded" || raw.contains("QUOTA") {
                "QUOTA"
            } else {
                "REWARD"
            };
            return (amount, Some(unit));
        }
    }
    (None, None)
}

async fn daily(s: &AppState, a: &Account, access: &str) -> Reply {
    if a.sub() {
        return Err(ApiError::bad("Check-in unsupported by Sub2API"));
    }
    let day = day(now());
    // Reserve before sending. A timeout is not proof that an upstream mutation failed.
    let new=sqlx::query("INSERT INTO ops_checkins(account_id,day,status) VALUES($1,$2,'pending') ON CONFLICT DO NOTHING")
        .bind(a.id).bind(&day).execute(&s.db).await?;
    if new.rows_affected() > 0 {
        let req = auth(
            s.http.post(format!("{}/api/user/checkin", a.root())),
            access,
            a.user_id,
        );
        let (status, amount, unit) = match document(req).await {
            Ok(resp) if resp["success"] == true => {
                let (amount, unit) = reward(&resp["data"]);
                ("success", amount, unit)
            }
            Ok(resp)
                if resp["message"].as_str().is_some_and(|m| {
                    m.contains("已签到")
                        || m.contains("已经签到")
                        || m.to_lowercase().contains("already checked")
                }) =>
            {
                ("already", None, None)
            }
            _ => ("failed", None, None),
        };
        sqlx::query(
            "UPDATE ops_checkins SET status=$1,reward=$2,unit=$3 WHERE account_id=$4 AND day=$5",
        )
        .bind(status)
        .bind(amount)
        .bind(unit)
        .bind(a.id)
        .bind(&day)
        .execute(&s.db)
        .await?;
    }
    let row: Checkin = sqlx::query_as("SELECT * FROM ops_checkins WHERE account_id=$1 AND day=$2")
        .bind(a.id)
        .bind(day)
        .fetch_one(&s.db)
        .await?;
    Ok(Json(json!(row)))
}

async fn checkins(State(s): State<AppState>) -> Reply {
    let rows: Vec<Checkin> =
        sqlx::query_as("SELECT * FROM ops_checkins ORDER BY created_at DESC,account_id LIMIT 200")
            .fetch_all(&s.db)
            .await?;
    Ok(Json(json!({"data":rows})))
}

async fn fetch_notices(s: &AppState, a: &Account, access: &str) -> Reply {
    let mut contents = vec![];
    if a.sub() {
        let url = format!("{}/api/v1/announcements?page=1&page_size=100", a.root());
        let data = payload(s.http.get(url).bearer_auth(access), true).await?;
        for entry in items(&data).ok_or_else(invalid)?.iter().take(100) {
            contents.push(format!(
                "{}\n{}",
                entry["title"].as_str().unwrap_or_default(),
                entry["content"].as_str().unwrap_or_default()
            ));
        }
    } else {
        let data = document(s.http.get(format!("{}/api/notice", a.root()))).await?;
        if data["success"] == false {
            return Err(invalid());
        }
        contents.push(
            data.as_str()
                .or_else(|| data["data"].as_str())
                .ok_or_else(invalid)?
                .to_owned(),
        );
    }
    let mut added = 0;
    let aad = format!("ops:notice:{}", a.id);
    let mut tx = s.db.begin().await?;
    for content in contents {
        let body = content.trim();
        if body.is_empty() || body.contains(access) || body.len() > 16384 {
            continue;
        }
        let safe = body
            .chars()
            .filter(|c| !c.is_control() || matches!(c, '\t' | '\n'))
            .collect::<String>();
        let encrypted = s.vault.seal(&safe, &aad)?;
        added+=sqlx::query("INSERT INTO ops_notices(account_id,fingerprint,body) VALUES($1,$2,$3) ON CONFLICT DO NOTHING")
            .bind(a.id).bind(secrets::hash(&safe).as_slice()).bind(encrypted).execute(&mut *tx).await?.rows_affected();
    }
    tx.commit().await?;
    if added > 0 {
        let _ = notify::event(
            s,
            "notice",
            Some(a.upstream_id),
            Some(a.id),
            &format!("Account #{} received {added} new announcements", a.id),
            &format!("notice:{}:{}", a.id, now()),
        )
        .await;
    }
    Ok(Json(json!({"added":added})))
}

async fn list_notices(State(s): State<AppState>) -> Reply {
    let rows = sqlx::query_as::<_, (i64, i64, Vec<u8>, i64, Option<i64>)>(
        "SELECT id,account_id,body,created_at,read_at FROM ops_notices ORDER BY id DESC LIMIT 200",
    )
    .fetch_all(&s.db)
    .await?;
    let mut data = vec![];
    for (id, account, raw, at, read_at) in rows {
        let content = s.vault.open(&raw, &format!("ops:notice:{account}"))?;
        data.push(json!({"id":id,"account_id":account,"content":content,"created_at":at,"read_at":read_at}));
    }
    Ok(Json(json!({"data":data})))
}

async fn mark_read(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    sqlx::query(
        dialect!("UPDATE ops_notices SET read_at=coalesce(read_at,unixepoch()) WHERE id=$1 RETURNING id","UPDATE ops_notices SET read_at=coalesce(read_at,floor(extract(epoch FROM clock_timestamp()))::bigint) WHERE id=$1 RETURNING id"),
    )
    .bind(id)
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Verification {
    upstream_id: i64,
    base_url: String,
    access_token: String,
    token_id: Option<i64>,
    #[serde(default)]
    credential_id: i64,
    #[serde(default)]
    user_id: i64,
    confirm: bool,
}

fn masked(secret: &str) -> Result<String, ApiError> {
    if !secret.is_ascii() || secret.len() <= 4 || secret.contains('*') {
        return Err(invalid());
    }
    let (n, stars) = if secret.len() <= 8 {
        (2, "****")
    } else {
        (4, "**********")
    };
    Ok(format!(
        "{}{stars}{}",
        &secret[..n],
        &secret[secret.len() - n..]
    ))
}

async fn verify(State(s): State<AppState>, input: Input<Verification>) -> Reply {
    let p = parse(input)?;
    confirm(p.confirm)?;
    if !token(&p.access_token) || p.user_id < 0 || p.credential_id < 0 {
        return Err(ApiError::bad("Invalid panel identity"));
    }
    site(&s, p.upstream_id, &p.base_url).await?;
    let q = format!(
        "SELECT k.secret FROM ({}) k JOIN upstreams u ON u.id=k.upstream_id
        WHERE u.id=$1 AND k.credential_id=$2 AND u.base_url=$3 AND u.billing_provider='newapi'",
        crate::pool::KEY_VIEW
    );
    let cipher: Vec<u8> = sqlx::query_scalar(&q)
        .bind(p.upstream_id)
        .bind(p.credential_id)
        .bind(&p.base_url)
        .fetch_one(&s.db)
        .await?;
    let api_key = s.vault.open(&cipher, &p.base_url)?;
    let secret = api_key.strip_prefix("sk-").unwrap_or(&api_key);
    let expected = masked(secret)?;
    let root = p.base_url.strip_suffix("/v1").unwrap_or(&p.base_url);
    let log = payload(
        s.http
            .get(format!("{root}/api/log/token"))
            .bearer_auth(&api_key),
        false,
    )
    .await
    .ok();
    let known = log
        .as_ref()
        .and_then(items)
        .and_then(|entries| {
            entries
                .iter()
                .filter(|r| r["type"] == 2)
                .max_by_key(|r| r["created_at"].as_i64().unwrap_or_default())
        })
        .and_then(|row| row["token_id"].as_i64())
        .filter(|i| *i > 0);
    if known.is_some() && p.token_id.is_some() && known != p.token_id {
        return Err(ApiError::bad("Token ID differs from usage"));
    }
    let id = known
        .or(p.token_id)
        .filter(|i| *i > 0)
        .ok_or_else(|| ApiError::bad("Token ID required without usage history"))?;
    let call = |path: &str| {
        auth(
            s.http.get(format!("{root}{path}")),
            &p.access_token,
            p.user_id,
        )
    };
    let row = payload(call(&format!("/api/token/{id}")), false).await?;
    if row["id"] != id || row["key"] != expected || (p.user_id > 0 && row["user_id"] != p.user_id) {
        return Err(invalid());
    }
    let mut group = row["group"].as_str().ok_or_else(invalid)?.to_owned();
    if group.is_empty() {
        let profile = payload(call("/api/user/self"), false).await?;
        if row["user_id"]
            .as_i64()
            .is_some_and(|u| u > 0 && profile["id"] != u)
        {
            return Err(invalid());
        }
        group = profile["group"].as_str().ok_or_else(invalid)?.to_owned();
    }
    if group.is_empty()
        || group.len() > 128
        || group.chars().any(char::is_control)
        || group.contains(secret)
        || group.contains(&p.access_token)
    {
        return Err(invalid());
    }
    let rate = if group == "auto" {
        None
    } else {
        let groups = payload(call("/api/user/self/groups"), false).await?;
        numeric(&groups[&group]["ratio"]).filter(|r| *r >= 0.0)
    };
    Ok(Json(
        json!({"group_name":group,"effective_ratio":rate,"source":if known.is_some(){"panel"}else{"panel_manual"},"token_id":id}),
    ))
}
