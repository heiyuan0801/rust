import test from 'node:test';
import assert from 'node:assert/strict';
import { totals, series, ms, speed, usd, percentage } from './data.ts';

test('unpriced costs do not become zero or invent a profit on disjoint rows', () => {
  const rows = [
    { cost_nanos: null, revenue_nanos: 5000, requests: 1 },
    { cost_nanos: 2000, revenue_nanos: null, requests: 1 },
  ];
  const sum = totals(rows);
  assert.equal(sum.profit, null);
  assert.equal(sum.revenue, 5000);
  assert.equal(sum.cost, 2000);
  assert.equal(sum.requests, 2);
  assert.equal(totals([{ cost_nanos: 0 }]).cost, 0);
  assert.equal(totals([]).cost, null);
  assert.equal(usd(0), '$0.00');
  assert.equal(usd(1), '$0.000000001');
});

test('fill empty trend intervals but preserve the first, last and actual image counts', () => {
  const chart = series({
    start: 1,
    end: 900,
    step: 300,
    buckets: [
      { bucket: 0, images: 2 },
      { bucket: 2, succeeded: 5 },
    ],
  });
  assert.equal(chart.length, 3);
  assert.deepEqual(
    chart.map((r) => r.images),
    [2, 0, 0]
  );
  assert.deepEqual(
    chart.map((r) => r.succeeded),
    [0, 0, 5]
  );
});
test('missing speed and zero TTFT use different labels', () => {
  assert.equal(speed(null), '—');
  assert.equal(ms(null), '—');
  assert.equal(ms(0), '0 ms');
  assert.equal(percentage(0, 0), '—');
  assert.equal(percentage(0, 1), '0.0%');
});
