// 职责: 定义账单快照契约，校验本地截止时间、账龄、下载字节数和摘要。
// 关联文件:
//   frontend/src/pages/archives-page.tsx
//   frontend/src/features/archives/download.ts
//   src/archive.rs
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   服务端使用不含结束秒的 Unix 时间。摘要基于原始字节，不能把 JSON 重新编码后再算。
export type Preview = {
  before: number;
  rows: number;
  has_more: boolean;
  first_at: number | null;
  last_at: number | null;
  total_tokens: number;
  cost: number | null;
  revenue: number | null;
  profit: number | null;
  priced_rows: number;
  bytes: number;
  sha256: string;
};
export type ArchiveRecord = Preview & { id: number; created_at: number; source: 'manual' | 'scheduled' };
export type ArchivePage = { data: ArchiveRecord[]; has_more: boolean };
export type ArchivePolicy = { enabled: boolean; retention_days: number };

export function localMinute(value: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    value.getFullYear() +
    '-' +
    pad(value.getMonth() + 1) +
    '-' +
    pad(value.getDate()) +
    'T' +
    pad(value.getHours()) +
    ':' +
    pad(value.getMinutes())
  );
}

export function cutoff(text: string, now = Date.now()): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text)) return null;
  const date = new Date(text);
  const ms = date.getTime();
  return Number.isFinite(ms) && ms > 0 && ms <= now && localMinute(date) === text
    ? Math.floor(ms / 1000)
    : null;
}

export function retentionDays(text: string): number | null {
  if (!/^[1-9]\d{0,3}$/.test(text)) return null;
  const n = Number(text);
  return n <= 3650 ? n : null;
}

const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 9,
});
export function amount(value: number | null) {
  return value != null && Number.isFinite(value) ? usd.format(value) : '未知';
}

export function formatBytes(value: number) {
  if (value < 1024) return value + ' B';
  if (value < 1048576) return (value / 1024).toFixed(1) + ' KiB';
  return (value / 1048576).toFixed(2) + ' MiB';
}

type Receipt = Pick<Preview, 'bytes' | 'rows' | 'sha256'>;
export async function verifiedBytes(response: Response, expected: Receipt): Promise<ArrayBuffer> {
  if (!globalThis.crypto?.subtle) throw new Error('请使用本机地址或 HTTPS 访问管理台，才能校验文件。');
  const media = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const invalid = () => new Error('文件校验失败，未保存。请刷新列表后重试。');
  if (
    !response.ok ||
    !response.body ||
    media !== 'application/x-ndjson' ||
    !Number.isSafeInteger(expected.bytes) ||
    expected.bytes <= 0 ||
    expected.bytes > 4 * 1024 * 1024 ||
    !Number.isSafeInteger(expected.rows) ||
    expected.rows < 1 ||
    expected.rows > 1000 ||
    !/^[a-fA-F0-9]{64}$/.test(expected.sha256)
  ) {
    await response.body?.cancel().catch(() => {});
    throw invalid();
  }
  const raw = new Uint8Array(expected.bytes);
  const reader = response.body.getReader();
  let offset = 0;
  let lines = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > raw.length - offset) {
        await reader.cancel().catch(() => {});
        throw invalid();
      }
      raw.set(value, offset);
      for (const c of value) if (c === 10) lines++;
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== raw.length || lines !== expected.rows || raw.at(-1) !== 10) throw invalid();
  const sha = await crypto.subtle.digest('SHA-256', raw);
  const hex = Array.from(new Uint8Array(sha), (v) => v.toString(16).padStart(2, '0')).join('');
  if (hex !== expected.sha256.toLowerCase()) throw invalid();
  return raw.buffer;
}
