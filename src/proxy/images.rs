//! OpenAI Images ↔ Gemini generateContent. Only inline image bytes cross this
//! boundary. Neither URLs nor arbitrary Gemini settings are passed through.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};

pub(super) const FIRST_BYTE: Duration = Duration::from_secs(180);
const EDIT: &str = "/images/edits";
const MAX_IMAGES: usize = 16;

pub(super) fn accepts(path: &str) -> bool {
    matches!(path, "/images/generations" | EDIT)
}

fn mime(data: &[u8], claimed: Option<&str>) -> Option<&'static str> {
    let actual = if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if data.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        return None;
    };
    match claimed {
        None | Some("application/octet-stream") => Some(actual),
        Some(s) if s.eq_ignore_ascii_case(actual) => Some(actual),
        _ => None,
    }
}

// Both APIs use canonical Base64. Validate every byte, including final
// padding and unused tail bits, without allocating another 16–64 MiB buffer.
// The MIME signatures need at most twelve decoded bytes from the first block.
fn encoded_mime(encoded: &str, claimed: Option<&str>) -> Option<&'static str> {
    const BLOCK: usize = 4096;
    let mut scratch = [0u8; BLOCK / 4 * 3];
    let mut kind = None;
    let mut chunks = encoded.as_bytes().chunks(BLOCK).peekable();
    while let Some(chunk) = chunks.next() {
        if chunks.peek().is_some() && chunk.contains(&b'=') {
            return None;
        }
        let n = STANDARD.decode_slice(chunk, &mut scratch).ok()?;
        if kind.is_none() {
            kind = Some(mime(&scratch[..n], claimed)?);
        }
    }
    kind
}

fn invalid_image() -> ApiError {
    ApiError::bad("Gemini edits require inline PNG, JPEG or WebP images")
}

fn input_image(data: &[u8], claimed: Option<&str>) -> Result<Value, ApiError> {
    let kind = mime(data, claimed).ok_or_else(invalid_image)?;
    let mut part = json!({"inlineData":{"mimeType":kind}});
    part["inlineData"]["data"] = Value::String(STANDARD.encode(data));
    Ok(part)
}

fn inline_url(image: &Value) -> Result<Value, ApiError> {
    if !image.as_object().is_some_and(|o| o.len() == 1) {
        return Err(invalid_image());
    }
    let (kind, encoded) = image["image_url"]
        .as_str()
        .and_then(|url| url.strip_prefix("data:"))
        .and_then(|data| data.split_once(";base64,"))
        .ok_or_else(invalid_image)?;
    let kind = encoded_mime(encoded, Some(kind)).ok_or_else(invalid_image)?;
    Ok(json!({"inlineData":{"mimeType":kind,"data":encoded}}))
}

fn config(size: &Value) -> Result<Value, ApiError> {
    let mut c = json!({"responseModalities":["IMAGE"]});
    if size.is_null() || size == "auto" {
        return Ok(c);
    }
    // Gemini controls aspect ratio. The provider selects the final pixel grid.
    let ratio = match size.as_str().unwrap_or_default() {
        "1024x1024" => "1:1",
        "1024x1536" => "2:3",
        "1536x1024" => "3:2",
        "1024x1792" => "9:16",
        "1792x1024" => "16:9",
        _ => {
            return Err(ApiError::bad(
                "Unsupported Gemini image size. Use auto, 1024x1024, 1024x1536, 1536x1024, 1024x1792 or 1792x1024",
            ));
        }
    };
    c["imageConfig"] = json!({"aspectRatio":ratio});
    Ok(c)
}

pub(super) fn request<'a>(
    endpoint: &str,
    body: &Value,
    uploads: impl Iterator<Item = (&'a str, Option<&'a str>, &'a [u8])>,
    multipart: bool,
) -> Result<Value, ApiError> {
    let prompt = body["prompt"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ApiError::bad("A non-empty image prompt is required"))?;
    let params = body.as_object().ok_or_else(ApiError::internal)?;
    for (field, val) in params {
        if val.is_null() {
            continue;
        }
        match field.as_str() {
            "model" | "prompt" | "size" | "stream" => (),
            "user" if val.is_string() => (), // Retained only as a local session hint.
            "images" if endpoint == EDIT && !multipart => (),
            "file_bytes" if multipart => (),
            "n" if val == 1 => (),
            "partial_images" if val == 0 || multipart && val == "0" => (),
            "quality" | "background" | "moderation" if val == "auto" => (),
            "response_format" if val == "b64_json" => (),
            "n" => return Err(ApiError::bad("Gemini Images supports n=1 only")),
            "response_format" => return Err(ApiError::bad("Gemini Images returns b64_json only")),
            _ => {
                return Err(ApiError::bad(
                    "Image parameter cannot be converted for Gemini",
                ));
            }
        }
    }
    let mut parts = Vec::new();
    if endpoint == EDIT {
        if multipart {
            for (name, kind, bytes) in uploads {
                if !matches!(name, "image" | "image[]") {
                    return Err(ApiError::bad("Gemini image edits do not support masks"));
                }
                if parts.len() == MAX_IMAGES {
                    return Err(ApiError::bad("At most 16 reference images are supported"));
                }
                parts.push(input_image(bytes, kind)?);
            }
        } else {
            let images = body["images"].as_array().ok_or_else(invalid_image)?;
            if images.len() > MAX_IMAGES {
                return Err(ApiError::bad("At most 16 reference images are supported"));
            }
            for image in images {
                parts.push(inline_url(image)?);
            }
        }
        if parts.is_empty() {
            return Err(invalid_image());
        }
    }
    parts.push(json!({"text":prompt}));
    let mut out = json!({
        "contents":[{"role":"user"}],
        "generationConfig":config(&body["size"])?,
    });
    out["contents"][0]["parts"] = Value::Array(parts);
    Ok(out)
}

fn usage(meta: &Value) -> Option<Value> {
    let count = |key: &str, snake: &str| {
        meta.get(key)
            .or_else(|| meta.get(snake))?
            .as_u64()
            .filter(|n| *n <= 10_000_000_000)
    };
    let input = count("promptTokenCount", "prompt_token_count");
    let output = count("candidatesTokenCount", "candidates_token_count");
    let thinking = count("thoughtsTokenCount", "thoughts_token_count").unwrap_or(0);
    let total = count("totalTokenCount", "total_token_count");
    let mut result = json!({});
    if let Some(n) = input {
        result["input_tokens"] = json!(n);
    }
    if let Some(n) = output {
        result["output_tokens"] = json!(n + thinking);
    }
    if let Some(n) = total.or_else(|| input.zip(output).map(|(i, o)| i + o + thinking)) {
        result["total_tokens"] = json!(n);
    }
    if result == json!({}) {
        return None;
    }
    for item in meta["promptTokensDetails"].as_array().into_iter().flatten() {
        if let Some(n) = item["tokenCount"].as_u64() {
            match item["modality"].as_str() {
                Some("IMAGE") => result["input_tokens_details"]["image_tokens"] = json!(n),
                Some("TEXT") => result["input_tokens_details"]["text_tokens"] = json!(n),
                _ => (),
            }
        }
    }
    Some(result)
}

pub(super) fn output(
    mut payload: Value,
    endpoint: &str,
    stream: bool,
) -> Result<Prepared, Outcome> {
    let counters = Observation::parsed(&payload);
    // A safety refusal is final. Do not retry the same prompt at another site.
    let refused = (StatusCode::BAD_REQUEST, "client_error");
    if payload["promptFeedback"]["blockReason"].is_string()
        || payload["prompt_feedback"]["block_reason"].is_string()
    {
        return Err(refused);
    }
    let candidates = payload["candidates"].as_array_mut().ok_or(EMPTY)?;
    if candidates.len() != 1 {
        return Err(INVALID);
    }
    let result = &mut candidates[0];
    if let Some(reason) = result
        .get("finishReason")
        .or_else(|| result.get("finish_reason"))
        .and_then(Value::as_str)
    {
        match reason {
            "STOP" => (),
            "SAFETY"
            | "RECITATION"
            | "IMAGE_SAFETY"
            | "IMAGE_PROHIBITED_CONTENT"
            | "PROHIBITED_CONTENT"
            | "IMAGE_RECITATION"
            | "BLOCKLIST"
            | "NO_IMAGE"
            | "SPII" => return Err(refused),
            _ => return Err(INVALID),
        }
    }
    let mut data = Vec::new();
    let parts = result
        .pointer_mut("/content/parts")
        .and_then(Value::as_array_mut)
        .ok_or(EMPTY)?;
    for part in parts {
        if part["thought"] == true {
            continue;
        }
        let field = if part["inlineData"].is_object() {
            "inlineData"
        } else {
            "inline_data"
        };
        if !part[field].is_object() {
            continue;
        }
        let inline = &mut part[field];
        let b64 = inline["data"].take();
        let kind = inline["mimeType"]
            .as_str()
            .or_else(|| inline["mime_type"].as_str());
        let format = encoded_mime(b64.as_str().ok_or(INVALID)?, kind)
            .ok_or(INVALID)?
            .trim_start_matches("image/");
        if data.len() == MAX_IMAGES {
            return Err(INVALID);
        }
        let mut image = json!({"output_format":format});
        image["b64_json"] = b64;
        data.push(image);
    }
    if data.is_empty() {
        return Err(EMPTY);
    }

    let meta = payload
        .get("usageMetadata")
        .or_else(|| payload.get("usage_metadata"));
    let usage = meta.and_then(usage);
    // Meter the original counters exactly once, without retaining the large image.
    let meter = meta.map(|_| counters);
    let created = crate::now();
    let (bytes, mime) = if stream {
        // No partial previews were requested. A completion must carry exactly one image.
        if data.len() != 1 {
            return Err(INVALID);
        }
        let kind = if endpoint == EDIT {
            "image_edit.completed"
        } else {
            "image_generation.completed"
        };
        let mut event = data.pop().ok_or(EMPTY)?;
        event["type"] = json!(kind);
        event["created_at"] = json!(created);
        if let Some(usage) = usage {
            event["usage"] = usage;
        }
        let bytes = format!("event: {kind}\ndata: {event}\n\n");
        if bytes.len() > MAX_EVENT {
            return Err(INVALID);
        }
        (Bytes::from(bytes), "text/event-stream")
    } else {
        let mut body = json!({"created":created});
        if let Some(usage) = usage {
            body["usage"] = usage;
        }
        body["data"] = Value::Array(data);
        (
            Bytes::from(serde_json::to_vec(&body).map_err(|_| INVALID)?),
            "application/json",
        )
    };
    Ok(Prepared::Complete {
        bytes,
        usage: meter,
        mime,
    })
}

// An explicit image result must never be routed through text chat. Gemini
// native requests bypass this converter, retaining all provider capabilities.
pub(super) fn requested(body: &Value) -> bool {
    ["generationConfig", "generation_config"]
        .iter()
        .any(|field| {
            let config = &body[*field];
            ["imageConfig", "image_config"]
                .iter()
                .any(|k| !config[*k].is_null())
                || ["responseModalities", "response_modalities"]
                    .iter()
                    .any(|k| {
                        config[*k]
                            .as_array()
                            .is_some_and(|items| items.iter().any(|m| m == "IMAGE"))
                    })
        })
}

// Count only complete outputs. Streaming preview frames, thought images and
// usage-only events must not raise the number of billable images.
pub(super) fn stream_images(event: &Value) -> i64 {
    let image = |v: &Value| {
        ["b64_json", "url"].iter().any(|k| {
            v.get(*k)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        })
    };
    match event.get("type").and_then(Value::as_str) {
        Some("image_generation.completed" | "image_edit.completed") if image(event) => return 1,
        Some("image_generation.partial_image" | "image_edit.partial_image") => return 0,
        _ => {}
    }
    if let Some(items) = event.get("data").and_then(Value::as_array) {
        return items.iter().filter(|item| image(item)).count() as i64;
    }
    event["candidates"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|c| c["content"]["parts"].as_array().into_iter().flatten())
        .filter(|part| {
            let Some(inline) = part.get("inlineData").or_else(|| part.get("inline_data")) else {
                return false;
            };
            part["thought"] != true
                && inline["data"].as_str().is_some_and(|data| !data.is_empty())
                && inline
                    .get("mimeType")
                    .or_else(|| inline.get("mime_type"))
                    .and_then(Value::as_str)
                    .is_some_and(|mime| mime.starts_with("image/"))
        })
        .count() as i64
}

fn unsupported() -> ApiError {
    ApiError::bad(
        "OpenAI Images requires one Gemini user turn with IMAGE output and no tools or vendor settings",
    )
}

fn allow_only(obj: &Value, names: &[&str]) -> Result<(), ApiError> {
    if obj
        .as_object()
        .is_some_and(|map| map.keys().all(|k| names.contains(&k.as_str())))
    {
        Ok(())
    } else {
        Err(unsupported())
    }
}

fn unique<'a>(obj: &'a Value, field: &str, snake: &str) -> Result<&'a Value, ApiError> {
    match (obj.get(field), obj.get(snake)) {
        (Some(_), Some(_)) => Err(unsupported()),
        (Some(value), _) | (_, Some(value)) => Ok(value),
        _ => Ok(&Value::Null),
    }
}

fn openai_size(body: &Value) -> Result<Option<&'static str>, ApiError> {
    allow_only(body, &["generationConfig", "generation_config", "contents"])?;
    let config = unique(body, "generationConfig", "generation_config")?;
    allow_only(
        config,
        &[
            "responseModalities",
            "response_modalities",
            "imageConfig",
            "image_config",
            "candidateCount",
            "candidate_count",
        ],
    )?;
    let count = unique(config, "candidateCount", "candidate_count")?;
    if !(count.is_null() || count == 1)
        || *unique(config, "responseModalities", "response_modalities")? != json!(["IMAGE"])
    {
        return Err(unsupported());
    }
    let image = unique(config, "imageConfig", "image_config")?;
    if image.is_null() {
        return Ok(None);
    }
    allow_only(
        image,
        &["aspectRatio", "aspect_ratio", "imageSize", "image_size"],
    )?;
    let size = unique(image, "imageSize", "image_size")?;
    if !size.is_null() && size != "1K" {
        return Err(ApiError::bad(
            "OpenAI Images adapter only handles the 1K resolution tier",
        ));
    }
    let ratio = unique(image, "aspectRatio", "aspect_ratio")?;
    if ratio.is_null() {
        return Ok((size == "1K").then_some("1024x1024"));
    }
    match ratio.as_str() {
        Some("1:1") => Ok(Some("1024x1024")),
        Some("3:2") => Ok(Some("1536x1024")),
        Some("2:3") => Ok(Some("1024x1536")),
        _ => Err(ApiError::bad(
            "Use 1:1, 3:2 or 2:3 for an OpenAI Images upstream",
        )),
    }
}

pub(super) fn openai_request(
    c: &Candidate,
    body: &Value,
) -> Result<reqwest::RequestBuilder, ApiError> {
    use reqwest::multipart::{Form, Part};

    if !matches!(c.protocol.as_str(), "openai" | "responses" | "chat") {
        return Err(ApiError::bad(
            "Image generation requires an image-capable upstream",
        ));
    }
    let size = openai_size(body)?;
    let [turn] = body["contents"]
        .as_array()
        .ok_or_else(unsupported)?
        .as_slice()
    else {
        return Err(unsupported());
    };
    allow_only(turn, &["role", "parts"])?;
    if !turn["role"].is_null() && turn["role"] != "user" {
        return Err(unsupported());
    }

    let mut prompt = Vec::new();
    let mut inputs = Vec::new();
    for part in turn["parts"].as_array().ok_or_else(unsupported)? {
        if let Some(text) = part["text"].as_str() {
            allow_only(part, &["text"])?;
            prompt.push(text);
            continue;
        }
        allow_only(part, &["inlineData", "inline_data"])?;
        let blob = unique(part, "inlineData", "inline_data")?;
        allow_only(blob, &["mimeType", "mime_type", "data"])?;
        if inputs.len() == MAX_IMAGES {
            return Err(ApiError::bad("At most 16 reference images are supported"));
        }
        let bytes = STANDARD
            .decode(blob["data"].as_str().ok_or_else(invalid_image)?)
            .map_err(|_| invalid_image())?;
        let claimed = unique(blob, "mimeType", "mime_type")?
            .as_str()
            .ok_or_else(invalid_image)?;
        let kind = mime(&bytes, Some(claimed)).ok_or_else(invalid_image)?;
        let file = format!(
            "reference-{}.{}",
            inputs.len() + 1,
            kind.trim_start_matches("image/")
        );
        inputs.push(
            Part::bytes(bytes)
                .file_name(file)
                .mime_str(kind)
                .map_err(|_| ApiError::internal())?,
        );
    }
    let prompt = prompt.join("\n");
    if prompt.trim().is_empty() {
        return Err(ApiError::bad("A non-empty image prompt is required"));
    }
    let path = if inputs.is_empty() {
        "/images/generations"
    } else {
        EDIT
    };
    let request = c
        .client
        .post(format!("{}{path}", c.base_url))
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::ACCEPT, "application/json")
        .bearer_auth(&c.api_key);
    if inputs.is_empty() {
        let mut payload = json!({"model":c.model,"prompt":prompt,"n":1});
        if let Some(size) = size {
            payload["size"] = json!(size);
        }
        return Ok(request.json(&payload));
    }
    let mut form = Form::new()
        .text("model", c.model.clone())
        .text("prompt", prompt)
        .text("n", "1");
    if let Some(size) = size {
        form = form.text("size", size);
    }
    let name = if inputs.len() == 1 {
        "image"
    } else {
        "image[]"
    };
    for part in inputs {
        form = form.part(name, part);
    }
    Ok(request.multipart(form))
}

pub(super) fn gemini_output(
    mut payload: Value,
    model: &str,
    stream: bool,
) -> Result<Prepared, Outcome> {
    let counters = Observation::parsed(&payload);
    let images = payload
        .get_mut("data")
        .and_then(Value::as_array_mut)
        .ok_or(EMPTY)?;
    if images.is_empty() || images.len() > MAX_IMAGES {
        return Err(INVALID);
    }
    let mut parts = Vec::new();
    for image in images {
        // Do not fetch provider URLs. Local and remote addresses are equally
        // untrusted, and a generated URL may contain a private access token.
        let b64 = image.get_mut("b64_json").ok_or(INVALID)?.take();
        let kind = encoded_mime(b64.as_str().ok_or(INVALID)?, None).ok_or(INVALID)?;
        let mut part = json!({"inlineData":{"mimeType":kind}});
        part["inlineData"]["data"] = b64;
        parts.push(part);
    }
    let mut body = json!({"modelVersion":model,"candidates":[{"index":0,"content":{"role":"model"},"finishReason":"STOP"}]});
    body["candidates"][0]["content"]["parts"] = Value::Array(parts);
    let usage = &payload["usage"];
    let mut metadata = json!({});
    for (source, target) in [
        ("input_tokens", "promptTokenCount"),
        ("output_tokens", "candidatesTokenCount"),
        ("total_tokens", "totalTokenCount"),
    ] {
        if let Some(n) = usage[source].as_u64().filter(|n| *n <= 10_000_000_000) {
            metadata[target] = json!(n);
        }
    }
    if metadata != json!({}) {
        body["usageMetadata"] = metadata;
    }
    let meter = usage.is_object().then_some(counters);
    let (bytes, mime) = if stream {
        let bytes = format!("data: {body}\n\n");
        if bytes.len() > MAX_EVENT {
            return Err(INVALID);
        }
        (Bytes::from(bytes), "text/event-stream")
    } else {
        (
            Bytes::from(serde_json::to_vec(&body).map_err(|_| INVALID)?),
            "application/json",
        )
    };
    Ok(Prepared::Complete {
        bytes,
        usage: meter,
        mime,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_image_events_count_completed_images_instead_of_preview_frames() {
        assert_eq!(
            stream_images(&json!({"type":"image_generation.partial_image","b64_json":"preview"})),
            0
        );
        assert_eq!(
            stream_images(&json!({"type":"image_edit.completed","b64_json":"result"})),
            1
        );
        assert_eq!(
            stream_images(
                &json!({"data":[{"b64_json":"result"},{"url":"https://example.invalid/img"},{}]})
            ),
            2
        );
        assert_eq!(
            stream_images(&json!({"candidates":[{"content":{"parts":[
            {"thought":true,"inlineData":{"mimeType":"image/png","data":"secret"}},
            {"text":"no count"},
            {"inlineData":{"mimeType":"audio/wav","data":"audio"}},
            {"inline_data":{"mime_type":"image/jpeg","data":"first"}},
            {"inlineData":{"mimeType":"image/png","data":"second"}}]}}]})),
            2
        );
        assert_eq!(
            stream_images(&json!({"usageMetadata":{"candidatesTokenCount":15}})),
            0
        );
    }

    #[test]
    fn all_base64_chunks_and_final_padding_are_validated() {
        for n in [8, 3071, 3072, 3073, 6145] {
            let mut data = vec![0; n];
            data[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
            let mut text = STANDARD.encode(&data);
            assert_eq!(encoded_mime(&text, None), Some("image/png"));
            assert_eq!(encoded_mime(&text, Some("image/jpeg")), None);
            assert!(encoded_mime(&text[..text.len() - 1], None).is_none());
            text.replace_range(text.len() - 1.., "?");
            assert!(encoded_mime(&text, None).is_none());
        }
        let mut data = vec![0; 3071];
        data[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        let mut text = STANDARD.encode(data);
        assert_eq!(text.len(), 4096);
        text.push_str("AAAA");
        assert!(encoded_mime(&text, None).is_none());
    }
}
