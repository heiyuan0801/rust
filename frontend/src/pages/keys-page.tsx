// 职责: 下游密钥管理页，保留既有 CRUD 与 E2E 交互，按会话角色控制权限，扩展 Key 完整策略编辑、用量/预留重置及批量启停换组/设策略/重置/撤销功能。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/features/management/hooks.ts
//   frontend/src/features/management/helpers.ts
//   frontend/src/features/management/key-policy-fields.tsx
//   frontend/src/components/confirm-dialog.tsx
// 注意事项:
//   完整密钥仅在创建后展示一次，关闭弹窗立即清除。
//   GET /admin/session 使用 queryKey ['session']；仅 admin 可访问策略与全部写操作，operator 仅额外允许启停单把 Key，viewer 只读。

import { useMemo, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { Link } from '@tanstack/react-router';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  Pencil,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import {
  useCreateKeyMutation,
  useDeleteKeyMutation,
  useEditKeyMutation,
  useGroupsQuery,
  useKeysQuery,
  useUpstreamsQuery,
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
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Field, FieldContent, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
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
import { useIsMobile } from '@/hooks/use-mobile';
import { copyToClipboard } from '@/lib/clipboard';
import {
  formatMultiplierValue,
  formatUnixTime,
  GATEWAY_API_BASE,
  type DownstreamKeyItem,
} from '@/lib/gateway';
import {
  buildKeyPolicyPayload,
  DEFAULT_KEY_POLICY,
  formatIntegerNullable,
  formatUsdNullable,
  getKeyPagePermissions,
  keyPolicyToFormInput,
  type KeyPolicyFormInput,
} from '@/features/management/helpers';
import {
  useKeyPoliciesQuery,
  useKeysBatchMutation,
  useResetKeyUsageMutation,
  useSessionQuery,
  useUpdateKeyPolicyMutation,
} from '@/features/management/hooks';
import { KeyPolicyFields } from '@/features/management/key-policy-fields';
import type { KeyBatchPayload, KeyPolicyView } from '@/features/management/types';

const keyFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '请输入密钥名称')
    .max(80, '名称最多 80 个字符')
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), '名称不能包含控制字符'),
  group_id: z.string().regex(/^\d+$/, '请选择绑定分组'),
  enabled: z.boolean(),
});

type KeyFormValues = z.infer<typeof keyFormSchema>;

export function KeysPage() {
  const isMobile = useIsMobile();
  const sessionQuery = useSessionQuery(true);
  const permissions = useMemo(() => getKeyPagePermissions(sessionQuery.data), [sessionQuery.data]);

  const keysQuery = useKeysQuery(true);
  const groupsQuery = useGroupsQuery(true);
  const upstreamsQuery = useUpstreamsQuery(permissions.canManagePolicies);
  const policiesQuery = useKeyPoliciesQuery(permissions.canManagePolicies);

  const createKey = useCreateKeyMutation();
  const editKey = useEditKeyMutation();
  const deleteKey = useDeleteKeyMutation();
  const updatePolicy = useUpdateKeyPolicyMutation();
  const resetUsage = useResetKeyUsageMutation();
  const batchMutation = useKeysBatchMutation();

  const keys = keysQuery.data ?? [];
  const groups = groupsQuery.data ?? [];
  const upstreams = upstreamsQuery.data ?? [];
  const policies = policiesQuery.data ?? [];

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<DownstreamKeyItem | null>(null);
  const [formError, setFormError] = useState('');
  const [revealedSecret, setRevealedSecret] = useState('');
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [togglingId, setTogglingId] = useState<number | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DownstreamKeyItem | null>(null);

  // Policy drawer state (admin only)
  const [policyTarget, setPolicyTarget] = useState<DownstreamKeyItem | null>(null);
  const [policyForm, setPolicyForm] = useState<KeyPolicyFormInput>(() => keyPolicyToFormInput(DEFAULT_KEY_POLICY));
  const [policyError, setPolicyError] = useState('');
  const [resetConfirmTarget, setResetConfirmTarget] = useState<DownstreamKeyItem | null>(null);

  // Batch operations state (admin only)
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [batchGroupDialogOpen, setBatchGroupDialogOpen] = useState(false);
  const [batchGroupId, setBatchGroupId] = useState('');
  const [batchPolicyDialogOpen, setBatchPolicyDialogOpen] = useState(false);
  const [batchPolicyForm, setBatchPolicyForm] = useState<KeyPolicyFormInput>(() =>
    keyPolicyToFormInput(DEFAULT_KEY_POLICY)
  );
  const [batchPolicyError, setBatchPolicyError] = useState('');
  const [batchConfirm, setBatchConfirm] = useState<{
    title: string;
    description: string;
    destructive: boolean;
    payload: KeyBatchPayload;
  } | null>(null);

  const groupNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const policyMap = useMemo(() => {
    const map = new Map<number, KeyPolicyView>();
    for (const pv of policies) map.set(pv.key_id, pv);
    return map;
  }, [policies]);

  const activeSelectedIds = useMemo(() => {
    const valid = new Set(keys.map((k) => k.id));
    return selectedIds.filter((id) => valid.has(id));
  }, [keys, selectedIds]);

  const allSelected = keys.length > 0 && activeSelectedIds.length === keys.length;

  const {
    register,
    control,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<KeyFormValues>({
    resolver: zodResolver(keyFormSchema),
    defaultValues: { name: '', group_id: '', enabled: true },
  });

  const openCreateModal = () => {
    if (!permissions.canCreateOrDelete) return;
    if (groups.length === 0) {
      toast.error('请先创建至少一个分组，再创建下游密钥');
      return;
    }
    setEditing(null);
    setFormError('');
    reset({ name: '', group_id: String(groups[0].id), enabled: true });
    setModalOpen(true);
  };

  const openEditModal = (k: DownstreamKeyItem) => {
    if (!permissions.canEditDetails) return;
    setEditing(k);
    setFormError('');
    reset({ name: k.name, group_id: String(k.group_id), enabled: k.enabled });
    setModalOpen(true);
  };

  const openPolicySheet = (k: DownstreamKeyItem) => {
    if (!permissions.canManagePolicies) return;
    const view = policyMap.get(k.id);
    setPolicyTarget(k);
    setPolicyForm(keyPolicyToFormInput(view?.policy ?? DEFAULT_KEY_POLICY));
    setPolicyError('');
  };

  const onSubmit = async (values: KeyFormValues) => {
    setFormError('');
    const groupId = Number(values.group_id);
    try {
      if (editing) {
        await editKey.mutateAsync({
          id: editing.id,
          name: values.name,
          group_id: groupId,
          enabled: values.enabled,
        });
        toast.success(`已更新下游密钥「${values.name}」`);
        setModalOpen(false);
      } else {
        const created = await createKey.mutateAsync({ name: values.name, group_id: groupId });
        setModalOpen(false);
        setCopiedSecret(false);
        setRevealedSecret(created.key);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '操作失败');
    }
  };

  const handleToggleEnabled = async (k: DownstreamKeyItem, nextEnabled: boolean) => {
    if (!permissions.canToggleSingleKey) return;
    setTogglingId(k.id);
    try {
      await editKey.mutateAsync({ id: k.id, enabled: nextEnabled });
      toast.success(nextEnabled ? `已启用密钥「${k.name}」` : `已禁用密钥「${k.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '更新状态失败');
    } finally {
      setTogglingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deleteKey.mutateAsync(deleteTarget.id);
      toast.success(`已删除下游密钥「${deleteTarget.name}」`);
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除密钥失败');
    }
  };

  const handleSavePolicy = async () => {
    if (!policyTarget || !permissions.canManagePolicies) return;
    setPolicyError('');
    const built = buildKeyPolicyPayload(policyForm);
    if (!built.ok) {
      setPolicyError(built.error);
      return;
    }
    const existingView = policyMap.get(policyTarget.id);
    try {
      await updatePolicy.mutateAsync({
        id: policyTarget.id,
        revision: existingView?.revision,
        policy: built.value,
      });
      toast.success(`已更新密钥「${policyTarget.name}」策略`);
      setPolicyTarget(null);
    } catch (err) {
      setPolicyError(err instanceof Error ? err.message : '保存策略失败');
    }
  };

  const handleConfirmResetUsage = async () => {
    if (!resetConfirmTarget) return;
    try {
      await resetUsage.mutateAsync(resetConfirmTarget.id);
      toast.success(`已重置密钥「${resetConfirmTarget.name}」累计用量与可清预留`);
      setResetConfirmTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '重置用量失败');
      setResetConfirmTarget(null);
    }
  };

  const toggleSelectKey = (id: number, checked: boolean) => {
    setSelectedIds((prev) => (checked ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id)));
  };

  const toggleSelectAll = (checked: boolean) => {
    setSelectedIds(checked ? keys.map((k) => k.id) : []);
  };

  const triggerSimpleBatch = (action: 'enable' | 'disable' | 'reset_usage' | 'delete') => {
    if (activeSelectedIds.length === 0) return;
    const count = activeSelectedIds.length;
    const config = {
      enable: {
        title: `批量启用 ${count} 把密钥`,
        description: `确定启用已选中的 ${count} 把下游密钥吗？`,
        destructive: false,
      },
      disable: {
        title: `批量停用 ${count} 把密钥`,
        description: `确定停用已选中的 ${count} 把下游密钥吗？停用后相关客户端请求将被拒绝。`,
        destructive: true,
      },
      reset_usage: {
        title: `批量重置 ${count} 把密钥用量`,
        description: `确定清零已选 ${count} 把密钥的累计请求、已确认销售额和已结束预留？若任一密钥仍有在途请求，整批将回滚。`,
        destructive: true,
      },
      delete: {
        title: `批量撤销删除 ${count} 把密钥`,
        description: `确定永久撤销并删除已选中的 ${count} 把下游密钥吗？此操作不可恢复。`,
        destructive: true,
      },
    }[action];
    setBatchConfirm({
      ...config,
      payload: { ids: activeSelectedIds, action },
    });
  };

  const openBatchGroupDialog = () => {
    if (groups.length === 0) {
      toast.error('暂无可切换的目标分组');
      return;
    }
    setBatchGroupId(String(groups[0].id));
    setBatchGroupDialogOpen(true);
  };

  const prepareBatchGroupConfirm = () => {
    const gid = Number(batchGroupId);
    if (!Number.isInteger(gid) || gid <= 0) return;
    const gname = groupNameMap.get(gid) ?? `#${gid}`;
    setBatchGroupDialogOpen(false);
    setBatchConfirm({
      title: `批量切换 ${activeSelectedIds.length} 把密钥分组`,
      description: `确定将已选 ${activeSelectedIds.length} 把下游密钥全部切换到分组「${gname}」吗？`,
      destructive: false,
      payload: { ids: activeSelectedIds, action: 'set_group', group_id: gid },
    });
  };

  const openBatchPolicyDialog = () => {
    setBatchPolicyForm(keyPolicyToFormInput(DEFAULT_KEY_POLICY));
    setBatchPolicyError('');
    setBatchPolicyDialogOpen(true);
  };

  const prepareBatchPolicyConfirm = () => {
    setBatchPolicyError('');
    const built = buildKeyPolicyPayload(batchPolicyForm);
    if (!built.ok) {
      setBatchPolicyError(built.error);
      return;
    }
    setBatchPolicyDialogOpen(false);
    setBatchConfirm({
      title: `批量覆盖 ${activeSelectedIds.length} 把密钥策略`,
      description: `确定使用当前配置的完整策略整体替换已选 ${activeSelectedIds.length} 把密钥的策略吗？未填项将恢复为默认值（不限）。`,
      destructive: true,
      payload: { ids: activeSelectedIds, action: 'set_policy', policy: built.value },
    });
  };

  const handleConfirmBatch = async () => {
    if (!batchConfirm) return;
    try {
      const res = await batchMutation.mutateAsync(batchConfirm.payload);
      toast.success(`批量操作完成，共变更 ${res.changed} 把密钥`);
      setBatchConfirm(null);
      setSelectedIds([]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量操作失败（整批已回滚）');
      setBatchConfirm(null);
    }
  };

  const handleCopyRevealed = async () => {
    if (!revealedSecret) return;
    try {
      await copyToClipboard(revealedSecret);
      setCopiedSecret(true);
      toast.success('已复制完整下游密钥');
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  const enabledCount = keys.filter((k) => k.enabled).length;
  const activePolicyView = policyTarget ? policyMap.get(policyTarget.id) : undefined;

  const renderPolicyCompactBadge = (k: DownstreamKeyItem) => {
    if (!permissions.canManagePolicies) return null;
    const view = policyMap.get(k.id);
    if (!view) return <span className="text-xs text-muted-foreground">—</span>;
    const p = view.policy;
    const costText =
      p.max_cost !== null
        ? `${formatUsdNullable(view.used_cost)} / ${formatUsdNullable(p.max_cost)}`
        : formatUsdNullable(view.used_cost);
    const reqText =
      p.max_requests !== null
        ? `${formatIntegerNullable(view.used_requests)} / ${formatIntegerNullable(p.max_requests)}`
        : `${formatIntegerNullable(view.used_requests)} 次`;

    return (
      <div className="space-y-0.5 text-xs">
        <div className="font-mono tabular-nums">
          {costText}
          {view.held_cost > 0 && (
            <span className="ml-1 text-[11px] text-amber-600 dark:text-amber-400">
              (预留 {formatUsdNullable(view.held_cost)})
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
          <span className="font-mono">{reqText}</span>
          {p.sale_multiplier !== 1 && (
            <Badge variant="outline" className="h-4 px-1 font-mono text-[10px]">
              {formatMultiplierValue(p.sale_multiplier) ?? '0×'}
            </Badge>
          )}
          {p.expires_at !== null && (
            <Badge variant="outline" className="h-4 px-1 text-[10px]">
              止 {formatUnixTime(p.expires_at).slice(0, 10)}
            </Badge>
          )}
          {p.tags.slice(0, 2).map((tag) => (
            <Badge key={tag} variant="secondary" className="h-4 px-1 text-[10px] font-normal">
              {tag}
            </Badge>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3 sm:space-y-4" data-testid="keys-page">
      {/* Compact Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>
            共 <span className="font-mono font-medium text-foreground tabular-nums">{keys.length}</span> 把
          </span>
          <span aria-hidden="true">·</span>
          <span>
            启用 <span className="font-mono font-medium text-foreground tabular-nums">{enabledCount}</span>
          </span>
          {sessionQuery.data && !permissions.isAdmin && (
            <Badge variant="outline" className="text-xs font-normal" data-testid="keys-role-badge">
              {permissions.role === 'operator' ? '操作员（可启停单把密钥）' : '只读视图'}
            </Badge>
          )}
        </div>
        {permissions.canCreateOrDelete && (
          <Button size="sm" disabled={groups.length === 0} onClick={openCreateModal} data-testid="open-create-key-btn">
            <Plus className="size-4" />
            创建密钥
          </Button>
        )}
      </div>

      {/* Batch Toolbar (Admin only) */}
      {permissions.canBatchOperate && activeSelectedIds.length > 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs"
          data-testid="keys-batch-bar"
        >
          <span className="font-medium">
            已选 <span className="font-mono tabular-nums">{activeSelectedIds.length}</span> 把密钥
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="xs" variant="outline" onClick={() => triggerSimpleBatch('enable')} data-testid="batch-enable-btn">
              批量启用
            </Button>
            <Button size="xs" variant="outline" onClick={() => triggerSimpleBatch('disable')} data-testid="batch-disable-btn">
              批量停用
            </Button>
            <Button size="xs" variant="outline" onClick={openBatchGroupDialog} data-testid="batch-group-btn">
              批量换组
            </Button>
            <Button size="xs" variant="outline" onClick={openBatchPolicyDialog} data-testid="batch-policy-btn">
              批量设策略
            </Button>
            <Button size="xs" variant="outline" onClick={() => triggerSimpleBatch('reset_usage')} data-testid="batch-reset-btn">
              批量重置用量
            </Button>
            <Button
              size="xs"
              variant="destructive"
              onClick={() => triggerSimpleBatch('delete')}
              data-testid="batch-delete-btn"
            >
              批量撤销
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setSelectedIds([])}>
              取消选择
            </Button>
          </div>
        </div>
      )}

      {permissions.canCreateOrDelete && !groupsQuery.isLoading && groups.length === 0 && (
        <Alert>
          <AlertTriangle className="size-4" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>下游密钥必须绑定单个分组，请先创建分组。</span>
            <Link to="/groups" className="font-medium text-foreground underline underline-offset-4">
              前往分组
            </Link>
          </AlertDescription>
        </Alert>
      )}

      {keysQuery.isLoading ? (
        <div className="space-y-2 rounded-lg border bg-card p-4">
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      ) : keys.length === 0 ? (
        <Empty className="border bg-card py-12" data-testid="keys-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <KeyRound className="size-4" />
            </EmptyMedia>
            <EmptyTitle>暂无下游密钥</EmptyTitle>
            <EmptyDescription>创建绑定分组的密钥，用于客户端调用网关推理接口。</EmptyDescription>
          </EmptyHeader>
          {permissions.canCreateOrDelete && groups.length > 0 && (
            <EmptyContent>
              <Button size="sm" onClick={openCreateModal}>
                <Plus className="size-4" />
                创建第一把密钥
              </Button>
            </EmptyContent>
          )}
        </Empty>
      ) : !isMobile ? (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <Table data-testid="keys-table">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                {permissions.canBatchOperate && (
                  <TableHead className="w-10 pl-4">
                    <Checkbox
                      checked={allSelected}
                      onCheckedChange={(v) => toggleSelectAll(Boolean(v))}
                      aria-label="全选下游密钥"
                      data-testid="key-select-all"
                    />
                  </TableHead>
                )}
                <TableHead className={permissions.canBatchOperate ? '' : 'pl-4'}>名称</TableHead>
                <TableHead>绑定分组</TableHead>
                <TableHead>脱敏前缀</TableHead>
                {permissions.canManagePolicies && <TableHead>用量 / 策略</TableHead>}
                <TableHead>创建时间</TableHead>
                <TableHead className="w-[68px] text-center">启用</TableHead>
                {permissions.canEditDetails && <TableHead className="pr-4 text-right">操作</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.map((k) => {
                const isSelected = activeSelectedIds.includes(k.id);
                return (
                  <TableRow key={k.id} data-testid={`key-row-${k.id}`} className="h-13">
                    {permissions.canBatchOperate && (
                      <TableCell className="pl-4">
                        <Checkbox
                          checked={isSelected}
                          onCheckedChange={(v) => toggleSelectKey(k.id, Boolean(v))}
                          aria-label={`选择密钥 ${k.name}`}
                          data-testid={`key-select-${k.id}`}
                        />
                      </TableCell>
                    )}
                    <TableCell className={permissions.canBatchOperate ? 'font-medium text-foreground' : 'pl-4 font-medium text-foreground'}>
                      {k.name}
                    </TableCell>
                    <TableCell>
                      <Badge variant="secondary" className="font-normal">
                        {groupNameMap.get(k.group_id) ?? `分组 #${k.group_id}`}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <code className="font-mono text-xs text-muted-foreground">{k.key_hint}</code>
                    </TableCell>
                    {permissions.canManagePolicies && <TableCell>{renderPolicyCompactBadge(k)}</TableCell>}
                    <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">
                      {formatUnixTime(k.created_at)}
                    </TableCell>
                    <TableCell className="text-center">
                      <Switch
                        checked={k.enabled}
                        disabled={!permissions.canToggleSingleKey || togglingId === k.id}
                        onCheckedChange={(checked) => handleToggleEnabled(k, checked)}
                        aria-label={`切换密钥 ${k.name} 启用状态`}
                        data-testid={`key-toggle-${k.id}`}
                      />
                    </TableCell>
                    {permissions.canEditDetails && (
                      <TableCell className="pr-4 text-right">
                        <div className="flex justify-end gap-1.5">
                          {permissions.canManagePolicies && (
                            <Button
                              variant="outline"
                              size="xs"
                              onClick={() => openPolicySheet(k)}
                              data-testid={`key-policy-${k.id}`}
                            >
                              <SlidersHorizontal className="size-3" />
                              策略
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => openEditModal(k)}
                            data-testid={`key-edit-${k.id}`}
                          >
                            <Pencil className="size-3" />
                            编辑
                          </Button>
                          {permissions.canCreateOrDelete && (
                            <Button
                              variant="ghost"
                              size="xs"
                              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                              onClick={() => setDeleteTarget(k)}
                              data-testid={`key-delete-${k.id}`}
                            >
                              <Trash2 className="size-3" />
                              删除
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : (
        /* Mobile Compact List */
        <div className="divide-y divide-border overflow-hidden rounded-lg border bg-card">
          {keys.map((k) => {
            const isSelected = activeSelectedIds.includes(k.id);
            return (
              <div key={k.id} data-testid={`key-card-${k.id}`} className="space-y-2 px-3 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    {permissions.canBatchOperate && (
                      <Checkbox
                        className="mt-0.5"
                        checked={isSelected}
                        onCheckedChange={(v) => toggleSelectKey(k.id, Boolean(v))}
                        aria-label={`选择密钥 ${k.name}`}
                        data-testid={`key-select-${k.id}`}
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-foreground">{k.name}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <span>{groupNameMap.get(k.group_id) ?? `#${k.group_id}`}</span>
                        <span>·</span>
                        <span className="font-mono">{k.key_hint}</span>
                      </div>
                    </div>
                  </div>
                  <Switch
                    size="sm"
                    checked={k.enabled}
                    disabled={!permissions.canToggleSingleKey || togglingId === k.id}
                    onCheckedChange={(checked) => handleToggleEnabled(k, checked)}
                    aria-label={`切换密钥 ${k.name} 启用状态`}
                    data-testid={`key-toggle-${k.id}`}
                  />
                </div>
                {permissions.canManagePolicies && <div>{renderPolicyCompactBadge(k)}</div>}
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-mono text-muted-foreground">{formatUnixTime(k.created_at)}</span>
                  {permissions.canEditDetails && (
                    <div className="flex items-center gap-1">
                      {permissions.canManagePolicies && (
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => openPolicySheet(k)}
                          data-testid={`key-policy-${k.id}`}
                        >
                          策略
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() => openEditModal(k)}
                        data-testid={`key-edit-${k.id}`}
                      >
                        编辑
                      </Button>
                      {permissions.canCreateOrDelete && (
                        <Button
                          variant="ghost"
                          size="xs"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => setDeleteTarget(k)}
                          data-testid={`key-delete-${k.id}`}
                        >
                          删除
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create / Edit Key Dialog */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent
          data-testid="key-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>{editing ? `编辑密钥：${editing.name}` : '创建下游密钥'}</DialogTitle>
            <DialogDescription>每把密钥仅访问绑定分组内已启用的上游模型。</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit(onSubmit)} noValidate data-testid="key-form">
            <FieldGroup>
              <Field data-invalid={Boolean(errors.name)}>
                <FieldLabel htmlFor="key-name">密钥名称 *</FieldLabel>
                <Input
                  id="key-name"
                  placeholder="例如：本机开发 / 生产应用"
                  data-testid="key-name-input"
                  {...register('name')}
                />
                <FieldError errors={[errors.name]} />
              </Field>

              <Field data-invalid={Boolean(errors.group_id)}>
                <FieldLabel htmlFor="key-group">绑定分组 *</FieldLabel>
                <Controller
                  control={control}
                  name="group_id"
                  render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectTrigger
                        id="key-group"
                        className="w-full"
                        aria-invalid={Boolean(errors.group_id)}
                        data-testid="key-group-select"
                      >
                        <SelectValue placeholder="请选择绑定分组" />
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
                  )}
                />
                <FieldError errors={[errors.group_id]} />
              </Field>

              {editing && (
                <Controller
                  control={control}
                  name="enabled"
                  render={({ field }) => (
                    <Field orientation="horizontal" className="justify-between rounded-lg border px-3 py-2.5">
                      <FieldContent>
                        <FieldLabel htmlFor="key-enabled">启用该下游密钥</FieldLabel>
                      </FieldContent>
                      <Switch
                        id="key-enabled"
                        checked={field.value}
                        onCheckedChange={field.onChange}
                        aria-label="启用该下游密钥"
                        data-testid="key-enabled-switch"
                      />
                    </Field>
                  )}
                />
              )}

              {formError && (
                <Alert variant="destructive" data-testid="key-form-error">
                  <AlertDescription className="text-xs">{formError}</AlertDescription>
                </Alert>
              )}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setModalOpen(false)} data-testid="key-cancel-btn">
                  取消
                </Button>
                <Button
                  type="submit"
                  disabled={isSubmitting || createKey.isPending || editKey.isPending}
                  data-testid="key-submit-btn"
                >
                  {editing ? '保存修改' : '生成密钥'}
                </Button>
              </DialogFooter>
            </FieldGroup>
          </form>
        </DialogContent>
      </Dialog>

      {/* Policy Sheet (Admin only) */}
      <Sheet open={Boolean(policyTarget)} onOpenChange={(open) => !open && setPolicyTarget(null)}>
        <SheetContent
          side="right"
          data-testid="key-policy-sheet"
          className="flex w-full flex-col overflow-hidden sm:max-w-xl"
        >
          <SheetHeader>
            <SheetTitle>密钥策略：{policyTarget?.name}</SheetTitle>
            <SheetDescription>
              策略只能缩小所属分组已有授权，保存将整体替换当前策略（版本 #{activePolicyView?.revision ?? 0}）。
            </SheetDescription>
          </SheetHeader>

          <div className="flex-1 space-y-4 overflow-y-auto px-4 py-2">
            {/* Current Usage / Hold / Reset Strip */}
            <div className="space-y-2 rounded-lg border bg-muted/30 p-3 text-xs" data-testid="key-policy-counters">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">当前用量与预留</span>
                {policyTarget && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={(activePolicyView?.active ?? 0) > 0}
                    onClick={() => setResetConfirmTarget(policyTarget)}
                    data-testid="key-reset-usage-btn"
                  >
                    <RotateCcw className="size-3" />
                    重置累计用量
                  </Button>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div>
                  <div className="text-muted-foreground">已用请求</div>
                  <div className="font-mono font-medium tabular-nums">
                    {formatIntegerNullable(activePolicyView?.used_requests ?? 0)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">已确认销售</div>
                  <div className="font-mono font-medium tabular-nums">
                    {formatUsdNullable(activePolicyView?.used_cost ?? 0)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">在途/待核预留</div>
                  <div className="font-mono font-medium tabular-nums">
                    {formatUsdNullable(activePolicyView?.held_cost ?? 0)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">在途并发</div>
                  <div className="font-mono font-medium tabular-nums">
                    {formatIntegerNullable(activePolicyView?.active ?? 0)}
                  </div>
                </div>
              </div>
              {activePolicyView?.reset_at && (
                <div className="text-[11px] text-muted-foreground">
                  上次重置：{formatUnixTime(activePolicyView.reset_at)}
                </div>
              )}
            </div>

            <KeyPolicyFields
              value={policyForm}
              onChange={setPolicyForm}
              upstreams={upstreams}
              idPrefix="key-policy"
            />

            {policyError && (
              <Alert variant="destructive" data-testid="key-policy-error">
                <AlertDescription className="text-xs">{policyError}</AlertDescription>
              </Alert>
            )}
          </div>

          <SheetFooter className="border-t">
            <Button type="button" variant="outline" onClick={() => setPolicyTarget(null)}>
              取消
            </Button>
            <Button
              type="button"
              disabled={updatePolicy.isPending}
              onClick={handleSavePolicy}
              data-testid="key-policy-save-btn"
            >
              保存策略
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      {/* Batch Set Group Dialog */}
      <Dialog open={batchGroupDialogOpen} onOpenChange={setBatchGroupDialogOpen}>
        <DialogContent data-testid="batch-group-dialog" className="max-w-[calc(100vw-1.5rem)] sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>批量切换分组</DialogTitle>
            <DialogDescription>为已选 {activeSelectedIds.length} 把密钥选择新的绑定分组。</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel>目标分组</FieldLabel>
              <Select value={batchGroupId} onValueChange={setBatchGroupId}>
                <SelectTrigger className="w-full" data-testid="batch-group-select">
                  <SelectValue placeholder="请选择分组" />
                </SelectTrigger>
                <SelectContent>
                  {groups.map((g) => (
                    <SelectItem key={g.id} value={String(g.id)}>
                      {g.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setBatchGroupDialogOpen(false)}>
                取消
              </Button>
              <Button type="button" onClick={prepareBatchGroupConfirm} data-testid="batch-group-next-btn">
                下一步确认
              </Button>
            </DialogFooter>
          </FieldGroup>
        </DialogContent>
      </Dialog>

      {/* Batch Set Policy Dialog */}
      <Dialog open={batchPolicyDialogOpen} onOpenChange={setBatchPolicyDialogOpen}>
        <DialogContent
          data-testid="batch-policy-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-xl"
        >
          <DialogHeader>
            <DialogTitle>批量设置密钥策略（{activeSelectedIds.length} 把）</DialogTitle>
            <DialogDescription>将整体替换所选密钥的策略，未填写项恢复为默认值。</DialogDescription>
          </DialogHeader>
          <KeyPolicyFields
            value={batchPolicyForm}
            onChange={setBatchPolicyForm}
            upstreams={upstreams}
            idPrefix="batch-policy"
          />
          {batchPolicyError && (
            <Alert variant="destructive">
              <AlertDescription className="text-xs">{batchPolicyError}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setBatchPolicyDialogOpen(false)}>
              取消
            </Button>
            <Button type="button" onClick={prepareBatchPolicyConfirm} data-testid="batch-policy-next-btn">
              下一步确认
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* One-time Secret Reveal Dialog */}
      <Dialog
        open={Boolean(revealedSecret)}
        onOpenChange={(open) => {
          if (!open) setRevealedSecret('');
        }}
      >
        <DialogContent
          showCloseButton={false}
          data-testid="key-reveal-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>下游密钥已生成</DialogTitle>
            <DialogDescription>完整密钥仅展示这一次，关闭后无法再次查看。</DialogDescription>
          </DialogHeader>

          <FieldGroup>
            <Field>
              <FieldLabel>完整 API Key</FieldLabel>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 p-2.5">
                <code
                  data-testid="key-reveal-value"
                  className="min-w-0 flex-1 font-mono text-xs font-medium text-foreground select-all [overflow-wrap:anywhere]"
                >
                  {revealedSecret}
                </code>
                <Button size="xs" onClick={handleCopyRevealed} data-testid="copy-revealed-key-btn">
                  {copiedSecret ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  {copiedSecret ? '已复制' : '复制'}
                </Button>
              </div>
            </Field>

            <Field>
              <FieldLabel>API Base URL</FieldLabel>
              <code className="block rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground">
                {GATEWAY_API_BASE}
              </code>
            </Field>
          </FieldGroup>

          <DialogFooter>
            <Button onClick={() => setRevealedSecret('')} data-testid="close-key-reveal-btn">
              我已保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="确认删除下游密钥"
        description={
          deleteTarget
            ? `确定删除下游密钥「${deleteTarget.name}」（${deleteTarget.key_hint}）吗？使用该密钥的客户端将立即失去访问权限。`
            : ''
        }
        isPending={deleteKey.isPending}
        onConfirm={handleConfirmDelete}
      />

      <ConfirmDialog
        open={Boolean(resetConfirmTarget)}
        onOpenChange={(open) => !open && setResetConfirmTarget(null)}
        title="确认重置累计用量"
        description={
          resetConfirmTarget
            ? `确定清零「${resetConfirmTarget.name}」的累计请求、已确认销售额及已结束预留吗？历史账单记录保留；若仍有在途请求将被拒绝。`
            : ''
        }
        confirmLabel="确认重置"
        isPending={resetUsage.isPending}
        onConfirm={handleConfirmResetUsage}
        testId="key-reset-confirm-dialog"
        confirmTestId="key-reset-confirm-ok-btn"
      />

      <ConfirmDialog
        open={Boolean(batchConfirm)}
        onOpenChange={(open) => !open && setBatchConfirm(null)}
        title={batchConfirm?.title ?? ''}
        description={batchConfirm?.description ?? ''}
        confirmLabel="确认执行"
        destructive={batchConfirm?.destructive ?? true}
        isPending={batchMutation.isPending}
        onConfirm={handleConfirmBatch}
        testId="keys-batch-confirm-dialog"
        confirmTestId="keys-batch-confirm-ok-btn"
      />
    </div>
  );
}
