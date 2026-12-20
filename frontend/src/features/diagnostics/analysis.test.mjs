import test from 'node:test';
import assert from 'node:assert/strict';
import { compareStations, requestTraces, traceTimeline } from './analysis.ts';

const site = {
  id: 1,
  priority: 100,
  enabled: true,
  models: ['real'],
  options: { aliases: { public: 'real' }, aliases_only: true },
  group_ids: [1, 2],
};
const fail = {
  id: 1,
  request_id: 'A',
  group_id: 1,
  upstream_id: 1,
  model: 'public',
  status: 503,
  reason: 'upstream_error',
  created_at: 50,
  elapsed_ms: 70,
};
const ok = { ...fail, id: 2, upstream_id: 2, reason: 'ok', status: 200, elapsed_ms: 150, multiplier: 0 };
const selected = { ...fail, kind: 'selected' };
const retry = { ...ok, kind: 'retry' };
const skip = { ...fail, kind: 'skipped', reason: 'credential_cooling' };

test('one logical request can fail over, with skips independent of attempts', () => {
  const traces = requestTraces([ok, fail], [retry, selected, skip]);
  assert.equal(traces.length, 1);
  assert.equal(traces[0].outcome, 'rescued');
  assert.deepEqual(
    traceTimeline(traces[0]).map((x) => x.attempt?.id),
    [undefined, 1, 2]
  );
  assert.equal(requestTraces([], [skip])[0].outcome, 'skipped');
  assert.equal(requestTraces([fail], [retry, selected])[0].outcome, 'pending');
  assert.equal(requestTraces([ok], [])[0].outcome, 'success');
});
test('retries on the same site are paired in actual order', () => {
  const t = requestTraces(
    [{ ...ok, upstream_id: 1 }, fail],
    [{ ...retry, upstream_id: 1 }, skip, selected]
  )[0];
  assert.deepEqual(
    traceTimeline(t).map((row) => row.attempt?.status),
    [503, undefined, 200]
  );
});
test('one bad group does not mark the whole station unavailable, aliases use real model health', () => {
  const healthy = {
    group_id: 1,
    upstream_id: 1,
    model: 'real',
    available_credentials: 2,
    health: { state: 'healthy' },
  };
  const broken = {
    ...healthy,
    group_id: 2,
    blocked_reason: 'open',
    available_credentials: 0,
    health: { state: 'open' },
  };
  const filter = (group, model) =>
    compareStations([site], [healthy, broken], [fail], [skip], group, model, 'attention');
  assert.equal(filter(null, 'public')[0].status, 'degraded');
  assert.equal(filter(1, 'public')[0].status, 'healthy');
  assert.equal(filter(2, 'public')[0].status, 'blocked');
  assert.equal(filter(2, 'public')[0].skipped, 0);
  assert.equal(filter(1, 'real').length, 0);
});
test('unmeasured sites sort last; attempts exclude cancellations and successful p95 excludes failures', () => {
  const list = compareStations(
    [site, { ...site, id: 2 }],
    [],
    [ok, { ...fail, upstream_id: 2 }, { ...ok, id: 3, reason: 'cancelled' }],
    [],
    1,
    'public',
    'success'
  );
  assert.equal(list[0].site.id, 2);
  assert.equal(list[0].p95, 150);
  assert.equal(list[0].rate, 0.5);
  assert.equal(list[0].latestPrice, 0);
  assert.equal(list[1].rate, null);
  assert.equal(list[1].p95, null);
});

test('administratively hidden and disabled models do not make the station look unhealthy', () => {
  const station = {
    ...site,
    models: ['real', 'off', 'private'],
    options: { aliases_only: true, aliases: { public: 'real', retired: 'off' }, disabled_models: ['off'] },
  };
  const routes = [
    { group_id: 1, upstream_id: 1, model: 'real', health: { state: 'healthy' } },
    { group_id: 1, upstream_id: 1, model: 'off', blocked_reason: 'disabled', health: { state: 'unknown' } },
    { group_id: 1, upstream_id: 1, model: 'private', health: { state: 'open' } },
  ];
  const compare = (model) => compareStations([station], routes, [], [], 1, model, 'attention');
  assert.equal(compare('')[0].targets, 1);
  assert.equal(compare('')[0].status, 'healthy');
  assert.equal(compare('retired')[0].status, 'disabled');
  assert.equal(compare('private').length, 0);
});
