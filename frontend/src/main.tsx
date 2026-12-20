// 职责: 应用入口，加载本地 Geist 与 Geist Mono 字体、TanStack Query 客户端、TooltipProvider、Sonner 通知、主题同步与登录态路由守卫。
// 关联文件:
//   frontend/src/router.tsx
//   frontend/src/pages/login-page.tsx
//   frontend/src/stores/auth-store.ts
//   frontend/src/stores/theme-store.ts
//   frontend/src/pages/status-page.tsx
// 注意事项:
//   当会话令牌因退出或 401 被清空时，立即清空 TanStack Query 全部缓存，防止旧会话数据残留。

import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { Toaster } from 'sonner';
import '@/index.css';
import { TooltipProvider } from '@/components/ui/tooltip';
import { StatusPage } from '@/pages/status-page';
import { LoginPage } from '@/pages/login-page';
import { router } from '@/router';
import { useAuthStore } from '@/stores/auth-store';
import { applyThemeToDocument, useThemeStore } from '@/stores/theme-store';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: (failureCount, error) => {
        if (error && typeof error === 'object' && 'status' in error && (error as { status?: number }).status === 401) {
          return false;
        }
        return failureCount < 1;
      },
    },
  },
});

function RootApp() {
  const isStatus = /^\/(stu|status)\/?$/.test(window.location.pathname);
  const token = useAuthStore((s) => s.token);
  const theme = useThemeStore((s) => s.theme);

  useEffect(() => {
    if (!token && !isStatus) {
      queryClient.clear();
    }
  }, [token, isStatus]);

  useEffect(() => {
    applyThemeToDocument(theme);
    if (theme !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyThemeToDocument('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [theme]);

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={250}>
        {isStatus ? <StatusPage /> : token ? <RouterProvider router={router} /> : <LoginPage />}
      </TooltipProvider>
      <Toaster position="bottom-right" richColors closeButton />
    </QueryClientProvider>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <RootApp />
    </StrictMode>
  );
}
