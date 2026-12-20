// 职责: 为模型目录、定价市场和逐模型健康提供紧凑的响应式分页控制。
// 关联文件:
//   frontend/src/components/ui/button.tsx
//   frontend/src/lib/gateway.ts
//   frontend/src/pages/models-page.tsx
//   frontend/src/pages/market-page.tsx
//   frontend/src/pages/groups-page.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json

import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function CatalogPager({
  page,
  pages,
  onPage,
}: {
  page: number;
  pages: number;
  onPage: (page: number) => void;
}) {
  if (pages <= 1) return null;
  return (
    <nav aria-label="模型列表分页" className="flex flex-wrap items-center justify-end gap-1.5">
      <Button variant="outline" size="icon-sm" aria-label="首页" disabled={page === 1} onClick={() => onPage(1)}>
        <ChevronFirst />
      </Button>
      <Button variant="outline" size="icon-sm" aria-label="上一页" disabled={page === 1} onClick={() => onPage(page - 1)}>
        <ChevronLeft />
      </Button>
      <span aria-live="polite" className="min-w-14 text-center font-mono text-xs tabular-nums">
        {page} / {pages}
      </span>
      <Button variant="outline" size="icon-sm" aria-label="下一页" disabled={page === pages} onClick={() => onPage(page + 1)}>
        <ChevronRight />
      </Button>
      <Button variant="outline" size="icon-sm" aria-label="末页" disabled={page === pages} onClick={() => onPage(pages)}>
        <ChevronLast />
      </Button>
    </nav>
  );
}
