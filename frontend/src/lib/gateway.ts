// 职责: 提供 PrismGate 网关管理台纯领域逻辑与类型契约，对齐 docs/routing.md 与 Rust 后端全部接口字段、策略校验、计费余额/倍率格式化及错误脱敏。
// 关联文件:
//   frontend/src/api/client.ts
//   frontend/src/api/hooks.ts
//   frontend/src/pages/upstreams-page.tsx
//   frontend/src/pages/groups-page.tsx
//   frontend/src/pages/dashboard-page.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   0 是真实有效倍率与真实余额，严禁将 0 当作未知；QUOTA 不是 ISO 币种，禁止传给 Intl.NumberFormat currency。
//   切换 billing_provider 时必须重置 reserve 为 0，防止 USD 与 QUOTA 跨单位沿用旧阈值。

export const GATEWAY_API_BASE = 'http://127.0.0.1:8091/v1';

export type GroupRoutingStrategy =
  | 'priority'
  | 'lowest_cost'
  | 'fastest'
  | 'balanced'
  | 'weighted'
  | 'adaptive'
  | 'stable_first'
  | 'failover'
  | 'inherit';

export type GlobalDefaultStrategy = Exclude<GroupRoutingStrategy, 'inherit'>;

export const ALL_GROUP_STRATEGIES: readonly GroupRoutingStrategy[] = [
  'priority',
  'lowest_cost',
  'fastest',
  'balanced',
  'weighted',
  'adaptive',
  'stable_first',
  'failover',
  'inherit',
] as const;

export const GLOBAL_DEFAULT_STRATEGIES: readonly GlobalDefaultStrategy[] = [
  'priority',
  'lowest_cost',
  'fastest',
  'balanced',
  'weighted',
  'adaptive',
  'stable_first',
  'failover',
] as const;

export type BillingProvider = 'none' | 'sub2api' | 'newapi';
export type ProbeEndpoint = 'chat' | 'responses';
export type UpstreamProtocol = 'openai' | 'chat' | 'responses' | 'anthropic' | 'gemini';
export type SessionRole = 'admin' | 'operator' | 'viewer';

export interface SessionInfo {
  name: string;
  role: SessionRole;
  group_ids: number[] | null;
  workspace_id?: number | null;
}

export interface WorkspaceItem {
  id: number;
  name: string;
  group_ids: number[];
}

export interface OperatorItem {
  id: number;
  name: string;
  role: 'viewer' | 'operator';
  workspace_id: number;
  enabled: boolean;
  created_at: number;
}

export interface AccessResponse {
  workspaces: WorkspaceItem[];
  operators: OperatorItem[];
}

export interface GroupPolicy {
  strategy: GroupRoutingStrategy;
  breaker_enabled: boolean;
  failure_threshold: number;
  cooldown_seconds: number;
  recovery_threshold: number;
  probe_enabled: boolean;
  probe_interval_minutes: number;
  probe_all_models: boolean;
  max_attempts: number;
  same_site_retries: number;
  retry_delay_ms: number;
  sticky_seconds: number;
  queue_ms: number;
  slow_ttft_ms: number;
  min_tps: number;
  prompt_cache_sticky: boolean;
  max_output_tokens: number;
  model_fallbacks: Record<string, string[]>;
}

export const DEFAULT_GROUP_POLICY: GroupPolicy = {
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
};

export const GROUP_POLICY_BOUNDS = {
  failure_threshold: { min: 1, max: 50, defaultValue: 3 },
  cooldown_seconds: { min: 10, max: 86400, defaultValue: 60 },
  recovery_threshold: { min: 1, max: 10, defaultValue: 1 },
  probe_interval_minutes: { min: 1, max: 1440, defaultValue: 5 },
  max_attempts: { min: 1, max: 12, defaultValue: 3 },
  same_site_retries: { min: 0, max: 3, defaultValue: 0 },
  retry_delay_ms: { min: 0, max: 5000, defaultValue: 0 },
  sticky_seconds: { min: 0, max: 86400, defaultValue: 0 },
  queue_ms: { min: 0, max: 30000, defaultValue: 0 },
  slow_ttft_ms: { min: 0, max: 60000, defaultValue: 0 },
  min_tps: { min: 0, max: 1000, defaultValue: 0 },
  max_output_tokens: { min: 0, max: 2000000, defaultValue: 0 },
} as const;

export interface UpstreamOptions {
  protocol: UpstreamProtocol;
  weight: number;
  concurrency: number;
  rpm: number;
  sync_minutes: number;
  pattern: string;
  aliases: Record<string, string>;
  aliases_only: boolean;
  disabled_models: string[];
  mirrors: string[];
  probe_stream: boolean;
}

export const DEFAULT_UPSTREAM_OPTIONS: UpstreamOptions = {
  protocol: 'openai',
  weight: 100,
  concurrency: 0,
  rpm: 0,
  sync_minutes: 0,
  pattern: '',
  aliases: {},
  aliases_only: false,
  disabled_models: [],
  mirrors: [],
  probe_stream: false,
};

export const UPSTREAM_OPTIONS_BOUNDS = {
  weight: { min: 1, max: 10000, defaultValue: 100 },
  concurrency: { min: 0, max: 10000, defaultValue: 0 },
  rpm: { min: 0, max: 1000000, defaultValue: 0 },
  sync_minutes: { min: 0, max: 10080, defaultValue: 0 },
  maxMirrors: 4,
} as const;

export interface UpstreamOptionsView {
  options: UpstreamOptions;
  revision: number;
  has_proxy: boolean;
  header_names: string[];
  model_attempted_at: number | null;
  model_sync_error: string | null;
  primary_enabled: boolean;
}

export interface UpstreamCredentialItem {
  id: number;
  label: string;
  key_hint: string;
  enabled: boolean;
  billing: UpstreamBilling | null;
}

export interface NewApiVerifyResult {
  group_name: string | null;
  effective_ratio: number | null;
  source: string;
  token_id: number | null;
}

export interface DispatchLogItem {
  workload?: string;
  estimated_cost_nanos?: number | null;
  cost_source?: string | null;
  id?: number;
  request_id?: string;
  group_id?: number;
  upstream_id: number;
  credential_id?: number | null;
  model?: string;
  actual_model?: string | null;
  strategy?: string | null;
  kind: 'selected' | 'retry' | 'skipped' | 'candidate' | string;
  reason: string;
  multiplier?: number | null;
  price_source?: string | null;
  score?: number | null;
  created_at?: number;
}

export interface DispatchPreviewResponse {
  data: DispatchLogItem[];
  skipped: DispatchLogItem[];
  max_attempts: number;
}

export interface BulkImportItemPayload {
  name: string;
  base_url: string;
  api_key?: string;
  api_keys?: string[];
  group_ids: number[];
  enabled?: boolean;
  priority?: number;
  models?: string[];
  billing_provider?: BillingProvider;
  reserve?: number;
  manual_multiplier?: number;
  probe_model?: string;
  probe_endpoint?: ProbeEndpoint;
  options?: Omit<UpstreamOptions, 'mirrors'>;
}

export interface BulkImportRowResult {
  index: number;
  ok: boolean;
  result?: {
    id?: number;
    name?: string;
    base_url?: string;
    models?: string[];
    billing_provider?: BillingProvider;
  };
  error?: string;
}

export const PROBE_EXECUTION_LIMITS = {
  maxOutputTokens: 16,
  timeoutSeconds: 15,
} as const;

export interface HealthResponse {
  database?: "sqlite" | "postgres";
  status: string;
  version: string;
  service: string;
}

export interface GroupItem {
  id: number;
  name: string;
  upstream_count: number;
  key_count: number;
  created_at: number;
  policy?: GroupPolicy;
  policy_revision?: number;
}

export interface UpstreamBilling {
  balance: number | null;
  currency: string;
  group_name: string | null;
  group_ratio: number | null;
  effective_ratio: number | null;
  source: string;
  multiplier: number | null;
  price_source: string;
  checked_at: number | null;
  attempted_at: number | null;
  error: string | null;
  stale: boolean;
  status: string;
  blocked_reason: string | null;
}

export interface UpstreamItem {
  id: number;
  name: string;
  base_url: string;
  group_ids: number[];
  models: string[];
  enabled: boolean;
  priority: number;
  key_hint: string;
  last_sync_at: number | null;
  revision: number;
  billing_provider?: BillingProvider;
  reserve?: number;
  manual_multiplier?: number;
  probe_model?: string;
  probe_endpoint?: ProbeEndpoint;
  billing?: UpstreamBilling | null;
  options?: Partial<UpstreamOptions>;
  primary_enabled?: boolean;
  credential_count?: number;
  model_sync_error?: string | null;
}

export interface DownstreamKeyItem {
  id: number;
  name: string;
  group_id: number;
  key_hint: string;
  enabled: boolean;
  created_at: number;
}

export interface CreatedDownstreamKey {
  id: number;
  name: string;
  group_id: number;
  key_hint: string;
  enabled: boolean;
  key: string;
}

export interface AttemptItem {
  ttft_ms?: number | null;
  output_tps?: number | null;
  output_tokens?: number | null;
  id: number;
  request_id: string;
  key_id: number;
  group_id: number;
  upstream_id: number;
  model: string;
  endpoint: string;
  status: number;
  reason: string;
  elapsed_ms: number;
  stream: boolean;
  created_at: number;
  upstream_name: string | null;
  group_name: string | null;
  key_name: string | null;
  strategy?: string | null;
  multiplier?: number | null;
  price_source?: string | null;
}

export interface RoutingHealth {
  state: 'unknown' | 'healthy' | 'degraded' | 'open' | 'half_open' | string;
  failures: number;
  successes: number;
  last_checked_at: number | null;
  retry_at: number | null;
  latency_ms: number;
  reason: string;
  busy: boolean;
}

export interface RoutingCredentialState {
  credential_id: number;
  health: RoutingHealth;
  blocked_reason: string | null;
}

export interface RoutingModelState {
  group_id: number;
  upstream_id: number;
  model: string;
  probe_model: boolean;
  last_probe_at: number | null;
  blocked_reason: string | null;
  health: RoutingHealth;
  available_credentials?: number;
  credentials?: RoutingCredentialState[];
}

export interface RoutingEvent {
  id: number;
  group_id: number;
  upstream_id: number;
  model: string;
  created_at: number;
  kind: 'manual_probe' | 'probe' | 'opened' | 'recovered' | 'reset' | string;
  reason: string;
  latency_ms: number;
}

export interface RoutingResponse {
  data: RoutingModelState[];
  events: RoutingEvent[];
  server_time: number;
}

export interface ProbeResult {
  ok: boolean;
  reason: string;
  latency_ms: number;
}

export interface UpstreamFormInput {
  name: string;
  base_url: string;
  api_key: string;
  group_ids: number[];
  modelsText: string;
  priority: number | string;
  enabled: boolean;
  billing_provider?: BillingProvider;
  reserve?: number | string;
  manual_multiplier?: number | string;
  probe_model?: string;
  probe_endpoint?: ProbeEndpoint;
  protocol?: UpstreamProtocol;
}

export interface CreateUpstreamPayload {
  name: string;
  base_url: string;
  api_key: string;
  group_ids: number[];
  enabled: boolean;
  priority: number;
  models?: string[];
  billing_provider?: BillingProvider;
  reserve?: number;
  manual_multiplier?: number;
  probe_model?: string;
  probe_endpoint?: ProbeEndpoint;
  options?: Omit<UpstreamOptions, 'mirrors'>;
}

export interface PatchUpstreamPayload {
  name?: string;
  base_url?: string;
  api_key?: string;
  group_ids?: number[];
  models?: string[];
  enabled?: boolean;
  priority?: number;
  billing_provider?: BillingProvider;
  reserve?: number;
  manual_multiplier?: number;
  probe_model?: string;
  probe_endpoint?: ProbeEndpoint;
  revision: number;
}

export interface AggregatedModelEntry {
  model: string;
  groupIds: number[];
  enabledUpstreamCount: number;
  totalUpstreamCount: number;
  sources: Array<{
    id: number;
    name: string;
    base_url: string;
    priority: number;
    enabled: boolean;
    group_ids: number[];
    key_hint: string;
    multiplier: number | null;
    price_source: string;
    blocked_reason: string | null;
    actual_model?: string;
    is_alias?: boolean;
    disabled?: boolean;
  }>;
}

export interface DashboardMetrics {
  upstreamsTotal: number;
  upstreamsEnabled: number;
  upstreamsDisabled: number;
  upstreamsBlocked: number;
  groupsTotal: number;
  keysTotal: number;
  keysEnabled: number;
  uniqueEnabledModels: number;
  sampleCount: number;
  successCount: number;
  failureCount: number;
  successRate: number | null;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  trendPoints: Array<{
    id: number;
    elapsed_ms: number;
    ok: boolean;
    status: number;
    model: string;
    created_at: number;
  }>;
}

export const ATTEMPT_REASON_LABELS: Record<string, string> = {
  ok: '成功',
  cancelled: '客户端取消',
  client_error: '参数被上游拒绝（4xx）',
  upstream_auth: '上游鉴权失败',
  rate_limited: '上游限流（429）',
  upstream_timeout: '上游请求超时',
  upstream_error: '上游服务异常',
  transport_error: '网络连接失败',
  first_byte_timeout: '首字节超时',
  body_timeout: '响应体超时',
  stream_timeout: '流式空闲超时',
  invalid_response: '响应格式无效',
  empty_response: '上游空响应',
  incomplete_stream: '流式响应中断',
  stream_error: '流式传输错误',
  low_balance: '余额不足',
  invalid_credentials: '上游密钥失效',
  disabled: '站点已停用',
  open: '熔断冷却中',
  half_open_busy: '半开试探占用',
  reset: '手动重置',
};

export const BILLING_PROVIDER_LABELS: Record<BillingProvider, string> = {
  none: '关闭自动同步',
  sub2api: 'Sub2API（美元 USD）',
  newapi: 'New API（站内额度 QUOTA）',
};

export const BILLING_STATUS_LABELS: Record<string, string> = {
  disabled: '未启用计费',
  pending: '计费待同步',
  ok: '计费已同步',
  stale: '报价已过期',
  error: '计费查询失败',
  low_balance: '余额不足',
  invalid_credentials: '密钥失效',
};

export const BILLING_SOURCE_LABELS: Record<string, string> = {
  billing: '账单接口',
  usage: '用量接口',
  log: '历史消费（仅参考）',
  pricing: '公开报价（仅参考）',
  pricing_log: '历史+公开价（仅参考）',
  '': '无',
};

export const PRICE_SOURCE_LABELS: Record<string, string> = {
  manual: '手动倍率',
  effective: '实时有效倍率',
  unknown: '未知',
};

export const STRATEGY_LABELS: Record<string, string> = {
  priority: '优先级轮询',
  lowest_cost: '最低成本优先',
  fastest: '速度优先（TTFT/TPS）',
  balanced: '性价比优先（价格+速度）',
  weighted: '加权随机',
  adaptive: '自适应评分',
  stable_first: '稳定优先',
  failover: '主备切换',
  inherit: '跟随全局默认',
};

export const STRATEGY_DESCRIPTIONS: Record<GroupRoutingStrategy, string> = {
  priority: '同优先级内均匀轮询，适合等价多站分摊流量。',
  lowest_cost: '同优先级内按采购单价或有效倍率升序尝试（含 0×），未知价格排后。',
  fastest: '基于实时首字延迟（TTFT）和输出速度（TPS）优先选择最快上游。',
  balanced: '综合真实采购成本、首字延迟（TTFT）、输出速度（TPS）和错误率打分。',
  weighted: '按站点权重与下游 Key 指定权重乘积加权随机选路。',
  adaptive: '综合近期失败、首字耗时、活动请求量、倍率与权重动态评分。',
  stable_first: '优先选择低故障、低延迟的稳定上游渠道。',
  failover: '同优先级内权重高者为主，同权重按站点 ID 顺序主备切换。',
  inherit: '跟随网关全局默认选路策略（无法嵌套选择跟随默认）。',
};

export const UPSTREAM_PROTOCOL_LABELS: Record<UpstreamProtocol, string> = {
  openai: 'OpenAI 兼容（Chat / Responses）',
  chat: '仅 Chat Completions（自动转换 Responses）',
  responses: 'OpenAI Responses（统一转 Responses）',
  anthropic: 'Anthropic Messages (/v1/messages)',
  gemini: 'Google Gemini (/v1beta)',
};

export const SESSION_ROLE_LABELS: Record<SessionRole, string> = {
  admin: '全局管理员',
  operator: '项目操作员',
  viewer: '项目只读成员',
};

export const DISPATCH_KIND_LABELS: Record<string, string> = {
  selected: '已选中',
  retry: '重试切换',
  skipped: '已跳过',
  candidate: '候选',
};

export const DISPATCH_REASON_LABELS: Record<string, string> = {
  workload_excluded: '分组图片策略已排除',
  image_unsupported: '上游不支持图片接口',
  ...ATTEMPT_REASON_LABELS,
  fastest: '速度优先',
  balanced: '性价比优先',
  slow_demoted: '响应偏慢（已降权）',
  prompt_cache_affinity: '命中缓存前缀粘性',
  model_fallback: '模型自动降级',
  recent_failure: '近期曾失败（降权）',
  session_affinity: '命中会话固定',
  credential_cooling: '凭据冷却中',
  circuit_open: '熔断冷却中',
  concurrency_limit: '达到并发上限',
  queue_timeout: '并发排队超时',
  mirror: '切换备用镜像',
  same_site_retry: '同站重试',
  rpm_limit: '达到 RPM 上限',
  key_excluded: '被下游 Key 排除',
  key_not_allowed: '不在 Key 允许上游中',
  model_disabled: '模型已被禁用',
  no_credentials: '无可用上游凭据',
};

export const HEALTH_STATE_LABELS: Record<string, string> = {
  unknown: '未检测',
  healthy: '健康',
  degraded: '降级',
  open: '已熔断',
  half_open: '半开试探',
};

export const ROUTING_EVENT_KIND_LABELS: Record<string, string> = {
  manual_probe: '手动探测',
  probe: '定时探测',
  opened: '触发熔断',
  recovered: '自动恢复',
  reset: '手动重置',
};

export const BLOCKED_REASON_LABELS: Record<string, string> = {
  no_credentials: '无可用凭据',
  credential_cooling: '凭据冷却中',
  disabled: '站点停用',
  low_balance: '余额不足',
  invalid_credentials: '密钥失效',
  open: '熔断冷却中',
  half_open_busy: '半开试探中',
};

const BACKEND_ERROR_MAP = new Map<string, string>([
  ['Missing or invalid API key', '管理员令牌无效或已过期，请重新登录。'],
  ['Cross-origin calls are disabled', '后端拒绝了跨站请求，请通过同源代理（127.0.0.1:5174）访问。'],
  ['Name must contain 1 to 80 printable characters', '名称长度须为 1–80 个可打印字符。'],
  ['Unknown group', '所选分组不存在，请刷新后重试。'],
  ['Unknown key', '目标下游密钥不存在或已删除。'],
  ['Nothing to update', '未检测到可更新的字段。'],
  ['Limit must be 1 to 200', '查询条数必须在 1 到 200 之间。'],
  ['Invalid upstream parameters', '上游参数格式无效，请检查输入项。'],
  ['Upstream not found', '目标上游不存在或已删除。'],
  [
    'Use an HTTPS base URL or HTTP on loopback without credentials, query or fragment',
    'Base URL 仅支持 HTTPS（或本机回环 HTTP），且不可含用户名密码、查询参数或 # 片段。',
  ],
  ['Invalid upstream api_key', '上游 API Key 格式无效（仅允许可见 ASCII 字符，长度 1–4096）。'],
  ['Invalid model list', '模型列表格式无效（模型名不可含空白或控制字符）。'],
  ['Invalid upstream model list', '上游返回的模型列表为空或格式无效，请检查上游或手动填写模型。'],
  ['Could not fetch upstream models', '自动拉取上游 /v1/models 失败，请检查地址与密钥，或手动填写模型。'],
  ['Upstream changed, reload before retrying', '该上游已在别处更新（revision 冲突），已刷新最新状态，请重试。'],
  ['Group policy changed, reload before retrying', '分组策略已在别处更新（版本冲突），请刷新最新策略后重试。'],
  ['Invalid upstream name', '站点名称长度须为 1–128 个可打印字符。'],
  ['priority must be between 0 and 10000', '优先级须为 0–10000 之间的整数（数字越小越先用）。'],
  ['Select at least one valid group', '请至少选择一个有效分组。'],
  ['Missing base_url', '请填写上游 Base URL。'],
  ['Keep api_key out of public upstream fields', '请勿在站点名称、Base URL 或模型列表中包含上游 API Key。'],
  ['Supply api_key for a new upstream URL', '变更 Base URL 后必须重新输入新的上游 API Key。'],
  ['Name already exists', '名称已存在（不区分大小写），请换一个名称。'],
  ['Group is in use or no longer exists', '该分组仍被上游站点或下游密钥引用，请先解除绑定后再删除。'],
  ['Record not found', '目标记录不存在或已被删除。'],
  ['Internal gateway error', '网关内部错误，请稍后重试。'],
]);

export function formatModelFallbacksText(map: Record<string, string[]> | null | undefined): string {
  if (!map || typeof map !== 'object') return '';
  return Object.entries(map)
    .filter(([k, list]) => k.trim() && Array.isArray(list) && list.length > 0)
    .map(([k, list]) => `${k} = ${list.join(', ')}`)
    .join('\n');
}

export function parseModelFallbacksText(raw: string): {
  fallbacks: Record<string, string[]>;
  error?: string;
} {
  const fallbacks: Record<string, string[]> = {};
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (lines.length > 64) {
    return { fallbacks, error: '单个分组最多配置 64 条模型降级规则。' };
  }
  const validToken = (s: string) => s.length > 0 && s.length <= 512 && !/[\s\u0000-\u001f\u007f]/.test(s);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const eq = line.indexOf('=');
    const arrow = line.indexOf('->');
    const sepIndex = eq >= 0 ? eq : arrow;
    const sepLen = eq >= 0 ? 1 : 2;
    if (sepIndex <= 0) {
      return { fallbacks, error: `第 ${i + 1} 行格式应为「源模型 = 备用模型1, 备用模型2」。` };
    }
    const source = line.slice(0, sepIndex).trim();
    const rhs = line.slice(sepIndex + sepLen).trim();
    if (source !== '*' && !validToken(source)) {
      return { fallbacks, error: `第 ${i + 1} 行源模型名称无效。` };
    }
    const targets = rhs
      .split(/[,，>]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (targets.length === 0 || targets.length > 8) {
      return { fallbacks, error: `第 ${i + 1} 行须填写 1–8 个备用模型。` };
    }
    const seen = new Set<string>();
    for (const t of targets) {
      if (!validToken(t) || t === '*' || t === source || seen.has(t)) {
        return { fallbacks, error: `第 ${i + 1} 行备用模型「${t}」无效、重复或与源模型相同。` };
      }
      seen.add(t);
    }
    fallbacks[source] = targets;
  }
  return { fallbacks };
}

export function normalizeGroupPolicy(raw: Partial<GroupPolicy> | null | undefined): GroupPolicy {
  if (!raw) return { ...DEFAULT_GROUP_POLICY, model_fallbacks: {} };
  const strategy: GroupRoutingStrategy = (ALL_GROUP_STRATEGIES as readonly string[]).includes(String(raw.strategy))
    ? (raw.strategy as GroupRoutingStrategy)
    : DEFAULT_GROUP_POLICY.strategy;
  const pickInt = (val: unknown, fallback: number) =>
    typeof val === 'number' && Number.isInteger(val) ? val : fallback;
  const model_fallbacks: Record<string, string[]> = {};
  if (raw.model_fallbacks && typeof raw.model_fallbacks === 'object') {
    for (const [k, list] of Object.entries(raw.model_fallbacks)) {
      if (typeof k === 'string' && k.trim() && Array.isArray(list)) {
        const clean = list.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
        if (clean.length > 0) model_fallbacks[k.trim()] = clean;
      }
    }
  }
  return {
    strategy,
    breaker_enabled: raw.breaker_enabled ?? DEFAULT_GROUP_POLICY.breaker_enabled,
    failure_threshold: pickInt(raw.failure_threshold, DEFAULT_GROUP_POLICY.failure_threshold),
    cooldown_seconds: pickInt(raw.cooldown_seconds, DEFAULT_GROUP_POLICY.cooldown_seconds),
    recovery_threshold: pickInt(raw.recovery_threshold, DEFAULT_GROUP_POLICY.recovery_threshold),
    probe_enabled: raw.probe_enabled ?? DEFAULT_GROUP_POLICY.probe_enabled,
    probe_interval_minutes: pickInt(raw.probe_interval_minutes, DEFAULT_GROUP_POLICY.probe_interval_minutes),
    probe_all_models: raw.probe_all_models ?? DEFAULT_GROUP_POLICY.probe_all_models,
    max_attempts: pickInt(raw.max_attempts, DEFAULT_GROUP_POLICY.max_attempts),
    same_site_retries: pickInt(raw.same_site_retries, DEFAULT_GROUP_POLICY.same_site_retries),
    retry_delay_ms: pickInt(raw.retry_delay_ms, DEFAULT_GROUP_POLICY.retry_delay_ms),
    sticky_seconds: pickInt(raw.sticky_seconds, DEFAULT_GROUP_POLICY.sticky_seconds),
    queue_ms: pickInt(raw.queue_ms, DEFAULT_GROUP_POLICY.queue_ms),
    slow_ttft_ms: pickInt(raw.slow_ttft_ms, DEFAULT_GROUP_POLICY.slow_ttft_ms),
    min_tps: pickInt(raw.min_tps, DEFAULT_GROUP_POLICY.min_tps),
    prompt_cache_sticky: raw.prompt_cache_sticky ?? DEFAULT_GROUP_POLICY.prompt_cache_sticky,
    max_output_tokens: pickInt(raw.max_output_tokens, DEFAULT_GROUP_POLICY.max_output_tokens),
    model_fallbacks,
  };
}

export function validateGroupPolicy(policy: GroupPolicy): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!(ALL_GROUP_STRATEGIES as readonly string[]).includes(policy.strategy)) {
    errors.strategy = '请选择有效的调度策略。';
  }
  const checkBound = (
    key: keyof typeof GROUP_POLICY_BOUNDS,
    value: number,
    label: string,
    unit = ''
  ) => {
    const { min, max } = GROUP_POLICY_BOUNDS[key];
    if (!Number.isInteger(value) || value < min || value > max) {
      errors[key] = `${label}须为 ${min}–${max}${unit} 的整数。`;
    }
  };
  checkBound('failure_threshold', policy.failure_threshold, '连续失败阈值');
  checkBound('cooldown_seconds', policy.cooldown_seconds, '熔断冷却时长', ' 秒');
  checkBound('recovery_threshold', policy.recovery_threshold, '恢复所需连续成功次数');
  checkBound('probe_interval_minutes', policy.probe_interval_minutes, '定时探测间隔', ' 分钟');
  checkBound('max_attempts', policy.max_attempts, '总尝试次数上限');
  checkBound('same_site_retries', policy.same_site_retries, '同站额外重试轮数');
  checkBound('retry_delay_ms', policy.retry_delay_ms, '重试等待延迟', ' 毫秒');
  checkBound('sticky_seconds', policy.sticky_seconds, '会话固定时长', ' 秒');
  checkBound('queue_ms', policy.queue_ms, '并发排队上限', ' 毫秒');
  checkBound('slow_ttft_ms', policy.slow_ttft_ms ?? 0, '慢站首字阈值', ' 毫秒');
  checkBound('min_tps', policy.min_tps ?? 0, '慢站最低速度', ' Token/s');
  checkBound('max_output_tokens', policy.max_output_tokens ?? 0, '单次最大输出上限', ' Token');
  const fbEntries = Object.entries(policy.model_fallbacks ?? {});
  if (fbEntries.length > 64) {
    errors.model_fallbacks = '单个分组最多配置 64 条模型降级规则。';
  } else {
    for (const [source, targets] of fbEntries) {
      if (!source || !Array.isArray(targets) || targets.length === 0 || targets.length > 8) {
        errors.model_fallbacks = '每条模型降级规则须包含 1–8 个备用模型。';
        break;
      }
      if (targets.some((t) => !t || t === '*' || t === source) || new Set(targets).size !== targets.length) {
        errors.model_fallbacks = '模型降级目标不可重复、不可为通配符或指向自身。';
        break;
      }
    }
  }
  return errors;
}

export function normalizeUpstreamOptions(raw: Partial<UpstreamOptions> | null | undefined): UpstreamOptions {
  if (!raw) return { ...DEFAULT_UPSTREAM_OPTIONS, aliases: {}, disabled_models: [], mirrors: [] };
  const protocol: UpstreamProtocol =
    raw.protocol === 'chat' || raw.protocol === 'responses' || raw.protocol === 'anthropic' || raw.protocol === 'gemini'
      ? raw.protocol
      : 'openai';
  const pickInt = (val: unknown, fallback: number) =>
    typeof val === 'number' && Number.isInteger(val) ? val : fallback;
  const aliases: Record<string, string> = {};
  if (raw.aliases && typeof raw.aliases === 'object') {
    for (const [k, v] of Object.entries(raw.aliases)) {
      if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) {
        aliases[k.trim()] = v.trim();
      }
    }
  }
  return {
    protocol,
    weight: pickInt(raw.weight, DEFAULT_UPSTREAM_OPTIONS.weight),
    concurrency: pickInt(raw.concurrency, DEFAULT_UPSTREAM_OPTIONS.concurrency),
    rpm: pickInt(raw.rpm, DEFAULT_UPSTREAM_OPTIONS.rpm),
    sync_minutes: pickInt(raw.sync_minutes, DEFAULT_UPSTREAM_OPTIONS.sync_minutes),
    pattern: typeof raw.pattern === 'string' ? raw.pattern : '',
    aliases,
    aliases_only: Boolean(raw.aliases_only),
    disabled_models: Array.isArray(raw.disabled_models)
      ? Array.from(new Set(raw.disabled_models.filter((m): m is string => typeof m === 'string' && Boolean(m.trim()))))
      : [],
    mirrors: Array.isArray(raw.mirrors)
      ? Array.from(new Set(raw.mirrors.filter((m): m is string => typeof m === 'string' && Boolean(m.trim()))))
      : [],
    probe_stream: Boolean(raw.probe_stream),
  };
}

export function validateUpstreamOptions(
  options: UpstreamOptions,
  baseUrl?: string
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!['openai', 'chat', 'responses', 'anthropic', 'gemini'].includes(options.protocol)) {
    errors.protocol = '请选择有效的上游协议。';
  }
  if (!Number.isInteger(options.weight) || options.weight < 1 || options.weight > 10000) {
    errors.weight = '站点权重须为 1–10000 的整数。';
  }
  if (!Number.isInteger(options.concurrency) || options.concurrency < 0 || options.concurrency > 10000) {
    errors.concurrency = '并发上限须为 0–10000 的整数（0 表示不限）。';
  }
  if (!Number.isInteger(options.rpm) || options.rpm < 0 || options.rpm > 1000000) {
    errors.rpm = 'RPM 上限须为 0–1000000 的整数（0 表示不限）。';
  }
  if (!Number.isInteger(options.sync_minutes) || options.sync_minutes < 0 || options.sync_minutes > 10080) {
    errors.sync_minutes = '定时同步间隔须为 0–10080 分钟（0 表示关闭）。';
  }
  if (options.pattern.trim()) {
    try {
      new RegExp(options.pattern.trim());
    } catch {
      errors.pattern = '同步筛选正则表达式语法无效。';
    }
  }
  if (options.mirrors.length > UPSTREAM_OPTIONS_BOUNDS.maxMirrors) {
    errors.mirrors = `镜像地址最多 ${UPSTREAM_OPTIONS_BOUNDS.maxMirrors} 个。`;
  } else {
    const baseIsHttps = Boolean(baseUrl && baseUrl.trim().toLowerCase().startsWith('https://'));
    for (const mirror of options.mirrors) {
      const checked = normalizeBaseUrlForCompare(mirror);
      if (!checked.ok) {
        errors.mirrors = `镜像地址无效：${checked.error}`;
        break;
      }
      if (baseIsHttps && !checked.value.startsWith('https://')) {
        errors.mirrors = '主站点为 HTTPS 时，禁止将镜像地址降级为 HTTP。';
        break;
      }
    }
  }
  return errors;
}

export function isAdminRole(role: SessionRole | null | undefined): boolean {
  return role === 'admin';
}

export function canToggleDownstreamKey(role: SessionRole | null | undefined): boolean {
  return role === 'admin' || role === 'operator';
}

export function canResetGroupModel(role: SessionRole | null | undefined): boolean {
  return role === 'admin' || role === 'operator';
}

const ADMIN_ONLY_PATHS = ['/access', '/playground', '/usage', '/market', '/operations', '/backup', '/updates', '/statistics', '/archives', '/procurement'] as const;

export function canAccessRoute(role: SessionRole | null | undefined, pathname: string): boolean {
  if (!role) return false;
  if (role === 'admin') return true;
  return !ADMIN_ONLY_PATHS.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/**
 * 切换计费平台（单位在 USD / QUOTA / 无 之间变化）时一律重置保留额为 0。
 */
export function resolveReserveOnProviderChange(
  prevProvider: BillingProvider,
  nextProvider: BillingProvider,
  currentReserve: string
): string {
  if (prevProvider !== nextProvider) {
    return '0';
  }
  return currentReserve;
}

export function getBillingUnitLabel(provider: BillingProvider | undefined): string {
  if (provider === 'sub2api') return 'USD（美元）';
  if (provider === 'newapi') return 'QUOTA（站内额度）';
  return '无单位';
}

export function isReferenceOnlyBillingSource(source: string | null | undefined): boolean {
  return source === 'log' || source === 'pricing' || source === 'pricing_log';
}

export function formatBillingBalance(balance: number | null | undefined, currency: string | null | undefined): string {
  if (typeof balance !== 'number' || !Number.isFinite(balance)) {
    return '未知 / 不限额';
  }
  const cur = (currency ?? '').trim().toUpperCase();
  if (cur === 'USD') {
    const abs = Math.abs(balance);
    const maxFrac = abs > 0 && abs < 0.01 ? 4 : 2;
    const formatted = new Intl.NumberFormat('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: maxFrac,
    }).format(balance);
    return `$${formatted}`;
  }
  const numStr = new Intl.NumberFormat('en-US', {
    maximumFractionDigits: 4,
  }).format(balance);
  if (cur === 'QUOTA') {
    return `${numStr} QUOTA`;
  }
  return cur ? `${numStr} ${cur}` : numStr;
}

export function formatMultiplierValue(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (value === 0) return '0×';
  const rounded = Number(value.toFixed(4));
  return `${rounded}×`;
}

export interface UpstreamHealthSummary {
  kind: 'disabled' | 'blocked' | 'open' | 'partial_open' | 'degraded' | 'half_open' | 'healthy' | 'unknown';
  label: string;
  detail: string;
  counts: {
    total: number;
    healthy: number;
    degraded: number;
    open: number;
    half_open: number;
    unknown: number;
  };
  blockedReason: string | null;
}

// 多个组件和移动、桌面视图共用同一份快照。只按站点分桶一次，
// 避免在每行渲染时都遍历全部分组的模型记录。
export function indexUpstreamHealth(
  upstreams: readonly UpstreamItem[],
  routingRows: readonly RoutingModelState[]
): ReadonlyMap<number, UpstreamHealthSummary> {
  const buckets = new Map<number, RoutingModelState[]>();
  for (const row of routingRows) {
    const bucket = buckets.get(row.upstream_id);
    if (bucket) bucket.push(row);
    else buckets.set(row.upstream_id, [row]);
  }
  const result = new Map<number, UpstreamHealthSummary>();
  for (const upstream of upstreams) {
    result.set(upstream.id, summarizeUpstreamRoutingHealth(upstream, buckets.get(upstream.id) ?? []));
  }
  return result;
}

/**
 * 聚合单个上游在所有分组/模型上的真实健康状态：
 * - 区分计费受限、全熔断与部分熔断，不会因单个分组熔断把其他分组正常的站标作整体故障。
 */
export function summarizeUpstreamRoutingHealth(
  upstream: Pick<UpstreamItem, 'id' | 'enabled' | 'billing' | 'options'>,
  routingRows: readonly RoutingModelState[]
): UpstreamHealthSummary {
  const counts = { total: 0, healthy: 0, degraded: 0, open: 0, half_open: 0, unknown: 0 };
  const aliases = upstream.options?.aliases ?? {};
  const targets = new Set(Object.values(aliases));
  const disabled = new Set(upstream.options?.disabled_models);
  let hasAvailableCredential = false;
  let missingCredentials = 0;
  for (const row of routingRows) {
    if (row.upstream_id !== upstream.id || row.blocked_reason === 'disabled' || disabled.has(row.model)) continue;
    if (!targets.has(row.model) && (upstream.options?.aliases_only || Object.hasOwn(aliases, row.model))) continue;
    if (row.available_credentials != null && row.available_credentials > 0) hasAvailableCredential = true;
    if (row.blocked_reason === 'no_credentials') missingCredentials++;
    counts.total += 1;
    const st = row.health.state;
    if (st === 'healthy') counts.healthy += 1;
    else if (st === 'degraded') counts.degraded += 1;
    else if (st === 'open') counts.open += 1;
    else if (st === 'half_open') counts.half_open += 1;
    else counts.unknown += 1;
  }

  if (!upstream.enabled) {
    return {
      kind: 'disabled',
      label: '已停用',
      detail: '暂停转发与自动同步',
      counts,
      blockedReason: 'disabled',
    };
  }

  // 主密钥余额不足不代表凭据池中的其他密钥也无法转发。
  const blocked = counts.total > 0 && missingCredentials === counts.total
    ? 'no_credentials'
    : hasAvailableCredential ? null : upstream.billing?.blocked_reason ?? null;
  if (blocked) {
    return {
      kind: 'blocked',
      label: BLOCKED_REASON_LABELS[blocked] ?? blocked,
      detail: '计费或凭据受限，暂停转发',
      counts,
      blockedReason: blocked,
    };
  }

  if (counts.total === 0 || counts.unknown === counts.total) {
    return {
      kind: 'unknown',
      label: '未检测',
      detail: counts.total > 0 ? `${counts.total} 项尚未产生有效结果` : '暂无模型检测数据',
      counts,
      blockedReason: null,
    };
  }

  if (counts.open > 0) {
    const others = counts.total - counts.open;
    if (others === 0) {
      return {
        kind: 'open',
        label: '已熔断',
        detail: `全部 ${counts.open} 项熔断冷却中`,
        counts,
        blockedReason: 'open',
      };
    }
    const otherPart =
      counts.healthy > 0 ? `${counts.healthy} 项健康` : `${others} 项未熔断`;
    return {
      kind: 'partial_open',
      label: '部分熔断',
      detail: `${counts.open} 项熔断 · ${otherPart}`,
      counts,
      blockedReason: null,
    };
  }

  if (counts.half_open > 0) {
    return {
      kind: 'half_open',
      label: '半开试探',
      detail: `${counts.half_open} 项试探恢复中`,
      counts,
      blockedReason: null,
    };
  }

  if (counts.degraded > 0) {
    return {
      kind: 'degraded',
      label: '部分降级',
      detail: counts.healthy > 0 ? `${counts.degraded} 项降级 · ${counts.healthy} 项健康` : `${counts.degraded} 项存在失败记录`,
      counts,
      blockedReason: null,
    };
  }

  return {
    kind: 'healthy',
    label: '健康',
    detail:
      counts.unknown > 0
        ? `${counts.healthy} 项健康 · ${counts.unknown} 项未检测`
        : `${counts.healthy} 项全部健康`,
    counts,
    blockedReason: null,
  };
}

export function getUpstreamsPollIntervalMs(upstreams: readonly UpstreamItem[] | undefined): number {
  const hasPendingBilling = (upstreams ?? []).some(
    (u) => u.enabled && u.primary_enabled !== false && (u.billing_provider ?? 'none') !== 'none' && u.billing?.status === 'pending'
  );
  return hasPendingBilling ? 5_000 : 25_000;
}

export function getRoutingPollIntervalMs(routing: Pick<RoutingResponse, 'data'> | undefined): number {
  const hasActiveBreaker = (routing?.data ?? []).some(
    (row) => row.health.state === 'open' || row.health.state === 'half_open' || row.health.busy
  );
  return hasActiveBreaker ? 5_000 : 12_000;
}

export function getCooldownRemainingSeconds(
  retryAtSec: number | null | undefined,
  referenceNowSec: number
): number {
  if (typeof retryAtSec !== 'number' || !Number.isFinite(retryAtSec) || retryAtSec <= 0) return 0;
  return Math.max(0, Math.ceil(retryAtSec - referenceNowSec));
}

export function formatDurationSeconds(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function validateAdminTokenFormat(raw: string): { ok: true; token: string } | { ok: false; error: string } {
  const token = raw.trim();
  if (!token) return { ok: false, error: '请输入管理员令牌。' };
  if (token.length > 512) return { ok: false, error: '管理员令牌长度超出限制（最多 512 字符）。' };
  for (let i = 0; i < token.length; i += 1) {
    if (token.charCodeAt(i) <= 32) {
      return { ok: false, error: '管理员令牌不能包含空白或控制字符。' };
    }
  }
  return { ok: true, token };
}

export function isValidAsciiGraphicSecret(key: string): boolean {
  if (key.length === 0 || key.length > 4096) return false;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

export function exposesSecret(field: string, secret: string): boolean {
  if (!secret) return false;
  return field === secret || (secret.length >= 8 && field.includes(secret));
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower === '::1' || lower === '[::1]') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(lower)) {
    return lower
      .split('.')
      .map(Number)
      .every((n) => n >= 0 && n <= 255);
  }
  return false;
}

export function normalizeBaseUrlForCompare(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const invalidMsg = 'Base URL 仅支持 HTTPS（或本机回环 HTTP），且不可含用户名密码、查询参数或 # 片段。';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return { ok: false, error: invalidMsg };
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return { ok: false, error: invalidMsg };

  const schemeIdx = trimmed.indexOf('://');
  if (schemeIdx <= 0) return { ok: false, error: invalidMsg };
  const authority = trimmed.slice(schemeIdx + 3).split('/')[0] ?? '';
  if (!authority || authority.includes('@')) return { ok: false, error: invalidMsg };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: invalidMsg };
  }

  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
  if (
    !(isHttps || isLoopbackHttp) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    return { ok: false, error: invalidMsg };
  }

  const base = parsed.href.replace(/\/+$/, '');
  return { ok: true, value: base.endsWith('/v1') ? base : `${base}/v1` };
}

export function parseModelsInput(raw: string): { ok: true; models: string[] } | { ok: false; error: string } {
  if (!raw.trim()) return { ok: true, models: [] };
  const tokens = raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (tokens.length > 8192) {
    return { ok: false, error: '模型数量超出上限（最多 8192 个）。' };
  }
  for (const id of tokens) {
    if (id.length > 512 || /[\s\u0000-\u001f\u007f]/.test(id)) {
      return { ok: false, error: `模型 ID 格式无效：「${id.slice(0, 40)}」不可含空白或控制字符。` };
    }
  }
  return { ok: true, models: Array.from(new Set(tokens)).sort() };
}

function parseNonNegativeNumber(raw: number | string | undefined, max: number, label: string) {
  const text = String(raw ?? '0').trim();
  if (!text) return { ok: true as const, value: 0 };
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0 || num > max) {
    return { ok: false as const, error: `${label}必须为 0 到 ${max} 之间的有效数字。` };
  }
  return { ok: true as const, value: num };
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, idx) => v === sb[idx]);
}

function validateUpstreamCommon(form: UpstreamFormInput) {
  const name = form.name.trim();
  if (!name || [...name].length > 128 || /[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false as const, error: '站点名称须为 1–128 个可打印字符。' };
  }
  const urlCheck = normalizeBaseUrlForCompare(form.base_url);
  if (!urlCheck.ok) return { ok: false as const, error: urlCheck.error };

  const priorityRaw = String(form.priority).trim();
  if (!/^\d+$/.test(priorityRaw)) {
    return { ok: false as const, error: '优先级须为 0–10000 之间的整数（数字越小越先用）。' };
  }
  const priority = Number(priorityRaw);
  if (!Number.isInteger(priority) || priority < 0 || priority > 10000) {
    return { ok: false as const, error: '优先级须为 0–10000 之间的整数（数字越小越先用）。' };
  }

  const groupIds = Array.from(
    new Set(form.group_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))
  ).sort((a, b) => a - b);
  if (groupIds.length === 0) {
    return { ok: false as const, error: '请至少选择一个所属分组。' };
  }

  const modelsCheck = parseModelsInput(form.modelsText);
  if (!modelsCheck.ok) return { ok: false as const, error: modelsCheck.error };

  const billing_provider: BillingProvider =
    form.billing_provider === 'sub2api' || form.billing_provider === 'newapi' ? form.billing_provider : 'none';

  const reserveCheck = parseNonNegativeNumber(form.reserve, 1e15, '保留额');
  if (!reserveCheck.ok) return reserveCheck;

  const multCheck = parseNonNegativeNumber(form.manual_multiplier, 1e9, '手动采购倍率');
  if (!multCheck.ok) return multCheck;

  const probe_model = (form.probe_model ?? '').trim();
  if (probe_model.length > 512 || /[\s\u0000-\u001f\u007f]/.test(probe_model)) {
    return { ok: false as const, error: '探测模型 ID 不可含空白或控制字符。' };
  }
  const probe_endpoint: ProbeEndpoint = form.probe_endpoint === 'responses' ? 'responses' : 'chat';

  return {
    ok: true as const,
    name,
    base_url: urlCheck.value,
    priority,
    group_ids: groupIds,
    models: modelsCheck.models,
    enabled: Boolean(form.enabled),
    billing_provider,
    reserve: billing_provider === 'none' ? 0 : reserveCheck.value,
    manual_multiplier: multCheck.value,
    probe_model,
    probe_endpoint,
  };
}

export function buildCreateUpstreamPayload(
  form: UpstreamFormInput
): { ok: true; payload: CreateUpstreamPayload } | { ok: false; error: string } {
  const common = validateUpstreamCommon(form);
  if (!common.ok) return common;

  const apiKey = form.api_key.trim();
  if (!isValidAsciiGraphicSecret(apiKey)) {
    return { ok: false, error: '请填写有效的上游 API Key（仅允许可见 ASCII 字符，长度 1–4096）。' };
  }
  if (
    exposesSecret(common.name, apiKey) ||
    exposesSecret(common.base_url, apiKey) ||
    exposesSecret(common.probe_model, apiKey) ||
    common.models.some((m) => exposesSecret(m, apiKey))
  ) {
    return { ok: false, error: '请勿在站点名称、Base URL 或模型字段中包含上游 API Key。' };
  }

  const payload: CreateUpstreamPayload = {
    name: common.name,
    base_url: common.base_url,
    api_key: apiKey,
    group_ids: common.group_ids,
    enabled: common.enabled,
    priority: common.priority,
    billing_provider: common.billing_provider,
    reserve: common.reserve,
    manual_multiplier: common.manual_multiplier,
    probe_model: common.probe_model,
    probe_endpoint: common.probe_endpoint,
  };
  if (common.models.length > 0) {
    payload.models = common.models;
  }
  if (form.protocol && form.protocol !== 'openai') {
    const { mirrors: _omitMirrors, ...optsNoMirrors } = {
      ...DEFAULT_UPSTREAM_OPTIONS,
      protocol: form.protocol,
    };
    payload.options = optsNoMirrors;
  }
  return { ok: true, payload };
}

export function buildPatchUpstreamPayload(
  original: Pick<UpstreamItem, 'base_url' | 'models' | 'revision'>,
  form: UpstreamFormInput
): { ok: true; payload: PatchUpstreamPayload } | { ok: false; error: string } {
  const common = validateUpstreamCommon(form);
  if (!common.ok) return common;

  const origCheck = normalizeBaseUrlForCompare(original.base_url);
  const origNormalized = origCheck.ok ? origCheck.value : original.base_url;
  const urlChanged = common.base_url !== origNormalized;

  const apiKey = form.api_key.trim();
  if (urlChanged && !apiKey) {
    return { ok: false, error: '变更 Base URL 后必须重新输入新的上游 API Key。' };
  }
  if (apiKey) {
    if (!isValidAsciiGraphicSecret(apiKey)) {
      return { ok: false, error: '上游 API Key 格式无效（仅允许可见 ASCII 字符，长度 1–4096）。' };
    }
    if (
      exposesSecret(common.name, apiKey) ||
      exposesSecret(common.base_url, apiKey) ||
      exposesSecret(common.probe_model, apiKey) ||
      common.models.some((m) => exposesSecret(m, apiKey))
    ) {
      return { ok: false, error: '请勿在站点名称、Base URL 或模型字段中包含上游 API Key。' };
    }
  }

  const payload: PatchUpstreamPayload = {
    name: common.name,
    base_url: common.base_url,
    group_ids: common.group_ids,
    enabled: common.enabled,
    priority: common.priority,
    billing_provider: common.billing_provider,
    reserve: common.reserve,
    manual_multiplier: common.manual_multiplier,
    probe_model: common.probe_model,
    probe_endpoint: common.probe_endpoint,
    revision: original.revision,
  };

  if (apiKey) {
    payload.api_key = apiKey;
    if (common.models.length > 0) {
      payload.models = common.models;
    }
  } else if (common.models.length > 0 && !sameStringList(common.models, original.models)) {
    payload.models = common.models;
  }

  return { ok: true, payload };
}

export function sanitizeErrorMessage(
  rawMessage: string,
  secrets: readonly (string | null | undefined)[] = []
): string {
  let msg = rawMessage.trim();
  if (!msg) return '操作失败，请稍后重试。';
  if (BACKEND_ERROR_MAP.has(msg)) {
    msg = BACKEND_ERROR_MAP.get(msg)!;
  }
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      msg = msg.split(secret).join('[已隐藏]');
    }
  }
  msg = msg.replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]');
  msg = msg.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[已隐藏密钥]');
  return msg;
}

export function filterUpstreams(
  upstreams: readonly UpstreamItem[],
  { query = '', groupId = 'all', status = 'all' }: { query?: string; groupId?: string; status?: string } = {}
): UpstreamItem[] {
  const q = query.trim().toLowerCase();
  const targetGroupId = groupId === 'all' ? null : Number(groupId);
  return upstreams
    .filter((u) => {
      if (status === 'enabled' && !u.enabled) return false;
      if (status === 'disabled' && u.enabled) return false;
      if (status === 'blocked' && !u.billing?.blocked_reason) return false;
      if (targetGroupId !== null && !u.group_ids.includes(targetGroupId)) return false;
      if (!q) return true;
      return (
        u.name.toLowerCase().includes(q) ||
        u.base_url.toLowerCase().includes(q) ||
        u.key_hint.toLowerCase().includes(q) ||
        (u.billing?.group_name ?? '').toLowerCase().includes(q) ||
        u.models.some((m) => m.toLowerCase().includes(q))
      );
    })
    .sort((a, b) => a.priority - b.priority || a.id - b.id);
}

export interface ResolvedUpstreamModel {
  externalModel: string;
  actualModel: string;
  isAlias: boolean;
  disabled: boolean;
}

export function resolveUpstreamModels(upstream: Pick<UpstreamItem, 'models' | 'options'>): ResolvedUpstreamModel[] {
  const opts = normalizeUpstreamOptions(upstream.options);
  const disabledSet = new Set(opts.disabled_models);
  const rawModels = new Set(Array.isArray(upstream.models) ? upstream.models : []);
  const result: ResolvedUpstreamModel[] = [];
  // 与网关目录对齐。真实目标被同步移除后不再展示旧别名，
  // 同名原始模型也不能越过仍存在的别名映射。
  for (const [externalModel, actualModel] of Object.entries(opts.aliases)) {
    if (!rawModels.has(actualModel)) continue;
    result.push({ externalModel, actualModel, isAlias: true, disabled: disabledSet.has(actualModel) });
  }
  if (!opts.aliases_only) {
    for (const model of rawModels) {
      if (Object.hasOwn(opts.aliases, model)) continue;
      result.push({ externalModel: model, actualModel: model, isAlias: false, disabled: disabledSet.has(model) });
    }
  }

  return result;
}

// 只需模型名的页面无需构造和排序完整的逐来源计费信息。
export function enabledModelNames(upstreams: readonly UpstreamItem[], groupId?: number): Set<string> {
  const names = new Set<string>();
  for (const u of upstreams) {
    if (!u.enabled || (groupId !== undefined && !u.group_ids.includes(groupId))) continue;
    for (const model of resolveUpstreamModels(u)) {
      if (!model.disabled) names.add(model.externalModel);
    }
  }
  return names;
}

export function aggregateModelCatalog(
  upstreams: readonly UpstreamItem[],
  {
    groupId = 'all',
    onlyEnabled = true,
    includeDisabledModels = false,
    query = '',
  }: { groupId?: string; onlyEnabled?: boolean; includeDisabledModels?: boolean; query?: string } = {}
): AggregatedModelEntry[] {
  const targetGroupId = groupId === 'all' ? null : Number(groupId);
  const byModel = new Map<string, AggregatedModelEntry>();

  for (const u of upstreams) {
    if (onlyEnabled && !u.enabled) continue;
    if (targetGroupId !== null && !u.group_ids.includes(targetGroupId)) continue;

    const resolved = resolveUpstreamModels(u);
    for (const item of resolved) {
      if (item.disabled && !includeDisabledModels) continue;
      let entry = byModel.get(item.externalModel);
      if (!entry) {
        entry = {
          model: item.externalModel,
          groupIds: [],
          enabledUpstreamCount: 0,
          totalUpstreamCount: 0,
          sources: [],
        };
        byModel.set(item.externalModel, entry);
      }
      entry.sources.push({
        id: u.id,
        name: u.name,
        base_url: u.base_url,
        priority: u.priority,
        enabled: u.enabled,
        group_ids: u.group_ids,
        key_hint: u.key_hint,
        multiplier: u.billing?.multiplier ?? null,
        price_source: u.billing?.price_source ?? 'unknown',
        blocked_reason: u.billing?.blocked_reason ?? null,
        actual_model: item.actualModel,
        is_alias: item.isAlias,
        disabled: item.disabled,
      });
    }
  }

  const list = Array.from(byModel.values());
  for (const entry of list) {
    entry.sources.sort((a, b) =>
      Number(!b.disabled && b.enabled) - Number(!a.disabled && a.enabled) ||
      a.priority - b.priority || a.id - b.id
    );
    summarizeSources(entry);
  }
  list.sort((a, b) => a.model.localeCompare(b.model));
  return filterModelCatalog(list, query);
}

function summarizeSources(entry: AggregatedModelEntry) {
  const groups = new Set<number>();
  let enabled = 0;
  for (const source of entry.sources) {
    if (source.enabled && !source.disabled) enabled++;
    for (const gid of source.group_ids) groups.add(gid);
  }
  entry.groupIds = [...groups].sort((a, b) => a - b);
  entry.enabledUpstreamCount = enabled;
  entry.totalUpstreamCount = entry.sources.length;
}

// 输入搜索词只过滤已排序的目录，命中部分来源才需要重算分组和站点数量。
export function filterModelCatalog(catalog: AggregatedModelEntry[], query: string): AggregatedModelEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return catalog;
  const matches: AggregatedModelEntry[] = [];
  for (const entry of catalog) {
    if (entry.model.toLowerCase().includes(q)) {
      matches.push(entry);
      continue;
    }
    const sources = entry.sources.filter((s) =>
      s.name.toLowerCase().includes(q) || (s.is_alias && s.actual_model?.toLowerCase().includes(q))
    );
    if (!sources.length) continue;
    if (sources.length === entry.sources.length) matches.push(entry);
    else {
      const filtered = { ...entry, sources };
      summarizeSources(filtered);
      matches.push(filtered);
    }
  }
  return matches;
}

export function catalogPage<T>(rows: readonly T[], requestedPage: number) {
  const size = 30;
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(Math.max(1, requestedPage), pages);
  const start = (page - 1) * size;
  return { rows: rows.slice(start, start + size), total, page, pages };
}

export function computeDashboardMetrics(
  upstreams: readonly UpstreamItem[],
  groups: readonly GroupItem[],
  keys: readonly DownstreamKeyItem[],
  recentAttempts: readonly AttemptItem[],
  uniqueEnabledModels = enabledModelNames(upstreams).size
): DashboardMetrics {
  const enabledUpstreams = upstreams.filter((u) => u.enabled);
  const upstreamsBlocked = enabledUpstreams.filter((u) => Boolean(u.billing?.blocked_reason)).length;

  const sampleCount = recentAttempts.length;
  let successCount = 0;
  let latencySum = 0;
  const latencies: number[] = [];

  for (const a of recentAttempts) {
    if (a.status >= 200 && a.status < 300 && a.reason === 'ok') {
      successCount += 1;
    }
    latencySum += a.elapsed_ms;
    latencies.push(a.elapsed_ms);
  }

  latencies.sort((a, b) => a - b);
  const p95LatencyMs =
    latencies.length > 0 ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : null;

  const chronological = [...recentAttempts]
    .sort((a, b) => a.id - b.id)
    .slice(-30)
    .map((a) => ({
      id: a.id,
      elapsed_ms: a.elapsed_ms,
      ok: a.status >= 200 && a.status < 300 && a.reason === 'ok',
      status: a.status,
      model: a.model,
      created_at: a.created_at,
    }));

  return {
    upstreamsTotal: upstreams.length,
    upstreamsEnabled: enabledUpstreams.length,
    upstreamsDisabled: upstreams.length - enabledUpstreams.length,
    upstreamsBlocked,
    groupsTotal: groups.length,
    keysTotal: keys.length,
    keysEnabled: keys.filter((k) => k.enabled).length,
    uniqueEnabledModels,
    sampleCount,
    successCount,
    failureCount: sampleCount - successCount,
    successRate: sampleCount > 0 ? Math.round((successCount / sampleCount) * 1000) / 10 : null,
    avgLatencyMs: sampleCount > 0 ? Math.round(latencySum / sampleCount) : null,
    p95LatencyMs,
    trendPoints: chronological,
  };
}

export function sortAttemptChainChronological(attempts: readonly AttemptItem[]): AttemptItem[] {
  return [...attempts].sort((a, b) => a.id - b.id);
}

export function formatUnixTime(sec: number | null | undefined, emptyLabel = '—'): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return emptyLabel;
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return emptyLabel;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatAttemptReason(reason: string): string {
  if (!reason) return '—';
  return ATTEMPT_REASON_LABELS[reason] ?? reason;
}

export function formatDispatchReason(reason: string): string {
  if (!reason) return '—';
  return DISPATCH_REASON_LABELS[reason] ?? ATTEMPT_REASON_LABELS[reason] ?? reason;
}

export function parseAliasesText(
  raw: string
): { ok: true; aliases: Record<string, string> } | { ok: false; error: string } {
  const aliases: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    const sepIdx = eqIdx >= 0 ? eqIdx : line.indexOf(':');
    if (sepIdx <= 0) {
      return { ok: false, error: `第 ${i + 1} 行别名格式无效，请使用 外部别名=上游真实模型` };
    }
    const ext = line.slice(0, sepIdx).trim();
    const actual = line.slice(sepIdx + 1).trim();
    if (!ext || !actual || /\s/.test(ext) || /\s/.test(actual)) {
      return { ok: false, error: `第 ${i + 1} 行别名或目标模型不能包含空白字符` };
    }
    aliases[ext] = actual;
  }
  return { ok: true, aliases };
}

export function formatAliasesText(aliases: Record<string, string> | null | undefined): string {
  if (!aliases) return '';
  return Object.entries(aliases)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

const RESERVED_HEADER_NAMES = new Set([
  'host',
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'content-length',
  'content-type',
  'connection',
  'transfer-encoding',
  'cookie',
]);

export function parseCustomHeadersText(
  raw: string
): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
  const headers: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) {
      return { ok: false, error: `第 ${i + 1} 行自定义头格式无效，请使用 Header-Name: value` };
    }
    const name = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!/^[A-Za-z0-9-]+$/.test(name)) {
      return { ok: false, error: `第 ${i + 1} 行请求头名称无效` };
    }
    if (RESERVED_HEADER_NAMES.has(name.toLowerCase())) {
      return { ok: false, error: `禁止覆盖保留请求头：${name}` };
    }
    if (!value || /[\r\n\u0000-\u001f\u007f]/.test(value)) {
      return { ok: false, error: `第 ${i + 1} 行请求头值不能为空或含控制字符` };
    }
    headers[name] = value;
  }
  return { ok: true, headers };
}

export interface ParsedBulkUpstreamDraft {
  uid: string;
  selected: boolean;
  name: string;
  base_url: string;
  api_keys: string[];
  billing_provider?: BillingProvider;
  reserve: number;
  manual_multiplier: number;
  priority: number;
  enabled: boolean;
  models: string[];
  protocol: UpstreamProtocol;
  explicitBillingProvider: boolean;
  rawOptions?: Omit<UpstreamOptions, 'mirrors'>;
}

export function maskSecretTail(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 4) return '****';
  return `****${trimmed.slice(-4)}`;
}

export function parseBulkUpstreamInput(
  rawText: string,
  options: { defaultEnabled?: boolean } = {}
): { ok: true; drafts: ParsedBulkUpstreamDraft[] } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: '请输入至少一条上游配置（支持多行 CSV 或 JSON）。' };
  }
  const defaultEnabled = options.defaultEnabled ?? false;

  const validateSingle = (
    idx: number,
    raw: {
      name?: unknown;
      base_url?: unknown;
      api_key?: unknown;
      api_keys?: unknown;
      billing_provider?: unknown;
      reserve?: unknown;
      manual_multiplier?: unknown;
      priority?: unknown;
      enabled?: unknown;
      models?: unknown;
      options?: unknown;
    }
  ): { ok: true; draft: ParsedBulkUpstreamDraft } | { ok: false; error: string } => {
    const urlStr = typeof raw.base_url === 'string' ? raw.base_url.trim() : '';
    const urlCheck = normalizeBaseUrlForCompare(urlStr);
    if (!urlCheck.ok) {
      return { ok: false, error: `第 ${idx + 1} 条 Base URL 无效：${urlCheck.error}` };
    }

    const keys: string[] = [];
    if (typeof raw.api_key === 'string' && raw.api_key.trim()) {
      keys.push(raw.api_key.trim());
    }
    if (Array.isArray(raw.api_keys)) {
      for (const k of raw.api_keys) {
        if (typeof k === 'string' && k.trim()) keys.push(k.trim());
      }
    }
    const dedupKeys = Array.from(new Set(keys));
    if (dedupKeys.length === 0) {
      return { ok: false, error: `第 ${idx + 1} 条缺少有效上游 API Key。` };
    }
    if (dedupKeys.length > 64) {
      return { ok: false, error: `第 ${idx + 1} 条最多支持 64 把 API Key。` };
    }
    for (const k of dedupKeys) {
      if (!isValidAsciiGraphicSecret(k)) {
        return { ok: false, error: `第 ${idx + 1} 条包含格式无效的 API Key（仅允许可见 ASCII）。` };
      }
    }

    let name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) {
      try {
        name = new URL(urlCheck.value).host;
      } catch {
        name = `站点 ${idx + 1}`;
      }
    }
    if ([...name].length > 128 || /[\u0000-\u001f\u007f]/.test(name)) {
      return { ok: false, error: `第 ${idx + 1} 条站点名称无效。` };
    }
    if (dedupKeys.some((k) => exposesSecret(name, k) || exposesSecret(urlCheck.value, k))) {
      return { ok: false, error: `第 ${idx + 1} 条名称或地址疑似包含密钥，已拒绝解析。` };
    }

    let billingProvider: BillingProvider | undefined;
    let explicitBillingProvider = false;
    if (raw.billing_provider !== undefined && raw.billing_provider !== null && raw.billing_provider !== '') {
      const bp = String(raw.billing_provider).trim().toLowerCase();
      if (bp === 'none' || bp === 'sub2api' || bp === 'newapi') {
        billingProvider = bp;
        explicitBillingProvider = true;
      } else {
        return { ok: false, error: `第 ${idx + 1} 条计费平台无效（仅支持 none / sub2api / newapi）。` };
      }
    }

    const priorityNum = raw.priority !== undefined && raw.priority !== '' ? Number(raw.priority) : 100;
    if (!Number.isInteger(priorityNum) || priorityNum < 0 || priorityNum > 10000) {
      return { ok: false, error: `第 ${idx + 1} 条优先级须为 0–10000 整数。` };
    }

    const reserveNum = raw.reserve !== undefined && raw.reserve !== '' ? Number(raw.reserve) : 0;
    if (!Number.isFinite(reserveNum) || reserveNum < 0 || reserveNum > 1e15) {
      return { ok: false, error: `第 ${idx + 1} 条保留额格式无效。` };
    }

    const multNum =
      raw.manual_multiplier !== undefined && raw.manual_multiplier !== '' ? Number(raw.manual_multiplier) : 0;
    if (!Number.isFinite(multNum) || multNum < 0 || multNum > 1e9) {
      return { ok: false, error: `第 ${idx + 1} 条手动倍率格式无效。` };
    }

    let models: string[] = [];
    if (Array.isArray(raw.models)) {
      models = Array.from(
        new Set(raw.models.filter((m): m is string => typeof m === 'string' && Boolean(m.trim())).map((m) => m.trim()))
      );
    } else if (typeof raw.models === 'string' && raw.models.trim()) {
      const parsedModels = parseModelsInput(raw.models);
      if (!parsedModels.ok) return { ok: false, error: `第 ${idx + 1} 条模型列表无效` };
      models = parsedModels.models;
    }

    let protocol: UpstreamProtocol = 'openai';
    let rawOptions: Omit<UpstreamOptions, 'mirrors'> | undefined;
    if (raw.options && typeof raw.options === 'object') {
      const normalized = normalizeUpstreamOptions(raw.options as Partial<UpstreamOptions>);
      protocol = normalized.protocol;
      const { mirrors: _m, ...withoutMirrors } = normalized;
      rawOptions = withoutMirrors;
    }

    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : defaultEnabled;

    return {
      ok: true,
      draft: {
        uid: `bulk-${idx}-${Date.now()}`,
        selected: true,
        name,
        base_url: urlCheck.value,
        api_keys: dedupKeys,
        billing_provider: billingProvider,
        reserve: billingProvider === 'none' ? 0 : reserveNum,
        manual_multiplier: multNum,
        priority: priorityNum,
        enabled,
        models,
        protocol,
        explicitBillingProvider,
        rawOptions,
      },
    };
  };

  // JSON mode
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: 'JSON 语法解析失败，请检查引号与逗号。' };
    }
    const items = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)
        ? ((parsed as { items: unknown[] }).items)
        : null;
    if (!items || items.length === 0) {
      return { ok: false, error: 'JSON 需为非空数组或包含非空 items 数组的对象。' };
    }
    if (items.length > 100) {
      return { ok: false, error: '单次批量导入最多支持 100 条上游。' };
    }
    const drafts: ParsedBulkUpstreamDraft[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || typeof item !== 'object') {
        return { ok: false, error: `第 ${i + 1} 项不是有效的 JSON 对象。` };
      }
      const checked = validateSingle(i, item as Record<string, unknown>);
      if (!checked.ok) return checked;
      drafts.push(checked.draft);
    }
    return { ok: true, drafts };
  }

  // Multi-line text mode: name,url,key or url,key (comma or tab separated, preserving empty slots)
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (lines.length === 0) {
    return { ok: false, error: '未解析到有效行。' };
  }
  if (lines.length > 100) {
    return { ok: false, error: '单次批量导入最多支持 100 条上游。' };
  }

  const drafts: ParsedBulkUpstreamDraft[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const parts = (line.includes('\t') ? line.split('\t') : line.split(',')).map((p) => p.trim());
    if (parts.length < 2) {
      return { ok: false, error: `第 ${i + 1} 行至少需包含 URL 与 Key（格式：名称,URL,Key 或 URL,Key）。` };
    }
    let name = '';
    let base_url = '';
    let api_key = '';
    let billing_provider: string | undefined;
    let reserve: string | undefined;
    let manual_multiplier: string | undefined;

    if (/^https?:\/\//i.test(parts[0])) {
      base_url = parts[0];
      api_key = parts[1] ?? '';
      billing_provider = parts[2] || undefined;
      reserve = parts[3] || undefined;
      manual_multiplier = parts[4] || undefined;
    } else {
      if (parts.length < 3) {
        return { ok: false, error: `第 ${i + 1} 行缺少 URL 或 Key（格式：名称,URL,Key）。` };
      }
      name = parts[0];
      base_url = parts[1];
      api_key = parts[2];
      billing_provider = parts[3] || undefined;
      reserve = parts[4] || undefined;
      manual_multiplier = parts[5] || undefined;
    }

    const checked = validateSingle(i, {
      name,
      base_url,
      api_key,
      billing_provider,
      reserve,
      manual_multiplier,
    });
    if (!checked.ok) return checked;
    drafts.push(checked.draft);
  }

  return { ok: true, drafts };
}

export function formatLatencyAxisTick(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${Number((ms / 1000).toFixed(1))}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Number((ms / 60_000).toFixed(1))}m`;
}

export function computeLatencyYAxisWidth(values: readonly number[]): number {
  const maxVal = values.reduce((acc, v) => (Number.isFinite(v) && v > acc ? v : acc), 0);
  const candidates = [0, maxVal, Math.round(maxVal * 0.5), Math.round(maxVal * 0.75), Math.ceil(maxVal * 1.2)];
  const maxLen = candidates.reduce((acc, v) => Math.max(acc, formatLatencyAxisTick(v).length), 3);
  return Math.max(48, Math.min(68, maxLen * 8 + 14));
}

export function detectPossibleSecretInText(text: string, adminToken?: string | null): string | null {
  if (adminToken && adminToken.length >= 6 && text.includes(adminToken)) {
    return '检测到当前管理员令牌，已禁止写入本地笔记。';
  }
  if (/\bsk-(?:wg-)?(?!YOUR_KEY\b|EXAMPLE\b|TEST\b)[A-Za-z0-9_-]{12,}\b/i.test(text)) {
    return '检测到疑似真实 API Key（sk-...），请勿在运维笔记中保存真实密钥。';
  }
  if (/Bearer\s+(?!<|YOUR_|sk-wg-YOUR_KEY)[A-Za-z0-9._-]{16,}/i.test(text)) {
    return '检测到疑似真实 Bearer 凭据，请改用占位符（如 sk-wg-YOUR_KEY）。';
  }
  return null;
}

export function extractTextFromTiptapJson(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const record = node as { text?: unknown; content?: unknown };
  const parts: string[] = [];
  if (typeof record.text === 'string') parts.push(record.text);
  if (Array.isArray(record.content)) {
    for (const child of record.content) {
      parts.push(extractTextFromTiptapJson(child));
    }
  }
  return parts.join('\n');
}
