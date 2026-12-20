// 职责: 使用 Zustand 管理管理员 Bearer 令牌状态，仅存内存与 sessionStorage，退出或 401 时立即清除。
// 关联文件:
//   frontend/src/api/client.ts
//   frontend/src/pages/login-page.tsx
//   frontend/src/components/app-shell.tsx
// 注意事项:
//   严禁将管理员令牌写入 localStorage、URL、Cookie 或 console 日志。

import { create } from 'zustand';

const SESSION_KEY = 'prismgate.admin_token';
const LEGACY_SESSION_KEY = 'wangguan.admin_token';

function readSessionToken(): string {
  try {
    if (typeof sessionStorage === 'undefined') return '';
    return sessionStorage.getItem(SESSION_KEY) ?? sessionStorage.getItem(LEGACY_SESSION_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeSessionToken(token: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (token) {
      sessionStorage.setItem(SESSION_KEY, token);
      sessionStorage.removeItem(LEGACY_SESSION_KEY);
    } else {
      sessionStorage.removeItem(SESSION_KEY);
      sessionStorage.removeItem(LEGACY_SESSION_KEY);
    }
  } catch {
    // 浏览器禁用 sessionStorage 时退化为纯内存会话
  }
}

interface AuthState {
  token: string;
  expiredNotice: string;
  setToken: (token: string) => void;
  clearToken: (notice?: string) => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  token: readSessionToken(),
  expiredNotice: '',
  setToken: (token: string) => {
    const clean = token.trim();
    writeSessionToken(clean);
    set({ token: clean, expiredNotice: '' });
  },
  clearToken: (notice = '') => {
    writeSessionToken('');
    set({ token: '', expiredNotice: notice });
  },
}));
