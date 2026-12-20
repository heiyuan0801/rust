// 职责: 展示请求和收入趋势、上游首字延迟与吞吐、重试挽回和失败分类，追踪单次请求的尝试链。
// 关联文件:
//   frontend/src/api/client.ts
//   frontend/src/api/hooks.ts
//   frontend/src/features/insights/data.ts
//   frontend/src/features/insights/controls.tsx
//   src/insights.rs
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   账单按请求统计，耗时和失败按上游尝试统计。无用量或无首字样本时禁止填零。
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowUpRight, RefreshCw, Search } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid } from 'recharts';
import { adminFetch } from '@/api/client';
import { useGroupsQuery, useUpstreamsQuery, useRequestChainQuery, useHealthQuery } from '@/api/hooks';
import { formatAttemptReason, formatDispatchReason, formatUnixTime } from '@/lib/gateway';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
import { Sheet, SheetTitle, SheetHeader, SheetContent, SheetDescription } from '@/components/ui/sheet';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { Picker, Timing } from '@/features/insights/controls';
import {
  causes,
  ms,
  speed,
  totals,
  series,
  percentage,
  usd,
  type Report,
  type Failure,
  type Metrics,
} from '@/features/insights/data';

const windows: [string, string][] = [
  ['1', '最近 1 小时'],
  ['6', '最近 6 小时'],
  ['24', '最近 24 小时'],
  ['168', '最近 7 天'],
  ['720', '最近 30 天'],
];
const count = (n: number) => n.toLocaleString('zh-CN');
const chart = {
  succeeded: { label: '成功', color: 'var(--chart-1)' },
  failed: { label: '失败', color: 'var(--destructive)' },
  tokens: { label: 'Token', color: 'var(--chart-1)' },
  images: { label: '图片', color: 'var(--chart-1)' },
};
function Summary({ data }: { data: Report }) {
  const total = totals(data.buckets);
  const m = data.metrics;
  const [axis, setAxis] = useState('requests');
  const cards = [
    [
      '计费请求',
      count(total.requests),
      '成功 ' +
        count(total.succeeded) +
        ' · 失败 ' +
        count(total.failed) +
        ' · 取消 ' +
        count(total.cancelled),
    ],
    ['首字延迟 TTFT', ms(m.ttft_p50), 'P95 ' + ms(m.ttft_p95) + ' · ' + count(m.ttft_samples) + ' 条样本'],
    ['输出速度 TPS', speed(m.tps_p50), 'P95 ' + speed(m.tps_p95) + ' · ' + count(m.tps_samples) + ' 条样本'],
    [
      '已知采购成本',
      usd(total.cost),
      '毛利 ' + usd(total.profit) + ' · ' + count(total.priced) + ' 笔可核算',
    ],
  ];
  return (
    <>
      <div
        className="grid grid-cols-1 gap-3 min-[370px]:grid-cols-2 xl:grid-cols-4"
        data-testid="insights-summary"
      >
        {cards.map(([label, value, note]) => (
          <Card key={label} className="gap-2 py-4 shadow-none">
            <CardContent className="space-y-2 px-4">
              <p className="text-sm text-muted-foreground">{label}</p>
              <p className="text-xl font-semibold tracking-tight tabular-nums [overflow-wrap:anywhere] sm:text-2xl">
                {value}
              </p>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{note}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      <Card className="min-w-0 gap-3 shadow-none">
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <CardTitle>用量趋势</CardTitle>
            <CardDescription>
              {count(total.tokens)} Token · 图片 {count(total.images)} 张 · 已知销售额 {usd(total.revenue)}
            </CardDescription>
          </div>
          <Tabs value={axis} onValueChange={setAxis}>
            <TabsList>
              <TabsTrigger value="requests">请求</TabsTrigger>
              <TabsTrigger value="tokens">Token</TabsTrigger>
              <TabsTrigger value="images">图片</TabsTrigger>
            </TabsList>
          </Tabs>
        </CardHeader>
        <CardContent className="min-w-0 space-y-3 px-3 sm:px-6">
          {total.requests === 0 ? (
            <div className="flex h-32 items-center justify-center rounded-md border border-dashed text-sm text-muted-foreground">
              所选时段暂无计费请求
            </div>
          ) : (
            <ChartContainer config={chart} className="h-52 w-full min-w-0 sm:h-64">
              <BarChart data={series(data)} margin={{ left: 0, right: 4, top: 5, bottom: 0 }}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="label" tickLine={false} axisLine={false} minTickGap={25} />
                <YAxis
                  tickLine={false}
                  axisLine={false}
                  allowDecimals={false}
                  width={44}
                  tickFormatter={(n) => Intl.NumberFormat('en', { notation: 'compact' }).format(n)}
                />
                <ChartTooltip content={<ChartTooltipContent />} />
                {axis === 'requests' ? (
                  <>
                    <Bar
                      dataKey="succeeded"
                      stackId="total"
                      fill="var(--color-succeeded)"
                      isAnimationActive={false}
                    />
                    <Bar
                      dataKey="failed"
                      stackId="total"
                      fill="var(--color-failed)"
                      isAnimationActive={false}
                    />
                  </>
                ) : (
                  <Bar
                    dataKey={axis}
                    radius={[3, 3, 0, 0]}
                    fill={'var(--color-' + axis + ')'}
                    isAnimationActive={false}
                  />
                )}
              </BarChart>
            </ChartContainer>
          )}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>成本已知 {count(total.known)} 笔</span>
            <span>重试挽回 {count(data.rescued)} 笔</span>
            <span>转发成功率 {percentage(m.success, m.attempts)}</span>
          </div>
        </CardContent>
      </Card>
    </>
  );
}

function Comparison({ items }: { items: { name: string; metrics: Metrics }[] }) {
  if (!items.length)
    return (
      <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
        暂无转发样本
      </p>
    );
  return (
    <div className="divide-y rounded-lg border bg-card">
      {items.map(({ name, metrics: m }) => (
        <div className="grid gap-3 p-4 lg:grid-cols-[minmax(10rem,2fr)_6fr] lg:items-center" key={name}>
          <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{name}</span>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
            {[
              ['尝试 / 成功率', m.attempts + ' / ' + percentage(m.success, m.attempts)],
              ['首字 P50', ms(m.ttft_p50)],
              ['首字 P95', ms(m.ttft_p95)],
              ['TPS 中位数', speed(m.tps_p50)],
              ['总耗时 P95', ms(m.elapsed_p95)],
              ['首字 / 速度样本', m.ttft_samples + ' / ' + m.tps_samples],
            ].map(([k, v]) => (
              <div key={k}>
                <dt className="text-xs text-muted-foreground">{k}</dt>
                <dd className="mt-1 text-sm font-medium tabular-nums">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </div>
  );
}
function FailureSheet({
  failure: f,
  close,
  names,
}: {
  failure: Failure;
  close: () => void;
  names: Map<number, string>;
}) {
  const chain = useRequestChainQuery(f.request_id);
  const [label, advice] = causes[f.category] ?? causes.other;
  return (
    <Sheet
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <SheetContent
        className="overflow-y-auto data-[side=right]:w-full sm:max-w-lg"
        data-testid="failure-details"
      >
        <SheetHeader className="pr-12">
          <SheetTitle>{label}</SheetTitle>
          <SheetDescription className="[overflow-wrap:anywhere]">
            {f.model} · {formatUnixTime(f.at)}
            <br />
            {f.request_id}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-4 px-4 pb-5">
          <Alert>
            <AlertTriangle />
            <AlertTitle>{f.recovered ? '已切换并成功返回' : '排查建议'}</AlertTitle>
            <AlertDescription>{advice}</AlertDescription>
          </Alert>
          <p className="text-sm font-medium">转发顺序</p>
          {chain.isPending ? (
            <Skeleton className="h-20" />
          ) : chain.isError ? (
            <Button variant="outline" onClick={() => void chain.refetch()}>
              重新加载
            </Button>
          ) : !chain.data.length ? (
            <p className="text-sm text-muted-foreground">尝试记录已过保留期</p>
          ) : (
            chain.data
              .slice()
              .sort((a, b) => a.id - b.id)
              .map((a) => (
                <div key={a.id} className="space-y-1.5 rounded-lg border p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                      {names.get(a.upstream_id) ?? '#' + a.upstream_id}
                    </span>
                    <Badge variant={a.reason === 'ok' ? 'secondary' : 'destructive'}>{a.status}</Badge>
                  </div>
                  <p>
                    {formatAttemptReason(a.reason)} · {ms(a.elapsed_ms)}
                  </p>
                  <Timing row={a} />
                </div>
              ))
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
function Failures({ data, names }: { data: Report; names: Map<number, string> }) {
  const [selected, setSelected] = useState<Failure | null>(null);
  const [filter, setFilter] = useState('');
  const rows = data.errors.filter((e) => !filter || filter === e.category);
  return (
    <div className="space-y-4">
      <Card className="shadow-none">
        <CardHeader>
          <CardTitle>按原因排查</CardTitle>
          <CardDescription>
            按失败尝试统计，同一请求可能失败多次。点击分类筛选最近 100 条异常。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {Object.keys(data.causes).length === 0 ? (
            <p className="text-sm text-muted-foreground">当前范围没有失败尝试</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {Object.entries(data.causes)
                .sort((a, b) => b[1] - a[1])
                .map(([id, n]) => (
                  <Button
                    key={id}
                    size="sm"
                    variant={id === filter ? 'default' : 'outline'}
                    aria-pressed={id === filter}
                    onClick={() => setFilter(filter === id ? '' : id)}
                  >
                    {causes[id]?.[0] ?? id} · {n}
                  </Button>
                ))}
            </div>
          )}
          {filter && <p className="text-sm text-muted-foreground">{causes[filter]?.[1]}</p>}
          {data.skipped.length > 0 && (
            <div className="space-y-2 border-t pt-3 text-xs text-muted-foreground">
              <p>调度跳过 · 未发往上游，单独统计</p>
              <div className="flex flex-wrap gap-2">
                {data.skipped.map(([reason, n]) => (
                  <Badge variant="outline" key={reason}>
                    {formatDispatchReason(reason)} · {n}
                  </Badge>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
      {rows.length > 0 && (
        <div className="divide-y rounded-lg border bg-card">
          {rows.map((r, i) => (
            <button
              key={r.request_id + '-' + i}
              type="button"
              data-testid="failure-item"
              onClick={() => setSelected(r)}
              className="flex w-full flex-wrap items-center gap-2 px-4 py-3 text-left text-sm hover:bg-muted/50"
            >
              <span className="min-w-0 flex-1 basis-44">
                <span className="block truncate font-medium">
                  {names.get(r.upstream_id) ?? '#' + r.upstream_id} · {r.model}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {formatUnixTime(r.at)} · {causes[r.category]?.[0]}
                </span>
              </span>
              <Badge variant={r.recovered ? 'secondary' : 'outline'}>
                {r.status} · {r.recovered ? '重试成功' : r.final_state === 'failed' ? '最终失败' : '尝试失败'}
              </Badge>
              <ArrowUpRight className="size-4" />
            </button>
          ))}
        </div>
      )}
      {selected && <FailureSheet failure={selected} close={() => setSelected(null)} names={names} />}
    </div>
  );
}

export function StatisticsPage() {
  const [hours, setHours] = useState('24'),
    [group, setGroup] = useState('all'),
    [site, setSite] = useState('all'),
    [kind, setKind] = useState('all');
  const [draft, setDraft] = useState(''),
    [model, setModel] = useState('');
  const [tab, setTab] = useState(() => (location.hash === '#failures' ? 'failures' : 'sites'));
  const groups = useGroupsQuery(),
    sites = useUpstreamsQuery(),
    health = useHealthQuery();
  const names = new Map(sites.data?.map((u) => [u.id, u.name]));
  const params = new URLSearchParams({ hours });
  if (site !== 'all') params.set('upstream_id', site);
  if (group !== 'all') params.set('group_id', group);
  if (kind !== 'all') params.set('workload', kind);
  if (model) params.set('model', model);
  const query = useQuery({
    queryKey: ['insights', params.toString()],
    queryFn: () => adminFetch<Report>('/admin/insights?' + params),
    refetchInterval: 30000,
    refetchIntervalInBackground: false,
    staleTime: 12000,
    retry: 1,
  });
  const data = query.data;
  return (
    <section className="min-w-0 space-y-4" data-testid="statistics-page">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge variant="outline">
            {health.data?.database === 'postgres'
              ? 'PostgreSQL'
              : health.data?.database === 'sqlite'
                ? 'SQLite'
                : '数据库'}
          </Badge>
          <span className="text-xs text-muted-foreground">
            {data ? formatUnixTime(data.end).slice(-8) : '加载统计'} · 每 30 秒刷新
          </span>
        </div>
        <Button variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
          <RefreshCw className={cn(query.isFetching && 'animate-spin')} />
          刷新
        </Button>
      </header>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-[repeat(4,minmax(0,1fr))_minmax(12rem,1.5fr)]">
        <Picker id="stats-hours" label="时间范围" items={windows} value={hours} onChange={setHours} />
        <Picker
          id="stats-group"
          label="选择分组"
          value={group}
          onChange={(v) => {
            setGroup(v);
            setSite('all');
          }}
          items={[
            ['all', '全部分组'],
            ...(groups.data ?? []).map((g) => [String(g.id), g.name] as [string, string]),
          ]}
        />
        <Picker
          id="stats-site"
          label="选择上游"
          value={site}
          onChange={setSite}
          items={[
            ['all', '全部上游'],
            ...(sites.data ?? [])
              .filter((s) => group === 'all' || s.group_ids.includes(Number(group)))
              .map((g) => [String(g.id), g.name] as [string, string]),
          ]}
        />
        <Picker
          id="stats-kind"
          label="调用类型"
          items={[
            ['all', '全部类型'],
            ['text', '文本及其他'],
            ['image', '图片'],
          ]}
          value={kind}
          onChange={setKind}
        />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setModel(draft.trim());
          }}
          className="col-span-2 flex gap-1 xl:col-span-1"
        >
          <Input
            aria-label="精确模型名"
            placeholder="完整模型名"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              if (!e.target.value) setModel('');
            }}
          />
          <Button size="icon" variant="outline" aria-label="筛选模型">
            <Search />
          </Button>
        </form>
      </div>
      {query.isError && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>统计暂时不可用</AlertTitle>
          <AlertDescription>{query.error.message}</AlertDescription>
        </Alert>
      )}
      {query.isPending && <Skeleton className="h-56" />}
      {data && (
        <>
          <Summary data={data} />
          <Tabs value={tab} onValueChange={setTab} className="min-w-0 gap-3">
            <TabsList className="grid w-full grid-cols-3 sm:w-fit">
              <TabsTrigger value="sites">上游表现</TabsTrigger>
              <TabsTrigger value="models">模型表现</TabsTrigger>
              <TabsTrigger value="failures" data-testid="statistics-failures">
                失败分析
              </TabsTrigger>
            </TabsList>
            <p className="text-xs leading-5 text-muted-foreground">
              账单按最终站点计数，性能按每次转发统计。首字和速度显示成功流的中位数。
              {data.capped ? '仅分析最新 20,000 次尝试。' : ''}最多展示尝试次数前 100 项。
            </p>
            <TabsContent value="sites">
              <Comparison
                items={data.sites.map((s) => ({ name: names.get(s.id) ?? '#' + s.id, metrics: s.metrics }))}
              />
            </TabsContent>
            <TabsContent value="models">
              <Comparison items={data.models} />
            </TabsContent>
            <TabsContent value="failures" data-testid="statistics-failure-panel">
              <Failures data={data} names={names} />
            </TabsContent>
          </Tabs>
        </>
      )}
    </section>
  );
}
