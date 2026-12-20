// 职责: 配置管理台路由树，按需加载页面，避免登录页和公共状态页下载全部业务模块。
// 关联文件:
//   frontend/src/main.tsx
//   frontend/src/components/app-shell.tsx
//   frontend/src/pages/access-page.tsx
//   frontend/src/pages/playground-page.tsx
//   frontend/src/pages/statistics-page.tsx
// 注意事项:
//   角色权限门控统一由 AppShell 在确认 GET /admin/session 后执行，viewer/operator 访问 admin 限定路由时不挂载对应页面组件。

import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  redirect,
} from '@tanstack/react-router';
import { AppShell } from '@/components/app-shell';

const rootRoute = createRootRoute({
  component: () => (
    <AppShell>
      <Outlet />
    </AppShell>
  ),
});

const dashboardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: lazyRouteComponent(() => import('@/pages/dashboard-page'), 'DashboardPage'),
});

const upstreamsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/upstreams',
  component: lazyRouteComponent(() => import('@/pages/upstreams-page'), 'UpstreamsPage'),
});

const groupsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/groups',
  component: lazyRouteComponent(() => import('@/pages/groups-page'), 'GroupsPage'),
});

const modelsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/models',
  component: lazyRouteComponent(() => import('@/pages/models-page'), 'ModelsPage'),
});

const keysRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/keys',
  component: lazyRouteComponent(() => import('@/pages/keys-page'), 'KeysPage'),
});

const logsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/logs',
  component: lazyRouteComponent(() => import('@/pages/logs-page'), 'LogsPage'),
});

const notesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/notes',
  component: lazyRouteComponent(() => import('@/pages/notes-page'), 'NotesPage'),
});

const playgroundRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/playground',
  component: lazyRouteComponent(() => import('@/pages/playground-page'), 'PlaygroundPage'),
});

const accessRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/access',
  component: lazyRouteComponent(() => import('@/pages/access-page'), 'AccessPage'),
});

const usageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/usage',
  component: lazyRouteComponent(() => import('@/pages/usage-page'), 'UsagePage'),
});

const marketRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/market',
  component: lazyRouteComponent(() => import('@/pages/market-page'), 'MarketPage'),
});

const operationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/operations',
  component: lazyRouteComponent(() => import('@/pages/operations-page'), 'OperationsPage'),
});

const backupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/backup',
  component: lazyRouteComponent(() => import('@/pages/backup-page'), 'BackupPage'),
});

const updatesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/updates',
  component: lazyRouteComponent(() => import('@/pages/updates-page'), 'UpdatesPage'),
});

const archivesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/archives',
  component: lazyRouteComponent(() => import('@/pages/archives-page'), 'ArchivesPage'),
});

const statisticsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/statistics',
  component: lazyRouteComponent(() => import('@/pages/statistics-page'), 'StatisticsPage'),
});

const procurementRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/procurement',
  component: lazyRouteComponent(() => import('@/pages/procurement-page'), 'ProcurementPage'),
});

const fallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '$',
  beforeLoad: () => {
    throw redirect({ to: '/upstreams' });
  },
});

const routeTree = rootRoute.addChildren([
  dashboardRoute,
  upstreamsRoute,
  groupsRoute,
  modelsRoute,
  keysRoute,
  logsRoute,
  notesRoute,
  playgroundRoute,
  accessRoute,
  usageRoute,
  marketRoute,
  operationsRoute,
  backupRoute,
  updatesRoute,
  archivesRoute,
  statisticsRoute,
  procurementRoute,
  fallbackRoute,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
