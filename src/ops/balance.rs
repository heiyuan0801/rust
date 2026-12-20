//! A balance episode is independent per credential/account, shared by all groups.
//! Queue transitions in the same transaction that records the last known level.
use super::*;

#[derive(sqlx::FromRow)]
struct Reading {
    site_id: i64,
    name: String,
    subject: String,
    account: Option<i64>,
    unit: String,
    amount: Option<f64>,
    reserve: f64,
}

pub(super) async fn scan(s: &AppState) -> Result<(), ApiError> {
    let mut tx = crate::db::write(&s.db).await?;
    let sql=format!(dialect!("SELECT u.id AS site_id,u.name,'key-'||k.credential_id AS subject,
        NULL AS account,CASE WHEN u.billing_provider='sub2api' THEN 'USD' ELSE 'QUOTA' END AS unit,
        CASE WHEN k.billing_error IS NULL AND json_type(k.quote,'$.balance') IN ('integer','real')
            AND (k.checked_at IS NULL OR k.checked_at>=$1) THEN json_extract(k.quote,'$.balance')+0.0 END AS amount,u.reserve
        FROM ({}) k JOIN upstreams u ON u.id=k.upstream_id
        WHERE u.enabled=TRUE AND k.active=TRUE AND u.billing_provider!='none'
        UNION ALL SELECT u.id,u.name,'account-'||a.id,a.id,
        CASE WHEN a.provider='sub2api' THEN 'USD' ELSE 'QUOTA' END,
        CASE WHEN a.last_error IS NULL THEN a.balance END,
        CASE WHEN a.provider=u.billing_provider THEN u.reserve ELSE 0.0 END
        FROM ops_accounts a JOIN upstreams u ON u.id=a.upstream_id
        WHERE a.enabled=TRUE AND u.enabled=TRUE AND a.base_url=u.base_url AND a.provider IN ('sub2api','newapi','oneapi')","SELECT u.id AS site_id,u.name,'key-'||k.credential_id AS subject,
        NULL AS account,CASE WHEN u.billing_provider='sub2api' THEN 'USD' ELSE 'QUOTA' END AS unit,
        CASE WHEN k.billing_error IS NULL AND jsonb_typeof(k.quote::jsonb->'balance')='number'
            AND (k.checked_at IS NULL OR k.checked_at>=$1) THEN (k.quote::jsonb->>'balance')::double precision END AS amount,u.reserve
        FROM ({}) k JOIN upstreams u ON u.id=k.upstream_id
        WHERE u.enabled=TRUE AND k.active=TRUE AND u.billing_provider!='none'
        UNION ALL SELECT u.id,u.name,'account-'||a.id,a.id,
        CASE WHEN a.provider='sub2api' THEN 'USD' ELSE 'QUOTA' END,
        CASE WHEN a.last_error IS NULL THEN a.balance END,
        CASE WHEN a.provider=u.billing_provider THEN u.reserve ELSE 0.0 END
        FROM ops_accounts a JOIN upstreams u ON u.id=a.upstream_id
        WHERE a.enabled=TRUE AND u.enabled=TRUE AND a.base_url=u.base_url AND a.provider IN ('sub2api','newapi','oneapi')"),crate::pool::KEY_VIEW);
    let rows = sqlx::query_as::<_, Reading>(&sql)
        .bind(now() - 2 * crate::pricing::SYNC_SECONDS)
        .fetch_all(&mut *tx)
        .await?;
    let mut open = sqlx::query_as::<_, (i64, String, i64, i64)>(
        "SELECT site_id,subject,level,event_id FROM ops_balance_state",
    )
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(|(site, k, l, e)| ((site, k), (l, e)))
    .collect::<std::collections::HashMap<_, _>>();
    for r in rows {
        let prev = open.remove(&(r.site_id, r.subject.clone()));
        let Some(amount) = r.amount.filter(|v| v.is_finite()) else {
            continue;
        };
        let level = if amount <= 0.0 {
            2
        } else if amount <= r.reserve {
            1
        } else {
            0
        };
        let prior = prev.map_or(0, |v| v.0);
        if prior == 0 && level == 0 {
            continue;
        }
        if level > 0 && prior >= level {
            // A destination enabled during an incident should receive it once.
            enqueue(&mut tx, prev.unwrap().1).await?;
            continue;
        }
        if let Some((_, id)) = prev {
            close(&mut tx, r.site_id, &r.subject, id).await?;
        }
        let (kind, title) = match level {
            2 => ("low_balance", "上游余额已耗尽"),
            1 => ("low_balance", "上游余额已触及保留额"),
            _ => ("balance_recovered", "上游余额已恢复"),
        };
        let subject = if let Some(id) = r.account {
            format!("面板账号 #{id}")
        } else if r.subject == "key-0" {
            "主密钥".into()
        } else {
            format!("额外凭据 #{}", r.subject.trim_start_matches("key-"))
        };
        let text = format!(
            "【{title}】{}（站点 #{}）\n{subject} · 余额 {} {} · 保留额 {} {}\n{}",
            r.name,
            r.site_id,
            amount,
            r.unit,
            r.reserve,
            r.unit,
            if level == 0 {
                "余额已高于保留额。"
            } else {
                "请核对上游额度并及时充值。"
            }
        );
        let event = sqlx::query_scalar::<_, i64>(
            "INSERT INTO ops_events(kind,site_id,account_id,message,dedup) VALUES ($1,$2,$3,$4,$5) RETURNING id",
        )
        .bind(kind)
        .bind(r.site_id)
        .bind(r.account)
        .bind(text)
        .bind(format!("balance:{}", random_id()))
        .fetch_one(&mut *tx)
        .await?;
        if level > 0 {
            sqlx::query(
                "INSERT INTO ops_balance_state(site_id,subject,level,event_id) VALUES ($1,$2,$3,$4)",
            )
            .bind(r.site_id)
            .bind(&r.subject)
            .bind(level)
            .bind(event)
            .execute(&mut *tx)
            .await?;
        }
        enqueue(&mut tx, event).await?;
    }
    // Turning off a site, removing a key or disconnecting a panel is not a top-up.
    for ((id, subject), (_, event)) in open {
        close(&mut tx, id, &subject, event).await?;
    }
    tx.commit().await?;
    Ok(())
}

async fn close(
    db: &mut crate::db::Connection,
    site: i64,
    subject: &str,
    event: i64,
) -> Result<(), ApiError> {
    sqlx::query("DELETE FROM ops_balance_state WHERE site_id=$1 AND subject=$2")
        .bind(site)
        .bind(subject)
        .execute(&mut *db)
        .await?;
    sqlx::query("UPDATE ops_deliveries SET status='cancelled' WHERE event_id=$1 AND status IN ('pending','failed')")
        .bind(event).execute(&mut *db).await?;
    Ok(())
}

async fn enqueue(db: &mut crate::db::Connection, event: i64) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO ops_deliveries(event_id,channel_id,status)
        SELECT $1,id,'pending' FROM ops_channels WHERE enabled=TRUE AND kind!='webdav'
        ON CONFLICT(event_id,channel_id) DO NOTHING",
    )
    .bind(event)
    .execute(db)
    .await?;
    Ok(())
}
