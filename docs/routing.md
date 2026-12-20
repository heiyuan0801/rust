# 调度与上游计费

新增策略、逐密钥状态、全模型探测和网络设置见[多上游网关配置](gateway-v3.md)。

## 接入顺序

1. 在上游配置中选择 Sub2API 或 New API。网关用该站已有的上游 Key 查询余额和倍率，启用后会自动拉取第一份数据。没有这些接口的上游可关闭同步，手填采购倍率。
2. 设置保留额，单位与余额一致。Sub2API 返回美元，New API 使用站内额度。换平台时将保留额归零，按新单位重新填写。余额小于或等于保留额、密钥明确失效的上游会暂停转发和探测。后台仍会查余额，补足或恢复有效后解除限制。
3. 把可以相互替代的站加入同一个分组，设为相同优先级，选择最低成本优先。建议在[采购价](procurement.md)录入各站实际单价。只有无法算出金额而回退比较倍率时才假定统一基准价格。
4. 指定一个可用的探测模型及协议。开启分组的主动探测后，网关按间隔发起一次真实推理，可能产生费用。默认每个站每轮只检查指定模型，其他模型的健康由实际流量更新。共享上游的多个分组在同一轮到期时共用一次检查，结果分别计入对应分组。关闭定时探测时，转发失败仍能触发熔断，冷却后由下一次请求试探恢复。
5. 查看各模型状态、最近的探测和熔断记录。实际转发的各次尝试有相同的 request_id，并分别记录当时的策略、价格来源、倍率、结果和耗时。

## 选路和恢复规则

- 先按 Key 绑定的分组、模型、上游启用状态筛选，再排除余额不足、密钥失效、熔断冷却中或已在半开试探的目标。模型目录反映授权范围，临时故障不会删除目录。没有获准的模型返回 404，候选全部暂不可用返回 503。
- 优先级数字越小越先。同一优先级内，priority 轮询，lowest_cost 优先尝试预计采购总额较低的站，其次比较有效倍率，同价轮询，未知排在有报价的站之后。默认最多尝试三个候选，开始向客户端输出后停止切换。客户端参数错误和主动取消不计入故障。
- 采购倍率手动值大于 0 时优先采用。填 0 表示自动判断。自动模式只使用用量或账单接口明确返回的当前 Key 有效倍率，包括明确的零倍率。单独的分组倍率、历史消费和公开报价只供参考。查询失败或报价满 10 分钟后停止用它比价，保留上次读数及时间。此前已知的余额不足或凭据失效不会因网络错误解除。
- 每个分组、上游、模型独立计数。达到失败阈值后熔断，冷却期结束进入半开，同一时刻只放行一次试探。连续成功达到恢复阈值即恢复，试探失败重新冷却。限流和上游鉴权错误分别固定冷却 20 和 60 秒，关闭常规熔断时仍生效。手动重置清除该目标的健康状态，余额保护继续生效。
- 余额、策略、探测计划和历史存入 SQLite。熔断状态与连续计数保存在进程内，重启后从未检测开始。健康状态最多跟踪 4096 个目标。满载时优先淘汰未占用且已到期的目标。审计采用有界异步队列，查询有短暂延迟，过载可能丢弃日志。

## 管理 API

统一使用管理员 Bearer 令牌。时间均为 Unix 秒。更新配置时应携带读到的版本，409 时重新读取，避免覆盖他人的更改。

### 分组策略

GET `/admin/groups` 的 data 项包含 policy 和 policy_revision。PUT `/admin/groups/{id}/policy?revision=N` 整体替换策略，返回 `{policy,policy_revision}`。默认值如下。

```json
{
  "strategy": "priority",
  "breaker_enabled": true,
  "failure_threshold": 3,
  "cooldown_seconds": 60,
  "recovery_threshold": 1,
  "probe_enabled": false,
  "probe_interval_minutes": 5
}
```

基础策略为 priority 和 lowest_cost。其他选项见多上游网关配置。连续失败 1–50 次，冷却 10–86400 秒，连续成功 1–10 次，探测间隔 1–1440 分钟。新建组后重新获取分组列表。

### 上游与同步

POST `/admin/upstreams`、PATCH `/admin/upstreams/{id}` 新增以下可选字段。编辑传 revision，更新地址需重填 Key。更换凭据或平台后，旧报价立即失效。后台查询不会修改编辑版本。

| 字段 | 含义 |
| --- | --- |
| billing_provider | none、sub2api 或 newapi。默认 none |
| reserve | 保留额，0 到 10¹⁵，默认 0 |
| manual_multiplier | 手填采购倍率，0 到 10⁹，默认 0 表示自动 |
| probe_model | 模型 ID，空字符串使用站内排序后的第一个模型。指定模型同步后消失时暂停定时探测，需重新选择 |
| probe_endpoint | chat 或 responses，默认 chat |

上游列表及单项返回这些字段和只读 billing。POST `/admin/upstreams/{id}/billing` 触发一次只读查询，返回 `{billing}`。上游查询失败仍返回 200 和 billing.error。前端应检查 error，并区分历史值和最新结果。自动同步周期为 5 分钟。禁用站点停止自动同步和转发。

| billing 字段 | 含义 |
| --- | --- |
| balance、currency | 余额数字或 null，USD、QUOTA 或空字符串。未知或不限额不能当作零 |
| group_name、group_ratio、effective_ratio | 上游 Key 分组、分组倍率、当前有效倍率，可能为 null |
| source | billing、usage、log、pricing、pricing_log 或空字符串 |
| multiplier、price_source | 调度所用倍率或 null，来源 manual、effective 或 unknown |
| checked_at、attempted_at、error、stale | 最近成功时间、最近尝试时间、固定错误码，前三项可为 null。stale 为是否过期 |
| status | disabled、pending、ok、stale、error、low_balance 或 invalid_credentials |
| blocked_reason | low_balance、invalid_credentials 或 null |

Sub2API 查询 /v1/usage 和 /v1/sub2api/billing?include=group。New API 查询 /api/usage/token/，必要时读取 /api/log/token 或匿名 /api/pricing。New API 同时给出 Key 限额和钱包余额时，取两者可用额度的较小值。原始账单和消费日志不回传。

### 健康与记录

GET `/admin/routing` 支持可选参数 group_id，返回 data、events 和 server_time。

- data 每行包含 group_id、upstream_id、model、probe_model（布尔值，是否为定时目标）、last_probe_at（可空）、blocked_reason（disabled、low_balance、invalid_credentials、open、half_open_busy 或 null）、health。
- health 包含 state（unknown、healthy、degraded、open、half_open）、failures、successes、last_checked_at、retry_at、latency_ms、reason、busy。时间可为空。unknown 代表尚未有有效请求结果。
- events 按时间倒序最多 100 行，每行包含 id、group_id、upstream_id、model、created_at、kind（manual_probe、probe、opened、recovered、reset）、reason、latency_ms。GET `/admin/requests` 的每次请求尝试还包含 strategy、multiplier 和 price_source。旧记录的倍率为 null。

POST `/admin/groups/{id}/probe` 与 POST `/admin/groups/{id}/reset` 传 `{"upstream_id":1,"model":"example"}`。探测是真实调用，需在界面向操作者提示费用。使用固定短输入，限制输出 16 token，超时 15 秒，返回 `{ok,reason,latency_ms}`。失败时检查 ok，冷却或余额受限时拒绝探测。重置返回 `{"ok":true}`。
