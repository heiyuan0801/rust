//! One-shot offline migration. Copy rows in a consistent, read-only SQLite
//! transaction, before PostgreSQL triggers exist. Replaying active admission
//! or archival triggers while loading would double-count the historical data.
use crate::secrets::Vault;
use anyhow::{Context, Result, ensure};
use futures_util::TryStreamExt;
use sqlx::{
    Connection, PgConnection, Postgres, QueryBuilder, Row, SqliteConnection,
    sqlite::{SqliteConnectOptions, SqliteRow},
};
use std::path::Path;

const TABLES: &[&str] = &[
    "gateway_defaults",
    "groups",
    "upstreams",
    "upstream_groups",
    "credentials",
    "downstream_keys",
    "workspaces",
    "workspace_groups",
    "operators",
    "meter_prices",
    "meter_keys",
    "meter_requests",
    "procurement_rates",
    "image_policies",
    "attempts",
    "routing_events",
    "dispatch_log",
    "probe_schedule",
    "protocol_resources",
    "ops_accounts",
    "ops_keys",
    "ops_inventory",
    "ops_checkins",
    "ops_notices",
    "ops_channels",
    "ops_events",
    "ops_deliveries",
    "ops_balance_state",
    "billing_archive_policy",
    "billing_archives",
    "billing_archive_entries",
];

pub(super) async fn copy(home: &Path, pg: &mut PgConnection, vault: &Vault) -> Result<()> {
    let options = SqliteConnectOptions::new()
        .filename(home.join("gateway.db"))
        .read_only(true)
        .create_if_missing(false);
    let mut source = SqliteConnection::connect_with(&options)
        .await
        .context("Open a stopped SQLite v5 gateway directory")?;
    sqlx::query("PRAGMA query_only=ON")
        .execute(&mut source)
        .await?;
    let mut snapshot = source.begin().await?;
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *snapshot)
        .await?;
    ensure!(version == 5, "Source database must be at SQLite schema v5");
    let ok: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(&mut *snapshot)
        .await?;
    ensure!(
        ok == "ok"
            && sqlx::query("PRAGMA foreign_key_check")
                .fetch_optional(&mut *snapshot)
                .await?
                .is_none(),
        "Invalid SQLite source"
    );
    let extra: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .fetch_all(&mut *snapshot)
    .await?;
    ensure!(
        extra.iter().all(|name| TABLES.contains(&name.as_str())
            || matches!(name.as_str(), "route_epoch" | "ops_jobs" | "ops_sessions")),
        "Unsupported SQLite table layout"
    );
    let unresolved: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM meter_requests WHERE state='active')")
            .fetch_one(&mut *snapshot)
            .await?;
    ensure!(
        !unresolved,
        "Stop the source gateway cleanly and resolve active requests before migrating"
    );
    // These two rows were seeded in the new, uncommitted PostgreSQL schema.
    sqlx::query("DELETE FROM gateway_defaults")
        .execute(&mut *pg)
        .await?;
    sqlx::query("DELETE FROM billing_archive_policy")
        .execute(&mut *pg)
        .await?;
    for &table in TABLES {
        copy_table(table, &mut snapshot, pg)
            .await
            .with_context(|| format!("Migrating {table}"))?;
    }
    let mut credentials=sqlx::query_as::<_,(String,Vec<u8>)>("SELECT base_url,secret FROM upstreams UNION ALL SELECT u.base_url,c.secret FROM credentials c JOIN upstreams u ON u.id=c.upstream_id").fetch(&mut *pg);
    while let Some((base, key)) = credentials.try_next().await? {
        ensure!(
            vault.open(&key, &base).is_ok(),
            "The source credentials require the original master.key"
        );
    }
    snapshot.rollback().await?;
    Ok(())
}

async fn copy_table(table: &str, from: &mut SqliteConnection, to: &mut PgConnection) -> Result<()> {
    let cols:Vec<(String,String)>=sqlx::query_as(
        "SELECT column_name::text,data_type::text FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position"
    ).bind(table).fetch_all(&mut *to).await?;
    ensure!(
        !cols.is_empty()
            && cols
                .iter()
                .all(|(k, _)| k.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')),
        "Invalid column names"
    );
    let projection = cols
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(",");
    let query = format!("SELECT {projection} FROM {table}");
    let limit = if matches!(
        table,
        "meter_requests"
            | "attempts"
            | "routing_events"
            | "dispatch_log"
            | "billing_archive_entries"
    ) {
        128
    } else {
        1
    };
    let mut count = 0u64;
    {
        let mut rows = sqlx::query(&query).fetch(&mut *from);
        let mut batch = Vec::with_capacity(limit);
        loop {
            let row = rows.try_next().await?;
            let done = row.is_none();
            if let Some(row) = row {
                batch.push(row);
            }
            if !batch.is_empty() && (done || batch.len() >= limit) {
                let mut statement = QueryBuilder::<Postgres>::new(format!(
                    "INSERT INTO {table} ({projection}) VALUES "
                ));
                for (index, row) in batch.iter().enumerate() {
                    if index > 0 {
                        statement.push(",");
                    }
                    bind_row(&mut statement, row, &cols)?;
                }
                let result = statement.build().execute(&mut *to).await?;
                ensure!(
                    result.rows_affected() == batch.len() as u64,
                    "Not all rows were copied"
                );
                count += result.rows_affected();
                batch.clear();
            }
            if done {
                break;
            }
        }
    }
    let actual: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
        .fetch_one(&mut *to)
        .await?;
    ensure!(count == actual as u64, "Row count mismatch");
    // Do not reuse IDs of records deleted before the copy.
    if let Some(n) =
        sqlx::query_scalar::<_, i64>("SELECT seq FROM sqlite_sequence WHERE name=$1 AND seq>0")
            .bind(table)
            .fetch_optional(&mut *from)
            .await?
    {
        sqlx::query("SELECT setval(pg_get_serial_sequence($1,'id'),$2,true)")
            .bind(table)
            .bind(n)
            .execute(&mut *to)
            .await?;
    }
    Ok(())
}

fn bind_row(
    query: &mut QueryBuilder<'_, Postgres>,
    row: &SqliteRow,
    cols: &[(String, String)],
) -> Result<()> {
    query.push("(");
    for (index, (_, kind)) in cols.iter().enumerate() {
        if index > 0 {
            query.push(",");
        }
        match kind.as_str() {
            "bigint" => query.push_bind(row.try_get::<Option<i64>, _>(index)?),
            "double precision" => query.push_bind(row.try_get::<Option<f64>, _>(index)?),
            "text" => query.push_bind(row.try_get::<Option<String>, _>(index)?),
            "bytea" => query.push_bind(row.try_get::<Option<Vec<u8>>, _>(index)?),
            "boolean" => query.push_bind(row.try_get::<Option<bool>, _>(index)?),
            _ => anyhow::bail!("Unsupported PostgreSQL type"),
        };
    }
    query.push(")");
    Ok(())
}
