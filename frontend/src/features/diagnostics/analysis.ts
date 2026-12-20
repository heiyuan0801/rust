// 职责: 从真实转发尝试、选路记录和模型状态生成上游对比与逐请求排查数据。
// 关联文件:
//   frontend/src/lib/gateway.ts
//   frontend/src/features/diagnostics/diagnostics.tsx
// 注意事项:
//   触发切站的上游失败与最终客户端结果分开统计。选路日志和请求日志均按新到旧返回。
import type { AttemptItem, DispatchLogItem, RoutingModelState, UpstreamItem } from '@/lib/gateway';

export type Trace = {
  id: string;
  model: string;
  group: number;
  time: number;
  attempts: AttemptItem[];
  decisions: DispatchLogItem[];
  outcome: 'success' | 'rescued' | 'failed' | 'skipped' | 'pending' | 'cancelled';
};

export const successful = (a: AttemptItem) => a.reason === 'ok' && a.status >= 200 && a.status < 300;

export function requestTraces(attempts: AttemptItem[], decisions: DispatchLogItem[]): Trace[] {
  const traces = new Map<string, Trace>();
  function get(id: string, model: string, group: number, time: number) {
    const trace: Trace = traces.get(id) ?? {
      id,
      model,
      group,
      time,
      attempts: [],
      decisions: [],
      outcome: 'pending',
    };
    trace.time = Math.max(trace.time, time);
    traces.set(id, trace);
    return trace;
  }
  for (const a of attempts) get(a.request_id, a.model, a.group_id, a.created_at).attempts.push(a);
  for (const d of decisions) {
    if (!d.request_id || d.group_id == null || !d.model) continue;
    get(d.request_id, d.model, d.group_id, d.created_at ?? 0).decisions.push(d);
  }
  for (const t of traces.values()) {
    t.attempts.sort((a, b) => a.id - b.id);
    t.decisions.reverse();
    const sent = t.decisions.filter((d) => d.kind === 'selected' || d.kind === 'retry');
    const last = t.attempts.at(-1);
    if (!last) {
      t.outcome = sent.length ? 'pending' : 'skipped';
    } else if (
      sent.length > t.attempts.length ||
      (sent.length && sent.at(-1)?.upstream_id !== last.upstream_id)
    ) {
      // The decision writer can be ahead of an unfinished streaming response.
      t.outcome = 'pending';
    } else if (last.reason === 'cancelled') {
      t.outcome = 'cancelled';
    } else if (!successful(last)) {
      t.outcome = 'failed';
    } else {
      t.outcome =
        t.attempts.some((a) => !successful(a)) || sent.some((d) => d.kind === 'retry')
          ? 'rescued'
          : 'success';
    }
  }
  return [...traces.values()].sort((a, b) => b.time - a.time);
}

export interface StationSummary {
  site: UpstreamItem;
  attempts: AttemptItem[];
  skipped: number;
  failure: number;
  completed: number;
  rate: number | null;
  p95: number | null;
  affected: number;
  blocked: number;
  targets: number;
  available: number | null;
  reason: string;
  latestPrice?: number | null;
  latestPriceSource?: string | null;
  status: 'disabled' | 'blocked' | 'degraded' | 'healthy' | 'unknown' | 'half_open';
}

export function compareStations(
  sites: UpstreamItem[],
  routes: RoutingModelState[],
  attempts: AttemptItem[],
  decisions: DispatchLogItem[],
  groupId: number | null,
  model: string,
  order: 'attention' | 'latency' | 'success'
) {
  const map = new Map<number, StationSummary>();
  // 监控接口返回全部原始模型。禁用项和仅别名模式下未公开的模型不参与站点健康汇总。
  const visible = new Map<number, Set<string>>();
  for (const site of sites) {
    if (groupId != null && !site.group_ids.includes(groupId)) continue;
    const aliases = site.options?.aliases ?? {};
    const disabled = new Set(site.options?.disabled_models ?? []);
    const mapped = new Set(Object.values(aliases));
    const actual = Object.hasOwn(aliases, model) ? aliases[model] : site.options?.aliases_only ? null : model;
    if (model && (!actual || !site.models.includes(actual))) continue;
    const targets = new Set(
      site.models.filter((raw) => {
        if (disabled.has(raw)) return false;
        if (model) return raw === actual;
        return mapped.has(raw) || (!site.options?.aliases_only && !Object.hasOwn(aliases, raw));
      })
    );
    visible.set(site.id, targets);
    const inactive = !site.enabled || (site.models.length > 0 && targets.size === 0);
    map.set(site.id, {
      site,
      attempts: [],
      skipped: 0,
      completed: 0,
      failure: 0,
      rate: null,
      p95: null,
      affected: 0,
      blocked: 0,
      targets: 0,
      available: null,
      reason: inactive ? 'disabled' : '',
      status: inactive ? 'disabled' : 'unknown',
    });
  }
  const matches = (group: number | undefined, external: string | undefined) =>
    (groupId == null || groupId === group) && (!model || model === external);
  for (const a of attempts) {
    if (matches(a.group_id, a.model)) map.get(a.upstream_id)?.attempts.push(a);
  }
  for (const d of decisions) {
    if (!matches(d.group_id, d.model) || d.kind !== 'skipped') continue;
    const r = map.get(d.upstream_id);
    if (r) r.skipped++;
  }
  for (const target of routes) {
    const r = map.get(target.upstream_id);
    if (!r || !r.site.enabled || (groupId != null && groupId !== target.group_id)) continue;
    if (!visible.get(target.upstream_id)?.has(target.model)) continue;
    r.targets++;
    if (target.available_credentials != null)
      r.available = Math.min(r.available ?? Infinity, target.available_credentials);
    const h = target.health;
    if (target.blocked_reason || h.state === 'open' || h.busy) {
      r.blocked++;
      r.affected++;
      r.reason = target.blocked_reason || h.reason || h.state;
    } else if (
      h.state === 'degraded' ||
      h.state === 'half_open' ||
      target.credentials?.some((k) => k.blocked_reason)
    ) {
      r.affected++;
      r.reason ||= target.credentials?.find((k) => k.blocked_reason)?.blocked_reason || h.reason || h.state;
      if (h.state === 'half_open') r.status = 'half_open';
    } else if (h.state === 'healthy' && r.status === 'unknown') r.status = 'healthy';
  }
  const list = [...map.values()];
  for (const row of list) {
    if (row.site.enabled && row.affected) {
      if (row.blocked === row.targets) row.status = 'blocked';
      else if (row.status !== 'half_open' || row.affected > 1) row.status = 'degraded';
    }
    row.attempts.sort((a, b) => b.id - a.id);
    const completed = row.attempts.filter((a) => a.reason !== 'cancelled');
    const successfulTimes = completed
      .filter(successful)
      .map((a) => a.elapsed_ms)
      .sort((a, b) => a - b);
    row.failure = completed.length - successfulTimes.length;
    row.completed = completed.length;
    row.rate = completed.length ? successfulTimes.length / completed.length : null;
    row.p95 = successfulTimes.length ? successfulTimes[Math.ceil(successfulTimes.length * 0.95) - 1] : null;
    const last = row.attempts.find(successful);
    row.latestPrice = last?.multiplier;
    row.latestPriceSource = last?.price_source;
  }
  const priority = { blocked: 0, degraded: 1, half_open: 2, healthy: 3, unknown: 4, disabled: 5 };
  return list.sort((a, b) => {
    if (order === 'latency') {
      const diff = (a.p95 ?? Infinity) - (b.p95 ?? Infinity);
      if (diff) return diff;
    }
    if (order === 'success') {
      const diff = (b.rate ?? -1) - (a.rate ?? -1);
      if (diff) return diff;
    }
    return (
      priority[a.status] - priority[b.status] ||
      b.failure - a.failure ||
      a.site.priority - b.site.priority ||
      a.site.id - b.site.id
    );
  });
}

export function traceTimeline(trace: Trace) {
  const attempts = [...trace.attempts];
  const events: { decision?: DispatchLogItem; attempt?: AttemptItem }[] = [];
  for (const d of trace.decisions) {
    const sent = d.kind === 'selected' || d.kind === 'retry';
    const index = sent ? attempts.findIndex((a) => a.upstream_id === d.upstream_id) : -1;
    const attempt = index < 0 ? undefined : attempts.splice(index, 1)[0];
    events.push({ decision: d, attempt });
  }
  for (const a of attempts) events.push({ attempt: a });
  return events;
}
