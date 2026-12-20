//! In-process test gateways use isolated SQLite files and ephemeral loopback
//! ports. No real upstream or user credentials are involved.
use super::*;
use axum::{
    Json,
    extract::ws::{Message, WebSocketUpgrade},
    http::HeaderMap,
};
use convert::Wire::*;
use futures_util::{SinkExt, StreamExt};
use reqwest::multipart::{Form, Part};
use tokio::{net::TcpListener, task::JoinHandle};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message as WsMessage, client::IntoClientRequest},
};

const LOCAL: &str = "synthetic-client";
const SECOND: &str = "another-client";
const REMOTE: &str = "synthetic-upstream";
const RELAY: &str = "relay-alias";

fn prompt() -> Value {
    json!({"model":RELAY,"messages":[
    {"role":"system","content":"stay helpful"},
    {"role":"user","content":"hello"},
    {"role":"assistant","tool_calls":[{"type":"function","id":"call_abc","function":{"name":"lookup","arguments":"{\"q\":7}"}}]},
    {"role":"tool","tool_call_id":"call_abc","content":"done"}
],"tools":[{"type":"function","function":{"name":"lookup","parameters":{"type":"object","properties":{"q":{"type":"integer"}}}}}],
"temperature":0.25,"max_tokens":99,"tool_choice":{"type":"function","function":{"name":"lookup"}}})
}

#[test]
fn request_conversions_keep_tool_calls_and_instructions() {
    for wire in [Anthropic, Gemini, Responses] {
        let translated = convert::input(Chat, wire, &prompt(), true).unwrap();
        let chat = convert::input(wire, Chat, &translated, false).unwrap();
        assert_eq!(chat["messages"][0]["content"], "stay helpful");
        assert_eq!(chat["messages"][1]["content"], "hello");
        assert_eq!(
            chat["messages"][2]["tool_calls"][0]["function"]["arguments"],
            r#"{"q":7}"#
        );
        assert_eq!(
            chat["messages"][3]["content"],
            if wire == Gemini {
                r#"{"result":"done"}"#
            } else {
                "done"
            }
        );
        assert_eq!(chat["messages"][3]["tool_call_id"], "call_abc");
        assert_eq!(
            chat["tools"][0]["function"]["parameters"]["properties"]["q"]["type"],
            "integer"
        );
        assert_eq!(chat["tool_choice"]["function"]["name"], "lookup");
        assert_eq!(chat["max_tokens"], 99);
        assert_eq!(chat["temperature"], 0.25);
    }
    let mut bad = prompt();
    bad["messages"][1]["content"] = json!([{"type":"video","id":"secret"}]);
    assert!(convert::input(Chat, Gemini, &bad, false).is_err());
}

fn chat_response() -> Value {
    json!({"id":"chat_a","choices":[{"message":{"role":"assistant","content":"你好",
    "tool_calls":[{"type":"function","id":"call_1","function":{"name":"lookup","arguments":"{\"q\":2}"}}]},
    "finish_reason":"tool_calls"}],"usage":{"prompt_tokens":6,"completion_tokens":3}})
}

#[test]
fn every_reply_format_round_trips_text_tools_and_usage() {
    for from in [Chat, Gemini, Anthropic, Responses] {
        let source = convert::output(Chat, from, &chat_response(), "local").unwrap();
        for to in [Chat, Gemini, Anthropic, Responses] {
            let converted = convert::output(from, to, &source, "local").unwrap();
            let r = convert::decode(to, &converted).unwrap();
            assert_eq!(r.text, "你好");
            assert_eq!(r.calls[0].name, "lookup");
            assert_eq!(r.calls[0].id, "call_1");
            assert_eq!(r.calls[0].arguments, r#"{"q":2}"#);
            assert_eq!((r.usage.prompt, r.usage.output), (6, 3));
        }
    }
}

fn chat_stream() -> String {
    let events = [
        json!({"choices":[{"delta":{"content":"早"}}]}),
        json!({"choices":[{"delta":{"content":"安"}}]}),
        json!({"choices":[{"delta":{"tool_calls":[
            {"index":0,"id":"id_a","function":{"name":"sum","arguments":"{\"a\":"}},
            {"index":1,"id":"id_b","function":{"name":"echo","arguments":"{\"b\":"}}]}}]}),
        json!({"choices":[{"delta":{"tool_calls":[
            {"index":1,"function":{"arguments":"2}"}},{"index":0,"function":{"arguments":"1}"}}]},
            "finish_reason":"tool_calls"}]}),
        json!({"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}),
    ];
    let mut result: String = events.iter().map(|v| format!("data: {v}\n\n")).collect();
    result.push_str("data: [DONE]\n\n");
    result
}

async fn translate(from: Wire, to: Wire, data: String) -> String {
    let mut events = Events::new(
        axum::http::Response::new(reqwest::Body::from(data)).into(),
        REMOTE.into(),
    );
    events.bridge = Some(Bridge::new(from, to, RELAY, "native"));
    let mut out = String::new();
    while !events.done {
        let Some(frame) = events.next().await.unwrap() else {
            break;
        };
        out.push_str(std::str::from_utf8(&frame).unwrap());
    }
    out
}
#[tokio::test]
async fn fragmented_parallel_tool_calls_survive_every_sse_adapter() {
    for wire in [Gemini, Anthropic, Responses] {
        let stream = translate(Chat, wire, chat_stream()).await;
        let roundtrip = translate(wire, Chat, stream).await;
        assert!(roundtrip.contains("早") && roundtrip.contains("安"));
        assert!(roundtrip.contains(r#""arguments":"{\"a\":1}""#));
        assert!(roundtrip.contains(r#""arguments":"{\"b\":2}""#));
        assert!(roundtrip.contains(r#""total_tokens":12"#));
        assert!(roundtrip.ends_with("data: [DONE]\n\n"));
    }
}

async fn serve(router: Router) -> (String, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    (
        url,
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() }),
    )
}

struct Fixture {
    _dir: tempfile::TempDir,
    state: AppState,
    url: String,
    client: reqwest::Client,
    tasks: Vec<JoinHandle<()>>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

impl Fixture {
    async fn new(protocol: &str, router: Router) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (state, writer) = crate::initialize(dir.path()).await.unwrap();
        let (base, provider) = serve(router).await;
        let db = &state.db;
        sqlx::query("INSERT INTO groups(id,name) VALUES(1,'test')")
            .execute(db)
            .await
            .unwrap();
        for name in [LOCAL, SECOND] {
            sqlx::query("INSERT INTO downstream_keys(name,group_id,token_hash,key_hint) VALUES(?,1,?,'test')")
                .bind(name).bind(crate::secrets::hash(name).as_slice()).execute(db).await.unwrap();
        }
        let base = format!("{base}/v1");
        let secret = state.vault.seal(REMOTE, &base).unwrap();
        let opts = json!({"protocol":protocol,"aliases":{RELAY:"native"},"aliases_only":true});
        sqlx::query(
            r#"INSERT INTO upstreams(id,name,base_url,secret,key_hint,models,options)
            VALUES(1,'mock',?,?,'test','["native"]',?)"#,
        )
        .bind(base)
        .bind(secret)
        .bind(opts.to_string())
        .execute(db)
        .await
        .unwrap();
        sqlx::query("INSERT INTO upstream_groups VALUES(1,1)")
            .execute(db)
            .await
            .unwrap();
        let (url, gateway) = serve(crate::router(state.clone())).await;
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        Self {
            _dir: dir,
            state,
            url,
            client,
            tasks: vec![provider, gateway, writer],
        }
    }

    fn post(&self, path: &str) -> reqwest::RequestBuilder {
        self.client
            .post(format!("{}{path}", self.url))
            .bearer_auth(LOCAL)
    }
    async fn ws(
        &self,
        path: &str,
    ) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>
    {
        let mut req = format!("{}{path}", self.url.replacen("http", "ws", 1))
            .into_client_request()
            .unwrap();
        req.headers_mut().insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer synthetic-client"),
        );
        timeout(Duration::from_secs(4), connect_async(req))
            .await
            .unwrap()
            .unwrap()
            .0
    }

    async fn charges(&self) -> Vec<(String, i64, Option<i64>)> {
        sqlx::query_as("SELECT model,status,total_tokens FROM meter_requests ORDER BY id")
            .fetch_all(&self.state.db)
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn anthropic_and_gemini_adapters_apply_aliases_credentials_and_observe_raw_usage() {
    let mock=Router::new().route("/v1/messages",post(|h:HeaderMap,Json(v):Json<Value>|async move{
        assert_eq!(h["x-api-key"],REMOTE);
        assert!(h.contains_key("anthropic-version"));
        assert!(!h.contains_key("authorization") && !h.contains_key("x-goog-api-key"));
        assert_eq!(v["model"],"native");
        assert_eq!(v["messages"][0]["content"][0]["text"],"hello");
        Json(json!({"type":"message","role":"assistant","model":"native","content":[{"type":"text","text":"hi"}],
            "stop_reason":"end_turn","usage":{"input_tokens":9,"output_tokens":4}}))
    }));
    let f = Fixture::new("anthropic", mock).await;
    let r = f
        .client
        .post(format!(
            "{}/v1beta/models/{RELAY}:generateContent?unused=ignored",
            f.url
        ))
        .header("x-goog-api-key", LOCAL)
        .json(&json!({"contents":[{"parts":[{"text":"hello"}]}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let data: Value = r.json().await.unwrap();
    assert_eq!(data["modelVersion"], RELAY);
    assert_eq!(data["candidates"][0]["content"]["parts"][0]["text"], "hi");
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(13))]);

    let mock=Router::new().route("/v1beta/models/native:streamGenerateContent",post(|h:HeaderMap,uri:axum::http::Uri,Json(v):Json<Value>|async move{
        assert_eq!(uri.query(),Some("alt=sse"));
        assert_eq!(h["x-goog-api-key"],REMOTE);
        assert!(!h.contains_key("authorization") && !h.contains_key("x-api-key"));
        assert!(v.get("model").is_none() && v.get("stream").is_none());
        assert_eq!(v["contents"][0]["parts"][0]["text"],"hello");
        "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hey\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":3,\"candidatesTokenCount\":4}}\n\n"
    }));
    let f = Fixture::new("gemini", mock).await;
    let r=f.client.post(format!("{}/v1/messages",f.url)).header("x-api-key",LOCAL)
        .json(&json!({"model":RELAY,"stream":true,"messages":[{"role":"user","content":"hello"}],"max_tokens":100}))
        .send().await.unwrap();
    assert_eq!(r.status(), 200);
    let data = r.text().await.unwrap();
    assert!(
        data.contains("message_start") && data.contains("hey") && data.contains("message_stop")
    );
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(7))]);
}
#[tokio::test]
async fn resource_fetch_checks_key_group_model_and_rotated_upstream_secret() {
    let mock=Router::new()
        .route("/v1/files",post(|mut data:axum::extract::Multipart|async move{
            let mut files=0;
            while let Some(f)=data.next_field().await.unwrap(){
                assert_ne!(f.name(),Some("model"));
                if f.name()==Some("file"){
                    assert_eq!(f.file_name(),Some("example.txt"));
                    assert_eq!(f.bytes().await.unwrap(),"example bytes");
                    files+=1;
                }
            }
            assert_eq!(files,1);
            Json(json!({"id":"file_1","object":"file"}))
        }))
        .route("/v1/files/file_1/content",get(||async{"example bytes"}))
        .route("/v1/videos",post(|Json(v):Json<Value>|async move{
            assert_eq!(v["model"],"native");
            Json(json!({"id":"vid_a","model":"native"}))
        }))
        .route("/v1/videos/vid_a",get(||async{Json(json!({"id":"vid_a","model":"native","status":"completed","usage":{"input_tokens":123,"output_tokens":450}}))})
            .delete(||async{StatusCode::NO_CONTENT}));
    let f = Fixture::new("openai", mock).await;
    let form = || {
        Form::new().text("purpose", "user_data").part(
            "file",
            Part::bytes(b"example bytes".to_vec()).file_name("example.txt"),
        )
    };
    for invalid in [
        form(),
        form().text("model", RELAY).text("model", RELAY),
        Form::new().text("file", "malformed").text("model", RELAY),
    ] {
        assert_eq!(
            f.post("/v1/files")
                .multipart(invalid)
                .send()
                .await
                .unwrap()
                .status(),
            400
        );
    }
    let upload = f
        .post("/v1/files")
        .multipart(form().text("model", RELAY))
        .send()
        .await
        .unwrap();
    assert_eq!(upload.status(), 200);
    for (key, expected) in [(LOCAL, 1), (SECOND, 0)] {
        let url = format!("{}/v1/files?model={RELAY}", f.url);
        let data = f
            .client
            .get(url)
            .bearer_auth(key)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(data["data"].as_array().unwrap().len(), expected);
    }
    let url = format!("{}/v1/files/file_1/content", f.url);
    let download = |key: &str| f.client.get(&url).bearer_auth(key).send();
    assert_eq!(
        download(LOCAL).await.unwrap().bytes().await.unwrap(),
        "example bytes"
    );
    assert_eq!(download(SECOND).await.unwrap().status(), 404);
    let link = json!({"model":RELAY,"input":[{"type":"input_file","file_id":"file_1"}]});
    assert_eq!(
        f.client
            .post(format!("{}/v1/responses", f.url))
            .bearer_auth(SECOND)
            .json(&link)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    let video = f
        .post("/v1/videos")
        .json(&json!({"model":RELAY,"prompt":"city"}))
        .send()
        .await
        .unwrap();
    assert_eq!(video.json::<Value>().await.unwrap()["model"], RELAY);
    let video_url = format!("{}/v1/videos/vid_a", f.url);
    let status = |key: &str| f.client.get(&video_url).bearer_auth(key).send();
    assert_eq!(status(SECOND).await.unwrap().status(), 404);
    assert_eq!(status(LOCAL).await.unwrap().status(), 200);
    assert_eq!(
        f.client
            .delete(&video_url)
            .bearer_auth(LOCAL)
            .send()
            .await
            .unwrap()
            .status(),
        204
    );
    assert_eq!(status(LOCAL).await.unwrap().status(), 404);
    let counts: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT sum(billable),sum(coalesce(total_tokens,0)),
        sum(held_nanos),sum(coalesce(revenue_nanos,0)) FROM meter_requests",
    )
    .fetch_one(&f.state.db)
    .await
    .unwrap();
    assert_eq!(counts, (1, 0, 0, 0));
    let base: String = sqlx::query_scalar("SELECT base_url FROM upstreams")
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    let new_key = f.state.vault.seal("new-remote-value", &base).unwrap();
    sqlx::query("UPDATE upstreams SET secret=?")
        .bind(new_key)
        .execute(&f.state.db)
        .await
        .unwrap();
    assert!(!download(LOCAL).await.unwrap().status().is_success());
}

#[tokio::test]
async fn converted_stream_and_auxiliary_paths_block_sensitive_custom_headers_and_arbitrary_urls() {
    let mock=Router::new().route("/v1/messages",post(|h:HeaderMap,Json(v):Json<Value>|async move{
        assert_eq!(h["x-site-token"],"private-header-token");
        assert_eq!(h["x-api-key"],REMOTE);
        if v["stream"]==true {
            return "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"private-header-token\"}}\n\n".into_response();
        }
        Json(json!({"type":"message","role":"assistant","content":[{"type":"text","text":"private-header-token"}]})).into_response()
    }));
    let f = Fixture::new("anthropic", mock).await;
    let base: String = sqlx::query_scalar("SELECT base_url FROM upstreams")
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    let transport = f
        .state
        .vault
        .seal(
            r#"{"headers":{"x-site-token":"private-header-token"}}"#,
            &format!("transport:{base}"),
        )
        .unwrap();
    sqlx::query("UPDATE upstreams SET transport=?")
        .bind(transport)
        .execute(&f.state.db)
        .await
        .unwrap();
    for stream in [false, true] {
        let mut v = prompt();
        v["stream"] = json!(stream);
        let response = f
            .post("/v1/chat/completions")
            .json(&v)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 502);
        assert!(
            !response
                .text()
                .await
                .unwrap()
                .contains("private-header-token")
        );
    }
    for path in [
        "/v1beta/models/native:unexpected",
        "/v1beta/models/foo%2F..%2Fbar:generateContent",
        "/v1/not-an-api",
        "/v1/files/path%2Fescape/content",
    ] {
        let response = f.post(path).json(&json!({})).send().await.unwrap();
        assert!(response.status().is_client_error());
    }
    let mut tail = String::new();
    check_fragments(&mut tail, &json!({"delta":"synthetic-"}), REMOTE, &[]).unwrap();
    assert!(check_fragments(&mut tail, &json!({"delta":"upstream"}), REMOTE, &[]).is_err());
    assert!(check_escaped(r#"{"delta":"synthetic-\u0075pstream"}"#, REMOTE).is_err());
}

#[tokio::test]
async fn responses_websocket_rechecks_every_turn_and_keeps_raw_usage() {
    let mock=Router::new()
        .route("/v1/responses",post(|Json(v):Json<Value>|async move{
            assert_eq!(v["model"],"native");
            assert_eq!(v["stream"],true);
            assert!(v.get("type").is_none());
            "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_mock\",\"model\":\"native\"}}\n\nevent: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_mock\",\"usage\":{\"input_tokens\":5,\"output_tokens\":3}}}\n\n"
        }))
        .route("/v1/responses/compact",post(|Json(v):Json<Value>|async move{
            assert_eq!(v["model"],"native");
            Json(json!({"object":"response.compaction","output":[{"type":"compaction","encrypted_content":"data"}]}))
        }));
    let f = Fixture::new("openai", mock).await;
    let mut ws = f.ws("/v1/responses").await;
    for turn in 0..3 {
        let mut v = json!({"type":"response.create","model":RELAY,"input":"hi"});
        if turn == 1 {
            v["previous_response_id"] = json!("resp_mock");
        }
        if turn == 2 {
            sqlx::query("UPDATE downstream_keys SET enabled=0 WHERE id=1")
                .execute(&f.state.db)
                .await
                .unwrap();
        }
        ws.send(WsMessage::Text(v.to_string().into()))
            .await
            .unwrap();
        let first = timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        let first: Value = serde_json::from_str(&first).unwrap();
        if turn == 2 {
            assert_eq!(first["type"], "error");
            break;
        }
        assert_eq!(first["type"], "response.created");
        assert_eq!(first["response"]["model"], RELAY);
        let final_event = timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        assert!(final_event.contains("response.completed"));
    }
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(8)); 2]);
    let uri = format!("{}/backend-api/codex/responses/compact", f.url);
    let denied = f
        .client
        .post(&uri)
        .bearer_auth(SECOND)
        .json(&json!({"model":RELAY,"previous_response_id":"resp_mock"}))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 404);
    let compact = f
        .client
        .post(&uri)
        .bearer_auth(SECOND)
        .json(&json!({"model":RELAY,"input":"ok"}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        compact.json::<Value>().await.unwrap()["object"],
        "response.compaction"
    );
}

#[tokio::test]
async fn realtime_uses_managed_client_and_meters_each_response() {
    let mock=Router::new().route("/v1/realtime",get(|ws:WebSocketUpgrade,h:HeaderMap,uri:axum::http::Uri|async move{
        assert_eq!(h["authorization"],format!("Bearer {REMOTE}"));
        assert_eq!(uri.query(),Some("model=native"));
        ws.on_upgrade(|mut socket|async move{
            let init=json!({"type":"session.created","session":{"model":"native","client_secret":"hidden"}});
            socket.send(Message::Text(init.to_string().into())).await.unwrap();
            for _ in 0..2{
                let msg=socket.recv().await.unwrap().unwrap().into_text().unwrap();
                let v:Value=serde_json::from_str(&msg).unwrap();
                assert_eq!(v["type"],"response.create");
                let done=json!({"type":"response.done","response":{"status":"completed","usage":{"input_tokens":2,"output_tokens":2}}});
                socket.send(Message::Text(done.to_string().into())).await.unwrap();
            }
        })
    }));
    let f = Fixture::new("openai", mock).await;
    let mut ws = f
        .ws(&format!("/v1/realtime?model={RELAY}&ignored=true"))
        .await;
    let init = timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    assert!(init.contains(RELAY) && !init.contains("hidden"));
    for _ in 0..2 {
        ws.send(WsMessage::Text(r#"{"type":"response.create"}"#.into()))
            .await
            .unwrap();
        let done = timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        assert!(done.contains("response.done"));
    }
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(4)); 2]);
}
#[tokio::test]
async fn codex_warmup_is_local_and_bound_to_the_stream() {
    let mock = Router::new().route(
        "/v1/responses",
        post(|Json(v): Json<Value>| async move {
            assert_eq!(v["input"][0]["content"], "prepare");
            assert_eq!(v["input"][1]["content"], "now");
            assert!(v.get("previous_response_id").is_none());
            assert!(v.get("stream_id").is_none());
            "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_result\"}}\n\n"
        }),
    );
    let f = Fixture::new("responses", mock).await;
    let mut ws = f.ws("/backend-api/codex/responses").await;
    let warm = json!({"type":"response.create","model":RELAY,"stream_id":"test","input":"prepare","generate":false});
    ws.send(WsMessage::Text(warm.to_string().into()))
        .await
        .unwrap();
    let mut handle = Value::Null;
    for kind in [
        "response.created",
        "response.in_progress",
        "response.completed",
    ] {
        let msg = timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        let v: Value = serde_json::from_str(&msg).unwrap();
        assert_eq!(v["type"], kind);
        assert_eq!(v["stream_id"], "test");
        handle = v["response"]["id"].clone();
    }
    for (stream, kind) in [("wrong", "error"), ("test", "response.completed")] {
        let req = json!({"type":"response.create","model":RELAY,"input":"now","stream_id":stream,"previous_response_id":handle});
        ws.send(WsMessage::Text(req.to_string().into()))
            .await
            .unwrap();
        let msg = timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(&msg).unwrap()["type"], kind);
    }
    let charges: Vec<(i64, Option<i64>)> =
        sqlx::query_as("SELECT billable,upstream_id FROM meter_requests ORDER BY id")
            .fetch_all(&f.state.db)
            .await
            .unwrap();
    assert_eq!(charges, vec![(0, None), (1, Some(1))]);
}

#[tokio::test]
async fn auxiliary_json_audio_and_multipart_follow_the_same_permissions() {
    let mock = Router::new()
        .route(
            "/v1/audio/speech",
            post(|Json(v): Json<Value>| async move {
                assert_eq!(v["model"], "native");
                (
                    [(header::CONTENT_TYPE, "audio/mpeg")],
                    b"ID3 fake MP3".as_slice(),
                )
            }),
        )
        .route(
            "/v1/audio/transcriptions",
            post(|mut form: axum::extract::Multipart| async move {
                let mut model = None;
                let mut file = None;
                while let Some(field) = form.next_field().await.unwrap() {
                    match field.name().unwrap() {
                        "model" => model = Some(field.text().await.unwrap()),
                        "file" => file = Some(field.bytes().await.unwrap()),
                        _ => panic!("unexpected field"),
                    }
                }
                assert_eq!(model.as_deref(), Some("native"));
                assert_eq!(file.unwrap(), "audio bytes");
                Json(json!({"text":"hello"}))
            }),
        )
        .fallback(
            |h: HeaderMap, uri: axum::http::Uri, Json(v): Json<Value>| async move {
                assert!(uri.query().is_none());
                assert_eq!(h["authorization"], format!("Bearer {REMOTE}"));
                assert_eq!(v["model"], "native");
                Json(json!({"object":"list","model":"native","data":[uri.path()]}))
            },
        );
    let f = Fixture::new("openai", mock).await;
    for name in [
        "embeddings",
        "completions",
        "images/generations",
        "search",
        "alpha/search",
        "decisions",
        "moderations",
        "rerank",
        "systemone",
    ] {
        let path = format!("/v1/{name}");
        let r = f
            .post(&format!("{path}?provider=other&key=secret"))
            .json(&json!({"model":RELAY,"input":"test"}))
            .send()
            .await
            .unwrap();
        let data: Value = r.json().await.unwrap();
        assert_eq!(data["data"][0], path);
        assert_eq!(data["model"], RELAY);
        let denied = f
            .post(&path)
            .json(&json!({"model":"native","input":"test"}))
            .send()
            .await
            .unwrap();
        assert!(denied.status().is_client_error());
    }
    let audio = f
        .post("/v1/audio/speech")
        .json(&json!({"model":RELAY,"input":"test","voice":"ash"}))
        .send()
        .await
        .unwrap();
    assert_eq!(audio.headers()["content-type"], "audio/mpeg");
    assert_eq!(audio.bytes().await.unwrap(), "ID3 fake MP3");
    let form = Form::new().text("model", RELAY).part(
        "file",
        Part::bytes(b"audio bytes".to_vec()).file_name("clip.wav"),
    );
    let data = f
        .post("/v1/audio/transcriptions")
        .multipart(form)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(data["text"], "hello");
    assert_eq!(f.charges().await.len(), 11);
}

#[tokio::test]
async fn preflight_failure_switches_protocol_without_charging_twice() {
    let bad = Router::new().route(
        "/v1/messages",
        post(|| async {
            ": ping\n\nevent: error\ndata: {\"error\":{\"message\":\"private\"}}\n\n"
        }),
    );
    let good=Router::new().route("/v1/responses",post(|Json(v):Json<Value>|async move{
        assert_eq!(v["model"],"native");
        assert_eq!(v["input"][0]["role"],"user");
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"second\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":4,\"output_tokens\":2}}}\n\n"
    }));
    let mut f = Fixture::new("anthropic", bad).await;
    let (base, task) = serve(good).await;
    f.tasks.push(task);
    let base = format!("{base}/v1");
    let secret = f.state.vault.seal(REMOTE, &base).unwrap();
    let opts = json!({"protocol":"responses","aliases":{RELAY:"native"},"aliases_only":true});
    sqlx::query(
        r#"INSERT INTO upstreams(id,name,base_url,secret,key_hint,models,options,priority)
            VALUES(2,'second',?,?,'test','["native"]',?,102)"#,
    )
    .bind(base)
    .bind(secret)
    .bind(opts.to_string())
    .execute(&f.state.db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO upstream_groups VALUES(2,1)")
        .execute(&f.state.db)
        .await
        .unwrap();
    let mut v = prompt();
    v["stream"] = json!(true);
    let response = f
        .post("/v1/chat/completions")
        .json(&v)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let content = response.text().await.unwrap();
    assert!(
        content.contains("second")
            && content.ends_with("data: [DONE]\n\n")
            && !content.contains("private")
    );
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(6))]);
    let winning_id: i64 = sqlx::query_scalar("SELECT upstream_id FROM meter_requests")
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    assert_eq!(winning_id, 2);
}
#[tokio::test]
async fn compatibility_paths_are_authenticated_and_keep_the_fixed_target() {
    let mock = Router::new().fallback(|uri: axum::http::Uri, Json(v): Json<Value>| async move {
        assert_eq!(v["model"], "native");
        if uri.path() == "/v1/chat/completions" {
            return Json(chat_response());
        }
        Json(json!({"target":uri.path()}))
    });
    let f = Fixture::new("openai", mock).await;
    for (path, expected) in [
        ("/jina/v1/embeddings", "/v1/embeddings"),
        ("/jina/v1/rerank", "/v1/rerank"),
        ("/typesafe/v1/systemone", "/v1/systemone"),
    ] {
        let url = format!("{}{path}", f.url);
        let v = json!({"model":RELAY,"input":"example"});
        assert_eq!(
            f.client.post(&url).json(&v).send().await.unwrap().status(),
            401
        );
        let reply = f
            .post(path)
            .json(&v)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(reply["target"], expected);
    }
    let a = f
        .post("/anthropic/v1/messages")
        .json(&json!({"model":RELAY,"messages":[{"role":"user","content":"go"}]}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(a["content"][0]["text"], "你好");
    for prefix in ["/gemini/v1", "/gemini/v1beta"] {
        let reply = f
            .post(&format!("{prefix}/models/{RELAY}:generateContent"))
            .json(&json!({"contents":[{"parts":[{"text":"go"}]}]}))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(
            reply["candidates"][0]["content"]["parts"][0]["text"],
            "你好"
        );
    }
}

#[path = "image_tests.rs"]
mod image_tests;

#[path = "conversion_tests.rs"]
mod conversion_tests;

#[tokio::test]
async fn native_requests_share_canonical_bytes_and_rewrite_only_routing_fields() {
    let f = Fixture::new("openai", Router::new()).await;
    let p = Principal { id: 1, group_id: 1 };
    let mut c = f
        .state
        .plan_relay(p, RELAY, "", "routing-fields")
        .await
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    let body = json!({"model":RELAY,"stream":true,
        "messages":[{"role":"user","content":"test"}],
        "metadata":{"model":RELAY,"quoted":"\n🎨","stream_options":{"include_usage":false}},
        "stream_options":{"include_usage":false,"other":"preserve me"}});
    let req = HttpRequest::post("/chat/completions")
        .body(Body::from(body.to_string()))
        .unwrap();
    let input = Input::read(&f.state, p, "/chat/completions", req)
        .await
        .unwrap();
    let before = input.body.clone();
    let request = input.outbound(&c, true).unwrap().0.build().unwrap();
    assert_eq!(request.headers()["content-type"], "application/json");
    let result: Value =
        serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
    let mut expected = body.clone();
    expected["stream_options"]["include_usage"] = json!(true);
    expected["model"] = json!("native");
    assert_eq!(result, expected);
    // The first candidate must not leave the next candidate with a mutated body.
    c.model = RELAY.into();
    let original = input.outbound(&c, false).unwrap().0.build().unwrap();
    let bytes = original.body().unwrap().as_bytes().unwrap();
    assert_eq!(bytes.as_ptr(), before.as_ptr());
    assert_eq!(bytes, before.as_ref());
    assert_eq!(input.json, body);
}

#[tokio::test]
async fn long_buffered_tool_stream_settles_original_usage_once() {
    let stream=Router::new().route("/v1/chat/completions",post(||async{
        let mut frames=String::new();
        let mut push=|v:Value|frames.push_str(&format!("data: {v}\n\n"));
        push(json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function",
            "function":{"name":"lookup","arguments":"{\"value\":\""}}]}}],"usage":{"prompt_tokens":10}}));
        for _ in 0..4100 {
            push(json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"x"}}]}}]}));
        }
        push(json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"}"}}]},"finish_reason":"tool_calls"}]}));
        push(json!({"choices":[],"usage":{"completion_tokens":25}}));
        frames.push_str("data: [DONE]\n\n");
        frames
    }));
    let f = Fixture::new("chat", stream).await;
    let response = f
        .post("/v1/responses")
        .json(&json!({"model":RELAY,"input":"lookup","stream":true}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let text = response.text().await.unwrap();
    assert!(text.contains("response.completed") && text.contains(&"x".repeat(4100)));
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(35))]);
}

#[tokio::test]
async fn empty_done_before_output_switches_to_the_next_route() {
    let bad = Router::new().route(
        "/v1/chat/completions",
        post(|| async { ": heartbeat\n\ndata: [DONE]\n\n" }),
    );
    let mut f = Fixture::new("openai", bad).await;
    let (base,server)=serve(Router::new().route("/v1/chat/completions",post(||async{
        "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}],\"usage\":{\"total_tokens\":12}}\n\ndata: [DONE]\n\n"
    }))).await;
    f.tasks.push(server);
    let base = format!("{base}/v1");
    let secret = f.state.vault.seal(REMOTE, &base).unwrap();
    sqlx::query(
        "INSERT INTO upstreams(id,name,base_url,secret,key_hint,models,options,priority)
        SELECT 2,'fallback',?,?,'test',models,options,102 FROM upstreams WHERE id=1",
    )
    .bind(base)
    .bind(secret)
    .execute(&f.state.db)
    .await
    .unwrap();
    sqlx::query("INSERT INTO upstream_groups VALUES(2,1)")
        .execute(&f.state.db)
        .await
        .unwrap();
    let mut v = prompt();
    v["stream"] = json!(true);
    let response = f
        .post("/v1/chat/completions")
        .json(&v)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(response.text().await.unwrap().contains("recovered"));
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(12))]);
}

#[path = "timing_tests.rs"]
mod timing_tests;

#[path = "smart_routing_tests.rs"]
mod smart_routing_tests;
