// 职责: 提供计量看板、模型市场定价、下游 Key 策略、账号运维、OAuth 授权与通知备份的纯校验、格式化及负载构造函数。
// 关联文件:
//   frontend/src/features/management/types.ts
//   frontend/src/features/management/hooks.ts
//   frontend/src/features/management/management.test.mjs
// 注意事项:
//   未知费用（null）绝不可当作 0 展示；只有明确为 0 才代表免费或零额。
//   所有写操作/外发构造均严格遵守 Rust 后端字段范围与 confirm:true 约束，严禁把凭据写入标签、URL 或日志。

import type {
  BackupArchive,
  CreateOpsChannelPayload,
  CreatePanelAccountPayload,
  KeyPolicy,
  ModelPrice,
  OAuthAccessType,
  OAuthClientAuth,
  OAuthCompletePayload,
  OAuthPrompt,
  OAuthProvider,
  OAuthStartPayload,
  OneTimeDownloadPayload,
  OpsChannelKind,
  PanelProvider,
  PatchOpsAccountPayload,
  ReconcilePayload,
  SessionInfo,
  ToggleOpsChannelPayload,
  UsageFilters,
} from './types';

export const BACKUP_ARCHIVE_FORMAT = 'prismgate-config-v1';
export const LEGACY_BACKUP_ARCHIVE_FORMAT = 'wangguan-config-v1';
export const BACKUP_ARCHIVE_MAX_BYTES = 24 * 1024 * 1024;
export const DEFAULT_OAUTH_REDIRECT_URI = 'http://127.0.0.1:8091/oauth/callback';

export const PANEL_PROVIDERS: readonly PanelProvider[] = ['newapi', 'oneapi', 'sub2api'];
export const OAUTH_PROVIDERS: readonly OAuthProvider[] = ['codex', 'claude', 'gemini_cli', 'antigravity'];
export const OPS_CHANNEL_KINDS: readonly OpsChannelKind[] = ['webhook', 'telegram', 'email', 'webdav'];

export const DEFAULT_KEY_POLICY: KeyPolicy = {
  description: '',
  tags: [],
  expires_at: null,
  max_requests: null,
  max_cost: null,
  rpm: null,
  tpm: null,
  max_concurrency: null,
  allowed_models: [],
  allowed_upstreams: [],
  excluded_upstreams: [],
  upstream_weights: {},
  sale_multiplier: 1,
};

export const USAGE_DIMENSION_LABELS: Record<string, string> = {
  day: '按天',
  hour: '按小时',
  model: '按模型',
  upstream: '按上游',
  key: '按密钥',
  group: '按分组',
};

export const REQUEST_STATE_LABELS: Record<string, string> = {
  active: '进行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

export const PANEL_PROVIDER_LABELS: Record<string, string> = {
  newapi: 'New API',
  oneapi: 'One API',
  sub2api: 'Sub2API',
};

export const OAUTH_PROVIDER_LABELS: Record<string, string> = {
  codex: 'Codex',
  claude: 'Claude',
  gemini_cli: 'Gemini CLI',
  antigravity: 'Antigravity',
};

export const TOKEN_INVENTORY_STATUS_LABELS: Record<string, string> = {
  active: '启用中',
  inactive: '已停用',
  masked: '仅掩码',
  not_seen: '未出现',
};

export const CHECKIN_STATUS_LABELS: Record<string, string> = {
  success: '成功',
  already: '今日已签',
  failed: '失败',
  pending: '等待中',
};

export const OPS_CHANNEL_KIND_LABELS: Record<string, string> = {
  webhook: 'Webhook',
  telegram: 'Telegram',
  email: 'SMTP 邮件',
  webdav: 'WebDAV 备份',
};

export const OPS_EVENT_KIND_LABELS: Record<string, string> = {
  daily: '每日汇总',
  low_balance: '余额不足',
  balance_recovered: '余额恢复',
  invalid_credentials: '凭据失效',
  billing_failed: '计费查询失败',
  upstream_failure: '站点故障',
  sync_failed: '同步失败',
  checkin_failed: '签到失败',
  notice_failed: '公告同步失败',
  refresh_failed: 'OAuth 刷新失败',
  notice: '站点公告',
  backup_failed: '备份失败',
};

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

// --- Session & Role Permissions ---

export interface KeyPagePermissions {
  role: string;
  isAdmin: boolean;
  canManagePolicies: boolean;
  canCreateOrDelete: boolean;
  canEditDetails: boolean;
  canBatchOperate: boolean;
  canToggleSingleKey: boolean;
  isReadOnly: boolean;
}

export function getKeyPagePermissions(session: SessionInfo | null | undefined): KeyPagePermissions {
  const role = (session?.role ?? '').trim().toLowerCase();
  const isAdmin = role === 'admin';
  const isOperator = role === 'operator';
  return {
    role: role || 'viewer',
    isAdmin,
    canManagePolicies: isAdmin,
    canCreateOrDelete: isAdmin,
    canEditDetails: isAdmin,
    canBatchOperate: isAdmin,
    canToggleSingleKey: isAdmin || isOperator,
    isReadOnly: !isAdmin && !isOperator,
  };
}

// --- Money, Token & Unknown-vs-Zero Formatting ---

export function nanosToDollars(nanos: number | null | undefined): number | null {
  if (typeof nanos !== 'number' || !Number.isFinite(nanos)) return null;
  return nanos / 1_000_000_000;
}

export function formatUsdNullable(value: number | null | undefined, unknownLabel = '未知'): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return unknownLabel;
  const normalized = Math.abs(value) < 1e-12 ? 0 : value;
  const abs = Math.abs(normalized);
  const maxFrac = abs === 0 ? 2 : abs < 0.01 ? 6 : 4;
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: maxFrac,
  }).format(abs);
  return normalized < 0 ? `-$${formatted}` : `$${formatted}`;
}

export function formatSignedProfit(value: number | null | undefined): {
  text: string;
  polarity: 'positive' | 'negative' | 'neutral' | 'unknown';
} {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { text: '未知', polarity: 'unknown' };
  }
  const normalized = Math.abs(value) < 1e-12 ? 0 : value;
  if (normalized === 0) {
    return { text: '$0.00', polarity: 'neutral' };
  }
  const base = formatUsdNullable(Math.abs(normalized));
  return normalized > 0
    ? { text: `+${base}`, polarity: 'positive' }
    : { text: `-${base}`, polarity: 'negative' };
}

export function formatPriceRate(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未设置';
  if (value === 0) return '$0（免费）';
  const rounded = Number(value.toFixed(6));
  return `$${rounded}`;
}

export function isExplicitFreePrice(price: ModelPrice | null | undefined): boolean {
  if (!price) return false;
  const hasAny =
    price.input !== null ||
    price.output !== null ||
    price.per_request !== null ||
    price.cache_read !== null ||
    price.cache_write !== null;
  if (!hasAny) return false;
  return (
    (price.input ?? 0) === 0 &&
    (price.output ?? 0) === 0 &&
    (price.cache_read ?? 0) === 0 &&
    (price.cache_write ?? 0) === 0 &&
    (price.per_request ?? 0) === 0
  );
}

export function formatIntegerNullable(value: number | null | undefined, emptyLabel = '—'): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return emptyLabel;
  return Math.round(value).toLocaleString('en-US');
}

export function formatCompactTokens(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString('en-US');
}

export function formatRewardAmount(amount: number | null | undefined, unit: string | null | undefined): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '未知';
  const u = (unit ?? '').trim().toUpperCase();
  if (u === 'USD') return formatUsdNullable(amount);
  const num = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format(amount);
  return u ? `${num} ${u}` : num;
}

// --- Usage Query Builders & Reconcile ---

export function buildUsageQueryPath(filters: UsageFilters): string {
  const params = new URLSearchParams();
  params.set('by', filters.by ?? 'day');
  if (typeof filters.from === 'number' && Number.isFinite(filters.from) && filters.from >= 0) {
    params.set('from', String(Math.floor(filters.from)));
  }
  if (typeof filters.to === 'number' && Number.isFinite(filters.to) && filters.to > 0) {
    params.set('to', String(Math.floor(filters.to)));
  }
  if (typeof filters.key_id === 'number' && filters.key_id > 0) {
    params.set('key_id', String(filters.key_id));
  }
  if (typeof filters.group_id === 'number' && filters.group_id > 0) {
    params.set('group_id', String(filters.group_id));
  }
  if (typeof filters.upstream_id === 'number' && filters.upstream_id > 0) {
    params.set('upstream_id', String(filters.upstream_id));
  }
  if (filters.model && filters.model.trim()) {
    params.set('model', filters.model.trim());
  }
  return `/admin/usage?${params.toString()}`;
}

export function buildUsageRequestsQueryPath(filters: UsageFilters): string {
  const params = new URLSearchParams();
  const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
  params.set('limit', String(limit));
  if (filters.pending) {
    params.set('pending', 'true');
  }
  if (typeof filters.from === 'number' && Number.isFinite(filters.from) && filters.from >= 0) {
    params.set('from', String(Math.floor(filters.from)));
  }
  if (typeof filters.to === 'number' && Number.isFinite(filters.to) && filters.to > 0) {
    params.set('to', String(Math.floor(filters.to)));
  }
  if (typeof filters.key_id === 'number' && filters.key_id > 0) {
    params.set('key_id', String(filters.key_id));
  }
  if (typeof filters.group_id === 'number' && filters.group_id > 0) {
    params.set('group_id', String(filters.group_id));
  }
  if (typeof filters.upstream_id === 'number' && filters.upstream_id > 0) {
    params.set('upstream_id', String(filters.upstream_id));
  }
  if (filters.model && filters.model.trim()) {
    params.set('model', filters.model.trim());
  }
  if (filters.request_id && filters.request_id.trim()) {
    params.set('request_id', filters.request_id.trim());
  }
  if (typeof filters.before === 'number' && filters.before > 0) {
    params.set('before', String(filters.before));
  }
  return `/admin/usage/requests?${params.toString()}`;
}

export function buildReconcilePayload(input: {
  action: 'release' | 'record_usage';
  inputTokens?: string;
  outputTokens?: string;
  cacheReadTokens?: string;
  cacheWriteTokens?: string;
}): ValidationResult<ReconcilePayload> {
  if (input.action === 'release') {
    return { ok: true, value: { action: 'release' } };
  }
  const parseTokenField = (raw: string | undefined, label: string, defaultZero: boolean): ValidationResult<number> => {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) {
      return defaultZero ? { ok: true, value: 0 } : { ok: false, error: `请填写${label}。` };
    }
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, error: `${label}须为非负整数。` };
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0) {
      return { ok: false, error: `${label}超出有效整数范围。` };
    }
    return { ok: true, value: n };
  };
  const inp = parseTokenField(input.inputTokens, '非缓存输入 Token', false);
  if (!inp.ok) return inp;
  const out = parseTokenField(input.outputTokens, '输出 Token', false);
  if (!out.ok) return out;
  const cr = parseTokenField(input.cacheReadTokens, '缓存读取 Token', true);
  if (!cr.ok) return cr;
  const cw = parseTokenField(input.cacheWriteTokens, '缓存写入 Token', true);
  if (!cw.ok) return cw;

  return {
    ok: true,
    value: {
      action: 'record_usage',
      input_tokens: inp.value,
      output_tokens: out.value,
      cache_read_tokens: cr.value,
      cache_write_tokens: cw.value,
    },
  };
}

// --- Model Price Validation ---

export interface ModelPriceFormInput {
  model: string;
  input: string;
  output: string;
  cache_read: string;
  cache_write: string;
  per_request: string;
  sale_multiplier: string;
}

function parseOptionalRate(raw: string, label: string, max: number): ValidationResult<number | null> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > max || (num > 0 && num < 0.000001)) {
    return { ok: false, error: `${label}须为 0 或 0.000001–${max} 之间的数字。` };
  }
  return { ok: true, value: num };
}

export function buildModelPricePayload(form: ModelPriceFormInput): ValidationResult<ModelPrice> {
  const model = form.model.trim();
  if (!model || model.length > 512 || /[\u0000-\u001f\u007f]/.test(model)) {
    return { ok: false, error: '模型名称不能为空，最多 512 字节且不含控制字符。' };
  }
  const input = parseOptionalRate(form.input, '输入单价', 1_000_000);
  if (!input.ok) return input;
  const output = parseOptionalRate(form.output, '输出单价', 1_000_000);
  if (!output.ok) return output;
  const cacheRead = parseOptionalRate(form.cache_read, '缓存读单价', 1_000_000);
  if (!cacheRead.ok) return cacheRead;
  const cacheWrite = parseOptionalRate(form.cache_write, '缓存写单价', 1_000_000);
  if (!cacheWrite.ok) return cacheWrite;
  const perRequest = parseOptionalRate(form.per_request, '按次固定价', 1_000_000);
  if (!perRequest.ok) return perRequest;

  const saleRaw = form.sale_multiplier.trim() || '1';
  const sale = parseOptionalRate(saleRaw, '销售倍率', 1000);
  if (!sale.ok || sale.value === null) {
    return { ok: false, error: '销售倍率须为 0 或 0.000001–1000 之间的数字。' };
  }

  if ((input.value === null) !== (output.value === null)) {
    return { ok: false, error: '输入单价与输出单价须成对填写（或同时留空仅填按次固定价）。' };
  }
  if (input.value === null) {
    if (perRequest.value === null) {
      return { ok: false, error: '请填写输入/输出单价，或填写按次固定价（免费模型可填 0）。' };
    }
    if (cacheRead.value !== null || cacheWrite.value !== null) {
      return { ok: false, error: '仅按次计费的模型不可单独设置缓存单价。' };
    }
  }

  return {
    ok: true,
    value: {
      model,
      input: input.value,
      output: output.value,
      cache_read: cacheRead.value,
      cache_write: cacheWrite.value,
      per_request: perRequest.value,
      sale_multiplier: sale.value,
    },
  };
}

// --- Key Policy Validation & Helpers ---

export interface KeyPolicyFormInput {
  description: string;
  tagsText: string;
  expiresAtLocal: string;
  max_requests: string;
  max_cost: string;
  rpm: string;
  tpm: string;
  max_concurrency: string;
  allowedModelsText: string;
  allowed_upstreams: number[];
  excluded_upstreams: number[];
  upstreamWeightsText: string;
  sale_multiplier: string;
}

export function formatUnixToDateTimeLocal(sec: number | null | undefined): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '';
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseDateTimeLocalToUnix(raw: string): ValidationResult<number | null> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return { ok: false, error: '到期时间格式无效。' };
  const sec = Math.floor(ms / 1000);
  if (sec < 0 || sec > 253_402_300_799) {
    return { ok: false, error: '到期时间超出有效范围。' };
  }
  return { ok: true, value: sec };
}

export function formatUpstreamWeightsText(weights: Record<string, number> | undefined): string {
  if (!weights) return '';
  return Object.entries(weights)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([id, w]) => `${id}=${w}`)
    .join('\n');
}

export function keyPolicyToFormInput(policy: KeyPolicy | null | undefined): KeyPolicyFormInput {
  const p = policy ?? DEFAULT_KEY_POLICY;
  return {
    description: p.description ?? '',
    tagsText: (p.tags ?? []).join(', '),
    expiresAtLocal: formatUnixToDateTimeLocal(p.expires_at),
    max_requests: p.max_requests === null || p.max_requests === undefined ? '' : String(p.max_requests),
    max_cost: p.max_cost === null || p.max_cost === undefined ? '' : String(p.max_cost),
    rpm: p.rpm === null || p.rpm === undefined ? '' : String(p.rpm),
    tpm: p.tpm === null || p.tpm === undefined ? '' : String(p.tpm),
    max_concurrency: p.max_concurrency === null || p.max_concurrency === undefined ? '' : String(p.max_concurrency),
    allowedModelsText: (p.allowed_models ?? []).join('\n'),
    allowed_upstreams: [...(p.allowed_upstreams ?? [])],
    excluded_upstreams: [...(p.excluded_upstreams ?? [])],
    upstreamWeightsText: formatUpstreamWeightsText(p.upstream_weights),
    sale_multiplier: String(p.sale_multiplier ?? 1),
  };
}

export function buildKeyPolicyPayload(form: KeyPolicyFormInput): ValidationResult<KeyPolicy> {
  const description = form.description.trim();
  if ([...description].length > 512) {
    return { ok: false, error: '说明最多 512 个字符。' };
  }

  const tags = Array.from(
    new Set(
      form.tagsText
        .split(/[\r\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
  if (tags.length > 32 || tags.some((t) => [...t].length > 64 || /[\u0000-\u001f\u007f]/.test(t))) {
    return { ok: false, error: '标签最多 32 个，每个不超过 64 字符且不含控制字符。' };
  }

  const expires = parseDateTimeLocalToUnix(form.expiresAtLocal);
  if (!expires.ok) return expires;

  const parseOptInt = (raw: string, min: number, label: string): ValidationResult<number | null> => {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: null };
    if (!/^\d+$/.test(trimmed)) return { ok: false, error: `${label}须为整数。` };
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < min) {
      return { ok: false, error: `${label}须不小于 ${min}。` };
    }
    return { ok: true, value: n };
  };

  const maxRequests = parseOptInt(form.max_requests, 0, '累计请求上限');
  if (!maxRequests.ok) return maxRequests;
  const rpm = parseOptInt(form.rpm, 1, 'RPM 上限');
  if (!rpm.ok) return rpm;
  const tpm = parseOptInt(form.tpm, 1, 'TPM 上限');
  if (!tpm.ok) return tpm;
  const maxConcurrency = parseOptInt(form.max_concurrency, 1, '并发上限');
  if (!maxConcurrency.ok) return maxConcurrency;

  let maxCost: number | null = null;
  if (form.max_cost.trim() !== '') {
    const num = Number(form.max_cost.trim());
    if (!Number.isFinite(num) || num < 0 || num > 1_000_000_000 || (num > 0 && num < 1e-9)) {
      return { ok: false, error: '预算上限须为 0 或 1e-9 到 1,000,000,000 之间的美元金额。' };
    }
    maxCost = num;
  }

  const saleRaw = form.sale_multiplier.trim() || '1';
  const sale = parseOptionalRate(saleRaw, '销售倍率', 1000);
  if (!sale.ok || sale.value === null) {
    return { ok: false, error: '销售倍率须为 0 或 0.000001–1000 之间的数字。' };
  }

  const allowedModels = Array.from(
    new Set(
      form.allowedModelsText
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
  if (
    allowedModels.length > 64 ||
    allowedModels.some((expr) => expr === 're:' || expr.length > 256 || /[\u0000-\u001f\u007f]/.test(expr))
  ) {
    return { ok: false, error: '允许模型最多 64 条，每条不超过 256 字节，支持精确名、通配符或 re: 正则。' };
  }

  const allowedUpstreams = Array.from(new Set(form.allowed_upstreams.filter((id) => Number.isInteger(id) && id > 0))).sort(
    (a, b) => a - b
  );
  const excludedUpstreams = Array.from(new Set(form.excluded_upstreams.filter((id) => Number.isInteger(id) && id > 0))).sort(
    (a, b) => a - b
  );

  const upstreamWeights: Record<string, number> = {};
  const weightLines = form.upstreamWeightsText
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const line of weightLines) {
    const sepIdx = line.includes('=') ? line.indexOf('=') : line.indexOf(':');
    if (sepIdx <= 0) {
      return { ok: false, error: `上游权重格式无效：「${line}」，请使用「上游ID=权重」格式（如 3=1.5）。` };
    }
    const idStr = line.slice(0, sepIdx).trim();
    const wStr = line.slice(sepIdx + 1).trim();
    if (!/^\d+$/.test(idStr) || Number(idStr) <= 0) {
      return { ok: false, error: `上游权重中的站点 ID 无效：「${idStr}」。` };
    }
    const w = Number(wStr);
    if (!Number.isFinite(w) || w < 0.000001 || w > 1000) {
      return { ok: false, error: `站点 #${idStr} 的权重须在 0.000001 到 1000 之间。` };
    }
    upstreamWeights[idStr] = w;
  }

  return {
    ok: true,
    value: {
      description,
      tags,
      expires_at: expires.value,
      max_requests: maxRequests.value,
      max_cost: maxCost,
      rpm: rpm.value,
      tpm: tpm.value,
      max_concurrency: maxConcurrency.value,
      allowed_models: allowedModels,
      allowed_upstreams: allowedUpstreams,
      excluded_upstreams: excludedUpstreams,
      upstream_weights: upstreamWeights,
      sale_multiplier: sale.value,
    },
  };
}

// --- Operations & OAuth Validators ---

export function isPanelProvider(provider: string | null | undefined): provider is PanelProvider {
  return provider === 'newapi' || provider === 'oneapi' || provider === 'sub2api';
}

export function isOAuthProvider(provider: string | null | undefined): provider is OAuthProvider {
  return provider === 'codex' || provider === 'claude' || provider === 'gemini_cli' || provider === 'antigravity';
}

export function isValidAsciiToken(value: string, maxLen = 16384): boolean {
  if (!value || value.length > maxLen) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

export function validateHttpsUrl(raw: string, opts?: { disallowQuery?: boolean; disallowTrailingSlash?: boolean }): ValidationResult<string> {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\u0000-\u001f\u007f\\]/.test(trimmed)) {
    return { ok: false, error: '请输入有效的 HTTPS 地址，不可包含空白、控制字符或反斜杠。' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '请输入有效的 HTTPS 地址。' };
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.hash) {
    return { ok: false, error: '仅允许可信 HTTPS 地址，且不能包含用户名、密码或 # 片段。' };
  }
  if (opts?.disallowQuery && (parsed.search || trimmed.includes('?'))) {
    return { ok: false, error: '该地址不允许包含查询参数。' };
  }
  if (opts?.disallowTrailingSlash && parsed.pathname.endsWith('/')) {
    return { ok: false, error: 'WebDAV 地址必须指向具体文件（不能以 / 结尾）。' };
  }
  return { ok: true, value: trimmed };
}

export function validateOAuthRedirectUri(raw: string): ValidationResult<string> {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: '回调地址必须为本机回环 http://127.0.0.1:<端口>/oauth/callback。' };
  }
  const port = Number(parsed.port);
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.pathname !== '/oauth/callback' ||
    !Number.isInteger(port) ||
    port <= 0 ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password ||
    parsed.href !== trimmed
  ) {
    return { ok: false, error: '回调地址必须严格为 http://127.0.0.1:<端口>/oauth/callback（不含查询参数或多余斜杠）。' };
  }
  return { ok: true, value: trimmed };
}

export function buildCreatePanelAccountPayload(input: {
  upstream_id: number;
  base_url: string;
  provider: PanelProvider;
  label: string;
  access_token: string;
  user_id?: string;
  enabled?: boolean;
  auto_sync?: boolean;
  auto_checkin?: boolean;
  auto_notice?: boolean;
}): ValidationResult<CreatePanelAccountPayload> {
  const label = input.label.trim();
  if (!label || label.length > 96 || /[\u0000-\u001f\u007f]/.test(label)) {
    return { ok: false, error: '账号备注须为 1–96 个可见字符。' };
  }
  if (!Number.isInteger(input.upstream_id) || input.upstream_id <= 0) {
    return { ok: false, error: '请选择关联的上游站点。' };
  }
  const urlCheck = validateHttpsUrl(input.base_url);
  if (!urlCheck.ok) {
    return { ok: false, error: '托管账号仅支持 HTTPS 上游站点地址。' };
  }
  const accessToken = input.access_token.trim();
  if (!isValidAsciiToken(accessToken)) {
    return { ok: false, error: '请输入有效的面板访问令牌（仅可见 ASCII 字符）。' };
  }
  if (label.includes(accessToken)) {
    return { ok: false, error: '账号备注中不可包含访问令牌原文。' };
  }
  let userId = 0;
  if (input.user_id && input.user_id.trim()) {
    if (!/^\d+$/.test(input.user_id.trim())) {
      return { ok: false, error: '站点用户 ID 须为非负整数。' };
    }
    userId = Number(input.user_id.trim());
  }
  const autoCheckin = input.provider === 'sub2api' ? false : Boolean(input.auto_checkin);

  return {
    ok: true,
    value: {
      upstream_id: input.upstream_id,
      base_url: urlCheck.value,
      provider: input.provider,
      label,
      access_token: accessToken,
      user_id: userId,
      enabled: Boolean(input.enabled),
      auto_sync: Boolean(input.auto_sync),
      auto_checkin: autoCheckin,
      auto_notice: Boolean(input.auto_notice),
      confirm: true,
    },
  };
}

export function buildPatchOpsAccountPayload(input: {
  provider: string;
  base_url: string;
  label: string;
  enabled?: boolean;
  auto_sync?: boolean;
  auto_checkin?: boolean;
  auto_notice?: boolean;
  access_token?: string;
}): ValidationResult<PatchOpsAccountPayload> {
  const payload: PatchOpsAccountPayload = {
    base_url: input.base_url,
    confirm: true,
  };
  if (input.enabled !== undefined) payload.enabled = input.enabled;

  if (isPanelProvider(input.provider)) {
    if (input.auto_sync !== undefined) payload.auto_sync = input.auto_sync;
    if (input.auto_notice !== undefined) payload.auto_notice = input.auto_notice;
    if (input.auto_checkin !== undefined) {
      if (input.provider === 'sub2api' && input.auto_checkin) {
        return { ok: false, error: 'Sub2API 不支持自动签到。' };
      }
      payload.auto_checkin = input.auto_checkin;
    }
    const nextToken = (input.access_token ?? '').trim();
    if (nextToken) {
      if (!isValidAsciiToken(nextToken)) {
        return { ok: false, error: '新访问令牌格式无效（仅可见 ASCII 字符）。' };
      }
      if (input.label.includes(nextToken)) {
        return { ok: false, error: '访问令牌不可与账号备注重叠。' };
      }
      payload.access_token = nextToken;
    }
  }
  return { ok: true, value: payload };
}

export function buildOAuthStartPayload(input: {
  provider: OAuthProvider;
  upstream_id: number;
  base_url: string;
  label: string;
  client_id: string;
  client_secret?: string;
  authorize_url: string;
  token_url: string;
  redirect_uri: string;
  scope?: string;
  client_auth?: OAuthClientAuth;
  access_type?: OAuthAccessType | '';
  prompt?: OAuthPrompt | '';
}): ValidationResult<OAuthStartPayload> {
  const label = input.label.trim();
  if (!label || label.length > 96 || /[\u0000-\u001f\u007f]/.test(label)) {
    return { ok: false, error: '账号备注须为 1–96 个可见字符。' };
  }
  if (!Number.isInteger(input.upstream_id) || input.upstream_id <= 0) {
    return { ok: false, error: '请选择关联的上游站点。' };
  }
  const baseCheck = validateHttpsUrl(input.base_url);
  if (!baseCheck.ok) return { ok: false, error: 'OAuth 仅支持关联 HTTPS 上游站点。' };

  const authCheck = validateHttpsUrl(input.authorize_url, { disallowQuery: true });
  if (!authCheck.ok) return { ok: false, error: `授权端点无效：${authCheck.error}` };

  const tokenCheck = validateHttpsUrl(input.token_url, { disallowQuery: true });
  if (!tokenCheck.ok) return { ok: false, error: `令牌交换端点无效：${tokenCheck.error}` };

  const redirectCheck = validateOAuthRedirectUri(input.redirect_uri);
  if (!redirectCheck.ok) return redirectCheck;

  const clientId = input.client_id.trim();
  if (!isValidAsciiToken(clientId, 512)) {
    return { ok: false, error: 'Client ID 须为 1–512 位可见 ASCII 字符。' };
  }
  const clientAuth: OAuthClientAuth = input.client_auth === 'basic' ? 'basic' : 'body';
  const clientSecret = (input.client_secret ?? '').trim();
  if (clientAuth === 'basic' && !clientSecret) {
    return { ok: false, error: '使用 Basic 鉴权时必须填写 Client Secret。' };
  }
  const scope = (input.scope ?? '').trim();
  if (scope.length > 2048 || /[\u0000-\u001f\u007f]/.test(scope)) {
    return { ok: false, error: 'Scope 长度上限 2048 字符，不可含控制字符。' };
  }
  if (clientSecret) {
    if (!isValidAsciiToken(clientSecret)) {
      return { ok: false, error: 'Client Secret 仅允许可见 ASCII 字符。' };
    }
    if (
      label.includes(clientSecret) ||
      authCheck.value.includes(clientSecret) ||
      scope.includes(clientSecret) ||
      clientId.includes(clientSecret)
    ) {
      return { ok: false, error: '请勿将 Client Secret 写入备注、URL、Scope 或 Client ID。' };
    }
  }

  const payload: OAuthStartPayload = {
    provider: input.provider,
    upstream_id: input.upstream_id,
    base_url: baseCheck.value,
    label,
    client_id: clientId,
    authorize_url: authCheck.value,
    token_url: tokenCheck.value,
    redirect_uri: redirectCheck.value,
    scope,
    client_auth: clientAuth,
    confirm: true,
  };
  if (clientSecret) payload.client_secret = clientSecret;
  if (input.access_type === 'online' || input.access_type === 'offline') {
    payload.access_type = input.access_type;
  }
  if (input.prompt === 'consent' || input.prompt === 'select_account' || input.prompt === 'login') {
    payload.prompt = input.prompt;
  }
  return { ok: true, value: payload };
}

export function buildOAuthCompletePayload(state: string, code: string): ValidationResult<OAuthCompletePayload> {
  const s = state.trim();
  const c = code.trim();
  if (!isValidAsciiToken(s, 128) || s.length !== 43) {
    return { ok: false, error: 'State 格式无效（须为本次授权生成的 43 位标识）。' };
  }
  if (!isValidAsciiToken(c, 4096)) {
    return { ok: false, error: '请输入有效的授权码 Code。' };
  }
  return { ok: true, value: { state: s, code: c, confirm: true } };
}

// --- Notification & Backup Channel Validators ---

export function buildCreateChannelPayload(input: {
  kind: OpsChannelKind;
  label: string;
  enabled?: boolean;
  auto_upload?: boolean;
  webhookUrl?: string;
  webhookBearer?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  emailHost?: string;
  emailPort?: string;
  emailUsername?: string;
  emailPassword?: string;
  emailFrom?: string;
  emailTo?: string;
  webdavUrl?: string;
  webdavUsername?: string;
  webdavPassword?: string;
}): ValidationResult<{ payload: CreateOpsChannelPayload; secrets: string[] }> {
  const label = input.label.trim();
  if (!label || label.length > 96 || /[\u0000-\u001f\u007f]/.test(label)) {
    return { ok: false, error: '目标名称须为 1–96 个可见字符。' };
  }
  const enabled = Boolean(input.enabled);
  const autoUpload = Boolean(input.auto_upload);
  if (autoUpload && (input.kind !== 'webdav' || !enabled)) {
    return { ok: false, error: '仅已启用的 WebDAV 通道允许开启每日自动备份。' };
  }

  const secrets: string[] = [];

  if (input.kind === 'webhook') {
    const urlCheck = validateHttpsUrl(input.webhookUrl ?? '');
    if (!urlCheck.ok) return urlCheck;
    if (label.includes(urlCheck.value)) {
      return { ok: false, error: '名称中不可包含完整 Webhook URL。' };
    }
    const bearer = (input.webhookBearer ?? '').trim();
    if (bearer) {
      if (!isValidAsciiToken(bearer, 8192) || label.includes(bearer)) {
        return { ok: false, error: 'Bearer 令牌格式无效或与名称重叠。' };
      }
      secrets.push(bearer);
    }
    return {
      ok: true,
      value: {
        payload: {
          kind: 'webhook',
          label,
          enabled,
          auto_upload: false,
          settings: bearer ? { url: urlCheck.value, bearer } : { url: urlCheck.value },
          confirm: true,
        },
        secrets,
      },
    };
  }

  if (input.kind === 'telegram') {
    const botToken = (input.telegramBotToken ?? '').trim();
    const chatId = (input.telegramChatId ?? '').trim();
    const parts = botToken.split(':');
    if (
      parts.length !== 2 ||
      !/^\d+$/.test(parts[0]) ||
      parts[1].length < 16 ||
      !/^[A-Za-z0-9_-]+$/.test(parts[1]) ||
      label.includes(botToken)
    ) {
      return { ok: false, error: 'Telegram Bot Token 格式无效（应为 数字ID:密钥）。' };
    }
    if (!isValidAsciiToken(chatId, 128)) {
      return { ok: false, error: '请输入有效的 Telegram Chat ID。' };
    }
    secrets.push(botToken);
    return {
      ok: true,
      value: {
        payload: {
          kind: 'telegram',
          label,
          enabled,
          auto_upload: false,
          settings: { bot_token: botToken, chat_id: chatId },
          confirm: true,
        },
        secrets,
      },
    };
  }

  if (input.kind === 'email') {
    const host = (input.emailHost ?? '').trim();
    if (!host || host.length > 253 || !/^[A-Za-z0-9.-]+$/.test(host)) {
      return { ok: false, error: 'SMTP 主机名格式无效。' };
    }
    const portRaw = (input.emailPort ?? '465').trim();
    if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
      return { ok: false, error: 'SMTP 端口须为 1–65535 的整数（建议隐式 TLS 465）。' };
    }
    const username = (input.emailUsername ?? '').trim();
    const password = (input.emailPassword ?? '').trim();
    const from = (input.emailFrom ?? '').trim();
    const to = (input.emailTo ?? '').trim();
    if (!isValidAsciiToken(username)) return { ok: false, error: '请输入有效的 SMTP 用户名。' };
    if (!password || password.length > 8192 || /[\u0000-\u001f\u007f]/.test(password) || label.includes(password)) {
      return { ok: false, error: 'SMTP 密码无效或与名称重叠。' };
    }
    if (!from.includes('@') || !to.includes('@')) {
      return { ok: false, error: '请填写有效的发件人与收件人邮箱地址。' };
    }
    secrets.push(password);
    return {
      ok: true,
      value: {
        payload: {
          kind: 'email',
          label,
          enabled,
          auto_upload: false,
          settings: { host, port: Number(portRaw), username, password, from, to },
          confirm: true,
        },
        secrets,
      },
    };
  }

  // webdav
  const urlCheck = validateHttpsUrl(input.webdavUrl ?? '', { disallowQuery: true, disallowTrailingSlash: true });
  if (!urlCheck.ok) return urlCheck;
  const username = (input.webdavUsername ?? '').trim();
  const password = (input.webdavPassword ?? '').trim();
  if (!isValidAsciiToken(username) || username.includes(':')) {
    return { ok: false, error: 'WebDAV 用户名须为可见 ASCII 字符且不能含冒号。' };
  }
  if (!password || password.length > 8192 || /[\u0000-\u001f\u007f]/.test(password) || label.includes(password)) {
    return { ok: false, error: 'WebDAV 密码无效或与名称重叠。' };
  }
  secrets.push(password);
  return {
    ok: true,
    value: {
      payload: {
        kind: 'webdav',
        label,
        enabled,
        auto_upload: autoUpload,
        settings: { url: urlCheck.value, username, password },
        confirm: true,
      },
      secrets,
    },
  };
}

export function buildToggleChannelPayload(
  kind: string,
  enabled: boolean,
  autoUpload: boolean
): ToggleOpsChannelPayload {
  const effectiveAutoUpload = kind === 'webdav' && enabled ? Boolean(autoUpload) : false;
  return {
    enabled,
    auto_upload: effectiveAutoUpload,
    confirm: true,
  };
}

export function buildOneTimeDownloadPayload(input: {
  url: string;
  username: string;
  password: string;
}): ValidationResult<{ payload: OneTimeDownloadPayload; secrets: string[] }> {
  const urlCheck = validateHttpsUrl(input.url, { disallowQuery: true, disallowTrailingSlash: true });
  if (!urlCheck.ok) return urlCheck;
  const username = input.username.trim();
  const password = input.password.trim();
  if (!isValidAsciiToken(username) || username.includes(':')) {
    return { ok: false, error: 'WebDAV 用户名须为可见 ASCII 字符且不能含冒号。' };
  }
  if (!password || password.length > 8192 || /[\u0000-\u001f\u007f]/.test(password)) {
    return { ok: false, error: '请输入有效的 WebDAV 密码。' };
  }
  return {
    ok: true,
    value: {
      payload: { url: urlCheck.value, username, password, confirm: true },
      secrets: [password],
    },
  };
}

export function parseBackupArchiveJson(raw: string): ValidationResult<BackupArchive> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '请先选择或粘贴加密配置档案 JSON。' };
  }
  if (trimmed.length > BACKUP_ARCHIVE_MAX_BYTES + 4096) {
    return { ok: false, error: '配置档案体积超过 24 MiB 上限。' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: '配置档案不是有效的 JSON 格式。' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: '配置档案结构无效。' };
  }
  const rec = parsed as { format?: unknown; archive?: unknown };
  if (rec.format !== BACKUP_ARCHIVE_FORMAT && rec.format !== LEGACY_BACKUP_ARCHIVE_FORMAT) {
    return { ok: false, error: `档案格式不匹配，仅支持 ${BACKUP_ARCHIVE_FORMAT}。` };
  }
  if (typeof rec.archive !== 'string' || !rec.archive.trim() || rec.archive.length > BACKUP_ARCHIVE_MAX_BYTES) {
    return { ok: false, error: '加密档案内容缺失或超过大小限制。' };
  }
  return {
    ok: true,
    value: { format: rec.format, archive: rec.archive.trim() },
  };
}
