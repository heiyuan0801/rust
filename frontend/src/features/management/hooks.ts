// 职责: 封装会话角色、用量统计与预留核账、模型价格与市场、下游 Key 策略与批量操作、账号运维、OAuth、通知通道与加密备份的真实接口调用。
// 关联文件:
//   frontend/src/api/client.ts
//   frontend/src/api/hooks.ts
//   frontend/src/features/management/types.ts
//   frontend/src/features/management/helpers.ts
// 注意事项:
//   GET /admin/session 固定使用 queryKey ['session']；含敏感令牌/密码/授权码的请求直接走 adminFetch，不进入 React Query mutation 缓存，并透传 extraSecrets 做错误脱敏。

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { adminFetch } from '@/api/client';
import { queryKeys as baseQueryKeys } from '@/api/hooks';
import { buildUsageQueryPath, buildUsageRequestsQueryPath } from './helpers';
import type {
  AccountCheckinResult,
  AccountSyncResult,
  AccountTokenInventoryItem,
  BackupArchive,
  BackupImportResult,
  CheckinRecord,
  CreateOpsChannelPayload,
  CreatePanelAccountPayload,
  KeyBatchPayload,
  KeyBatchResult,
  KeyPolicy,
  KeyPolicyView,
  MarketplaceItem,
  ModelPrice,
  NoticeItem,
  OAuthCompletePayload,
  OAuthCompleteResult,
  OAuthStartPayload,
  OAuthStartResult,
  OAuthStatusResponse,
  OneTimeDownloadPayload,
  OpsAccount,
  OpsChannel,
  OpsEvent,
  OpsSummary,
  PatchOpsAccountPayload,
  ReconcilePayload,
  ReconcileResult,
  SessionInfo,
  ToggleOpsChannelPayload,
  UsageFilters,
  UsageRequestDetail,
  UsageResponse,
} from './types';

export const managementQueryKeys = {
  session: ['session'] as const,
  keyPolicies: ['keyPolicies'] as const,
  prices: ['prices'] as const,
  marketplace: ['marketplace'] as const,
  usage: (filters: UsageFilters) => ['usage', filters] as const,
  usageRequests: (filters: UsageFilters) => ['usageRequests', filters] as const,
  pendingHolds: ['usagePendingHolds'] as const,
  opsAccounts: ['ops', 'accounts'] as const,
  opsAccountTokens: (accountId: number) => ['ops', 'accountTokens', accountId] as const,
  opsCheckins: ['ops', 'checkins'] as const,
  opsNotices: ['ops', 'notices'] as const,
  opsOAuthStatus: ['ops', 'oauthStatus'] as const,
  opsChannels: ['ops', 'channels'] as const,
  opsEvents: ['ops', 'events'] as const,
  opsSummary: ['ops', 'summary'] as const,
};

// --- Session ---

export function useSessionQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.session,
    queryFn: () => adminFetch<SessionInfo>('/admin/session'),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

// --- Key Policies & Batch ---

export function useKeyPoliciesQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.keyPolicies,
    queryFn: async () => {
      const res = await adminFetch<{ data: KeyPolicyView[] }>('/admin/key-policies');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 5_000,
    retry: false,
  });
}

export function useUpdateKeyPolicyMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, revision, policy }: { id: number; revision?: number; policy: KeyPolicy }) => {
      const qs = typeof revision === 'number' ? `?revision=${encodeURIComponent(String(revision))}` : '';
      return adminFetch<KeyPolicyView>(`/admin/keys/${id}/policy${qs}`, {
        method: 'PUT',
        body: policy,
      });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.keyPolicies });
      void qc.invalidateQueries({ queryKey: baseQueryKeys.keys });
    },
  });
}

export function useResetKeyUsageMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<KeyBatchResult>(`/admin/keys/${id}/reset-usage`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.keyPolicies });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.pendingHolds });
    },
  });
}

export function useKeysBatchMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: KeyBatchPayload) =>
      adminFetch<KeyBatchResult>('/admin/keys/batch', {
        method: 'POST',
        body: payload,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: baseQueryKeys.keys });
      void qc.invalidateQueries({ queryKey: baseQueryKeys.groups });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.keyPolicies });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.pendingHolds });
    },
  });
}

// --- Prices & Marketplace ---

export function usePricesQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.prices,
    queryFn: async () => {
      const res = await adminFetch<{ data: ModelPrice[] }>('/admin/prices');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useMarketplaceQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.marketplace,
    queryFn: async () => {
      const res = await adminFetch<{ data: MarketplaceItem[] }>('/admin/marketplace');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useUpsertPriceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (price: ModelPrice) =>
      adminFetch<ModelPrice>('/admin/prices', {
        method: 'PUT',
        body: price,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.prices });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.marketplace });
    },
  });
}

export function useDeletePriceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (model: string) =>
      adminFetch<{ ok: boolean }>(`/admin/prices?model=${encodeURIComponent(model)}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.prices });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.marketplace });
    },
  });
}

// --- Usage & Reconcile ---

export function useUsageSummaryQuery(filters: UsageFilters, enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.usage(filters),
    queryFn: ({ signal }) => adminFetch<UsageResponse>(buildUsageQueryPath(filters), { signal }),
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useUsageRequestsQuery(filters: UsageFilters, enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.usageRequests(filters),
    queryFn: async ({ signal }) => {
      const res = await adminFetch<{ data: UsageRequestDetail[] }>(buildUsageRequestsQueryPath(filters), { signal });
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 5_000,
    retry: false,
  });
}

export function usePendingHoldsQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.pendingHolds,
    queryFn: async () => {
      const res = await adminFetch<{ data: UsageRequestDetail[] }>(
        buildUsageRequestsQueryPath({ pending: true, from: 0, limit: 200 })
      );
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 5_000,
    retry: false,
  });
}

export function useReconcileRequestMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: ReconcilePayload }) =>
      adminFetch<ReconcileResult>(`/admin/usage/requests/${id}/reconcile`, {
        method: 'POST',
        body: payload,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.pendingHolds });
      void qc.invalidateQueries({ queryKey: ['usage'] });
      void qc.invalidateQueries({ queryKey: ['usageRequests'] });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.keyPolicies });
    },
  });
}

// --- Operations: Panel Accounts, Checkins, Notices, OAuth ---

export function useOpsAccountsQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.opsAccounts,
    queryFn: async () => {
      const res = await adminFetch<{ data: OpsAccount[] }>('/admin/ops/accounts');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 5_000,
    retry: false,
  });
}

export function useOpsAccountTokensQuery(accountId: number | null, enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.opsAccountTokens(accountId ?? 0),
    queryFn: async () => {
      const res = await adminFetch<{ data: AccountTokenInventoryItem[] }>(`/admin/ops/accounts/${accountId}/tokens`);
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled: enabled && typeof accountId === 'number' && accountId > 0,
    staleTime: 5_000,
    retry: false,
  });
}

export function useOpsCheckinsQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.opsCheckins,
    queryFn: async () => {
      const res = await adminFetch<{ data: CheckinRecord[] }>('/admin/ops/checkins');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useOpsNoticesQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.opsNotices,
    queryFn: async () => {
      const res = await adminFetch<{ data: NoticeItem[] }>('/admin/ops/notices');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useOAuthStatusQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.opsOAuthStatus,
    queryFn: async () => {
      const res = await adminFetch<OAuthStatusResponse>('/admin/ops/oauth/status');
      return {
        data: Array.isArray(res.data) ? res.data : [],
        pending: Array.isArray(res.pending) ? res.pending : [],
      };
    },
    enabled,
    staleTime: 5_000,
    retry: false,
  });
}

// Secret-bearing ops calls use direct adminFetch so tokens/secrets never enter React Query mutation caches.
export async function createPanelAccountOnce(payload: CreatePanelAccountPayload): Promise<{ id: number }> {
  return adminFetch<{ id: number }>('/admin/ops/accounts', {
    method: 'POST',
    body: payload,
    extraSecrets: [payload.access_token],
    timeoutMs: 30_000,
  });
}

export async function patchOpsAccountOnce(id: number, payload: PatchOpsAccountPayload): Promise<{ ok: boolean }> {
  return adminFetch<{ ok: boolean }>(`/admin/ops/accounts/${id}`, {
    method: 'PATCH',
    body: payload,
    extraSecrets: payload.access_token ? [payload.access_token] : [],
    timeoutMs: 30_000,
  });
}

export async function startOAuthOnce(payload: OAuthStartPayload): Promise<OAuthStartResult> {
  return adminFetch<OAuthStartResult>('/admin/ops/oauth/start', {
    method: 'POST',
    body: payload,
    extraSecrets: payload.client_secret ? [payload.client_secret] : [],
    timeoutMs: 30_000,
  });
}

export async function completeOAuthOnce(payload: OAuthCompletePayload): Promise<OAuthCompleteResult> {
  return adminFetch<OAuthCompleteResult>('/admin/ops/oauth/complete', {
    method: 'POST',
    body: payload,
    extraSecrets: [payload.state, payload.code],
    timeoutMs: 30_000,
  });
}

export function useDeleteOpsAccountMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/ops/accounts/${id}`, {
        method: 'DELETE',
        body: { confirm: true },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsAccounts });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsOAuthStatus });
    },
  });
}

export function useSyncOpsAccountMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, base_url }: { id: number; base_url: string }) =>
      adminFetch<AccountSyncResult>(`/admin/ops/accounts/${id}/sync`, {
        method: 'POST',
        body: { base_url, confirm: true },
        timeoutMs: 160_000,
      }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsAccounts });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsAccountTokens(vars.id) });
      void qc.invalidateQueries({ queryKey: baseQueryKeys.upstreams });
    },
  });
}

export function useCheckinOpsAccountMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, base_url }: { id: number; base_url: string }) =>
      adminFetch<AccountCheckinResult>(`/admin/ops/accounts/${id}/checkin`, {
        method: 'POST',
        body: { base_url, confirm: true },
        timeoutMs: 45_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsAccounts });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsCheckins });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsSummary });
    },
  });
}

export function useSyncOpsNoticesMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, base_url }: { id: number; base_url: string }) =>
      adminFetch<{ added: number }>(`/admin/ops/accounts/${id}/notices`, {
        method: 'POST',
        body: { base_url, confirm: true },
        timeoutMs: 45_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsAccounts });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsNotices });
    },
  });
}

export function useMarkNoticeReadMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/ops/notices/${id}/read`, {
        method: 'POST',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsNotices });
    },
  });
}

export function useRefreshOAuthAccountMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, base_url }: { id: number; base_url: string }) =>
      adminFetch<{ ok: boolean; expires_at: number | null }>(`/admin/ops/accounts/${id}/refresh`, {
        method: 'POST',
        body: { base_url, confirm: true },
        timeoutMs: 45_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsAccounts });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsOAuthStatus });
    },
  });
}

// --- Notifications & Backup ---

export function useOpsSummaryQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.opsSummary,
    queryFn: () => adminFetch<OpsSummary>('/admin/ops/summary'),
    enabled,
    staleTime: 15_000,
    retry: false,
  });
}

export function useOpsEventsQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.opsEvents,
    queryFn: async () => {
      const res = await adminFetch<{ data: OpsEvent[] }>('/admin/ops/events');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    staleTime: 10_000,
    retry: false,
  });
}

export function useOpsChannelsQuery(enabled = true) {
  return useQuery({
    queryKey: managementQueryKeys.opsChannels,
    queryFn: async () => {
      const res = await adminFetch<{ data: OpsChannel[] }>('/admin/ops/channels');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    staleTime: 10_000,
    retry: false,
  });
}

export async function createOpsChannelOnce(
  payload: CreateOpsChannelPayload,
  extraSecrets: readonly string[]
): Promise<{ id: number }> {
  return adminFetch<{ id: number }>('/admin/ops/channels', {
    method: 'POST',
    body: payload,
    extraSecrets,
    timeoutMs: 30_000,
  });
}

export async function oneTimeWebdavDownloadOnce(
  payload: OneTimeDownloadPayload,
  extraSecrets: readonly string[]
): Promise<BackupArchive> {
  return adminFetch<BackupArchive>('/admin/ops/backup/download', {
    method: 'POST',
    body: payload,
    extraSecrets,
    timeoutMs: 60_000,
  });
}

export function useToggleOpsChannelMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: ToggleOpsChannelPayload }) =>
      adminFetch<{ ok: boolean }>(`/admin/ops/channels/${id}`, {
        method: 'PATCH',
        body: payload,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsChannels });
    },
  });
}

export function useDeleteOpsChannelMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/ops/channels/${id}`, {
        method: 'DELETE',
        body: { confirm: true },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsChannels });
    },
  });
}

export function useTestOpsChannelMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/ops/channels/${id}/test`, {
        method: 'POST',
        body: { confirm: true },
        timeoutMs: 30_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsChannels });
    },
  });
}

export function useUploadBackupMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/ops/channels/${id}/backup`, {
        method: 'POST',
        body: { confirm: true },
        timeoutMs: 60_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsChannels });
      void qc.invalidateQueries({ queryKey: managementQueryKeys.opsEvents });
    },
  });
}

export function useDownloadChannelBackupMutation() {
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<BackupArchive>(`/admin/ops/channels/${id}/download`, {
        method: 'POST',
        body: { confirm: true },
        timeoutMs: 60_000,
      }),
  });
}

export function useExportBackupMutation() {
  return useMutation({
    mutationFn: () =>
      adminFetch<BackupArchive>('/admin/ops/backup/export', {
        method: 'POST',
        body: { confirm: true },
        timeoutMs: 60_000,
      }),
  });
}

export function useImportBackupMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (archive: BackupArchive) =>
      adminFetch<BackupImportResult>('/admin/ops/backup/import', {
        method: 'POST',
        body: { ...archive, confirm: true },
        timeoutMs: 60_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries();
    },
  });
}
