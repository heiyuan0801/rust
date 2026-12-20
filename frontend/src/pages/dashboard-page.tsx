// 职责: 提供运行概览、上游对比和逐请求排查入口，按样本数量展示趋势或单次尝试。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/components/ui/card.tsx
//   frontend/src/features/insights/data.ts
//   frontend/src/features/diagnostics/diagnostics.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   所有趋势与状态均来自真实后端数据，严禁伪造样本；
//   仅 1 条样本时只展示单条摘要，不在页面另一处重复渲染同一请求；>=2 条样本使用官方 shadcn Chart 渲染。

import { useMemo } from 'react';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { ms,speed } from '@/features/insights/data';
import { Diagnostics } from '@/features/diagnostics/diagnostics';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Bar, BarChart, CartesianGrid, Cell, XAxis, YAxis } from 'recharts';
import {
  Activity,
  ArrowRight,
  FolderKanban,
  Plus,
  Server,
} from 'lucide-react';
import {
  useGroupsQuery,
  useSessionQuery,
  useHealthQuery,
  useKeysQuery,
  useRequestsQuery,
  useRoutingQuery,
  useUpstreamsQuery,
} from '@/api/hooks';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  computeDashboardMetrics,
  enabledModelNames,
  computeLatencyYAxisWidth,
  formatAttemptReason,
  formatBillingBalance,
  formatLatencyAxisTick,
  formatMultiplierValue,
  formatUnixTime,
  PRICE_SOURCE_LABELS,
  ROUTING_EVENT_KIND_LABELS,
  indexUpstreamHealth,
  type UpstreamHealthSummary,
} from '@/lib/gateway';
import { cn } from '@/lib/utils';

const SAMPLE_LIMIT = 200;

const latencyChartConfig = {
  elapsed_ms: {
    label: '耗时 (ms)',
    color: 'var(--chart-1)',
  },
} satisfies ChartConfig;

function formatShortClock(sec: number): string {
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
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

export function DashboardPage() {
  const navigate = useNavigate();
  const hash = useRouterState({ select: state => state.location.hash });
  return (
    <Tabs value={hash === 'diagnostics' ? 'diagnostics' : 'overview'}
      onValueChange={value => void navigate({ to: '/', hash: value === 'diagnostics' ? 'diagnostics' : '' })}
      className="min-w-0 gap-4">
      <TabsList aria-label="运行看板" className="w-full sm:w-fit">
        <TabsTrigger value="overview" data-testid="dashboard-overview">运行概览</TabsTrigger>
        <TabsTrigger value="diagnostics" data-testid="dashboard-diagnostics">上游诊断</TabsTrigger>
      </TabsList>
      <TabsContent value="overview" className="min-w-0"><Overview /></TabsContent>
      <TabsContent value="diagnostics" className="min-w-0"><Diagnostics /></TabsContent>
    </Tabs>
  );
}

function Overview() {
  const admin=useSessionQuery().data?.role==='admin';
  const health=useHealthQuery();
  const upstreamsQuery = useUpstreamsQuery(true);
  const groupsQuery = useGroupsQuery(true);
  const keysQuery = useKeysQuery(true);
  const requestsQuery = useRequestsQuery({ limit: SAMPLE_LIMIT }, true);
  const routingQuery = useRoutingQuery(null, true);

  const upstreams = upstreamsQuery.data ?? [];
  const groups = groupsQuery.data ?? [];
  const keys = keysQuery.data ?? [];
  const healthByUpstream = useMemo(
    () => indexUpstreamHealth(upstreams, routingQuery.data?.data ?? []),
    [upstreams, routingQuery.data?.data]
  );

  const groupNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const upstreamNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const u of upstreams) map.set(u.id, u.name);
    return map;
  }, [upstreams]);

  const sortedUpstreams = useMemo(
    () => [...upstreams].sort((a, b) => a.priority - b.priority || a.id - b.id),
    [upstreams]
  );

  const modelCount = useMemo(() => enabledModelNames(upstreams).size, [upstreams]);
  const metrics = useMemo(
    () => computeDashboardMetrics(upstreams, groups, keys, requestsQuery.data ?? [], modelCount),
    [upstreams, groups, keys, requestsQuery.data, modelCount]
  );

  const chartData = useMemo(
    () =>
      metrics.trendPoints.map((pt) => ({
        id: pt.id,
        time: formatShortClock(pt.created_at),
        elapsed_ms: pt.elapsed_ms,
        ok: pt.ok,
        model: pt.model,
        status: pt.status,
      })),
    [metrics.trendPoints]
  );

  const yAxisWidth = useMemo(
    () => computeLatencyYAxisWidth(chartData.map((d) => d.elapsed_ms)),
    [chartData]
  );

  const recentEvents = useMemo(() => (routingQuery.data?.events ?? []).slice(0, 8), [routingQuery.data]);
  const singleSample = metrics.sampleCount === 1 ? (requestsQuery.data?.[0] ?? null) : null;
  const timing=useMemo(()=>{
    const items=(requestsQuery.data??[]).filter(r=>r.reason==='ok')
    const quantile=(values:number[],n:number)=>values.sort((a,b)=>a-b)[Math.ceil(n*values.length)-1]??null
    const ttft=items.flatMap(a=>a.ttft_ms!=null?[a.ttft_ms]:[])
    const tps=items.flatMap(a=>a.output_tps!=null?[a.output_tps]:[])
    return {median:ms(quantile(ttft,0.5)),p95:ms(quantile(ttft,0.95)),tps:speed(quantile(tps,0.5)),count:ttft.length,speeds:tps.length}
  },[requestsQuery.data])
  const isLoadingCore = upstreamsQuery.isLoading || groupsQuery.isLoading || keysQuery.isLoading;

  return (
    <div className="space-y-4 sm:space-y-6" data-testid="dashboard-page">
      {/* First-time Onboarding Alert */}
      {!groupsQuery.isLoading && groups.length === 0 && (
        <Alert data-testid="dashboard-empty-group-guide">
          <FolderKanban className="size-4" />
          <AlertTitle>先创建第一个路由分组</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>上游站点与下游密钥按分组隔离，建组后可配置选路与熔断策略。</span>
            <Button asChild size="sm">
              <Link to="/groups">
                新建分组
                <ArrowRight className="size-3.5" />
              </Link>
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {/* Official dashboard-01 SectionCards */}
      <div
        className="grid grid-cols-2 gap-3 *:data-[slot=card]:bg-gradient-to-t *:data-[slot=card]:from-primary/5 *:data-[slot=card]:to-card *:data-[slot=card]:shadow-xs sm:gap-4 lg:grid-cols-4 dark:*:data-[slot=card]:bg-card"
        data-testid="dashboard-kpi-grid"
      >
        <Card className="@container/card">
          <CardHeader>
            <CardDescription>上游站点</CardDescription>
            <CardTitle
              className="font-mono text-2xl font-semibold tabular-nums @[220px]/card:text-3xl"
              data-testid="kpi-upstreams"
            >
              {isLoadingCore ? <Skeleton className="h-8 w-12" /> : metrics.upstreamsTotal}
            </CardTitle>
          </CardHeader>
          <CardFooter className="flex-wrap gap-x-2 text-xs text-muted-foreground">
            <span>启用 {metrics.upstreamsEnabled}</span>
            <span>·</span>
            <span>停用 {metrics.upstreamsDisabled}</span>
            {metrics.upstreamsBlocked > 0 && (
              <span className="text-destructive">· 主密钥受限 {metrics.upstreamsBlocked}</span>
            )}
          </CardFooter>
        </Card>

        <Card className="@container/card">
          <CardHeader>
            <CardDescription>可用模型</CardDescription>
            <CardTitle
              className="font-mono text-2xl font-semibold tabular-nums @[220px]/card:text-3xl"
              data-testid="kpi-models"
            >
              {isLoadingCore ? <Skeleton className="h-8 w-12" /> : metrics.uniqueEnabledModels}
            </CardTitle>
          </CardHeader>
          <CardFooter className="text-xs text-muted-foreground">启用站点去重总数</CardFooter>
        </Card>

        <Card className="@container/card">
          <CardHeader>
            <CardDescription>路由分组</CardDescription>
            <CardTitle
              className="font-mono text-2xl font-semibold tabular-nums @[220px]/card:text-3xl"
              data-testid="kpi-groups"
            >
              {isLoadingCore ? <Skeleton className="h-8 w-12" /> : metrics.groupsTotal}
            </CardTitle>
          </CardHeader>
          <CardFooter className="text-xs text-muted-foreground">独立策略与熔断域</CardFooter>
        </Card>

        <Card className="@container/card">
          <CardHeader>
            <CardDescription>下游密钥</CardDescription>
            <CardTitle
              className="font-mono text-2xl font-semibold tabular-nums @[220px]/card:text-3xl"
              data-testid="kpi-keys"
            >
              {isLoadingCore ? <Skeleton className="h-8 w-12" /> : metrics.keysTotal}
            </CardTitle>
          </CardHeader>
          <CardFooter className="text-xs text-muted-foreground">启用 {metrics.keysEnabled} 把</CardFooter>
        </Card>
      </div>

      <Card className="gap-3 shadow-none" data-testid="dashboard-stream-metrics">
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>流式响应</CardTitle>
          <Badge variant="outline">{health.data?.database==='postgres'?'PostgreSQL':health.data?.database==='sqlite'?'SQLite':'网关'} · {health.data?.version??'—'}</Badge>
        </CardHeader>
        <CardContent className="grid grid-cols-2 gap-4 md:grid-cols-3">
          {[['首字中位数',timing.median],['首字 P95',timing.p95],['输出速度中位数',timing.tps]].map(([label,value])=>
            <div key={label}><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-lg font-semibold tabular-nums">{value}</p></div>)}
          <p className="col-span-full text-xs text-muted-foreground">最近 {metrics.sampleCount} 次转发中有 {timing.count} 条有效首字记录，{timing.speeds} 条有效速度记录。无可靠样本时留空。</p>
        </CardContent>
        {admin&&<CardFooter className="flex flex-wrap gap-2 border-t pt-3">
          <Button asChild variant="outline" size="sm"><Link to="/statistics">运行统计</Link></Button>
          <Button asChild variant="outline" size="sm"><Link to="/statistics" hash="failures">失败分析</Link></Button>
          <Button asChild variant="outline" size="sm"><Link to="/procurement">采购与图片</Link></Button>
          <Button asChild variant="outline" size="sm"><Link to="/archives">账单归档</Link></Button>
        </CardFooter>}
      </Card>

      {/* Latency & Success Chart Card (official shadcn Chart) */}
      <Card data-testid="dashboard-trend-card">
        <CardHeader>
          <CardTitle>近期转发耗时</CardTitle>
          <CardDescription data-testid="dashboard-sample-scope">
            最近 {metrics.sampleCount} 条转发尝试
            {metrics.sampleCount > 0 && (
              <>
                {' '}· 成功率{' '}
                <span className="font-mono font-medium text-foreground tabular-nums" data-testid="kpi-success-rate">
                  {metrics.successRate !== null ? `${metrics.successRate}%` : '—'}
                </span>
                {' '}· 平均{' '}
                <span className="font-mono font-medium text-foreground tabular-nums" data-testid="kpi-avg-latency">
                  {metrics.avgLatencyMs !== null ? `${metrics.avgLatencyMs}ms` : '—'}
                </span>
                {' '}· P95{' '}
                <span className="font-mono font-medium text-foreground tabular-nums" data-testid="kpi-p95-latency">
                  {metrics.p95LatencyMs !== null ? `${metrics.p95LatencyMs}ms` : '—'}
                </span>
              </>
            )}
          </CardDescription>
          <CardAction>
            <Button asChild variant="outline" size="xs">
              <Link to="/logs">
                转发日志
                <ArrowRight className="size-3" />
              </Link>
            </Button>
          </CardAction>
        </CardHeader>

        <CardContent>
          {metrics.trendPoints.length === 0 ? (
            <Empty className="border py-8" data-testid="dashboard-trend-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Activity className="size-4" />
                </EmptyMedia>
                <EmptyTitle>暂无转发记录</EmptyTitle>
                <EmptyDescription>使用下游密钥发起请求后，此处展示耗时与成功率。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : metrics.trendPoints.length === 1 && singleSample ? (
            <div
              data-testid="dashboard-single-sample-summary"
              className="rounded-lg border bg-muted/30 p-4 text-sm"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-medium text-foreground">{singleSample.model}</span>
                  <Badge
                    variant={
                      singleSample.status >= 200 && singleSample.status < 300 && singleSample.reason === 'ok'
                        ? 'secondary'
                        : 'destructive'
                    }
                  >
                    {singleSample.status >= 200 && singleSample.status < 300 && singleSample.reason === 'ok'
                      ? `成功 · ${singleSample.status}`
                      : `失败 · ${singleSample.status} (${formatAttemptReason(singleSample.reason)})`}
                  </Badge>
                </div>
                <span className="font-mono font-semibold text-foreground tabular-nums">
                  {singleSample.elapsed_ms} ms
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span>站点：{singleSample.upstream_name ?? `上游 #${singleSample.upstream_id}`}</span>
                <span className="font-mono">{formatUnixTime(singleSample.created_at)}</span>
                <span>累计 2 条及以上样本后显示趋势图</span>
              </div>
            </div>
          ) : (
            <div className="space-y-2" data-testid="dashboard-trend-chart">
              <div className="flex items-center justify-end gap-4 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-xs bg-[var(--chart-1)]" />
                  成功
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-xs bg-destructive" />
                  失败
                </span>
              </div>
              <ChartContainer config={latencyChartConfig} className="aspect-auto h-[200px] w-full">
                <BarChart data={chartData} margin={{ top: 6, right: 8, left: 4, bottom: 0 }}>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="time" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} />
                  <YAxis
                    tickLine={false}
                    axisLine={false}
                    width={yAxisWidth}
                    tickFormatter={(v: number) => formatLatencyAxisTick(v)}
                  />
                  <ChartTooltip
                    cursor={false}
                    content={
                      <ChartTooltipContent
                        indicator="dot"
                        labelFormatter={(_, payload) => {
                          const item = payload?.[0]?.payload as
                            | { model?: string; status?: number; time?: string }
                            | undefined;
                          if (!item) return '';
                          return `${item.model ?? ''} · HTTP ${item.status ?? ''} (${item.time ?? ''})`;
                        }}
                        formatter={(value, _name, item) => {
                          const ok = Boolean((item?.payload as { ok?: boolean } | undefined)?.ok);
                          const msText =
                            typeof value === 'number' ? `${value.toLocaleString()} ms` : `${String(value)} ms`;
                          return (
                            <div className="flex flex-1 items-center justify-between gap-4 leading-none">
                              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                <span
                                  className="size-2.5 shrink-0 rounded-[2px]"
                                  style={{
                                    backgroundColor: ok ? 'var(--color-elapsed_ms)' : 'var(--destructive)',
                                  }}
                                />
                                耗时
                              </span>
                              <span className="font-mono font-medium text-foreground tabular-nums">{msText}</span>
                            </div>
                          );
                        }}
                      />
                    }
                  />
                  <Bar dataKey="elapsed_ms" radius={[4, 4, 0, 0]} maxBarSize={24}>
                    {chartData.map((entry) => (
                      <Cell
                        key={entry.id}
                        fill={entry.ok ? 'var(--color-elapsed_ms)' : 'var(--destructive)'}
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ChartContainer>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Upstream Status Table */}
      <Card data-testid="dashboard-upstreams-status-card">
        <CardHeader>
          <CardTitle>上游状态</CardTitle>
          <CardDescription>各站余额、选路倍率与当前健康状态</CardDescription>
          <CardAction>
            <Button asChild variant="outline" size="xs">
              <Link to="/upstreams">
                管理上游
                <ArrowRight className="size-3" />
              </Link>
            </Button>
          </CardAction>
        </CardHeader>

        <CardContent className="px-0 sm:px-6">
          {upstreamsQuery.isLoading ? (
            <div className="space-y-2 px-6 sm:px-0">
              <Skeleton className="h-10 w-full" />
            </div>
          ) : sortedUpstreams.length === 0 ? (
            <Empty className="mx-4 border py-8 sm:mx-0">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Server className="size-4" />
                </EmptyMedia>
                <EmptyTitle>尚未接入上游站点</EmptyTitle>
                <EmptyDescription>新增站点后可在此查看余额、倍率与健康状态。</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button asChild size="sm">
                  <Link to="/upstreams">
                    <Plus className="size-3.5" />
                    新增上游
                  </Link>
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <>
              {/* Desktop Table */}
              <div className="hidden overflow-hidden rounded-lg border md:block">
                <Table>
                  <TableHeader className="bg-muted/50">
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="pl-4">站点</TableHead>
                      <TableHead>分组</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead className="text-right">余额</TableHead>
                      <TableHead className="pr-4 text-right">选路倍率</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sortedUpstreams.map((u) => {
                      const healthSummary = healthByUpstream.get(u.id)!;
                      const mult = formatMultiplierValue(u.billing?.multiplier);
                      const hasBilling =
                        (u.billing_provider ?? 'none') !== 'none' ||
                        (u.billing?.balance !== null && u.billing?.balance !== undefined);
                      const balanceText = hasBilling
                        ? formatBillingBalance(u.billing?.balance, u.billing?.currency)
                        : '—';

                      return (
                        <TableRow key={u.id} data-testid={`dashboard-upstream-item-${u.id}`}>
                          <TableCell className="pl-4 font-medium text-foreground">{u.name}</TableCell>
                          <TableCell>
                            <div className="flex flex-wrap gap-1">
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
                            <span className="inline-flex items-center gap-1.5 text-sm">
                              <span className={cn('size-2 rounded-full', getHealthDotClass(healthSummary.kind))} />
                              {healthSummary.label}
                            </span>
                          </TableCell>
                          <TableCell className="text-right font-mono tabular-nums">{balanceText}</TableCell>
                          <TableCell className="pr-4 text-right font-mono tabular-nums">
                            {mult ?? '未知'}
                            <span className="ml-1.5 font-sans text-xs text-muted-foreground">
                              {PRICE_SOURCE_LABELS[u.billing?.price_source ?? 'unknown'] ?? '未知'}
                            </span>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>

              {/* Mobile Compact List */}
              <div className="divide-y divide-border border-y md:hidden">
                {sortedUpstreams.map((u) => {
                  const healthSummary = healthByUpstream.get(u.id)!;
                  const mult = formatMultiplierValue(u.billing?.multiplier);
                  const hasBilling =
                    (u.billing_provider ?? 'none') !== 'none' ||
                    (u.billing?.balance !== null && u.billing?.balance !== undefined);
                  const balanceText = hasBilling
                    ? formatBillingBalance(u.billing?.balance, u.billing?.currency)
                    : '未启用';

                  return (
                    <div key={u.id} className="px-4 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className={cn('size-2 shrink-0 rounded-full', getHealthDotClass(healthSummary.kind))} />
                          <span className="truncate text-sm font-medium text-foreground">{u.name}</span>
                        </span>
                        <span className="shrink-0 font-mono text-xs text-foreground tabular-nums">
                          {balanceText}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span className="truncate">
                          {healthSummary.label}
                          {u.group_ids[0] ? ` · ${groupNameMap.get(u.group_ids[0]) ?? `#${u.group_ids[0]}`}` : ''}
                        </span>
                        <span className="shrink-0 font-mono tabular-nums">{mult ?? '未知'}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Routing Events (only when events exist, avoiding empty bloat) */}
      {recentEvents.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>近期探测与熔断事件</CardTitle>
            <CardAction>
              <Button asChild variant="outline" size="xs">
                <Link to="/groups">
                  分组与策略
                  <ArrowRight className="size-3" />
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="p-0 sm:px-6">
            <ul className="divide-y divide-border border-t sm:rounded-lg sm:border">
              {recentEvents.map((ev) => (
                <li key={ev.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Badge variant="outline" className="font-normal">
                      {ROUTING_EVENT_KIND_LABELS[ev.kind] ?? ev.kind}
                    </Badge>
                    <span className="truncate font-medium text-foreground">
                      {upstreamNameMap.get(ev.upstream_id) ?? `上游 #${ev.upstream_id}`}
                    </span>
                    <span className="truncate font-mono text-xs text-muted-foreground">{ev.model}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 font-mono text-xs text-muted-foreground tabular-nums">
                    <span>{formatAttemptReason(ev.reason)}</span>
                    {ev.latency_ms > 0 && <span>{ev.latency_ms}ms</span>}
                  </div>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
