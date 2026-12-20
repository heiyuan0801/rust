// 职责: 采用官方 shadcn/ui Neutral 组件（Field、Tabs、Table、Empty）重构分组与调度策略页，管理分组 CRUD、独立策略、逐模型健康与手动付费探测确认。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/hooks/use-mobile.ts
//   frontend/src/components/confirm-dialog.tsx
//   frontend/src/components/catalog-pager.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   定时主动探测默认关闭，开启或手动触发探测均明确警示可能产生上游费用；严禁自动发起任何付费探测调用；
//   冷却倒计时归零后自动重取路由状态，未保存策略草稿不受后台刷新覆盖。

import { useEffect, useMemo, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { Link } from '@tanstack/react-router';
import { toast } from 'sonner';
import {
  Activity,
  AlertTriangle,
  FolderKanban,
  FolderPlus,
  Pencil,
  Plus,
  Radar,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  Unlink,
} from 'lucide-react';
import {
  useCreateGroupMutation,
  useDeleteGroupMutation,
  useGlobalDispatchDefaultQuery,
  useGroupsQuery,
  useKeysQuery,
  usePatchUpstreamMutation,
  useProbeGroupModelMutation,
  useRenameGroupMutation,
  useResetGroupModelMutation,
  useRoutingQuery,
  useSessionQuery,
  useUpdateGlobalDispatchDefaultMutation,
  useUpdateGroupPolicyMutation,
  useUpstreamsQuery,
} from '@/api/hooks';
import { CatalogPager } from '@/components/catalog-pager';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSeparator,
  FieldSet,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useIsMobile } from '@/hooks/use-mobile';
import {
  ALL_GROUP_STRATEGIES,
  BLOCKED_REASON_LABELS,
  canResetGroupModel,
  catalogPage,
  DEFAULT_GROUP_POLICY,
  formatAttemptReason,
  formatDurationSeconds,
  formatModelFallbacksText,
  formatUnixTime,
  getCooldownRemainingSeconds,
  GLOBAL_DEFAULT_STRATEGIES,
  GROUP_POLICY_BOUNDS,
  HEALTH_STATE_LABELS,
  isAdminRole,
  normalizeGroupPolicy,
  parseModelFallbacksText,
  PROBE_EXECUTION_LIMITS,
  ROUTING_EVENT_KIND_LABELS,
  STRATEGY_DESCRIPTIONS,
  STRATEGY_LABELS,
  validateGroupPolicy,
  type GlobalDefaultStrategy,
  type GroupItem,
  type GroupPolicy,
  type GroupRoutingStrategy,
  type RoutingModelState,
  type UpstreamItem,
} from '@/lib/gateway';
import { cn } from '@/lib/utils';

const groupFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '请输入分组名称')
    .max(80, '分组名称最多 80 个字符')
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), '分组名称不能包含控制字符'),
});

type GroupFormValues = z.infer<typeof groupFormSchema>;

interface PolicyDraftInputs {
  strategy: GroupRoutingStrategy;
  breaker_enabled: boolean;
  failure_threshold: string;
  cooldown_seconds: string;
  recovery_threshold: string;
  probe_enabled: boolean;
  probe_interval_minutes: string;
  probe_all_models: boolean;
  max_attempts: string;
  same_site_retries: string;
  retry_delay_ms: string;
  sticky_seconds: string;
  queue_ms: string;
  slow_ttft_ms: string;
  min_tps: string;
  prompt_cache_sticky: boolean;
  max_output_tokens: string;
  model_fallbacks_text: string;
}

function policyToInputs(policy: GroupPolicy): PolicyDraftInputs {
  return {
    strategy: policy.strategy,
    breaker_enabled: policy.breaker_enabled,
    failure_threshold: String(policy.failure_threshold),
    cooldown_seconds: String(policy.cooldown_seconds),
    recovery_threshold: String(policy.recovery_threshold),
    probe_enabled: policy.probe_enabled,
    probe_interval_minutes: String(policy.probe_interval_minutes),
    probe_all_models: policy.probe_all_models,
    max_attempts: String(policy.max_attempts),
    same_site_retries: String(policy.same_site_retries),
    retry_delay_ms: String(policy.retry_delay_ms),
    sticky_seconds: String(policy.sticky_seconds),
    queue_ms: String(policy.queue_ms),
    slow_ttft_ms: String(policy.slow_ttft_ms ?? 0),
    min_tps: String(policy.min_tps ?? 0),
    prompt_cache_sticky: Boolean(policy.prompt_cache_sticky),
    max_output_tokens: String(policy.max_output_tokens ?? 0),
    model_fallbacks_text: formatModelFallbacksText(policy.model_fallbacks),
  };
}

function parsePolicyInputs(inputs: PolicyDraftInputs): { policy: GroupPolicy; fallbackError?: string } {
  const toInt = (raw: string) => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : -1);
  const parsedFallbacks = parseModelFallbacksText(inputs.model_fallbacks_text);
  return {
    policy: {
      strategy: inputs.strategy,
      breaker_enabled: inputs.breaker_enabled,
      failure_threshold: toInt(inputs.failure_threshold),
      cooldown_seconds: toInt(inputs.cooldown_seconds),
      recovery_threshold: toInt(inputs.recovery_threshold),
      probe_enabled: inputs.probe_enabled,
      probe_interval_minutes: toInt(inputs.probe_interval_minutes),
      probe_all_models: inputs.probe_all_models,
      max_attempts: toInt(inputs.max_attempts),
      same_site_retries: toInt(inputs.same_site_retries),
      retry_delay_ms: toInt(inputs.retry_delay_ms),
      sticky_seconds: toInt(inputs.sticky_seconds),
      queue_ms: toInt(inputs.queue_ms),
      slow_ttft_ms: toInt(inputs.slow_ttft_ms),
      min_tps: toInt(inputs.min_tps),
      prompt_cache_sticky: inputs.prompt_cache_sticky,
      max_output_tokens: toInt(inputs.max_output_tokens),
      model_fallbacks: parsedFallbacks.fallbacks,
    },
    fallbackError: parsedFallbacks.error,
  };
}

function HealthStatusIndicator({ state, busy }: { state: string; busy: boolean }) {
  const label = HEALTH_STATE_LABELS[state] ?? state;
  const dotClass =
    state === 'healthy'
      ? 'bg-emerald-500'
      : state === 'open'
        ? 'bg-destructive'
        : state === 'degraded' || state === 'half_open'
          ? 'bg-amber-500'
          : 'bg-muted-foreground/45';

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-sm">
      <span className={cn('size-2 shrink-0 rounded-full', dotClass)} />
      <span>{label}</span>
      {busy && (
        <Badge variant="outline" className="text-[10px] font-normal">
          试探中
        </Badge>
      )}
    </div>
  );
}

export function GroupsPage() {
  const isMobile = useIsMobile();
  const sessionQuery = useSessionQuery(true);
  const role = sessionQuery.data?.role;
  const isAdmin = isAdminRole(role);
  const canReset = canResetGroupModel(role);

  const groupsQuery = useGroupsQuery(true);
  const upstreamsQuery = useUpstreamsQuery(true);
  const keysQuery = useKeysQuery(true);
  const globalDefaultQuery = useGlobalDispatchDefaultQuery(isAdmin);

  const createGroup = useCreateGroupMutation();
  const renameGroup = useRenameGroupMutation();
  const deleteGroup = useDeleteGroupMutation();
  const updatePolicy = useUpdateGroupPolicyMutation();
  const updateGlobalDefault = useUpdateGlobalDispatchDefaultMutation();
  const probeModel = useProbeGroupModelMutation();
  const resetModel = useResetGroupModelMutation();
  const patchUpstream = usePatchUpstreamMutation();

  const [globalStrategyDraft, setGlobalStrategyDraft] = useState<GlobalDefaultStrategy>('priority');
  const [probeAllConfirmOpen, setProbeAllConfirmOpen] = useState(false);

  useEffect(() => {
    if (globalDefaultQuery.data?.strategy) {
      setGlobalStrategyDraft(globalDefaultQuery.data.strategy);
    }
  }, [globalDefaultQuery.data?.strategy]);

  const groups = groupsQuery.data ?? [];
  const upstreams = upstreamsQuery.data ?? [];
  const keys = keysQuery.data ?? [];

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<'policy' | 'routing' | 'members'>('policy');

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<GroupItem | null>(null);
  const [formError, setFormError] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<GroupItem | null>(null);

  const [mutatingUpstreamId, setMutatingUpstreamId] = useState<number | null>(null);

  const [policyDraft, setPolicyDraft] = useState<{
    groupId: number | null;
    revision: number;
    inputs: PolicyDraftInputs;
    dirty: boolean;
  }>({
    groupId: null,
    revision: 1,
    inputs: policyToInputs(DEFAULT_GROUP_POLICY),
    dirty: false,
  });

  const [probeTarget, setProbeTarget] = useState<{
    groupId: number;
    upstreamId: number;
    upstreamName: string;
    model: string;
  } | null>(null);
  const [resettingKey, setResettingKey] = useState<string | null>(null);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    if (groups.length === 0) {
      setSelectedId(null);
      return;
    }
    if (selectedId === null || !groups.some((g) => g.id === selectedId)) {
      setSelectedId(groups[0].id);
    }
  }, [groups, selectedId]);

  const selectedGroup = useMemo(
    () => groups.find((g) => g.id === selectedId) ?? null,
    [groups, selectedId]
  );

  useEffect(() => {
    if (!selectedGroup) return;
    const normalized = normalizeGroupPolicy(selectedGroup.policy);
    const rev = selectedGroup.policy_revision ?? 1;
    setPolicyDraft((prev) => {
      if (prev.groupId !== selectedGroup.id) {
        return { groupId: selectedGroup.id, revision: rev, inputs: policyToInputs(normalized), dirty: false };
      }
      if (!prev.dirty && prev.revision !== rev) {
        return { groupId: selectedGroup.id, revision: rev, inputs: policyToInputs(normalized), dirty: false };
      }
      return prev;
    });
  }, [selectedGroup]);

  const [healthPage, setHealthPage] = useState(1);
  const [healthSearch, setHealthSearch] = useState('');
  useEffect(() => {
    setHealthPage(1);
    setHealthSearch('');
  }, [selectedId]);

  const routingVisible = activeTab === 'routing' && Boolean(selectedGroup);
  const routingQuery = useRoutingQuery(selectedGroup?.id ?? null, routingVisible);

  // 逐秒倒计时不重复扫描整份模型表。只在收到新快照时查找下一次恢复时间。
  const nextRecovery = useMemo(() => {
    if (!routingVisible || !routingQuery.data) return null;
    const { data, server_time } = routingQuery.data;
    let earliest: number | null = null;
    for (const row of data) {
      const retryAt = row.health.retry_at;
      if (retryAt != null && retryAt > server_time && (earliest === null || retryAt < earliest)) {
        earliest = retryAt;
      }
    }
    return earliest;
  }, [routingQuery.data, routingVisible]);

  const hasCooldown = nextRecovery !== null && nextRecovery > nowSec;
  const prevHasCooldownRef = useRef<number | null>(null);
  const { refetch: refreshRouting } = routingQuery;

  useEffect(() => {
    if (nextRecovery !== null && prevHasCooldownRef.current === nextRecovery && !hasCooldown) {
      void refreshRouting({ cancelRefetch: false });
    }
    prevHasCooldownRef.current = hasCooldown ? nextRecovery : null;
  }, [nextRecovery, hasCooldown, refreshRouting]);

  useEffect(() => {
    if (!hasCooldown) return;
    const timer = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(timer);
  }, [hasCooldown]);

  const remotePolicyChanged = Boolean(
    selectedGroup &&
      policyDraft.groupId === selectedGroup.id &&
      policyDraft.dirty &&
      (selectedGroup.policy_revision ?? 1) !== policyDraft.revision
  );

  const upstreamNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const u of upstreams) map.set(u.id, u.name);
    return map;
  }, [upstreams]);

  const memberUpstreams = useMemo(
    () =>
      selectedGroup
        ? upstreams
            .filter((u) => u.group_ids.includes(selectedGroup.id))
            .sort((a, b) => a.priority - b.priority || a.id - b.id)
        : [],
    [selectedGroup, upstreams]
  );

  const candidateUpstreams = useMemo(
    () =>
      selectedGroup
        ? upstreams
            .filter((u) => !u.group_ids.includes(selectedGroup.id))
            .sort((a, b) => a.priority - b.priority || a.id - b.id)
        : [],
    [selectedGroup, upstreams]
  );

  const groupKeys = useMemo(
    () => (selectedGroup ? keys.filter((k) => k.group_id === selectedGroup.id) : []),
    [selectedGroup, keys]
  );

  const parsedPolicyResult = useMemo(() => parsePolicyInputs(policyDraft.inputs), [policyDraft.inputs]);
  const parsedPolicy = parsedPolicyResult.policy;
  const policyErrors = useMemo(() => {
    const errs = validateGroupPolicy(parsedPolicy);
    if (parsedPolicyResult.fallbackError) {
      errs.model_fallbacks = parsedPolicyResult.fallbackError;
    }
    return errs;
  }, [parsedPolicy, parsedPolicyResult.fallbackError]);
  const hasPolicyErrors = Object.keys(policyErrors).length > 0;

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<GroupFormValues>({
    resolver: zodResolver(groupFormSchema),
    defaultValues: { name: '' },
  });

  const openCreateModal = () => {
    setEditing(null);
    setFormError('');
    reset({ name: '' });
    setModalOpen(true);
  };

  const openRenameModal = (g: GroupItem) => {
    setEditing(g);
    setFormError('');
    reset({ name: g.name });
    setModalOpen(true);
  };

  const onSubmitGroup = async (values: GroupFormValues) => {
    setFormError('');
    try {
      if (editing) {
        await renameGroup.mutateAsync({ id: editing.id, name: values.name });
        toast.success(`分组已重命名为「${values.name}」`);
      } else {
        const created = await createGroup.mutateAsync(values.name);
        setSelectedId(created.id);
        toast.success(`已创建分组「${created.name}」`);
      }
      setModalOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存分组失败');
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteGroup.mutateAsync(deleteTarget.id);
      toast.success(`已删除分组「${deleteTarget.name}」`);
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除分组失败');
    }
  };

  const updatePolicyField = <K extends keyof PolicyDraftInputs>(key: K, value: PolicyDraftInputs[K]) => {
    setPolicyDraft((prev) => ({
      ...prev,
      dirty: true,
      inputs: { ...prev.inputs, [key]: value },
    }));
  };

  const commitSavePolicy = async () => {
    if (!selectedGroup || hasPolicyErrors) return;
    try {
      const res = await updatePolicy.mutateAsync({
        id: selectedGroup.id,
        revision: policyDraft.revision,
        policy: parsedPolicy,
      });
      setPolicyDraft({
        groupId: selectedGroup.id,
        revision: res.policy_revision,
        inputs: policyToInputs(normalizeGroupPolicy(res.policy)),
        dirty: false,
      });
      setProbeAllConfirmOpen(false);
      toast.success(`「${selectedGroup.name}」调度策略已保存（rev ${res.policy_revision}）`);
    } catch (err) {
      setProbeAllConfirmOpen(false);
      toast.error(err instanceof Error ? err.message : '保存分组策略失败');
    }
  };

  const handleSavePolicy = async () => {
    if (!selectedGroup || hasPolicyErrors) return;
    const prevPolicy = normalizeGroupPolicy(selectedGroup.policy);
    const turningOnProbeAll =
      parsedPolicy.probe_enabled && parsedPolicy.probe_all_models && !(prevPolicy.probe_enabled && prevPolicy.probe_all_models);
    if (turningOnProbeAll) {
      setProbeAllConfirmOpen(true);
      return;
    }
    await commitSavePolicy();
  };

  const handleSaveGlobalDefault = async () => {
    try {
      await updateGlobalDefault.mutateAsync(globalStrategyDraft);
      toast.success(`全局默认选路策略已更新为「${STRATEGY_LABELS[globalStrategyDraft]}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '保存全局默认策略失败');
    }
  };

  const handleResetPolicyDraft = () => {
    if (!selectedGroup) return;
    setPolicyDraft({
      groupId: selectedGroup.id,
      revision: selectedGroup.policy_revision ?? 1,
      inputs: policyToInputs(normalizeGroupPolicy(selectedGroup.policy)),
      dirty: false,
    });
  };

  const handleConfirmProbe = async () => {
    if (!probeTarget) return;
    const target = probeTarget;
    try {
      const res = await probeModel.mutateAsync({
        groupId: target.groupId,
        upstream_id: target.upstreamId,
        model: target.model,
      });
      setProbeTarget(null);
      if (res.ok) {
        toast.success(`探测成功：${target.upstreamName} / ${target.model}（${res.latency_ms} ms）`);
      } else {
        toast.error(
          `探测未通过：${target.upstreamName} / ${target.model}（${formatAttemptReason(res.reason)}，${res.latency_ms} ms）`
        );
      }
    } catch (err) {
      setProbeTarget(null);
      toast.error(err instanceof Error ? err.message : '执行手动探测失败');
    }
  };

  const handleResetHealth = async (row: RoutingModelState) => {
    const key = `${row.upstream_id}:${row.model}`;
    setResettingKey(key);
    try {
      const res = await resetModel.mutateAsync({
        groupId: row.group_id,
        upstream_id: row.upstream_id,
        model: row.model,
      });
      if (res.ok) {
        toast.success(`已重置 ${upstreamNameMap.get(row.upstream_id) ?? `#${row.upstream_id}`} / ${row.model} 状态`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '重置健康状态失败');
    } finally {
      setResettingKey(null);
    }
  };

  const handleAddMember = async (u: UpstreamItem) => {
    if (!selectedGroup) return;
    setMutatingUpstreamId(u.id);
    try {
      const nextGroupIds = Array.from(new Set([...u.group_ids, selectedGroup.id])).sort((a, b) => a - b);
      await patchUpstream.mutateAsync({
        id: u.id,
        payload: { group_ids: nextGroupIds, revision: u.revision },
      });
      toast.success(`已将「${u.name}」加入分组「${selectedGroup.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '添加成员失败');
    } finally {
      setMutatingUpstreamId(null);
    }
  };

  const handleRemoveMember = async (u: UpstreamItem) => {
    if (!selectedGroup) return;
    const nextGroupIds = u.group_ids.filter((gid) => gid !== selectedGroup.id);
    if (nextGroupIds.length === 0) {
      toast.error('每个上游至少需保留一个分组，请先将其加入其他分组再移出。');
      return;
    }
    setMutatingUpstreamId(u.id);
    try {
      await patchUpstream.mutateAsync({
        id: u.id,
        payload: { group_ids: nextGroupIds, revision: u.revision },
      });
      toast.success(`已将「${u.name}」移出分组「${selectedGroup.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '移出成员失败');
    } finally {
      setMutatingUpstreamId(null);
    }
  };

  const routingRows = useMemo(() => {
    const rows = routingQuery.data?.data ?? [];
    const q = healthSearch.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) =>
      row.model.toLowerCase().includes(q) || upstreamNameMap.get(row.upstream_id)?.toLowerCase().includes(q)
    );
  }, [routingQuery.data?.data, healthSearch, upstreamNameMap]);
  const visibleHealth = catalogPage(routingRows, healthPage);
  const routingEvents = routingQuery.data?.events ?? [];
  const activePolicy = selectedGroup ? normalizeGroupPolicy(selectedGroup.policy) : DEFAULT_GROUP_POLICY;
  const referenceNowSec = Math.max(routingQuery.data?.server_time ?? 0, nowSec);

  return (
    <div className="space-y-3 sm:space-y-4" data-testid="groups-page">
      {/* Compact Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground">
          共 <span className="font-mono font-medium text-foreground tabular-nums">{groups.length}</span> 个分组
        </span>
        {isAdmin && (
          <Button size="sm" onClick={openCreateModal} data-testid="open-create-group-btn">
            <FolderPlus className="size-4" />
            新建分组
          </Button>
        )}
      </div>

      {/* Global Default Dispatch Strategy (Admin only) */}
      {isAdmin && (
        <Card data-testid="global-dispatch-card">
          <CardContent className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">全局默认选路策略</div>
              <p className="text-xs text-muted-foreground">
                分组选择「跟随全局默认 (inherit)」时采用此策略（不能再选 inherit）。
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Select
                value={globalStrategyDraft}
                onValueChange={(v) => setGlobalStrategyDraft(v as GlobalDefaultStrategy)}
              >
                <SelectTrigger size="sm" className="w-40" data-testid="global-dispatch-strategy-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {GLOBAL_DEFAULT_STRATEGIES.map((s) => (
                    <SelectItem key={s} value={s}>
                      {STRATEGY_LABELS[s]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                size="sm"
                variant="outline"
                disabled={
                  updateGlobalDefault.isPending ||
                  globalStrategyDraft === globalDefaultQuery.data?.strategy
                }
                onClick={() => void handleSaveGlobalDefault()}
                data-testid="global-dispatch-save-btn"
              >
                保存全局
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {groupsQuery.isLoading ? (
        <div className="space-y-2 rounded-lg border bg-card p-4">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : groups.length === 0 ? (
        <Empty className="border bg-card py-12" data-testid="groups-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderKanban className="size-4" />
            </EmptyMedia>
            <EmptyTitle>还没有创建分组</EmptyTitle>
            <EmptyDescription>创建分组后可绑定上游站点、配置独立策略与签发下游密钥。</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" onClick={openCreateModal} data-testid="groups-empty-create-btn">
              <FolderPlus className="size-4" />
              创建第一个分组
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left: Group Selector List */}
          <div
            className="h-fit divide-y divide-border overflow-hidden rounded-lg border bg-card lg:col-span-4"
            data-testid="groups-list-card"
          >
            {groups.map((g) => {
              const active = g.id === selectedGroup?.id;
              const pol = normalizeGroupPolicy(g.policy);
              return (
                <div
                  key={g.id}
                  data-testid={`group-row-${g.id}`}
                  className={cn(
                    'flex items-center justify-between gap-2 px-3.5 py-2.5 transition-colors',
                    active ? 'bg-muted/80' : 'hover:bg-muted/35'
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedId(g.id)}
                    data-testid={`group-select-${g.id}`}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">{g.name}</span>
                      <Badge variant={pol.strategy === 'lowest_cost' ? 'default' : 'secondary'} className="font-normal">
                        {STRATEGY_LABELS[pol.strategy]}
                      </Badge>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{g.upstream_count} 站</span>
                      <span>·</span>
                      <span>{g.key_count} 密钥</span>
                      <span>·</span>
                      <span>{pol.probe_enabled ? `探测 ${pol.probe_interval_minutes}m` : '探测关闭'}</span>
                    </div>
                  </button>

                  {isAdmin && (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`重命名 ${g.name}`}
                        onClick={() => openRenameModal(g)}
                        data-testid={`group-rename-${g.id}`}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        aria-label={`删除 ${g.name}`}
                        onClick={() => setDeleteTarget(g)}
                        data-testid={`group-delete-${g.id}`}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Right: Tabs for Policy / Routing Health / Members */}
          <div className="min-w-0 lg:col-span-8">
            {selectedGroup && (
              <Tabs
                value={activeTab}
                onValueChange={(v) => setActiveTab(v as 'policy' | 'routing' | 'members')}
                className="space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <TabsList className="grid w-full grid-cols-3 sm:inline-flex sm:w-auto">
                    <TabsTrigger value="policy" className="min-w-0 px-2 text-xs sm:px-3" data-testid="group-tab-policy">
                      <span className="truncate">调度策略</span>
                    </TabsTrigger>
                    <TabsTrigger value="routing" className="min-w-0 px-2 text-xs sm:px-3" data-testid="group-tab-routing">
                      <span className="truncate">健康事件</span>
                    </TabsTrigger>
                    <TabsTrigger value="members" className="min-w-0 px-2 text-xs sm:px-3" data-testid="group-tab-members">
                      <span className="truncate">成员密钥</span>
                    </TabsTrigger>
                  </TabsList>

                  {activeTab === 'routing' && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={routingQuery.isFetching}
                      onClick={() => void routingQuery.refetch()}
                      data-testid="routing-refresh-btn"
                    >
                      <RefreshCw className={cn('size-3.5', routingQuery.isFetching && 'animate-spin')} />
                      刷新
                    </Button>
                  )}
                </div>

                {/* TAB 1: GROUP POLICY */}
                <TabsContent value="policy" className="mt-0">
                  <Card data-testid="group-policy-card">
                    <CardHeader>
                      <CardTitle>{selectedGroup.name}</CardTitle>
                      <CardDescription>
                        策略版本 <span className="font-mono text-foreground">rev {policyDraft.revision}</span>
                      </CardDescription>
                      {policyDraft.dirty && (
                        <CardAction>
                          <Badge variant="outline" data-testid="group-policy-dirty-badge">
                            未保存
                          </Badge>
                        </CardAction>
                      )}
                    </CardHeader>

                    <CardContent>
                      <FieldGroup>
                        {remotePolicyChanged && (
                          <Alert data-testid="group-policy-stale-warning">
                            <AlertTriangle className="size-4" />
                            <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span>后台策略已更新至 rev {selectedGroup.policy_revision}，当前草稿已保留。</span>
                              <Button variant="outline" size="xs" onClick={handleResetPolicyDraft}>
                                加载最新
                              </Button>
                            </AlertDescription>
                          </Alert>
                        )}

                        <Field>
                          <FieldLabel>同优先级选路策略</FieldLabel>
                          <Select
                            disabled={!isAdmin}
                            value={policyDraft.inputs.strategy}
                            onValueChange={(v) => updatePolicyField('strategy', v as GroupRoutingStrategy)}
                          >
                            <SelectTrigger className="w-full sm:max-w-xs" data-testid="group-policy-strategy-select">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {ALL_GROUP_STRATEGIES.map((s) => (
                                <SelectItem key={s} value={s}>
                                  {STRATEGY_LABELS[s]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <FieldDescription className="text-xs">
                            {STRATEGY_DESCRIPTIONS[policyDraft.inputs.strategy]}
                          </FieldDescription>
                        </Field>

                        <FieldSeparator />

                        <FieldSet>
                          <FieldLegend variant="label">重试、会话固定与并发排队</FieldLegend>
                          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                            <Field data-invalid={Boolean(policyErrors.max_attempts)}>
                              <FieldLabel htmlFor="pol-max-attempts">总尝试上限 (1–12)</FieldLabel>
                              <Input
                                id="pol-max-attempts"
                                disabled={!isAdmin}
                                inputMode="numeric"
                                value={policyDraft.inputs.max_attempts}
                                onChange={(e) => updatePolicyField('max_attempts', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-max-attempts"
                              />
                              {policyErrors.max_attempts && <FieldError>{policyErrors.max_attempts}</FieldError>}
                            </Field>

                            <Field data-invalid={Boolean(policyErrors.same_site_retries)}>
                              <FieldLabel htmlFor="pol-same-retries">同站重试轮数 (0–3)</FieldLabel>
                              <Input
                                id="pol-same-retries"
                                disabled={!isAdmin}
                                inputMode="numeric"
                                value={policyDraft.inputs.same_site_retries}
                                onChange={(e) => updatePolicyField('same_site_retries', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-same-site-retries"
                              />
                              {policyErrors.same_site_retries && (
                                <FieldError>{policyErrors.same_site_retries}</FieldError>
                              )}
                            </Field>

                            <Field data-invalid={Boolean(policyErrors.retry_delay_ms)}>
                              <FieldLabel htmlFor="pol-retry-delay">重试延迟 (0–5000ms)</FieldLabel>
                              <Input
                                id="pol-retry-delay"
                                disabled={!isAdmin}
                                inputMode="numeric"
                                value={policyDraft.inputs.retry_delay_ms}
                                onChange={(e) => updatePolicyField('retry_delay_ms', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-retry-delay-ms"
                              />
                              {policyErrors.retry_delay_ms && (
                                <FieldError>{policyErrors.retry_delay_ms}</FieldError>
                              )}
                            </Field>
                          </div>

                          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                            <Field data-invalid={Boolean(policyErrors.sticky_seconds)}>
                              <FieldLabel htmlFor="pol-sticky">会话固定时长 (0–86400s，0=关闭)</FieldLabel>
                              <Input
                                id="pol-sticky"
                                disabled={!isAdmin}
                                inputMode="numeric"
                                value={policyDraft.inputs.sticky_seconds}
                                onChange={(e) => updatePolicyField('sticky_seconds', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-sticky-seconds"
                              />
                              {policyErrors.sticky_seconds && (
                                <FieldError>{policyErrors.sticky_seconds}</FieldError>
                              )}
                            </Field>

                            <Field data-invalid={Boolean(policyErrors.queue_ms)}>
                              <FieldLabel htmlFor="pol-queue">并发槽排队上限 (0–30000ms，0=不排队)</FieldLabel>
                              <Input
                                id="pol-queue"
                                disabled={!isAdmin}
                                inputMode="numeric"
                                value={policyDraft.inputs.queue_ms}
                                onChange={(e) => updatePolicyField('queue_ms', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-queue-ms"
                              />
                              {policyErrors.queue_ms && <FieldError>{policyErrors.queue_ms}</FieldError>}
                            </Field>
                          </div>
                        </FieldSet>

                        <FieldSeparator />

                        <FieldSet>
                          <FieldLegend variant="label">提速降权、缓存粘性与输出保护</FieldLegend>
                          <Field orientation="horizontal" className="justify-between">
                            <FieldContent>
                              <FieldLabel htmlFor="pol-prompt-cache-sticky">Prompt Cache 前缀粘性</FieldLabel>
                              <FieldDescription className="text-xs">
                                自动按系统提示词与首轮对话哈希固定到同一上游和同一把 Key，提升 Claude/OpenAI/Gemini 缓存命中率（未设固定时长时默认 300 秒）。
                              </FieldDescription>
                            </FieldContent>
                            <Switch
                              id="pol-prompt-cache-sticky"
                              disabled={!isAdmin}
                              checked={policyDraft.inputs.prompt_cache_sticky}
                              onCheckedChange={(v) => updatePolicyField('prompt_cache_sticky', v)}
                              aria-label="开启 Prompt Cache 前缀粘性"
                              data-testid="group-policy-prompt-cache-sticky"
                            />
                          </Field>

                          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                            <Field data-invalid={Boolean(policyErrors.slow_ttft_ms)}>
                              <FieldLabel htmlFor="pol-slow-ttft">慢站首字降权 (0–60000ms)</FieldLabel>
                              <Input
                                id="pol-slow-ttft"
                                disabled={!isAdmin}
                                inputMode="numeric"
                                value={policyDraft.inputs.slow_ttft_ms}
                                onChange={(e) => updatePolicyField('slow_ttft_ms', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-slow-ttft-ms"
                              />
                              {policyErrors.slow_ttft_ms && <FieldError>{policyErrors.slow_ttft_ms}</FieldError>}
                            </Field>

                            <Field data-invalid={Boolean(policyErrors.min_tps)}>
                              <FieldLabel htmlFor="pol-min-tps">最低输出速度 (0–1000 tok/s)</FieldLabel>
                              <Input
                                id="pol-min-tps"
                                disabled={!isAdmin}
                                inputMode="numeric"
                                value={policyDraft.inputs.min_tps}
                                onChange={(e) => updatePolicyField('min_tps', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-min-tps"
                              />
                              {policyErrors.min_tps && <FieldError>{policyErrors.min_tps}</FieldError>}
                            </Field>

                            <Field data-invalid={Boolean(policyErrors.max_output_tokens)}>
                              <FieldLabel htmlFor="pol-max-output">单次输出上限 (0=不限)</FieldLabel>
                              <Input
                                id="pol-max-output"
                                disabled={!isAdmin}
                                inputMode="numeric"
                                value={policyDraft.inputs.max_output_tokens}
                                onChange={(e) => updatePolicyField('max_output_tokens', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-max-output-tokens"
                              />
                              {policyErrors.max_output_tokens && (
                                <FieldError>{policyErrors.max_output_tokens}</FieldError>
                              )}
                            </Field>
                          </div>

                          <Field data-invalid={Boolean(policyErrors.model_fallbacks)}>
                            <FieldLabel htmlFor="pol-fallbacks">模型自动降级链（可选）</FieldLabel>
                            <Textarea
                              id="pol-fallbacks"
                              disabled={!isAdmin}
                              rows={3}
                              value={policyDraft.inputs.model_fallbacks_text}
                              onChange={(e) => updatePolicyField('model_fallbacks_text', e.target.value)}
                              placeholder={'claude-opus-4-6 = claude-sonnet-4-6, gpt-5.4\n* = gpt-4o-mini'}
                              className="font-mono text-xs"
                              data-testid="group-policy-model-fallbacks"
                            />
                            <FieldDescription className="text-xs">
                              每行一条规则（源模型 = 备用模型1, 备用模型2，支持 * 通配）。主模型全部上游不可用或失败时按顺序降级，响应头会附带 x-prismgate-fallback-model。
                            </FieldDescription>
                            {policyErrors.model_fallbacks && <FieldError>{policyErrors.model_fallbacks}</FieldError>}
                          </Field>
                        </FieldSet>

                        <FieldSeparator />

                        <FieldSet>
                          <Field orientation="horizontal" className="justify-between">
                            <FieldContent>
                              <FieldLegend variant="label" className="mb-0">
                                自动熔断与恢复
                              </FieldLegend>
                              <FieldDescription className="text-xs">
                                逐组、逐站、逐模型独立计数；429 与鉴权失败冷却始终生效。
                              </FieldDescription>
                            </FieldContent>
                            <Switch
                              checked={policyDraft.inputs.breaker_enabled}
                              onCheckedChange={(v) => updatePolicyField('breaker_enabled', v)}
                              aria-label="开启自动熔断"
                              data-testid="group-policy-breaker-switch"
                            />
                          </Field>

                          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                            <Field data-invalid={Boolean(policyErrors.failure_threshold)}>
                              <FieldLabel htmlFor="pol-fail">失败阈值 (1–50)</FieldLabel>
                              <Input
                                id="pol-fail"
                                inputMode="numeric"
                                value={policyDraft.inputs.failure_threshold}
                                onChange={(e) => updatePolicyField('failure_threshold', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-failure-threshold"
                              />
                              {policyErrors.failure_threshold && (
                                <FieldError>{policyErrors.failure_threshold}</FieldError>
                              )}
                            </Field>

                            <Field data-invalid={Boolean(policyErrors.cooldown_seconds)}>
                              <FieldLabel htmlFor="pol-cool">冷却秒数 (10–86400)</FieldLabel>
                              <Input
                                id="pol-cool"
                                inputMode="numeric"
                                value={policyDraft.inputs.cooldown_seconds}
                                onChange={(e) => updatePolicyField('cooldown_seconds', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-cooldown-seconds"
                              />
                              {policyErrors.cooldown_seconds && (
                                <FieldError>{policyErrors.cooldown_seconds}</FieldError>
                              )}
                            </Field>

                            <Field data-invalid={Boolean(policyErrors.recovery_threshold)}>
                              <FieldLabel htmlFor="pol-rec">恢复成功次 (1–10)</FieldLabel>
                              <Input
                                id="pol-rec"
                                inputMode="numeric"
                                value={policyDraft.inputs.recovery_threshold}
                                onChange={(e) => updatePolicyField('recovery_threshold', e.target.value)}
                                className="font-mono"
                                data-testid="group-policy-recovery-threshold"
                              />
                              {policyErrors.recovery_threshold && (
                                <FieldError>{policyErrors.recovery_threshold}</FieldError>
                              )}
                            </Field>
                          </div>
                        </FieldSet>

                        <FieldSeparator />

                        <FieldSet>
                          <Field orientation="horizontal" className="justify-between">
                            <FieldContent>
                              <FieldLegend variant="label" className="mb-0">
                                主动定时健康探测
                              </FieldLegend>
                              <FieldDescription className="text-xs">
                                默认关闭；关闭时仍由真实请求触发熔断与冷却恢复。
                              </FieldDescription>
                            </FieldContent>
                            <Switch
                              disabled={!isAdmin}
                              checked={policyDraft.inputs.probe_enabled}
                              onCheckedChange={(v) => updatePolicyField('probe_enabled', v)}
                              aria-label="开启主动定时健康探测"
                              data-testid="group-policy-probe-switch"
                            />
                          </Field>

                          <Field orientation="horizontal" className="justify-between rounded-lg border px-3 py-2">
                            <FieldContent>
                              <FieldLabel htmlFor="pol-probe-all">全模型主动探测（probe_all_models）</FieldLabel>
                              <FieldDescription className="text-xs">
                                默认关闭。开启后组内全部可用模型（含新同步模型）都将参与付费定时探测。
                              </FieldDescription>
                            </FieldContent>
                            <Switch
                              id="pol-probe-all"
                              disabled={!isAdmin}
                              checked={policyDraft.inputs.probe_all_models}
                              onCheckedChange={(v) => updatePolicyField('probe_all_models', v)}
                              aria-label="开启全模型主动探测"
                              data-testid="group-policy-probe-all-models-switch"
                            />
                          </Field>

                          <Alert data-testid="group-policy-probe-cost-warning">
                            <AlertTriangle className="size-4" />
                            <AlertTitle className="text-xs">可能产生上游调用费用</AlertTitle>
                            <AlertDescription className="text-xs">
                              {policyDraft.inputs.probe_all_models
                                ? '已勾选全模型探测：组内每个可用模型（含新同步模型）均可能产生付费推理调用。'
                                : '使用各站探测模型发送短请求，'}
                              单次上限 {PROBE_EXECUTION_LIMITS.maxOutputTokens} 输出 token、
                              {PROBE_EXECUTION_LIMITS.timeoutSeconds}s 超时，间隔{' '}
                              {GROUP_POLICY_BOUNDS.probe_interval_minutes.min}–
                              {GROUP_POLICY_BOUNDS.probe_interval_minutes.max} 分钟。
                            </AlertDescription>
                          </Alert>

                          <Field
                            className="sm:max-w-xs"
                            data-invalid={Boolean(policyErrors.probe_interval_minutes)}
                          >
                            <FieldLabel htmlFor="pol-probe-interval">探测间隔（分钟）</FieldLabel>
                            <Input
                              id="pol-probe-interval"
                              disabled={!isAdmin}
                              inputMode="numeric"
                              value={policyDraft.inputs.probe_interval_minutes}
                              onChange={(e) => updatePolicyField('probe_interval_minutes', e.target.value)}
                              className="font-mono"
                              data-testid="group-policy-probe-interval"
                            />
                            {policyErrors.probe_interval_minutes && (
                              <FieldError>{policyErrors.probe_interval_minutes}</FieldError>
                            )}
                          </Field>
                        </FieldSet>

                        {isAdmin && (
                          <div className="flex flex-wrap justify-end gap-2 pt-1">
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={!policyDraft.dirty || updatePolicy.isPending}
                              onClick={handleResetPolicyDraft}
                              data-testid="group-policy-reset-btn"
                            >
                              撤销
                            </Button>
                            <Button
                              size="sm"
                              disabled={!policyDraft.dirty || hasPolicyErrors || updatePolicy.isPending}
                              onClick={handleSavePolicy}
                              data-testid="group-policy-save-btn"
                            >
                              <Save className="size-3.5" />
                              {updatePolicy.isPending ? '保存中…' : '保存策略'}
                            </Button>
                          </div>
                        )}
                      </FieldGroup>
                    </CardContent>
                  </Card>
                </TabsContent>

                {/* TAB 2: PER-MODEL HEALTH & EVENTS */}
                <TabsContent value="routing" className="mt-0 space-y-4">
                  <Card data-testid="group-routing-health-card">
                    <CardHeader>
                      <CardTitle>逐模型健康状态（{routingRows.length}）</CardTitle>
                      <CardDescription>手动探测将发起真实推理请求，触发前需二次确认。</CardDescription>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Input
                          type="search"
                          className="h-8 min-w-0 sm:max-w-xs"
                          placeholder="搜索站点或模型"
                          aria-label="搜索站点或模型"
                          data-testid="routing-model-search"
                          value={healthSearch}
                          onChange={(e) => {
                            setHealthSearch(e.target.value);
                            setHealthPage(1);
                          }}
                        />
                        <CatalogPager page={visibleHealth.page} pages={visibleHealth.pages} onPage={setHealthPage} />
                      </div>
                    </CardHeader>
                    <CardContent className="px-0 sm:px-6">
                      {routingQuery.isLoading ? (
                        <div className="space-y-2 px-6 sm:px-0">
                          <Skeleton className="h-10 w-full" />
                          <Skeleton className="h-10 w-full" />
                        </div>
                      ) : routingQuery.isError ? (
                        <div className="px-6 py-6 text-center text-xs text-destructive">
                          {routingQuery.error.message}
                        </div>
                      ) : routingRows.length === 0 ? (
                        <Empty className="mx-4 border py-8 sm:mx-0">
                          <EmptyHeader>
                            <EmptyMedia variant="icon">
                              <Activity className="size-4" />
                            </EmptyMedia>
                            <EmptyTitle>暂无模型状态</EmptyTitle>
                            <EmptyDescription>
                              {healthSearch.trim() ? '调整搜索内容后重试。' : '为本组添加含模型的上游站点后即可查看。'}
                            </EmptyDescription>
                          </EmptyHeader>
                        </Empty>
                      ) : !isMobile ? (
                        <div className="overflow-hidden rounded-lg border">
                          <Table>
                            <TableHeader className="bg-muted/50">
                              <TableRow className="hover:bg-transparent">
                                <TableHead className="pl-4">站点 / 模型</TableHead>
                                <TableHead>状态</TableHead>
                                <TableHead>失败 / 冷却</TableHead>
                                <TableHead className="text-right">耗时</TableHead>
                                <TableHead className="pr-4 text-right">操作</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {visibleHealth.rows.map((row) => {
                                const upstreamName =
                                  upstreamNameMap.get(row.upstream_id) ?? `上游 #${row.upstream_id}`;
                                const cooldownSec = getCooldownRemainingSeconds(row.health.retry_at, referenceNowSec);
                                const rowKey = `${row.upstream_id}:${row.model}`;
                                const probeBlocked =
                                  row.blocked_reason === 'disabled' ||
                                  row.blocked_reason === 'low_balance' ||
                                  row.blocked_reason === 'invalid_credentials' ||
                                  cooldownSec > 0;

                                return (
                                  <TableRow
                                    key={rowKey}
                                    data-testid={`routing-health-row-${row.upstream_id}-${row.model}`}
                                  >
                                    <TableCell className="pl-4">
                                      <div className="font-medium text-foreground">{upstreamName}</div>
                                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-muted-foreground">
                                        <span>{row.model}</span>
                                        {row.probe_model && (
                                          <Badge variant="outline" className="font-sans text-[10px] font-normal">
                                            探测目标
                                          </Badge>
                                        )}
                                      </div>
                                    </TableCell>
                                    <TableCell>
                                      <HealthStatusIndicator state={row.health.state} busy={row.health.busy} />
                                      {typeof row.available_credentials === 'number' && (
                                        <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                                          可用凭据 {row.available_credentials}
                                        </div>
                                      )}
                                      {Array.isArray(row.credentials) && row.credentials.length > 0 && (
                                        <div className="mt-1 flex flex-wrap gap-1">
                                          {row.credentials.map((cred) => (
                                            <Badge
                                              key={cred.credential_id}
                                              variant="outline"
                                              className="font-mono text-[10px] font-normal"
                                            >
                                              {cred.credential_id === 0 ? '主' : `#${cred.credential_id}`}:
                                              {cred.blocked_reason
                                                ? BLOCKED_REASON_LABELS[cred.blocked_reason] ?? cred.blocked_reason
                                                : HEALTH_STATE_LABELS[cred.health.state] ?? cred.health.state}
                                            </Badge>
                                          ))}
                                        </div>
                                      )}
                                      {row.blocked_reason && (
                                        <div className="mt-1 text-xs text-destructive">
                                          {BLOCKED_REASON_LABELS[row.blocked_reason] ?? row.blocked_reason}
                                        </div>
                                      )}
                                    </TableCell>
                                    <TableCell className="font-mono text-xs tabular-nums">
                                      <div>
                                        {row.health.failures}/{activePolicy.failure_threshold} · 恢复{' '}
                                        {row.health.successes}/{activePolicy.recovery_threshold}
                                      </div>
                                      {cooldownSec > 0 && (
                                        <div className="text-destructive">
                                          冷却 {formatDurationSeconds(cooldownSec)}
                                        </div>
                                      )}
                                    </TableCell>
                                    <TableCell className="text-right font-mono text-xs tabular-nums">
                                      <div>{row.health.last_checked_at ? `${row.health.latency_ms}ms` : '—'}</div>
                                      <div className="font-sans text-muted-foreground">
                                        {formatAttemptReason(row.health.reason)}
                                      </div>
                                    </TableCell>
                                    <TableCell className="pr-4 text-right">
                                      <div className="flex justify-end gap-1.5">
                                        {isAdmin && (
                                          <Button
                                            variant="outline"
                                            size="xs"
                                            disabled={probeBlocked || probeModel.isPending}
                                            onClick={() =>
                                              setProbeTarget({
                                                groupId: row.group_id,
                                                upstreamId: row.upstream_id,
                                                upstreamName,
                                                model: row.model,
                                              })
                                            }
                                            data-testid={`routing-probe-btn-${row.upstream_id}-${row.model}`}
                                          >
                                            <Radar className="size-3" />
                                            探测
                                          </Button>
                                        )}
                                        {canReset && (
                                          <Button
                                            variant="outline"
                                            size="xs"
                                            disabled={resettingKey === rowKey}
                                            onClick={() => handleResetHealth(row)}
                                            data-testid={`routing-reset-btn-${row.upstream_id}-${row.model}`}
                                          >
                                            <RotateCcw className="size-3" />
                                            重置
                                          </Button>
                                        )}
                                      </div>
                                    </TableCell>
                                  </TableRow>
                                );
                              })}
                            </TableBody>
                          </Table>
                        </div>
                      ) : (
                        <div className="divide-y divide-border border-y">
                          {visibleHealth.rows.map((row) => {
                            const upstreamName =
                              upstreamNameMap.get(row.upstream_id) ?? `上游 #${row.upstream_id}`;
                            const cooldownSec = getCooldownRemainingSeconds(row.health.retry_at, referenceNowSec);
                            const rowKey = `${row.upstream_id}:${row.model}`;
                            const probeBlocked =
                              row.blocked_reason === 'disabled' ||
                              row.blocked_reason === 'low_balance' ||
                              row.blocked_reason === 'invalid_credentials' ||
                              cooldownSec > 0;
                            return (
                              <div
                                key={rowKey}
                                data-testid={`routing-health-row-${row.upstream_id}-${row.model}`}
                                className="space-y-1.5 px-4 py-2.5 text-xs"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="truncate font-medium text-foreground">{upstreamName}</span>
                                  <HealthStatusIndicator state={row.health.state} busy={row.health.busy} />
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-muted-foreground tabular-nums">
                                  <span className="truncate">{row.model}</span>
                                  <span>
                                    失败 {row.health.failures}/{activePolicy.failure_threshold} ·{' '}
                                    {row.health.last_checked_at ? `${row.health.latency_ms}ms` : '—'}
                                  </span>
                                </div>
                                {cooldownSec > 0 && (
                                  <div className="font-mono text-destructive">
                                    剩余冷却 {formatDurationSeconds(cooldownSec)}
                                  </div>
                                )}
                                {row.blocked_reason && (
                                  <div className="text-destructive">
                                    {BLOCKED_REASON_LABELS[row.blocked_reason] ?? row.blocked_reason}
                                  </div>
                                )}
                                {(isAdmin || canReset) && (
                                  <div className="flex gap-1.5 pt-1">
                                    {isAdmin && (
                                      <Button
                                        variant="outline"
                                        size="xs"
                                        disabled={probeBlocked || probeModel.isPending}
                                        onClick={() =>
                                          setProbeTarget({
                                            groupId: row.group_id,
                                            upstreamId: row.upstream_id,
                                            upstreamName,
                                            model: row.model,
                                          })
                                        }
                                        data-testid={`routing-probe-btn-${row.upstream_id}-${row.model}`}
                                      >
                                        <Radar className="size-3" />
                                        探测
                                      </Button>
                                    )}
                                    {canReset && (
                                      <Button
                                        variant="outline"
                                        size="xs"
                                        disabled={resettingKey === rowKey}
                                        onClick={() => handleResetHealth(row)}
                                        data-testid={`routing-reset-btn-${row.upstream_id}-${row.model}`}
                                      >
                                        <RotateCcw className="size-3" />
                                        重置
                                      </Button>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {visibleHealth.pages > 1 && (
                        <div className="px-4 pt-3 sm:px-0">
                          <CatalogPager page={visibleHealth.page} pages={visibleHealth.pages} onPage={setHealthPage} />
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  {/* Recent Routing Events */}
                  <Card data-testid="group-routing-events-card">
                    <CardHeader>
                      <CardTitle>探测与熔断事件（{routingEvents.length}）</CardTitle>
                    </CardHeader>
                    <CardContent className="px-0 sm:px-6">
                      {routingEvents.length === 0 ? (
                        <p className="px-6 py-4 text-center text-xs text-muted-foreground sm:px-0">
                          暂无探测、熔断或重置事件。
                        </p>
                      ) : (
                        <ul className="divide-y divide-border border-y sm:rounded-lg sm:border">
                          {routingEvents.slice(0, 30).map((ev) => (
                            <li
                              key={ev.id}
                              data-testid={`routing-event-row-${ev.id}`}
                              className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge variant="outline" className="font-normal">
                                    {ROUTING_EVENT_KIND_LABELS[ev.kind] ?? ev.kind}
                                  </Badge>
                                  <span className="font-medium text-foreground">
                                    {upstreamNameMap.get(ev.upstream_id) ?? `上游 #${ev.upstream_id}`}
                                  </span>
                                  <code className="font-mono text-muted-foreground">{ev.model}</code>
                                </div>
                                <div className="text-muted-foreground">{formatAttemptReason(ev.reason)}</div>
                              </div>
                              <div className="shrink-0 text-right font-mono text-muted-foreground tabular-nums">
                                <div>{ev.latency_ms > 0 ? `${ev.latency_ms}ms` : '—'}</div>
                                <div>{formatUnixTime(ev.created_at)}</div>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </CardContent>
                  </Card>
                </TabsContent>

                {/* TAB 3: MEMBERS & BOUND KEYS */}
                <TabsContent value="members" className="mt-0 space-y-4">
                  <Card data-testid="group-members-card">
                    <CardHeader>
                      <CardTitle>组内上游（{memberUpstreams.length}）</CardTitle>
                      <CardDescription>按优先级从小到大排列</CardDescription>
                      <CardAction>
                        <Button asChild variant="outline" size="xs">
                          <Link to="/upstreams">上游管理</Link>
                        </Button>
                      </CardAction>
                    </CardHeader>
                    <CardContent className="space-y-4 px-0 sm:px-6">
                      {memberUpstreams.length === 0 ? (
                        <p className="px-6 py-4 text-center text-xs text-muted-foreground sm:px-0">
                          该分组暂无上游成员。
                        </p>
                      ) : (
                        <ul className="divide-y divide-border border-y sm:rounded-lg sm:border">
                          {memberUpstreams.map((u) => {
                            const isOnlyGroup = u.group_ids.length <= 1;
                            return (
                              <li
                                key={u.id}
                                data-testid={`group-member-upstream-${u.id}`}
                                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-medium text-foreground [overflow-wrap:anywhere]">{u.name}</span>
                                    <Badge variant="outline" className="font-mono text-[10px] font-normal">
                                      P{u.priority}
                                    </Badge>
                                    {!u.enabled && (
                                      <Badge variant="secondary" className="text-[10px] font-normal">
                                        已停用
                                      </Badge>
                                    )}
                                  </div>
                                  <div className="font-mono text-xs text-muted-foreground">
                                    {u.models.length} 模型
                                  </div>
                                </div>
                                {isAdmin && (
                                  <Button
                                    variant="outline"
                                    size="xs"
                                    disabled={isOnlyGroup || mutatingUpstreamId === u.id}
                                    title={isOnlyGroup ? '上游至少需保留 1 个分组' : '从本组移出'}
                                    onClick={() => handleRemoveMember(u)}
                                    data-testid={`group-remove-upstream-${u.id}`}
                                  >
                                    <Unlink className="size-3" />
                                    {isOnlyGroup ? '唯一分组' : '移出'}
                                  </Button>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}

                      {isAdmin && candidateUpstreams.length > 0 && (
                        <div className="px-4 sm:px-0">
                          <div className="mb-2 text-xs text-muted-foreground">
                            可加入本组（{candidateUpstreams.length}）
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {candidateUpstreams.map((u) => (
                              <Button
                                key={u.id}
                                variant="outline"
                                size="xs"
                                disabled={mutatingUpstreamId === u.id}
                                onClick={() => handleAddMember(u)}
                                data-testid={`group-add-upstream-${u.id}`}
                              >
                                <Plus className="size-3" />
                                {u.name}
                              </Button>
                            ))}
                          </div>
                        </div>
                      )}
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader>
                      <CardTitle>绑定本组的密钥（{groupKeys.length}）</CardTitle>
                      <CardAction>
                        <Button asChild variant="outline" size="xs">
                          <Link to="/keys">密钥管理</Link>
                        </Button>
                      </CardAction>
                    </CardHeader>
                    <CardContent className="px-0 sm:px-6">
                      {groupKeys.length === 0 ? (
                        <p className="px-6 py-4 text-center text-xs text-muted-foreground sm:px-0">
                          暂无下游密钥绑定到该分组。
                        </p>
                      ) : (
                        <ul className="divide-y divide-border border-y sm:rounded-lg sm:border">
                          {groupKeys.map((k) => (
                            <li
                              key={k.id}
                              className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm"
                            >
                              <div className="flex items-center gap-2">
                                <span className="font-medium text-foreground">{k.name}</span>
                                {!k.enabled && (
                                  <Badge variant="outline" className="text-[10px] font-normal">
                                    已禁用
                                  </Badge>
                                )}
                              </div>
                              <code className="font-mono text-xs text-muted-foreground">{k.key_hint}</code>
                            </li>
                          ))}
                        </ul>
                      )}
                    </CardContent>
                  </Card>
                </TabsContent>
              </Tabs>
            )}
          </div>
        </div>
      )}

      {/* Create / Rename Group Dialog */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent
          data-testid="group-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>{editing ? `重命名分组：${editing.name}` : '新建分组'}</DialogTitle>
            <DialogDescription>1–80 个可打印字符，不区分大小写唯一。</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit(onSubmitGroup)} noValidate data-testid="group-form">
            <FieldGroup>
              <Field data-invalid={Boolean(errors.name)}>
                <FieldLabel htmlFor="group-name">分组名称 *</FieldLabel>
                <Input
                  id="group-name"
                  placeholder="例如：GPT 生产组"
                  data-testid="group-name-input"
                  {...register('name')}
                />
                <FieldError errors={[errors.name]} />
              </Field>

              {formError && (
                <Alert variant="destructive" data-testid="group-form-error">
                  <AlertDescription className="text-xs">{formError}</AlertDescription>
                </Alert>
              )}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setModalOpen(false)} data-testid="group-cancel-btn">
                  取消
                </Button>
                <Button
                  type="submit"
                  disabled={isSubmitting || createGroup.isPending || renameGroup.isPending}
                  data-testid="group-submit-btn"
                >
                  {editing ? '保存' : '创建'}
                </Button>
              </DialogFooter>
            </FieldGroup>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="确认删除分组"
        description={
          deleteTarget
            ? `确定删除分组「${deleteTarget.name}」吗？若仍有上游站点或下游密钥绑定到该分组，服务端将拒绝删除。`
            : ''
        }
        isPending={deleteGroup.isPending}
        onConfirm={handleConfirmDelete}
      />

      <ConfirmDialog
        open={probeAllConfirmOpen}
        onOpenChange={setProbeAllConfirmOpen}
        title="确认开启全模型主动探测？"
        description="开启 probe_all_models 后，分组内所有可用模型（含后续新同步模型）均会按定时计划发起真实付费推理探测，请确认已评估调用费用。"
        confirmLabel="确认开启并保存"
        destructive={false}
        isPending={updatePolicy.isPending}
        onConfirm={commitSavePolicy}
        testId="group-policy-probe-all-confirm-dialog"
        confirmTestId="group-policy-probe-all-confirm-ok"
        cancelTestId="group-policy-probe-all-confirm-cancel"
      />

      <ConfirmDialog
        open={Boolean(probeTarget)}
        onOpenChange={(open) => !open && setProbeTarget(null)}
        title="确认发起手动健康探测？"
        description={
          probeTarget
            ? `将向「${probeTarget.upstreamName}」的模型「${probeTarget.model}」发起一次真实推理请求（最多 ${PROBE_EXECUTION_LIMITS.maxOutputTokens} 输出 token、${PROBE_EXECUTION_LIMITS.timeoutSeconds} 秒超时），可能产生上游扣费。确认继续吗？`
            : ''
        }
        confirmLabel="确认探测"
        destructive={false}
        isPending={probeModel.isPending}
        onConfirm={handleConfirmProbe}
        testId="routing-probe-confirm-dialog"
        confirmTestId="routing-probe-confirm-ok"
        cancelTestId="routing-probe-confirm-cancel"
      />
    </div>
  );
}
