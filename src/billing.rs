//! Per-key relay balances and rate metadata. Only an explicit current multiplier
//! can price a request. A group price or past charge is for display only.
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize, de::IgnoredAny};
use serde_json::value::RawValue;
use std::{collections::HashMap, time::Duration};
use tokio::time::timeout;

const MAX_BYTES: usize = 1 << 20;
const INVALID: &str = "invalid_response";
const CREDENTIALS: &str = "invalid_credentials";

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub(crate) struct Quote {
    pub balance: Option<f64>,
    pub currency: String,
    pub group_name: Option<String>,
    pub group_ratio: Option<f64>,
    pub effective_ratio: Option<f64>,
    pub source: String,
}

fn transport_error(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else {
        "transport_error"
    }
}

// The gateway's client disables redirects and cookies. Never use upstream
// messages, response bodies or reqwest's URL-bearing errors as diagnostics.
async fn read(client: &Client, url: String, key: Option<&str>) -> Result<Vec<u8>, &'static str> {
    let mut request = client.get(url).header("accept", "application/json");
    if let Some(key) = key {
        request = request.bearer_auth(key);
    }
    let mut response = request.send().await.map_err(transport_error)?;
    match response.status() {
        StatusCode::OK => {}
        StatusCode::UNAUTHORIZED if key.is_some() => return Err(CREDENTIALS),
        _ => return Err("upstream_error"),
    }
    if response
        .content_length()
        .is_some_and(|n| n > MAX_BYTES as u64)
    {
        return Err("response_too_large");
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        if chunk.len() > MAX_BYTES - body.len() {
            return Err("response_too_large");
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn object<'a, T: Deserialize<'a>>(body: &'a [u8]) -> Result<T, &'static str> {
    if !body.trim_ascii_start().starts_with(b"{") {
        return Err(INVALID);
    }
    serde_json::from_slice(body).map_err(|_| INVALID)
}

// Keep the JSON spelling until after validation. Rounding 1e-700 to zero
// would incorrectly make an expensive route look free.
fn ratio(value: &RawValue) -> Option<f64> {
    let raw = value.get();
    let s = raw
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(raw);
    let n = s.parse::<serde_json::Number>().ok()?.as_f64()?;
    let mantissa = s.split(['e', 'E']).next()?;
    if n < 0.0 || !n.is_finite() || (n == 0.0 && mantissa.bytes().any(|b| matches!(b, b'1'..=b'9')))
    {
        return None;
    }
    Some(n)
}

fn group_name(label: &str, key: &str) -> Option<String> {
    let name = label.trim();
    let secret = key.strip_prefix("sk-").unwrap_or(key);
    if name.is_empty()
        || name.len() > 256
        || name.chars().any(char::is_control)
        || name.to_ascii_lowercase().starts_with("sk-")
        || name.contains("://")
        || (!secret.is_empty() && name.contains(secret))
    {
        return None;
    }
    Some(name.to_owned())
}

// Some relays add group and rate fields to usage. Decode these separately
// so a broken optional field cannot make a valid balance disappear.
fn usage_rates(body: &[u8], key: &str, subscription: bool) -> Quote {
    #[derive(Default, Deserialize)]
    #[serde(default)]
    struct Rates {
        group_name: Option<String>,
        token_group: Option<String>,
        group: Box<RawValue>,
        group_ratio: Box<RawValue>,
        group_rate_multiplier: Box<RawValue>,
        effective_rate_multiplier: Box<RawValue>,
        #[serde(rename = "planName")]
        plan_name: Option<String>,
    }
    #[derive(Default, Deserialize)]
    #[serde(default)]
    struct Group {
        name: Option<String>,
        rate_multiplier: Box<RawValue>,
    }

    let rates: Rates = object(body).unwrap_or_default();
    let group = rates.group.get();
    let nested: Group = object(group.as_bytes()).unwrap_or_default();
    let labels = [
        rates.group_name,
        rates.token_group,
        serde_json::from_str(group).ok(),
        nested.name,
        rates.plan_name.filter(|_| subscription),
    ];
    let mut quote = Quote {
        group_name: labels
            .into_iter()
            .flatten()
            .find_map(|name| group_name(&name, key)),
        group_ratio: ratio(&rates.group_ratio)
            .or_else(|| ratio(&rates.group_rate_multiplier))
            .or_else(|| ratio(&nested.rate_multiplier)),
        effective_ratio: ratio(&rates.effective_rate_multiplier),
        ..Quote::default()
    };
    if quote.group_name.is_some() || quote.group_ratio.is_some() || quote.effective_ratio.is_some()
    {
        quote.source = "usage".into();
    }
    quote
}

fn sub2api(body: &[u8], key: &str) -> Result<Quote, &'static str> {
    #[derive(Deserialize)]
    struct Subscription {
        daily_limit_usd: Option<f64>,
        weekly_limit_usd: Option<f64>,
        monthly_limit_usd: Option<f64>,
    }
    #[derive(Deserialize)]
    struct Quota {
        remaining: Option<f64>,
    }
    #[derive(Deserialize)]
    struct Usage {
        #[serde(rename = "isValid")]
        valid: Option<bool>,
        status: Option<String>,
        unit: Option<String>,
        remaining: Option<f64>,
        balance: Option<f64>,
        quota: Option<Quota>,
        subscription: Option<Subscription>,
        error: Option<IgnoredAny>,
    }
    let data: Usage = object(body)?;
    if data.valid == Some(false) || data.status.as_deref() == Some("expired") {
        return Err(CREDENTIALS);
    }
    if data.error.is_some() || !matches!(data.unit.as_deref(), None | Some("" | "USD")) {
        return Err(INVALID);
    }
    let mut balance = data
        .remaining
        .or_else(|| data.quota.and_then(|q| q.remaining))
        .or(data.balance);
    if data.valid.is_none() && balance.is_none() {
        return Err(INVALID);
    }
    // A negative wallet is real debt. Only uncapped subscriptions use -1 as a sentinel.
    if data.remaining == Some(-1.0)
        && data.subscription.as_ref().is_some_and(|s| {
            [s.daily_limit_usd, s.weekly_limit_usd, s.monthly_limit_usd]
                .into_iter()
                .flatten()
                .all(|limit| limit <= 0.0)
        })
    {
        balance = None;
    }
    Ok(Quote {
        balance,
        currency: "USD".into(),
        ..usage_rates(body, key, data.subscription.is_some())
    })
}

fn apply_billing(quote: &mut Quote, body: &[u8], key: &str) {
    #[derive(Deserialize)]
    struct Bill {
        object: String,
        schema_version: u32,
        billing_scope: String,
        group_name: Option<String>,
        #[serde(default)]
        group_rate_multiplier: Box<RawValue>,
        #[serde(default)]
        effective_rate_multiplier: Box<RawValue>,
        error: Option<IgnoredAny>,
    }
    let Ok(bill) = object::<Bill>(body) else {
        return;
    };
    if bill.object != "sub2api.key_billing"
        || bill.schema_version != 1
        || bill.billing_scope != "token"
        || bill.error.is_some()
    {
        return;
    }
    let group = ratio(&bill.group_rate_multiplier);
    let effective = ratio(&bill.effective_rate_multiplier);
    if group.is_none() && effective.is_none() {
        return;
    }
    if let Some(name) = bill.group_name.and_then(|name| group_name(&name, key)) {
        quote.group_name = Some(name);
    }
    quote.group_ratio = group;
    quote.effective_ratio = effective;
    quote.source = "billing".into();
}

fn newapi(body: &[u8], key: &str) -> Result<Quote, &'static str> {
    #[derive(Deserialize)]
    struct Envelope {
        code: Option<bool>,
        success: Option<bool>,
        data: Box<RawValue>,
        error: Option<IgnoredAny>,
    }
    #[derive(Deserialize)]
    struct Wallet {
        total_available: Option<f64>,
    }
    #[derive(Deserialize)]
    struct Usage {
        total_available: Option<f64>,
        unlimited_quota: Option<bool>,
        user_quota: Option<Wallet>,
        expires_at: Option<i64>,
        error: Option<IgnoredAny>,
    }
    let envelope: Envelope = object(body)?;
    let flags = [envelope.code, envelope.success];
    if envelope.error.is_some() || flags.contains(&Some(false)) || !flags.contains(&Some(true)) {
        return Err(INVALID);
    }
    let raw = envelope.data.get().as_bytes();
    let data: Usage = object(raw)?;
    if data.expires_at.is_some_and(|t| t > 0 && t <= crate::now()) {
        return Err(CREDENTIALS);
    }
    if data.error.is_some() {
        return Err(INVALID);
    }
    // A key limit and the owner's wallet are independent caps. New API's
    // site-specific quota units cannot be converted to USD here.
    let wallet = data.user_quota.and_then(|q| q.total_available);
    let limit = data
        .total_available
        .filter(|_| data.unlimited_quota != Some(true));
    let balance = match (wallet, limit) {
        (Some(a), Some(b)) => Some(a.min(b)),
        _ => wallet.or(limit),
    };
    Ok(Quote {
        balance,
        currency: "QUOTA".into(),
        ..usage_rates(raw, key, false)
    })
}

fn apply_history(quote: &mut Quote, body: &[u8], key: &str) {
    #[derive(Deserialize)]
    struct Log {
        success: bool,
        data: Vec<Charge>,
    }
    #[derive(Deserialize)]
    struct Charge {
        #[serde(rename = "type")]
        kind: u32,
        #[serde(default)]
        created_at: i64,
        group: Option<String>,
        #[serde(default)]
        other: Box<RawValue>,
    }
    #[derive(Deserialize)]
    struct Other {
        group_ratio: Box<RawValue>,
    }
    let Ok(log) = object::<Log>(body) else { return };
    if !log.success {
        return;
    }
    let Some(row) = log
        .data
        .into_iter()
        .filter(|r| r.kind == 2)
        .max_by_key(|r| r.created_at)
    else {
        return;
    };
    // New API serializes "other" as a JSON string. Compatible sites may inline it.
    let raw = row.other.get();
    let text = serde_json::from_str::<String>(raw).ok();
    let other = object::<Other>(text.as_deref().unwrap_or(raw).as_bytes()).ok();
    quote.group_name = row.group.and_then(|name| group_name(&name, key));
    quote.group_ratio = other.and_then(|o| ratio(&o.group_ratio));
    if quote.group_name.is_some() || quote.group_ratio.is_some() {
        quote.source = "log".into();
    }
}

async fn newapi_rates(client: &Client, root: &str, key: &str, quote: &mut Quote) {
    #[derive(Deserialize)]
    struct Pricing {
        success: bool,
        group_ratio: HashMap<String, Box<RawValue>>,
    }
    if quote.group_ratio.is_some() || quote.effective_ratio.is_some() {
        return;
    }
    if quote.group_name.is_none() {
        let Ok(log) = read(client, format!("{root}/api/log/token"), Some(key)).await else {
            return;
        };
        apply_history(quote, &log, key);
    }
    let Some(group) = &quote.group_name else {
        return;
    };
    if quote.group_ratio.is_some() || group == "auto" {
        return;
    }
    let Ok(body) = read(client, format!("{root}/api/pricing"), None).await else {
        return;
    };
    let Ok(prices) = object::<Pricing>(&body) else {
        return;
    };
    if prices.success
        && let Some(price) = prices.group_ratio.get(group).and_then(|v| ratio(v))
    {
        quote.group_ratio = Some(price);
        quote.source = if quote.source == "log" {
            "pricing_log"
        } else {
            "pricing"
        }
        .into();
    }
}

pub(crate) async fn fetch(
    client: &Client,
    base: &str,
    key: &str,
    provider: &str,
) -> Result<Quote, &'static str> {
    let root = base.strip_suffix("/v1").ok_or("invalid_base")?;
    if key.is_empty() || key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("client_error");
    }
    let url = match provider {
        "sub2api" => format!("{base}/usage"),
        "newapi" => format!("{root}/api/usage/token/"),
        _ => return Err("unsupported_provider"),
    };
    let body = timeout(Duration::from_secs(11), read(client, url, Some(key)))
        .await
        .map_err(|_| "timeout")??;
    let mut quote = if provider == "sub2api" {
        sub2api(&body, key)?
    } else {
        newapi(&body, key)?
    };

    // Metadata is optional. Keep the balance even if billing or history is
    // unsupported, requires other credentials or exceeds its separate budget.
    let _ = timeout(Duration::from_secs(4), async {
        if provider == "sub2api" {
            let url = format!("{base}/sub2api/billing?include=group");
            if let Ok(bill) = read(client, url, Some(key)).await {
                apply_billing(&mut quote, &bill, key);
            }
        } else {
            newapi_rates(client, root, key, &mut quote).await;
        }
    })
    .await;
    Ok(quote)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, extract::Request, http::header};
    use std::sync::{Arc, Mutex};

    const KEY: &str = "sk-local-secret";
    const SUB_USAGE: &str = "/relay/v1/usage";
    const BILL: &str = "/relay/v1/sub2api/billing?include=group";
    const NEW_USAGE: &str = "/relay/api/usage/token/";
    const LOG: &str = "/relay/api/log/token";
    const PRICING: &str = "/relay/api/pricing";

    async fn simulate(app: Router, provider: &str) -> Result<Quote, &'static str> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/relay/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let result = fetch(&client, &base, KEY, provider).await;
        server.abort();
        result
    }

    async fn probe(provider: &str, steps: &[(&str, u16, &str)]) -> Result<Quote, &'static str> {
        let replies: Vec<_> = steps
            .iter()
            .map(|(_, status, body)| (StatusCode::from_u16(*status).unwrap(), body.to_string()))
            .collect();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        let app = Router::new().fallback(move |request: Request| {
            let mut seen = seen.lock().unwrap();
            let path = request.uri().to_string();
            let auth = request.headers().get(header::AUTHORIZATION);
            let expected = if path == PRICING {
                None
            } else {
                Some("Bearer sk-local-secret")
            };
            let valid = request.method() == "GET"
                && auth.map(|v| v.to_str().unwrap()) == expected
                && !request.headers().contains_key(header::COOKIE);
            let reply = replies
                .get(seen.len())
                .cloned()
                .unwrap_or((StatusCode::NOT_FOUND, String::new()));
            seen.push((path, valid));
            async move { (reply.0, [(header::LOCATION, "/redirect")], reply.1) }
        });
        let result = simulate(app, provider).await;
        assert_eq!(
            *requests.lock().unwrap(),
            steps
                .iter()
                .map(|(path, _, _)| (path.to_string(), true))
                .collect::<Vec<_>>()
        );
        result
    }

    #[test]
    fn balances_keep_unknown_unlimited_and_zero_distinct() {
        for (body, expected) in [
            (r#"{"remaining":0,"balance":25}"#, Some(0.)),
            (r#"{"quota":{"remaining":6.25},"balance":50}"#, Some(6.25)),
            (r#"{"balance":-1}"#, Some(-1.)),
            (
                r#"{"remaining":-1,"subscription":{"daily_limit_usd":10}}"#,
                Some(-1.),
            ),
            (
                r#"{"remaining":-1,"subscription":{"daily_limit_usd":null}}"#,
                None,
            ),
            (r#"{"isValid":true,"rate_limits":[{"remaining":0}]}"#, None),
        ] {
            let quote = sub2api(body.as_bytes(), KEY).unwrap();
            assert_eq!(quote.balance, expected);
            assert_eq!(quote.currency, "USD");
        }
        for (data, expected) in [
            (
                r#"{"total_available":10,"user_quota":{"total_available":2}}"#,
                Some(2.),
            ),
            (
                r#"{"total_available":0,"user_quota":{"total_available":5}}"#,
                Some(0.),
            ),
            (
                r#"{"total_available":0,"unlimited_quota":true,"user_quota":{"total_available":5}}"#,
                Some(5.),
            ),
            (r#"{"total_available":0,"unlimited_quota":true}"#, None),
            (r#"{"total_available":null}"#, None),
        ] {
            let body = format!(r#"{{"code":true,"data":{data}}}"#);
            let quote = newapi(body.as_bytes(), KEY).unwrap();
            assert_eq!(quote.balance, expected);
            assert_eq!(quote.currency, "QUOTA");
        }
    }

    #[tokio::test]
    async fn current_per_key_bill_is_authoritative_even_at_zero() {
        let quote = probe("sub2api", &[
            (SUB_USAGE, 200, r#"{"balance":7.5,"unit":"USD","group":"other","effective_rate_multiplier":3}"#),
            (BILL, 200, r#"{"object":"sub2api.key_billing","schema_version":1,"billing_scope":"token","group_name":" Team ","group_rate_multiplier":"0.75","effective_rate_multiplier":0,"group_description":"sk-local-secret"}"#),
        ]).await.unwrap();
        assert_eq!(
            quote,
            Quote {
                balance: Some(7.5),
                currency: "USD".into(),
                group_name: Some("Team".into()),
                group_ratio: Some(0.75),
                effective_ratio: Some(0.),
                source: "billing".into(),
            }
        );
    }

    #[tokio::test]
    async fn optional_billing_failure_preserves_usage() {
        for (status, body) in [
            (401, "expired"),
            (302, "redirect"),
            (
                200,
                r#"{"object":"sub2api.key_billing","schema_version":1,"billing_scope":"image","effective_rate_multiplier":0}"#,
            ),
            (
                200,
                r#"{"object":"sub2api.key_billing","schema_version":2,"billing_scope":"token","effective_rate_multiplier":0}"#,
            ),
            (
                200,
                r#"{"object":"sub2api.key_billing","schema_version":1,"billing_scope":"token","effective_rate_multiplier":1e-700}"#,
            ),
        ] {
            let quote = probe("sub2api", &[
                (SUB_USAGE, 200, r#"{"remaining":6,"planName":"Team","subscription":{},"effective_rate_multiplier":"0.6"}"#),
                (BILL, status, body),
            ]).await.unwrap();
            assert_eq!(quote.balance, Some(6.));
            assert_eq!(quote.group_name.as_deref(), Some("Team"));
            assert_eq!(quote.effective_ratio, Some(0.6));
            assert_eq!(quote.source, "usage");
        }
    }

    #[tokio::test]
    async fn explicit_newapi_usage_avoids_log_and_price_lookup() {
        let quote = probe("newapi", &[
            (NEW_USAGE, 200, r#"{"success":true,"data":{"total_available":50,"group":{"name":"direct","rate_multiplier":"0.50"},"effective_rate_multiplier":"0","token_id":2}}"#),
        ]).await.unwrap();
        assert_eq!(
            quote,
            Quote {
                balance: Some(50.),
                currency: "QUOTA".into(),
                group_name: Some("direct".into()),
                group_ratio: Some(0.5),
                effective_ratio: Some(0.),
                source: "usage".into(),
            }
        );
        let auto = probe(
            "newapi",
            &[(
                NEW_USAGE,
                200,
                r#"{"success":true,"data":{"group_name":"","token_group":"auto"}}"#,
            )],
        )
        .await
        .unwrap();
        assert_eq!(auto.group_name.as_deref(), Some("auto"));
        assert!(auto.effective_ratio.is_none() && auto.group_ratio.is_none());
    }

    #[tokio::test]
    async fn only_the_latest_consumption_record_is_displayed() {
        let quote = probe("newapi", &[
            (NEW_USAGE, 200, r#"{"code":true,"data":{"total_available":3,"name":"token title"}}"#),
            (LOG, 200, r#"{"success":true,"data":[
                {"type":2,"created_at":10,"group":"latest","other":"{\"group_ratio\":0.6,\"effective_rate_multiplier\":0}","content":"sk-local-secret"},
                {"type":2,"created_at":8,"group":"old","other":{"group_ratio":7}},
                {"type":5,"created_at":15,"group":"error","other":{"group_ratio":2}}
            ]}"#),
        ]).await.unwrap();
        assert_eq!(
            quote,
            Quote {
                balance: Some(3.),
                currency: "QUOTA".into(),
                group_name: Some("latest".into()),
                group_ratio: Some(0.6),
                effective_ratio: None,
                source: "log".into(),
            }
        );
        let mut historical = Quote::default();
        apply_history(
            &mut historical,
            br#"{"success":true,"data":[{"type":2,"other":{"group_ratio":0}}]}"#,
            KEY,
        );
        assert_eq!(historical.group_ratio, Some(0.));
        assert_eq!(historical.effective_ratio, None);
    }

    #[tokio::test]
    async fn public_prices_are_anonymous_and_never_effective() {
        let price = (
            PRICING,
            200,
            r#"{"success":true,"group_ratio":{"team":"0.4"},"effective_rate_multiplier":0}"#,
        );
        let direct = probe(
            "newapi",
            &[
                (
                    NEW_USAGE,
                    200,
                    r#"{"code":true,"data":{"group_name":"team"}}"#,
                ),
                price,
            ],
        )
        .await
        .unwrap();
        let history = probe(
            "newapi",
            &[
                (
                    NEW_USAGE,
                    200,
                    r#"{"code":true,"data":{"unlimited_quota":true}}"#,
                ),
                (
                    LOG,
                    200,
                    r#"{"success":true,"data":[{"type":2,"group":"team"}]}"#,
                ),
                price,
            ],
        )
        .await
        .unwrap();
        assert_eq!(direct.source, "pricing");
        assert_eq!(history.source, "pricing_log");
        for quote in [direct, history] {
            assert_eq!(quote.group_ratio, Some(0.4));
            assert_eq!(quote.effective_ratio, None);
        }
    }

    #[test]
    fn malformed_or_sensitive_metadata_cannot_leak_or_become_free() {
        for text in [
            "null",
            "false",
            "1e-700",
            "1e700",
            "-1",
            r#""0.1x""#,
            r#""NaN""#,
            r#""1e-800""#,
        ] {
            let raw = serde_json::from_str::<&RawValue>(text).unwrap();
            assert_eq!(ratio(raw), None);
        }
        for name in [
            "echo local-secret",
            "sk-other",
            "bad\nname",
            "https://relay.invalid/v1",
        ] {
            assert_eq!(group_name(name, KEY), None);
        }
        assert_eq!(
            sub2api(br#"{"remaining":7,"planName":"wallet"}"#, KEY)
                .unwrap()
                .group_name,
            None
        );
    }

    #[tokio::test]
    async fn missing_or_unreliable_history_keeps_balance_private() {
        for (status, body) in [
            (401, "sk-local-secret"),
            (
                200,
                r#"{"success":true,"data":[{"type":2,"group":"echo local-secret","content":"private","other":{"group_ratio":"bad"}}]}"#,
            ),
        ] {
            let quote = probe(
                "newapi",
                &[
                    (
                        NEW_USAGE,
                        200,
                        r#"{"code":true,"data":{"total_available":0}}"#,
                    ),
                    (LOG, status, body),
                ],
            )
            .await
            .unwrap();
            assert_eq!(
                quote,
                Quote {
                    balance: Some(0.0),
                    currency: "QUOTA".into(),
                    ..Quote::default()
                }
            );
        }
    }

    #[tokio::test]
    async fn streamed_bodies_are_limited_without_content_length() {
        use axum::body::Body;
        use futures_util::stream;
        use std::convert::Infallible;
        let app = Router::new().fallback(|| async {
            Body::from_stream(stream::iter([
                Ok::<_, Infallible>(" ".repeat(MAX_BYTES)),
                Ok(r#"{"balance":7}"#.to_string()),
            ]))
        });
        assert_eq!(simulate(app, "sub2api").await, Err("response_too_large"));
    }

    #[tokio::test]
    async fn credential_rejection_is_distinct_from_unreadable_usage() {
        assert_eq!(probe("other", &[]).await, Err("unsupported_provider"));
        for (provider, path, status, body, error) in [
            ("sub2api", SUB_USAGE, 401, "sk-local-secret", CREDENTIALS),
            (
                "sub2api",
                SUB_USAGE,
                200,
                r#"{"isValid":false,"remaining":20}"#,
                CREDENTIALS,
            ),
            (
                "sub2api",
                SUB_USAGE,
                200,
                r#"{"status":"expired","remaining":20}"#,
                CREDENTIALS,
            ),
            (
                "sub2api",
                SUB_USAGE,
                200,
                r#"{"unit":"CNY","remaining":20}"#,
                INVALID,
            ),
            (
                "sub2api",
                SUB_USAGE,
                200,
                r#"{"error":"sk-local-secret"}"#,
                INVALID,
            ),
            (
                "newapi",
                NEW_USAGE,
                200,
                r#"{"success":true,"data":{"expires_at":1}}"#,
                CREDENTIALS,
            ),
            (
                "newapi",
                NEW_USAGE,
                200,
                r#"{"success":false,"code":true,"data":{"total_available":5}}"#,
                INVALID,
            ),
            (
                "newapi",
                NEW_USAGE,
                200,
                r#"{"code":true,"data":{"total_available":"sk-local-secret"}}"#,
                INVALID,
            ),
            ("newapi", NEW_USAGE, 302, "redirect", "upstream_error"),
            (
                "newapi",
                NEW_USAGE,
                500,
                "sk-local-secret",
                "upstream_error",
            ),
            ("newapi", NEW_USAGE, 200, "sk-local-secret", INVALID),
        ] {
            assert_eq!(probe(provider, &[(path, status, body)]).await, Err(error));
        }
        let oversized = "x".repeat(MAX_BYTES + 1);
        assert_eq!(
            probe("newapi", &[(NEW_USAGE, 200, &oversized)]).await,
            Err("response_too_large")
        );
    }
}
