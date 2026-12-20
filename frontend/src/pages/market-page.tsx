// 职责: 实现模型市场与定价表管理页，展示真实上游来源、别名映射与主凭据参考倍率，支持价格表增删改并严格区分未定价与明确零元免费。
// 关联文件:
//   frontend/src/features/management/types.ts
//   frontend/src/features/management/helpers.ts
//   frontend/src/features/management/hooks.ts
//   frontend/src/components/confirm-dialog.tsx
//   frontend/src/components/catalog-pager.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   price 为 null 表示未定价，只有显式 0 才代表免费；输入与输出单价需成对配置，或仅配置按次固定价。
//   历史请求沿用授权时价格快照，修改价格不会重算历史账单。

import { useMemo, useState } from 'react';
import { CatalogPager } from '@/components/catalog-pager';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowRight,
  Coins,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Store,
  Trash2,
} from 'lucide-react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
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
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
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
import { useIsMobile } from '@/hooks/use-mobile';
import { catalogPage, formatMultiplierValue, PRICE_SOURCE_LABELS } from '@/lib/gateway';
import { cn } from '@/lib/utils';
import {
  buildModelPricePayload,
  formatPriceRate,
  isExplicitFreePrice,
  type ModelPriceFormInput,
} from '@/features/management/helpers';
import {
  useDeletePriceMutation,
  useMarketplaceQuery,
  useUpsertPriceMutation,
} from '@/features/management/hooks';
import type { MarketplaceItem, ModelPrice } from '@/features/management/types';

type MarketFilterMode = 'all' | 'priced' | 'unpriced' | 'free' | 'no_upstream';

const EMPTY_PRICE_FORM: ModelPriceFormInput = {
  model: '',
  input: '',
  output: '',
  cache_read: '',
  cache_write: '',
  per_request: '',
  sale_multiplier: '1',
};

function priceToForm(model: string, price: ModelPrice | null): ModelPriceFormInput {
  if (!price) {
    return { ...EMPTY_PRICE_FORM, model };
  }
  return {
    model: price.model,
    input: price.input === null ? '' : String(price.input),
    output: price.output === null ? '' : String(price.output),
    cache_read: price.cache_read === null ? '' : String(price.cache_read),
    cache_write: price.cache_write === null ? '' : String(price.cache_write),
    per_request: price.per_request === null ? '' : String(price.per_request),
    sale_multiplier: String(price.sale_multiplier ?? 1),
  };
}

export function MarketPage() {
  const isMobile = useIsMobile();
  const marketQuery = useMarketplaceQuery(true);
  const upsertPrice = useUpsertPriceMutation();
  const deletePrice = useDeletePriceMutation();

  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [filterMode, setFilterMode] = useState<MarketFilterMode>('all');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingLockedModel, setEditingLockedModel] = useState(false);
  const [form, setForm] = useState<ModelPriceFormInput>(EMPTY_PRICE_FORM);
  const [formError, setFormError] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);

  const items = marketQuery.data ?? [];

  const stats = useMemo(() => {
    let priced = 0;
    let free = 0;
    let unpriced = 0;
    for (const item of items) {
      if (!item.price) unpriced += 1;
      else {
        priced += 1;
        if (isExplicitFreePrice(item.price)) free += 1;
      }
    }
    return { total: items.length, priced, free, unpriced };
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (filterMode === 'priced' && !item.price) return false;
      if (filterMode === 'unpriced' && item.price) return false;
      if (filterMode === 'free' && !isExplicitFreePrice(item.price)) return false;
      if (filterMode === 'no_upstream' && item.upstreams.length > 0) return false;
      if (!q) return true;
      return (
        item.model.toLowerCase().includes(q) ||
        item.upstreams.some(
          (u) =>
            u.name.toLowerCase().includes(q) ||
            (u.actual_model ?? '').toLowerCase().includes(q)
        )
      );
    });
  }, [filterMode, items, search]);
  const visible = catalogPage(filteredItems, page);

  const openCreateDialog = () => {
    setEditingLockedModel(false);
    setForm(EMPTY_PRICE_FORM);
    setFormError('');
    setDialogOpen(true);
  };

  const openEditDialog = (item: MarketplaceItem) => {
    setEditingLockedModel(true);
    setForm(priceToForm(item.model, item.price));
    setFormError('');
    setDialogOpen(true);
  };

  const handleSavePrice = async () => {
    setFormError('');
    const built = buildModelPricePayload(form);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    try {
      await upsertPrice.mutateAsync(built.value);
      toast.success(`已保存模型「${built.value.model}」定价`);
      setDialogOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存价格失败');
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      await deletePrice.mutateAsync(deleteTarget);
      toast.success(`已删除模型「${deleteTarget}」定价`);
      setDeleteTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除价格失败');
    }
  };

  const renderPriceSummary = (price: ModelPrice | null) => {
    if (!price) {
      return (
        <Badge variant="outline" className="text-[11px] text-muted-foreground">
          未定价（未知）
        </Badge>
      );
    }
    if (isExplicitFreePrice(price)) {
      return (
        <Badge variant="secondary" className="text-[11px] text-emerald-700 dark:text-emerald-400">
          免费 ($0)
        </Badge>
      );
    }
    return (
      <div className="space-y-0.5 font-mono text-xs tabular-nums">
        {price.input !== null && price.output !== null && (
          <div>
            入 {formatPriceRate(price.input)} / 出 {formatPriceRate(price.output)}
            <span className="font-sans text-[11px] text-muted-foreground"> /1M</span>
          </div>
        )}
        {(price.cache_read !== null || price.cache_write !== null) && (
          <div className="text-[11px] text-muted-foreground">
            缓存读 {price.cache_read === null ? '同输入' : formatPriceRate(price.cache_read)} · 写{' '}
            {price.cache_write === null ? '同输入' : formatPriceRate(price.cache_write)}
          </div>
        )}
        {price.per_request !== null && (
          <div className="text-[11px]">按次 {formatPriceRate(price.per_request)}</div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4" data-testid="market-page">
      {/* Header & Filters */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            共 <span className="font-mono font-medium text-foreground">{stats.total}</span> 模型
          </span>
          <span>·</span>
          <span>
            已定价 <span className="font-mono font-medium text-foreground">{stats.priced}</span>
          </span>
          <span>·</span>
          <span>
            未定价 <span className="font-mono font-medium text-foreground">{stats.unpriced}</span>
          </span>
          {stats.free > 0 && (
            <>
              <span>·</span>
              <span>
                明确免费 <span className="font-mono font-medium text-foreground">{stats.free}</span>
              </span>
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => void marketQuery.refetch()}
            disabled={marketQuery.isFetching}
            data-testid="market-refresh-btn"
          >
            <RefreshCw className={cn('size-3.5', marketQuery.isFetching && 'animate-spin')} />
            刷新
          </Button>
          <Button size="sm" onClick={openCreateDialog} data-testid="market-add-price-btn">
            <Plus className="size-4" />
            新增定价
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-2 pt-4 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="搜索对外模型、真实映射或上游名称…"
              className="h-8 pl-8 text-xs"
              data-testid="market-search-input"
            />
          </div>
          <Select value={filterMode} onValueChange={(v) => {
            setFilterMode(v as MarketFilterMode);
            setPage(1);
          }}>
            <SelectTrigger className="h-8 w-full text-xs sm:w-40" data-testid="market-filter-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部模型</SelectItem>
              <SelectItem value="priced">已定价</SelectItem>
              <SelectItem value="unpriced">未定价</SelectItem>
              <SelectItem value="free">仅免费 ($0)</SelectItem>
              <SelectItem value="no_upstream">仅价格表（无上游）</SelectItem>
            </SelectContent>
          </Select>
        </CardContent>
      </Card>

      {marketQuery.isError && (
        <Alert variant="destructive" data-testid="market-error-alert">
          <AlertTriangle className="size-4" />
          <AlertDescription className="text-xs">
            {marketQuery.error instanceof Error ? marketQuery.error.message : '加载模型市场失败'}
          </AlertDescription>
        </Alert>
      )}

      <CatalogPager page={visible.page} pages={visible.pages} onPage={setPage} />
      {marketQuery.isLoading ? (
        <div className="space-y-2 rounded-lg border bg-card p-4">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : filteredItems.length === 0 ? (
        <Empty className="border bg-card py-12" data-testid="market-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Store className="size-4" />
            </EmptyMedia>
            <EmptyTitle>暂无匹配模型</EmptyTitle>
            <EmptyDescription>可添加上游站点同步模型，或直接新增模型价格条目。</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" onClick={openCreateDialog}>
              <Plus className="size-4" />
              新增模型定价
            </Button>
          </EmptyContent>
        </Empty>
      ) : !isMobile ? (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <Table data-testid="market-table">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-4">对外模型</TableHead>
                <TableHead>真实来源与映射</TableHead>
                <TableHead>价格表（USD）</TableHead>
                <TableHead className="text-right">销售倍率</TableHead>
                <TableHead className="pr-4 text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.rows.map((item) => (
                <TableRow key={item.model} data-testid={`market-row-${item.model}`}>
                  <TableCell className="max-w-[200px] pl-4 font-mono text-xs font-medium">
                    <div className="truncate" title={item.model}>
                      {item.model}
                    </div>
                  </TableCell>
                  <TableCell>
                    {item.upstreams.length === 0 ? (
                      <span className="text-xs text-muted-foreground">暂无上游来源（仅价格表）</span>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {item.upstreams.map((u) => {
                          const mapped = u.actual_model && u.actual_model !== item.model;
                          const mult = formatMultiplierValue(u.multiplier);
                          return (
                            <Badge
                              key={`${u.id}-${u.actual_model ?? item.model}`}
                              variant={u.enabled ? 'secondary' : 'outline'}
                              className="gap-1 font-normal text-[11px]"
                            >
                              <span>{u.name}</span>
                              {mapped && (
                                <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-muted-foreground">
                                  <ArrowRight className="size-2.5" />
                                  {u.actual_model}
                                </span>
                              )}
                              <span className="font-mono text-[10px] text-muted-foreground">
                                {mult ? `${mult} (${PRICE_SOURCE_LABELS[u.price_source] ?? u.price_source})` : '倍率未知'}
                              </span>
                            </Badge>
                          );
                        })}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>{renderPriceSummary(item.price)}</TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {item.price ? formatMultiplierValue(item.price.sale_multiplier) ?? '0×' : '—'}
                  </TableCell>
                  <TableCell className="pr-4 text-right">
                    <div className="flex justify-end gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => openEditDialog(item)}
                        data-testid={`market-edit-${item.model}`}
                      >
                        <Pencil className="size-3" />
                        {item.price ? '改价' : '定价'}
                      </Button>
                      {item.price && (
                        <Button
                          size="xs"
                          variant="ghost"
                          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => setDeleteTarget(item.model)}
                          data-testid={`market-delete-${item.model}`}
                        >
                          <Trash2 className="size-3" />
                          删除
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-lg border bg-card">
          {visible.rows.map((item) => (
            <div key={item.model} data-testid={`market-card-${item.model}`} className="space-y-2 px-3 py-3 text-xs">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 font-mono font-medium break-all">{item.model}</div>
                <span className="shrink-0 font-mono text-muted-foreground">
                  {item.price ? formatMultiplierValue(item.price.sale_multiplier) : '—'}
                </span>
              </div>
              <div>{renderPriceSummary(item.price)}</div>
              <div className="flex flex-wrap gap-1">
                {item.upstreams.length === 0 ? (
                  <span className="text-[11px] text-muted-foreground">暂无上游来源</span>
                ) : (
                  item.upstreams.map((u) => (
                    <Badge key={u.id} variant={u.enabled ? 'secondary' : 'outline'} className="text-[10px] font-normal">
                      {u.name}
                      {u.actual_model && u.actual_model !== item.model ? ` → ${u.actual_model}` : ''} ·{' '}
                      {formatMultiplierValue(u.multiplier) ?? '未知'}
                    </Badge>
                  ))
                )}
              </div>
              <div className="flex justify-end gap-1.5 border-t pt-2">
                <Button size="xs" variant="outline" onClick={() => openEditDialog(item)}>
                  {item.price ? '改价' : '定价'}
                </Button>
                {item.price && (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-destructive"
                    onClick={() => setDeleteTarget(item.model)}
                  >
                    删除
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <CatalogPager page={visible.page} pages={visible.pages} onPage={setPage} />

      {/* Upsert Price Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent
          data-testid="market-price-dialog"
          className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-lg"
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Coins className="size-4" />
              {editingLockedModel ? `编辑定价：${form.model}` : '新增模型定价'}
            </DialogTitle>
            <DialogDescription>
              Token 单价按每百万 Token 美元计；明确填 0 代表免费，留空表示未设置。缓存单价留空默认沿用输入价。
            </DialogDescription>
          </DialogHeader>

          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="price-model">对外模型名 *</FieldLabel>
              <Input
                id="price-model"
                value={form.model}
                disabled={editingLockedModel}
                onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
                placeholder="例如：gpt-4o-mini"
                data-testid="price-model-input"
              />
            </Field>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="price-input">输入单价 ($ / 1M)</FieldLabel>
                <Input
                  id="price-input"
                  inputMode="decimal"
                  value={form.input}
                  onChange={(e) => setForm((f) => ({ ...f, input: e.target.value }))}
                  placeholder="留空或填 0 代表免费"
                  data-testid="price-input-rate"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="price-output">输出单价 ($ / 1M)</FieldLabel>
                <Input
                  id="price-output"
                  inputMode="decimal"
                  value={form.output}
                  onChange={(e) => setForm((f) => ({ ...f, output: e.target.value }))}
                  placeholder="与输入单价成对填写"
                  data-testid="price-output-rate"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="price-cache-read">缓存读 ($ / 1M)</FieldLabel>
                <Input
                  id="price-cache-read"
                  inputMode="decimal"
                  value={form.cache_read}
                  onChange={(e) => setForm((f) => ({ ...f, cache_read: e.target.value }))}
                  placeholder="留空沿用输入价"
                  data-testid="price-cache-read-rate"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="price-cache-write">缓存写 ($ / 1M)</FieldLabel>
                <Input
                  id="price-cache-write"
                  inputMode="decimal"
                  value={form.cache_write}
                  onChange={(e) => setForm((f) => ({ ...f, cache_write: e.target.value }))}
                  placeholder="留空沿用输入价"
                  data-testid="price-cache-write-rate"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="price-per-request">按次固定价 ($ / 次)</FieldLabel>
                <Input
                  id="price-per-request"
                  inputMode="decimal"
                  value={form.per_request}
                  onChange={(e) => setForm((f) => ({ ...f, per_request: e.target.value }))}
                  placeholder="固定计次模型可单独填写"
                  data-testid="price-per-request-rate"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="price-sale-mult">模型销售倍率</FieldLabel>
                <Input
                  id="price-sale-mult"
                  inputMode="decimal"
                  value={form.sale_multiplier}
                  onChange={(e) => setForm((f) => ({ ...f, sale_multiplier: e.target.value }))}
                  placeholder="默认 1"
                  data-testid="price-sale-multiplier"
                />
                <FieldDescription className="text-[11px]">与下游 Key 销售倍率相乘计算销售额。</FieldDescription>
              </Field>
            </div>

            {formError && (
              <Alert variant="destructive" data-testid="price-form-error">
                <AlertDescription className="text-xs">{formError}</AlertDescription>
              </Alert>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
                取消
              </Button>
              <Button
                type="button"
                disabled={upsertPrice.isPending}
                onClick={handleSavePrice}
                data-testid="price-submit-btn"
              >
                保存定价
              </Button>
            </DialogFooter>
          </FieldGroup>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="确认删除模型定价"
        description={
          deleteTarget
            ? `确定删除模型「${deleteTarget}」的价格配置吗？删除后该模型变为未定价状态，设预算上限的 Key 将无法调用此模型。`
            : ''
        }
        isPending={deletePrice.isPending}
        onConfirm={handleConfirmDelete}
        testId="market-delete-confirm-dialog"
        confirmTestId="market-delete-confirm-ok-btn"
      />
    </div>
  );
}
