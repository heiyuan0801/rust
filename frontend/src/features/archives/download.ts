// 职责: 用当前管理员身份下载和校验本机账单快照，仅在核对成功后另存为 NDJSON。
// 关联文件:
//   frontend/src/features/archives/archive.ts
//   frontend/src/pages/archives-page.tsx
//   frontend/src/stores/auth-store.ts
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   不把令牌放入 URL，不跟随跳转，不缓存账单正文。切换会话后不得保存旧请求的结果。
import { useAuthStore } from '@/stores/auth-store';
import { type ArchiveRecord, verifiedBytes } from './archive';

export async function downloadArchive(record: ArchiveRecord, abort: AbortSignal) {
  if (!Number.isSafeInteger(record.id) || record.id <= 0) throw new Error('归档编号无效。');
  if (!globalThis.crypto?.subtle) throw new Error('请使用本机地址或 HTTPS 访问管理台，才能校验文件。');
  const token = useAuthStore.getState().token;
  if (!token) throw new Error('管理员会话已结束。');
  const signal = AbortSignal.any([abort, AbortSignal.timeout(45_000)]);
  const response = await fetch('/admin/archives/' + record.id + '/download', {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/x-ndjson' },
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 && useAuthStore.getState().token === token) {
      useAuthStore.getState().clearToken('管理员会话已失效，请重新登录。');
    }
    if (response.status === 409) throw new Error('服务端未能验证归档完整性，已停止下载。');
    throw new Error('归档下载失败（HTTP ' + response.status + '）。');
  }
  const bytes = await verifiedBytes(response, record);
  if (signal.aborted || useAuthStore.getState().token !== token) throw new Error('下载已中止。');
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/x-ndjson' }));
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'prismgate-billing-' + record.id + '.ndjson';
    anchor.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
}
