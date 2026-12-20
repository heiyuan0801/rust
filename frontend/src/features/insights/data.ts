// 职责: 定义统计维度、故障分类和金额汇总，明确区分无样本、缺失报价与零金额。
// 关联文件:
//   src/insights.rs
//   frontend/src/pages/statistics-page.tsx
//   frontend/src/pages/procurement-page.tsx
//   frontend/src/locales/en.json
//   frontend/src/locales/zh.json
// 注意事项:
//   成本、售价和毛利分别从数据库聚合值累加，禁止把零报价当成未知或用不同样本的总金额相减。
export interface Metrics {
  attempts: number;
  success: number;
  ttft_samples: number;
  tps_samples: number;
  ttft_p50: number | null;
  ttft_p95: number | null;
  tps_p50: number | null;
  tps_p95: number | null;
  elapsed_p95: number | null;
}
export interface Bucket {
  bucket: number;
  requests: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  tokens: number;
  images: number;
  known_cost: number;
  priced: number;
  cost_nanos: number | null;
  revenue_nanos: number | null;
  profit_nanos: number | null;
}
export interface Failure {
  request_id: string;
  at: number;
  model: string;
  upstream_id: number;
  group_id: number;
  status: number;
  reason: string;
  category: string;
  recovered: boolean;
  elapsed_ms: number;
  workload: string;
  final_state: string | null;
}
export interface Report {
  start: number;
  end: number;
  step: number;
  buckets: Bucket[];
  metrics: Metrics;
  capped: boolean;
  rescued: number;
  causes: Record<string, number>;
  errors: Failure[];
  skipped: [string, number][];
  sites: { id: number; metrics: Metrics }[];
  models: { name: string; metrics: Metrics }[];
}
export function totals(rows: Bucket[]) {
  const sum = (k: keyof Bucket) => rows.reduce((v, row) => v + (row[k] ?? 0), 0);
  const money = (k: keyof Bucket) => (rows.some((row) => row[k] != null) ? sum(k) : null);
  return {
    requests: sum('requests'),
    succeeded: sum('succeeded'),
    failed: sum('failed'),
    cancelled: sum('cancelled'),
    images: sum('images'),
    tokens: sum('tokens'),
    priced: sum('priced'),
    known: sum('known_cost'),
    cost: money('cost_nanos'),
    revenue: money('revenue_nanos'),
    profit: money('profit_nanos'),
  };
}
export function series(report: Report) {
  const rows = new Map(report.buckets.map((r) => [r.bucket, r]));
  const n = Math.ceil((report.end - report.start + 1) / report.step);
  return Array.from({ length: n }, (_, i) => {
    const row = rows.get(i);
    const date = new Date((report.start + i * report.step) * 1000);
    const stamp = date.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return {
      label: report.step >= 86400 ? stamp.slice(0, 5) : report.step >= 21600 ? stamp : stamp.slice(-5),
      succeeded: row?.succeeded ?? 0,
      failed: row?.failed ?? 0,
      tokens: row?.tokens ?? 0,
      images: row?.images ?? 0,
    };
  });
}
export const usd = (n?: number | null) =>
  n == null
    ? '—'
    : (n < 0 ? '−' : '') +
      '$' +
      (Math.abs(n) / 1e9).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 9 });
export const ms = (n?: number | null) =>
  n == null ? '—' : n < 1000 ? n + ' ms' : (n / 1000).toFixed(2) + ' s';
export const speed = (n?: number | null) =>
  n == null ? '—' : n.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' tok/s';
export const percentage = (n: number, d: number) => (d > 0 ? ((100 * n) / d).toFixed(1) + '%' : '—');
export const sources: Record<string, string> = {
  site_final: '站点成交价',
  site_scaled: '站点基价 × 倍率',
  catalog: '模型基价 × 倍率',
  multiplier: '仅倍率',
  unknown: '无报价',
};
export const causes: Record<string, [string, string]> = {
  balance: ['余额不足', '核对站点余额、凭据额度和保留额，充值后同步余额。'],
  capacity: ['限流或排队', '检查上游限流、站点的并发名额和等待超时。'],
  circuit: ['熔断冷却', '查看分组内该模型的健康记录和下次试探时间。'],
  authentication: ['上游鉴权', '核对站点协议、凭据是否被撤销及模型授权。'],
  timeout: ['响应超时', '比较同模型的首字延迟和完整耗时，检查上游排队或长流中断。'],
  connection: ['网络连接', '检查站点地址、证书、代理和镜像连通性。'],
  response: ['返回格式或断流', '检查模型协议和流终止事件。已输出内容时不会重放请求。'],
  parameters: ['请求参数', '核对模型能力、请求格式及工具参数。'],
  upstream: ['上游服务异常', '对比同模型在其他站点的结果，检查是否已切换到备用站。'],
  other: ['其他异常', '按请求 ID 查看转发记录和选路原因。'],
};
