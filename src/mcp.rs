//! Native Model Context Protocol (MCP) server over Streamable HTTP (`/mcp`)
//! plus a zero-dependency stdio bridge (`prismgate --mcp`).
//!
//! Authentication reuses existing credentials with strict role separation:
//! - Downstream API key (`sk-wg-...`): group-scoped model & image calling tools.
//! - Admin token (`wg-admin-...`): gateway ops, routing, diagnostics & metered test tools.
use crate::{ApiError, AppState, Principal, secrets};
use anyhow::{Context, Result};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const PROTOCOL_LATEST: &str = "2025-03-26";
const PROTOCOL_LEGACY: &str = "2024-11-05";
const MCP_SESSION_HEADER: &str = "mcp-session-id";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/mcp", post(handle_post))
        .route("/mcp", get(handle_get))
        .route("/mcp", delete(handle_delete))
        .layer(DefaultBodyLimit::max(4 * 1024 * 1024))
}

async fn handle_get() -> Response {
    Response::builder()
        .status(StatusCode::METHOD_NOT_ALLOWED)
        .header(header::ALLOW, "POST, DELETE")
        .body(Body::empty())
        .unwrap_or_else(|_| StatusCode::METHOD_NOT_ALLOWED.into_response())
}

async fn handle_delete() -> StatusCode {
    StatusCode::NO_CONTENT
}

#[derive(Clone)]
enum Caller {
    Admin(String),
    Downstream { token: String, principal: Principal },
}

fn extract_token(headers: &HeaderMap) -> Result<String, ApiError> {
    if let Some(auth) = headers.get(header::AUTHORIZATION) {
        let s = auth.to_str().map_err(|_| ApiError::unauthorized())?;
        let token = s.strip_prefix("Bearer ").ok_or_else(ApiError::unauthorized)?;
        if token.is_empty() || token.len() > 512 || token.bytes().any(|c| c <= 32) {
            return Err(ApiError::unauthorized());
        }
        return Ok(token.to_owned());
    }
    if let Some(key) = headers.get("x-api-key") {
        let token = key.to_str().map_err(|_| ApiError::unauthorized())?;
        if token.is_empty() || token.len() > 512 || token.bytes().any(|c| c <= 32) {
            return Err(ApiError::unauthorized());
        }
        return Ok(token.to_owned());
    }
    Err(ApiError::unauthorized())
}

async fn authenticate(s: &AppState, headers: &HeaderMap) -> Result<Caller, ApiError> {
    let token = extract_token(headers)?;
    let hash = secrets::hash(&token);
    if bool::from(hash.ct_eq(&s.admin_hash)) {
        return Ok(Caller::Admin(token));
    }
    if let Some(principal) = sqlx::query_as::<_, Principal>(
        "SELECT id,group_id FROM downstream_keys WHERE enabled=TRUE AND token_hash=$1",
    )
    .bind(hash.as_slice())
    .fetch_optional(&s.db)
    .await?
    {
        return Ok(Caller::Downstream { token, principal });
    }
    Err(ApiError::unauthorized())
}

#[derive(Deserialize)]
struct RpcRequest {
    jsonrpc: String,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

fn rpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn rpc_err(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        },
    })
}

fn tool_text(text: impl Into<String>, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": text.into() }],
        "isError": is_error,
    })
}

fn tool_json(v: &Value) -> Value {
    let text = serde_json::to_string_pretty(v).unwrap_or_else(|_| v.to_string());
    tool_text(text, false)
}

fn resolve_local_base(s: &AppState, headers: &HeaderMap) -> Result<String, ApiError> {
    if let Some(base) = s.local_base() {
        return Ok(base.to_owned());
    }
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if host.starts_with("127.0.0.1:") || host.starts_with("[::1]:") || host.starts_with("localhost:")
    {
        return Ok(format!("http://{host}"));
    }
    Err(ApiError::internal())
}

fn local_client() -> Result<reqwest::Client, ApiError> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|_| ApiError::internal())
}

async fn local_call(
    base: &str,
    method: Method,
    path: &str,
    token: &str,
    body: Option<Value>,
    extra: &[(&str, &str)],
) -> Result<(StatusCode, Value), String> {
    let client = local_client().map_err(|e| e.safe_message().to_owned())?;
    let mut req = client
        .request(method, format!("{base}{path}"))
        .bearer_auth(token);
    for (k, v) in extra {
        req = req.header(*k, *v);
    }
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Local gateway request failed: {e}"))?;
    let status = resp.status();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Reading response failed: {e}"))?;
    let parsed = serde_json::from_slice::<Value>(&bytes)
        .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes).to_string() }));
    Ok((status, parsed))
}

fn check_ok(status: StatusCode, body: Value) -> Result<Value, String> {
    if status.is_success() {
        Ok(body)
    } else {
        let msg = body["error"]["message"]
            .as_str()
            .or_else(|| body["raw"].as_str())
            .unwrap_or("Gateway returned an error");
        Err(format!("HTTP {}: {msg}", status.as_u16()))
    }
}

fn tool_def(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
        }
    })
}

fn downstream_tools() -> Vec<Value> {
    vec![
        tool_def(
            "gateway_status",
            "Get gateway health and public group status summary.",
            json!({}),
            &[],
        ),
        tool_def(
            "list_models",
            "List all AI models accessible to this downstream API key's group.",
            json!({}),
            &[],
        ),
        tool_def(
            "chat_completion",
            "Call an AI chat model through PrismGate gateway (uses group routing, lowest-cost/balanced scoring, prompt cache sticky, circuit breaker and fallback chains).",
            json!({
                "model": { "type": "string", "description": "Model name from list_models" },
                "prompt": { "type": "string", "description": "User prompt text (shorthand when messages is omitted)" },
                "system": { "type": "string", "description": "Optional system instruction" },
                "messages": {
                    "type": "array",
                    "description": "Optional full OpenAI-style messages array [{role, content}]",
                    "items": { "type": "object" }
                },
                "max_tokens": { "type": "integer", "description": "Optional max output tokens" },
                "temperature": { "type": "number", "description": "Optional sampling temperature (0-2)" },
                "session_id": { "type": "string", "description": "Optional sticky session ID for prompt cache affinity" }
            }),
            &["model"],
        ),
        tool_def(
            "generate_image",
            "Generate an image through PrismGate gateway's image routing & fallback pool.",
            json!({
                "model": { "type": "string", "description": "Image model name (e.g. gpt-image-2)" },
                "prompt": { "type": "string", "description": "Image generation prompt" },
                "size": { "type": "string", "description": "Optional size, e.g. 1024x1024" },
                "n": { "type": "integer", "description": "Number of images (1-4, default 1)" }
            }),
            &["model", "prompt"],
        ),
    ]
}

fn admin_tools() -> Vec<Value> {
    vec![
        tool_def(
            "gateway_status",
            "Get PrismGate gateway health, version, DB engine, live runtime performance metrics, and all group statuses.",
            json!({}),
            &[],
        ),
        tool_def(
            "list_groups",
            "List all routing groups with their strategies, fallback chains, active probe intervals, and member counts.",
            json!({}),
            &[],
        ),
        tool_def(
            "list_upstreams",
            "List all configured upstream sites with balance, effective multiplier, billing status, models, and enabled state (never exposes API keys).",
            json!({
                "group_id": { "type": "integer", "description": "Optional filter by group ID" }
            }),
            &[],
        ),
        tool_def(
            "list_models",
            "List available models across enabled upstreams.",
            json!({
                "group_id": { "type": "integer", "description": "Optional filter by group ID" }
            }),
            &[],
        ),
        tool_def(
            "route_preview",
            "Dry-run routing & fallback chain preview for a group and model (zero cost, no upstream call).",
            json!({
                "group_id": { "type": "integer", "description": "Target group ID" },
                "model": { "type": "string", "description": "Client model name or alias" },
                "workload": { "type": "string", "enum": ["text", "image"], "description": "Request type (default text)" },
                "input_tokens": { "type": "integer", "description": "Simulated input tokens (default 1000)" },
                "output_tokens": { "type": "integer", "description": "Simulated output tokens (default 1024)" }
            }),
            &["group_id", "model"],
        ),
        tool_def(
            "get_insights",
            "Get analytics for recent traffic: request counts, TTFT P50/P95, TPS P50/P95, failure causes, rescued failovers, and cost/revenue.",
            json!({
                "hours": { "type": "integer", "enum": [1, 6, 24, 168, 720], "description": "Lookback window in hours (default 24)" },
                "group_id": { "type": "integer", "description": "Optional group filter" },
                "upstream_id": { "type": "integer", "description": "Optional upstream filter" },
                "model": { "type": "string", "description": "Optional model filter" },
                "workload": { "type": "string", "enum": ["text", "image"], "description": "Optional workload filter" }
            }),
            &[],
        ),
        tool_def(
            "recent_requests",
            "Inspect recent upstream request attempts and dispatch selection logs.",
            json!({
                "group_id": { "type": "integer", "description": "Optional group ID filter" },
                "request_id": { "type": "string", "description": "Optional exact request ID filter" },
                "limit": { "type": "integer", "description": "Max records (1-100, default 20)" }
            }),
            &[],
        ),
        tool_def(
            "sync_upstream",
            "Refresh an upstream's model catalog and/or Sub2API/New API balance & multiplier.",
            json!({
                "upstream_id": { "type": "integer", "description": "Upstream ID" },
                "sync_models": { "type": "boolean", "description": "Sync /v1/models (default true)" },
                "sync_billing": { "type": "boolean", "description": "Sync balance and multiplier (default true)" }
            }),
            &["upstream_id"],
        ),
        tool_def(
            "probe_upstream",
            "Run a live active health probe on a specific group, upstream, and model.",
            json!({
                "group_id": { "type": "integer", "description": "Group ID" },
                "upstream_id": { "type": "integer", "description": "Upstream ID" },
                "model": { "type": "string", "description": "Model name to probe" }
            }),
            &["group_id", "upstream_id", "model"],
        ),
        tool_def(
            "reset_circuit",
            "Reset circuit breaker and cooldown state for a group/upstream/model.",
            json!({
                "group_id": { "type": "integer", "description": "Group ID" },
                "upstream_id": { "type": "integer", "description": "Upstream ID" },
                "model": { "type": "string", "description": "Model name" }
            }),
            &["group_id", "upstream_id", "model"],
        ),
        tool_def(
            "update_group_policy",
            "Merge and save routing policy updates for a group (strategy, probes, prompt cache sticky, slow demotion thresholds, max output tokens, model fallback chains).",
            json!({
                "group_id": { "type": "integer", "description": "Group ID" },
                "strategy": { "type": "string", "enum": ["priority", "lowest_cost", "fastest", "balanced", "weighted", "adaptive", "stable_first", "failover", "inherit"] },
                "probe_enabled": { "type": "boolean" },
                "probe_interval_minutes": { "type": "integer" },
                "prompt_cache_sticky": { "type": "boolean" },
                "sticky_seconds": { "type": "integer" },
                "slow_ttft_ms": { "type": "integer" },
                "min_tps": { "type": "integer" },
                "max_output_tokens": { "type": "integer" },
                "max_attempts": { "type": "integer" },
                "breaker_enabled": { "type": "boolean" },
                "failure_threshold": { "type": "integer" },
                "cooldown_seconds": { "type": "integer" },
                "model_fallbacks": { "type": "object", "description": "Map of source model -> array of fallback models" }
            }),
            &["group_id"],
        ),
        tool_def(
            "sync_official_prices",
            "Sync official USD/1M-token model reference prices (models_dev from anomalyco/models.dev, builtin, openrouter, litellm, or custom HTTPS URL).",
            json!({
                "source": { "type": "string", "enum": ["models_dev", "builtin", "openrouter", "litellm", "url"], "description": "Price source (default models_dev)" },
                "url": { "type": "string", "description": "Required when source=url" },
                "scope": { "type": "string", "enum": ["active", "all"], "description": "Sync only active models or full catalog (default active)" },
                "overwrite": { "type": "boolean", "description": "Overwrite existing prices (default false)" },
                "dry_run": { "type": "boolean", "description": "Preview without writing (default true)" }
            }),
            &[],
        ),
        tool_def(
            "toggle_upstream",
            "Enable or disable an upstream station.",
            json!({
                "upstream_id": { "type": "integer", "description": "Upstream ID" },
                "enabled": { "type": "boolean", "description": "true to enable, false to disable" }
            }),
            &["upstream_id", "enabled"],
        ),
        tool_def(
            "create_key",
            "Create a new downstream API key bound to a group (returns the one-time key).",
            json!({
                "name": { "type": "string", "description": "Key display name" },
                "group_id": { "type": "integer", "description": "Target group ID" }
            }),
            &["name", "group_id"],
        ),
        tool_def(
            "chat_completion",
            "Run a metered chat completion through the gateway using an existing downstream key ID (requires confirm_billing=true).",
            json!({
                "key_id": { "type": "integer", "description": "Enabled downstream key ID" },
                "model": { "type": "string", "description": "Model name" },
                "prompt": { "type": "string", "description": "User prompt text" },
                "system": { "type": "string", "description": "Optional system instruction" },
                "messages": { "type": "array", "items": { "type": "object" } },
                "max_tokens": { "type": "integer" },
                "temperature": { "type": "number" },
                "confirm_billing": { "type": "boolean", "description": "Must be true to confirm a billable upstream call" }
            }),
            &["key_id", "model", "confirm_billing"],
        ),
        tool_def(
            "generate_image",
            "Run a metered image generation through the gateway using an existing downstream key ID (requires confirm_billing=true).",
            json!({
                "key_id": { "type": "integer", "description": "Enabled downstream key ID" },
                "model": { "type": "string", "description": "Image model name" },
                "prompt": { "type": "string", "description": "Image generation prompt" },
                "size": { "type": "string", "description": "Optional size, e.g. 1024x1024" },
                "n": { "type": "integer", "description": "Number of images (1-4)" },
                "confirm_billing": { "type": "boolean", "description": "Must be true to confirm a billable upstream call" }
            }),
            &["key_id", "model", "prompt", "confirm_billing"],
        ),
    ]
}

fn build_chat_body(args: &Value) -> Result<Value, String> {
    let model = args["model"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing required string parameter: model".to_owned())?;
    let mut messages = if let Some(arr) = args["messages"].as_array() {
        arr.clone()
    } else if let Some(prompt) = args["prompt"].as_str() {
        vec![json!({ "role": "user", "content": prompt })]
    } else {
        return Err("Provide either 'prompt' or 'messages'".to_owned());
    };
    if let Some(sys) = args["system"].as_str().filter(|s| !s.is_empty()) {
        messages.insert(0, json!({ "role": "system", "content": sys }));
    }
    let mut body = json!({
        "model": model,
        "stream": false,
        "messages": messages,
    });
    if let Some(n) = args["max_tokens"].as_u64() {
        body["max_tokens"] = json!(n);
    }
    if let Some(t) = args["temperature"].as_f64() {
        body["temperature"] = json!(t);
    }
    Ok(body)
}

fn format_chat_result(resp: Value) -> Value {
    let msg = &resp["choices"][0]["message"];
    let content = msg["content"].as_str().unwrap_or("");
    let reasoning = msg["reasoning_content"].as_str().unwrap_or("");
    let text = if !content.is_empty() {
        content.to_owned()
    } else if !reasoning.is_empty() {
        reasoning.to_owned()
    } else {
        serde_json::to_string_pretty(&resp).unwrap_or_else(|_| resp.to_string())
    };
    let mut meta = Vec::new();
    if let Some(m) = resp["model"].as_str() {
        meta.push(format!("model={m}"));
    }
    if let Some(u) = resp.get("usage").filter(|u| u.is_object())
        && let Some(total) = u["total_tokens"].as_i64()
    {
        meta.push(format!("tokens={total}"));
    }
    let out = if meta.is_empty() {
        text
    } else {
        format!("{text}\n\n[{}]", meta.join(", "))
    };
    tool_text(out, false)
}

fn format_image_result(model: &str, resp: Value) -> Value {
    let items = resp["data"].as_array().cloned().unwrap_or_default();
    let mut content = Vec::new();
    let mut urls = Vec::new();
    let mut b64_count = 0usize;
    for item in &items {
        if let Some(url) = item["url"].as_str() {
            urls.push(url.to_owned());
        }
        if let Some(b64) = item["b64_json"].as_str()
            && !b64.is_empty()
        {
            b64_count += 1;
            content.push(json!({
                "type": "image",
                "data": b64,
                "mimeType": "image/png",
            }));
        }
    }
    let summary = json!({
        "model": model,
        "count": items.len(),
        "inline_images": b64_count,
        "urls": urls,
    });
    content.insert(
        0,
        json!({
            "type": "text",
            "text": serde_json::to_string_pretty(&summary).unwrap_or_else(|_| summary.to_string()),
        }),
    );
    json!({
        "content": content,
        "isError": false,
    })
}

async fn execute_downstream_tool(
    base: &str,
    token: &str,
    principal: Principal,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    match name {
        "gateway_status" => {
            let (st1, h) = local_call(base, Method::GET, "/health", token, None, &[]).await?;
            let health = check_ok(st1, h)?;
            let (st2, g) = local_call(base, Method::GET, "/health/groups", token, None, &[]).await?;
            let groups = check_ok(st2, g)?;
            Ok(tool_json(&json!({
                "health": health,
                "group_id": principal.group_id,
                "groups": groups["groups"],
            })))
        }
        "list_models" => {
            let (st, v) = local_call(base, Method::GET, "/v1/models", token, None, &[]).await?;
            let ok = check_ok(st, v)?;
            let ids: Vec<&str> = ok["data"]
                .as_array()
                .map(|a| a.iter().filter_map(|m| m["id"].as_str()).collect())
                .unwrap_or_default();
            Ok(tool_json(&json!({
                "group_id": principal.group_id,
                "count": ids.len(),
                "models": ids,
            })))
        }
        "chat_completion" => {
            let body = build_chat_body(args)?;
            let mut extra = Vec::new();
            let sid = args["session_id"].as_str().unwrap_or("");
            if !sid.is_empty() {
                extra.push(("x-session-id", sid));
            }
            let (st, v) = local_call(
                base,
                Method::POST,
                "/v1/chat/completions",
                token,
                Some(body),
                &extra,
            )
            .await?;
            Ok(format_chat_result(check_ok(st, v)?))
        }
        "generate_image" => {
            let model = args["model"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing required parameter: model".to_owned())?;
            let prompt = args["prompt"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing required parameter: prompt".to_owned())?;
            let mut body = json!({ "model": model, "prompt": prompt });
            if let Some(size) = args["size"].as_str().filter(|s| !s.is_empty()) {
                body["size"] = json!(size);
            }
            if let Some(n) = args["n"].as_u64() {
                body["n"] = json!(n.clamp(1, 4));
            }
            let (st, v) = local_call(
                base,
                Method::POST,
                "/v1/images/generations",
                token,
                Some(body),
                &[],
            )
            .await?;
            Ok(format_image_result(model, check_ok(st, v)?))
        }
        _ => Err(format!("Unknown tool: {name}")),
    }
}

async fn execute_admin_tool(
    base: &str,
    token: &str,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    match name {
        "gateway_status" => {
            let (st1, h) = local_call(base, Method::GET, "/health", token, None, &[]).await?;
            let (st2, p) =
                local_call(base, Method::GET, "/admin/performance", token, None, &[]).await?;
            let (st3, g) = local_call(base, Method::GET, "/health/groups", token, None, &[]).await?;
            Ok(tool_json(&json!({
                "health": check_ok(st1, h)?,
                "performance": check_ok(st2, p)?,
                "groups": check_ok(st3, g)?["groups"],
            })))
        }
        "list_groups" => {
            let (st, v) = local_call(base, Method::GET, "/admin/groups", token, None, &[]).await?;
            Ok(tool_json(&check_ok(st, v)?))
        }
        "list_upstreams" => {
            let (st, v) =
                local_call(base, Method::GET, "/admin/upstreams", token, None, &[]).await?;
            let ok = check_ok(st, v)?;
            let filter_gid = args["group_id"].as_i64();
            let items: Vec<Value> = ok["data"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|u| {
                    filter_gid.is_none_or(|gid| {
                        u["group_ids"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|x| x.as_i64() == Some(gid)))
                    })
                })
                .map(|u| {
                    let b = &u["billing"];
                    json!({
                        "id": u["id"],
                        "name": u["name"],
                        "base_url": u["base_url"],
                        "key_hint": u["key_hint"],
                        "enabled": u["enabled"],
                        "priority": u["priority"],
                        "group_ids": u["group_ids"],
                        "protocol": u["options"]["protocol"],
                        "billing_provider": u["billing_provider"],
                        "balance": b["balance"],
                        "currency": b["currency"],
                        "multiplier": b["multiplier"],
                        "billing_status": b["status"],
                        "probe_model": u["probe_model"],
                        "models": u["models"],
                    })
                })
                .collect();
            Ok(tool_json(&json!({ "count": items.len(), "data": items })))
        }
        "list_models" => {
            let (st, v) =
                local_call(base, Method::GET, "/admin/upstreams", token, None, &[]).await?;
            let ok = check_ok(st, v)?;
            let filter_gid = args["group_id"].as_i64();
            let mut models = std::collections::BTreeSet::new();
            for u in ok["data"].as_array().into_iter().flatten() {
                if u["enabled"] != true {
                    continue;
                }
                if let Some(gid) = filter_gid
                    && !u["group_ids"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|x| x.as_i64() == Some(gid)))
                {
                    continue;
                }
                for m in u["models"].as_array().into_iter().flatten() {
                    if let Some(s) = m.as_str() {
                        models.insert(s.to_owned());
                    }
                }
            }
            let list: Vec<String> = models.into_iter().collect();
            Ok(tool_json(&json!({ "count": list.len(), "models": list })))
        }
        "route_preview" => {
            let gid = args["group_id"]
                .as_i64()
                .ok_or_else(|| "Missing integer parameter: group_id".to_owned())?;
            let model = args["model"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing string parameter: model".to_owned())?;
            let body = json!({
                "group_id": gid,
                "model": model,
                "workload": args["workload"].as_str().unwrap_or("text"),
                "input_tokens": args["input_tokens"].as_i64().unwrap_or(1000),
                "output_tokens": args["output_tokens"].as_i64().unwrap_or(1024),
            });
            let (st, v) = local_call(
                base,
                Method::POST,
                "/admin/dispatch/preview",
                token,
                Some(body),
                &[],
            )
            .await?;
            Ok(tool_json(&check_ok(st, v)?))
        }
        "get_insights" => {
            let mut qs = Vec::new();
            if let Some(h) = args["hours"].as_i64() {
                qs.push(format!("hours={h}"));
            }
            if let Some(g) = args["group_id"].as_i64() {
                qs.push(format!("group_id={g}"));
            }
            if let Some(u) = args["upstream_id"].as_i64() {
                qs.push(format!("upstream_id={u}"));
            }
            if let Some(w) = args["workload"].as_str() {
                qs.push(format!("workload={w}"));
            }
            if let Some(m) = args["model"].as_str().filter(|s| !s.is_empty()) {
                let encoded = url::form_urlencoded::byte_serialize(m.as_bytes()).collect::<String>();
                qs.push(format!("model={encoded}"));
            }
            let path = if qs.is_empty() {
                "/admin/insights".to_owned()
            } else {
                format!("/admin/insights?{}", qs.join("&"))
            };
            let (st, v) = local_call(base, Method::GET, &path, token, None, &[]).await?;
            Ok(tool_json(&check_ok(st, v)?))
        }
        "recent_requests" => {
            let limit = args["limit"].as_i64().unwrap_or(20).clamp(1, 100);
            let mut qs = vec![format!("limit={limit}")];
            if let Some(g) = args["group_id"].as_i64() {
                qs.push(format!("group_id={g}"));
            }
            if let Some(r) = args["request_id"].as_str().filter(|s| !s.is_empty()) {
                let encoded = url::form_urlencoded::byte_serialize(r.as_bytes()).collect::<String>();
                qs.push(format!("request_id={encoded}"));
            }
            let q = qs.join("&");
            let (st1, reqs) =
                local_call(base, Method::GET, &format!("/admin/requests?{q}"), token, None, &[])
                    .await?;
            let (st2, logs) = local_call(
                base,
                Method::GET,
                &format!("/admin/dispatch/logs?{q}"),
                token,
                None,
                &[],
            )
            .await?;
            Ok(tool_json(&json!({
                "requests": check_ok(st1, reqs)?["data"],
                "dispatch_logs": check_ok(st2, logs)?["data"],
            })))
        }
        "sync_upstream" => {
            let uid = args["upstream_id"]
                .as_i64()
                .ok_or_else(|| "Missing integer parameter: upstream_id".to_owned())?;
            let sync_models = args["sync_models"].as_bool().unwrap_or(true);
            let sync_billing = args["sync_billing"].as_bool().unwrap_or(true);
            let mut out = json!({ "upstream_id": uid });
            if sync_models {
                let (st, v) = local_call(
                    base,
                    Method::POST,
                    &format!("/admin/upstreams/{uid}/sync"),
                    token,
                    None,
                    &[],
                )
                .await?;
                out["models_sync"] = check_ok(st, v)?;
            }
            if sync_billing {
                let (st, v) = local_call(
                    base,
                    Method::POST,
                    &format!("/admin/upstreams/{uid}/billing"),
                    token,
                    None,
                    &[],
                )
                .await?;
                out["billing_sync"] = check_ok(st, v)?;
            }
            Ok(tool_json(&out))
        }
        "probe_upstream" | "reset_circuit" => {
            let gid = args["group_id"]
                .as_i64()
                .ok_or_else(|| "Missing integer parameter: group_id".to_owned())?;
            let uid = args["upstream_id"]
                .as_i64()
                .ok_or_else(|| "Missing integer parameter: upstream_id".to_owned())?;
            let model = args["model"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing string parameter: model".to_owned())?;
            let action = if name == "probe_upstream" {
                "probe"
            } else {
                "reset"
            };
            let (st, v) = local_call(
                base,
                Method::POST,
                &format!("/admin/groups/{gid}/{action}"),
                token,
                Some(json!({ "upstream_id": uid, "model": model })),
                &[],
            )
            .await?;
            Ok(tool_json(&check_ok(st, v)?))
        }
        "update_group_policy" => {
            let gid = args["group_id"]
                .as_i64()
                .ok_or_else(|| "Missing integer parameter: group_id".to_owned())?;
            let (st, g_list) =
                local_call(base, Method::GET, "/admin/groups", token, None, &[]).await?;
            let groups = check_ok(st, g_list)?;
            let current = groups["data"]
                .as_array()
                .and_then(|a| a.iter().find(|g| g["id"].as_i64() == Some(gid)))
                .ok_or_else(|| format!("Group {gid} not found"))?;
            let mut merged = current["policy"].clone();
            let obj = merged
                .as_object_mut()
                .ok_or_else(|| "Invalid existing group policy".to_owned())?;
            for key in [
                "strategy",
                "breaker_enabled",
                "failure_threshold",
                "cooldown_seconds",
                "recovery_threshold",
                "probe_enabled",
                "probe_interval_minutes",
                "probe_all_models",
                "max_attempts",
                "same_site_retries",
                "retry_delay_ms",
                "sticky_seconds",
                "queue_ms",
                "slow_ttft_ms",
                "min_tps",
                "prompt_cache_sticky",
                "max_output_tokens",
                "model_fallbacks",
            ] {
                if let Some(val) = args.get(key)
                    && !val.is_null()
                {
                    obj.insert(key.to_owned(), val.clone());
                }
            }
            let (st2, saved) = local_call(
                base,
                Method::PUT,
                &format!("/admin/groups/{gid}/policy"),
                token,
                Some(merged),
                &[],
            )
            .await?;
            Ok(tool_json(&check_ok(st2, saved)?))
        }
        "sync_official_prices" => {
            let mut body = json!({
                "source": args["source"].as_str().unwrap_or("models_dev"),
                "scope": args["scope"].as_str().unwrap_or("active"),
                "overwrite": args["overwrite"].as_bool().unwrap_or(false),
                "dry_run": args["dry_run"].as_bool().unwrap_or(true),
            });
            if let Some(u) = args["url"].as_str().filter(|s| !s.is_empty()) {
                body["url"] = json!(u);
            }
            let (st, v) = local_call(
                base,
                Method::POST,
                "/admin/procurement/sync-prices",
                token,
                Some(body),
                &[],
            )
            .await?;
            Ok(tool_json(&check_ok(st, v)?))
        }
        "toggle_upstream" => {
            let uid = args["upstream_id"]
                .as_i64()
                .ok_or_else(|| "Missing integer parameter: upstream_id".to_owned())?;
            let enabled = args["enabled"]
                .as_bool()
                .ok_or_else(|| "Missing boolean parameter: enabled".to_owned())?;
            let (st, u) = local_call(
                base,
                Method::GET,
                &format!("/admin/upstreams/{uid}"),
                token,
                None,
                &[],
            )
            .await?;
            let cur = check_ok(st, u)?;
            let rev = cur["revision"]
                .as_i64()
                .ok_or_else(|| "Missing upstream revision".to_owned())?;
            let (st2, res) = local_call(
                base,
                Method::PATCH,
                &format!("/admin/upstreams/{uid}"),
                token,
                Some(json!({ "revision": rev, "enabled": enabled })),
                &[],
            )
            .await?;
            Ok(tool_json(&check_ok(st2, res)?))
        }
        "create_key" => {
            let key_name = args["name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing string parameter: name".to_owned())?;
            let gid = args["group_id"]
                .as_i64()
                .ok_or_else(|| "Missing integer parameter: group_id".to_owned())?;
            let (st, v) = local_call(
                base,
                Method::POST,
                "/admin/keys",
                token,
                Some(json!({ "name": key_name, "group_id": gid })),
                &[],
            )
            .await?;
            Ok(tool_json(&check_ok(st, v)?))
        }
        "chat_completion" => {
            if args["confirm_billing"].as_bool() != Some(true) {
                return Err("Set confirm_billing=true to execute a billable upstream call".into());
            }
            let kid = args["key_id"]
                .as_i64()
                .ok_or_else(|| "Missing integer parameter: key_id".to_owned())?
                .to_string();
            let body = build_chat_body(args)?;
            let (st, v) = local_call(
                base,
                Method::POST,
                "/admin/playground/chat/completions",
                token,
                Some(body),
                &[("x-confirm-billing", "true"), ("x-test-key-id", &kid)],
            )
            .await?;
            Ok(format_chat_result(check_ok(st, v)?))
        }
        "generate_image" => {
            if args["confirm_billing"].as_bool() != Some(true) {
                return Err("Set confirm_billing=true to execute a billable upstream call".into());
            }
            let kid = args["key_id"]
                .as_i64()
                .ok_or_else(|| "Missing integer parameter: key_id".to_owned())?
                .to_string();
            let model = args["model"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing required parameter: model".to_owned())?;
            let prompt = args["prompt"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing required parameter: prompt".to_owned())?;
            let mut body = json!({ "model": model, "prompt": prompt });
            if let Some(size) = args["size"].as_str().filter(|s| !s.is_empty()) {
                body["size"] = json!(size);
            }
            if let Some(n) = args["n"].as_u64() {
                body["n"] = json!(n.clamp(1, 4));
            }
            let (st, v) = local_call(
                base,
                Method::POST,
                "/admin/playground/images/generations",
                token,
                Some(body),
                &[("x-confirm-billing", "true"), ("x-test-key-id", &kid)],
            )
            .await?;
            Ok(format_image_result(model, check_ok(st, v)?))
        }
        _ => Err(format!("Unknown tool: {name}")),
    }
}

async fn handle_post(
    State(s): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RpcRequest>,
) -> Result<Response, ApiError> {
    let caller = authenticate(&s, &headers).await?;
    if req.jsonrpc != "2.0" {
        return Ok(Json(rpc_err(
            req.id.unwrap_or(Value::Null),
            -32600,
            "Invalid JSON-RPC version",
        ))
        .into_response());
    }
    // Notifications have no `id` and expect HTTP 202 Accepted with empty body.
    let Some(id) = req.id else {
        return Ok(StatusCode::ACCEPTED.into_response());
    };

    let existing_session = headers
        .get(MCP_SESSION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let mut session_out = existing_session;

    let payload = match req.method.as_str() {
        "initialize" => {
            let requested = req.params["protocolVersion"].as_str().unwrap_or("");
            let version = match requested {
                PROTOCOL_LATEST | PROTOCOL_LEGACY => requested,
                _ => PROTOCOL_LATEST,
            };
            if session_out.is_none() {
                session_out = Some(crate::random_id());
            }
            rpc_ok(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": {
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "prismgate",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": match caller {
                        Caller::Admin(_) => "PrismGate AI API Gateway MCP (Admin mode): inspect status/insights/requests, preview & update routing policies, run health probes, sync prices/upstreams, and test models.",
                        Caller::Downstream { .. } => "PrismGate AI API Gateway MCP (Group Key mode): list available models, run chat completions, and generate images routed through this key's group.",
                    }
                }),
            )
        }
        "ping" => rpc_ok(id, json!({})),
        "tools/list" => {
            let tools = match caller {
                Caller::Admin(_) => admin_tools(),
                Caller::Downstream { .. } => downstream_tools(),
            };
            rpc_ok(id, json!({ "tools": tools }))
        }
        "tools/call" => {
            let tool_name = req.params["name"].as_str().unwrap_or("");
            let args = req.params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            if tool_name.is_empty() {
                rpc_err(id, -32602, "Missing tool name")
            } else {
                let base = resolve_local_base(&s, &headers)?;
                let outcome = match caller {
                    Caller::Admin(token) => execute_admin_tool(&base, &token, tool_name, &args).await,
                    Caller::Downstream { token, principal } => {
                        execute_downstream_tool(&base, &token, principal, tool_name, &args).await
                    }
                };
                match outcome {
                    Ok(result) => rpc_ok(id, result),
                    Err(msg) => rpc_ok(id, tool_text(msg, true)),
                }
            }
        }
        other => rpc_err(id, -32601, format!("Method not found: {other}")),
    };

    let mut resp = Json(payload).into_response();
    if let Some(sid) = session_out
        && let Ok(hv) = HeaderValue::from_str(&sid)
    {
        resp.headers_mut()
            .insert(HeaderName::from_static(MCP_SESSION_HEADER), hv);
    }
    Ok(resp)
}

/// Stdio MCP bridge (`prismgate --mcp`): forwards newline-delimited JSON-RPC 2.0
/// between stdin/stdout and the running gateway's Streamable HTTP `/mcp` endpoint.
pub async fn run_stdio(home: &Path) -> Result<()> {
    let url = crate::env_var("PRISMGATE_MCP_URL", "WG_MCP_URL").unwrap_or_else(|| {
        let port = crate::env_var("PRISMGATE_PORT", "WG_PORT").unwrap_or_else(|| "8091".into());
        format!("http://127.0.0.1:{port}/mcp")
    });
    let token = match crate::env_var("PRISMGATE_MCP_TOKEN", "WG_MCP_TOKEN") {
        Some(t) if !t.trim().is_empty() => t.trim().to_owned(),
        _ => std::fs::read_to_string(home.join("admin.token"))
            .with_context(|| {
                format!(
                    "Set PRISMGATE_MCP_TOKEN (or WG_MCP_TOKEN) or ensure {}/admin.token exists",
                    home.display()
                )
            })?
            .trim()
            .to_owned(),
    };
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(120))
        .build()?;

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    let mut session_id: Option<String> = None;

    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => {
                let err = rpc_err(Value::Null, -32700, "Parse error");
                stdout.write_all(err.to_string().as_bytes()).await?;
                stdout.write_all(b"\n").await?;
                stdout.flush().await?;
                continue;
            }
        };
        let mut req = client
            .post(&url)
            .bearer_auth(&token)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json")
            .body(trimmed.to_owned());
        if let Some(sid) = &session_id {
            req = req.header(MCP_SESSION_HEADER, sid);
        }
        match req.send().await {
            Ok(resp) => {
                if let Some(sid) = resp
                    .headers()
                    .get(MCP_SESSION_HEADER)
                    .and_then(|v| v.to_str().ok())
                {
                    session_id = Some(sid.to_owned());
                }
                let status = resp.status();
                let body = resp.bytes().await.unwrap_or_default();
                if status == StatusCode::ACCEPTED || body.is_empty() {
                    continue;
                }
                if !status.is_success() {
                    if let Some(id) = parsed.get("id").cloned() {
                        let msg = format!(
                            "Gateway MCP HTTP {}: {}",
                            status.as_u16(),
                            String::from_utf8_lossy(&body)
                        );
                        let err = rpc_err(id, -32000, msg);
                        stdout.write_all(err.to_string().as_bytes()).await?;
                        stdout.write_all(b"\n").await?;
                        stdout.flush().await?;
                    }
                    continue;
                }
                stdout.write_all(&body).await?;
                if !body.ends_with(b"\n") {
                    stdout.write_all(b"\n").await?;
                }
                stdout.flush().await?;
            }
            Err(e) => {
                if let Some(id) = parsed.get("id").cloned() {
                    let err = rpc_err(id, -32000, format!("Cannot reach {url}: {e}"));
                    stdout.write_all(err.to_string().as_bytes()).await?;
                    stdout.write_all(b"\n").await?;
                    stdout.flush().await?;
                }
            }
        }
    }
    Ok(())
}

#[cfg(all(test, not(feature = "postgres")))]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn mcp_supports_admin_and_downstream_sessions_over_streamable_http() {
        let dir = tempfile::tempdir().unwrap();
        let (state, writer) = crate::initialize(dir.path()).await.unwrap();
        sqlx::query("INSERT INTO groups(id,name) VALUES(1,'MCPGroup')")
            .execute(&state.db)
            .await
            .unwrap();
        let down_key = "sk-wg-mcp-test-token";
        sqlx::query("INSERT INTO downstream_keys(id,name,group_id,token_hash,key_hint) VALUES(1,'mcp',1,?,'test')")
            .bind(crate::secrets::hash(down_key).as_slice())
            .execute(&state.db)
            .await
            .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        state.set_local_base(format!("http://{addr}"));
        let srv = tokio::spawn(async move {
            axum::serve(listener, crate::router(state)).await.unwrap();
        });

        let admin = std::fs::read_to_string(dir.path().join("admin.token"))
            .unwrap()
            .trim()
            .to_owned();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://{addr}/mcp");

        // Unauthenticated rejected with 401
        let unauth = client
            .post(&url)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), 401);

        // Admin initialize + tools/list + list_groups tool call
        let init = client
            .post(&url)
            .bearer_auth(&admin)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}))
            .send()
            .await
            .unwrap();
        assert_eq!(init.status(), 200);
        assert!(init.headers().contains_key(MCP_SESSION_HEADER));
        let init_body: Value = init.json().await.unwrap();
        assert_eq!(init_body["result"]["protocolVersion"], "2025-03-26");

        let notif = client
            .post(&url)
            .bearer_auth(&admin)
            .json(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
            .send()
            .await
            .unwrap();
        assert_eq!(notif.status(), 202);

        let list: Value = client
            .post(&url)
            .bearer_auth(&admin)
            .json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"gateway_status"));
        assert!(names.contains(&"route_preview"));
        assert!(names.contains(&"update_group_policy"));

        let call_res: Value = client
            .post(&url)
            .bearer_auth(&admin)
            .json(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_groups","arguments":{}}}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(call_res["result"]["isError"], false);
        assert!(
            call_res["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("MCPGroup")
        );

        // Downstream key gets only inference/group tools and cannot invoke admin tools
        let d_list: Value = client
            .post(&url)
            .bearer_auth(down_key)
            .json(&json!({"jsonrpc":"2.0","id":4,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let d_names: Vec<&str> = d_list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(
            d_names,
            vec!["gateway_status", "list_models", "chat_completion", "generate_image"]
        );

        let denied: Value = client
            .post(&url)
            .bearer_auth(down_key)
            .json(&json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"list_upstreams","arguments":{}}}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(denied["result"]["isError"], true);

        srv.abort();
        writer.abort();
    }
}
