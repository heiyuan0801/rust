//! Site transport, model aliases, auto-discovery, and safe batch onboarding.
use crate::{
    ApiError, AppState, now,
    upstreams::{self, encode, normalize_base, validate_models},
};
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    routing::{get, post},
};
use futures_util::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

pub(crate) const UA_CODEX: &str = "codex_cli_rs/0.114.0 (Mac OS 15.4.0; arm64) Apple_Terminal";
pub(crate) const UA_CLAUDE: &str = "claude-cli/2.1.76 (external, cli)";
pub(crate) const UA_DEEPSEEK: &str = "DeepSeek-CLI/1.2.0 OpenAI/Python 1.97.0";
pub(crate) const UA_HERMES: &str = "Hermes-Agent/0.6.0 (Mac OS 15.4.0; arm64)";
pub(crate) const UA_BROWSER: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36";
pub(crate) const DEFAULT_USER_AGENT: &str = UA_BROWSER;

/// Pick a realistic mainstream client User-Agent matching the target protocol
/// and model (Codex, Claude Code, DeepSeek, or Hermes) unless overridden.
pub(crate) fn user_agent_for(protocol: &str, model: &str) -> &'static str {
    let m = model.to_ascii_lowercase();
    if protocol == "anthropic" || m.contains("claude") {
        UA_CLAUDE
    } else if m.contains("deepseek") {
        UA_DEEPSEEK
    } else if protocol == "responses"
        || m.contains("codex")
        || m.starts_with("gpt-")
        || m.starts_with("o1")
        || m.starts_with("o3")
        || m.starts_with("o4")
    {
        UA_CODEX
    } else {
        UA_HERMES
    }
}

/// Web Search endpoints (`/search`, `/alpha/search`) use a mainstream browser
/// User-Agent so upstream search services and WAFs do not flag them as scripts.
pub(crate) fn user_agent_for_request(endpoint: &str, protocol: &str, model: &str) -> &'static str {
    if matches!(endpoint, "/search" | "/alpha/search") {
        UA_BROWSER
    } else {
        user_agent_for(protocol, model)
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/upstreams/{id}/options", get(info).put(update))
        .route("/upstreams/detect", post(detect))
        .route("/upstreams/import", post(import))
        .route("/upstreams/refresh-models", post(sync_all))
}
type Reply = Result<Json<Value>, ApiError>;
#[derive(Serialize, Deserialize, Clone)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct Options {
    pub protocol: String,
    pub weight: u32,
    pub concurrency: u32,
    pub rpm: u32,
    pub sync_minutes: i64,
    pub pattern: String,
    pub aliases: BTreeMap<String, String>,
    pub aliases_only: bool,
    pub disabled_models: Vec<String>,
    pub mirrors: Vec<String>,
    pub probe_stream: bool,
}
impl Default for Options {
    fn default() -> Self {
        Self {
            protocol: "openai".into(),
            weight: 100,
            concurrency: 0,
            rpm: 0,
            sync_minutes: 0,
            pattern: String::new(),
            aliases: BTreeMap::new(),
            aliases_only: false,
            disabled_models: vec![],
            mirrors: vec![],
            probe_stream: false,
        }
    }
}
impl Options {
    pub fn parse(raw: &str) -> Result<Self, ApiError> {
        serde_json::from_str(raw).map_err(|_| ApiError::internal())
    }
    pub fn resolve<'a>(&'a self, model: &'a str, models: &[String]) -> Option<&'a str> {
        let actual = match self.aliases.get(model) {
            Some(m) => m.as_str(),
            None if self.aliases_only => return None,
            None => model,
        };
        (models.iter().any(|m| m == actual) && !self.disabled_models.iter().any(|m| m == actual))
            .then_some(actual)
    }
    fn filter(&self) -> Result<Option<regex::Regex>, ApiError> {
        if self.pattern.is_empty() {
            return Ok(None);
        }
        if self.pattern.len() > 512 {
            return Err(ApiError::bad("Model filter too long"));
        }
        regex::RegexBuilder::new(&self.pattern)
            .size_limit(1024 * 1024)
            .build()
            .map(Some)
            .map_err(|_| ApiError::bad("Invalid model filter"))
    }
    pub fn filtered(&self, mut models: Vec<String>) -> Result<Vec<String>, ApiError> {
        if let Some(pattern) = self.filter()? {
            models.retain(|m| pattern.is_match(m))
        }
        if models.is_empty() {
            return Err(ApiError::bad(
                "Filter matched no models, keeping previous list",
            ));
        }
        Ok(models)
    }
    pub(crate) fn validate(&mut self, base: &str) -> Result<(), ApiError> {
        if !matches!(
            self.protocol.as_str(),
            "openai" | "chat" | "responses" | "anthropic" | "gemini"
        ) || !(1..=10000).contains(&self.weight)
            || self.concurrency > 10000
            || self.rpm > 1_000_000
            || !(0..=10080).contains(&self.sync_minutes)
            || self.aliases.len() > 1024
            || self.mirrors.len() > 4
            || self.aliases_only && self.aliases.is_empty()
        {
            return Err(ApiError::bad("Invalid upstream options"));
        }
        self.filter()?;
        validate_models(
            self.aliases
                .keys()
                .chain(self.aliases.values())
                .cloned()
                .collect(),
        )?;
        self.disabled_models = validate_models(std::mem::take(&mut self.disabled_models))?;
        let mut seen = BTreeSet::new();
        for url in &mut self.mirrors {
            *url = normalize_base(url)?;
            if *url == base
                || !seen.insert(url.clone())
                || base.starts_with("https:") && !url.starts_with("https:")
            {
                return Err(ApiError::bad("Invalid or duplicate mirror"));
            }
        }
        Ok(())
    }
}
#[derive(Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Transport {
    proxy: String,
    headers: BTreeMap<String, String>,
}
impl Transport {
    fn client(&self) -> Result<reqwest::Client, ApiError> {
        let mut headers = reqwest::header::HeaderMap::new();
        if self.headers.len() > 24 {
            return Err(ApiError::bad("Too many headers"));
        }
        for (name, val) in &self.headers {
            let k = reqwest::header::HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| ApiError::bad("Invalid header"))?;
            if matches!(
                k.as_str(),
                "host"
                    | "connection"
                    | "cookie"
                    | "authorization"
                    | "transfer-encoding"
                    | "content-length"
                    | "content-type"
                    | "accept-encoding"
                    | "x-api-key"
                    | "x-goog-api-key"
                    | "upgrade"
                    | "te"
                    | "trailer"
                    | "forwarded"
            ) || k.as_str().starts_with("proxy-")
                || k.as_str().starts_with("sec-")
                || k.as_str().starts_with("x-forwarded-")
                || val.len() > 2048
            {
                return Err(ApiError::bad("Reserved or oversized header"));
            }
            let mut value = reqwest::header::HeaderValue::from_str(val)
                .map_err(|_| ApiError::bad("Invalid header value"))?;
            value.set_sensitive(true);
            headers.insert(k, value);
        }
        let has_ua = headers.contains_key(reqwest::header::USER_AGENT);
        let mut client = reqwest::Client::builder()
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .pool_idle_timeout(Duration::from_secs(60))
            .default_headers(headers);
        if !has_ua {
            client = client.user_agent(DEFAULT_USER_AGENT);
        }
        if !self.proxy.is_empty() {
            let url =
                url::Url::parse(&self.proxy).map_err(|_| ApiError::bad("Invalid proxy URL"))?;
            if !matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h")
                || url.host().is_none()
                || url.query().is_some()
                || url.fragment().is_some()
                || self.proxy.len() > 2048
            {
                return Err(ApiError::bad("Invalid proxy URL"));
            }
            client = client.proxy(
                reqwest::Proxy::all(&self.proxy).map_err(|_| ApiError::bad("Invalid proxy URL"))?,
            );
        }
        client.build().map_err(|_| ApiError::internal())
    }
}
fn read_transport(s: &AppState, base: &str, data: Option<&[u8]>) -> Result<Transport, ApiError> {
    match data {
        None => Ok(Transport::default()),
        Some(bytes) => serde_json::from_str(&s.vault.open(bytes, &format!("transport:{base}"))?)
            .map_err(|_| ApiError::internal()),
    }
}
pub(crate) fn has_custom_user_agent(
    s: &AppState,
    base: &str,
    data: Option<&[u8]>,
) -> Result<bool, ApiError> {
    let transport = read_transport(s, base, data)?;
    Ok(transport
        .headers
        .keys()
        .any(|k| k.eq_ignore_ascii_case("user-agent")))
}

pub(crate) fn redactions(
    s: &AppState,
    base: &str,
    raw: Option<&[u8]>,
) -> Result<Vec<String>, ApiError> {
    if raw.is_none() {
        return Ok(vec![]);
    }
    let transport = read_transport(s, base, raw)?;
    let mut values = Vec::new();
    for (header, v) in transport.headers {
        let h = header.to_ascii_lowercase();
        if v.len() >= 8
            && (h.starts_with("x-")
                || ["key", "token", "secret", "auth"]
                    .iter()
                    .any(|k| h.contains(k)))
        {
            if let Some((_, value)) = v.split_once(' ')
                && value.len() >= 8
            {
                values.push(value.to_owned());
            }
            values.push(v);
        }
    }
    Ok(values)
}
pub(crate) fn client(
    s: &AppState,
    base: &str,
    data: Option<&[u8]>,
) -> Result<reqwest::Client, ApiError> {
    if data.is_none() {
        return Ok(s.http.clone());
    }
    read_transport(s, base, data)?.client()
}
pub(crate) async fn client_for(
    s: &AppState,
    id: i64,
    base: &str,
) -> Result<reqwest::Client, ApiError> {
    let data: Option<Vec<u8>> =
        sqlx::query_scalar("SELECT transport FROM upstreams WHERE id=$1 AND base_url=$2")
            .bind(id)
            .bind(base)
            .fetch_one(&s.db)
            .await?;
    client(s, base, data.as_deref())
}
async fn info(State(s): State<AppState>, Path(id): Path<i64>) -> Reply {
    let row=sqlx::query("SELECT base_url,options,transport,revision,model_attempted_at,model_sync_error,primary_enabled FROM upstreams WHERE id=$1").bind(id).fetch_one(&s.db).await?;
    let transport = read_transport(&s, row.try_get("base_url")?, row.try_get("transport")?)?;
    Ok(Json(
        json!({"options":Options::parse(row.try_get("options")?)?,"revision":row.try_get::<i64,_>("revision")?,
        "has_proxy":!transport.proxy.is_empty(),"header_names":transport.headers.keys().collect::<Vec<_>>(),
        "model_attempted_at":row.try_get::<Option<i64>,_>("model_attempted_at")?,"model_sync_error":row.try_get::<Option<String>,_>("model_sync_error")?,
        "primary_enabled":row.try_get::<bool,_>("primary_enabled")?}),
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    revision: i64,
    base_url: String,
    options: Options,
    proxy: Option<String>,
    headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    confirm_mirrors: bool,
}
async fn update(
    State(s): State<AppState>,
    Path(id): Path<i64>,
    data: Result<Json<Change>, JsonRejection>,
) -> Reply {
    let Json(mut data) = data.map_err(|_| ApiError::bad("Invalid station settings"))?;
    let row = sqlx::query(
        "SELECT transport,options FROM upstreams WHERE id=$1 AND base_url=$2 AND revision=$3",
    )
    .bind(id)
    .bind(&data.base_url)
    .bind(data.revision)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| ApiError::conflict("Station changed"))?;
    data.options.validate(&data.base_url)?;
    let prior = Options::parse(row.try_get("options")?)?;
    if !data.confirm_mirrors
        && data
            .options
            .mirrors
            .iter()
            .any(|m| !prior.mirrors.contains(m))
    {
        return Err(ApiError::bad(
            "Confirm sharing upstream credentials with the selected mirror hosts",
        ));
    }
    let mut transport = read_transport(&s, &data.base_url, row.try_get("transport")?)?;
    if let Some(headers) = data.headers {
        transport.headers = headers;
    }
    if let Some(proxy) = data.proxy {
        transport.proxy = proxy;
    }
    let sealed = if transport.headers.is_empty() && transport.proxy.is_empty() {
        None
    } else {
        transport.client()?;
        Some(s.vault.seal(
            &encode(&transport)?,
            &format!("transport:{}", data.base_url),
        )?)
    };
    let changed=sqlx::query("UPDATE upstreams SET options=$1,transport=$2,model_sync_error=NULL,model_attempted_at=NULL,revision=revision+1 WHERE id=$3 AND revision=$4")
        .bind(encode(&data.options)?).bind(sealed).bind(id).bind(data.revision).execute(&s.db).await?;
    if changed.rows_affected() == 0 {
        return Err(ApiError::conflict("Station changed"));
    }
    info(State(s), Path(id)).await
}

async fn detect_site(s: &AppState, base: &str) -> &'static str {
    let Some(root) = base.strip_suffix("/v1") else {
        return "none";
    };
    for (path, provider) in [
        ("/api/status", "newapi"),
        ("/api/v1/settings/public", "sub2api"),
    ] {
        let Ok(mut res) = s
            .http
            .get(format!("{root}{path}"))
            .timeout(Duration::from_secs(5))
            .send()
            .await
        else {
            continue;
        };
        if !res.status().is_success() {
            continue;
        }
        let mut bytes = Vec::new();
        while let Ok(Some(chunk)) = res.chunk().await {
            if bytes.len() + chunk.len() > 256 * 1024 {
                bytes.clear();
                break;
            }
            bytes.extend(chunk);
        }
        let Ok(raw) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let data = &raw["data"];
        if (provider == "newapi"
            && raw["success"] == true
            && data["system_name"].is_string()
            && data["quota_per_unit"].as_f64().is_some_and(|v| v > 0.0))
            || (provider == "sub2api"
                && raw["code"] == 0
                && data["site_name"].is_string()
                && data["registration_enabled"].is_boolean()
                && data["email_verify_enabled"].is_boolean())
        {
            return provider;
        }
    }
    "none"
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Address {
    base_url: String,
}
async fn detect(State(s): State<AppState>, Json(input): Json<Address>) -> Reply {
    let base = normalize_base(&input.base_url)?;
    Ok(Json(
        json!({"base_url":base,"billing_provider":detect_site(&s,&base).await}),
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Import {
    items: Vec<Value>,
    #[serde(default)]
    preview: bool,
    #[serde(default)]
    detect: bool,
}
async fn import(State(s): State<AppState>, data: Result<Json<Import>, JsonRejection>) -> Reply {
    let Json(input) = data.map_err(|_| ApiError::bad("Invalid import"))?;
    if input.items.is_empty() || input.items.len() > 100 {
        return Err(ApiError::bad("Import 1 to 100 stations"));
    }
    let (preview, detect) = (input.preview, input.detect);
    let rows = stream::iter(input.items.into_iter().enumerate())
        .map(|(index, mut item)| {
            let s = s.clone();
            async move {
                let result = async {
                    let base = normalize_base(item["base_url"].as_str().unwrap_or(""))?;
                    if detect && item["billing_provider"].is_null() {
                        item["billing_provider"] = json!(detect_site(&s, &base).await)
                    }
                    if item["enabled"].is_null() {
                        item["enabled"] = json!(false)
                    }
                    upstreams::batch_item(&s, item, preview).await
                }
                .await;
                match result {
                    Ok(v) => json!({"index":index,"ok":true,"result":v}),
                    Err(e) => json!({"index":index,"ok":false,"error":e.safe_message()}),
                }
            }
        })
        .buffered(4)
        .collect::<Vec<_>>()
        .await;
    Ok(Json(json!({"data":rows})))
}
pub async fn tick(s: &AppState, force: bool) -> Result<Vec<Value>, ApiError> {
    let rows:Vec<i64>=sqlx::query_scalar(dialect!("SELECT id FROM upstreams WHERE enabled=TRUE AND ($1 OR
        (json_extract(options,'$.sync_minutes')>0 AND (model_attempted_at IS NULL OR model_attempted_at<=$2-60*json_extract(options,'$.sync_minutes')))) ORDER BY id","SELECT id FROM upstreams WHERE enabled=TRUE AND ($1 OR
        ((options::jsonb->>'sync_minutes')::bigint>0 AND (model_attempted_at IS NULL OR model_attempted_at<=$2-60*(options::jsonb->>'sync_minutes')::bigint))) ORDER BY id"))
        .bind(force).bind(now()).fetch_all(&s.db).await?;
    Ok(stream::iter(rows)
        .map(|id| async move {
            let ok = upstreams::refresh(s, id).await.is_ok();
            json!({"id":id,"ok":ok})
        })
        .buffered(4)
        .collect()
        .await)
}
async fn sync_all(State(s): State<AppState>) -> Reply {
    Ok(Json(json!({"data":tick(&s,true).await?})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderMap;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn custom_transport_sets_default_user_agent_and_respects_override() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let app = Router::new().route(
                "/ua",
                get(|headers: HeaderMap| async move {
                    headers
                        .get(reqwest::header::USER_AGENT)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_owned()
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let default_client = Transport::default().client().unwrap();
        let ua = default_client
            .get(format!("http://{addr}/ua"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(ua, DEFAULT_USER_AGENT);
        assert_eq!(user_agent_for("openai", "gpt-6.3-astra"), UA_CODEX);
        assert_eq!(user_agent_for("responses", "codex-auto-review"), UA_CODEX);
        assert_eq!(user_agent_for("anthropic", "claude-sonnet-4-6"), UA_CLAUDE);
        assert_eq!(user_agent_for("openai", "claude-opus-4-6"), UA_CLAUDE);
        assert_eq!(user_agent_for("openai", "deepseek-v4.1-flash"), UA_DEEPSEEK);
        assert_eq!(user_agent_for("openai", "glm-5.3-flash"), UA_HERMES);
        assert_eq!(
            user_agent_for_request("/search", "openai", "sonar"),
            UA_BROWSER
        );
        assert_eq!(
            user_agent_for_request("/alpha/search", "openai", "gpt-6.3-astra"),
            UA_BROWSER
        );
        assert_eq!(
            user_agent_for_request("/chat/completions", "openai", "gpt-6.3-astra"),
            UA_CODEX
        );

        let mut headers = BTreeMap::new();
        headers.insert("User-Agent".into(), "custom-agent/1.0".into());
        let custom_client = Transport {
            proxy: String::new(),
            headers,
        }
        .client()
        .unwrap();
        let custom_ua = custom_client
            .get(format!("http://{addr}/ua"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(custom_ua, "custom-agent/1.0");
        srv.abort();
    }
}
