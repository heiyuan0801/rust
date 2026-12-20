// 职责: 配置逐上游实际采购价、分组图片池，按模拟用量预览选路与费用。
// 关联文件:
//   src/cost.rs
//   src/dispatch.rs
//   frontend/src/api/client.ts
//   frontend/src/features/insights/controls.tsx
//   frontend/src/features/insights/data.ts
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   采购单价按站点实际模型保存。试算使用客户端模型别名。成交价不得再乘采购倍率。
import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Calculator, Check, Image, Plus, RefreshCw, Trash2, Pencil } from 'lucide-react';
import { toast } from 'sonner';
import { adminFetch } from '@/api/client';
import { useGroupsQuery, useUpstreamsQuery } from '@/api/hooks';
import {
  enabledModelNames,
  formatDispatchReason,
  formatMultiplierValue,
  STRATEGY_LABELS,
  type DispatchPreviewResponse,
  type UpstreamItem,
} from '@/lib/gateway';
import { Picker } from '@/features/insights/controls';
import { sources, usd } from '@/features/insights/data';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Card, CardTitle, CardContent, CardHeader, CardDescription } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { Skeleton } from '@/components/ui/skeleton';
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetHeader } from '@/components/ui/sheet';

type SyncPriceItem = {
  model: string;
  matched_from: string;
  action: 'inserted' | 'updated' | 'skipped';
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
};
type SyncPriceResponse = {
  source: string;
  scope: string;
  dry_run: boolean;
  active_models: number;
  matched: number;
  inserted: number;
  updated: number;
  skipped: number;
  items: SyncPriceItem[];
};
const syncSources: [string, string][] = [
  ['models_dev', 'models.dev 实时官方价目表（推荐，anomalyco/models.dev）'],
  ['builtin', '内置主流模型官价表（离线秒同步）'],
  ['openrouter', 'OpenRouter 实时官方价目表'],
  ['litellm', 'LiteLLM 社区价目表'],
  ['url', '自定义 HTTPS JSON 地址'],
];
const syncScopes: [string, string][] = [
  ['active', '仅同步当前已接入的模型（推荐）'],
  ['all', '导入价目表全量模型'],
];

function PriceSyncSheet({ close }: { close: () => void }) {
  const qc = useQueryClient();
  const [source, setSource] = useState('models_dev');
  const [url, setUrl] = useState('');
  const [scope, setScope] = useState('active');
  const [overwrite, setOverwrite] = useState(false);
  const [result, setResult] = useState<SyncPriceResponse | null>(null);

  const runSync = useMutation({
    mutationFn: (dryRun: boolean) =>
      adminFetch<SyncPriceResponse>('/admin/procurement/sync-prices', {
        method: 'POST',
        body: {
          source,
          ...(source === 'url' ? { url: url.trim() } : {}),
          scope,
          overwrite,
          dry_run: dryRun,
        },
      }),
    onSuccess: (res) => {
      setResult(res);
      if (!res.dry_run) {
        qc.invalidateQueries({ queryKey: ['meter-prices'] });
        qc.invalidateQueries({ queryKey: ['procurement'] });
        qc.invalidateQueries({ queryKey: ['market'] });
        toast.success(`同步完成：新增 ${res.inserted} 个、更新 ${res.updated} 个、跳过 ${res.skipped} 个`);
      }
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : '同步官方价目表失败'),
  });

  const fmtUsd = (v: number | null) =>
    v == null ? '—' : '$' + v.toLocaleString('en-US', { maximumFractionDigits: 4 });

  return (
    <Sheet
      open
      onOpenChange={(v) => {
        if (!v && !runSync.isPending) close();
      }}
    >
      <SheetContent data-testid="sync-prices-sheet" className="overflow-y-auto data-[side=right]:w-full sm:max-w-lg">
        <SheetHeader className="border-b pr-12">
          <SheetTitle>一键同步模型官方价目表</SheetTitle>
          <SheetDescription>
            写入全局模型基价（美元 / 百万 Token）。网关调度与结算时会自动乘以各上游的实时有效倍率，得出每个站的真实采购价。
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-4 px-4 pb-6 pt-2">
          <Field id="sync-source" title="价目表来源">
            <Picker
              id="sync-source"
              label="选择来源"
              value={source}
              items={syncSources}
              onChange={(v) => {
                setSource(v);
                setResult(null);
              }}
            />
          </Field>
          {source === 'url' && (
            <Field id="sync-url" title="自定义 JSON URL">
              <Input
                id="sync-url"
                data-testid="sync-url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://models.dev/api.json"
              />
            </Field>
          )}
          <Field id="sync-scope" title="匹配范围">
            <Picker
              id="sync-scope"
              label="匹配范围"
              value={scope}
              items={syncScopes}
              onChange={(v) => {
                setScope(v);
                setResult(null);
              }}
            />
          </Field>
          <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
            <div className="space-y-0.5">
              <Label htmlFor="sync-overwrite">覆盖已有模型基价</Label>
              <p className="text-xs text-muted-foreground">关闭时只填充未定价的模型，保留你手工改过的价格。</p>
            </div>
            <Switch
              id="sync-overwrite"
              data-testid="sync-overwrite"
              checked={overwrite}
              onCheckedChange={(v) => {
                setOverwrite(v);
                setResult(null);
              }}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              data-testid="sync-preview-btn"
              disabled={runSync.isPending || (source === 'url' && !url.trim())}
              onClick={() => runSync.mutate(true)}
            >
              预览匹配
            </Button>
            <Button
              type="button"
              data-testid="sync-apply-btn"
              disabled={runSync.isPending || (source === 'url' && !url.trim())}
              onClick={() => runSync.mutate(false)}
            >
              <RefreshCw className={runSync.isPending ? 'animate-spin' : ''} />
              {runSync.isPending ? '同步中...' : '立即同步'}
            </Button>
          </div>
          {result && (
            <div className="space-y-3 rounded-lg border p-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={result.dry_run ? 'secondary' : 'default'}>
                  {result.dry_run ? '预览结果（未写入）' : '已写入模型基价'}
                </Badge>
                <span>匹配 {result.matched} / {result.active_models}</span>
                <span>新增 {result.inserted}</span>
                <span>更新 {result.updated}</span>
                <span>跳过 {result.skipped}</span>
              </div>
              {result.items.length === 0 ? (
                <p className="text-muted-foreground">当前没有匹配到可同步的模型。</p>
              ) : (
                <div className="max-h-64 divide-y overflow-y-auto rounded border">
                  {result.items.slice(0, 40).map((item) => (
                    <div key={item.model} className="flex flex-wrap items-center justify-between gap-2 p-2">
                      <div className="min-w-0 flex-1 break-all">
                        <p className="font-mono font-medium">{item.model}</p>
                        <p className="text-muted-foreground">
                          入 {fmtUsd(item.input)} · 出 {fmtUsd(item.output)}
                          {item.cache_read != null ? ` · 缓存读 ${fmtUsd(item.cache_read)}` : ''}
                        </p>
                      </div>
                      <Badge variant={item.action === 'skipped' ? 'outline' : 'secondary'}>
                        {item.action === 'inserted' ? '新增' : item.action === 'updated' ? '更新' : '保留'}
                      </Badge>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

type Rate = {
  upstream_id: number;
  model: string;
  workload: string;
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  per_request: number | null;
  per_image: number | null;
  apply_multiplier: boolean;
};
type Policy = {
  enabled: boolean;
  exclusive: boolean;
  upstream_ids: number[];
  strategy: string;
  max_attempts: number;
  retry_delay_ms: number;
  queue_ms: number;
};
type SavedPolicy = { group_id: number; policy: Policy };
const defaultPolicy: Policy = {
  enabled: false,
  exclusive: false,
  upstream_ids: [],
  strategy: 'lowest_cost',
  max_attempts: 3,
  retry_delay_ms: 0,
  queue_ms: 0,
};
const types: [string, string][] = [
  ['text', '文本及其他'],
  ['image', '图片'],
];
function Field({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id}>{title}</Label>
      {children}
    </div>
  );
}
function priceText(rate: Rate) {
  const amount = (v: number) => '$' + v.toLocaleString('en-US', { maximumFractionDigits: 6 });
  if (rate.per_image != null) return amount(rate.per_image) + ' / 张';
  const parts: string[] = [];
  if (rate.input != null && rate.output != null)
    parts.push('输入 ' + amount(rate.input) + ' · 输出 ' + amount(rate.output) + ' / 百万 Token');
  if (rate.per_request != null) parts.push(amount(rate.per_request) + ' / 次');
  return parts.join(' + ');
}
function Editor({
  sites,
  initial,
  close,
  save,
  pending,
}: {
  sites: UpstreamItem[];
  initial: Rate | null;
  close: () => void;
  save: (r: Rate) => void;
  pending: boolean;
}) {
  const [site, setSite] = useState(String(initial?.upstream_id ?? sites[0]?.id ?? ''));
  const [model, setModel] = useState(initial?.model ?? '');
  const [kind, setKind] = useState(initial?.workload ?? 'text');
  const [mode, setMode] = useState(
    initial?.per_image != null ? 'image' : initial?.input != null || !initial ? 'token' : 'flat'
  );
  const [scale, setScale] = useState(initial?.apply_multiplier ?? false);
  const [values, setValues] = useState<Record<string, string>>(
    Object.fromEntries(
      ['input', 'output', 'cache_read', 'cache_write', 'per_image', 'per_request'].map((k) => [
        k,
        String(initial?.[k as keyof Rate] ?? ''),
      ])
    )
  );
  const models = sites.find((u) => String(u.id) === site)?.models ?? [];
  const numeric = (key: string, title: string, required = false) => (
    <Field id={'rate-' + key} title={title}>
      <Input
        type="number"
        id={'rate-' + key}
        data-testid={'rate-' + key}
        min={0}
        max={1000000}
        step="0.000001"
        required={required}
        value={values[key]}
        placeholder={required ? '请输入价格' : '可留空'}
        onChange={(e) => setValues({ ...values, [key]: e.target.value })}
      />
    </Field>
  );
  const get = (k: string) => (values[k] === '' ? null : Number(values[k]));
  return (
    <Sheet
      open
      onOpenChange={(v) => {
        if (!v && !pending) close();
      }}
    >
      <SheetContent data-testid="rate-sheet" className="overflow-y-auto data-[side=right]:w-full sm:max-w-lg">
        <SheetHeader className="border-b pr-12">
          <SheetTitle>{initial ? '编辑采购价' : '添加采购价'}</SheetTitle>
          <SheetDescription>
            金额统一使用美元。填入上游的原始模型名，保存后用于新请求，历史账单保持原价。
          </SheetDescription>
        </SheetHeader>
        <form
          className="space-y-5 px-4 pb-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!model.trim() || !site) return;
            save({
              upstream_id: Number(site),
              model: model.trim(),
              workload: kind,
              input: mode === 'token' ? get('input') : null,
              output: mode === 'token' ? get('output') : null,
              cache_read: mode === 'token' ? get('cache_read') : null,
              cache_write: mode === 'token' ? get('cache_write') : null,
              per_request: mode === 'image' ? null : get('per_request'),
              per_image: mode === 'image' ? get('per_image') : null,
              apply_multiplier: scale,
            });
          }}
        >
          {initial ? (
            <p className="break-all rounded-lg border p-3 text-sm">
              {sites.find((s) => s.id === initial.upstream_id)?.name} · {model} ·{' '}
              {kind === 'image' ? '图片' : '文本及其他'}
            </p>
          ) : (
            <>
              <Field title="上游" id="rate-site">
                <Picker
                  id="rate-site"
                  label="选择上游"
                  items={sites.map((s) => [String(s.id), s.name])}
                  value={site}
                  onChange={(v) => {
                    setSite(v);
                    setModel('');
                  }}
                />
              </Field>
              <Field id="rate-model" title="真实模型">
                <Input
                  id="rate-model"
                  data-testid="rate-model"
                  list="procurement-catalog"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="输入或选择模型"
                  required
                  maxLength={512}
                />
                <datalist id="procurement-catalog">
                  {models
                    .filter((m) => m.includes(model))
                    .slice(0, 100)
                    .map((m) => (
                      <option value={m} key={m} />
                    ))}
                </datalist>
                {model && !models.includes(model) && (
                  <p className="text-xs text-muted-foreground">
                    该模型暂未出现在此站目录。报价在模型同步后生效。
                  </p>
                )}
              </Field>
              <Field id="rate-kind" title="计费类型">
                <Picker
                  id="rate-kind"
                  label="计费类型"
                  value={kind}
                  items={types}
                  onChange={(v) => {
                    setKind(v);
                    setMode(v === 'image' ? 'image' : 'token');
                  }}
                />
              </Field>
            </>
          )}
          <Field id="rate-mode" title="计价单位">
            <Picker
              id="rate-mode"
              value={mode}
              label="计价单位"
              onChange={setMode}
              items={
                kind === 'image'
                  ? [
                      ['image', '每张图片'],
                      ['flat', '每次请求'],
                      ['token', '每百万 Token'],
                    ]
                  : [
                      ['token', '每百万 Token'],
                      ['flat', '每次请求'],
                    ]
              }
            />
          </Field>
          {mode === 'token' && (
            <div className="grid grid-cols-2 gap-3">
              {numeric('input', '输入', true)}
              {numeric('output', '输出', true)}
              {numeric('cache_read', '缓存读取')}
              {numeric('cache_write', '缓存写入')}
            </div>
          )}
          {mode === 'image'
            ? numeric('per_image', '每张采购单价', true)
            : numeric('per_request', mode === 'flat' ? '每次采购单价' : '每次额外费用', mode === 'flat')}
          <div className="space-y-2 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="rate-scale">单价还需乘上游倍率</Label>
              <Switch id="rate-scale" data-testid="rate-scale" checked={scale} onCheckedChange={setScale} />
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              {scale
                ? '使用填入的基价乘当前凭据的有效倍率。缺少倍率时成本未知。'
                : '按最终成交单价计算，避免重复打折。'}
            </p>
          </div>
          <Button
            data-testid="rate-save"
            type="submit"
            className="w-full"
            disabled={pending || !model.trim() || !site}
          >
            保存采购价
          </Button>
        </form>
      </SheetContent>
    </Sheet>
  );
}

function ImagePolicy({ group, sites, initial }: { group: number; sites: UpstreamItem[]; initial: Policy }) {
  const qc = useQueryClient();
  const [p, set] = useState(initial);
  const save = useMutation({
    mutationFn: () =>
      adminFetch('/admin/image-policies', { method: 'PUT', body: { group_id: group, policy: p } }),
    onSuccess: () => {
      toast.success('图片策略已保存');
      void qc.invalidateQueries({ queryKey: ['image-policies'] });
    },
    onError: (e) => toast.error(e.message),
  });
  const options = sites.filter((s) => s.group_ids.includes(group));
  const missing = p.upstream_ids.filter((i) => !options.some((s) => s.id === i));
  const numeric = (
    key: 'max_attempts' | 'queue_ms' | 'retry_delay_ms',
    label: string,
    min: number,
    max: number
  ) => (
    <Field id={'image-' + key} title={label}>
      <Input
        id={'image-' + key}
        type="number"
        min={min}
        max={max}
        value={p[key]}
        onChange={(e) => set({ ...p, [key]: Number(e.target.value) })}
        required
      />
    </Field>
  );
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <div className="flex items-center justify-between gap-4">
        <Label htmlFor="image-enabled">启用独立图片调度</Label>
        <Switch
          id="image-enabled"
          data-testid="image-enabled"
          checked={p.enabled}
          onCheckedChange={(enabled) => set({ ...p, enabled })}
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="image-strategy" title="图片策略">
          <Picker
            id="image-strategy"
            label="图片策略"
            value={p.strategy}
            items={Object.entries(STRATEGY_LABELS).filter(([k]) => k !== 'inherit')}
            onChange={(strategy) => set({ ...p, strategy })}
          />
        </Field>
        {numeric('max_attempts', '最多尝试次数', 1, 12)}
        {numeric('queue_ms', '排队上限（毫秒）', 0, 30000)}
        {numeric('retry_delay_ms', '重试间隔（毫秒）', 0, 5000)}
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium">可用图片站点</p>
        <p className="text-xs leading-5 text-muted-foreground">
          不勾选时使用组内所有兼容站点。勾选后只在指定范围调度，停用、低余额和熔断保护仍然生效。
        </p>
        {missing.length > 0 && (
          <Button
            size="sm"
            type="button"
            variant="outline"
            onClick={() => set({ ...p, upstream_ids: p.upstream_ids.filter((id) => !missing.includes(id)) })}
          >
            清除 {missing.length} 个已移出分组的站点
          </Button>
        )}
        <div className="max-h-72 divide-y overflow-y-auto rounded-lg border">
          {options.length === 0 ? (
            <p className="p-3 text-sm text-muted-foreground">分组尚未接入站点</p>
          ) : (
            options.map((u) => (
              <label key={u.id} className="flex items-center gap-3 px-3 py-3 text-sm">
                <Checkbox
                  checked={p.upstream_ids.includes(u.id)}
                  data-testid={'image-site-' + u.id}
                  onCheckedChange={(v) =>
                    set({
                      ...p,
                      upstream_ids:
                        v === true ? [...p.upstream_ids, u.id] : p.upstream_ids.filter((id) => id !== u.id),
                    })
                  }
                />
                <span className="min-w-0 flex-1 break-all">{u.name}</span>
                <Badge variant="outline">{u.enabled ? (u.options?.protocol ?? 'openai') : '已停用'}</Badge>
              </label>
            ))
          )}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <Checkbox
          id="image-exclusive"
          data-testid="image-exclusive"
          checked={p.exclusive}
          onCheckedChange={(v) => set({ ...p, exclusive: v === true })}
        />
        <Label htmlFor="image-exclusive">勾选的站点专供图片请求</Label>
      </div>
      {p.enabled && p.exclusive && (
        <p className="text-sm text-amber-700 dark:text-amber-400">
          普通对话将跳过这些站点，请为文本保留至少一个可用上游。
        </p>
      )}
      <Button
        type="submit"
        data-testid="image-save"
        disabled={save.isPending || !!missing.length || (p.exclusive && !p.upstream_ids.length)}
      >
        <Check />
        保存策略
      </Button>
    </form>
  );
}
function Simulation({ group, sites }: { group: number; sites: UpstreamItem[] }) {
  const [kind, setKind] = useState('text'),
    [model, setModel] = useState(''),
    [input, setInput] = useState('1000'),
    [output, setOutput] = useState('1024'),
    [units, setUnits] = useState('1');
  const models = enabledModelNames(sites, group);
  const preview = useMutation({
    mutationFn: () =>
      adminFetch<DispatchPreviewResponse>('/admin/dispatch/preview', {
        method: 'POST',
        body: {
          group_id: group,
          model: model.trim(),
          workload: kind,
          input_tokens: Number(input),
          output_tokens: Number(output),
          units: kind === 'image' ? Number(units) : 1,
        },
      }),
    onError: (e) => toast.error(e.message),
  });
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        preview.mutate();
      }}
      onChange={() => preview.reset()}
    >
      <Field id="sim-kind" title="请求类型">
        <Picker
          id="sim-kind"
          label="请求类型"
          items={types}
          value={kind}
          onChange={(v) => {
            setKind(v);
            preview.reset();
          }}
        />
      </Field>
      <Field id="sim-model" title="客户端模型名">
        <Input
          id="sim-model"
          data-testid="sim-model"
          list="client-models"
          value={model}
          onChange={(e) => setModel(e.target.value)}
          maxLength={512}
          required
          placeholder="填写对外名称或别名"
        />
        <datalist id="client-models">
          {[...models]
            .filter((m) => m.includes(model))
            .slice(0, 100)
            .map((m) => (
              <option key={m} value={m} />
            ))}
        </datalist>
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field id="sim-input" title="输入 Token">
          <Input
            type="number"
            min={0}
            max={1e9}
            id="sim-input"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            required
          />
        </Field>
        <Field id="sim-output" title="预计输出 Token">
          <Input
            type="number"
            min={0}
            max={1e9}
            id="sim-output"
            value={output}
            onChange={(e) => setOutput(e.target.value)}
            required
          />
        </Field>
        {kind === 'image' && (
          <Field id="sim-units" title="图片张数">
            <Input
              type="number"
              min={1}
              max={1000000}
              id="sim-units"
              value={units}
              onChange={(e) => setUnits(e.target.value)}
              required
            />
          </Field>
        )}
      </div>
      <Button type="submit" disabled={preview.isPending || !model.trim()} data-testid="sim-preview">
        <Calculator />
        试算选路
      </Button>
      {preview.data && (
        <div data-testid="sim-result" className="divide-y rounded-xl border">
          {!preview.data.data.length && (
            <p className="px-3 py-4 text-sm text-muted-foreground">没有可用的候选站点</p>
          )}
          {[...preview.data.data, ...preview.data.skipped].map((r, i) => (
            <div key={i} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
              <div className="min-w-0 flex-1 basis-40 break-all">
                <div>
                  {r.kind === 'candidate' ? i + 1 + ' · ' : ''}
                  {sites.find((u) => u.id === r.upstream_id)?.name ?? '#' + r.upstream_id} ·{' '}
                  {r.credential_id ? '凭据 #' + r.credential_id : '主密钥'}
                </div>
                <p className="text-xs text-muted-foreground">
                  {r.actual_model} · {STRATEGY_LABELS[r.reason] ?? formatDispatchReason(r.reason)}
                </p>
              </div>
              {r.kind === 'candidate' ? (
                <div className="text-right">
                  <p className="font-mono">{usd(r.estimated_cost_nanos)}</p>
                  <p className="text-xs text-muted-foreground">
                    {sources[r.cost_source ?? 'unknown']}
                    {r.cost_source !== 'site_final' &&
                      ' · ' + (formatMultiplierValue(r.multiplier) ?? '未知倍率')}
                  </p>
                </div>
              ) : (
                <Badge variant="outline">跳过</Badge>
              )}
            </div>
          ))}
        </div>
      )}
    </form>
  );
}
export function ProcurementPage() {
  const sitesQ = useUpstreamsQuery(),
    groupsQ = useGroupsQuery();
  const sites = sitesQ.data ?? [],
    groups = groupsQ.data ?? [];
  const [key, setKey] = useState(''),
    [tab, setTab] = useState(location.hash === '#images' ? 'images' : 'rates');
  const [edit, setEdit] = useState<Rate | null | undefined>(undefined),
    [remove, setRemove] = useState<Rate | null>(null),
    [syncOpen, setSyncOpen] = useState(false);
  const [search, setSearch] = useState(''),
    [limit, setLimit] = useState(30);
  const group = groups.find((g) => String(g.id) === key) ?? groups[0];
  const qc = useQueryClient();
  const rates = useQuery({
    queryKey: ['procurement'],
    queryFn: () => adminFetch<{ data: Rate[] }>('/admin/procurement'),
  });
  const images = useQuery({
    queryKey: ['image-policies'],
    queryFn: () => adminFetch<{ data: SavedPolicy[] }>('/admin/image-policies'),
  });
  const write = useMutation({
    mutationFn: (item: { rate: Rate; delete?: boolean }) =>
      adminFetch('/admin/procurement', {
        method: item.delete ? 'DELETE' : 'PUT',
        body: item.delete
          ? { upstream_id: item.rate.upstream_id, model: item.rate.model, workload: item.rate.workload }
          : item.rate,
      }),
    onSuccess: () => {
      setRemove(null);
      setEdit(undefined);
      toast.success('采购报价已更新');
      void qc.invalidateQueries({ queryKey: ['procurement'] });
    },
    onError: (e) => toast.error(e.message),
  });
  const names = new Map(sites.map((u) => [u.id, u.name])),
    shown = (rates.data?.data ?? []).filter((r) =>
      (r.model + ' ' + names.get(r.upstream_id)).toLowerCase().includes(search.toLowerCase())
    );
  const saved = images.data?.data.find((r) => r.group_id === group?.id)?.policy ?? defaultPolicy;
  return (
    <section className="max-w-5xl min-w-0 space-y-4" data-testid="procurement-page">
      <Tabs value={tab} onValueChange={setTab} className="gap-4">
        <TabsList className="grid w-full grid-cols-3 sm:w-fit">
          <TabsTrigger value="rates">采购单价</TabsTrigger>
          <TabsTrigger value="images" data-testid="tab-images">
            图片调度
          </TabsTrigger>
          <TabsTrigger value="simulate" data-testid="tab-simulate">
            成本试算
          </TabsTrigger>
        </TabsList>
        {(sitesQ.isError || groupsQ.isError || rates.isError || images.isError) && (
          <Alert variant="destructive">
            <AlertTitle>配置加载异常</AlertTitle>
            <AlertDescription>请刷新后再修改。</AlertDescription>
          </Alert>
        )}
        <TabsContent value="rates" className="space-y-4">
          <Card className="shadow-none">
            <CardHeader>
              <CardTitle>上游采购价</CardTitle>
              <CardDescription>
                同优先级、同健康状态下，最低成本策略先比较能估算的美元总成本。没有站点价时尝试模型基价乘采购倍率，仍无报价再按倍率排序。实际成本按返回用量结算。
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap gap-2">
                <Input
                  className="min-w-0 flex-1 basis-44"
                  placeholder="搜索站点或模型"
                  aria-label="搜索报价"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setLimit(30);
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  data-testid="sync-prices-btn"
                  onClick={() => setSyncOpen(true)}
                >
                  <RefreshCw />
                  一键同步官价
                </Button>
                <Button
                  data-testid="add-rate"
                  disabled={!sites.length || rates.isError || rates.isPending}
                  onClick={() => setEdit(null)}
                >
                  <Plus />
                  添加报价
                </Button>
              </div>
              {rates.isPending ? (
                <Skeleton className="h-24" />
              ) : !shown.length ? (
                <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
                  {sites.length ? '暂无匹配的报价，可在此录入各站的实际采购单价。' : '请先接入上游。'}
                </div>
              ) : (
                <div className="divide-y rounded-lg border">
                  {shown.slice(0, limit).map((r) => (
                    <div
                      key={JSON.stringify([r.upstream_id, r.model, r.workload])}
                      className="flex flex-wrap items-center gap-3 p-3 text-sm"
                      data-testid="rate-row"
                    >
                      <div className="min-w-0 flex-1 basis-52 space-y-1 break-all">
                        <p className="font-medium">
                          {names.get(r.upstream_id)} · {r.model}
                        </p>
                        <p className="text-xs text-muted-foreground">{priceText(r)}</p>
                        <Badge variant="secondary">
                          {r.workload === 'image' ? '图片' : '文本及其他'} ·{' '}
                          {r.apply_multiplier ? '再乘倍率' : '最终单价'}
                        </Badge>
                      </div>
                      <Button variant="outline" size="sm" onClick={() => setEdit(r)}>
                        <Pencil />
                        编辑
                      </Button>
                      <Button variant="ghost" size="icon" aria-label="删除报价" onClick={() => setRemove(r)}>
                        <Trash2 />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
              {shown.length > limit && (
                <Button variant="outline" onClick={() => setLimit(limit + 30)}>
                  显示更多
                </Button>
              )}
            </CardContent>
          </Card>
        </TabsContent>
        {(['images', 'simulate'] as const).map((t) => (
          <TabsContent value={t} key={t}>
            <Card className="shadow-none">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  {t === 'images' ? (
                    <>
                      <Image className="size-4" />
                      分组图片策略
                    </>
                  ) : (
                    '按请求试算'
                  )}
                </CardTitle>
                <CardDescription>
                  {t === 'images'
                    ? '独立策略用于生图、编辑和变体，包括 Gemini 的图片请求。关闭时沿用分组策略。'
                    : '试算仅读取本地配置，不会发起付费请求。结果会受分组策略、优先级和站点可用性影响。'}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {!group ? (
                  <p className="text-sm text-muted-foreground">请先创建分组</p>
                ) : (
                  <>
                    <Field id="procurement-group" title="分组">
                      <Picker
                        id="procurement-group"
                        label="选择分组"
                        items={groups.map((g) => [String(g.id), g.name])}
                        value={String(group.id)}
                        onChange={setKey}
                      />
                    </Field>
                    {t === 'images' ? (
                      images.data && !images.isError && !sitesQ.isError ? (
                        <ImagePolicy
                          key={group.id + JSON.stringify(saved)}
                          initial={saved}
                          sites={sites}
                          group={group.id}
                        />
                      ) : (
                        <Skeleton className="h-32" />
                      )
                    ) : (
                      <Simulation key={group.id} sites={sites} group={group.id} />
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        ))}
      </Tabs>
      {syncOpen && <PriceSyncSheet close={() => setSyncOpen(false)} />}
      {edit !== undefined && (
        <Editor
          sites={sites}
          initial={edit}
          close={() => setEdit(undefined)}
          pending={write.isPending}
          save={(rate) => write.mutate({ rate })}
        />
      )}
      <ConfirmDialog
        open={!!remove}
        onOpenChange={(v) => {
          if (!v) setRemove(null);
        }}
        title="删除采购价？"
        description="新请求将回退到模型基价或倍率，历史账单保持不变。"
        onConfirm={() => {
          if (remove) write.mutate({ rate: remove, delete: true });
        }}
      />
    </section>
  );
}
