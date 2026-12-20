//! Measure visible answer text on the provider wire. Timestamps belong to the
//! network chunk completing each SSE event, not individual parser iterations.
//! No prompt, answer or credential is retained.
use crate::catalog::AttemptMetrics;
use serde_json::Value;
use tokio::time::{Duration, Instant};

#[derive(Clone, Copy, Default)]
pub(super) struct Timing {
    first: Option<Instant>,
    last: Option<Instant>,
    mixed: bool,
    // A provider may send provisional counters before generating more text.
    awaiting_count: bool,
    // Realtime sessions can open long before the first response.create.
    generation: Option<Instant>,
}

fn visible(text: &Value) -> bool {
    text.as_str().is_some_and(|s| !s.trim().is_empty())
}

impl Timing {
    pub fn realtime_start(&mut self) {
        *self = Self {
            generation: Some(Instant::now()),
            ..Self::default()
        };
    }

    pub fn observe(&mut self, event: &Value, received: Instant) {
        let mut text = false;
        if let Some(choices) = event.get("choices").and_then(Value::as_array) {
            self.mixed |= choices.len() > 1;
            for choice in choices {
                let delta = &choice["delta"];
                self.mixed |= choice["index"].as_u64().is_some_and(|i| i > 0)
                    || delta["tool_calls"]
                        .as_array()
                        .is_some_and(|a| !a.is_empty())
                    || delta["function_call"].is_object()
                    || delta["audio"].is_object()
                    || visible(&delta["reasoning_content"])
                    || visible(&delta["reasoning"]);
                text |= visible(&delta["content"])
                    || visible(&choice["text"])
                    || visible(&delta["refusal"]);
            }
        }
        if let Some(candidates) = event.get("candidates").and_then(Value::as_array) {
            self.mixed |= candidates.len() > 1;
            for candidate in candidates {
                self.mixed |= candidate["index"].as_u64().is_some_and(|idx| idx > 0);
                for part in candidate["content"]["parts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                {
                    if part["thought"] == true
                        || part["functionCall"].is_object()
                        || part["inlineData"].is_object()
                        || part["inline_data"].is_object()
                        || part["function_call"].is_object()
                    {
                        self.mixed = true;
                    } else {
                        text |= visible(&part["text"]);
                    }
                }
            }
        }
        match event.get("type").and_then(Value::as_str) {
            Some("content_block_start") => {
                let block = &event["content_block"];
                if block["type"] == "text" {
                    text |= visible(&block["text"])
                } else {
                    self.mixed = true;
                }
            }
            Some("content_block_delta") => {
                let delta = &event["delta"];
                match delta["type"].as_str() {
                    Some("text_delta") | None => text |= visible(&delta["text"]),
                    Some("thinking_delta" | "input_json_delta" | "signature_delta") => {
                        self.mixed = true
                    }
                    _ => (),
                }
            }
            Some(
                "response.output_text.delta" | "response.text.delta" | "response.refusal.delta",
            ) => {
                text |= visible(&event["delta"]);
            }
            Some("response.output_item.added" | "response.output_item.done") => {
                self.mixed |= event["item"]["type"]
                    .as_str()
                    .is_some_and(|s| s != "message");
            }
            Some(
                "response.reasoning_summary_text.delta"
                | "response.reasoning_text.delta"
                | "response.function_call_arguments.delta"
                | "response.audio.delta"
                | "response.output_audio.delta",
            ) => self.mixed = true,
            Some("response.done") => {
                self.mixed |= matches!(
                    event["response"]["status"].as_str(),
                    Some("cancelled" | "incomplete" | "failed")
                );
            }
            _ => (),
        }
        if text {
            self.first.get_or_insert(received);
            self.last = Some(received);
            self.awaiting_count = true;
        }
        // Usage for reasoning models can include undisclosed thought tokens.
        // Such totals do not measure just the visible answer's generation rate.
        if let Some(usage) = event
            .get("usage")
            .or_else(|| event.get("response")?.get("usage"))
        {
            if usage["completion_tokens"].is_u64() || usage["output_tokens"].is_u64() {
                self.awaiting_count = false;
            }
            for details in [
                "output_tokens_details",
                "completion_tokens_details",
                "output_token_details",
            ] {
                self.mixed |= usage[details]["reasoning_tokens"]
                    .as_u64()
                    .is_some_and(|n| n > 0)
                    || usage[details]["audio_tokens"]
                        .as_u64()
                        .is_some_and(|n| n > 0);
            }
        }
        if let Some(usage) = event
            .get("usageMetadata")
            .or_else(|| event.get("usage_metadata"))
        {
            if usage["candidatesTokenCount"].is_u64() || usage["candidates_token_count"].is_u64() {
                self.awaiting_count = false;
            }
            self.mixed |= usage["thoughtsTokenCount"]
                .as_u64()
                .or_else(|| usage["thoughts_token_count"].as_u64())
                .is_some_and(|n| n > 0);
        }
    }

    pub fn finish(self, start: Instant, ok: bool, tokens: Option<i64>) -> AttemptMetrics {
        let ttft_ms = self.first.map(|first| {
            first
                .saturating_duration_since(self.generation.unwrap_or(start))
                .as_millis()
                .min(i64::MAX as u128) as i64
        });
        let output_tokens = tokens.filter(|_| ok && !self.awaiting_count);
        let output_tps = output_tokens
            .filter(|&n| n > 1 && !self.mixed)
            .and_then(|n| {
                let span = self.last?.checked_duration_since(self.first?)?;
                (span >= Duration::from_millis(1)).then(|| (n - 1) as f64 / span.as_secs_f64())
            });
        AttemptMetrics {
            ttft_ms,
            output_tps,
            output_tokens,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn visible_deltas_mark_first_and_last_across_wires() {
        let base = Instant::now();
        for delta in [
            json!({"choices":[{"delta":{"content":"你"}}]}),
            json!({"choices":[{"text":"a"}]}),
            json!({"type":"response.output_text.delta","delta":"b"}),
            json!({"type":"response.text.delta","delta":"c"}),
            json!({"type":"content_block_start","content_block":{"type":"text","text":"d"}}),
            json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"e"}}),
            json!({"candidates":[{"content":{"parts":[{"text":"f"}]}}]}),
        ] {
            let mut timer = Timing::default();
            for empty in [
                json!({"choices":[{"delta":{"role":"assistant","content":""}}]}),
                json!({"type":"response.created","response":{}}),
                json!({"type":"content_block_delta","delta":{"type":"text_delta","text":" \n "}}),
                json!({"type":"content_block_start","content_block":{"type":"text","text":""}}),
                json!({"candidates":[{"content":{"parts":[]}}]}),
            ] {
                timer.observe(&empty, base);
            }
            timer.observe(&delta, base + Duration::from_millis(47));
            timer.observe(&delta, base + Duration::from_millis(247));
            timer.observe(
                &json!({"type":"response.output_text.done","text":"snapshot"}),
                base + Duration::from_millis(800),
            );
            timer.observe(
                &json!({"usage":{"completion_tokens":11}}),
                base + Duration::from_secs(1),
            );
            let result = timer.finish(base, true, Some(11));
            assert_eq!(result.ttft_ms, Some(47), "{delta}");
            assert_eq!(result.output_tps, Some(50.0));
            assert_eq!(result.output_tokens, Some(11));
        }
    }
    #[test]
    fn no_sample_for_tools_hidden_thoughts_mixed_counters_or_coalesced_frames() {
        let base = Instant::now();
        let text = json!({"choices":[{"delta":{"content":"ok"}}]});
        let mut timer = Timing::default();
        timer.observe(&text, base);
        timer.observe(&json!({"usage":{"completion_tokens":8}}), base);
        assert_eq!(timer.finish(base, true, Some(8)).ttft_ms, Some(0));
        assert!(timer.finish(base, true, Some(8)).output_tps.is_none());
        timer.observe(&text, base);
        timer.observe(&json!({"usage":{"completion_tokens":8}}), base);
        assert!(timer.finish(base, true, Some(8)).output_tps.is_none());
        timer.observe(&text, base + Duration::from_millis(2));
        assert!(timer.finish(base, true, Some(8)).output_tokens.is_none());
        timer.observe(
            &json!({"usage":{"completion_tokens":8}}),
            base + Duration::from_millis(3),
        );
        for tokens in [None, Some(0), Some(1)] {
            assert!(timer.finish(base, true, tokens).output_tps.is_none());
        }
        let cancelled = timer.finish(base, false, Some(8));
        assert_eq!(cancelled.ttft_ms, Some(0));
        assert!(cancelled.output_tps.is_none() && cancelled.output_tokens.is_none());
        for extra in [
            json!({"choices":[{"delta":{"tool_calls":[{"id":"local"}]}}]}),
            json!({"choices":[{"delta":{"reasoning_content":"private"}}]}),
            json!({"candidates":[{"content":{"parts":[{"thought":true,"text":"reasoning"}]}}]}),
            json!({"candidates":[{"content":{"parts":[{"inlineData":{"data":"ignored"}}]}}]}),
            json!({"type":"response.function_call_arguments.delta","delta":"{}"}),
            json!({"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"reasoning"}}),
            json!({"type":"response.completed","response":{"usage":{"output_tokens_details":{"reasoning_tokens":1}}}}),
            json!({"usageMetadata":{"thoughtsTokenCount":2}}),
        ] {
            let mut mixed = Timing::default();
            mixed.observe(&extra, base);
            assert!(mixed.finish(base, true, Some(8)).ttft_ms.is_none());
            mixed.observe(&text, base + Duration::from_millis(20));
            mixed.observe(&text, base + Duration::from_millis(100));
            mixed.observe(
                &json!({"usage":{"completion_tokens":8}}),
                base + Duration::from_millis(250),
            );
            let sample = mixed.finish(base, true, Some(8));
            assert_eq!(sample.ttft_ms, Some(20));
            assert!(sample.output_tps.is_none(), "{extra}");
        }
    }
}
