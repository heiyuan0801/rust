//! Local operational events and a durable, bounded-retry outbox. Only server
//! generated messages go to external channels. Never forward raw upstream text.
use super::*;
use axum::routing::patch;
use futures_util::{StreamExt, stream};
use lettre::{
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    transport::smtp::authentication::Credentials,
};
use sqlx::Row;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/channels", get(list).post(create))
        .route("/channels/{id}", patch(toggle).delete(delete))
        .route("/channels/{id}/test", post(test))
        .route("/events", get(events))
        .route("/summary", get(summary))
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    content = "settings",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub(super) enum Target {
    Webhook {
        url: String,
        bearer: Option<String>,
    },
    Telegram {
        bot_token: String,
        chat_id: String,
    },
    Email {
        host: String,
        port: u16,
        username: String,
        password: String,
        from: String,
        to: String,
    },
    Webdav {
        url: String,
        username: String,
        password: String,
    },
}

impl Target {
    fn kind(&self) -> &'static str {
        match self {
            Self::Webhook { .. } => "webhook",
            Self::Telegram { .. } => "telegram",
            Self::Email { .. } => "email",
            Self::Webdav { .. } => "webdav",
        }
    }
    pub(super) fn validate(&self, name: &str) -> Result<(), ApiError> {
        let private = |s: &str| {
            !s.is_empty()
                && s.len() <= 8192
                && !s.chars().any(char::is_control)
                && !name.contains(s)
        };
        let valid = match self {
            Self::Webhook { url, bearer } => {
                https(url)?;
                !name.contains(url) && bearer.as_deref().is_none_or(|b| token(b) && private(b))
            }
            Self::Telegram { bot_token, chat_id } => {
                bot_token.split_once(':').is_some_and(|(id, key)| {
                    !id.is_empty()
                        && id.bytes().all(|b| b.is_ascii_digit())
                        && key.len() >= 16
                        && key
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                }) && private(bot_token)
                    && token(chat_id)
                    && chat_id.len() <= 128
            }
            Self::Email {
                host,
                port,
                username,
                password,
                from,
                to,
            } => {
                !host.is_empty()
                    && host.len() <= 253
                    && host
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
                    && *port > 0
                    && private(password)
                    && token(username)
                    && from.parse::<lettre::message::Mailbox>().is_ok()
                    && to.parse::<lettre::message::Mailbox>().is_ok()
            }
            Self::Webdav {
                url,
                username,
                password,
            } => {
                let remote = https(url)?;
                !remote.path().ends_with('/')
                    && remote.query().is_none()
                    && token(username)
                    && !username.contains(':')
                    && private(password)
            }
        };
        if !valid {
            return Err(ApiError::bad("Invalid channel settings"));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct New {
    label: String,
    #[serde(default)]
    enabled: bool,
    kind: String,
    #[serde(default)]
    auto_upload: bool,
    #[serde(default)]
    balance_only: bool,
    settings: Value,
    confirm: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Toggle {
    enabled: bool,
    auto_upload: Option<bool>,
    confirm: bool,
}
#[derive(Serialize, sqlx::FromRow)]
struct Channel {
    id: i64,
    label: String,
    kind: String,
    enabled: bool,
    auto_upload: bool,
    balance_only: bool,
    created_at: i64,
    last_at: Option<i64>,
    last_status: Option<String>,
}
async fn list(State(s): State<AppState>) -> Reply {
    let rows: Vec<Channel> = sqlx::query_as(
        "SELECT id,label,kind,enabled,auto_upload,balance_only,created_at,last_at,last_status FROM ops_channels ORDER BY id",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({"data":rows})))
}

async fn create(State(s): State<AppState>, input: Input<New>) -> Reply {
    let p = parse(input)?;
    confirm(p.confirm)?;
    label(&p.label)?;
    let target: Target = serde_json::from_value(json!({"kind":p.kind,"settings":p.settings}))
        .map_err(|_| ApiError::bad("Invalid channel settings"))?;
    target.validate(&p.label)?;
    if p.balance_only && target.kind() == "webdav" {
        return Err(ApiError::bad("WebDAV is a backup destination"));
    }
    if p.auto_upload && (target.kind() != "webdav" || !p.enabled) {
        return Err(ApiError::bad(
            "Daily backup requires an enabled WebDAV channel",
        ));
    }
    let encrypted = seal(
        &s,
        &target,
        &format!("ops:channel:{}:{}", target.kind(), p.label),
    )?;
    let id = sqlx::query_scalar::<_, i64>(
        "INSERT INTO ops_channels(kind,label,settings,enabled,auto_upload,balance_only) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
    )
    .bind(target.kind())
    .bind(p.label)
    .bind(encrypted)
    .bind(p.enabled)
    .bind(p.auto_upload)
    .bind(p.balance_only)
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({"id":id})))
}
async fn toggle(State(s): State<AppState>, Path(id): Path<i64>, input: Input<Toggle>) -> Reply {
    let p = parse(input)?;
    confirm(p.confirm)?;
    let mut tx = s.db.begin().await?;
    // Enabling a download destination must never start overwriting it.
    let automatic = p.enabled && p.auto_upload.unwrap_or(false);
    sqlx::query("UPDATE ops_channels SET enabled=$1,auto_upload=$2 WHERE id=$3 AND (NOT $4 OR kind='webdav') RETURNING id")
        .bind(p.enabled).bind(automatic)
        .bind(id).bind(automatic)
        .fetch_one(&mut *tx)
        .await?;
    if !p.enabled {
        sqlx::query(
            "UPDATE ops_deliveries SET status='cancelled' WHERE channel_id=$1 AND status!='sent'",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn delete(State(s): State<AppState>, Path(id): Path<i64>, input: Input<Confirm>) -> Reply {
    confirm(parse(input)?.confirm)?;
    sqlx::query("DELETE FROM ops_channels WHERE id=$1 RETURNING id")
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    Ok(Json(json!({"ok":true})))
}

pub(super) async fn target(s: &AppState, id: i64) -> Result<Target, ApiError> {
    let (kind, name, settings): (String, String, Vec<u8>) =
        sqlx::query_as("SELECT kind,label,settings FROM ops_channels WHERE id=$1 AND enabled=TRUE")
            .bind(id)
            .fetch_one(&s.db)
            .await?;
    let target: Target = open(s, &settings, &format!("ops:channel:{kind}:{name}"))?;
    if target.kind() != kind {
        return Err(ApiError::internal());
    }
    target.validate(&name)?;
    Ok(target)
}

async fn send(s: &AppState, id: i64, kind: &str, text: &str) -> Result<(), ApiError> {
    let failed = || ApiError::upstream("Delivery failed");
    match target(s, id).await? {
        Target::Webhook { url, bearer } => {
            let mut req = s
                .http
                .post(url)
                .json(&json!({"source":"prismgate","kind":kind,"message":text}));
            if let Some(auth) = bearer {
                req = req.bearer_auth(auth);
            }
            read(req, 65536).await?;
        }
        Target::Telegram { bot_token, chat_id } => {
            let body = document(
                s.http
                    .post(format!(
                        "https://api.telegram.org/bot{bot_token}/sendMessage"
                    ))
                    .json(&json!({"chat_id":chat_id,"text":text,"disable_web_page_preview":true})),
            )
            .await?;
            if body["ok"] != true {
                return Err(failed());
            }
        }
        Target::Email {
            host,
            port,
            username,
            password,
            from,
            to,
        } => {
            let mail = Message::builder()
                .from(from.parse().map_err(|_| failed())?)
                .to(to.parse().map_err(|_| failed())?)
                .subject(match kind {
                    "low_balance" => "PrismGate · 上游余额不足".into(),
                    "balance_recovered" => "PrismGate · 上游余额已恢复".into(),
                    _ => format!("PrismGate · {kind}"),
                })
                .body(text.to_owned())
                .map_err(|_| failed())?;
            let smtp = if port == 587 {
                AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&host)
            } else {
                AsyncSmtpTransport::<Tokio1Executor>::relay(&host)
            }
            .map_err(|_| failed())?
            .port(port)
            .credentials(Credentials::new(username, password))
            .build();
            tokio::time::timeout(Duration::from_secs(15), smtp.send(mail))
                .await
                .map_err(|_| failed())?
                .map_err(|_| failed())?;
        }
        Target::Webdav { .. } => return Err(ApiError::bad("Use backup for WebDAV")),
    }
    Ok(())
}

pub(super) async fn record(s: &AppState, id: i64, ok: bool) -> Result<(), ApiError> {
    sqlx::query("UPDATE ops_channels SET last_at=$1,last_status=$2 WHERE id=$3")
        .bind(now())
        .bind(if ok { "sent" } else { "failed" })
        .bind(id)
        .execute(&s.db)
        .await?;
    Ok(())
}

async fn test(State(s): State<AppState>, Path(id): Path<i64>, input: Input<Confirm>) -> Reply {
    confirm(parse(input)?.confirm)?;
    let kind: String = sqlx::query_scalar("SELECT kind FROM ops_channels WHERE id=$1")
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    if kind == "webdav" {
        return Err(ApiError::bad("Use manual backup for WebDAV"));
    }
    let result = send(&s, id, "test", "PrismGate notification test").await;
    record(&s, id, result.is_ok()).await?;
    result?;
    Ok(Json(json!({"ok":true})))
}

pub(super) async fn event(
    s: &AppState,
    kind: &str,
    site: Option<i64>,
    account: Option<i64>,
    message: &str,
    dedup: &str,
) -> Result<(), ApiError> {
    let mut tx = s.db.begin().await?;
    let result=sqlx::query_scalar::<_, i64>("INSERT INTO ops_events(kind,site_id,account_id,message,dedup) VALUES($1,$2,$3,$4,$5) ON CONFLICT(dedup) DO NOTHING RETURNING id")
        .bind(kind).bind(site).bind(account).bind(message).bind(dedup).fetch_optional(&mut *tx).await?;
    if let Some(id) = result {
        sqlx::query(
            "INSERT INTO ops_deliveries(event_id,channel_id,status)
            SELECT $1,id,'pending' FROM ops_channels WHERE enabled=TRUE AND kind!='webdav' AND balance_only=FALSE",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

#[derive(Serialize, sqlx::FromRow)]
struct Event {
    id: i64,
    kind: String,
    site_id: Option<i64>,
    account_id: Option<i64>,
    message: String,
    created_at: i64,
    sent: i64,
    failed: i64,
}
async fn events(State(s): State<AppState>) -> Reply {
    let events: Vec<Event> = sqlx::query_as(
        "SELECT e.*,count(CASE WHEN d.status='sent' THEN 1 END) AS sent,
        count(CASE WHEN d.status='failed' THEN 1 END) AS failed FROM ops_events e
        LEFT JOIN ops_deliveries d ON e.id=d.event_id GROUP BY e.id ORDER BY e.id DESC LIMIT 200",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({"data":events})))
}

async fn totals(s: &AppState, at: i64) -> Reply {
    let start = (at + 28800).div_euclid(86400) * 86400 - 28800;
    let day = day(at);
    let row=sqlx::query(dialect!("SELECT count(*) AS requests,count(CASE WHEN state='completed' THEN 1 END) AS success,
        count(CASE WHEN state IN ('failed','interrupted') THEN 1 END) AS failed,
        coalesce(sum(total_tokens),0) AS tokens,sum(cost_nanos) AS cost,sum(revenue_nanos) AS revenue
        FROM meter_requests WHERE created_at>=$1 AND created_at<$2","SELECT count(*) AS requests,count(CASE WHEN state='completed' THEN 1 END) AS success,
        count(CASE WHEN state IN ('failed','interrupted') THEN 1 END) AS failed,
        coalesce(sum(total_tokens)::bigint,0) AS tokens,sum(cost_nanos)::bigint AS cost,sum(revenue_nanos)::bigint AS revenue
        FROM meter_requests WHERE created_at>=$1 AND created_at<$2"))
        .bind(start).bind(start+86400).fetch_one(&s.db).await?;
    let (n,failed,accounts):(i64,i64,i64)=sqlx::query_as("SELECT count(CASE WHEN status='success' THEN 1 END),
        count(CASE WHEN status='failed' THEN 1 END),(SELECT count(*) FROM ops_accounts WHERE enabled=TRUE)
        FROM ops_checkins WHERE day=$1").bind(&day).fetch_one(&s.db).await?;
    let rewards=sqlx::query_as::<_,(i64,String,f64)>("SELECT a.upstream_id,c.unit,sum(c.reward) FROM ops_checkins c
        JOIN ops_accounts a ON a.id=c.account_id WHERE day=$1 AND c.status='success' AND c.reward IS NOT NULL
        GROUP BY a.upstream_id,c.unit ORDER BY a.upstream_id,c.unit")
        .bind(&day).fetch_all(&s.db).await?.into_iter().map(|(site,unit,n)|json!({"upstream_id":site,"unit":unit,"amount":n})).collect::<Vec<_>>();
    Ok(Json(
        json!({"day":day,"requests":row.try_get::<i64,_>("requests")?,"success":row.try_get::<i64,_>("success")?,
        "failed":row.try_get::<i64,_>("failed")?,"total_tokens":row.try_get::<i64,_>("tokens")?,
        "cost_nanos":row.try_get::<Option<i64>,_>("cost")?,"revenue_nanos":row.try_get::<Option<i64>,_>("revenue")?,
        "accounts":accounts,"checkins":n,"checkin_failed":failed,"rewards":rewards}),
    ))
}
async fn summary(State(s): State<AppState>) -> Reply {
    totals(&s, now()).await
}

async fn alerts(s: &AppState) -> Result<(), ApiError> {
    let at = now();
    let date = day(at - 86400);
    let dedup = format!("summary:{date}");
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM ops_events WHERE dedup=$1)")
        .bind(&dedup)
        .fetch_one(&s.db)
        .await?;
    if !exists {
        let Json(v) = totals(s, at - 86400).await?;
        let text = format!(
            "PrismGate {date} | requests {} | successful {} | failed {} | tokens {} | check-ins {} | check-in failures {} | cost (nanos) {} | revenue (nanos) {}",
            v["requests"],
            v["success"],
            v["failed"],
            v["total_tokens"],
            v["checkins"],
            v["checkin_failed"],
            v["cost_nanos"],
            v["revenue_nanos"]
        );
        event(s, "daily", None, None, &text, &dedup).await?;
    }
    balance::scan(s).await?;
    let sql=format!("SELECT u.id,k.credential_id,k.billing_error FROM ({}) k JOIN upstreams u ON u.id=k.upstream_id
        WHERE u.enabled=TRUE AND k.active=TRUE AND u.billing_provider!='none' AND k.billing_error IS NOT NULL",crate::pool::KEY_VIEW);
    for (site, credential, error) in sqlx::query_as::<_, (i64, i64, String)>(&sql)
        .fetch_all(&s.db)
        .await?
    {
        let kind = if error == "invalid_credentials" {
            "invalid_credentials"
        } else {
            "billing_failed"
        };
        event(
            s,
            kind,
            Some(site),
            None,
            &format!("Site #{site}, credential #{credential}: {kind}"),
            &format!("{kind}:{site}:{credential}:{}", at / 3600),
        )
        .await?;
    }
    let faults:Vec<i64>=sqlx::query_scalar("SELECT DISTINCT upstream_id FROM routing_events WHERE kind='opened' AND created_at>=$1
        UNION SELECT upstream_id FROM attempts WHERE created_at>=$2 AND status>=500 GROUP BY upstream_id HAVING count(*)>=3")
        .bind(at-300).bind(at-300).fetch_all(&s.db).await?;
    for id in faults {
        event(
            s,
            "upstream_failure",
            Some(id),
            None,
            &format!("Site #{id}: circuit opened or repeated upstream errors"),
            &format!("fault:{id}:{}", at / 900),
        )
        .await?;
    }
    Ok(())
}

async fn deliver(
    s: &AppState,
    event_id: i64,
    id: i64,
    kind: &str,
    text: &str,
) -> Result<(), ApiError> {
    let locked=sqlx::query("UPDATE ops_deliveries SET attempts=attempts+1,status='sending',last_at=$1
        WHERE event_id=$2 AND channel_id=$3 AND status IN ('pending','sending','failed') AND attempts<3
        AND coalesce(last_at,0)<=$4").bind(now()).bind(event_id).bind(id).bind(now()-300).execute(&s.db).await?;
    if locked.rows_affected() == 0 {
        return Ok(());
    }
    let ok = send(s, id, kind, text).await.is_ok();
    let status = if ok { "sent" } else { "failed" };
    sqlx::query(
        "UPDATE ops_deliveries SET status=$1 WHERE event_id=$2 AND channel_id=$3 AND status='sending'",
    )
    .bind(status)
    .bind(event_id)
    .bind(id)
    .execute(&s.db)
    .await?;
    record(s, id, ok).await
}

pub(super) async fn scheduled(s: &AppState) -> Result<(), ApiError> {
    alerts(s).await?;
    let items=sqlx::query_as::<_,(i64,i64,String,String)>("SELECT e.id,d.channel_id,e.kind,e.message FROM ops_events e
        JOIN ops_deliveries d ON e.id=d.event_id JOIN ops_channels c ON c.id=d.channel_id
        WHERE c.enabled=TRUE AND d.status IN ('pending','sending','failed') AND d.attempts<3 AND coalesce(d.last_at,0)<=$1
        ORDER BY e.id LIMIT 40").bind(now()-300).fetch_all(&s.db).await?;
    stream::iter(items)
        .for_each_concurrent(4, |(event, id, kind, text)| async move {
            let _ = deliver(s, event, id, &kind, &text).await;
        })
        .await;
    Ok(())
}
