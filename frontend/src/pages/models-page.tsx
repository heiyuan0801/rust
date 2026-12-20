// 职责: 采用官方 shadcn/ui Neutral 列表与工具条重构模型聚合目录页，展示可用模型及来源上游的优先级、倍率与受限状态。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/components/ui/input-group.tsx
//   frontend/src/components/ui/empty.tsx
//   frontend/src/components/catalog-pager.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json

import { useMemo, useState } from 'react';
import { CatalogPager } from '@/components/catalog-pager';
import { toast } from 'sonner';
import { Boxes, Copy, Search } from 'lucide-react';
import { useGroupsQuery, useUpstreamsQuery } from '@/api/hooks';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { copyToClipboard } from '@/lib/clipboard';
import {
  aggregateModelCatalog,
  catalogPage,
  filterModelCatalog,
  BLOCKED_REASON_LABELS,
  formatMultiplierValue,
  PRICE_SOURCE_LABELS,
} from '@/lib/gateway';

export function ModelsPage() {
  const upstreamsQuery = useUpstreamsQuery(true);
  const groupsQuery = useGroupsQuery(true);

  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [groupFilter, setGroupFilter] = useState('all');
  const [onlyEnabled, setOnlyEnabled] = useState(true);
  const [includeDisabledModels, setIncludeDisabledModels] = useState(false);

  const groups = groupsQuery.data ?? [];
  const upstreams = upstreamsQuery.data ?? [];

  const groupNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const catalog = useMemo(
    () =>
      aggregateModelCatalog(upstreams, {
        groupId: groupFilter,
        onlyEnabled,
        includeDisabledModels,
      }),
    [upstreams, groupFilter, onlyEnabled, includeDisabledModels]
  );
  const models = useMemo(() => filterModelCatalog(catalog, query), [catalog, query]);
  const visible = catalogPage(models, page);

  const handleCopyModel = async (modelId: string) => {
    try {
      await copyToClipboard(modelId);
      toast.success(`已复制模型名：${modelId}`);
    } catch {
      toast.error('复制失败');
    }
  };

  return (
    <div className="space-y-3 sm:space-y-4" data-testid="models-page">
      {/* Compact Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <span>
          匹配 <span className="font-mono font-medium text-foreground tabular-nums">{models.length}</span> 个模型
        </span>
        <div className="flex flex-wrap items-center gap-4">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none">
            <Switch
              size="sm"
              checked={includeDisabledModels}
              onCheckedChange={(value) => {
                setIncludeDisabledModels(value);
                setPage(1);
              }}
              aria-label="显示已禁用的模型"
              data-testid="models-show-disabled-switch"
            />
            <span>含禁用模型</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none">
            <Switch
              size="sm"
              checked={onlyEnabled}
              onCheckedChange={(value) => {
                setOnlyEnabled(value);
                setPage(1);
              }}
              aria-label="仅展示已启用上游的模型"
              data-testid="models-only-enabled-switch"
            />
            <span>仅已启用</span>
          </label>
        </div>
      </div>

      {/* Compact Filter Toolbar */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <InputGroup className="flex-1 bg-background">
          <InputGroupAddon align="inline-start">
            <Search className="size-4" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
            placeholder="搜索模型 ID 或来源站点…"
            data-testid="models-search-input"
          />
        </InputGroup>

        <Select value={groupFilter} onValueChange={(value) => {
          setGroupFilter(value);
          setPage(1);
        }}>
          <SelectTrigger size="sm" className="w-full bg-background sm:w-40" data-testid="models-group-filter">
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
      </div>

      <CatalogPager page={visible.page} pages={visible.pages} onPage={setPage} />

      {/* Main List Surface */}
      {upstreamsQuery.isLoading ? (
        <div className="space-y-2 rounded-lg border bg-card p-4">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : models.length === 0 ? (
        <Empty className="border bg-card py-12" data-testid="models-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Boxes className="size-4" />
            </EmptyMedia>
            <EmptyTitle>暂无可展示的模型</EmptyTitle>
            <EmptyDescription>确认上游已同步模型，或调整分组与启用筛选。</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div
          className="divide-y divide-border overflow-hidden rounded-lg border bg-card"
          data-testid="models-list"
        >
          {visible.rows.map((entry) => (
            <div
              key={entry.model}
              data-testid={`model-item-${entry.model}`}
              className="space-y-2.5 px-4 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <code className="font-mono text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                    {entry.model}
                  </code>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => handleCopyModel(entry.model)}
                    aria-label={`复制模型 ${entry.model}`}
                  >
                    <Copy className="size-3.5 text-muted-foreground" />
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="font-normal">
                    已启用 {entry.enabledUpstreamCount} 站
                  </Badge>
                  {entry.groupIds.map((gid) => (
                    <Badge key={gid} variant="secondary" className="font-normal">
                      {groupNameMap.get(gid) ?? `#${gid}`}
                    </Badge>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {entry.sources.map((src, idx) => {
                  const mult = formatMultiplierValue(src.multiplier);
                  return (
                    <div
                      key={src.id}
                      className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-md border bg-muted/35 px-2.5 py-1 text-xs"
                    >
                      <span className="font-mono text-muted-foreground">#{idx + 1}</span>
                      <span className="font-medium text-foreground [overflow-wrap:anywhere]">{src.name}</span>
                      {src.is_alias && src.actual_model && (
                        <Badge variant="outline" className="font-mono text-[10px] font-normal">
                          → {src.actual_model}
                        </Badge>
                      )}
                      <span className="font-mono text-muted-foreground tabular-nums">
                        P{src.priority} · {mult ?? '未知'} ({PRICE_SOURCE_LABELS[src.price_source] ?? src.price_source})
                      </span>
                      {src.disabled ? (
                        <span className="text-destructive">模型已禁用</span>
                      ) : src.blocked_reason ? (
                        <span className="text-destructive">
                          主密钥 · {BLOCKED_REASON_LABELS[src.blocked_reason] ?? src.blocked_reason}
                        </span>
                      ) : !src.enabled ? (
                        <span className="text-amber-600 dark:text-amber-400">已停用</span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
      <CatalogPager page={visible.page} pages={visible.pages} onPage={setPage} />
    </div>
  );
}
