// 职责: 采用官方 shadcn/ui Neutral 登录卡片实现管理员与项目成员 Bearer 令牌登录，调用 GET /admin/session 验证身份并写入 session 查询缓存。
// 关联文件:
//   frontend/src/stores/auth-store.ts
//   frontend/src/api/client.ts
//   frontend/src/api/hooks.ts
//   frontend/src/lib/gateway.ts
//   frontend/src/components/ui/field.tsx
// 注意事项:
//   保留 login-page、login-form、login-token-input、login-submit-btn、login-error 选择器以兼容既有 E2E；
//   支持 admin、operator、viewer 令牌登录，验证有效后仅存内存与 sessionStorage。

import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { motion } from 'motion/react';
import { AlertCircle, Eye, EyeOff } from 'lucide-react';
import { toast } from 'sonner';
import { adminFetch } from '@/api/client';
import { queryKeys } from '@/api/hooks';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import {
  GATEWAY_API_BASE,
  SESSION_ROLE_LABELS,
  validateAdminTokenFormat,
  type SessionInfo,
} from '@/lib/gateway';
import { useAuthStore } from '@/stores/auth-store';

const loginSchema = z.object({
  token: z
    .string()
    .trim()
    .superRefine((val, ctx) => {
      const checked = validateAdminTokenFormat(val);
      if (!checked.ok) {
        ctx.addIssue({ code: 'custom', message: checked.error });
      }
    }),
});

type LoginFormValues = z.infer<typeof loginSchema>;

export function LoginPage() {
  const { setToken, expiredNotice } = useAuthStore();
  const queryClient = useQueryClient();
  const [showToken, setShowToken] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<LoginFormValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: { token: '' },
  });

  const onSubmit = async (values: LoginFormValues) => {
    setSubmitError('');
    const candidate = values.token.trim();
    try {
      const session = await adminFetch<SessionInfo>('/admin/session', { tokenOverride: candidate });
      queryClient.setQueryData(queryKeys.session, session);
      setToken(candidate);
      reset({ token: '' });
      toast.success(`已登录（${SESSION_ROLE_LABELS[session.role] ?? session.role}）`);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : '验证令牌失败，请重试。');
    }
  };

  const activeError = submitError || errors.token?.message || expiredNotice;

  return (
    <div
      className="flex min-h-svh flex-col items-center justify-center bg-muted/40 px-4 py-10"
      data-testid="login-page"
    >
      <motion.div
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.16, ease: 'easeOut' }}
        className="flex w-full max-w-sm flex-col gap-6"
      >
        <div className="flex items-center justify-center gap-2.5">
          <span className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <svg viewBox="0 0 24 24" className="size-4" fill="none" aria-hidden="true">
              <path
                d="M4.5 7.5L8.2 16.5L12 9.2L15.8 16.5L19.5 7.5"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <span className="text-base font-semibold tracking-tight text-foreground">Wangguan</span>
        </div>

        <Card>
          <CardHeader className="text-center">
            <CardTitle className="text-lg">登录网关控制台</CardTitle>
            <CardDescription>输入管理员令牌或项目成员令牌</CardDescription>
          </CardHeader>

          <CardContent>
            <form onSubmit={handleSubmit(onSubmit)} noValidate data-testid="login-form">
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="admin-token">访问令牌</FieldLabel>
                  <InputGroup className="h-9 bg-background">
                    <InputGroupInput
                      id="admin-token"
                      type={showToken ? 'text' : 'password'}
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      placeholder="粘贴 admin.token 或成员令牌"
                      data-testid="login-token-input"
                      className="font-mono text-xs"
                      {...register('token')}
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="icon-xs"
                        aria-label={showToken ? '隐藏令牌' : '显示令牌'}
                        onClick={() => setShowToken((v) => !v)}
                      >
                        {showToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                  <FieldDescription className="text-xs">
                    本机管理员默认路径：
                    <code className="font-mono text-[11px] text-foreground [overflow-wrap:anywhere]">
                      ~/Library/Application Support/Wangguan-RS/admin.token
                    </code>
                  </FieldDescription>
                </Field>

                {activeError && (
                  <Alert variant="destructive" data-testid="login-error">
                    <AlertCircle className="size-4" />
                    <AlertDescription className="text-xs">{activeError}</AlertDescription>
                  </Alert>
                )}

                <Button type="submit" className="w-full" disabled={isSubmitting} data-testid="login-submit-btn">
                  {isSubmitting ? '验证中…' : '登录'}
                </Button>
              </FieldGroup>
            </form>
          </CardContent>
        </Card>

        <div className="space-y-1 text-center text-xs text-muted-foreground">
          <p>令牌仅存于当前浏览器会话，退出或失效自动清除。</p>
          <p className="font-mono">{GATEWAY_API_BASE}</p>
          <Button variant="link" size="sm" asChild><a href="/stu">查看分组状态</a></Button>
        </div>
      </motion.div>
    </div>
  );
}
