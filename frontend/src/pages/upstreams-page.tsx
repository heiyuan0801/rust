// 职责: 基于官方 shadcn/ui Data Table、DropdownMenu、Sheet 与 Field 重构上游站点管理页，提供紧凑高密度的桌面表格与手机列表、站内详情抽屉及计费/探测配置。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/hooks/use-mobile.ts
//   frontend/src/components/confirm-dialog.tsx
//   frontend/src/components/ui/sheet.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   切换 billing_provider 时必须立即将 reserve 重置为 0，避免跨 USD/QUOTA 单位误用阈值；
//   POST /admin/upstreams/{id}/billing 返回 200 时仍需检查 billing.error 并清晰区分历史报价与最新错误；
//   严禁在 DOM 中渲染完整上游密钥，仅展示后端返回的 key_hint。

import { useMemo, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { Link } from '@tanstack/react-router';
import { toast } from 'sonner';
import {
  AlertCircle,
  AlertTriangle,
  Eye,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Trash2,
  Upload,
  Wallet,
} from 'lucide-react';
import {
  useCreateGroupMutation,
  useCreateUpstreamMutation,
  useDeleteUpstreamMutation,
  useGroupsQuery,
  usePatchUpstreamMutation,
  useRefreshAllModelsMutation,
  useRoutingQuery,
  useSessionQuery,
  useSyncUpstreamBillingMutation,
  useSyncUpstreamMutation,
  useUpstreamsQuery,
} from '@/api/hooks';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { UpstreamBulkImportDialog } from '@/components/upstream-bulk-import-dialog';
import { UpstreamCredentialsPanel } from '@/components/upstream-credentials-panel';
import { UpstreamOptionsDialog } from '@/components/upstream-options-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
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
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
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
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useIsMobile } from '@/hooks/use-mobile';
import {
  BILLING_PROVIDER_LABELS,
  BILLING_SOURCE_LABELS,
  BILLING_STATUS_LABELS,
  BLOCKED_REASON_LABELS,
  buildCreateUpstreamPayload,
  buildPatchUpstreamPayload,
  filterUpstreams,
  formatAttemptReason,
  formatBillingBalance,
  formatMultiplierValue,
  formatUnixTime,
  getBillingUnitLabel,
  HEALTH_STATE_LABELS,
  isAdminRole,
  isReferenceOnlyBillingSource,
  normalizeBaseUrlForCompare,
  PRICE_SOURCE_LABELS,
  resolveReserveOnProviderChange,
  indexUpstreamHealth,
  UPSTREAM_PROTOCOL_LABELS,
  type BillingProvider,
  type ProbeEndpoint,
  type UpstreamHealthSummary,
  type UpstreamItem,
  type UpstreamProtocol,
} from '@/lib/gateway';
import { cn } from '@/lib/utils';

const upstreamFormSchema = z.object({
  name: z.string().trim().min(1, '请输入站点名称').max(128, '名称最多 128 个字符'),
  base_url: z.string().trim().min(1, '请输入 Base URL'),
  api_key: z.string(),
  group_ids: z.array(z.number().int().positive()).min(1, '请至少选择一个所属分组'),
  modelsText: z.string(),
  priority: z.string().regex(/^\d+$/, '优先级必须为 0–10000 的整数'),
  enabled: z.boolean(),
  billing_provider: z.enum(['none', 'sub2api', 'newapi']),
  reserve: z.string(),
  manual_multiplier: z.string(),
  probe_model: z.string(),
  probe_endpoint: z.enum(['chat', 'responses']),
  protocol: z.enum(['openai', 'chat', 'responses', 'anthropic', 'gemini']),
});

type UpstreamFormValues = z.infer<typeof upstreamFormSchema>;

function extractHostLabel(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return parsed.host;
  } catch {
    return baseUrl;
  }
}

function getHealthDotClass(kind: UpstreamHealthSummary['kind']): string {
  switch (kind) {
    case 'healthy':
      return 'bg-emerald-500';
    case 'blocked':
    case 'open':
      return 'bg-destructive';
    case 'partial_open':
    case 'degraded':
    case 'half_open':
      return 'bg-amber-500';
    default:
      return 'bg-muted-foreground/45';
  }
}

function HealthStatusCell({ summary, testId }: { summary: UpstreamHealthSummary; testId?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          data-testid={testId}
          className="inline-flex items-center gap-1.5 text-sm text-foreground whitespace-nowrap"
        >
          <span className={cn('size-2 shrink-0 rounded-full', getHealthDotClass(summary.kind))} />
          <span>{summary.label}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent>{summary.detail}</TooltipContent>
    </Tooltip>
  );
}

function DetailRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span
        className={cn(
          'min-w-0 text-right text-foreground [overflow-wrap:anywhere]',
          mono && 'font-mono tabular-nums'
        )}
      >
        {value}
      </span>
    </div>
  );
}

export function UpstreamsPage() {
  const isMobile = useIsMobile();
  const sessionQuery = useSessionQuery(true);
  const isAdmin = isAdminRole(sessionQuery.data?.role);
  const upstreamsQuery = useUpstreamsQuery(true);
  const groupsQuery = useGroupsQuery(true);
  const routingQuery = useRoutingQuery(null, true);

  const createUpstream = useCreateUpstreamMutation();
  const patchUpstream = usePatchUpstreamMutation();
  const syncUpstream = useSyncUpstreamMutation();
  const syncBilling = useSyncUpstreamBillingMutation();
  const deleteUpstream = useDeleteUpstreamMutation();
  const createGroup = useCreateGroupMutation();
  const refreshAllModels = useRefreshAllModelsMutation();

  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

  const [detailId, setDetailId] = useState<number | null>(null);
  const [optionsUpstream, setOptionsUpstream] = useState<UpstreamItem | null>(null);
  const [bulkImportOpen, setBulkImportOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<UpstreamItem | null>(null);
  const [formError, setFormError] = useState('');

  const [quickGroupName, setQuickGroupName] = useState('');
  const [showQuickGroup, setShowQuickGroup] = useState(false);

  const [syncingId, setSyncingId] = useState<number | null>(null);
  const [syncingBillingId, setSyncingBillingId] = useState<number | null>(null);
  const [togglingId, setTogglingId] = useState<number | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<UpstreamItem | null>(null);

  const groups = groupsQuery.data ?? [];
  const upstreams = upstreamsQuery.data ?? [];
  const routingRows = routingQuery.data?.data ?? [];
  const healthByUpstream = useMemo(
    () => indexUpstreamHealth(upstreams, routingRows),
    [upstreams, routingRows]
  );

  const detailUpstream = useMemo(
    () => (detailId !== null ? upstreams.find((u) => u.id === detailId) ?? null : null),
    [detailId, upstreams]
  );

  const groupNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const detailRoutingEntries = useMemo(() => {
    if (!detailUpstream) return [];
    return routingRows
      .filter((row) => row.upstream_id === detailUpstream.id)
      .map((row) => ({
        groupName: groupNameMap.get(row.group_id) ?? `分组 #${row.group_id}`,
        model: row.model,
        state: row.health.state,
        blockedReason: row.blocked_reason || '',
        reason: row.health.reason || '',
        failures: row.health.failures,
        latencyMs: row.health.latency_ms,
        checkedAt: row.health.last_checked_at,
        availableCredentials: row.available_credentials,
        credentials: row.credentials ?? [],
      }));
  }, [detailUpstream, routingRows, groupNameMap]);

  const filtered = useMemo(
    () => filterUpstreams(upstreams, { query: search, groupId: groupFilter, status: statusFilter }),
    [upstreams, search, groupFilter, statusFilter]
  );

  const summary = useMemo(() => {
    const enabled = upstreams.filter((u) => u.enabled).length;
    const blocked = upstreams.filter((u) => Boolean(u.billing?.blocked_reason)).length;
    return { total: upstreams.length, enabled, blocked };
  }, [upstreams]);

  const {
    register,
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
    getValues,
    formState: { errors, isSubmitting },
  } = useForm<UpstreamFormValues>({
    resolver: zodResolver(upstreamFormSchema),
    defaultValues: {
      name: '',
      base_url: '',
      api_key: '',
      group_ids: [],
      modelsText: '',
      priority: '100',
      enabled: true,
      billing_provider: 'none',
      reserve: '0',
      manual_multiplier: '0',
      probe_model: '',
      probe_endpoint: 'chat',
      protocol: 'openai',
    },
  });

  const watchedBaseUrl = watch('base_url');
  const watchedBillingProvider = watch('billing_provider');
  const watchedProbeModel = watch('probe_model');

  const urlChangedOnEdit = useMemo(() => {
    if (!editing) return false;
    const nextCheck = normalizeBaseUrlForCompare(watchedBaseUrl ?? '');
    const origCheck = normalizeBaseUrlForCompare(editing.base_url);
    return nextCheck.ok && origCheck.ok && nextCheck.value !== origCheck.value;
  }, [editing, watchedBaseUrl]);

  const probeModelMissing = useMemo(() => {
    if (!editing || !watchedProbeModel.trim() || editing.models.length === 0) return false;
    return !editing.models.includes(watchedProbeModel.trim());
  }, [editing, watchedProbeModel]);

  const openCreateModal = () => {
    setEditing(null);
    setFormError('');
    setShowQuickGroup(false);
    setQuickGroupName('');
    reset({
      name: '',
      base_url: '',
      api_key: '',
      group_ids: groups.length === 1 ? [groups[0].id] : [],
      modelsText: '',
      priority: '100',
      enabled: true,
      billing_provider: 'none',
      reserve: '0',
      manual_multiplier: '0',
      probe_model: '',
      probe_endpoint: 'chat',
      protocol: 'openai',
    });
    setModalOpen(true);
  };

  const openEditModal = (u: UpstreamItem) => {
    setEditing(u);
    setFormError('');
    setShowQuickGroup(false);
    setQuickGroupName('');
    reset({
      name: u.name,
      base_url: u.base_url,
      api_key: '',
      group_ids: [...u.group_ids],
      modelsText: u.models.join('\n'),
      priority: String(u.priority),
      enabled: u.enabled,
      billing_provider: u.billing_provider ?? 'none',
      reserve: String(u.reserve ?? 0),
      manual_multiplier: String(u.manual_multiplier ?? 0),
      probe_model: u.probe_model ?? '',
      probe_endpoint: u.probe_endpoint ?? 'chat',
      protocol: (u.options?.protocol as UpstreamProtocol | undefined) ?? 'openai',
    });
    setModalOpen(true);
  };

  const handleCloseModal = (open: boolean) => {
    if (!open) {
      setValue('api_key', '');
      setEditing(null);
      setFormError('');
    }
    setModalOpen(open);
  };

  const handleBillingProviderChange = (next: BillingProvider) => {
    const prev = getValues('billing_provider');
    const currentReserve = getValues('reserve');
    setValue('billing_provider', next, { shouldDirty: true });
    const nextReserve = resolveReserveOnProviderChange(prev, next, currentReserve);
    if (nextReserve !== currentReserve) {
      setValue('reserve', nextReserve, { shouldDirty: true });
    }
  };

  const handleQuickCreateGroup = async () => {
    const clean = quickGroupName.trim();
    if (!clean) return;
    try {
      const created = await createGroup.mutateAsync(clean);
      const current = getValues('group_ids');
      if (!current.includes(created.id)) {
        setValue('group_ids', [...current, created.id], { shouldValidate: true });
      }
      setQuickGroupName('');
      setShowQuickGroup(false);
      toast.success(`已创建并选中分组「${created.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '创建分组失败');
    }
  };

  const onSubmit = async (values: UpstreamFormValues) => {
    setFormError('');
    if (editing) {
      const built = buildPatchUpstreamPayload(editing, values);
      if (!built.ok) {
        setFormError(built.error);
        return;
      }
      try {
        await patchUpstream.mutateAsync({
          id: editing.id,
          payload: built.payload,
          rawSecret: values.api_key,
        });
        toast.success(`已更新上游「${built.payload.name ?? editing.name}」`);
        handleCloseModal(false);
      } catch (err) {
        setFormError(err instanceof Error ? err.message : '更新上游失败');
      }
    } else {
      const built = buildCreateUpstreamPayload(values);
      if (!built.ok) {
        setFormError(built.error);
        return;
      }
      try {
        const created = await createUpstream.mutateAsync({
          payload: built.payload,
          rawSecret: values.api_key,
        });
        toast.success(`已创建上游「${created.name}」（共 ${created.models.length} 个模型）`);
        handleCloseModal(false);
      } catch (err) {
        setFormError(err instanceof Error ? err.message : '创建上游失败');
      }
    }
  };

  const handleToggleEnabled = async (u: UpstreamItem, nextEnabled: boolean) => {
    setTogglingId(u.id);
    try {
      await patchUpstream.mutateAsync({
        id: u.id,
        payload: { enabled: nextEnabled, revision: u.revision },
      });
      toast.success(nextEnabled ? `已启用「${u.name}」` : `已停用「${u.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换状态失败');
    } finally {
      setTogglingId(null);
    }
  };

  const handleSyncModels = async (u: UpstreamItem) => {
    setSyncingId(u.id);
    try {
      const updated = await syncUpstream.mutateAsync(u.id);
      toast.success(`「${u.name}」模型同步完成，共 ${updated.models.length} 个模型`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步模型失败');
    } finally {
      setSyncingId(null);
    }
  };

  const handleSyncBilling = async (u: UpstreamItem) => {
    setSyncingBillingId(u.id);
    try {
      const res = await syncBilling.mutateAsync(u.id);
      if (res.billing.error) {
        toast.warning(`「${u.name}」计费查询返回异常：${res.billing.error}`);
      } else {
        const bal = formatBillingBalance(res.billing.balance, res.billing.currency);
        const mult = formatMultiplierValue(res.billing.multiplier) ?? '未知倍率';
        toast.success(`「${u.name}」计费已更新：余额 ${bal}，选路倍率 ${mult}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步余额倍率失败');
    } finally {
      setSyncingBillingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      const targetId = deleteTarget.id;
      await deleteUpstream.mutateAsync(targetId);
      if (detailId === targetId) setDetailId(null);
      toast.success(`已删除上游「${deleteTarget.name}」`);
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除上游失败');
    }
  };

  const handleRefreshAllModels = async () => {
    try {
      const res = await refreshAllModels.mutateAsync();
      const okCount = (res.data ?? []).filter((r) => r.ok).length;
      const failCount = (res.data ?? []).length - okCount;
      if (failCount === 0) {
        toast.success(`批量模型同步完成：成功 ${okCount} 站`);
      } else {
        toast.warning(`批量同步完成：成功 ${okCount} 站，失败 ${failCount} 站`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量同步模型失败');
    }
  };

  const renderRowMenu = (u: UpstreamItem, mobile = false) => {
    const hasBillingProvider = (u.billing_provider ?? 'none') !== 'none';
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className={mobile ? 'relative z-10 size-8 shrink-0' : undefined}
            data-testid={`upstream-menu-${u.id}`}
            aria-label={`上游 ${u.name} 更多操作`}
          >
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onSelect={() => setDetailId(u.id)}>
            <Eye className="size-4" />
            查看详情 / 密钥池
          </DropdownMenuItem>
          {isAdmin && hasBillingProvider && (
            <DropdownMenuItem
              disabled={syncingBillingId === u.id}
              onSelect={() => handleSyncBilling(u)}
              data-testid={`upstream-sync-billing-${u.id}`}
            >
              <Wallet className="size-4" />
              {syncingBillingId === u.id ? '查询中…' : '查余额'}
            </DropdownMenuItem>
          )}
          {isAdmin && (
            <>
              <DropdownMenuItem
                disabled={syncingId === u.id}
                onSelect={() => handleSyncModels(u)}
                data-testid={`upstream-sync-${u.id}`}
              >
                <RefreshCw className={cn('size-4', syncingId === u.id && 'animate-spin')} />
                {syncingId === u.id ? '同步中…' : '同步模型'}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => setOptionsUpstream(u)}
                data-testid={`upstream-options-${u.id}`}
              >
                <SlidersHorizontal className="size-4" />
                高级选项
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openEditModal(u)} data-testid={`upstream-edit-${u.id}`}>
                <Pencil className="size-4" />
                编辑
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setDeleteTarget(u)}
                data-testid={`upstream-delete-${u.id}`}
              >
                <Trash2 className="size-4" />
                删除
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  return (
    <div className="space-y-3 sm:space-y-4" data-testid="upstreams-page">
      {/* Compact Header Strip (no duplicate H1; title is in SiteHeader Breadcrumb) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-muted-foreground">
          <span>
            共 <span className="font-mono font-medium text-foreground tabular-nums">{summary.total}</span> 站
          </span>
          <span aria-hidden="true">·</span>
          <span>
            启用 <span className="font-mono font-medium text-foreground tabular-nums">{summary.enabled}</span>
          </span>
          {summary.blocked > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-destructive">
                主密钥受限 <span className="font-mono font-medium tabular-nums">{summary.blocked}</span>
              </span>
            </>
          )}
        </div>
        {isAdmin && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              disabled={refreshAllModels.isPending || summary.enabled === 0}
              onClick={() => void handleRefreshAllModels()}
              data-testid="refresh-all-models-btn"
              className="px-2.5"
            >
              <RefreshCw className={cn('size-3.5', refreshAllModels.isPending && 'animate-spin')} />
              <span className="hidden sm:inline">批量同步</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setBulkImportOpen(true)}
              data-testid="open-bulk-import-btn"
              className="px-2.5"
            >
              <Upload className="size-3.5" />
              批量导入
            </Button>
            <Button size="sm" onClick={openCreateModal} data-testid="open-create-upstream-btn">
              <Plus className="size-4" />
              新增上游
            </Button>
          </div>
        )}
      </div>

      {!groupsQuery.isLoading && groups.length === 0 && (
        <Alert data-testid="upstreams-empty-group-hint">
          <AlertTriangle className="size-4" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>当前尚未创建分组，可在新增弹窗中快速新建，或前往分组页面创建。</span>
            <Link to="/groups" className="font-medium text-foreground underline underline-offset-4">
              前往分组
            </Link>
          </AlertDescription>
        </Alert>
      )}

      {/* Compact Data-Table Filter Toolbar */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <InputGroup className="flex-1 bg-background">
          <InputGroupAddon align="inline-start">
            <Search className="size-4" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索站点、域名或模型…"
            data-testid="upstream-search-input"
          />
        </InputGroup>

        <div className="grid grid-cols-2 gap-2 sm:flex sm:shrink-0 sm:items-center">
          <Select value={groupFilter} onValueChange={setGroupFilter}>
            <SelectTrigger
              size="sm"
              className="w-full bg-background sm:w-36"
              data-testid="upstream-group-filter"
            >
              <SelectValue placeholder="全部分组" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部分组</SelectItem>
              {groups.map((g) => (
                <SelectItem key={g.id} value={String(g.id)}>
                  {g.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger
              size="sm"
              className="w-full bg-background sm:w-32"
              data-testid="upstream-status-filter"
            >
              <SelectValue placeholder="全部状态" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部状态</SelectItem>
              <SelectItem value="enabled">仅已启用</SelectItem>
              <SelectItem value="disabled">仅已停用</SelectItem>
              <SelectItem value="blocked">主密钥受限</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Main Data Surface */}
      {upstreamsQuery.isLoading ? (
        <div className="space-y-2 rounded-lg border bg-card p-4">
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      ) : upstreamsQuery.isError ? (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertDescription>{upstreamsQuery.error.message}</AlertDescription>
        </Alert>
      ) : filtered.length === 0 ? (
        <Empty className="border bg-card py-12" data-testid="upstreams-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Server className="size-4" />
            </EmptyMedia>
            <EmptyTitle>{upstreams.length === 0 ? '尚未接入上游站点' : '没有匹配的上游站点'}</EmptyTitle>
            <EmptyDescription>
              {upstreams.length === 0
                ? '添加 OpenAI 兼容站点后即可自动发现模型，并按需开启余额与倍率同步。'
                : '请调整搜索词或筛选条件后重试。'}
            </EmptyDescription>
          </EmptyHeader>
          {upstreams.length === 0 && (
            <EmptyContent>
              <Button size="sm" onClick={openCreateModal}>
                <Plus className="size-4" />
                新增第一个上游
              </Button>
            </EmptyContent>
          )}
        </Empty>
      ) : !isMobile ? (
        /* Desktop Official shadcn Data Table */
        <div className="overflow-hidden rounded-lg border bg-card">
          <Table data-testid="upstreams-table">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-4">站点</TableHead>
                <TableHead>分组</TableHead>
                <TableHead>健康</TableHead>
                <TableHead className="text-right">余额</TableHead>
                <TableHead className="text-right">选路倍率</TableHead>
                <TableHead className="text-right">模型</TableHead>
                <TableHead className="w-[68px] text-center">启用</TableHead>
                <TableHead className="w-[48px] pr-3 text-right">
                  <span className="sr-only">操作</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((u) => {
                const billing = u.billing;
                const healthSummary = healthByUpstream.get(u.id)!;
                const multStr = formatMultiplierValue(billing?.multiplier);
                const refOnly = isReferenceOnlyBillingSource(billing?.source);
                const hasBillingProvider = (u.billing_provider ?? 'none') !== 'none';
                const balanceText =
                  hasBillingProvider || (billing?.balance !== null && billing?.balance !== undefined)
                    ? formatBillingBalance(billing?.balance, billing?.currency)
                    : '—';

                return (
                  <TableRow key={u.id} data-testid={`upstream-row-${u.id}`} className="h-14">
                    <TableCell className="max-w-[240px] pl-4">
                      <div className="flex min-w-0 flex-col">
                        <button
                          type="button"
                          onClick={() => setDetailId(u.id)}
                          data-testid={`upstream-detail-${u.id}`}
                          className="truncate text-left font-medium text-foreground hover:underline"
                        >
                          {u.name}
                        </button>
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          {extractHostLabel(u.base_url)}
                        </span>
                      </div>
                    </TableCell>

                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1">
                        {u.group_ids.slice(0, 2).map((gid) => (
                          <Badge key={gid} variant="secondary" className="font-normal">
                            {groupNameMap.get(gid) ?? `#${gid}`}
                          </Badge>
                        ))}
                        {u.group_ids.length > 2 && (
                          <span className="text-xs text-muted-foreground">+{u.group_ids.length - 2}</span>
                        )}
                      </div>
                    </TableCell>

                    <TableCell>
                      <HealthStatusCell summary={healthSummary} testId={`upstream-health-${u.id}`} />
                    </TableCell>

                    <TableCell className="text-right">
                      <div className="inline-flex flex-col items-end">
                        <div className="inline-flex items-center justify-end gap-1.5 font-mono text-sm tabular-nums">
                          {billing?.error && (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <AlertCircle className="size-3.5 shrink-0 text-destructive" />
                              </TooltipTrigger>
                              <TooltipContent className="max-w-xs">{billing.error}</TooltipContent>
                            </Tooltip>
                          )}
                          <span data-testid={`upstream-balance-${u.id}`}>{balanceText}</span>
                        </div>
                        {(u.credential_count ?? 1) > 1 && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="text-[10px] text-muted-foreground">
                                主Key · 共{u.credential_count}把
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>列表余额与倍率仅代表主密钥，多把密钥状态请点开详情查看密钥池。</TooltipContent>
                          </Tooltip>
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="text-right">
                      <div className="inline-flex items-center justify-end gap-1.5 font-mono text-sm tabular-nums">
                        <span data-testid={`upstream-multiplier-${u.id}`}>{multStr ?? '未知'}</span>
                        {refOnly && (
                          <Badge variant="outline" className="px-1.5 text-[10px] font-sans font-normal text-muted-foreground">
                            仅参考
                          </Badge>
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="text-right font-mono text-sm text-muted-foreground tabular-nums">
                      {u.models.length}
                    </TableCell>

                    <TableCell className="text-center">
                      {isAdmin ? (
                        <Switch
                          checked={u.enabled}
                          disabled={togglingId === u.id}
                          onCheckedChange={(checked) => handleToggleEnabled(u, checked)}
                          aria-label={`切换上游 ${u.name} 启用状态`}
                          data-testid={`upstream-toggle-${u.id}`}
                        />
                      ) : (
                        <Badge variant="outline" className="text-[10px] font-normal">
                          {u.enabled ? '启用' : '停用'}
                        </Badge>
                      )}
                    </TableCell>

                    <TableCell className="pr-3 text-right">{renderRowMenu(u)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : (
        /* Mobile Compact List (390x844 >= 4 rows, 320x800 >= 3 rows, zero nested cards) */
        <div className="divide-y divide-border overflow-hidden rounded-lg border bg-card">
          {filtered.map((u) => {
            const billing = u.billing;
            const healthSummary = healthByUpstream.get(u.id)!;
            const multStr = formatMultiplierValue(billing?.multiplier);
            const refOnly = isReferenceOnlyBillingSource(billing?.source);
            const hasBillingProvider = (u.billing_provider ?? 'none') !== 'none';
            const balanceText =
              hasBillingProvider || (billing?.balance !== null && billing?.balance !== undefined)
                ? formatBillingBalance(billing?.balance, billing?.currency)
                : '未启用';
            const primaryGroup =
              u.group_ids.length > 0
                ? `${groupNameMap.get(u.group_ids[0]) ?? `#${u.group_ids[0]}`}${
                    u.group_ids.length > 1 ? ` +${u.group_ids.length - 1}` : ''
                  }`
                : '未分组';

            return (
              <div key={u.id} data-testid={`upstream-card-${u.id}`} className="px-3 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setDetailId(u.id)}
                    data-testid={`upstream-detail-${u.id}`}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span
                      className={cn('size-2 shrink-0 rounded-full', getHealthDotClass(healthSummary.kind))}
                      aria-hidden="true"
                    />
                    <span className="truncate text-sm font-medium text-foreground">{u.name}</span>
                  </button>
                  <div className="flex shrink-0 items-center gap-3">
                    {isAdmin ? (
                      <span className="inline-flex min-h-8 items-center px-1">
                        <Switch
                          size="sm"
                          checked={u.enabled}
                          disabled={togglingId === u.id}
                          onCheckedChange={(checked) => handleToggleEnabled(u, checked)}
                          aria-label={`切换上游 ${u.name} 启用状态`}
                          data-testid={`upstream-toggle-${u.id}`}
                        />
                      </span>
                    ) : (
                      <Badge variant="outline" className="text-[10px] font-normal">
                        {u.enabled ? '启用' : '停用'}
                      </Badge>
                    )}
                    {renderRowMenu(u, true)}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setDetailId(u.id)}
                  className="mt-1 flex w-full flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-left text-xs"
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                    <span data-testid={`upstream-health-${u.id}`} className="shrink-0">
                      {healthSummary.label}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{primaryGroup}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-foreground tabular-nums">
                    <span data-testid={`upstream-balance-${u.id}`}>{balanceText}</span>
                    <span className="text-muted-foreground" aria-hidden="true">
                      ·
                    </span>
                    <span data-testid={`upstream-multiplier-${u.id}`}>{multStr ?? '未知'}</span>
                    {refOnly && <span className="font-sans text-[10px] text-muted-foreground">参考</span>}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Upstream Detail Sheet */}
      <Sheet open={detailUpstream !== null} onOpenChange={(open) => !open && setDetailId(null)}>
        <SheetContent
          side="right"
          data-testid="upstream-detail-sheet"
          className="w-full max-w-[100vw] overflow-x-hidden overflow-y-auto p-0 sm:max-w-md"
        >
          {detailUpstream && (() => {
            const u = detailUpstream;
            const billing = u.billing;
            const healthSummary = healthByUpstream.get(u.id)!;
            const hasBillingProvider = (u.billing_provider ?? 'none') !== 'none';
            const multStr = formatMultiplierValue(billing?.multiplier);
            const effStr = formatMultiplierValue(billing?.effective_ratio);
            const grpRatioStr = formatMultiplierValue(billing?.group_ratio);
            const refOnly = isReferenceOnlyBillingSource(billing?.source);

            return (
              <>
                <SheetHeader className="border-b px-5 py-4 pr-11">
                  <SheetTitle className="flex items-center gap-2 text-base [overflow-wrap:anywhere]">
                    <span className={cn('size-2 shrink-0 rounded-full', getHealthDotClass(healthSummary.kind))} />
                    {u.name}
                  </SheetTitle>
                  <SheetDescription className="font-mono text-xs [overflow-wrap:anywhere]">
                    {u.base_url}
                  </SheetDescription>
                </SheetHeader>

                <div className="flex-1 space-y-5 px-5 py-4">
                  {/* Basic section */}
                  <section className="space-y-1">
                    <h3 className="text-xs font-medium text-muted-foreground">基本信息</h3>
                    <div className="divide-y divide-border/60 rounded-lg border px-3 py-1">
                      <DetailRow label="健康状态" value={`${healthSummary.label}（${healthSummary.detail}）`} />
                      <DetailRow label="优先级" value={`P${u.priority}`} mono />
                      <DetailRow
                        label="上游协议"
                        value={
                          UPSTREAM_PROTOCOL_LABELS[
                            (u.options?.protocol as UpstreamProtocol | undefined) ?? 'openai'
                          ]
                        }
                      />
                      <DetailRow label="密钥后缀" value={u.key_hint || '****'} mono />
                      <DetailRow label="版本" value={`rev ${u.revision}`} mono />
                      <DetailRow
                        label="所属分组"
                        value={
                          <span className="inline-flex flex-wrap justify-end gap-1">
                            {u.group_ids.map((gid) => (
                              <Badge key={gid} variant="secondary" className="font-normal">
                                {groupNameMap.get(gid) ?? `#${gid}`}
                              </Badge>
                            ))}
                          </span>
                        }
                      />
                    </div>
                  </section>

                  {/* Credential Pool & New API Personal Price Verification */}
                  <UpstreamCredentialsPanel upstream={u} routingRows={routingRows} isAdmin={isAdmin} />

                  {/* Billing & Multiplier section */}
                  <section className="space-y-1">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      主密钥计费与选路倍率{(u.credential_count ?? 1) > 1 ? '（多把密钥独立报价见上方密钥池）' : ''}
                    </h3>
                    <div className="divide-y divide-border/60 rounded-lg border px-3 py-1">
                      <DetailRow
                        label="计费平台"
                        value={BILLING_PROVIDER_LABELS[u.billing_provider ?? 'none'] ?? '未启用'}
                      />
                      <DetailRow
                        label="计费状态"
                        value={
                          billing
                            ? BILLING_STATUS_LABELS[billing.status] ?? billing.status
                            : '未启用'
                        }
                      />
                      <DetailRow
                        label="当前余额"
                        value={
                          hasBillingProvider || (billing?.balance !== null && billing?.balance !== undefined)
                            ? formatBillingBalance(billing?.balance, billing?.currency)
                            : '未启用计费'
                        }
                        mono
                      />
                      <DetailRow
                        label="保留额"
                        value={
                          hasBillingProvider
                            ? formatBillingBalance(u.reserve ?? 0, u.billing_provider === 'sub2api' ? 'USD' : 'QUOTA')
                            : '—'
                        }
                        mono
                      />
                      <DetailRow
                        label="选路倍率"
                        value={`${multStr ?? '未知'}（${PRICE_SOURCE_LABELS[billing?.price_source ?? 'unknown'] ?? '未知'}）`}
                        mono
                      />
                      <DetailRow
                        label="手动采购倍率"
                        value={(u.manual_multiplier ?? 0) > 0 ? `${u.manual_multiplier}×` : '0（自动）'}
                        mono
                      />
                      {billing?.group_name && (
                        <DetailRow
                          label="上游 Key 分组"
                          value={`${billing.group_name}${grpRatioStr ? ` (${grpRatioStr})` : ''}`}
                        />
                      )}
                      {effStr && (
                        <DetailRow
                          label="有效倍率"
                          value={`${effStr}${billing?.source ? ` · ${BILLING_SOURCE_LABELS[billing.source] ?? billing.source}` : ''}`}
                          mono
                        />
                      )}
                      {refOnly && (
                        <DetailRow
                          label="比价说明"
                          value={<Badge variant="outline">日志/公开价仅参考，不自动比价</Badge>}
                        />
                      )}
                      {billing?.blocked_reason && (
                        <DetailRow
                          label="主密钥受限原因"
                          value={<span className="text-destructive">{BLOCKED_REASON_LABELS[billing.blocked_reason] ?? billing.blocked_reason}</span>}
                        />
                      )}
                      {billing?.error && (
                        <DetailRow
                          label="最近查询错误"
                          value={<span className="text-destructive">{billing.error}</span>}
                        />
                      )}
                      <DetailRow
                        label="计费同步时间"
                        value={formatUnixTime(billing?.checked_at, '尚未同步')}
                        mono
                      />
                      {billing?.attempted_at ? (
                        <DetailRow label="最近尝试时间" value={formatUnixTime(billing.attempted_at)} mono />
                      ) : null}
                    </div>
                  </section>

                  {/* Models & Probe section */}
                  <section className="space-y-1">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      模型与探测（{u.models.length}）
                    </h3>
                    <div className="divide-y divide-border/60 rounded-lg border px-3 py-1">
                      <DetailRow label="探测模型" value={u.probe_model || '首个模型'} mono />
                      <DetailRow
                        label="探测端点"
                        value={u.probe_endpoint === 'responses' ? '/v1/responses' : '/v1/chat/completions'}
                        mono
                      />
                      <DetailRow
                        label="模型同步时间"
                        value={formatUnixTime(u.last_sync_at, '手动 / 未同步')}
                        mono
                      />
                    </div>
                    {u.models.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-2">
                        {u.models.map((m) => (
                          <Badge key={m} variant="outline" className="font-mono text-xs font-normal">
                            {m}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </section>

                  {/* Per-model routing health */}
                  {detailRoutingEntries.length > 0 && (
                    <section className="space-y-1.5">
                      <h3 className="text-xs font-medium text-muted-foreground">逐模型路由状态</h3>
                      <div className="divide-y divide-border/60 rounded-lg border">
                        {detailRoutingEntries.map((entry, idx) => (
                          <div key={`${entry.groupName}-${entry.model}-${idx}`} className="space-y-1 px-3 py-2 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono font-medium text-foreground [overflow-wrap:anywhere]">
                                {entry.model}
                              </span>
                              <Badge variant="outline" className="shrink-0 font-normal">
                                {entry.blockedReason
                                  ? BLOCKED_REASON_LABELS[entry.blockedReason] ?? entry.blockedReason
                                  : HEALTH_STATE_LABELS[entry.state] ?? entry.state}
                              </Badge>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
                              <span>分组：{entry.groupName}</span>
                              {typeof entry.availableCredentials === 'number' && (
                                <span className="font-mono">可用凭据 {entry.availableCredentials}</span>
                              )}
                              {entry.latencyMs > 0 && <span className="font-mono">{entry.latencyMs}ms</span>}
                              {entry.failures > 0 && (
                                <span className="font-mono">失败 {entry.failures}</span>
                              )}
                            </div>
                            {(entry.blockedReason || (entry.reason && entry.reason !== 'ok')) && (
                              <p className="text-destructive [overflow-wrap:anywhere]">
                                {entry.blockedReason
                                  ? BLOCKED_REASON_LABELS[entry.blockedReason] ?? entry.blockedReason
                                  : formatAttemptReason(entry.reason)}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>
                  )}
                </div>

                {isAdmin && (
                  <SheetFooter className="flex-row flex-wrap gap-2 border-t px-5 py-3">
                    {hasBillingProvider && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={syncingBillingId === u.id}
                        onClick={() => handleSyncBilling(u)}
                      >
                        <Wallet className="size-3.5" />
                        {syncingBillingId === u.id ? '查询中…' : '查余额'}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={syncingId === u.id}
                      onClick={() => handleSyncModels(u)}
                    >
                      <RefreshCw className={cn('size-3.5', syncingId === u.id && 'animate-spin')} />
                      同步模型
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setOptionsUpstream(u)}
                    >
                      <SlidersHorizontal className="size-3.5" />
                      高级选项
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setDetailId(null);
                        openEditModal(u);
                      }}
                    >
                      <Pencil className="size-3.5" />
                      编辑
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      className="ml-auto"
                      onClick={() => setDeleteTarget(u)}
                    >
                      <Trash2 className="size-3.5" />
                      删除
                    </Button>
                  </SheetFooter>
                )}
              </>
            );
          })()}
        </SheetContent>
      </Sheet>

      {/* Create / Edit Upstream Dialog using official shadcn Field components */}
      <Dialog open={modalOpen} onOpenChange={handleCloseModal}>
        <DialogContent
          data-testid="upstream-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-xl"
        >
          <DialogHeader>
            <DialogTitle>{editing ? `编辑上游：${editing.name}` : '新增上游站点'}</DialogTitle>
            <DialogDescription>
              {editing
                ? `当前版本 rev ${editing.revision}。不改密钥留空；修改地址须重填密钥；切换计费平台自动重置保留额。`
                : '配置 OpenAI 兼容站点与所属分组，留空模型将自动拉取 /v1/models。'}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit(onSubmit)} className="min-w-0" noValidate data-testid="upstream-form">
            <FieldGroup>
              <FieldSet>
                <FieldLegend variant="label">基础连接</FieldLegend>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field data-invalid={Boolean(errors.name)}>
                    <FieldLabel htmlFor="up-name">站点名称 *</FieldLabel>
                    <Input
                      id="up-name"
                      placeholder="例如：主站 OpenAI"
                      data-testid="upstream-name-input"
                      {...register('name')}
                    />
                    <FieldError errors={[errors.name]} />
                  </Field>

                  <Field data-invalid={Boolean(errors.priority)}>
                    <FieldLabel htmlFor="up-priority">优先级（越小越先用）</FieldLabel>
                    <Input
                      id="up-priority"
                      inputMode="numeric"
                      className="font-mono"
                      data-testid="upstream-priority-input"
                      {...register('priority')}
                    />
                    <FieldError errors={[errors.priority]} />
                  </Field>
                </div>

                {!editing && (
                  <Field>
                    <FieldLabel>上游协议</FieldLabel>
                    <Controller
                      control={control}
                      name="protocol"
                      render={({ field }) => (
                        <Select value={field.value} onValueChange={(v) => field.onChange(v as UpstreamProtocol)}>
                          <SelectTrigger className="w-full" data-testid="upstream-protocol-select">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {(['openai', 'chat', 'responses', 'anthropic', 'gemini'] as UpstreamProtocol[]).map((p) => (
                              <SelectItem key={p} value={p}>
                                {UPSTREAM_PROTOCOL_LABELS[p]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    />
                  </Field>
                )}

                <Field data-invalid={Boolean(errors.base_url)}>
                  <FieldLabel htmlFor="up-url">Base URL *</FieldLabel>
                  <Input
                    id="up-url"
                    type="url"
                    placeholder="https://api.example.com/v1"
                    className="font-mono"
                    data-testid="upstream-url-input"
                    {...register('base_url')}
                  />
                  <FieldDescription>仅支持 HTTPS 或本机回环 HTTP，自动补全 /v1。</FieldDescription>
                  <FieldError errors={[errors.base_url]} />
                </Field>

                <Field>
                  <FieldLabel htmlFor="up-key">
                    上游 API Key {(!editing || urlChangedOnEdit) && '*'}
                  </FieldLabel>
                  <Input
                    id="up-key"
                    type="password"
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    className="font-mono"
                    placeholder={
                      editing
                        ? urlChangedOnEdit
                          ? '已变更地址，请重填新站点 API Key'
                          : `留空保持不变（当前 ${editing.key_hint || '****'}）`
                        : '加密保存，永不回显'
                    }
                    data-testid="upstream-key-input"
                    {...register('api_key')}
                  />
                  {editing && urlChangedOnEdit && (
                    <FieldDescription className="text-amber-600 dark:text-amber-400">
                      检测到 Base URL 变更，保存时必须重新填写 API Key。
                    </FieldDescription>
                  )}
                </Field>

                <Field data-invalid={Boolean(errors.group_ids)}>
                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel>所属分组 *</FieldLabel>
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      className="h-auto p-0 text-xs"
                      onClick={() => setShowQuickGroup((v) => !v)}
                      data-testid="upstream-quick-group-toggle"
                    >
                      + 快速新建分组
                    </Button>
                  </div>

                  {showQuickGroup && (
                    <div className="flex items-center gap-2 rounded-lg border bg-muted/40 p-2">
                      <Input
                        value={quickGroupName}
                        onChange={(e) => setQuickGroupName(e.target.value)}
                        placeholder="输入新分组名称"
                        data-testid="upstream-quick-group-input"
                        className="h-8 bg-background"
                      />
                      <Button
                        type="button"
                        size="sm"
                        disabled={createGroup.isPending || !quickGroupName.trim()}
                        onClick={handleQuickCreateGroup}
                        data-testid="upstream-quick-group-submit"
                      >
                        创建
                      </Button>
                    </div>
                  )}

                  <Controller
                    control={control}
                    name="group_ids"
                    render={({ field }) => (
                      <div
                        className="flex min-h-10 flex-wrap gap-2 rounded-lg border p-2.5"
                        data-testid="upstream-groups-picker"
                      >
                        {groups.length === 0 ? (
                          <span className="text-xs text-muted-foreground">暂无分组，请点击「+ 快速新建分组」。</span>
                        ) : (
                          groups.map((g) => {
                            const checked = field.value.includes(g.id);
                            const chipId = `upstream-group-chip-${g.id}`;
                            return (
                              <div
                                key={g.id}
                                className={cn(
                                  'inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors select-none',
                                  checked
                                    ? 'border-foreground/50 bg-muted text-foreground'
                                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                                )}
                              >
                                <Checkbox
                                  id={chipId}
                                  checked={checked}
                                  data-testid={chipId}
                                  className="after:hidden"
                                  onCheckedChange={(state) => {
                                    const isChecked = state === true;
                                    const next = isChecked
                                      ? Array.from(new Set([...field.value, g.id]))
                                      : field.value.filter((id) => id !== g.id);
                                    field.onChange(next);
                                  }}
                                />
                                <Label
                                  htmlFor={chipId}
                                  className="cursor-pointer text-xs font-medium text-inherit"
                                >
                                  {g.name}
                                </Label>
                              </div>
                            );
                          })
                        )}
                      </div>
                    )}
                  />
                  <FieldError errors={[errors.group_ids]} />
                </Field>
              </FieldSet>

              <FieldSeparator />

              <FieldSet>
                <FieldLegend variant="label">余额与倍率</FieldLegend>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <Field>
                    <FieldLabel>计费平台</FieldLabel>
                    <Select
                      value={watchedBillingProvider}
                      onValueChange={(val) => handleBillingProviderChange(val as BillingProvider)}
                    >
                      <SelectTrigger
                        className="w-full"
                        data-testid="upstream-billing-provider-select"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(['none', 'sub2api', 'newapi'] as BillingProvider[]).map((prov) => (
                          <SelectItem key={prov} value={prov}>
                            {BILLING_PROVIDER_LABELS[prov]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="up-reserve">
                      保留额 ({getBillingUnitLabel(watchedBillingProvider)})
                    </FieldLabel>
                    <Input
                      id="up-reserve"
                      inputMode="decimal"
                      disabled={watchedBillingProvider === 'none'}
                      className="font-mono"
                      data-testid="upstream-reserve-input"
                      {...register('reserve')}
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="up-manual-mult">手动倍率 (0=自动)</FieldLabel>
                    <Input
                      id="up-manual-mult"
                      inputMode="decimal"
                      className="font-mono"
                      data-testid="upstream-manual-multiplier-input"
                      {...register('manual_multiplier')}
                    />
                  </Field>
                </div>
              </FieldSet>

              <FieldSeparator />

              <FieldSet>
                <FieldLegend variant="label">模型与探测</FieldLegend>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="up-probe-model">探测模型（留空取首个）</FieldLabel>
                    <Input
                      id="up-probe-model"
                      placeholder="自动选首个模型"
                      className="font-mono"
                      data-testid="upstream-probe-model-input"
                      {...register('probe_model')}
                    />
                    {probeModelMissing && (
                      <FieldDescription className="text-amber-600 dark:text-amber-400">
                        该模型不在当前模型列表中，定时探测将暂停。
                      </FieldDescription>
                    )}
                  </Field>

                  <Field>
                    <FieldLabel>探测协议</FieldLabel>
                    <Controller
                      control={control}
                      name="probe_endpoint"
                      render={({ field }) => (
                        <Select value={field.value} onValueChange={(v) => field.onChange(v as ProbeEndpoint)}>
                          <SelectTrigger className="w-full" data-testid="upstream-probe-endpoint-select">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="chat">/v1/chat/completions</SelectItem>
                            <SelectItem value="responses">/v1/responses</SelectItem>
                          </SelectContent>
                        </Select>
                      )}
                    />
                  </Field>
                </div>

                <Field>
                  <FieldLabel htmlFor="up-models">手动模型列表（可选）</FieldLabel>
                  <Textarea
                    id="up-models"
                    rows={3}
                    placeholder="每行一个模型 ID，留空则自动发现 /v1/models"
                    className="font-mono text-xs"
                    data-testid="upstream-models-input"
                    {...register('modelsText')}
                  />
                </Field>

                <Controller
                  control={control}
                  name="enabled"
                  render={({ field }) => (
                    <Field orientation="horizontal" className="justify-between rounded-lg border px-3 py-2.5">
                      <FieldContent>
                        <FieldLabel htmlFor="up-enabled">启用该上游站点</FieldLabel>
                        <FieldDescription className="text-xs">参与请求转发与后台计费同步</FieldDescription>
                      </FieldContent>
                      <Switch
                        id="up-enabled"
                        checked={field.value}
                        onCheckedChange={field.onChange}
                        aria-label="启用该上游参与转发"
                        data-testid="upstream-enabled-switch"
                      />
                    </Field>
                  )}
                />
              </FieldSet>

              {formError && (
                <Alert variant="destructive" data-testid="upstream-form-error">
                  <AlertCircle className="size-4" />
                  <AlertDescription className="text-xs">{formError}</AlertDescription>
                </Alert>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => handleCloseModal(false)}
                  data-testid="upstream-cancel-btn"
                >
                  取消
                </Button>
                <Button
                  type="submit"
                  disabled={isSubmitting || createUpstream.isPending || patchUpstream.isPending}
                  data-testid="upstream-submit-btn"
                >
                  {isSubmitting || createUpstream.isPending || patchUpstream.isPending
                    ? '保存中…'
                    : editing
                      ? '保存修改'
                      : '创建上游'}
                </Button>
              </DialogFooter>
            </FieldGroup>
          </form>
        </DialogContent>
      </Dialog>

      <UpstreamBulkImportDialog
        open={bulkImportOpen}
        onOpenChange={setBulkImportOpen}
        groups={groups}
      />

      <UpstreamOptionsDialog
        upstream={optionsUpstream}
        onOpenChange={(open) => !open && setOptionsUpstream(null)}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="确认删除上游站点"
        description={
          deleteTarget
            ? `确定删除上游「${deleteTarget.name}」（${deleteTarget.base_url}）吗？此操作不可撤销，历史转发日志仍会保留。`
            : ''
        }
        isPending={deleteUpstream.isPending}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}
