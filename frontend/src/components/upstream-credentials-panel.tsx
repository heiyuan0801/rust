// 职责: 在上游详情抽屉内提供多密钥池管理（增删改、主/辅密钥启停、独立计费同步、逐 Key 健康状态）及 New API 个人核价（POST /admin/ops/newapi/verify）。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/pages/upstreams-page.tsx
//   frontend/src/components/confirm-dialog.tsx
//   frontend/src/components/ui/dialog.tsx
// 注意事项:
//   主密钥 id=0 在此处仅允许启停，不可删除或覆盖；New API 个人核价必须显式勾选 confirm: true，关闭弹窗即清除面板令牌。

import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertCircle,
  BadgeCheck,
  KeyRound,
  Pencil,
  Plus,
  Trash2,
  Wallet,
} from 'lucide-react';
import {
  useAddUpstreamCredentialMutation,
  useDeleteUpstreamCredentialMutation,
  usePatchUpstreamCredentialMutation,
  useSyncCredentialBillingMutation,
  useUpstreamCredentialsQuery,
  useVerifyNewApiBillingMutation,
} from '@/api/hooks';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import {
  BILLING_SOURCE_LABELS,
  BLOCKED_REASON_LABELS,
  formatBillingBalance,
  formatMultiplierValue,
  HEALTH_STATE_LABELS,
  type NewApiVerifyResult,
  type RoutingModelState,
  type UpstreamCredentialItem,
  type UpstreamItem,
} from '@/lib/gateway';

interface UpstreamCredentialsPanelProps {
  upstream: UpstreamItem;
  routingRows: readonly RoutingModelState[];
  isAdmin: boolean;
}

export function UpstreamCredentialsPanel({
  upstream,
  routingRows,
  isAdmin,
}: UpstreamCredentialsPanelProps) {
  const credsQuery = useUpstreamCredentialsQuery(upstream.id, true);
  const addCred = useAddUpstreamCredentialMutation();
  const patchCred = usePatchUpstreamCredentialMutation();
  const deleteCred = useDeleteUpstreamCredentialMutation();
  const syncCredBilling = useSyncCredentialBillingMutation();
  const verifyNewApi = useVerifyNewApiBillingMutation();

  const credentials = credsQuery.data ?? [];

  // Aggregate per-credential health from GET /admin/routing
  const credHealthMap = useMemo(() => {
    const map = new Map<number, { open: number; healthy: number; degraded: number; blocked: string | null }>();
    for (const row of routingRows) {
      if (row.upstream_id !== upstream.id || !Array.isArray(row.credentials)) continue;
      for (const c of row.credentials) {
        const cur = map.get(c.credential_id) ?? { open: 0, healthy: 0, degraded: 0, blocked: null };
        if (c.blocked_reason && !cur.blocked) cur.blocked = c.blocked_reason;
        if (c.health.state === 'open') cur.open += 1;
        else if (c.health.state === 'healthy') cur.healthy += 1;
        else if (c.health.state === 'degraded' || c.health.state === 'half_open') cur.degraded += 1;
        map.set(c.credential_id, cur);
      }
    }
    return map;
  }, [routingRows, upstream.id]);

  // Add / edit credential modal
  const [credModalOpen, setCredModalOpen] = useState(false);
  const [editingCred, setEditingCred] = useState<UpstreamCredentialItem | null>(null);
  const [credLabel, setCredLabel] = useState('');
  const [credApiKey, setCredApiKey] = useState('');
  const [credError, setCredError] = useState('');

  const [togglingId, setTogglingId] = useState<number | null>(null);
  const [syncingId, setSyncingId] = useState<number | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<UpstreamCredentialItem | null>(null);

  // New API personal price verification modal
  const [verifyTarget, setVerifyTarget] = useState<UpstreamCredentialItem | null>(null);
  const [verifyAccessToken, setVerifyAccessToken] = useState('');
  const [verifyUserId, setVerifyUserId] = useState('');
  const [verifyTokenId, setVerifyTokenId] = useState('');
  const [verifyConfirm, setVerifyConfirm] = useState(false);
  const [verifyError, setVerifyError] = useState('');
  const [verifyResult, setVerifyResult] = useState<NewApiVerifyResult | null>(null);

  const openAddCred = () => {
    setEditingCred(null);
    setCredLabel('');
    setCredApiKey('');
    setCredError('');
    setCredModalOpen(true);
  };

  const openEditCred = (c: UpstreamCredentialItem) => {
    setEditingCred(c);
    setCredLabel(c.label);
    setCredApiKey('');
    setCredError('');
    setCredModalOpen(true);
  };

  const handleSaveCred = async (e: React.FormEvent) => {
    e.preventDefault();
    setCredError('');
    const label = credLabel.trim();
    const api_key = credApiKey.trim();
    if (!editingCred && !api_key) {
      setCredError('请输入上游 API Key。');
      return;
    }
    try {
      if (editingCred) {
        await patchCred.mutateAsync({
          upstreamId: upstream.id,
          credentialId: editingCred.id,
          base_url: upstream.base_url,
          label,
          ...(api_key ? { api_key } : {}),
        });
        toast.success('已更新密钥池条目');
      } else {
        await addCred.mutateAsync({
          upstreamId: upstream.id,
          base_url: upstream.base_url,
          label: label || `备用 Key`,
          api_key,
          enabled: true,
        });
        toast.success('已添加备用密钥到密钥池');
      }
      setCredApiKey('');
      setCredModalOpen(false);
    } catch (err) {
      setCredError(err instanceof Error ? err.message : '保存密钥失败');
    }
  };

  const handleToggleCred = async (c: UpstreamCredentialItem, nextEnabled: boolean) => {
    setTogglingId(c.id);
    try {
      await patchCred.mutateAsync({
        upstreamId: upstream.id,
        credentialId: c.id,
        enabled: nextEnabled,
      });
      toast.success(nextEnabled ? `已启用密钥 ${c.label || c.key_hint}` : `已停用密钥 ${c.label || c.key_hint}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '切换密钥状态失败');
    } finally {
      setTogglingId(null);
    }
  };

  const handleSyncCredBilling = async (c: UpstreamCredentialItem) => {
    setSyncingId(c.id);
    try {
      const res = await syncCredBilling.mutateAsync({
        upstreamId: upstream.id,
        credentialId: c.id,
      });
      if (res.billing.error) {
        toast.warning(`密钥 ${c.key_hint} 查余额返回异常：${res.billing.error}`);
      } else {
        toast.success(
          `密钥 ${c.key_hint} 余额 ${formatBillingBalance(res.billing.balance, res.billing.currency)}`
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '同步密钥报价失败');
    } finally {
      setSyncingId(null);
    }
  };

  const handleDeleteCred = async () => {
    if (!deleteTarget) return;
    try {
      await deleteCred.mutateAsync({ upstreamId: upstream.id, credentialId: deleteTarget.id });
      toast.success(`已移除额外密钥 ${deleteTarget.label || deleteTarget.key_hint}`);
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除密钥失败');
    }
  };

  const openVerifyDialog = (c: UpstreamCredentialItem) => {
    setVerifyTarget(c);
    setVerifyAccessToken('');
    setVerifyUserId('');
    setVerifyTokenId('');
    setVerifyConfirm(false);
    setVerifyError('');
    setVerifyResult(null);
  };

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!verifyTarget) return;
    setVerifyError('');
    const access_token = verifyAccessToken.trim();
    if (!access_token) {
      setVerifyError('请输入 New API 个人面板 Access Token（仅用于本次一次性核价）。');
      return;
    }
    if (!verifyConfirm) {
      setVerifyError('请勾选确认向目标站点发送核价请求。');
      return;
    }
    const tokenIdNum = verifyTokenId.trim() ? Number(verifyTokenId.trim()) : undefined;
    if (tokenIdNum !== undefined && (!Number.isInteger(tokenIdNum) || tokenIdNum <= 0)) {
      setVerifyError('Token ID 须为正整数或留空。');
      return;
    }
    try {
      const res = await verifyNewApi.mutateAsync({
        upstream_id: upstream.id,
        base_url: upstream.base_url,
        credential_id: verifyTarget.id,
        access_token,
        ...(verifyUserId.trim() ? { user_id: verifyUserId.trim() } : {}),
        ...(tokenIdNum !== undefined ? { token_id: tokenIdNum } : {}),
        confirm: true,
      });
      setVerifyResult(res);
      setVerifyAccessToken('');
      toast.success('New API 个人核价完成');
    } catch (err) {
      setVerifyError(err instanceof Error ? err.message : '核价请求失败');
    }
  };

  const hasBillingProvider = (upstream.billing_provider ?? 'none') !== 'none';
  const isNewApi = upstream.billing_provider === 'newapi';

  return (
    <section className="space-y-2" data-testid="upstream-credentials-panel">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <KeyRound className="size-3.5" />
          密钥池（{credentials.length || upstream.credential_count || 1}）
        </h3>
        {isAdmin && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={openAddCred}
            data-testid="cred-add-btn"
          >
            <Plus className="size-3" />
            添加备用 Key
          </Button>
        )}
      </div>

      {credsQuery.isLoading ? (
        <Skeleton className="h-16 w-full" />
      ) : credsQuery.isError ? (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertDescription className="text-xs">{credsQuery.error.message}</AlertDescription>
        </Alert>
      ) : (
        <div className="divide-y divide-border rounded-lg border">
          {credentials.map((c) => {
            const isPrimary = c.id === 0;
            const b = c.billing;
            const mult = formatMultiplierValue(b?.multiplier);
            const h = credHealthMap.get(c.id);
            const healthLabel = h?.blocked
              ? BLOCKED_REASON_LABELS[h.blocked] ?? h.blocked
              : h && h.open > 0
                ? `${HEALTH_STATE_LABELS.open} (${h.open})`
                : h && h.degraded > 0
                  ? `${HEALTH_STATE_LABELS.degraded} (${h.degraded})`
                  : h && h.healthy > 0
                    ? `${HEALTH_STATE_LABELS.healthy} (${h.healthy})`
                    : '未检测';

            return (
              <div
                key={c.id}
                data-testid={`cred-row-${c.id}`}
                className="space-y-1.5 px-3 py-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                      {c.label || (isPrimary ? '主密钥' : `备用 Key #${c.id}`)}
                    </span>
                    {isPrimary && (
                      <Badge variant="secondary" className="text-[10px] font-normal">
                        主 Key
                      </Badge>
                    )}
                    <code className="font-mono text-[11px] text-muted-foreground">{c.key_hint}</code>
                  </div>
                  {isAdmin ? (
                    <Switch
                      size="sm"
                      checked={c.enabled}
                      disabled={togglingId === c.id}
                      onCheckedChange={(checked) => void handleToggleCred(c, checked)}
                      aria-label={`切换密钥 ${c.label || c.key_hint}`}
                      data-testid={`cred-toggle-${c.id}`}
                    />
                  ) : (
                    <Badge variant="outline" className="text-[10px] font-normal">
                      {c.enabled ? '已启用' : '已停用'}
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                  <span>状态：{healthLabel}</span>
                  <span className="font-mono text-foreground tabular-nums">
                    {hasBillingProvider || b?.balance !== null
                      ? formatBillingBalance(b?.balance, b?.currency)
                      : '未启用计费'}
                    {' · '}
                    {mult ?? '未知倍率'}
                  </span>
                </div>

                {b?.error && <div className="text-[11px] text-destructive [overflow-wrap:anywhere]">{b.error}</div>}

                {isAdmin && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    {hasBillingProvider && (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={syncingId === c.id}
                        onClick={() => void handleSyncCredBilling(c)}
                        data-testid={`cred-sync-billing-${c.id}`}
                      >
                        <Wallet className="size-3" />
                        {syncingId === c.id ? '同步中' : '同步报价'}
                      </Button>
                    )}
                    {isNewApi && (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => openVerifyDialog(c)}
                        data-testid={`cred-newapi-verify-${c.id}`}
                      >
                        <BadgeCheck className="size-3" />
                        New API 核价
                      </Button>
                    )}
                    {!isPrimary && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => openEditCred(c)}
                          data-testid={`cred-edit-${c.id}`}
                        >
                          <Pencil className="size-3" />
                          编辑
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => setDeleteTarget(c)}
                          data-testid={`cred-delete-${c.id}`}
                        >
                          <Trash2 className="size-3" />
                          移除
                        </Button>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Add / Edit Extra Credential Dialog */}
      <Dialog
        open={credModalOpen}
        onOpenChange={(open) => {
          if (!open) setCredApiKey('');
          setCredModalOpen(open);
        }}
      >
        <DialogContent
          data-testid="cred-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>{editingCred ? '编辑备用密钥' : '添加备用密钥'}</DialogTitle>
            <DialogDescription>同站多把等价 Key 轮换使用，各自独立同步余额与冷却。</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSaveCred} noValidate>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="cred-label">备注名称</FieldLabel>
                <Input
                  id="cred-label"
                  value={credLabel}
                  onChange={(e) => setCredLabel(e.target.value)}
                  placeholder="例如：备用账号 2"
                  data-testid="cred-label-input"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="cred-key">
                  上游 API Key {!editingCred && '*'}
                </FieldLabel>
                <Input
                  id="cred-key"
                  type="password"
                  autoComplete="off"
                  value={credApiKey}
                  onChange={(e) => setCredApiKey(e.target.value)}
                  placeholder={editingCred ? '留空保持原密钥不变' : '加密保存，永不回显'}
                  className="font-mono text-xs"
                  data-testid="cred-key-input"
                />
              </Field>
              {credError && <FieldError>{credError}</FieldError>}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setCredModalOpen(false)}>
                  取消
                </Button>
                <Button
                  type="submit"
                  disabled={addCred.isPending || patchCred.isPending}
                  data-testid="cred-submit-btn"
                >
                  保存
                </Button>
              </DialogFooter>
            </FieldGroup>
          </form>
        </DialogContent>
      </Dialog>

      {/* New API Personal Price Verification Dialog */}
      <Dialog
        open={Boolean(verifyTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setVerifyAccessToken('');
            setVerifyTarget(null);
            setVerifyResult(null);
          }
        }}
      >
        <DialogContent
          data-testid="newapi-verify-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>New API 个人核价</DialogTitle>
            <DialogDescription>
              向 <code className="font-mono text-xs">{upstream.base_url}</code> 发送单次核价查询，面板令牌仅本次使用、不入库。
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleVerifySubmit} noValidate>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="verify-token">面板 Access Token *</FieldLabel>
                <Input
                  id="verify-token"
                  type="password"
                  autoComplete="off"
                  value={verifyAccessToken}
                  onChange={(e) => setVerifyAccessToken(e.target.value)}
                  placeholder="仅本次核价使用，不会保存"
                  className="font-mono text-xs"
                  data-testid="newapi-verify-token-input"
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field>
                  <FieldLabel htmlFor="verify-uid">User ID（可选）</FieldLabel>
                  <Input
                    id="verify-uid"
                    value={verifyUserId}
                    onChange={(e) => setVerifyUserId(e.target.value)}
                    placeholder="需要时填写"
                    className="font-mono text-xs"
                    data-testid="newapi-verify-user-id-input"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="verify-tid">Token ID（可选）</FieldLabel>
                  <Input
                    id="verify-tid"
                    inputMode="numeric"
                    value={verifyTokenId}
                    onChange={(e) => setVerifyTokenId(e.target.value)}
                    placeholder="留空自动匹配"
                    className="font-mono text-xs"
                    data-testid="newapi-verify-token-id-input"
                  />
                </Field>
              </div>

              <div className="flex items-start gap-2 rounded-lg border bg-muted/30 p-2.5">
                <Checkbox
                  id="verify-confirm"
                  checked={verifyConfirm}
                  onCheckedChange={(s) => setVerifyConfirm(s === true)}
                  data-testid="newapi-verify-confirm-checkbox"
                  className="mt-0.5 after:hidden"
                />
                <Label htmlFor="verify-confirm" className="cursor-pointer text-xs leading-relaxed font-normal">
                  确认向目标站发起只读核价请求（不保存面板令牌，自动分组报价不覆盖调度倍率）。
                </Label>
              </div>

              {verifyResult && (
                <div className="space-y-1 rounded-lg border bg-muted/30 p-3 text-xs" data-testid="newapi-verify-result">
                  <div>分组：{verifyResult.group_name ?? '未知'}</div>
                  <div className="font-mono">
                    有效倍率：{formatMultiplierValue(verifyResult.effective_ratio) ?? '未知'}
                  </div>
                  <div>
                    来源：{BILLING_SOURCE_LABELS[verifyResult.source] ?? (verifyResult.source || '无')}
                    {verifyResult.token_id ? ` · Token #${verifyResult.token_id}` : ''}
                  </div>
                </div>
              )}

              {verifyError && <FieldError>{verifyError}</FieldError>}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setVerifyTarget(null)}>
                  关闭
                </Button>
                <Button type="submit" disabled={verifyNewApi.isPending} data-testid="newapi-verify-submit-btn">
                  {verifyNewApi.isPending ? '核价中…' : '开始核价'}
                </Button>
              </DialogFooter>
            </FieldGroup>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="确认移除额外密钥"
        description={
          deleteTarget
            ? `确定从「${upstream.name}」密钥池移除「${deleteTarget.label || deleteTarget.key_hint}」吗？`
            : ''
        }
        isPending={deleteCred.isPending}
        onConfirm={handleDeleteCred}
      />
    </section>
  );
}
