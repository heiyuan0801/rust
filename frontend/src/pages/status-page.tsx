// 职责: 展示不需要登录的分组调度状态、成功率和最近 24 个小时的历史（支持列表模式与单列模式切换）。
// 关联文件:
//   frontend/src/main.tsx
//   frontend/src/components/app-shell.tsx
//   src/status.rs
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   只读汇总接口，不带管理凭据。没有请求或探测的时段必须留空，不能算成功。
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, ArrowUpRight, List, RefreshCw, Rows3, TriangleAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';

const LAYOUT_KEY = 'wg_status_layout_mode';
type LayoutMode = 'list' | 'single';

function readInitialLayout(): LayoutMode {
  try {
    const saved = window.localStorage.getItem(LAYOUT_KEY);
    if (saved === 'list' || saved === 'single') return saved;
  } catch {
    // ignore storage errors
  }
  return 'list';
}

const states = {
  healthy: ['正常', 'bg-emerald-500'],
  partial: ['部分异常', 'bg-amber-500'],
  down: ['不可用', 'bg-red-500'],
  unknown: ['待观测', 'bg-sky-500'],
  empty: ['未接入', 'bg-muted-foreground'],
} as const;
type Group = {
  name: string;
  state: keyof typeof states;
  sites: number;
  ready: number;
  success_rate: number | null;
  latency_ms: number | null;
  last_observed: number | null;
  history: (number | null)[];
};
type Report = { as_of: number; start: number; groups: Group[] };
const time = (s: number) =>
  new Date(s * 1000).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
const stamp = (s: number) =>
  new Date(s * 1000).toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
const formatLatency = (ms: number | null) =>
  ms === null ? '—' : ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms + ' ms';
const color = (rate: number | null) =>
  rate == null ? 'bg-muted' : rate === 100 ? 'bg-emerald-500' : rate === 0 ? 'bg-red-500' : 'bg-amber-500';
const issue = (g: Group) => g.state === 'partial' || g.state === 'down';
const legend = [
  ['全部成功', 100],
  ['部分失败', 50],
  ['全部失败', 0],
  ['无数据', null],
] as const;

function StatusCard({ group: g, start }: { group: Group; start: number }) {
  const [focus, setFocus] = useState<number | null>(null);
  const [label, dot] = states[g.state];
  const desc = (i: number) =>
    stamp(start + i * 3600) + ' 起 · ' + (g.history[i] === null ? '无数据' : '成功率 ' + g.history[i] + '%');
  return (
    <Card className="gap-4 py-5 shadow-none" data-testid="status-group">
      <CardHeader className="flex items-center justify-between gap-3 px-4 sm:px-6">
        <CardTitle className="min-w-0 text-lg [overflow-wrap:anywhere]">{g.name}</CardTitle>
        <Badge variant="outline" className="shrink-0 gap-1.5">
          <span className={cn('size-2 rounded-full', dot)} />
          {label}
        </Badge>
      </CardHeader>
      <CardContent className="space-y-4 px-4 sm:px-6">
        <dl className="grid grid-cols-3 gap-2">
          {[
            ['可调度站点', g.ready + ' / ' + g.sites],
            ['成功率', g.success_rate == null ? '—' : g.success_rate + '%'],
            ['平均耗时', formatLatency(g.latency_ms)],
          ].map(([key, value]) => (
            <div key={key}>
              <dt className="text-xs text-muted-foreground">{key}</dt>
              <dd className="mt-1 font-mono text-sm font-medium tabular-nums sm:text-base">{value}</dd>
            </div>
          ))}
        </dl>
        <div className="space-y-1">
          <div
            className="grid grid-cols-[repeat(24,minmax(0,1fr))] gap-0.5 sm:gap-1"
            aria-label="每小时成功率"
            onMouseLeave={() => setFocus(null)}
          >
            {g.history.map((rate, i) => (
              <button
                type="button"
                key={start + i}
                className={cn(
                  'h-8 rounded-xs outline-offset-2 transition-opacity hover:opacity-75',
                  color(rate),
                  focus === i && 'ring-1 ring-foreground ring-offset-1 ring-offset-background'
                )}
                aria-label={desc(i)}
                onFocus={() => setFocus(i)}
                onBlur={() => setFocus(null)}
                onClick={() => setFocus(i)}
                onMouseEnter={() => setFocus(i)}
              />
            ))}
          </div>
          <div className="flex flex-wrap justify-between text-xs text-muted-foreground" aria-live="polite">
            {focus == null ? (
              <>
                <span>{stamp(start)}</span>
                <span>当前小时</span>
              </>
            ) : (
              <span>{desc(focus)}</span>
            )}
          </div>
        </div>
        <p className="border-t pt-3 text-xs text-muted-foreground">
          {g.state === 'empty'
            ? '暂无已启用的站点和模型'
            : g.last_observed
              ? '最近观测于 ' + stamp(g.last_observed)
              : '本时段暂无请求或探测'}
          {g.state === 'unknown' && ' · 尚未确认当前健康状态'}
        </p>
      </CardContent>
    </Card>
  );
}

function StatusListRow({ group: g, start }: { group: Group; start: number }) {
  const [focus, setFocus] = useState<number | null>(null);
  const [label, dot] = states[g.state];
  const desc = (i: number) =>
    stamp(start + i * 3600) + ' 起 · ' + (g.history[i] === null ? '无数据' : '成功率 ' + g.history[i] + '%');
  return (
    <div className="space-y-2.5 px-4 py-3.5 sm:px-5" data-testid="status-group">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className={cn('size-2.5 shrink-0 rounded-full', dot)} aria-hidden="true" />
          <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{g.name}</span>
          <Badge variant="outline" className="shrink-0 text-[11px] font-normal">
            {label}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs tabular-nums text-muted-foreground">
          <span>
            站点 <strong className="font-medium text-foreground">{g.ready}/{g.sites}</strong>
          </span>
          <span>
            成功率{' '}
            <strong className="font-medium text-foreground">
              {g.success_rate == null ? '—' : g.success_rate + '%'}
            </strong>
          </span>
          <span>
            耗时 <strong className="font-medium text-foreground">{formatLatency(g.latency_ms)}</strong>
          </span>
        </div>
      </div>

      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
        <div
          className="grid min-w-0 flex-1 grid-cols-[repeat(24,minmax(0,1fr))] gap-0.5"
          aria-label="每小时成功率"
          onMouseLeave={() => setFocus(null)}
        >
          {g.history.map((rate, i) => (
            <button
              type="button"
              key={start + i}
              className={cn(
                'h-5 rounded-[2px] outline-offset-1 transition-opacity hover:opacity-75',
                color(rate),
                focus === i && 'ring-1 ring-foreground ring-offset-1 ring-offset-background'
              )}
              aria-label={desc(i)}
              onFocus={() => setFocus(i)}
              onBlur={() => setFocus(null)}
              onClick={() => setFocus(i)}
              onMouseEnter={() => setFocus(i)}
            />
          ))}
        </div>
        <div
          className="shrink-0 text-[11px] text-muted-foreground sm:w-44 sm:text-right"
          aria-live="polite"
        >
          {focus != null
            ? desc(focus)
            : g.state === 'empty'
              ? '暂无已启用站点'
              : g.last_observed
                ? '观测于 ' + time(g.last_observed)
                : '本时段暂无观测'}
        </div>
      </div>
    </div>
  );
}

export function StatusPage() {
  const [filter, setFilter] = useState('all');
  const [layout, setLayout] = useState<LayoutMode>(readInitialLayout);

  const changeLayout = (value: string) => {
    const next: LayoutMode = value === 'single' ? 'single' : 'list';
    setLayout(next);
    try {
      window.localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  const report = useQuery({
    queryKey: ['public', 'groups'],
    queryFn: async ({ signal }) => {
      const r = await fetch('/health/groups', {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (!r.ok) throw new Error('暂时无法获取分组状态');
      return (await r.json()) as Report;
    },
    refetchInterval: 30000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const groups = report.data?.groups ?? [];
  const issues = groups.filter(issue);
  const ready = groups.filter((g) => g.ready > 0).length;
  const rows = filter === 'all' ? groups : issues;
  return (
    <main className="min-h-svh bg-muted/25" data-testid="status-page">
      <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:space-y-8 sm:px-8 sm:py-10">
        <header className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-semibold tracking-tight">
            <Activity className="size-5" />
            PrismGate
          </div>
          <Button variant="ghost" size="sm" asChild>
            <a href="/">
              控制台
              <ArrowUpRight className="size-4" />
            </a>
          </Button>
        </header>
        <section className="space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">分组运行状态</h1>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <span>
              {report.data
                ? ready + ' / ' + groups.length + ' 个分组可调度'
                : report.isError
                  ? '连接中断'
                  : '读取状态中'}{' '}
              · 每 30 秒刷新
            </span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void report.refetch()}
              disabled={report.isFetching}
              aria-label="刷新分组状态"
            >
              <RefreshCw className={cn('size-4', report.isFetching && 'animate-spin')} />
              {report.data ? '更新于 ' + time(report.data.as_of) : '刷新'}
            </Button>
          </div>
        </section>
        {report.isError && (
          <Alert variant="destructive">
            <TriangleAlert />
            <AlertTitle>暂时无法更新</AlertTitle>
            <AlertDescription>
              {report.data ? '下方保留上次结果，可能已过期。' : '请检查网关连接后重试。'}
            </AlertDescription>
          </Alert>
        )}
        {report.isPending ? (
          <Skeleton className="h-56 w-full" />
        ) : (
          report.data && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Tabs value={filter} onValueChange={setFilter}>
                    <TabsList>
                      <TabsTrigger value="all">全部 {groups.length}</TabsTrigger>
                      <TabsTrigger value="issues">异常 {issues.length}</TabsTrigger>
                    </TabsList>
                  </Tabs>
                  <Tabs value={layout} onValueChange={changeLayout}>
                    <TabsList aria-label="视图模式">
                      <TabsTrigger value="list" data-testid="status-layout-list" className="gap-1.5">
                        <List className="size-3.5" />
                        列表
                      </TabsTrigger>
                      <TabsTrigger value="single" data-testid="status-layout-single" className="gap-1.5">
                        <Rows3 className="size-3.5" />
                        单列
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {legend.map(([label, n]) => (
                    <span key={label} className="flex items-center gap-1">
                      <i
                        className={cn('inline-block size-2 rounded-xs border border-foreground/5', color(n))}
                      />
                      {label}
                    </span>
                  ))}
                </div>
              </div>
              {rows.length === 0 ? (
                <Card className="p-10 text-center text-sm text-muted-foreground shadow-none">
                  {filter === 'all' ? '暂无分组' : '当前没有异常分组'}
                </Card>
              ) : layout === 'list' ? (
                <Card
                  className="divide-y overflow-hidden py-0 shadow-none"
                  data-testid="status-view-list"
                >
                  {rows.map((g) => (
                    <StatusListRow key={g.name} group={g} start={report.data.start} />
                  ))}
                </Card>
              ) : (
                <div className="grid min-w-0 grid-cols-1 gap-4" data-testid="status-view-single">
                  {rows.map((g) => (
                    <StatusCard key={g.name} group={g} start={report.data.start} />
                  ))}
                </div>
              )}
              <footer className="text-xs leading-5 text-muted-foreground">
                色条涵盖当前小时和此前 23
                小时。点击可查看各时段成功率。请求重试后只统计最终结果，主动探测单独计入。平均耗时仅统计成功样本。
              </footer>
            </>
          )
        )}
      </div>
    </main>
  );
}
