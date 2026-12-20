import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const libDir = import.meta.dirname;
const srcRoot = join(libDir, '..');
const frontendRoot = join(srcRoot, '..');

function read(relativePath) {
  return readFileSync(join(frontendRoot, relativePath), 'utf8');
}

function loadTsModule(relativePath) {
  const source = read(relativePath).replace(/^import type[^\n]*\n/gm, '');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}

const gw = await loadTsModule('src/lib/gateway.ts');

test('normalizeBaseUrlForCompare matches Rust upstreams::normalize_base security rules', () => {
  assert.deepEqual(gw.normalizeBaseUrlForCompare('https://EXAMPLE.org:443/vendor/'), {
    ok: true,
    value: 'https://example.org/vendor/v1',
  });
  assert.deepEqual(gw.normalizeBaseUrlForCompare('http://127.0.0.1:8099/v1//'), {
    ok: true,
    value: 'http://127.0.0.1:8099/v1',
  });
  assert.deepEqual(gw.normalizeBaseUrlForCompare('http://localhost:8080'), {
    ok: true,
    value: 'http://localhost:8080/v1',
  });

  for (const bad of [
    'http://example.org',
    'http://localhost.example.org',
    'https://user:secret@example.org',
    'https://@example.org',
    'https://example.org?k=secret',
    'https://example.org/v1#frag',
    'https://example.org\\@other.test',
    'ftp://localhost/v1',
  ]) {
    assert.equal(gw.normalizeBaseUrlForCompare(bad).ok, false, `expected reject for ${bad}`);
  }
});

test('buildCreateUpstreamPayload includes billing/probe fields, omits blank models, and rejects secret leaks', () => {
  const autoDiscover = gw.buildCreateUpstreamPayload({
    name: 'Relay A',
    base_url: 'https://relay-a.example.com',
    api_key: 'test-upstream-secret-001',
    group_ids: [2, 1, 2],
    modelsText: '   ',
    priority: '20',
    enabled: true,
    billing_provider: 'sub2api',
    reserve: '5.5',
    manual_multiplier: '0',
    probe_model: 'gpt-4o-mini',
    probe_endpoint: 'responses',
  });
  assert.equal(autoDiscover.ok, true);
  assert.deepEqual(autoDiscover.payload, {
    name: 'Relay A',
    base_url: 'https://relay-a.example.com/v1',
    api_key: 'test-upstream-secret-001',
    group_ids: [1, 2],
    enabled: true,
    priority: 20,
    billing_provider: 'sub2api',
    reserve: 5.5,
    manual_multiplier: 0,
    probe_model: 'gpt-4o-mini',
    probe_endpoint: 'responses',
  });
  assert.equal('models' in autoDiscover.payload, false);
  assert.equal('revision' in autoDiscover.payload, false);

  // billing_provider === 'none' always forces reserve to 0
  const noneBilling = gw.buildCreateUpstreamPayload({
    name: 'Relay None',
    base_url: 'https://relay-n.example.com',
    api_key: 'test-upstream-secret-009',
    group_ids: [1],
    modelsText: 'gpt-4o',
    priority: 100,
    enabled: true,
    billing_provider: 'none',
    reserve: '99',
    manual_multiplier: '0.6',
    probe_model: '',
    probe_endpoint: 'chat',
  });
  assert.equal(noneBilling.ok, true);
  assert.equal(noneBilling.payload.reserve, 0);
  assert.equal(noneBilling.payload.manual_multiplier, 0.6);

  // Secret leaked in probe_model is rejected
  const leak = gw.buildCreateUpstreamPayload({
    name: 'Site Safe',
    base_url: 'https://relay-l.example.com',
    api_key: 'test-upstream-secret-003',
    group_ids: [1],
    modelsText: '',
    priority: 100,
    enabled: true,
    probe_model: 'test-upstream-secret-003',
  });
  assert.equal(leak.ok, false);
});

test('buildPatchUpstreamPayload enforces URL-change api_key, omits unchanged api_key, preserves revision, and never clears models accidentally', () => {
  const original = {
    base_url: 'https://site-a.example.com/v1',
    models: ['gpt-4o', 'gpt-4o-mini'],
    revision: 7,
  };

  const safeEdit = gw.buildPatchUpstreamPayload(original, {
    name: 'Site A Renamed',
    base_url: 'https://SITE-A.example.com:443/v1/',
    api_key: '',
    group_ids: [1, 2],
    modelsText: '',
    priority: 50,
    enabled: true,
    billing_provider: 'newapi',
    reserve: '1000',
    manual_multiplier: '0',
    probe_model: '',
    probe_endpoint: 'chat',
  });
  assert.equal(safeEdit.ok, true);
  assert.equal(safeEdit.payload.revision, 7);
  assert.equal(safeEdit.payload.billing_provider, 'newapi');
  assert.equal(safeEdit.payload.reserve, 1000);
  assert.equal('api_key' in safeEdit.payload, false);
  assert.equal('models' in safeEdit.payload, false);

  const urlChangedNoKey = gw.buildPatchUpstreamPayload(original, {
    name: 'Site B',
    base_url: 'https://site-b.example.com',
    api_key: '',
    group_ids: [1],
    modelsText: 'gpt-4o',
    priority: 100,
    enabled: true,
  });
  assert.equal(urlChangedNoKey.ok, false);

  const urlChangedDiscover = gw.buildPatchUpstreamPayload(original, {
    name: 'Site B',
    base_url: 'https://site-b.example.com',
    api_key: 'new-site-secret-999',
    group_ids: [1],
    modelsText: '',
    priority: 10,
    enabled: true,
  });
  assert.equal(urlChangedDiscover.ok, true);
  assert.equal(urlChangedDiscover.payload.api_key, 'new-site-secret-999');
  assert.equal(urlChangedDiscover.payload.revision, 7);
  assert.equal('models' in urlChangedDiscover.payload, false);
});

test('group policy defaults, all 9 strategies, omitted-field normalization, bounds validation, and provider-change reserve reset match docs/gateway-v3.md', () => {
  assert.deepEqual(gw.DEFAULT_GROUP_POLICY, {
    strategy: 'priority',
    breaker_enabled: true,
    failure_threshold: 3,
    cooldown_seconds: 60,
    recovery_threshold: 1,
    probe_enabled: false,
    probe_interval_minutes: 5,
    probe_all_models: false,
    max_attempts: 3,
    same_site_retries: 0,
    retry_delay_ms: 0,
    sticky_seconds: 0,
    queue_ms: 0,
    slow_ttft_ms: 0,
    min_tps: 0,
    prompt_cache_sticky: false,
    max_output_tokens: 0,
    model_fallbacks: {},
  });
  assert.deepEqual(gw.validateGroupPolicy(gw.DEFAULT_GROUP_POLICY), {});

  // Server omits defaults on read; normalizeGroupPolicy must fill all fields back
  const normalized = gw.normalizeGroupPolicy({ strategy: 'adaptive', max_attempts: 6 });
  assert.equal(normalized.strategy, 'adaptive');
  assert.equal(normalized.max_attempts, 6);
  assert.equal(normalized.probe_all_models, false);
  assert.equal(normalized.sticky_seconds, 0);
  assert.equal(normalized.queue_ms, 0);
  assert.equal(normalized.slow_ttft_ms, 0);
  assert.equal(normalized.min_tps, 0);
  assert.equal(normalized.prompt_cache_sticky, false);
  assert.equal(normalized.max_output_tokens, 0);
  assert.deepEqual(normalized.model_fallbacks, {});

  // All 9 strategies valid
  for (const s of ['priority', 'lowest_cost', 'fastest', 'balanced', 'weighted', 'adaptive', 'stable_first', 'failover', 'inherit']) {
    assert.deepEqual(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, strategy: s }), {});
  }

  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, failure_threshold: 0 }).failure_threshold);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, failure_threshold: 51 }).failure_threshold);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, cooldown_seconds: 9 }).cooldown_seconds);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, cooldown_seconds: 86401 }).cooldown_seconds);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, recovery_threshold: 0 }).recovery_threshold);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, recovery_threshold: 11 }).recovery_threshold);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, probe_interval_minutes: 0 }).probe_interval_minutes);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, probe_interval_minutes: 1441 }).probe_interval_minutes);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, max_attempts: 0 }).max_attempts);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, max_attempts: 13 }).max_attempts);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, same_site_retries: 4 }).same_site_retries);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, retry_delay_ms: 5001 }).retry_delay_ms);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, sticky_seconds: 86401 }).sticky_seconds);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, queue_ms: 30001 }).queue_ms);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, slow_ttft_ms: 60001 }).slow_ttft_ms);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, min_tps: 1001 }).min_tps);
  assert.ok(gw.validateGroupPolicy({ ...gw.DEFAULT_GROUP_POLICY, max_output_tokens: 2000001 }).max_output_tokens);

  const parsedFb = gw.parseModelFallbacksText('claude-opus-4-6 = claude-sonnet-4-6, gpt-5.4\n* = gpt-4o-mini');
  assert.equal(parsedFb.error, undefined);
  assert.deepEqual(parsedFb.fallbacks, {
    'claude-opus-4-6': ['claude-sonnet-4-6', 'gpt-5.4'],
    '*': ['gpt-4o-mini'],
  });
  assert.equal(
    gw.formatModelFallbacksText(parsedFb.fallbacks),
    'claude-opus-4-6 = claude-sonnet-4-6, gpt-5.4\n* = gpt-4o-mini'
  );
  assert.ok(gw.parseModelFallbacksText('gpt-5 = gpt-5').error);
  assert.ok(gw.parseModelFallbacksText('broken line').error);

  assert.deepEqual(
    gw.validateGroupPolicy({
      strategy: 'balanced',
      breaker_enabled: true,
      failure_threshold: 50,
      cooldown_seconds: 86400,
      recovery_threshold: 10,
      probe_enabled: true,
      probe_interval_minutes: 1440,
      probe_all_models: true,
      max_attempts: 12,
      same_site_retries: 3,
      retry_delay_ms: 5000,
      sticky_seconds: 86400,
      queue_ms: 30000,
      slow_ttft_ms: 5000,
      min_tps: 20,
      prompt_cache_sticky: true,
      max_output_tokens: 8192,
      model_fallbacks: parsedFb.fallbacks,
    }),
    {}
  );

  // Switching billing unit MUST reset reserve to '0'
  assert.equal(gw.resolveReserveOnProviderChange('sub2api', 'newapi', '25'), '0');
  assert.equal(gw.resolveReserveOnProviderChange('newapi', 'sub2api', '500000'), '0');
  assert.equal(gw.resolveReserveOnProviderChange('sub2api', 'none', '10'), '0');
  assert.equal(gw.resolveReserveOnProviderChange('sub2api', 'sub2api', '12.5'), '12.5');
});

test('billing balance, multiplier, reference-only source, and cooldown formatters distinguish 0 vs unknown and handle QUOTA safely', () => {
  // Never passes QUOTA to Intl.NumberFormat currency
  assert.equal(gw.formatBillingBalance(125000, 'QUOTA'), '125,000 QUOTA');
  assert.equal(gw.formatBillingBalance(0, 'QUOTA'), '0 QUOTA');
  assert.equal(gw.formatBillingBalance(12.5, 'USD'), '$12.50');
  assert.equal(gw.formatBillingBalance(0, 'USD'), '$0.00');
  assert.equal(gw.formatBillingBalance(null, 'USD'), '未知 / 不限额');
  assert.equal(gw.formatBillingBalance(undefined, 'QUOTA'), '未知 / 不限额');

  // 0 multiplier is preserved as 0×, never treated as unknown
  assert.equal(gw.formatMultiplierValue(0), '0×');
  assert.equal(gw.formatMultiplierValue(0.35), '0.35×');
  assert.equal(gw.formatMultiplierValue(null), null);
  assert.equal(gw.formatMultiplierValue(undefined), null);
  assert.equal(gw.formatMultiplierValue(-1), null);

  assert.equal(gw.isReferenceOnlyBillingSource('log'), true);
  assert.equal(gw.isReferenceOnlyBillingSource('pricing'), true);
  assert.equal(gw.isReferenceOnlyBillingSource('pricing_log'), true);
  assert.equal(gw.isReferenceOnlyBillingSource('billing'), false);
  assert.equal(gw.isReferenceOnlyBillingSource('usage'), false);

  assert.equal(gw.getCooldownRemainingSeconds(1700000100, 1700000040), 60);
  assert.equal(gw.getCooldownRemainingSeconds(1700000010, 1700000040), 0);
  assert.equal(gw.formatDurationSeconds(45), '45s');
  assert.equal(gw.formatDurationSeconds(125), '2m 5s');
  assert.equal(gw.formatDurationSeconds(3660), '1h 1m');
});

test('aggregateModelCatalog deduplicates models and orders sources by enabled desc, priority asc, id asc', () => {
  const upstreams = [
    {
      id: 2,
      name: 'Backup',
      base_url: 'https://backup.example.com/v1',
      group_ids: [1],
      models: ['gpt-4o', 'o3-mini'],
      enabled: true,
      priority: 200,
      key_hint: '****2222',
      last_sync_at: 1700000000,
      revision: 1,
      billing: {
        balance: 50,
        currency: 'USD',
        group_name: 'vip',
        group_ratio: 0.5,
        effective_ratio: 0.5,
        source: 'billing',
        multiplier: 0.5,
        price_source: 'effective',
        checked_at: 1700000000,
        attempted_at: 1700000000,
        error: null,
        stale: false,
        status: 'ok',
        blocked_reason: null,
      },
    },
    {
      id: 1,
      name: 'Primary',
      base_url: 'https://primary.example.com/v1',
      group_ids: [1, 2],
      models: ['gpt-4o'],
      enabled: true,
      priority: 10,
      key_hint: '****1111',
      last_sync_at: 1700000000,
      revision: 1,
    },
    {
      id: 3,
      name: 'Disabled Cheap',
      base_url: 'https://disabled.example.com/v1',
      group_ids: [2],
      models: ['gpt-4o', 'claude-3-7'],
      enabled: false,
      priority: 1,
      key_hint: '****3333',
      last_sync_at: null,
      revision: 1,
    },
  ];

  const enabledOnly = gw.aggregateModelCatalog(upstreams, { groupId: 'all', onlyEnabled: true });
  assert.deepEqual(
    enabledOnly.map((m) => m.model),
    ['gpt-4o', 'o3-mini']
  );
  assert.deepEqual(
    enabledOnly[0].sources.map((s) => s.id),
    [1, 2]
  );
  assert.equal(enabledOnly[0].sources[1].multiplier, 0.5);
  assert.equal(enabledOnly[0].sources[1].price_source, 'effective');
});

test('computeDashboardMetrics calculates real success rate, blocked count, latency stats, and chronological trend', () => {
  const upstreams = [
    {
      id: 1,
      name: 'Blocked',
      base_url: 'https://b.example.com/v1',
      group_ids: [1],
      models: ['gpt-4o'],
      enabled: true,
      priority: 10,
      key_hint: '****1111',
      last_sync_at: null,
      revision: 1,
      billing: {
        balance: 0,
        currency: 'USD',
        group_name: null,
        group_ratio: null,
        effective_ratio: null,
        source: 'billing',
        multiplier: null,
        price_source: 'unknown',
        checked_at: 1700000000,
        attempted_at: 1700000000,
        error: null,
        stale: false,
        status: 'low_balance',
        blocked_reason: 'low_balance',
      },
    },
  ];
  const attempts = [
    {
      id: 30,
      request_id: 'req-2',
      key_id: 1,
      group_id: 1,
      upstream_id: 1,
      model: 'gpt-4o',
      endpoint: '/chat/completions',
      status: 200,
      reason: 'ok',
      elapsed_ms: 420,
      stream: true,
      created_at: 1700000030,
      upstream_name: 'Primary',
      group_name: 'GPT',
      key_name: 'Dev',
      strategy: 'lowest_cost',
      multiplier: 0.3,
      price_source: 'effective',
    },
    {
      id: 20,
      request_id: 'req-1',
      key_id: 1,
      group_id: 1,
      upstream_id: 2,
      model: 'gpt-4o',
      endpoint: '/chat/completions',
      status: 502,
      reason: 'upstream_error',
      elapsed_ms: 1200,
      stream: false,
      created_at: 1700000020,
      upstream_name: 'Backup',
      group_name: 'GPT',
      key_name: 'Dev',
      strategy: 'lowest_cost',
      multiplier: null,
      price_source: 'unknown',
    },
  ];

  const metrics = gw.computeDashboardMetrics(upstreams, [], [], attempts);
  assert.equal(metrics.upstreamsBlocked, 1);
  assert.equal(metrics.sampleCount, 2);
  assert.equal(metrics.successRate, 50);
  assert.equal(metrics.avgLatencyMs, 810);
  assert.deepEqual(
    metrics.trendPoints.map((p) => p.id),
    [20, 30]
  );
});

test('sanitizeErrorMessage and detectPossibleSecretInText prevent credential exposure', () => {
  const red = gw.sanitizeErrorMessage('Upstream rejected Bearer my-secret-token-xyz with sk-live-9876543210', [
    'my-secret-token-xyz',
  ]);
  assert.equal(red.includes('my-secret-token-xyz'), false);
  assert.equal(red.includes('sk-live-9876543210'), false);

  assert.equal(gw.detectPossibleSecretInText('示例占位符 sk-wg-YOUR_KEY 可以保存', 'admin-tok-99999'), null);
  assert.ok(gw.detectPossibleSecretInText('不小心粘贴了 admin-tok-99999', 'admin-tok-99999'));
  assert.ok(gw.detectPossibleSecretInText('真实密钥 sk-wg-abcdef1234567890', 'admin-tok-99999'));
});

test('shadcn/ui setup, Neutral theme, dashboard-01 shell, proxy config, >=20s timeout, auth hygiene, and E2E selectors stay intact', () => {
  // Official shadcn/ui components.json and Radix primitives installed (including sidebar, breadcrumb, input-group, field, empty, chart, checkbox)
  assert.equal(existsSync(join(frontendRoot, 'components.json')), true);
  for (const comp of [
    'button.tsx',
    'checkbox.tsx',
    'dialog.tsx',
    'alert-dialog.tsx',
    'sheet.tsx',
    'table.tsx',
    'tabs.tsx',
    'select.tsx',
    'switch.tsx',
    'dropdown-menu.tsx',
    'tooltip.tsx',
    'skeleton.tsx',
    'sidebar.tsx',
    'breadcrumb.tsx',
    'input-group.tsx',
    'field.tsx',
    'empty.tsx',
    'chart.tsx',
  ]) {
    assert.equal(existsSync(join(frontendRoot, `src/components/ui/${comp}`)), true, `missing ui/${comp}`);
  }

  // Newly added UI components, hooks, dialogs, and pages must carry Chinese file headers
  for (const rel of [
    'src/components/ui/breadcrumb.tsx',
    'src/components/ui/chart.tsx',
    'src/components/ui/checkbox.tsx',
    'src/components/ui/empty.tsx',
    'src/components/ui/field.tsx',
    'src/components/ui/input-group.tsx',
    'src/components/ui/sidebar.tsx',
    'src/hooks/use-mobile.ts',
    'src/components/catalog-pager.tsx',
    'src/components/upstream-bulk-import-dialog.tsx',
    'src/components/upstream-options-dialog.tsx',
    'src/components/upstream-credentials-panel.tsx',
    'src/pages/access-page.tsx',
    'src/pages/playground-page.tsx',
  ]) {
    const src = read(rel);
    assert.match(src, /^\/\/ 职责:/, `missing // 职责: header in ${rel}`);
    assert.match(src, /\/\/ 关联文件:/, `missing // 关联文件: header in ${rel}`);
  }

  // Router mounts all v3 & sibling admin routes cleanly
  const routerTsx = read('src/router.tsx');
  for (const p of ['/access', '/playground', '/usage', '/market', '/operations', '/backup']) {
    assert.match(routerTsx, new RegExp(`path:\\s*'${p}'`), `missing route ${p}`);
  }
  const appShellSrc = read('src/components/app-shell.tsx');
  assert.match(appShellSrc, /useSessionQuery/);
  assert.match(appShellSrc, /canAccessRoute/);
  for (const navId of ['nav-usage', 'nav-market', 'nav-operations', 'nav-backup', 'nav-access', 'nav-playground']) {
    assert.match(appShellSrc, new RegExp(navId), `missing ${navId} in app-shell.tsx`);
  }

  // Playground enforces billing confirmation & required headers
  const playgroundTsx = read('src/pages/playground-page.tsx');
  assert.match(playgroundTsx, /x-test-key-id/);
  assert.match(playgroundTsx, /x-confirm-billing/);
  assert.match(playgroundTsx, /playground-confirm-billing-checkbox/);

  // New API verify requires confirm: true and options dialog requires confirm_mirrors
  const credsPanelTsx = read('src/components/upstream-credentials-panel.tsx');
  assert.match(credsPanelTsx, /confirm:\s*true/);
  const optsDialogTsx = read('src/components/upstream-options-dialog.tsx');
  assert.match(optsDialogTsx, /confirm_mirrors/);

  // Official Neutral theme tokens restored (no custom blue primary override or legacy native select CSS)
  const indexCss = read('src/index.css');
  assert.match(indexCss, /--primary:\s*oklch\(0\.205 0 0\)/);
  assert.match(indexCss, /--sidebar:\s*oklch\(0\.985 0 0\)/);
  assert.doesNotMatch(indexCss, /wg-native-select/);

  // Official dashboard-01 shell uses SidebarProvider, Sidebar variant="inset", SidebarInset, Breadcrumb
  const appShell = read('src/components/app-shell.tsx');
  assert.match(appShell, /SidebarProvider/);
  assert.match(appShell, /variant="inset"/);
  assert.match(appShell, /collapsible="icon"/);
  assert.match(appShell, /SidebarInset/);
  assert.match(appShell, /BreadcrumbPage/);

  const viteCfg = read('vite.config.ts');
  assert.match(viteCfg, /host:\s*'127\.0\.0\.1'/);
  assert.match(viteCfg, /port:\s*5174/);
  assert.match(viteCfg, /strictPort:\s*true/);
  assert.match(viteCfg, /changeOrigin:\s*false/);

  const clientTs = read('src/api/client.ts');
  assert.match(clientTs, /DEFAULT_API_TIMEOUT_MS\s*=\s*25_000/);

  const authStoreCode = read('src/stores/auth-store.ts').replace(/\/\/.*$/gm, '');
  assert.match(authStoreCode, /sessionStorage/);
  assert.doesNotMatch(authStoreCode, /localStorage/);
  assert.doesNotMatch(authStoreCode, /console\./);

  const notesPageCode = read('src/pages/notes-page.tsx').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(notesPageCode, /dangerouslySetInnerHTML/);
  assert.match(notesPageCode, /getJSON\(\)/);

  // Keys page uses official shadcn Select + SelectGroup (no native <select>)
  const keysPage = read('src/pages/keys-page.tsx');
  assert.doesNotMatch(keysPage, /<select\b/);
  assert.match(keysPage, /<SelectTrigger[\s\S]*id="key-group"[\s\S]*data-testid="key-group-select"/);
  assert.match(keysPage, /<SelectGroup>/);
  assert.match(keysPage, /<SelectItem\b/);

  // Manual probe requires explicit paid confirmation dialog and avoids <Link><Button> nesting
  const groupsPage = read('src/pages/groups-page.tsx');
  assert.match(groupsPage, /testId="routing-probe-confirm-dialog"/);
  assert.match(groupsPage, /可能产生上游扣费/);
  assert.match(groupsPage, /group-policy-probe-switch/);
  assert.match(groupsPage, /group-policy-breaker-switch/);
  assert.match(groupsPage, /prevHasCooldownRef/);
  assert.doesNotMatch(groupsPage, /<Link\b[^>]*>\s*<Button\b/);

  // Foreground GET polling pauses in background tabs and never auto-fires POST mutations
  const hooksTs = read('src/api/hooks.ts');
  assert.match(hooksTs, /refetchIntervalInBackground:\s*false/);
  assert.match(hooksTs, /getUpstreamsPollIntervalMs/);
  assert.match(hooksTs, /getRoutingPollIntervalMs/);

  // Dashboard uses official shadcn ChartContainer + dynamic YAxis width + Button asChild (no <Link><Button>)
  const dashboardTsx = read('src/pages/dashboard-page.tsx');
  assert.doesNotMatch(dashboardTsx, /\/admin\/requests\?limit=/);
  assert.match(dashboardTsx, /ChartContainer/);
  assert.match(dashboardTsx, /computeLatencyYAxisWidth/);
  assert.match(dashboardTsx, /formatLatencyAxisTick/);
  assert.match(dashboardTsx, /dashboard-single-sample-summary/);
  assert.match(dashboardTsx, /dashboard-upstreams-status-card/);
  assert.doesNotMatch(dashboardTsx, /<Link\b[^>]*>\s*<Button\b/);

  // Upstreams uses official Data Table + DropdownMenu + Detail Sheet + Field + Checkbox (no native checkbox)
  const upstreamsTsx = read('src/pages/upstreams-page.tsx');
  assert.match(upstreamsTsx, /useRoutingQuery\(null, true\)/);
  assert.match(upstreamsTsx, /upstream-menu-\$\{u\.id\}/);
  assert.match(upstreamsTsx, /upstream-detail-\$\{u\.id\}/);
  assert.match(upstreamsTsx, /upstream-detail-sheet/);
  assert.match(upstreamsTsx, /upstream-toggle-\$\{u\.id\}/);
  assert.match(upstreamsTsx, /<Checkbox\b/);
  assert.doesNotMatch(upstreamsTsx, /type="checkbox"/);
  assert.match(upstreamsTsx, /FieldGroup/);
  assert.match(upstreamsTsx, /InputGroup/);
  assert.match(upstreamsTsx, /EmptyHeader/);
});

test('formatLatencyAxisTick and computeLatencyYAxisWidth keep Y-axis ticks compact and unclipped', () => {
  assert.equal(gw.formatLatencyAxisTick(0), '0');
  assert.equal(gw.formatLatencyAxisTick(250), '250ms');
  assert.equal(gw.formatLatencyAxisTick(999), '999ms');
  assert.equal(gw.formatLatencyAxisTick(1000), '1s');
  assert.equal(gw.formatLatencyAxisTick(1250), '1.3s');
  assert.equal(gw.formatLatencyAxisTick(12500), '13s');
  assert.equal(gw.formatLatencyAxisTick(90000), '1.5m');

  const wSmall = gw.computeLatencyYAxisWidth([120, 480]);
  const wLarge = gw.computeLatencyYAxisWidth([250, 1250, 15000]);
  assert.ok(wSmall >= 48 && wSmall <= 68, `unexpected small width: ${wSmall}`);
  assert.ok(wLarge >= 48 && wLarge <= 68, `unexpected large width: ${wLarge}`);
});

test('bulk upstream parser handles CSV/JSON api_keys, defaults disabled, and rejects invalid URLs without leaking secrets', () => {
  const csvRes = gw.parseBulkUpstreamInput(
    'Alpha,https://alpha.example.com,sk-secret-alpha-111,newapi,,0.5\nhttps://beta.example.com/v1,sk-secret-beta-222'
  );
  assert.equal(csvRes.ok, true);
  assert.equal(csvRes.drafts.length, 2);
  assert.equal(csvRes.drafts[0].name, 'Alpha');
  assert.equal(csvRes.drafts[0].base_url, 'https://alpha.example.com/v1');
  assert.equal(csvRes.drafts[0].billing_provider, 'newapi');
  assert.equal(csvRes.drafts[0].reserve, 0);
  assert.equal(csvRes.drafts[0].manual_multiplier, 0.5);
  assert.equal(csvRes.drafts[0].enabled, false);
  assert.equal(csvRes.drafts[1].name, 'beta.example.com');

  const jsonRes = gw.parseBulkUpstreamInput(
    JSON.stringify({
      items: [
        {
          name: 'Pool Site',
          base_url: 'https://pool.example.com',
          api_keys: ['sk-key-one-111', 'sk-key-two-222'],
          options: { protocol: 'anthropic', weight: 200, mirrors: ['https://ignored.example.com'] },
        },
      ],
    })
  );
  assert.equal(jsonRes.ok, true);
  assert.deepEqual(jsonRes.drafts[0].api_keys, ['sk-key-one-111', 'sk-key-two-222']);
  assert.equal(jsonRes.drafts[0].protocol, 'anthropic');
  assert.equal('mirrors' in (jsonRes.drafts[0].rawOptions ?? {}), false);

  const badUrl = gw.parseBulkUpstreamInput('Bad,https://user:pass@evil.example.com,sk-do-not-leak-999');
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.error.includes('sk-do-not-leak-999'), false);
});

test('upstream options validation, aliases/disabled model catalog resolution, and RBAC route gating enforce gateway-v3 rules', () => {
  // Options validation: HTTPS mirror downgrade rejected, reserved headers rejected
  const opts = gw.normalizeUpstreamOptions({
    protocol: 'anthropic',
    weight: 150,
    mirrors: ['http://127.0.0.1:8080/v1'],
  });
  const errs = gw.validateUpstreamOptions(opts, 'https://prod.example.com/v1');
  assert.ok(errs.mirrors);

  const badHeaders = gw.parseCustomHeadersText('Authorization: Bearer secret');
  assert.equal(badHeaders.ok, false);
  const okHeaders = gw.parseCustomHeadersText('X-Vendor-Tag: team-a');
  assert.equal(okHeaders.ok, true);
  assert.deepEqual(okHeaders.headers, { 'X-Vendor-Tag': 'team-a' });

  // Aliases, aliases_only & disabled_models in model catalog
  const upstreams = [
    {
      id: 1,
      name: 'Mapped',
      base_url: 'https://mapped.example.com/v1',
      group_ids: [1],
      models: ['gpt-5-mini', 'legacy-model'],
      enabled: true,
      priority: 10,
      key_hint: '****1111',
      last_sync_at: null,
      revision: 1,
      options: {
        aliases: { assistant: 'gpt-5-mini' },
        aliases_only: false,
        disabled_models: ['legacy-model'],
      },
    },
  ];
  const activeOnly = gw.aggregateModelCatalog(upstreams, { onlyEnabled: true, includeDisabledModels: false });
  assert.deepEqual(
    activeOnly.map((m) => m.model),
    ['assistant', 'gpt-5-mini']
  );
  assert.equal(activeOnly[0].sources[0].actual_model, 'gpt-5-mini');
  assert.equal(activeOnly[0].sources[0].is_alias, true);

  const withDisabled = gw.aggregateModelCatalog(upstreams, { onlyEnabled: true, includeDisabledModels: true });
  assert.deepEqual(
    withDisabled.map((m) => m.model),
    ['assistant', 'gpt-5-mini', 'legacy-model']
  );
  assert.equal(withDisabled[2].sources[0].disabled, true);

  // RBAC route gating
  assert.equal(gw.canAccessRoute(null, '/upstreams'), false);
  assert.equal(gw.canAccessRoute('viewer', '/upstreams'), true);
  assert.equal(gw.canAccessRoute('viewer', '/access'), false);
  assert.equal(gw.canAccessRoute('viewer', '/playground'), false);
  assert.equal(gw.canAccessRoute('operator', '/usage'), false);
  assert.equal(gw.canAccessRoute('operator', '/backup'), false);
  assert.equal(gw.canAccessRoute('admin', '/access'), true);
  assert.equal(gw.canAccessRoute('admin', '/usage'), true);
  assert.equal(gw.canResetGroupModel('viewer'), false);
  assert.equal(gw.canResetGroupModel('operator'), true);
  assert.equal(gw.canResetGroupModel('admin'), true);
});

test('summarizeUpstreamRoutingHealth separates billing sync from model health and avoids marking partially open sites globally failed', () => {
  const baseUpstream = {
    id: 1,
    enabled: true,
    billing: {
      balance: 100,
      currency: 'USD',
      group_name: 'vip',
      group_ratio: 1,
      effective_ratio: 0.5,
      source: 'billing',
      multiplier: 0.5,
      price_source: 'effective',
      checked_at: 1700000000,
      attempted_at: 1700000000,
      error: null,
      stale: false,
      status: 'ok',
      blocked_reason: null,
    },
  };

  // New station with ok billing but untouched models -> unknown (未检测), NOT healthy
  const untested = gw.summarizeUpstreamRoutingHealth(baseUpstream, [
    {
      group_id: 1,
      upstream_id: 1,
      model: 'gpt-4o',
      probe_model: true,
      last_probe_at: null,
      blocked_reason: null,
      health: { state: 'unknown', failures: 0, successes: 0, last_checked_at: null, retry_at: null, latency_ms: 0, reason: '', busy: false },
    },
  ]);
  assert.equal(untested.kind, 'unknown');
  assert.equal(untested.label, '未检测');

  // Open in group 1, healthy in group 2 -> partial_open (部分熔断), NOT globally open
  const partial = gw.summarizeUpstreamRoutingHealth(baseUpstream, [
    {
      group_id: 1,
      upstream_id: 1,
      model: 'gpt-4o',
      probe_model: true,
      last_probe_at: null,
      blocked_reason: 'open',
      health: { state: 'open', failures: 3, successes: 0, last_checked_at: 1700000000, retry_at: 1700000060, latency_ms: 100, reason: 'upstream_error', busy: false },
    },
    {
      group_id: 2,
      upstream_id: 1,
      model: 'gpt-4o',
      probe_model: true,
      last_probe_at: null,
      blocked_reason: null,
      health: { state: 'healthy', failures: 0, successes: 2, last_checked_at: 1700000010, retry_at: null, latency_ms: 80, reason: 'ok', busy: false },
    },
  ]);
  assert.equal(partial.kind, 'partial_open');
  assert.equal(partial.label, '部分熔断');

  // Polling interval speeds up on pending billing and open/half_open circuit
  assert.equal(gw.getUpstreamsPollIntervalMs([{ ...baseUpstream, billing_provider: 'sub2api', billing: { ...baseUpstream.billing, status: 'pending' } }]), 5000);
  assert.equal(gw.getUpstreamsPollIntervalMs([{ ...baseUpstream, billing_provider: 'sub2api' }]), 25000);
  assert.equal(
    gw.getRoutingPollIntervalMs({
      data: [{ health: { state: 'open', busy: false } }],
    }),
    5000
  );
  assert.equal(
    gw.getRoutingPollIntervalMs({
      data: [{ health: { state: 'healthy', busy: false } }],
    }),
    12000
  );
});

test('catalog search reuses the ordered index and recomputes only matching source counts', () => {
  const a = {
    id: 1, enabled: true, priority: 10, name: 'alpha', group_ids: [1, 2], models: ['native-a', 'shared'],
    options: { aliases: { public: 'native-a' }, aliases_only: true },
  };
  const b = {
    ...a, id: 2, priority: 8, name: 'beta', group_ids: [3, 2], models: ['native-b'],
    options: { aliases: { public: 'native-b' }, aliases_only: true },
  };
  const disabled = { ...b, id: 3, group_ids: [4], name: 'beta off', enabled: false };
  const catalog = gw.aggregateModelCatalog([a, b, disabled], { onlyEnabled: false });
  assert.equal(gw.filterModelCatalog(catalog, '  '), catalog);
  assert.equal(gw.filterModelCatalog(catalog, 'PUBL')[0], catalog[0]);
  const bySite = gw.filterModelCatalog(catalog, '  BEta ')[0];
  assert.deepEqual(bySite.sources.map((s) => s.id), [2, 3]);
  assert.equal(bySite.totalUpstreamCount, 2);
  assert.equal(bySite.enabledUpstreamCount, 1);
  assert.deepEqual(bySite.groupIds, [2, 3, 4]);
  assert.deepEqual(gw.filterModelCatalog(catalog, 'native-a')[0].groupIds, [1, 2]);
  assert.deepEqual(catalog[0].sources.map((s) => s.id), [2, 1, 3]);
  assert.deepEqual(catalog[0].groupIds, [1, 2, 3, 4]);
  assert.equal(catalog[0].enabledUpstreamCount, 2);
  assert.deepEqual(gw.filterModelCatalog(catalog, 'missing'), []);
});

test('catalog, dashboard and playground hide missing alias targets and aliases shadowing a raw name', () => {
  const upstream = {
    id: 1, enabled: true, priority: 1, name: 'main', group_ids: [1],
    models: ['real', 'real', 'stale', 'retired'],
    options: { aliases: { public: 'real', missing: 'removed', stale: 'removed', off: 'retired' }, disabled_models: ['retired'] },
  };
  const sites = [upstream, { ...upstream, id: 2, enabled: false, models: ['disabled'] }];
  const names = gw.aggregateModelCatalog(sites).map((entry) => entry.model);
  assert.deepEqual(names, ['public', 'real']);
  assert.deepEqual([...gw.enabledModelNames(sites, 1)].sort(), names);
  assert.equal(gw.enabledModelNames(sites, 2).size, 0);
  assert.equal(gw.computeDashboardMetrics(sites, [], [], []).uniqueEnabledModels, names.length);
  assert.deepEqual(gw.aggregateModelCatalog(sites, { includeDisabledModels: true }).map((entry) => entry.model),
    ['off', 'public', 'real', 'retired']);
});

test('a large model catalog renders bounded pages and clamps after a sync or filter shrinks it', () => {
  const models = Array.from({ length: 8192 }, (_, n) => 'm-' + String(n).padStart(4, '0'));
  const rows = gw.aggregateModelCatalog([{ id: 1, enabled: true, name: 'base', models, group_ids: [1] }]);
  const first = gw.catalogPage(rows, 0);
  assert.equal(first.page, 1);
  assert.equal(first.total, 8192);
  assert.equal(first.pages, 274);
  assert.equal(first.rows.length, 30);
  assert.equal(gw.catalogPage(rows, 2).rows[0].model, 'm-0030');
  assert.equal(gw.catalogPage(rows, 9999).rows.at(-1).model, 'm-8191');
  const last = gw.catalogPage(gw.filterModelCatalog(rows, '8191'), 274);
  assert.equal(last.page, 1);
  assert.deepEqual(last.rows.map((r) => r.model), ['m-8191']);
  assert.deepEqual(gw.catalogPage([], 4).rows, []);
});

test('a health snapshot visits routing rows linearly and respects usable credentials and hidden models', () => {
  const upstreams = Array.from({ length: 64 }, (_, id) => ({ id, enabled: true }));
  let lookups = 0;
  const rows = upstreams.flatMap((u) => Array.from({ length: 256 }, (_, n) => ({
    get upstream_id() { lookups++; return u.id; },
    model: 'm' + n, health: { state: n === 0 ? 'open' : 'healthy' }, available_credentials: 1,
  })));
  upstreams[0].billing = { blocked_reason: 'low_balance' };
  upstreams[0].options = { disabled_models: ['m0'] };
  upstreams[1].options = { aliases: { public: 'm2' }, aliases_only: true };
  const summary = gw.indexUpstreamHealth(upstreams, rows);
  assert.equal(summary.size, 64);
  assert.ok(lookups <= 3 * rows.length, 'expected a single group-by pass + one inspection per row');
  assert.equal(summary.get(0).kind, 'healthy');
  assert.equal(summary.get(0).counts.total, 255);
  assert.equal(summary.get(1).counts.total, 1);
  assert.equal(summary.get(2).kind, 'partial_open');
  assert.equal(summary.get(2).counts.total, 256);
  const emptyPool = gw.summarizeUpstreamRoutingHealth(upstreams[2], [
    { upstream_id: 2, model: 'm1', available_credentials: 0, health: { state: 'healthy' }, blocked_reason: 'no_credentials' },
  ]);
  assert.equal(emptyPool.kind, 'blocked');
  assert.equal(emptyPool.blockedReason, 'no_credentials');
  assert.equal(gw.getUpstreamsPollIntervalMs([{ enabled: true, primary_enabled: false, billing_provider: 'sub2api',
    billing: { status: 'pending' } }]), 25000);
});

test('admin pages are split at route boundaries so login and public status skip charts and rich editors', () => {
  const router = read('src/router.tsx');
  assert.doesNotMatch(router, /^import .* from '@\/pages\//m);
  for (const name of ['notes', 'usage', 'dashboard', 'upstreams', 'groups', 'models']) {
    assert.ok(router.includes("lazyRouteComponent(() => import('@/pages/" + name + "-page')"));
  }
});
