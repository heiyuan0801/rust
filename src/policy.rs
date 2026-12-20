//! Per-group routing configuration with backward-compatible safe defaults.
use crate::ApiError;
use serde::{Deserialize, Serialize};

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
            Self::Inherit => "inherit",
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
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
}

fn zero(n: &u64) -> bool {
    *n == 0
}
fn default_attempts(n: &usize) -> bool {
    *n == 3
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
        }
    }
}
impl Policy {
    pub fn decode(s: &str) -> Result<Self, ApiError> {
        let p: Self = serde_json::from_str(s).map_err(|_| ApiError::internal())?;
        p.validate()?;
        Ok(p)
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
        Ok(())
    }
}
