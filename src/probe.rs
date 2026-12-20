//! One bounded, synthetic request. Only fixed outcome codes leave this module.
use std::time::Duration;

use reqwest::{Client, StatusCode, header};
use serde_json::{Value, json};

const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_BYTES: usize = 64 * 1024;

#[cfg(test)]
async fn check(
    client: &Client,
    base: &str,
    key: &str,
    model: &str,
    endpoint: &str,
) -> &'static str {
    run(client, base, key, model, endpoint, false).await
}
/// The caller supplies the upstream's normalized /v1 base and redirect-free client.
pub(crate) async fn run(
    client: &Client,
    base: &str,
    key: &str,
    model: &str,
    endpoint: &str,
    stream: bool,
) -> &'static str {
    if !base.ends_with("/v1")
        || key.is_empty()
        || key.len() > 4096
        || !key.bytes().all(|b| b.is_ascii_graphic())
        || model.is_empty()
        || model.len() > 512
        || model.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return "client_error";
    }
    let req = match endpoint {
        "chat" | "responses" | "anthropic" => {
            let (path, payload) = match endpoint {
                "responses" => (
                    "/responses",
                    json!({"model":model,"stream":stream,"max_output_tokens":16,"input":"Reply OK","store":false}),
                ),
                other => (
                    if other == "anthropic" {
                        "/messages"
                    } else {
                        "/chat/completions"
                    },
                    json!({"model":model,"stream":stream,"max_tokens":16,"messages":[{"role":"user","content":"Reply OK"}]}),
                ),
            };
            let req = client.post(format!("{base}{path}")).json(&payload);
            if endpoint == "anthropic" {
                req.header("x-api-key", key)
                    .header("anthropic-version", "2023-06-01")
            } else {
                req.bearer_auth(key)
            }
        }
        "gemini" => {
            let root = base.trim_end_matches("/v1").trim_end_matches("/v1beta");
            let path = if stream {
                "streamGenerateContent?alt=sse"
            } else {
                "generateContent"
            };
            let model = model.strip_prefix("models/").unwrap_or(model);
            if !model
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            {
                return "client_error";
            }
            client.post(format!("{root}/v1beta/models/{model}:{path}")).header("x-goog-api-key",key)
                .json(&json!({"contents":[{"role":"user","parts":[{"text":"Reply OK"}]}],"generationConfig":{"maxOutputTokens":16}}))
        }
        _ => return "client_error",
    };
    let mut response = match req
        .header(
            header::ACCEPT,
            if stream {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
        .header(header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en;q=0.8")
        .header(header::ACCEPT_ENCODING, "identity")
        .timeout(TIMEOUT)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => return failure(error),
    };
    match response.status() {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return "upstream_auth",
        StatusCode::TOO_MANY_REQUESTS => return "rate_limited",
        status if status.is_client_error() => return "probe_rejected",
        status if !status.is_success() => return "upstream_error",
        _ => {}
    }
    if response
        .content_length()
        .is_some_and(|n| n > MAX_BYTES as u64)
    {
        return "invalid_response";
    }
    let mut body = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if chunk.len() > MAX_BYTES - body.len() => return "invalid_response",
            Ok(Some(chunk)) => body.extend_from_slice(&chunk),
            Ok(None) => {
                return if stream {
                    inspect_stream(&body, endpoint)
                } else {
                    inspect(&body, endpoint)
                };
            }
            Err(error) => return failure(error),
        }
    }
}

fn inspect_stream(bytes: &[u8], endpoint: &str) -> &'static str {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return "invalid_response";
    };
    let (mut seen, mut ended) = (false, false);
    for line in text.lines() {
        let Some(raw) = line.strip_prefix("data:").map(str::trim) else {
            continue;
        };
        if raw == "[DONE]" {
            ended = true;
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(raw) else {
            return "invalid_response";
        };
        if !v["error"].is_null()
            || matches!(
                v["type"].as_str(),
                Some("error" | "response.failed" | "response.incomplete")
            )
        {
            return "upstream_error";
        }
        match endpoint {
            "chat" => {
                seen |= has_text(&v["choices"][0]["delta"]["content"])
                    || has_text(&v["choices"][0]["delta"]["reasoning_content"]);
                ended |= v["choices"][0]["finish_reason"].is_string();
            }
            "responses" => {
                seen |= v["type"] == "response.output_text.delta" && has_text(&v["delta"]);
                ended |= v["type"] == "response.completed";
            }
            "anthropic" => {
                seen |= has_text(&v["delta"]["text"]);
                ended |= v["type"] == "message_stop";
            }
            "gemini" => {
                seen |= has_text(&v["candidates"][0]["content"]["parts"][0]["text"]);
                ended |= v["candidates"][0]["finishReason"] == "STOP";
            }
            _ => return "invalid_response",
        }
    }
    if !seen {
        "empty_response"
    } else if ended {
        "ok"
    } else {
        "invalid_response"
    }
}
#[test]
fn stream_requires_text_and_a_terminal_event() {
    assert_eq!(
        inspect_stream(
            b"data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: [DONE]\n",
            "chat"
        ),
        "ok"
    );
    assert_eq!(inspect_stream(b"data: [DONE]\n", "chat"), "empty_response");
    assert_eq!(
        inspect_stream(
            br#"data: {"type":"response.output_text.delta","delta":"ok"}"#,
            "responses"
        ),
        "invalid_response"
    );
    assert_eq!(
        inspect_stream(br#"data: {"error":"bad"}"#, "anthropic"),
        "upstream_error"
    );
}

fn failure(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "probe_timeout"
    } else if error.is_builder() {
        "client_error"
    } else {
        "transport_error"
    }
}

fn failed(value: &Value) -> bool {
    !value["error"].is_null()
        || matches!(
            value["type"].as_str(),
            Some("error" | "response.failed" | "response.error" | "response.incomplete")
        )
        || (!value["status"].is_null() && value["status"] != "completed")
        || matches!(
            value["finish_reason"].as_str(),
            Some("error" | "content_filter")
        )
}

fn has_text(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty())
}

fn inspect(body: &[u8], endpoint: &str) -> &'static str {
    if body.iter().all(u8::is_ascii_whitespace) {
        return "empty_response";
    }
    let Ok(reply) = serde_json::from_slice::<Value>(body) else {
        return "invalid_response";
    };
    if failed(&reply) {
        return "upstream_error";
    }
    if matches!(endpoint, "anthropic" | "gemini") {
        let segments = if endpoint == "anthropic" {
            &reply["content"]
        } else {
            &reply["candidates"][0]["content"]["parts"]
        };
        return if segments
            .as_array()
            .is_some_and(|a| a.iter().any(|item| has_text(&item["text"])))
        {
            "ok"
        } else {
            "empty_response"
        };
    }
    let chat = endpoint == "chat";
    let field = if chat { "choices" } else { "output" };
    let Some(items) = reply[field].as_array() else {
        return "invalid_response";
    };
    // An error later in the same envelope must override earlier output.
    let mut found = false;
    for item in items {
        if failed(item) {
            return "upstream_error";
        }
        if !chat && !item["type"].is_null() && item["type"] != "message" {
            continue;
        }
        let message = if chat { &item["message"] } else { item };
        if chat && failed(message) {
            return "upstream_error";
        }
        if !message["role"].is_null() && message["role"] != "assistant" {
            continue;
        }
        let content = &message["content"];
        if chat && (has_text(content) || has_text(&message["reasoning_content"])) {
            found = true;
        }
        if let Some(parts) = content.as_array() {
            let kind = if chat { "text" } else { "output_text" };
            for part in parts {
                if failed(part) {
                    return "upstream_error";
                }
                found |= part["type"] == kind && has_text(&part["text"]);
            }
        }
    }
    if found { "ok" } else { "empty_response" }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, body::Body, http::HeaderMap, routing::post};
    use bytes::Bytes;
    use futures_util::stream;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use tokio::net::TcpListener;

    const KEY: &str = "probe-test-only";
    const MODEL: &str = "vendor/test";

    fn client() -> Client {
        Client::builder()
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .read_timeout(Duration::from_secs(1))
            .build()
            .unwrap()
    }

    async fn simulate(app: Router, endpoint: &str) -> &'static str {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let result = check(&client(), &base, KEY, MODEL, endpoint).await;
        server.abort();
        result
    }

    #[tokio::test]
    async fn sends_only_the_fixed_request_for_each_endpoint() {
        let app = Router::new()
            .route("/v1/chat/completions", post(|headers: HeaderMap, Json(payload): Json<Value>| async move {
                assert_eq!(headers[header::AUTHORIZATION], format!("Bearer {KEY}"));
                assert_eq!(payload, json!({
                    "model": MODEL, "stream": false, "max_tokens": 16,
                    "messages": [{"role":"user","content":"Reply OK"}]
                }));
                Json(json!({"choices":[{"message":{"role":"assistant","content":"OK"}}]}))
            }))
            .route("/v1/responses", post(|headers: HeaderMap, Json(payload): Json<Value>| async move {
                assert_eq!(headers[header::AUTHORIZATION], format!("Bearer {KEY}"));
                assert_eq!(payload, json!({
                    "model": MODEL, "stream": false, "store": false,
                    "input": "Reply OK", "max_output_tokens": 16
                }));
                Json(json!({"status":"completed", "error":null, "output":[
                    {"type":"reasoning"},
                    {"type":"message","role":"assistant","content":[{"type":"output_text","text":"OK"}]}
                ]}))
            }));
        assert_eq!(simulate(app.clone(), "chat").await, "ok");
        assert_eq!(simulate(app, "responses").await, "ok");
    }

    #[tokio::test]
    async fn rejected_requests_never_expose_upstream_details_or_retry() {
        for (status, reason) in [
            (302, "upstream_error"),
            (400, "probe_rejected"),
            (401, "upstream_auth"),
            (403, "upstream_auth"),
            (404, "probe_rejected"),
            (429, "rate_limited"),
            (503, "upstream_error"),
        ] {
            let hits = Arc::new(AtomicUsize::new(0));
            let count = hits.clone();
            let app = Router::new().fallback(post(move || async move {
                count.fetch_add(1, Ordering::SeqCst);
                (
                    StatusCode::from_u16(status).unwrap(),
                    format!("private error Bearer {KEY}"),
                )
            }));
            assert_eq!(simulate(app, "chat").await, reason);
            assert_eq!(hits.load(Ordering::SeqCst), 1);
        }
    }

    #[test]
    fn refuses_empty_malformed_and_false_success_replies() {
        for (endpoint, body, reason) in [
            ("chat", "", "empty_response"),
            ("responses", "  ", "empty_response"),
            ("chat", "<html>private</html>", "invalid_response"),
            ("responses", r#"{"status":"completed"}"#, "invalid_response"),
            ("chat", r#"{"ok":true}"#, "invalid_response"),
            (
                "chat",
                r#"{"choices":[{"message":{"content":"  "}}]}"#,
                "empty_response",
            ),
            (
                "chat",
                r#"{"choices":[{"message":{"role":"user","content":"Reply OK"}}]}"#,
                "empty_response",
            ),
            (
                "chat",
                r#"{"error":{"message":"Bearer probe-test-only"},"choices":[{"message":{"content":"OK"}}]}"#,
                "upstream_error",
            ),
            (
                "chat",
                r#"{"choices":[{"message":{"content":"OK"}},{"error":"failed"}]}"#,
                "upstream_error",
            ),
            (
                "responses",
                r#"{"status":"failed","output":[]}"#,
                "upstream_error",
            ),
            (
                "responses",
                r#"{"type":"response.error"}"#,
                "upstream_error",
            ),
            (
                "responses",
                r#"{"status":"completed","output":[]}"#,
                "empty_response",
            ),
            (
                "responses",
                r#"{"output":[{"type":"reasoning","content":[{"text":"OK"}]}]}"#,
                "empty_response",
            ),
            (
                "responses",
                r#"{"output":[{"content":[{"type":"output_text","text":"OK"},{"type":"error"}]}]}"#,
                "upstream_error",
            ),
        ] {
            assert_eq!(inspect(body.as_bytes(), endpoint), reason);
        }
    }

    #[tokio::test]
    async fn limits_known_length_and_chunked_bodies() {
        let oversized = || {
            let mut bytes = br#"{"choices":[{"message":{"content":"OK"}}]}"#.to_vec();
            bytes.resize(MAX_BYTES + 1, b' ');
            bytes
        };
        let app = Router::new().fallback(post(move || async move { oversized() }));
        assert_eq!(simulate(app, "chat").await, "invalid_response");

        let app = Router::new().fallback(post(move || async move {
            let mut bytes = oversized();
            let last = bytes.split_off(MAX_BYTES);
            Body::from_stream(stream::iter([Ok::<_, std::io::Error>(bytes), Ok(last)]))
        }));
        assert_eq!(simulate(app, "chat").await, "invalid_response");
    }

    #[tokio::test]
    async fn stalled_body_and_dropped_connection_are_distinct() {
        let app = Router::new().fallback(post(|| async {
            Body::from_stream(stream::pending::<std::io::Result<Bytes>>())
        }));
        assert_eq!(simulate(app, "responses").await, "probe_timeout");

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let close = tokio::spawn(async move { drop(listener.accept().await.unwrap()) });
        assert_eq!(
            check(&client(), &base, KEY, MODEL, "chat").await,
            "transport_error"
        );
        close.await.unwrap();
    }

    #[tokio::test]
    async fn rejects_bad_configuration_before_sending() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let client = client();
        for (key, model, endpoint) in [
            (KEY, MODEL, "../responses"),
            ("", MODEL, "chat"),
            ("bad\r\n", MODEL, "chat"),
            (KEY, " ", "responses"),
        ] {
            assert_eq!(
                check(&client, &base, key, model, endpoint).await,
                "client_error"
            );
        }
    }
}
