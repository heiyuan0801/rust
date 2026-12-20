// 职责: 在概览页对比站点可用性、失败次数、延迟和实际选路倍率，按请求回看选择与切换过程。
// 关联文件:
//   frontend/src/pages/dashboard-page.tsx
//   frontend/src/features/diagnostics/analysis.ts
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/lib/clipboard.ts
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   此视图只读取历史和缓存，不主动发起模型请求。过往倍率取转发记录，避免把现价套到历史用量上。

import { useMemo, useState, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  ArrowRight,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Copy,
  Filter,
  RefreshCw,
  Route,
  SkipForward,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { adminFetch } from '@/api/client';
import {
  buildDispatchLogsQueryPath,
  queryKeys,
  useGroupsQuery,
  useRequestChainQuery,
  useRequestsQuery,
  useRoutingQuery,
  useUpstreamsQuery,
} from '@/api/hooks';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { copyToClipboard } from '@/lib/clipboard';
import {
  formatAttemptReason,
  formatBillingBalance,
  formatDispatchReason,
  formatMultiplierValue,
  formatUnixTime,
  resolveUpstreamModels,
  DISPATCH_KIND_LABELS,
  PRICE_SOURCE_LABELS,
  STRATEGY_LABELS,
  type AttemptItem,
  type DispatchLogItem,
} from '@/lib/gateway';
import {
  compareStations,
  requestTraces,
  successful,
  traceTimeline,
  type StationSummary,
  type Trace,
} from './analysis';

const stateLabels = {
  healthy: '健康',
  degraded: '部分异常',
  half_open: '恢复试探',
  blocked: '不可用',
  disabled: '已停用',
  unknown: '未检测',
};
const outcomes = {
  success: '成功',
  failed: '失败',
  rescued: '重试成功',
  skipped: '仅有跳过记录',
  pending: '暂无结果',
  cancelled: '已取消',
};
const hints: Record<string, string> = {
  low_balance: '可用余额已触及保留额。核对上游钱包和 Key 额度，补足后再刷新余额。',
  invalid_credentials: '核对上游密钥是否被撤销或过期。可在凭据池更换后刷新余额。',
  credential_disabled: '该凭据已停用。请检查同站的其他凭据是否可用。',
  no_credentials: '该站没有启用的凭据。请在凭据池检查主密钥和备用密钥。',
  credential_cooling: '这把 Key 正在冷却。检查同站其他 Key 的状态。',
  circuit_open: '该组的这个模型正在冷却。下次试探成功后将按策略恢复。',
  open: '模型已熔断。可在分组的健康事件中查看重试时间。',
  concurrency_limit: '站点并发已满。检查高耗时请求或调整站点并发和排队上限。',
  queue_timeout: '请求等待并发名额超时。检查站点负载及该组排队时间。',
  upstream_auth: '上游拒绝了凭据。检查 Key 有效期和模型权限。',
  client_error: '上游拒绝了请求参数。请核对模型和接口的输入格式。',
  rate_limited: '触发了速率限制。检查站点 RPM 和供应商限速。',
  key_denied: '下游 Key 的站点授权排除了该候选。',
  recent_failure: '最近发生故障，同优先级的健康候选优先。',
  transport_error: '未能与上游建立稳定连接。检查站点、镜像和代理设置。',
  upstream_error: '上游返回服务异常。对照相同模型在其他站点的结果。',
  stream_timeout: '流式响应长时间没有数据。检查上游和代理的超时设置。',
  stream_error: '输出期间发生错误。已开始的流不会被重新发送。',
  first_byte_timeout: '首个有效响应超时。检查网络或上游排队时间。',
};
function explain(code: string) {
  return (
    STRATEGY_LABELS[code] ??
    (
      {
        disabled: '已停用或未开放',
        key_denied: '下游 Key 不允许',
        credential_disabled: '凭据已停用',
        configuration_changed: '等待期间配置已变更',
        queued: '等待可用名额',
        half_open: '半开试探',
      } as Record<string, string>
    )[code] ??
    formatDispatchReason(code)
  );
}
function ms(v: number | null) {
  if (v == null) return '—';
  return v < 1000 ? v + ' ms' : (v / 1000).toFixed(2) + ' s';
}
function useDecisions(groupId: number | null, requestId?: string) {
  const filters = { groupId, limit: 500, requestId };
  return useQuery({
    queryKey: queryKeys.dispatchLogs(filters),
    queryFn: async () =>
      (await adminFetch<{ data: DispatchLogItem[] }>(buildDispatchLogsQueryPath(filters))).data,
    staleTime: 4_000,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
  });
}

function Selector({
  label,
  value,
  items,
  change,
  testId,
}: {
  label: string;
  value: string;
  items: Array<[string, string]>;
  change: (value: string) => void;
  testId: string;
}) {
  return (
    <Select value={value} onValueChange={change}>
      <SelectTrigger aria-label={label} data-testid={testId} className="w-full min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {items.map(([id, name]) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

function History({ attempts }: { attempts: AttemptItem[] }) {
  const events = attempts.slice(0, 16).reverse();
  return (
    <span
      role="img"
      className="flex items-center gap-0.5"
      aria-label={'最近 ' + events.length + ' 次转发，右侧为最新'}
    >
      {events.length === 0 ? (
        <span className="text-xs text-muted-foreground">暂无尝试</span>
      ) : (
        events.map((a) => (
          <span
            key={a.id}
            className={cn(
              'h-4 w-1.5 rounded-xs',
              successful(a)
                ? 'bg-foreground/75'
                : a.reason === 'cancelled'
                  ? 'bg-muted-foreground/30'
                  : 'bg-destructive'
            )}
            title={
              formatUnixTime(a.created_at) + ' · ' + formatAttemptReason(a.reason) + ' · ' + ms(a.elapsed_ms)
            }
          />
        ))
      )}
    </span>
  );
}

function StationState({ row }: { row: StationSummary }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs">
      <span
        className={cn(
          'size-2 rounded-full',
          row.status === 'healthy'
            ? 'bg-emerald-500'
            : row.status === 'blocked'
              ? 'bg-destructive'
              : row.status === 'degraded' || row.status === 'half_open'
                ? 'bg-amber-500'
                : 'bg-muted-foreground/40'
        )}
      />
      {stateLabels[row.status]}
    </span>
  );
}

function PrimaryQuote({ row, mobile = false }: { row: StationSummary; mobile?: boolean }) {
  const u = row.site;
  const bill = u.billing;
  if (u.primary_enabled === false || !bill) return null;
  const current = formatMultiplierValue(bill.multiplier);
  const group = formatMultiplierValue(bill.group_ratio);
  const outdated = bill.stale || !!bill.error;
  if (bill.balance == null && current == null && group == null) return null;
  return (
    <span
      data-testid={'quote-' + (mobile ? 'mobile-' : '') + u.id}
      className={cn(
        'flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 whitespace-normal text-xs text-muted-foreground [overflow-wrap:anywhere]',
        !mobile && 'max-w-64 pl-1.5'
      )}
    >
      {(u.credential_count ?? 1) > 1 && <span>主 Key</span>}
      {bill.balance != null && (
        <span>
          {outdated ? '上次余额' : '余额'} {formatBillingBalance(bill.balance, bill.currency)}
        </span>
      )}
      {group && (
        <span>
          {outdated ? '上次分组' : '分组'} {group}
        </span>
      )}
      {current && (
        <span>
          {bill.price_source === 'manual' ? '手填采购' : '当前采购'} {current}
        </span>
      )}
    </span>
  );
}

function Compare({
  rows,
  onSelect,
  siteId,
}: {
  rows: StationSummary[];
  onSelect: (id: number) => void;
  siteId: number | null;
}) {
  const rate = (r: StationSummary) =>
    r.rate == null ? '—' : (r.rate * 100).toFixed(1).replace(/\.0$/, '') + '%';
  const price = (r: StationSummary) => formatMultiplierValue(r.latestPrice) ?? '—';
  return (
    <>
      <div className="hidden rounded-lg border lg:block">
        <Table data-testid="comparison-table">
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">上游</TableHead>
              <TableHead>当前状态</TableHead>
              <TableHead>近期尝试</TableHead>
              <TableHead className="text-right">成功率</TableHead>
              <TableHead className="text-right">失败 / 跳过</TableHead>
              <TableHead className="text-right">P95 耗时</TableHead>
              <TableHead className="pr-4 text-right">上次所用倍率</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.site.id} data-state={r.site.id === siteId ? 'selected' : undefined}>
                <TableCell className="pl-3">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onSelect(r.site.id)}
                    aria-pressed={r.site.id === siteId}
                    data-testid={'compare-site-' + r.site.id}
                  >
                    <span className="max-w-44 truncate">{r.site.name}</span>
                    <ChevronRight data-icon="inline-end" />
                  </Button>
                  <PrimaryQuote row={r} />
                </TableCell>
                <TableCell>
                  <StationState row={r} />
                </TableCell>
                <TableCell>
                  <History attempts={r.attempts} />
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">{rate(r)}</TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {r.failure} / {r.skipped}
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">{ms(r.p95)}</TableCell>
                <TableCell
                  className="pr-4 text-right font-mono tabular-nums"
                  title={PRICE_SOURCE_LABELS[r.latestPriceSource ?? 'unknown']}
                >
                  {price(r)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="divide-y rounded-lg border lg:hidden">
        {rows.map((r) => (
          <button
            type="button"
            className={cn(
              'flex w-full min-w-0 flex-col gap-2 p-3 text-left hover:bg-muted/50',
              siteId === r.site.id && 'bg-muted'
            )}
            key={r.site.id}
            onClick={() => onSelect(r.site.id)}
            aria-pressed={siteId === r.site.id}
            data-testid={'compare-mobile-' + r.site.id}
          >
            <span className="flex w-full min-w-0 items-center justify-between gap-2">
              <span className="truncate text-sm font-medium">{r.site.name}</span>
              <span className="flex shrink-0 items-center gap-1">
                <StationState row={r} />
                <ChevronRight className="size-3.5" />
              </span>
            </span>
            <PrimaryQuote row={r} mobile />
            <span className="grid w-full grid-cols-3 gap-1 text-xs text-muted-foreground">
              {['成功率', 'P95 耗时', '上次所用倍率'].map((label, i) => (
                <span key={label} className="flex min-w-0 flex-col gap-1">
                  {label}
                  <span className="font-mono text-foreground tabular-nums [overflow-wrap:anywhere]">
                    {[rate(r), ms(r.p95), price(r)][i]}
                  </span>
                </span>
              ))}
            </span>
            <span className="flex w-full flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <History attempts={r.attempts} />
              <span>
                {r.failure} 失败 · {r.skipped} 跳过
              </span>
            </span>
          </button>
        ))}
      </div>
    </>
  );
}

function TraceSheet({
  initial,
  names,
  onClose,
}: {
  initial: Trace;
  names: Map<number, string>;
  onClose: () => void;
}) {
  const attempts = useRequestChainQuery(initial.id, 15_000);
  const log = useDecisions(initial.group, initial.id);
  const trace =
    requestTraces(attempts.data ?? initial.attempts, log.data ?? initial.decisions.slice().reverse())[0] ??
    initial;
  const events = traceTimeline(trace);
  const reason =
    events.map((e) => e.attempt?.reason).find((code) => code && hints[code]) ??
    events.map((e) => e.decision?.reason).find((code) => code && hints[code]);
  const refresh = () => void Promise.all([log.refetch(), attempts.refetch()]);
  return (
    <Sheet
      open
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
    >
      <SheetContent
        data-testid="diagnosis-sheet"
        className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-lg"
      >
        <SheetHeader className="gap-2 border-b pr-12">
          <SheetTitle>请求路径</SheetTitle>
          <SheetDescription className="[overflow-wrap:anywhere]">
            {trace.model} · {formatUnixTime(trace.time)}
          </SheetDescription>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{outcomes[trace.outcome]}</Badge>
            <Button variant="outline" size="sm" onClick={refresh}>
              <RefreshCw data-icon="inline-start" />
              刷新
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void copyToClipboard(trace.id).then(
                  () => toast.success('已复制请求 ID'),
                  () => toast.error('复制失败，请手动选择请求 ID')
                )
              }
            >
              <Copy data-icon="inline-start" />
              复制 ID
            </Button>
          </div>
          <code className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{trace.id}</code>
        </SheetHeader>
        <div className="flex min-w-0 flex-col gap-4 px-4 pb-6">
          {(attempts.isError || log.isError) && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertTitle>部分明细未加载，请刷新</AlertTitle>
            </Alert>
          )}
          {reason && (
            <Alert>
              <Activity />
              <AlertTitle>排查建议</AlertTitle>
              <AlertDescription>{hints[reason]}</AlertDescription>
            </Alert>
          )}
          <ol className="flex min-w-0 flex-col" data-testid="decision-chain">
            {events.map(({ decision: d, attempt: a }, i) => {
              const id = d?.upstream_id ?? a?.upstream_id ?? 0;
              const skipped = d?.kind === 'skipped';
              const code = skipped ? d.reason : a?.reason;
              const Icon = skipped
                ? SkipForward
                : !a
                  ? CircleDashed
                  : successful(a)
                    ? CircleCheck
                    : CircleAlert;
              const strategy = d?.strategy ?? a?.strategy;
              const multiplier = formatMultiplierValue(d?.multiplier ?? a?.multiplier);
              const alias = d?.actual_model && d.actual_model !== trace.model ? d.actual_model : null;
              return (
                <li key={i} className="flex min-w-0 gap-3">
                  <div className="flex shrink-0 flex-col items-center">
                    <Icon
                      className={cn(
                        'size-4',
                        skipped || !a
                          ? 'text-muted-foreground'
                          : successful(a)
                            ? 'text-emerald-600'
                            : 'text-destructive'
                      )}
                    />
                    {i < events.length - 1 && <div className="my-1 w-px flex-1 bg-border" />}
                  </div>
                  <div className="flex min-w-0 flex-1 flex-col gap-1 pb-5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <strong className="text-sm font-medium text-foreground">
                        {names.get(id) ?? a?.upstream_name ?? '站点 #' + id}
                      </strong>
                      <Badge variant="outline">
                        {d ? (DISPATCH_KIND_LABELS[d.kind] ?? d.kind) : '转发尝试'}
                      </Badge>
                    </div>
                    {alias && (
                      <span>
                        映射到 <code>{alias}</code>
                      </span>
                    )}
                    <span>
                      {[
                        strategy && STRATEGY_LABELS[strategy],
                        d?.credential_id != null
                          ? d.credential_id === 0
                            ? '主密钥'
                            : '凭据 #' + d.credential_id
                          : null,
                        multiplier &&
                          multiplier +
                            ' · ' +
                            (PRICE_SOURCE_LABELS[d?.price_source ?? a?.price_source ?? 'unknown'] ?? '未知'),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    {d && !skipped && d.reason !== strategy && <span>选路依据 · {explain(d.reason)}</span>}
                    <span className={cn(a && !successful(a) && 'text-destructive')}>
                      {a ? 'HTTP ' + a.status + ' · ' + ms(a.elapsed_ms) + ' · ' : ''}
                      {code ? explain(code) : '尚无完成记录'}
                    </span>
                  </div>
                </li>
              );
            })}
          </ol>
          {!trace.decisions.length && (
            <p className="text-xs text-muted-foreground">该请求只有转发记录，未记录候选站的选择过程。</p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function Diagnostics() {
  const [group, setGroup] = useState('all');
  const [model, setModel] = useState('');
  const [order, setOrder] = useState<'attention' | 'latency' | 'success'>('attention');
  const [siteId, setSiteId] = useState<number | null>(null);
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [limit, setLimit] = useState(10);
  const [detail, setDetail] = useState<Trace | null>(null);
  const incidentHeading = useRef<HTMLHeadingElement>(null);
  const groupId = group === 'all' ? null : Number(group);
  const sites = useUpstreamsQuery();
  const groups = useGroupsQuery();
  const routing = useRoutingQuery(groupId);
  const history = useRequestsQuery({ groupId, limit: 200 });
  const logs = useDecisions(groupId);
  const names = useMemo(() => new Map(sites.data?.map((s) => [s.id, s.name])), [sites.data]);
  const models = useMemo(() => {
    const set = new Set<string>();
    for (const u of sites.data ?? []) {
      if (groupId != null && !u.group_ids.includes(groupId)) continue;
      for (const m of resolveUpstreamModels(u)) set.add(m.externalModel);
    }
    for (const a of history.data ?? []) set.add(a.model);
    for (const d of logs.data ?? []) if (d.model) set.add(d.model);
    return [...set].sort();
  }, [sites.data, groupId, history.data, logs.data]);
  const rows = useMemo(
    () =>
      compareStations(
        sites.data ?? [],
        routing.data?.data ?? [],
        history.data ?? [],
        logs.data ?? [],
        groupId,
        model,
        order
      ),
    [sites.data, routing.data, history.data, logs.data, groupId, model, order]
  );
  const sampleCount = rows.reduce((sum, row) => sum + row.attempts.length, 0);
  const current = rows.find((r) => r.site.id === siteId);
  const traces = useMemo(
    () =>
      requestTraces(history.data ?? [], logs.data ?? []).filter(
        (t) =>
          (!model || model === t.model) &&
          (!current ||
            t.attempts.some((a) => a.upstream_id === current.site.id) ||
            t.decisions.some((d) => d.upstream_id === current.site.id)) &&
          (!onlyIssues || t.outcome !== 'success' || t.decisions.some((d) => d.kind === 'skipped'))
      ),
    [history.data, logs.data, model, current, onlyIssues]
  );
  const sources = [groups, sites, history, routing, logs];
  const busy = sources.some((q) => q.isFetching);
  const retry = () => void Promise.all(sources.map((q) => q.refetch()));
  return (
    <section className="flex min-w-0 flex-col gap-4" data-testid="diagnostics-page">
      <div className="grid min-w-0 grid-cols-2 gap-2 sm:flex sm:flex-wrap">
        <div className="min-w-0 sm:w-44">
          <Selector
            testId="compare-group"
            label="筛选分组"
            value={group}
            items={[
              ['all', '全部分组'],
              ...(groups.data ?? []).map((g) => [String(g.id), g.name] as [string, string]),
            ]}
            change={(v) => {
              setGroup(v);
              setSiteId(null);
              setModel('');
              setLimit(10);
            }}
          />
        </div>
        <div className="min-w-0 sm:w-60">
          <Selector
            testId="compare-model"
            label="筛选模型"
            value={model ? 'model:' + model : '*'}
            items={[['*', '全部模型'], ...models.map((m) => ['model:' + m, m] as [string, string])]}
            change={(v) => {
              setModel(v === '*' ? '' : v.slice(6));
              setSiteId(null);
              setLimit(10);
            }}
          />
        </div>
        <div className="min-w-0 sm:w-36">
          <Selector
            testId="compare-order"
            label="对比排序"
            value={order}
            items={[
              ['attention', '异常优先'],
              ['latency', '耗时从低到高'],
              ['success', '成功率优先'],
            ]}
            change={(v) => setOrder(v as typeof order)}
          />
        </div>
        <Button variant="outline" onClick={retry} disabled={busy} className="sm:ml-auto">
          <RefreshCw data-icon="inline-start" className={cn(busy && 'animate-spin')} />
          刷新
        </Button>
      </div>
      {sources.some((q) => q.isError) && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertTitle>部分数据读取失败</AlertTitle>
          <AlertDescription>当前对比可能不完整，请刷新后重试。</AlertDescription>
        </Alert>
      )}
      {sources.some((q) => q.isLoading) ? (
        <Skeleton className="h-56" />
      ) : (
        <>
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle>上游对比</CardTitle>
              <CardDescription>
                当前状态反映可用性。近期 {sampleCount} 次尝试中，成功率排除取消，P95 和倍率取成功记录。
              </CardDescription>
            </CardHeader>
            <CardContent className="flex min-w-0 flex-col gap-3">
              {rows.length === 0 ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>没有匹配的站点</EmptyTitle>
                    <EmptyDescription>调整分组或模型筛选后重试。</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <Compare
                  rows={rows}
                  siteId={current?.site.id ?? null}
                  onSelect={(id) => {
                    setSiteId(id === siteId ? null : id);
                    setLimit(10);
                    if (id !== siteId)
                      requestAnimationFrame(() => {
                        incidentHeading.current?.focus({ preventScroll: true });
                        incidentHeading.current?.scrollIntoView({ block: 'start' });
                      });
                  }}
                />
              )}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span>从左到右 · 最多 16 次</span>
                {['成功', '失败', '取消'].map((v, i) => (
                  <span key={v} className="inline-flex items-center gap-1.5">
                    <i
                      className={cn(
                        'h-3 w-1.5 rounded-xs',
                        ['bg-foreground/75', 'bg-destructive', 'bg-muted-foreground/30'][i]
                      )}
                    />
                    {v}
                  </span>
                ))}
              </div>
            </CardContent>
          </Card>
          <Card className="min-w-0">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2
                  ref={incidentHeading}
                  tabIndex={-1}
                  className="scroll-mt-20 font-heading text-base font-medium outline-none"
                >
                  请求排查
                </h2>
                <Button
                  variant={onlyIssues ? 'default' : 'outline'}
                  size="sm"
                  data-testid="trace-issues"
                  aria-pressed={onlyIssues}
                  onClick={() => {
                    setOnlyIssues(!onlyIssues);
                    setLimit(10);
                  }}
                >
                  <Filter data-icon="inline-start" />
                  只看异常与跳过
                </Button>
              </div>
              {current && (
                <div className="flex flex-col items-start gap-2">
                  <Button
                    variant="secondary"
                    className="max-w-full"
                    size="sm"
                    onClick={() => setSiteId(null)}
                  >
                    <span className="truncate">{current.site.name}</span>
                    <X data-icon="inline-end" />
                  </Button>
                  <CardDescription>
                    {current.affected} / {current.targets} 个分组模型组合异常
                    {current.available !== null ? ' · 最少 ' + current.available + ' 把凭据可用' : ''}
                    {current.reason ? ' · ' + explain(current.reason) : ''}
                  </CardDescription>
                </div>
              )}
              <CardDescription>
                从最近 200 次尝试和 500 条选路事件中匹配到 {traces.length} 笔请求。
              </CardDescription>
            </CardHeader>
            <CardContent className="flex min-w-0 flex-col gap-2">
              {!traces.length ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>暂无匹配的请求</EmptyTitle>
                    <EmptyDescription>仅显示已有请求，查看本页不会调用模型。</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="divide-y rounded-lg border">
                  {traces.slice(0, limit).map((t) => {
                    const path = t.attempts.map(
                      (a) => names.get(a.upstream_id) ?? a.upstream_name ?? '#' + a.upstream_id
                    );
                    return (
                      <button
                        key={t.id}
                        data-testid="diagnosis-trace"
                        type="button"
                        onClick={() => setDetail(t)}
                        className="flex w-full min-w-0 items-center gap-2 p-3 text-left hover:bg-muted/50 sm:gap-4"
                      >
                        <Route className="hidden size-4 shrink-0 text-muted-foreground sm:block" />
                        <span className="flex min-w-0 flex-1 flex-col gap-1">
                          <span className="truncate text-sm font-medium">{t.model}</span>
                          <span className="truncate text-xs text-muted-foreground">
                            {path.join(' → ') || '没有完成的转发尝试'}
                          </span>
                        </span>
                        <span className="flex shrink-0 flex-col items-end gap-1">
                          <Badge variant={t.outcome === 'failed' ? 'destructive' : 'secondary'}>
                            {outcomes[t.outcome]}
                          </Badge>
                          <span className="font-mono text-xs text-muted-foreground">
                            {formatUnixTime(t.time).slice(-8)}
                          </span>
                        </span>
                        <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />
                      </button>
                    );
                  })}
                </div>
              )}
              {traces.length > limit && (
                <Button variant="outline" onClick={() => setLimit(limit + 20)}>
                  显示更多
                </Button>
              )}
            </CardContent>
          </Card>
        </>
      )}
      {detail && (
        <TraceSheet key={detail.id} initial={detail} names={names} onClose={() => setDetail(null)} />
      )}
    </section>
  );
}
