// 职责: 基于 TanStack Query 封装 PrismGate 网关的全部真实读写 hooks，包括会话权限、分组及独立/全局调度策略、上游批量导入/高级选项/多密钥池/核价、选路预览与调度日志、项目与用户访问控制。
// 关联文件:
//   frontend/src/api/client.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/pages/upstreams-page.tsx
//   frontend/src/pages/groups-page.tsx
//   frontend/src/pages/access-page.tsx
// 注意事项:
//   session 查询键固定为 ['session'] 与兄弟模块共用；probe、billing、import 与 verify 均设置 >=25s 超时并脱敏传入凭据；严禁自动触发付费调用。

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { adminFetch, fetchHealth } from '@/api/client';
import {
  getRoutingPollIntervalMs,
  getUpstreamsPollIntervalMs,
  type AccessResponse,
  type AttemptItem,
  type BillingProvider,
  type BulkImportItemPayload,
  type BulkImportRowResult,
  type CreatedDownstreamKey,
  type CreateUpstreamPayload,
  type DispatchLogItem,
  type DispatchPreviewResponse,
  type DownstreamKeyItem,
  type GlobalDefaultStrategy,
  type GroupItem,
  type GroupPolicy,
  type NewApiVerifyResult,
  type OperatorItem,
  type PatchUpstreamPayload,
  type ProbeResult,
  type RoutingResponse,
  type SessionInfo,
  type UpstreamBilling,
  type UpstreamCredentialItem,
  type UpstreamItem,
  type UpstreamOptions,
  type UpstreamOptionsView,
  type WorkspaceItem,
} from '@/lib/gateway';

export const queryKeys = {
  session: ['session'] as const,
  health: ['health'] as const,
  groups: ['groups'] as const,
  upstreams: ['upstreams'] as const,
  upstreamOptions: (id: number | null) => ['upstreamOptions', id] as const,
  upstreamCredentials: (id: number | null) => ['upstreamCredentials', id] as const,
  keys: ['keys'] as const,
  routing: (groupId: number | null) => ['routing', groupId] as const,
  dispatchDefault: ['dispatchDefault'] as const,
  dispatchLogs: (filters: DispatchLogsQueryFilters) => ['dispatchLogs', filters] as const,
  requests: (filters: RequestsQueryFilters) => ['requests', filters] as const,
  requestChain: (requestId: string) => ['requestChain', requestId] as const,
  access: ['access'] as const,
};

export interface RequestsQueryFilters {
  limit?: number;
  groupId?: number | null;
  requestId?: string;
  before?: number | null;
}

export interface DispatchLogsQueryFilters {
  groupId?: number | null;
  requestId?: string;
  limit?: number;
}

export function useSessionQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.session,
    queryFn: () => adminFetch<SessionInfo>('/admin/session'),
    enabled,
    staleTime: 30_000,
    retry: (count, error) => {
      const status =
        error && typeof error === 'object' && 'status' in error ? (error as { status?: number }).status : 0;
      if (status === 401 || status === 403 || status === 404) return false;
      return count < 1;
    },
  });
}

export function useHealthQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.health,
    queryFn: fetchHealth,
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useGroupsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.groups,
    queryFn: async () => {
      const res = await adminFetch<{ data: GroupItem[] }>('/admin/groups');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 5_000,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

export function useUpstreamsQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: async () => {
      const res = await adminFetch<{ data: UpstreamItem[] }>('/admin/upstreams');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 5_000,
    refetchInterval: (query) => getUpstreamsPollIntervalMs(query.state.data),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

export function useKeysQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.keys,
    queryFn: async () => {
      const res = await adminFetch<{ data: DownstreamKeyItem[] }>('/admin/keys');
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 5_000,
  });
}

export function useRoutingQuery(groupId: number | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.routing(groupId),
    queryFn: async ({ signal }) => {
      const path =
        typeof groupId === 'number' && groupId > 0 ? `/admin/routing?group_id=${groupId}` : '/admin/routing';
      const res = await adminFetch<RoutingResponse>(path, { signal });
      return {
        data: Array.isArray(res.data) ? res.data : [],
        events: Array.isArray(res.events) ? res.events : [],
        server_time: typeof res.server_time === 'number' ? res.server_time : Math.floor(Date.now() / 1000),
      };
    },
    enabled,
    staleTime: 3_000,
    refetchInterval: (query) => getRoutingPollIntervalMs(query.state.data),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

export function buildRequestsQueryPath(filters: RequestsQueryFilters): string {
  const params = new URLSearchParams();
  const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
  params.set('limit', String(limit));
  if (typeof filters.groupId === 'number' && filters.groupId > 0) {
    params.set('group_id', String(filters.groupId));
  }
  if (filters.requestId && filters.requestId.trim()) {
    params.set('request_id', filters.requestId.trim());
  }
  if (typeof filters.before === 'number' && filters.before > 0) {
    params.set('before', String(filters.before));
  }
  return `/admin/requests?${params.toString()}`;
}

export function useRequestsQuery(filters: RequestsQueryFilters, enabled = true) {
  return useQuery({
    queryKey: queryKeys.requests(filters),
    queryFn: async () => {
      const res = await adminFetch<{ data: AttemptItem[] }>(buildRequestsQueryPath(filters));
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 3_000,
    refetchInterval: filters.before ? false : 15_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

export function useRequestChainQuery(requestId: string | null, refetchInterval: number | false = false) {
  return useQuery({
    queryKey: queryKeys.requestChain(requestId ?? ''),
    queryFn: async () => {
      const res = await adminFetch<{ data: AttemptItem[] }>(
        buildRequestsQueryPath({ requestId: requestId ?? '', limit: 200 })
      );
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled: Boolean(requestId),
    refetchInterval,
    refetchIntervalInBackground: false,
    staleTime: 3_000,
  });
}

// --- Group & Policy Mutations ---

export function useCreateGroupMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      adminFetch<{ id: number; name: string }>('/admin/groups', {
        method: 'POST',
        body: { name },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
    },
  });
}

export function useRenameGroupMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: number; name: string }) =>
      adminFetch<{ id: number; name: string }>(`/admin/groups/${id}`, {
        method: 'PATCH',
        body: { name },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
    },
  });
}

export function useDeleteGroupMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/groups/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useUpdateGroupPolicyMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      revision,
      policy,
    }: {
      id: number;
      revision: number;
      policy: GroupPolicy;
    }) =>
      adminFetch<{ policy: GroupPolicy; policy_revision: number }>(
        `/admin/groups/${id}/policy?revision=${encodeURIComponent(String(revision))}`,
        {
          method: 'PUT',
          body: policy,
        }
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useProbeGroupModelMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      groupId,
      upstream_id,
      model,
    }: {
      groupId: number;
      upstream_id: number;
      model: string;
    }) =>
      adminFetch<ProbeResult>(`/admin/groups/${groupId}/probe`, {
        method: 'POST',
        body: { upstream_id, model },
        timeoutMs: 30_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useResetGroupModelMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      groupId,
      upstream_id,
      model,
    }: {
      groupId: number;
      upstream_id: number;
      model: string;
    }) =>
      adminFetch<{ ok: boolean }>(`/admin/groups/${groupId}/reset`, {
        method: 'POST',
        body: { upstream_id, model },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

// --- Upstream & Billing Mutations ---

export function useCreateUpstreamMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ payload, rawSecret }: { payload: CreateUpstreamPayload; rawSecret: string }) =>
      adminFetch<UpstreamItem>('/admin/upstreams', {
        method: 'POST',
        body: payload,
        extraSecrets: [rawSecret],
        timeoutMs: 30_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function usePatchUpstreamMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      payload,
      rawSecret = '',
    }: {
      id: number;
      payload: PatchUpstreamPayload;
      rawSecret?: string;
    }) =>
      adminFetch<UpstreamItem>(`/admin/upstreams/${id}`, {
        method: 'PATCH',
        body: payload,
        extraSecrets: rawSecret ? [rawSecret] : [],
        timeoutMs: 30_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useSyncUpstreamMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<UpstreamItem>(`/admin/upstreams/${id}/sync`, {
        method: 'POST',
        timeoutMs: 30_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useSyncUpstreamBillingMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ billing: UpstreamBilling }>(`/admin/upstreams/${id}/billing`, {
        method: 'POST',
        timeoutMs: 30_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useDeleteUpstreamMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/upstreams/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

// --- Downstream Key Mutations ---

export function useCreateKeyMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, group_id }: { name: string; group_id: number }) =>
      adminFetch<CreatedDownstreamKey>('/admin/keys', {
        method: 'POST',
        body: { name, group_id },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.keys });
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
    },
  });
}

export function useEditKeyMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      name,
      group_id,
      enabled,
    }: {
      id: number;
      name?: string;
      group_id?: number;
      enabled?: boolean;
    }) =>
      adminFetch<DownstreamKeyItem>(`/admin/keys/${id}`, {
        method: 'PATCH',
        body: {
          ...(name !== undefined ? { name } : {}),
          ...(group_id !== undefined ? { group_id } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
        },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.keys });
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
    },
  });
}

export function useDeleteKeyMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/keys/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.keys });
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
    },
  });
}

// --- Global Dispatch Default, Preview & Dispatch Logs ---

export function useGlobalDispatchDefaultQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.dispatchDefault,
    queryFn: () => adminFetch<{ strategy: GlobalDefaultStrategy }>('/admin/dispatch/default'),
    enabled,
    staleTime: 10_000,
  });
}

export function useUpdateGlobalDispatchDefaultMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (strategy: GlobalDefaultStrategy) =>
      adminFetch<{ strategy: GlobalDefaultStrategy }>('/admin/dispatch/default', {
        method: 'PUT',
        body: { strategy },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.dispatchDefault });
      void qc.invalidateQueries({ queryKey: queryKeys.groups });
    },
  });
}

export function useDispatchPreviewMutation() {
  return useMutation({
    mutationFn: (body: { group_id: number; model: string; key_id?: number }) =>
      adminFetch<DispatchPreviewResponse>('/admin/dispatch/preview', {
        method: 'POST',
        body,
      }),
  });
}

export function buildDispatchLogsQueryPath(filters: DispatchLogsQueryFilters): string {
  const params = new URLSearchParams();
  if (typeof filters.groupId === 'number' && filters.groupId > 0) {
    params.set('group_id', String(filters.groupId));
  }
  if (filters.requestId && filters.requestId.trim()) {
    params.set('request_id', filters.requestId.trim());
  }
  const limit = Math.max(1, Math.min(500, filters.limit ?? 100));
  params.set('limit', String(limit));
  return `/admin/dispatch/logs?${params.toString()}`;
}

export function useDispatchLogsQuery(filters: DispatchLogsQueryFilters, enabled = true) {
  return useQuery({
    queryKey: queryKeys.dispatchLogs(filters),
    queryFn: async () => {
      const res = await adminFetch<{ data: DispatchLogItem[] }>(buildDispatchLogsQueryPath(filters));
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled,
    staleTime: 3_000,
  });
}

// --- Upstream Bulk Import, Detect, Refresh Models, Options & Credentials Pool ---

export function useDetectUpstreamMutation() {
  return useMutation({
    mutationFn: (base_url: string) =>
      adminFetch<{ base_url: string; billing_provider: BillingProvider }>('/admin/upstreams/detect', {
        method: 'POST',
        body: { base_url },
        timeoutMs: 25_000,
      }),
  });
}

export function useImportUpstreamsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      items,
      preview,
      detect,
    }: {
      items: BulkImportItemPayload[];
      preview: boolean;
      detect: boolean;
    }) => {
      const secrets: string[] = [];
      for (const item of items) {
        if (item.api_key) secrets.push(item.api_key);
        if (item.api_keys) secrets.push(...item.api_keys);
      }
      return adminFetch<{ data: BulkImportRowResult[] }>('/admin/upstreams/import', {
        method: 'POST',
        body: { items, preview, detect },
        extraSecrets: secrets,
        timeoutMs: 60_000,
      });
    },
    onSuccess: (_data, vars) => {
      if (!vars.preview) {
        void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
        void qc.invalidateQueries({ queryKey: queryKeys.groups });
        void qc.invalidateQueries({ queryKey: ['routing'] });
      }
    },
  });
}

export function useRefreshAllModelsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminFetch<{ data: Array<{ id: number; ok: boolean }> }>('/admin/upstreams/refresh-models', {
        method: 'POST',
        timeoutMs: 60_000,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useUpstreamOptionsQuery(id: number | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.upstreamOptions(id),
    queryFn: () => adminFetch<UpstreamOptionsView>(`/admin/upstreams/${id}/options`),
    enabled: enabled && typeof id === 'number' && id > 0,
    staleTime: 3_000,
  });
}

export function useUpdateUpstreamOptionsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      payload,
      extraSecrets = [],
    }: {
      id: number;
      payload: {
        revision: number;
        base_url: string;
        options: UpstreamOptions;
        proxy?: string;
        headers?: Record<string, string>;
        confirm_mirrors?: boolean;
      };
      extraSecrets?: string[];
    }) =>
      adminFetch<UpstreamOptionsView>(`/admin/upstreams/${id}/options`, {
        method: 'PUT',
        body: payload,
        extraSecrets,
        timeoutMs: 30_000,
      }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamOptions(vars.id) });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useUpstreamCredentialsQuery(upstreamId: number | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.upstreamCredentials(upstreamId),
    queryFn: async () => {
      const res = await adminFetch<{ data: UpstreamCredentialItem[] }>(
        `/admin/upstreams/${upstreamId}/credentials`
      );
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled: enabled && typeof upstreamId === 'number' && upstreamId > 0,
    staleTime: 3_000,
  });
}

export function useAddUpstreamCredentialMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      upstreamId,
      base_url,
      label,
      api_key,
      enabled = true,
    }: {
      upstreamId: number;
      base_url: string;
      label: string;
      api_key: string;
      enabled?: boolean;
    }) =>
      adminFetch<UpstreamCredentialItem>(`/admin/upstreams/${upstreamId}/credentials`, {
        method: 'POST',
        body: { base_url, label, api_key, enabled },
        extraSecrets: [api_key],
        timeoutMs: 30_000,
      }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamCredentials(vars.upstreamId) });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function usePatchUpstreamCredentialMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      upstreamId,
      credentialId,
      base_url,
      label,
      enabled,
      api_key,
    }: {
      upstreamId: number;
      credentialId: number;
      base_url?: string;
      label?: string;
      enabled?: boolean;
      api_key?: string;
    }) =>
      adminFetch<UpstreamCredentialItem>(`/admin/upstreams/${upstreamId}/credentials/${credentialId}`, {
        method: 'PATCH',
        body: {
          ...(base_url !== undefined ? { base_url } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(api_key ? { api_key } : {}),
        },
        extraSecrets: api_key ? [api_key] : [],
        timeoutMs: 30_000,
      }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamCredentials(vars.upstreamId) });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useDeleteUpstreamCredentialMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ upstreamId, credentialId }: { upstreamId: number; credentialId: number }) =>
      adminFetch<{ ok: boolean }>(`/admin/upstreams/${upstreamId}/credentials/${credentialId}`, {
        method: 'DELETE',
      }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamCredentials(vars.upstreamId) });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useSyncCredentialBillingMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ upstreamId, credentialId }: { upstreamId: number; credentialId: number }) =>
      adminFetch<{ billing: UpstreamBilling }>(
        `/admin/upstreams/${upstreamId}/credentials/${credentialId}/billing`,
        {
          method: 'POST',
          timeoutMs: 30_000,
        }
      ),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamCredentials(vars.upstreamId) });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
      void qc.invalidateQueries({ queryKey: ['routing'] });
    },
  });
}

export function useVerifyNewApiBillingMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      upstream_id: number;
      base_url: string;
      credential_id?: number;
      access_token: string;
      user_id?: string;
      token_id?: number;
      confirm: true;
    }) =>
      adminFetch<NewApiVerifyResult>('/admin/ops/newapi/verify', {
        method: 'POST',
        body,
        extraSecrets: [body.access_token],
        timeoutMs: 30_000,
      }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: queryKeys.upstreamCredentials(vars.upstream_id) });
      void qc.invalidateQueries({ queryKey: queryKeys.upstreams });
    },
  });
}

// --- Access Control (Workspaces & Operators) ---

export function useAccessQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.access,
    queryFn: async () => {
      const res = await adminFetch<AccessResponse>('/admin/access');
      return {
        workspaces: Array.isArray(res.workspaces) ? res.workspaces : [],
        operators: Array.isArray(res.operators) ? res.operators : [],
      };
    },
    enabled,
    staleTime: 5_000,
  });
}

export function useCreateWorkspaceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string; group_ids: number[] }) =>
      adminFetch<WorkspaceItem>('/admin/workspaces', {
        method: 'POST',
        body,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.access });
    },
  });
}

export function useUpdateWorkspaceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name, group_ids }: { id: number; name: string; group_ids: number[] }) =>
      adminFetch<WorkspaceItem>(`/admin/workspaces/${id}`, {
        method: 'PUT',
        body: { name, group_ids },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.access });
    },
  });
}

export function useDeleteWorkspaceMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/workspaces/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.access });
    },
  });
}

export function useCreateOperatorMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { workspace_id: number; name: string; role: 'viewer' | 'operator' }) =>
      adminFetch<{ id: number; token: string }>('/admin/operators', {
        method: 'POST',
        body,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.access });
    },
  });
}

export function useToggleOperatorMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      adminFetch<OperatorItem>(`/admin/operators/${id}`, {
        method: 'PATCH',
        body: { enabled },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.access });
    },
  });
}

export function useDeleteOperatorMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      adminFetch<{ ok: boolean }>(`/admin/operators/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.access });
    },
  });
}
