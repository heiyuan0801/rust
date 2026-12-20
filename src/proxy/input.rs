//! Parse routing fields before scheduling, then construct a new upstream request.
//! Never pass through an arbitrary URL, query string, multipart boundary or header.
use super::*;
use axum::{
    extract::{FromRequest, Multipart},
    http::HeaderMap,
};
use reqwest::multipart::{Form, Part};
use serde_json::value::{RawValue, to_raw_value};
use std::collections::{BTreeMap, HashSet};

struct Field {
    name: String,
    filename: Option<String>,
    mime: Option<String>,
    value: Bytes,
}
pub(super) struct Input {
    pub endpoint: &'static str,
    pub method: Method,
    pub path: String,
    pub session: String,
    pub cache_key: String,
    pub request: Request,
    pub wire: Wire,
    pub body: Bytes,
    pub json: Value,
    owner: Option<resources::Owner>,
    fields: Vec<Field>,
}

pub(super) fn session(headers: &HeaderMap, v: &Value) -> String {
    ["x-session-id", "session_id", "session-id"]
        .iter()
        .find_map(|k| headers.get(*k).and_then(|x| x.to_str().ok()))
        .or_else(|| v["user"].as_str())
        .or_else(|| v["metadata"]["user_id"].as_str())
        .or_else(|| v["prompt_cache_key"].as_str())
        .filter(|s| s.len() <= 512 && !s.chars().any(char::is_control))
        .unwrap_or_default()
        .to_owned()
}

fn push_bounded(buf: &mut String, piece: &str) {
    const LIMIT: usize = 4096;
    if buf.len() >= LIMIT || piece.is_empty() {
        return;
    }
    let avail = LIMIT - buf.len();
    if piece.len() <= avail {
        buf.push_str(piece);
    } else {
        let mut end = avail;
        while end > 0 && !piece.is_char_boundary(end) {
            end -= 1;
        }
        buf.push_str(&piece[..end]);
    }
}

fn append_value_snippet(buf: &mut String, v: &Value) {
    match v {
        Value::String(s) => push_bounded(buf, s),
        Value::Array(_) | Value::Object(_) => {
            if let Ok(s) = serde_json::to_string(v) {
                push_bounded(buf, &s);
            }
        }
        _ => {}
    }
}

/// Derive a stable, non-reversible hash from the conversation's immutable prompt
/// prefix (system prompt, tool names, and initial user turn) so multi-turn chats
/// keep hitting the same upstream & credential prompt cache without explicit
/// session headers.
pub(super) fn prompt_cache_fingerprint(v: &Value) -> String {
    let mut prefix = String::new();
    // 1. System / developer instructions
    if let Some(sys) = v
        .get("system")
        .or_else(|| v.get("instructions"))
        .or_else(|| v.get("systemInstruction"))
        .or_else(|| v.get("system_instruction"))
    {
        push_bounded(&mut prefix, "S:");
        append_value_snippet(&mut prefix, sys);
        push_bounded(&mut prefix, "\n");
    }
    // 2. Tool declarations (names only to keep fingerprint compact)
    if let Some(tools) = v.get("tools").and_then(Value::as_array)
        && !tools.is_empty()
    {
        push_bounded(&mut prefix, "T:");
        for tool in tools.iter().take(64) {
            if let Some(name) = tool
                .get("name")
                .or_else(|| tool.get("function").and_then(|f| f.get("name")))
                .and_then(Value::as_str)
            {
                push_bounded(&mut prefix, name);
                push_bounded(&mut prefix, ",");
            }
        }
        push_bounded(&mut prefix, "\n");
    }
    // 3. Messages / input / Gemini contents leading prefix
    if let Some(msgs) = v.get("messages").and_then(Value::as_array) {
        for m in msgs {
            let role = m.get("role").and_then(Value::as_str).unwrap_or("");
            if matches!(role, "system" | "developer") {
                push_bounded(&mut prefix, "M:sys:");
                append_value_snippet(&mut prefix, &m["content"]);
                push_bounded(&mut prefix, "\n");
            }
        }
        if let Some(first_user) = msgs
            .iter()
            .find(|m| m.get("role").and_then(Value::as_str) == Some("user"))
        {
            push_bounded(&mut prefix, "U:");
            append_value_snippet(&mut prefix, &first_user["content"]);
        }
    } else if let Some(input) = v.get("input") {
        push_bounded(&mut prefix, "I:");
        match input {
            Value::Array(arr) => {
                if let Some(first) = arr.first() {
                    append_value_snippet(&mut prefix, first);
                }
            }
            other => append_value_snippet(&mut prefix, other),
        }
    } else if let Some(contents) = v.get("contents").and_then(Value::as_array)
        && let Some(first) = contents.first()
    {
        push_bounded(&mut prefix, "G:");
        append_value_snippet(&mut prefix, first);
    }
    if prefix.is_empty() {
        return String::new();
    }
    let digest = crate::secrets::hash(&prefix);
    let mut hex = String::with_capacity(32);
    for b in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn multipart_error() -> ApiError {
    ApiError::bad("Invalid multipart fields, file or model")
}

async fn multipart(endpoint: &str, req: HttpRequest) -> Result<(Value, Vec<Field>), ApiError> {
    let mut data = Multipart::from_request(req, &())
        .await
        .map_err(|_| multipart_error())?;
    let mut fields = Vec::new();
    let mut names = HashSet::new();
    let mut total = 0usize;
    let mut has_required = false;
    let mut v = json!({});
    let required = match endpoint {
        "/images/edits" | "/images/variations" => "image",
        "/videos" => "input_reference",
        "/files" | "/audio/transcriptions" | "/audio/translations" => "file",
        _ => return Err(multipart_error()),
    };
    while let Some(field) = data.next_field().await.map_err(|_| multipart_error())? {
        let name = field.name().ok_or_else(multipart_error)?.to_owned();
        let repeated = (endpoint == "/images/edits" && name == "image")
            || matches!(
                name.as_str(),
                "image[]" | "timestamp_granularities[]" | "include[]"
            );
        if fields.len() >= 80
            || name.is_empty()
            || name.len() > 64
            || !name
                .trim_end_matches("[]")
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c == b'_' || c.is_ascii_digit())
            || (name.contains('[') && !repeated)
            || (!repeated && !names.insert(name.clone()))
            || name == "file_bytes"
        {
            return Err(multipart_error());
        }
        let filename = field.file_name().map(str::to_owned);
        let mime = field.content_type().map(str::to_owned);
        let value = field.bytes().await.map_err(|_| multipart_error())?;
        let key = name.trim_end_matches("[]");
        let file = matches!(key, "image" | "mask" | "file" | "input_reference");
        if let Some(f) = &filename {
            if !file
                || (key != required && !(required == "image" && key == "mask"))
                || value.is_empty()
                || f.is_empty()
                || f.len() > 255
                || f.chars()
                    .any(|c| c.is_control() || matches!(c, '/' | '\\' | '"'))
                || mime
                    .as_ref()
                    .is_some_and(|m| m.len() > 128 || m.chars().any(char::is_control))
            {
                return Err(multipart_error());
            }
            total += value.len();
            has_required |= key == required;
        } else {
            if file || value.len() > 1024 * 1024 {
                return Err(multipart_error());
            }
            let text = std::str::from_utf8(&value).map_err(|_| multipart_error())?;
            v[&name] = match key {
                "stream" => Value::Bool(text.parse().map_err(|_| multipart_error())?),
                "n" | "seconds" => json!(text.parse::<u32>().map_err(|_| multipart_error())?),
                _ => json!(text),
            };
        }
        fields.push(Field {
            name,
            filename,
            mime,
            value,
        });
    }
    if (!has_required && endpoint != "/videos") || !v["model"].is_string() {
        return Err(multipart_error());
    }
    v["file_bytes"] = json!(total);
    Ok((v, fields))
}

fn form(fields: &[Field], model: &str, endpoint: &str) -> Result<Form, ApiError> {
    let mut form = Form::new();
    for f in fields {
        if f.name == "model" && endpoint == "/files" {
            continue;
        }
        let mut part = if f.name == "model" {
            Part::text(model.to_owned())
        } else {
            Part::stream_with_length(f.value.clone(), f.value.len() as u64)
        };
        if let Some(name) = &f.filename {
            part = part.file_name(name.clone());
        }
        if let Some(mime) = &f.mime {
            part = part.mime_str(mime).map_err(|_| multipart_error())?;
        }
        form = form.part(f.name.clone(), part);
    }
    Ok(form)
}

fn gemini_model(name: &str) -> Result<&str, ApiError> {
    let model = name.strip_prefix("models/").unwrap_or(name);
    if model == "."
        || model == ".."
        || model.is_empty()
        || model.len() > 512
        || !model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(ApiError::bad("Invalid Gemini model"));
    }
    Ok(model)
}

fn is_multipart(h: &HeaderMap) -> bool {
    h.get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| {
            s.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("multipart/form-data")
        })
}

impl Input {
    pub(super) fn is_image_request(&self) -> bool {
        self.endpoint.starts_with("/images/")
            || (self.wire == Wire::Gemini && images::requested(&self.json))
    }

    pub async fn websocket(
        s: &AppState,
        p: Principal,
        json: Value,
        body: Bytes,
        session: &str,
    ) -> Result<Self, ApiError> {
        let request = parse(&body)?;
        let owner = resources::owner(s, p, None, &json).await?;
        if owner.as_ref().is_some_and(|o| o.model != request.model) {
            return Err(ApiError::not_found("Resource unavailable to this model"));
        }
        let session = if session.is_empty() {
            self::session(&HeaderMap::new(), &json)
        } else {
            session.to_owned()
        };
        let cache_key = prompt_cache_fingerprint(&json);
        Ok(Input {
            endpoint: RESPONSES,
            method: Method::POST,
            path: RESPONSES.into(),
            session,
            cache_key,
            request,
            wire: Wire::Responses,
            body,
            json,
            owner,
            fields: Vec::new(),
        })
    }

    pub async fn read(
        s: &AppState,
        p: Principal,
        endpoint: &'static str,
        req: HttpRequest,
    ) -> Result<Self, ApiError> {
        let method = req.method().clone();
        let headers = req.headers().clone();
        let path = req.uri().path().to_owned();
        let mut wire = match endpoint {
            "/chat/completions" => Wire::Chat,
            RESPONSES => Wire::Responses,
            "/messages" => Wire::Anthropic,
            GEMINI => Wire::Gemini,
            _ => Wire::Other,
        };
        let resource = if endpoint.contains("{id}") {
            let id = path
                .split('/')
                .nth(2)
                .filter(|id| resources::valid_id(id))
                .ok_or_else(|| ApiError::bad("Invalid resource ID"))?;
            Some((endpoint.split('/').nth(1).unwrap_or_default(), id))
        } else {
            None
        };
        let (mut v, fields, original) = if is_multipart(&headers) {
            let (v, fields) = multipart(endpoint, req).await?;
            (v, fields, None)
        } else {
            let body = Bytes::from_request(req, &()).await.map_err(|e| {
                ApiError::new(e.status(), "invalid_request", "Cannot read request body")
            })?;
            if matches!(
                endpoint,
                "/files" | "/audio/translations" | "/audio/transcriptions" | "/images/variations"
            ) {
                return Err(multipart_error());
            }
            if method != Method::POST || endpoint == "/responses/{id}/cancel" {
                if !body.is_empty()
                    && serde_json::from_slice::<Value>(&body).ok() != Some(json!({}))
                {
                    return Err(ApiError::bad("Unexpected body for resource request"));
                }
                (json!({}), vec![], None)
            } else {
                if !is_object(&body) {
                    return Err(ApiError::bad("Expected a JSON object"));
                }
                let v: Value =
                    serde_json::from_slice(&body).map_err(|_| ApiError::bad("Invalid JSON"))?;
                (v, vec![], Some(body))
            }
        };
        let owner = resources::owner(s, p, resource, &v).await?;
        let mut request = if endpoint == GEMINI {
            let (name, action) = path
                .strip_prefix("/models/")
                .and_then(|x| x.split_once(':'))
                .ok_or_else(|| ApiError::bad("Expected a Gemini model and action"))?;
            let model = gemini_model(name)?.to_owned();
            if v.get("model").is_some() || v.get("stream").is_some() {
                return Err(ApiError::bad("Use the Gemini URL for model and action"));
            }
            match action {
                "generateContent" | "streamGenerateContent" => (),
                "countTokens" | "embedContent" => wire = Wire::Other,
                _ => return Err(ApiError::bad("Unsupported Gemini action")),
            }
            Request {
                model,
                stream: action == "streamGenerateContent",
            }
        } else if resource.is_some() && v.get("model").is_none() {
            let model = owner.as_ref().ok_or_else(ApiError::internal)?.model.clone();
            v["model"] = json!(model);
            parse(&serde_json::to_vec(&v).map_err(|_| ApiError::internal())?)?
        } else if let Some(original) = original.as_ref() {
            parse(original)?
        } else {
            parse(&serde_json::to_vec(&v).map_err(|_| ApiError::internal())?)?
        };
        if endpoint == "/audio/speech" && v["stream_format"] == "sse" {
            request.stream = true;
        }
        if endpoint == GEMINI
            && (!v["generateContentRequest"]["model"].is_null()
                || !v["generate_content_request"]["model"].is_null())
        {
            return Err(ApiError::bad("Gemini action cannot override the URL model"));
        }
        if endpoint == GEMINI && (!v["outputConfig"].is_null() || !v["output_config"].is_null()) {
            return Err(ApiError::bad(
                "Managed cloud output destinations are unavailable",
            ));
        }
        if endpoint == "/interactions" && !v["agent"].is_null() {
            return Err(ApiError::bad("Managed agent interactions are unavailable"));
        }
        if owner.as_ref().is_some_and(|o| o.model != request.model) {
            return Err(ApiError::not_found("Resource unavailable to this model"));
        }
        if request.stream
            && wire == Wire::Other
            && !matches!(
                endpoint,
                "/completions"
                    | "/images/generations"
                    | "/images/edits"
                    | "/audio/transcriptions"
                    | "/audio/speech"
                    | "/interactions"
            )
        {
            return Err(ApiError::bad("Streaming is unavailable for this endpoint"));
        }
        if endpoint == "/images/edits"
            && fields.is_empty()
            && !v["images"].as_array().is_some_and(|a| {
                !a.is_empty()
                    && a.iter()
                        .all(|x| x["image_url"].is_string() || x["file_id"].is_string())
            })
        {
            return Err(ApiError::bad("Expected input images"));
        }
        let session = session(&headers, &v);
        let cache_key = if wire != Wire::Other {
            prompt_cache_fingerprint(&v)
        } else {
            String::new()
        };
        let body = serde_json::to_vec(&v)
            .map_err(|_| ApiError::internal())?
            .into();
        let path = if endpoint == GEMINI || resource.is_some() {
            path
        } else {
            endpoint.to_owned()
        };
        Ok(Input {
            endpoint,
            method,
            path,
            request,
            session,
            cache_key,
            wire,
            body,
            json: v,
            owner,
            fields,
        })
    }

    pub fn matches(&self, c: &Candidate) -> bool {
        if self.owner.as_ref().is_some_and(|o| !o.matches(c)) {
            return false;
        }
        if self.wire != Wire::Other {
            return true;
        }
        match self.endpoint {
            "/messages/count_tokens" => c.protocol == "anthropic",
            GEMINI | "/interactions" | "/interactions/{id}" => c.protocol == "gemini",
            // Unsupported image protocols are rejected by outbound before any
            // call. This produces a useful 400 when no alternative exists.
            "/images/generations" | "/images/edits" | "/images/variations" => true,
            _ => matches!(c.protocol.as_str(), "openai" | "responses" | "chat"),
        }
    }

    pub fn resource_operation(&self) -> bool {
        self.method != Method::POST || matches!(self.endpoint, "/files" | "/responses/{id}/cancel")
    }

    pub fn non_idempotent(&self) -> bool {
        self.method == Method::DELETE
            || matches!(
                self.endpoint,
                "/files"
                    | "/videos"
                    | "/videos/{id}/remix"
                    | "/interactions"
                    | "/responses/{id}/cancel"
            )
    }

    pub fn download(&self) -> bool {
        self.endpoint.ends_with("/content")
    }

    pub fn binary_mime(
        &self,
        response: &reqwest::Response,
    ) -> Result<Option<&'static str>, Outcome> {
        if self.download() {
            return Ok(Some("application/octet-stream"));
        }
        if !matches!(
            self.endpoint,
            "/audio/speech" | "/audio/translations" | "/audio/transcriptions"
        ) {
            return Ok(None);
        }
        let mime = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|s| s.to_str().ok())
            .and_then(|s| s.split(';').next())
            .map(str::trim)
            .unwrap_or("");
        let result = match mime {
            "application/json" if self.endpoint != "/audio/speech" => return Ok(None),
            "text/plain" | "text/vtt" | "application/x-subrip"
                if self.endpoint != "/audio/speech" =>
            {
                "text/plain; charset=utf-8"
            }
            "audio/mpeg" => "audio/mpeg",
            "audio/ogg" => "audio/ogg",
            "audio/aac" => "audio/aac",
            "audio/wav" | "audio/x-wav" => "audio/wav",
            "audio/flac" => "audio/flac",
            "audio/pcm" => "audio/pcm",
            "audio/opus" => "audio/opus",
            "application/octet-stream" => "application/octet-stream",
            _ => return Err(INVALID),
        };
        Ok(Some(result))
    }

    // The canonical bytes used to reserve quota are already validated and
    // have unambiguous object keys. Never forward a duplicate-bearing raw body.
    fn native_body(&self, c: &Candidate, inject_usage: bool) -> Result<Bytes, ApiError> {
        if self.endpoint == "/responses/{id}/cancel" {
            return Ok(Bytes::from_static(b"{}"));
        }
        let alias = (c.protocol != "gemini" || self.endpoint == "/interactions")
            && self.request.model != c.model;
        let inject_usage = inject_usage && self.json["stream_options"]["include_usage"] != true;
        let max_out = (!self.is_image_request() && self.wire != Wire::Other)
            .then_some(c.decision.policy.max_output_tokens)
            .filter(|&n| n > 0);
        let cap_needed = max_out.is_some_and(|cap| needs_output_cap(&self.json, self.wire, cap));
        if !alias && !inject_usage && !cap_needed {
            return Ok(self.body.clone());
        }
        // Only replace routing fields. In particular, do not deep-clone or
        // re-escape every inline image and every message for each candidate.
        let mut fields: BTreeMap<String, &RawValue> =
            serde_json::from_slice(&self.body).map_err(|_| ApiError::internal())?;
        let model;
        if alias {
            model = to_raw_value(&c.model).map_err(|_| ApiError::internal())?;
            fields.insert("model".into(), &model);
        }
        let options;
        if inject_usage {
            let mut v = self.json["stream_options"].clone();
            include_usage(&mut v)?;
            options = to_raw_value(&v).map_err(|_| ApiError::internal())?;
            fields.insert("stream_options".into(), &options);
        }
        let capped_key;
        let capped_val;
        if let Some(cap) = max_out
            && cap_needed
        {
            let (k, v) = capped_field(&self.json, self.wire, cap)?;
            capped_key = k;
            capped_val = to_raw_value(&v).map_err(|_| ApiError::internal())?;
            fields.insert(capped_key.into(), &capped_val);
        }
        let mut bytes = Vec::with_capacity(self.body.len() + c.model.len() + 64);
        serde_json::to_writer(&mut bytes, &fields).map_err(|_| ApiError::internal())?;
        Ok(bytes.into())
    }

    pub fn outbound(
        &self,
        c: &Candidate,
        needs_usage: bool,
    ) -> Result<(reqwest::RequestBuilder, Wire), ApiError> {
        if self.wire == Wire::Gemini && c.protocol != "gemini" && images::requested(&self.json) {
            return Ok((images::openai_request(c, &self.json)?, Wire::Other));
        }
        let image_bridge = images::accepts(self.endpoint) && c.protocol == "gemini";
        if self.endpoint.starts_with("/images/")
            && !image_bridge
            && !matches!(c.protocol.as_str(), "openai" | "responses" | "chat")
        {
            return Err(ApiError::bad(
                "No upstream adapter for this image operation",
            ));
        }
        let wire = if image_bridge {
            Wire::Gemini
        } else if self.wire == Wire::Other {
            Wire::Other
        } else {
            match c.protocol.as_str() {
                "anthropic" => Wire::Anthropic,
                "gemini" => Wire::Gemini,
                "responses" => Wire::Responses,
                "openai" if self.wire == Wire::Responses => Wire::Responses,
                "openai" | "chat" => Wire::Chat,
                _ => return Err(ApiError::bad("Unsupported upstream protocol")),
            }
        };
        // Gemini returns a complete image. The OpenAI adapter emits one final
        // SSE event when requested, without inventing intermediate previews.
        let stream = self.request.stream && !image_bridge;
        let path = match wire {
            Wire::Anthropic => "/messages".into(),
            Wire::Chat => "/chat/completions".into(),
            Wire::Responses => RESPONSES.into(),
            Wire::Gemini | Wire::Other if self.endpoint == GEMINI || wire == Wire::Gemini => {
                let action = if self.endpoint == GEMINI {
                    self.path.split_once(':').ok_or_else(ApiError::internal)?.1
                } else if stream {
                    "streamGenerateContent"
                } else {
                    "generateContent"
                };
                format!(
                    "/models/{}:{action}{}",
                    gemini_model(&c.model)?,
                    if stream { "?alt=sse" } else { "" }
                )
            }
            _ => self.path.clone(),
        };
        let base = if c.protocol == "gemini" {
            // Normalization stores a terminal /v1 even if the administrator
            // supplied Gemini's versioned endpoint as the base URL.
            let root = c.base_url.strip_suffix("/v1").unwrap_or(&c.base_url);
            format!("{}/v1beta", root.strip_suffix("/v1beta").unwrap_or(root))
        } else {
            c.base_url.clone()
        };
        let mut builder = c
            .client
            .request(self.method.clone(), format!("{base}{path}"))
            .header(header::ACCEPT_ENCODING, "identity")
            .header(
                header::ACCEPT,
                if stream {
                    "text/event-stream"
                } else if self.download() || self.endpoint.starts_with("/audio/") {
                    "*/*"
                } else {
                    "application/json"
                },
            );
        builder = match c.protocol.as_str() {
            "anthropic" => builder
                .header("x-api-key", &c.api_key)
                .header("anthropic-version", "2023-06-01"),
            "gemini" => builder.header("x-goog-api-key", &c.api_key),
            _ => builder.bearer_auth(&c.api_key),
        };
        if !c.has_custom_ua {
            builder = builder.header(
                header::USER_AGENT,
                crate::fleet::user_agent_for_request(self.endpoint, &c.protocol, &c.model),
            );
        }
        if matches!(self.endpoint, "/search" | "/alpha/search") {
            builder = builder.header(header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en;q=0.8");
        }
        if self.method == Method::POST {
            if image_bridge {
                let uploads = self
                    .fields
                    .iter()
                    .filter(|f| f.filename.is_some())
                    .map(|f| (f.name.as_str(), f.mime.as_deref(), f.value.as_ref()));
                builder = builder.json(&images::request(
                    self.endpoint,
                    &self.json,
                    uploads,
                    !self.fields.is_empty(),
                )?);
            } else if !self.fields.is_empty() {
                builder = builder.multipart(form(&self.fields, &c.model, self.endpoint)?);
            } else {
                let inject_usage = stream && wire == Wire::Chat && needs_usage;
                if wire == self.wire {
                    let body = self.native_body(c, inject_usage)?;
                    return Ok((
                        builder
                            .header(header::CONTENT_TYPE, "application/json")
                            .body(body),
                        wire,
                    ));
                }
                let mut v = convert::input(self.wire, wire, &self.json, stream)?;
                if c.protocol != "gemini" {
                    v["model"] = json!(c.model);
                }
                if inject_usage {
                    include_usage(&mut v["stream_options"])?;
                }
                if !self.is_image_request() && c.decision.policy.max_output_tokens > 0 {
                    apply_max_output_cap(&mut v, wire, c.decision.policy.max_output_tokens);
                }
                builder = builder.json(&v);
            }
        }
        Ok((builder, wire))
    }
}

fn include_usage(options: &mut Value) -> Result<(), ApiError> {
    if options.is_null() {
        *options = json!({});
    }
    if !options.is_object() {
        return Err(ApiError::bad("Invalid stream_options"));
    }
    options["include_usage"] = json!(true);
    Ok(())
}

fn needs_output_cap(v: &Value, wire: Wire, cap: u64) -> bool {
    let current = match wire {
        Wire::Chat => v
            .get("max_completion_tokens")
            .or_else(|| v.get("max_tokens"))
            .and_then(Value::as_u64),
        Wire::Responses => v.get("max_output_tokens").and_then(Value::as_u64),
        Wire::Anthropic => v.get("max_tokens").and_then(Value::as_u64),
        Wire::Gemini => v
            .get("generationConfig")
            .or_else(|| v.get("generation_config"))
            .and_then(|g| g.get("maxOutputTokens").or_else(|| g.get("max_output_tokens")))
            .and_then(Value::as_u64),
        Wire::Other => return false,
    };
    current.is_none_or(|n| n > cap)
}

fn capped_field(v: &Value, wire: Wire, cap: u64) -> Result<(&'static str, Value), ApiError> {
    match wire {
        Wire::Chat => {
            if v.get("max_completion_tokens").is_some() {
                Ok(("max_completion_tokens", json!(cap)))
            } else {
                Ok(("max_tokens", json!(cap)))
            }
        }
        Wire::Responses => Ok(("max_output_tokens", json!(cap))),
        Wire::Anthropic => Ok(("max_tokens", json!(cap))),
        Wire::Gemini => {
            let key = if v.get("generation_config").is_some() && v.get("generationConfig").is_none()
            {
                "generation_config"
            } else {
                "generationConfig"
            };
            let mut obj = v.get(key).cloned().unwrap_or_else(|| json!({}));
            if !obj.is_object() {
                return Err(ApiError::bad("Invalid generationConfig"));
            }
            if key == "generation_config" {
                obj["max_output_tokens"] = json!(cap);
            } else {
                obj["maxOutputTokens"] = json!(cap);
            }
            Ok((key, obj))
        }
        Wire::Other => Err(ApiError::internal()),
    }
}

fn apply_max_output_cap(v: &mut Value, wire: Wire, cap: u64) {
    if !needs_output_cap(v, wire, cap) {
        return;
    }
    if let Ok((key, val)) = capped_field(v, wire, cap) {
        v[key] = val;
    }
}
