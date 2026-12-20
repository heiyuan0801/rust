// 职责: 让全局管理员逐次确认费用，执行多协议文本、流式和图片测试，并查看响应与请求编号。
// 关联文件:
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/stores/auth-store.ts
//   frontend/src/features/playground/protocol.ts
//   frontend/src/features/playground/results.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   每次 POST 都必须选择已启用的下游密钥并手动勾选费用确认。切换参数、结束或中止后不可复用确认。

import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { toast } from 'sonner';
import { AlertCircle, AlertTriangle, ArrowRight, Copy, Play, Square, Terminal } from 'lucide-react';
import { useGroupsQuery, useKeysQuery, useSessionQuery, useUpstreamsQuery } from '@/api/hooks';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Field,
  FieldContent,
  FieldGroup,
  FieldLabel,
  FieldDescription,
  FieldError,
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
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { copyToClipboard } from '@/lib/clipboard';
import { enabledModelNames, isAdminRole, sanitizeErrorMessage } from '@/lib/gateway';
import { useAuthStore } from '@/stores/auth-store';

import {
  PLAYGROUND_ENDPOINTS,
  geminiText,
  imageResults,
  isImageProtocol,
  playgroundRequest,
  summarizePayload,
  validateInput,
  type ImageResult,
  type PlaygroundProtocol,
} from '@/features/playground/protocol';
import { ImageResults } from '@/features/playground/results';

function extractDeltaFromEvent(protocol: PlaygroundProtocol, data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const obj = data as Record<string, unknown>;
  if (protocol === 'gemini') return geminiText(obj);
  if (protocol === 'chat') {
    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    const first = choices[0] as
      { delta?: { content?: unknown }; message?: { content?: unknown } } | undefined;
    if (typeof first?.delta?.content === 'string') return first.delta.content;
    if (typeof first?.message?.content === 'string') return first.message.content;
    return '';
  }
  if (protocol === 'responses') {
    if (typeof obj.delta === 'string') return obj.delta;
    if (typeof obj.output_text === 'string') return obj.output_text;
    const output = Array.isArray(obj.output) ? obj.output : [];
    const parts: string[] = [];
    for (const item of output) {
      const content =
        item && typeof item === 'object' && Array.isArray((item as { content?: unknown }).content)
          ? (item as { content: unknown[] }).content
          : [];
      for (const block of content) {
        if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
          parts.push((block as { text: string }).text);
        }
      }
    }
    return parts.join('');
  }
  // Claude messages
  if (
    obj.delta &&
    typeof obj.delta === 'object' &&
    typeof (obj.delta as { text?: unknown }).text === 'string'
  ) {
    return (obj.delta as { text: string }).text;
  }
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((block) =>
        block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
          ? (block as { text: string }).text
          : ''
      )
      .join('');
  }
  return '';
}

export function PlaygroundPage() {
  const token = useAuthStore((s) => s.token);
  const sessionQuery = useSessionQuery(true);
  const isAdmin = isAdminRole(sessionQuery.data?.role);

  const keysQuery = useKeysQuery(isAdmin);
  const groupsQuery = useGroupsQuery(isAdmin);
  const upstreamsQuery = useUpstreamsQuery(isAdmin);

  const enabledKeys = useMemo(() => (keysQuery.data ?? []).filter((k) => k.enabled), [keysQuery.data]);
  const groupNameMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const g of groupsQuery.data ?? []) map.set(g.id, g.name);
    return map;
  }, [groupsQuery.data]);

  const [selectedKeyId, setSelectedKeyId] = useState('');
  const [protocol, setProtocol] = useState<PlaygroundProtocol>('chat');
  const [selectedModel, setSelectedModel] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [stream, setStream] = useState(true);
  const [maxTokens, setMaxTokens] = useState('256');
  const [prompt, setPrompt] = useState('请用一句话自我介绍。');
  const [imagePrompt, setImagePrompt] = useState('');
  const [images, setImages] = useState<File[]>([]);
  const [mask, setMask] = useState<File | null>(null);
  const [confirmBilling, setConfirmBilling] = useState(false);

  const [running, setRunning] = useState(false);
  const [httpStatus, setHttpStatus] = useState<number | null>(null);
  const [requestId, setRequestId] = useState('');
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [outputText, setOutputText] = useState('');
  const [rawOutput, setRawOutput] = useState('');
  const [errorText, setErrorText] = useState('');
  const [showRaw, setShowRaw] = useState(false);
  const [resultImages, setResultImages] = useState<ImageResult[]>([]);

  const maskRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (enabledKeys.length === 0) {
      setSelectedKeyId('');
      return;
    }
    if (!selectedKeyId || !enabledKeys.some((k) => String(k.id) === selectedKeyId)) {
      setSelectedKeyId(String(enabledKeys[0].id));
    }
  }, [enabledKeys, selectedKeyId]);

  const activeKey = useMemo(
    () => enabledKeys.find((k) => String(k.id) === selectedKeyId) ?? null,
    [enabledKeys, selectedKeyId]
  );

  const availableModels = useMemo(() => {
    if (!activeKey) return [];
    return [...enabledModelNames(upstreamsQuery.data ?? [], activeKey.group_id)].sort((a, b) => a.localeCompare(b));
  }, [activeKey?.group_id, upstreamsQuery.data]);

  useEffect(() => {
    if (availableModels.length === 0) {
      setSelectedModel('');
      return;
    }
    if (!selectedModel || !availableModels.includes(selectedModel)) {
      setSelectedModel(availableModels[0]);
    }
  }, [availableModels, selectedModel]);

  const effectiveModel = customModel.trim() || selectedModel;

  const imageMode = isImageProtocol(protocol);
  const upload = protocol === 'edits' || protocol === 'variations';
  const needsPrompt = protocol !== 'variations';
  const activePrompt = imageMode ? imagePrompt : prompt;
  const input = { protocol, model: effectiveModel, prompt: activePrompt, images, mask, stream, maxTokens };
  const inputError = validateInput(input);
  const ready =
    !!activeKey &&
    !!effectiveModel &&
    (!needsPrompt || !!activePrompt.trim()) &&
    (!upload || images.length > 0) &&
    !inputError;

  useEffect(() => {
    setConfirmBilling(false);
  }, [
    selectedKeyId,
    activeKey?.group_id,
    protocol,
    effectiveModel,
    stream,
    maxTokens,
    activePrompt,
    images,
    mask,
  ]);

  const handleAbort = () => {
    abortRef.current?.abort();
    toast.message('已中止当前测试请求');
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin || !token || !activeKey || !ready || running || abortRef.current) return;
    if (!confirmBilling) {
      setErrorText('请先确认本次测试的费用。');
      return;
    }

    setConfirmBilling(false);
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setErrorText('');
    setOutputText('');
    setRawOutput('');
    setShowRaw(false);
    setResultImages([]);
    setRequestId('');
    setHttpStatus(null);
    setElapsedMs(null);
    const startedAt = performance.now();
    const display = (text: string) => sanitizeErrorMessage(text, [token]);

    try {
      const request = playgroundRequest(input);
      const response = await fetch(request.path, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          ...(typeof request.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
          Accept: request.stream ? 'text/event-stream, application/json' : 'application/json',
          'x-test-key-id': String(activeKey.id),
          'x-confirm-billing': 'true',
        },
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        body: request.body,
        signal: controller.signal,
      });

      setHttpStatus(response.status);
      const headerReqId = response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? '';
      if (headerReqId) setRequestId(display(headerReqId));
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();

      if (!response.ok) {
        const errBody = await response.text();
        let message = 'HTTP ' + response.status;
        try {
          const parsed = JSON.parse(errBody) as { error?: { message?: string } };
          if (typeof parsed.error?.message === 'string') message = parsed.error.message;
          setRawOutput(display(summarizePayload(parsed).slice(0, 4000)));
        } catch {
          // Unstructured bodies can contain binary data or HTML.
        }
        setErrorText(display(message).slice(0, 400));
        return;
      }

      if (request.stream && contentType.includes('text/event-stream') && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let accText = '';
        let accRaw = '';
        let seenId = !!headerReqId;
        while (true) {
          const { done, value } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split(/\r?\n/);
          buffer = done ? '' : (lines.pop() ?? '');
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            try {
              const evt = JSON.parse(dataStr) as Record<string, unknown>;
              const id = evt.id ?? evt.responseId;
              if (!seenId && typeof id === 'string') {
                seenId = true;
                setRequestId(display(id));
              }
              accRaw = (accRaw + summarizePayload(evt) + '\n').slice(-16000);
              setRawOutput(display(accRaw));
              const delta = extractDeltaFromEvent(protocol, evt);
              if (delta) {
                accText += delta;
                setOutputText(display(accText));
              }
            } catch {
              // Ignore non-JSON SSE control frames.
            }
          }
          if (done) break;
        }
      } else {
        const text = await response.text();
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(text);
        } catch {
          if (imageMode) throw new Error('上游没有返回预期的图片 JSON。');
          setOutputText(display(text));
          return;
        }
        const summary = display(summarizePayload(json));
        setRawOutput(summary);
        const id = json?.id ?? json?.responseId;
        if (!headerReqId && typeof id === 'string') setRequestId(display(id));
        if (imageMode) {
          const results = imageResults(json);
          if (results.length) setResultImages(results);
          else setErrorText('未收到图片，请核对所选模型与图片接口。');
        } else {
          const extracted = extractDeltaFromEvent(protocol, json);
          setOutputText(extracted ? display(extracted) : summary);
        }
      }
    } catch (err) {
      if (controller.signal.aborted) {
        setErrorText('已中止本次请求，上游已处理的部分仍可能计费。');
        return;
      }
      setErrorText(display(err instanceof Error ? err.message : '请求失败'));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setElapsedMs(Math.round(performance.now() - startedAt));
        setRunning(false);
      }
    }
  };

  return (
    <div className="space-y-4 sm:space-y-5" data-testid="playground-page">
      <Alert data-testid="playground-billing-warning">
        <AlertTriangle className="size-4" />
        <AlertTitle className="text-xs">在线测试会产生真实上游调用与费用</AlertTitle>
        <AlertDescription className="text-xs">
          使用所选下游密钥的分组和配额。每次发送前都需确认计费。
        </AlertDescription>
      </Alert>

      {enabledKeys.length === 0 && !keysQuery.isLoading ? (
        <Empty className="border bg-card py-12" data-testid="playground-no-keys">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Terminal className="size-4" />
            </EmptyMedia>
            <EmptyTitle>暂无可用的下游密钥</EmptyTitle>
            <EmptyDescription>在线测试需指定一把已启用的下游密钥以模拟真实路由与计费。</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild size="sm">
              <Link to="/keys">
                前往创建密钥
                <ArrowRight className="size-3.5" />
              </Link>
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Request Form */}
          <Card className="min-w-0 lg:col-span-5">
            <CardHeader>
              <CardTitle>测试参数</CardTitle>
              <CardDescription className="[overflow-wrap:anywhere]">
                {PLAYGROUND_ENDPOINTS[protocol].description}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSend} noValidate data-testid="playground-form">
                <FieldGroup>
                  <fieldset disabled={running} className="flex min-w-0 flex-col gap-5">
                    <Field>
                      <FieldLabel htmlFor="pg-key">下游密钥（仅已启用）</FieldLabel>
                      <Select disabled={running} value={selectedKeyId} onValueChange={setSelectedKeyId}>
                        <SelectTrigger
                          id="pg-key"
                          className="w-full min-w-0"
                          data-testid="playground-key-select"
                        >
                          <SelectValue placeholder="选择已启用的密钥" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {enabledKeys.map((k) => (
                              <SelectItem key={k.id} value={String(k.id)}>
                                {k.name}（{groupNameMap.get(k.group_id) ?? `#${k.group_id}`}）
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>

                    <Field>
                      <FieldLabel htmlFor="pg-protocol">接口协议</FieldLabel>
                      <Select
                        disabled={running}
                        value={protocol}
                        onValueChange={(v) => {
                          if (protocol === v) return;
                          setProtocol(v as PlaygroundProtocol);
                          setImages([]);
                          setMask(null);
                          setImagePrompt('');
                        }}
                      >
                        <SelectTrigger
                          id="pg-protocol"
                          className="w-full min-w-0"
                          data-testid="playground-protocol-select"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectGroup>
                            {Object.entries(PLAYGROUND_ENDPOINTS).map(([value, item]) => (
                              <SelectItem key={value} value={value}>
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </Field>

                    <Field>
                      <FieldLabel htmlFor="pg-model">目标模型</FieldLabel>
                      {availableModels.length > 0 ? (
                        <Select disabled={running} value={selectedModel} onValueChange={setSelectedModel}>
                          <SelectTrigger
                            id="pg-model"
                            className="w-full min-w-0 font-mono text-xs"
                            data-testid="playground-model-select"
                          >
                            <SelectValue placeholder="选择可用模型" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {availableModels.map((m) => (
                                <SelectItem key={m} value={m}>
                                  {m}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          当前分组暂无已同步模型，可在下方手动输入模型名。
                        </p>
                      )}
                      <Input
                        value={customModel}
                        onChange={(e) => setCustomModel(e.target.value)}
                        placeholder="可选：覆盖输入自定义模型或别名"
                        className="font-mono text-xs"
                        data-testid="playground-custom-model-input"
                      />
                    </Field>

                    {upload && (
                      <Field key={protocol}>
                        <FieldLabel htmlFor="pg-image">
                          {protocol === 'edits' ? '原图（可多选）' : '原图'}
                        </FieldLabel>
                        <Input
                          id="pg-image"
                          type="file"
                          accept="image/jpeg,image/png,image/webp"
                          multiple={protocol === 'edits'}
                          data-testid="playground-image-input"
                          className="overflow-hidden text-ellipsis"
                          onChange={(e) => setImages(Array.from(e.currentTarget.files ?? []))}
                        />
                        <FieldDescription>
                          {protocol === 'edits' ? '最多 16 张，' : '仅一张，'}支持 PNG、JPEG 或
                          WebP，合计不超过 15 MiB。确认后会将所选文件发送给上游。
                        </FieldDescription>
                      </Field>
                    )}
                    {protocol === 'edits' && (
                      <Field>
                        <FieldLabel htmlFor="pg-mask">蒙版（可选）</FieldLabel>
                        <Input
                          id="pg-mask"
                          ref={maskRef}
                          type="file"
                          accept="image/png"
                          data-testid="playground-mask-input"
                          className="overflow-hidden text-ellipsis"
                          onChange={(e) => setMask(e.currentTarget.files?.[0] ?? null)}
                        />
                        <FieldDescription>
                          蒙版应为与原图同尺寸的透明 PNG。转到 Gemini 上游时不支持蒙版。
                        </FieldDescription>
                        {mask && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid="playground-clear-mask"
                            onClick={() => {
                              if (maskRef.current) maskRef.current.value = '';
                              setMask(null);
                            }}
                          >
                            移除蒙版
                          </Button>
                        )}
                      </Field>
                    )}
                    {inputError && <FieldError data-testid="playground-input-error">{inputError}</FieldError>}
                    {!imageMode && (
                      <div className="grid gap-3 @xs/field-group:grid-cols-2">
                        <Field>
                          <FieldLabel htmlFor="pg-max-tokens">最大输出 Token</FieldLabel>
                          <Input
                            id="pg-max-tokens"
                            inputMode="numeric"
                            value={maxTokens}
                            onChange={(e) => setMaxTokens(e.target.value)}
                            className="font-mono text-xs"
                            data-testid="playground-max-tokens-input"
                          />
                        </Field>

                        <Field
                          orientation="horizontal"
                          className="items-end justify-between rounded-lg border px-3 py-2"
                        >
                          <FieldContent>
                            <FieldLabel htmlFor="pg-stream">流式 SSE</FieldLabel>
                          </FieldContent>
                          <Switch
                            id="pg-stream"
                            checked={stream}
                            onCheckedChange={setStream}
                            data-testid="playground-stream-switch"
                          />
                        </Field>
                      </div>
                    )}

                    {needsPrompt && (
                      <Field>
                        <FieldLabel htmlFor="pg-prompt">
                          {imageMode ? (protocol === 'edits' ? '编辑要求' : '图片描述') : '用户输入'}
                        </FieldLabel>
                        <Textarea
                          id="pg-prompt"
                          rows={4}
                          value={activePrompt}
                          onChange={(e) => (imageMode ? setImagePrompt : setPrompt)(e.target.value)}
                          placeholder={
                            protocol === 'edits'
                              ? '描述希望保留和修改的部分…'
                              : protocol === 'generations'
                                ? '描述画面、风格与构图…'
                                : '输入测试提示词…'
                          }
                          data-testid="playground-prompt-input"
                        />
                      </Field>
                    )}
                  </fieldset>

                  <div className="flex items-start gap-2.5 rounded-lg border bg-muted/30 p-3">
                    <Checkbox
                      id="pg-confirm-billing"
                      disabled={running || !ready}
                      checked={confirmBilling}
                      onCheckedChange={(s) => setConfirmBilling(s === true)}
                      data-testid="playground-confirm-billing-checkbox"
                      className="mt-0.5 after:hidden"
                    />
                    <Label
                      htmlFor="pg-confirm-billing"
                      className="cursor-pointer text-xs leading-relaxed font-normal"
                    >
                      确认使用所选密钥的额度发送本次请求，上游可能扣费。
                    </Label>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="submit"
                      disabled={running || !ready || !confirmBilling}
                      data-testid="playground-send-btn"
                      className="flex-1"
                    >
                      <Play className="size-4" />
                      {running ? '请求中…' : '发送测试请求'}
                    </Button>
                    {running && (
                      <Button
                        type="button"
                        variant="destructive"
                        onClick={handleAbort}
                        data-testid="playground-abort-btn"
                      >
                        <Square className="size-3.5" />
                        中止
                      </Button>
                    )}
                  </div>
                </FieldGroup>
              </form>
            </CardContent>
          </Card>

          {/* Response Output */}
          <Card className="min-w-0 lg:col-span-7" data-testid="playground-output-card">
            <CardHeader>
              <CardTitle>响应结果</CardTitle>
              <CardDescription className="flex flex-wrap items-center gap-2 font-mono text-xs">
                {httpStatus !== null && (
                  <Badge variant={httpStatus >= 200 && httpStatus < 300 ? 'secondary' : 'destructive'}>
                    HTTP {httpStatus}
                  </Badge>
                )}
                {elapsedMs !== null && <span>{elapsedMs} ms</span>}
                {requestId && (
                  <span
                    className="inline-flex max-w-full min-w-0 items-center gap-1"
                    data-testid="playground-request-id"
                  >
                    <span className="min-w-0 [overflow-wrap:anywhere]">{requestId}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => {
                        void copyToClipboard(requestId).then(() => toast.success('已复制 Request ID'));
                      }}
                      aria-label="复制 Request ID"
                    >
                      <Copy className="size-3" />
                    </Button>
                  </span>
                )}
              </CardDescription>
              {(rawOutput || requestId) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {rawOutput && (
                    <Button
                      variant="outline"
                      size="xs"
                      data-testid="playground-toggle-raw"
                      onClick={() => setShowRaw((v) => !v)}
                    >
                      {showRaw ? (resultImages.length ? '查看图片' : '查看文本') : '查看响应摘要'}
                    </Button>
                  )}
                  {requestId && (
                    <Button asChild variant="outline" size="xs">
                      <Link to="/logs">查看调度日志</Link>
                    </Button>
                  )}
                </div>
              )}
            </CardHeader>

            <CardContent className="space-y-3">
              {errorText && (
                <Alert variant="destructive" data-testid="playground-error">
                  <AlertCircle className="size-4" />
                  <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                    {errorText}
                  </AlertDescription>
                </Alert>
              )}

              {resultImages.length > 0 && !showRaw ? (
                <ImageResults images={resultImages} />
              ) : !outputText && !rawOutput ? (
                !errorText && (
                  <Empty className="border py-12">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <Terminal className="size-4" />
                      </EmptyMedia>
                      <EmptyTitle>{running ? '正在等待上游响应…' : '等待发起测试'}</EmptyTitle>
                      {!running && (
                        <EmptyDescription>
                          {imageMode
                            ? '返回的图片可直接预览和保存，外部链接需要手动打开。'
                            : '选择密钥与模型，确认计费后点击发送。'}
                        </EmptyDescription>
                      )}
                    </EmptyHeader>
                  </Empty>
                )
              ) : (
                <pre
                  data-testid="playground-response-body"
                  className="max-h-[460px] min-h-[180px] overflow-auto rounded-lg border bg-muted/30 p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"
                >
                  {showRaw ? rawOutput : outputText || rawOutput}
                </pre>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
