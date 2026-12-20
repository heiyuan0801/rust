// Run a pre-existing executable against loopback-only providers and disposable data.
// node scripts/bench.mjs target/debug/wangguan-rs [other/binary]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const binaries = process.argv.slice(2).map((p) => resolve(p));
assert(binaries.length, 'Pass one or more gateway executables');
const priced = process.env.BENCH_COST === '1';
const loops = Number(process.env.BENCH_ROUNDS ?? 3);
const samples = Number(process.env.BENCH_SAMPLES ?? 180);
assert(Number.isInteger(loops) && loops > 0 && Number.isInteger(samples) && samples > 0);
const host = '127.0.0.1';
const agent = new http.Agent({ keepAlive: true, maxSockets: 40 });
const chat = '/v1/chat/completions';
const model = 'demo-010';
const body = JSON.stringify({ model, messages: [{ role: 'user', content: 'ok' }] });
const reply = JSON.stringify({
  id: 'bench',
  object: 'chat.completion',
  model,
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
});
let connections = 0,
  calls = 0;
const mock = http.createServer(async (req, res) => {
  for await (const _ of req) {
  }
  if (!req.url.endsWith(chat) || !req.headers.authorization?.startsWith('Bearer local-')) {
    res.writeHead(403).end();
    return;
  }
  calls++;
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(reply) });
  res.end(reply);
});
mock.on('connection', () => connections++);
mock.listen(0, host);
await once(mock, 'listening');
const upstream = 'http://' + host + ':' + mock.address().port;
function request(port, path, token, raw, method = raw ? 'POST' : 'GET') {
  return new Promise((ok, fail) => {
    const req = http.request(
      {
        host,
        port,
        path,
        agent,
        method,
        headers: {
          authorization: 'Bearer ' + token,
          ...(raw ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } : {}),
        },
      },
      (res) => {
        let result = '';
        res.setEncoding('utf8');
        res.on('data', (s) => {
          result += s;
        });
        res.on('end', () =>
          res.statusCode >= 200 && res.statusCode < 300
            ? ok(JSON.parse(result))
            : fail(Error(path + ' HTTP ' + res.statusCode))
        );
        res.on('error', fail);
      }
    );
    req.on('error', fail);
    req.setTimeout(20000, () => req.destroy(Error('Timeout')));
    req.end(raw);
  });
}
const round = (n) => Math.round(n * 100) / 100;
async function measure(n, concurrency, fn) {
  let next = 0;
  const times = [];
  const start = performance.now();
  const jobs = Array.from({ length: concurrency }, async () => {
    while (next++ < n) {
      const before = performance.now();
      await fn();
      times.push(performance.now() - before);
    }
  });
  const results = await Promise.allSettled(jobs);
  const err = results.find((j) => j.status === 'rejected');
  if (err) throw err.reason;
  assert.equal(times.length, n);
  const elapsed = performance.now() - start;
  times.sort((a, b) => a - b);
  return {
    n,
    concurrency,
    rps: round((n * 1000) / elapsed),
    p50_ms: round(times[Math.ceil(n * 0.5) - 1]),
    p95_ms: round(times[Math.ceil(n * 0.95) - 1]),
  };
}
async function exercise(bin, sites, keys, catalog, tag) {
  const dir = await mkdtemp(join(tmpdir(), 'wg-loopback-'));
  const proc = spawn(bin, [], {
    cwd: dir,
    env: { WG_PORT: '0', WG_HOME: dir, HOME: dir, PATH: process.env.PATH },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(proc, 'close');
  let port = 0,
    dropped = 0;
  const watch = (s) => {
    const text = String(s);
    const match = text.match(/Gateway ready at http:\/\/127\.0\.0\.1:(\d+)/);
    if (match) port = Number(match[1]);
    if (/queue full|Unable to persist/.test(text)) dropped++;
  };
  proc.stdout.on('data', watch);
  proc.stderr.on('data', watch);
  try {
    for (let i = 0; i < 400 && !port && proc.exitCode == null; i++) await delay(25);
    assert(port, 'Gateway did not listen on a loopback port');
    const admin = (await readFile(join(dir, 'admin.token'), 'utf8')).trim();
    const post = (p, data) => request(port, '/admin/' + p, admin, JSON.stringify(data));
    const put = (p, data) => request(port, '/admin/' + p, admin, JSON.stringify(data), 'PUT');
    const group = await post('groups', { name: 'bench' });
    if (priced) await put('groups/' + group.id + '/policy', { strategy: 'lowest_cost' });
    const token = (await post('keys', { name: 'bench', group_id: group.id })).key;
    const models = Array.from({ length: catalog }, (_, i) => 'demo-' + String(i).padStart(3, '0'));
    for (let i = 0; i < sites; i++) {
      const api_keys = Array.from({ length: keys }, () => 'local-' + randomUUID());
      const site = await post('upstreams', {
        name: 'provider-' + i,
        base_url: upstream + '/site' + i,
        api_keys,
        models,
        enabled: true,
        group_ids: [group.id],
      });
      if (priced) {
        // Place the cheapest quote last so choosing the first station cannot pass.
        await put('procurement', { upstream_id: site.id, model, workload: 'text', input: sites - i, output: 2 });
      }
    }
    const conf = await request(port, '/admin/upstreams', admin);
    assert.equal(conf.data.length, sites);
    assert(conf.data.every((x) => x.credential_count === keys));
    const forward = async () =>
      assert.equal((await request(port, chat, token, body)).choices[0].message.content, 'ok');
    const list = async () => assert.equal((await request(port, '/v1/models', token)).data.length, catalog);
    const output = (name, metrics) =>
      console.log(JSON.stringify({ tag, sites, keys, catalog, priced, name, ...metrics }));
    const initial = calls;
    await measure(24, 4, forward);
    await measure(8, 4, list);
    for (const [name, n, c, fn] of [
      ['model-list', samples, 8, list],
      ['single', samples, 1, forward],
      ['parallel', 2 * samples, 12, forward],
    ]) {
      const conn = connections;
      const metrics = await measure(n, c, fn);
      output(name, { ...metrics, new_connections: connections - conn });
    }
    assert.equal(calls - initial, 24 + samples * 3);
    proc.kill('SIGTERM');
    await closed;
    assert.equal(dropped, 0);
    const result = execFileSync(
      'python3',
      [
        '-c',
        `
import sqlite3, sys
db=sqlite3.connect(sys.argv[1])
print(db.execute("SELECT count(*) FROM attempts WHERE reason='ok'").fetchone()[0])
print(db.execute("SELECT count(*) FROM dispatch_log WHERE kind='selected'").fetchone()[0])
clause = " AND cost_nanos=4000 AND cost_source='site_final'" if sys.argv[2]=='1' else ''
print(db.execute("SELECT count(*) FROM meter_requests WHERE state='completed'" + clause).fetchone()[0])
`,
        join(dir, 'gateway.db'),
        priced ? '1' : '0',
      ],
      { encoding: 'utf-8' }
    );
    const expected = 24 + samples * 3;
    assert.deepEqual(result.trim().split(/\s+/).map(Number), [expected, expected, expected]);
  } finally {
    if (proc.exitCode == null && proc.signalCode == null) proc.kill('SIGTERM');
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
}
try {
  for (let i = 0; i < loops; i++) {
    const order = binaries.map((_, k) => k);
    if (i % 2) order.reverse();
    for (const k of order) {
      for (const [sites, keys, n] of [
        [1, 1, 32],
        [24, 4, 128],
      ]) {
        await exercise(binaries[k], sites, keys, n, [i + 1, k + 1]);
      }
    }
  }
} finally {
  agent.destroy();
  mock.close();
}
