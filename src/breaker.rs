//! Process-local health shared by live traffic and probes. All times are Unix
//! seconds supplied by the caller. A lease never holds the map lock across I/O.
use crate::Policy;
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard},
};

const TARGET_LIMIT: usize = 4096;
const MODEL_LIMIT: usize = 1024;

#[derive(Clone, Debug, Hash, Eq, PartialEq)]
pub(crate) struct Target {
    pub group_id: i64,
    pub upstream_id: i64,
    pub model: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub(crate) struct Health {
    pub state: String,
    pub failures: i64,
    pub successes: i64,
    pub last_checked_at: Option<i64>,
    pub retry_at: Option<i64>,
    pub latency_ms: i64,
    pub reason: String,
    pub busy: bool,
}

// The router reads this once per station and per key. Avoid allocating the
// full diagnostic strings or holding the registry lock across ranking.
#[derive(Clone, Copy)]
pub(crate) struct RoutingHealth {
    pub state: &'static str,
    retry_at: Option<i64>,
    busy: bool,
    pub degraded: bool,
}
impl RoutingHealth {
    pub fn blocked(self) -> bool {
        self.retry_at.is_some() || self.busy
    }
    const UNKNOWN: Self = Self {
        state: "unknown",
        retry_at: None,
        busy: false,
        degraded: false,
    };
}

#[derive(Default)]
pub(crate) struct Breakers(Mutex<Registry>);

#[derive(Default)]
struct Registry {
    entries: HashMap<Target, Entry>,
    sequence: u64,
}

struct Entry {
    last_used: u64,
    generation: Arc<Target>,
    // Keep the deadline through half-open until recovery. Snapshots expose
    // retry_at only during cooldown and compute state and busy on demand.
    health: Health,
}

// The entry and its live attempts are the only owners of this generation.
// Opening rotates it, so an old completion cannot modify a subsequent trial.
// Dropping an unfinished trial releases its reservation automatically.
#[derive(Debug)]
pub(crate) struct Lease {
    generation: Option<Arc<Target>>,
    policy: Policy,
}

fn fixed_cooldown(reason: &str) -> Option<i64> {
    match reason {
        "rate_limited" => Some(20),
        "upstream_auth" => Some(60),
        _ => None,
    }
}

// Only short outcome codes may reach the management API.
fn reason_code(reason: &str) -> &str {
    if reason.len() <= 48
        && reason
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_lowercase)
        && reason
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
    {
        reason
    } else {
        "unknown"
    }
}

impl Entry {
    fn in_flight(&self) -> bool {
        Arc::strong_count(&self.generation) > 1
    }

    fn deadline(&self, p: &Policy, now: i64) -> Option<i64> {
        self.health.retry_at.filter(|&until| {
            p.breaker_enabled || (now < until && fixed_cooldown(&self.health.reason).is_some())
        })
    }

    fn routing_health(&self, p: &Policy, now: i64) -> RoutingHealth {
        let deadline = self.deadline(p, now);
        let state = match deadline {
            Some(until) if now < until => "open",
            Some(_) => "half_open",
            None if self.health.last_checked_at.is_none() => "unknown",
            None if self.health.failures > 0 => "degraded",
            None => "healthy",
        };
        RoutingHealth {
            state,
            retry_at: deadline.filter(|&until| now < until),
            busy: deadline.is_some() && self.in_flight(),
            degraded: state == "degraded"
                && self
                    .health
                    .last_checked_at
                    .is_some_and(|t| now - t < p.cooldown_seconds),
        }
    }

    fn restart(&mut self, retry_at: Option<i64>) {
        self.generation = Arc::new((*self.generation).clone());
        self.health.retry_at = retry_at;
    }
}

impl Registry {
    fn get_or_insert(&mut self, target: &Target, now: i64) -> Option<&mut Entry> {
        if target.model.len() > MODEL_LIMIT {
            return None;
        }
        if !self.entries.contains_key(target) {
            if self.entries.len() >= TARGET_LIMIT {
                // Never evict a live trial or shorten another target's cooldown.
                let oldest = self
                    .entries
                    .iter()
                    .filter(|(_, e)| !e.in_flight() && e.health.retry_at.is_none_or(|t| t <= now))
                    .min_by_key(|(_, e)| e.last_used)
                    .map(|(key, _)| key.clone())?;
                self.entries.remove(&oldest);
            }
            self.entries.insert(
                target.clone(),
                Entry {
                    last_used: 0,
                    generation: Arc::new(target.clone()),
                    health: Health::default(),
                },
            );
        }
        self.sequence = self.sequence.wrapping_add(1);
        let entry = self.entries.get_mut(target)?;
        entry.last_used = self.sequence;
        Some(entry)
    }
}

impl Breakers {
    fn lock(&self) -> MutexGuard<'_, Registry> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn routing_health(&self, t: &Target, p: &Policy, now: i64) -> RoutingHealth {
        self.lock()
            .entries
            .get(t)
            .map_or(RoutingHealth::UNKNOWN, |e| e.routing_health(p, now))
    }

    pub(crate) fn snapshot(&self, t: &Target, p: &Policy, now: i64) -> Health {
        let registry = self.lock();
        let entry = registry.entries.get(t);
        let status = entry.map_or(RoutingHealth::UNKNOWN, |e| e.routing_health(p, now));
        Health {
            state: status.state.into(),
            retry_at: status.retry_at,
            busy: status.busy,
            ..entry.map(|e| e.health.clone()).unwrap_or_default()
        }
    }

    pub(crate) fn begin(&self, t: &Target, p: &Policy, now: i64) -> Option<Lease> {
        let mut registry = self.lock();
        let Some(entry) = registry.get_or_insert(t, now) else {
            // A full registry must not deny traffic to otherwise valid targets.
            return Some(Lease {
                generation: None,
                policy: p.clone(),
            });
        };
        if let Some(until) = entry.deadline(p, now) {
            if now < until || entry.in_flight() {
                return None;
            }
        } else if entry.health.retry_at.is_some() {
            // Breaker disabled. Ignore prior trials and admit normal concurrency.
            entry.restart(None);
        }
        Some(Lease {
            generation: Some(entry.generation.clone()),
            policy: p.clone(),
        })
    }

    pub(crate) fn finish(
        &self,
        lease: Lease,
        reason: &str,
        latency_ms: u64,
        now: i64,
    ) -> Option<&'static str> {
        if matches!(reason, "cancelled" | "client_error" | "ignored") {
            return None;
        }
        let generation = lease.generation?;
        let mut registry = self.lock();
        let entry = registry.entries.get_mut(generation.as_ref())?;
        if !Arc::ptr_eq(&generation, &entry.generation) {
            return None;
        }
        drop(generation);
        let p = lease.policy;
        let health = &mut entry.health;
        health.reason = reason_code(reason).to_owned();
        health.last_checked_at = Some(now);
        health.latency_ms = i64::try_from(latency_ms).unwrap_or(i64::MAX);
        if reason == "ok" {
            health.failures = 0;
            health.successes = health.successes.saturating_add(1);
            if health.retry_at.is_some() && health.successes >= p.recovery_threshold {
                health.retry_at = None;
                return Some("recovered");
            }
            return None;
        }
        health.successes = 0;
        health.failures = health.failures.saturating_add(1);
        let trip = p.breaker_enabled
            && (health.retry_at.is_some() || health.failures >= p.failure_threshold);
        let cooldown = fixed_cooldown(reason).or(trip.then_some(p.cooldown_seconds))?;
        entry.restart(Some(now.saturating_add(cooldown)));
        Some("opened")
    }

    pub(crate) fn reset(&self, t: &Target) {
        self.lock().entries.remove(t);
    }

    pub(crate) fn forget_group(&self, id: i64) {
        self.lock().entries.retain(|t, _| t.group_id != id);
    }

    pub(crate) fn forget_upstream(&self, id: i64) {
        self.lock().entries.retain(|t, _| t.upstream_id != id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Barrier, thread};

    fn target() -> Target {
        Target {
            group_id: 1,
            upstream_id: 2,
            model: "m".into(),
        }
    }

    fn policy() -> Policy {
        Policy {
            breaker_enabled: true,
            failure_threshold: 1,
            cooldown_seconds: 10,
            recovery_threshold: 1,
            ..Policy::default()
        }
    }

    fn complete(
        b: &Breakers,
        t: &Target,
        p: &Policy,
        now: i64,
        reason: &str,
    ) -> Option<&'static str> {
        b.finish(b.begin(t, p, now).unwrap(), reason, 42, now)
    }

    #[test]
    fn consecutive_failures_and_successes_drive_transitions() {
        let (b, t) = (Breakers::default(), target());
        let p = Policy {
            failure_threshold: 2,
            recovery_threshold: 2,
            ..policy()
        };
        assert_eq!(b.snapshot(&t, &p, 100).state, "unknown");
        assert_eq!(complete(&b, &t, &p, 100, "upstream_error"), None);
        assert_eq!(b.snapshot(&t, &p, 100).state, "degraded");
        assert_eq!(complete(&b, &t, &p, 101, "ok"), None);
        assert_eq!(b.snapshot(&t, &p, 101).state, "healthy");
        assert_eq!(complete(&b, &t, &p, 102, "upstream_error"), None);
        let attempt = b.begin(&t, &p, 103).unwrap();
        assert_eq!(b.finish(attempt, "timeout", 2000, 105), Some("opened"));
        let h = b.snapshot(&t, &p, 105);
        assert_eq!(h.state, "open");
        assert_eq!((h.failures, h.successes, h.latency_ms), (2, 0, 2000));
        assert_eq!((h.last_checked_at, h.retry_at), (Some(105), Some(115)));
        assert!(b.begin(&t, &p, 114).is_none());
        assert_eq!(complete(&b, &t, &p, 115, "ok"), None);
        let h = b.snapshot(&t, &p, 115);
        assert_eq!(h.state, "half_open");
        assert_eq!((h.failures, h.successes, h.retry_at), (0, 1, None));
        assert!(!h.busy);
        assert_eq!(complete(&b, &t, &p, 116, "timeout"), Some("opened"));
        assert_eq!(b.snapshot(&t, &p, 116).retry_at, Some(126));
        assert_eq!(complete(&b, &t, &p, 126, "ok"), None);
        assert_eq!(complete(&b, &t, &p, 127, "ok"), Some("recovered"));
        assert_eq!(b.snapshot(&t, &p, 127).state, "healthy");
        assert_eq!(complete(&b, &t, &p, 128, "ok"), None);
    }

    #[test]
    fn simultaneous_requests_share_one_trial_and_ignore_pre_open_completions() {
        let (b, t, p) = (Breakers::default(), target(), policy());
        let old_ok = b.begin(&t, &p, 100).unwrap();
        let old_failure = b.begin(&t, &p, 100).unwrap();
        complete(&b, &t, &p, 100, "timeout");
        let start = Barrier::new(16);
        let mut trials = thread::scope(|scope| {
            let handles: Vec<_> = (0..16)
                .map(|_| {
                    scope.spawn(|| {
                        start.wait();
                        b.begin(&t, &p, 110)
                    })
                })
                .collect();
            handles
                .into_iter()
                .filter_map(|handle| handle.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(trials.len(), 1);
        assert_eq!(b.finish(old_ok, "ok", 1, 110), None);
        assert!(b.snapshot(&t, &p, 110).busy);
        assert!(b.begin(&t, &p, 110).is_none());
        assert_eq!(
            b.finish(trials.pop().unwrap(), "ok", 20, 111),
            Some("recovered")
        );
        assert_eq!(b.finish(old_failure, "timeout", 2, 112), None);
        assert_eq!(b.snapshot(&t, &p, 112).state, "healthy");
    }

    #[test]
    fn ignored_and_dropped_trials_leave_health_unchanged() {
        let (b, t, p) = (Breakers::default(), target(), policy());
        complete(&b, &t, &p, 100, "timeout");
        drop(b.begin(&t, &p, 110).unwrap());
        for reason in ["cancelled", "client_error", "ignored"] {
            assert_eq!(complete(&b, &t, &p, 110, reason), None);
            let h = b.snapshot(&t, &p, 110);
            assert_eq!(h.state, "half_open");
            assert!(!h.busy);
            assert_eq!(
                (h.failures, h.successes, h.last_checked_at),
                (1, 0, Some(100))
            );
            assert_eq!(h.reason, "timeout");
        }
        assert_eq!(complete(&b, &t, &p, 110, "ok"), Some("recovered"));
    }

    #[test]
    fn fixed_cooldowns_apply_even_with_breaker_disabled() {
        for (reason, seconds) in [("rate_limited", 20), ("upstream_auth", 60)] {
            for enabled in [true, false] {
                let (b, t) = (Breakers::default(), target());
                let p = Policy {
                    breaker_enabled: enabled,
                    failure_threshold: 5,
                    ..policy()
                };
                assert_eq!(complete(&b, &t, &p, 100, reason), Some("opened"));
                let retry = 100 + seconds;
                assert_eq!(b.snapshot(&t, &p, 100).retry_at, Some(retry));
                assert!(b.begin(&t, &p, retry - 1).is_none());
                let attempt = b.begin(&t, &p, retry).unwrap();
                assert_eq!(b.begin(&t, &p, retry).is_none(), enabled);
                assert_eq!(
                    b.finish(attempt, "ok", 10, retry),
                    enabled.then_some("recovered")
                );
            }
        }
        let (b, t, p) = (Breakers::default(), target(), policy());
        complete(&b, &t, &p, 100, "timeout");
        let off = Policy {
            breaker_enabled: false,
            ..p
        };
        assert_eq!(b.snapshot(&t, &off, 100).state, "degraded");
        assert_eq!(complete(&b, &t, &off, 100, "timeout"), None);
        assert_eq!(b.snapshot(&t, &off, 100).retry_at, None);
    }

    #[test]
    fn reset_and_forget_invalidate_only_matching_targets() {
        let (b, t, p) = (Breakers::default(), target(), policy());
        let other_model = Target {
            model: "other".into(),
            ..t.clone()
        };
        let other_group = Target {
            group_id: 3,
            ..t.clone()
        };
        let other_upstream = Target {
            upstream_id: 4,
            ..t.clone()
        };
        for item in [&t, &other_model, &other_group, &other_upstream] {
            assert_eq!(complete(&b, item, &p, 100, "timeout"), Some("opened"));
        }
        let stale = b.begin(&t, &p, 110).unwrap();
        b.reset(&t);
        assert_eq!(b.snapshot(&t, &p, 110).state, "unknown");
        complete(&b, &t, &p, 110, "ok");
        assert_eq!(b.finish(stale, "timeout", 1, 111), None);
        assert_eq!(b.snapshot(&t, &p, 111).state, "healthy");
        assert_eq!(b.snapshot(&other_model, &p, 111).state, "half_open");
        let stale = b.begin(&other_group, &p, 111).unwrap();
        b.forget_upstream(t.upstream_id);
        assert_eq!(b.finish(stale, "ok", 1, 112), None);
        for item in [&t, &other_group, &other_model] {
            assert_eq!(b.snapshot(item, &p, 112).state, "unknown");
        }
        assert_eq!(b.snapshot(&other_upstream, &p, 112).state, "half_open");
        b.forget_group(t.group_id);
        assert_eq!(b.snapshot(&other_upstream, &p, 112).state, "unknown");
    }

    #[test]
    fn bounds_memory_without_eviction_of_trials_or_active_cooldowns() {
        let (b, t, p) = (Breakers::default(), target(), policy());
        complete(&b, &t, &p, 100, "error: private response");
        assert_eq!(b.snapshot(&t, &p, 100).reason, "unknown");
        let trial = b.begin(&t, &p, 110).unwrap();
        for id in 1..TARGET_LIMIT {
            let next = Target {
                upstream_id: t.upstream_id + id as i64,
                ..t.clone()
            };
            complete(&b, &next, &p, 110, "timeout");
        }
        let extra = Target {
            upstream_id: 1,
            ..t.clone()
        };
        assert_eq!(complete(&b, &extra, &p, 119, "ok"), None);
        assert_eq!(b.snapshot(&extra, &p, 119).state, "unknown");
        complete(&b, &extra, &p, 120, "ok");
        assert_eq!(b.snapshot(&extra, &p, 120).state, "healthy");
        assert!(b.snapshot(&t, &p, 120).busy);
        assert_eq!(b.finish(trial, "ok", 1, 120), Some("recovered"));
        assert_eq!(b.lock().entries.len(), TARGET_LIMIT);
    }
}
