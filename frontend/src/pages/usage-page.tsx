// 职责: 实现网关计量与用量分析页面，支持多维度筛选汇总、Token/费用/毛利趋势图表、逐笔用量明细及待核账预留逐笔确认（release / record_usage）。
// 关联文件:
//   frontend/src/features/management/types.ts
//   frontend/src/features/management/helpers.ts
//   frontend/src/features/management/hooks.ts
//   frontend/src/api/hooks.ts
//   frontend/src/components/confirm-dialog.tsx
// 注意事项:
//   未知费用（null）绝不可按 0 展示，与明确 0 美元严格区分；所有数据均来自真实后端，不伪造任何样本。
//   待核账预留的 release 与 record_usage 均需二次确认，操作不可撤销。

import { sources } from '@/features/insights/data';
import { useEffect, useMemo, useState } from 'react';
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts';
import { toast } from 'sonner';
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Coins,
  Layers,
  RefreshCw,
  Scale,
  Search,
  Sparkles,
} from 'lucide-react';
import { useGroupsQuery, useKeysQuery, useUpstreamsQuery } from '@/api/hooks';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart';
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
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useIsMobile } from '@/hooks/use-mobile';
import { formatMultiplierValue, formatUnixTime } from '@/lib/gateway';
import { cn } from '@/lib/utils';
import {
  buildReconcilePayload,
  formatCompactTokens,
  formatIntegerNullable,
  formatSignedProfit,
  formatUsdNullable,
  REQUEST_STATE_LABELS,
  USAGE_DIMENSION_LABELS,
} from '@/features/management/helpers';
import {
  usePendingHoldsQuery,
  useReconcileRequestMutation,
  useUsageRequestsQuery,
  useUsageSummaryQuery,
} from '@/features/management/hooks';
import type {
  ReconcilePayload,
  UsageDimension,
  UsageFilters,
  UsageRequestDetail,
} from '@/features/management/types';

type TimeRangePreset = '24h' | '7d' | '30d' | 'all';
type ChartMetric = 'tokens' | 'requests' | 'money';

const USAGE_DIMENSIONS: UsageDimension[] = ['day', 'hour', 'model', 'upstream', 'key', 'group'];

const tokensChartConfig = {
  input_tokens: { label: '输入 Token', color: 'var(--chart-1)' },
  output_tokens: { label: '输出 Token', color: 'var(--chart-2)' },
  cache_read_tokens: { label: '缓存读', color: 'var(--chart-3)' },
} satisfies ChartConfig;

const requestsChartConfig = {
  successes: { label: '成功', color: 'var(--chart-1)' },
  failures: { label: '失败/中断', color: 'var(--chart-5)' },
} satisfies ChartConfig;

const moneyChartConfig = {
  revenue: { label: '销售额 ($)', color: 'var(--chart-2)' },
  cost: { label: '采购成本 ($)', color: 'var(--chart-4)' },
} satisfies ChartConfig;

function resolvePresetWindow(preset: TimeRangePreset, nowSec: number): { from: number | null; to: number | null } {
  if (preset === 'all') return { from: 0, to: null };
  if (preset === '24h') return { from: Math.max(0, nowSec - 86400), to: null };
  if (preset === '7d') return { from: Math.max(0, nowSec - 7 * 86400), to: null };
  return { from: Math.max(0, nowSec - 30 * 86400), to: null };
}

function formatBucketLabel(
  bucket: string,
  dimension: UsageDimension,
  maps: {
    groups: Map<number, string>;
    upstreams: Map<number, string>;
    keys: Map<number, string>;
  }
): string {
  if (dimension === 'hour' && bucket.endsWith(':00:00Z')) {
    return bucket.slice(5, 16).replace('T', ' ');
  }
  if (dimension === 'group') {
    const id = Number(bucket);
    return maps.groups.get(id) ?? `分组 #${bucket}`;
  }
  if (dimension === 'upstream') {
    if (bucket === 'unknown') return '未知上游';
    const id = Number(bucket);
    return maps.upstreams.get(id) ?? `上游 #${bucket}`;
  }
  if (dimension === 'key') {
    const id = Number(bucket);
    return maps.keys.get(id) ?? `密钥 #${bucket}`;
  }
  return bucket;
}

function useSettledFilter(value: string) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (settled === value) return;
    const timer = window.setTimeout(() => setSettled(value), 300);
    return () => window.clearTimeout(timer);
  }, [settled, value]);
  return settled;
}

export function UsagePage() {
  const isMobile = useIsMobile();
  const [anchorNowSec, setAnchorNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [activeTab, setActiveTab] = useState<'overview' | 'requests' | 'pending'>('overview');
  const [dimension, setDimension] = useState<UsageDimension>('day');
  const [timePreset, setTimePreset] = useState<TimeRangePreset>('30d');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [upstreamFilter, setUpstreamFilter] = useState<string>('all');
  const [keyFilter, setKeyFilter] = useState<string>('all');
  const [modelFilter, setModelFilter] = useState('');
  const [requestIdFilter, setRequestIdFilter] = useState('');
  const settledModel = useSettledFilter(modelFilter.trim());
  const settledRequestId = useSettledFilter(requestIdFilter.trim());
  const modelPending = settledModel !== modelFilter.trim();
  const requestPending = modelPending || settledRequestId !== requestIdFilter.trim();
  const [beforeCursor, setBeforeCursor] = useState<number | null>(null);
  const [chartMetric, setChartMetric] = useState<ChartMetric>('tokens');

  // Reconcile dialog state
  const [reconcileTarget, setReconcileTarget] = useState<UsageRequestDetail | null>(null);
  const [reconcileAction, setReconcileAction] = useState<'release' | 'record_usage'>('release');
  const [inputTokensText, setInputTokensText] = useState('');
  const [outputTokensText, setOutputTokensText] = useState('');
  const [cacheReadText, setCacheReadText] = useState('0');
  const [cacheWriteText, setCacheWriteText] = useState('0');
  const [reconcileError, setReconcileError] = useState('');
  const [pendingConfirm, setPendingConfirm] = useState<{
    target: UsageRequestDetail;
    payload: ReconcilePayload;
  } | null>(null);

  const groupsQuery = useGroupsQuery(true);
  const upstreamsQuery = useUpstreamsQuery(true);
  const keysQuery = useKeysQuery(true);

  const groups = groupsQuery.data ?? [];
  const upstreams = upstreamsQuery.data ?? [];
  const keys = keysQuery.data ?? [];

  const nameMaps = useMemo(() => {
    const groupMap = new Map<number, string>();
    for (const g of groups) groupMap.set(g.id, g.name);
    const upstreamMap = new Map<number, string>();
    for (const u of upstreams) upstreamMap.set(u.id, u.name);
    const keyMap = new Map<number, string>();
    for (const k of keys) keyMap.set(k.id, k.name);
    return { groups: groupMap, upstreams: upstreamMap, keys: keyMap };
  }, [groups, upstreams, keys]);

  const sharedFilters = useMemo<UsageFilters>(() => {
    const win = resolvePresetWindow(timePreset, anchorNowSec);
    return {
      from: win.from,
      to: win.to,
      group_id: groupFilter === 'all' ? null : Number(groupFilter),
      upstream_id: upstreamFilter === 'all' ? null : Number(upstreamFilter),
      key_id: keyFilter === 'all' ? null : Number(keyFilter),
      model: settledModel || undefined,
    };
  }, [anchorNowSec, groupFilter, keyFilter, settledModel, timePreset, upstreamFilter]);

  const summaryFilters = useMemo<UsageFilters>(
    () => ({ ...sharedFilters, by: dimension }),
    [dimension, sharedFilters]
  );

  const requestsFilters = useMemo<UsageFilters>(
    () => ({
      ...sharedFilters,
      limit: 50,
      before: beforeCursor,
      request_id: settledRequestId || undefined,
    }),
    [beforeCursor, settledRequestId, sharedFilters]
  );

  const usageQuery = useUsageSummaryQuery(summaryFilters, !modelPending);
  const requestsQuery = useUsageRequestsQuery(requestsFilters, activeTab === 'requests' && !requestPending);
  const pendingHoldsQuery = usePendingHoldsQuery(true);
  const reconcileMutation = useReconcileRequestMutation();

  const buckets = usageQuery.data?.data ?? [];
  const total = usageQuery.data?.total;
  const requests = requestsQuery.data ?? [];
  const pendingHolds = pendingHoldsQuery.data ?? [];

  const profitInfo = formatSignedProfit(total?.profit);

  const chartData = useMemo(
    () =>
      buckets.map((row) => ({
        bucket: row.bucket,
        label: formatBucketLabel(row.bucket, dimension, nameMaps),
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        cache_read_tokens: row.cache_read_tokens,
        successes: row.successes,
        failures: row.failures,
        cost: row.cost ?? 0,
        revenue: row.revenue ?? 0,
        hasCost: row.cost !== null,
        hasRevenue: row.revenue !== null,
      })),
    [buckets, dimension, nameMaps]
  );

  const hasKnownMoneyBucket = useMemo(
    () => buckets.some((b) => b.cost !== null || b.revenue !== null),
    [buckets]
  );

  const handleRefresh = () => {
    const now = Math.floor(Date.now() / 1000);
    setAnchorNowSec(now);
    // 时间窗口变化时查询键会自动刷新，不向旧窗口重复发请求。
    if (resolvePresetWindow(timePreset, now).from === sharedFilters.from) {
      if (!modelPending) void usageQuery.refetch();
      if (activeTab === 'requests' && !requestPending) void requestsQuery.refetch();
    }
    void pendingHoldsQuery.refetch();
  };

  const openReconcileDialog = (row: UsageRequestDetail) => {
    setReconcileTarget(row);
    setReconcileAction('release');
    setInputTokensText(row.input_tokens !== null ? String(row.input_tokens) : '');
    setOutputTokensText(row.output_tokens !== null ? String(row.output_tokens) : '');
    setCacheReadText(row.cache_read_tokens !== null ? String(row.cache_read_tokens) : '0');
    setCacheWriteText(row.cache_write_tokens !== null ? String(row.cache_write_tokens) : '0');
    setReconcileError('');
  };

  const handlePrepareReconcile = () => {
    if (!reconcileTarget) return;
    setReconcileError('');
    const built = buildReconcilePayload({
      action: reconcileAction,
      inputTokens: inputTokensText,
      outputTokens: outputTokensText,
      cacheReadTokens: cacheReadText,
      cacheWriteTokens: cacheWriteText,
    });
    if (!built.ok) {
      setReconcileError(built.error);
      return;
    }
    setPendingConfirm({ target: reconcileTarget, payload: built.value });
  };

  const handleConfirmReconcile = async () => {
    if (!pendingConfirm) return;
    try {
      const res = await reconcileMutation.mutateAsync({
        id: pendingConfirm.target.id,
        payload: pendingConfirm.payload,
      });
      toast.success(
        res.resolution === 'released'
          ? `已释放请求 #${pendingConfirm.target.id} 的预留额度`
          : `已补录请求 #${pendingConfirm.target.id} 用量（销售额 ${formatUsdNullable(res.revenue)}）`
      );
      setPendingConfirm(null);
      setReconcileTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '核账失败');
      setPendingConfirm(null);
    }
  };

  return (
    <div className="space-y-4" data-testid="usage-page">
      {/* Filter Toolbar */}
      <Card>
        <CardContent className="space-y-3 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" data-testid="usage-time-presets">
              {(
                [
                  ['24h', '近 24 小时'],
                  ['7d', '近 7 天'],
                  ['30d', '近 30 天'],
                  ['all', '全部历史'],
                ] as const
              ).map(([preset, label]) => (
                <Button
                  key={preset}
                  size="xs"
                  variant={timePreset === preset ? 'default' : 'outline'}
                  onClick={() => {
                    setTimePreset(preset);
                    setBeforeCursor(null);
                  }}
                  data-testid={`usage-range-${preset}`}
                >
                  {label}
                </Button>
              ))}
            </div>
            <Button
              size="xs"
              variant="outline"
              onClick={handleRefresh}
              disabled={usageQuery.isFetching || modelPending || (activeTab === 'requests' && requestPending)}
              data-testid="usage-refresh-btn"
            >
              <RefreshCw className={cn('size-3.5', usageQuery.isFetching && 'animate-spin')} />
              刷新
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <Select
              value={dimension}
              onValueChange={(v) => setDimension(v as UsageDimension)}
            >
              <SelectTrigger className="h-8 w-full text-xs" data-testid="usage-dimension-select">
                <SelectValue placeholder="统计维度" />
              </SelectTrigger>
              <SelectContent>
                {USAGE_DIMENSIONS.map((d) => (
                  <SelectItem key={d} value={d}>
                    {USAGE_DIMENSION_LABELS[d]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={groupFilter}
              onValueChange={(v) => {
                setGroupFilter(v);
                setBeforeCursor(null);
              }}
            >
              <SelectTrigger className="h-8 w-full text-xs" data-testid="usage-group-filter">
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

            <Select
              value={upstreamFilter}
              onValueChange={(v) => {
                setUpstreamFilter(v);
                setBeforeCursor(null);
              }}
            >
              <SelectTrigger className="h-8 w-full text-xs" data-testid="usage-upstream-filter">
                <SelectValue placeholder="全部上游" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部上游</SelectItem>
                {upstreams.map((u) => (
                  <SelectItem key={u.id} value={String(u.id)}>
                    {u.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={keyFilter}
              onValueChange={(v) => {
                setKeyFilter(v);
                setBeforeCursor(null);
              }}
            >
              <SelectTrigger className="h-8 w-full text-xs" data-testid="usage-key-filter">
                <SelectValue placeholder="全部密钥" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部密钥</SelectItem>
                {keys.map((k) => (
                  <SelectItem key={k.id} value={String(k.id)}>
                    {k.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
              <Input
                value={modelFilter}
                onChange={(e) => {
                  setModelFilter(e.target.value);
                  setBeforeCursor(null);
                }}
                placeholder="按精确模型名筛选"
                className="h-8 pl-8 text-xs"
                data-testid="usage-model-filter"
              />
            </div>
          </div>
        </CardContent>
      </Card>

      {usageQuery.isError && (
        <Alert variant="destructive" data-testid="usage-error-alert">
          <AlertTriangle className="size-4" />
          <AlertDescription className="text-xs">
            {usageQuery.error instanceof Error ? usageQuery.error.message : '加载用量统计失败'}
          </AlertDescription>
        </Alert>
      )}

      {/* Summary KPI Cards */}
      {usageQuery.isLoading ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="usage-summary-cards">
          <Card>
            <CardHeader className="pb-1">
              <CardDescription className="flex items-center justify-between text-xs">
                <span>请求总量</span>
                <Layers className="size-3.5 text-muted-foreground" />
              </CardDescription>
              <CardTitle className="font-mono text-2xl tabular-nums">
                {formatIntegerNullable(total?.requests ?? 0)}
              </CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              成功 {formatIntegerNullable(total?.successes ?? 0)} · 失败 {formatIntegerNullable(total?.failures ?? 0)}
              {(total?.active ?? 0) > 0 ? ` · 在途 ${total?.active}` : ''}
              {(total?.resource_requests ?? 0) > 0 ? ` · 资源 ${total?.resource_requests}` : ''}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-1">
              <CardDescription className="flex items-center justify-between text-xs">
                <span>Token 消耗</span>
                <Sparkles className="size-3.5 text-muted-foreground" />
              </CardDescription>
              <CardTitle className="font-mono text-2xl tabular-nums">
                {formatCompactTokens(total?.total_tokens ?? 0)}
              </CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              入 {formatCompactTokens(total?.input_tokens ?? 0)} / 出 {formatCompactTokens(total?.output_tokens ?? 0)} ·
              缓存 {formatCompactTokens((total?.cache_read_tokens ?? 0) + (total?.cache_write_tokens ?? 0))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-1">
              <CardDescription className="flex items-center justify-between text-xs">
                <span>采购成本 / 销售额</span>
                <Coins className="size-3.5 text-muted-foreground" />
              </CardDescription>
              <CardTitle className="font-mono text-lg tabular-nums">
                {formatUsdNullable(total?.cost)} / {formatUsdNullable(total?.revenue)}
              </CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              {(total?.unpriced ?? 0) > 0 || (total?.unknown_cost ?? 0) > 0 || (total?.missing_usage ?? 0) > 0
                ? `未定价 ${total?.unpriced ?? 0} · 未知成本 ${total?.unknown_cost ?? 0} · 缺用量 ${total?.missing_usage ?? 0}`
                : '仅汇总已知金额，未知项不计零'}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-1">
              <CardDescription className="flex items-center justify-between text-xs">
                <span>估算毛利</span>
                <Scale className="size-3.5 text-muted-foreground" />
              </CardDescription>
              <CardTitle
                className={cn(
                  'font-mono text-2xl tabular-nums',
                  profitInfo.polarity === 'positive' && 'text-emerald-600 dark:text-emerald-400',
                  profitInfo.polarity === 'negative' && 'text-destructive',
                  profitInfo.polarity === 'unknown' && 'text-muted-foreground'
                )}
              >
                {profitInfo.text}
              </CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              可算毛利样本 {formatIntegerNullable(total?.priced_requests ?? 0)} 笔
            </CardContent>
          </Card>
        </div>
      )}

      {/* Main Content Tabs */}
      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as 'overview' | 'requests' | 'pending')}
      >
        <TabsList className="grid w-full grid-cols-3 sm:flex sm:w-fit">
          <TabsTrigger value="overview" data-testid="usage-tab-overview">
            趋势与汇总
          </TabsTrigger>
          <TabsTrigger value="requests" data-testid="usage-tab-requests">
            逐笔明细
          </TabsTrigger>
          <TabsTrigger value="pending" data-testid="usage-tab-pending" className="gap-1.5">
            待核账
            {pendingHolds.length > 0 && (
              <Badge variant="destructive" className="h-4 px-1.5 text-[10px]">
                {pendingHolds.length}
              </Badge>
            )}
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Overview Chart + Bucket Table */}
        <TabsContent value="overview" className="space-y-4">
          <Card>
            <CardHeader className="flex flex-col gap-2 pb-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle className="text-sm">
                  {USAGE_DIMENSION_LABELS[dimension]}趋势分布
                </CardTitle>
                <CardDescription className="text-xs">
                  基于真实逻辑请求汇总，缺失费用保持未知不补零
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    ['tokens', 'Token'],
                    ['requests', '请求数'],
                    ['money', '金额'],
                  ] as const
                ).map(([metric, label]) => (
                  <Button
                    key={metric}
                    size="xs"
                    variant={chartMetric === metric ? 'secondary' : 'ghost'}
                    onClick={() => setChartMetric(metric)}
                    data-testid={`usage-chart-metric-${metric}`}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </CardHeader>
            <CardContent>
              {usageQuery.isLoading ? (
                <Skeleton className="h-56 w-full" />
              ) : chartData.length === 0 ? (
                <Empty className="border-0 py-8" data-testid="usage-chart-empty">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <BarChart3 className="size-4" />
                    </EmptyMedia>
                    <EmptyTitle>当前筛选暂无统计数据</EmptyTitle>
                    <EmptyDescription>发起推理请求或放宽时间与维度筛选后查看真实趋势。</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : chartMetric === 'money' && !hasKnownMoneyBucket ? (
                <div className="flex h-44 items-center justify-center rounded-md border border-dashed text-xs text-muted-foreground">
                  当前窗口内所有请求费用均为未知（未定价或缺少采购倍率），不绘制 0 元柱图。
                </div>
              ) : (
                <ChartContainer
                  config={
                    chartMetric === 'tokens'
                      ? tokensChartConfig
                      : chartMetric === 'requests'
                        ? requestsChartConfig
                        : moneyChartConfig
                  }
                  className="h-56 w-full"
                  data-testid="usage-trend-chart"
                >
                  <BarChart data={chartData} margin={{ top: 8, right: 8, left: 0, bottom: 4 }}>
                    <CartesianGrid vertical={false} strokeDasharray="3 3" />
                    <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={6} fontSize={11} />
                    <YAxis tickLine={false} axisLine={false} width={52} fontSize={11} />
                    <ChartTooltip content={<ChartTooltipContent />} />
                    {chartMetric === 'tokens' && (
                      <>
                        <Bar dataKey="input_tokens" stackId="t" fill="var(--color-input_tokens)" radius={[0, 0, 0, 0]} />
                        <Bar dataKey="output_tokens" stackId="t" fill="var(--color-output_tokens)" radius={[0, 0, 0, 0]} />
                        <Bar dataKey="cache_read_tokens" stackId="t" fill="var(--color-cache_read_tokens)" radius={[3, 3, 0, 0]} />
                      </>
                    )}
                    {chartMetric === 'requests' && (
                      <>
                        <Bar dataKey="successes" stackId="r" fill="var(--color-successes)" />
                        <Bar dataKey="failures" stackId="r" fill="var(--color-failures)" radius={[3, 3, 0, 0]} />
                      </>
                    )}
                    {chartMetric === 'money' && (
                      <>
                        <Bar dataKey="revenue" fill="var(--color-revenue)" radius={[3, 3, 0, 0]} />
                        <Bar dataKey="cost" fill="var(--color-cost)" radius={[3, 3, 0, 0]} />
                      </>
                    )}
                  </BarChart>
                </ChartContainer>
              )}
            </CardContent>
          </Card>

          {/* Bucket Summary Table / Mobile Cards */}
          {buckets.length > 0 &&
            (!isMobile ? (
              <div className="overflow-x-auto rounded-lg border bg-card">
                <Table data-testid="usage-summary-table">
                  <TableHeader className="bg-muted/50">
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="pl-4">{USAGE_DIMENSION_LABELS[dimension]}</TableHead>
                      <TableHead className="text-right">请求 (成/败)</TableHead>
                      <TableHead className="text-right">输入</TableHead>
                      <TableHead className="text-right">输出</TableHead>
                      <TableHead className="text-right">缓存读/写</TableHead>
                      <TableHead className="text-right">采购成本</TableHead>
                      <TableHead className="text-right">销售额</TableHead>
                      <TableHead className="pr-4 text-right">毛利 (样本)</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {buckets.map((row) => {
                      const p = formatSignedProfit(row.profit);
                      return (
                        <TableRow key={row.bucket}>
                          <TableCell className="max-w-[200px] truncate pl-4 font-medium">
                            {formatBucketLabel(row.bucket, dimension, nameMaps)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {row.requests} ({row.successes}/{row.failures})
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {formatIntegerNullable(row.input_tokens)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {formatIntegerNullable(row.output_tokens)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {formatIntegerNullable(row.cache_read_tokens)} / {formatIntegerNullable(row.cache_write_tokens)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {formatUsdNullable(row.cost)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {formatUsdNullable(row.revenue)}
                          </TableCell>
                          <TableCell className="pr-4 text-right font-mono text-xs tabular-nums">
                            <span
                              className={cn(
                                p.polarity === 'positive' && 'text-emerald-600 dark:text-emerald-400',
                                p.polarity === 'negative' && 'text-destructive',
                                p.polarity === 'unknown' && 'text-muted-foreground'
                              )}
                            >
                              {p.text}
                            </span>{' '}
                            <span className="text-muted-foreground">({row.priced_requests})</span>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="divide-y divide-border overflow-hidden rounded-lg border bg-card">
                {buckets.map((row) => {
                  const p = formatSignedProfit(row.profit);
                  return (
                    <div key={row.bucket} className="space-y-1.5 px-3 py-2.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium">
                          {formatBucketLabel(row.bucket, dimension, nameMaps)}
                        </span>
                        <span className="font-mono text-muted-foreground tabular-nums">
                          {row.requests} 次
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-1 text-muted-foreground">
                        <span>Token: {formatCompactTokens(row.total_tokens)}</span>
                        <span className="text-right">
                          缓存: {formatCompactTokens(row.cache_read_tokens + row.cache_write_tokens)}
                        </span>
                        <span>成本: {formatUsdNullable(row.cost)}</span>
                        <span className="text-right">销售: {formatUsdNullable(row.revenue)}</span>
                      </div>
                      <div className="flex items-center justify-between border-t pt-1">
                        <span className="text-muted-foreground">毛利 ({row.priced_requests} 笔)</span>
                        <span
                          className={cn(
                            'font-mono font-medium',
                            p.polarity === 'positive' && 'text-emerald-600 dark:text-emerald-400',
                            p.polarity === 'negative' && 'text-destructive'
                          )}
                        >
                          {p.text}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
        </TabsContent>

        {/* Tab 2: Detailed Requests */}
        <TabsContent value="requests" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative w-full sm:max-w-xs">
              <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
              <Input
                value={requestIdFilter}
                onChange={(e) => {
                  setRequestIdFilter(e.target.value);
                  setBeforeCursor(null);
                }}
                placeholder="按 request_id 精确查询"
                className="h-8 pl-8 text-xs"
                data-testid="usage-request-id-input"
              />
            </div>
            {beforeCursor !== null && (
              <Button size="xs" variant="outline" onClick={() => setBeforeCursor(null)}>
                返回最新
              </Button>
            )}
          </div>

          {requestPending || requestsQuery.isLoading ? (
            <Skeleton className="h-44 w-full" />
          ) : requests.length === 0 ? (
            <Empty className="border bg-card py-10" data-testid="usage-requests-empty">
              <EmptyHeader>
                <EmptyTitle>暂无逐笔用量记录</EmptyTitle>
                <EmptyDescription>当前筛选条件下没有匹配的逻辑请求。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : !isMobile ? (
            <div className="overflow-x-auto rounded-lg border bg-card">
              <Table data-testid="usage-requests-table">
                <TableHeader className="bg-muted/50">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-4">时间 / ID</TableHead>
                    <TableHead>模型 / 归属</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead className="text-right">Token (入/出/缓)</TableHead>
                    <TableHead className="text-right">倍率 (采/销)</TableHead>
                    <TableHead className="text-right">成本 / 销售</TableHead>
                    <TableHead className="pr-4 text-right">毛利 / 预留</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {requests.map((r) => {
                    const p = formatSignedProfit(r.profit);
                    return (
                      <TableRow key={r.id} data-testid={`usage-request-row-${r.id}`}>
                        <TableCell className="pl-4 font-mono text-xs tabular-nums">
                          <div>{formatUnixTime(r.created_at)}</div>
                          <div className="max-w-[140px] truncate text-[11px] text-muted-foreground" title={r.request_id}>
                            #{r.id} · {r.request_id}
                          </div>
                        </TableCell>
                        <TableCell className="text-xs">
                          <div className="max-w-[180px] truncate font-medium" title={r.model}>
                            {r.model}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {nameMaps.keys.get(r.key_id) ?? `Key#${r.key_id}`} ·{' '}
                            {r.upstream_id ? nameMaps.upstreams.get(r.upstream_id) ?? `站#${r.upstream_id}` : '未知上游'}
                          </div>
                        </TableCell>
                        <TableCell className="text-xs">
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant={r.state === 'completed' ? 'secondary' : 'outline'} className="text-[11px]">
                              {REQUEST_STATE_LABELS[r.state] ?? r.state}
                            </Badge>
                            {!r.billable && (
                              <Badge variant="outline" className="text-[10px]">
                                资源
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums">
                          {formatIntegerNullable(r.input_tokens)} / {formatIntegerNullable(r.output_tokens)} /{' '}
                          {formatIntegerNullable(
                            r.cache_read_tokens !== null || r.cache_write_tokens !== null
                              ? (r.cache_read_tokens ?? 0) + (r.cache_write_tokens ?? 0)
                              : null
                          )}
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums">
                          {formatMultiplierValue(r.purchase_multiplier) ?? '未知'} /{' '}
                          {formatMultiplierValue(r.sale_multiplier) ?? '—'}
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums">
                          {formatUsdNullable(r.cost)} / {formatUsdNullable(r.revenue)}
                          {r.cost_source&&<div className="text-xs text-muted-foreground">{r.workload==='image'?r.units+' 张 · ':''}{sources[r.cost_source]} · 估 {formatUsdNullable(r.estimated_cost)}</div>}
                        </TableCell>
                        <TableCell className="pr-4 text-right font-mono text-xs tabular-nums">
                          <div
                            className={cn(
                              p.polarity === 'positive' && 'text-emerald-600 dark:text-emerald-400',
                              p.polarity === 'negative' && 'text-destructive',
                              p.polarity === 'unknown' && 'text-muted-foreground'
                            )}
                          >
                            {p.text}
                          </div>
                          {r.held_cost > 0 && (
                            <div className="text-[11px] text-amber-600 dark:text-amber-400">
                              预留 {formatUsdNullable(r.held_cost)}
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          ) : (
            <div className="divide-y divide-border overflow-hidden rounded-lg border bg-card">
              {requests.map((r) => {
                const p = formatSignedProfit(r.profit);
                return (
                  <div key={r.id} className="space-y-1.5 px-3 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium">{r.model}</span>
                      <Badge variant={r.state === 'completed' ? 'secondary' : 'outline'} className="text-[11px]">
                        {REQUEST_STATE_LABELS[r.state] ?? r.state}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
                      <span>{formatUnixTime(r.created_at)}</span>
                      <span className="font-mono">#{r.id}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-1 text-[11px]">
                      <span>
                        入/出: {formatIntegerNullable(r.input_tokens)}/{formatIntegerNullable(r.output_tokens)}
                      </span>
                      <span className="text-right">成本: {formatUsdNullable(r.cost)}</span>
                      {r.cost_source&&<span className="col-span-2 text-muted-foreground">{r.workload==='image'?r.units+' 张 · ':''}{sources[r.cost_source]} · 预估 {formatUsdNullable(r.estimated_cost)}</span>}
                      <span>销售: {formatUsdNullable(r.revenue)}</span>
                      <span
                        className={cn(
                          'text-right font-mono',
                          p.polarity === 'positive' && 'text-emerald-600 dark:text-emerald-400',
                          p.polarity === 'negative' && 'text-destructive'
                        )}
                      >
                        毛利: {p.text}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {!requestPending && requests.length === 50 && (
            <div className="flex justify-center">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setBeforeCursor(requests[requests.length - 1]?.id ?? null)}
                data-testid="usage-load-more-btn"
              >
                加载更早记录
              </Button>
            </div>
          )}
        </TabsContent>

        {/* Tab 3: Pending Budget Holds Reconciliation */}
        <TabsContent value="pending" className="space-y-3">
          <Alert>
            <AlertTriangle className="size-4" />
            <AlertDescription className="text-xs">
              此处列出已结束但仍占用预留额的请求。请核对上游账单后逐笔释放未收费预留，或按真实用量补录结算（按原价与原倍率记账）。
            </AlertDescription>
          </Alert>

          {pendingHoldsQuery.isLoading ? (
            <Skeleton className="h-36 w-full" />
          ) : pendingHolds.length === 0 ? (
            <Empty className="border bg-card py-10" data-testid="usage-pending-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <CheckCircle2 className="size-4" />
                </EmptyMedia>
                <EmptyTitle>无待核账预留</EmptyTitle>
                <EmptyDescription>所有已结束请求的预留费用均已结算或释放。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="divide-y divide-border overflow-hidden rounded-lg border bg-card" data-testid="usage-pending-list">
              {pendingHolds.map((row) => (
                <div
                  key={row.id}
                  data-testid={`pending-hold-row-${row.id}`}
                  className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-medium">#{row.id}</span>
                      <span className="truncate font-medium">{row.model}</span>
                      <Badge variant="outline" className="text-[11px]">
                        {REQUEST_STATE_LABELS[row.state] ?? row.state}
                      </Badge>
                      <Badge variant="secondary" className="font-mono text-[11px]">
                        预留 {formatUsdNullable(row.held_cost)}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                      <span>{formatUnixTime(row.created_at)}</span>
                      <span>密钥: {nameMaps.keys.get(row.key_id) ?? `#${row.key_id}`}</span>
                      <span>销售倍率: {formatMultiplierValue(row.sale_multiplier) ?? '1×'}</span>
                      <span className="font-mono">req: {row.request_id}</span>
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => openReconcileDialog(row)}
                    data-testid={`reconcile-open-btn-${row.id}`}
                  >
                    核账处理
                  </Button>
                </div>
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      {/* Reconcile Modal */}
      <Dialog open={Boolean(reconcileTarget)} onOpenChange={(open) => !open && setReconcileTarget(null)}>
        <DialogContent
          data-testid="reconcile-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>核对预留请求 #{reconcileTarget?.id}</DialogTitle>
            <DialogDescription>
              模型 {reconcileTarget?.model} · 当前预留 {formatUsdNullable(reconcileTarget?.held_cost)}
            </DialogDescription>
          </DialogHeader>

          <FieldGroup>
            <Field>
              <FieldLabel>处理方式</FieldLabel>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={reconcileAction === 'release' ? 'default' : 'outline'}
                  onClick={() => setReconcileAction('release')}
                  data-testid="reconcile-action-release"
                >
                  释放预留（未收费）
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={reconcileAction === 'record_usage' ? 'default' : 'outline'}
                  onClick={() => setReconcileAction('record_usage')}
                  data-testid="reconcile-action-record"
                >
                  补录真实用量
                </Button>
              </div>
            </Field>

            {reconcileAction === 'record_usage' && (
              <div className="grid grid-cols-2 gap-3">
                <Field>
                  <FieldLabel htmlFor="rec-input">非缓存输入 Token *</FieldLabel>
                  <Input
                    id="rec-input"
                    inputMode="numeric"
                    value={inputTokensText}
                    onChange={(e) => setInputTokensText(e.target.value)}
                    placeholder="不含缓存输入"
                    data-testid="reconcile-input-tokens"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="rec-output">输出 Token *</FieldLabel>
                  <Input
                    id="rec-output"
                    inputMode="numeric"
                    value={outputTokensText}
                    onChange={(e) => setOutputTokensText(e.target.value)}
                    placeholder="输出 Token"
                    data-testid="reconcile-output-tokens"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="rec-cr">缓存读取 Token</FieldLabel>
                  <Input
                    id="rec-cr"
                    inputMode="numeric"
                    value={cacheReadText}
                    onChange={(e) => setCacheReadText(e.target.value)}
                    data-testid="reconcile-cache-read"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="rec-cw">缓存写入 Token</FieldLabel>
                  <Input
                    id="rec-cw"
                    inputMode="numeric"
                    value={cacheWriteText}
                    onChange={(e) => setCacheWriteText(e.target.value)}
                    data-testid="reconcile-cache-write"
                  />
                </Field>
                <FieldDescription className="col-span-2 text-xs">
                  按该笔请求授权时的价格快照和原倍率补计销售额；输入数请勿包含已拆分的缓存 Token。
                </FieldDescription>
              </div>
            )}

            {reconcileError && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{reconcileError}</AlertDescription>
              </Alert>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setReconcileTarget(null)}>
                取消
              </Button>
              <Button type="button" onClick={handlePrepareReconcile} data-testid="reconcile-submit-btn">
                下一步确认
              </Button>
            </DialogFooter>
          </FieldGroup>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        onOpenChange={(open) => !open && setPendingConfirm(null)}
        title={pendingConfirm?.payload.action === 'release' ? '确认释放预留额度' : '确认按真实用量补录结算'}
        description={
          pendingConfirm
            ? pendingConfirm.payload.action === 'release'
              ? `确认释放请求 #${pendingConfirm.target.id} 的 ${formatUsdNullable(pendingConfirm.target.held_cost)} 预留额度？释放后金额保持未知且不可撤销。`
              : `确认以入 ${pendingConfirm.payload.input_tokens} / 出 ${pendingConfirm.payload.output_tokens} / 缓存读 ${pendingConfirm.payload.cache_read_tokens} / 缓存写 ${pendingConfirm.payload.cache_write_tokens} 结算请求 #${pendingConfirm.target.id}？结算后不可再次修改。`
            : ''
        }
        confirmLabel="确认提交"
        destructive={pendingConfirm?.payload.action === 'release'}
        isPending={reconcileMutation.isPending}
        onConfirm={handleConfirmReconcile}
        testId="reconcile-confirm-dialog"
        confirmTestId="reconcile-confirm-ok-btn"
      />
    </div>
  );
}
