// Local image endpoint integration tests. Reuse the same temporary HTTP
// server, aliases, client and isolated metering database as chat tests.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::sync::atomic::{AtomicUsize, Ordering};

const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+sEjUAAAAASUVORK5CYII=";
const GENERATE: &str = "/v1/images/generations";
const EDIT: &str = "/v1/images/edits";
const GEMINI_IMAGE: &str = "/v1beta/models/native:generateContent";

fn png() -> Part {
    Part::bytes(STANDARD.decode(PNG).unwrap())
        .mime_str("image/png")
        .unwrap()
        .file_name("one.png")
}
fn upload() -> Form {
    Form::new().text("model", RELAY).text("prompt", "combine")
}

fn image_reply() -> Value {
    json!({
        "candidates":[{"content":{"parts":[
            {"thought":true,"inlineData":{"mimeType":"image/png","data":"internal"}},
            {"text":"private provider message"},
            {"inlineData":{"data":PNG,"mimeType":"image/png"}}
        ]},"finishReason":"STOP"}],
        "usageMetadata": {
            "promptTokenCount":7,"candidatesTokenCount":11,"thoughtsTokenCount":2,
            "totalTokenCount":20,"promptTokensDetails":[{"modality":"TEXT","tokenCount":3},{"modality":"IMAGE","tokenCount":4}]
        }
    })
}

#[tokio::test]
async fn generation_uses_alias_correct_credentials_and_original_meter() {
    let mock = Router::new().route(GEMINI_IMAGE, post(|headers:HeaderMap,uri:axum::http::Uri,Json(v):Json<Value>|async move {
        assert_eq!(headers["x-goog-api-key"],REMOTE);
        assert!(!headers.contains_key("authorization") && !headers.contains_key("x-api-key"));
        assert!(!headers.contains_key("cookie"));
        assert!(uri.query().is_none());
        assert_eq!(v,json!({
          "contents":[{"role":"user","parts":[{"text":"blue sky"}]}],
          "generationConfig":{"responseModalities":["IMAGE"],"imageConfig":{"aspectRatio":"3:2"}}
        }));
        Json(image_reply())
    }));
    let f = Fixture::new("gemini", mock).await;
    for stream in [false, true] {
        let response = f.post(&format!("{GENERATE}?key=private")).header("cookie","test=123")
            .json(&json!({"model":RELAY,"prompt":"blue sky","n":1,"size":"1536x1024","response_format":"b64_json","stream":stream,"user":"local-only"}))
            .send().await.unwrap();
        assert_eq!(response.status(), 200);
        assert!(response.headers().contains_key("x-request-id"));
        let data: Value = if stream {
            assert_eq!(response.headers()["content-type"], "text/event-stream");
            let text = response.text().await.unwrap();
            assert!(text.starts_with("event: image_generation.completed\ndata: "));
            let data: Value = serde_json::from_str(text.split_once("data: ").unwrap().1).unwrap();
            assert_eq!(data["b64_json"], PNG);
            data
        } else {
            let data: Value = response.json().await.unwrap();
            assert_eq!(data["data"][0]["b64_json"], PNG);
            assert_eq!(data["data"].as_array().unwrap().len(), 1);
            data
        };
        assert_eq!(data["usage"]["output_tokens"], 13);
        assert_eq!(data["usage"]["input_tokens_details"]["image_tokens"], 4);
        assert!(!data.to_string().contains("private"));
        assert!(!data.to_string().contains("internal"));
    }
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(20)); 2]);
}

#[tokio::test]
async fn edits_keep_reference_order_for_json_and_multipart() {
    let mock = Router::new().route(
        GEMINI_IMAGE,
        post(|Json(v): Json<Value>| async move {
            assert_eq!(
                v["contents"][0]["parts"],
                json!([
            {"inlineData":{"mimeType":"image/png","data":PNG}},
            {"inlineData":{"mimeType":"image/jpeg","data":"/9j/AA=="}},
            {"text":"combine"}])
            );
            assert_eq!(
                v["generationConfig"],
                json!({"responseModalities":["IMAGE"]})
            );
            Json(image_reply())
        }),
    );
    let f = Fixture::new("gemini", mock).await;
    let response = f.post(EDIT).json(&json!({"model":RELAY,"prompt":"combine",
        "images":[{"image_url":format!("data:image/png;base64,{PNG}")},{"image_url":"data:image/jpeg;base64,/9j/AA=="}]
    })).send().await.unwrap();
    assert_eq!(response.status(), 200);
    for name in ["image", "image[]"] {
        let form = upload()
            .text("stream", "true")
            .text("partial_images", "0")
            .part(name, png())
            .part(
                name,
                Part::bytes(vec![0xFF, 0xD8, 0xFF, 0]).file_name("two.jpg"),
            );
        let r = f.post(EDIT).multipart(form).send().await.unwrap();
        assert_eq!(r.status(), 200);
        let out = r.text().await.unwrap();
        assert!(out.starts_with("event: image_edit.completed\ndata: "));
        assert!(out.contains(PNG));
    }
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(20)); 3]);
}

#[tokio::test]
async fn incompatible_edits_and_unsafe_remote_references_never_reach_gemini() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let mock = Router::new().fallback(move || async move {
        counter.fetch_add(1, Ordering::SeqCst);
        Json(image_reply())
    });
    let f = Fixture::new("gemini", mock).await;
    for input in [
        json!({"n":2}),
        json!({"size":"17x23"}),
        json!({"response_format":"url"}),
        json!({"quality":"high"}),
        json!({"stream":true,"partial_images":1}),
        json!({"background":"transparent"}),
        json!({"prompt":""}),
        json!({"generationConfig":{"imageConfig":{"outputGcsUri":"gs://test"}}}),
    ] {
        let mut payload = json!({"model":RELAY,"prompt":"draw"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(input.as_object().unwrap().clone());
        let response = f.post(GENERATE).json(&payload).send().await.unwrap();
        assert_eq!(response.status(), 400);
    }
    for url in [
        "https://example.invalid/file.png",
        "http://127.0.0.1:1/test",
        "file:///secret",
        "data:image/png;base64,/9j/AA==",
        "data:image/png;base64,invalid",
    ] {
        let response = f
            .post(EDIT)
            .json(&json!({"model":RELAY,"prompt":"edit","images":[{"image_url":url}]}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 400);
    }
    let r = f
        .post(EDIT)
        .multipart(upload().part("image", png()).part("mask", png()))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 400);
    let unauthorized = f
        .client
        .post(format!("{}{GENERATE}", f.url))
        .json(&json!({"model":RELAY,"prompt":"test"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), 401);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn native_openai_mask_variations_and_partial_stream_events_still_work() {
    let mock=Router::new()
        .route(GENERATE,post(|Json(v):Json<Value>|async move{
            assert_eq!(v["model"],"native");
            assert_eq!(v["partial_images"],1);
            format!("event: image_generation.partial_image\ndata: {{\"type\":\"image_generation.partial_image\",\"b64_json\":\"{PNG}\"}}\n\nevent: image_generation.completed\ndata: {{\"type\":\"image_generation.completed\",\"b64_json\":\"{PNG}\",\"usage\":{{\"input_tokens\":2,\"output_tokens\":4}}}}\n\n")
        }))
        .fallback(|uri:axum::http::Uri,mut form:axum::extract::Multipart|async move{
            let mut names=vec![];
            while let Some(f)=form.next_field().await.unwrap(){
                let name=f.name().unwrap().to_owned();
                if name=="model" {assert_eq!(f.text().await.unwrap(),"native");}
                names.push(name);
            }
            assert_eq!(names.contains(&"mask".to_owned()),uri.path()==EDIT);
            assert!(names.contains(&"image".to_owned()));
            Json(json!({"data":[{"b64_json":PNG}]}))
        });
    let f = Fixture::new("openai", mock).await;
    let r = f
        .post(GENERATE)
        .json(&json!({"model":RELAY,"prompt":"sun","stream":true,"partial_images":1}))
        .send()
        .await
        .unwrap();
    let events = r.text().await.unwrap();
    assert!(
        events.contains("image_generation.partial_image")
            && events.contains("image_generation.completed")
    );
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(6))]);
    let r = f
        .post(EDIT)
        .multipart(upload().part("image", png()).part("mask", png()))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    let r = f
        .post("/v1/images/variations")
        .multipart(Form::new().text("model", RELAY).part("image", png()))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
}

#[tokio::test]
async fn malformed_and_blocked_image_replies_do_not_leak_or_panic() {
    for (reply, expected) in [
        (
            json!({"promptFeedback":{"blockReason":"SAFETY","description":"private"}}),
            400,
        ),
        (json!({"candidates":[{"finishReason":"IMAGE_SAFETY"}]}), 400),
        (json!({"candidates":[{"content":"malformed"}]}), 502),
        (
            json!({"candidates":[{"content":{"parts":[{"inlineData":{"data":"not-an-image"}}]}}]}),
            502,
        ),
        (
            json!({"candidates":[{"content":{"parts":[{"text":"private"}]}}]}),
            502,
        ),
        (json!({"error":{"message":"private"}}), 502),
        (json!({"data":REMOTE}), 502),
    ] {
        let mock = Router::new().route(GEMINI_IMAGE, post(move || async move { Json(reply) }));
        let f = Fixture::new("gemini", mock).await;
        let response = f
            .post(GENERATE)
            .json(&json!({"model":RELAY,"prompt":"draw"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
        let text = response.text().await.unwrap();
        assert!(!text.contains("private") && !text.contains(REMOTE));
    }
}

fn gemini_image_body() -> Value {
    json!({"contents":[{"role":"user","parts":[{"text":"draw a tree"}]}],
        "generationConfig":{"responseModalities":["IMAGE"],"imageConfig":{"aspectRatio":"2:3","imageSize":"1K"}}})
}

#[tokio::test]
async fn gemini_images_go_to_the_image_api_and_return_inline_images_with_usage() {
    let mock=Router::new()
        .route(GENERATE,post(|headers:HeaderMap,Json(v):Json<Value>|async move{
            assert_eq!(headers["authorization"],format!("Bearer {REMOTE}"));
            assert!(!headers.contains_key("x-goog-api-key"));
            assert_eq!(v,json!({"prompt":"draw a tree","size":"1024x1536","model":"native","n":1}));
            Json(json!({"data":[{"b64_json":PNG}],"usage":{"input_tokens":3,"output_tokens":12,"total_tokens":15}}))
        }))
        .route(EDIT,post(|mut form:axum::extract::Multipart|async move{
            let mut names=vec![];
            while let Some(f)=form.next_field().await.unwrap(){
                let name=f.name().unwrap().to_owned();
                match name.as_str(){
                    "model"=>assert_eq!(f.text().await.unwrap(),"native"),
                    "n"=>assert_eq!(f.text().await.unwrap(),"1"),
                    "prompt"=>assert_eq!(f.text().await.unwrap(),"draw a tree"),
                    "image[]"=>assert_eq!(f.bytes().await.unwrap(),STANDARD.decode(PNG).unwrap()),
                    "size"=>assert_eq!(f.text().await.unwrap(),"1024x1536"),
                    _=>panic!("unexpected field"),
                }
                names.push(name);
            }
            assert_eq!(names.iter().filter(|n|n.as_str()=="image[]").count(),2);
            Json(json!({"data":[{"b64_json":PNG}],"usage":{"input_tokens":3,"output_tokens":12,"total_tokens":15}}))
        }));
    let f = Fixture::new("openai", mock).await;
    for editing in [false, true] {
        let mut body = gemini_image_body();
        if editing {
            let parts = body["contents"][0]["parts"].as_array_mut().unwrap();
            parts.insert(0, json!({"inlineData":{"mimeType":"image/png","data":PNG}}));
            parts.insert(
                0,
                json!({"inline_data":{"mime_type":"image/png","data":PNG}}),
            );
        }
        for action in ["generateContent", "streamGenerateContent"] {
            let response = f
                .client
                .post(format!("{}/v1beta/models/{RELAY}:{action}", f.url))
                .header("x-goog-api-key", LOCAL)
                .json(&body)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 200);
            let data: Value = if action == "streamGenerateContent" {
                assert_eq!(response.headers()["content-type"], "text/event-stream");
                let data = response.text().await.unwrap();
                serde_json::from_str(data.strip_prefix("data: ").unwrap()).unwrap()
            } else {
                response.json().await.unwrap()
            };
            assert_eq!(data["usageMetadata"]["totalTokenCount"], 15);
            assert_eq!(data["modelVersion"], RELAY);
            assert_eq!(data["candidates"][0]["finishReason"], "STOP");
            assert_eq!(
                data["candidates"][0]["content"]["parts"][0]["inlineData"],
                json!({"mimeType":"image/png","data":PNG})
            );
        }
    }
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(15)); 4]);
}

#[tokio::test]
async fn unsupported_gemini_image_features_never_fall_back_to_text_chat() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let mock = Router::new().fallback(move || async move {
        counter.fetch_add(1, Ordering::SeqCst);
        Json(json!({"data":[{"url":"https://example.invalid/token=private"}]}))
    });
    let f = Fixture::new("openai", mock).await;
    let path = format!("/v1beta/models/{RELAY}:generateContent");
    for conf in [
        json!({"responseModalities":["TEXT","IMAGE"]}),
        json!({"responseModalities":["IMAGE"],"imageConfig":{"aspectRatio":"1:1","imageSize":"4K"}}),
        json!({"response_modalities":["IMAGE"],"image_config":{"aspect_ratio":"9:16"}}),
        json!({"responseModalities":["IMAGE"],"response_modalities":["TEXT"]}),
    ] {
        let mut v = gemini_image_body();
        v["generationConfig"] = conf;
        let response = f.post(&path).json(&v).send().await.unwrap();
        assert_eq!(response.status(), 400);
    }
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert_eq!(f.charges().await, vec![(RELAY.into(), 400, None); 4]);
    let response = f
        .post(&path)
        .json(&gemini_image_body())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 502);
    assert!(!response.text().await.unwrap().contains("private"));
}

#[tokio::test]
async fn native_gemini_image_request_preserves_provider_options() {
    let mock = Router::new().route(
        GEMINI_IMAGE,
        post(|Json(v): Json<Value>| async move {
            assert_eq!(
                v["generationConfig"]["responseModalities"],
                json!(["TEXT", "IMAGE"])
            );
            assert_eq!(v["generationConfig"]["imageConfig"]["imageSize"], "2K");
            Json(image_reply())
        }),
    );
    let f = Fixture::new("gemini", mock).await;
    let config = json!({"upstream_id":1,"model":"native","workload":"image","per_image":0.03});
    sqlx::query("INSERT INTO procurement_rates(upstream_id,model,workload,config,updated_at) VALUES(1,'native','image',?,unixepoch())")
        .bind(config.to_string()).execute(&f.state.db).await.unwrap();
    let mut body = gemini_image_body();
    body["generationConfig"]["responseModalities"] = json!(["TEXT", "IMAGE"]);
    body["generationConfig"]["imageConfig"]["imageSize"] = json!("2K");
    for key in ["outputConfig", "output_config"] {
        let mut unsafe_body = body.clone();
        unsafe_body[key] = json!({"outputUriPrefix":"gs://test-bucket/"});
        let rejected = f
            .post(&format!("/gemini/v1beta/models/{RELAY}:generateContent"))
            .json(&unsafe_body)
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status(), 400);
    }
    let response = f
        .post(&format!("/gemini/v1beta/models/{RELAY}:generateContent"))
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.json::<Value>().await.unwrap()["candidates"][0]["content"]["parts"][2]["inlineData"]
            ["data"],
        PNG
    );
    let charged: (i64, Option<i64>) =
        sqlx::query_as("SELECT units,cost_nanos FROM meter_requests WHERE state='completed'")
            .fetch_one(&f.state.db)
            .await
            .unwrap();
    assert_eq!(charged, (1, Some(30_000_000)));
}

async fn additional_image_site(f: &mut Fixture, provider: Router) {
    let (base, task) = serve(provider).await;
    f.tasks.push(task);
    let base = format!("{base}/v1");
    let secret = f.state.vault.seal(REMOTE, &base).unwrap();
    let opts = json!({"protocol":"openai","aliases":{RELAY:"native"},"aliases_only":true});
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
}

#[tokio::test]
async fn image_failover_keeps_one_ticket_and_a_safety_refusal_is_terminal() {
    for blocked in [true, false] {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let primary = Router::new().route(
            GEMINI_IMAGE,
            post(move || async move {
                if blocked {
                    Json(json!({"promptFeedback":{"blockReason":"SAFETY"}})).into_response()
                } else {
                    StatusCode::SERVICE_UNAVAILABLE.into_response()
                }
            }),
        );
        let mut f = Fixture::new("gemini", primary).await;
        additional_image_site(&mut f,Router::new().route(GENERATE,post(move||async move{
            counter.fetch_add(1,Ordering::SeqCst);
            Json(json!({"data":[{"b64_json":PNG}],"usage":{"input_tokens":1,"output_tokens":4}}))
        }))).await;
        let response = f
            .post(GENERATE)
            .json(&json!({"model":RELAY,"prompt":"draw"}))
            .send()
            .await
            .unwrap();
        if blocked {
            assert_eq!(response.status(), 400);
            assert_eq!(calls.load(Ordering::SeqCst), 0);
            assert_eq!(f.charges().await, vec![(RELAY.into(), 400, None)]);
        } else {
            assert_eq!(response.status(), 200);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(5))]);
        }
    }
}

#[tokio::test]
async fn versioned_gemini_base_does_not_prepend_a_second_version_segment() {
    let mock = Router::new().route(GEMINI_IMAGE, post(|| async { Json(image_reply()) }));
    let f = Fixture::new("gemini", mock).await;
    let current: String = sqlx::query_scalar("SELECT base_url FROM upstreams WHERE id=1")
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    let base = format!("{}/v1beta/v1", current.strip_suffix("/v1").unwrap());
    let secret = f.state.vault.seal(REMOTE, &base).unwrap();
    sqlx::query("UPDATE upstreams SET base_url=?,secret=? WHERE id=1")
        .bind(base)
        .bind(secret)
        .execute(&f.state.db)
        .await
        .unwrap();
    let response = f
        .post(GENERATE)
        .json(&json!({"model":RELAY,"prompt":"draw"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.json::<Value>().await.unwrap()["data"][0]["b64_json"],
        PNG
    );
}

#[tokio::test]
async fn native_gemini_stream_charges_completed_images_excluding_hidden_parts() {
    let mock = Router::new().route(
        "/v1beta/models/native:streamGenerateContent",
        post(|| async {
            let single = image_reply();
            let more = json!({"candidates":[{"content":{"parts":[{"inline_data":{"mime_type":"image/png","data":PNG}}]},"finishReason":"STOP"}]});
            format!("data: {single}\n\ndata: {more}\n\n")
        }),
    );
    let f = Fixture::new("gemini", mock).await;
    let config = json!({"upstream_id":1,"model":"native","workload":"image","per_image":0.02});
    sqlx::query("INSERT INTO procurement_rates(upstream_id,model,workload,config,updated_at) VALUES(1,'native','image',?,unixepoch())")
        .bind(config.to_string()).execute(&f.state.db).await.unwrap();
    let r = f
        .post(&format!(
            "/v1beta/models/{RELAY}:streamGenerateContent?alt=sse"
        ))
        .json(&gemini_image_body())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    assert!(r.text().await.unwrap().contains("inline_data"));
    let (kind, units, actual): (String, i64, Option<i64>) =
        sqlx::query_as("SELECT workload,units,cost_nanos FROM meter_requests")
            .fetch_one(&f.state.db)
            .await
            .unwrap();
    assert_eq!(kind, "image");
    assert_eq!((units, actual), (2, Some(40_000_000)));
}

#[tokio::test]
async fn openai_image_batch_streams_each_completion_and_charges_the_delivered_count() {
    let mock = Router::new().route(
        GENERATE,
        post(|| async {
            let mut out = String::new();
            for (index, kind) in [(0, "partial_image"), (0, "completed"), (1, "completed")] {
                let event =
                    json!({"type":format!("image_generation.{kind}"),"b64_json":PNG,"index":index});
                out.push_str(&format!("data: {event}\n\n"));
            }
            out
        }),
    );
    let f = Fixture::new("openai", mock).await;
    let rate = json!({"upstream_id":1,"model":"native","workload":"image","per_image":0.01});
    sqlx::query("INSERT INTO procurement_rates(upstream_id,model,workload,config,updated_at) VALUES(1,'native','image',?,unixepoch())")
        .bind(rate.to_string()).execute(&f.state.db).await.unwrap();
    for n in [2, 3] {
        let body = json!({"model":RELAY,"prompt":"trees","n":n,"stream":true,"partial_images":1});
        let r = f.post(GENERATE).json(&body).send().await.unwrap();
        let text = r.text().await.unwrap();
        assert_eq!(text.matches("image_generation.completed").count(), 2);
        assert_eq!(text.matches("image_generation.partial_image").count(), 1);
        let charge: (i64, Option<i64>) =
            sqlx::query_as("SELECT units,cost_nanos FROM meter_requests ORDER BY id DESC LIMIT 1")
                .fetch_one(&f.state.db)
                .await
                .unwrap();
        assert_eq!(charge, (2, Some(20_000_000)));
    }
}
