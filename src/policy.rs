//! Per-group routing configuration with backward-compatible safe defaults.
use crate::ApiError;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Strategy {
    #[default]
    Priority,
    LowestCost,
    Adaptive,
    Weighted,
    StableFirst,
    Failover,
    Fastest,
    Balanced,
    Inherit,
}
impl Strategy {
    pub fn name(self) -> &'static str {
        match self {
            Self::Priority => "priority",
            Self::LowestCost => "lowest_cost",
            Self::Adaptive => "adaptive",
            Self::Weighted => "weighted",
            Self::StableFirst => "stable_first",
            Self::Failover => "failover",
            Self::Fastest => "fastest",
            Self::Balanced => "balanced",
            Self::Inherit => "inherit",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct Policy {
    pub strategy: Strategy,
    pub breaker_enabled: bool,
    pub failure_threshold: i64,
    pub cooldown_seconds: i64,
    pub recovery_threshold: i64,
    pub probe_enabled: bool,
    pub probe_interval_minutes: i64,
    #[serde(skip_serializing_if = "default_attempts")]
    pub max_attempts: usize,
    #[serde(skip_serializing_if = "zero")]
    pub same_site_retries: u64,
    #[serde(skip_serializing_if = "zero")]
    pub retry_delay_ms: u64,
    #[serde(skip_serializing_if = "zero")]
    pub sticky_seconds: u64,
    #[serde(skip_serializing_if = "zero")]
    pub queue_ms: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub probe_all_models: bool,
    #[serde(skip_serializing_if = "zero")]
    pub slow_ttft_ms: u64,
    #[serde(skip_serializing_if = "zero")]
    pub min_tps: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub prompt_cache_sticky: bool,
    #[serde(skip_serializing_if = "zero")]
    pub max_output_tokens: u64,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub model_fallbacks: BTreeMap<String, Vec<String>>,
}

fn zero(n: &u64) -> bool {
    *n == 0
}
fn default_attempts(n: &usize) -> bool {
    *n == 3
}
fn valid_model_token(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 512
        && !name.chars().any(|c| c.is_whitespace() || c.is_control())
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            strategy: Strategy::Priority,
            breaker_enabled: true,
            failure_threshold: 3,
            cooldown_seconds: 60,
            recovery_threshold: 1,
            probe_enabled: false,
            probe_interval_minutes: 5,
            max_attempts: 3,
            same_site_retries: 0,
            retry_delay_ms: 0,
            sticky_seconds: 0,
            queue_ms: 0,
            probe_all_models: false,
            slow_ttft_ms: 0,
            min_tps: 0,
            prompt_cache_sticky: false,
            max_output_tokens: 0,
            model_fallbacks: BTreeMap::new(),
        }
    }
}
impl Policy {
    pub fn decode(s: &str) -> Result<Self, ApiError> {
        let p: Self = serde_json::from_str(s).map_err(|_| ApiError::internal())?;
        p.validate()?;
        Ok(p)
    }
    pub fn effective_sticky_seconds(&self) -> u64 {
        if self.sticky_seconds > 0 {
            self.sticky_seconds
        } else if self.prompt_cache_sticky {
            300
        } else {
            0
        }
    }
    pub fn fallback_models<'a>(&'a self, model: &str) -> Vec<&'a str> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        seen.insert(model);
        for key in [model, "*"] {
            if let Some(list) = self.model_fallbacks.get(key) {
                for target in list {
                    if seen.insert(target.as_str()) {
                        out.push(target.as_str());
                    }
                }
            }
        }
        out
    }
    pub fn validate(&self) -> Result<(), ApiError> {
        if !(1..=1440).contains(&self.probe_interval_minutes) {
            return Err(ApiError::bad("Probe interval must be 1-1440 minutes"));
        }
        if !(1..=50).contains(&self.failure_threshold)
            || !(1..=10).contains(&self.recovery_threshold)
        {
            return Err(ApiError::bad(
                "Failure threshold must be 1-50 and recovery threshold 1-10",
            ));
        }
        if !(10..=86400).contains(&self.cooldown_seconds) {
            return Err(ApiError::bad("Cooldown must be 10-86400 seconds"));
        }
        if !(1..=12).contains(&self.max_attempts)
            || self.same_site_retries > 3
            || self.retry_delay_ms > 5000
            || self.queue_ms > 30000
            || self.sticky_seconds > 86400
        {
            return Err(ApiError::bad(
                "Invalid attempt, delay, queue or affinity bounds",
            ));
        }
        if self.slow_ttft_ms > 60_000
            || self.min_tps > 1_000
            || self.max_output_tokens > 2_000_000
        {
            return Err(ApiError::bad(
                "Invalid slow threshold or max_output_tokens bounds",
            ));
        }
        if self.model_fallbacks.len() > 64 {
            return Err(ApiError::bad("At most 64 model fallback rules per group"));
        }
        for (source, targets) in &self.model_fallbacks {
            if (source != "*" && !valid_model_token(source))
                || targets.is_empty()
                || targets.len() > 8
            {
                return Err(ApiError::bad("Invalid model fallback rule"));
            }
            let mut seen = HashSet::new();
            for target in targets {
                if !valid_model_token(target)
                    || target == "*"
                    || target == source
                    || !seen.insert(target.as_str())
                {
                    return Err(ApiError::bad("Invalid or duplicate model fallback target"));
                }
            }
        }
        Ok(())
    }
}
