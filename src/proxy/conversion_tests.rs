//! Cross-wire regression tests use the relay fixtures and local upstream only.
use super::*;

const WIRES: [Wire; 4] = [Chat, Responses, Anthropic, Gemini];

fn sse(values: &[Value]) -> String {
    values.iter().map(|v| format!("data: {v}\n\n")).collect()
}
fn chunks(data: &str) -> Vec<Value> {
    data.lines()
        .filter_map(|line| line.strip_prefix("data: "))
        .filter(|s| *s != "[DONE]")
        .map(|s| serde_json::from_str(s).unwrap())
        .collect()
}

#[test]
fn schema_instruction_and_effort_matrix() {
    let schema = json!({"type":"object","properties":{"snake_case":{"type":"string"}},"required":["snake_case"],"additionalProperties":false});
    let request = json!({
        "messages":[{"role":"developer","content":[{"type":"text","text":"first"}]},
            {"role":"system","content":"second"},{"role":"user","content":"go"}],
        "response_format":{"type":"json_schema","json_schema":{"name":"sample","schema":schema,"strict":true}},
        "reasoning_effort":"medium","max_completion_tokens":104,"temperature":0.4,"top_p":0.75
    });
    for source in WIRES {
        let from = convert::input(Chat, source, &request, false).unwrap();
        for target in WIRES {
            let translated = convert::input(source, target, &from, true).unwrap();
            let back = convert::input(target, Chat, &translated, true).unwrap();
            assert_eq!(back["messages"][0]["content"], "first\nsecond");
            assert_eq!(back["messages"][1]["content"], "go");
            assert_eq!(back["response_format"]["json_schema"]["schema"], schema);
            assert_eq!(back["reasoning_effort"], "medium");
            assert_eq!(back["max_tokens"], 104);
            assert_eq!(back["top_p"], 0.75);
            assert_eq!(back["stream_options"]["include_usage"], true);
        }
    }
    let responses = convert::input(Chat, Responses, &request, false).unwrap();
    assert_eq!(responses["text"]["format"]["strict"], true);
    assert_eq!(responses["text"]["format"]["name"], "sample");
}

#[test]
fn gemini_snake_case_preserves_repeated_function_ids_and_translates_settings() {
    let request = json!({
        "system_instruction":{"parts":[{"text":"first"}]},
        "contents":[{"role":"user","parts":[{"text":"go"}]},
            {"role":"model","parts":[{"function_call":{"name":"foo","args":{"k":1}}},{"function_call":{"name":"foo","args":{"k":2}}}]},
            {"role":"user","parts":[{"function_response":{"name":"foo","response":{"result":"one"}}},{"function_response":{"name":"foo","response":{"result":"two"}}}]}],
        "tools":[{"function_declarations":[{"name":"foo","parameters_json_schema":{"type":"object","properties":{"k":{"type":"integer"}}}}]}],
        "tool_config":{"function_calling_config":{"mode":"ANY","allowed_function_names":["foo"]}},
        "generation_config":{"top_k":8,"top_p":0.4,"max_output_tokens":77,"stop_sequences":["x"],"thinking_config":{"thinking_level":"LOW","include_thoughts":true}}
    });
    let chat = convert::input(Gemini, Chat, &request, false).unwrap();
    let calls = &chat["messages"][2]["tool_calls"];
    assert_ne!(calls[0]["id"], calls[1]["id"]);
    for i in [0, 1] {
        assert_eq!(calls[i]["id"], chat["messages"][i + 3]["tool_call_id"]);
    }
    assert_eq!(
        chat["tools"][0]["function"]["parameters"]["properties"]["k"]["type"],
        "integer"
    );
    assert_eq!(chat["tool_choice"]["function"]["name"], "foo");
    assert_eq!(chat["reasoning_effort"], "low");
    assert_eq!(chat["top_p"], 0.4);
    assert_eq!(chat["max_tokens"], 77);
    assert_eq!(chat["stop"][0], "x");
    let anth = convert::input(Gemini, Anthropic, &request, false).unwrap();
    assert_eq!(anth["top_k"], 8);
    let resp = convert::input(Gemini, Responses, &request, false).unwrap();
    assert_eq!(resp["reasoning"]["summary"], "auto");
}

#[test]
fn parallel_tool_history_preserves_one_assistant_turn_and_skips_private_items() {
    let input = json!({"parallel_tool_calls":false,"tools":[{"type":"function","name":"foo","strict":true}],"input":[
        {"role":"user","content":"go"},
        {"type":"reasoning","encrypted_content":"not-an-instruction","summary":[]},
        {"type":"function_call","call_id":"a","name":"foo","arguments":"{}"},
        {"type":"function_call","call_id":"b","name":"foo","arguments":"{}"},
        {"type":"function_call_output","call_id":"a","output":"one"},
        {"type":"function_call_output","call_id":"b","output":"two"}
    ]});
    let chat = convert::input(Responses, Chat, &input, false).unwrap();
    assert_eq!(chat["messages"].as_array().unwrap().len(), 4);
    assert_eq!(chat["messages"][1]["tool_calls"][1]["id"], "b");
    assert_eq!(chat["messages"][2]["tool_call_id"], "a");
    assert_eq!(chat["messages"][3]["tool_call_id"], "b");
    assert_eq!(chat["parallel_tool_calls"], false);
    assert_eq!(chat["tools"][0]["function"]["strict"], true);
    assert!(!chat.to_string().contains("not-an-instruction"));
    let anth = convert::input(Responses, Anthropic, &input, false).unwrap();
    assert_eq!(anth["messages"].as_array().unwrap().len(), 3);
    assert_eq!(anth["messages"][1]["content"][1]["id"], "b");
    assert_eq!(anth["messages"][2]["content"][1]["tool_use_id"], "b");
    assert_eq!(anth["tool_choice"]["disable_parallel_tool_use"], true);
    let gem = convert::input(Responses, Gemini, &input, false).unwrap();
    assert_eq!(
        gem["contents"][2]["parts"][1]["functionResponse"]["id"],
        "b"
    );
}

#[test]
fn unsupported_requests_are_rejected_before_posting() {
    for patch in [
        json!({"response_format":{"type":"json_schema","json_schema":{"name":"missing_schema"}}}),
        json!({"modalities":["text","audio"]}),
        json!({"messages":[{"role":"system","content":[{"type":"image_url","image_url":{"url":"https://invalid.example"}}]},{"role":"user","content":"go"}]}),
    ] {
        let mut input = prompt();
        input
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(convert::input(Chat, Gemini, &input, false).is_err());
    }
    for config in [
        json!({"candidate_count":2}),
        json!({"response_modalities":["TEXT","IMAGE"]}),
    ] {
        let input = json!({"contents":[{"parts":[{"text":"a"}]}],"generation_config":config});
        assert!(convert::input(Gemini, Chat, &input, false).is_err());
    }
}

#[test]
fn refusal_and_length_are_terminal_even_without_text() {
    let refusal = json!({"promptFeedback":{"blockReason":"SAFETY"}});
    let cutoff = json!({"candidates":[{"finishReason":"MAX_TOKENS"}]});
    for to in WIRES {
        let blocked = convert::output(Gemini, to, &refusal, RELAY).unwrap();
        let limited = convert::output(Gemini, to, &cutoff, RELAY).unwrap();
        assert_eq!(
            convert::decode(to, &blocked).unwrap().finish_reason(Chat),
            "content_filter"
        );
        assert_eq!(
            convert::decode(to, &limited).unwrap().finish_reason(Chat),
            "length"
        );
    }
    let msg =
        json!({"output":[{"type":"message","content":[{"type":"refusal","refusal":"refused"}]}]});
    let out = convert::output(Responses, Chat, &msg, RELAY).unwrap();
    assert_eq!(out["choices"][0]["message"]["refusal"], "refused");
    assert!(out["choices"][0]["message"]["content"].is_null());
    let unchanged = json!({"choices":[{"message":{"content":""},"finish_reason":"stop"}]});
    assert!(convert::output(Chat, Responses, &unchanged, RELAY).is_err());
}

#[test]
fn gemini_thoughts_and_anthropic_cache_use_meter_snapshot_arithmetic() {
    let data = json!({
        "candidates":[{"content":{"parts":[{"thought":true,"text":"summary","thoughtSignature":"do-not-copy"},{"text":"answer"}]}}],
        "usageMetadata":{"promptTokenCount":10,"toolUsePromptTokenCount":3,"cachedContentTokenCount":2,"candidatesTokenCount":6,"thoughtsTokenCount":4,"totalTokenCount":23}
    });
    let chat = convert::output(Gemini, Chat, &data, RELAY).unwrap();
    let msg = &chat["choices"][0]["message"];
    assert_eq!(msg["reasoning_content"], "summary");
    assert_eq!(msg["content"], "answer");
    assert!(!chat.to_string().contains("do-not-copy"));
    assert_eq!(chat["usage"]["total_tokens"], 23);
    assert_eq!(
        chat["usage"]["completion_tokens_details"]["reasoning_tokens"],
        4
    );
    let gem = convert::output(Chat, Gemini, &chat, RELAY).unwrap();
    assert_eq!(gem["usageMetadata"]["candidatesTokenCount"], 6);
    assert_eq!(gem["usageMetadata"]["thoughtsTokenCount"], 4);
    let mut observed = convert::Usage::default();
    let start = json!({"type":"message_start","message":{"usage":{"input_tokens":8,"cache_read_input_tokens":20,"cache_creation_input_tokens":2}}});
    observed.observe(&start);
    observed.observe(&start);
    observed.observe(&json!({"type":"message_delta","usage":{"output_tokens":7}}));
    assert_eq!(observed.render(Chat)["total_tokens"], 37);
    assert_eq!(observed.render(Anthropic)["input_tokens"], 8);
    assert_eq!(
        observed.render(Responses)["input_tokens_details"]["cache_creation_tokens"],
        2
    );
}

#[tokio::test]
async fn sse_matrix_preserves_text_tools_and_trailing_usage() {
    for from in WIRES {
        let up = translate(Chat, from, chat_stream()).await;
        for to in WIRES {
            let down = translate(from, to, up.clone()).await;
            let roundtrip = translate(to, Chat, down).await;
            let chunks = chunks(&roundtrip);
            let text = chunks
                .iter()
                .filter_map(|c| c["choices"][0]["delta"]["content"].as_str())
                .collect::<String>();
            assert_eq!(text, "早安", "{from:?} -> {to:?}");
            assert_eq!(
                chunks
                    .iter()
                    .filter(|c| c["usage"]["prompt_tokens"] == 10
                        && c["usage"]["completion_tokens"] == 2)
                    .count(),
                1,
                "{from:?} -> {to:?}"
            );
            assert_eq!(
                chunks
                    .iter()
                    .filter_map(|c| c["choices"][0]["delta"]["tool_calls"].as_array())
                    .flatten()
                    .filter(|c| c["id"].is_string())
                    .count(),
                2
            );
        }
    }
}

#[tokio::test]
async fn sse_summaries_keep_signatures_out_of_visible_text_and_never_duplicate() {
    let upstream = sse(&[
        json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"summary"}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"signed-material"}}),
        json!({"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"redacted-material"}}),
        json!({"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"plain"}}),
        json!({"type":"message_stop"}),
    ]);
    for to in [Gemini, Responses, Chat] {
        let result = translate(Anthropic, to, upstream.clone()).await;
        assert!(!result.contains("signed-material") && !result.contains("redacted-material"));
        let chat = chunks(&translate(to, Chat, result).await);
        assert_eq!(
            chat.iter()
                .filter_map(|v| v["choices"][0]["delta"]["reasoning_content"].as_str())
                .collect::<String>(),
            "summary"
        );
        assert_eq!(
            chat.iter()
                .filter_map(|v| v["choices"][0]["delta"]["content"].as_str())
                .collect::<String>(),
            "plain"
        );
    }
}

#[tokio::test]
async fn sse_provider_blocks_do_not_become_incomplete_length_or_transport_failures() {
    let data = sse(&[
        json!({"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"},"output":[]}}),
    ]);
    let stream = translate(Responses, Chat, data).await;
    assert_eq!(
        chunks(&stream).last().unwrap()["choices"][0]["finish_reason"],
        "content_filter"
    );
    let data = sse(&[json!({"promptFeedback":{"blockReason":"SAFETY"}})]);
    let stream = translate(Gemini, Anthropic, data).await;
    assert!(stream.contains(r#""stop_reason":"refusal""#));
    let data = sse(&[
        json!({"type":"response.refusal.delta","delta":"refused"}),
        json!({"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"refusal","refusal":"refused"}]}]}}),
    ]);
    let chat = translate(Responses, Chat, data).await;
    let resp = translate(Chat, Responses, chat).await;
    assert!(resp.contains("response.refusal.delta"));
    assert!(resp.contains("response.refusal.done"));
    assert!(!resp.contains("response.output_text.delta"));
}

#[tokio::test]
async fn chat_usage_tail_matches_one_settled_ticket() {
    let upstream=Router::new().route("/v1beta/models/native:streamGenerateContent",post(|Json(body):Json<Value>| async move {
        assert_eq!(body["generationConfig"]["responseMimeType"],"application/json");
        assert_eq!(body["generationConfig"]["thinkingConfig"]["thinkingLevel"],"LOW");
        sse(&[json!({"candidates":[{"content":{"parts":[{"text":"{}"}]},"finishReason":"STOP"}]}),
            json!({"usageMetadata":{"promptTokenCount":10,"cachedContentTokenCount":3,"candidatesTokenCount":2,"thoughtsTokenCount":4,"totalTokenCount":16}})])
    }));
    let f = Fixture::new("gemini", upstream).await;
    let input = json!({"model":RELAY,"messages":[{"role":"user","content":"json"}],"stream":true,
        "reasoning_effort":"low","stream_options":{"include_usage":true},"response_format":{"type":"json_object"}});
    let response = f
        .post("/v1/chat/completions")
        .json(&input)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body = response.text().await.unwrap();
    let values = chunks(&body);
    let tail = values.last().unwrap();
    assert_eq!(tail["choices"], json!([]));
    assert_eq!(tail["usage"]["total_tokens"], 16);
    assert_eq!(
        tail["usage"]["completion_tokens_details"]["reasoning_tokens"],
        4
    );
    assert_eq!(values.iter().filter(|v| v["usage"].is_object()).count(), 1);
    assert_eq!(f.charges().await, vec![(RELAY.into(), 200, Some(16))]);
}

#[tokio::test]
async fn chat_only_site_serves_responses_requests_json_and_sse() {
    let provider = Router::new().route(
        "/v1/chat/completions",
        post(|h: HeaderMap, Json(v): Json<Value>| async move {
            assert_eq!(h["authorization"], format!("Bearer {REMOTE}"));
            assert_eq!(v["model"], "native");
            assert_eq!(v["messages"][0], json!({"role":"system","content":"brief"}));
            assert_eq!(
                v["messages"][1],
                json!({"role":"user","content":"question"})
            );
            assert_eq!(v["reasoning_effort"], "low");
            assert!(v.get("input").is_none());
            if v["stream"] == true {
                assert_eq!(v["stream_options"]["include_usage"], true);
                return chat_stream().into_response();
            }
            Json(chat_response()).into_response()
        }),
    );
    let f = Fixture::new("chat", provider).await;
    for stream in [false, true] {
        let req = json!({"model":RELAY,"instructions":"brief","input":"question","store":false,"reasoning":{"effort":"low"},"stream":stream});
        let r = f.post("/v1/responses").json(&req).send().await.unwrap();
        assert_eq!(r.status(), 200);
        if stream {
            let events = chunks(&r.text().await.unwrap());
            let end = events.last().unwrap();
            assert_eq!(end["type"], "response.completed");
            assert_eq!(end["response"]["model"], RELAY);
            assert_eq!(end["response"]["output"][0]["content"][0]["text"], "早安");
            assert_eq!(end["response"]["output"][1]["call_id"], "id_a");
            assert_eq!(end["response"]["output"][2]["call_id"], "id_b");
            assert_eq!(end["response"]["usage"]["total_tokens"], 12);
        } else {
            let body: Value = r.json().await.unwrap();
            assert_eq!(body["model"], RELAY);
            assert_eq!(body["status"], "completed");
            assert_eq!(body["output"][0]["content"][0]["text"], "你好");
            assert_eq!(body["output"][1]["call_id"], "call_1");
            assert_eq!(body["usage"]["total_tokens"], 9);
        }
    }
    assert_eq!(
        f.charges().await,
        vec![(RELAY.into(), 200, Some(9)), (RELAY.into(), 200, Some(12))]
    );
}

#[test]
fn gemini_openapi_schema_keys_preserve_user_property_names() {
    let schema = json!({"type":"OBJECT","propertyOrdering":["Type"],
        "properties":{"Type":{"type":"ARRAY","items":{"type":"STRING","nullable":true}}}});
    let request = json!({"contents":[{"parts":[{"text":"go"}]}],"generationConfig":{
        "responseMimeType":"application/json","responseSchema":schema},
        "tools":[{"functionDeclarations":[{"name":"test","parameters":schema}]}]});
    let result = convert::input(Gemini, Responses, &request, false).unwrap();
    let out = &result["text"]["format"]["schema"];
    assert_eq!(
        out["properties"]["Type"]["items"]["anyOf"][0]["type"],
        "string"
    );
    assert_eq!(
        out["properties"]["Type"]["items"]["anyOf"][1]["type"],
        "null"
    );
    assert_eq!(out["type"], "object");
    assert!(out.get("propertyOrdering").is_none());
    assert_eq!(out, &result["tools"][0]["parameters"]);
    assert_eq!(result["store"], false);
}

#[tokio::test]
async fn sparse_response_items_merge_deltas_and_snapshots_by_content_index() {
    let upstream = sse(&[
        json!({"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"早"}),
        json!({"type":"response.output_text.done","output_index":0,"content_index":0,"text":"早安"}),
        json!({"type":"response.content_part.done","output_index":0,"content_index":0,"part":{"type":"output_text","text":"早安"}}),
        json!({"type":"response.output_item.done","output_index":0,"item":{"type":"message","content":[
            {"type":"output_text","text":"早安"},{"type":"output_text","text":"。"}]}}),
        json!({"type":"response.output_item.done","output_index":1,"item":{"type":"message","content":[
            {"type":"output_text","text":"你好"}]}}),
        json!({"type":"response.completed","response":{"status":"completed"}}),
    ]);
    let chat = chunks(&translate(Responses, Chat, upstream).await);
    let text = chat
        .iter()
        .filter_map(|c| c["choices"][0]["delta"]["content"].as_str())
        .collect::<String>();
    assert_eq!(text, "早安。你好");
}

#[test]
fn gemini_results_with_and_without_ids_can_share_one_turn() {
    let req = json!({"contents":[
        {"role":"model","parts":[
            {"functionCall":{"name":"foo","id":"first","args":{}}},
            {"functionCall":{"name":"foo","id":"second","args":{}}}
        ]},
        {"role":"user","parts":[
            {"functionResponse":{"name":"foo","id":"first","response":{"ok":true}}},
            {"functionResponse":{"name":"foo","response":{"ok":false}}}
        ]}
    ]});
    let out = convert::input(Gemini, Chat, &req, false).unwrap();
    assert_eq!(out["messages"][1]["tool_call_id"], "first");
    assert_eq!(out["messages"][2]["tool_call_id"], "second");
}
