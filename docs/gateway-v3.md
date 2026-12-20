# 多上游网关配置

本文中的管理路径均以 `/admin` 为前缀。管理员使用本机管理员令牌。时间为 Unix 秒。前端展示密钥提示时仅用 key_hint，不保留一次性凭据。其余接口详见[计量与模型市场](meter.md)、[自动运维](ops.md)、[协议兼容](protocols.md)和[基础调度](routing.md)。

## 分组策略

GET `/groups` 读取策略。PUT `/groups/{id}/policy?revision=N` 整体替换。保留所有原字段，新增字段省略代表默认值，读取时默认值可能不返回。

```json
{
  "strategy":"lowest_cost",
  "breaker_enabled":true, "failure_threshold":3, "cooldown_seconds":60, "recovery_threshold":1,
  "probe_enabled":false, "probe_interval_minutes":5, "probe_all_models":false,
  "max_attempts":3, "same_site_retries":0, "retry_delay_ms":0, "sticky_seconds":0, "queue_ms":0
}
```

| strategy | 选路 |
| --- | --- |
| priority | 同级轮询 |
| lowest_cost | 同档按预计采购金额升序，无法定价时按倍率回退，详见[采购调度](procurement.md) |
| weighted | 按站点权重与下游 Key 指定权重乘积加权随机 |
| adaptive | 结合近期失败、耗时、活动请求量、倍率与权重 |
| stable_first | 优先低故障、低延迟渠道 |
| failover | 权重高的为主，同权重按站点 ID |
| inherit | 使用 GET、PUT `/dispatch/default` 的全局策略，传和返回 `{"strategy":"priority"}`，不能再选 inherit |

首先遵守分组、Key 和模型权限。优先级数字越小越早。同级优先空闲和健康的候选，最近一个冷却窗口内失败的候选降权，冷却中和半开占用的直接跳过。只有明确开启会话固定才在同档健康候选中优先复用成功的上游和 Key。会话来自 x-session-id、session_id 等请求头或用户字段，仅缓存摘要。

max_attempts 为实际总尝试次数上限 1–12，包括不同站、镜像、不同 Key、重试。same_site_retries 为额外重试轮数 0–3，优先尝试其他可用候选。retry_delay_ms 为相邻尝试等待 0–5000 毫秒。sticky_seconds 为固定会话 0–86400 秒。queue_ms 为每站并发槽等待上限 0–30000 毫秒。0 表示关闭相应选项。已开始输出的流不重放。文件创建等有副作用的操作限制自动重试。

主动探测和全模型探测均默认关闭。probe_all_models 开启后，组内所有可用模型每个都可能产生付费调用，新同步的模型也包括在内。每轮每个站最多一个模型，每 5 秒扫描到期计划，站多或模型多时实际周期可能延长。同站同模型同轮到期的组共用一次请求。GET `/routing` 每项多 available_credentials 和 credentials，后者在多把密钥时列出各启用 Key 的 credential_id、health 和 blocked_reason。手动复位同时清该组站点模型的逐 Key 熔断状态。

## 选路解释

- POST `/dispatch/preview` 传 `{group_id,model,key_id?,workload?,input_tokens?,output_tokens?,units?}`。可指定下游 Key，省略时只看组内候选。只读预览不发推理请求，不消耗轮询游标。返回 `{data,skipped,max_attempts}`。实际选路还受请求会话、协议、资源归属、实时并发和 Key 预算约束，加权随机预览不保证下一次结果。
- GET `/dispatch/logs?group_id=&request_id=&limit=` 返回 `{data}`，参数可省略，最多 500 条。每项包含 request_id、group_id、upstream_id、credential_id、model、actual_model、strategy、kind、reason、multiplier、price_source、score、created_at。kind 为 selected、retry、skipped，预览候选为 candidate。reason 包含 recent_failure、session_affinity、credential_cooling、low_balance、circuit_open、concurrency_limit、queue_timeout、rate_limited、mirror、same_site_retry 等。排序分数只在相同策略与优先层内比较，越小越靠前。使用同一 request_id 关联 `/requests` 和 `/usage/requests`。审计队列有界，计量使用独立持久化记录。

## 上游接入、模型和网络

- POST `/upstreams/detect` 传 `{base_url}`，仅读公开站点元数据，不发送密钥。返回 `{base_url,billing_provider}`。未识别返回 none，允许手选。
- POST `/upstreams/import` 传 `{items:[...],preview:true,detect:true}`。1 至 100 条，items 使用现有新增上游 JSON，可填 api_key 或 api_keys 数组，最多 64 把，第一把为主 Key。检测仅在省略 billing_provider 时进行。默认新增停用，显式 enabled 可覆盖。preview=true 不入库，模型为空时会用上游密钥拉取目录。正式写入传 false。每项一个事务，响应 `{data:[{index,ok,result?,error?}]}`，index 从 0 开始。成功结果包含 models、billing_provider，正式导入还有 id。仅重试失败项，避免重复写入。
- GET `/upstreams` 及详情新增 options、primary_enabled、credential_count、model_sync_error。原 billing 和 key_hint 为主密钥的信息，不能把主密钥不足直接理解为整个池不可用。POST `/upstreams/refresh-models` 对启用站点拉取目录，返回 `{data:[{id,ok}]}`。单站同步继续使用 POST `/upstreams/{id}/sync`。
- GET `/upstreams/{id}/options` 返回 options、revision、has_proxy、header_names、model_attempted_at、model_sync_error、primary_enabled。PUT 同一路径传 `{revision,base_url,options,proxy?,headers?,confirm_mirrors?}`，返回同样格式。base_url 用服务端规范化后的完整值。更新会增加站点 revision。proxy、headers 省略保留，分别用空字符串和空对象清除。不返回代理地址、认证信息或请求头值。新建单站或批量导入也可带不含镜像的 options。

```json
{
  "protocol":"openai","weight":100,"concurrency":0,"rpm":0,
  "sync_minutes":0,"pattern":"","aliases":{},"aliases_only":false,
  "disabled_models":[],"mirrors":[],"probe_stream":false
}
```

protocol 为 openai、responses、anthropic、gemini，决定上游请求格式。openai 按当前入口兼容 Chat 和 Responses，responses 将对话请求转换为 Responses。weight 1–10000，concurrency 0–10000，rpm 0–1000000，0 为不限。sync_minutes 0–10080，0 为关闭定时发现。pattern 是同步时的正则筛选，失败或无匹配保留原目录。aliases 为外部名到上游真实模型的对象，例如 `{"assistant":"gpt-5-mini"}`。aliases_only 只暴露别名，disabled_models 按真实模型禁用。模型目录按站点维护，池内应使用模型权限兼容的凭据。probe_stream 为主动探测使用流式协议。

镜像地址 mirrors 最多 4 个，仅限同一供应商受信任的备用入口。保存新增镜像必须传 confirm_mirrors=true，明确同意将该站密钥与自定义头也发往这些目的地。限制 HTTPS 和回环 HTTP，禁止由 HTTPS 降级。proxy 支持 HTTP、HTTPS、SOCKS5、SOCKS5H。headers 为额外头的键值对象，禁止覆盖 Host、鉴权等保留头。代理与自定义头加密保存。更改站点地址前先移除额外 Key，更改时必须重填主 Key 并重设网络与映射配置。

## 多密钥池

- GET `/upstreams/{id}/credentials` 返回 `{data:[{id,label,key_hint,enabled,billing}]}`，主 Key 的 id 为 0。其他 ID 为正整数。每把 Key 分别同步余额与倍率，按模型独立冷却。同站多把等价 Key 轮换，不增加整个站的第一顺位概率。
- POST 同路径传 `{base_url,label,api_key,enabled?}`。PATCH `/upstreams/{id}/credentials/{cid}` 可更新 label、enabled、api_key。写入密钥需同时传上游当前完整 base_url。DELETE 同路径移除额外 Key。主 Key 在此处仅允许启停，更换用原上游编辑接口。刷新后重新读上游和凭据列表。
- POST `/upstreams/{id}/credentials/{cid}/billing` 单独查余额，返回 `{billing}`，查看 billing.error 判断同步结果。

## 项目、用户与在线测试

- GET `/session` 返回 `{name,role,group_ids,workspace_id?}`。admin 是本机管理员，group_ids 为 null。viewer 只读项目内的组、站点、Key、模型、请求、调度和健康。operator 在此基础上可启停下游 Key 及复位组内熔断。操作权限由服务端检查。管理员独占计量管理、账号托管、网络配置、导入导出及收费测试。项目通过关联组共享资源，多个项目加入同一组就会看到该组资源。
- GET `/access` 返回 `{workspaces:[{id,name,group_ids}],operators:[{id,name,role,workspace_id,enabled,created_at}]}`。POST `/workspaces` 传 `{name,group_ids}`，PUT `/workspaces/{id}` 整体更新，DELETE 同路径删除无用户的项目。POST `/operators` 传 `{workspace_id,name,role}`，仅 viewer 或 operator，成功 `{id,token}`，令牌只显示一次。PATCH `/operators/{id}` 传 `{enabled}`，DELETE 同路径撤销。
- POST `/playground/chat/completions`、`/playground/responses`、`/playground/messages`、`/playground/v1beta/models/{model}:generateContent`（或 streamGenerateContent）及 `/playground/images/{generations,edits,variations}` 除管理员 Bearer 令牌外，必须传请求头 `x-test-key-id` 为选中下游 Key 的数字 ID，`x-confirm-billing` 为 true。请求体及响应与相应推理入口一致，支持 SSE。会消耗所选 Key 的额度并可能产生真实费用。每次提交都应提示，不能自动发起。
