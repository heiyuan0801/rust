//! HTTP tests inspect the durable attempt record, not a synthetic handler clock.
use super::*;
use tokio::sync::Notify;

#[derive(sqlx::FromRow, Debug)]
struct Sample {
    reason: String,
    elapsed_ms: i64,
    ttft_ms: Option<i64>,
    output_tps: Option<f64>,
    output_tokens: Option<i64>,
}
async fn sample(f: &Fixture, id: &str) -> Sample {
    let sql = "SELECT reason, elapsed_ms, ttft_ms, output_tps, output_tokens FROM attempts WHERE request_id=?";
    timeout(Duration::from_secs(2), async {
        loop {
            let result = sqlx::query_as(sql)
                .bind(id)
                .fetch_optional(&f.state.db)
                .await
                .unwrap();
            if let Some(row) = result {
                return row;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn delayed_chat_counts_only_first_visible_text_on_native_and_converted_streams() {
    let gate = Arc::new(Notify::new());
    let release = gate.clone();
    let mock = Router::new().route("/v1/chat/completions", post(move |Json(v):Json<Value>| {
        let release = release.clone();
        async move {
            assert_eq!(v["stream_options"]["include_usage"], true);
            let groups = [
                ": heartbeat\n\ndata: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"\"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"world\"},\"finish_reason\":\"stop\"}]}\n\n",
                "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":6,\"completion_tokens\":4}}\n\ndata: [DONE]\n\n",
            ];
            let frames = stream::iter(groups.into_iter().enumerate()).then(move |(i,chunk)| {
                let release = release.clone();
                async move {
                    match i {
                        1 => tokio::time::sleep(Duration::from_millis(45)).await,
                        2 => {
                            release.notified().await;
                            tokio::time::sleep(Duration::from_millis(30)).await;
                        }
                        3 => tokio::time::sleep(Duration::from_millis(30)).await,
                        _ => ()
                    }
                    Ok::<_, io::Error>(chunk)
                }
            });
            ([(header::CONTENT_TYPE, "text/event-stream")], Body::from_stream(frames))
        }
    }));
    let f = Fixture::new("chat", mock).await;
    // No downstream price or TPM rule. A token-priced upstream alone still needs usage.
    let config = json!({"upstream_id":1,"model":"native","workload":"text","input":2,"output":3});
    sqlx::query("INSERT INTO procurement_rates(upstream_id,model,workload,config,updated_at) VALUES (1,'native','text',?,unixepoch())")
        .bind(config.to_string()).execute(&f.state.db).await.unwrap();
    for (path, body) in [
        (
            "/v1/chat/completions",
            json!({"model":RELAY,"stream":true,"messages":[{"role":"user","content":"test"}]}),
        ),
        (
            "/v1/responses",
            json!({"model":RELAY,"stream":true,"input":"test"}),
        ),
    ] {
        let mut response = f.post(path).json(&body).send().await.unwrap();
        assert_eq!(response.status(), 200);
        let id = response.headers()["x-request-id"]
            .to_str()
            .unwrap()
            .to_owned();
        let mut prefix = String::new();
        while !prefix.contains("hello") {
            let bytes = response.chunk().await.unwrap().unwrap();
            prefix.push_str(std::str::from_utf8(&bytes).unwrap());
        }
        gate.notify_one();
        assert!(response.text().await.unwrap().contains("world"));
        let row = sample(&f, &id).await;
        assert_eq!(row.reason, "ok");
        assert_eq!(row.output_tokens, Some(4));
        let cost: Option<i64> =
            sqlx::query_scalar("SELECT cost_nanos FROM meter_requests WHERE request_id=?")
                .bind(&id)
                .fetch_one(&f.state.db)
                .await
                .unwrap();
        assert_eq!(cost, Some(24_000));
        let ttft = row.ttft_ms.unwrap();
        assert!(ttft >= 35 && ttft + 50 <= row.elapsed_ms, "{row:?}");
        assert!(
            row.output_tps.is_some_and(|n| n > 0. && n <= 105.),
            "{row:?}"
        );
    }
}

#[tokio::test]
async fn nonstream_has_only_reported_usage_and_a_truncated_stream_has_no_rate() {
    let mock = Router::new().route("/v1/chat/completions",post(|Json(v): Json<Value>| async move {
        if v["stream"] == true {
            let frames = stream::iter([
                Ok::<_,io::Error>("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n"),
                Ok("data: {\"choices\":[{\"delta\":{\"content\":\"tail\"}}],\"usage\":{\"completion_tokens\":8}}\n\n"),
            ]).then(|frame| async {
                tokio::time::sleep(Duration::from_millis(20)).await;
                frame
            });
            ([(header::CONTENT_TYPE, "text/event-stream")], Body::from_stream(frames)).into_response()
        } else {
            Json(chat_response()).into_response()
        }
    }));
    let f = Fixture::new("openai", mock).await;
    for stream in [false, true] {
        let body =
            json!({"model":RELAY,"stream":stream,"messages":[{"role":"user","content":"test"}]});
        let response = f
            .post("/v1/chat/completions")
            .json(&body)
            .send()
            .await
            .unwrap();
        let id = response.headers()["x-request-id"]
            .to_str()
            .unwrap()
            .to_owned();
        let _ = response.bytes().await;
        let row = sample(&f, &id).await;
        assert!(row.output_tps.is_none());
        if stream {
            assert_eq!(row.reason, "incomplete_stream");
            assert!(row.ttft_ms.is_some());
            assert!(row.output_tokens.is_none());
        } else {
            assert_eq!(row.reason, "ok");
            assert!(row.ttft_ms.is_none());
            assert_eq!(row.output_tokens, Some(3));
        }
    }
}

#[tokio::test]
async fn realtime_charges_refreshed_supplier_price_for_each_text_turn() {
    let gate = Arc::new(Notify::new());
    let release = gate.clone();
    let mock = Router::new().route(
        "/v1/realtime",
        get(move |ws: WebSocketUpgrade| async move {
            ws.on_upgrade(move |mut socket| async move {
                for _ in 0..2 {
                    socket.recv().await.unwrap().unwrap();
                    for word in ["one", "two"] {
                        if word == "two" {
                            release.notified().await;
                        }
                        tokio::time::sleep(Duration::from_millis(15)).await;
                        let v = json!({"type":"response.output_text.delta","delta":word});
                        socket
                            .send(Message::Text(v.to_string().into()))
                            .await
                            .unwrap();
                    }
                    let v = json!({"type":"response.done","response":{
                        "status":"completed","usage":{"input_tokens":5,"output_tokens":2}
                    }});
                    socket
                        .send(Message::Text(v.to_string().into()))
                        .await
                        .unwrap();
                }
            })
        }),
    );
    let f = Fixture::new("openai", mock).await;
    let rate = |price: f64| {
        json!({"upstream_id":1,"model":"native","workload":"text","per_request":price}).to_string()
    };
    sqlx::query("INSERT INTO procurement_rates(upstream_id,model,workload,config,updated_at) VALUES (1,'native','text',?,unixepoch())")
        .bind(rate(0.01)).execute(&f.state.db).await.unwrap();
    let mut ws = f.ws(&format!("/v1/realtime?model={RELAY}")).await;
    for (turn, price) in [(0, 0.01), (1, 0.02)] {
        if turn == 1 {
            sqlx::query("UPDATE procurement_rates SET config=? WHERE upstream_id=1")
                .bind(rate(price))
                .execute(&f.state.db)
                .await
                .unwrap();
        }
        ws.send(WsMessage::Text(r#"{"type":"response.create"}"#.into()))
            .await
            .unwrap();
        for event in ["one", "two", "response.done"] {
            let raw = timeout(Duration::from_secs(2), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap();
            assert!(raw.contains(event));
            if event == "one" {
                gate.notify_one();
            }
        }
        let (id, charge): (String, Option<i64>) = sqlx::query_as(
            "SELECT request_id,cost_nanos FROM meter_requests ORDER BY id DESC LIMIT 1",
        )
        .fetch_one(&f.state.db)
        .await
        .unwrap();
        assert_eq!(charge, Some(((turn + 1) * 10_000_000) as i64));
        let row = sample(&f, &id).await;
        assert_eq!(row.output_tokens, Some(2));
        assert!(row.ttft_ms.is_some_and(|ms| ms >= 10));
        assert!(row.output_tps.is_some_and(|n| n > 0.));
    }
}
