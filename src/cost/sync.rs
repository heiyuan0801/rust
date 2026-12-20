//! Official model price catalog sync (models.dev, built-in table, OpenRouter, LiteLLM, or trusted JSON URL).
//! Writes official USD/1M-token reference prices into `meter_prices`; per-upstream
//! effective multipliers then automatically derive real procurement costs in `Book::quote`.
use crate::{ApiError, AppState, meter::price::Price, now};
use axum::{Json, extract::State};
use futures_util::StreamExt;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    net::IpAddr,
    time::Duration,
};

const MODELS_DEV_URL: &str = "https://models.dev/api.json";
const OPENROUTER_URL: &str = "https://openrouter.ai/api/v1/models";
const LITELLM_URL: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const MAX_FEED_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Debug)]
struct ReferenceRate {
    model: String,
    input: f64,
    output: f64,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
}

impl ReferenceRate {
    fn to_price(&self, model_name: String, sale_multiplier: f64) -> Option<Price> {
        let round6 = |v: f64| -> Option<f64> {
            if !v.is_finite() || v < 0.0 || v > 1_000_000.0 {
                return None;
            }
            let r = (v * 1_000_000.0).round() / 1_000_000.0;
            if r > 0.0 && r < 0.000001 {
                Some(0.000001)
            } else {
                Some(r)
            }
        };
        let p = Price {
            model: model_name,
            input: Some(round6(self.input)?),
            output: Some(round6(self.output)?),
            cache_read: self.cache_read.and_then(round6),
            cache_write: self.cache_write.and_then(round6),
            per_request: None,
            sale_multiplier,
        };
        p.validate().ok()?;
        Some(p)
    }
}

fn default_scope() -> String {
    "active".into()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SyncRequest {
    source: String,
    #[serde(default)]
    url: Option<String>,
    #[serde(default = "default_scope")]
    scope: String,
    #[serde(default)]
    overwrite: bool,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Serialize)]
struct SyncItem {
    model: String,
    matched_from: String,
    action: &'static str,
    input: Option<f64>,
    output: Option<f64>,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
}

fn builtin_catalog() -> Vec<ReferenceRate> {
    // Official USD per 1M tokens reference rates.
    const TABLE: &[(&str, f64, f64, Option<f64>, Option<f64>)] = &[
        // OpenAI
        ("gpt-5.4", 2.50, 15.00, Some(0.25), None),
        ("gpt-5.3-codex", 1.75, 14.00, Some(0.175), None),
        ("gpt-5.2", 1.75, 14.00, Some(0.175), None),
        ("gpt-5", 1.25, 10.00, Some(0.125), None),
        ("gpt-5-mini", 0.25, 2.00, Some(0.025), None),
        ("gpt-5-nano", 0.05, 0.40, Some(0.005), None),
        ("gpt-4.1", 2.00, 8.00, Some(0.50), None),
        ("gpt-4.1-mini", 0.40, 1.60, Some(0.10), None),
        ("gpt-4.1-nano", 0.10, 0.40, Some(0.025), None),
        ("gpt-4o", 2.50, 10.00, Some(1.25), None),
        ("gpt-4o-mini", 0.15, 0.60, Some(0.075), None),
        ("o3", 2.00, 8.00, Some(0.50), None),
        ("o3-mini", 1.10, 4.40, Some(0.55), None),
        ("o4-mini", 1.10, 4.40, Some(0.275), None),
        ("gpt-image-1", 5.00, 40.00, Some(1.25), None),
        // Anthropic Claude
        ("claude-opus-4-6", 5.00, 25.00, Some(0.50), Some(6.25)),
        ("claude-sonnet-4-6", 3.00, 15.00, Some(0.30), Some(3.75)),
        ("claude-opus-4-5", 5.00, 25.00, Some(0.50), Some(6.25)),
        ("claude-sonnet-4-5", 3.00, 15.00, Some(0.30), Some(3.75)),
        ("claude-haiku-4-5", 1.00, 5.00, Some(0.10), Some(1.25)),
        ("claude-opus-4-1", 15.00, 75.00, Some(1.50), Some(18.75)),
        ("claude-opus-4", 15.00, 75.00, Some(1.50), Some(18.75)),
        ("claude-sonnet-4", 3.00, 15.00, Some(0.30), Some(3.75)),
        ("claude-3-7-sonnet", 3.00, 15.00, Some(0.30), Some(3.75)),
        ("claude-3-5-sonnet", 3.00, 15.00, Some(0.30), Some(3.75)),
        ("claude-3-5-haiku", 0.80, 4.00, Some(0.08), Some(1.00)),
        // Google Gemini
        ("gemini-2.5-pro", 1.25, 10.00, Some(0.125), None),
        ("gemini-2.5-flash", 0.30, 2.50, Some(0.03), None),
        ("gemini-2.5-flash-lite", 0.10, 0.40, Some(0.01), None),
        ("gemini-2.0-flash", 0.10, 0.40, Some(0.025), None),
        ("gemini-3-pro-preview", 2.00, 12.00, Some(0.20), None),
        ("gemini-3-flash-preview", 0.50, 3.00, Some(0.05), None),
        // DeepSeek
        ("deepseek-chat", 0.28, 0.42, Some(0.028), None),
        ("deepseek-reasoner", 0.28, 0.42, Some(0.028), None),
        ("deepseek-v3", 0.28, 0.42, Some(0.028), None),
        ("deepseek-r1", 0.55, 2.19, Some(0.14), None),
        // xAI Grok
        ("grok-4", 3.00, 15.00, Some(0.75), None),
        ("grok-3", 3.00, 15.00, Some(0.75), None),
        ("grok-3-mini", 0.30, 0.50, Some(0.075), None),
        // Qwen
        ("qwen3-max", 1.20, 6.00, Some(0.24), None),
        ("qwen-max", 1.60, 6.40, None, None),
        ("qwen-plus", 0.40, 1.20, None, None),
        ("qwen-turbo", 0.05, 0.20, None, None),
    ];
    TABLE
        .iter()
        .map(|&(model, input, output, cache_read, cache_write)| ReferenceRate {
            model: model.into(),
            input,
            output,
            cache_read,
            cache_write,
        })
        .collect()
}

fn validate_feed_url(raw: &str) -> Result<Url, ApiError> {
    let url = Url::parse(raw.trim()).map_err(|_| ApiError::bad("价目表地址格式无效"))?;
    let host = url
        .host_str()
        .ok_or_else(|| ApiError::bad("价目表地址缺少主机名"))?;
    let loopback = host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    match url.scheme() {
        "https" => {}
        "http" if loopback => {}
        _ => {
            return Err(ApiError::bad(
                "价目表地址必须使用 HTTPS（本机回环测试除外）",
            ));
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ApiError::bad("价目表地址不能包含账号密码"));
    }
    Ok(url)
}

async fn fetch_feed_json(url: Url) -> Result<Value, ApiError> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .user_agent(crate::fleet::UA_BROWSER)
        .build()
        .map_err(|_| ApiError::internal())?;
    let resp = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en;q=0.8")
        .send()
        .await
        .map_err(|_| ApiError::upstream("拉取远程价目表失败，请检查网络连接或地址"))?;
    if !resp.status().is_success() {
        return Err(ApiError::upstream("远程价目表返回非 200 状态码"));
    }
    if resp
        .content_length()
        .is_some_and(|n| n as usize > MAX_FEED_BYTES)
    {
        return Err(ApiError::bad("远程价目表体积超过 32MB 限制"));
    }
    let mut body = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| ApiError::upstream("读取远程价目表中断"))?;
        if body.len().saturating_add(chunk.len()) > MAX_FEED_BYTES {
            return Err(ApiError::bad("远程价目表体积超过 32MB 限制"));
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| ApiError::bad("远程价目表不是合法的 JSON"))
}

fn parse_per_token(v: Option<&Value>) -> Option<f64> {
    let n = match v? {
        Value::Number(num) => num.as_f64()?,
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    if !n.is_finite() || n < 0.0 || n > 1.0 {
        return None;
    }
    Some(n * 1_000_000.0)
}

fn parse_per_million(v: Option<&Value>) -> Option<f64> {
    let n = match v? {
        Value::Number(num) => num.as_f64()?,
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    if !n.is_finite() || n < 0.0 || n > 1_000_000.0 {
        return None;
    }
    Some(n)
}

fn native_models_dev_providers(model_lower: &str) -> &'static [&'static str] {
    if model_lower.starts_with("gpt-")
        || model_lower.starts_with("o1")
        || model_lower.starts_with("o3")
        || model_lower.starts_with("o4")
        || model_lower.starts_with("chatgpt-")
        || model_lower.starts_with("codex-")
    {
        &["openai"]
    } else if model_lower.starts_with("claude-") {
        &["anthropic"]
    } else if model_lower.starts_with("gemini-")
        || model_lower.starts_with("gemma-")
        || model_lower.starts_with("imagen-")
    {
        &["google"]
    } else if model_lower.starts_with("deepseek-") {
        &["deepseek"]
    } else if model_lower.starts_with("grok-") {
        &["xai"]
    } else if model_lower.starts_with("glm-") || model_lower.starts_with("chatglm") {
        &["zhipuai", "zai"]
    } else if model_lower.starts_with("qwen")
        || model_lower.starts_with("qwq")
        || model_lower.starts_with("qvq")
    {
        &["alibaba", "alibaba-cn"]
    } else if model_lower.starts_with("kimi-") || model_lower.starts_with("moonshot-") {
        &["moonshotai", "moonshotai-cn"]
    } else if model_lower.starts_with("minimax-") || model_lower.starts_with("abab") {
        &["minimax", "minimax-cn"]
    } else if model_lower.starts_with("mistral-")
        || model_lower.starts_with("codestral")
        || model_lower.starts_with("pixtral")
        || model_lower.starts_with("ministral")
    {
        &["mistral"]
    } else {
        &[]
    }
}

fn parse_models_dev(obj: &Map<String, Value>) -> Vec<ReferenceRate> {
    const MAJOR_PROVIDERS: &[&str] = &[
        "openrouter",
        "opencode",
        "azure",
        "amazon-bedrock",
        "google-vertex",
        "vercel",
    ];
    let mut ranked: Vec<((u8, usize), String, String, ReferenceRate)> = Vec::new();
    for (prov_id, prov_val) in obj {
        let Some(models) = prov_val.get("models").and_then(Value::as_object) else {
            continue;
        };
        let prov_lower = prov_id.to_ascii_lowercase();
        for (mid, item) in models {
            let Some(cost) = item.get("cost").and_then(Value::as_object) else {
                continue;
            };
            let (Some(input), Some(output)) = (
                parse_per_million(cost.get("input")),
                parse_per_million(cost.get("output")),
            ) else {
                continue;
            };
            if input == 0.0 && output == 0.0 {
                continue;
            }
            let raw_id = mid.trim();
            if raw_id.is_empty() {
                continue;
            }
            let base = raw_id
                .rsplit_once('/')
                .map(|(_, t)| t)
                .unwrap_or(raw_id)
                .to_ascii_lowercase();
            let natives = native_models_dev_providers(&base);
            let tier = if let Some(pos) = natives.iter().position(|&p| p == prov_lower) {
                (0u8, pos)
            } else if let Some(pos) = MAJOR_PROVIDERS.iter().position(|&p| p == prov_lower) {
                (1u8, pos)
            } else if !raw_id.contains('/') {
                (2u8, 0)
            } else {
                (3u8, 0)
            };
            let matched_from = if raw_id.contains('/') {
                format!("{prov_id}:{raw_id}")
            } else {
                format!("{prov_id}/{raw_id}")
            };
            ranked.push((
                tier,
                prov_lower.clone(),
                base,
                ReferenceRate {
                    model: matched_from,
                    input,
                    output,
                    cache_read: parse_per_million(cost.get("cache_read")),
                    cache_write: parse_per_million(cost.get("cache_write")),
                },
            ));
        }
    }
    ranked.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.3.model.cmp(&b.3.model))
    });
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for (_, _, base, rate) in ranked {
        if seen.insert(base) {
            out.push(rate);
        }
    }
    out
}

fn parse_feed(v: &Value) -> Result<Vec<ReferenceRate>, ApiError> {
    let mut out = Vec::new();
    if let Some(arr) = v.get("data").and_then(Value::as_array) {
        // OpenRouter `/api/v1/models` format
        for item in arr {
            let Some(id) = item.get("id").and_then(Value::as_str) else {
                continue;
            };
            let Some(pricing) = item.get("pricing").and_then(Value::as_object) else {
                continue;
            };
            let (Some(input), Some(output)) = (
                parse_per_token(pricing.get("prompt")),
                parse_per_token(pricing.get("completion")),
            ) else {
                continue;
            };
            if input == 0.0 && output == 0.0 {
                continue;
            }
            out.push(ReferenceRate {
                model: id.trim().to_owned(),
                input,
                output,
                cache_read: parse_per_token(pricing.get("input_cache_read")),
                cache_write: parse_per_token(pricing.get("input_cache_write")),
            });
        }
    } else if let Some(obj) = v.as_object() {
        let is_models_dev = obj
            .values()
            .take(24)
            .any(|val| val.get("models").and_then(Value::as_object).is_some());
        if is_models_dev {
            // anomalyco/models.dev (`https://models.dev/api.json`) provider -> models map
            out = parse_models_dev(obj);
        } else {
            // LiteLLM `model_prices_and_context_window.json` format
            for (id, item) in obj {
                if id == "sample_spec" {
                    continue;
                }
                let Some(map) = item.as_object() else {
                    continue;
                };
                let (Some(input), Some(output)) = (
                    parse_per_token(map.get("input_cost_per_token")),
                    parse_per_token(map.get("output_cost_per_token")),
                ) else {
                    continue;
                };
                if input == 0.0 && output == 0.0 {
                    continue;
                }
                out.push(ReferenceRate {
                    model: id.trim().to_owned(),
                    input,
                    output,
                    cache_read: parse_per_token(map.get("cache_read_input_token_cost")),
                    cache_write: parse_per_token(map.get("cache_creation_input_token_cost")),
                });
            }
        }
    } else {
        return Err(ApiError::bad(
            "无法识别的价目表格式，请使用 models.dev、OpenRouter 或 LiteLLM JSON",
        ));
    }
    if out.is_empty() {
        return Err(ApiError::bad("价目表中未解析到有效的模型价格"));
    }
    Ok(out)
}

fn strip_date_suffix(s: &str) -> &str {
    // Strip `-YYYYMMDD` (8 digits) or `-YYYY-MM-DD` (10 chars) suffixes.
    if let Some((head, tail)) = s.rsplit_once('-')
        && tail.len() == 8
        && tail.bytes().all(|b| b.is_ascii_digit())
    {
        return head;
    }
    if s.len() > 11 {
        let tail = &s[s.len() - 11..];
        let b = tail.as_bytes();
        if b[0] == b'-'
            && b[5] == b'-'
            && b[8] == b'-'
            && b[1..5].iter().all(u8::is_ascii_digit)
            && b[6..8].iter().all(u8::is_ascii_digit)
            && b[9..11].iter().all(u8::is_ascii_digit)
        {
            return &s[..s.len() - 11];
        }
    }
    s
}

pub(super) fn lookup_variants(model: &str) -> Vec<String> {
    let mut keys = Vec::new();
    let mut push = |s: String| {
        if !s.is_empty() && !keys.contains(&s) {
            keys.push(s);
        }
    };
    let lower = model.trim().to_ascii_lowercase();
    push(lower.clone());
    let no_vendor = lower
        .rsplit_once('/')
        .map(|(_, tail)| tail.to_owned())
        .unwrap_or_else(|| lower.clone());
    push(no_vendor.clone());
    let no_date = strip_date_suffix(&no_vendor).to_owned();
    push(no_date.clone());
    // Support dot/dash version spellings (e.g. claude-sonnet-4.6 <-> claude-sonnet-4-6)
    if no_date.contains('.') {
        push(no_date.replace('.', "-"));
    }
    if no_date.starts_with("claude-") {
        let dotted = no_date.replace("-4-6", "-4.6").replace("-4-5", "-4.5").replace("-4-1", "-4.1").replace("-3-7", "-3.7").replace("-3-5", "-3.5");
        push(dotted);
    }
    keys
}

fn build_index(rates: &[ReferenceRate]) -> HashMap<String, usize> {
    let mut index = HashMap::with_capacity(rates.len() * 3);
    for (i, r) in rates.iter().enumerate() {
        let lower = r.model.to_ascii_lowercase();
        index.entry(lower.clone()).or_insert(i);
        // Prefer exact unprefixed model IDs over vendor-prefixed ones when colliding.
        if !lower.contains('/') {
            index.insert(lower.clone(), i);
        }
        for key in lookup_variants(&r.model) {
            index.entry(key).or_insert(i);
        }
    }
    index
}

async fn active_catalog_models(s: &AppState) -> Result<BTreeSet<String>, ApiError> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT models,options FROM upstreams WHERE enabled=TRUE")
            .fetch_all(&s.db)
            .await?;
    let mut out = BTreeSet::new();
    for (models_raw, opts_raw) in rows {
        let models: Vec<String> = serde_json::from_str(&models_raw).unwrap_or_default();
        for m in models {
            if !m.trim().is_empty() {
                out.insert(m);
            }
        }
        if let Ok(opts) = crate::fleet::Options::parse(&opts_raw) {
            for alias in opts.aliases.keys() {
                if !alias.trim().is_empty() {
                    out.insert(alias.clone());
                }
            }
        }
    }
    Ok(out)
}

pub(super) async fn sync_prices(
    State(s): State<AppState>,
    Json(req): Json<SyncRequest>,
) -> Result<Json<Value>, ApiError> {
    if !matches!(req.scope.as_str(), "active" | "all") {
        return Err(ApiError::bad("scope 必须为 active 或 all"));
    }
    let rates = match req.source.as_str() {
        "models_dev" | "models.dev" => {
            parse_feed(&fetch_feed_json(validate_feed_url(MODELS_DEV_URL)?).await?)?
        }
        "builtin" => builtin_catalog(),
        "openrouter" => parse_feed(&fetch_feed_json(validate_feed_url(OPENROUTER_URL)?).await?)?,
        "litellm" => parse_feed(&fetch_feed_json(validate_feed_url(LITELLM_URL)?).await?)?,
        "url" => {
            let raw = req
                .url
                .as_deref()
                .ok_or_else(|| ApiError::bad("自定义来源必须填写价目表 URL"))?;
            parse_feed(&fetch_feed_json(validate_feed_url(raw)?).await?)?
        }
        _ => {
            return Err(ApiError::bad(
                "source 必须为 models_dev、builtin、openrouter、litellm 或 url",
            ));
        }
    };

    let existing_rows: Vec<(String, String)> =
        sqlx::query_as("SELECT model,price FROM meter_prices")
            .fetch_all(&s.db)
            .await?;
    let mut existing = HashMap::with_capacity(existing_rows.len());
    for (model, raw) in existing_rows {
        if let Ok(p) = serde_json::from_str::<Price>(&raw) {
            existing.insert(model, p);
        }
    }

    let mut targets: BTreeMap<String, &ReferenceRate> = BTreeMap::new();
    let active_count;
    if req.scope == "active" {
        let active = active_catalog_models(&s).await?;
        active_count = active.len();
        let index = build_index(&rates);
        for model in active {
            if let Some(rate) = lookup_variants(&model)
                .into_iter()
                .find_map(|k| index.get(&k).copied())
                .map(|idx| &rates[idx])
            {
                targets.insert(model, rate);
            }
        }
    } else {
        active_count = rates.len();
        for rate in &rates {
            let name = rate
                .model
                .rsplit_once('/')
                .map(|(_, t)| t.to_owned())
                .unwrap_or_else(|| rate.model.clone());
            targets.entry(name).or_insert(rate);
        }
    }

    let mut inserted = 0usize;
    let mut updated = 0usize;
    let mut skipped = 0usize;
    let mut items = Vec::new();
    let mut writes: Vec<Price> = Vec::new();

    for (model, rate) in &targets {
        let prev = existing.get(model);
        let sale_multiplier = prev.map_or(1.0, |p| p.sale_multiplier);
        let Some(price) = rate.to_price(model.clone(), sale_multiplier) else {
            skipped += 1;
            continue;
        };
        let action = if prev.is_some() {
            if !req.overwrite {
                skipped += 1;
                "skipped"
            } else {
                updated += 1;
                writes.push(price.clone());
                "updated"
            }
        } else {
            inserted += 1;
            writes.push(price.clone());
            "inserted"
        };
        if items.len() < 200 {
            items.push(SyncItem {
                model: model.clone(),
                matched_from: rate.model.clone(),
                action,
                input: price.input,
                output: price.output,
                cache_read: price.cache_read,
                cache_write: price.cache_write,
            });
        }
    }

    if !req.dry_run && !writes.is_empty() {
        let at = now();
        let mut tx = crate::db::write(&s.db).await?;
        for price in writes {
            let raw = serde_json::to_string(&price).map_err(|_| ApiError::internal())?;
            sqlx::query(
                "INSERT INTO meter_prices(model,price,updated_at) VALUES($1,$2,$3)
                ON CONFLICT(model) DO UPDATE SET price=excluded.price,updated_at=excluded.updated_at",
            )
            .bind(&price.model)
            .bind(raw)
            .bind(at)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
    }

    Ok(Json(json!({
        "source": req.source,
        "scope": req.scope,
        "dry_run": req.dry_run,
        "active_models": active_count,
        "matched": targets.len(),
        "inserted": inserted,
        "updated": updated,
        "skipped": skipped,
        "items": items
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_openrouter_and_litellm_and_matches_dated_models() {
        let or = json!({
            "data": [
                {
                    "id": "anthropic/claude-sonnet-4.5",
                    "pricing": {
                        "prompt": "0.000003",
                        "completion": "0.000015",
                        "input_cache_read": "0.0000003",
                        "input_cache_write": "0.00000375"
                    }
                }
            ]
        });
        let rates = parse_feed(&or).unwrap();
        assert_eq!(rates.len(), 1);
        assert!((rates[0].input - 3.0).abs() < 1e-6);
        assert!((rates[0].output - 15.0).abs() < 1e-6);
        let idx = build_index(&rates);
        assert!(
            lookup_variants("claude-sonnet-4-5-20250929")
                .iter()
                .any(|k| idx.contains_key(k))
        );

        let ll = json!({
            "sample_spec": {},
            "gpt-4o": {
                "input_cost_per_token": 0.0000025,
                "output_cost_per_token": 0.00001,
                "cache_read_input_token_cost": 0.00000125
            }
        });
        let ll_rates = parse_feed(&ll).unwrap();
        assert_eq!(ll_rates.len(), 1);
        assert!((ll_rates[0].input - 2.5).abs() < 1e-6);
        assert!((ll_rates[0].cache_read.unwrap() - 1.25).abs() < 1e-6);
    }

    #[test]
    fn parses_models_dev_with_native_provider_priority() {
        let md = json!({
            "reseller-x": {
                "id": "reseller-x",
                "models": {
                    "openai/gpt-6.3-astra": {
                        "cost": { "input": 12.0, "output": 60.0 }
                    },
                    "glm-5.3-flash": {
                        "cost": { "input": 0.9, "output": 2.0 }
                    }
                }
            },
            "alibaba-cn": {
                "id": "alibaba-cn",
                "models": {
                    "ZHIPU/GLM-5.3-Flash": {
                        "cost": { "input": 0.25, "output": 0.9 }
                    }
                }
            },
            "openai": {
                "id": "openai",
                "models": {
                    "gpt-6.3-astra": {
                        "cost": { "input": 8.0, "output": 40.0, "cache_read": 0.4, "cache_write": 10.0 }
                    },
                    "free-model": {
                        "cost": { "input": 0.0, "output": 0.0 }
                    }
                }
            },
            "zhipuai": {
                "id": "zhipuai",
                "models": {
                    "glm-5.3-flash": {
                        "cost": { "input": 0.12, "output": 0.42, "cache_read": 0.03 }
                    }
                }
            }
        });
        let rates = parse_feed(&md).unwrap();
        assert_eq!(rates.len(), 2);
        let idx = build_index(&rates);
        let gpt = &rates[idx["gpt-6.3-astra"]];
        assert_eq!(gpt.model, "openai/gpt-6.3-astra");
        assert!((gpt.input - 8.0).abs() < 1e-6);
        assert!((gpt.output - 40.0).abs() < 1e-6);
        assert!((gpt.cache_read.unwrap() - 0.4).abs() < 1e-6);
        assert!((gpt.cache_write.unwrap() - 10.0).abs() < 1e-6);

        let glm = &rates[idx["glm-5.3-flash"]];
        assert_eq!(glm.model, "zhipuai/glm-5.3-flash");
        assert!((glm.input - 0.12).abs() < 1e-6);
    }
}
