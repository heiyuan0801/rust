// 职责: 校验在线测试参数，按协议生成管理端请求并解析 Gemini 文本和图片结果。
// 关联文件:
//   frontend/src/pages/playground-page.tsx
//   src/proxy/input.rs
//   src/lib.rs
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   图片上传只用原生 FormData，浏览器自行填写 multipart 边界。仅在本地解码受支持的位图，外链交由用户主动打开。

export const PLAYGROUND_ENDPOINTS = {
  chat: { label: 'OpenAI Chat', description: '对话补全 · /v1/chat/completions' },
  responses: { label: 'OpenAI Responses', description: '响应生成 · /v1/responses' },
  messages: { label: 'Anthropic Claude', description: '消息对话 · /v1/messages' },
  gemini: { label: 'Gemini', description: '文本对话 · /v1beta/models/{model}' },
  generations: { label: '图片生成', description: '文字生成图片 · /v1/images/generations' },
  edits: { label: '图片编辑', description: '上传原图并描述修改要求 · /v1/images/edits' },
  variations: { label: '图片变体', description: '上传一张原图生成相似图片 · /v1/images/variations' },
} as const;

export type PlaygroundProtocol = keyof typeof PLAYGROUND_ENDPOINTS;

export function isImageProtocol(protocol: PlaygroundProtocol) {
  return protocol === 'generations' || protocol === 'edits' || protocol === 'variations';
}

interface Parameters {
  protocol: PlaygroundProtocol;
  model: string;
  prompt: string;
  stream: boolean;
  maxTokens: string;
  images: File[];
  mask: File | null;
}

export function validateInput({ protocol, model, images, mask }: Parameters): string | null {
  if (
    protocol === 'gemini' &&
    model &&
    (!/^[a-zA-Z0-9_.-]{1,512}$/.test(model) || model === '.' || model === '..')
  ) {
    return 'Gemini 模型名仅支持英文字母、数字、点、下划线和连字符。请直接填写模型名，省略 models/ 前缀。';
  }
  if (protocol !== 'edits' && protocol !== 'variations') return null;
  if (protocol === 'variations' && images.length > 1) return '生成变体时只能上传一张图片。';
  if (images.length > 16) return '一次最多上传 16 张原图。';
  if (images.some((f) => !['image/png', 'image/jpeg', 'image/webp'].includes(f.type)))
    return '原图请选择 PNG、JPEG 或 WebP 文件。';
  if (mask && protocol === 'edits' && mask.type !== 'image/png') return '蒙版请选择 PNG 文件。';
  const files = mask && protocol === 'edits' ? [...images, mask] : images;
  if (files.some((f) => !f.size)) return '所选图片为空，请重新选择。';
  if (files.reduce((sum, f) => sum + f.size, 0) > 15 * 1024 * 1024) return '上传图片合计不能超过 15 MiB。';
  return null;
}

export function playgroundRequest(input: Parameters): {
  path: string;
  body: string | FormData;
  stream: boolean;
} {
  const { protocol, model, stream, maxTokens, images, mask } = input;
  const prompt = input.prompt.trim();
  const invalid = validateInput(input);
  if (invalid) throw new Error(invalid);
  if (!model || (protocol !== 'variations' && !prompt)) throw new Error('请填写模型与提示词。');
  const prefix = '/admin/playground/';
  if (isImageProtocol(protocol)) {
    const path = prefix + 'images/' + protocol;
    if (protocol === 'generations') return { path, body: JSON.stringify({ model, prompt }), stream: false };
    if (!images.length) throw new Error('请选择原图。');
    const body = new FormData();
    body.set('model', model);
    if (protocol === 'edits') body.set('prompt', prompt);
    images.forEach((file, i) => {
      const ext = file.type === 'image/jpeg' ? 'jpg' : file.type.split('/')[1];
      body.append(images.length > 1 ? 'image[]' : 'image', file, 'input-' + (i + 1) + '.' + ext);
    });
    if (protocol === 'edits' && mask) body.set('mask', mask, 'mask.png');
    return { path, body, stream: false };
  }
  const limit = /^\d+$/.test(maxTokens.trim()) ? Math.max(1, Math.min(8192, Number(maxTokens.trim()))) : 256;
  if (protocol === 'gemini') {
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return {
      path: prefix + 'v1beta/models/' + model + ':' + action,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: limit },
      }),
      stream,
    };
  }
  return {
    path: prefix + (protocol === 'chat' ? 'chat/completions' : protocol),
    body: JSON.stringify(
      protocol === 'responses'
        ? { model, input: prompt, max_output_tokens: limit, stream }
        : {
            model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: limit,
            stream,
            ...(protocol === 'chat' && stream ? { stream_options: { include_usage: true } } : {}),
          }
    ),
    stream,
  };
}

export function geminiText(data: Record<string, unknown>): string {
  if (!Array.isArray(data.candidates)) return '';
  const parts = data.candidates[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.flatMap((p) => (typeof p?.text === 'string' && !p.thought ? [p.text] : [])).join('');
}

export type ImageResult =
  { kind: 'local'; blob: Blob } | { kind: 'external'; href: string; host: string } | { kind: 'unavailable' };

function imageBlob(encoded: string): Blob | null {
  if (encoded.length > 32 * 1024 * 1024 || encoded.length < 16) return null;
  try {
    const raw = atob(encoded);
    let mime: string;
    if (raw.startsWith('\x89PNG\r\n\x1a\n')) mime = 'image/png';
    else if (raw.startsWith('\xff\xd8\xff')) mime = 'image/jpeg';
    else if (raw.startsWith('RIFF') && raw.slice(8, 12) === 'WEBP') mime = 'image/webp';
    else return null;
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}

export function imageResults(value: unknown): ImageResult[] {
  if (!value || typeof value !== 'object' || !('data' in value) || !Array.isArray(value.data)) return [];
  return value.data.slice(0, 16).map((item): ImageResult => {
    if (typeof item?.b64_json === 'string') {
      const blob = imageBlob(item.b64_json);
      if (blob) return { kind: 'local', blob };
    }
    if (typeof item?.url === 'string' && item.url.length < 16384) {
      try {
        const url = new URL(item.url);
        if (url.protocol === 'https:' && !url.username && !url.password) {
          return { kind: 'external', href: url.href, host: url.host };
        }
      } catch {
        // Ignore invalid URLs from untrusted upstreams.
      }
    }
    return { kind: 'unavailable' };
  });
}

// 不把图片二进制、签名链接或 Gemini 内嵌数据放进文本预览、复制内容或调试载荷。
export function summarizePayload(value: unknown): string {
  return JSON.stringify(
    value,
    (key, item) => {
      if (
        [
          'b64_json',
          'partial_image_b64',
          'inlineData',
          'inline_data',
          'thoughtSignature',
          'thought_signature',
          'url',
        ].includes(key)
      )
        return '[已省略]';
      if (typeof item === 'string' && (/^data:image\//i.test(item) || /^[A-Za-z0-9+/=_-]{1024}/.test(item)))
        return '[已省略]';
      return item;
    },
    2
  ).slice(0, 16000);
}
