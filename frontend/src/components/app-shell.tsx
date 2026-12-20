// 职责: 基于官方 shadcn/ui dashboard-01 架构实现控制台主骨架，接入 GET /admin/session 角色门控、隐藏非授权导航并拦截直达越权 URL。
// 关联文件:
//   frontend/src/router.tsx
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/stores/auth-store.ts
//   frontend/src/components/ui/sidebar.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   未确认 session 角色前不挂载子页面也不发管理端请求；viewer/operator 隐藏全局管理导航并在直达 URL 时展示权限提示；
//   保留 nav-*、mobile-menu-btn、logout-btn、page-title 选择器。

import { useState, type CSSProperties, type ReactNode } from 'react';
import { Link, useRouterState } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  Activity,
  BarChart3,
  ChartNoAxesCombined,
  Archive,
  Calculator,
  BookOpen,
  Boxes,
  Check,
  Copy,
  FolderKanban,
  HardDriveDownload,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Monitor,
  Moon,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Store,
  Sun,
  Terminal,
  Wrench,
} from 'lucide-react';
import {
  useGroupsQuery,
  useHealthQuery,
  useKeysQuery,
  useSessionQuery,
  useUpstreamsQuery,
} from '@/api/hooks';
import { Badge } from '@/components/ui/badge';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Separator } from '@/components/ui/separator';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from '@/components/ui/sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { copyToClipboard } from '@/lib/clipboard';
import {
  canAccessRoute,
  GATEWAY_API_BASE,
  isAdminRole,
  SESSION_ROLE_LABELS,
  type SessionInfo,
} from '@/lib/gateway';
import { cn } from '@/lib/utils';
import { useAuthStore } from '@/stores/auth-store';
import { useThemeStore, type ThemeMode } from '@/stores/theme-store';

export type RoutePath =
  | '/'
  | '/upstreams'
  | '/groups'
  | '/models'
  | '/keys'
  | '/logs'
  | '/notes'
  | '/playground'
  | '/usage'
  | '/market'
  | '/operations'
  | '/backup'
  | '/archives'
  | '/statistics'
  | '/procurement'
  | '/updates'
  | '/access';

interface NavGroup {
  label: string;
  adminOnly?: boolean;
  items: Array<{
    to: RoutePath;
    label: string;
    testId: string;
    icon: typeof LayoutDashboard;
    badgeKey?: 'upstreams' | 'groups' | 'keys';
    adminOnly?: boolean;
  }>;
}

const NAV_GROUPS: NavGroup[] = [
  {
    label: '总览',
    items: [
      { to: '/', label: '控制台', testId: 'nav-dashboard', icon: LayoutDashboard },
      { to: '/statistics', label: '运行统计', testId: 'nav-statistics', icon: ChartNoAxesCombined, adminOnly: true },
    ],
  },
  {
    label: '路由与资源',
    items: [
      { to: '/upstreams', label: '上游管理', testId: 'nav-upstreams', icon: Server, badgeKey: 'upstreams' },
      { to: '/groups', label: '分组与策略', testId: 'nav-groups', icon: FolderKanban, badgeKey: 'groups' },
      { to: '/procurement', label: '采购与图片调度', testId: 'nav-procurement', icon: Calculator, adminOnly: true },
      { to: '/models', label: '模型目录', testId: 'nav-models', icon: Boxes },
      { to: '/keys', label: '下游密钥', testId: 'nav-keys', icon: KeyRound, badgeKey: 'keys' },
    ],
  },
  {
    label: '观测与调试',
    items: [
      { to: '/logs', label: '转发与调度', testId: 'nav-logs', icon: Activity },
      { to: '/playground', label: '在线测试', testId: 'nav-playground', icon: Terminal, adminOnly: true },
      { to: '/notes', label: '接入与笔记', testId: 'nav-notes', icon: BookOpen },
    ],
  },
  {
    label: '计量与运维',
    adminOnly: true,
    items: [
      { to: '/usage', label: '用量与毛利', testId: 'nav-usage', icon: BarChart3, adminOnly: true },
      { to: '/archives', label: '账单归档', testId: 'nav-archives', icon: Archive, adminOnly: true },
      { to: '/market', label: '模型市场', testId: 'nav-market', icon: Store, adminOnly: true },
      { to: '/operations', label: '账号与运维', testId: 'nav-operations', icon: Wrench, adminOnly: true },
      { to: '/backup', label: '通知与备份', testId: 'nav-backup', icon: HardDriveDownload, adminOnly: true },
      { to: '/updates', label: '在线更新', testId: 'nav-updates', icon: RefreshCw, adminOnly: true },
      { to: '/access', label: '访问控制', testId: 'nav-access', icon: ShieldCheck, adminOnly: true },
    ],
  },
];

const PAGE_TITLES: Record<RoutePath, string> = {
  '/': '控制台',
  '/archives': '账单归档',
  '/procurement': '采购与图片调度',
  '/statistics': '运行统计',
  '/upstreams': '上游管理',
  '/groups': '分组与策略',
  '/models': '模型目录',
  '/keys': '下游密钥',
  '/logs': '转发与调度',
  '/playground': '在线测试',
  '/notes': '接入与笔记',
  '/usage': '用量与毛利',
  '/market': '模型市场',
  '/operations': '账号与运维',
  '/backup': '通知与备份',
  '/access': '访问控制',
  '/updates': '在线更新',
};

const THEME_LABELS: Record<ThemeMode, { label: string; icon: typeof Sun }> = {
  light: { label: '浅色', icon: Sun },
  dark: { label: '深色', icon: Moon },
  system: { label: '跟随系统', icon: Monitor },
};

function AppSidebarInner({
  pathname,
  counts,
  online,
  version,
  session,
  onLogout,
}: {
  pathname: string;
  counts: { upstreams: number; groups: number; keys: number };
  online: boolean;
  version: string;
  session: SessionInfo | undefined;
  onLogout: () => void;
}) {
  const { setOpenMobile } = useSidebar();
  const isAdmin = isAdminRole(session?.role);

  const visibleGroups = NAV_GROUPS.filter((g) => !g.adminOnly || isAdmin)
    .map((g) => ({
      ...g,
      items: g.items.filter((item) => !item.adminOnly || isAdmin),
    }))
    .filter((g) => g.items.length > 0);

  return (
    <Sidebar variant="inset" collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild size="lg" tooltip="PrismGate">
              <Link to="/" onClick={() => setOpenMobile(false)}>
                <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-sidebar-primary text-sidebar-primary-foreground">
                  <svg viewBox="0 0 24 24" className="size-4" fill="none" aria-hidden="true">
                    <path
                      d="M5 8.5L8.6 16.5L12 10L15.4 16.5L19 8.5"
                      stroke="currentColor"
                      strokeWidth="2.1"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
                <div className="grid flex-1 text-left text-sm leading-tight">
                  <span className="truncate font-semibold">PrismGate</span>
                  <span className="truncate text-xs text-muted-foreground">网关控制面</span>
                </div>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        {visibleGroups.map((group) => (
          <SidebarGroup key={group.label}>
            <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {group.label === '总览' && (
                  <SidebarMenuItem>
                    <SidebarMenuButton asChild tooltip="分组状态" data-testid="nav-stu">
                      <a href="/stu"><Activity/><span>分组状态</span></a>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = item.to === '/' ? pathname === '/' : pathname.startsWith(item.to);
                  const count = item.badgeKey ? counts[item.badgeKey] : null;
                  return (
                    <SidebarMenuItem key={item.to}>
                      <SidebarMenuButton
                        asChild
                        isActive={active}
                        tooltip={item.label}
                        data-testid={item.testId}
                      >
                        <Link to={item.to} onClick={() => setOpenMobile(false)}>
                          <Icon />
                          <span>{item.label}</span>
                        </Link>
                      </SidebarMenuButton>
                      {count !== null && (
                        <SidebarMenuBadge className="font-mono tabular-nums">{count}</SidebarMenuBadge>
                      )}
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>

      <SidebarFooter>
        <SidebarMenu>
          {session && (
            <SidebarMenuItem>
              <SidebarMenuButton
                size="sm"
                tooltip={`${session.name} · ${SESSION_ROLE_LABELS[session.role] ?? session.role}`}
                className="pointer-events-none"
                data-testid="session-role-badge"
              >
                <ShieldCheck className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate text-xs text-muted-foreground">
                  {session.name} · {SESSION_ROLE_LABELS[session.role] ?? session.role}
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          <SidebarMenuItem>
            <SidebarMenuButton
              size="sm"
              tooltip={online ? `网关在线 ${version}` : '网关异常'}
              className="pointer-events-none"
            >
              <span
                className={cn(
                  'size-2 shrink-0 rounded-full',
                  online ? 'bg-emerald-500' : 'bg-destructive'
                )}
              />
              <span className="truncate text-xs text-muted-foreground">
                {online ? `在线 · ${version}` : '节点异常'}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              tooltip="退出登录"
              onClick={() => {
                setOpenMobile(false);
                onLogout();
              }}
              data-testid="logout-btn"
            >
              <LogOut />
              <span>退出登录</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const queryClient = useQueryClient();
  const clearToken = useAuthStore((s) => s.clearToken);
  const { theme, setTheme } = useThemeStore();

  const [copiedBase, setCopiedBase] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const sessionQuery = useSessionQuery(true);
  const sessionReady = Boolean(sessionQuery.data);
  const session = sessionQuery.data;

  // Never query resource endpoints until session role is confirmed
  const upstreamsQuery = useUpstreamsQuery(sessionReady);
  const groupsQuery = useGroupsQuery(sessionReady);
  const keysQuery = useKeysQuery(sessionReady);
  const healthQuery = useHealthQuery(true);

  const counts = {
    upstreams: upstreamsQuery.data?.length ?? 0,
    groups: groupsQuery.data?.length ?? 0,
    keys: keysQuery.data?.length ?? 0,
  };

  const currentTitle =
    PAGE_TITLES[(pathname as RoutePath) in PAGE_TITLES ? (pathname as RoutePath) : '/'] ?? 'PrismGate';

  const handleCopyApiBase = async () => {
    try {
      await copyToClipboard(GATEWAY_API_BASE);
      setCopiedBase(true);
      toast.success(`已复制 API 地址：${GATEWAY_API_BASE}`);
      setTimeout(() => setCopiedBase(false), 1800);
    } catch {
      toast.error('复制失败，请手动复制');
    }
  };

  const handleRefreshAll = async () => {
    setRefreshing(true);
    try {
      await queryClient.invalidateQueries();
      toast.success('已刷新数据');
    } finally {
      setRefreshing(false);
    }
  };

  const handleLogout = () => {
    queryClient.clear();
    clearToken('');
    toast.message('已安全退出登录');
  };

  const ThemeIcon = THEME_LABELS[theme].icon;
  const routeAllowed = session ? canAccessRoute(session.role, pathname) : false;

  return (
    <div data-testid="console-shell" className="min-h-dvh w-full">
      <SidebarProvider
        style={
          {
            '--sidebar-width': 'calc(var(--spacing) * 60)',
            '--header-height': 'calc(var(--spacing) * 12)',
          } as CSSProperties
        }
      >
        <AppSidebarInner
          pathname={pathname}
          counts={counts}
          online={!healthQuery.isError}
          version={healthQuery.data?.version ? `v${healthQuery.data.version}` : '8091'}
          session={session}
          onLogout={handleLogout}
        />

        <SidebarInset className="min-w-0">
          {/* Single-row official SiteHeader */}
          <header className="flex h-(--header-height) shrink-0 items-center gap-2 border-b transition-[width,height] ease-linear group-has-data-[collapsible=icon]/sidebar-wrapper:h-(--header-height)">
            <div className="flex w-full min-w-0 items-center justify-between gap-2 px-3 sm:px-4 lg:px-6">
              <div className="flex min-w-0 items-center gap-2">
                <SidebarTrigger className="-ml-1" data-testid="mobile-menu-btn" />
                <Separator orientation="vertical" className="mx-1 data-[orientation=vertical]:h-4" />
                <Breadcrumb className="min-w-0">
                  <BreadcrumbList>
                    <BreadcrumbItem className="hidden sm:inline-flex">
                      <span className="text-muted-foreground">PrismGate</span>
                    </BreadcrumbItem>
                    <BreadcrumbSeparator className="hidden sm:inline-flex" />
                    <BreadcrumbItem>
                      <BreadcrumbPage className="truncate font-medium" data-testid="page-title">
                        {currentTitle}
                      </BreadcrumbPage>
                    </BreadcrumbItem>
                  </BreadcrumbList>
                </Breadcrumb>
                {session && session.role !== 'admin' && (
                  <Badge variant="outline" className="hidden shrink-0 text-[11px] font-normal sm:inline-flex">
                    {SESSION_ROLE_LABELS[session.role]}
                  </Badge>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleCopyApiBase}
                      aria-label="复制 API 地址"
                      data-testid="copy-api-base-btn"
                      className="h-8 gap-1.5 px-2 sm:px-2.5"
                    >
                      {copiedBase ? (
                        <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                      <code
                        data-testid="gateway-api-base-value"
                        className="hidden font-mono text-xs text-muted-foreground md:inline"
                      >
                        {GATEWAY_API_BASE}
                      </code>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>复制对外 API 地址：{GATEWAY_API_BASE}</TooltipContent>
                </Tooltip>

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon-sm" aria-label="切换主题" data-testid="theme-menu-trigger">
                      <ThemeIcon className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {(['light', 'dark', 'system'] as ThemeMode[]).map((mode) => {
                      const Icon = THEME_LABELS[mode].icon;
                      return (
                        <DropdownMenuItem
                          key={mode}
                          onClick={() => setTheme(mode)}
                          data-testid={`theme-btn-${mode}`}
                        >
                          <Icon className="size-3.5" />
                          <span>{THEME_LABELS[mode].label}</span>
                          {theme === mode && <Check className="ml-auto size-3.5" />}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      disabled={refreshing}
                      onClick={handleRefreshAll}
                      aria-label="刷新数据"
                      data-testid="global-refresh-btn"
                    >
                      <RefreshCw className={cn('size-4', refreshing && 'animate-spin')} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>刷新当前数据</TooltipContent>
                </Tooltip>
              </div>
            </div>
          </header>

          <main className="@container/main flex flex-1 flex-col min-w-0">
            <div className="flex flex-1 flex-col gap-4 p-3 sm:p-4 lg:gap-6 lg:p-6">
              {sessionQuery.isLoading ? (
                <div className="space-y-3 rounded-lg border bg-card p-5" data-testid="session-loading">
                  <Skeleton className="h-7 w-40" />
                  <Skeleton className="h-24 w-full" />
                </div>
              ) : sessionQuery.isError || !session ? (
                <Empty className="border bg-card py-12" data-testid="session-error">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <ShieldAlert className="size-4" />
                    </EmptyMedia>
                    <EmptyTitle>无法验证当前会话权限</EmptyTitle>
                    <EmptyDescription>
                      {sessionQuery.error instanceof Error
                        ? sessionQuery.error.message
                        : '请刷新重试或重新登录。'}
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent className="flex-row justify-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => void sessionQuery.refetch()}>
                      重试
                    </Button>
                    <Button size="sm" onClick={handleLogout}>
                      重新登录
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : !routeAllowed ? (
                <Empty className="border bg-card py-12" data-testid="route-forbidden">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <ShieldAlert className="size-4" />
                    </EmptyMedia>
                    <EmptyTitle>仅全局管理员可访问此页面</EmptyTitle>
                    <EmptyDescription>
                      当前账号「{session.name}」（{SESSION_ROLE_LABELS[session.role]}）无权访问全局管理功能。
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button asChild size="sm">
                      <Link to="/upstreams">返回上游管理</Link>
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : (
                children
              )}
            </div>
          </main>
        </SidebarInset>
      </SidebarProvider>
    </div>
  );
}
