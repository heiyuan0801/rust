// 职责: 管理员手动预览并确认归档，设置按账龄归档策略，分页核对和下载历史快照。
// 关联文件:
//   frontend/src/features/archives/archive.ts
//   frontend/src/features/archives/download.ts
//   frontend/src/api/client.ts
//   frontend/src/components/confirm-dialog.tsx
//   src/archive.rs
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   只有完成预览并经二次确认才提交同一批的摘要，冲突后必须重新预览。下载文件包含明细，不放入查询缓存。
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, CalendarClock, ChevronLeft, ChevronRight, Download, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { adminFetch, GatewayApiError } from '@/api/client';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  type ArchivePage,
  type ArchivePolicy,
  type ArchiveRecord,
  type Preview,
  cutoff,
  amount,
  formatBytes,
  localMinute,
  retentionDays,
} from '@/features/archives/archive';
import { downloadArchive } from '@/features/archives/download';
import { formatUnixTime } from '@/lib/gateway';

const api = '/admin/archives';
const policyKey = ['billing-archive', 'policy'] as const;
const listKey = ['billing-archive', 'list'] as const;
type Confirm = { kind: 'create'; preview: Preview } | { kind: 'policy'; policy: ArchivePolicy };

function ArchiveStats({ record }: { record: Preview }) {
  const values = [
    ['账单', record.rows.toLocaleString('zh-CN') + ' 笔'],
    ['Token', record.total_tokens.toLocaleString('zh-CN')],
    ['采购', amount(record.cost)],
    ['销售', amount(record.revenue)],
    ['毛利', amount(record.profit)],
    ['文件大小', formatBytes(record.bytes)],
  ];
  return (
    <dl className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-3">
      {values.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="mt-1 font-mono text-sm font-medium tabular-nums [overflow-wrap:anywhere]">
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function ErrorNotice({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <Alert variant="destructive">
      <AlertTitle>操作未完成</AlertTitle>
      <AlertDescription>
        {error instanceof GatewayApiError ? error.message : '请检查网关连接后重试。'}
      </AlertDescription>
    </Alert>
  );
}

function today() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return localMinute(date);
}

export function ArchivesPage() {
  const qc = useQueryClient();
  const [time, setTime] = useState(today);
  const [draft, setDraft] = useState<{ enabled: boolean; days: string } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [cursors, setCursors] = useState<number[]>([]);
  const [downloading, setDownloading] = useState<number | null>(null);
  const [verified, setVerified] = useState<number | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const beforeId = cursors.at(-1);
  const settings = useQuery({
    queryKey: policyKey,
    queryFn: ({ signal }) => adminFetch<ArchivePolicy>(api + '/policy', { signal }),
    staleTime: 10000,
    retry: false,
  });
  const history = useQuery({
    queryKey: [...listKey, beforeId ?? null],
    queryFn: ({ signal }) =>
      adminFetch<ArchivePage>(api + '?limit=10' + (beforeId ? '&before_id=' + beforeId : ''), { signal }),
    refetchInterval: !beforeId && settings.data?.enabled ? 60000 : false,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const preview = useMutation({
    mutationFn: (before: number) =>
      adminFetch<Preview>(api + '/preview', { method: 'POST', body: { before } }),
    retry: false,
  });
  const change = useMutation({
    mutationFn: async (c: Confirm) => {
      if (c.kind === 'create') {
        const { before, sha256 } = c.preview;
        const record = await adminFetch<ArchiveRecord>(api, {
          method: 'POST',
          body: { before, sha256, confirm: true },
        });
        return { kind: 'create' as const, record };
      }
      const policy = await adminFetch<ArchivePolicy>(api + '/policy', {
        method: 'PUT',
        body: { ...c.policy, confirm: true },
      });
      return { kind: 'policy' as const, policy };
    },
    retry: false,
    onSuccess: (response) => {
      if (response.kind === 'create') {
        setCursors([]);
        toast.success(
          '已生成归档 #' + response.record.id + (response.record.has_more ? '，可继续预览下一批。' : '。')
        );
      } else {
        qc.setQueryData(policyKey, response.policy);
        setDraft(null);
        toast.success('已保存自动归档设置。');
      }
    },
    onSettled: () => {
      setConfirm(null);
      preview.reset();
      void qc.invalidateQueries({ queryKey: listKey });
      void qc.invalidateQueries({ queryKey: policyKey });
    },
  });
  const cutoffSeconds = cutoff(time);
  const policy = draft ?? {
    enabled: settings.data?.enabled ?? false,
    days: String(settings.data?.retention_days ?? 30),
  };
  const days = policy.enabled ? retentionDays(policy.days) : settings.data?.retention_days;
  const policyChanged =
    settings.data && (policy.enabled !== settings.data.enabled || days !== settings.data.retention_days);
  const busy = change.isPending || preview.isPending;
  const plan = preview.data;
  const rows = history.data?.data ?? [];
  const last = rows.at(-1);
  const startDownload = async (record: ArchiveRecord) => {
    if (controller.current) return;
    const work = new AbortController();
    controller.current = work;
    setDownloading(record.id);
    setVerified(null);
    try {
      await downloadArchive(record, work.signal);
      setVerified(record.id);
      toast.success('SHA-256 校验通过，已开始保存。');
    } catch (err) {
      if (!work.signal.aborted)
        toast.error(
          err instanceof Error && err.name === 'Error' ? err.message : '无法下载文件，请检查网关连接。'
        );
    } finally {
      controller.current = null;
      if (!work.signal.aborted) setDownloading(null);
    }
  };

  return (
    <section className="min-w-0 space-y-4" data-testid="archives-page">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">生成账单快照不会删除原始记录，也不会重复计入用量。</p>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || history.isFetching || settings.isFetching}
          onClick={() => {
            void settings.refetch();
            void history.refetch();
          }}
          data-testid="archives-refresh"
        >
          <RefreshCw />
          刷新
        </Button>
      </div>
      <ErrorNotice error={change.error} />
      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Archive className="size-4" />
              手动归档
            </CardTitle>
            <CardDescription>
              仅归档截止时间之前已结束的账单，跳过仍在处理、有待核实预留或已归档的记录。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="archive-before">截止时间（本地时间，不含该时刻）</Label>
              <div className="flex min-w-0 flex-wrap gap-2">
                <Input
                  id="archive-before"
                  data-testid="archive-before"
                  type="datetime-local"
                  className="block w-full min-w-0 max-w-full sm:w-auto sm:flex-1"
                  step={60}
                  value={time}
                  disabled={busy}
                  aria-invalid={!cutoffSeconds}
                  onChange={(e) => {
                    setTime(e.target.value);
                    preview.reset();
                    change.reset();
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || !cutoffSeconds}
                  data-testid="archive-preview"
                  onClick={() => {
                    if (cutoffSeconds) {
                      change.reset();
                      preview.mutate(cutoffSeconds);
                    }
                  }}
                >
                  {preview.isPending ? '正在预览…' : '预览本批'}
                </Button>
              </div>
              {!cutoffSeconds && (
                <p className="text-xs text-destructive">请选择有效且不晚于当前时间的截止时间。</p>
              )}
            </div>
            <ErrorNotice error={preview.error} />
            {plan && (
              <div className="min-w-0 space-y-3 border-t pt-4" data-testid="archive-preview-result">
                {plan.rows === 0 ? (
                  <p className="text-sm text-muted-foreground">没有符合条件的账单。</p>
                ) : (
                  <>
                    <ArchiveStats record={plan} />
                    <p className="text-xs leading-5 text-muted-foreground">
                      {formatUnixTime(plan.first_at)} 至 {formatUnixTime(plan.last_at)}。 仅汇总已知金额，其中{' '}
                      {plan.priced_rows} 笔可计算毛利。
                    </p>
                    {plan.has_more && (
                      <p className="text-xs" data-testid="archive-more">
                        还有其他账单待归档。生成后可继续预览下一批。
                      </p>
                    )}
                    <Button
                      type="button"
                      disabled={busy}
                      data-testid="archive-create"
                      onClick={() => setConfirm({ kind: 'create', preview: plan })}
                    >
                      生成本批归档
                    </Button>
                  </>
                )}
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              按完成时间从早到晚处理，每批最多 1,000 笔或 4 MiB。
            </p>
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2">
                <CalendarClock className="size-4" />
                自动归档
              </CardTitle>
              {settings.data && (
                <Badge variant="outline">{settings.data.enabled ? '已启用' : '未启用'}</Badge>
              )}
            </div>
            <CardDescription>
              按账单完成后的天数归档。开启后每分钟最多生成一批，关闭后保留已生成的快照。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <ErrorNotice error={settings.error} />
            {settings.isPending ? (
              <Skeleton className="h-24" />
            ) : (
              settings.data && (
                <>
                  <div className="flex items-center justify-between gap-3">
                    <Label htmlFor="archive-enabled">按账龄自动归档</Label>
                    <Switch
                      data-testid="archive-enabled"
                      id="archive-enabled"
                      checked={policy.enabled}
                      disabled={busy}
                      onCheckedChange={(enabled) => {
                        setDraft({ ...policy, enabled });
                        change.reset();
                      }}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="archive-days">超过多少天后归档</Label>
                    <Input
                      id="archive-days"
                      data-testid="archive-days"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={3650}
                      step={1}
                      value={policy.days}
                      disabled={busy || !policy.enabled}
                      aria-invalid={policy.enabled && !days}
                      onChange={(e) => {
                        setDraft({ ...policy, days: e.target.value });
                        change.reset();
                      }}
                    />
                    {policy.enabled && !days && (
                      <p className="text-xs text-destructive">请输入 1 至 3,650 之间的整数。</p>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy || !days || !policyChanged}
                    onClick={() =>
                      days &&
                      setConfirm({
                        kind: 'policy',
                        policy: { enabled: policy.enabled, retention_days: days },
                      })
                    }
                    data-testid="archive-save-policy"
                  >
                    保存设置
                  </Button>
                </>
              )
            )}
          </CardContent>
        </Card>
      </div>
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>归档历史</CardTitle>
          <CardDescription>
            快照在网关内加密保存。下载前自动校验 SHA-256，另存的 NDJSON 文件包含明细，请妥善保管。
          </CardDescription>
        </CardHeader>
        <CardContent className="min-w-0 space-y-4">
          <ErrorNotice error={history.error} />
          {history.isPending ? (
            <Skeleton className="h-40" />
          ) : rows.length === 0 && !history.isError ? (
            <Empty data-testid="archive-empty" className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Archive />
                </EmptyMedia>
                <EmptyTitle>还没有归档</EmptyTitle>
                <EmptyDescription>先选择截止时间，预览后确认生成第一份快照。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="min-w-0 divide-y" data-testid="archive-history">
              {rows.map((r) => (
                <article
                  key={r.id}
                  className="min-w-0 space-y-3 py-4 first:pt-0"
                  data-testid={'archive-item-' + r.id}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <h3 className="font-medium">#{r.id}</h3>
                      <Badge variant="secondary">{r.source === 'scheduled' ? '自动' : '手动'}</Badge>
                      <span className="text-xs text-muted-foreground">{formatUnixTime(r.created_at)}</span>
                      {verified === r.id && <Badge variant="outline">已校验</Badge>}
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid={'archive-download-' + r.id}
                      disabled={downloading !== null}
                      onClick={() => void startDownload(r)}
                    >
                      <Download />
                      {downloading === r.id ? '正在校验…' : '下载 NDJSON'}
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    完成时间 {formatUnixTime(r.first_at)} 至 {formatUnixTime(r.last_at)} · {r.priced_rows}{' '}
                    笔可算毛利
                  </p>
                  <ArchiveStats record={r} />
                  <details className="min-w-0 text-xs text-muted-foreground">
                    <summary className="cursor-pointer">查看 SHA-256 摘要</summary>
                    <code className="mt-2 block select-all break-all">{r.sha256}</code>
                  </details>
                </article>
              ))}
            </div>
          )}
          {(beforeId || history.data?.has_more) && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!beforeId || history.isFetching}
                data-testid="archive-prev"
                onClick={() => setCursors((prev) => prev.slice(0, -1))}
              >
                <ChevronLeft />
                上一页
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!last || !history.data?.has_more || history.isFetching}
                data-testid="archive-next"
                onClick={() => last && setCursors((prev) => [...prev, last.id])}
              >
                下一页
                <ChevronRight />
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
      <ConfirmDialog
        open={!!confirm}
        onOpenChange={(open) => {
          if (!open && !change.isPending) setConfirm(null);
        }}
        isPending={change.isPending}
        title={confirm?.kind === 'policy' ? '确认更改自动归档设置？' : '确认生成账单归档？'}
        description={
          confirm?.kind === 'policy'
            ? confirm.policy.enabled
              ? '系统将自动归档完成时间超过 ' +
                confirm.policy.retention_days +
                ' 天的账单，可能在下一次检查时开始。'
              : '系统将停止自动归档，保留全部已有记录。'
            : '将为 ' +
              formatUnixTime(confirm?.preview.before) +
              ' 之前完成的 ' +
              (confirm?.preview.rows ?? 0) +
              ' 笔账单生成加密快照。原始账单和计费统计保持不变。'
        }
        confirmLabel={confirm?.kind === 'policy' ? '确认保存' : '确认归档'}
        destructive={false}
        testId="archive-confirm-dialog"
        confirmTestId="archive-confirm"
        cancelTestId="archive-cancel"
        onConfirm={() => {
          if (confirm && !change.isPending) change.mutate(confirm);
        }}
      />
    </section>
  );
}
