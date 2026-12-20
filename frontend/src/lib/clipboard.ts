// 职责: 提供剪贴板安全复制工具，支持 Clipboard API 与只读 textarea 回退方案。
// 关联文件:
//   frontend/src/components/app-shell.tsx
//   frontend/src/pages/keys-page.tsx
//   frontend/src/pages/notes-page.tsx

export async function copyToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand('copy');
  textarea.remove();
  if (!ok) {
    throw new Error('复制失败');
  }
}
