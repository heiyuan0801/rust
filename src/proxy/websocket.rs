//! WebSocket clients cannot provide a target URL, turn off stream accounting,
//! change a Realtime session's model, or bypass permissions on another turn.
use super::*;
use axum::{
    extract::{
        Query,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, Uri},
};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        Message as UpstreamMessage,
        handshake::{client::generate_key, derive_accept_key},
        protocol::{Role, WebSocketConfig},
    },
};

const WS_MAX: usize = 16 * 1024 * 1024;

fn upgrade(ws: WebSocketUpgrade) -> WebSocketUpgrade {
    ws.max_message_size(WS_MAX).max_frame_size(WS_MAX)
}

pub(super) async fn responses(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let session = input::session(&headers, &Value::Null);
    upgrade(ws).on_upgrade(move |socket| responses_loop(socket, state, p, session))
}

fn error(status: u16) -> Message {
    Message::Text(
        json!({"type":"error","status":status,"error":{"type":"gateway_error",
        "message":"Unable to complete this request"}})
        .to_string()
        .into(),
    )
}

struct Warmup {
    id: String,
    stream_id: Option<String>,
    body: Value,
}

fn items(input: &Value) -> Result<Vec<Value>, ApiError> {
    match input {
        Value::Null => Ok(vec![]),
        Value::Array(a) => Ok(a.clone()),
        Value::String(s) => Ok(vec![json!({"role":"user","content":s})]),
        _ => Err(ApiError::bad("Expected text or an input array")),
    }
}

async fn create(
    state: &AppState,
    p: Principal,
    text: &str,
    session: &str,
    warmup: &mut Option<Warmup>,
) -> Result<(Response, Option<String>), ApiError> {
    // Validate before re-encoding to catch duplicate model / stream fields.
    parse(text.as_bytes())?;
    let mut v: Value = serde_json::from_str(text).map_err(|_| ApiError::bad("Expected JSON"))?;
    let object = v.as_object_mut().ok_or_else(ApiError::internal)?;
    if object.remove("type") != Some(json!("response.create")) {
        return Err(ApiError::bad("Expected response.create"));
    }
    let generate = match object.remove("generate") {
        None => true,
        Some(Value::Bool(b)) => b,
        _ => return Err(ApiError::bad("Expected boolean generate")),
    };
    let lane = match object.remove("stream_id") {
        None => None,
        Some(Value::String(name))
            if !name.is_empty()
                && name.len() <= 128
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')) =>
        {
            Some(name)
        }
        _ => return Err(ApiError::bad("Invalid stream_id")),
    };
    object.insert("stream".to_owned(), json!(true));
    object.insert("background".to_owned(), json!(false));
    if let Some(previous) = warmup.as_ref()
        && v["previous_response_id"] == previous.id
    {
        if previous.stream_id != lane || v["model"] != previous.body["model"] {
            return Err(ApiError::bad("Warmup belongs to another stream or model"));
        }
        let mut merged = previous.body.clone();
        let mut inputs = items(&merged["input"])?;
        inputs.extend(items(&v["input"])?);
        let mut supplied = v.as_object().ok_or_else(ApiError::internal)?.clone();
        supplied.remove("previous_response_id");
        merged
            .as_object_mut()
            .ok_or_else(ApiError::internal)?
            .extend(supplied);
        merged["input"] = Value::Array(inputs);
        v = merged;
    }
    let encoded = v.to_string();
    if encoded.len() > WS_MAX {
        return Err(ApiError::bad("WebSocket request is too large"));
    }
    let input = Input::websocket(state, p, v, encoded.into(), session).await?;
    let v = &input.json;
    let id = random_id();
    if !generate {
        let plan = state
            .plan(p, &input.request.model, &input.session, &id)
            .await?;
        if !plan.iter().any(|c| input.matches(c)) {
            return Err(ApiError::not_found("No eligible upstream"));
        }
        let ticket = meter::authorize_resource(state, p, &id, &input.request.model).await?;
        let handle = format!("resp_{id}");
        let mut data = String::new();
        for (sequence, kind) in [
            "response.created",
            "response.in_progress",
            "response.completed",
        ]
        .into_iter()
        .enumerate()
        {
            let mut response = json!({"id":handle,"object":"response","created_at":crate::now(),"model":input.request.model,
                "status":if sequence==2{"completed"}else{"in_progress"},"output":[]});
            if !v["previous_response_id"].is_null() {
                response["previous_response_id"] = v["previous_response_id"].clone();
            }
            let frame = json!({"type":kind,"sequence_number":sequence,"response":response});
            data.push_str(&format!("data: {frame}\n\n"));
        }
        ticket.finish(0, None, 200).await?;
        *warmup = Some(Warmup {
            id: handle,
            stream_id: lane.clone(),
            body: input.json,
        });
        return Ok((Response::new(Body::from(data)), lane));
    }
    Ok((run(state.clone(), p, input, &id).await?, lane))
}

async fn responses_loop(socket: WebSocket, state: AppState, p: Principal, session: String) {
    let (mut tx, mut rx) = socket.split();
    let mut warmup = None;
    loop {
        let text = match timeout(IDLE, rx.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => text,
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => continue,
            Ok(Some(Ok(Message::Binary(_)))) => {
                if tx.send(error(400)).await.is_err() {
                    return;
                }
                continue;
            }
            _ => return,
        };
        let (send, mut receive) = tokio::sync::mpsc::channel::<Message>(1);
        let (turn_state, turn_session, context) = (&state, &session, &mut warmup);
        let turn = async move {
            let (response, lane) = match create(turn_state, p, &text, turn_session, context).await {
                Ok(response) => response,
                Err(e) => {
                    let _ = send.send(error(e.into_response().status().as_u16())).await;
                    return;
                }
            };
            let mut body = response.into_body().into_data_stream();
            let mut frames = Frames::default();
            while let Some(part) = body.next().await {
                let Ok(part) = part else {
                    let _ = send.send(error(502)).await;
                    return;
                };
                frames.bytes.extend_from_slice(&part);
                while let Ok(Some(frame)) = frames.pop(false) {
                    if let Ok((_, Some(data))) = parse_event(&frame, "") {
                        let payload = if let Some(name) = &lane {
                            let Ok(mut event) = serde_json::from_str::<Value>(&data) else {
                                return;
                            };
                            event["stream_id"] = json!(name);
                            event.to_string()
                        } else {
                            data.into_owned()
                        };
                        if send.send(Message::Text(payload.into())).await.is_err() {
                            return;
                        }
                    }
                }
            }
        };
        // Pump through a bounded channel so a disconnected peer cancels the
        // in-flight HTTP request even while waiting for its first byte.
        let deliver = async {
            loop {
                tokio::select! {
                    biased;
                    next=receive.recv()=>match next{
                        Some(msg)=>if !matches!(timeout(IDLE,tx.send(msg)).await,Ok(Ok(()))){return false;},
                        None=>return true
                    },
                    next=rx.next()=>match next{
                        Some(Ok(Message::Text(t)))=>{
                            let cancel=serde_json::from_str::<Value>(&t).ok().is_some_and(|v|v["type"]=="response.cancel");
                            if cancel{
                                return tx.send(Message::Text(json!({"type":"response.cancelled"}).to_string().into())).await.is_ok();
                            }
                            if tx.send(error(409)).await.is_err(){return false;}
                        }
                        Some(Ok(Message::Ping(_)|Message::Pong(_)))=>(),
                        _=>return false,
                    }
                }
            }
        };
        tokio::pin!(turn, deliver);
        let keep = tokio::select! {
            result=&mut deliver=>result,
            _=&mut turn=>deliver.await
        };
        if !keep {
            return;
        }
    }
}

#[derive(Deserialize)]
pub(super) struct RealtimeQuery {
    model: String,
}

type Upstream = WebSocketStream<reqwest::Upgraded>;

async fn handshake(c: &Candidate, path: &str) -> Result<Upstream, Outcome> {
    let key = generate_key();
    let mut request = c
        .client
        .get(format!("{}{path}", c.base_url))
        .query(&[("model", &c.model)])
        .version(reqwest::Version::HTTP_11)
        .bearer_auth(&c.api_key)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header(header::SEC_WEBSOCKET_VERSION, "13")
        .header(header::SEC_WEBSOCKET_KEY, &key);
    if !c.has_custom_ua {
        request = request.header(
            header::USER_AGENT,
            crate::fleet::user_agent_for(&c.protocol, &c.model),
        );
    }
    let response = request
        .send()
        .await
        .map_err(|_| (StatusCode::BAD_GATEWAY, "transport_error"))?;
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        return Err(
            if response.status().is_client_error() || response.status().is_server_error() {
                rejection(response.status())
            } else {
                INVALID
            },
        );
    }
    let expected = derive_accept_key(key.as_bytes());
    let h = response.headers();
    if h.get(header::SEC_WEBSOCKET_ACCEPT)
        .map(HeaderValue::as_bytes)
        != Some(expected.as_bytes())
        || !h
            .get(header::UPGRADE)
            .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"))
        || h.contains_key(header::SEC_WEBSOCKET_EXTENSIONS)
        || h.contains_key(header::SEC_WEBSOCKET_PROTOCOL)
    {
        return Err(INVALID);
    }
    let stream = response.upgrade().await.map_err(|_| INVALID)?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(WS_MAX))
        .max_frame_size(Some(WS_MAX));
    Ok(WebSocketStream::from_raw_socket(stream, Role::Client, Some(config)).await)
}

pub(super) async fn realtime(
    State(state): State<AppState>,
    Extension(p): Extension<Principal>,
    Query(q): Query<RealtimeQuery>,
    uri: Uri,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let endpoint = match uri.path() {
        "/realtime" => "/realtime",
        "/realtime/translations" => "/realtime/translations",
        _ => return Err(ApiError::bad("Unsupported Realtime endpoint")),
    };
    let body = json!({"model":q.model,"stream":true}).to_string();
    let req = parse(body.as_bytes())?;
    let id = random_id();
    let session = input::session(&headers, &Value::Null);
    let plan = state.plan(p, &req.model, &session, &id).await?;
    let mut ticket = meter::authorize(&state, p, &id, &req.model, body.as_bytes()).await?;
    let relay = Arc::new(Relay {
        state,
        principal: p,
        endpoint,
        request: req,
        request_id: id,
    });
    let mut last = (0, None);
    for c in plan {
        if c.protocol != "openai" {
            continue;
        }
        let Ok(mut attempt) = relay.attempt(&c).await else {
            continue;
        };
        ticket.purchase(c.purchase.clone());
        last = (c.id, c.decision.multiplier);
        match timeout(FIRST_BYTE, handshake(&c, endpoint))
            .await
            .unwrap_or(Err(FIRST_TIMEOUT))
        {
            Ok(upstream) => {
                let active = Turn { ticket, attempt };
                return Ok(upgrade(ws).protocols(["realtime"]).on_upgrade(
                    move |client| async move {
                        let mut machine = Session {
                            relay,
                            c,
                            session,
                            active: Some(active),
                            audio_ready: false,
                        };
                        let result = machine.pump(client, upstream).await;
                        if let Some(mut turn) = machine.active.take() {
                            let outcome = match result {
                                Err(failure) => failure,
                                Ok(()) if machine.relay.endpoint == "/realtime/translations" => {
                                    (StatusCode::OK, "ok")
                                }
                                Ok(()) => return,
                            };
                            turn.attempt.output_tokens = turn.ticket.output_tokens();
                            turn.attempt.outcome = Some(outcome);
                            let _ = turn
                                .ticket
                                .finish(
                                    turn.attempt.upstream_id,
                                    turn.attempt.decision.multiplier,
                                    outcome.0.as_u16(),
                                )
                                .await;
                        }
                    },
                ));
            }
            Err(outcome) => {
                attempt.outcome = Some(outcome);
                if outcome.1 == "client_error" {
                    break;
                }
            }
        }
    }
    ticket.finish(last.0, last.1, 502).await?;
    Err(ApiError::upstream("Realtime connection unavailable"))
}

struct Turn {
    ticket: Ticket,
    attempt: Attempt,
}
struct Session {
    relay: Arc<Relay>,
    c: Candidate,
    session: String,
    active: Option<Turn>,
    audio_ready: bool,
}
const DENIED: Outcome = (StatusCode::FORBIDDEN, "client_error");

impl Session {
    async fn next_turn(&mut self, body: &[u8]) -> Result<(), Outcome> {
        let r = &self.relay;
        let id = random_id();
        let plan = r
            .state
            .plan(r.principal, &r.request.model, &self.session, &id)
            .await
            .map_err(|_| DENIED)?;
        let c = plan
            .into_iter()
            .find(|c| {
                c.id == self.c.id
                    && c.credential_id == self.c.credential_id
                    && c.base_url == self.c.base_url
                    && c.model == self.c.model
                    && c.protocol == self.c.protocol
                    && c.api_key == self.c.api_key
            })
            .ok_or(DENIED)?;
        let mut ticket = meter::authorize(&r.state, r.principal, &id, &r.request.model, body)
            .await
            .map_err(|_| DENIED)?;
        let relay = Arc::new(Relay {
            state: r.state.clone(),
            principal: r.principal,
            endpoint: r.endpoint,
            request: r.request.clone(),
            request_id: id,
        });
        let attempt = relay.attempt(&c).await.map_err(|_| DENIED)?;
        ticket.purchase(c.purchase.clone());
        self.active = Some(Turn { ticket, attempt });
        Ok(())
    }

    async fn pump(&mut self, mut client: WebSocket, mut server: Upstream) -> Result<(), Outcome> {
        let mut generating = false;
        let mut received = 0usize;
        let mut tail = String::new();
        loop {
            tokio::select! {
                _=tokio::time::sleep(IDLE)=>return Err(STREAM_TIMEOUT),
                downstream=client.recv()=>{
                    let data=match downstream{
                        Some(Ok(Message::Text(t)))=>t,
                        Some(Ok(Message::Ping(_)|Message::Pong(_)))=>continue,
                        Some(Ok(Message::Binary(_)))=>return Err(DENIED),
                        _=>return Ok(())
                    };
                    let mut value:Value=serde_json::from_str(&data).map_err(|_|DENIED)?;
                    if !value["model"].is_null() || !value["response"]["model"].is_null() ||
                       !value["session"]["model"].is_null() || !value["session"]["input_audio_transcription"].is_null() ||
                       !value["session"]["audio"]["input"]["transcription"].is_null() ||
                       !value["response"]["conversation"].is_null() && value["response"]["conversation"]!="auto" && value["response"]["conversation"]!="none" {
                        return Err(DENIED);
                    }
                    let kind=value["type"].as_str().ok_or(DENIED)?;
                    let begin=kind=="response.create";
                    match kind{
                        "session.update" if value["session"].is_object()=>{
                            if !value["session"]["turn_detection"].is_null() || !value["session"]["audio"]["input"]["turn_detection"].is_null(){
                                return Err(DENIED);
                            }
                        }
                        "input_audio_buffer.append" if self.audio_ready=>(),
                        "input_audio_buffer.commit"|"input_audio_buffer.clear"|"conversation.item.create"|
                        "conversation.item.delete"|"conversation.item.truncate"|"response.cancel"=>(),
                        "response.create" if !generating=>{
                            generating=true;
                            if value["response"].is_null(){value["response"]=json!({});}
                            if !value["response"].is_object(){return Err(DENIED);}
                        }
                        _=>return Err(DENIED)
                    }
                    let r=&self.relay;
                    let access=meter::access(&r.state,r.principal).await.map_err(|_|DENIED)?;
                    if !access.allows_model(&r.request.model)||access.weight(self.c.id).is_none(){return Err(DENIED);}
                    let conversation=value["response"].as_object_mut().and_then(|obj|obj.remove("conversation"));
                    if resources::owner(&r.state,r.principal,None,&value).await.map_err(|_|DENIED)?.is_some(){return Err(DENIED);}
                    if let Some(mode)=conversation{value["response"]["conversation"]=mode;}
                    received+=data.len();
                    if received>MAX_JSON{return Err(DENIED);}
                    if self.active.is_none(){self.next_turn(data.as_bytes()).await?;}
                    if begin && let Some(turn)=&mut self.active{
                        turn.attempt.timing.realtime_start();
                    }
                    timeout(IDLE,server.send(UpstreamMessage::Text(value.to_string().into()))).await.map_err(|_|STREAM_TIMEOUT)?.map_err(|_|INVALID)?;
                }
                upstream=server.next()=>{
                    let received_at=Instant::now();
                    let raw=match upstream{
                        Some(Ok(UpstreamMessage::Text(t)))=>t,
                        Some(Ok(UpstreamMessage::Ping(_)|UpstreamMessage::Pong(_)))=>continue,
                        None|Some(Ok(UpstreamMessage::Close(_))) if !generating=>return Ok(()),
                        _=>return Err((StatusCode::BAD_GATEWAY,"incomplete_stream"))
                    };
                    checked_text(raw.as_bytes(),&self.c.api_key)?;
                    check_escaped(&raw,&self.c.api_key)?;
                    check_additional(raw.as_bytes(),&self.c.redactions)?;
                    inspect_json(&raw)?;
                    let mut v:Value=serde_json::from_str(&raw).map_err(|_|INVALID)?;
                    check_fragments(&mut tail,&v,&self.c.api_key,&self.c.redactions)?;
                    let response_event=v["type"].as_str().is_some_and(|kind|kind.starts_with("response."));
                    if response_event && self.active.is_none(){return Err(INVALID);}
                    if (response_event || self.relay.endpoint=="/realtime/translations") && let Some(turn)=&mut self.active{
                        if generating {turn.attempt.timing.observe(&v,received_at);}
                        turn.ticket.observe(raw.as_bytes());
                    }
                    if v["type"]=="session.updated" || v["type"]=="session.created"{
                        self.audio_ready=(v["session"].get("turn_detection")==Some(&Value::Null) ||
                            v["session"]["audio"]["input"].get("turn_detection")==Some(&Value::Null)) ||
                            self.relay.endpoint=="/realtime/translations";
                        if let Some(obj)=v["session"].as_object_mut(){obj.remove("client_secret");obj.remove("secret");}
                    }
                    if v["type"]=="response.done"{
                        let mut turn=self.active.take().ok_or(INVALID)?;
                        let ok=v["response"]["status"]!="failed" && v["response"]["error"].is_null();
                        let outcome=if ok{(StatusCode::OK,"ok")}else{(StatusCode::BAD_GATEWAY,"upstream_error")};
                        turn.attempt.output_tokens=turn.ticket.output_tokens();
                        turn.attempt.outcome=Some(outcome);
                        turn.ticket.finish(self.c.id,turn.attempt.decision.multiplier,outcome.0.as_u16()).await.map_err(|_|INVALID)?;
                        if !ok{return Err(outcome);}
                        generating=false;
                        received=0;
                    }
                    if let Some(obj)=v["session"].as_object_mut() && obj.contains_key("model"){
                        obj.insert("model".into(),json!(self.relay.request.model));
                    }
                    convert::remap(&mut v,&self.relay.request.model);
                    if !matches!(timeout(IDLE,client.send(Message::Text(v.to_string().into()))).await,Ok(Ok(()))){return Ok(());}
                }
            }
        }
    }
}
