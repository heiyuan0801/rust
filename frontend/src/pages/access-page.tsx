// 职责: 实现全局管理员专属的访问控制页（/access），管理项目（Workspaces）、项目成员（Operators/Viewers）、一次性令牌展示与角色权限说明。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/hooks/use-mobile.ts
//   frontend/src/components/confirm-dialog.tsx
//   frontend/src/components/ui/field.tsx
// 注意事项:
//   新建项目成员返回的令牌仅在弹窗内展示一次，关闭即清除，不写入持久化存储、URL 或 toast；删除项目与撤销成员均需二次确认。

import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  Check,
  Copy,
  FolderKanban,
  Pencil,
  Plus,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  useAccessQuery,
  useCreateOperatorMutation,
  useCreateWorkspaceMutation,
  useDeleteOperatorMutation,
  useDeleteWorkspaceMutation,
  useGroupsQuery,
  useSessionQuery,
  useToggleOperatorMutation,
  useUpdateWorkspaceMutation,
} from '@/api/hooks';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectGroup,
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
import { useIsMobile } from '@/hooks/use-mobile';
import { copyToClipboard } from '@/lib/clipboard';
import {
  formatUnixTime,
  isAdminRole,
  SESSION_ROLE_LABELS,
  type OperatorItem,
  type WorkspaceItem,
} from '@/lib/gateway';
import { cn } from '@/lib/utils';

export function AccessPage() {
  const isMobile = useIsMobile();
  const sessionQuery = useSessionQuery(true);
  const isAdmin = isAdminRole(sessionQuery.data?.role);

  const accessQuery = useAccessQuery(isAdmin);
  const groupsQuery = useGroupsQuery(isAdmin);

  const createWorkspace = useCreateWorkspaceMutation();
  const updateWorkspace = useUpdateWorkspaceMutation();
  const deleteWorkspace = useDeleteWorkspaceMutation();
  const createOperator = useCreateOperatorMutation();
  const toggleOperator = useToggleOperatorMutation();
  const deleteOperator = useDeleteOperatorMutation();

  const workspaces = accessQuery.data?.workspaces ?? [];
  const operators = accessQuery.data?.operators ?? [];
  const groups = groupsQuery.data ?? [];

  const groupNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const workspaceNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const w of workspaces) map.set(w.id, w.name);
    return map;
  }, [workspaces]);

  // Workspace modal
  const [wsOpen, setWsOpen] = useState(false);
  const [editingWs, setEditingWs] = useState<WorkspaceItem | null>(null);
  const [wsName, setWsName] = useState('');
  const [wsGroupIds, setWsGroupIds] = useState<number[]>([]);
  const [wsError, setWsError] = useState('');
  const [deleteWsTarget, setDeleteWsTarget] = useState<WorkspaceItem | null>(null);

  // Operator modal
  const [opOpen, setOpOpen] = useState(false);
  const [opName, setOpName] = useState('');
  const [opWorkspaceId, setOpWorkspaceId] = useState('');
  const [opRole, setOpRole] = useState<'viewer' | 'operator'>('viewer');
  const [opError, setOpError] = useState('');
  const [togglingOpId, setTogglingOpId] = useState<number | null>(null);
  const [deleteOpTarget, setDeleteOpTarget] = useState<OperatorItem | null>(null);

  // One-time token reveal
  const [revealedToken, setRevealedToken] = useState('');
  const [copiedToken, setCopiedToken] = useState(false);

  const openCreateWs = () => {
    setEditingWs(null);
    setWsName('');
    setWsGroupIds(groups.length === 1 ? [groups[0].id] : []);
    setWsError('');
    setWsOpen(true);
  };

  const openEditWs = (ws: WorkspaceItem) => {
    setEditingWs(ws);
    setWsName(ws.name);
    setWsGroupIds([...ws.group_ids]);
    setWsError('');
    setWsOpen(true);
  };

  const handleSaveWs = async (e: React.FormEvent) => {
    e.preventDefault();
    setWsError('');
    const name = wsName.trim();
    if (!name || name.length > 80) {
      setWsError('项目名称须为 1–80 个字符。');
      return;
    }
    try {
      if (editingWs) {
        await updateWorkspace.mutateAsync({ id: editingWs.id, name, group_ids: wsGroupIds });
        toast.success(`已更新项目「${name}」`);
      } else {
        await createWorkspace.mutateAsync({ name, group_ids: wsGroupIds });
        toast.success(`已创建项目「${name}」`);
      }
      setWsOpen(false);
    } catch (err) {
      setWsError(err instanceof Error ? err.message : '保存项目失败');
    }
  };

  const handleDeleteWs = async () => {
    if (!deleteWsTarget) return;
    try {
      await deleteWorkspace.mutateAsync(deleteWsTarget.id);
      toast.success(`已删除项目「${deleteWsTarget.name}」`);
      setDeleteWsTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除项目失败');
    }
  };

  const openCreateOp = () => {
    if (workspaces.length === 0) {
      toast.error('请先创建至少一个项目');
      return;
    }
    setOpName('');
    setOpWorkspaceId(String(workspaces[0].id));
    setOpRole('viewer');
    setOpError('');
    setOpOpen(true);
  };

  const handleCreateOp = async (e: React.FormEvent) => {
    e.preventDefault();
    setOpError('');
    const name = opName.trim();
    const workspace_id = Number(opWorkspaceId);
    if (!name || name.length > 80) {
      setOpError('成员名称须为 1–80 个字符。');
      return;
    }
    if (!Number.isInteger(workspace_id) || workspace_id <= 0) {
      setOpError('请选择所属项目。');
      return;
    }
    try {
      const created = await createOperator.mutateAsync({ workspace_id, name, role: opRole });
      setOpOpen(false);
      setCopiedToken(false);
      setRevealedToken(created.token);
      toast.success(`已创建成员「${name}」`);
    } catch (err) {
      setOpError(err instanceof Error ? err.message : '创建成员失败');
    }
  };

  const handleToggleOp = async (op: OperatorItem, nextEnabled: boolean) => {
    setTogglingOpId(op.id);
    try {
      await toggleOperator.mutateAsync({ id: op.id, enabled: nextEnabled });
      toast.success(nextEnabled ? `已启用成员「${op.name}」` : `已停用成员「${op.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '更新成员状态失败');
    } finally {
      setTogglingOpId(null);
    }
  };

  const handleDeleteOp = async () => {
    if (!deleteOpTarget) return;
    try {
      await deleteOperator.mutateAsync(deleteOpTarget.id);
      toast.success(`已撤销成员「${deleteOpTarget.name}」`);
      setDeleteOpTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '撤销成员失败');
    }
  };

  const handleCopyToken = async () => {
    if (!revealedToken) return;
    try {
      await copyToClipboard(revealedToken);
      setCopiedToken(true);
      toast.success('已复制成员令牌');
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  };

  return (
    <div className="space-y-4 sm:space-y-6" data-testid="access-page">
      {/* Current Session Summary */}
      {sessionQuery.data && (
        <Card data-testid="access-session-card">
          <CardHeader className="py-4">
            <CardTitle className="flex items-center gap-2 text-base">
              <ShieldCheck className="size-4" />
              当前会话：{sessionQuery.data.name}
            </CardTitle>
            <CardDescription>
              角色：{SESSION_ROLE_LABELS[sessionQuery.data.role]} · 权限范围：
              {sessionQuery.data.group_ids === null
                ? '全部资源（全局管理员）'
                : `${sessionQuery.data.group_ids.length} 个授权分组`}
            </CardDescription>
          </CardHeader>
        </Card>
      )}

      {/* Workspaces Section */}
      <Card data-testid="access-workspaces-card">
        <CardHeader>
          <CardTitle>项目（Workspaces）</CardTitle>
          <CardDescription>项目通过关联分组共享上游与密钥可见范围。</CardDescription>
          <CardAction>
            <Button size="sm" onClick={openCreateWs} data-testid="open-create-workspace-btn">
              <Plus className="size-4" />
              新建项目
            </Button>
          </CardAction>
        </CardHeader>

        <CardContent className="px-0 sm:px-6">
          {accessQuery.isLoading ? (
            <div className="space-y-2 px-6 sm:px-0">
              <Skeleton className="h-11 w-full" />
              <Skeleton className="h-11 w-full" />
            </div>
          ) : accessQuery.isError ? (
            <div className="px-6 sm:px-0">
              <Alert variant="destructive">
                <AlertDescription>{accessQuery.error.message}</AlertDescription>
              </Alert>
            </div>
          ) : workspaces.length === 0 ? (
            <Empty className="mx-4 border py-10 sm:mx-0" data-testid="workspaces-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <FolderKanban className="size-4" />
                </EmptyMedia>
                <EmptyTitle>尚未创建项目</EmptyTitle>
                <EmptyDescription>创建项目并关联分组后，可为其签发只读成员或操作员令牌。</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={openCreateWs}>
                  <Plus className="size-4" />
                  新建第一个项目
                </Button>
              </EmptyContent>
            </Empty>
          ) : !isMobile ? (
            <div className="overflow-hidden rounded-lg border">
              <Table data-testid="workspaces-table">
                <TableHeader className="bg-muted/50">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-4">项目名称</TableHead>
                    <TableHead>关联分组</TableHead>
                    <TableHead className="text-right">成员数</TableHead>
                    <TableHead className="pr-4 text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {workspaces.map((ws) => {
                    const memberCount = operators.filter((o) => o.workspace_id === ws.id).length;
                    return (
                      <TableRow key={ws.id} data-testid={`workspace-row-${ws.id}`}>
                        <TableCell className="pl-4 font-medium text-foreground">{ws.name}</TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1">
                            {ws.group_ids.length === 0 ? (
                              <span className="text-xs text-muted-foreground">未关联分组</span>
                            ) : (
                              ws.group_ids.map((gid) => (
                                <Badge key={gid} variant="secondary" className="font-normal">
                                  {groupNameMap.get(gid) ?? `#${gid}`}
                                </Badge>
                              ))
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm tabular-nums">
                          {memberCount}
                        </TableCell>
                        <TableCell className="pr-4 text-right">
                          <div className="flex justify-end gap-1.5">
                            <Button
                              variant="outline"
                              size="xs"
                              onClick={() => openEditWs(ws)}
                              data-testid={`workspace-edit-${ws.id}`}
                            >
                              <Pencil className="size-3" />
                              编辑
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                              onClick={() => setDeleteWsTarget(ws)}
                              data-testid={`workspace-delete-${ws.id}`}
                            >
                              <Trash2 className="size-3" />
                              删除
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          ) : (
            <div className="divide-y divide-border border-y">
              {workspaces.map((ws) => {
                const memberCount = operators.filter((o) => o.workspace_id === ws.id).length;
                return (
                  <div key={ws.id} data-testid={`workspace-row-${ws.id}`} className="space-y-2 px-4 py-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-sm text-foreground">{ws.name}</span>
                      <span className="font-mono text-muted-foreground">{memberCount} 成员</span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {ws.group_ids.length === 0 ? (
                        <span className="text-muted-foreground">未关联分组</span>
                      ) : (
                        ws.group_ids.map((gid) => (
                          <Badge key={gid} variant="secondary" className="font-normal">
                            {groupNameMap.get(gid) ?? `#${gid}`}
                          </Badge>
                        ))
                      )}
                    </div>
                    <div className="flex gap-1.5 pt-0.5">
                      <Button variant="outline" size="xs" onClick={() => openEditWs(ws)} data-testid={`workspace-edit-${ws.id}`}>
                        编辑
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => setDeleteWsTarget(ws)}
                        data-testid={`workspace-delete-${ws.id}`}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Operators / Viewers Section */}
      <Card data-testid="access-operators-card">
        <CardHeader>
          <CardTitle>项目成员（Operators / Viewers）</CardTitle>
          <CardDescription>
            只读成员可查看项目内资源；操作员可启停项目内下游密钥并复位组内模型熔断。
          </CardDescription>
          <CardAction>
            <Button
              size="sm"
              disabled={workspaces.length === 0}
              onClick={openCreateOp}
              data-testid="open-create-operator-btn"
            >
              <UserPlus className="size-4" />
              新增成员
            </Button>
          </CardAction>
        </CardHeader>

        <CardContent className="px-0 sm:px-6">
          {accessQuery.isLoading ? (
            <div className="space-y-2 px-6 sm:px-0">
              <Skeleton className="h-11 w-full" />
            </div>
          ) : operators.length === 0 ? (
            <Empty className="mx-4 border py-10 sm:mx-0" data-testid="operators-empty">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Users className="size-4" />
                </EmptyMedia>
                <EmptyTitle>暂无项目成员</EmptyTitle>
                <EmptyDescription>创建成员将签发一次性访问令牌，可用于登录受限范围控制台。</EmptyDescription>
              </EmptyHeader>
              {workspaces.length > 0 && (
                <EmptyContent>
                  <Button size="sm" onClick={openCreateOp}>
                    <UserPlus className="size-4" />
                    新增第一位成员
                  </Button>
                </EmptyContent>
              )}
            </Empty>
          ) : !isMobile ? (
            <div className="overflow-hidden rounded-lg border">
              <Table data-testid="operators-table">
                <TableHeader className="bg-muted/50">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-4">名称</TableHead>
                    <TableHead>所属项目</TableHead>
                    <TableHead>角色</TableHead>
                    <TableHead>创建时间</TableHead>
                    <TableHead className="w-[68px] text-center">启用</TableHead>
                    <TableHead className="pr-4 text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {operators.map((op) => (
                    <TableRow key={op.id} data-testid={`operator-row-${op.id}`}>
                      <TableCell className="pl-4 font-medium text-foreground">{op.name}</TableCell>
                      <TableCell>
                        <Badge variant="secondary" className="font-normal">
                          {workspaceNameMap.get(op.workspace_id) ?? `项目 #${op.workspace_id}`}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="font-normal">
                          {SESSION_ROLE_LABELS[op.role] ?? op.role}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground tabular-nums">
                        {formatUnixTime(op.created_at)}
                      </TableCell>
                      <TableCell className="text-center">
                        <Switch
                          checked={op.enabled}
                          disabled={togglingOpId === op.id}
                          onCheckedChange={(checked) => handleToggleOp(op, checked)}
                          aria-label={`切换成员 ${op.name} 状态`}
                          data-testid={`operator-toggle-${op.id}`}
                        />
                      </TableCell>
                      <TableCell className="pr-4 text-right">
                        <Button
                          variant="ghost"
                          size="xs"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => setDeleteOpTarget(op)}
                          data-testid={`operator-delete-${op.id}`}
                        >
                          <Trash2 className="size-3" />
                          撤销
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : (
            <div className="divide-y divide-border border-y">
              {operators.map((op) => (
                <div key={op.id} data-testid={`operator-row-${op.id}`} className="space-y-2 px-4 py-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-foreground">{op.name}</div>
                      <div className="text-muted-foreground">
                        {workspaceNameMap.get(op.workspace_id) ?? `#${op.workspace_id}`} ·{' '}
                        {SESSION_ROLE_LABELS[op.role] ?? op.role}
                      </div>
                    </div>
                    <Switch
                      size="sm"
                      checked={op.enabled}
                      disabled={togglingOpId === op.id}
                      onCheckedChange={(checked) => handleToggleOp(op, checked)}
                      aria-label={`切换成员 ${op.name} 状态`}
                      data-testid={`operator-toggle-${op.id}`}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-muted-foreground">{formatUnixTime(op.created_at)}</span>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => setDeleteOpTarget(op)}
                      data-testid={`operator-delete-${op.id}`}
                    >
                      撤销
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Workspace Create/Edit Dialog */}
      <Dialog open={wsOpen} onOpenChange={setWsOpen}>
        <DialogContent
          data-testid="workspace-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>{editingWs ? `编辑项目：${editingWs.name}` : '新建项目'}</DialogTitle>
            <DialogDescription>选择该项目可查看与协作的路由分组。</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSaveWs} noValidate data-testid="workspace-form">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="ws-name">项目名称 *</FieldLabel>
                <Input
                  id="ws-name"
                  value={wsName}
                  onChange={(e) => setWsName(e.target.value)}
                  placeholder="例如：研发团队 / 外部合作方"
                  data-testid="workspace-name-input"
                />
              </Field>

              <Field>
                <FieldLabel>关联分组</FieldLabel>
                <div className="flex min-h-10 flex-wrap gap-2 rounded-lg border p-2.5">
                  {groups.length === 0 ? (
                    <span className="text-xs text-muted-foreground">暂无分组，可先创建空项目。</span>
                  ) : (
                    groups.map((g) => {
                      const checked = wsGroupIds.includes(g.id);
                      const chipId = `workspace-group-chip-${g.id}`;
                      return (
                        <div
                          key={g.id}
                          className={cn(
                            'inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors select-none',
                            checked
                              ? 'border-foreground/50 bg-muted text-foreground'
                              : 'border-border bg-background text-muted-foreground hover:text-foreground'
                          )}
                        >
                          <Checkbox
                            id={chipId}
                            checked={checked}
                            data-testid={chipId}
                            className="after:hidden"
                            onCheckedChange={(state) => {
                              const next =
                                state === true
                                  ? Array.from(new Set([...wsGroupIds, g.id]))
                                  : wsGroupIds.filter((id) => id !== g.id);
                              setWsGroupIds(next);
                            }}
                          />
                          <Label htmlFor={chipId} className="cursor-pointer text-xs font-medium text-inherit">
                            {g.name}
                          </Label>
                        </div>
                      );
                    })
                  )}
                </div>
              </Field>

              {wsError && <FieldError>{wsError}</FieldError>}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setWsOpen(false)}>
                  取消
                </Button>
                <Button
                  type="submit"
                  disabled={createWorkspace.isPending || updateWorkspace.isPending}
                  data-testid="workspace-submit-btn"
                >
                  {editingWs ? '保存' : '创建'}
                </Button>
              </DialogFooter>
            </FieldGroup>
          </form>
        </DialogContent>
      </Dialog>

      {/* Operator Create Dialog */}
      <Dialog open={opOpen} onOpenChange={setOpOpen}>
        <DialogContent
          data-testid="operator-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>新增项目成员</DialogTitle>
            <DialogDescription>创建后将生成一次性登录令牌，仅展示一次。</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreateOp} noValidate data-testid="operator-form">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="op-name">成员名称 *</FieldLabel>
                <Input
                  id="op-name"
                  value={opName}
                  onChange={(e) => setOpName(e.target.value)}
                  placeholder="例如：值班操作员 / 观察员"
                  data-testid="operator-name-input"
                />
              </Field>

              <Field>
                <FieldLabel htmlFor="op-workspace">所属项目 *</FieldLabel>
                <Select value={opWorkspaceId} onValueChange={setOpWorkspaceId}>
                  <SelectTrigger id="op-workspace" className="w-full" data-testid="operator-workspace-select">
                    <SelectValue placeholder="请选择项目" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {workspaces.map((ws) => (
                        <SelectItem key={ws.id} value={String(ws.id)}>
                          {ws.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>

              <Field>
                <FieldLabel htmlFor="op-role">角色权限 *</FieldLabel>
                <Select value={opRole} onValueChange={(v) => setOpRole(v as 'viewer' | 'operator')}>
                  <SelectTrigger id="op-role" className="w-full" data-testid="operator-role-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="viewer">项目只读成员（仅查看）</SelectItem>
                      <SelectItem value="operator">项目操作员（可启停密钥、复位熔断）</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>

              {opError && <FieldError>{opError}</FieldError>}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setOpOpen(false)}>
                  取消
                </Button>
                <Button type="submit" disabled={createOperator.isPending} data-testid="operator-submit-btn">
                  创建并生成令牌
                </Button>
              </DialogFooter>
            </FieldGroup>
          </form>
        </DialogContent>
      </Dialog>

      {/* One-time Operator Token Reveal Dialog */}
      <Dialog
        open={Boolean(revealedToken)}
        onOpenChange={(open) => {
          if (!open) setRevealedToken('');
        }}
      >
        <DialogContent
          showCloseButton={false}
          data-testid="operator-token-reveal-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>成员令牌已生成</DialogTitle>
            <DialogDescription>请立即复制保存，关闭窗口后无法再次查看明文令牌。</DialogDescription>
          </DialogHeader>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 p-2.5">
            <code
              data-testid="operator-token-reveal-value"
              className="min-w-0 flex-1 font-mono text-xs font-medium text-foreground select-all [overflow-wrap:anywhere]"
            >
              {revealedToken}
            </code>
            <Button size="xs" onClick={handleCopyToken} data-testid="copy-operator-token-btn">
              {copiedToken ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copiedToken ? '已复制' : '复制'}
            </Button>
          </div>

          <DialogFooter>
            <Button onClick={() => setRevealedToken('')} data-testid="close-operator-token-btn">
              我已保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteWsTarget)}
        onOpenChange={(open) => !open && setDeleteWsTarget(null)}
        title="确认删除项目"
        description={
          deleteWsTarget
            ? `确定删除项目「${deleteWsTarget.name}」吗？仅支持删除无关联成员的项目。`
            : ''
        }
        isPending={deleteWorkspace.isPending}
        onConfirm={handleDeleteWs}
      />

      <ConfirmDialog
        open={Boolean(deleteOpTarget)}
        onOpenChange={(open) => !open && setDeleteOpTarget(null)}
        title="确认撤销项目成员"
        description={
          deleteOpTarget
            ? `确定撤销成员「${deleteOpTarget.name}」吗？该成员的令牌将立即失效且不可恢复。`
            : ''
        }
        isPending={deleteOperator.isPending}
        onConfirm={handleDeleteOp}
      />
    </div>
  );
}
