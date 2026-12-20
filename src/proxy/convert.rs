//! The conversion boundary is deliberately typed. Unknown content blocks and
//! provider-side tools fail before a request is sent instead of silently vanishing.
use super::*;
use std::collections::{HashMap, VecDeque};

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Wire {
    Chat,
    Responses,
    Anthropic,
    Gemini,
    Other,
}
use Wire::*;

pub(super) fn remap(v: &mut Value, model: &str) -> bool {
    let mut changed = false;
    for field in ["model", "modelVersion"] {
        if v[field].is_string() {
            v[field] = json!(model);
            changed = true;
        }
    }
    for field in ["message", "response", "interaction"] {
        if v[field]["model"].is_string() {
            v[field]["model"] = json!(model);
            changed = true;
        }
    }
    changed
}

fn unsupported() -> ApiError {
    ApiError::bad("Unsupported content or parameter for protocol conversion")
}
fn string(v: &Value) -> Result<&str, ApiError> {
    v.as_str().ok_or_else(unsupported)
}
fn array(v: &Value) -> Result<&[Value], ApiError> {
    v.as_array().map(Vec::as_slice).ok_or_else(unsupported)
}
// Gemini REST also accepts protobuf snake_case. Normalize only schema fields,
// never nested user text, argument names, or arbitrary object keys.
fn field<'a>(v: &'a Value, camel: &str, snake: &str) -> &'a Value {
    v.get(camel).unwrap_or(&v[snake])
}

fn arguments(v: &Value) -> Result<Value, ApiError> {
    let args = if let Some(raw) = v.as_str() {
        serde_json::from_str(raw).map_err(|_| unsupported())?
    } else if v.is_null() {
        json!({})
    } else {
        v.clone()
    };
    if !args.is_object() {
        return Err(unsupported());
    }
    Ok(args)
}

enum Block {
    Text(String),
    Refusal(String),
    Summary(String),
    Call(String, String, Value),
    ToolResult(String, String, Value),
    Image(String, String),
}
use Block::*;

fn blocks(wire: Wire, item: &Value) -> Result<Vec<Block>, ApiError> {
    let mut parts = vec![];
    match (wire, item["type"].as_str()) {
        (Responses, Some("function_call")) => {
            return Ok(vec![Call(
                string(&item["call_id"])?.into(),
                string(&item["name"])?.into(),
                arguments(&item["arguments"])?,
            )]);
        }
        (Responses, Some("function_call_output")) => {
            return Ok(vec![Block::ToolResult(
                string(&item["call_id"])?.into(),
                String::new(),
                item["output"].clone(),
            )]);
        }
        (Chat, _) if item["role"] == "tool" => {
            return Ok(vec![Block::ToolResult(
                string(&item["tool_call_id"])?.into(),
                String::new(),
                item["content"].clone(),
            )]);
        }
        _ => (),
    }
    let content = if wire == Gemini {
        &item["parts"]
    } else {
        &item["content"]
    };
    if let Some(t) = content.as_str() {
        parts.push(Text(t.into()));
    } else if !content.is_null() {
        for b in array(content)? {
            if wire == Gemini && b["thought"] == true {
                if let Some(t) = b["text"].as_str() {
                    parts.push(Summary(t.into()));
                }
                continue;
            }
            if wire == Anthropic
                && matches!(b["type"].as_str(), Some("thinking" | "redacted_thinking"))
            {
                if b["type"] == "thinking"
                    && let Some(t) = b["thinking"].as_str()
                {
                    parts.push(Summary(t.into()));
                }
                continue;
            }
            let part = match b["type"].as_str() {
                Some("text" | "input_text" | "output_text") => Text(string(&b["text"])?.into()),
                Some("refusal") if wire == Responses => Refusal(string(&b["refusal"])?.into()),
                Some("tool_use") => Call(
                    string(&b["id"])?.into(),
                    string(&b["name"])?.into(),
                    arguments(&b["input"])?,
                ),
                Some("tool_result") => Block::ToolResult(
                    string(&b["tool_use_id"])?.into(),
                    String::new(),
                    b["content"].clone(),
                ),
                Some("image") if b["source"]["type"] == "base64" => Image(
                    string(&b["source"]["media_type"])?.into(),
                    string(&b["source"]["data"])?.into(),
                ),
                Some("image_url" | "input_image") => {
                    let url = b["image_url"]
                        .as_str()
                        .or_else(|| b["image_url"]["url"].as_str())
                        .ok_or_else(unsupported)?;
                    let (mime, image) = url
                        .strip_prefix("data:")
                        .and_then(|v| v.split_once(";base64,"))
                        .ok_or_else(unsupported)?;
                    Image(mime.into(), image.into())
                }
                None if wire == Gemini && b["text"].is_string() => Text(string(&b["text"])?.into()),
                None if wire == Gemini && field(b, "inlineData", "inline_data").is_object() => {
                    let inline = field(b, "inlineData", "inline_data");
                    Image(
                        string(field(inline, "mimeType", "mime_type"))?.into(),
                        string(&inline["data"])?.into(),
                    )
                }
                None if wire == Gemini && field(b, "functionCall", "function_call").is_object() => {
                    let f = field(b, "functionCall", "function_call");
                    let name = string(&f["name"])?;
                    Call(
                        f["id"].as_str().unwrap_or_default().into(),
                        name.into(),
                        arguments(&f["args"])?,
                    )
                }
                None if wire == Gemini
                    && field(b, "functionResponse", "function_response").is_object() =>
                {
                    let f = field(b, "functionResponse", "function_response");
                    let name = string(&f["name"])?;
                    Block::ToolResult(
                        f["id"].as_str().unwrap_or_default().into(),
                        name.into(),
                        f["response"].clone(),
                    )
                }
                _ => return Err(unsupported()),
            };
            parts.push(part);
        }
    }
    if wire == Chat
        && let Some(t) = item["reasoning_content"].as_str()
    {
        parts.push(Summary(t.into()));
    }
    if wire == Chat
        && let Some(refusal) = item["refusal"].as_str().filter(|t| !t.is_empty())
    {
        parts.push(Refusal(refusal.into()));
    }
    if wire == Chat && !item["tool_calls"].is_null() {
        for call in array(&item["tool_calls"])? {
            let f = &call["function"];
            parts.push(Call(
                string(&call["id"])?.into(),
                string(&f["name"])?.into(),
                arguments(&f["arguments"])?,
            ));
        }
    }
    if parts.is_empty() {
        return Err(unsupported());
    }
    Ok(parts)
}

fn text(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.into();
    }
    if let Some(a) = v.as_array()
        && a.iter().all(|x| x["text"].is_string())
    {
        return a
            .iter()
            .filter_map(|x| x["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
    }
    v.to_string()
}

fn instruction(v: &Value) -> Result<String, ApiError> {
    if v.is_string()
        || v.as_array()
            .is_some_and(|a| a.iter().all(|p| p["text"].is_string()))
    {
        Ok(text(v))
    } else {
        Err(unsupported())
    }
}

fn dialogue(from: Wire, to: Wire, v: &Value) -> Result<(Vec<Value>, String), ApiError> {
    let mut system = vec![];
    let source = match from {
        Responses => {
            if !v["instructions"].is_null() {
                system.push(string(&v["instructions"])?.into());
            }
            &v["input"]
        }
        Anthropic => {
            if !v["system"].is_null() {
                system.push(instruction(&v["system"])?);
            }
            &v["messages"]
        }
        Gemini => {
            if let Some(s) = v
                .get("systemInstruction")
                .or_else(|| v.get("system_instruction"))
            {
                system.push(instruction(s.get("parts").unwrap_or(s))?);
            }
            &v["contents"]
        }
        Chat => &v["messages"],
        _ => return Err(unsupported()),
    };
    let single;
    let items = if source.is_string() && from == Responses {
        single = vec![json!({"role":"user","content":source})];
        &single[..]
    } else {
        array(source)?
    };
    let mut messages: Vec<Value> = vec![];
    let mut names = HashMap::new();
    let mut pending: HashMap<String, VecDeque<String>> = HashMap::new();
    for item in items {
        // History replay may include provider-private, signed reasoning items.
        // They are not user instructions and cannot be reused by a different API.
        if from == Responses && item["type"] == "reasoning" {
            continue;
        }
        let role = match item["role"].as_str() {
            Some("system" | "developer") => {
                system.push(instruction(item.get("content").unwrap_or(&item["parts"]))?);
                continue;
            }
            Some("user" | "tool") => "user",
            Some("assistant" | "model") => "assistant",
            None if from == Gemini || item["type"] == "function_call_output" => "user",
            None if item["type"] == "function_call" => "assistant",
            _ => return Err(unsupported()),
        };
        let mut body = vec![];
        let mut calls = vec![];
        for b in blocks(from, item)? {
            let part = match b {
                Summary(_) => continue,
                Text(t) | Refusal(t) => match to {
                    Gemini => json!({"text":t}),
                    Responses => {
                        json!({"type":if role=="assistant"{"output_text"}else{"input_text"},"text":t})
                    }
                    _ => json!({"type":"text","text":t}),
                },
                Image(mime, data) if mime.starts_with("image/") => match to {
                    Gemini => json!({"inlineData":{"mimeType":mime,"data":data}}),
                    Anthropic => {
                        json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
                    }
                    Chat => {
                        json!({"type":"image_url","image_url":{"url":format!("data:{mime};base64,{data}")}})
                    }
                    _ => {
                        json!({"type":"input_image","image_url":format!("data:{mime};base64,{data}")})
                    }
                },
                Call(mut id, name, args) => {
                    if id.is_empty() {
                        id = format!("call_{}", random_id());
                    }
                    if from == Gemini {
                        pending
                            .entry(name.clone())
                            .or_default()
                            .push_back(id.clone());
                    }
                    names.insert(id.clone(), name.clone());
                    match to {
                        Anthropic => json!({"type":"tool_use","id":id,"name":name,"input":args}),
                        Gemini => json!({"functionCall":{"name":name,"args":args,"id":id}}),
                        Chat => {
                            calls.push(json!({"type":"function","id":id,"function":{"name":name,"arguments":args.to_string()}}));
                            continue;
                        }
                        _ => {
                            calls.push(json!({"type":"function_call","call_id":id,"name":name,"arguments":args.to_string()}));
                            continue;
                        }
                    }
                }
                Block::ToolResult(mut id, name, value) => {
                    if id.is_empty() {
                        let queue = pending.get_mut(&name).ok_or_else(unsupported)?;
                        // Explicitly referenced siblings may already be resolved.
                        while queue
                            .front()
                            .is_some_and(|prior| !names.contains_key(prior))
                        {
                            queue.pop_front();
                        }
                        id = queue.pop_front().ok_or_else(unsupported)?;
                    }
                    if from == Gemini
                        && let Some(called) = names.remove(&id)
                        && called != name
                    {
                        return Err(unsupported());
                    }
                    match to {
                        Anthropic => {
                            json!({"type":"tool_result","tool_use_id":id,"content":text(&value)})
                        }
                        Gemini => {
                            let name = if name.is_empty() {
                                names.get(&id).ok_or_else(unsupported)?
                            } else {
                                &name
                            };
                            let result = if value.is_object() {
                                value
                            } else {
                                json!({"result":text(&value)})
                            };
                            json!({"functionResponse":{"name":name,"id":id,"response":result}})
                        }
                        Chat => {
                            messages.push(
                                json!({"role":"tool","tool_call_id":id,"content":text(&value)}),
                            );
                            continue;
                        }
                        _ => {
                            messages.push(json!({"type":"function_call_output","call_id":id,"output":text(&value)}));
                            continue;
                        }
                    }
                }
                _ => return Err(unsupported()),
            };
            body.push(part);
        }
        if body.is_empty() && calls.is_empty() {
            continue;
        }
        match to {
            Chat => {
                // Responses emits one item per parallel call. Chat requires the
                // peer tool messages to follow one assistant turn with all IDs.
                if from == Responses
                    && body.is_empty()
                    && role == "assistant"
                    && let Some(prior) = messages.last_mut().filter(|m| m["role"] == "assistant")
                {
                    if prior["tool_calls"].is_null() {
                        prior["tool_calls"] = json!([]);
                    }
                    prior["tool_calls"]
                        .as_array_mut()
                        .ok_or_else(unsupported)?
                        .extend(calls);
                    continue;
                }
                let mut m = json!({"role":role});
                m["content"] = if body.is_empty() {
                    Value::Null
                } else if body.len() == 1 && body[0]["type"] == "text" {
                    body.remove(0)["text"].take()
                } else {
                    Value::Array(body)
                };
                if !calls.is_empty() {
                    m["tool_calls"] = Value::Array(calls);
                }
                messages.push(m);
            }
            Responses => {
                if !body.is_empty() {
                    messages.push(json!({"role":role,"content":body}));
                }
                messages.extend(calls);
            }
            Gemini | Anthropic => {
                let tag = if to == Gemini && role == "assistant" {
                    "model"
                } else {
                    role
                };
                let field = if to == Gemini { "parts" } else { "content" };
                let tool_turn = body.iter().any(|p| {
                    p.get("functionResponse").is_some()
                        || p.get("functionCall").is_some()
                        || matches!(p["type"].as_str(), Some("tool_use" | "tool_result"))
                });
                if tool_turn && let Some(prior) = messages.last_mut().filter(|m| m["role"] == tag) {
                    prior[field]
                        .as_array_mut()
                        .ok_or_else(unsupported)?
                        .extend(body);
                } else {
                    messages.push(json!({"role":tag, (field):body}));
                }
            }
            _ => (),
        }
    }
    if messages.is_empty() {
        return Err(unsupported());
    }
    Ok((messages, system.join("\n")))
}

fn tools(from: Wire, to: Wire, v: &Value, target: &mut Value) -> Result<(), ApiError> {
    let mut out = vec![];
    if !v["tools"].is_null() {
        for t in array(&v["tools"])? {
            let declarations = match from {
                Gemini => array(field(t, "functionDeclarations", "function_declarations"))?,
                Chat if t["type"] == "function" => std::slice::from_ref(&t["function"]),
                Responses if t["type"] == "function" => std::slice::from_ref(t),
                Anthropic if t["type"].is_null() || t["type"] == "custom" => {
                    std::slice::from_ref(t)
                }
                _ => return Err(unsupported()),
            };
            for f in declarations {
                let mut tool = json!({"name":string(&f["name"])?});
                if f["description"].is_string() {
                    tool["description"] = f["description"].clone();
                }
                let schema = match from {
                    Anthropic => &f["input_schema"],
                    Gemini if f["parameters"].is_null() => {
                        field(f, "parametersJsonSchema", "parameters_json_schema")
                    }
                    _ => &f["parameters"],
                };
                if to != Gemini && f["strict"].is_boolean() {
                    tool["strict"] = f["strict"].clone();
                }
                tool[if to == Anthropic {
                    "input_schema"
                } else {
                    "parameters"
                }] = if schema.is_null() {
                    json!({"type":"object","properties":{}})
                } else {
                    schema.clone()
                };
                if from == Gemini && !f["parameters"].is_null() {
                    normalize_schema(
                        &mut tool[if to == Anthropic {
                            "input_schema"
                        } else {
                            "parameters"
                        }],
                    )?;
                }
                if to == Responses {
                    tool["type"] = json!("function");
                }
                if to == Chat {
                    tool = json!({"type":"function","function":tool});
                }
                out.push(tool);
            }
        }
    }
    if !out.is_empty() {
        target["tools"] = if to == Gemini {
            json!([{"functionDeclarations":out}])
        } else {
            Value::Array(out)
        };
    }
    let choice = if from == Gemini {
        field(
            field(v, "toolConfig", "tool_config"),
            "functionCallingConfig",
            "function_calling_config",
        )
    } else {
        &v["tool_choice"]
    };
    let parallel = if from == Anthropic {
        choice["disable_parallel_tool_use"].as_bool().map(|x| !x)
    } else {
        v["parallel_tool_calls"].as_bool()
    };
    if matches!(to, Chat | Responses)
        && let Some(flag) = parallel
    {
        target["parallel_tool_calls"] = json!(flag);
    }
    if choice.is_null() {
        if to == Anthropic && parallel == Some(false) && target["tools"].is_array() {
            target["tool_choice"] = json!({"type":"auto","disable_parallel_tool_use":true});
        }
        return Ok(());
    }
    let allowed = field(choice, "allowedFunctionNames", "allowed_function_names");
    if allowed.as_array().is_some_and(|a| a.len() > 1) {
        return Err(unsupported());
    }
    let name = choice["function"]["name"]
        .as_str()
        .or_else(|| choice["name"].as_str())
        .or_else(|| allowed[0].as_str());
    let mode = match choice
        .as_str()
        .or_else(|| choice["mode"].as_str())
        .or_else(|| choice["type"].as_str())
    {
        Some("auto" | "AUTO") => "auto",
        Some("any" | "required" | "ANY" | "tool" | "function") => "required",
        Some("none" | "NONE") => "none",
        _ => return Err(unsupported()),
    };
    match to {
        Gemini => {
            let mut config =
                json!({"mode":if mode=="required"{"ANY".to_owned()}else{mode.to_uppercase()}});
            if let Some(n) = name {
                config["allowedFunctionNames"] = json!([n]);
            }
            target["toolConfig"] = json!({"functionCallingConfig":config});
        }
        Anthropic => {
            target["tool_choice"] = if let Some(n) = name {
                json!({"type":"tool","name":n})
            } else {
                json!({"type":if mode=="required"{"any"}else{mode}})
            };
            if mode != "none" && parallel == Some(false) {
                target["tool_choice"]["disable_parallel_tool_use"] = json!(true);
            }
        }
        Chat if name.is_some() => {
            target["tool_choice"] = json!({"type":"function","function":{"name":name}})
        }
        Responses if name.is_some() => {
            target["tool_choice"] = json!({"type":"function","name":name})
        }
        _ => target["tool_choice"] = json!(mode),
    }
    Ok(())
}

// Gemini's responseSchema and function parameters use an OpenAPI dialect.
// Only walk schema positions, preserving case in user-defined property names.
fn normalize_schema(schema: &mut Value) -> Result<(), ApiError> {
    let obj = schema.as_object_mut().ok_or_else(unsupported)?;
    obj.remove("propertyOrdering");
    obj.remove("property_ordering");
    let nullable = obj.remove("nullable").is_some_and(|v| v == true);
    if let Some(t) = obj.get_mut("type") {
        let kind = string(t)?.to_ascii_lowercase();
        if !matches!(
            kind.as_str(),
            "object" | "array" | "string" | "number" | "integer" | "boolean" | "null"
        ) {
            return Err(unsupported());
        }
        *t = json!(kind);
    }
    if let Some(properties) = obj.get_mut("properties") {
        for value in properties
            .as_object_mut()
            .ok_or_else(unsupported)?
            .values_mut()
        {
            normalize_schema(value)?;
        }
    }
    if let Some(items) = obj.get_mut("items") {
        normalize_schema(items)?;
    }
    if let Some(any) = obj.get_mut("anyOf") {
        for value in any.as_array_mut().ok_or_else(unsupported)? {
            normalize_schema(value)?;
        }
    }
    if nullable {
        let branch = schema.take();
        *schema = json!({"anyOf":[branch,{"type":"null"}]});
    }
    Ok(())
}

/// Map structured-output settings without modifying the user's schema. A schema
/// that cannot be expressed in the target format must not turn into free text.
fn output_format(from: Wire, to: Wire, source: &Value, result: &mut Value) -> Result<(), ApiError> {
    let gemini;
    let spec = match from {
        Chat => &source["response_format"],
        Responses => &source["text"]["format"],
        Anthropic => &source["output_config"]["format"],
        Gemini => {
            let schema = field(source, "responseJsonSchema", "response_json_schema");
            let legacy = field(source, "responseSchema", "response_schema");
            let mime = field(source, "responseMimeType", "response_mime_type").as_str();
            if !legacy.is_null() {
                if !schema.is_null() {
                    return Err(unsupported());
                }
                let mut normalized = legacy.clone();
                normalize_schema(&mut normalized)?;
                gemini = json!({"type":"json_schema","schema":normalized});
            } else if !schema.is_null() {
                gemini = json!({"type":"json_schema","schema":schema});
            } else if mime == Some("application/json") {
                gemini = json!({"type":"json_object"});
            } else if matches!(mime, None | Some("text/plain")) {
                return Ok(());
            } else {
                return Err(unsupported());
            }
            &gemini
        }
        _ => return Err(unsupported()),
    };
    if spec.is_null() || spec["type"] == "text" {
        return Ok(());
    }
    let schema_mode = match spec["type"].as_str() {
        Some("json_schema") => true,
        Some("json_object") => false,
        _ => return Err(unsupported()),
    };
    let mut info = json!({});
    if schema_mode {
        let config = if from == Chat {
            &spec["json_schema"]
        } else {
            spec
        };
        if !config["schema"].is_object() {
            return Err(unsupported());
        }
        info["name"] = json!(config["name"].as_str().unwrap_or("response"));
        info["schema"] = config["schema"].clone();
        for key in ["description", "strict"] {
            if !config[key].is_null() {
                info[key] = config[key].clone();
            }
        }
    }
    match to {
        Gemini => {
            result["generationConfig"]["responseMimeType"] = json!("application/json");
            if schema_mode {
                result["generationConfig"]["responseJsonSchema"] = info["schema"].take();
            }
        }
        Anthropic if schema_mode => {
            result["output_config"]["format"] =
                json!({"type":"json_schema","schema":info["schema"]})
        }
        Chat => {
            result["response_format"] = if schema_mode {
                json!({"type":"json_schema","json_schema":info})
            } else {
                json!({"type":"json_object"})
            }
        }
        Responses => {
            info["type"] = spec["type"].clone();
            result["text"]["format"] = info;
        }
        _ => return Err(unsupported()),
    }
    Ok(())
}

fn reasoning_options(
    from: Wire,
    to: Wire,
    source: &Value,
    result: &mut Value,
) -> Result<(), ApiError> {
    let thinking = field(source, "thinkingConfig", "thinking_config");
    let level = match from {
        Gemini => field(thinking, "thinkingLevel", "thinking_level"),
        Responses => &source["reasoning"]["effort"],
        Anthropic => &source["output_config"]["effort"],
        _ => &source["reasoning_effort"],
    };
    if !level.is_null() {
        let level = string(level)?.to_ascii_lowercase();
        let common = matches!(level.as_str(), "low" | "medium" | "high");
        match to {
            Chat => result["reasoning_effort"] = json!(level),
            Responses => result["reasoning"]["effort"] = json!(level),
            Gemini if common || level == "minimal" => {
                result["generationConfig"]["thinkingConfig"]["thinkingLevel"] =
                    json!(level.to_ascii_uppercase())
            }
            Anthropic if common => result["output_config"]["effort"] = json!(level),
            _ => return Err(unsupported()),
        }
    }
    // Ask for a shareable summary only when the caller requested one.
    if to == Responses && field(thinking, "includeThoughts", "include_thoughts") == true {
        result["reasoning"]["summary"] = json!("auto");
    }
    if to == Gemini
        && matches!(
            source["reasoning"]["summary"].as_str(),
            Some("auto" | "concise" | "detailed")
        )
    {
        result["generationConfig"]["thinkingConfig"]["includeThoughts"] = json!(true);
    }
    Ok(())
}

pub(super) fn input(from: Wire, to: Wire, v: &Value, stream: bool) -> Result<Value, ApiError> {
    let generation = field(v, "generationConfig", "generation_config");
    for modalities in [
        &v["modalities"],
        field(generation, "responseModalities", "response_modalities"),
    ] {
        if !modalities.is_null()
            && array(modalities)?
                .iter()
                .any(|m| !matches!(m.as_str(), Some("text" | "TEXT")))
        {
            return Err(unsupported());
        }
    }
    if !v["previous_response_id"].is_null()
        || v["background"] == true
        || v["store"] == true
        || v["n"].as_u64().is_some_and(|n| n != 1)
        || field(generation, "candidateCount", "candidate_count")
            .as_u64()
            .is_some_and(|n| n != 1)
    {
        return Err(unsupported());
    }
    let (messages, system) = dialogue(from, to, v)?;
    let mut result = json!({});
    let collection = match to {
        Responses => "input",
        Gemini => "contents",
        _ => "messages",
    };
    result[collection] = Value::Array(messages);
    if !system.is_empty() {
        match to {
            Gemini => result["systemInstruction"] = json!({"parts":[{"text":system}]}),
            Anthropic => result["system"] = json!(system),
            Responses => result["instructions"] = json!(system),
            _ => result[collection]
                .as_array_mut()
                .ok_or_else(unsupported)?
                .insert(0, json!({"role":"system","content":system})),
        }
    }
    if to != Gemini {
        result["stream"] = json!(stream);
    }
    if to == Responses {
        // Cross-wire clients have no durable response handle to resume.
        result["store"] = json!(false);
    }
    if to == Chat && stream {
        result["stream_options"] = json!({"include_usage":true});
    }
    let settings = if from == Gemini { generation } else { v };
    for (chat, anthropic, responses, gemini) in [
        ("temperature", "temperature", "temperature", "temperature"),
        ("top_p", "top_p", "top_p", "topP"),
        ("", "top_k", "", "topK"),
        (
            "max_tokens",
            "max_tokens",
            "max_output_tokens",
            "maxOutputTokens",
        ),
        ("stop", "stop_sequences", "", "stopSequences"),
    ] {
        let key = |w| match w {
            Gemini => gemini,
            Anthropic => anthropic,
            Responses => responses,
            _ => chat,
        };
        if key(from).is_empty() {
            continue;
        }
        let src = if from == Gemini {
            field(
                settings,
                gemini,
                if chat == "max_tokens" {
                    responses
                } else {
                    anthropic
                },
            )
        } else if from == Chat
            && chat == "max_tokens"
            && !settings["max_completion_tokens"].is_null()
        {
            &settings["max_completion_tokens"]
        } else {
            &settings[key(from)]
        };
        if src.is_null() || key(to).is_empty() {
            continue;
        }
        let val = if chat == "stop" && src.is_string() {
            json!([src])
        } else {
            src.clone()
        };
        if to == Gemini {
            result["generationConfig"][gemini] = val;
        } else {
            result[key(to)] = val;
        }
    }
    if to == Anthropic && result["max_tokens"].is_null() {
        result["max_tokens"] = json!(4096);
    }
    output_format(from, to, settings, &mut result)?;
    reasoning_options(from, to, settings, &mut result)?;
    tools(from, to, v, &mut result)?;
    Ok(result)
}
#[derive(Default)]
pub(super) struct Usage {
    snapshots: crate::meter::ProviderUsage,
    pub prompt: u64,
    pub output: u64,
    pub cached: u64,
    written: u64,
    thoughts: u64,
}
impl Usage {
    pub fn observe(&mut self, v: &Value) {
        let (input, output, read, write) = self.snapshots.snapshot(v);
        self.prompt = input + read + write;
        self.output = output;
        self.cached = read;
        self.written = write;
        let meta = field(v, "usageMetadata", "usage_metadata");
        self.thoughts = field(meta, "thoughtsTokenCount", "thoughts_token_count")
            .as_u64()
            .or_else(|| v["usage"]["completion_tokens_details"]["reasoning_tokens"].as_u64())
            .or_else(|| v["usage"]["output_tokens_details"]["reasoning_tokens"].as_u64())
            .or_else(|| {
                v["response"]["usage"]["output_tokens_details"]["reasoning_tokens"].as_u64()
            })
            .unwrap_or(self.thoughts)
            .min(self.output);
    }
    pub fn render(&self, to: Wire) -> Value {
        let total = self.prompt.saturating_add(self.output);
        let mut details = json!({"cached_tokens":self.cached});
        if self.written > 0 {
            details["cache_creation_tokens"] = json!(self.written);
        }
        match to {
            Anthropic => {
                json!({"input_tokens":self.prompt.saturating_sub(self.cached+self.written),
                    "cache_read_input_tokens":self.cached,"cache_creation_input_tokens":self.written,"output_tokens":self.output})
            }
            Gemini => {
                json!({"promptTokenCount":self.prompt,"candidatesTokenCount":self.output-self.thoughts,
                    "thoughtsTokenCount":self.thoughts,"totalTokenCount":total,"cachedContentTokenCount":self.cached})
            }
            Responses => {
                json!({"input_tokens":self.prompt,"output_tokens":self.output,"total_tokens":total,
                    "input_tokens_details":details,"output_tokens_details":{"reasoning_tokens":self.thoughts}})
            }
            _ => {
                json!({"prompt_tokens":self.prompt,"completion_tokens":self.output,"total_tokens":total,
                    "prompt_tokens_details":details,"completion_tokens_details":{"reasoning_tokens":self.thoughts}})
            }
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}
impl ToolCall {
    pub fn render(&self, to: Wire) -> Result<Value, Outcome> {
        if self.name.is_empty() {
            return Err(INVALID);
        }
        let args = if self.arguments.is_empty() {
            json!({})
        } else {
            serde_json::from_str::<Value>(&self.arguments).map_err(|_| INVALID)?
        };
        if !args.is_object() {
            return Err(INVALID);
        }
        Ok(match to {
            Gemini => json!({"functionCall":{"id":self.id,"name":self.name,"args":args}}),
            Anthropic => json!({"type":"tool_use","id":self.id,"name":self.name,"input":args}),
            Responses => {
                json!({"type":"function_call","id":format!("fc_{}",self.id),"call_id":self.id,
                "name":self.name,"arguments":args.to_string(),"status":"completed"})
            }
            _ => {
                json!({"type":"function","id":self.id,"function":{"name":self.name,"arguments":args.to_string()}})
            }
        })
    }
}

#[derive(Default)]
pub(super) struct Reply {
    pub id: String,
    pub text: String,
    pub summary: String,
    pub refused: bool,
    pub calls: Vec<ToolCall>,
    pub reason: String,
    pub usage: Usage,
}

impl Reply {
    pub fn finish_reason(&self, to: Wire) -> &'static str {
        let length = matches!(
            self.reason.as_str(),
            "max_tokens"
                | "max_output_tokens"
                | "length"
                | "MAX_TOKENS"
                | "model_context_window_exceeded"
        );
        let filtered = self.refused
            || matches!(
                self.reason.as_str(),
                "content_filter"
                    | "refusal"
                    | "SAFETY"
                    | "RECITATION"
                    | "BLOCKLIST"
                    | "PROHIBITED_CONTENT"
                    | "SPII"
                    | "IMAGE_SAFETY"
                    | "IMAGE_PROHIBITED_CONTENT"
            );
        match (to, length, filtered, self.calls.is_empty()) {
            (Anthropic, true, _, _) => "max_tokens",
            (Gemini, true, _, _) => "MAX_TOKENS",
            (_, true, _, _) => "length",
            (Anthropic, _, true, _) => "refusal",
            (Gemini, _, true, _) => "SAFETY",
            (_, _, true, _) => "content_filter",
            (Anthropic, _, _, false) => "tool_use",
            (Anthropic, _, _, true) => "end_turn",
            (Gemini, _, _, _) => "STOP",
            (_, _, _, false) => "tool_calls",
            _ => "stop",
        }
    }
    pub fn validate(&self) -> Result<(), Outcome> {
        // Explicit provider refusals and token limits are completed attempts.
        // Do not replay them against another station as an empty provider error.
        if self.text.is_empty()
            && self.calls.is_empty()
            && !matches!(self.finish_reason(Chat), "length" | "content_filter")
        {
            return Err(EMPTY);
        }
        Ok(())
    }
    pub fn refusal(&mut self, text: &str) {
        if self.text.is_empty() {
            self.refused = true;
        }
        self.reason = "refusal".into();
        self.text.push_str(text);
    }
    pub fn render(&self, to: Wire, model: &str) -> Result<Value, Outcome> {
        let mut parts = vec![];
        let reason = self.finish_reason(to);
        let usage = self.usage.render(to);
        if !self.text.is_empty() {
            parts.push(match to {
                Anthropic=>json!({"type":"text","text":self.text}),
                Gemini=>json!({"text":self.text}),
                Responses=>{
                    let content=if self.refused {json!({"type":"refusal","refusal":self.text})}
                        else {json!({"type":"output_text","text":self.text,"annotations":[]})};
                    json!({"type":"message","role":"assistant","status":if reason=="length"{"incomplete"}else{"completed"},
                        "id":format!("msg_{}",self.id),"content":[content]})
                }
                _=>Value::Null
            });
        }
        if !self.summary.is_empty() {
            match to {
                Responses => parts.push(json!({"type":"reasoning","id":format!("rs_{}",self.id),
                    "summary":[{"type":"summary_text","text":self.summary}]})),
                Gemini => parts.insert(0, json!({"thought":true,"text":self.summary})),
                _ => (),
            }
        }
        let calls = self
            .calls
            .iter()
            .map(|c| c.render(to))
            .collect::<Result<Vec<_>, _>>()?;
        if to == Chat {
            let mut msg = json!({"role":"assistant","content":self.text});
            if self.refused {
                msg["content"] = Value::Null;
                msg["refusal"] = json!(self.text);
            }
            if !self.summary.is_empty() {
                msg["reasoning_content"] = json!(self.summary);
            }
            if !calls.is_empty() {
                msg["tool_calls"] = Value::Array(calls);
            }
            return Ok(
                json!({"id":self.id,"model":model,"created":crate::now(),"object":"chat.completion",
                "choices":[{"index":0,"message":msg,"finish_reason":reason}],"usage":usage}),
            );
        }
        parts.extend(calls);
        Ok(match to {
            Anthropic => json!({"id":self.id,"type":"message","role":"assistant","content":parts,
                "model":model,"stop_reason":reason,"stop_sequence":null,"usage":usage}),
            Gemini => json!({"modelVersion":model,"responseId":self.id,"candidates":[{"index":0,
                "content":{"role":"model","parts":parts},"finishReason":reason}],"usageMetadata":usage}),
            Responses => {
                let mut response = json!({"id":self.id,"object":"response","model":model,
                    "created_at":crate::now(),"output":parts,"status":"completed","usage":usage,"error":null});
                if matches!(reason, "length" | "content_filter") {
                    response["status"] = json!("incomplete");
                    response["incomplete_details"] =
                        json!({"reason":if reason=="length"{"max_output_tokens"}else{reason}});
                }
                response
            }
            _ => return Err(INVALID),
        })
    }
}

pub(super) fn decode(from: Wire, v: &Value) -> Result<Reply, Outcome> {
    let mut r = Reply {
        id: v["id"]
            .as_str()
            .or_else(|| v["responseId"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(random_id),
        ..Default::default()
    };
    r.usage.observe(v);
    let reason = match from {
        Gemini => field(&v["candidates"][0], "finishReason", "finish_reason"),
        Anthropic => &v["stop_reason"],
        Chat => &v["choices"][0]["finish_reason"],
        Responses => &v["incomplete_details"]["reason"],
        _ => return Err(INVALID),
    };
    r.reason = match reason.as_str() {
        Some("max_output_tokens") => "length",
        x => x.unwrap_or_default(),
    }
    .into();
    if from == Gemini && v["promptFeedback"]["blockReason"].is_string() {
        r.reason = "SAFETY".into();
    }
    let items = match from {
        Chat => std::slice::from_ref(&v["choices"][0]["message"]),
        Gemini => std::slice::from_ref(&v["candidates"][0]["content"]),
        Anthropic => std::slice::from_ref(v),
        Responses => array(&v["output"]).map_err(|_| INVALID)?,
        _ => return Err(INVALID),
    };
    for item in items {
        if from == Responses && item["type"] == "reasoning" {
            for part in item["summary"].as_array().into_iter().flatten() {
                if part["type"] == "summary_text"
                    && let Some(t) = part["text"].as_str()
                {
                    r.summary.push_str(t);
                }
            }
            continue;
        }
        if matches!(r.finish_reason(Chat), "content_filter" | "length")
            && item["refusal"].is_null()
            && item["tool_calls"].is_null()
            && [&item["parts"], &item["content"]]
                .iter()
                .all(|x| x.is_null() || x.as_array().is_some_and(|a| a.is_empty()))
        {
            continue;
        }
        for b in blocks(from, item).map_err(|_| INVALID)? {
            match b {
                Text(t) => r.text.push_str(&t),
                Summary(t) => r.summary.push_str(&t),
                Refusal(t) => r.refusal(&t),
                Call(id, name, args) => r.calls.push(ToolCall {
                    id: if id.is_empty() {
                        format!("call_{}", random_id())
                    } else {
                        id
                    },
                    name,
                    arguments: args.to_string(),
                }),
                _ => return Err(INVALID),
            }
        }
    }
    r.validate()?;
    Ok(r)
}

pub(super) fn output(from: Wire, to: Wire, v: &Value, model: &str) -> Result<Value, Outcome> {
    decode(from, v)?.render(to, model)
}
