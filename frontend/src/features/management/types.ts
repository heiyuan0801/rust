// 职责: 定义网关计量、模型市场、下游 Key 策略、账号运维与通知备份管理页面的完整 TypeScript 契约类型。
// 关联文件:
//   frontend/src/features/management/helpers.ts
//   frontend/src/features/management/hooks.ts
//   frontend/src/pages/usage-page.tsx
//   frontend/src/pages/market-page.tsx
//   frontend/src/pages/keys-page.tsx
//   frontend/src/pages/operations-page.tsx
//   frontend/src/pages/backup-page.tsx
// 注意事项:
//   全部字段与 Rust 后端 serde 结构严格对齐（部分结构体启用 deny_unknown_fields），禁止擅自增删或改名字段。

export type SessionRole = 'admin' | 'operator' | 'viewer';

export interface SessionInfo {
  name: string;
  role: SessionRole | string;
  group_ids: number[] | null;
  workspace_id?: number | null;
}

// --- Key Policy & Batch ---

export interface KeyPolicy {
  description: string;
  tags: string[];
  expires_at: number | null;
  max_requests: number | null;
  max_cost: number | null;
  rpm: number | null;
  tpm: number | null;
  max_concurrency: number | null;
  allowed_models: string[];
  allowed_upstreams: number[];
  excluded_upstreams: number[];
  upstream_weights: Record<string, number>;
  sale_multiplier: number;
}

export interface KeyPolicyView {
  key_id: number;
  policy: KeyPolicy;
  revision: number;
  used_requests: number;
  used_cost: number;
  held_cost: number;
  active: number;
  reset_at: number | null;
}

export type KeyBatchAction =
  | 'enable'
  | 'disable'
  | 'delete'
  | 'reset_usage'
  | 'set_policy'
  | 'set_group';

export interface KeyBatchPayload {
  ids: number[];
  action: KeyBatchAction;
  policy?: KeyPolicy;
  group_id?: number;
}

export interface KeyBatchResult {
  ok: boolean;
  changed: number;
}

// --- Model Prices & Market ---

export interface ModelPrice {
  model: string;
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  per_request: number | null;
  sale_multiplier: number;
}

export interface MarketplaceUpstream {
  id: number;
  name: string;
  enabled: boolean;
  protocol?: string;
  actual_model?: string;
  primary_enabled?: boolean;
  multiplier: number | null;
  price_source: string;
}

export interface MarketplaceItem {
  model: string;
  price: ModelPrice | null;
  upstreams: MarketplaceUpstream[];
}

// --- Usage & Reconcile ---

export type UsageDimension = 'day' | 'hour' | 'model' | 'upstream' | 'key' | 'group';

export interface UsageFilters {
  by?: UsageDimension;
  from?: number | null;
  to?: number | null;
  key_id?: number | null;
  group_id?: number | null;
  upstream_id?: number | null;
  model?: string;
  before?: number | null;
  limit?: number;
  request_id?: string;
  pending?: boolean;
}

export interface UsageSummary {
  bucket: string;
  requests: number;
  successes: number;
  failures: number;
  active: number;
  resource_requests: number;
  missing_usage: number;
  unpriced: number;
  unknown_cost: number;
  priced_requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cost: number | null;
  revenue: number | null;
  profit: number | null;
}

export interface UsageResponse {
  data: UsageSummary[];
  total: UsageSummary;
  from: number;
  to: number;
}

export interface UsageRequestDetail {
  id: number;
  request_id: string;
  key_id: number;
  group_id: number;
  upstream_id: number | null;
  model: string;
  created_at: number;
  finished_at: number | null;
  state: 'active' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | string;
  status: number | null;
  billable: boolean;
  resolved_at: number | null;
  resolution: 'released' | 'recorded' | string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number | null;
  sale_multiplier: number;
  purchase_multiplier: number | null;
  cost_source?:string|null;
  workload?:string;
  units?:number;
  estimated_cost?:number|null;
  price: ModelPrice | null;
  held_cost: number;
  cost: number | null;
  revenue: number | null;
  profit: number | null;
}

export type ReconcilePayload =
  | { action: 'release' }
  | {
      action: 'record_usage';
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
    };

export interface ReconcileResult {
  ok: boolean;
  resolution: 'released' | 'recorded' | string;
  resolved_at: number;
  revenue: number | null;
}

// --- Operations: Panel Accounts, Checkins, Notices, OAuth ---

export type PanelProvider = 'newapi' | 'oneapi' | 'sub2api';
export type OAuthProvider = 'codex' | 'claude' | 'gemini_cli' | 'antigravity';
export type OAuthClientAuth = 'body' | 'basic';
export type OAuthAccessType = 'online' | 'offline';
export type OAuthPrompt = 'consent' | 'select_account' | 'login';

export interface OpsAccount {
  id: number;
  upstream_id: number;
  base_url: string;
  label: string;
  provider: PanelProvider | OAuthProvider | string;
  user_id: number;
  verified_user_id: number | null;
  enabled: boolean;
  auto_checkin: boolean;
  auto_sync: boolean;
  auto_notice: boolean;
  credential_id: number | null;
  expires_at: number | null;
  last_sync: number | null;
  last_notice: number | null;
  last_refresh: number | null;
  last_error: string | null;
  balance: number | null;
  currency: string | null;
  created_at: number;
  imported_count: number;
}

export interface CreatePanelAccountPayload {
  upstream_id: number;
  base_url: string;
  provider: PanelProvider;
  label: string;
  access_token: string;
  user_id?: number;
  enabled?: boolean;
  auto_sync?: boolean;
  auto_checkin?: boolean;
  auto_notice?: boolean;
  confirm: true;
}

export interface PatchOpsAccountPayload {
  base_url: string;
  enabled?: boolean;
  auto_sync?: boolean;
  auto_checkin?: boolean;
  auto_notice?: boolean;
  access_token?: string;
  confirm: true;
}

export interface AccountSyncResult {
  added: number;
  rotated: number;
  skipped: number;
  balance: number | null;
  currency: string | null;
}

export interface AccountTokenInventoryItem {
  remote_id: string;
  credential_id: number | null;
  status: 'active' | 'inactive' | 'masked' | 'not_seen' | string;
  expires_at: number | null;
  updated_at: number;
}

export interface AccountCheckinResult {
  day: string;
  status: 'success' | 'already' | 'failed' | 'pending' | string;
  reward: number | null;
  unit: string | null;
}

export interface CheckinRecord {
  account_id: number;
  day: string;
  status: 'success' | 'already' | 'failed' | 'pending' | string;
  reward: number | null;
  unit: string | null;
  created_at: number;
}

export interface NoticeItem {
  id: number;
  account_id: number;
  content: string;
  created_at: number;
  read_at: number | null;
}

export interface OAuthStartPayload {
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
  access_type?: OAuthAccessType;
  prompt?: OAuthPrompt;
  confirm: true;
}

export interface OAuthStartResult {
  authorization_url: string;
  state: string;
  expires_at: number;
}

export interface OAuthCompletePayload {
  state: string;
  code: string;
  confirm: true;
}

export interface OAuthCompleteResult {
  id: number;
  credential_id: number;
}

export interface OAuthStatusAccount {
  id: number;
  provider: OAuthProvider | string;
  upstream_id: number;
  label: string;
  enabled: boolean;
  expires_at: number | null;
  last_refresh: number | null;
  last_error: string | null;
  credential_id: number | null;
}

export interface OAuthPendingSession {
  provider: OAuthProvider | string;
  label: string;
  upstream_id: number;
  expires_at: number;
}

export interface OAuthStatusResponse {
  data: OAuthStatusAccount[];
  pending: OAuthPendingSession[];
}

// --- Notifications & Backup ---

export type OpsChannelKind = 'webhook' | 'telegram' | 'email' | 'webdav';

export interface OpsChannel {
  balance_only?: boolean;
  id: number;
  kind: OpsChannelKind | string;
  label: string;
  enabled: boolean;
  auto_upload: boolean;
  last_at: number | null;
  last_status: string | null;
  created_at: number;
}

export type OpsChannelSettings =
  | { url: string; bearer?: string }
  | { bot_token: string; chat_id: string }
  | { host: string; port: number; username: string; password: string; from: string; to: string }
  | { url: string; username: string; password: string };

export interface CreateOpsChannelPayload {
  balance_only?: boolean;
  kind: OpsChannelKind;
  label: string;
  enabled?: boolean;
  auto_upload?: boolean;
  settings: OpsChannelSettings;
  confirm: true;
}

export interface ToggleOpsChannelPayload {
  enabled: boolean;
  auto_upload?: boolean;
  confirm: true;
}

export interface OpsEvent {
  id: number;
  kind: string;
  site_id: number | null;
  account_id: number | null;
  message: string;
  created_at: number;
  sent: number;
  failed: number;
}

export interface OpsRewardSummary {
  upstream_id: number;
  unit: string;
  amount: number;
}

export interface OpsSummary {
  day: string;
  requests: number;
  success: number;
  failed: number;
  total_tokens: number;
  cost_nanos: number | null;
  revenue_nanos: number | null;
  accounts: number;
  checkins: number;
  checkin_failed: number;
  rewards: OpsRewardSummary[];
}

export interface BackupArchive {
  format: string;
  archive: string;
}

export interface OneTimeDownloadPayload {
  url: string;
  username: string;
  password: string;
  confirm: true;
}

export interface BackupImportResult {
  ok: boolean;
  activation_required?: boolean;
}
