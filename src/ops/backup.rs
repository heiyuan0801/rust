//! Same-master-key, configuration-only snapshots. No SQL or identifiers from
//! a backup are executed. Restore is atomic and cannot replace active settings.
use super::*;
use axum::extract::DefaultBodyLimit;
use sqlx::{Row, ValueRef};

const FORMAT: &str = "prismgate-config-v1";
const LEGACY_FORMAT: &str = "wangguan-config-v1";
const LIMIT: usize = 24 * 1024 * 1024;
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
    "meter_keys",
    "meter_prices",
    "ops_accounts",
    "ops_keys",
    "ops_channels",
    "procurement_rates",
    "image_policies",
];

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/backup/export", post(export))
        .route("/backup/download", post(one_time_download))
        .route(
            "/backup/import",
            post(import).layer(DefaultBodyLimit::max(LIMIT + 4096)),
        )
        .route("/channels/{id}/backup", post(upload))
        .route("/channels/{id}/download", post(download))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Archive {
    format: String,
    archive: String,
}

#[derive(Serialize, Deserialize)]
struct Table {
    name: String,
    columns: Vec<(String, String)>,
    rows: Vec<Vec<Value>>,
}

fn flag(name: &str) -> bool {
    matches!(
        name,
        "enabled"
            | "auto_upload"
            | "primary_enabled"
            | "auto_sync"
            | "auto_checkin"
            | "auto_notice"
            | "balance_only"
    )
}
fn invalid() -> ApiError {
    ApiError::bad("Invalid archive, schema or master key")
}
fn too_large() -> ApiError {
    ApiError::bad("Configuration exceeds backup size limit")
}

async fn fields(
    db: &mut crate::db::Connection,
    table: &str,
) -> Result<Vec<(String, String)>, ApiError> {
    let cols: Vec<(String, String)> =
        sqlx::query_as(dialect!("SELECT name,type FROM pragma_table_info($1) ORDER BY cid","SELECT column_name::text, CASE data_type WHEN 'bigint' THEN 'INTEGER' WHEN 'boolean' THEN 'INTEGER' WHEN 'double precision' THEN 'REAL' WHEN 'bytea' THEN 'BLOB' WHEN 'text' THEN 'TEXT' ELSE 'UNSUPPORTED' END FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position"))
            .bind(table)
            .fetch_all(db)
            .await?;
    if cols.is_empty()
        || cols
            .iter()
            .any(|(name, _)| !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    {
        return Err(invalid());
    }
    Ok(cols)
}

async fn snapshot(s: &AppState) -> Result<Archive, ApiError> {
    use futures_util::TryStreamExt;
    let mut tx = crate::db::snapshot(&s.db).await?;
    let mut tables = vec![];
    let mut used = 0usize;
    for &name in TABLES {
        let columns = fields(&mut tx, name).await?;
        let mut rows = vec![];
        let sql = format!("SELECT * FROM {name}");
        let mut source = sqlx::query(&sql).fetch(&mut *tx);
        while let Some(row) = source.try_next().await? {
            let mut values = vec![];
            for (index, (field, kind)) in columns.iter().enumerate() {
                let val = if row.try_get_raw(index)?.is_null() {
                    Value::Null
                } else {
                    match kind.as_str() {
                        "INTEGER" if flag(field) => {
                            json!(i64::from(row.try_get::<bool, _>(index)?))
                        }
                        "INTEGER" => json!(row.try_get::<i64, _>(index)?),
                        "REAL" => json!(row.try_get::<f64, _>(index)?),
                        "TEXT" => json!(row.try_get::<&str, _>(index)?),
                        "BLOB" => Value::String(B64.encode(row.try_get::<&[u8], _>(index)?)),
                        _ => return Err(invalid()),
                    }
                };
                used += val.as_str().map_or(12, |v| v.len() + 3);
                if used > LIMIT {
                    return Err(too_large());
                }
                values.push(val);
            }
            rows.push(values);
        }
        tables.push(Table {
            name: name.into(),
            columns,
            rows,
        });
    }
    tx.commit().await?;
    let archive = B64.encode(seal(s, &tables, FORMAT)?);
    if archive.len() > LIMIT {
        return Err(too_large());
    }
    Ok(Archive {
        format: FORMAT.into(),
        archive,
    })
}

fn unpack(s: &AppState, data: &Archive) -> Result<Vec<Table>, ApiError> {
    if (data.format != FORMAT && data.format != LEGACY_FORMAT) || data.archive.len() > LIMIT {
        return Err(invalid());
    }
    let bytes = B64.decode(&data.archive).map_err(|_| invalid())?;
    let tables: Vec<Table> = open(s, &bytes, &data.format).map_err(|_| invalid())?;
    if (tables.len() != TABLES.len() && tables.len() + 2 != TABLES.len())
        || tables.iter().zip(TABLES).any(|(t, n)| t.name != *n)
    {
        return Err(invalid());
    }
    Ok(tables)
}

async fn restore(s: &AppState, archive: &Archive) -> Result<(), ApiError> {
    let tables = unpack(s, archive)?;
    let mut tx = crate::db::write(&s.db).await?;
    for &name in TABLES {
        let row = if name == "gateway_defaults" {
            " WHERE strategy!='priority'"
        } else {
            ""
        };
        let exists: bool = sqlx::query_scalar(&format!("SELECT EXISTS(SELECT 1 FROM {name}{row})"))
            .fetch_one(&mut *tx)
            .await?;
        if exists {
            return Err(ApiError::conflict(
                "Restore requires an empty gateway configuration",
            ));
        }
    }
    // Reusing identifiers from deleted configurations could reattach historic
    // usage or audit rows to a completely different client.
    let used: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM meter_requests UNION ALL SELECT 1 FROM attempts
        UNION ALL SELECT 1 FROM ops_sessions UNION ALL SELECT 1 FROM dispatch_log)",
    )
    .fetch_one(&mut *tx)
    .await?;
    if used {
        return Err(ApiError::conflict("Restore requires a fresh database"));
    }
    sqlx::query("DELETE FROM gateway_defaults")
        .execute(&mut *tx)
        .await?;
    for (mut table, &name) in tables.into_iter().zip(TABLES) {
        let columns = fields(&mut tx, name).await?;
        // Configuration exported before balance-only subscriptions.
        if name == "ops_channels"
            && table.columns.len() + 1 == columns.len()
            && columns.last().is_some_and(|c| c.0 == "balance_only")
            && columns.starts_with(&table.columns)
        {
            table.columns = columns.clone();
            for row in &mut table.rows {
                row.push(json!(0));
            }
        }
        if table.columns != columns || name == "gateway_defaults" && table.rows.len() != 1 {
            return Err(invalid());
        }
        let placeholders = (1..=columns.len())
            .map(|i| format!("${i}"))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!("INSERT INTO {name} VALUES ({placeholders})");
        for values in table.rows {
            if values.len() != columns.len() {
                return Err(invalid());
            }
            let mut insert = sqlx::query(&sql);
            for ((field, kind), value) in columns.iter().zip(&values) {
                insert = if matches!(field.as_str(), "enabled" | "auto_upload") {
                    insert.bind(false)
                } else if flag(field) {
                    insert.bind(match value.as_i64() {
                        Some(0) => false,
                        Some(1) => true,
                        _ => return Err(invalid()),
                    })
                } else if name == "meter_keys" && field == "active" {
                    insert.bind(0i64)
                } else if value.is_null() {
                    match kind.as_str() {
                        "REAL" => insert.bind(Option::<f64>::None),
                        "TEXT" => insert.bind(Option::<String>::None),
                        "BLOB" => insert.bind(Option::<Vec<u8>>::None),
                        _ => insert.bind(Option::<i64>::None),
                    }
                } else {
                    match kind.as_str() {
                        "INTEGER" => insert.bind(value.as_i64().ok_or_else(invalid)?),
                        "REAL" => insert.bind(value.as_f64().ok_or_else(invalid)?),
                        "TEXT" => insert.bind(value.as_str().ok_or_else(invalid)?),
                        "BLOB" => insert.bind(
                            B64.decode(value.as_str().ok_or_else(invalid)?)
                                .map_err(|_| invalid())?,
                        ),
                        _ => return Err(invalid()),
                    }
                };
            }
            insert.execute(&mut *tx).await.map_err(|_| invalid())?;
        }
    }
    sqlx::query(dialect!(
        "UPDATE groups SET policy=json_set(policy,'$.probe_enabled',json('false'))",
        "UPDATE groups SET policy=jsonb_set(policy::jsonb,'{probe_enabled}','false'::jsonb)::text"
    ))
    .execute(&mut *tx)
    .await?;
    sqlx::query(dialect!("UPDATE upstreams SET options=json_set(options,'$.sync_minutes',0),model_attempted_at=NULL,model_sync_error=NULL","UPDATE upstreams SET options=jsonb_set(options::jsonb,'{sync_minutes}','0'::jsonb)::text,model_attempted_at=NULL,model_sync_error=NULL"))
        .execute(&mut *tx).await?;
    sqlx::query("UPDATE ops_accounts SET auto_sync=FALSE,auto_notice=FALSE,auto_checkin=FALSE")
        .execute(&mut *tx)
        .await?;
    #[cfg(feature = "postgres")]
    for name in TABLES {
        let sequence:Option<String>=sqlx::query_scalar("SELECT pg_get_serial_sequence($1,'id') WHERE EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 AND column_name='id' AND is_identity='YES')")
            .bind(*name).fetch_optional(&mut *tx).await?.flatten();
        if let Some(sequence) = sequence {
            sqlx::query(&format!(
                "SELECT setval($1::regclass,coalesce(max(id),1),max(id) IS NOT NULL) FROM {name}"
            ))
            .bind(sequence)
            .execute(&mut *tx)
            .await?;
        }
    }
    #[cfg(not(feature = "postgres"))]
    if sqlx::query("PRAGMA foreign_key_check")
        .fetch_optional(&mut *tx)
        .await?
        .is_some()
    {
        return Err(invalid());
    }
    let rows = sqlx::query_as::<_, (String, Vec<u8>)>(
        "SELECT base_url,secret FROM upstreams UNION ALL
        SELECT u.base_url,c.secret FROM credentials c JOIN upstreams u ON u.id=c.upstream_id",
    )
    .fetch_all(&mut *tx)
    .await?;
    for (base, cipher) in rows {
        s.vault.open(&cipher, &base).map_err(|_| invalid())?;
    }
    tx.commit().await?;
    Ok(())
}

async fn export(State(s): State<AppState>, input: Input<Confirm>) -> Reply {
    confirm(parse(input)?.confirm)?;
    Ok(Json(json!(snapshot(&s).await?)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Import {
    format: String,
    archive: String,
    confirm: bool,
}
async fn import(State(s): State<AppState>, input: Input<Import>) -> Reply {
    let data = parse(input)?;
    confirm(data.confirm)?;
    restore(
        &s,
        &Archive {
            format: data.format,
            archive: data.archive,
        },
    )
    .await?;
    Ok(Json(json!({"ok":true,"activation_required":true})))
}

async fn transfer(s: &AppState, id: i64, put: bool) -> Reply {
    let name = format!("webdav:{id}");
    let owner = claim(s, &name, 120).await?;
    let result = async {
        let notify::Target::Webdav {
            url,
            username,
            password,
        } = notify::target(s, id).await?
        else {
            return Err(ApiError::bad("WebDAV channel required"));
        };
        if put {
            let archive = snapshot(s).await?;
            read(
                s.http
                    .put(url)
                    .basic_auth(username, Some(password))
                    .json(&archive),
                65536,
            )
            .await?;
            Ok(Json(json!({"ok":true})))
        } else {
            read_remote(s, &url, &username, &password).await
        }
    }
    .await;
    if put {
        let _ = notify::record(s, id, result.is_ok()).await;
        if result.is_err() {
            let _ = notify::event(
                s,
                "backup_failed",
                None,
                None,
                &format!("WebDAV #{id} upload failed"),
                &format!("backup_failed:{id}:{}", day(now())),
            )
            .await;
        }
    }
    release(s, &name, &owner).await;
    result
}

async fn upload(State(s): State<AppState>, Path(id): Path<i64>, input: Input<Confirm>) -> Reply {
    confirm(parse(input)?.confirm)?;
    transfer(&s, id, true).await
}
async fn download(State(s): State<AppState>, Path(id): Path<i64>, input: Input<Confirm>) -> Reply {
    confirm(parse(input)?.confirm)?;
    transfer(&s, id, false).await
}

pub(super) async fn scheduled(s: &AppState) -> Result<(), ApiError> {
    let today = (now() + 28800).div_euclid(86400) * 86400 - 28800;
    let ids: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM ops_channels WHERE enabled=TRUE AND auto_upload=TRUE AND kind='webdav'
        AND (last_at IS NULL OR last_at<$1) ORDER BY last_at,id",
    )
    .bind(today)
    .fetch_all(&s.db)
    .await?;
    for id in ids {
        let _ = transfer(s, id, true).await;
    }
    Ok(())
}

async fn read_remote(s: &AppState, url: &str, username: &str, password: &str) -> Reply {
    let raw = read(
        s.http.get(url).basic_auth(username, Some(password)),
        LIMIT + 4096,
    )
    .await?;
    let archive: Archive = serde_json::from_slice(&raw).map_err(|_| invalid())?;
    unpack(s, &archive)?;
    Ok(Json(json!(archive)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Download {
    url: String,
    username: String,
    password: String,
    confirm: bool,
}

async fn one_time_download(State(s): State<AppState>, input: Input<Download>) -> Reply {
    let d = parse(input)?;
    confirm(d.confirm)?;
    let profile = notify::Target::Webdav {
        url: d.url,
        username: d.username,
        password: d.password,
    };
    profile.validate("")?;
    let notify::Target::Webdav {
        url,
        username,
        password,
    } = profile
    else {
        unreachable!()
    };
    read_remote(&s, &url, &username, &password).await
}
