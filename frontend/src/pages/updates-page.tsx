// 职责: 供管理员检查已签名的网关版本、确认安装或回退并核对重启结果。
// 关联文件:
//   frontend/src/api/client.ts
//   frontend/src/router.tsx
//   frontend/src/components/app-shell.tsx
//   src/update.rs
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   信任的更新源和签名公钥仅在运行网关的机器配置。服务切换后重新读取版本确认结果。
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowDownToLine, CircleCheck, History, RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { adminFetch } from '@/api/client';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardTitle, CardDescription, CardHeader } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

type Status = {
  version: string;
  platform: string;
  configured: boolean;
  source_host: string | null;
  previous: string | null;
  supported: boolean;
  switching: boolean;
  result: string | null;
};
type Result = {
  available: boolean;
  release: { version: string; bytes: number; sha256: string; notes: string };
};
type Choice = { action: 'install' | 'rollback'; version: string; sha256: string };
export function UpdatesPage() {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState<Choice | null>(null);
  const [pending, setPending] = useState<{ version: string; started: number } | null>(null);
  const [failure, setFailure] = useState('');
  const status = useQuery({
    queryKey: ['updates'],
    queryFn: () => adminFetch<Status>('/admin/updates'),
    refetchInterval: pending ? 2000 : false,
    retry: false,
    staleTime: 0,
  });
  const check = useMutation({
    mutationFn: () => adminFetch<Result>('/admin/updates/check', { method: 'POST', timeoutMs: 95000 }),
    onMutate: () => setFailure(''),
    onError: (err) => setFailure(err.message),
  });
  const change = useMutation({
    mutationFn: (c: Choice) =>
      adminFetch<{ version: string }>('/admin/updates/' + c.action, {
        method: 'POST',
        timeoutMs: 210000,
        body: { confirm: true, version: c.version, sha256: c.sha256 },
      }),
    onMutate: () => setFailure(''),
    onError: (err) => {
      setFailure(err.message);
      void status.refetch();
    },
    onSuccess: (r) => {
      check.reset();
      setPending({ version: r.version, started: Date.now() });
    },
  });
  const info = status.data;
  useEffect(() => {
    if (!pending) return;
    if (info?.version === pending.version && !info.switching) {
      setPending(null);
      toast.success('网关已切换到 v' + pending.version);
      void qc.invalidateQueries();
      return;
    }
    if (status.dataUpdatedAt > pending.started && info?.result === 'reverted' && !info.switching) {
      setPending(null);
      setFailure('新版启动失败，已恢复到先前版本。');
      return;
    }
    const timeout = window.setTimeout(
      () => {
        setPending(null);
        setFailure('尚未确认目标版本，请刷新查看实际运行版本。');
      },
      Math.max(1, 65000 + pending.started - Date.now())
    );
    return () => window.clearTimeout(timeout);
  }, [info, pending, status.dataUpdatedAt, qc]);
  const busy = !!pending || change.isPending || check.isPending || !!info?.switching;
  const release = check.data?.release;
  return (
    <section data-testid="updates-page" className="flex w-full max-w-3xl flex-col gap-4">
      {failure && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>操作未完成</AlertTitle>
          <AlertDescription>{failure}</AlertDescription>
        </Alert>
      )}
      {status.isPending ? (
        <Skeleton className="h-48" />
      ) : !info ? (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>暂时无法读取网关版本</AlertTitle>
          <AlertDescription>
            <Button size="sm" variant="outline" onClick={() => void status.refetch()}>
              重试
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        <>
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>Rust 网关</CardTitle>
                <Badge variant="secondary">{info.platform}</Badge>
              </div>
              <CardDescription>只更新网关服务程序，管理台由本机前端服务提供。</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="font-mono text-2xl font-semibold" data-testid="updates-version">
                  v{info.version}
                </span>
                <Button
                  data-testid="updates-check"
                  disabled={busy}
                  onClick={async () => {
                    const r = await status.refetch();
                    if (r.isError) setFailure('网关连接中断，请稍后重试。');
                    else if (r.data?.configured) check.mutate();
                    else if (!r.data?.configured) toast.info('尚未读取到有效更新源');
                  }}
                >
                  <RefreshCw className={cn(busy && 'animate-spin')} />
                  {change.isPending
                    ? '正在校验程序'
                    : pending || info.switching
                      ? '等待重启'
                      : check.isPending
                        ? '正在检查'
                        : info.configured
                          ? '检查更新'
                          : '重新读取配置'}
                </Button>
              </div>
              <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {info.configured ? '当前更新源 · ' + info.source_host : '尚未配置更新源'}
              </p>
              {!info.configured && (
                <Alert data-testid="updates-unconfigured">
                  <ShieldCheck />
                  <AlertTitle>先绑定可信的发布源</AlertTitle>
                  <AlertDescription>
                    在网关数据目录添加 update-source.json，填入发布清单的 HTTPS 地址和 Ed25519
                    公钥。保存后点击“重新读取配置”。无需提供任何账号密码。
                  </AlertDescription>
                </Alert>
              )}
              {!info.supported && <p className="text-sm">当前运行方式仅支持检查版本。</p>}
              {info.result === 'reverted' && !pending && (
                <p className="text-sm text-destructive">上次更新未生效，网关已恢复运行。</p>
              )}
            </CardContent>
          </Card>
          {release && (
            <Card data-testid="updates-release">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <CircleCheck className="size-4" />
                  {check.data?.available ? '可更新到 v' + release.version : '当前版本已是最新'}
                </CardTitle>
                <CardDescription>签名已验证 · {(release.bytes / 1048576).toFixed(1)} MiB</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{release.notes}</p>
                <p className="font-mono text-xs break-all text-muted-foreground">
                  SHA-256 · {release.sha256}
                </p>
                {check.data?.available && (
                  <Button
                    disabled={busy || !info.supported}
                    onClick={() =>
                      setConfirm({ action: 'install', version: release.version, sha256: release.sha256 })
                    }
                  >
                    <ArrowDownToLine />
                    安装更新
                  </Button>
                )}
              </CardContent>
            </Card>
          )}
          <Card>
            <CardHeader>
              <CardTitle>版本回退</CardTitle>
              <CardDescription>
                安装前自动备份数据库并保留原程序。回退仅切换程序，保留现有数据。
              </CardDescription>
            </CardHeader>
            <CardContent>
              {info.previous ? (
                <Button
                  disabled={busy || !info.supported}
                  variant="outline"
                  onClick={() => setConfirm({ action: 'rollback', version: info.previous!, sha256: '' })}
                >
                  <History />
                  回退到 v{info.previous}
                </Button>
              ) : (
                <p className="text-sm text-muted-foreground">首次在线更新后可回退。</p>
              )}
            </CardContent>
          </Card>
        </>
      )}
      <AlertDialog
        open={!!confirm}
        onOpenChange={(v) => {
          if (!v) setConfirm(null);
        }}
      >
        <AlertDialogContent className="max-w-[calc(100vw-2rem)]">
          <AlertDialogHeader>
            <AlertDialogTitle>
              确认{confirm?.action === 'rollback' ? '回退' : '安装'} v{confirm?.version}？
            </AlertDialogTitle>
            <AlertDialogDescription>
              网关会短暂停止接收请求，完成切换并检查启动状态。有正在处理的推理请求时会取消操作。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={() => {
                if (confirm) change.mutate(confirm);
              }}
            >
              确认切换
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
