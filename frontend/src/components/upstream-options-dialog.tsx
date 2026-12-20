// 职责: 实现上游站点高级选项弹窗（GET/PUT /admin/upstreams/{id}/options），覆盖协议、权重、并发/RPM、定时正则同步、模型别名与禁用、镜像确认、代理与自定义头保留/更新/清除及流式探测。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/pages/upstreams-page.tsx
//   frontend/src/components/ui/dialog.tsx
//   frontend/src/components/ui/field.tsx
// 注意事项:
//   新增备用镜像时必须勾选 confirm_mirrors=true；代理和自定义头默认保留（省略字段），显式选择清除时传空字符串/空对象；不回显后端已存储的代理凭据或请求头值。

import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { AlertCircle, AlertTriangle, Save } from 'lucide-react';
import {
  useUpdateUpstreamOptionsMutation,
  useUpstreamOptionsQuery,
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
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSeparator,
  FieldSet,
} from '@/components/ui/field';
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
import { Textarea } from '@/components/ui/textarea';
import {
  DEFAULT_UPSTREAM_OPTIONS,
  formatAliasesText,
  formatUnixTime,
  normalizeUpstreamOptions,
  parseAliasesText,
  parseCustomHeadersText,
  parseModelsInput,
  UPSTREAM_PROTOCOL_LABELS,
  validateUpstreamOptions,
  type UpstreamItem,
  type UpstreamOptions,
  type UpstreamProtocol,
} from '@/lib/gateway';

type SecretFieldMode = 'keep' | 'replace' | 'clear';

interface UpstreamOptionsDialogProps {
  upstream: UpstreamItem | null;
  onOpenChange: (open: boolean) => void;
}

export function UpstreamOptionsDialog({ upstream, onOpenChange }: UpstreamOptionsDialogProps) {
  const optionsQuery = useUpstreamOptionsQuery(upstream?.id ?? null, Boolean(upstream));
  const updateOptions = useUpdateUpstreamOptionsMutation();

  const [protocol, setProtocol] = useState<UpstreamProtocol>('openai');
  const [weight, setWeight] = useState('100');
  const [concurrency, setConcurrency] = useState('0');
  const [rpm, setRpm] = useState('0');
  const [syncMinutes, setSyncMinutes] = useState('0');
  const [pattern, setPattern] = useState('');
  const [aliasesText, setAliasesText] = useState('');
  const [aliasesOnly, setAliasesOnly] = useState(false);
  const [disabledModelsText, setDisabledModelsText] = useState('');
  const [mirrorsText, setMirrorsText] = useState('');
  const [confirmMirrors, setConfirmMirrors] = useState(false);
  const [probeStream, setProbeStream] = useState(false);

  const [proxyMode, setProxyMode] = useState<SecretFieldMode>('keep');
  const [proxyInput, setProxyInput] = useState('');
  const [headersMode, setHeadersMode] = useState<SecretFieldMode>('keep');
  const [headersInput, setHeadersInput] = useState('');

  const [submitError, setSubmitError] = useState('');

  const loaded = optionsQuery.data;

  useEffect(() => {
    if (!loaded) return;
    const opts = normalizeUpstreamOptions(loaded.options);
    setProtocol(opts.protocol);
    setWeight(String(opts.weight));
    setConcurrency(String(opts.concurrency));
    setRpm(String(opts.rpm));
    setSyncMinutes(String(opts.sync_minutes));
    setPattern(opts.pattern);
    setAliasesText(formatAliasesText(opts.aliases));
    setAliasesOnly(opts.aliases_only);
    setDisabledModelsText(opts.disabled_models.join('\n'));
    setMirrorsText(opts.mirrors.join('\n'));
    setConfirmMirrors(false);
    setProbeStream(opts.probe_stream);
    setProxyMode('keep');
    setProxyInput('');
    setHeadersMode('keep');
    setHeadersInput('');
    setSubmitError('');
  }, [loaded, upstream?.id]);

  const parsedMirrors = useMemo(
    () =>
      mirrorsText
        .split(/\r?\n/)
        .map((m) => m.trim())
        .filter(Boolean),
    [mirrorsText]
  );

  const existingMirrorsSet = useMemo(
    () => new Set(normalizeUpstreamOptions(loaded?.options).mirrors),
    [loaded]
  );

  const hasNewMirrors = useMemo(
    () => parsedMirrors.some((m) => !existingMirrorsSet.has(m)),
    [parsedMirrors, existingMirrorsSet]
  );

  const handleClose = (open: boolean) => {
    if (!open) {
      setProxyInput('');
      setHeadersInput('');
      setSubmitError('');
    }
    onOpenChange(open);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!upstream || !loaded) return;
    setSubmitError('');

    const aliasRes = parseAliasesText(aliasesText);
    if (!aliasRes.ok) {
      setSubmitError(aliasRes.error);
      return;
    }

    const disabledRes = parseModelsInput(disabledModelsText);
    if (!disabledRes.ok) {
      setSubmitError(disabledRes.error);
      return;
    }

    const toInt = (raw: string) => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : -1);
    const nextOptions: UpstreamOptions = {
      ...DEFAULT_UPSTREAM_OPTIONS,
      protocol,
      weight: toInt(weight),
      concurrency: toInt(concurrency),
      rpm: toInt(rpm),
      sync_minutes: toInt(syncMinutes),
      pattern: pattern.trim(),
      aliases: aliasRes.aliases,
      aliases_only: aliasesOnly,
      disabled_models: disabledRes.models,
      mirrors: parsedMirrors,
      probe_stream: probeStream,
    };

    const optErrors = validateUpstreamOptions(nextOptions, upstream.base_url);
    const firstErr = Object.values(optErrors)[0];
    if (firstErr) {
      setSubmitError(firstErr);
      return;
    }

    if (hasNewMirrors && !confirmMirrors) {
      setSubmitError('检测到新增备用镜像地址，请先勾选确认将密钥与自定义头同步发往镜像站点。');
      return;
    }

    const extraSecrets: string[] = [];
    const payload: {
      revision: number;
      base_url: string;
      options: UpstreamOptions;
      proxy?: string;
      headers?: Record<string, string>;
      confirm_mirrors?: boolean;
    } = {
      revision: loaded.revision,
      base_url: upstream.base_url,
      options: nextOptions,
      ...(hasNewMirrors ? { confirm_mirrors: true } : {}),
    };

    if (proxyMode === 'clear') {
      payload.proxy = '';
    } else if (proxyMode === 'replace') {
      const p = proxyInput.trim();
      if (!p) {
        setSubmitError('请输入代理地址，或选择「保留」/「清除」。');
        return;
      }
      payload.proxy = p;
      extraSecrets.push(p);
    }

    if (headersMode === 'clear') {
      payload.headers = {};
    } else if (headersMode === 'replace') {
      const hRes = parseCustomHeadersText(headersInput);
      if (!hRes.ok) {
        setSubmitError(hRes.error);
        return;
      }
      payload.headers = hRes.headers;
      extraSecrets.push(...Object.values(hRes.headers));
    }

    try {
      await updateOptions.mutateAsync({ id: upstream.id, payload, extraSecrets });
      toast.success(`已保存「${upstream.name}」高级选项`);
      handleClose(false);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '保存高级选项失败');
    }
  };

  return (
    <Dialog open={Boolean(upstream)} onOpenChange={handleClose}>
      <DialogContent
        data-testid="upstream-options-dialog"
        className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-1.5rem)] overflow-x-hidden overflow-y-auto sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle>高级选项：{upstream?.name}</DialogTitle>
          <DialogDescription>
            {loaded
              ? `当前版本 rev ${loaded.revision} · 主密钥${loaded.primary_enabled ? '已启用' : '已停用'}${
                  loaded.model_attempted_at ? ` · 最近同步尝试 ${formatUnixTime(loaded.model_attempted_at)}` : ''
                }`
              : '加载站点协议、限流、模型映射与网络配置…'}
          </DialogDescription>
        </DialogHeader>

        {optionsQuery.isLoading ? (
          <div className="space-y-3 py-4">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : optionsQuery.isError ? (
          <Alert variant="destructive">
            <AlertCircle className="size-4" />
            <AlertDescription className="text-xs">{optionsQuery.error.message}</AlertDescription>
          </Alert>
        ) : (
          <form onSubmit={handleSubmit} noValidate data-testid="upstream-options-form">
            <FieldGroup>
              {loaded?.model_sync_error && (
                <Alert variant="destructive">
                  <AlertCircle className="size-4" />
                  <AlertDescription className="text-xs">
                    最近模型同步错误：{loaded.model_sync_error}
                  </AlertDescription>
                </Alert>
              )}

              <FieldSet>
                <FieldLegend variant="label">协议、权重与限流</FieldLegend>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="opt-protocol">上游协议</FieldLabel>
                    <Select value={protocol} onValueChange={(v) => setProtocol(v as UpstreamProtocol)}>
                      <SelectTrigger id="opt-protocol" className="w-full" data-testid="options-protocol-select">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {(['openai', 'chat', 'responses', 'anthropic', 'gemini'] as UpstreamProtocol[]).map((p) => (
                            <SelectItem key={p} value={p}>
                              {UPSTREAM_PROTOCOL_LABELS[p]}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="opt-weight">采购权重 (1–10000)</FieldLabel>
                    <Input
                      id="opt-weight"
                      inputMode="numeric"
                      value={weight}
                      onChange={(e) => setWeight(e.target.value)}
                      className="font-mono"
                      data-testid="options-weight-input"
                    />
                  </Field>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <Field>
                    <FieldLabel htmlFor="opt-conc">并发上限 (0=不限)</FieldLabel>
                    <Input
                      id="opt-conc"
                      inputMode="numeric"
                      value={concurrency}
                      onChange={(e) => setConcurrency(e.target.value)}
                      className="font-mono"
                      data-testid="options-concurrency-input"
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="opt-rpm">RPM 上限 (0=不限)</FieldLabel>
                    <Input
                      id="opt-rpm"
                      inputMode="numeric"
                      value={rpm}
                      onChange={(e) => setRpm(e.target.value)}
                      className="font-mono"
                      data-testid="options-rpm-input"
                    />
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="opt-sync-min">定时同步（分钟）</FieldLabel>
                    <Input
                      id="opt-sync-min"
                      inputMode="numeric"
                      value={syncMinutes}
                      onChange={(e) => setSyncMinutes(e.target.value)}
                      className="font-mono"
                      data-testid="options-sync-minutes-input"
                    />
                  </Field>
                </div>

                <Field>
                  <FieldLabel htmlFor="opt-pattern">模型同步正则筛选（可选）</FieldLabel>
                  <Input
                    id="opt-pattern"
                    value={pattern}
                    onChange={(e) => setPattern(e.target.value)}
                    placeholder="例如：^(gpt-4o|claude-)"
                    className="font-mono text-xs"
                    data-testid="options-pattern-input"
                  />
                  <FieldDescription className="text-xs">同步失败或无匹配时保留原模型目录。</FieldDescription>
                </Field>

                <Field orientation="horizontal" className="justify-between rounded-lg border px-3 py-2.5">
                  <FieldContent>
                    <FieldLabel htmlFor="opt-probe-stream">主动探测使用流式协议</FieldLabel>
                    <FieldDescription className="text-xs">以 SSE 流式方式执行健康探测</FieldDescription>
                  </FieldContent>
                  <Switch
                    id="opt-probe-stream"
                    checked={probeStream}
                    onCheckedChange={setProbeStream}
                    data-testid="options-probe-stream-switch"
                  />
                </Field>
              </FieldSet>

              <FieldSeparator />

              <FieldSet>
                <FieldLegend variant="label">模型别名与禁用</FieldLegend>
                <Field>
                  <FieldLabel htmlFor="opt-aliases">别名映射（每行：外部别名=上游真实模型）</FieldLabel>
                  <Textarea
                    id="opt-aliases"
                    rows={3}
                    value={aliasesText}
                    onChange={(e) => setAliasesText(e.target.value)}
                    placeholder="assistant=gpt-4o-mini"
                    className="font-mono text-xs"
                    data-testid="options-aliases-input"
                  />
                </Field>

                <Field orientation="horizontal" className="justify-between rounded-lg border px-3 py-2.5">
                  <FieldContent>
                    <FieldLabel htmlFor="opt-aliases-only">仅暴露别名（aliases_only）</FieldLabel>
                    <FieldDescription className="text-xs">开启后对外仅提供上方定义的外部别名</FieldDescription>
                  </FieldContent>
                  <Switch
                    id="opt-aliases-only"
                    checked={aliasesOnly}
                    onCheckedChange={setAliasesOnly}
                    data-testid="options-aliases-only-switch"
                  />
                </Field>

                <Field>
                  <FieldLabel htmlFor="opt-disabled-models">禁用模型（按上游真实模型名，每行或逗号分隔）</FieldLabel>
                  <Textarea
                    id="opt-disabled-models"
                    rows={2}
                    value={disabledModelsText}
                    onChange={(e) => setDisabledModelsText(e.target.value)}
                    placeholder="model-to-disable"
                    className="font-mono text-xs"
                    data-testid="options-disabled-models-input"
                  />
                </Field>
              </FieldSet>

              <FieldSeparator />

              <FieldSet>
                <FieldLegend variant="label">备用镜像、代理与自定义请求头</FieldLegend>
                <Field>
                  <FieldLabel htmlFor="opt-mirrors">备用镜像地址（最多 4 个，每行一个）</FieldLabel>
                  <Textarea
                    id="opt-mirrors"
                    rows={2}
                    value={mirrorsText}
                    onChange={(e) => setMirrorsText(e.target.value)}
                    placeholder="https://mirror.example.com/v1"
                    className="font-mono text-xs"
                    data-testid="options-mirrors-input"
                  />
                  {hasNewMirrors && (
                    <div className="flex items-start gap-2 rounded-lg border bg-muted/40 p-2.5">
                      <Checkbox
                        id="opt-confirm-mirrors"
                        checked={confirmMirrors}
                        onCheckedChange={(s) => setConfirmMirrors(s === true)}
                        data-testid="options-confirm-mirrors-checkbox"
                        className="mt-0.5 after:hidden"
                      />
                      <Label htmlFor="opt-confirm-mirrors" className="cursor-pointer text-xs leading-relaxed font-normal">
                        <AlertTriangle className="mr-1 inline size-3.5 text-amber-600" />
                        确认新增镜像均为同一供应商受信任入口，同意将本站 API Key 与自定义头同步发往这些镜像。
                      </Label>
                    </div>
                  )}
                </Field>

                {/* Proxy keep/replace/clear */}
                <Field>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <FieldLabel>
                      出口代理{' '}
                      <Badge variant="outline" className="font-normal">
                        {loaded?.has_proxy ? '已配置（加密）' : '未配置'}
                      </Badge>
                    </FieldLabel>
                    <Select value={proxyMode} onValueChange={(v) => setProxyMode(v as SecretFieldMode)}>
                      <SelectTrigger size="sm" className="h-7 w-32 text-xs" data-testid="options-proxy-mode-select">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="keep">保持不变</SelectItem>
                          <SelectItem value="replace">设置/更换</SelectItem>
                          <SelectItem value="clear">清除代理</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                  {proxyMode === 'replace' && (
                    <Input
                      type="password"
                      autoComplete="off"
                      value={proxyInput}
                      onChange={(e) => setProxyInput(e.target.value)}
                      placeholder="http:// 或 socks5h:// 代理地址"
                      className="font-mono text-xs"
                      data-testid="options-proxy-input"
                    />
                  )}
                </Field>

                {/* Custom headers keep/replace/clear */}
                <Field>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <FieldLabel>
                      额外请求头{' '}
                      {loaded && loaded.header_names.length > 0 ? (
                        <span className="font-mono text-xs text-muted-foreground">
                          ({loaded.header_names.join(', ')})
                        </span>
                      ) : (
                        <Badge variant="outline" className="font-normal">
                          未配置
                        </Badge>
                      )}
                    </FieldLabel>
                    <Select value={headersMode} onValueChange={(v) => setHeadersMode(v as SecretFieldMode)}>
                      <SelectTrigger size="sm" className="h-7 w-32 text-xs" data-testid="options-headers-mode-select">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="keep">保持不变</SelectItem>
                          <SelectItem value="replace">覆盖替换</SelectItem>
                          <SelectItem value="clear">清除全部</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                  {headersMode === 'replace' && (
                    <Textarea
                      rows={3}
                      value={headersInput}
                      onChange={(e) => setHeadersInput(e.target.value)}
                      placeholder="X-Custom-Header: value（禁止覆盖 Host / 认证头）"
                      className="font-mono text-xs"
                      data-testid="options-headers-input"
                    />
                  )}
                </Field>
              </FieldSet>

              {submitError && <FieldError data-testid="options-form-error">{submitError}</FieldError>}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => handleClose(false)}>
                  取消
                </Button>
                <Button type="submit" disabled={updateOptions.isPending} data-testid="options-submit-btn">
                  <Save className="size-4" />
                  {updateOptions.isPending ? '保存中…' : '保存高级选项'}
                </Button>
              </DialogFooter>
            </FieldGroup>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
