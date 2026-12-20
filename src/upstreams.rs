//! Admin-only upstream management and OpenAI-compatible model discovery.

use std::time::Duration;

use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use url::{Host, Url};

use crate::{ApiError, AppState, now};

const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_MODELS: usize = 8192;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/upstreams", get(list).post(create))
        .route("/upstreams/{id}", get(get_one).patch(edit).delete(remove))
        .route("/upstreams/{id}/sync", post(sync_models))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Changes {
    name: Option<String>,
    base_url: Option<String>,
    api_key: Option<String>,
    api_keys: Option<Vec<String>>,
    options: Option<crate::fleet::Options>,
    group_ids: Option<Vec<i64>>,
    models: Option<Vec<String>>,
    enabled: Option<bool>,
    priority: Option<i64>,
    revision: Option<i64>,
    billing_provider: Option<String>,
    reserve: Option<f64>,
    manual_multiplier: Option<f64>,
    probe_model: Option<String>,
    probe_endpoint: Option<String>,
}

type Input = Result<Json<Changes>, JsonRejection>;

fn read_input(input: Input) -> Result<Changes, ApiError> {
    // Axum's detailed JSON rejection may echo the supplied value.
    input
        .map(|Json(data)| data)
        .map_err(|_| ApiError::bad("Invalid upstream parameters"))
}

#[derive(Default, Serialize)]
struct Upstream {
    id: i64,
    name: String,
    base_url: String,
    group_ids: Vec<i64>,
    models: Vec<String>,
    enabled: bool,
    priority: i64,
    key_hint: String,
    last_sync_at: Option<i64>,
    revision: i64,
    billing_provider: String,
    reserve: f64,
    manual_multiplier: f64,
    probe_model: String,
    probe_endpoint: String,
    billing: crate::pricing::Billing,
    #[serde(skip)]
    secret: Vec<u8>,
    #[serde(skip)]
    additions: Vec<(Vec<u8>, String)>,
    options: crate::fleet::Options,
    primary_enabled: bool,
    credential_count: i64,
    model_sync_error: Option<String>,
}

#[derive(Serialize)]
struct List {
    data: Vec<Upstream>,
}

// Fetch the revision and its group membership in the same SQLite snapshot.
const SELECT: &str = dialect!("SELECT u.id, u.name, u.base_url, u.secret, u.key_hint, u.models,
    u.enabled, u.priority, u.last_sync_at, u.revision, u.options,u.model_sync_error,u.primary_enabled,
    (SELECT 1+count(*) FROM credentials c WHERE c.upstream_id=u.id) AS credential_count,
    u.billing_provider, u.reserve, u.manual_multiplier, u.probe_model, u.probe_endpoint,
    u.quote, u.checked_at, u.attempted_at, u.billing_error,
    (SELECT json_group_array(group_id) FROM upstream_groups WHERE upstream_id = u.id) AS group_ids
    FROM upstreams AS u","SELECT u.id, u.name, u.base_url, u.secret, u.key_hint, u.models,
    u.enabled, u.priority, u.last_sync_at, u.revision, u.options,u.model_sync_error,u.primary_enabled,
    (SELECT 1+count(*) FROM credentials c WHERE c.upstream_id=u.id) AS credential_count,
    u.billing_provider, u.reserve, u.manual_multiplier, u.probe_model, u.probe_endpoint,
    u.quote, u.checked_at, u.attempted_at, u.billing_error,
    (SELECT COALESCE(json_agg(group_id ORDER BY group_id)::text, '[]') FROM upstream_groups WHERE upstream_id = u.id) AS group_ids
    FROM upstreams AS u");

fn decode(row: crate::db::DbRow) -> Result<Upstream, ApiError> {
    let mut groups: Vec<i64> =
        serde_json::from_str(row.try_get("group_ids")?).map_err(|_| ApiError::internal())?;
    groups.sort_unstable();
    Ok(Upstream {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        base_url: row.try_get("base_url")?,
        group_ids: groups,
        models: serde_json::from_str(row.try_get("models")?).map_err(|_| ApiError::internal())?,
        enabled: row.try_get("enabled")?,
        priority: row.try_get("priority")?,
        key_hint: row.try_get("key_hint")?,
        last_sync_at: row.try_get("last_sync_at")?,
        revision: row.try_get("revision")?,
        billing_provider: row.try_get("billing_provider")?,
        reserve: row.try_get("reserve")?,
        manual_multiplier: row.try_get("manual_multiplier")?,
        probe_model: row.try_get("probe_model")?,
        probe_endpoint: row.try_get("probe_endpoint")?,
        billing: crate::pricing::Billing::read(&row, now())?,
        secret: row.try_get("secret")?,
        additions: Vec::new(),
        primary_enabled: row.try_get("primary_enabled")?,
        credential_count: row.try_get("credential_count")?,
        options: crate::fleet::Options::parse(row.try_get("options")?)?,
        model_sync_error: row.try_get("model_sync_error")?,
    })
}

async fn load(db: &crate::db::Pool, id: i64) -> Result<Upstream, ApiError> {
    let row = sqlx::query(&format!("{SELECT} WHERE u.id = $1"))
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| ApiError::not_found("Upstream not found"))?;
    decode(row)
}

async fn list(State(state): State<AppState>) -> Result<Json<List>, ApiError> {
    let data = sqlx::query(&format!("{SELECT} ORDER BY u.id"))
        .fetch_all(&state.db)
        .await?
        .into_iter()
        .map(decode)
        .collect::<Result<_, _>>()?;
    Ok(Json(List { data }))
}

async fn get_one(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<Upstream>, ApiError> {
    Ok(Json(load(&state.db, id).await?))
}

pub(crate) fn normalize_base(raw: &str) -> Result<String, ApiError> {
    let invalid = || {
        ApiError::bad(
            "Use an HTTPS base URL or HTTP on loopback without credentials, query or fragment",
        )
    };
    let authority = raw
        .split_once("://")
        .ok_or_else(invalid)?
        .1
        .split('/')
        .next()
        .unwrap_or("");
    if raw.len() > 2048
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
        || raw.contains('\\')
        || authority.is_empty()
        || authority.contains('@')
    {
        return Err(invalid());
    }

    let url = Url::parse(raw).map_err(|_| invalid())?;
    let loopback = match url.host().ok_or_else(invalid)? {
        Host::Domain(name) => name == "localhost",
        Host::Ipv4(addr) => addr.is_loopback(),
        Host::Ipv6(addr) => addr.is_loopback(),
    };
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid());
    }

    let base = url.as_str().trim_end_matches('/');
    Ok(if base.ends_with("/v1") {
        base.to_owned()
    } else {
        format!("{base}/v1")
    })
}

pub(crate) fn key_hint(key: &str) -> Result<String, ApiError> {
    if key.is_empty() || key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(ApiError::bad("Invalid upstream api_key"));
    }
    // Don't expose a short local development token through the hint.
    Ok(if key.len() > 8 {
        format!("****{}", &key[key.len() - 4..])
    } else {
        "****".to_owned()
    })
}

pub(crate) fn exposes_key(field: &str, key: &str) -> bool {
    field == key || (key.len() >= 8 && field.contains(key))
}

pub(crate) fn validate_models(mut models: Vec<String>) -> Result<Vec<String>, ApiError> {
    if models.len() > MAX_MODELS
        || models.iter().any(|id| {
            id.is_empty()
                || id.len() > 512
                || id.chars().any(|c| c.is_control() || c.is_whitespace())
        })
    {
        return Err(ApiError::bad("Invalid model list"));
    }
    models.sort_unstable();
    models.dedup();
    Ok(models)
}

#[derive(Deserialize)]
struct ModelList {
    data: Vec<Model>,
    error: Option<serde::de::IgnoredAny>,
}

#[derive(Deserialize)]
struct Model {
    id: String,
}

pub(crate) fn parse_models(body: &[u8], key: &str) -> Result<Vec<String>, ApiError> {
    let invalid = || ApiError::upstream("Invalid upstream model list");
    let list: ModelList = serde_json::from_slice(body).map_err(|_| invalid())?;
    // An error envelope or an empty discovery must not erase a working catalog.
    if list.error.is_some()
        || list.data.is_empty()
        || list.data.iter().any(|m| exposes_key(&m.id, key))
    {
        return Err(invalid());
    }
    validate_models(list.data.into_iter().map(|m| m.id).collect()).map_err(|_| invalid())
}

pub(crate) async fn discover(
    http: &reqwest::Client,
    base: &str,
    key: &str,
    protocol: &str,
) -> Result<Vec<String>, ApiError> {
    let failed = || ApiError::upstream("Could not fetch upstream models");
    let request = match protocol {
        "anthropic" => http
            .get(format!("{base}/models"))
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01"),
        "gemini" => http
            .get(format!(
                "{}/v1beta/models",
                base.trim_end_matches("/v1").trim_end_matches("/v1beta")
            ))
            .header("x-goog-api-key", key),
        _ => http.get(format!("{base}/models")).bearer_auth(key),
    };
    let mut response = request
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en;q=0.8")
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| failed())?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|len| len > MAX_RESPONSE_BYTES as u64)
    {
        return Err(failed());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
        if chunk.len() > MAX_RESPONSE_BYTES - body.len() {
            return Err(failed());
        }
        body.extend_from_slice(&chunk);
    }
    if protocol == "gemini" {
        let value: serde_json::Value = serde_json::from_slice(&body).map_err(|_| failed())?;
        let list = value["models"].as_array().ok_or_else(failed)?;
        if list.is_empty() || !value["error"].is_null() {
            return Err(failed());
        }
        let ids = list
            .iter()
            .map(|v| {
                v["name"]
                    .as_str()
                    .filter(|n| !exposes_key(n, key))
                    .map(|n| n.trim_start_matches("models/").to_owned())
                    .ok_or_else(failed)
            })
            .collect::<Result<Vec<_>, _>>()?;
        return validate_models(ids).map_err(|_| failed());
    }
    parse_models(&body, key)
}

async fn create(State(state): State<AppState>, input: Input) -> Result<Json<Upstream>, ApiError> {
    let changes = read_input(input)?;
    let upstream = Upstream {
        enabled: true,
        priority: 100,
        billing_provider: "none".into(),
        probe_endpoint: "chat".into(),
        ..Upstream::default()
    };
    save(&state, upstream, changes).await
}

async fn edit(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    input: Input,
) -> Result<Json<Upstream>, ApiError> {
    let changes = read_input(input)?;
    let upstream = load(&state.db, id).await?;
    save(&state, upstream, changes).await
}

fn stale() -> ApiError {
    ApiError::conflict("Upstream changed, reload before retrying")
}

async fn save(
    state: &AppState,
    mut item: Upstream,
    mut changes: Changes,
) -> Result<Json<Upstream>, ApiError> {
    let creating = item.revision == 0;
    let mut extra = changes.api_keys.take().unwrap_or_default();
    if !extra.is_empty() {
        if !creating || extra.len() > 64 || changes.api_key.is_some() {
            return Err(ApiError::bad(
                "Use api_keys only for new stations, without api_key",
            ));
        }
        changes.api_key = Some(extra.remove(0));
    }
    if changes.revision.is_some_and(|r| r != item.revision) {
        return Err(stale());
    }
    if let Some(name) = changes.name {
        item.name = name.trim().to_owned();
    }
    if item.name.is_empty()
        || item.name.chars().count() > 128
        || item.name.chars().any(char::is_control)
    {
        return Err(ApiError::bad("Invalid upstream name"));
    }
    let reset_health =
        changes.api_key.is_some() || changes.enabled.is_some_and(|v| v != item.enabled);
    let provider_changed = changes
        .billing_provider
        .as_ref()
        .is_some_and(|p| p != &item.billing_provider);
    let clear_quote = changes.api_key.is_some() || provider_changed;
    if let Some(provider) = changes.billing_provider {
        if !matches!(provider.as_str(), "none" | "sub2api" | "newapi") {
            return Err(ApiError::bad("Invalid billing provider"));
        }
        item.billing_provider = provider;
    }
    if provider_changed {
        item.reserve = 0.0;
    }
    item.reserve = changes.reserve.unwrap_or(item.reserve);
    item.manual_multiplier = changes.manual_multiplier.unwrap_or(item.manual_multiplier);
    if !(0.0..=1e15).contains(&item.reserve) || !(0.0..=1e9).contains(&item.manual_multiplier) {
        return Err(ApiError::bad("Invalid reserve or multiplier"));
    }
    if let Some(endpoint) = changes.probe_endpoint {
        if !matches!(endpoint.as_str(), "chat" | "responses") {
            return Err(ApiError::bad("Invalid probe endpoint"));
        }
        item.probe_endpoint = endpoint;
    }
    item.enabled = changes.enabled.unwrap_or(item.enabled);
    item.priority = changes.priority.unwrap_or(item.priority);
    if !(0..=10000).contains(&item.priority) {
        return Err(ApiError::bad("priority must be between 0 and 10000"));
    }
    if let Some(mut ids) = changes.group_ids {
        ids.sort_unstable();
        ids.dedup();
        item.group_ids = ids;
    }
    if item.group_ids.is_empty() || item.group_ids[0] <= 0 {
        return Err(ApiError::bad("Select at least one valid group"));
    }

    let base = match changes.base_url {
        Some(raw) => normalize_base(&raw)?,
        None if creating => return Err(ApiError::bad("Missing base_url")),
        None => item.base_url.clone(),
    };
    let new_target = item.base_url != base;
    if !creating
        && new_target
        && sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM credentials WHERE upstream_id=$1)",
        )
        .bind(item.id)
        .fetch_one(&state.db)
        .await?
    {
        return Err(ApiError::conflict(
            "Remove additional credentials before changing URL",
        ));
    }
    item.base_url = base;
    if new_target {
        item.options = Default::default();
    }
    if let Some(mut options) = changes.options {
        if !creating || !options.mirrors.is_empty() {
            return Err(ApiError::bad(
                "Use station settings for changes and mirrors",
            ));
        }
        options.validate(&item.base_url)?;
        item.options = options;
    }
    if let Some(key) = changes.api_key.as_deref() {
        item.key_hint = key_hint(key)?;
        // All pool writes bump the same revision used by write(). If the
        // pool changes during discovery the eventual update is rejected.
        if !creating && !new_target {
            let secrets: Vec<Vec<u8>> =
                sqlx::query_scalar("SELECT secret FROM credentials WHERE upstream_id=$1")
                    .bind(item.id)
                    .fetch_all(&state.db)
                    .await?;
            for secret in secrets {
                if state.vault.open(&secret, &item.base_url)? == key {
                    return Err(ApiError::conflict(
                        "Credential already belongs to this pool",
                    ));
                }
            }
        }
        if exposes_key(&item.name, key)
            || exposes_key(&item.base_url, key)
            || changes
                .models
                .iter()
                .flatten()
                .any(|id| exposes_key(id, key))
        {
            return Err(ApiError::bad("Keep api_key out of public upstream fields"));
        }
        item.secret = state.vault.seal(key, &item.base_url)?;
    } else if creating || new_target {
        return Err(ApiError::bad("Supply api_key for a new upstream URL"));
    }

    let mut seen = std::collections::HashSet::new();
    if let Some(key) = changes.api_key.as_deref() {
        seen.insert(key);
    }
    for key in &extra {
        if !seen.insert(key)
            || exposes_key(&item.name, key)
            || exposes_key(&item.base_url, key)
            || changes.models.iter().flatten().any(|m| exposes_key(m, key))
        {
            return Err(ApiError::bad("Duplicate or exposed credential"));
        }
        item.additions
            .push((state.vault.seal(key, &item.base_url)?, key_hint(key)?));
    }

    let manual = changes.models.filter(|ids| !creating || !ids.is_empty());
    if let Some(ids) = manual {
        let models = validate_models(ids)?;
        if changes.api_key.is_some() || models != item.models {
            item.last_sync_at = None;
        }
        item.models = models;
    } else if let Some(key) = changes.api_key.as_deref() {
        // Keys on the same host can grant access to different catalogs.
        let count: i64 = sqlx::query_scalar(
            dialect!("SELECT count(*) FROM groups WHERE id IN (SELECT value FROM json_each($1))","SELECT count(*) FROM groups WHERE id IN (SELECT value::bigint FROM jsonb_array_elements_text($1::jsonb) AS valueset(value))"),
        )
        .bind(encode(&item.group_ids)?)
        .fetch_one(&state.db)
        .await?;
        if count != item.group_ids.len() as i64 {
            return Err(ApiError::bad("Unknown group"));
        }
        let http = if creating || new_target {
            state.http.clone()
        } else {
            crate::fleet::client_for(state, item.id, &item.base_url).await?
        };
        item.models = item
            .options
            .filtered(discover(&http, &item.base_url, key, &item.options.protocol).await?)?;
        item.last_sync_at = Some(now());
    }
    if let Some(model) = changes.probe_model {
        if !model.is_empty() && !item.models.contains(&model) {
            return Err(ApiError::bad("Select an available probe model"));
        }
        item.probe_model = model;
    } else if changes.api_key.is_some() && !item.models.contains(&item.probe_model) {
        item.probe_model.clear();
    }
    write(
        &state.db,
        &mut item,
        clear_quote,
        new_target,
        provider_changed,
    )
    .await?;
    if reset_health {
        state.runtime.breakers.forget_upstream(item.id);
        state.dispatch.keys.forget_upstream(-item.id);
    }
    Ok(Json(load(&state.db, item.id).await?))
}

pub(crate) fn encode(value: &impl Serialize) -> Result<String, ApiError> {
    serde_json::to_string(value).map_err(|_| ApiError::internal())
}

async fn write(
    db: &crate::db::Pool,
    item: &mut Upstream,
    clear_quote: bool,
    new_target: bool,
    provider_changed: bool,
) -> Result<(), ApiError> {
    let creating = item.revision == 0;
    let mut tx = db.begin().await?;
    let sql = if creating {
        "INSERT INTO upstreams (name,base_url,secret,key_hint,models,enabled,priority,last_sync_at,
            billing_provider,reserve,manual_multiplier,probe_model,probe_endpoint)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)"
    } else {
        "UPDATE upstreams SET name=$1,base_url=$2,secret=$3,key_hint=$4,models=$5,enabled=$6,priority=$7,
         last_sync_at=$8,billing_provider=$9,reserve=$10,manual_multiplier=$11,probe_model=$12,probe_endpoint=$13,
         revision=revision+1 WHERE id=$14 AND revision=$15"
    };
    let sql = format!("{sql} RETURNING id");
    let mut query = sqlx::query_scalar::<_, i64>(&sql)
        .bind(&item.name)
        .bind(&item.base_url)
        .bind(&item.secret)
        .bind(&item.key_hint)
        .bind(encode(&item.models)?)
        .bind(item.enabled)
        .bind(item.priority)
        .bind(item.last_sync_at)
        .bind(&item.billing_provider)
        .bind(item.reserve)
        .bind(item.manual_multiplier)
        .bind(&item.probe_model)
        .bind(&item.probe_endpoint);
    if !creating {
        query = query.bind(item.id).bind(item.revision);
    }
    let saved_id = query.fetch_optional(&mut *tx).await?.ok_or_else(stale)?;
    if creating {
        item.id = saved_id;
        sqlx::query("UPDATE upstreams SET options=$1 WHERE id=$2")
            .bind(encode(&item.options)?)
            .bind(item.id)
            .execute(&mut *tx)
            .await?;
        for (i, (cipher, hint)) in item.additions.iter().enumerate() {
            sqlx::query(
                "INSERT INTO credentials(upstream_id,label,secret,key_hint) VALUES($1,$2,$3,$4)",
            )
            .bind(item.id)
            .bind(format!("Key {}", i + 2))
            .bind(cipher)
            .bind(hint)
            .execute(&mut *tx)
            .await?;
        }
    } else {
        if new_target {
            let n: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM credentials WHERE upstream_id=$1")
                    .bind(item.id)
                    .fetch_one(&mut *tx)
                    .await?;
            if n > 0 {
                return Err(ApiError::conflict(
                    "Remove additional credentials before changing URL",
                ));
            }
            sqlx::query(
                "UPDATE upstreams SET transport=NULL,options='{}',primary_enabled=TRUE WHERE id=$1",
            )
            .bind(item.id)
            .execute(&mut *tx)
            .await?;
        }
        if provider_changed {
            sqlx::query("UPDATE credentials SET quote=NULL,checked_at=NULL,attempted_at=NULL,billing_error=NULL,revision=revision+1 WHERE upstream_id=$1")
            .bind(item.id).execute(&mut *tx).await?;
        }
        if clear_quote {
            sqlx::query(
                "UPDATE upstreams SET quote=NULL, checked_at=NULL, attempted_at=NULL,
                billing_error=NULL, quote_version=quote_version+1 WHERE id=$1",
            )
            .bind(item.id)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query("DELETE FROM upstream_groups WHERE upstream_id = $1")
            .bind(item.id)
            .execute(&mut *tx)
            .await?;
    }

    let inserted = sqlx::query(
        dialect!("INSERT INTO upstream_groups (upstream_id,group_id)
        SELECT $1,id FROM groups WHERE id IN (SELECT value FROM json_each($2))","INSERT INTO upstream_groups (upstream_id,group_id)
        SELECT $1,id FROM groups WHERE id IN (SELECT value::bigint FROM jsonb_array_elements_text($2::jsonb) AS valueset(value))"),
    )
    .bind(item.id)
    .bind(encode(&item.group_ids)?)
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() != item.group_ids.len() as u64 {
        return Err(ApiError::bad("Unknown group"));
    }
    tx.commit().await?;
    item.revision += 1;
    Ok(())
}

pub(crate) async fn batch_item(
    state: &AppState,
    value: serde_json::Value,
    preview: bool,
) -> Result<serde_json::Value, ApiError> {
    let changes: Changes =
        serde_json::from_value(value).map_err(|_| ApiError::bad("Invalid import item"))?;
    if preview {
        let base = normalize_base(changes.base_url.as_deref().unwrap_or(""))?;
        let key = changes
            .api_key
            .as_ref()
            .or_else(|| changes.api_keys.as_ref().and_then(|v| v.first()))
            .ok_or_else(|| ApiError::bad("Missing api_key"))?;
        key_hint(key)?;
        if exposes_key(&base, key) {
            return Err(ApiError::bad("Key in URL"));
        }
        let mut options = changes.options.unwrap_or_default();
        options.validate(&base)?;
        let models = match changes.models {
            Some(v) if !v.is_empty() => validate_models(v)?,
            _ => options.filtered(discover(&state.http, &base, key, &options.protocol).await?)?,
        };
        for k in changes
            .api_keys
            .iter()
            .flatten()
            .chain(changes.api_key.iter())
        {
            key_hint(k)?;
            if models.iter().any(|m| exposes_key(m, k)) || exposes_key(&base, k) {
                return Err(ApiError::bad("Possible credential exposure"));
            }
        }
        return Ok(
            serde_json::json!({"base_url":base,"models":models,"billing_provider":changes.billing_provider.as_deref().unwrap_or("none")}),
        );
    }
    let u = create(State(state.clone()), Ok(Json(changes))).await?.0;
    Ok(serde_json::json!({"id":u.id,"models":u.models,"billing_provider":u.billing_provider}))
}
async fn sync_models(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<Upstream>, ApiError> {
    refresh(&state, id).await?;
    Ok(Json(load(&state.db, id).await?))
}
pub(crate) async fn refresh(state: &AppState, id: i64) -> Result<(), ApiError> {
    let _guard = state.runtime.work.claim(crate::monitor::Job::Models(id))?;
    let mut item = load(&state.db, id).await?;
    let result = async {
        let raw: String =
            sqlx::query_scalar("SELECT options FROM upstreams WHERE id=$1 AND revision=$2")
                .bind(id)
                .bind(item.revision)
                .fetch_one(&state.db)
                .await?;
        let options = crate::fleet::Options::parse(&raw)?;
        let client = crate::fleet::client_for(state, id, &item.base_url).await?;
        let credential = crate::pool::keys(state, id)
            .await?
            .into_iter()
            .find(|k| k.enabled && k.billing.blocked_reason != Some("invalid_credentials"))
            .ok_or_else(|| ApiError::bad("No enabled credential"))?;
        let key = state.vault.open(&credential.secret, &item.base_url)?;
        item.models =
            options.filtered(discover(&client, &item.base_url, &key, &options.protocol).await?)?;
        save_discovery(&state.db, &mut item).await
    }
    .await;
    if result.is_err() {
        sqlx::query("UPDATE upstreams SET model_attempted_at=$1,model_sync_error='discovery_failed' WHERE id=$2 AND revision=$3")
            .bind(now()).bind(id).bind(item.revision).execute(&state.db).await?;
    }
    result
}

async fn save_discovery(db: &crate::db::Pool, item: &mut Upstream) -> Result<(), ApiError> {
    item.last_sync_at = Some(now());

    // Do not hold a write lock during discovery, or overwrite a concurrent edit.
    let result = sqlx::query(
        dialect!("UPDATE upstreams SET models=$1,last_sync_at=$2,model_attempted_at=unixepoch(),model_sync_error=NULL,revision=revision+1
        WHERE id=$3 AND revision=$4","UPDATE upstreams SET models=$1,last_sync_at=$2,model_attempted_at=floor(extract(epoch FROM clock_timestamp()))::bigint,model_sync_error=NULL,revision=revision+1
        WHERE id=$3 AND revision=$4"),
    )
    .bind(encode(&item.models)?)
    .bind(item.last_sync_at)
    .bind(item.id)
    .bind(item.revision)
    .execute(db)
    .await?;
    if result.rows_affected() != 1 {
        return Err(stale());
    }
    item.revision += 1;
    Ok(())
}

async fn remove(
    State(state): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let result = sqlx::query("DELETE FROM upstreams WHERE id=$1")
        .bind(id)
        .execute(&state.db)
        .await?;
    if result.rows_affected() == 0 {
        return Err(ApiError::not_found("Upstream not found"));
    }
    state.runtime.breakers.forget_upstream(id);
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[cfg(all(test, not(feature = "postgres")))]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn normalize_destination_before_binding_key() {
        assert_eq!(
            normalize_base("https://EXAMPLE.org:443/vendor/").unwrap(),
            "https://example.org/vendor/v1"
        );
        for base in ["http://localhost:9876", "http://127.0.0.1", "http://[::1]"] {
            assert_eq!(
                normalize_base(&format!("{base}/v1//")).unwrap(),
                format!("{base}/v1")
            );
        }
        for bad in [
            "http://example.org",
            "http://localhost.example.org",
            "ftp://localhost",
            "https://user:secret@example.org",
            "https://@example.org",
            "https://example.org?k=secret",
            "https://example.org/v1#",
            "https:///example.org",
            "https://example.org\\@elsewhere.test",
            "https://example.org/\na",
        ] {
            assert!(normalize_base(bad).is_err());
        }
    }

    #[test]
    fn keys_are_masked_and_header_safe() {
        assert_eq!(key_hint("tiny").unwrap(), "****");
        assert_eq!(key_hint("sample-key-1234").unwrap(), "****1234");
        for bad in ["", "a b", "a\r\nInjected: value", "t\t", "n\0", "非ASCII"] {
            assert!(key_hint(bad).is_err());
        }
    }

    #[test]
    fn discovery_checks_the_entire_catalog_before_replacing_it() {
        let key = "example-key";
        let valid = br#"{"data":[{"id":"vendor/b"},{"id":"a"},{"id":"a"}]}"#;
        assert_eq!(parse_models(valid, key).unwrap(), ["a", "vendor/b"]);
        for bad in [
            r#"{"data":[]}"#,
            r#"{"data":[{"id":"ok"},{"id":""}]}"#,
            r#"{"data":[{"id":"ok"}],"error":"example-key"}"#,
            r#"{"data":[{"id":"echo-example-key"}]}"#,
            r#"{"data":[{"id":"bad id"}]}"#,
            r#"{"details":"example-key"}"#,
        ] {
            let error = parse_models(bad.as_bytes(), key).unwrap_err();
            assert!(!format!("{error:?}").contains(key));
        }
    }

    fn input(value: Value) -> Input {
        Ok(Json(serde_json::from_value(value).unwrap()))
    }

    async fn manual_upstream(state: &AppState) -> Upstream {
        sqlx::query("INSERT INTO groups(name) VALUES ('first'), ('second')")
            .execute(&state.db)
            .await
            .unwrap();
        create(
            State(state.clone()),
            input(json!({
                "name": "test", "base_url": "https://example.invalid/",
                "api_key": "test-only-secret", "models": ["b","a","a"], "group_ids": [2,1,2]
            })),
        )
        .await
        .unwrap()
        .0
    }

    #[tokio::test]
    async fn new_credential_or_currency_cannot_reuse_the_previous_quote() {
        let home = tempfile::tempdir().unwrap();
        let (state, writer) = crate::initialize(home.path()).await.unwrap();
        let original = manual_upstream(&state).await;
        let id = original.id;
        let settings = input(
            json!({"billing_provider":"newapi","reserve":100,"probe_endpoint":"responses","probe_model":"b"}),
        );
        let _ = edit(State(state.clone()), Path(id), settings)
            .await
            .unwrap();
        for update in [
            json!({"billing_provider":"sub2api"}),
            json!({"api_key":"rotated-secret","models":["a","b"]}),
        ] {
            let q = crate::billing::Quote {
                balance: Some(5.),
                effective_ratio: Some(0.01),
                source: "usage".into(),
                ..Default::default()
            };
            sqlx::query("UPDATE upstreams SET quote=?,checked_at=?,attempted_at=? WHERE id=?")
                .bind(encode(&q).unwrap())
                .bind(now())
                .bind(now())
                .bind(id)
                .execute(&state.db)
                .await
                .unwrap();
            assert_eq!(
                load(&state.db, id).await.unwrap().billing.multiplier,
                Some(0.01)
            );
            let result = edit(State(state.clone()), Path(id), input(update))
                .await
                .unwrap()
                .0;
            assert_eq!(result.reserve, 0.0);
            assert_eq!(result.billing.status, "pending");
            assert_eq!(result.billing.multiplier, None);
            assert_eq!(result.probe_model, "b");
        }
        for invalid in [
            json!({"manual_multiplier":-1}),
            json!({"probe_model":"missing"}),
            json!({"billing_provider":"other"}),
            json!({"probe_endpoint":"other"}),
        ] {
            assert!(
                edit(State(state.clone()), Path(id), input(invalid))
                    .await
                    .is_err()
            );
        }
        writer.abort();
    }

    #[tokio::test]
    async fn manual_configuration_and_destination_changes() {
        let home = tempfile::tempdir().unwrap();
        let (state, writer) = crate::initialize(home.path()).await.unwrap();
        let item = manual_upstream(&state).await;
        let id = item.id;
        assert_eq!(item.models, ["a", "b"]);
        assert_eq!(item.group_ids, [1, 2]);
        assert!(item.enabled && item.priority == 100 && item.revision == 1);
        assert!(item.last_sync_at.is_none());
        let view = serde_json::to_value(&item).unwrap();
        assert!(view.get("secret").is_none() && !view.to_string().contains("test-only-secret"));

        let exposed = input(json!({
            "api_key": "other-token", "models": ["other-token"]
        }));
        assert!(edit(State(state.clone()), Path(id), exposed).await.is_err());
        for target in ["https://example.invalid/other", "https://new.invalid"] {
            let params = input(json!({"base_url": target, "models": ["new"]}));
            assert!(edit(State(state.clone()), Path(id), params).await.is_err());
        }
        let clear = input(json!({"models": [], "base_url": "https://EXAMPLE.invalid/v1/"}));
        let cleared = edit(State(state.clone()), Path(id), clear).await.unwrap().0;
        assert!(cleared.models.is_empty());
        assert_eq!(cleared.secret, item.secret);
        let replace = input(json!({
            "base_url": "https://new.invalid", "models": ["new"], "api_key": "second-key"
        }));
        let changed = edit(State(state.clone()), Path(id), replace)
            .await
            .unwrap()
            .0;
        assert_eq!(
            state
                .vault
                .open(&changed.secret, &changed.base_url)
                .unwrap(),
            "second-key"
        );
        assert!(state.vault.open(&changed.secret, &item.base_url).is_err());
        writer.abort();
    }

    #[tokio::test]
    async fn rotating_a_key_requires_discovery_or_a_manual_catalog() {
        let home = tempfile::tempdir().unwrap();
        let (mut state, writer) = crate::initialize(home.path()).await.unwrap();
        // Reject HTTP in the client itself so no socket is opened by this test.
        state.http = reqwest::Client::builder()
            .https_only(true)
            .no_proxy()
            .build()
            .unwrap();
        sqlx::query("INSERT INTO groups(name) VALUES ('test')")
            .execute(&state.db)
            .await
            .unwrap();
        let item = create(
            State(state.clone()),
            input(json!({
                "name": "local", "base_url": "http://127.0.0.1", "group_ids": [1],
                "api_key": "old-token", "models": ["old"]
            })),
        )
        .await
        .unwrap()
        .0;
        let rotate = input(json!({"api_key":"replacement-token"}));
        assert!(
            edit(State(state.clone()), Path(item.id), rotate)
                .await
                .is_err()
        );
        let unchanged = load(&state.db, item.id).await.unwrap();
        assert_eq!(unchanged.secret, item.secret);
        assert_eq!(unchanged.models, item.models);
        assert_eq!(unchanged.revision, item.revision);

        let manual = input(json!({"api_key":"replacement-token","models":["new"]}));
        let updated = edit(State(state.clone()), Path(item.id), manual)
            .await
            .unwrap()
            .0;
        assert_ne!(updated.secret, item.secret);
        assert_eq!(updated.models, ["new"]);
        writer.abort();
    }

    #[tokio::test]
    async fn invalid_group_or_stale_sync_keeps_the_committed_snapshot() {
        let home = tempfile::tempdir().unwrap();
        let (state, writer) = crate::initialize(home.path()).await.unwrap();
        let mut original = manual_upstream(&state).await;
        let id = original.id;
        let invalid = input(json!({"enabled": false, "group_ids": [1,999]}));
        assert!(edit(State(state.clone()), Path(id), invalid).await.is_err());
        let after = load(&state.db, id).await.unwrap();
        assert_eq!(after.group_ids, [1, 2]);
        assert!(after.enabled && after.revision == 1);
        let mut updated = edit(
            State(state.clone()),
            Path(id),
            input(json!({"models":["edited"]})),
        )
        .await
        .unwrap()
        .0;
        original.models = vec!["stale".to_string()];
        assert!(save_discovery(&state.db, &mut original).await.is_err());
        assert_eq!(load(&state.db, id).await.unwrap().models, ["edited"]);
        updated.models = vec!["current".to_string()];
        save_discovery(&state.db, &mut updated).await.unwrap();
        let stale = input(json!({"revision": 2, "enabled": false}));
        assert!(edit(State(state.clone()), Path(id), stale).await.is_err());
        let latest = load(&state.db, id).await.unwrap();
        assert_eq!(latest.models, ["current"]);
        assert!(latest.enabled && latest.last_sync_at.is_some() && latest.revision == 3);
        let _ = remove(State(state.clone()), Path(id)).await.unwrap();
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM upstream_groups")
            .fetch_one(&state.db)
            .await
            .unwrap();
        assert_eq!(count, 0);
        writer.abort();
    }
}
