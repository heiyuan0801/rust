//! Normalize cumulative provider snapshots. Never add a stream's final usage
//! to a previous snapshot. Only the numeric counters outlive an event.
use serde::Deserialize;
use serde_json::Value;

// For unconverted JSON, skip large binary/image fields and response text.
// Keep both common envelope shapes. Already parsed events take the Value path.
#[derive(Deserialize)]
struct UsageFields {
    #[serde(rename = "type")]
    kind: Option<String>,
    usage: Option<Value>,
    #[serde(rename = "usageMetadata", alias = "usage_metadata")]
    metadata: Option<Value>,
    response: Option<Box<UsageFields>>,
    message: Option<Box<UsageFields>>,
}

const MAX_TOKENS: i64 = 10_000_000_000;

#[derive(Default, Debug, Clone, Copy)]
pub(super) struct Usage {
    pub(super) input: Option<i64>,
    pub(super) output: Option<i64>,
    pub(super) read: Option<i64>,
    pub(super) write: Option<i64>,
    total: Option<i64>,
}

fn number(value: &Value, names: &[&str]) -> Option<i64> {
    names.iter().find_map(|key| {
        value
            .get(key)?
            .as_i64()
            .filter(|v| (0..=MAX_TOKENS).contains(v))
    })
}

impl Usage {
    pub(super) fn verified(input: i64, output: i64, read: i64, write: i64) -> Option<Self> {
        [input, output, read, write]
            .iter()
            .all(|n| (0..=MAX_TOKENS).contains(n))
            .then_some(Self {
                input: Some(input),
                output: Some(output),
                read: Some(read),
                write: Some(write),
                total: None,
            })
    }

    pub(super) fn total(&self) -> Option<i64> {
        let split = self
            .input
            .zip(self.output)
            .map(|(i, o)| i + o + self.read.unwrap_or(0) + self.write.unwrap_or(0));
        self.total.into_iter().chain(split).max()
    }

    pub(super) fn observe(&mut self, bytes: &[u8]) {
        let bytes = bytes.trim_ascii();
        let sse;
        let raw = match bytes.first() {
            Some(b'[' | b'{') => bytes,
            _ => {
                sse = bytes
                    .split(|b| matches!(b, b'\n' | b'\r'))
                    .filter_map(|line| line.trim_ascii().strip_prefix(b"data:"))
                    .collect::<Vec<_>>()
                    .join(&b'\n');
                &sse
            }
        };
        if raw.first() == Some(&b'{')
            && let Ok(v) = serde_json::from_slice::<UsageFields>(raw)
        {
            let envelope = v.response.as_deref().or(v.message.as_deref()).unwrap_or(&v);
            self.counters(
                v.kind.as_deref(),
                envelope.usage.as_ref().or(v.usage.as_ref()),
                envelope.metadata.as_ref().or(v.metadata.as_ref()),
            );
        } else if let Ok(value) = serde_json::from_slice::<Value>(raw) {
            self.observe_event(&value);
        }
    }

    pub(super) fn observe_event(&mut self, value: &Value) {
        if let Some(items) = value.as_array() {
            for item in items {
                self.event(item);
            }
        } else {
            self.event(value);
        }
    }

    fn update_total(&mut self, total: Option<i64>) {
        self.total = total.or(self.total);
        // Embeddings often omit the zero completion count. Infer it only if
        // the provider explicitly says the total equals the complete input.
        if self.output.is_none()
            && self.input.is_some_and(|input| {
                Some(input + self.read.unwrap_or(0) + self.write.unwrap_or(0)) == total
            })
        {
            self.output = Some(0);
        }
    }

    pub(super) fn event(&mut self, v: &Value) {
        let envelope = v.get("response").or_else(|| v.get("message")).unwrap_or(v);
        let metadata = envelope
            .get("usageMetadata")
            .or_else(|| v.get("usageMetadata"))
            .or_else(|| envelope.get("usage_metadata"));
        let usage = envelope.get("usage").or_else(|| v.get("usage"));
        self.counters(v.get("type").and_then(Value::as_str), usage, metadata);
    }

    fn counters(&mut self, kind: Option<&str>, usage: Option<&Value>, metadata: Option<&Value>) {
        if let Some(m) = metadata {
            let read = number(
                m,
                &["cachedContentTokenCount", "cached_content_token_count"],
            )
            .unwrap_or(0);
            if let Some(n) = number(m, &["promptTokenCount", "prompt_token_count"]) {
                self.read = Some(read.min(n));
                self.write = Some(0);
                self.input = Some(
                    (n - read).max(0)
                        + number(
                            m,
                            &["toolUsePromptTokenCount", "tool_use_prompt_token_count"],
                        )
                        .unwrap_or(0),
                );
            }
            let candidates = number(m, &["candidatesTokenCount", "candidates_token_count"]);
            let thoughts = number(m, &["thoughtsTokenCount", "thoughts_token_count"]);
            if candidates.is_some() || thoughts.is_some() {
                self.output = Some(candidates.unwrap_or(0) + thoughts.unwrap_or(0));
            }
            self.update_total(number(m, &["totalTokenCount", "total_token_count"]));
            return;
        }
        let Some(u) = usage.filter(|u| u.is_object()) else {
            return;
        };
        let details = u
            .get("input_tokens_details")
            .or_else(|| u.get("prompt_tokens_details"))
            .or_else(|| u.get("input_token_details"))
            .unwrap_or(&Value::Null);
        let read = number(u, &["cache_read_input_tokens", "cached_tokens"])
            .or_else(|| number(details, &["cached_tokens", "cache_read_tokens"]));
        let write = number(u, &["cache_creation_input_tokens"])
            .or_else(|| number(details, &["cache_creation_tokens", "cache_write_tokens"]))
            .or_else(|| {
                let cache = u.get("cache_creation")?;
                let a = number(cache, &["ephemeral_5m_input_tokens"]);
                let b = number(cache, &["ephemeral_1h_input_tokens"]);
                (a.is_some() || b.is_some()).then(|| a.unwrap_or(0) + b.unwrap_or(0))
            });
        if let Some(input) = number(u, &["input_tokens", "prompt_tokens"]) {
            // Anthropic reports *uncached* input separately. OpenAI prompt and
            // Responses input include the details that we bill at cache prices.
            let separate = u.get("cache_read_input_tokens").is_some()
                || u.get("cache_creation_input_tokens").is_some()
                || u.get("cache_creation").is_some()
                || matches!(kind, Some("message_start" | "message_delta" | "message"));
            let r = read.or(self.read).unwrap_or_default();
            let w = write.or(self.write).unwrap_or_default();
            self.read = Some(if separate { r } else { r.min(input) });
            self.write = Some(if separate {
                w
            } else {
                w.min((input - r).max(0))
            });
            self.input = Some(if separate {
                input
            } else {
                (input - r - w).max(0)
            });
        }
        self.output = number(u, &["output_tokens", "completion_tokens"]).or(self.output);
        self.update_total(number(u, &["total_tokens"]));
    }
}
