// 职责: 采用官方 shadcn/ui Neutral 组件与 Tiptap 实现本机运维笔记与接入示例页，文档按 ProseMirror JSON 持久化并拦截真实密钥。
// 关联文件:
//   frontend/src/lib/gateway.ts
//   frontend/src/stores/auth-store.ts
//   frontend/src/stores/theme-store.ts
//   frontend/src/components/ui/card.tsx
//   frontend/src/components/ui/tabs.tsx
// 注意事项:
//   只序列化与加载 Tiptap JSON 文档，不使用 dangerouslySetInnerHTML；检测到疑似真实密钥或当前管理员令牌时拒绝落盘。

import { useMemo, useState } from 'react';
import { useEditor, EditorContent, type JSONContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Bold,
  Code,
  Code2,
  Copy,
  Heading2,
  Italic,
  List,
  ListOrdered,
  LogOut,
  Monitor,
  Moon,
  Quote,
  RotateCcw,
  Save,
  Sun,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { copyToClipboard } from '@/lib/clipboard';
import {
  detectPossibleSecretInText,
  extractTextFromTiptapJson,
  GATEWAY_API_BASE,
} from '@/lib/gateway';
import { useAuthStore } from '@/stores/auth-store';
import { useThemeStore, type ThemeMode } from '@/stores/theme-store';

export const OPS_NOTES_STORAGE_KEY = 'prismgate.ops_notes_doc.v1';
const LEGACY_OPS_NOTES_STORAGE_KEY = 'wangguan.ops_notes_doc.v1';

export const DEFAULT_NOTES_DOC: JSONContent = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 2 },
      content: [{ type: 'text', text: 'PrismGate 运维笔记' }],
    },
    {
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text: '文档以结构化 JSON 保存在本机浏览器中，适合记录分组规划、倍率备注与维护清单。请勿在此粘贴真实 API Key 或管理员令牌。',
        },
      ],
    },
  ],
};

function loadInitialNotesDoc(): JSONContent {
  try {
    const raw =
      typeof localStorage !== 'undefined'
        ? (localStorage.getItem(OPS_NOTES_STORAGE_KEY) ?? localStorage.getItem(LEGACY_OPS_NOTES_STORAGE_KEY))
        : null;
    if (!raw) return DEFAULT_NOTES_DOC;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && (parsed as { type?: unknown }).type === 'doc') {
      return parsed as JSONContent;
    }
  } catch {
    // Fallback to default structured JSON doc
  }
  return DEFAULT_NOTES_DOC;
}

const SNIPPETS = [
  {
    id: 'curl',
    title: 'OpenAI Chat',
    code: `curl -N ${GATEWAY_API_BASE}/chat/completions \\
  -H "Authorization: Bearer sk-wg-YOUR_KEY" \\
  -H "x-session-id: demo-session-01" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "gpt-4o-mini",
    "messages": [{"role": "user", "content": "你好，测试连通性"}],
    "stream": true
  }'`,
  },
  {
    id: 'claude',
    title: 'Claude',
    code: `curl -N ${GATEWAY_API_BASE}/messages \\
  -H "x-api-key: sk-wg-YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "assistant",
    "max_tokens": 256,
    "stream": true,
    "messages": [{"role": "user", "content": "你好"}]
  }'`,
  },
  {
    id: 'gemini',
    title: 'Gemini',
    code: `curl -N http://127.0.0.1:8091/v1beta/models/assistant:streamGenerateContent?alt=sse \\
  -H "x-goog-api-key: sk-wg-YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "你好"}]}]
  }'`,
  },
  {
    id: 'python',
    title: 'Python',
    code: `from openai import OpenAI

client = OpenAI(
    base_url="${GATEWAY_API_BASE}",
    api_key="sk-wg-YOUR_KEY",
)

resp = client.responses.create(
    model="gpt-4o-mini",
    input="你好，测试 PrismGate 网关",
)
print(resp.output_text)`,
  },
  {
    id: 'ts',
    title: 'TypeScript',
    code: `import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: '${GATEWAY_API_BASE}',
  apiKey: process.env.PRISMGATE_API_KEY ?? 'sk-wg-YOUR_KEY',
});

const models = await client.models.list();
console.log(models.data.map((m) => m.id));`,
  },
  {
    id: 'mcp',
    title: 'Agent MCP',
    code: `# 方式 1：Streamable HTTP MCP（Claude Code / Codex / Cursor）
# 用管理员令牌可管理与诊断网关；用下游 sk-wg-... Key 可按分组调用模型与生图
claude mcp add --transport http prismgate http://127.0.0.1:8091/mcp \\
  --header "Authorization: Bearer YOUR_ADMIN_OR_GROUP_TOKEN"

# Codex CLI (~/.codex/config.toml)
[mcp_servers.prismgate]
url = "http://127.0.0.1:8091/mcp"
bearer_token_env_var = "PRISMGATE_MCP_TOKEN"

# 方式 2：Stdio MCP（无需额外运行时，单二进制直连本机 8091）
# command: /path/to/prismgate
# args: ["--mcp"]`,
  },
];

const THEME_ITEMS: Array<{ value: ThemeMode; label: string; icon: typeof Sun }> = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
  { value: 'system', label: '系统', icon: Monitor },
];

export function NotesPage() {
  const adminToken = useAuthStore((s) => s.token);
  const clearToken = useAuthStore((s) => s.clearToken);
  const queryClient = useQueryClient();
  const { theme, setTheme } = useThemeStore();

  const initialDoc = useMemo(() => loadInitialNotesDoc(), []);
  const [secretWarning, setSecretWarning] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string>('');
  const [activeSnippet, setActiveSnippet] = useState(SNIPPETS[0].id);

  const persistDoc = (doc: JSONContent, showFeedback: boolean) => {
    const plain = extractTextFromTiptapJson(doc);
    const warning = detectPossibleSecretInText(plain, adminToken);
    setSecretWarning(warning);
    if (warning) {
      if (showFeedback) toast.error(warning);
      return;
    }
    try {
      localStorage.setItem(OPS_NOTES_STORAGE_KEY, JSON.stringify(doc));
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      setSavedAt(`${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`);
      if (showFeedback) toast.success('笔记已保存至本地');
    } catch {
      if (showFeedback) toast.error('浏览器本地存储不可用，无法保存笔记');
    }
  };

  const editor = useEditor({
    extensions: [StarterKit],
    content: initialDoc,
    editorProps: {
      attributes: {
        class: 'tiptap-editor',
        'data-testid': 'notes-tiptap-editor',
        'aria-label': '本机运维笔记编辑器',
      },
    },
    onUpdate: ({ editor: current }) => {
      persistDoc(current.getJSON(), false);
    },
  });

  const handleResetTemplate = () => {
    if (!editor) return;
    editor.commands.setContent(DEFAULT_NOTES_DOC);
    persistDoc(DEFAULT_NOTES_DOC, true);
  };

  const currentSnippet = SNIPPETS.find((s) => s.id === activeSnippet) ?? SNIPPETS[0];

  const handleCopySnippet = async () => {
    try {
      await copyToClipboard(currentSnippet.code);
      toast.success(`已复制 ${currentSnippet.title} 示例`);
    } catch {
      toast.error('复制失败');
    }
  };

  const handleLogout = () => {
    queryClient.clear();
    clearToken('');
    toast.message('已清除会话令牌并退出');
  };

  return (
    <div className="space-y-4 sm:space-y-5" data-testid="notes-page">
      {/* API Snippets */}
      <Card data-testid="notes-snippets-card">
        <CardHeader>
          <CardTitle>多协议客户端接入示例</CardTitle>
          <CardDescription>
            支持 OpenAI / Responses / Claude / Gemini 跨协议转换；认证头支持{' '}
            <code className="font-mono text-foreground">Authorization: Bearer</code>、
            <code className="font-mono text-foreground">x-api-key</code>、
            <code className="font-mono text-foreground">x-goog-api-key</code>，会话固定支持{' '}
            <code className="font-mono text-foreground">x-session-id</code>。
          </CardDescription>
          <CardAction>
            <Button variant="outline" size="xs" onClick={handleCopySnippet} data-testid="notes-copy-snippet-btn">
              <Copy className="size-3.5" />
              复制
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          <Tabs value={activeSnippet} onValueChange={setActiveSnippet}>
            <TabsList className="h-auto flex-wrap">
              {SNIPPETS.map((s) => (
                <TabsTrigger key={s.id} value={s.id} data-testid={`notes-snippet-tab-${s.id}`}>
                  {s.title}
                </TabsTrigger>
              ))}
            </TabsList>
            {SNIPPETS.map((s) => (
              <TabsContent key={s.id} value={s.id} className="mt-3">
                <pre
                  data-testid="notes-snippet-code"
                  className="overflow-x-auto rounded-lg border bg-muted/40 p-3.5 font-mono text-xs leading-relaxed text-foreground"
                >
                  <code>{s.code}</code>
                </pre>
              </TabsContent>
            ))}
          </Tabs>
        </CardContent>
      </Card>

      {/* Tiptap Editor */}
      <Card className="overflow-hidden py-0" data-testid="notes-editor-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-1">
            <Button
              variant={editor?.isActive('heading', { level: 2 }) ? 'default' : 'ghost'}
              size="icon-xs"
              onClick={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}
              aria-label="二级标题"
            >
              <Heading2 className="size-3.5" />
            </Button>
            <Button
              variant={editor?.isActive('bold') ? 'default' : 'ghost'}
              size="icon-xs"
              onClick={() => editor?.chain().focus().toggleBold().run()}
              aria-label="加粗"
            >
              <Bold className="size-3.5" />
            </Button>
            <Button
              variant={editor?.isActive('italic') ? 'default' : 'ghost'}
              size="icon-xs"
              onClick={() => editor?.chain().focus().toggleItalic().run()}
              aria-label="斜体"
            >
              <Italic className="size-3.5" />
            </Button>
            <Button
              variant={editor?.isActive('code') ? 'default' : 'ghost'}
              size="icon-xs"
              onClick={() => editor?.chain().focus().toggleCode().run()}
              aria-label="行内代码"
            >
              <Code className="size-3.5" />
            </Button>
            <Button
              variant={editor?.isActive('codeBlock') ? 'default' : 'ghost'}
              size="icon-xs"
              onClick={() => editor?.chain().focus().toggleCodeBlock().run()}
              aria-label="代码块"
            >
              <Code2 className="size-3.5" />
            </Button>
            <Button
              variant={editor?.isActive('bulletList') ? 'default' : 'ghost'}
              size="icon-xs"
              onClick={() => editor?.chain().focus().toggleBulletList().run()}
              aria-label="无序列表"
            >
              <List className="size-3.5" />
            </Button>
            <Button
              variant={editor?.isActive('orderedList') ? 'default' : 'ghost'}
              size="icon-xs"
              onClick={() => editor?.chain().focus().toggleOrderedList().run()}
              aria-label="有序列表"
            >
              <ListOrdered className="size-3.5" />
            </Button>
            <Button
              variant={editor?.isActive('blockquote') ? 'default' : 'ghost'}
              size="icon-xs"
              onClick={() => editor?.chain().focus().toggleBlockquote().run()}
              aria-label="引用"
            >
              <Quote className="size-3.5" />
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {savedAt && (
              <Badge variant="outline" className="font-mono text-[11px] font-normal" data-testid="notes-saved-badge">
                {savedAt}
              </Badge>
            )}
            <Button variant="outline" size="xs" onClick={handleResetTemplate} data-testid="notes-reset-btn">
              <RotateCcw className="size-3" />
              重置
            </Button>
            <Button
              size="xs"
              onClick={() => editor && persistDoc(editor.getJSON(), true)}
              data-testid="notes-save-btn"
            >
              <Save className="size-3" />
              保存
            </Button>
          </div>
        </div>

        {secretWarning && (
          <div className="border-b p-3">
            <Alert variant="destructive" data-testid="notes-secret-warning">
              <AlertTriangle className="size-4" />
              <AlertDescription className="text-xs">{secretWarning}</AlertDescription>
            </Alert>
          </div>
        )}

        <CardContent className="p-4 sm:p-5">
          <EditorContent editor={editor} />
        </CardContent>
      </Card>

      {/* Theme & Session */}
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-4 py-4">
          <div>
            <div className="text-sm font-medium text-foreground">外观与会话</div>
            <p className="text-xs text-muted-foreground">切换亮暗主题或清除当前会话令牌</p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1 rounded-lg border bg-muted/50 p-1">
              {THEME_ITEMS.map((opt) => {
                const Icon = opt.icon;
                const active = theme === opt.value;
                return (
                  <Button
                    key={opt.value}
                    variant={active ? 'default' : 'ghost'}
                    size="xs"
                    onClick={() => setTheme(opt.value)}
                    data-testid={`notes-theme-${opt.value}`}
                  >
                    <Icon className="size-3.5" />
                    {opt.label}
                  </Button>
                );
              })}
            </div>

            <Button variant="outline" size="sm" onClick={handleLogout} data-testid="notes-logout-btn">
              <LogOut className="size-3.5" />
              退出登录
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
