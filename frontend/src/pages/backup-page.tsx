// 职责: 实现运维日报概览、告警事件列表、Webhook/Telegram/SMTP/WebDAV 通知与备份通道管理及加密配置导出、一次性下载与恢复导入页。
// 关联文件:
//   frontend/src/features/management/types.ts
//   frontend/src/features/management/helpers.ts
//   frontend/src/features/management/hooks.ts
//   frontend/src/components/confirm-dialog.tsx
// 注意事项:
//   所有外部通知、测试投递、WebDAV 传输、配置导出/导入均需明确二次确认并传 confirm:true；
//   所有通道凭据与一次性下载密码严禁持久化、严禁进 React Query 缓存/URL/日志/toast，提交或关闭弹窗立即清空。

import { useMemo, useState, type ChangeEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle,
  BellRing,
  CloudDownload,
  CloudUpload,
  Download,
  FileArchive,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useIsMobile } from '@/hooks/use-mobile';
import { formatUnixTime } from '@/lib/gateway';
import { cn } from '@/lib/utils';
import {
  BACKUP_ARCHIVE_MAX_BYTES,
  buildCreateChannelPayload,
  buildOneTimeDownloadPayload,
  buildToggleChannelPayload,
  formatCompactTokens,
  formatIntegerNullable,
  formatRewardAmount,
  formatUsdNullable,
  nanosToDollars,
  OPS_CHANNEL_KIND_LABELS,
  OPS_CHANNEL_KINDS,
  OPS_EVENT_KIND_LABELS,
  parseBackupArchiveJson,
} from '@/features/management/helpers';
import {
  createOpsChannelOnce,
  managementQueryKeys,
  oneTimeWebdavDownloadOnce,
  useDeleteOpsChannelMutation,
  useDownloadChannelBackupMutation,
  useExportBackupMutation,
  useImportBackupMutation,
  useOpsChannelsQuery,
  useOpsEventsQuery,
  useOpsSummaryQuery,
  useTestOpsChannelMutation,
  useToggleOpsChannelMutation,
  useUploadBackupMutation,
} from '@/features/management/hooks';
import type {
  BackupArchive,
  CreateOpsChannelPayload,
  OneTimeDownloadPayload,
  OpsChannel,
  OpsChannelKind,
} from '@/features/management/types';

type BackupTab = 'overview' | 'channels' | 'backup';

type PendingConfirmAction =
  | { kind: 'create_channel'; payload: CreateOpsChannelPayload; secrets: string[] }
  | { kind: 'toggle_channel'; channel: OpsChannel; nextEnabled: boolean; nextAutoUpload: boolean }
  | { kind: 'delete_channel'; channel: OpsChannel }
  | { kind: 'test_channel'; channel: OpsChannel }
  | { kind: 'upload_backup'; channel: OpsChannel }
  | { kind: 'download_channel_backup'; channel: OpsChannel }
  | { kind: 'export_backup' }
  | { kind: 'one_time_download'; payload: OneTimeDownloadPayload; secrets: string[] }
  | { kind: 'import_backup'; archive: BackupArchive };

function formatEventMessage(kind: string, message: string) {
  if (kind === 'daily') {
    const fields = /^(?:PrismGate|Wangguan) (\d{4}-\d{2}-\d{2}) \| requests (\d+) \| successful (\d+) \| failed (\d+) \| tokens (\d+) \| check-ins (\d+) \| check-in failures (\d+) \| cost \(nanos\) (null|\d+) \| revenue \(nanos\) (null|\d+)$/u.exec(message);
    if (fields) {
      const [, day, requests, success, failed, tokens, checkins, errors, cost, sales] = fields;
      const amount = (n: string) => formatUsdNullable(nanosToDollars(n === 'null' ? null : Number(n)));
      return `${day} · ${requests} 笔请求，成功 ${success}，失败 ${failed}，共 ${tokens} Token。采购 ${amount(cost)}，销售 ${amount(sales)}。签到 ${checkins} 次，失败 ${errors} 次。`;
    }
  }
  const site = /^Site #(\d+), credential #(\d+): [a-z_]+$/u.exec(message);
  if (site) return `上游 #${site[1]} · ${site[2] === '0' ? '主密钥' : '凭据 #' + site[2]} · ${OPS_EVENT_KIND_LABELS[kind] ?? kind}`;
  return message;
}

function triggerJsonDownload(filename: string, data: BackupArchive) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function BackupPage() {
  const isMobile = useIsMobile();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<BackupTab>(()=>window.location.hash==='#channels'?'channels':'overview');
  const [eventKindFilter, setEventKindFilter] = useState<string>('all');

  const summaryQuery = useOpsSummaryQuery(true);
  const eventsQuery = useOpsEventsQuery(true);
  const channelsQuery = useOpsChannelsQuery(true);

  const toggleChannel = useToggleOpsChannelMutation();
  const deleteChannel = useDeleteOpsChannelMutation();
  const testChannel = useTestOpsChannelMutation();
  const uploadBackup = useUploadBackupMutation();
  const downloadChannelBackup = useDownloadChannelBackupMutation();
  const exportBackup = useExportBackupMutation();
  const importBackup = useImportBackupMutation();

  const summary = summaryQuery.data;
  const events = eventsQuery.data ?? [];
  const channels = channelsQuery.data ?? [];
  const recipients = channels.filter((ch) => ch.enabled && ch.kind !== 'webdav').length;

  const filteredEvents = useMemo(
    () => (eventKindFilter === 'all' ? events : events.filter((e) => e.kind === eventKindFilter)),
    [eventKindFilter, events]
  );

  // Add channel dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [chKind, setChKind] = useState<OpsChannelKind>('webhook');
  const [chLabel, setChLabel] = useState('');
  const [balanceOnly, setBalanceOnly] = useState(true);
  const [chEnabled, setChEnabled] = useState(false);
  const [chAutoUpload, setChAutoUpload] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookBearer, setWebhookBearer] = useState('');
  const [tgBotToken, setTgBotToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [emailHost, setEmailHost] = useState('');
  const [emailPort, setEmailPort] = useState('465');
  const [emailUser, setEmailUser] = useState('');
  const [emailPass, setEmailPass] = useState('');
  const [emailFrom, setEmailFrom] = useState('');
  const [emailTo, setEmailTo] = useState('');
  const [webdavUrl, setWebdavUrl] = useState('');
  const [webdavUser, setWebdavUser] = useState('');
  const [webdavPass, setWebdavPass] = useState('');
  const [createError, setCreateError] = useState('');

  // Backup export / one-time download / import state
  const [fetchedArchive, setFetchedArchive] = useState<BackupArchive | null>(null);
  const [otUrl, setOtUrl] = useState('');
  const [otUser, setOtUser] = useState('');
  const [otPass, setOtPass] = useState('');
  const [otError, setOtError] = useState('');
  const [importJsonText, setImportJsonText] = useState('');
  const [importError, setImportError] = useState('');
  const [restoreDoneNotice, setRestoreDoneNotice] = useState(false);

  // Unified explicit confirmation dialog
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const clearChannelSecrets = () => {
    setWebhookBearer('');
    setTgBotToken('');
    setEmailPass('');
    setWebdavPass('');
  };

  const resetCreateChannelForm = () => {
    clearChannelSecrets();
    setChLabel('');
    setBalanceOnly(true);
    setChEnabled(false);
    setChAutoUpload(false);
    setWebhookUrl('');
    setTgChatId('');
    setEmailHost('');
    setEmailPort('465');
    setEmailUser('');
    setEmailFrom('');
    setEmailTo('');
    setWebdavUrl('');
    setWebdavUser('');
    setCreateError('');
  };

  const openCreateChannelDialog = (kind: OpsChannelKind) => {
    resetCreateChannelForm();
    setChKind(kind);
    setBalanceOnly(kind==='telegram'||kind==='email');
    setCreateOpen(true);
  };

  const handlePrepareCreateChannel = () => {
    setCreateError('');
    const built = buildCreateChannelPayload({
      kind: chKind,
      label: chLabel,
      enabled: chEnabled,
      auto_upload: chAutoUpload,
      webhookUrl,
      webhookBearer,
      telegramBotToken: tgBotToken,
      telegramChatId: tgChatId,
      emailHost,
      emailPort,
      emailUsername: emailUser,
      emailPassword: emailPass,
      emailFrom,
      emailTo,
      webdavUrl,
      webdavUsername: webdavUser,
      webdavPassword: webdavPass,
    });
    if (!built.ok) {
      setCreateError(built.error);
      return;
    }
    clearChannelSecrets();
    setCreateOpen(false);
    setConfirmAction({
      kind: 'create_channel',
      payload: { ...built.value.payload, balance_only: balanceOnly && chKind !== 'webdav' },
      secrets: built.value.secrets,
    });
  };

  const handlePrepareOneTimeDownload = () => {
    setOtError('');
    const built = buildOneTimeDownloadPayload({ url: otUrl, username: otUser, password: otPass });
    if (!built.ok) {
      setOtError(built.error);
      return;
    }
    setOtPass('');
    setConfirmAction({
      kind: 'one_time_download',
      payload: built.value.payload,
      secrets: built.value.secrets,
    });
  };

  const handleArchiveFilePick = async (e: ChangeEvent<HTMLInputElement>) => {
    setImportError('');
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > BACKUP_ARCHIVE_MAX_BYTES + 4096) {
      setImportError('文件体积超过 24 MiB 上限。');
      return;
    }
    try {
      const text = await file.text();
      setImportJsonText(text);
    } catch {
      setImportError('读取文件失败。');
    }
  };

  const handlePrepareImport = () => {
    setImportError('');
    const parsed = parseBackupArchiveJson(importJsonText);
    if (!parsed.ok) {
      setImportError(parsed.error);
      return;
    }
    setConfirmAction({ kind: 'import_backup', archive: parsed.value });
  };

  const executeConfirmedAction = async () => {
    if (!confirmAction) return;
    setConfirmBusy(true);
    try {
      switch (confirmAction.kind) {
        case 'create_channel': {
          await createOpsChannelOnce(confirmAction.payload, confirmAction.secrets);
          void queryClient.invalidateQueries({ queryKey: managementQueryKeys.opsChannels });
          toast.success(`已添加目标「${confirmAction.payload.label}」`);
          break;
        }
        case 'toggle_channel': {
          await toggleChannel.mutateAsync({
            id: confirmAction.channel.id,
            payload: buildToggleChannelPayload(
              confirmAction.channel.kind,
              confirmAction.nextEnabled,
              confirmAction.nextAutoUpload
            ),
          });
          toast.success(`已更新目标「${confirmAction.channel.label}」状态`);
          break;
        }
        case 'delete_channel': {
          await deleteChannel.mutateAsync(confirmAction.channel.id);
          toast.success(`已删除目标「${confirmAction.channel.label}」`);
          break;
        }
        case 'test_channel': {
          await testChannel.mutateAsync(confirmAction.channel.id);
          toast.success(`已向「${confirmAction.channel.label}」发送测试通知`);
          break;
        }
        case 'upload_backup': {
          await uploadBackup.mutateAsync(confirmAction.channel.id);
          toast.success(`已上传加密配置到「${confirmAction.channel.label}」`);
          break;
        }
        case 'download_channel_backup': {
          const archive = await downloadChannelBackup.mutateAsync(confirmAction.channel.id);
          setFetchedArchive(archive);
          toast.success(`已从「${confirmAction.channel.label}」下载并校验加密配置（未自动恢复）`);
          setActiveTab('backup');
          break;
        }
        case 'export_backup': {
          const archive = await exportBackup.mutateAsync();
          setFetchedArchive(archive);
          toast.success('已生成加密配置档案，请另存本机 master.key');
          break;
        }
        case 'one_time_download': {
          const archive = await oneTimeWebdavDownloadOnce(confirmAction.payload, confirmAction.secrets);
          setFetchedArchive(archive);
          setOtUser('');
          toast.success('一次性下载并校验成功（未保存远端凭据、未自动恢复）');
          break;
        }
        case 'import_backup': {
          await importBackup.mutateAsync(confirmAction.archive);
          setImportJsonText('');
          setRestoreDoneNotice(true);
          toast.success('配置档案恢复完成，已恢复项目默认处于停用状态');
          break;
        }
      }
      setConfirmAction(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '操作失败');
      setConfirmAction(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  const confirmMeta = useMemo(() => {
    if (!confirmAction) return null;
    switch (confirmAction.kind) {
      case 'create_channel':
        return {
          title: `确认添加 ${OPS_CHANNEL_KIND_LABELS[confirmAction.payload.kind]} 目标`,
          description: `目标「${confirmAction.payload.label}」创建后将${confirmAction.payload.enabled ? '启用' : '停用'}${confirmAction.payload.balance_only ? '，仅接收余额告警与恢复通知' : ''}${confirmAction.payload.auto_upload ? '，开启每日自动上传备份' : ''}。凭据将加密保存且不再回显。`,
          confirmLabel: '确认保存',
          destructive: false,
        };
      case 'toggle_channel':
        return {
          title: `确认修改「${confirmAction.channel.label}」开关`,
          description:
            confirmAction.channel.kind === 'webdav'
              ? `启用：${confirmAction.nextEnabled ? '开启' : '停用'}；每日自动备份：${confirmAction.nextEnabled && confirmAction.nextAutoUpload ? '开启（首次可能立即上传并覆盖远端文件）' : '关闭'}。`
              : `确定将通知目标「${confirmAction.channel.label}」设为${confirmAction.nextEnabled ? '启用' : '停用'}吗？`,
          confirmLabel: '确认修改',
          destructive: !confirmAction.nextEnabled,
        };
      case 'delete_channel':
        return {
          title: `确认删除目标「${confirmAction.channel.label}」`,
          description: '删除后将移除该通道配置与投递状态，不可恢复。',
          confirmLabel: '确认删除',
          destructive: true,
        };
      case 'test_channel':
        return {
          title: `确认外发测试消息至「${confirmAction.channel.label}」`,
          description: '将向已启用的外部目标立即发送一条测试通知。',
          confirmLabel: '确认发送',
          destructive: false,
        };
      case 'upload_backup':
        return {
          title: `确认手动上传加密备份至「${confirmAction.channel.label}」`,
          description: '将立即导出当前加密配置档案并 PUT 到目标 WebDAV 地址，覆盖远端同名文件。',
          confirmLabel: '确认上传',
          destructive: true,
        };
      case 'download_channel_backup':
        return {
          title: `确认从「${confirmAction.channel.label}」下载校验`,
          description: '将从该 WebDAV 地址下载配置档案并用当前 master.key 校验完整性，不会自动覆盖本地配置。',
          confirmLabel: '确认下载',
          destructive: false,
        };
      case 'export_backup':
        return {
          title: '确认导出加密配置档案',
          description: '导出的档案采用本机 master.key 认证加密（不含请求日志与管理员令牌），请务必妥善另存原 master.key。',
          confirmLabel: '确认导出',
          destructive: false,
        };
      case 'one_time_download':
        return {
          title: '确认一次性从 WebDAV 下载校验',
          description: `目标地址：${confirmAction.payload.url}。本次请求不保存远端凭据，也不自动恢复配置。`,
          confirmLabel: '确认下载',
          destructive: false,
        };
      case 'import_backup':
        return {
          title: '确认导入恢复配置档案',
          description:
            '恢复仅允许在同结构版本、使用相同 master.key 的空配置库执行。恢复后所有站点、密钥、托管账号、通知通道及自动任务均默认停用，需复核后逐项启用。',
          confirmLabel: '确认恢复',
          destructive: true,
        };
    }
  }, [confirmAction]);

  return (
    <div className="space-y-4" data-testid="backup-page">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>日报日期：{summary?.day ?? '—'} (UTC+8)</span>
          <span>·</span>
          <span>
            通知/备份目标 <span className="font-mono font-medium text-foreground">{channels.length}</span>
          </span>
        </div>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            void summaryQuery.refetch();
            void eventsQuery.refetch();
            void channelsQuery.refetch();
          }}
          data-testid="backup-refresh-btn"
        >
          <RefreshCw className={cn('size-3.5', summaryQuery.isFetching && 'animate-spin')} />
          刷新
        </Button>
      </div>

      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as BackupTab)}>
        <TabsList className="grid w-full grid-cols-3 sm:flex sm:w-fit">
          <TabsTrigger value="overview" data-testid="backup-tab-overview">
            日报与告警
          </TabsTrigger>
          <TabsTrigger value="channels" data-testid="backup-tab-channels">
            通知通道
          </TabsTrigger>
          <TabsTrigger value="backup" data-testid="backup-tab-archive">
            备份恢复
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Daily Summary & Alert Events */}
        <TabsContent value="overview" className="space-y-4">
          {summaryQuery.isLoading ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Skeleton className="h-24" />
              <Skeleton className="h-24" />
              <Skeleton className="h-24" />
              <Skeleton className="h-24" />
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="backup-summary-cards">
              <Card>
                <CardHeader className="pb-1">
                  <CardDescription className="text-xs">今日请求 ({summary?.day ?? '—'})</CardDescription>
                  <CardTitle className="font-mono text-2xl tabular-nums">
                    {formatIntegerNullable(summary?.requests ?? 0)}
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-muted-foreground">
                  成功 {summary?.success ?? 0} · 失败 {summary?.failed ?? 0} · Token{' '}
                  {formatCompactTokens(summary?.total_tokens ?? 0)}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-1">
                  <CardDescription className="text-xs">今日采购成本</CardDescription>
                  <CardTitle className="font-mono text-2xl tabular-nums">
                    {formatUsdNullable(nanosToDollars(summary?.cost_nanos))}
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-muted-foreground">未定价或未知倍率保持未知</CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-1">
                  <CardDescription className="text-xs">今日销售额</CardDescription>
                  <CardTitle className="font-mono text-2xl tabular-nums">
                    {formatUsdNullable(nanosToDollars(summary?.revenue_nanos))}
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-muted-foreground">按已定价逻辑请求累计</CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-1">
                  <CardDescription className="text-xs">托管账号与今日签到</CardDescription>
                  <CardTitle className="font-mono text-2xl tabular-nums">
                    {summary?.accounts ?? 0} 启 / {summary?.checkins ?? 0} 签
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-xs text-muted-foreground">
                  签到失败 {summary?.checkin_failed ?? 0}
                  {(summary?.rewards ?? []).length > 0 &&
                    ` · 奖励 ${summary!.rewards
                      .map((r) => `#${r.upstream_id} ${formatRewardAmount(r.amount, r.unit)}`)
                      .join(' / ')}`}
                </CardContent>
              </Card>
            </div>
          )}

          {/* Events List */}
          <Card>
            <CardHeader className="flex flex-col gap-2 pb-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle className="text-sm">告警与运维事件（最近 200 条）</CardTitle>
                <CardDescription className="text-xs">
                  低额/账号告警按小时合并，站点故障按 15 分钟合并，保留 90 天
                </CardDescription>
              </div>
              <Select value={eventKindFilter} onValueChange={setEventKindFilter}>
                <SelectTrigger className="h-8 w-full text-xs sm:w-40" data-testid="backup-event-kind-filter">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部事件</SelectItem>
                  {Object.entries(OPS_EVENT_KIND_LABELS).map(([k, label]) => (
                    <SelectItem key={k} value={k}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </CardHeader>
            <CardContent>
              {eventsQuery.isLoading ? (
                <Skeleton className="h-36 w-full" />
              ) : filteredEvents.length === 0 ? (
                <Empty className="border-0 py-8" data-testid="backup-events-empty">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <BellRing className="size-4" />
                    </EmptyMedia>
                    <EmptyTitle>暂无告警或事件记录</EmptyTitle>
                    <EmptyDescription>触发每日汇总、低余额、故障或同步异常时将记录于此。</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : !isMobile ? (
                <div className="overflow-x-auto rounded-md border">
                  <Table data-testid="backup-events-table">
                    <TableHeader className="bg-muted/50">
                      <TableRow className="hover:bg-transparent">
                        <TableHead className="pl-3">时间</TableHead>
                        <TableHead>类型</TableHead>
                        <TableHead>事件说明</TableHead>
                        <TableHead className="pr-3 text-right">投递 (成/败)</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredEvents.map((ev) => (
                        <TableRow key={ev.id}>
                          <TableCell className="pl-3 font-mono text-xs text-muted-foreground tabular-nums">
                            {formatUnixTime(ev.created_at)}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className="text-[11px]">
                              {OPS_EVENT_KIND_LABELS[ev.kind] ?? ev.kind}
                            </Badge>
                          </TableCell>
                          <TableCell className="max-w-[380px] text-xs break-words">{formatEventMessage(ev.kind, ev.message)}</TableCell>
                          <TableCell className="pr-3 text-right font-mono text-xs tabular-nums">
                            {ev.sent} / {ev.failed}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <div className="divide-y rounded-md border">
                  {filteredEvents.map((ev) => (
                    <div key={ev.id} className="space-y-1 px-3 py-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <Badge variant="outline" className="text-[10px]">
                          {OPS_EVENT_KIND_LABELS[ev.kind] ?? ev.kind}
                        </Badge>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {formatUnixTime(ev.created_at)}
                        </span>
                      </div>
                      <p className="break-words text-foreground">{formatEventMessage(ev.kind, ev.message)}</p>
                      <div className="text-[11px] text-muted-foreground">
                        投递：成功 {ev.sent} / 失败 {ev.failed}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 2: Notification & WebDAV Channels */}
        <TabsContent value="channels" className="space-y-3">
          <Card data-testid="balance-notifications">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>上游余额告警</CardTitle>
                {!channelsQuery.isLoading && !channelsQuery.isError && (
                  <Badge variant="secondary">{recipients ? '已启用 ' + recipients + ' 个目标' : '未启用通知'}</Badge>
                )}
              </div>
              <CardDescription>余额降至保留额、耗尽或恢复时各提醒一次。默认保留额为 0，可在上游管理调整。</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2 sm:flex sm:flex-wrap">
                {(['telegram', 'email'] as const).map((kind) => (
                  <Button variant="outline" size="sm" key={kind} data-testid={'balance-add-' + kind}
                    onClick={() => openCreateChannelDialog(kind)}>
                    <Plus/>{kind === 'telegram' ? 'Telegram' : '管理员邮箱'}
                  </Button>
                ))}
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                上游约每 5 分钟同步余额，系统每分钟检查一次。余额未知时不会误报耗尽。
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>其他通道</CardTitle>
              <CardDescription>通过 Webhook 接收事件，或用 WebDAV 保存加密备份。</CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2 sm:flex sm:flex-wrap">
              <Button size="sm" variant="outline" onClick={() => openCreateChannelDialog('webhook')} data-testid="backup-add-channel-btn">
                <Plus/>Webhook
              </Button>
              <Button size="sm" variant="outline" onClick={() => openCreateChannelDialog('webdav')} data-testid="backup-add-webdav">
                <Plus/>WebDAV
              </Button>
            </CardContent>
          </Card>
          {channelsQuery.isLoading ? (
            <Skeleton className="h-36 w-full" />
          ) : channelsQuery.isError ? (
            <Alert variant="destructive"><AlertDescription>无法获取通知目标，请刷新重试。</AlertDescription></Alert>
          ) : channels.length === 0 ? (
            <p data-testid="backup-channels-empty" className="text-xs leading-5 text-muted-foreground">
              还没有添加目标。填写管理员会话 ID 或收件地址后，请启用目标并发送测试消息。凭据会加密保存。
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-3" data-testid="backup-channels-list">
              {channels.map((ch) => {
                const isWebdav = ch.kind === 'webdav';
                return (
                  <Card key={ch.id} data-testid={`backup-channel-card-${ch.id}`}>
                    <CardContent className="space-y-3 pt-4 text-xs">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium">{ch.label}</span>
                            <Badge variant="outline" className="text-[11px]">
                              {OPS_CHANNEL_KIND_LABELS[ch.kind] ?? ch.kind}
                            </Badge>
                            <Badge variant={ch.enabled ? 'secondary' : 'outline'} className="text-[11px]">
                              {ch.enabled ? '已启用' : '已停用'}
                            </Badge>
                            {ch.balance_only && <Badge variant="outline">仅余额告警</Badge>}
                            {isWebdav && ch.auto_upload && (
                              <Badge variant="secondary" className="text-[10px]">
                                每日自动备份
                              </Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                            <span>创建：{formatUnixTime(ch.created_at)}</span>
                            <span>最近投递/上传：{formatUnixTime(ch.last_at)}</span>
                            {ch.last_status && <span>状态：{ch.last_status}</span>}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-3">
                          <label className="flex items-center gap-1.5 text-xs">
                            <span className="text-muted-foreground">启用</span>
                            <Switch
                              checked={ch.enabled}
                              onCheckedChange={(checked) =>
                                setConfirmAction({
                                  kind: 'toggle_channel',
                                  channel: ch,
                                  nextEnabled: checked,
                                  nextAutoUpload: checked ? ch.auto_upload : false,
                                })
                              }
                              aria-label={`切换目标 ${ch.label} 启用状态`}
                              data-testid={`backup-channel-enable-${ch.id}`}
                            />
                          </label>
                          {isWebdav && (
                            <label className="flex items-center gap-1.5 text-xs">
                              <span className="text-muted-foreground">每日备份</span>
                              <Switch
                                checked={ch.auto_upload}
                                disabled={!ch.enabled}
                                onCheckedChange={(checked) =>
                                  setConfirmAction({
                                    kind: 'toggle_channel',
                                    channel: ch,
                                    nextEnabled: true,
                                    nextAutoUpload: checked,
                                  })
                                }
                                aria-label={`切换 WebDAV ${ch.label} 每日自动备份`}
                                data-testid={`backup-channel-autoupload-${ch.id}`}
                              />
                            </label>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 border-t pt-2.5">
                        {!isWebdav ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!ch.enabled}
                            onClick={() => setConfirmAction({ kind: 'test_channel', channel: ch })}
                            data-testid={`backup-channel-test-${ch.id}`}
                          >
                            <Send className="size-3" />
                            发送测试
                          </Button>
                        ) : (
                          <>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={!ch.enabled}
                              onClick={() => setConfirmAction({ kind: 'upload_backup', channel: ch })}
                              data-testid={`backup-channel-upload-${ch.id}`}
                            >
                              <CloudUpload className="size-3" />
                              手动上传
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={!ch.enabled}
                              onClick={() => setConfirmAction({ kind: 'download_channel_backup', channel: ch })}
                              data-testid={`backup-channel-download-${ch.id}`}
                            >
                              <CloudDownload className="size-3" />
                              下载校验
                            </Button>
                          </>
                        )}
                        <Button
                          size="xs"
                          variant="ghost"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => setConfirmAction({ kind: 'delete_channel', channel: ch })}
                          data-testid={`backup-channel-delete-${ch.id}`}
                        >
                          <Trash2 className="size-3" />
                          删除
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>

        {/* Tab 3: Encrypted Archive Export, One-time WebDAV Download, Restore Import */}
        <TabsContent value="backup" className="space-y-4">
          <Alert>
            <ShieldAlert className="size-4" />
            <AlertTitle className="text-xs font-semibold">恢复安全边界</AlertTitle>
            <AlertDescription className="text-xs leading-relaxed">
              配置档案使用本机 master.key 认证加密（上限 24 MiB），请另行安全保存 master.key。恢复仅支持使用相同
              master.key 且同结构版本的空配置库；恢复后所有站点、密钥、托管账号、通知通道与自动任务均停用，需复核后逐项启用。
            </AlertDescription>
          </Alert>

          {restoreDoneNotice && (
            <Alert data-testid="backup-restore-success-alert">
              <AlertTriangle className="size-4" />
              <AlertTitle className="text-xs font-semibold">配置已恢复（需人工复核启用）</AlertTitle>
              <AlertDescription className="text-xs">
                所有上游站点、凭据、下游密钥、托管账号、通知通道及定时任务当前均已停用，请逐项核对地址与报价后再启用。
              </AlertDescription>
            </Alert>
          )}

          {/* Export Card */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-sm">
                <FileArchive className="size-4" />
                加密配置导出
              </CardTitle>
              <CardDescription className="text-xs">
                包含分组策略、站点、凭据、密钥策略、价格、托管账号与通道，不含请求日志与管理员令牌。
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setConfirmAction({ kind: 'export_backup' })}
                data-testid="backup-export-btn"
              >
                <Download className="size-3.5" />
                生成加密档案
              </Button>

              {fetchedArchive && (
                <div
                  className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs"
                  data-testid="backup-fetched-archive-box"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">
                      已就绪档案：<code className="font-mono">{fetchedArchive.format}</code>（
                      {Math.ceil(fetchedArchive.archive.length / 1024)} KB）
                    </span>
                    <Button size="xs" variant="ghost" onClick={() => setFetchedArchive(null)}>
                      清除
                    </Button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="xs"
                      onClick={() =>
                        triggerJsonDownload(
                          `prismgate-backup-${new Date().toISOString().slice(0, 10)}.json`,
                          fetchedArchive
                        )
                      }
                      data-testid="backup-save-file-btn"
                    >
                      <Download className="size-3" />
                      保存到本地 JSON
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => setImportJsonText(JSON.stringify(fetchedArchive, null, 2))}
                      data-testid="backup-load-into-import-btn"
                    >
                      载入下方恢复区
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* One-time WebDAV Download */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-sm">
                <CloudDownload className="size-4" />
                一次性 WebDAV 下载校验（空库恢复适用）
              </CardTitle>
              <CardDescription className="text-xs">
                不保存远端凭据、不自动恢复；下载后使用本机 master.key 校验完整性。
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Field className="sm:col-span-3">
                  <FieldLabel htmlFor="ot-url">WebDAV 文件地址 (HTTPS) *</FieldLabel>
                  <Input
                    id="ot-url"
                    value={otUrl}
                    onChange={(e) => setOtUrl(e.target.value)}
                    placeholder="https://dav.example.com/backups/prismgate.json"
                    data-testid="backup-onetime-url"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ot-user">用户名 *</FieldLabel>
                  <Input
                    id="ot-user"
                    autoComplete="off"
                    value={otUser}
                    onChange={(e) => setOtUser(e.target.value)}
                    data-testid="backup-onetime-user"
                  />
                </Field>
                <Field className="sm:col-span-2">
                  <FieldLabel htmlFor="ot-pass">密码（仅用于本次请求）*</FieldLabel>
                  <Input
                    id="ot-pass"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={otPass}
                    onChange={(e) => setOtPass(e.target.value)}
                    data-testid="backup-onetime-pass"
                  />
                </Field>
              </div>
              {otError && (
                <Alert variant="destructive">
                  <AlertDescription className="text-xs">{otError}</AlertDescription>
                </Alert>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={handlePrepareOneTimeDownload}
                data-testid="backup-onetime-submit-btn"
              >
                <CloudDownload className="size-3.5" />
                下载并校验
              </Button>
            </CardContent>
          </Card>

          {/* Import / Restore Card */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-sm">
                <Upload className="size-4" />
                加密配置导入恢复
              </CardTitle>
              <CardDescription className="text-xs">
                选择本地导出的 JSON 文件或粘贴档案内容，仅对空配置库生效。
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Field>
                <FieldLabel htmlFor="backup-file-input">选择加密档案文件 (.json)</FieldLabel>
                <Input
                  id="backup-file-input"
                  type="file"
                  accept="application/json,.json"
                  onChange={handleArchiveFilePick}
                  data-testid="backup-import-file"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="backup-json-text">或粘贴档案 JSON</FieldLabel>
                <Textarea
                  id="backup-json-text"
                  rows={4}
                  value={importJsonText}
                  onChange={(e) => setImportJsonText(e.target.value)}
                  placeholder='{"format":"prismgate-config-v1","archive":"..."}'
                  className="font-mono text-xs"
                  data-testid="backup-import-textarea"
                />
              </Field>
              {importError && (
                <Alert variant="destructive" data-testid="backup-import-error">
                  <AlertDescription className="text-xs">{importError}</AlertDescription>
                </Alert>
              )}
              <Button
                size="sm"
                variant="destructive"
                onClick={handlePrepareImport}
                data-testid="backup-import-submit-btn"
              >
                <Upload className="size-3.5" />
                校验并恢复配置
              </Button>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Add Notification / WebDAV Channel Dialog */}
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) clearChannelSecrets();
        }}
      >
        <DialogContent
          data-testid="backup-create-channel-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-lg"
        >
          <DialogHeader>
            <DialogTitle>添加通知 / 备份目标</DialogTitle>
            <DialogDescription>默认创建为停用状态，所有凭据仅在服务端加密保存。</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>通道类型 *</FieldLabel>
                <Select
                  value={chKind}
                  onValueChange={(v) => {
                    const next = v as OpsChannelKind;
                    setChKind(next);
                    if (next !== 'webdav') setChAutoUpload(false);
                  }}
                >
                  <SelectTrigger className="w-full" data-testid="backup-channel-kind-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {OPS_CHANNEL_KINDS.map((k) => (
                      <SelectItem key={k} value={k}>
                        {OPS_CHANNEL_KIND_LABELS[k]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor="ch-label">目标名称 *</FieldLabel>
                <Input
                  id="ch-label"
                  value={chLabel}
                  onChange={(e) => setChLabel(e.target.value)}
                  placeholder="例如：运维告警群 / 每日备份"
                  data-testid="backup-channel-label-input"
                />
              </Field>
            </div>

            {chKind === 'webhook' && (
              <>
                <Field>
                  <FieldLabel htmlFor="ch-wh-url">Webhook URL (HTTPS) *</FieldLabel>
                  <Input
                    id="ch-wh-url"
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    placeholder="https://hooks.example.com/notify"
                    data-testid="backup-webhook-url"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ch-wh-bearer">Bearer 令牌（可选）</FieldLabel>
                  <Input
                    id="ch-wh-bearer"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={webhookBearer}
                    onChange={(e) => setWebhookBearer(e.target.value)}
                    data-testid="backup-webhook-bearer"
                  />
                </Field>
              </>
            )}

            {chKind === 'telegram' && (
              <>
                <Field>
                  <FieldLabel htmlFor="ch-tg-token">Bot Token *</FieldLabel>
                  <Input
                    id="ch-tg-token"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={tgBotToken}
                    onChange={(e) => setTgBotToken(e.target.value)}
                    placeholder="123456:ABCDEF..."
                    data-testid="backup-telegram-token"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ch-tg-chat">Chat ID *</FieldLabel>
                  <Input
                    id="ch-tg-chat"
                    value={tgChatId}
                    onChange={(e) => setTgChatId(e.target.value)}
                    placeholder="-1001234567890"
                    data-testid="backup-telegram-chat-id"
                  />
                </Field>
              </>
            )}

            {chKind === 'email' && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="ch-em-host">SMTP 主机 *</FieldLabel>
                  <Input
                    id="ch-em-host"
                    value={emailHost}
                    onChange={(e) => setEmailHost(e.target.value)}
                    placeholder="smtp.example.com"
                    data-testid="backup-email-host"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ch-em-port">端口（465 隐式 TLS，587 STARTTLS）*</FieldLabel>
                  <Input
                    id="ch-em-port"
                    inputMode="numeric"
                    value={emailPort}
                    onChange={(e) => setEmailPort(e.target.value)}
                    data-testid="backup-email-port"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ch-em-user">用户名 *</FieldLabel>
                  <Input
                    id="ch-em-user"
                    autoComplete="off"
                    value={emailUser}
                    onChange={(e) => setEmailUser(e.target.value)}
                    data-testid="backup-email-user"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ch-em-pass">密码 / 授权码 *</FieldLabel>
                  <Input
                    id="ch-em-pass"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={emailPass}
                    onChange={(e) => setEmailPass(e.target.value)}
                    data-testid="backup-email-pass"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ch-em-from">发件人 *</FieldLabel>
                  <Input
                    id="ch-em-from"
                    value={emailFrom}
                    onChange={(e) => setEmailFrom(e.target.value)}
                    placeholder="ops@example.com"
                    data-testid="backup-email-from"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ch-em-to">收件人 *</FieldLabel>
                  <Input
                    id="ch-em-to"
                    value={emailTo}
                    onChange={(e) => setEmailTo(e.target.value)}
                    placeholder="admin@example.com"
                    data-testid="backup-email-to"
                  />
                </Field>
              </div>
            )}

            {chKind === 'webdav' && (
              <>
                <Field>
                  <FieldLabel htmlFor="ch-dav-url">WebDAV 文件地址 (HTTPS) *</FieldLabel>
                  <Input
                    id="ch-dav-url"
                    value={webdavUrl}
                    onChange={(e) => setWebdavUrl(e.target.value)}
                    placeholder="https://dav.example.com/backups/prismgate.json"
                    data-testid="backup-webdav-url"
                  />
                  <FieldDescription className="text-[11px]">
                    需指向已有父目录下的具体文件名，不能以 / 结尾。
                  </FieldDescription>
                </Field>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="ch-dav-user">用户名 *</FieldLabel>
                    <Input
                      id="ch-dav-user"
                      autoComplete="off"
                      value={webdavUser}
                      onChange={(e) => setWebdavUser(e.target.value)}
                      data-testid="backup-webdav-user"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="ch-dav-pass">密码 *</FieldLabel>
                    <Input
                      id="ch-dav-pass"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={webdavPass}
                      onChange={(e) => setWebdavPass(e.target.value)}
                      data-testid="backup-webdav-pass"
                    />
                  </Field>
                </div>
              </>
            )}

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                <FieldContent>
                  <FieldLabel htmlFor="ch-en">立即启用</FieldLabel>
                </FieldContent>
                <Switch
                  id="ch-en"
                  checked={chEnabled}
                  onCheckedChange={(v) => {
                    setChEnabled(v);
                    if (!v) setChAutoUpload(false);
                  }}
                />
              </Field>
              {chKind !== 'webdav' && (
                <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                  <FieldContent><FieldLabel htmlFor="ch-balance">仅余额告警与恢复</FieldLabel></FieldContent>
                  <Switch id="ch-balance" data-testid="balance-only" checked={balanceOnly} onCheckedChange={setBalanceOnly}/>
                </Field>
              )}
              {chKind === 'webdav' && (
                <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                  <FieldContent>
                    <FieldLabel htmlFor="ch-auto">每日自动备份</FieldLabel>
                  </FieldContent>
                  <Switch
                    id="ch-auto"
                    disabled={!chEnabled}
                    checked={chEnabled && chAutoUpload}
                    onCheckedChange={setChAutoUpload}
                  />
                </Field>
              )}
            </div>

            {createError && (
              <Alert variant="destructive" data-testid="backup-create-error">
                <AlertDescription className="text-xs">{createError}</AlertDescription>
              </Alert>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="button" onClick={handlePrepareCreateChannel} data-testid="backup-create-next-btn">
                下一步确认
              </Button>
            </DialogFooter>
          </FieldGroup>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(confirmAction && confirmMeta)}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        title={confirmMeta?.title ?? ''}
        description={confirmMeta?.description ?? ''}
        confirmLabel={confirmMeta?.confirmLabel ?? '确认'}
        destructive={confirmMeta?.destructive ?? false}
        isPending={confirmBusy}
        onConfirm={executeConfirmedAction}
        testId="backup-confirm-dialog"
        confirmTestId="backup-confirm-ok-btn"
      />
    </div>
  );
}
