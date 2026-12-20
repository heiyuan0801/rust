// 职责: 实现账号托管、令牌同步与脱敏清单、签到与自动任务记录、站点公告已读及标准 OAuth 授权管理页。
// 关联文件:
//   frontend/src/features/management/types.ts
//   frontend/src/features/management/helpers.ts
//   frontend/src/features/management/hooks.ts
//   frontend/src/api/hooks.ts
//   frontend/src/components/confirm-dialog.tsx
// 注意事项:
//   面板令牌、OAuth client_secret、state、code 与完整授权链接严禁写入本地存储、页面 URL、日志、React Query 缓存或 toast；提交或关闭弹窗时立即清空。
//   所有变更与外发请求均需用户明确确认并传 confirm:true；公告仅纯文本渲染，禁止 HTML 注入。

import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Bell,
  CalendarCheck2,
  Check,
  ExternalLink,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCog,
} from 'lucide-react';
import { useUpstreamsQuery } from '@/api/hooks';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
  EmptyContent,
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
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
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
import { useIsMobile } from '@/hooks/use-mobile';
import { formatBillingBalance, formatUnixTime } from '@/lib/gateway';
import { cn } from '@/lib/utils';
import {
  buildCreatePanelAccountPayload,
  buildOAuthCompletePayload,
  buildOAuthStartPayload,
  buildPatchOpsAccountPayload,
  CHECKIN_STATUS_LABELS,
  DEFAULT_OAUTH_REDIRECT_URI,
  formatRewardAmount,
  isPanelProvider,
  OAUTH_PROVIDER_LABELS,
  OAUTH_PROVIDERS,
  PANEL_PROVIDER_LABELS,
  PANEL_PROVIDERS,
  TOKEN_INVENTORY_STATUS_LABELS,
  validateHttpsUrl,
} from '@/features/management/helpers';
import {
  completeOAuthOnce,
  createPanelAccountOnce,
  managementQueryKeys,
  patchOpsAccountOnce,
  startOAuthOnce,
  useCheckinOpsAccountMutation,
  useDeleteOpsAccountMutation,
  useMarkNoticeReadMutation,
  useOAuthStatusQuery,
  useOpsAccountsQuery,
  useOpsAccountTokensQuery,
  useOpsCheckinsQuery,
  useOpsNoticesQuery,
  useRefreshOAuthAccountMutation,
  useSyncOpsAccountMutation,
  useSyncOpsNoticesMutation,
} from '@/features/management/hooks';
import type {
  CreatePanelAccountPayload,
  OAuthAccessType,
  OAuthClientAuth,
  OAuthCompletePayload,
  OAuthPrompt,
  OAuthProvider,
  OAuthStartPayload,
  OAuthStartResult,
  OpsAccount,
  PanelProvider,
  PatchOpsAccountPayload,
} from '@/features/management/types';

type OpsTab = 'accounts' | 'checkins' | 'notices' | 'oauth';

type PendingConfirmAction =
  | { kind: 'create_account'; payload: CreatePanelAccountPayload; upstreamName: string }
  | { kind: 'patch_account'; id: number; label: string; payload: PatchOpsAccountPayload }
  | { kind: 'delete_account'; id: number; label: string; base_url: string }
  | { kind: 'sync_account'; account: OpsAccount }
  | { kind: 'checkin_account'; account: OpsAccount }
  | { kind: 'notices_account'; account: OpsAccount }
  | { kind: 'oauth_start'; payload: OAuthStartPayload; upstreamName: string }
  | { kind: 'oauth_complete'; payload: OAuthCompletePayload }
  | { kind: 'oauth_refresh'; id: number; label: string; base_url: string }
  | { kind: 'oauth_toggle'; id: number; label: string; base_url: string; nextEnabled: boolean };

export function OperationsPage() {
  const isMobile = useIsMobile();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<OpsTab>('accounts');
  const [onlyUnreadNotices, setOnlyUnreadNotices] = useState(false);

  const upstreamsQuery = useUpstreamsQuery(true);
  const accountsQuery = useOpsAccountsQuery(true);
  const checkinsQuery = useOpsCheckinsQuery(activeTab === 'checkins');
  const noticesQuery = useOpsNoticesQuery(true);
  const oauthStatusQuery = useOAuthStatusQuery(true);

  const deleteAccount = useDeleteOpsAccountMutation();
  const syncAccount = useSyncOpsAccountMutation();
  const checkinAccount = useCheckinOpsAccountMutation();
  const syncNotices = useSyncOpsNoticesMutation();
  const markNoticeRead = useMarkNoticeReadMutation();
  const refreshOAuth = useRefreshOAuthAccountMutation();

  const upstreams = upstreamsQuery.data ?? [];
  const httpsUpstreams = useMemo(
    () => upstreams.filter((u) => validateHttpsUrl(u.base_url).ok),
    [upstreams]
  );
  const upstreamMap = useMemo(() => {
    const map = new Map<number, { name: string; base_url: string }>();
    for (const u of upstreams) map.set(u.id, { name: u.name, base_url: u.base_url });
    return map;
  }, [upstreams]);

  const accounts = accountsQuery.data ?? [];
  const panelAccounts = useMemo(() => accounts.filter((a) => isPanelProvider(a.provider)), [accounts]);
  const accountById = useMemo(() => {
    const map = new Map<number, OpsAccount>();
    for (const a of accounts) map.set(a.id, a);
    return map;
  }, [accounts]);

  const notices = noticesQuery.data ?? [];
  const unreadNoticesCount = useMemo(() => notices.filter((n) => n.read_at === null).length, [notices]);
  const visibleNotices = useMemo(
    () => (onlyUnreadNotices ? notices.filter((n) => n.read_at === null) : notices),
    [notices, onlyUnreadNotices]
  );

  const checkins = checkinsQuery.data ?? [];
  const oauthAccounts = oauthStatusQuery.data?.data ?? [];
  const oauthPending = oauthStatusQuery.data?.pending ?? [];

  // Token inventory sheet
  const [tokensAccount, setTokensAccount] = useState<OpsAccount | null>(null);
  const tokensQuery = useOpsAccountTokensQuery(tokensAccount?.id ?? null, Boolean(tokensAccount));

  // Create panel account dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [createUpstreamId, setCreateUpstreamId] = useState('');
  const [createProvider, setCreateProvider] = useState<PanelProvider>('newapi');
  const [createLabel, setCreateLabel] = useState('');
  const [createToken, setCreateToken] = useState('');
  const [createUserId, setCreateUserId] = useState('');
  const [createEnabled, setCreateEnabled] = useState(false);
  const [createAutoSync, setCreateAutoSync] = useState(false);
  const [createAutoCheckin, setCreateAutoCheckin] = useState(false);
  const [createAutoNotice, setCreateAutoNotice] = useState(false);
  const [createError, setCreateError] = useState('');

  // Edit panel account dialog
  const [editAccount, setEditAccount] = useState<OpsAccount | null>(null);
  const [editEnabled, setEditEnabled] = useState(false);
  const [editAutoSync, setEditAutoSync] = useState(false);
  const [editAutoCheckin, setEditAutoCheckin] = useState(false);
  const [editAutoNotice, setEditAutoNotice] = useState(false);
  const [editToken, setEditToken] = useState('');
  const [editError, setEditError] = useState('');

  // OAuth start dialog
  const [oauthStartOpen, setOAuthStartOpen] = useState(false);
  const [oauthProvider, setOAuthProvider] = useState<OAuthProvider>('codex');
  const [oauthUpstreamId, setOAuthUpstreamId] = useState('');
  const [oauthLabel, setOAuthLabel] = useState('');
  const [oauthClientId, setOAuthClientId] = useState('');
  const [oauthClientSecret, setOAuthClientSecret] = useState('');
  const [oauthAuthorizeUrl, setOAuthAuthorizeUrl] = useState('');
  const [oauthTokenUrl, setOAuthTokenUrl] = useState('');
  const [oauthRedirectUri, setOAuthRedirectUri] = useState(DEFAULT_OAUTH_REDIRECT_URI);
  const [oauthScope, setOAuthScope] = useState('');
  const [oauthClientAuth, setOAuthClientAuth] = useState<OAuthClientAuth>('body');
  const [oauthAccessType, setOAuthAccessType] = useState<OAuthAccessType | ''>('');
  const [oauthPrompt, setOAuthPrompt] = useState<OAuthPrompt | ''>('');
  const [oauthStartError, setOAuthStartError] = useState('');
  const [oauthLaunchResult, setOAuthLaunchResult] = useState<OAuthStartResult | null>(null);

  // OAuth manual complete dialog
  const [oauthCompleteOpen, setOAuthCompleteOpen] = useState(false);
  const [oauthStateInput, setOAuthStateInput] = useState('');
  const [oauthCodeInput, setOAuthCodeInput] = useState('');
  const [oauthCompleteError, setOAuthCompleteError] = useState('');

  // Unified explicit confirmation dialog
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const resetCreateForm = () => {
    setCreateToken('');
    setCreateLabel('');
    setCreateUserId('');
    setCreateEnabled(false);
    setCreateAutoSync(false);
    setCreateAutoCheckin(false);
    setCreateAutoNotice(false);
    setCreateError('');
  };

  const openCreateAccountDialog = () => {
    resetCreateForm();
    if (httpsUpstreams.length > 0) {
      setCreateUpstreamId(String(httpsUpstreams[0].id));
    } else {
      setCreateUpstreamId('');
    }
    setCreateProvider('newapi');
    setCreateOpen(true);
  };

  const openEditAccountDialog = (acc: OpsAccount) => {
    setEditAccount(acc);
    setEditEnabled(acc.enabled);
    setEditAutoSync(acc.auto_sync);
    setEditAutoCheckin(acc.auto_checkin);
    setEditAutoNotice(acc.auto_notice);
    setEditToken('');
    setEditError('');
  };

  const resetOAuthStartForm = () => {
    setOAuthClientSecret('');
    setOAuthLabel('');
    setOAuthClientId('');
    setOAuthAuthorizeUrl('');
    setOAuthTokenUrl('');
    setOAuthRedirectUri(DEFAULT_OAUTH_REDIRECT_URI);
    setOAuthScope('');
    setOAuthClientAuth('body');
    setOAuthAccessType('');
    setOAuthPrompt('');
    setOAuthStartError('');
  };

  const openOAuthStartDialog = () => {
    resetOAuthStartForm();
    setOAuthUpstreamId(httpsUpstreams.length > 0 ? String(httpsUpstreams[0].id) : '');
    setOAuthProvider('codex');
    setOAuthStartOpen(true);
  };

  const openOAuthCompleteDialog = (prefillState = '') => {
    setOAuthStateInput(prefillState);
    setOAuthCodeInput('');
    setOAuthCompleteError('');
    setOAuthCompleteOpen(true);
  };

  const handlePrepareCreateAccount = () => {
    setCreateError('');
    const uid = Number(createUpstreamId);
    const targetSite = upstreamMap.get(uid);
    if (!targetSite) {
      setCreateError('请选择有效的 HTTPS 上游站点。');
      return;
    }
    const built = buildCreatePanelAccountPayload({
      upstream_id: uid,
      base_url: targetSite.base_url,
      provider: createProvider,
      label: createLabel,
      access_token: createToken,
      user_id: createUserId,
      enabled: createEnabled,
      auto_sync: createAutoSync,
      auto_checkin: createAutoCheckin,
      auto_notice: createAutoNotice,
    });
    if (!built.ok) {
      setCreateError(built.error);
      return;
    }
    setCreateToken('');
    setCreateOpen(false);
    setConfirmAction({
      kind: 'create_account',
      payload: built.value,
      upstreamName: targetSite.name,
    });
  };

  const handlePrepareEditAccount = () => {
    if (!editAccount) return;
    setEditError('');
    const built = buildPatchOpsAccountPayload({
      provider: editAccount.provider,
      base_url: editAccount.base_url,
      label: editAccount.label,
      enabled: editEnabled,
      auto_sync: editAutoSync,
      auto_checkin: editAccount.provider === 'sub2api' ? false : editAutoCheckin,
      auto_notice: editAutoNotice,
      access_token: editToken,
    });
    if (!built.ok) {
      setEditError(built.error);
      return;
    }
    setEditToken('');
    setEditAccount(null);
    setConfirmAction({
      kind: 'patch_account',
      id: editAccount.id,
      label: editAccount.label,
      payload: built.value,
    });
  };

  const handlePrepareOAuthStart = () => {
    setOAuthStartError('');
    const uid = Number(oauthUpstreamId);
    const targetSite = upstreamMap.get(uid);
    if (!targetSite) {
      setOAuthStartError('请选择有效的 HTTPS 上游站点。');
      return;
    }
    const built = buildOAuthStartPayload({
      provider: oauthProvider,
      upstream_id: uid,
      base_url: targetSite.base_url,
      label: oauthLabel,
      client_id: oauthClientId,
      client_secret: oauthClientSecret,
      authorize_url: oauthAuthorizeUrl,
      token_url: oauthTokenUrl,
      redirect_uri: oauthRedirectUri,
      scope: oauthScope,
      client_auth: oauthClientAuth,
      access_type: oauthAccessType,
      prompt: oauthPrompt,
    });
    if (!built.ok) {
      setOAuthStartError(built.error);
      return;
    }
    setOAuthClientSecret('');
    setOAuthStartOpen(false);
    setConfirmAction({
      kind: 'oauth_start',
      payload: built.value,
      upstreamName: targetSite.name,
    });
  };

  const handlePrepareOAuthComplete = () => {
    setOAuthCompleteError('');
    const built = buildOAuthCompletePayload(oauthStateInput, oauthCodeInput);
    if (!built.ok) {
      setOAuthCompleteError(built.error);
      return;
    }
    setOAuthStateInput('');
    setOAuthCodeInput('');
    setOAuthCompleteOpen(false);
    setConfirmAction({ kind: 'oauth_complete', payload: built.value });
  };

  const executeConfirmedAction = async () => {
    if (!confirmAction) return;
    setConfirmBusy(true);
    try {
      switch (confirmAction.kind) {
        case 'create_account': {
          await createPanelAccountOnce(confirmAction.payload);
          void queryClient.invalidateQueries({ queryKey: managementQueryKeys.opsAccounts });
          toast.success(`已添加托管账号「${confirmAction.payload.label}」`);
          break;
        }
        case 'patch_account': {
          await patchOpsAccountOnce(confirmAction.id, confirmAction.payload);
          void queryClient.invalidateQueries({ queryKey: managementQueryKeys.opsAccounts });
          void queryClient.invalidateQueries({ queryKey: managementQueryKeys.opsOAuthStatus });
          toast.success(`已更新账号「${confirmAction.label}」配置`);
          break;
        }
        case 'delete_account': {
          await deleteAccount.mutateAsync(confirmAction.id);
          toast.success(`已移除托管账号「${confirmAction.label}」`);
          break;
        }
        case 'sync_account': {
          const res = await syncAccount.mutateAsync({
            id: confirmAction.account.id,
            base_url: confirmAction.account.base_url,
          });
          toast.success(
            `同步完成：新增 ${res.added} / 轮换 ${res.rotated} / 跳过 ${res.skipped}`
          );
          break;
        }
        case 'checkin_account': {
          const res = await checkinAccount.mutateAsync({
            id: confirmAction.account.id,
            base_url: confirmAction.account.base_url,
          });
          toast.success(
            `签到结果（${res.day}）：${CHECKIN_STATUS_LABELS[res.status] ?? res.status}${
              res.reward !== null ? ` · 奖励 ${formatRewardAmount(res.reward, res.unit)}` : ''
            }`
          );
          break;
        }
        case 'notices_account': {
          const res = await syncNotices.mutateAsync({
            id: confirmAction.account.id,
            base_url: confirmAction.account.base_url,
          });
          toast.success(`公告同步完成，新增 ${res.added} 条`);
          break;
        }
        case 'oauth_start': {
          const res = await startOAuthOnce(confirmAction.payload);
          void queryClient.invalidateQueries({ queryKey: managementQueryKeys.opsOAuthStatus });
          setOAuthLaunchResult(res);
          toast.success('已创建 OAuth 授权会话（10 分钟内有效）');
          break;
        }
        case 'oauth_complete': {
          const res = await completeOAuthOnce(confirmAction.payload);
          void queryClient.invalidateQueries({ queryKey: managementQueryKeys.opsAccounts });
          void queryClient.invalidateQueries({ queryKey: managementQueryKeys.opsOAuthStatus });
          toast.success(`OAuth 授权完成（账号 #${res.id}，凭据 #${res.credential_id}）`);
          setOAuthLaunchResult(null);
          break;
        }
        case 'oauth_refresh': {
          await refreshOAuth.mutateAsync({
            id: confirmAction.id,
            base_url: confirmAction.base_url,
          });
          toast.success(`已刷新 OAuth 账号「${confirmAction.label}」凭据`);
          break;
        }
        case 'oauth_toggle': {
          await patchOpsAccountOnce(confirmAction.id, {
            base_url: confirmAction.base_url,
            enabled: confirmAction.nextEnabled,
            confirm: true,
          });
          void queryClient.invalidateQueries({ queryKey: managementQueryKeys.opsAccounts });
          void queryClient.invalidateQueries({ queryKey: managementQueryKeys.opsOAuthStatus });
          toast.success(
            confirmAction.nextEnabled
              ? `已启用 OAuth 账号「${confirmAction.label}」`
              : `已停用 OAuth 账号「${confirmAction.label}」`
          );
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

  const confirmDialogMeta = useMemo(() => {
    if (!confirmAction) return null;
    switch (confirmAction.kind) {
      case 'create_account':
        return {
          title: '确认添加面板托管账号',
          description: `目标站点：${confirmAction.upstreamName}（${confirmAction.payload.base_url}）。自动任务范围：同步(${confirmAction.payload.auto_sync ? '开' : '关'})、签到(${confirmAction.payload.auto_checkin ? '开' : '关'})、公告(${confirmAction.payload.auto_notice ? '开' : '关'})。确认加密保存面板令牌吗？`,
          confirmLabel: '确认添加',
          destructive: false,
        };
      case 'patch_account':
        return {
          title: `确认修改账号「${confirmAction.label}」`,
          description: `目标站点：${confirmAction.payload.base_url}。${confirmAction.payload.access_token ? '将同步更换加密保存的面板访问令牌。' : '将更新启用状态与自动任务配置。'}`,
          confirmLabel: '确认保存',
          destructive: false,
        };
      case 'delete_account':
        return {
          title: `确认删除账号「${confirmAction.label}」`,
          description: `移除账号（${confirmAction.base_url}）及其关联记录与授权信息。已导入到上游凭据池的密钥将独立保留，如需停用转发请到上游凭据池操作。`,
          confirmLabel: '确认删除',
          destructive: true,
        };
      case 'sync_account':
        return {
          title: `确认向 ${confirmAction.account.label} 发起令牌同步`,
          description: `将请求 ${confirmAction.account.base_url} 读取余额与活动令牌，新导入的密钥会直接参与上游转发，已有未手改的密钥可自动轮换。`,
          confirmLabel: '开始同步',
          destructive: false,
        };
      case 'checkin_account':
        return {
          title: `确认执行当日签到`,
          description: `将向 ${confirmAction.account.base_url} 提交账号「${confirmAction.account.label}」的当日签到请求。`,
          confirmLabel: '确认签到',
          destructive: false,
        };
      case 'notices_account':
        return {
          title: '确认同步站点公告',
          description: `将从 ${confirmAction.account.base_url} 拉取账号「${confirmAction.account.label}」的最新公告（仅纯文本保存）。`,
          confirmLabel: '确认同步',
          destructive: false,
        };
      case 'oauth_start':
        return {
          title: '确认发起标准 OAuth 授权',
          description: `账号「${confirmAction.payload.label}」（${OAUTH_PROVIDER_LABELS[confirmAction.payload.provider]}）将关联上游 ${confirmAction.upstreamName}（${confirmAction.payload.base_url}），授权端点：${confirmAction.payload.authorize_url}。请确认接收令牌的上游与该授权对应。`,
          confirmLabel: '生成授权链接',
          destructive: false,
        };
      case 'oauth_complete':
        return {
          title: '确认提交 OAuth 授权码',
          description: '将使用本次一次性 state 与 code 向已确认的令牌端点交换访问令牌，并写入对应上游的凭据池。',
          confirmLabel: '完成授权',
          destructive: false,
        };
      case 'oauth_refresh':
        return {
          title: `确认刷新 OAuth 账号「${confirmAction.label}」`,
          description: `将向授权端点刷新令牌并轮换 ${confirmAction.base_url} 凭据池中关联的访问令牌。`,
          confirmLabel: '确认刷新',
          destructive: false,
        };
      case 'oauth_toggle':
        return {
          title: confirmAction.nextEnabled
            ? `确认启用 OAuth 账号「${confirmAction.label}」`
            : `确认停用 OAuth 账号「${confirmAction.label}」`,
          description: confirmAction.nextEnabled
            ? `启用后网关将在凭据过期前 5 分钟自动向 ${confirmAction.base_url} 关联端点刷新令牌。`
            : '停用后将停止自动刷新该 OAuth 账号的令牌。',
          confirmLabel: confirmAction.nextEnabled ? '确认启用' : '确认停用',
          destructive: !confirmAction.nextEnabled,
        };
    }
  }, [confirmAction]);

  return (
    <div className="space-y-4" data-testid="operations-page">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            面板账号 <span className="font-mono font-medium text-foreground">{panelAccounts.length}</span>
          </span>
          <span>·</span>
          <span>
            OAuth 账号 <span className="font-mono font-medium text-foreground">{oauthAccounts.length}</span>
          </span>
          <span>·</span>
          <span>
            未读公告 <span className="font-mono font-medium text-foreground">{unreadNoticesCount}</span>
          </span>
        </div>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            void accountsQuery.refetch();
            void noticesQuery.refetch();
            void oauthStatusQuery.refetch();
            if (activeTab === 'checkins') void checkinsQuery.refetch();
          }}
          data-testid="ops-refresh-all-btn"
        >
          <RefreshCw className={cn('size-3.5', accountsQuery.isFetching && 'animate-spin')} />
          刷新
        </Button>
      </div>

      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as OpsTab)}>
        <TabsList className="grid w-full grid-cols-4 sm:flex sm:w-fit">
          <TabsTrigger value="accounts" data-testid="ops-tab-accounts">
            <span className="hidden sm:inline">面板</span>账号
          </TabsTrigger>
          <TabsTrigger value="checkins" data-testid="ops-tab-checkins">
            签到<span className="hidden sm:inline">记录</span>
          </TabsTrigger>
          <TabsTrigger value="notices" data-testid="ops-tab-notices" className="gap-1.5">
            <span className="hidden sm:inline">站点</span>公告
            {unreadNoticesCount > 0 && (
              <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                {unreadNoticesCount}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="oauth" data-testid="ops-tab-oauth">
            OAuth<span className="hidden sm:inline"> 授权</span>
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: Panel Accounts */}
        <TabsContent value="accounts" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              自动同步每 15 分钟、公告每 30 分钟、签到每日一次（默认关闭）。仅支持 HTTPS 上游站点。
            </p>
            <Button
              size="sm"
              disabled={httpsUpstreams.length === 0}
              onClick={openCreateAccountDialog}
              data-testid="ops-add-account-btn"
            >
              <Plus className="size-4" />
              添加面板账号
            </Button>
          </div>

          {httpsUpstreams.length === 0 && !upstreamsQuery.isLoading && (
            <Alert>
              <AlertTriangle className="size-4" />
              <AlertDescription className="text-xs">
                当前没有可关联的 HTTPS 上游站点，请先在「上游站点」添加 HTTPS 站点。
              </AlertDescription>
            </Alert>
          )}

          {accountsQuery.isLoading ? (
            <Skeleton className="h-36 w-full" />
          ) : panelAccounts.length === 0 ? (
            <Empty className="border bg-card py-12" data-testid="ops-accounts-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <UserCog className="size-4" />
                </EmptyMedia>
                <EmptyTitle>暂无托管面板账号</EmptyTitle>
                <EmptyDescription>托管 New API、One API 或 Sub2API 账号，按需同步令牌、签到和公告。</EmptyDescription>
              </EmptyHeader>
              {httpsUpstreams.length > 0 && (
                <EmptyContent>
                  <Button size="sm" onClick={openCreateAccountDialog}>
                    <Plus className="size-4" />
                    添加第一个面板账号
                  </Button>
                </EmptyContent>
              )}
            </Empty>
          ) : (
            <div className="grid grid-cols-1 gap-3" data-testid="ops-accounts-list">
              {panelAccounts.map((acc) => {
                const siteInfo = upstreamMap.get(acc.upstream_id);
                const isSub2 = acc.provider === 'sub2api';
                return (
                  <Card key={acc.id} data-testid={`ops-account-card-${acc.id}`}>
                    <CardHeader className="pb-2">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <CardTitle className="text-sm">{acc.label}</CardTitle>
                            <Badge variant="outline" className="text-[11px]">
                              {PANEL_PROVIDER_LABELS[acc.provider] ?? acc.provider}
                            </Badge>
                            <Badge variant={acc.enabled ? 'secondary' : 'outline'} className="text-[11px]">
                              {acc.enabled ? '已启用' : '已停用'}
                            </Badge>
                            {acc.auto_sync && (
                              <Badge variant="outline" className="text-[10px]">
                                自动同步
                              </Badge>
                            )}
                            {acc.auto_checkin && !isSub2 && (
                              <Badge variant="outline" className="text-[10px]">
                                自动签到
                              </Badge>
                            )}
                            {acc.auto_notice && (
                              <Badge variant="outline" className="text-[10px]">
                                自动公告
                              </Badge>
                            )}
                          </div>
                          <CardDescription className="font-mono text-xs break-all">
                            {siteInfo?.name ?? `站点 #${acc.upstream_id}`} · {acc.base_url}
                          </CardDescription>
                        </div>

                        <div className="text-right text-xs">
                          <div className="font-mono font-medium tabular-nums">
                            {acc.balance !== null
                              ? formatBillingBalance(acc.balance, acc.currency)
                              : '余额未知'}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            已导入 {acc.imported_count} 把密钥
                          </div>
                        </div>
                      </div>
                    </CardHeader>

                    <CardContent className="space-y-2.5 text-xs">
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                        <span>上次同步：{formatUnixTime(acc.last_sync)}</span>
                        <span>上次公告：{formatUnixTime(acc.last_notice)}</span>
                        {acc.verified_user_id !== null && <span>核验用户 ID：#{acc.verified_user_id}</span>}
                      </div>

                      {acc.last_error && (
                        <Alert variant="destructive" className="py-2">
                          <AlertDescription className="text-xs break-all">{acc.last_error}</AlertDescription>
                        </Alert>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5 border-t pt-2.5">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!acc.enabled}
                          onClick={() => setConfirmAction({ kind: 'sync_account', account: acc })}
                          data-testid={`ops-sync-btn-${acc.id}`}
                        >
                          <RefreshCw className="size-3" />
                          同步令牌
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => setTokensAccount(acc)}
                          data-testid={`ops-tokens-btn-${acc.id}`}
                        >
                          <KeyRound className="size-3" />
                          令牌清单
                        </Button>
                        {!isSub2 && (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!acc.enabled}
                            onClick={() => setConfirmAction({ kind: 'checkin_account', account: acc })}
                            data-testid={`ops-checkin-btn-${acc.id}`}
                          >
                            <CalendarCheck2 className="size-3" />
                            签到
                          </Button>
                        )}
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!acc.enabled}
                          onClick={() => setConfirmAction({ kind: 'notices_account', account: acc })}
                          data-testid={`ops-notices-btn-${acc.id}`}
                        >
                          <Bell className="size-3" />
                          同步公告
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => openEditAccountDialog(acc)}
                          data-testid={`ops-edit-btn-${acc.id}`}
                        >
                          <Pencil className="size-3" />
                          设置
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() =>
                            setConfirmAction({
                              kind: 'delete_account',
                              id: acc.id,
                              label: acc.label,
                              base_url: acc.base_url,
                            })
                          }
                          data-testid={`ops-delete-btn-${acc.id}`}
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

        {/* Tab 2: Checkin Records */}
        <TabsContent value="checkins" className="space-y-3">
          {checkinsQuery.isLoading ? (
            <Skeleton className="h-36 w-full" />
          ) : checkins.length === 0 ? (
            <Empty className="border bg-card py-12" data-testid="ops-checkins-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <CalendarCheck2 className="size-4" />
                </EmptyMedia>
                <EmptyTitle>暂无签到记录</EmptyTitle>
                <EmptyDescription>最近 200 条账号签到结果与奖励记录会显示在这里。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : !isMobile ? (
            <div className="overflow-x-auto rounded-lg border bg-card">
              <Table data-testid="ops-checkins-table">
                <TableHeader className="bg-muted/50">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-4">自然日 (UTC+8)</TableHead>
                    <TableHead>账号</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead className="text-right">奖励</TableHead>
                    <TableHead className="pr-4 text-right">记录时间</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {checkins.map((row, idx) => {
                    const acc = accountById.get(row.account_id);
                    return (
                      <TableRow key={`${row.account_id}-${row.day}-${idx}`}>
                        <TableCell className="pl-4 font-mono text-xs">{row.day}</TableCell>
                        <TableCell className="text-xs font-medium">
                          {acc?.label ?? `账号 #${row.account_id}`}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={row.status === 'failed' ? 'destructive' : 'secondary'}
                            className="text-[11px]"
                          >
                            {CHECKIN_STATUS_LABELS[row.status] ?? row.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums">
                          {row.reward !== null ? formatRewardAmount(row.reward, row.unit) : '未知'}
                        </TableCell>
                        <TableCell className="pr-4 text-right font-mono text-xs text-muted-foreground tabular-nums">
                          {formatUnixTime(row.created_at)}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          ) : (
            <div className="divide-y divide-border overflow-hidden rounded-lg border bg-card">
              {checkins.map((row, idx) => {
                const acc = accountById.get(row.account_id);
                return (
                  <div key={`${row.account_id}-${row.day}-${idx}`} className="space-y-1 px-3 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{acc?.label ?? `账号 #${row.account_id}`}</span>
                      <Badge variant={row.status === 'failed' ? 'destructive' : 'secondary'} className="text-[11px]">
                        {CHECKIN_STATUS_LABELS[row.status] ?? row.status}
                      </Badge>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span className="font-mono">{row.day}</span>
                      <span className="font-mono">
                        奖励：{row.reward !== null ? formatRewardAmount(row.reward, row.unit) : '未知'}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </TabsContent>

        {/* Tab 3: Site Notices (plain text only) */}
        <TabsContent value="notices" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">公告仅以纯文本展示，不渲染 HTML。</span>
            <Button
              size="xs"
              variant={onlyUnreadNotices ? 'default' : 'outline'}
              onClick={() => setOnlyUnreadNotices((v) => !v)}
              data-testid="ops-notices-unread-filter"
            >
              {onlyUnreadNotices ? '仅看未读' : '全部公告'}
            </Button>
          </div>

          {noticesQuery.isLoading ? (
            <Skeleton className="h-36 w-full" />
          ) : visibleNotices.length === 0 ? (
            <Empty className="border bg-card py-12" data-testid="ops-notices-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Bell className="size-4" />
                </EmptyMedia>
                <EmptyTitle>{onlyUnreadNotices ? '暂无未读公告' : '暂无站点公告'}</EmptyTitle>
                <EmptyDescription>在面板账号卡片中开启自动公告或手动同步后展示。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="space-y-2" data-testid="ops-notices-list">
              {visibleNotices.map((n) => {
                const acc = accountById.get(n.account_id);
                const isUnread = n.read_at === null;
                return (
                  <Card key={n.id} data-testid={`ops-notice-card-${n.id}`}>
                    <CardContent className="space-y-2 pt-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-medium">{acc?.label ?? `账号 #${n.account_id}`}</span>
                          <Badge variant={isUnread ? 'default' : 'outline'} className="text-[10px]">
                            {isUnread ? '未读' : '已读'}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {formatUnixTime(n.created_at)}
                          </span>
                          {isUnread && (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={markNoticeRead.isPending}
                              onClick={() =>
                                markNoticeRead.mutate(n.id, {
                                  onSuccess: () => toast.success('已标记公告为已读'),
                                  onError: (e) => toast.error(e instanceof Error ? e.message : '操作失败'),
                                })
                              }
                              data-testid={`ops-notice-read-btn-${n.id}`}
                            >
                              <Check className="size-3" />
                              标为已读
                            </Button>
                          )}
                        </div>
                      </div>
                      <pre className="rounded-md bg-muted/40 p-2.5 font-sans text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                        {n.content}
                      </pre>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>

        {/* Tab 4: Standard OAuth */}
        <TabsContent value="oauth" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              标准 OAuth 授权码 + S256 PKCE，支持 Codex、Claude、Gemini CLI、Antigravity 四类。回调地址默认{' '}
              <code className="font-mono">{DEFAULT_OAUTH_REDIRECT_URI}</code>。
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                onClick={() => openOAuthCompleteDialog('')}
                data-testid="ops-oauth-complete-open-btn"
              >
                手动完成授权
              </Button>
              <Button
                size="sm"
                disabled={httpsUpstreams.length === 0}
                onClick={openOAuthStartDialog}
                data-testid="ops-oauth-start-open-btn"
              >
                <Plus className="size-4" />
                新增 OAuth 授权
              </Button>
            </div>
          </div>

          {/* One-time authorization link banner (cleared when closed) */}
          {oauthLaunchResult && (
            <Alert data-testid="ops-oauth-launch-banner">
              <ShieldCheck className="size-4" />
              <AlertDescription className="space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    已生成一次性授权链接（到期：{formatUnixTime(oauthLaunchResult.expires_at)}）
                  </span>
                  <Button size="xs" variant="ghost" onClick={() => setOAuthLaunchResult(null)}>
                    关闭并清除
                  </Button>
                </div>
                <p className="text-muted-foreground">
                  请在新窗口完成授权；回调直达本机网关将自动完成，若无法自动回调可点击右侧使用本次 state 手动提交授权码。请勿将链接发给他人。
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button asChild size="xs">
                    <a
                      href={oauthLaunchResult.authorization_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="ops-oauth-open-link"
                    >
                      <ExternalLink className="size-3" />
                      打开授权页
                    </a>
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => openOAuthCompleteDialog(oauthLaunchResult.state)}
                    data-testid="ops-oauth-manual-from-launch-btn"
                  >
                    填入 State 手动完成
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          )}

          {oauthPending.length > 0 && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-xs font-medium text-muted-foreground">进行中的授权会话</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1.5 text-xs">
                {oauthPending.map((p, idx) => (
                  <div
                    key={`${p.provider}-${p.label}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <Badge variant="outline" className="text-[10px]">
                        {OAUTH_PROVIDER_LABELS[p.provider] ?? p.provider}
                      </Badge>
                      <span className="font-medium">{p.label}</span>
                      <span className="text-muted-foreground">
                        · {upstreamMap.get(p.upstream_id)?.name ?? `#${p.upstream_id}`}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      截止 {formatUnixTime(p.expires_at)}
                    </span>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          {oauthStatusQuery.isLoading ? (
            <Skeleton className="h-36 w-full" />
          ) : oauthAccounts.length === 0 ? (
            <Empty className="border bg-card py-12" data-testid="ops-oauth-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ShieldCheck className="size-4" />
                </EmptyMedia>
                <EmptyTitle>暂无 OAuth 托管账号</EmptyTitle>
                <EmptyDescription>连接标准 OAuth 客户端后，访问令牌将写入对应上游凭据池并支持过期前自动刷新。</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="grid grid-cols-1 gap-3" data-testid="ops-oauth-list">
              {oauthAccounts.map((oa) => {
                const fullAcc = accountById.get(oa.id);
                const baseUrl = fullAcc?.base_url ?? upstreamMap.get(oa.upstream_id)?.base_url ?? '';
                const siteName = upstreamMap.get(oa.upstream_id)?.name ?? `站点 #${oa.upstream_id}`;
                return (
                  <Card key={oa.id} data-testid={`ops-oauth-card-${oa.id}`}>
                    <CardContent className="space-y-2.5 pt-4 text-xs">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium">{oa.label}</span>
                            <Badge variant="outline" className="text-[11px]">
                              {OAUTH_PROVIDER_LABELS[oa.provider] ?? oa.provider}
                            </Badge>
                            <Badge variant={oa.enabled ? 'secondary' : 'outline'} className="text-[11px]">
                              {oa.enabled ? '已启用' : '已停用'}
                            </Badge>
                            {oa.credential_id !== null && (
                              <Badge variant="outline" className="font-mono text-[10px]">
                                凭据 #{oa.credential_id}
                              </Badge>
                            )}
                          </div>
                          <div className="font-mono text-[11px] text-muted-foreground break-all">
                            {siteName} · {baseUrl}
                          </div>
                        </div>
                        <Switch
                          checked={oa.enabled}
                          disabled={!baseUrl}
                          onCheckedChange={(checked) =>
                            setConfirmAction({
                              kind: 'oauth_toggle',
                              id: oa.id,
                              label: oa.label,
                              base_url: baseUrl,
                              nextEnabled: checked,
                            })
                          }
                          aria-label={`切换 OAuth 账号 ${oa.label} 启用状态`}
                          data-testid={`ops-oauth-toggle-${oa.id}`}
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                        <span>凭据到期：{formatUnixTime(oa.expires_at)}</span>
                        <span>上次刷新：{formatUnixTime(oa.last_refresh)}</span>
                      </div>

                      {oa.last_error && (
                        <Alert variant="destructive" className="py-2">
                          <AlertDescription className="text-xs break-all">{oa.last_error}</AlertDescription>
                        </Alert>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5 border-t pt-2">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!oa.enabled || !baseUrl}
                          onClick={() =>
                            setConfirmAction({
                              kind: 'oauth_refresh',
                              id: oa.id,
                              label: oa.label,
                              base_url: baseUrl,
                            })
                          }
                          data-testid={`ops-oauth-refresh-${oa.id}`}
                        >
                          <RefreshCw className="size-3" />
                          手动刷新凭据
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() =>
                            setConfirmAction({
                              kind: 'delete_account',
                              id: oa.id,
                              label: oa.label,
                              base_url: baseUrl,
                            })
                          }
                          data-testid={`ops-oauth-delete-${oa.id}`}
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
      </Tabs>

      {/* Desensitized Token Inventory Sheet */}
      <Sheet open={Boolean(tokensAccount)} onOpenChange={(open) => !open && setTokensAccount(null)}>
        <SheetContent side="right" data-testid="ops-tokens-sheet" className="w-full overflow-y-auto sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>令牌脱敏清单：{tokensAccount?.label}</SheetTitle>
            <SheetDescription>仅展示最近一次成功同步的远端 ID 与状态，不返回任何上游密钥原文。</SheetDescription>
          </SheetHeader>
          <div className="space-y-3 p-4">
            {tokensQuery.isLoading ? (
              <Skeleton className="h-32 w-full" />
            ) : (tokensQuery.data ?? []).length === 0 ? (
              <Empty className="border py-8">
                <EmptyHeader>
                  <EmptyTitle>暂无已同步令牌清单</EmptyTitle>
                  <EmptyDescription>请先对该面板账号执行一次令牌同步。</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="divide-y rounded-lg border">
                {(tokensQuery.data ?? []).map((tok) => (
                  <div key={tok.remote_id} className="space-y-1 px-3 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-medium">远端 ID: {tok.remote_id}</span>
                      <Badge variant="outline" className="text-[11px]">
                        {TOKEN_INVENTORY_STATUS_LABELS[tok.status] ?? tok.status}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
                      <span>{tok.credential_id !== null ? `本地凭据 #${tok.credential_id}` : '未关联本地凭据'}</span>
                      <span>更新：{formatUnixTime(tok.updated_at)}</span>
                    </div>
                    {tok.expires_at !== null && (
                      <div className="text-[11px] text-muted-foreground">
                        到期：{formatUnixTime(tok.expires_at)}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>

      {/* Create Panel Account Dialog */}
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) setCreateToken('');
        }}
      >
        <DialogContent
          data-testid="ops-create-account-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-lg"
        >
          <DialogHeader>
            <DialogTitle>添加托管面板账号</DialogTitle>
            <DialogDescription>启用与自动任务默认关闭，提交前将确认目标站点与任务范围。</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>关联 HTTPS 上游 *</FieldLabel>
                <Select value={createUpstreamId} onValueChange={setCreateUpstreamId}>
                  <SelectTrigger className="w-full" data-testid="ops-create-upstream">
                    <SelectValue placeholder="选择上游站点" />
                  </SelectTrigger>
                  <SelectContent>
                    {httpsUpstreams.map((u) => (
                      <SelectItem key={u.id} value={String(u.id)}>
                        #{u.id} {u.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel>面板类型 *</FieldLabel>
                <Select
                  value={createProvider}
                  onValueChange={(v) => {
                    const p = v as PanelProvider;
                    setCreateProvider(p);
                    if (p === 'sub2api') setCreateAutoCheckin(false);
                  }}
                >
                  <SelectTrigger className="w-full" data-testid="ops-create-provider">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PANEL_PROVIDERS.map((p) => (
                      <SelectItem key={p} value={p}>
                        {PANEL_PROVIDER_LABELS[p]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="ops-acc-label">账号备注 *</FieldLabel>
                <Input
                  id="ops-acc-label"
                  value={createLabel}
                  onChange={(e) => setCreateLabel(e.target.value)}
                  placeholder="例如：主站管理员账号"
                  data-testid="ops-create-label"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="ops-acc-uid">站点用户 ID（可选）</FieldLabel>
                <Input
                  id="ops-acc-uid"
                  inputMode="numeric"
                  value={createUserId}
                  onChange={(e) => setCreateUserId(e.target.value)}
                  placeholder="New API 需要时填写"
                  data-testid="ops-create-userid"
                />
              </Field>
            </div>

            <Field>
              <FieldLabel htmlFor="ops-acc-token">面板访问令牌 *</FieldLabel>
              <Input
                id="ops-acc-token"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={createToken}
                onChange={(e) => setCreateToken(e.target.value)}
                placeholder="服务端加密保存，前端不缓存不回显"
                data-testid="ops-create-token"
              />
            </Field>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                <FieldContent>
                  <FieldLabel htmlFor="ops-c-en">启用账号</FieldLabel>
                </FieldContent>
                <Switch id="ops-c-en" checked={createEnabled} onCheckedChange={setCreateEnabled} />
              </Field>
              <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                <FieldContent>
                  <FieldLabel htmlFor="ops-c-sync">自动同步令牌（15m）</FieldLabel>
                </FieldContent>
                <Switch id="ops-c-sync" checked={createAutoSync} onCheckedChange={setCreateAutoSync} />
              </Field>
              <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                <FieldContent>
                  <FieldLabel htmlFor="ops-c-checkin">自动签到（每日）</FieldLabel>
                </FieldContent>
                <Switch
                  id="ops-c-checkin"
                  disabled={createProvider === 'sub2api'}
                  checked={createProvider === 'sub2api' ? false : createAutoCheckin}
                  onCheckedChange={setCreateAutoCheckin}
                />
              </Field>
              <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                <FieldContent>
                  <FieldLabel htmlFor="ops-c-notice">自动拉取公告（30m）</FieldLabel>
                </FieldContent>
                <Switch id="ops-c-notice" checked={createAutoNotice} onCheckedChange={setCreateAutoNotice} />
              </Field>
            </div>

            {createError && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{createError}</AlertDescription>
              </Alert>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="button" onClick={handlePrepareCreateAccount} data-testid="ops-create-next-btn">
                下一步确认
              </Button>
            </DialogFooter>
          </FieldGroup>
        </DialogContent>
      </Dialog>

      {/* Edit Panel Account Dialog */}
      <Dialog
        open={Boolean(editAccount)}
        onOpenChange={(open) => {
          if (!open) {
            setEditAccount(null);
            setEditToken('');
          }
        }}
      >
        <DialogContent
          data-testid="ops-edit-account-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>账号设置：{editAccount?.label}</DialogTitle>
            <DialogDescription className="font-mono text-xs break-all">{editAccount?.base_url}</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
              <FieldContent>
                <FieldLabel htmlFor="ops-e-en">启用账号</FieldLabel>
              </FieldContent>
              <Switch id="ops-e-en" checked={editEnabled} onCheckedChange={setEditEnabled} />
            </Field>

            {editAccount && isPanelProvider(editAccount.provider) && (
              <>
                <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                  <FieldContent>
                    <FieldLabel htmlFor="ops-e-sync">自动同步令牌</FieldLabel>
                  </FieldContent>
                  <Switch id="ops-e-sync" checked={editAutoSync} onCheckedChange={setEditAutoSync} />
                </Field>
                {editAccount.provider !== 'sub2api' && (
                  <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                    <FieldContent>
                      <FieldLabel htmlFor="ops-e-checkin">自动签到</FieldLabel>
                    </FieldContent>
                    <Switch id="ops-e-checkin" checked={editAutoCheckin} onCheckedChange={setEditAutoCheckin} />
                  </Field>
                )}
                <Field orientation="horizontal" className="justify-between rounded-md border px-3 py-2">
                  <FieldContent>
                    <FieldLabel htmlFor="ops-e-notice">自动公告</FieldLabel>
                  </FieldContent>
                  <Switch id="ops-e-notice" checked={editAutoNotice} onCheckedChange={setEditAutoNotice} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="ops-e-token">更换面板令牌（留空不改）</FieldLabel>
                  <Input
                    id="ops-e-token"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={editToken}
                    onChange={(e) => setEditToken(e.target.value)}
                    placeholder="仅在需要替换时填写"
                  />
                </Field>
              </>
            )}

            {editError && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{editError}</AlertDescription>
              </Alert>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditAccount(null)}>
                取消
              </Button>
              <Button type="button" onClick={handlePrepareEditAccount} data-testid="ops-edit-next-btn">
                下一步确认
              </Button>
            </DialogFooter>
          </FieldGroup>
        </DialogContent>
      </Dialog>

      {/* OAuth Start Dialog */}
      <Dialog
        open={oauthStartOpen}
        onOpenChange={(open) => {
          setOAuthStartOpen(open);
          if (!open) setOAuthClientSecret('');
        }}
      >
        <DialogContent
          data-testid="ops-oauth-start-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-lg"
        >
          <DialogHeader>
            <DialogTitle>发起标准 OAuth 授权</DialogTitle>
            <DialogDescription>需使用自行注册的标准授权码 + S256 PKCE 客户端，未内置私有凭据。</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>账号类别 *</FieldLabel>
                <Select value={oauthProvider} onValueChange={(v) => setOAuthProvider(v as OAuthProvider)}>
                  <SelectTrigger className="w-full" data-testid="ops-oauth-provider">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {OAUTH_PROVIDERS.map((p) => (
                      <SelectItem key={p} value={p}>
                        {OAUTH_PROVIDER_LABELS[p]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel>关联 HTTPS 上游 *</FieldLabel>
                <Select value={oauthUpstreamId} onValueChange={setOAuthUpstreamId}>
                  <SelectTrigger className="w-full" data-testid="ops-oauth-upstream">
                    <SelectValue placeholder="选择上游站点" />
                  </SelectTrigger>
                  <SelectContent>
                    {httpsUpstreams.map((u) => (
                      <SelectItem key={u.id} value={String(u.id)}>
                        #{u.id} {u.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="oa-label">账号备注 *</FieldLabel>
                <Input
                  id="oa-label"
                  value={oauthLabel}
                  onChange={(e) => setOAuthLabel(e.target.value)}
                  placeholder="例如：codex-main"
                  data-testid="ops-oauth-label"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="oa-cid">Client ID *</FieldLabel>
                <Input
                  id="oa-cid"
                  value={oauthClientId}
                  onChange={(e) => setOAuthClientId(e.target.value)}
                  data-testid="ops-oauth-client-id"
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel>客户端鉴权方式</FieldLabel>
                <Select value={oauthClientAuth} onValueChange={(v) => setOAuthClientAuth(v as OAuthClientAuth)}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="body">body（默认）</SelectItem>
                    <SelectItem value="basic">basic（需 Secret）</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel htmlFor="oa-secret">Client Secret（可选）</FieldLabel>
                <Input
                  id="oa-secret"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={oauthClientSecret}
                  onChange={(e) => setOAuthClientSecret(e.target.value)}
                  data-testid="ops-oauth-client-secret"
                />
              </Field>
            </div>

            <Field>
              <FieldLabel htmlFor="oa-auth-url">授权端点 Authorize URL (HTTPS) *</FieldLabel>
              <Input
                id="oa-auth-url"
                value={oauthAuthorizeUrl}
                onChange={(e) => setOAuthAuthorizeUrl(e.target.value)}
                placeholder="https://provider.example.com/oauth/authorize"
                data-testid="ops-oauth-authorize-url"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="oa-token-url">令牌端点 Token URL (HTTPS) *</FieldLabel>
              <Input
                id="oa-token-url"
                value={oauthTokenUrl}
                onChange={(e) => setOAuthTokenUrl(e.target.value)}
                placeholder="https://provider.example.com/oauth/token"
                data-testid="ops-oauth-token-url"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="oa-redirect">回环回调地址 Redirect URI *</FieldLabel>
              <Input
                id="oa-redirect"
                value={oauthRedirectUri}
                onChange={(e) => setOAuthRedirectUri(e.target.value)}
                data-testid="ops-oauth-redirect-uri"
              />
              <FieldDescription className="text-[11px]">
                必须为 http://127.0.0.1:&lt;端口&gt;/oauth/callback。
              </FieldDescription>
            </Field>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="oa-scope">Scope（可选）</FieldLabel>
                <Input id="oa-scope" value={oauthScope} onChange={(e) => setOAuthScope(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel>access_type</FieldLabel>
                <Select
                  value={oauthAccessType || 'none'}
                  onValueChange={(v) => setOAuthAccessType(v === 'none' ? '' : (v as OAuthAccessType))}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">默认</SelectItem>
                    <SelectItem value="offline">offline</SelectItem>
                    <SelectItem value="online">online</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field>
                <FieldLabel>prompt</FieldLabel>
                <Select
                  value={oauthPrompt || 'none'}
                  onValueChange={(v) => setOAuthPrompt(v === 'none' ? '' : (v as OAuthPrompt))}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">默认</SelectItem>
                    <SelectItem value="consent">consent</SelectItem>
                    <SelectItem value="select_account">select_account</SelectItem>
                    <SelectItem value="login">login</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>

            {oauthStartError && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{oauthStartError}</AlertDescription>
              </Alert>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOAuthStartOpen(false)}>
                取消
              </Button>
              <Button type="button" onClick={handlePrepareOAuthStart} data-testid="ops-oauth-start-next-btn">
                下一步确认
              </Button>
            </DialogFooter>
          </FieldGroup>
        </DialogContent>
      </Dialog>

      {/* OAuth Manual Complete Dialog */}
      <Dialog
        open={oauthCompleteOpen}
        onOpenChange={(open) => {
          setOAuthCompleteOpen(open);
          if (!open) {
            setOAuthStateInput('');
            setOAuthCodeInput('');
          }
        }}
      >
        <DialogContent
          data-testid="ops-oauth-complete-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>手动完成 OAuth 授权</DialogTitle>
            <DialogDescription>提交本次授权产生的 state 与授权码 code，提交后立即清空输入。</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="oa-c-state">State *</FieldLabel>
              <Input
                id="oa-c-state"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={oauthStateInput}
                onChange={(e) => setOAuthStateInput(e.target.value)}
                data-testid="ops-oauth-complete-state"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="oa-c-code">授权码 Code *</FieldLabel>
              <Input
                id="oa-c-code"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={oauthCodeInput}
                onChange={(e) => setOAuthCodeInput(e.target.value)}
                data-testid="ops-oauth-complete-code"
              />
            </Field>
            {oauthCompleteError && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{oauthCompleteError}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOAuthCompleteOpen(false)}>
                取消
              </Button>
              <Button type="button" onClick={handlePrepareOAuthComplete} data-testid="ops-oauth-complete-next-btn">
                下一步确认
              </Button>
            </DialogFooter>
          </FieldGroup>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(confirmAction && confirmDialogMeta)}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        title={confirmDialogMeta?.title ?? ''}
        description={confirmDialogMeta?.description ?? ''}
        confirmLabel={confirmDialogMeta?.confirmLabel ?? '确认'}
        destructive={confirmDialogMeta?.destructive ?? false}
        isPending={confirmBusy}
        onConfirm={executeConfirmedAction}
        testId="ops-confirm-dialog"
        confirmTestId="ops-confirm-ok-btn"
      />
    </div>
  );
}
