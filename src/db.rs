//! Driver selection is compile-time. SQL parameters use $1, $2, … in both
//! drivers. Only genuine dialect differences use dialect!(sqlite, postgres).
#[cfg(feature = "postgres")]
pub(crate) use sqlx::{
    PgConnection as Connection, PgPool as Pool, Postgres as Db, postgres::PgRow as DbRow,
};
#[cfg(not(feature = "postgres"))]
pub(crate) use sqlx::{
    Sqlite as Db, SqliteConnection as Connection, SqlitePool as Pool, sqlite::SqliteRow as DbRow,
};

#[cfg(not(feature = "postgres"))]
macro_rules! dialect {
    ($sqlite:expr, $pg:expr $(,)?) => {
        $sqlite
    };
}
#[cfg(feature = "postgres")]
macro_rules! dialect {
    ($sqlite:expr, $pg:expr $(,)?) => {
        $pg
    };
}

pub(crate) const ENGINE: &str = dialect!("sqlite", "postgres");

/// Serialize admission and other check-then-write sequences. Never hold this
/// lock over upstream I/O. PostgreSQL releases the lock on commit or abort.
pub(crate) async fn write(pool: &Pool) -> Result<sqlx::Transaction<'static, Db>, sqlx::Error> {
    #[cfg(not(feature = "postgres"))]
    return pool.begin_with("BEGIN IMMEDIATE").await;
    #[cfg(feature = "postgres")]
    {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema(), 17))")
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }
}
/// PG admissions hold a shared maintenance guard and a per-key lock. A busy
/// API key cannot serialize unrelated keys. Quota administration remains exclusive.
pub(crate) async fn admission(
    pool: &Pool,
    key_id: i64,
) -> Result<sqlx::Transaction<'static, Db>, sqlx::Error> {
    #[cfg(not(feature = "postgres"))]
    {
        let _ = key_id;
        write(pool).await
    }
    #[cfg(feature = "postgres")]
    {
        let mut tx = pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock_shared(hashtextextended(current_schema(),17))")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':key', $1))",
        )
        .bind(key_id)
        .execute(&mut *tx)
        .await?;
        Ok(tx)
    }
}
pub(crate) async fn snapshot(pool: &Pool) -> Result<sqlx::Transaction<'static, Db>, sqlx::Error> {
    pool.begin_with(dialect!(
        "BEGIN",
        "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
    ))
    .await
}

#[cfg(feature = "postgres")]
mod import;

#[cfg(feature = "postgres")]
pub(crate) mod pg {
    use super::*;
    use crate::secrets;
    use anyhow::{Context, Result, ensure};
    use sqlx::{
        Connection as _,
        postgres::{PgConnectOptions, PgPoolOptions, PgSslMode},
    };
    use std::{path::Path, time::Duration};

    // The shared startup recovery and per-instance admission state expect
    // exactly one active gateway per database schema. Use a dedicated session.
    pub(crate) struct Lease(tokio::task::JoinHandle<()>);
    impl Drop for Lease {
        fn drop(&mut self) {
            self.0.abort();
        }
    }

    pub(crate) async fn connect(
        home: &Path,
        import: bool,
    ) -> Result<(Pool, secrets::Vault, [u8; 32], Lease)> {
        let raw = crate::env_var("PRISMGATE_DATABASE_URL", "WG_DATABASE_URL")
            .context("Set PRISMGATE_DATABASE_URL (or WG_DATABASE_URL) for the PostgreSQL gateway")?;
        let schema = crate::env_var("PRISMGATE_PG_SCHEMA", "WG_PG_SCHEMA")
            .unwrap_or_else(|| "prismgate".to_string());
        ensure!(
            !schema.is_empty()
                && schema.len() <= 63
                && !schema.starts_with("pg_")
                && schema != "information_schema"
                && schema.as_bytes()[0].is_ascii_lowercase()
                && schema
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_'),
            "Invalid PRISMGATE_PG_SCHEMA / WG_PG_SCHEMA"
        );
        let mut opts = raw
            .parse::<PgConnectOptions>()
            .map_err(|_| anyhow::anyhow!("Invalid PostgreSQL connection settings"))?;
        if !matches!(opts.get_host(), "localhost" | "127.0.0.1" | "::1")
            && !opts.get_host().starts_with('/')
        {
            opts = opts.ssl_mode(PgSslMode::VerifyFull);
        }
        let mut coordinator = Connection::connect_with(&opts)
            .await
            .context("PostgreSQL connection failed")?;
        let locked: bool =
            sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 13))")
                .bind(&schema)
                .fetch_one(&mut coordinator)
                .await?;
        ensure!(locked, "Another gateway holds this PostgreSQL schema");
        let mut tx = coordinator.begin().await?;
        if !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1)",
        )
        .bind(&schema)
        .fetch_one(&mut *tx)
        .await?
        {
            sqlx::query(&format!("CREATE SCHEMA \"{schema}\""))
                .execute(&mut *tx)
                .await?;
        }
        let path = format!("SET search_path TO \"{schema}\"");
        sqlx::query(&path).execute(&mut *tx).await?;
        let selected: Option<String> = sqlx::query_scalar("SELECT current_schema()::text")
            .fetch_one(&mut *tx)
            .await?;
        ensure!(
            selected.as_deref() == Some(schema.as_str()),
            "Missing permission to use WG_PG_SCHEMA"
        );
        let existing =
            sqlx::query_scalar::<_, bool>("SELECT to_regclass('gateway_schema') IS NOT NULL")
                .fetch_one(&mut *tx)
                .await?;
        ensure!(
            !existing || !import,
            "SQLite migration requires an unused PostgreSQL schema"
        );
        let (vault, admin) = secrets::init(home, !existing && !import)?;
        if existing {
            let (version, marker): (i64, Vec<u8>) =
                sqlx::query_as("SELECT version,marker FROM gateway_schema WHERE id=1")
                    .fetch_one(&mut *tx)
                    .await?;
            ensure!(version == 5, "Unsupported PostgreSQL gateway schema");
            ensure!(
                vault.open(&marker, "prismgate:pg").as_deref().ok() == Some("gateway")
                    || vault.open(&marker, "wangguan:pg").as_deref().ok() == Some("gateway"),
                "Mismatched master.key for PostgreSQL schema"
            );
        } else {
            let empty=sqlx::query_scalar::<_,bool>("SELECT NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema())")
                .fetch_one(&mut *tx).await?;
            ensure!(empty, "Use an empty schema for PostgreSQL initialization");
            sqlx::raw_sql(include_str!("../migrations/postgres/005_initial.sql"))
                .execute(&mut *tx)
                .await
                .context("Installing PostgreSQL gateway schema")?;
            if import {
                super::import::copy(home, &mut tx, &vault).await?;
            }
            sqlx::raw_sql(include_str!("../migrations/postgres/005_triggers.sql"))
                .execute(&mut *tx)
                .await
                .context("Installing PostgreSQL triggers")?;
            sqlx::query("INSERT INTO gateway_schema(id,version,marker) VALUES(1,5,$1)")
                .bind(
                    vault
                        .seal("gateway", "prismgate:pg")
                        .map_err(|_| anyhow::anyhow!("Cannot bind PostgreSQL vault"))?,
                )
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        let pool = PgPoolOptions::new()
            .max_connections(6)
            .acquire_timeout(Duration::from_secs(10))
            .after_connect(move |c, _| {
                let path = path.clone();
                Box::pin(async move {
                    sqlx::query(&path).execute(&mut *c).await?;
                    sqlx::query("SET lock_timeout = '5s'")
                        .execute(&mut *c)
                        .await?;
                    Ok(())
                })
            })
            .connect_with(opts)
            .await?;
        let monitor = pool.clone();
        let lease = Lease(tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if !matches!(
                    tokio::time::timeout(Duration::from_secs(10), coordinator.ping()).await,
                    Ok(Ok(()))
                ) {
                    tracing::error!("PostgreSQL coordinator lost; closing gateway connections");
                    monitor.close().await;
                    break;
                }
            }
        }));
        Ok((pool, vault, admin, lease))
    }
}
