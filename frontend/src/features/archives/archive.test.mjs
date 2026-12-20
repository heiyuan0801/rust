// 职责: 验证归档时间、账龄、下载字节上限与 SHA-256 拒绝路径。
// 关联文件:
//   frontend/src/features/archives/archive.ts
//   frontend/src/features/archives/download.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { localMinute, cutoff, retentionDays, amount, formatBytes, verifiedBytes } from './archive.ts';

test('archive cutoffs use local time, reject rollover and disallow future seconds', () => {
  const now = new Date(2026, 6, 15, 16, 30, 12);
  const t = localMinute(now);
  assert.equal(t, '2026-07-15T16:30');
  assert.equal(cutoff(t, now.getTime()), now.getTime() / 1000 - 12);
  for (const s of ['', '2026-02-30T11:02', '2026-12-01T00:00', '2026-02-01T11:00Z', '1968-01-01T00:00']) {
    assert.equal(cutoff(s, now.getTime()), null);
  }
  for (const s of ['-2', '0', '3651', '1.0', '2.1', '1e2', ' 2', '02', ''])
    assert.equal(retentionDays(s), null);
  for (const days of [1, 30, 3650]) assert.equal(retentionDays(String(days)), days);
  assert.equal(formatBytes(1024), '1.0 KiB');
  assert.equal(formatBytes(4194304), '4.00 MiB');
});

test('unknown, zero and tiny positive or negative charges stay distinct', () => {
  assert.equal(amount(null), '未知');
  assert.equal(amount(0), '$0.00');
  assert.equal(amount(1e-9), '$0.000000001');
  assert.equal(amount(-1e-9), '-$0.000000001');
});

const body = Buffer.from('{"request_id":"1","model":"模型"}\n{"request_id":"2"}\n');
const receipt = { bytes: body.byteLength, rows: 2, sha256: createHash('sha256').update(body).digest('hex') };
const file = (bytes = body, mime = 'application/x-ndjson; charset=utf-8') =>
  new Response(bytes, { headers: { 'Content-Type': mime } });
test('downloaded archive is verified byte-for-byte even across chunks splitting UTF-8', async () => {
  const stream = new ReadableStream({
    start(controller) {
      for (const b of body) controller.enqueue(new Uint8Array([b]));
      controller.close();
    },
  });
  const bytes = await verifiedBytes(file(stream), receipt);
  assert.deepEqual(Buffer.from(bytes), body);
});

test('downloads reject tampering, HTML fallbacks, truncated rows and oversized files', async () => {
  const tampered = Buffer.from(body);
  tampered[1] ^= 1;
  for (const bad of [
    file(tampered),
    file(body.subarray(1)),
    file(Buffer.concat([body, body])),
    file(body, 'text/html'),
  ]) {
    await assert.rejects(verifiedBytes(bad, receipt));
  }
  for (const patch of [
    { rows: 1 },
    { rows: 1001 },
    { bytes: 0 },
    { bytes: 4194305 },
    { sha256: '0'.repeat(64) },
    { sha256: 'not-a-digest' },
  ]) {
    await assert.rejects(verifiedBytes(file(), { ...receipt, ...patch }));
  }
});
