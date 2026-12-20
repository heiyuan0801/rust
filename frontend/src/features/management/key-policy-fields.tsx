// 职责: 提供下游 Key 策略全部字段（预算、请求、到期、RPM/TPM/并发、模型与上游权限、权重、标签、说明、销售倍率）的可复用表单组件。
// 关联文件:
//   frontend/src/pages/keys-page.tsx
//   frontend/src/features/management/helpers.ts
//   frontend/src/features/management/types.ts
// 注意事项:
//   留空表示不限（null）；累计次数或预算设为 0 表示停用消费；排除上游优先于允许上游。

import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { UpstreamItem } from '@/lib/gateway';
import type { KeyPolicyFormInput } from './helpers';

interface KeyPolicyFieldsProps {
  value: KeyPolicyFormInput;
  onChange: (next: KeyPolicyFormInput) => void;
  upstreams: readonly UpstreamItem[];
  idPrefix: string;
}

export function KeyPolicyFields({ value, onChange, upstreams, idPrefix }: KeyPolicyFieldsProps) {
  const toggleUpstreamList = (field: 'allowed_upstreams' | 'excluded_upstreams', id: number, checked: boolean) => {
    const current = value[field];
    const next = checked ? Array.from(new Set([...current, id])) : current.filter((x) => x !== id);
    onChange({ ...value, [field]: next });
  };

  return (
    <FieldGroup className="gap-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-max-cost`}>预算上限（USD）</FieldLabel>
          <Input
            id={`${idPrefix}-max-cost`}
            inputMode="decimal"
            value={value.max_cost}
            onChange={(e) => onChange({ ...value, max_cost: e.target.value })}
            placeholder="留空不限，0 停用消费"
            data-testid={`${idPrefix}-max-cost`}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-max-requests`}>累计请求上限</FieldLabel>
          <Input
            id={`${idPrefix}-max-requests`}
            inputMode="numeric"
            value={value.max_requests}
            onChange={(e) => onChange({ ...value, max_requests: e.target.value })}
            placeholder="留空不限，0 停用"
            data-testid={`${idPrefix}-max-requests`}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-expires`}>到期时间</FieldLabel>
          <Input
            id={`${idPrefix}-expires`}
            type="datetime-local"
            value={value.expiresAtLocal}
            onChange={(e) => onChange({ ...value, expiresAtLocal: e.target.value })}
            data-testid={`${idPrefix}-expires`}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-sale-mult`}>销售倍率</FieldLabel>
          <Input
            id={`${idPrefix}-sale-mult`}
            inputMode="decimal"
            value={value.sale_multiplier}
            onChange={(e) => onChange({ ...value, sale_multiplier: e.target.value })}
            placeholder="默认 1"
            data-testid={`${idPrefix}-sale-multiplier`}
          />
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-rpm`}>RPM（每分请求）</FieldLabel>
          <Input
            id={`${idPrefix}-rpm`}
            inputMode="numeric"
            value={value.rpm}
            onChange={(e) => onChange({ ...value, rpm: e.target.value })}
            placeholder="正整数，空为不限"
            data-testid={`${idPrefix}-rpm`}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-tpm`}>TPM（每分 Token）</FieldLabel>
          <Input
            id={`${idPrefix}-tpm`}
            inputMode="numeric"
            value={value.tpm}
            onChange={(e) => onChange({ ...value, tpm: e.target.value })}
            placeholder="正整数，空为不限"
            data-testid={`${idPrefix}-tpm`}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-concurrency`}>并发上限</FieldLabel>
          <Input
            id={`${idPrefix}-concurrency`}
            inputMode="numeric"
            value={value.max_concurrency}
            onChange={(e) => onChange({ ...value, max_concurrency: e.target.value })}
            placeholder="正整数，空为不限"
            data-testid={`${idPrefix}-concurrency`}
          />
        </Field>
      </div>

      <Field>
        <FieldLabel htmlFor={`${idPrefix}-allowed-models`}>允许模型（留空允许组内全部）</FieldLabel>
        <Textarea
          id={`${idPrefix}-allowed-models`}
          rows={3}
          value={value.allowedModelsText}
          onChange={(e) => onChange({ ...value, allowedModelsText: e.target.value })}
          placeholder={'每行一条，支持精确名、通配符 gpt-* / ? 或正则 re:^claude-.*$'}
          className="font-mono text-xs"
          data-testid={`${idPrefix}-allowed-models`}
        />
      </Field>

      {upstreams.length > 0 && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel>仅允许上游（不选表示不限）</FieldLabel>
            <div className="max-h-32 space-y-1.5 overflow-y-auto rounded-md border p-2">
              {upstreams.map((u) => {
                const checked = value.allowed_upstreams.includes(u.id);
                return (
                  <label key={`allow-${u.id}`} className="flex cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(v) => toggleUpstreamList('allowed_upstreams', u.id, Boolean(v))}
                    />
                    <span className="truncate">
                      #{u.id} {u.name}
                    </span>
                  </label>
                );
              })}
            </div>
          </Field>
          <Field>
            <FieldLabel>排除上游（排除优先）</FieldLabel>
            <div className="max-h-32 space-y-1.5 overflow-y-auto rounded-md border p-2">
              {upstreams.map((u) => {
                const checked = value.excluded_upstreams.includes(u.id);
                return (
                  <label key={`exclude-${u.id}`} className="flex cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(v) => toggleUpstreamList('excluded_upstreams', u.id, Boolean(v))}
                    />
                    <span className="truncate">
                      #{u.id} {u.name}
                    </span>
                  </label>
                );
              })}
            </div>
          </Field>
        </div>
      )}

      <Field>
        <FieldLabel htmlFor={`${idPrefix}-weights`}>上游权重覆盖（每行 上游ID=权重）</FieldLabel>
        <Textarea
          id={`${idPrefix}-weights`}
          rows={2}
          value={value.upstreamWeightsText}
          onChange={(e) => onChange({ ...value, upstreamWeightsText: e.target.value })}
          placeholder={'例如：\n3=1.5\n5=0.5'}
          className="font-mono text-xs"
          data-testid={`${idPrefix}-weights`}
        />
        <FieldDescription className="text-[11px]">范围 0.000001–1000，仅缩小或微调组内已有授权。</FieldDescription>
      </Field>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-tags`}>标签（逗号分隔，最多 32 个）</FieldLabel>
          <Input
            id={`${idPrefix}-tags`}
            value={value.tagsText}
            onChange={(e) => onChange({ ...value, tagsText: e.target.value })}
            placeholder="例如：prod, team-a"
            data-testid={`${idPrefix}-tags`}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${idPrefix}-desc`}>说明备注</FieldLabel>
          <Input
            id={`${idPrefix}-desc`}
            value={value.description}
            onChange={(e) => onChange({ ...value, description: e.target.value })}
            placeholder="用途或负责人备注（最多 512 字）"
            data-testid={`${idPrefix}-description`}
          />
        </Field>
      </div>
    </FieldGroup>
  );
}
