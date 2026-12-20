// 职责: 采用官方 shadcn/ui Neutral 组件实现转发尝试日志、调度解释日志（GET /admin/dispatch/logs）与只读选路预览（POST /admin/dispatch/preview），并提供请求回放与管理员性能监控。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/hooks/use-mobile.ts
//   frontend/src/features/insights/controls.tsx
//   frontend/src/features/diagnostics/performance.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   选路预览（POST /admin/dispatch/preview）仅做只读候选评估，不发推理请求也不消耗轮询游标；日志与预览均不展示密钥原文或请求正文。

import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Activity, Compass, Copy, GitBranch, RefreshCw, Search } from 'lucide-react';
import {
  useDispatchLogsQuery,
  useDispatchPreviewMutation,
  useGroupsQuery,
  useKeysQuery,
  useSessionQuery,
  useRequestChainQuery,
  useRequestsQuery,
  useUpstreamsQuery,
} from '@/api/hooks';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import {
  Select,
  SelectContent,
  SelectGroup,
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
import { Timing } from '@/features/insights/controls';
import { sources, usd } from '@/features/insights/data';
import { PerformancePanel } from '@/features/diagnostics/performance';
import { useIsMobile } from '@/hooks/use-mobile';
import { copyToClipboard } from '@/lib/clipboard';
import {
  enabledModelNames,
  DISPATCH_KIND_LABELS,
  formatAttemptReason,
  formatDispatchReason,
  formatMultiplierValue,
  formatUnixTime,
  PRICE_SOURCE_LABELS,
  sortAttemptChainChronological,
  STRATEGY_LABELS,
  type AttemptItem,
  type DispatchPreviewResponse,
} from '@/lib/gateway';
import { cn } from '@/lib/utils';

export function LogsPage() {
  const isMobile = useIsMobile();
  const admin = useSessionQuery().data?.role === 'admin';
  type Tab = 'requests' | 'dispatch' | 'preview' | 'performance';
  const [activeTab, setActiveTab] = useState<Tab>(() => window.location.hash === '#performance' ? 'performance' : 'requests');
  useEffect(() => {
    if (activeTab === 'performance' && !admin) setActiveTab('requests');
  }, [activeTab, admin]);
  const groupsQuery = useGroupsQuery(activeTab !== 'performance');
  const upstreamsQuery = useUpstreamsQuery(activeTab !== 'performance');
  const keysQuery = useKeysQuery(activeTab !== 'performance');

  const groups = groupsQuery.data ?? [];
  const upstreams = upstreamsQuery.data ?? [];
  const keys = keysQuery.data ?? [];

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



  // --- Tab 1: Attempt Logs ---
  const [groupFilter, setGroupFilter] = useState('all');
  const [requestIdInput, setRequestIdInput] = useState('');
  const [appliedRequestId, setAppliedRequestId] = useState('');
  const [limit, setLimit] = useState(50);
  const [beforeCursor, setBeforeCursor] = useState<number | null>(null);
  const [accumulated, setAccumulated] = useState<AttemptItem[]>([]);

  const [chainRequestId, setChainRequestId] = useState<string | null>(null);

  const requestsQuery = useRequestsQuery(
    {
      limit,
      groupId: groupFilter !== 'all' ? Number(groupFilter) : null,
      requestId: appliedRequestId || undefined,
      before: beforeCursor,
    },
    activeTab === 'requests'
  );

  const chainQuery = useRequestChainQuery(chainRequestId);
  const chainDispatchQuery = useDispatchLogsQuery(
    { requestId: chainRequestId ?? '', limit: 100 },
    Boolean(chainRequestId)
  );

  useEffect(() => {
    if (!requestsQuery.data) return;
    if (beforeCursor === null) {
      setAccumulated(requestsQuery.data);
    } else {
      setAccumulated((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const merged = [...prev];
        for (const row of requestsQuery.data) {
          if (!seen.has(row.id)) merged.push(row);
        }
        return merged;
      });
    }
  }, [requestsQuery.data, beforeCursor]);

  const hasMore = (requestsQuery.data?.length ?? 0) >= limit;
  const chainItems = useMemo(
    () => sortAttemptChainChronological(chainQuery.data ?? []),
    [chainQuery.data]
  );

  // --- Tab 2: Dispatch Explanation Logs ---
  const [dispatchGroupFilter, setDispatchGroupFilter] = useState('all');
  const [dispatchReqIdInput, setDispatchReqIdInput] = useState('');
  const [appliedDispatchReqId, setAppliedDispatchReqId] = useState('');
  const [dispatchLimit, setDispatchLimit] = useState(100);

  const dispatchLogsQuery = useDispatchLogsQuery(
    {
      groupId: dispatchGroupFilter !== 'all' ? Number(dispatchGroupFilter) : null,
      requestId: appliedDispatchReqId || undefined,
      limit: dispatchLimit,
    },
    activeTab === 'dispatch'
  );

  // --- Tab 3: Read-only Dispatch Preview ---
  const [previewGroupId, setPreviewGroupId] = useState('');
  const [previewModel, setPreviewModel] = useState('');
  const [previewKeyId, setPreviewKeyId] = useState('none');
  const [previewResult, setPreviewResult] = useState<DispatchPreviewResponse | null>(null);
  const dispatchPreview = useDispatchPreviewMutation();

  useEffect(() => {
    if (!previewGroupId && groups.length > 0) {
      setPreviewGroupId(String(groups[0].id));
    }
  }, [groups, previewGroupId]);

  const previewCatalogModels = useMemo(() => {
    if (activeTab !== 'preview' || !previewGroupId) return [];
    return [...enabledModelNames(upstreams, Number(previewGroupId))].sort((a, b) => a.localeCompare(b));
  }, [activeTab, upstreams, previewGroupId]);

  const previewGroupKeys = useMemo(
    () => keys.filter((k) => String(k.group_id) === previewGroupId),
    [keys, previewGroupId]
  );

  const handleApplyFilters = () => {
    setBeforeCursor(null);
    setAppliedRequestId(requestIdInput.trim());
  };

  const handleRefresh = () => {
    if (activeTab === 'requests') {
      setBeforeCursor(null);
      void requestsQuery.refetch();
    } else if (activeTab === 'dispatch') {
      void dispatchLogsQuery.refetch();
    }
  };

  const handleLoadMore = () => {
    if (accumulated.length === 0) return;
    setBeforeCursor(accumulated[accumulated.length - 1].id);
  };

  const handleCopyRequestId = async (id: string) => {
    try {
      await copyToClipboard(id);
      toast.success('已复制 Request ID');
    } catch {
      toast.error('复制失败');
    }
  };

  const handleRunPreview = async (e: React.FormEvent) => {
    e.preventDefault();
    const gid = Number(previewGroupId);
    const model = previewModel.trim();
    if (!Number.isInteger(gid) || gid <= 0 || !model) {
      toast.error('请选择分组并填写模型名称');
      return;
    }
    try {
      const res = await dispatchPreview.mutateAsync({
        group_id: gid,
        model,
        ...(previewKeyId !== 'none' ? { key_id: Number(previewKeyId) } : {}),
      });
      setPreviewResult(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '选路预览失败');
    }
  };

  return (
    <div className="space-y-3 sm:space-y-4" data-testid="logs-page">
      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as Tab)}
        className="space-y-3 sm:space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList className={cn('grid w-full sm:inline-flex sm:w-auto',admin?'grid-cols-4 max-[390px]:h-auto max-[390px]:grid-cols-2':'grid-cols-3')}>
            <TabsTrigger value="requests" className="min-w-0 px-2 text-xs sm:px-3" data-testid="logs-tab-requests">
              <span className="truncate">转发尝试</span>
            </TabsTrigger>
            <TabsTrigger value="dispatch" className="min-w-0 px-2 text-xs sm:px-3" data-testid="logs-tab-dispatch">
              <span className="truncate">调度解释</span>
            </TabsTrigger>
            <TabsTrigger value="preview" className="min-w-0 px-2 text-xs sm:px-3" data-testid="logs-tab-preview">
              <span className="truncate">选路预览</span>
            </TabsTrigger>
            {admin && <TabsTrigger value="performance" className="min-w-0 px-2 text-xs sm:px-3" data-testid="logs-tab-performance">
              运行性能
            </TabsTrigger>}
          </TabsList>

          {activeTab !== 'preview' && activeTab !== 'performance' && (
            <Button
              variant="outline"
              size="sm"
              disabled={requestsQuery.isFetching || dispatchLogsQuery.isFetching}
              onClick={handleRefresh}
              data-testid="logs-refresh-btn"
            >
              <RefreshCw
                className={cn(
                  'size-3.5',
                  (requestsQuery.isFetching || dispatchLogsQuery.isFetching) && 'animate-spin'
                )}
              />
              刷新
            </Button>
          )}
        </div>

        {admin && <TabsContent value="performance" className="mt-0"><PerformancePanel/></TabsContent>}
        {/* TAB 1: ATTEMPT LOGS */}
        <TabsContent value="requests" className="mt-0 space-y-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <InputGroup className="flex-1 bg-background">
              <InputGroupAddon align="inline-start">
                <Search className="size-4" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                value={requestIdInput}
                onChange={(e) => setRequestIdInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleApplyFilters();
                }}
                placeholder="按 Request ID 查询…"
                data-testid="logs-request-id-input"
                className="font-mono text-xs"
              />
            </InputGroup>

            <div className="grid grid-cols-3 gap-2 sm:flex sm:shrink-0 sm:items-center">
              <Select
                value={groupFilter}
                onValueChange={(v) => {
                  setBeforeCursor(null);
                  setGroupFilter(v);
                }}
              >
                <SelectTrigger size="sm" className="w-full bg-background sm:w-36" data-testid="logs-group-filter">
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
                value={String(limit)}
                onValueChange={(v) => {
                  setBeforeCursor(null);
                  setLimit(Number(v));
                }}
              >
                <SelectTrigger size="sm" className="w-full bg-background sm:w-28" data-testid="logs-limit-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="50">50 条</SelectItem>
                  <SelectItem value="100">100 条</SelectItem>
                  <SelectItem value="200">200 条</SelectItem>
                </SelectContent>
              </Select>

              <Button size="sm" onClick={handleApplyFilters} data-testid="logs-query-btn">
                查询
              </Button>
            </div>
          </div>

          {requestsQuery.isLoading && accumulated.length === 0 ? (
            <div className="space-y-2 rounded-lg border bg-card p-4">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : requestsQuery.isError ? (
            <Alert variant="destructive">
              <AlertDescription>{requestsQuery.error.message}</AlertDescription>
            </Alert>
          ) : accumulated.length === 0 ? (
            <Empty className="border bg-card py-12" data-testid="logs-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Activity className="size-4" />
                </EmptyMedia>
                <EmptyTitle>暂无转发日志</EmptyTitle>
                <EmptyDescription>客户端通过下游密钥发起请求后，转发与重试记录将显示于此。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="overflow-hidden rounded-lg border bg-card">
              {!isMobile ? (
                <Table data-testid="logs-table">
                  <TableHeader className="bg-muted/50">
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="pl-4">时间</TableHead>
                      <TableHead>模型</TableHead>
                      <TableHead>分组 / 上游</TableHead>
                      <TableHead>策略与倍率</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead className="text-right">耗时</TableHead>
                      <TableHead className="pr-4 text-right">尝试链</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {accumulated.map((row) => {
                      const ok = row.status >= 200 && row.status < 300 && row.reason === 'ok';
                      const mult = formatMultiplierValue(row.multiplier);
                      return (
                        <TableRow key={row.id} data-testid={`log-row-${row.id}`}>
                          <TableCell className="pl-4 font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                            {formatUnixTime(row.created_at)}
                          </TableCell>
                          <TableCell>
                            <div className="font-mono text-xs font-medium text-foreground">{row.model}</div>
                            <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                              <span>{row.endpoint}</span>
                              {row.stream && <span>· 流式</span>}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1.5 text-sm">
                              <Badge variant="secondary" className="font-normal">
                                {row.group_name ?? `#${row.group_id}`}
                              </Badge>
                              <span className="font-medium text-foreground">
                                {row.upstream_name ?? `上游 #${row.upstream_id}`}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="text-xs">
                            <div>{row.strategy ? (STRATEGY_LABELS[row.strategy] ?? row.strategy) : '—'}</div>
                            <div className="font-mono text-muted-foreground tabular-nums">
                              {mult ?? '未知'}
                              {row.price_source
                                ? ` · ${PRICE_SOURCE_LABELS[row.price_source] ?? row.price_source}`
                                : ''}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-1.5 text-xs">
                              <span
                                className={cn(
                                  'size-2 shrink-0 rounded-full',
                                  ok ? 'bg-emerald-500' : 'bg-destructive'
                                )}
                              />
                              <span className="font-mono tabular-nums">{row.status}</span>
                              <span className="text-muted-foreground">{formatAttemptReason(row.reason)}</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs whitespace-nowrap tabular-nums">
                            {row.elapsed_ms}ms
                            <Timing row={row}/>
                          </TableCell>
                          <TableCell className="pr-4 text-right">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                variant="outline"
                                size="xs"
                                onClick={() => setChainRequestId(row.request_id)}
                                data-testid={`log-chain-btn-${row.id}`}
                                className="font-mono"
                              >
                                <GitBranch className="size-3" />
                                <span className="max-w-20 truncate">{row.request_id}</span>
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label="复制 Request ID"
                                onClick={() => handleCopyRequestId(row.request_id)}
                              >
                                <Copy className="size-3" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              ) : (
                <div className="divide-y divide-border">
                  {accumulated.map((row) => {
                    const ok = row.status >= 200 && row.status < 300 && row.reason === 'ok';
                    const mult = formatMultiplierValue(row.multiplier);
                    return (
                      <div key={row.id} data-testid={`log-card-${row.id}`} className="space-y-1.5 px-3 py-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={cn('size-2 shrink-0 rounded-full', ok ? 'bg-emerald-500' : 'bg-destructive')}
                            />
                            <span className="truncate font-mono font-medium text-foreground">{row.model}</span>
                          </span>
                          <span className="shrink-0 font-mono text-foreground tabular-nums">
                            {row.status} · {row.elapsed_ms}ms
                          </span>
                        </div>
                        <Timing row={row}/>
                        <div className="flex flex-wrap items-center justify-between gap-1 text-muted-foreground">
                          <span className="truncate">
                            {row.group_name ?? `#${row.group_id}`} · {row.upstream_name ?? `#${row.upstream_id}`}
                          </span>
                          <span className="font-mono tabular-nums">{mult ?? '未知'}</span>
                        </div>
                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {formatUnixTime(row.created_at)}
                          </span>
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => setChainRequestId(row.request_id)}
                            data-testid={`log-chain-btn-${row.id}`}
                          >
                            <GitBranch className="size-3" />
                            尝试链
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {hasMore && (
                <div className="flex justify-end border-t px-4 py-2.5">
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={requestsQuery.isFetching}
                    onClick={handleLoadMore}
                    data-testid="logs-load-more-btn"
                  >
                    {requestsQuery.isFetching ? '加载中…' : '加载更早记录'}
                  </Button>
                </div>
              )}
            </div>
          )}
        </TabsContent>

        {/* TAB 2: DISPATCH EXPLANATION LOGS */}
        <TabsContent value="dispatch" className="mt-0 space-y-3" data-testid="dispatch-logs-panel">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <InputGroup className="flex-1 bg-background">
              <InputGroupAddon align="inline-start">
                <Search className="size-4" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                value={dispatchReqIdInput}
                onChange={(e) => setDispatchReqIdInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') setAppliedDispatchReqId(dispatchReqIdInput.trim());
                }}
                placeholder="按 Request ID 关联筛选调度决策…"
                data-testid="dispatch-logs-request-id-input"
                className="font-mono text-xs"
              />
            </InputGroup>

            <div className="grid grid-cols-3 gap-2 sm:flex sm:shrink-0 sm:items-center">
              <Select value={dispatchGroupFilter} onValueChange={setDispatchGroupFilter}>
                <SelectTrigger size="sm" className="w-full bg-background sm:w-36" data-testid="dispatch-logs-group-filter">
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

              <Select value={String(dispatchLimit)} onValueChange={(v) => setDispatchLimit(Number(v))}>
                <SelectTrigger size="sm" className="w-full bg-background sm:w-28">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="100">100 条</SelectItem>
                  <SelectItem value="200">200 条</SelectItem>
                  <SelectItem value="500">500 条</SelectItem>
                </SelectContent>
              </Select>

              <Button
                size="sm"
                onClick={() => setAppliedDispatchReqId(dispatchReqIdInput.trim())}
                data-testid="dispatch-logs-query-btn"
              >
                查询
              </Button>
            </div>
          </div>

          {dispatchLogsQuery.isLoading ? (
            <div className="space-y-2 rounded-lg border bg-card p-4">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : dispatchLogsQuery.isError ? (
            <Alert variant="destructive">
              <AlertDescription>{dispatchLogsQuery.error.message}</AlertDescription>
            </Alert>
          ) : (dispatchLogsQuery.data?.length ?? 0) === 0 ? (
            <Empty className="border bg-card py-12" data-testid="dispatch-logs-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Compass className="size-4" />
                </EmptyMedia>
                <EmptyTitle>暂无调度解释记录</EmptyTitle>
                <EmptyDescription>发生转发、重试或候选跳过时，此处按 request_id 记录选路原因与评分。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="overflow-hidden rounded-lg border bg-card">
              <div className="divide-y divide-border">
                {(dispatchLogsQuery.data ?? []).map((item, idx) => {
                  const mult = formatMultiplierValue(item.multiplier);
                  const upName = upstreamNameMap.get(item.upstream_id) ?? `上游 #${item.upstream_id}`;
                  const grpName =
                    typeof item.group_id === 'number'
                      ? groupNameMap.get(item.group_id) ?? `#${item.group_id}`
                      : '';
                  return (
                    <div
                      key={item.id ?? `${item.request_id}-${idx}`}
                      data-testid={`dispatch-log-row-${idx}`}
                      className="space-y-1 px-4 py-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={item.kind === 'skipped' ? 'outline' : item.kind === 'retry' ? 'secondary' : 'default'}
                            className="text-[10px] font-normal"
                          >
                            {DISPATCH_KIND_LABELS[item.kind] ?? item.kind}
                          </Badge>
                          {grpName && (
                            <Badge variant="secondary" className="text-[10px] font-normal">
                              {grpName}
                            </Badge>
                          )}
                          <span className="font-medium text-foreground">{upName}</span>
                          {typeof item.credential_id === 'number' && (
                            <span className="font-mono text-muted-foreground">
                              {item.credential_id === 0 ? '主Key' : `Key#${item.credential_id}`}
                            </span>
                          )}
                          {item.model && (
                            <code className="font-mono text-foreground">
                              {item.model}
                              {item.actual_model && item.actual_model !== item.model ? ` → ${item.actual_model}` : ''}
                            </code>
                          )}
                        </div>
                        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                          {formatUnixTime(item.created_at)}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                          <span>原因：{formatDispatchReason(item.reason)}</span>
                          {item.strategy && <span>策略：{STRATEGY_LABELS[item.strategy] ?? item.strategy}</span>}
                          <span className="font-mono tabular-nums">倍率：{mult ?? '未知'}</span>
                          {item.workload==='image'&&<Badge variant="secondary">图片</Badge>}
                          {item.cost_source&&<span>{sources[item.cost_source]} · 预估 {usd(item.estimated_cost_nanos)}</span>}
                          {item.strategy!=='lowest_cost' && typeof item.score === 'number' && (
                            <span className="font-mono tabular-nums">分值：{item.score.toFixed(3)}</span>
                          )}
                        </div>
                        {item.request_id && (
                          <Button
                            variant="outline"
                            size="xs"
                            className="h-6 font-mono text-[11px]"
                            onClick={() => setChainRequestId(item.request_id ?? null)}
                          >
                            <GitBranch className="size-3" />
                            <span className="max-w-24 truncate">{item.request_id}</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </TabsContent>

        {/* TAB 3: READ-ONLY DISPATCH PREVIEW */}
        <TabsContent value="preview" className="mt-0 space-y-4" data-testid="dispatch-preview-panel">
          <Card>
            <CardHeader>
              <CardTitle>只读选路预览</CardTitle>
              <CardDescription>
                模拟指定分组、模型与可选下游密钥的候选排序与跳过原因；不发推理请求、不消耗轮询游标。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleRunPreview} noValidate data-testid="dispatch-preview-form">
                <FieldGroup>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Field>
                      <FieldLabel htmlFor="prev-group">目标分组 *</FieldLabel>
                      <Select value={previewGroupId} onValueChange={setPreviewGroupId}>
                        <SelectTrigger id="prev-group" className="w-full" data-testid="dispatch-preview-group-select">
                          <SelectValue placeholder="选择分组" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {groups.map((g) => (
                              <SelectItem key={g.id} value={String(g.id)}>
                                {g.name}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>

                    <Field>
                      <FieldLabel htmlFor="prev-model">外部模型名 *</FieldLabel>
                      <Input
                        id="prev-model"
                        value={previewModel}
                        onChange={(e) => setPreviewModel(e.target.value)}
                        placeholder={previewCatalogModels[0] || '例如：gpt-4o-mini'}
                        className="font-mono text-xs"
                        data-testid="dispatch-preview-model-input"
                      />
                    </Field>

                    <Field>
                      <FieldLabel htmlFor="prev-key">下游密钥（可选）</FieldLabel>
                      <Select value={previewKeyId} onValueChange={setPreviewKeyId}>
                        <SelectTrigger id="prev-key" className="w-full" data-testid="dispatch-preview-key-select">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            <SelectItem value="none">不指定（仅看组内候选）</SelectItem>
                            {previewGroupKeys.map((k) => (
                              <SelectItem key={k.id} value={String(k.id)}>
                                {k.name}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>
                  </div>

                  {previewCatalogModels.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-muted-foreground">快速填入：</span>
                      {previewCatalogModels.slice(0, 8).map((m) => (
                        <Button
                          key={m}
                          type="button"
                          variant="outline"
                          size="xs"
                          className="font-mono text-[11px]"
                          onClick={() => setPreviewModel(m)}
                        >
                          {m}
                        </Button>
                      ))}
                    </div>
                  )}

                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      disabled={dispatchPreview.isPending || !previewGroupId || !previewModel.trim()}
                      data-testid="dispatch-preview-submit-btn"
                    >
                      <Compass className="size-4" />
                      {dispatchPreview.isPending ? '计算中…' : '预览选路顺序'}
                    </Button>
                  </div>
                </FieldGroup>
              </form>
            </CardContent>
          </Card>

          {previewResult && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-testid="dispatch-preview-result">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    可用候选（{previewResult.data.length}）
                  </CardTitle>
                  <CardDescription className="text-xs">
                    最多尝试 {previewResult.max_attempts ?? '—'} 次 · 默认按 1,000 输入、1,024 输出 Token 试算
                  </CardDescription>
                </CardHeader>
                <CardContent className="px-0 sm:px-6">
                  {previewResult.data.length === 0 ? (
                    <p className="px-6 py-4 text-center text-xs text-muted-foreground sm:px-0">无可用候选上游。</p>
                  ) : (
                    <ol className="divide-y divide-border border-y sm:rounded-lg sm:border">
                      {previewResult.data.map((cand, idx) => (
                        <li key={`cand-${idx}`} className="space-y-1 px-3.5 py-2.5 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">
                              #{idx + 1} {upstreamNameMap.get(cand.upstream_id) ?? `上游 #${cand.upstream_id}`}
                              {typeof cand.credential_id === 'number'
                                ? ` (${cand.credential_id === 0 ? '主Key' : `Key#${cand.credential_id}`})`
                                : ''}
                            </span>
                            <span className="font-mono text-muted-foreground tabular-nums">
                              {formatMultiplierValue(cand.multiplier) ?? '未知倍率'}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-x-3 text-[11px] text-muted-foreground">
                            {cand.actual_model && <span className="font-mono">真实模型：{cand.actual_model}</span>}
                            {cand.cost_source&&<span>{sources[cand.cost_source]} · 预估 {usd(cand.estimated_cost_nanos)}</span>}
                            {cand.strategy!=='lowest_cost' && typeof cand.score === 'number' && (
                              <span className="font-mono tabular-nums">分值：{cand.score.toFixed(3)}</span>
                            )}
                            {cand.reason && <span>说明：{formatDispatchReason(cand.reason)}</span>}
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    被跳过候选（{previewResult.skipped.length}）
                  </CardTitle>
                  <CardDescription className="text-xs">余额、熔断、限流、禁用或密钥权限过滤明细</CardDescription>
                </CardHeader>
                <CardContent className="px-0 sm:px-6">
                  {previewResult.skipped.length === 0 ? (
                    <p className="px-6 py-4 text-center text-xs text-muted-foreground sm:px-0">无被跳过候选。</p>
                  ) : (
                    <ul className="divide-y divide-border border-y sm:rounded-lg sm:border">
                      {previewResult.skipped.map((sk, idx) => (
                        <li key={`skip-${idx}`} className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                          <span className="font-medium text-foreground">
                            {upstreamNameMap.get(sk.upstream_id) ?? `上游 #${sk.upstream_id}`}
                            {typeof sk.credential_id === 'number'
                              ? ` (${sk.credential_id === 0 ? '主Key' : `Key#${sk.credential_id}`})`
                              : ''}
                          </span>
                          <Badge variant="outline" className="text-[10px] font-normal text-destructive">
                            {formatDispatchReason(sk.reason)}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            </div>
          )}
        </TabsContent>
      </Tabs>

      {/* Attempt Chain + Correlated Dispatch Explanation Dialog */}
      <Dialog open={Boolean(chainRequestId)} onOpenChange={(open) => !open && setChainRequestId(null)}>
        <DialogContent
          data-testid="log-chain-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-xl"
        >
          <DialogHeader>
            <DialogTitle>请求尝试链与调度解释</DialogTitle>
            <DialogDescription className="font-mono text-xs [overflow-wrap:anywhere]">
              {chainRequestId}
            </DialogDescription>
          </DialogHeader>

          {chainQuery.isLoading ? (
            <div className="space-y-2 py-4">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : chainQuery.isError ? (
            <div className="py-6 text-center text-xs text-destructive">{chainQuery.error.message}</div>
          ) : (
            <div className="space-y-4" data-testid="log-chain-list">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>共 {chainItems.length} 次上游尝试</span>
                {chainRequestId && (
                  <Button variant="outline" size="xs" onClick={() => handleCopyRequestId(chainRequestId)}>
                    <Copy className="size-3" />
                    复制 ID
                  </Button>
                )}
              </div>

              {chainItems.length > 0 && (
                <ol className="divide-y divide-border rounded-lg border">
                  {chainItems.map((step, index) => {
                    const ok = step.status >= 200 && step.status < 300 && step.reason === 'ok';
                    const mult = formatMultiplierValue(step.multiplier);
                    return (
                      <li
                        key={step.id}
                        data-testid={`log-chain-step-${index + 1}`}
                        className="space-y-1 px-3.5 py-2.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-muted-foreground">#{index + 1}</span>
                            <span className="font-medium text-foreground">
                              {step.upstream_name ?? `上游 #${step.upstream_id}`}
                            </span>
                          </div>
                          <Badge variant={ok ? 'secondary' : 'destructive'} className="font-mono text-[10px]">
                            {step.status} · {formatAttemptReason(step.reason)}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                          <span>{step.model}</span>
                          <span>{mult ?? '未知倍率'}</span>
                          <span>{step.elapsed_ms}ms</span>
                          <Timing row={step}/>
                          <span>{step.stream ? '流式' : '非流式'}</span>
                          <span>{formatUnixTime(step.created_at)}</span>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}

              {(chainDispatchQuery.data?.length ?? 0) > 0 && (
                <div className="space-y-1.5" data-testid="log-chain-dispatch-decisions">
                  <div className="text-xs font-medium text-muted-foreground">
                    关联调度决策（{chainDispatchQuery.data?.length ?? 0}）
                  </div>
                  <ul className="divide-y divide-border rounded-lg border">
                    {(chainDispatchQuery.data ?? []).map((d, idx) => (
                      <li key={`cd-${idx}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="text-[10px] font-normal">
                            {DISPATCH_KIND_LABELS[d.kind] ?? d.kind}
                          </Badge>
                          <span className="font-medium text-foreground">
                            {upstreamNameMap.get(d.upstream_id) ?? `上游 #${d.upstream_id}`}
                          </span>
                          <span className="text-muted-foreground">{formatDispatchReason(d.reason)}</span>
                        </div>
                        {typeof d.score === 'number' && (
                          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                            score {d.score.toFixed(3)}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
