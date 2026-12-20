// 职责: 统计和调度页面共用的自适应选择器与计时标签。
// 关联文件:
//   frontend/src/features/insights/data.ts
//   frontend/src/components/ui/select.tsx
//   frontend/src/pages/logs-page.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
import { Select, SelectTrigger, SelectContent, SelectItem, SelectValue } from '@/components/ui/select';
import { ms, speed } from './data';
export function Picker({
  id,
  label,
  value,
  items,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  items: Array<[string, string]>;
  onChange: (s: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} data-testid={id} aria-label={label} className="w-full min-w-0">
        <SelectValue placeholder={label} />
      </SelectTrigger>
      <SelectContent className="max-w-[min(24rem,calc(100vw-2rem))]">
        {items.map(([key, name]) => (
          <SelectItem key={key} value={key} className="[overflow-wrap:anywhere]">
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
export function Timing({ row }: { row: { ttft_ms?: number | null; output_tps?: number | null } }) {
  if (row.ttft_ms == null && row.output_tps == null) return null;
  return (
    <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground tabular-nums">
      {row.ttft_ms != null && <span>首字 {ms(row.ttft_ms)}</span>}
      {row.output_tps != null && <span>{speed(row.output_tps)}</span>}
    </span>
  );
}
