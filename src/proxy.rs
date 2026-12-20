//! All inference protocols share one scheduler, ticket and cancellation path.
//! Only the preflight stage can retry. A streaming body owns the open attempt.
mod convert;
mod images;
mod input;
mod resources;
mod streaming;
mod timing;
mod websocket;

use crate::{
    ApiError, AppState, Candidate, Principal,
    catalog::Decision,
    dispatch::Permit,
    meter::{self, Ticket},
    random_id,
};
use axum::{
    Extension, Router,
    body::Body,
    extract::{Request as HttpRequest, State},
    http::{HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use bytes::{Bytes, BytesMut};
use convert::Wire;
use futures_util::{future::BoxFuture, stream};
use input::Input;
use resources::Binding;
use serde::{Deserialize, de::IgnoredAny};
use serde_json::{Value, json};
use std::{borrow::Cow, io, sync::Arc, time::Duration};
use streaming::Bridge;
use timing::Timing;
use tokio::time::{Instant, timeout, timeout_at};

const FIRST_BYTE: Duration = Duration::from_secs(60);
const IDLE: Duration = Duration::from_secs(120);
const MAX_JSON: usize = 64 * 1024 * 1024;
const MAX_EVENT: usize = 16 * 1024 * 1024;

const RESPONSES: &str = "/responses";
const COMPACT: &str = "/responses/compact";
const GEMINI: &str = "/models/{action}";

pub fn codex_routes() -> Router<AppState> {
    Router::new()
        .route(
            RESPONSES,
            post(handler(RESPONSES)).get(websocket::responses),
        )
        .route(COMPACT, post(handler(COMPACT)))
}
pub fn compat_routes() -> Router<AppState> {
    let anthropic = Router::new()
        .route("/messages", post(handler("/messages")))
        .route(
            "/messages/count_tokens",
            post(handler("/messages/count_tokens")),
        )
        .route(
            "/models",
            get(|State(state): State<AppState>, Extension(p)| async move {
                let models = state.visible_models(p).await?;
                Ok::<_, ApiError>(axum::Json(json!({"data":models.iter().map(|id|
                json!({"id":id,"type":"model","display_name":id})).collect::<Vec<_>>(),
                "has_more":false,"first_id":models.first(),"last_id":models.last()})))
            }),
        );
    Router::new()
        .nest("/anthropic/v1", anthropic)
        .route("/jina/v1/embeddings", post(handler("/embeddings")))
        .route("/jina/v1/rerank", post(handler("/rerank")))
        .route("/typesafe/v1/systemone", post(handler("/systemone")))
        .nest(
            "/qwen/v1",
            Router::new().route("/realtime", get(websocket::realtime)),
        )
}

pub fn routes() -> Router<AppState> {
    let mut router = codex_routes()
        .route("/realtime", get(websocket::realtime))
        .route("/realtime/translations", get(websocket::realtime));
    for path in [
        "/chat/completions",
        "/messages",
        "/messages/count_tokens",
        "/completions",
        "/embeddings",
        "/moderations",
        "/rerank",
        "/alpha/search",
        "/search",
        "/decisions",
        "/systemone",
        "/images/generations",
        "/images/edits",
        "/images/variations",
        "/audio/speech",
        "/audio/transcriptions",
        "/audio/translations",
        "/files",
        "/videos",
        "/videos/{id}/remix",
        "/responses/{id}/cancel",
    ] {
        router = router.route(path, post(handler(path)));
    }
    router = router
        .route("/files", get(resources::list))
        .route("/videos", get(resources::list));
    for path in ["/files/{id}", "/videos/{id}", "/responses/{id}"] {
        router = router.route(path, get(handler(path)).delete(handler(path)));
    }
    for path in [
        "/files/{id}/content",
        "/videos/{id}/content",
        "/responses/{id}/input_items",
    ] {
        router = router.route(path, get(handler(path)));
    }
    router
}

pub fn beta_routes() -> Router<AppState> {
    let mut router = Router::new()
        .route(
            "/models",
            get(|State(state): State<AppState>, Extension(p)| async move {
                let models = state.visible_models(p).await?;
                Ok::<_, ApiError>(axum::Json(json!({"models":models.into_iter().map(|m|
                json!({"name":format!("models/{m}"),"displayName":m,
                "supportedGenerationMethods":["generateContent","streamGenerateContent"]})
                ).collect::<Vec<_>>()})))
            }),
        )
        .route(GEMINI, post(handler(GEMINI)));
    router = router.route("/interactions", post(handler("/interactions")));
    let path = "/interactions/{id}";
    router.route(path, get(handler(path)).delete(handler(path)))
}

fn handler(
    endpoint: &'static str,
) -> impl Fn(State<AppState>, Extension<Principal>, HttpRequest) -> BoxFuture<'static, Response>
+ Clone
+ Send
+ Sync {
    move |State(state): State<AppState>, Extension(p): Extension<Principal>, req: HttpRequest| {
        Box::pin(async move {
            let id = random_id();
            let result = async {
                let input = Input::read(&state, p, endpoint, req).await?;
                run(state, p, input, &id).await
            }
            .await;
            let mut response = result.unwrap_or_else(IntoResponse::into_response);
            if let Ok(id) = HeaderValue::from_str(&id) {
                response.headers_mut().insert("x-request-id", id);
            }
            response
        })
    }
}

async fn run(
    state: AppState,
    principal: Principal,
    input: Input,
    id: &str,
) -> Result<Response, ApiError> {
    let estimate =
        crate::cost::Estimate::request(&input.json, input.body.len(), input.is_image_request());
    let candidates = state
        .plan_for_request(
            principal,
            &input.request.model,
            &input.session,
            &input.cache_key,
            id,
            estimate,
        )
        .await?;
    let ticket = if input.resource_operation() {
        meter::authorize_resource(&state, principal, id, &input.request.model).await?
    } else {
        meter::authorize(&state, principal, id, &input.request.model, &input.body).await?
    };
    let relay = Arc::new(Relay {
        state,
        principal,
        endpoint: input.endpoint,
        request: input.request.clone(),
        request_id: id.to_owned(),
    });
    relay.forward(candidates, input, ticket).await
}

#[derive(Deserialize, Clone)]
struct Request {
    model: String,
    #[serde(default)]
    stream: bool,
}

fn parse(body: &[u8]) -> Result<Request, ApiError> {
    // serde also accepts positional arrays for structs. Only objects are valid here.
    if !is_object(body) {
        return Err(ApiError::bad("Expected a JSON object"));
    }
    let text = std::str::from_utf8(body).map_err(|_| ApiError::bad("Expected UTF-8 JSON"))?;
    let request: Request = serde_json::from_str(text)
        .map_err(|_| ApiError::bad("Expected a string model and an optional boolean stream"))?;
    if request.model.is_empty()
        || request.model.len() > 512
        || request
            .model
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(ApiError::bad("Invalid model"));
    }
    Ok(request)
}

fn is_object(bytes: &[u8]) -> bool {
    bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{')
}

struct Relay {
    state: AppState,
    principal: Principal,
    endpoint: &'static str,
    request: Request,
    request_id: String,
}

type Outcome = (StatusCode, &'static str);
const INVALID: Outcome = (StatusCode::BAD_GATEWAY, "invalid_response");
const EMPTY: Outcome = (StatusCode::BAD_GATEWAY, "empty_response");
const FIRST_TIMEOUT: Outcome = (StatusCode::GATEWAY_TIMEOUT, "first_byte_timeout");
const STREAM_TIMEOUT: Outcome = (StatusCode::GATEWAY_TIMEOUT, "stream_timeout");

struct Attempt {
    permit: Option<Permit>,
    decision: Decision,
    relay: Arc<Relay>,
    upstream_id: i64,
    start: Instant,
    timing: Timing,
    output_tokens: Option<i64>,
    outcome: Option<Outcome>,
}

// Dropping the handler before headers, or dropping its body during streaming,
// must account for the attempt exactly once and immediately stop reading.
impl Drop for Attempt {
    fn drop(&mut self) {
        let r = &self.relay;
        let (status, reason) = self
            .outcome
            .map(|(s, reason)| (s.as_u16(), reason))
            .unwrap_or((499, "cancelled"));
        let elapsed = self.start.elapsed().as_millis() as u64;
        let sample = self
            .timing
            .finish(self.start, reason == "ok", self.output_tokens);
        if let Some(permit) = self.permit.take() {
            permit.finish_with_timing(reason, elapsed, sample.ttft_ms, sample.output_tps);
        }
        r.state.record(
            &r.request_id,
            &r.principal,
            self.upstream_id,
            &r.request.model,
            r.endpoint,
            status,
            reason,
            elapsed,
            r.request.stream,
            self.decision.clone(),
            sample,
        );
    }
}

fn rejection(status: StatusCode) -> Outcome {
    let reason = match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => "upstream_auth",
        StatusCode::TOO_MANY_REQUESTS => "rate_limited",
        StatusCode::REQUEST_TIMEOUT => "upstream_timeout",
        _ if status.is_client_error() => "client_error",
        _ => "upstream_error",
    };
    (status, reason)
}

impl Relay {
    async fn attempt(self: &Arc<Self>, candidate: &Candidate) -> Result<Attempt, ApiError> {
        let permit = self.state.admit(candidate, &self.request_id).await?;
        Ok(Attempt {
            relay: self.clone(),
            upstream_id: candidate.id,
            permit: Some(permit),
            decision: candidate.decision.clone(),
            start: Instant::now(),
            timing: Timing::default(),
            output_tokens: None,
            outcome: None,
        })
    }

    async fn forward(
        self: Arc<Self>,
        candidates: crate::dispatch::Plan,
        input: Input,
        mut ticket: Ticket,
    ) -> Result<Response, ApiError> {
        ticket.workload(input.is_image_request());
        let mut last = None;
        let mut incompatible = None;
        let first_byte = if input.is_image_request() {
            images::FIRST_BYTE
        } else {
            FIRST_BYTE
        };
        for candidate in candidates {
            let candidate = match candidate {
                Ok(candidate) => candidate,
                Err(error) => {
                    ticket.finish(0, None, 500).await?;
                    return Err(error);
                }
            };
            if !input.matches(&candidate) {
                continue;
            }
            let (request, wire) = match input.outbound(
                &candidate,
                ticket.needs_usage() || candidate.purchase.needs_usage(),
            ) {
                Ok(x) => x,
                Err(e) => {
                    incompatible = Some(e);
                    continue;
                }
            };
            let Ok(mut attempt) = self.attempt(&candidate).await else {
                continue;
            };
            ticket.purchase(candidate.purchase.clone());
            let result = self
                .preflight(
                    request,
                    &candidate,
                    wire,
                    &input,
                    attempt.start + first_byte,
                )
                .await;
            match result {
                Ok((status, prepared)) => {
                    let (body, mime) = match prepared {
                        Prepared::Complete { usage, bytes, mime } => {
                            if !input.resource_operation() {
                                match usage {
                                    Some(Observation::Counters(counters)) => {
                                        ticket.observe_snapshot(&counters)
                                    }
                                    Some(Observation::Raw) => ticket.observe(&bytes),
                                    None => {}
                                }
                            }
                            ticket.image_response(&bytes);
                            attempt.output_tokens = ticket.output_tokens();
                            attempt.outcome = Some((status, "ok"));
                            ticket
                                .finish(candidate.id, attempt.decision.multiplier, status.as_u16())
                                .await?;
                            (Body::from(bytes), mime)
                        }
                        Prepared::Stream(events, first) => (
                            events.into_body(first, attempt, status, Some(ticket)),
                            "text/event-stream",
                        ),
                    };
                    let mut response = Response::new(body);
                    *response.status_mut() = status;
                    let headers = response.headers_mut();
                    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
                    if self.request.stream {
                        headers.insert("x-accel-buffering", HeaderValue::from_static("no"));
                    }
                    if candidate.selection.fallback
                        && let Ok(val) = HeaderValue::from_str(&candidate.model)
                    {
                        headers.insert("x-prismgate-fallback-model", val);
                    }
                    if input.download() {
                        headers.insert(
                            header::CONTENT_DISPOSITION,
                            HeaderValue::from_static("attachment"),
                        );
                    }
                    return Ok(response);
                }
                Err(failure) => {
                    attempt.outcome = Some(failure);
                    last = Some((candidate.id, attempt.decision.multiplier, failure));
                    if failure.1 == "client_error" || input.non_idempotent() {
                        break;
                    }
                }
            }
        }
        if let Some((site, price, (status, reason))) = last {
            ticket.finish(site, price, status.as_u16()).await?;
            if reason == "client_error" {
                return Err(ApiError::new(
                    status,
                    "invalid_request",
                    "Upstream rejected this request",
                ));
            }
            return Err(ApiError::upstream("No upstream could complete the request"));
        }
        // A valid model may have no adapter for the requested parameters.
        // Do not count a local conversion rejection as a supplier outage.
        ticket
            .finish(0, None, if incompatible.is_some() { 400 } else { 503 })
            .await?;
        Err(incompatible.unwrap_or_else(|| {
            ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "upstreams_unavailable",
                "All eligible upstreams are temporarily unavailable",
            )
        }))
    }

    async fn preflight(
        &self,
        request: reqwest::RequestBuilder,
        c: &Candidate,
        wire: Wire,
        input: &Input,
        deadline: Instant,
    ) -> Result<(StatusCode, Prepared), Outcome> {
        let response = timeout_at(deadline, request.send())
            .await
            .map_err(|_| FIRST_TIMEOUT)?
            .map_err(|_| (StatusCode::BAD_GATEWAY, "transport_error"))?;
        let status = response.status();
        if !status.is_success() {
            return Err(rejection(status));
        }
        let binding = Binding::for_request(self, c, input, wire);
        let prepared = if matches!(
            (wire, input.wire),
            (Wire::Gemini, Wire::Other) | (Wire::Other, Wire::Gemini)
        ) {
            let (_, payload) =
                read_json(response, &c.api_key, &c.redactions, deadline, true).await?;
            let payload = payload.ok_or(INVALID)?;
            if wire == Wire::Gemini {
                images::output(payload, input.endpoint, input.request.stream)?
            } else {
                images::gemini_output(payload, &input.request.model, input.request.stream)?
            }
        } else if self.request.stream {
            let mut events = Events::new(response, c.api_key.clone());
            events.redactions = c.redactions.clone();
            if input.is_image_request() {
                events.image_count = Some(0);
                events.requested_images = input.json["n"].as_i64().unwrap_or(1);
            }
            events.bridge = Some(
                Bridge::new(wire, input.wire, &input.request.model, &c.model)
                    .usage_chunk(input.json["stream_options"]["include_usage"] == true),
            );
            events.binding = binding;
            let first = events.first(deadline).await?;
            Prepared::Stream(Box::new(events), first)
        } else if let Some(mime) = input.binary_mime(&response)? {
            let bytes = read_bytes(response, deadline).await?;
            if is_object(&bytes)
                && let Ok(v) = serde_json::from_slice::<Value>(&bytes)
            {
                if !v["error"].is_null() || v["type"] == "error" || v["status"] == "failed" {
                    return Err(INVALID);
                }
                check_escaped(
                    std::str::from_utf8(&bytes).map_err(|_| INVALID)?,
                    &c.api_key,
                )?;
                check_additional(&bytes, &c.redactions)?;
            }
            if std::iter::once(&c.api_key)
                .chain(&c.redactions)
                .any(|k| !k.is_empty() && bytes.windows(k.len()).any(|w| w == k.as_bytes()))
                || bytes
                    .iter()
                    .find(|b| !b.is_ascii_whitespace())
                    .is_some_and(|b| *b == b'<' || *b == b'{')
                    && !input.download()
            {
                return Err(INVALID);
            }
            Prepared::Complete {
                bytes,
                usage: None,
                mime,
            }
        } else if status == StatusCode::NO_CONTENT && input.method == Method::DELETE {
            if let Some(binding) = binding {
                binding.remove().await?;
            }
            Prepared::Complete {
                bytes: Bytes::new(),
                usage: None,
                mime: "application/json",
            }
        } else {
            let decode = binding.is_some() || wire != input.wire || input.request.model != c.model;
            let (raw, payload) =
                read_json(response, &c.api_key, &c.redactions, deadline, decode).await?;
            let (bytes, usage) = if let Some(mut payload) = payload {
                if let Some(binding) = binding {
                    binding.save(&payload).await?;
                }
                // Account against the provider's original response and discard
                // its bytes before converting large output to another protocol.
                let usage = Observation::parsed(&payload);
                let bytes = if input.wire != wire {
                    drop(raw);
                    payload = convert::output(wire, input.wire, &payload, &input.request.model)?;
                    Bytes::from(serde_json::to_vec(&payload).map_err(|_| INVALID)?)
                } else if c.model != input.request.model
                    && convert::remap(&mut payload, &input.request.model)
                {
                    drop(raw);
                    Bytes::from(serde_json::to_vec(&payload).map_err(|_| INVALID)?)
                } else {
                    raw
                };
                (bytes, usage)
            } else {
                (raw, Observation::Raw)
            };
            Prepared::Complete {
                bytes,
                usage: Some(usage),
                mime: "application/json",
            }
        };
        Ok((status, prepared))
    }
}

enum Observation {
    Raw,
    Counters(meter::ProviderUsage),
}

impl Observation {
    fn parsed(value: &Value) -> Self {
        let mut counters = meter::ProviderUsage::default();
        counters.observe_event(value);
        Self::Counters(counters)
    }
}

enum Prepared {
    Complete {
        usage: Option<Observation>,
        bytes: Bytes,
        mime: &'static str,
    },
    Stream(Box<Events>, Bytes),
}

async fn read_json(
    response: reqwest::Response,
    key: &str,
    extra: &[String],
    deadline: Instant,
    decode: bool,
) -> Result<(Bytes, Option<Value>), Outcome> {
    let bytes = read_bytes(response, deadline).await?;
    let text = checked_text(&bytes, key)?;
    for secret in extra {
        checked_text(&bytes, secret)?;
    }
    inspect_json(text)?;
    let escaped = text.contains('\\');
    let payload = if decode || escaped {
        let value: Value = serde_json::from_str(text).map_err(|_| INVALID)?;
        if escaped {
            check_decoded(&value, key)?;
            for secret in extra {
                check_decoded(&value, secret)?;
            }
        }
        Some(value)
    } else {
        None
    };
    Ok((bytes, payload))
}

async fn read_bytes(
    mut response: reqwest::Response,
    mut deadline: Instant,
) -> Result<Bytes, Outcome> {
    if response
        .content_length()
        .is_some_and(|n| n > MAX_JSON as u64)
    {
        return Err(INVALID);
    }
    // Most HTTP replies fit in one network chunk. Borrow that allocation
    // until a second chunk arrives. Don't reserve untrusted lengths up front.
    let mut first = None::<Bytes>;
    let mut buffer = BytesMut::new();
    loop {
        let chunk = timeout_at(deadline, response.chunk())
            .await
            .map_err(|_| {
                if first.is_none() && buffer.is_empty() {
                    FIRST_TIMEOUT
                } else {
                    (StatusCode::GATEWAY_TIMEOUT, "body_timeout")
                }
            })?
            .map_err(|_| (StatusCode::BAD_GATEWAY, "transport_error"))?;
        let Some(chunk) = chunk else { break };
        if chunk.is_empty() {
            continue;
        }
        if chunk.len() > MAX_JSON - buffer.len() - first.as_ref().map_or(0, Bytes::len) {
            return Err(INVALID);
        }
        if let Some(head) = first.take() {
            buffer.reserve(
                (head.len() + chunk.len())
                    .max(response.content_length().unwrap_or(0).min(1 << 20) as usize),
            );
            buffer.extend_from_slice(&head);
        } else if buffer.is_empty() {
            deadline = Instant::now() + IDLE;
            first = Some(chunk);
            continue;
        }
        buffer.extend_from_slice(&chunk);
    }
    if let Some(bytes) = first {
        return Ok(bytes);
    }
    if buffer.is_empty() {
        return Err(EMPTY);
    }

    Ok(buffer.freeze())
}

// JSON escapes must not disguise a credential echoed by a provider.
fn check_escaped(text: &str, key: &str) -> Result<(), Outcome> {
    if !key.is_empty() && text.contains('\\') {
        let value: Value = serde_json::from_str(text).map_err(|_| INVALID)?;
        check_decoded(&value, key)?;
    }
    Ok(())
}

fn check_decoded(value: &Value, key: &str) -> Result<(), Outcome> {
    fn visit(v: &Value, key: &str, bearer: &str) -> bool {
        let bad = |s: &str| {
            if key.len() >= 8 {
                s.contains(key)
            } else {
                s == key || s.contains(bearer)
            }
        };
        match v {
            Value::String(s) => bad(s),
            Value::Array(a) => a.iter().any(|x| visit(x, key, bearer)),
            Value::Object(o) => o.iter().any(|(k, v)| bad(k) || visit(v, key, bearer)),
            _ => false,
        }
    }
    if !key.is_empty() && visit(value, key, &format!("Bearer {key}")) {
        return Err(INVALID);
    }
    Ok(())
}
fn check_additional(bytes: &[u8], redactions: &[String]) -> Result<(), Outcome> {
    for key in redactions {
        let text = checked_text(bytes, key)?;
        check_escaped(text, key)?;
    }
    Ok(())
}

// Preserve a small suffix between events. A provider can split a literal
// credential over several valid text deltas even on a single TCP packet.
fn check_fragments(
    tail: &mut String,
    v: &Value,
    key: &str,
    extra: &[String],
) -> Result<(), Outcome> {
    let max = extra
        .iter()
        .map(String::len)
        .max()
        .unwrap_or(0)
        .max(key.len());
    let fragments = [
        v["choices"][0]["delta"]["content"].as_str(),
        v["choices"][0]["delta"]["reasoning_content"].as_str(),
        v["choices"][0]["delta"]["refusal"].as_str(),
        v["delta"]["thinking"].as_str(),
        v["choices"][0]["text"].as_str(),
        v["delta"].as_str(),
        v["delta"]["text"].as_str(),
        v["delta"]["partial_json"].as_str(),
        v["candidates"][0]["content"]["parts"][0]["text"].as_str(),
    ];
    for s in fragments.into_iter().flatten() {
        tail.push_str(s);
        checked_text(tail.as_bytes(), key)?;
        for secret in extra {
            checked_text(tail.as_bytes(), secret)?;
        }
        if tail.len() > max {
            let mut offset = tail.len() - max;
            while !tail.is_char_boundary(offset) {
                offset -= 1;
            }
            if tail.capacity() > 4 * max.max(1024) {
                *tail = tail[offset..].to_owned();
            } else {
                tail.drain(..offset);
            }
        }
    }
    Ok(())
}
fn checked_text<'a>(bytes: &'a [u8], key: &str) -> Result<&'a str, Outcome> {
    let text = std::str::from_utf8(bytes).map_err(|_| INVALID)?;
    // Short local test tokens can occur inside ordinary JSON field names.
    if !key.is_empty()
        && text.match_indices(key).any(|(at, _)| {
            key.len() >= 8
                || text[..at].ends_with("Bearer ")
                || (text[..at].ends_with('"') && text[at + key.len()..].starts_with('"'))
        })
    {
        return Err(INVALID);
    }
    Ok(text)
}

#[derive(Deserialize)]
struct Envelope {
    error: Option<IgnoredAny>,
    #[serde(rename = "type")]
    kind: Option<String>,
    status: Option<String>,
    choices: Option<Vec<Choice>>,
}

#[derive(Deserialize)]
struct Choice {
    finish_reason: Option<IgnoredAny>,
}

#[derive(Debug, PartialEq)]
enum Marker {
    Continue,
    Finish,
    Done,
}

fn inspect_json(text: &str) -> Result<Marker, Outcome> {
    if !is_object(text.as_bytes()) {
        return Err(INVALID);
    }
    let payload: Envelope = serde_json::from_str(text).map_err(|_| INVALID)?;
    if payload.error.is_some()
        || matches!(payload.status.as_deref(), Some("error" | "failed"))
        || matches!(
            payload.kind.as_deref(),
            Some("error" | "response.failed" | "response.error")
        )
    {
        return Err((StatusCode::BAD_GATEWAY, "upstream_error"));
    }
    if matches!(
        payload.kind.as_deref(),
        Some(
            "response.completed"
                | "response.incomplete"
                | "message_stop"
                | "interaction.complete"
                | "image_generation.completed"
                | "image_edit.completed"
                | "transcript.text.done"
                | "speech.audio.done"
        )
    ) {
        return Ok(Marker::Done);
    }
    if payload
        .choices
        .is_some_and(|choices| choices.iter().any(|choice| choice.finish_reason.is_some()))
    {
        return Ok(Marker::Finish);
    }
    Ok(Marker::Continue)
}

#[cfg(test)]
fn inspect_event(frame: &[u8], key: &str) -> Result<Marker, Outcome> {
    let (marker, data) = parse_event(frame, key)?;
    if let Some(text) = data {
        check_escaped(&text, key)?;
    }
    Ok(marker)
}

fn parse_event<'a>(frame: &'a [u8], key: &str) -> Result<(Marker, Option<Cow<'a, str>>), Outcome> {
    let text = checked_text(frame, key)?;
    let mut event = "";
    let mut data: Option<Cow<'_, str>> = None;
    for line in text.trim_start_matches('\u{feff}').split(['\r', '\n']) {
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => event = value,
            "data" => match &mut data {
                Some(s) => {
                    s.to_mut().push('\n');
                    s.to_mut().push_str(value);
                }
                None => data = Some(Cow::Borrowed(value)),
            },
            "" | "id" | "retry" => (),
            _ => return Err(INVALID),
        }
    }
    if matches!(event, "error" | "response.failed" | "response.error") {
        return Err((StatusCode::BAD_GATEWAY, "upstream_error"));
    }
    let Some(data) = data else {
        return Ok((Marker::Continue, None));
    };
    if data.trim() == "[DONE]" {
        return Ok((Marker::Done, None));
    }
    // The caller checks escaped credentials against the decoded payload.
    let kind = inspect_json(&data)?;
    if matches!(
        event,
        "response.completed" | "response.incomplete" | "message_stop"
    ) {
        return Ok((Marker::Done, Some(data)));
    }
    Ok((kind, Some(data)))
}

// Scan each byte once even if every line and UTF-8 character is fragmented.
// Keep the original delimiters when delivering frames to the client.
#[derive(Default)]
struct Frames {
    bytes: BytesMut,
    pos: usize,
    line_start: usize,
}

impl Frames {
    fn pop(&mut self, eof: bool) -> Result<Option<Bytes>, Outcome> {
        let mut complete = false;
        while self.pos < self.bytes.len() {
            if self.pos >= MAX_EVENT {
                return Err(INVALID);
            }
            let end = self.pos;
            match self.bytes[self.pos] {
                b'\r' if self.pos + 1 == self.bytes.len() && !eof => return Ok(None),
                b'\r' if self.bytes.get(self.pos + 1) == Some(&b'\n') => self.pos += 2,
                b'\r' | b'\n' => self.pos += 1,
                _ => {
                    self.pos += 1;
                    continue;
                }
            }
            if end == self.line_start {
                complete = true;
                break;
            }
            self.line_start = self.pos;
        }
        if self.pos == 0 || (!complete && !eof) {
            return Ok(None);
        }
        if self.pos > MAX_EVENT {
            return Err(INVALID);
        }
        let frame = self.bytes.split_to(self.pos).freeze();
        self.pos = 0;
        self.line_start = 0;
        Ok(Some(frame))
    }
}

struct Events {
    response: reqwest::Response,
    key: String,
    redactions: Vec<String>,
    tail: String,
    frames: Frames,
    arrived: Instant,
    image_count: Option<i64>,
    requested_images: i64,
    timing: Timing,
    bridge: Option<Bridge>,
    binding: Option<Binding>,
    usage: meter::ProviderUsage,
    eof: bool,
    saw_frame: bool,
    saw_finish: bool,
    done: bool,
}

impl Events {
    fn new(response: reqwest::Response, key: String) -> Self {
        Self {
            response,
            key,
            redactions: vec![],
            tail: String::new(),
            frames: Frames::default(),
            arrived: Instant::now(),
            image_count: None,
            requested_images: 1,
            timing: Timing::default(),
            bridge: None,
            binding: None,
            usage: meter::ProviderUsage::default(),
            eof: false,
            saw_frame: false,
            saw_finish: false,
            done: false,
        }
    }

    async fn first(&mut self, deadline: Instant) -> Result<Bytes, Outcome> {
        let first = timeout_at(deadline, self.next())
            .await
            .map_err(|_| FIRST_TIMEOUT)??
            .ok_or(EMPTY)?;
        // A lone [DONE] or heartbeat cannot commit an empty upstream response.
        if !self.saw_frame {
            return Err(EMPTY);
        }
        Ok(first)
    }

    async fn next(&mut self) -> Result<Option<Bytes>, Outcome> {
        loop {
            if let Some(frame) = self.frames.pop(self.eof)? {
                if frame.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let (mut marker, data) = parse_event(&frame, &self.key)?;
                let mut payload = None;
                let mut timing = self.timing;
                for secret in &self.redactions {
                    checked_text(&frame, secret)?;
                }
                if let Some(data) = data {
                    let value: Value = serde_json::from_str(&data).map_err(|_| INVALID)?;
                    if data.contains('\\') {
                        check_decoded(&value, &self.key)?;
                        for secret in &self.redactions {
                            check_decoded(&value, secret)?;
                        }
                    }
                    self.saw_frame = true;
                    check_fragments(&mut self.tail, &value, &self.key, &self.redactions)?;
                    if !value["response"]["error"].is_null()
                        || value["response"]["status"] == "failed"
                    {
                        return Err((StatusCode::BAD_GATEWAY, "upstream_error"));
                    }
                    if value["candidates"][0]["finishReason"].is_string()
                        || value["promptFeedback"]["blockReason"].is_string()
                    {
                        marker = Marker::Finish;
                    }
                    if marker == Marker::Done
                        && let Some(binding) = &self.binding
                    {
                        binding.save(&value).await?;
                    }
                    // Keep only numeric counters. A tool call may span thousands of
                    // frames before the adapter can deliver its first output.
                    self.usage.observe_event(&value);
                    if let Some(count) = &mut self.image_count {
                        *count = count.saturating_add(images::stream_images(&value));
                        // Some native providers finish a batch one image at a
                        // time. Accept clean EOF after a partial batch and bill
                        // only received completions, never partial previews.
                        if marker == Marker::Done
                            && self.requested_images > 1
                            && *count < self.requested_images
                            && matches!(
                                value["type"].as_str(),
                                Some("image_generation.completed" | "image_edit.completed")
                            )
                        {
                            marker = Marker::Finish;
                        }
                    } else {
                        timing.observe(&value, self.arrived);
                    }
                    payload = Some(value);
                } else if marker == Marker::Continue && !self.saw_frame {
                    continue;
                }
                self.done = marker == Marker::Done;
                if marker == Marker::Finish {
                    self.saw_finish = true;
                }
                let outgoing = match self.bridge.as_mut() {
                    Some(bridge) => bridge.frame(frame, payload, self.done)?,
                    None => Some(frame),
                };
                self.timing = timing;
                if outgoing.is_some() || self.done {
                    return Ok(outgoing);
                }
                continue;
            }
            if self.eof {
                if self.saw_finish {
                    self.done = true;
                    if let Some(bridge) = self.bridge.as_mut() {
                        return bridge.finish();
                    }
                } else if self.saw_frame {
                    return Err((StatusCode::BAD_GATEWAY, "incomplete_stream"));
                }
                return Ok(None);
            }
            match self
                .response
                .chunk()
                .await
                .map_err(|_| (StatusCode::BAD_GATEWAY, "stream_error"))?
            {
                Some(chunk) => {
                    self.arrived = Instant::now();
                    self.frames.bytes.extend_from_slice(&chunk);
                }
                None => self.eof = true,
            }
        }
    }

    fn into_body(
        self,
        first: Bytes,
        mut attempt: Attempt,
        status: StatusCode,
        ticket: Option<Ticket>,
    ) -> Body {
        attempt.timing = self.timing;
        Body::from_stream(stream::try_unfold(
            (self, Some(first), attempt, ticket),
            move |(mut events, first, mut attempt, mut ticket)| async move {
                if attempt.outcome.is_some() {
                    return Ok(None);
                }
                let next = match first {
                    Some(frame) => Ok(Some(frame)),
                    None => timeout(IDLE, events.next())
                        .await
                        .unwrap_or(Err(STREAM_TIMEOUT)),
                };
                attempt.timing = events.timing;
                if events.saw_frame
                    && let Some(t) = ticket.as_mut()
                {
                    t.observe_snapshot(&events.usage);
                    if let Some(n) = events.image_count.filter(|&n| n > 0) {
                        t.image_count(n);
                    }
                }
                let terminal = match &next {
                    Err(failure) => Some(*failure),
                    Ok(frame) if events.done || frame.is_none() => Some((status, "ok")),
                    _ => None,
                };
                if let Some(outcome) = terminal {
                    attempt.outcome = Some(outcome);
                    if let Some(t) = ticket.take() {
                        attempt.output_tokens = t.output_tokens();
                        t.finish(
                            attempt.upstream_id,
                            attempt.decision.multiplier,
                            outcome.0.as_u16(),
                        )
                        .await
                        .map_err(|_| io::Error::other("Unable to settle request"))?;
                    }
                }
                next.map(|frame| frame.map(|frame| (frame, (events, None, attempt, ticket))))
                    .map_err(|_| io::Error::other("Upstream stream interrupted"))
            },
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(not(feature = "postgres"))]
    use futures_util::StreamExt;
    #[cfg(not(feature = "postgres"))]
    use tokio::sync::mpsc;
    #[cfg(not(feature = "postgres"))]
    use tokio_stream::wrappers::ReceiverStream;

    #[test]
    fn validates_routing_fields_without_rewriting_payload() {
        let bytes = br#" { "model": "vendor/model", "extra": [true, null, 123], "stream": true } "#;
        let request = parse(bytes).unwrap();
        assert!(request.stream);
        assert_eq!(request.model, "vendor/model");
        assert!(!parse(br#"{"model":"abc"}"#).unwrap().stream);
        for invalid in [
            r#"["abc",true]"#,
            r#"{"model":"  "}"#,
            r#"{"model":"a","model":"b"}"#,
            r#"{"model":"a","stream":"true"}"#,
            r#"{"model":"a","stream":null}"#,
            r#"{"model":"a"} trailing"#,
            r#"{"model":"a","stream":true,"stream":false}"#,
        ] {
            assert!(parse(invalid.as_bytes()).is_err());
        }
    }

    #[test]
    fn separates_upstream_credentials_and_quota_from_bad_requests() {
        for (code, reason) in [
            (400, "client_error"),
            (401, "upstream_auth"),
            (403, "upstream_auth"),
            (429, "rate_limited"),
            (500, "upstream_error"),
            (503, "upstream_error"),
        ] {
            assert_eq!(rejection(StatusCode::from_u16(code).unwrap()).1, reason);
        }
    }

    #[test]
    fn preserves_events_across_every_split_including_crlf_and_utf8() {
        let parts = [
            ": ping\r\n\r\n",
            "event: response.output_text.delta\r\ndata: {\"delta\":\r\ndata: \"文字\"}\r\n\r\n",
            "data: {\"usage\":{}}\r\r",
            "data: [DONE]\n\n",
        ];
        let raw = parts.concat();
        for split in 0..=raw.len() {
            let mut parser = Frames::default();
            let mut output = Vec::new();
            for chunk in [&raw.as_bytes()[..split], &raw.as_bytes()[split..]] {
                parser.bytes.extend_from_slice(chunk);
                while let Some(frame) = parser.pop(false).unwrap() {
                    inspect_event(&frame, "local").unwrap();
                    output.push(frame);
                }
            }
            assert_eq!(output, parts);
        }
    }

    #[test]
    fn rejects_success_status_errors_and_secret_echoes() {
        for event in [
            "event: error\ndata: {\"message\":\"private\"}\n\n",
            "data: {\"error\":{\"message\":\"private\"}}\n\n",
            "data: {\"type\":\"response.failed\"}\n\n",
            "data: {\"delta\":\"Bearer abcdefgh\"}\n\n",
            "<html>private</html>\n\n",
        ] {
            assert!(inspect_event(event.as_bytes(), "abcdefgh").is_err());
        }
        assert_eq!(
            inspect_event(b"data: {\"type\":\"response.completed\"}\n\n", "abc").unwrap(),
            Marker::Done
        );
    }

    fn upstream(body: impl Into<reqwest::Body>) -> reqwest::Response {
        axum::http::Response::new(body.into()).into()
    }

    #[tokio::test]
    async fn checks_non_stream_json_before_committing() {
        let deadline = Instant::now() + FIRST_BYTE;
        let valid = r#" { "error":null, "choices":[], "extra":123.00 } "#;
        assert_eq!(
            read_json(upstream(valid), "key", &[], deadline, false)
                .await
                .unwrap()
                .0,
            valid
        );
        for invalid in ["", "<html>", r#"{"error":"private"}"#, r#"{"data":"key"}"#] {
            assert!(
                read_json(upstream(invalid), "key", &[], deadline, false)
                    .await
                    .is_err()
            );
        }
    }

    #[tokio::test]
    async fn rejects_empty_or_stalled_upstreams_before_commit() {
        let deadline = Instant::now() + FIRST_BYTE;
        let mut empty = Events::new(upstream(""), "local".into());
        assert_eq!(empty.first(deadline).await, Err(EMPTY));
        let pending = || {
            upstream(reqwest::Body::wrap_stream(stream::pending::<
                Result<Bytes, io::Error>,
            >()))
        };
        let mut stalled = Events::new(pending(), "local".into());
        assert_eq!(stalled.first(Instant::now()).await, Err(FIRST_TIMEOUT));
        assert_eq!(
            read_json(pending(), "local", &[], Instant::now(), false).await,
            Err(FIRST_TIMEOUT)
        );
    }

    #[tokio::test]
    async fn never_forwards_a_midstream_error_in_the_same_network_chunk() {
        let delta = "data: {\"choices\":[]}\n\n";
        let error = "event: error\ndata: {\"message\":\"private\"}\n\n";
        let mut events = Events::new(upstream(format!("{delta}{error}")), "local".into());
        assert_eq!(
            events.first(Instant::now() + FIRST_BYTE).await.unwrap(),
            delta
        );
        assert_eq!(
            events.next().await,
            Err((StatusCode::BAD_GATEWAY, "upstream_error"))
        );
    }

    #[tokio::test]
    async fn finish_reason_allows_usage_before_clean_eof() {
        let first = "data: {\"choices\":[{\"finish_reason\":\"stop\"}]}\n\n";
        let last = "data: {\"usage\":{}}\n\n";
        let mut events = Events::new(upstream(format!("{first}{last}")), "local".into());
        assert_eq!(events.next().await.unwrap().unwrap(), first);
        assert_eq!(events.next().await.unwrap().unwrap(), last);
        assert!(events.next().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn checks_decoded_stream_credentials_and_extra_headers() {
        for key in ["main-key", "extra-key"] {
            let frame = format!(
                "data: {{\"delta\":\"{}\\u0079\"}}\n\n",
                key.trim_end_matches('y')
            );
            let mut events = Events::new(upstream(frame), "main-key".into());
            events.redactions.push("extra-key".into());
            assert_eq!(
                events.first(Instant::now() + FIRST_BYTE).await,
                Err(INVALID)
            );
        }
    }

    #[tokio::test]
    async fn one_chunk_response_keeps_its_allocation_and_fragmented_data_is_joined() {
        let one = Bytes::from(vec![10; 8192]);
        let result = read_bytes(upstream(one.clone()), Instant::now() + FIRST_BYTE)
            .await
            .unwrap();
        assert_eq!(one.as_ptr(), result.as_ptr());
        let chunks = stream::iter(vec![
            Ok::<_, io::Error>(Bytes::new()),
            Ok(Bytes::from_static(b"one")),
            Ok(Bytes::from_static(b"two")),
        ]);
        let result = read_bytes(
            upstream(reqwest::Body::wrap_stream(chunks)),
            Instant::now() + FIRST_BYTE,
        )
        .await
        .unwrap();
        assert_eq!(result, b"onetwo".as_slice());
    }

    #[cfg(not(feature = "postgres"))]
    #[tokio::test]
    async fn downstream_drop_stops_upstream_and_records_once() {
        let dir = tempfile::tempdir().unwrap();
        let (state, writer) = crate::initialize(dir.path()).await.unwrap();
        let db = state.db.clone();
        let relay = Arc::new(Relay {
            state,
            principal: Principal { id: 1, group_id: 2 },
            request_id: "test".into(),
            endpoint: "/chat/completions",
            request: Request {
                model: "m".into(),
                stream: true,
            },
        });
        let delta = "data: {\"choices\":[{\"delta\":{\"content\":\"first\"}}]}\n\n";
        for (id, data) in [(1, delta), (2, "data: [DONE]\n\n"), (3, delta)] {
            let attempt = Attempt {
                relay: relay.clone(),
                upstream_id: id,
                permit: None,
                decision: Decision {
                    policy: crate::Policy::default(),
                    multiplier: None,
                    price_source: "unknown",
                },
                start: Instant::now(),
                timing: Timing::default(),
                output_tokens: None,
                outcome: None,
            };
            let (tx, rx) = mpsc::channel::<Result<Bytes, io::Error>>(1);
            tx.send(Ok(Bytes::from(data))).await.unwrap();
            let response = upstream(reqwest::Body::wrap_stream(ReceiverStream::new(rx)));
            let mut events = Events::new(response, "local".into());
            let first = timeout(Duration::from_secs(2), events.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let mut body = events
                .into_body(first, attempt, StatusCode::OK, None)
                .into_data_stream();
            assert_eq!(body.next().await.unwrap().unwrap(), data);
            if id == 3 {
                drop(tx);
                assert!(body.next().await.unwrap().is_err());
            } else {
                drop(body);
                assert!(tx.is_closed());
            }
        }
        drop(relay);
        timeout(Duration::from_secs(5), writer)
            .await
            .unwrap()
            .unwrap();
        let rows: Vec<(i64, String, bool, bool)> =
            sqlx::query_as("SELECT status, reason, ttft_ms IS NOT NULL, output_tps IS NOT NULL FROM attempts ORDER BY id")
                .fetch_all(&db)
                .await
                .unwrap();
        assert_eq!(
            rows,
            vec![
                (499, "cancelled".into(), true, false),
                (200, "ok".into(), false, false),
                (502, "incomplete_stream".into(), true, false)
            ]
        );
    }
}

#[cfg(all(test, not(feature = "postgres")))]
mod integration;
