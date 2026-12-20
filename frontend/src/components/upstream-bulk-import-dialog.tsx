// 职责: 实现上游站点批量导入弹窗，支持多行 CSV/TSV 与 JSON（含 api_keys 数组）解析、多选分组、按需平台探测、预览勾选、默认停用及仅重试失败项。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/pages/upstreams-page.tsx
//   frontend/src/components/ui/dialog.tsx
//   frontend/src/components/ui/field.tsx
// 注意事项:
//   默认新增站点为停用（enabled: false）除非显式覆盖；预览与正式导入逐条事务返回结果，重试只重发失败项以防重复创建；
//   关闭弹窗时立即清空原始文本与密钥草稿，不在 DOM/toast/日志中回显完整密钥。

import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertCircle,
  CheckCircle2,
  FileUp,
  Radar,
  RefreshCw,
  Upload,
} from 'lucide-react';
import {
  useDetectUpstreamMutation,
  useImportUpstreamsMutation,
} from '@/api/hooks';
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
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  BILLING_PROVIDER_LABELS,
  maskSecretTail,
  parseBulkUpstreamInput,
  type BillingProvider,
  type BulkImportItemPayload,
  type BulkImportRowResult,
  type GroupItem,
  type ParsedBulkUpstreamDraft,
} from '@/lib/gateway';
import { cn } from '@/lib/utils';

interface RowState {
  draft: ParsedBulkUpstreamDraft;
  preview?: BulkImportRowResult;
  commit?: BulkImportRowResult;
  detecting?: boolean;
}

interface UpstreamBulkImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: GroupItem[];
}

export function UpstreamBulkImportDialog({
  open,
  onOpenChange,
  groups,
}: UpstreamBulkImportDialogProps) {
  const detectMutation = useDetectUpstreamMutation();
  const importMutation = useImportUpstreamsMutation();

  const [rawInput, setRawInput] = useState('');
  const [groupIds, setGroupIds] = useState<number[]>(() => (groups.length === 1 ? [groups[0].id] : []));
  const [defaultEnabled, setDefaultEnabled] = useState(false);
  const [autoDetect, setAutoDetect] = useState(true);
  const [parseError, setParseError] = useState('');
  const [rows, setRows] = useState<RowState[]>([]);
  const [step, setStep] = useState<'input' | 'preview'>('input');

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) {
      setRawInput('');
      setRows([]);
      setParseError('');
      setStep('input');
    } else if (groupIds.length === 0 && groups.length === 1) {
      setGroupIds([groups[0].id]);
    }
    onOpenChange(nextOpen);
  };

  const selectedRows = useMemo(() => rows.filter((r) => r.draft.selected), [rows]);
  const failedCommitRows = useMemo(
    () => rows.filter((r) => r.commit && !r.commit.ok),
    [rows]
  );

  const buildPayloadForRow = (draft: ParsedBulkUpstreamDraft): BulkImportItemPayload => {
    const item: BulkImportItemPayload = {
      name: draft.name,
      base_url: draft.base_url,
      group_ids: groupIds,
      enabled: draft.enabled,
      priority: draft.priority,
      reserve: draft.billing_provider === 'none' ? 0 : draft.reserve,
      manual_multiplier: draft.manual_multiplier,
    };
    if (draft.api_keys.length > 1) {
      item.api_keys = draft.api_keys;
    } else {
      item.api_key = draft.api_keys[0];
    }
    if (draft.explicitBillingProvider && draft.billing_provider) {
      item.billing_provider = draft.billing_provider;
    } else if (draft.billing_provider && draft.billing_provider !== 'none') {
      item.billing_provider = draft.billing_provider;
    }
    if (draft.models.length > 0) {
      item.models = draft.models;
    }
    if (draft.rawOptions) {
      item.options = draft.rawOptions;
    }
    return item;
  };

  const handleParseAndPreview = async () => {
    setParseError('');
    if (groupIds.length === 0) {
      setParseError('请至少选择一个目标分组。');
      return;
    }
    const parsed = parseBulkUpstreamInput(rawInput, { defaultEnabled });
    if (!parsed.ok) {
      setParseError(parsed.error);
      return;
    }

    const nextRows: RowState[] = parsed.drafts.map((draft) => ({ draft }));
    setRows(nextRows);
    setStep('preview');

    // Run backend preview (does not write DB)
    try {
      const items = nextRows.map((r) => buildPayloadForRow(r.draft));
      const res = await importMutation.mutateAsync({
        items,
        preview: true,
        detect: autoDetect,
      });
      const resultMap = new Map<number, BulkImportRowResult>();
      for (const item of res.data ?? []) resultMap.set(item.index, item);

      setRows((prev) =>
        prev.map((row, idx) => {
          const preview = resultMap.get(idx);
          const detectedProvider = preview?.result?.billing_provider;
          const nextDraft =
            !row.draft.explicitBillingProvider &&
            detectedProvider &&
            (detectedProvider === 'newapi' || detectedProvider === 'sub2api' || detectedProvider === 'none')
              ? { ...row.draft, billing_provider: detectedProvider,
                  reserve: detectedProvider !== row.draft.billing_provider ? 0 : row.draft.reserve }
              : row.draft;
          return { ...row, draft: nextDraft, preview };
        })
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '预览校验失败');
    }
  };

  const handleDetectSingle = async (idx: number) => {
    const target = rows[idx];
    if (!target) return;
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, detecting: true } : r)));
    try {
      const res = await detectMutation.mutateAsync(target.draft.base_url);
      setRows((prev) =>
        prev.map((r, i) => {
          if (i !== idx) return r;
          const nextProv = res.billing_provider;
          const resetReserve = nextProv !== (r.draft.billing_provider ?? 'none') ? 0 : r.draft.reserve;
          return {
            ...r,
            detecting: false,
            draft: {
              ...r.draft,
              billing_provider: nextProv,
              explicitBillingProvider: nextProv !== 'none',
              reserve: resetReserve,
            },
          };
        })
      );
      toast.success(`已探测「${target.draft.name}」：${BILLING_PROVIDER_LABELS[res.billing_provider]}`);
    } catch (err) {
      setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, detecting: false } : r)));
      toast.error(err instanceof Error ? err.message : '站点探测失败');
    }
  };

  const runCommitForIndices = async (targetIndices: number[]) => {
    if (targetIndices.length === 0) return;
    if (groupIds.length === 0) {
      toast.error('请先选择目标分组');
      return;
    }
    const items = targetIndices.map((idx) => buildPayloadForRow(rows[idx].draft));
    try {
      const res = await importMutation.mutateAsync({
        items,
        preview: false,
        detect: autoDetect,
      });
      const resultByLocalIndex = new Map<number, BulkImportRowResult>();
      for (const r of res.data ?? []) resultByLocalIndex.set(r.index, r);

      // React may defer or replay the state updater. Count the response exactly once.
      const okCount = targetIndices.filter((_, index) => resultByLocalIndex.get(index)?.ok).length;
      const failCount = targetIndices.length - okCount;
      setRows((prev) =>
        prev.map((row, globalIdx) => {
          const localIdx = targetIndices.indexOf(globalIdx);
          if (localIdx < 0) return row;
          const commit = resultByLocalIndex.get(localIdx) ?? {
            index: localIdx, ok: false, error: '服务端未返回该站的结果，请先核对站点列表。',
          };
          return {
            ...row,
            commit,
            draft: commit?.ok ? { ...row.draft, selected: false } : row.draft,
          };
        })
      );

      if (failCount === 0) {
        toast.success(`批量导入完成：成功 ${okCount} 站`);
      } else {
        toast.warning(`导入完成：成功 ${okCount} 站，失败 ${failCount} 站，可点击「仅重试失败项」`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '批量导入失败');
    }
  };

  const handleCommitSelected = () => {
    const indices = rows
      .map((r, idx) => (r.draft.selected && !r.commit?.ok ? idx : -1))
      .filter((idx) => idx >= 0);
    void runCommitForIndices(indices);
  };

  const handleRetryFailed = () => {
    const indices = rows
      .map((r, idx) => (r.commit && !r.commit.ok ? idx : -1))
      .filter((idx) => idx >= 0);
    void runCommitForIndices(indices);
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent
        data-testid="bulk-import-dialog"
        className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-3xl"
      >
        <DialogHeader>
          <DialogTitle>批量导入上游站点</DialogTitle>
          <DialogDescription>
            支持多行（名称,URL,Key 或 URL,Key）及 JSON 数组（含 api_keys 密钥池），最多 100 条。默认导入为停用状态。
          </DialogDescription>
        </DialogHeader>

        {step === 'input' ? (
          <FieldGroup>
            <Field>
              <FieldLabel>目标分组（多选） *</FieldLabel>
              <div className="flex min-h-10 flex-wrap gap-2 rounded-lg border p-2.5" data-testid="bulk-import-groups">
                {groups.length === 0 ? (
                  <span className="text-xs text-muted-foreground">请先创建至少一个分组。</span>
                ) : (
                  groups.map((g) => {
                    const checked = groupIds.includes(g.id);
                    const chipId = `bulk-group-chip-${g.id}`;
                    return (
                      <div
                        key={g.id}
                        className={cn(
                          'inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs font-medium select-none',
                          checked
                            ? 'border-foreground/50 bg-muted text-foreground'
                            : 'border-border bg-background text-muted-foreground'
                        )}
                      >
                        <Checkbox
                          id={chipId}
                          checked={checked}
                          data-testid={chipId}
                          className="after:hidden"
                          onCheckedChange={(s) => {
                            setGroupIds((prev) =>
                              s === true ? Array.from(new Set([...prev, g.id])) : prev.filter((id) => id !== g.id)
                            );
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

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex items-center justify-between rounded-lg border px-3 py-2">
                <div className="text-xs">
                  <div className="font-medium text-foreground">自动探测计费平台</div>
                  <div className="text-muted-foreground">仅对未显式指定平台的站点探测公开元数据</div>
                </div>
                <Switch
                  checked={autoDetect}
                  onCheckedChange={setAutoDetect}
                  data-testid="bulk-import-detect-switch"
                />
              </div>

              <div className="flex items-center justify-between rounded-lg border px-3 py-2">
                <div className="text-xs">
                  <div className="font-medium text-foreground">导入后默认启用</div>
                  <div className="text-muted-foreground">默认关闭（安全停用，核对后逐个启用）</div>
                </div>
                <Switch
                  checked={defaultEnabled}
                  onCheckedChange={setDefaultEnabled}
                  data-testid="bulk-import-enabled-switch"
                />
              </div>
            </div>

            <Field>
              <FieldLabel htmlFor="bulk-raw-input">上游列表（多行文本或 JSON）</FieldLabel>
              <Textarea
                id="bulk-raw-input"
                rows={7}
                value={rawInput}
                onChange={(e) => setRawInput(e.target.value)}
                placeholder={`示例（多行）：\n主站,https://api.example.com/v1,sk-xxx\n\n或 JSON：\n[{"name":"站A","base_url":"https://a.example.com/v1","api_keys":["sk-1","sk-2"]}]`}
                className="font-mono text-xs"
                data-testid="bulk-import-textarea"
              />
              <FieldDescription className="text-xs">
                不允许 URL 携带用户名密码、查询参数或 # 片段；关闭弹窗后立即清空输入，不持久化。
              </FieldDescription>
            </Field>

            {parseError && <FieldError data-testid="bulk-import-error">{parseError}</FieldError>}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => handleClose(false)}>
                取消
              </Button>
              <Button
                type="button"
                disabled={importMutation.isPending || !rawInput.trim() || groupIds.length === 0}
                onClick={() => void handleParseAndPreview()}
                data-testid="bulk-import-preview-btn"
              >
                <FileUp className="size-4" />
                {importMutation.isPending ? '预览校验中…' : '解析并预览'}
              </Button>
            </DialogFooter>
          </FieldGroup>
        ) : (
          <div className="space-y-4" data-testid="bulk-import-preview-step">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                共 {rows.length} 条 · 已勾选 {selectedRows.length} 条
                {failedCommitRows.length > 0 && ` · 失败 ${failedCommitRows.length} 条`}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="xs" onClick={() => setStep('input')}>
                  返回编辑输入
                </Button>
                {failedCommitRows.length > 0 && (
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={importMutation.isPending}
                    onClick={handleRetryFailed}
                    data-testid="bulk-import-retry-failed-btn"
                  >
                    <RefreshCw className="size-3" />
                    仅重试失败项（{failedCommitRows.length}）
                  </Button>
                )}
              </div>
            </div>

            <div className="divide-y divide-border overflow-hidden rounded-lg border">
              {rows.map((row, idx) => {
                const { draft, preview, commit } = row;
                const rowId = `bulk-row-check-${idx}`;
                const modelCount = preview?.result?.models?.length ?? draft.models.length;
                return (
                  <div
                    key={draft.uid}
                    data-testid={`bulk-preview-row-${idx}`}
                    className="space-y-2 px-3 py-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-start gap-2.5">
                        <Checkbox
                          id={rowId}
                          checked={draft.selected}
                          disabled={Boolean(commit?.ok)}
                          data-testid={rowId}
                          className="mt-0.5 after:hidden"
                          onCheckedChange={(s) =>
                            setRows((prev) =>
                              prev.map((r, i) =>
                                i === idx ? { ...r, draft: { ...r.draft, selected: s === true } } : r
                              )
                            )
                          }
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground [overflow-wrap:anywhere]">{draft.name}</span>
                            <Badge variant="outline" className="font-mono text-[10px] font-normal">
                              {draft.api_keys.length} Key ({maskSecretTail(draft.api_keys[0])})
                            </Badge>
                            <Badge variant={draft.enabled ? 'default' : 'secondary'} className="text-[10px] font-normal">
                              {draft.enabled ? '启用' : '默认停用'}
                            </Badge>
                            {modelCount > 0 && (
                              <Badge variant="outline" className="font-mono text-[10px] font-normal">
                                {modelCount} 模型
                              </Badge>
                            )}
                          </div>
                          <div className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                            {draft.base_url}
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Select
                          value={draft.billing_provider ?? 'none'}
                          disabled={Boolean(commit?.ok)}
                          onValueChange={(val) => {
                            const nextProv = val as BillingProvider;
                            setRows((prev) =>
                              prev.map((r, i) =>
                                i === idx
                                  ? {
                                      ...r,
                                      draft: {
                                        ...r.draft,
                                        billing_provider: nextProv,
                                        explicitBillingProvider: true,
                                        reserve: nextProv !== (r.draft.billing_provider ?? 'none') ? 0 : r.draft.reserve,
                                      },
                                    }
                                  : r
                              )
                            );
                          }}
                        >
                          <SelectTrigger size="sm" className="h-7 w-32 text-xs" data-testid={`bulk-provider-${idx}`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              <SelectItem value="none">关闭同步</SelectItem>
                              <SelectItem value="sub2api">Sub2API</SelectItem>
                              <SelectItem value="newapi">New API</SelectItem>
                            </SelectGroup>
                          </SelectContent>
                        </Select>

                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={row.detecting || Boolean(commit?.ok)}
                          onClick={() => void handleDetectSingle(idx)}
                          data-testid={`bulk-detect-${idx}`}
                        >
                          <Radar className="size-3" />
                          {row.detecting ? '探测中' : '探测'}
                        </Button>
                      </div>
                    </div>

                    {preview && !preview.ok && preview.error && (
                      <Alert variant="destructive" className="py-1.5">
                        <AlertCircle className="size-3.5" />
                        <AlertDescription className="text-[11px]">预览异常：{preview.error}</AlertDescription>
                      </Alert>
                    )}

                    {commit && (
                      <div className="flex items-center gap-1.5 text-[11px]">
                        {commit.ok ? (
                          <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="size-3.5" />
                            导入成功{commit.result?.id ? `（ID #${commit.result.id}）` : ''}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-destructive">
                            <AlertCircle className="size-3.5" />
                            导入失败：{commit.error || '未知错误'}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => handleClose(false)}>
                关闭
              </Button>
              <Button
                type="button"
                disabled={
                  importMutation.isPending ||
                  rows.every((r) => !r.draft.selected || Boolean(r.commit?.ok))
                }
                onClick={handleCommitSelected}
                data-testid="bulk-import-commit-btn"
              >
                <Upload className="size-4" />
                {importMutation.isPending ? '导入中…' : '正式导入所选项'}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
