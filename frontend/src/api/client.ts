// 职责: 封装同源 Admin 与 Health HTTP 请求客户端，自动注入 Bearer 鉴权、设置 >=20 秒超时、处理 401 登出并对错误文案做密钥脱敏。
// 关联文件:
//   frontend/src/stores/auth-store.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/api/hooks.ts
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   过期查询被取消时原样传递中止异常，旧会话延迟返回的 401 不能清除当前会话。
//   默认请求超时为 25 秒（满足后端 15s 探测与 20s 同步上游耗时），不拼接真实凭据到 URL。

import { sanitizeErrorMessage, type HealthResponse } from '@/lib/gateway';
import { useAuthStore } from '@/stores/auth-store';

export const DEFAULT_API_TIMEOUT_MS = 25_000;

export class GatewayApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code = '') {
    super(message);
    this.name = 'GatewayApiError';
    this.status = status;
    this.code = code;
  }
}

export interface ApiFetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  tokenOverride?: string;
  extraSecrets?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function adminFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const storeState = useAuthStore.getState();
  const token = options.tokenOverride ?? storeState.token;
  if (!token) {
    storeState.clearToken('请先输入管理员令牌登录。');
    throw new GatewayApiError('请先输入管理员令牌登录。', 401, 'invalid_api_key');
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };

  const timeoutMs = Math.max(20_000, options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const init: RequestInit = {
    method: options.method ?? 'GET',
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }

  let response: Response;
  let payload: unknown;
  try {
    response = await fetch(path, init);
    try {
      payload = await response.json();
    } catch (err) {
      if (init.signal?.aborted) throw err;
      payload = null;
    }
  } catch (err) {
    if (options.signal?.aborted) throw err;
    if (controller.signal.aborted) {
      throw new GatewayApiError(`请求超时（超过 ${Math.ceil(timeoutMs / 1_000)} 秒），请稍后重试或检查上游网络。`, 408, 'timeout');
    }
    throw new GatewayApiError('无法连接网关服务，请确认后端 127.0.0.1:8091 正在运行。', 0, 'network_error');
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const errObj =
      payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: { message?: unknown; code?: unknown } }).error
        : undefined;
    const rawMsg =
      typeof errObj?.message === 'string'
        ? errObj.message
        : response.status === 401
          ? 'Missing or invalid API key'
          : `请求失败（HTTP ${response.status}）`;
    const code = typeof errObj?.code === 'string' ? errObj.code : '';
    const safeMsg = sanitizeErrorMessage(rawMsg, [token, ...(options.extraSecrets ?? [])]);

    if (response.status === 401 && !options.tokenOverride && useAuthStore.getState().token === token) {
      useAuthStore.getState().clearToken(safeMsg);
    }
    throw new GatewayApiError(safeMsg, response.status, code);
  }

  return payload as T;
}

export async function fetchHealth(): Promise<HealthResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_API_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch('/health', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller.signal,
    });
  } catch {
    throw new GatewayApiError('无法连接 /health 健康检查接口。', 0, 'network_error');
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new GatewayApiError(`健康检查失败（HTTP ${response.status}）`, response.status);
  }
  return (await response.json()) as HealthResponse;
}
