// 职责: 使用 Zustand 管理亮色/暗色/跟随系统主题切换，并同步根元素 dark 类名。
// 关联文件:
//   frontend/src/components/app-shell.tsx
//   frontend/src/pages/notes-page.tsx
//   frontend/src/index.css

import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark' | 'system';

const THEME_STORAGE_KEY = 'prismgate.theme';
const LEGACY_THEME_STORAGE_KEY = 'wangguan.theme';

function readInitialTheme(): ThemeMode {
  try {
    const saved =
      typeof localStorage !== 'undefined'
        ? (localStorage.getItem(THEME_STORAGE_KEY) ?? localStorage.getItem(LEGACY_THEME_STORAGE_KEY))
        : null;
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    // Ignore storage failures
  }
  return 'system';
}

export function applyThemeToDocument(mode: ThemeMode): void {
  if (typeof document === 'undefined') return;
  const prefersDark =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
  const isDark = mode === 'dark' || (mode === 'system' && prefersDark);
  document.documentElement.classList.toggle('dark', isDark);
}

interface ThemeState {
  theme: ThemeMode;
  setTheme: (mode: ThemeMode) => void;
}

export const useThemeStore = create<ThemeState>((set) => ({
  theme: readInitialTheme(),
  setTheme: (mode: ThemeMode) => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(THEME_STORAGE_KEY, mode);
      }
    } catch {
      // Ignore storage failures
    }
    applyThemeToDocument(mode);
    set({ theme: mode });
  },
}));
