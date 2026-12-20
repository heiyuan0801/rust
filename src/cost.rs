//! Buy prices use the upstream's real model name. A downstream alias keeps its
//! own sale price. All routing estimates and settlement share fixed-point math.
mod sync;
use crate::{ApiError, AppState, Policy, Strategy, meter::price::Price, now};
use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

type Reply = Result<Json<Value>, ApiError>;
pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/procurement", get(list).put(save).delete(remove))
        .route("/procurement/sync-prices", post(sync::sync_prices))
        .route("/image-policies", get(images).put(save_images))
}
#[derive(Clone, Copy, Debug)]
pub(crate) struct Estimate {
    pub input: i64,
    pub output: i64,
    pub units: i64,
    pub image: bool,
}
impl Default for Estimate {
    fn default() -> Self {
        Self {
            input: 1000,
            output: 1024,
            units: 1,
            image: false,
        }
    }
}
impl Estimate {
    // Payload bytes are only a preflight approximation. Do not decode a second
    // copy of inline images and do not use this heuristic during settlement.
    pub(crate) fn request(body: &Value, len: usize, image: bool) -> Self {
        let generation = body
            .get("generationConfig")
            .or_else(|| body.get("generation_config"))
            .unwrap_or(&Value::Null);
        let n = body
            .get("n")
            .or_else(|| generation.get("candidateCount"))
            .or_else(|| generation.get("candidate_count"))
            .and_then(Value::as_i64)
            .unwrap_or(1)
            .clamp(1, 1_000_000);
        let output = body
            .get("max_output_tokens")
            .or_else(|| body.get("max_completion_tokens"))
            .or_else(|| body.get("max_tokens"))
            .or_else(|| generation.get("maxOutputTokens"))
            .or_else(|| generation.get("max_output_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(1024);
        Self {
            input: (len as i64 + 2) / 3,
            output: output
                .clamp(0, 1_000_000_000)
                .saturating_mul(n)
                .min(10_000_000_000),
            image,
            units: if image { n } else { 1 },
        }
    }
    pub(crate) fn kind(self) -> &'static str {
        if self.image { "image" } else { "text" }
    }
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
struct Rate {
    upstream_id: i64,
    model: String,
    workload: String,
    input: Option<f64>,
    output: Option<f64>,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
    per_request: Option<f64>,
    per_image: Option<f64>,
    #[serde(default)]
    apply_multiplier: bool,
}
impl Rate {
    fn price(&self, units: i64) -> Price {
        Price {
            model: self.model.clone(),
            input: self.input,
            output: self.output,
            cache_read: self.cache_read,
            cache_write: self.cache_write,
            per_request: self
                .per_image
                .map(|p| p * units as f64)
                .or(self.per_request),
            sale_multiplier: 1.,
        }
    }
    fn validate(&self) -> Result<(), ApiError> {
        if self.upstream_id <= 0
            || !matches!(self.workload.as_str(), "text" | "image")
            || self.per_image.is_some()
                && (self.workload != "image" || self.per_request.is_some() || self.input.is_some())
        {
            return Err(ApiError::bad(
                "请核对站点、工作类型和单价，按张计费不能与按次或按 Token 叠加",
            ));
        }
        self.price(1).validate()
    }
}
#[derive(Clone, Default)]
pub(crate) struct Purchase {
    pub image: bool,
    pub units: i64,
    pub price: Option<Price>,
    pub source: &'static str,
    pub estimated: Option<i64>,
    pub factor: Option<f64>,
    per_image: Option<f64>,
}
impl Purchase {
    // A station's model price is shared by its credentials. A quote made
    // without a multiplier already contains the final price if it is unscaled.
    pub fn estimate_for_key(&self, est: Estimate, multiplier: Option<f64>) -> Option<i64> {
        if self.source == "site_final" {
            return self.estimated;
        }
        self.price
            .as_ref()?
            .predicted(est.input, est.output, multiplier?)
    }
    pub fn missing_count(&self) -> bool {
        self.per_image.is_some() && self.units == 0
    }
    pub fn needs_usage(&self) -> bool {
        self.price.as_ref().is_some_and(Price::metered)
    }
    pub fn count(&mut self, n: i64) {
        if self.image && (1..=1_000_000).contains(&n) {
            self.units = n;
            if let (Some(p), Some(each)) = (&mut self.price, self.per_image) {
                p.per_request = Some(each * n as f64);
            }
        }
    }
    pub fn kind(&self) -> &'static str {
        if self.image { "image" } else { "text" }
    }
}
#[derive(Default)]
pub(crate) struct Book {
    rates: HashMap<(i64, bool), HashMap<String, Rate>>,
    catalog: HashMap<String, Price>,
    pub image: ImagePolicy,
    pub cost: usize,
}
impl Book {
    pub(crate) async fn read(db: &mut crate::db::Connection, id: i64) -> Result<Self, ApiError> {
        let mut book = Self::default();
        let rows:Vec<String>=sqlx::query_scalar("SELECT r.config FROM procurement_rates r JOIN upstream_groups g ON g.upstream_id=r.upstream_id WHERE g.group_id=$1")
            .bind(id).fetch_all(&mut *db).await?;
        for s in rows {
            let rate: Rate = serde_json::from_str(&s).map_err(|_| ApiError::internal())?;
            book.cost += s.len() + 256;
            book.rates
                .entry((rate.upstream_id, rate.workload == "image"))
                .or_default()
                .insert(rate.model.clone(), rate);
        }
        let global: Vec<String> = sqlx::query_scalar("SELECT price FROM meter_prices")
            .fetch_all(&mut *db)
            .await?;
        for raw in global {
            let price: Price = serde_json::from_str(&raw).map_err(|_| ApiError::internal())?;
            book.cost += raw.len() + 160;
            book.catalog.insert(price.model.clone(), price);
        }
        if let Some(raw) =
            sqlx::query_scalar::<_, String>("SELECT config FROM image_policies WHERE group_id=$1")
                .bind(id)
                .fetch_optional(db)
                .await?
        {
            book.image = serde_json::from_str(&raw).map_err(|_| ApiError::internal())?;
        }
        Ok(book)
    }
    pub fn quote(
        &self,
        site: i64,
        model: &str,
        actual: &str,
        est: Estimate,
        multiplier: Option<f64>,
    ) -> Purchase {
        let rate = self
            .rates
            .get(&(site, est.image))
            .and_then(|r| r.get(actual));
        let (price, source, factor) = if let Some(r) = rate {
            let (source, f) = if r.apply_multiplier {
                ("site_scaled", multiplier)
            } else {
                ("site_final", Some(1.0))
            };
            (Some(r.price(est.units)), source, f)
        } else if let Some(p) = self
            .catalog
            .get(actual)
            .or_else(|| self.catalog.get(model))
            .or_else(|| {
                sync::lookup_variants(actual)
                    .into_iter()
                    .chain(sync::lookup_variants(model))
                    .find_map(|k| self.catalog.get(&k))
            })
        {
            (Some(p.clone()), "catalog", multiplier)
        } else {
            (
                None,
                if multiplier.is_some() {
                    "multiplier"
                } else {
                    "unknown"
                },
                multiplier,
            )
        };
        let estimated = price
            .as_ref()
            .and_then(|p| p.predicted(est.input, est.output, factor?));
        Purchase {
            image: est.image,
            units: est.units,
            estimated,
            source,
            price,
            factor,
            per_image: rate.and_then(|r| r.per_image),
        }
    }
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct ImagePolicy {
    pub enabled: bool,
    pub strategy: Strategy,
    pub upstream_ids: Vec<i64>,
    pub exclusive: bool,
    pub max_attempts: usize,
    pub queue_ms: u64,
    pub retry_delay_ms: u64,
}
impl Default for ImagePolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            strategy: Strategy::LowestCost,
            upstream_ids: Vec::new(),
            exclusive: false,
            max_attempts: 3,
            queue_ms: 0,
            retry_delay_ms: 0,
        }
    }
}
impl ImagePolicy {
    pub fn applies(&self, image: bool) -> bool {
        self.enabled && image
    }
    pub fn policy(&self, image: bool, p: Policy) -> Policy {
        if !self.applies(image) {
            return p;
        }
        Policy {
            strategy: self.strategy,
            max_attempts: self.max_attempts,
            queue_ms: self.queue_ms,
            retry_delay_ms: self.retry_delay_ms,
            same_site_retries: 0,
            sticky_seconds: 0,
            ..p
        }
    }
    pub fn permits(&self, site: i64, image: bool) -> bool {
        if !self.enabled {
            return true;
        }
        let selected = self.upstream_ids.contains(&site);
        if image {
            self.upstream_ids.is_empty() || selected
        } else {
            !self.exclusive || !selected
        }
    }
}
async fn list(State(s): State<AppState>) -> Reply {
    let data: Vec<String> = sqlx::query_scalar(
        "SELECT config FROM procurement_rates ORDER BY upstream_id,model,workload",
    )
    .fetch_all(&s.db)
    .await?;
    let rows = data
        .iter()
        .map(|v| serde_json::from_str::<Rate>(v))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| ApiError::internal())?;
    Ok(Json(json!({"data":rows})))
}
async fn save(State(s): State<AppState>, Json(r): Json<Rate>) -> Reply {
    r.validate()?;
    let config = serde_json::to_string(&r).map_err(|_| ApiError::internal())?;
    sqlx::query("INSERT INTO procurement_rates(upstream_id,model,workload,config,updated_at) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(upstream_id,model,workload) DO UPDATE SET config=excluded.config,updated_at=excluded.updated_at")
        .bind(r.upstream_id).bind(&r.model).bind(&r.workload).bind(config).bind(now()).execute(&s.db).await?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Remove {
    upstream_id: i64,
    model: String,
    workload: String,
}
async fn remove(State(s): State<AppState>, Json(r): Json<Remove>) -> Reply {
    sqlx::query("DELETE FROM procurement_rates WHERE upstream_id=$1 AND model=$2 AND workload=$3 RETURNING upstream_id")
        .bind(r.upstream_id).bind(r.model).bind(r.workload).fetch_one(&s.db).await?;
    Ok(Json(json!({"ok":true})))
}
async fn images(State(s): State<AppState>) -> Reply {
    let rows: Vec<(i64, String)> =
        sqlx::query_as("SELECT group_id,config FROM image_policies ORDER BY group_id")
            .fetch_all(&s.db)
            .await?;
    let mut data = Vec::new();
    for (id, raw) in rows {
        let policy: ImagePolicy = serde_json::from_str(&raw).map_err(|_| ApiError::internal())?;
        data.push(json!({"group_id":id,"policy":policy}));
    }
    Ok(Json(json!({"data":data})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveImages {
    group_id: i64,
    policy: ImagePolicy,
}
async fn save_images(State(s): State<AppState>, Json(q): Json<SaveImages>) -> Reply {
    let p = q.policy;
    if p.strategy == Strategy::Inherit
        || p.exclusive && p.upstream_ids.is_empty()
        || p.upstream_ids.len() > 1024
        || p.upstream_ids.iter().collect::<HashSet<_>>().len() != p.upstream_ids.len()
    {
        return Err(ApiError::bad("请选择具体图片策略并检查图片专用站点"));
    }
    Policy {
        strategy: p.strategy,
        max_attempts: p.max_attempts,
        queue_ms: p.queue_ms,
        retry_delay_ms: p.retry_delay_ms,
        ..Default::default()
    }
    .validate()?;
    let mut tx = s.db.begin().await?;
    let ids: Vec<i64> =
        sqlx::query_scalar("SELECT upstream_id FROM upstream_groups WHERE group_id=$1")
            .bind(q.group_id)
            .fetch_all(&mut *tx)
            .await?;
    if p.upstream_ids.iter().any(|id| !ids.contains(id)) {
        return Err(ApiError::bad("图片站点必须属于所选分组"));
    }
    sqlx::query(
        "INSERT INTO image_policies(group_id,config,updated_at) VALUES($1,$2,$3)
        ON CONFLICT(group_id) DO UPDATE SET config=excluded.config,updated_at=excluded.updated_at",
    )
    .bind(q.group_id)
    .bind(serde_json::to_string(&p).map_err(|_| ApiError::internal())?)
    .bind(now())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}

// Avoid duplicating base64 payloads. OpenAI returns an array of images,
// Gemini uses inlineData parts, and a converted stream emits a completion event.
pub(crate) fn image_units(raw: &[u8]) -> Option<i64> {
    fn has_data<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
        let raw = <&serde_json::value::RawValue>::deserialize(d)?.get();
        Ok(raw.starts_with('"') && raw.len() > 2)
    }
    #[derive(Deserialize)]
    struct Item {
        #[serde(default, deserialize_with = "has_data")]
        url: bool,
        #[serde(default, deserialize_with = "has_data")]
        b64_json: bool,
    }
    #[derive(Deserialize)]
    struct Inline {
        #[serde(alias = "mimeType", default)]
        mime_type: String,
        #[serde(default, deserialize_with = "has_data")]
        data: bool,
    }
    #[derive(Deserialize)]
    struct ResultBody {
        data: Option<Vec<Item>>,
        candidates: Option<Vec<Candidate>>,
        #[serde(default, deserialize_with = "has_data")]
        b64_json: bool,
    }
    #[derive(Deserialize)]
    struct Candidate {
        content: Option<Content>,
    }
    #[derive(Deserialize)]
    struct Content {
        parts: Vec<Part>,
    }
    #[derive(Deserialize)]
    struct Part {
        #[serde(alias = "inlineData")]
        inline_data: Option<Inline>,
        #[serde(default)]
        thought: bool,
    }
    fn count(v: ResultBody) -> i64 {
        if let Some(d) = v.data {
            return d.iter().filter(|i| i.url || i.b64_json).count() as i64;
        }
        if v.b64_json {
            return 1;
        }
        v.candidates
            .unwrap_or_default()
            .into_iter()
            .filter_map(|c| c.content)
            .flat_map(|c| c.parts)
            .filter(|p| {
                !p.thought
                    && p.inline_data
                        .as_ref()
                        .is_some_and(|d| d.data && d.mime_type.starts_with("image/"))
            })
            .count() as i64
    }
    let n = if raw.starts_with(b"event:") || raw.starts_with(b"data:") {
        raw.split(|v| *v == b'\n')
            .filter_map(|s| serde_json::from_slice::<ResultBody>(s.strip_prefix(b"data:")?).ok())
            .map(count)
            .sum()
    } else {
        count(serde_json::from_slice(raw).ok()?)
    };
    (n > 0).then_some(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_estimates_match_each_credential_snapshot() {
        let mut book = Book::default();
        let est = Estimate {
            input: 111,
            output: 57,
            image: true,
            units: 3,
        };
        let mut rate = Rate {
            upstream_id: 1,
            model: "actual".into(),
            workload: "image".into(),
            input: None,
            output: None,
            cache_read: None,
            cache_write: None,
            per_request: None,
            per_image: Some(0.025),
            apply_multiplier: false,
        };
        let verify = |book: &Book| {
            let base = book.quote(1, "alias", "actual", est, None);
            for multiplier in [None, Some(0.), Some(0.09), Some(1.25)] {
                let snapshot = book.quote(1, "alias", "actual", est, multiplier);
                assert_eq!(base.estimate_for_key(est, multiplier), snapshot.estimated);
            }
        };
        verify(&book);
        book.catalog.insert(
            "alias".into(),
            Price {
                model: "alias".into(),
                input: Some(2.),
                output: Some(5.),
                cache_read: None,
                cache_write: None,
                per_request: None,
                sale_multiplier: 1.,
            },
        );
        verify(&book);
        for scaled in [false, true] {
            rate.apply_multiplier = scaled;
            book.rates
                .entry((1, true))
                .or_default()
                .insert("actual".into(), rate.clone());
            verify(&book);
        }
    }
}
