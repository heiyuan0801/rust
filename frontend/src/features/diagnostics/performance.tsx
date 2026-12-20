// 职责: 在调度页显示管理员可见的请求耗时、实时排队、选路缓存和日志积压。
// 关联文件:
//   frontend/src/pages/logs-page.tsx
//   frontend/src/api/client.ts
//   src/admin.rs
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   页面只读本地指标。近期尝试包含重试，计量账单按完整请求计数。无成功样本时不展示延迟。
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { adminFetch } from '@/api/client';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatUnixTime } from '@/lib/gateway';
import { cn } from '@/lib/utils';

type Runtime = {
  as_of: number;
  active: number;
  waiting: number;
  timeouts: number;
  samples: number;
  succeeded: number;
  p50_ms: number | null;
  p95_ms: number | null;
  cache: { hits: number; misses: number; groups: number };
  audit: {
    queued: number;
    capacity: number;
    written: number;
    dropped: number;
    failed: number;
    uptime_seconds: number;
  };
};
function formatCount(n: number) {
  return n.toLocaleString('zh-CN');
}
function ms(n: number | null) {
  return n === null ? '—' : n < 1000 ? n + ' ms' : (n / 1000).toFixed(2) + ' s';
}
function ratio(n: number, d: number) {
  return d === 0 ? '—' : ((100 * n) / d).toFixed(1) + '%';
}
function Readings({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-3 gap-y-5">
      {rows.map(([label, value]) => (
        <div key={label} className="min-w-0 space-y-1">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="font-mono text-lg font-medium tracking-tight tabular-nums [overflow-wrap:anywhere] sm:text-xl">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function PerformancePanel() {
  const query = useQuery({
    queryKey: ['performance'],
    queryFn: () => adminFetch<Runtime>('/admin/performance'),
    staleTime: 3000,
    refetchInterval: 10000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const data = query.data;
  const log = data?.audit;
  const cache = data?.cache;
  return (
    <section className="space-y-4" data-testid="gateway-performance">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {data && '更新于 ' + formatUnixTime(data.as_of) + ' · '}每 10 秒刷新
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
          data-testid="performance-refresh"
        >
          <RefreshCw className={cn(query.isFetching && 'animate-spin')} />
          刷新
        </Button>
      </div>
      {query.isError && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>无法更新性能数据</AlertTitle>
          <AlertDescription>{data ? '下方保留上次结果。' : '网关未返回指标，请稍后重试。'}</AlertDescription>
        </Alert>
      )}
      {query.isPending && <Skeleton className="h-64 w-full" />}
      {data && cache && log && (
        <>
          {(log.dropped > 0 || log.failed > 0 || log.queued >= log.capacity * 0.75) && (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>请检查日志写入</AlertTitle>
              <AlertDescription>
                日志积压或写入失败可能导致转发记录不完整。请核对磁盘空间和数据库负载，结算记录可在用量页查看。
              </AlertDescription>
            </Alert>
          )}
          <div className="grid min-w-0 gap-4 lg:grid-cols-2">
            <Card data-testid="performance-latency">
              <CardHeader>
                <CardTitle>近期转发</CardTitle>
                <CardDescription>
                  最近 5 分钟最多 2,048 次尝试。包含重试，排除取消。耗时包含上游响应，只统计成功样本。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Readings
                  rows={[
                    ['尝试次数', formatCount(data.samples)],
                    ['成功率', ratio(data.succeeded, data.samples)],
                    ['中位耗时', ms(data.p50_ms)],
                    ['P95 耗时', ms(data.p95_ms)],
                  ]}
                />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>实时负载</CardTitle>
                <CardDescription>
                  显示正在使用的上游名额和等待中的请求。等待超时累计到本次进程退出。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Readings
                  rows={[
                    ['正在转发', formatCount(data.active)],
                    ['正在排队', formatCount(data.waiting)],
                    ['等待超时', formatCount(data.timeouts)],
                    [
                      '已运行',
                      formatCount(Math.floor(log.uptime_seconds / 3600)) +
                        ' 时 ' +
                        Math.floor((log.uptime_seconds % 3600) / 60) +
                        ' 分',
                    ],
                  ]}
                />
              </CardContent>
            </Card>
            <Card data-testid="performance-cache">
              <CardHeader>
                <CardTitle>选路缓存</CardTitle>
                <CardDescription>
                  分组和报价变化后会重新加载。权限、余额限制和可用名额在转发前核对。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Readings
                  rows={[
                    ['命中率', ratio(cache.hits, cache.hits + cache.misses)],
                    ['缓存分组', formatCount(cache.groups)],
                    ['命中次数', formatCount(cache.hits)],
                    ['重新加载', formatCount(cache.misses)],
                  ]}
                />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>日志写入</CardTitle>
                <CardDescription>
                  统计本次启动以来的转发尝试、调度和健康事件。计费记录单独写入。
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <Readings
                  rows={[
                    ['等待写入', formatCount(log.queued) + ' / ' + formatCount(log.capacity)],
                    ['已写入', formatCount(log.written)],
                    ['队列丢弃', formatCount(log.dropped)],
                    ['写入失败', formatCount(log.failed)],
                  ]}
                />
                <div
                  className="h-1.5 overflow-hidden rounded-full bg-muted"
                  role="meter"
                  aria-label="日志队列占用"
                  aria-valuenow={log.queued}
                  aria-valuemin={0}
                  aria-valuemax={log.capacity}
                >
                  <div className="h-full bg-foreground" style={{ width: ratio(log.queued, log.capacity) }} />
                </div>
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </section>
  );
}
