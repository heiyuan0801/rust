//! Convert complete SSE events. Text is emitted as it arrives. Tool argument
//! fragments are indexed independently so parallel calls cannot interleave.
use super::*;
use convert::{Reply, ToolCall, Wire::*};
use std::collections::HashMap;

pub(super) struct Bridge {
    from: Wire,
    to: Wire,
    model: String,
    remap: bool,
    reply: Reply,
    source_calls: HashMap<u64, usize>,
    parts: HashMap<(u64, u64, Part), usize>,
    started: bool,
    usage_chunk: bool,
    seq: u64,
    bytes: usize,
}

#[derive(PartialEq, Eq, Hash, Clone, Copy)]
enum Part {
    Text,
    Refusal,
    Summary,
}
fn event(v: &Value, named: bool) -> String {
    let mut frame = String::new();
    if named
        && let Some(kind) = v["type"].as_str()
        && kind
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_'))
    {
        frame.push_str(&format!("event: {kind}\n"));
    }
    frame.push_str(&format!("data: {v}\n\n"));
    frame
}
fn chunk(out: &mut String, v: Value) {
    out.push_str(&event(&v, false));
}
fn named(out: &mut String, v: Value) {
    out.push_str(&event(&v, true));
}

impl Bridge {
    pub fn new(from: Wire, to: Wire, model: &str, actual: &str) -> Self {
        Self {
            from,
            to,
            model: model.to_owned(),
            remap: model != actual,
            reply: Reply {
                id: random_id(),
                ..Default::default()
            },
            source_calls: HashMap::new(),
            parts: HashMap::new(),
            started: false,
            usage_chunk: false,
            seq: 0,
            bytes: 0,
        }
    }
    pub fn usage_chunk(mut self, enabled: bool) -> Self {
        self.usage_chunk = enabled;
        self
    }

    pub fn frame(
        &mut self,
        raw: Bytes,
        payload: Option<Value>,
        done: bool,
    ) -> Result<Option<Bytes>, Outcome> {
        if self.from == self.to {
            if self.remap
                && let Some(mut v) = payload
                && convert::remap(&mut v, &self.model)
            {
                return Ok(Some(
                    event(&v, matches!(self.to, Responses | Anthropic | Other)).into(),
                ));
            }
            return Ok(Some(raw));
        }
        let mut out = String::new();
        if let Some(v) = payload {
            self.bytes += raw.len();
            if self.bytes > MAX_JSON {
                return Err(INVALID);
            }
            let start = self.reply.text.len();
            let summary_start = self.reply.summary.len();
            self.consume(&v)?;
            // Responses needs indexed items while Anthropic thinking blocks require
            // provider signatures. Stream summary deltas only on compatible wires.
            if self.reply.summary.len() > summary_start && matches!(self.to, Chat | Gemini) {
                if !self.started {
                    self.open(&mut out);
                }
                let summary = &self.reply.summary[summary_start..];
                if self.to == Chat {
                    chunk(
                        &mut out,
                        self.chat(json!({"reasoning_content":summary}), Value::Null),
                    );
                } else {
                    chunk(
                        &mut out,
                        json!({"modelVersion":self.model,"responseId":self.reply.id,
                        "candidates":[{"index":0,"content":{"role":"model","parts":[{"thought":true,"text":summary}]}}]}),
                    );
                }
            }
            if self.reply.text.len() > start {
                if !self.started {
                    self.open(&mut out);
                }
                self.delta(&mut out, start);
            }
        }
        if done {
            self.close(&mut out)?;
        }
        Ok((!out.is_empty()).then(|| out.into()))
    }

    pub fn finish(&mut self) -> Result<Option<Bytes>, Outcome> {
        if self.from == self.to {
            return Ok(None);
        }
        let mut out = String::new();
        self.close(&mut out)?;
        Ok(Some(out.into()))
    }

    fn call(&mut self, index: u64) -> Result<&mut ToolCall, Outcome> {
        let pos = *self
            .source_calls
            .entry(index)
            .or_insert(self.reply.calls.len());
        if pos >= 256 {
            return Err(INVALID);
        }
        if pos == self.reply.calls.len() {
            self.reply.calls.push(ToolCall {
                id: format!("call_{}", random_id()),
                ..Default::default()
            });
        }
        Ok(&mut self.reply.calls[pos])
    }

    // Some Responses providers only emit a text snapshot for selected items.
    // Track its byte count per content slot, so a partial delta, a full .done,
    // then the enclosing item's .done produce one copy of each character.
    fn part(
        &mut self,
        pos: u64,
        idx: u64,
        kind: Part,
        data: &Value,
        snapshot: bool,
    ) -> Result<(), Outcome> {
        let text = data.as_str().ok_or(INVALID)?;
        let bytes = self.parts.entry((pos, idx, kind)).or_default();
        let tail = if snapshot {
            if *bytes >= text.len() {
                return Ok(());
            }
            text.get(*bytes..).ok_or(INVALID)?
        } else {
            text
        };
        *bytes += tail.len();
        if tail.is_empty() {
            return Ok(());
        }
        match kind {
            Part::Summary => self.reply.summary.push_str(tail),
            Part::Text => self.reply.text.push_str(tail),
            Part::Refusal => self.reply.refusal(tail),
        }
        Ok(())
    }

    fn part_snapshot(&mut self, pos: u64, idx: u64, data: &Value) -> Result<(), Outcome> {
        match data["type"].as_str() {
            Some("output_text") => self.part(pos, idx, Part::Text, &data["text"], true),
            Some("refusal") => self.part(pos, idx, Part::Refusal, &data["refusal"], true),
            Some("summary_text") => self.part(pos, idx, Part::Summary, &data["text"], true),
            _ => Ok(()),
        }
    }

    fn consume(&mut self, v: &Value) -> Result<(), Outcome> {
        self.reply.usage.observe(v);
        let index = v["index"].as_u64().unwrap_or_default();
        let kind = v["type"].as_str().unwrap_or_default();
        match self.from {
            Chat => {
                let choice = &v["choices"][0];
                let d = &choice["delta"];
                if let Some(s) = d["content"].as_str() {
                    self.reply.text.push_str(s);
                }
                if let Some(s) = d["refusal"].as_str().filter(|s| !s.is_empty()) {
                    self.reply.refusal(s);
                }
                if let Some(s) = d["reasoning_content"].as_str() {
                    self.reply.summary.push_str(s);
                }
                if let Some(reason) = choice["finish_reason"].as_str() {
                    self.reply.reason = reason.into();
                }
                if let Some(tools) = d["tool_calls"].as_array() {
                    for (i, t) in tools.iter().enumerate() {
                        let c = self.call(t["index"].as_u64().unwrap_or(i as u64))?;
                        if let Some(id) = t["id"].as_str() {
                            c.id = id.into();
                        }
                        let f = &t["function"];
                        if let Some(name) = f["name"].as_str() {
                            c.name.push_str(name);
                        }
                        if let Some(args) = f["arguments"].as_str() {
                            c.arguments.push_str(args);
                        }
                    }
                }
            }
            Anthropic => match kind {
                "content_block_start" => {
                    let b = &v["content_block"];
                    match b["type"].as_str() {
                        Some("text") => self.reply.text.push_str(b["text"].as_str().unwrap_or("")),
                        Some("tool_use") => {
                            let c = self.call(index)?;
                            c.id = b["id"].as_str().ok_or(INVALID)?.into();
                            c.name = b["name"].as_str().ok_or(INVALID)?.into();
                            if b["input"].as_object().is_some_and(|m| !m.is_empty()) {
                                c.arguments = b["input"].to_string();
                            }
                        }
                        Some("thinking") => self
                            .reply
                            .summary
                            .push_str(b["thinking"].as_str().unwrap_or("")),
                        Some("redacted_thinking") => (),
                        _ => return Err(INVALID),
                    }
                }
                "content_block_delta" => {
                    let d = &v["delta"];
                    if let Some(t) = d["text"].as_str() {
                        self.reply.text.push_str(t);
                    }
                    if d["type"] == "thinking_delta"
                        && let Some(t) = d["thinking"].as_str()
                    {
                        self.reply.summary.push_str(t);
                    }
                    if let Some(arg) = d["partial_json"].as_str() {
                        self.call(index)?.arguments.push_str(arg);
                    }
                }
                "message_delta" => {
                    self.reply.reason = v["delta"]["stop_reason"].as_str().unwrap_or("").into()
                }
                _ => (),
            },
            Gemini => {
                let candidate = &v["candidates"][0];
                if v["promptFeedback"]["blockReason"].is_string() {
                    self.reply.reason = "SAFETY".into();
                }
                if let Some(reason) = candidate["finishReason"].as_str() {
                    self.reply.reason = reason.into();
                }
                if let Some(parts) = candidate["content"]["parts"].as_array() {
                    for p in parts {
                        if p["thought"] == true {
                            if let Some(t) = p["text"].as_str() {
                                self.reply.summary.push_str(t);
                            }
                            continue;
                        }
                        if let Some(s) = p["text"].as_str() {
                            self.reply.text.push_str(s);
                        } else if p["functionCall"].is_object() {
                            let f = &p["functionCall"];
                            let c = self.call(self.reply.calls.len() as u64)?;
                            if let Some(id) = f["id"].as_str() {
                                c.id = id.into();
                            }
                            c.name = f["name"].as_str().ok_or(INVALID)?.into();
                            if f["args"].is_object() {
                                c.arguments = f["args"].to_string();
                            }
                        } else {
                            return Err(INVALID);
                        }
                    }
                }
            }
            Responses => {
                let pos = v["output_index"].as_u64().unwrap_or(0);
                let idx = v["content_index"].as_u64().unwrap_or(0);
                let summary_idx = v["summary_index"].as_u64().unwrap_or(0);
                match kind {
                    "response.reasoning_summary_text.delta" => {
                        self.part(pos, summary_idx, Part::Summary, &v["delta"], false)?
                    }
                    "response.reasoning_summary_text.done" => {
                        self.part(pos, summary_idx, Part::Summary, &v["text"], true)?
                    }
                    "response.refusal.delta" => {
                        self.part(pos, idx, Part::Refusal, &v["delta"], false)?
                    }
                    "response.refusal.done" => {
                        self.part(pos, idx, Part::Refusal, &v["refusal"], true)?
                    }
                    "response.output_text.delta" => {
                        self.part(pos, idx, Part::Text, &v["delta"], false)?
                    }
                    "response.output_text.done" => {
                        self.part(pos, idx, Part::Text, &v["text"], true)?
                    }
                    "response.content_part.done" => self.part_snapshot(pos, idx, &v["part"])?,
                    "response.reasoning_summary_part.done" => {
                        self.part_snapshot(pos, summary_idx, &v["part"])?
                    }
                    "response.output_item.done"
                        if matches!(v["item"]["type"].as_str(), Some("message" | "reasoning")) =>
                    {
                        let key = if v["item"]["type"] == "reasoning" {
                            "summary"
                        } else {
                            "content"
                        };
                        for (i, part) in v["item"][key].as_array().into_iter().flatten().enumerate()
                        {
                            self.part_snapshot(pos, i as u64, part)?;
                        }
                    }
                    "response.output_item.added" | "response.output_item.done"
                        if v["item"]["type"] == "function_call" =>
                    {
                        let f = &v["item"];
                        let c = self.call(pos)?;
                        if let Some(id) = f["call_id"].as_str() {
                            c.id = id.into();
                        }
                        if let Some(name) = f["name"].as_str() {
                            c.name = name.into();
                        }
                        if let Some(args) = f["arguments"].as_str()
                            && !args.is_empty()
                        {
                            c.arguments = args.into();
                        }
                    }
                    "response.function_call_arguments.delta" => self
                        .call(pos)?
                        .arguments
                        .push_str(v["delta"].as_str().ok_or(INVALID)?),
                    "response.function_call_arguments.done" => {
                        self.call(pos)?.arguments = v["arguments"].as_str().ok_or(INVALID)?.into()
                    }
                    "response.completed" | "response.incomplete" => {
                        if kind == "response.incomplete" {
                            self.reply.reason = v["response"]["incomplete_details"]["reason"]
                                .as_str()
                                .unwrap_or("length")
                                .into();
                        }
                        if v["response"]["output"]
                            .as_array()
                            .is_some_and(|a| !a.is_empty())
                        {
                            let full = convert::decode(Responses, &v["response"])?;
                            // Some providers send the last bytes or tool arguments
                            // only in the terminal snapshot. Never emit a delta twice.
                            if full.text.starts_with(&self.reply.text) {
                                if self.reply.text.is_empty() {
                                    self.reply.refused = full.refused;
                                }
                                self.reply.text = full.text;
                            }
                            if full.summary.starts_with(&self.reply.summary) {
                                self.reply.summary = full.summary;
                            }
                            if full.calls.len() >= self.reply.calls.len() {
                                self.reply.calls = full.calls;
                            }
                        }
                    }
                    _ => (),
                }
            }
            _ => return Err(INVALID),
        }
        Ok(())
    }

    fn response(&mut self, out: &mut String, mut data: Value) {
        data["sequence_number"] = json!(self.seq);
        self.seq += 1;
        named(out, data);
    }

    fn chat(&self, delta: Value, reason: Value) -> Value {
        json!({"object":"chat.completion.chunk","id":self.reply.id,"model":self.model,
            "created":crate::now(),"choices":[{"index":0,"delta":delta,"finish_reason":reason}]})
    }

    fn open(&mut self, out: &mut String) {
        self.started = true;
        match self.to {
            Chat => chunk(
                out,
                self.chat(json!({"role":"assistant","content":""}), Value::Null),
            ),
            Anthropic => {
                let mut usage = self.reply.usage.render(Anthropic);
                usage["output_tokens"] = json!(0);
                named(
                    out,
                    json!({"type":"message_start","message":{"role":"assistant","type":"message","id":self.reply.id,
                    "model":self.model,"content":[],"usage":usage,"stop_reason":null,"stop_sequence":null}}),
                );
                if !self.reply.text.is_empty() {
                    named(
                        out,
                        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                    );
                }
            }
            Responses => {
                let r = json!({"object":"response","id":self.reply.id,"status":"in_progress","model":self.model,
                    "output":[],"created_at":crate::now()});
                self.response(out, json!({"type":"response.created","response":r}));
                self.response(out, json!({"type":"response.in_progress","response":r}));
                if !self.reply.text.is_empty() {
                    let id = format!("msg_{}", self.reply.id);
                    self.response(out,json!({"type":"response.output_item.added","output_index":0,
                        "item":{"id":id,"type":"message","role":"assistant","status":"in_progress","content":[]}}));
                    let part = if self.reply.refused {
                        json!({"type":"refusal","refusal":""})
                    } else {
                        json!({"type":"output_text","text":"","annotations":[]})
                    };
                    self.response(out,json!({"type":"response.content_part.added","output_index":0,"item_id":id,"content_index":0,
                        "part":part}));
                }
            }
            _ => (),
        }
    }

    fn delta(&mut self, out: &mut String, start: usize) {
        let text = &self.reply.text[start..];
        match self.to{
            Chat=>chunk(out,self.chat(json!({(if self.reply.refused{"refusal"}else{"content"}):text}),Value::Null)),
            Anthropic=>named(out,json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}})),
            Gemini=>chunk(out,json!({"modelVersion":self.model,"responseId":self.reply.id,
                "candidates":[{"index":0,"content":{"role":"model","parts":[{"text":text}]}}]})),
            Responses=>self.response(out,json!({"type":if self.reply.refused{"response.refusal.delta"}else{"response.output_text.delta"},"item_id":format!("msg_{}",self.reply.id),
                "output_index":0,"content_index":0,"delta":text})),
            _=>()
        }
    }

    fn close(&mut self, out: &mut String) -> Result<(), Outcome> {
        self.reply.validate()?;
        if !self.started {
            self.open(out);
        }
        let reason = self.reply.finish_reason(self.to);
        let usage = self.reply.usage.render(self.to);
        match self.to {
            Chat => {
                for (i, call) in self.reply.calls.iter().enumerate() {
                    let mut t = call.render(Chat)?;
                    t["index"] = json!(i);
                    chunk(out, self.chat(json!({"tool_calls":[t]}), Value::Null));
                }
                let mut end = self.chat(json!({}), json!(reason));
                if self.usage_chunk {
                    chunk(out, end);
                    let mut snapshot = self.chat(json!({}), Value::Null);
                    snapshot["choices"] = json!([]);
                    snapshot["usage"] = usage;
                    chunk(out, snapshot);
                } else {
                    end["usage"] = usage;
                    chunk(out, end);
                }
                out.push_str("data: [DONE]\n\n");
            }
            Anthropic => {
                let offset = usize::from(!self.reply.text.is_empty());
                if offset != 0 {
                    named(out, json!({"type":"content_block_stop","index":0}));
                }
                for (i, call) in self.reply.calls.iter().enumerate() {
                    let index = i + offset;
                    let t = call.render(Anthropic)?;
                    named(
                        out,
                        json!({"type":"content_block_start","index":index,
                        "content_block":{"type":"tool_use","id":call.id,"name":call.name,"input":{}}}),
                    );
                    named(
                        out,
                        json!({"type":"content_block_delta","index":index,
                        "delta":{"type":"input_json_delta","partial_json":t["input"].to_string()}}),
                    );
                    named(out, json!({"type":"content_block_stop","index":index}));
                }
                named(
                    out,
                    json!({"type":"message_delta","delta":{"stop_reason":reason,"stop_sequence":null},"usage":usage}),
                );
                named(out, json!({"type":"message_stop"}));
            }
            Gemini => {
                let mut end = self.reply.render(Gemini, &self.model)?;
                let parts = end["candidates"][0]["content"]["parts"]
                    .as_array_mut()
                    .ok_or(INVALID)?;
                parts.retain(|p| p.get("text").is_none());
                chunk(out, end);
            }
            Responses => {
                let full = self.reply.render(Responses, &self.model)?;
                let items = full["output"].as_array().ok_or(INVALID)?;
                for (i, item) in items.iter().enumerate() {
                    let id = &item["id"];
                    if item["type"] == "message" {
                        self.response(
                            out,
                            json!({"type":if self.reply.refused{"response.refusal.done"}else{"response.output_text.done"},"output_index":i,
                            "item_id":id,"content_index":0,(if self.reply.refused{"refusal"}else{"text"}):self.reply.text}),
                        );
                        self.response(
                            out,
                            json!({"type":"response.content_part.done","output_index":i,
                            "item_id":id,"content_index":0,"part":item["content"][0]}),
                        );
                    } else if item["type"] == "reasoning" {
                        self.response(
                            out,
                            json!({"type":"response.output_item.added","output_index":i,
                            "item":{"type":"reasoning","id":id,"summary":[]}}),
                        );
                        self.response(out,json!({"type":"response.reasoning_summary_part.added","output_index":i,"item_id":id,
                            "summary_index":0,"part":{"type":"summary_text","text":""}}));
                        self.response(
                            out,
                            json!({"type":"response.reasoning_summary_text.delta","output_index":i,
                            "item_id":id,"summary_index":0,"delta":self.reply.summary}),
                        );
                        self.response(
                            out,
                            json!({"type":"response.reasoning_summary_text.done","output_index":i,
                            "item_id":id,"summary_index":0,"text":self.reply.summary}),
                        );
                        self.response(
                            out,
                            json!({"type":"response.reasoning_summary_part.done","output_index":i,
                            "item_id":id,"summary_index":0,"part":item["summary"][0]}),
                        );
                    } else {
                        let mut partial = item.clone();
                        partial["arguments"] = json!("");
                        partial["status"] = json!("in_progress");
                        self.response(out,json!({"type":"response.output_item.added","output_index":i,"item":partial}));
                        self.response(out,json!({"type":"response.function_call_arguments.delta","output_index":i,"item_id":id,"delta":item["arguments"]}));
                        self.response(out,json!({"type":"response.function_call_arguments.done","output_index":i,"item_id":id,"arguments":item["arguments"],"name":item["name"]}));
                    }
                    self.response(
                        out,
                        json!({"type":"response.output_item.done","output_index":i,"item":item}),
                    );
                }
                self.response(out,json!({"type":if full["status"]=="completed"{"response.completed"}else{"response.incomplete"},"response":full}));
            }
            _ => return Err(INVALID),
        }
        Ok(())
    }
}
