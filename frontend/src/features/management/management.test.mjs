// 职责: 验证网关计量、模型市场、下游 Key 策略、账号运维、OAuth、通知通道与加密备份的纯逻辑校验、权限矩阵、安全边界及页面契约。
// 关联文件:
//   frontend/src/features/management/helpers.ts
//   frontend/src/features/management/hooks.ts
//   frontend/src/pages/usage-page.tsx
//   frontend/src/pages/market-page.tsx
//   frontend/src/pages/keys-page.tsx
//   frontend/src/pages/operations-page.tsx
//   frontend/src/pages/backup-page.tsx
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const managementDir = import.meta.dirname;
const frontendRoot = join(managementDir, '..', '..', '..');

function read(relativePath) {
  return readFileSync(join(frontendRoot, relativePath), 'utf8');
}

function loadTsModule(relativePath) {
  const source = read(relativePath).replace(/^import type[\s\S]*?;\n/gm, '');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}

const h = await loadTsModule('src/features/management/helpers.ts');

test('role permission matrix enforces admin / operator / viewer boundaries on KeysPage', () => {
  const admin = h.getKeyPagePermissions({ name: '管理员', role: 'admin', group_ids: null });
  assert.equal(admin.isAdmin, true);
  assert.equal(admin.canManagePolicies, true);
  assert.equal(admin.canCreateOrDelete, true);
  assert.equal(admin.canBatchOperate, true);
  assert.equal(admin.canToggleSingleKey, true);
  assert.equal(admin.isReadOnly, false);

  const operator = h.getKeyPagePermissions({ name: 'ops', role: 'operator', group_ids: [1] });
  assert.equal(operator.isAdmin, false);
  assert.equal(operator.canManagePolicies, false);
  assert.equal(operator.canCreateOrDelete, false);
  assert.equal(operator.canEditDetails, false);
  assert.equal(operator.canBatchOperate, false);
  assert.equal(operator.canToggleSingleKey, true);
  assert.equal(operator.isReadOnly, false);

  const viewer = h.getKeyPagePermissions({ name: 'view', role: 'viewer', group_ids: [1] });
  assert.equal(viewer.isAdmin, false);
  assert.equal(viewer.canManagePolicies, false);
  assert.equal(viewer.canToggleSingleKey, false);
  assert.equal(viewer.isReadOnly, true);

  assert.equal(h.getKeyPagePermissions(null).isReadOnly, true);
});

test('distinguishes unknown/null cost from explicit $0 free pricing and formats signed profit', () => {
  assert.equal(h.formatUsdNullable(null), '未知');
  assert.equal(h.formatUsdNullable(undefined), '未知');
  assert.equal(h.formatUsdNullable(0), '$0.00');
  assert.equal(h.formatUsdNullable(-0), '$0.00');
  assert.equal(h.formatUsdNullable(12.345), '$12.345');
  assert.equal(h.formatUsdNullable(-2.5), '-$2.50');

  assert.deepEqual(h.formatSignedProfit(null), { text: '未知', polarity: 'unknown' });
  assert.deepEqual(h.formatSignedProfit(0), { text: '$0.00', polarity: 'neutral' });
  assert.deepEqual(h.formatSignedProfit(1.5), { text: '+$1.50', polarity: 'positive' });
  assert.deepEqual(h.formatSignedProfit(-0.75), { text: '-$0.75', polarity: 'negative' });

  assert.equal(h.nanosToDollars(null), null);
  assert.equal(h.nanosToDollars(1_500_000_000), 1.5);

  assert.equal(h.formatPriceRate(null), '未设置');
  assert.equal(h.formatPriceRate(0), '$0（免费）');
  assert.equal(h.formatPriceRate(2.5), '$2.5');

  assert.equal(h.isExplicitFreePrice(null), false);
  assert.equal(
    h.isExplicitFreePrice({
      model: 'free-model',
      input: 0,
      output: 0,
      cache_read: null,
      cache_write: null,
      per_request: null,
      sale_multiplier: 1,
    }),
    true
  );
  assert.equal(
    h.isExplicitFreePrice({
      model: 'paid-model',
      input: 0,
      output: 0,
      cache_read: null,
      cache_write: null,
      per_request: 0.01,
      sale_multiplier: 1,
    }),
    false
  );
});

test('builds usage query paths and validates reconcile payloads accurately', () => {
  const path = h.buildUsageQueryPath({
    by: 'model',
    from: 0,
    to: 1700000000,
    group_id: 2,
    upstream_id: 5,
    key_id: 9,
    model: 'gpt-4o',
  });
  assert.equal(
    path,
    '/admin/usage?by=model&from=0&to=1700000000&key_id=9&group_id=2&upstream_id=5&model=gpt-4o'
  );

  const pendingPath = h.buildUsageRequestsQueryPath({ pending: true, from: 0, limit: 500 });
  assert.equal(pendingPath, '/admin/usage/requests?limit=200&pending=true&from=0');

  assert.deepEqual(h.buildReconcilePayload({ action: 'release' }), {
    ok: true,
    value: { action: 'release' },
  });
  assert.deepEqual(
    h.buildReconcilePayload({
      action: 'record_usage',
      inputTokens: '120',
      outputTokens: '45',
      cacheReadTokens: '',
      cacheWriteTokens: '10',
    }),
    {
      ok: true,
      value: {
        action: 'record_usage',
        input_tokens: 120,
        output_tokens: 45,
        cache_read_tokens: 0,
        cache_write_tokens: 10,
      },
    }
  );
  assert.equal(
    h.buildReconcilePayload({ action: 'record_usage', inputTokens: '-1', outputTokens: '5' }).ok,
    false
  );
});

test('validates model price rules matching Rust meter::price::Price', () => {
  const validToken = h.buildModelPricePayload({
    model: 'gpt-4o',
    input: '2',
    output: '8',
    cache_read: '0.5',
    cache_write: '',
    per_request: '',
    sale_multiplier: '1.2',
  });
  assert.deepEqual(validToken, {
    ok: true,
    value: {
      model: 'gpt-4o',
      input: 2,
      output: 8,
      cache_read: 0.5,
      cache_write: null,
      per_request: null,
      sale_multiplier: 1.2,
    },
  });

  // Fixed per_request only
  const fixedOnly = h.buildModelPricePayload({
    model: 'img-gen',
    input: '',
    output: '',
    cache_read: '',
    cache_write: '',
    per_request: '0.04',
    sale_multiplier: '1',
  });
  assert.equal(fixedOnly.ok, true);

  // Explicit free ($0)
  const freePrice = h.buildModelPricePayload({
    model: 'free-chat',
    input: '0',
    output: '0',
    cache_read: '',
    cache_write: '',
    per_request: '',
    sale_multiplier: '1',
  });
  assert.equal(freePrice.ok, true);

  // Reject single-sided input without output
  assert.equal(
    h.buildModelPricePayload({
      model: 'bad',
      input: '1',
      output: '',
      cache_read: '',
      cache_write: '',
      per_request: '',
      sale_multiplier: '1',
    }).ok,
    false
  );

  // Reject cache rate without input/output
  assert.equal(
    h.buildModelPricePayload({
      model: 'bad-cache',
      input: '',
      output: '',
      cache_read: '0.1',
      cache_write: '',
      per_request: '0.02',
      sale_multiplier: '1',
    }).ok,
    false
  );
});

test('validates key policy fields, weights, zero limits, and patterns', () => {
  const valid = h.buildKeyPolicyPayload({
    description: '生产环境',
    tagsText: 'prod, team-a, prod',
    expiresAtLocal: '2027-01-01T00:00',
    max_requests: '0',
    max_cost: '0',
    rpm: '60',
    tpm: '100000',
    max_concurrency: '4',
    allowedModelsText: 'gpt-*\nre:^claude-.*$',
    allowed_upstreams: [3, 1],
    excluded_upstreams: [2],
    upstreamWeightsText: '3=1.5\n1:0.5',
    sale_multiplier: '1.25',
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.deepEqual(valid.value.tags, ['prod', 'team-a']);
    assert.equal(valid.value.max_requests, 0);
    assert.equal(valid.value.max_cost, 0);
    assert.equal(valid.value.rpm, 60);
    assert.deepEqual(valid.value.allowed_upstreams, [1, 3]);
    assert.deepEqual(valid.value.upstream_weights, { '3': 1.5, '1': 0.5 });
    assert.equal(valid.value.sale_multiplier, 1.25);
  }

  // Reject rpm=0
  assert.equal(
    h.buildKeyPolicyPayload({ ...h.keyPolicyToFormInput(h.DEFAULT_KEY_POLICY), rpm: '0' }).ok,
    false
  );
  // Reject bare "re:"
  assert.equal(
    h.buildKeyPolicyPayload({ ...h.keyPolicyToFormInput(h.DEFAULT_KEY_POLICY), allowedModelsText: 're:' }).ok,
    false
  );
  // Reject out-of-range weight
  assert.equal(
    h.buildKeyPolicyPayload({ ...h.keyPolicyToFormInput(h.DEFAULT_KEY_POLICY), upstreamWeightsText: '3=0' }).ok,
    false
  );
});

test('validates panel account, OAuth start/complete, notification channels, and backup archive', () => {
  // Panel account forces auto_checkin=false on sub2api and rejects secret in label
  const sub2 = h.buildCreatePanelAccountPayload({
    upstream_id: 1,
    base_url: 'https://sub.example.com/v1',
    provider: 'sub2api',
    label: 'Sub Main',
    access_token: 'tok-abc-123456',
    auto_checkin: true,
  });
  assert.equal(sub2.ok, true);
  if (sub2.ok) {
    assert.equal(sub2.value.auto_checkin, false);
    assert.equal(sub2.value.confirm, true);
  }
  assert.equal(
    h.buildCreatePanelAccountPayload({
      upstream_id: 1,
      base_url: 'http://insecure.example.com/v1',
      provider: 'newapi',
      label: 'Bad',
      access_token: 'tok-abc-123456',
    }).ok,
    false
  );
  assert.equal(
    h.buildCreatePanelAccountPayload({
      upstream_id: 1,
      base_url: 'https://new.example.com/v1',
      provider: 'newapi',
      label: 'leak tok-abc-123456',
      access_token: 'tok-abc-123456',
    }).ok,
    false
  );

  // OAuth redirect URI validation
  assert.equal(h.validateOAuthRedirectUri('http://127.0.0.1:8091/oauth/callback').ok, true);
  assert.equal(h.validateOAuthRedirectUri('https://127.0.0.1:8091/oauth/callback').ok, false);
  assert.equal(h.validateOAuthRedirectUri('http://localhost:8091/oauth/callback').ok, false);
  assert.equal(h.validateOAuthRedirectUri('http://127.0.0.1:8091/oauth/callback?a=1').ok, false);

  // OAuth basic auth requires client_secret
  assert.equal(
    h.buildOAuthStartPayload({
      provider: 'claude',
      upstream_id: 1,
      base_url: 'https://api.example.com/v1',
      label: 'Claude OAuth',
      client_id: 'cid-1',
      client_auth: 'basic',
      authorize_url: 'https://auth.example.com/authorize',
      token_url: 'https://auth.example.com/token',
      redirect_uri: 'http://127.0.0.1:8091/oauth/callback',
    }).ok,
    false
  );

  // OAuth complete requires 43-char state
  assert.equal(h.buildOAuthCompletePayload('short', 'code-1').ok, false);
  assert.equal(h.buildOAuthCompletePayload('a'.repeat(43), 'code-1').ok, true);

  // WebDAV channel rejects directory URL and auto_upload when disabled
  assert.equal(
    h.buildCreateChannelPayload({
      kind: 'webdav',
      label: 'DAV',
      enabled: false,
      auto_upload: true,
      webdavUrl: 'https://dav.example.com/backup.json',
      webdavUsername: 'alice',
      webdavPassword: 'secret-password',
    }).ok,
    false
  );
  assert.equal(
    h.buildCreateChannelPayload({
      kind: 'webdav',
      label: 'DAV',
      enabled: true,
      auto_upload: true,
      webdavUrl: 'https://dav.example.com/dir/',
      webdavUsername: 'alice',
      webdavPassword: 'secret-password',
    }).ok,
    false
  );
  const validDav = h.buildCreateChannelPayload({
    kind: 'webdav',
    label: 'DAV',
    enabled: true,
    auto_upload: true,
    webdavUrl: 'https://dav.example.com/dir/prismgate.json',
    webdavUsername: 'alice',
    webdavPassword: 'secret-password',
  });
  assert.equal(validDav.ok, true);

  // Toggle channel clears auto_upload when disabled or non-webdav
  assert.deepEqual(h.buildToggleChannelPayload('webdav', false, true), {
    enabled: false,
    auto_upload: false,
    confirm: true,
  });
  assert.deepEqual(h.buildToggleChannelPayload('webhook', true, true), {
    enabled: true,
    auto_upload: false,
    confirm: true,
  });

  // Backup archive JSON validation
  assert.equal(h.parseBackupArchiveJson('{"format":"wrong","archive":"abc"}').ok, false);
  assert.equal(
    h.parseBackupArchiveJson('{"format":"prismgate-config-v1","archive":"YWJj"}').ok,
    true
  );
});

test('page exports, required testids, session queryKey, and security boundaries are preserved', () => {
  const usageSrc = read('src/pages/usage-page.tsx');
  const marketSrc = read('src/pages/market-page.tsx');
  const keysSrc = read('src/pages/keys-page.tsx');
  const opsSrc = read('src/pages/operations-page.tsx');
  const backupSrc = read('src/pages/backup-page.tsx');
  const hooksSrc = read('src/features/management/hooks.ts');

  assert.match(usageSrc, /export function UsagePage\(/);
  assert.match(usageSrc, /data-testid="usage-page"/);
  assert.match(marketSrc, /export function MarketPage\(/);
  assert.match(marketSrc, /data-testid="market-page"/);
  assert.match(opsSrc, /export function OperationsPage\(/);
  assert.match(opsSrc, /data-testid="operations-page"/);
  assert.match(backupSrc, /export function BackupPage\(/);
  assert.match(backupSrc, /data-testid="backup-page"/);
  assert.match(keysSrc, /export function KeysPage\(/);

  // Verify session queryKey is ['session'] calling /admin/session
  assert.match(hooksSrc, /session:\s*\['session'\]/);
  assert.match(hooksSrc, /adminFetch<SessionInfo>\('\/admin\/session'\)/);

  // Verify keys-page preserves all existing E2E testids
  for (const id of [
    'keys-page',
    'open-create-key-btn',
    'keys-empty',
    'keys-table',
    'key-row-',
    'key-card-',
    'key-toggle-',
    'key-edit-',
    'key-delete-',
    'key-dialog',
    'key-form',
    'key-name-input',
    'key-group-select',
    'key-enabled-switch',
    'key-form-error',
    'key-cancel-btn',
    'key-submit-btn',
    'key-reveal-dialog',
    'key-reveal-value',
    'copy-revealed-key-btn',
    'close-key-reveal-btn',
  ]) {
    assert.ok(keysSrc.includes(id), `keys-page.tsx must preserve E2E testid: ${id}`);
  }

  // Operations page must NOT include /newapi/verify (owned by the other worker)
  assert.doesNotMatch(opsSrc, /\/newapi\/verify/);

  // Security checks across all new pages & management modules: no localStorage/sessionStorage/console.log/dangerouslySetInnerHTML
  for (const [name, src] of [
    ['usage-page.tsx', usageSrc],
    ['market-page.tsx', marketSrc],
    ['keys-page.tsx', keysSrc],
    ['operations-page.tsx', opsSrc],
    ['backup-page.tsx', backupSrc],
    ['hooks.ts', hooksSrc],
  ]) {
    assert.doesNotMatch(src, /localStorage|sessionStorage/, `${name} must not persist secrets in web storage`);
    assert.doesNotMatch(src, /dangerouslySetInnerHTML/, `${name} must never render untrusted HTML`);
    assert.doesNotMatch(src, /console\.(log|info|warn|error|debug)/, `${name} must not log to console`);
  }
});
