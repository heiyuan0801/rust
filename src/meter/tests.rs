use super::*;
use axum::{
    extract::{Path, Query, State},
    response::IntoResponse,
};
use serde_json::json;
use tempfile::TempDir;

fn must_send_sync<T: Send + Sync>() {}

#[test]
fn provider_usage_is_cumulative_and_cache_is_not_double_billed() {
    must_send_sync::<Ticket>();
    let mut a = Usage::default();
    a.observe(br#"{"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":20},"total_tokens":35}}"#);
    assert_eq!(
        (a.input, a.output, a.read, a.total()),
        (Some(10), Some(5), Some(20), Some(35))
    );
    let mut b = Usage::default();
    let frame=b"event: response.completed\r\ndata: {\"response\":{\"usage\":{\"input_tokens\":30,\r\ndata: \"output_tokens\":5,\"input_tokens_details\":{\"cached_tokens\":20}}}}\r\n\r\n";
    b.observe(frame);
    b.observe(frame);
    b.observe(b"data: [DONE]");
    assert_eq!(
        (b.input, b.output, b.read, b.total()),
        (Some(10), Some(5), Some(20), Some(35))
    );
    let mut c = Usage::default();
    c.observe(br#"data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":18,"cache_creation_input_tokens":2}}}"#);
    c.observe(br#"data: {"type":"message_delta","usage":{"output_tokens":5}}"#);
    assert_eq!(
        (c.input, c.output, c.read, c.write, c.total()),
        (Some(10), Some(5), Some(18), Some(2), Some(35))
    );
    let mut d = Usage::default();
    d.observe(br#"data: {"usageMetadata":{"promptTokenCount":30,"cachedContentTokenCount":20,"candidatesTokenCount":3,"thoughtsTokenCount":2,"totalTokenCount":35}}"#);
    assert_eq!(
        (d.input, d.output, d.read, d.total()),
        (Some(10), Some(5), Some(20), Some(35))
    );
    let mut e = Usage::default();
    e.observe(br#"{"response":{"usage":{"input_tokens":30,"output_tokens":5,"input_token_details":{"cached_tokens":20}}},"type":"response.done"}"#);
    assert_eq!(
        (e.input, e.output, e.read, e.total()),
        (Some(10), Some(5), Some(20), Some(35))
    );
    let price: Price = serde_json::from_value(
        json!({"model":"m","input":2,"output":8,"cache_read":0.5,"cache_write":3}),
    )
    .unwrap();
    assert_eq!(price.charge(&a, 0.5), Some(35000));
    assert_eq!(price.charge(&c, 1.0), Some(75000));
    assert_eq!(price.charge(&Usage::default(), 1.0), None);
    let mut embedding = Usage::default();
    embedding.observe(br#"{"usage":{"prompt_tokens":99,"total_tokens":99}}"#);
    assert_eq!(price.charge(&embedding, 1.0), Some(198000));
    let mut missing = Usage::default();
    missing.observe(br#"{"usage":{"total_tokens":99}}"#);
    assert_eq!(missing.total(), Some(99));
    assert_eq!(price.charge(&missing, 1.0), None);
    assert!(
        estimate(br#"{"generationConfig":{"maxOutputTokens":17,"candidateCount":2}}"#)
            .unwrap()
            .1
            == 34
    );
}

async fn fixture() -> (TempDir, AppState, Principal) {
    let dir = tempfile::tempdir().unwrap();
    let (s, _) = crate::initialize(dir.path()).await.unwrap();
    sqlx::raw_sql("INSERT INTO groups(name) VALUES ('pool');
       INSERT INTO downstream_keys(name,group_id,token_hash,key_hint) VALUES('key',1,X'00','test');")
        .execute(&s.db).await.unwrap();
    (dir, s, Principal { id: 1, group_id: 1 })
}
async fn configure(s: &AppState, policy: Value) -> Value {
    governance::update(
        State(s.clone()),
        Path(1),
        Query(serde_json::from_value(json!({})).unwrap()),
        Json(serde_json::from_value(policy).unwrap()),
    )
    .await
    .unwrap()
    .0
}
async fn price(s: &AppState, p: Value) {
    let _ = market::upsert(State(s.clone()), Json(serde_json::from_value(p).unwrap()))
        .await
        .unwrap();
}
async fn view(s: &AppState) -> Value {
    governance::policy(State(s.clone()), Path(1))
        .await
        .unwrap()
        .0
}
async fn report(s: &AppState, by: &str) -> Value {
    reports::usage(
        State(s.clone()),
        Query(reports::Filters {
            by: Some(by.into()),
            ..Default::default()
        }),
    )
    .await
    .unwrap()
    .0
}

#[tokio::test]
async fn concurrent_requests_cannot_race_quotas_and_rollbacks_dont_clear_history() {
    let (_dir, s, p) = fixture().await;
    price(
        &s,
        json!({"model":"m","per_request":0.25,"sale_multiplier":2}),
    )
    .await;
    configure(
        &s,
        json!({"max_cost":1.0,"max_concurrency":10,"sale_multiplier":2.0}),
    )
    .await;
    let mut joins = tokio::task::JoinSet::new();
    for i in 1..=12 {
        let state = s.clone();
        joins.spawn(async move { authorize(&state, p, &i.to_string(), "m", b"{}").await });
    }
    let mut admitted = Vec::new();
    while let Some(j) = joins.join_next().await {
        match j.unwrap() {
            Ok(t) => admitted.push(t),
            Err(e) => assert_eq!(e.into_response().status(), 429),
        }
    }
    assert_eq!(admitted.len(), 1);
    assert_eq!(view(&s).await["held_cost"], 1.0);
    assert!(governance::reset(State(s.clone()), Path(1)).await.is_err());
    price(&s, json!({"model":"m","per_request":10})).await;
    admitted
        .pop()
        .unwrap()
        .finish(12, Some(0.5), 200)
        .await
        .unwrap();
    let v = view(&s).await;
    assert_eq!(v["used_cost"], 1.0);
    assert_eq!(v["active"], 0);
    assert_eq!(v["held_cost"], 0.0);
    assert!(authorize(&s, p, "again", "m", b"{}").await.is_err());
    let result = governance::batch(
        State(s.clone()),
        Json(
            serde_json::from_value(json!({
                "ids":[1,999],"action":"reset_usage"
            }))
            .unwrap(),
        ),
    )
    .await;
    assert!(result.is_err());
    assert_eq!(view(&s).await["used_requests"], 1);
    let _ = governance::reset(State(s.clone()), Path(1)).await.unwrap();
    assert_eq!(view(&s).await["used_requests"], 0);
    for by in ["day", "hour", "model", "key", "upstream", "group"] {
        let r = report(&s, by).await;
        assert_eq!(r["total"]["cost"], 0.125);
        assert_eq!(r["total"]["profit"], 0.875);
        assert_eq!(r["total"]["priced_requests"], 1);
        assert_eq!(r["data"][0]["requests"], 1);
    }
    let details = reports::requests(State(s.clone()), Query(Default::default()))
        .await
        .unwrap()
        .0;
    assert_eq!(details["data"][0]["price"]["per_request"], 0.25);
    assert_eq!(details["data"][0]["upstream_id"], 12);
}

#[tokio::test]
async fn policy_rules_and_rate_limits() {
    let (_dir, s, p) = fixture().await;
    sqlx::query(
        "INSERT INTO upstreams(name,base_url,secret,key_hint,models) VALUES
        ('a','http://127.0.0.1',X'00','test','[]'),
        ('b','http://127.0.0.1',X'00','test','[]'),
        ('c','http://127.0.0.1',X'00','test','[]')",
    )
    .execute(&s.db)
    .await
    .unwrap();
    configure(&s, json!({"expires_at":1})).await;
    assert!(access(&s, p).await.is_err());
    configure(
        &s,
        json!({"allowed_models":["gpt-?","re:^other[-/]","x.y"],
       "allowed_upstreams":[2,3],"excluded_upstreams":[3],"upstream_weights":{"2":1.5},
       "max_concurrency":1,"max_requests":1}),
    )
    .await;
    let a = access(&s, p).await.unwrap();
    assert!(a.allows_model("gpt-4") && a.allows_model("other/abc") && a.allows_model("x.y"));
    assert!(!a.allows_model("gpt-42") && !a.allows_model("xay"));
    assert_eq!(a.weight(1), None);
    assert_eq!(a.weight(2), Some(1.5));
    assert_eq!(a.weight(3), None);
    assert!(authorize(&s, p, "invalid", "m", b"{}").await.is_err());
    let t = authorize(&s, p, "ok", "gpt-4", b"{}").await.unwrap();
    assert!(authorize(&s, p, "again", "gpt-4", b"{}").await.is_err());
    t.finish(1, None, 503).await.unwrap();
    assert!(authorize(&s, p, "retry", "gpt-4", b"{}").await.is_err());
    configure(&s, json!({"rpm":1})).await;
    assert!(authorize(&s, p, "busy", "m", b"{}").await.is_err());
    configure(&s, json!({"tpm":10})).await;
    assert!(authorize(&s, p, "busy", "m", b"{}").await.is_err());
    configure(&s, json!({"tpm":60})).await;
    let mut ticket = authorize(&s, p, "usage", "m", br#"{"max_tokens":5}"#)
        .await
        .unwrap();
    assert!(ticket.needs_usage());
    ticket.observe(br#"{"usage":{"input_tokens":43,"output_tokens":5}}"#);
    ticket.finish(4, Some(1.0), 200).await.unwrap();
    assert!(
        authorize(&s, p, "tpm", "m", br#"{"max_tokens":1}"#)
            .await
            .is_err()
    );
    assert_eq!(view(&s).await["used_requests"], 2);
    let r = report(&s, "key").await;
    assert_eq!(r["total"]["total_tokens"], 48);
    assert_eq!(r["total"]["unpriced"], 1);
    assert!(r["total"]["profit"].is_null());
    assert!(r["total"]["revenue"].is_null());
}

#[tokio::test]
async fn cancellation_missing_usage_restart_and_market() {
    let (_dir, s, p) = fixture().await;
    configure(&s, json!({"max_cost":1,"max_concurrency":1})).await;
    assert!(authorize(&s, p, "no-price", "m", b"{}").await.is_err());
    price(&s, json!({"model":"m","input":1,"output":2})).await;
    let market = market::marketplace(State(s.clone())).await.unwrap().0;
    assert_eq!(market["data"][0]["model"], "m");
    let t = authorize(&s, p, "cancelled", "m", b"{}").await.unwrap();
    assert!(authorize(&s, p, "concurrent", "m", b"{}").await.is_err());
    drop(t);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while view(&s).await["active"] != 0 {
            tokio::task::yield_now().await
        }
    })
    .await
    .unwrap();
    assert_eq!(view(&s).await["held_cost"], 0.0);
    let t = authorize(&s, p, "no-tokens", "m", b"{}").await.unwrap();
    t.finish(2, None, 200).await.unwrap();
    assert!(view(&s).await["held_cost"].as_f64().unwrap() > 0.0);
    assert_eq!(view(&s).await["used_cost"], 0.0);
    let t = authorize(&s, p, "orphan", "m", b"{}").await.unwrap();
    recover(&s.db).await.unwrap();
    recover(&s.db).await.unwrap();
    t.finish(2, Some(1.0), 200).await.unwrap();
    assert_eq!(view(&s).await["active"], 0);
    let r = report(&s, "day").await;
    assert_eq!(r["total"]["failures"], 2);
    assert_eq!(r["total"]["missing_usage"], 1);
    assert_eq!(r["total"]["unpriced"], 0);
    assert_eq!(r["total"]["requests"], 3);
    assert!(r["total"]["revenue"].is_null());
}

#[tokio::test]
async fn reconcile_only_the_selected_hold_at_its_original_price_once() {
    let (_dir, s, p) = fixture().await;
    price(
        &s,
        json!({"model":"m","input":1,"output":3,"cache_read":0.1}),
    )
    .await;
    configure(&s, json!({"max_cost":1.0,"sale_multiplier":2})).await;
    for id in ["first", "second"] {
        let t = authorize(&s, p, id, "m", b"{}").await.unwrap();
        t.finish(2, Some(0.5), 200).await.unwrap();
    }
    let query = || {
        Query(reports::Filters {
            pending: Some(true),
            ..Default::default()
        })
    };
    let rows = reports::requests(State(s.clone()), query())
        .await
        .unwrap()
        .0;
    assert_eq!(rows["data"].as_array().unwrap().len(), 2);
    price(&s, json!({"model":"m","per_request":5})).await;
    let write =
        || {
            Json(serde_json::from_value(json!({
        "action":"record_usage","input_tokens":10,"output_tokens":5,"cache_read_tokens":10
    })).unwrap())
        };
    let (a, b) = tokio::join!(
        reconcile::resolve(State(s.clone()), Path(1), write()),
        reconcile::resolve(State(s.clone()), Path(1), write())
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let v = view(&s).await;
    assert_eq!(v["used_requests"], 2);
    assert_eq!(v["used_cost"], 0.000052);
    assert!(v["held_cost"].as_f64().unwrap() > 0.0);
    let _ = reconcile::resolve(
        State(s.clone()),
        Path(2),
        Json(reconcile::Resolution::Release),
    )
    .await
    .unwrap();
    assert_eq!(view(&s).await["held_cost"], 0.0);
    assert_eq!(view(&s).await["used_cost"], 0.000052);
    let r = report(&s, "key").await;
    assert_eq!(r["total"]["priced_requests"], 1);
    assert_eq!(r["total"]["profit"], 0.000039);
    assert_eq!(
        reports::requests(State(s.clone()), query())
            .await
            .unwrap()
            .0["data"],
        json!([])
    );
}

#[tokio::test]
async fn resource_access_does_not_charge_historical_usage_or_flat_fees() {
    let (_dir, s, p) = fixture().await;
    price(&s, json!({"model":"m","per_request":1})).await;
    configure(
        &s,
        json!({"max_cost":0,"tpm":1,"max_requests":1,"allowed_models":["m"]}),
    )
    .await;
    assert!(authorize_resource(&s, p, "bad", "other").await.is_err());
    let mut t = authorize_resource(&s, p, "read", "m").await.unwrap();
    assert!(!t.needs_usage());
    t.observe(br#"{"usage":{"input_tokens":300,"output_tokens":100}}"#);
    t.finish(2, Some(0.5), 200).await.unwrap();
    assert!(authorize_resource(&s, p, "again", "m").await.is_err());
    let r = report(&s, "key").await;
    let total = &r["total"];
    assert_eq!(total["requests"], 1);
    assert_eq!(total["resource_requests"], 1);
    assert_eq!(total["missing_usage"], 0);
    assert_eq!(total["unpriced"], 0);
    assert_eq!(total["total_tokens"], 0);
    assert!(total["revenue"].is_null());
    assert_eq!(view(&s).await["used_cost"], 0.0);
}

#[tokio::test]
async fn cached_patterns_never_override_a_policy_change_or_a_disabled_key() {
    let (_dir, s, p) = fixture().await;
    configure(&s, json!({"allowed_models":["gpt-*","re:^claude-"]})).await;
    assert!(access(&s, p).await.unwrap().allows_model("gpt-a"));
    configure(&s, json!({"allowed_models":["re:^claude-"]})).await;
    assert!(!access(&s, p).await.unwrap().allows_model("gpt-a"));
    assert!(authorize(&s, p, "denied", "gpt-a", b"{}").await.is_err());
    configure(
        &s,
        json!({"allowed_models":["gpt-*","re:^claude-"],"max_requests":0}),
    )
    .await;
    assert!(authorize(&s, p, "denied", "gpt-a", b"{}").await.is_err());
    configure(
        &s,
        json!({"allowed_models":["gpt-*","re:^claude-"],"expires_at":1}),
    )
    .await;
    assert!(access(&s, p).await.is_err());
    configure(&s, json!({"allowed_models":["gpt-*","re:^claude-"]})).await;
    sqlx::query("UPDATE downstream_keys SET enabled=0")
        .execute(&s.db)
        .await
        .unwrap();
    assert!(access(&s, p).await.is_err());
    assert_eq!(view(&s).await["used_requests"], 0);
}

#[tokio::test]
async fn rpm_counts_active_resources_and_excludes_expired_rows_without_token_scans() {
    let (_dir, s, p) = fixture().await;
    configure(&s, json!({"rpm":2})).await;
    let first = authorize_resource(&s, p, "resource", "m").await.unwrap();
    let second = authorize(&s, p, "chat", "m", b"{}").await.unwrap();
    assert!(authorize(&s, p, "blocked", "m", b"{}").await.is_err());
    first.finish(1, None, 200).await.unwrap();
    assert!(
        authorize_resource(&s, p, "blocked-again", "m")
            .await
            .is_err()
    );
    sqlx::query("UPDATE meter_requests SET created_at=unixepoch()-60 WHERE request_id='resource'")
        .execute(&s.db)
        .await
        .unwrap();
    let last = authorize(&s, p, "retry", "m", b"{}").await.unwrap();
    second.finish(1, None, 200).await.unwrap();
    last.finish(1, None, 200).await.unwrap();
    let v = view(&s).await;
    assert_eq!(v["used_requests"], 3);
    assert_eq!(v["active"], 0);
}

#[tokio::test]
async fn cancelled_stream_releases_concurrency_but_keeps_only_the_observed_hold() {
    let (_dir, s, p) = fixture().await;
    price(&s, json!({"model":"m","input":1,"output":2})).await;
    configure(&s, json!({"max_cost":1,"max_concurrency":1})).await;
    let mut t = authorize(&s, p, "observed", "m", b"{}").await.unwrap();
    let initial_hold = view(&s).await["held_cost"].clone();
    let mut snapshot = ProviderUsage::default();
    snapshot.observe_event(&json!({"delta":{"text":"hello"}}));
    t.observe_snapshot(&snapshot);
    drop(t);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while view(&s).await["active"] != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(view(&s).await["held_cost"], initial_hold);
    let mut next = authorize(&s, p, "next", "m", b"{}").await.unwrap();
    let mut good = ProviderUsage::default();
    good.observe_event(&json!([{"usage":{"input_tokens":12}},{"usage":{"output_tokens":4}}]));
    next.observe_snapshot(&good);
    next.observe_snapshot(&good);
    next.finish(1, Some(0.5), 200).await.unwrap();
    let v = view(&s).await;
    assert_eq!(v["held_cost"], initial_hold);
    assert_eq!(v["active"], 0);
    assert_eq!(v["used_cost"], 0.00002);
    let pending = reports::requests(
        State(s.clone()),
        Query(reports::Filters {
            pending: Some(true),
            from: Some(0),
            ..Default::default()
        }),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(pending["data"].as_array().unwrap().len(), 1);
    assert_eq!(pending["data"][0]["request_id"], "observed");
}

#[test]
fn raw_image_and_parsed_events_agree_on_usage_and_ignore_unrelated_text() {
    let long = "A".repeat(128 * 1024);
    for value in [
        json!({"data":[{"b64_json":long}],"usage":{"input_tokens":7,"output_tokens":2}}),
        json!({"candidates":[{"content":{"parts":[{"inlineData":{"data":long}}]}}],"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":2}}),
        json!({"type":"response.completed","response":{"usage":{"input_tokens":7,"output_tokens":2},"output":[long]}}),
        json!({"type":"message_start","message":{"usage":{"input_tokens":7,"output_tokens":2}}}),
    ] {
        let mut raw = Usage::default();
        raw.observe(&serde_json::to_vec(&value).unwrap());
        let mut parsed = Usage::default();
        parsed.observe_event(&value);
        assert_eq!(raw.total(), Some(9));
        assert_eq!(
            (raw.input, raw.output, raw.total()),
            (parsed.input, parsed.output, parsed.total())
        );
    }
    let mut u = Usage::default();
    u.observe(br#"{"message":"usage","choices":[{"usage":{"input_tokens":2,"output_tokens":3}}]}"#);
    assert_eq!(u.total(), None);
}

#[tokio::test]
async fn exact_totals_and_cursor_paging_keep_null_amounts_and_use_true_time_bounds() {
    let (_dir, s, p) = fixture().await;
    let empty = report(&s, "model").await;
    assert_eq!(empty["total"]["requests"], 0);
    assert!(empty["total"]["cost"].is_null() && empty["total"]["profit"].is_null());
    for (id, model, rate) in [
        ("a", "priced", Some(0.25)),
        ("b", "partial", None),
        ("c", "missing", Some(0.5)),
    ] {
        if model != "missing" {
            price(&s, json!({"model":model,"per_request":0.2})).await;
        }
        authorize(&s, p, id, model, b"{}")
            .await
            .unwrap()
            .finish(1, rate, 200)
            .await
            .unwrap();
    }
    let summary = report(&s, "model").await;
    assert_eq!(summary["data"].as_array().unwrap().len(), 3);
    let total = &summary["total"];
    assert_eq!(total["cost"], 0.05);
    assert_eq!(total["revenue"], 0.4);
    assert_eq!(total["profit"], 0.15);
    assert_eq!(total["priced_requests"], 1);
    assert_eq!(total["unpriced"], 1);
    assert_eq!(total["unknown_cost"], 2);
    let page = |before, model| {
        reports::requests(
            State(s.clone()),
            Query(reports::Filters {
                before,
                model,
                limit: Some(1),
                ..Default::default()
            }),
        )
    };
    assert_eq!(page(None, None).await.unwrap().0["data"][0]["id"], 3);
    assert_eq!(page(Some(3), None).await.unwrap().0["data"][0]["id"], 2);
    assert_eq!(
        page(None, Some("priced".into())).await.unwrap().0["data"][0]["id"],
        1
    );
    sqlx::query("UPDATE meter_requests SET created_at=0 WHERE id=3")
        .execute(&s.db)
        .await
        .unwrap();
    assert_eq!(page(None, None).await.unwrap().0["data"][0]["id"], 2);
    let pending = reports::usage(
        State(s.clone()),
        Query(reports::Filters {
            pending: Some(true),
            from: Some(0),
            ..Default::default()
        }),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(pending["total"]["requests"], 0);
}
