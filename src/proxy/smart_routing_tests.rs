use super::*;
use crate::Policy;
use std::sync::Mutex;

fn sse_stream(first_delay_ms: u64, second_delay_ms: u64, first_word: &'static str) -> Response {
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(4);
    tokio::spawn(async move {
        if first_delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(first_delay_ms)).await;
        }
        let _ = tx
            .send(Ok(Bytes::from(format!(
                "data: {{\"choices\":[{{\"delta\":{{\"content\":\"{first_word}\"}}}}]}}\n\n"
            ))))
            .await;
        if second_delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(second_delay_ms)).await;
        }
        let _ = tx
            .send(Ok(Bytes::from(
                "data: {\"choices\":[{\"delta\":{\"content\":\" ok\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":6,\"total_tokens\":10}}\n\ndata: [DONE]\n\n",
            )))
            .await;
    });
    Response::builder()
        .header(header::CONTENT_TYPE, "text/event-stream")
        .body(Body::from_stream(
            tokio_stream::wrappers::ReceiverStream::new(rx),
        ))
        .unwrap()
}

#[tokio::test]
async fn ttft_feedback_demotes_slow_station_and_fastest_prefers_quick_upstream() {
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen_a = seen.clone();
    let slow_provider = Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let seen_a = seen_a.clone();
            async move {
                seen_a.lock().unwrap().push("slow".into());
                sse_stream(120, 20, "hi")
            }
        }),
    );
    let mut f = Fixture::new("openai", slow_provider).await;

    let seen_b = seen.clone();
    let (fast_base, fast_srv) = serve(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let seen_b = seen_b.clone();
            async move {
                seen_b.lock().unwrap().push("fast".into());
                sse_stream(0, 5, "quick")
            }
        }),
    ))
    .await;
    f.tasks.push(fast_srv);
    let fast_url = format!("{fast_base}/v1");
    let secret = f.state.vault.seal(REMOTE, &fast_url).unwrap();
    sqlx::query(
        "INSERT INTO upstreams(id,name,base_url,secret,key_hint,models,options,priority)
        SELECT 2,'fast',?,?,'test',models,options,100 FROM upstreams WHERE id=1",
    )
    .bind(fast_url)
    .bind(secret)
    .execute(&f.state.db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO upstream_groups VALUES(2,1)")
        .execute(&f.state.db)
        .await
        .unwrap();

    // Configure Fastest + slow_ttft_ms = 60ms so slow station gets demoted after first measurement.
    let policy = Policy {
        strategy: crate::Strategy::Fastest,
        slow_ttft_ms: 60,
        ..Default::default()
    };
    sqlx::query("UPDATE groups SET policy=? WHERE id=1")
        .bind(serde_json::to_string(&policy).unwrap())
        .execute(&f.state.db)
        .await
        .unwrap();

    let body = json!({"model":RELAY,"stream":true,"messages":[{"role":"user","content":"ping"}]});
    // First two calls sample both stations; subsequent calls must stick to the fast station.
    for _ in 0..5 {
        let r = f
            .post("/v1/chat/completions")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        let _ = r.text().await.unwrap();
    }
    let history = seen.lock().unwrap().clone();
    assert_eq!(history.len(), 5);
    assert!(
        history[2..].iter().all(|s| s == "fast"),
        "expected fast station after slow demotion, got {history:?}"
    );
}

#[tokio::test]
async fn prompt_cache_prefix_sticky_keeps_multi_turn_on_same_station() {
    let hits = Arc::new(Mutex::new(Vec::<i64>::new()));
    let h1 = hits.clone();
    let provider_a = Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let h1 = h1.clone();
            async move {
                h1.lock().unwrap().push(1);
                Json(json!({"id":"a","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}))
            }
        }),
    );
    let mut f = Fixture::new("openai", provider_a).await;

    let h2 = hits.clone();
    let (base2, srv2) = serve(Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let h2 = h2.clone();
            async move {
                h2.lock().unwrap().push(2);
                Json(json!({"id":"b","choices":[{"message":{"role":"assistant","content":"ok"}}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}))
            }
        }),
    ))
    .await;
    f.tasks.push(srv2);
    let url2 = format!("{base2}/v1");
    let secret = f.state.vault.seal(REMOTE, &url2).unwrap();
    sqlx::query(
        "INSERT INTO upstreams(id,name,base_url,secret,key_hint,models,options,priority)
        SELECT 2,'peer',?,?,'test',models,options,100 FROM upstreams WHERE id=1",
    )
    .bind(url2)
    .bind(secret)
    .execute(&f.state.db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO upstream_groups VALUES(2,1)")
        .execute(&f.state.db)
        .await
        .unwrap();

    let policy = Policy {
        strategy: crate::Strategy::Priority,
        prompt_cache_sticky: true,
        sticky_seconds: 0, // should automatically default to 300s when prompt_cache_sticky=true
        ..Default::default()
    };
    sqlx::query("UPDATE groups SET policy=? WHERE id=1")
        .bind(serde_json::to_string(&policy).unwrap())
        .execute(&f.state.db)
        .await
        .unwrap();

    // Multi-turn conversation without x-session-id header:
    let turn1 = json!({
        "model": RELAY,
        "messages": [
            {"role": "system", "content": "You are a Rust architect."},
            {"role": "user", "content": "Design a router."}
        ]
    });
    let turn2 = json!({
        "model": RELAY,
        "messages": [
            {"role": "system", "content": "You are a Rust architect."},
            {"role": "user", "content": "Design a router."},
            {"role": "assistant", "content": "Here is the design."},
            {"role": "user", "content": "Add prompt cache affinity."}
        ]
    });
    for payload in [&turn1, &turn2, &turn2] {
        let r = f
            .post("/v1/chat/completions")
            .json(payload)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }
    let log = hits.lock().unwrap().clone();
    assert_eq!(log.len(), 3);
    assert_eq!(log[0], log[1], "Turn 2 must stick to Turn 1 station: {log:?}");
    assert_eq!(log[1], log[2], "Turn 3 must stick to Turn 1 station: {log:?}");
}

#[tokio::test]
async fn model_fallback_chain_and_max_output_tokens_cap_work_end_to_end() {
    let failing = Router::new().route(
        "/v1/chat/completions",
        post(|| async { (StatusCode::BAD_GATEWAY, "primary down") }),
    );
    let mut f = Fixture::new("openai", failing).await;

    let seen_body = Arc::new(Mutex::new(None::<Value>));
    let seen_clone = seen_body.clone();
    let (fb_base, fb_srv) = serve(Router::new().route(
        "/v1/chat/completions",
        post(move |Json(v): Json<Value>| {
            let seen_clone = seen_clone.clone();
            async move {
                *seen_clone.lock().unwrap() = Some(v);
                Json(json!({"id":"fb","choices":[{"message":{"role":"assistant","content":"from fallback"}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}))
            }
        }),
    ))
    .await;
    f.tasks.push(fb_srv);

    let fb_url = format!("{fb_base}/v1");
    let secret = f.state.vault.seal(REMOTE, &fb_url).unwrap();
    let opts = json!({"protocol":"openai"});
    sqlx::query(
        r#"INSERT INTO upstreams(id,name,base_url,secret,key_hint,models,options,priority)
        VALUES(2,'backup',?,?,'test','["claude-sonnet-4-6"]',?,100)"#,
    )
    .bind(fb_url)
    .bind(secret)
    .bind(opts.to_string())
    .execute(&f.state.db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO upstream_groups VALUES(2,1)")
        .execute(&f.state.db)
        .await
        .unwrap();

    let mut fallbacks = std::collections::BTreeMap::new();
    fallbacks.insert(RELAY.to_string(), vec!["claude-sonnet-4-6".to_string()]);
    let policy = Policy {
        max_output_tokens: 256,
        model_fallbacks: fallbacks,
        ..Default::default()
    };
    sqlx::query("UPDATE groups SET policy=? WHERE id=1")
        .bind(serde_json::to_string(&policy).unwrap())
        .execute(&f.state.db)
        .await
        .unwrap();

    let r = f
        .post("/v1/chat/completions")
        .json(&json!({
            "model": RELAY,
            "max_tokens": 9999,
            "messages": [{"role": "user", "content": "hello"}]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(
        r.headers()
            .get("x-prismgate-fallback-model")
            .and_then(|v| v.to_str().ok()),
        Some("claude-sonnet-4-6")
    );
    let body: Value = r.json().await.unwrap();
    assert_eq!(body["choices"][0]["message"]["content"], "from fallback");
    let sent = seen_body.lock().unwrap().clone().unwrap();
    assert_eq!(sent["model"], "claude-sonnet-4-6");
    assert_eq!(sent["max_tokens"], 256);
}

#[tokio::test]
async fn price_catalog_sync_populates_meter_prices_and_derives_multiplier_cost() {
    let mock_or = Router::new().route(
        "/models",
        get(|| async {
            Json(json!({
                "data": [
                    {
                        "id": "anthropic/claude-sonnet-4.5",
                        "pricing": {
                            "prompt": "0.000003",
                            "completion": "0.000015",
                            "input_cache_read": "0.0000003"
                        }
                    }
                ]
            }))
        }),
    );
    let (feed_base, feed_srv) = serve(mock_or).await;

    let provider = Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            Json(json!({"id":"p","choices":[{"message":{"role":"assistant","content":"ok"}}]}))
        }),
    );
    let mut f = Fixture::new("openai", provider).await;
    f.tasks.push(feed_srv);

    sqlx::query(r#"UPDATE upstreams SET models='["claude-sonnet-4-5-20250929"]',manual_multiplier=0.5 WHERE id=1"#)
        .execute(&f.state.db)
        .await
        .unwrap();

    let admin = std::fs::read_to_string(f._dir.path().join("admin.token"))
        .unwrap()
        .trim()
        .to_owned();

    // Dry run first -> nothing written
    let dry: Value = f
        .client
        .post(format!("{}/admin/procurement/sync-prices", f.url))
        .bearer_auth(&admin)
        .json(&json!({"source":"url","url":format!("{feed_base}/models"),"scope":"active","dry_run":true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dry["matched"], 1);
    assert_eq!(dry["inserted"], 1);
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM meter_prices")
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    assert_eq!(count, 0);

    // Real sync writes catalog price for dated model
    let live: Value = f
        .client
        .post(format!("{}/admin/procurement/sync-prices", f.url))
        .bearer_auth(&admin)
        .json(&json!({"source":"url","url":format!("{feed_base}/models"),"scope":"active","dry_run":false}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(live["inserted"], 1);

    // Verify Book::quote applies catalog price × upstream 0.5x multiplier automatically!
    let mut conn = f.state.db.acquire().await.unwrap();
    let book = crate::cost::Book::read(&mut conn, 1).await.unwrap();
    let est = crate::cost::Estimate {
        input: 1_000_000,
        output: 1_000_000,
        units: 1,
        image: false,
    };
    let q = book.quote(1, "claude-sonnet-4-5-20250929", "claude-sonnet-4-5-20250929", est, Some(0.5));
    assert_eq!(q.source, "catalog");
    // ($3 + $15) * 0.5 = $9.00 = 9_000_000_000 nanos
    assert_eq!(q.estimated, Some(9_000_000_000));
}
