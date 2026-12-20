# 下游限额、计量和模型价格

逐站采购价和真实成本结算见[采购与图片调度](procurement.md)。以下管理接口都使用管理员 Bearer 令牌。所有时间为 Unix 秒，金额为美元。历史请求使用授权时的模型名和价格，后续改价不会重算。

## Key 策略

- `GET /admin/key-policies` 返回 `{data:[KeyPolicyView]}`。单条 `GET /admin/keys/{id}/policy` 直接返回 KeyPolicyView。它包含 `key_id, policy, revision, used_requests, used_cost, held_cost, active, reset_at`。used_cost 为已确认的销售额，held_cost 为在途和待核实的预留，reset_at 可空。
- `PUT /admin/keys/{id}/policy?revision=N` 整体替换 policy，直接传下方对象，返回 KeyPolicyView。revision 可选，冲突返回 409。缺省字段恢复默认值。
- `POST /admin/keys/{id}/reset-usage` 清零累计请求、销售额及已中断或无法结算的预留，不删历史或重置滚动速率。仍有在途请求返回 409。
- `POST /admin/keys/batch` 接收 `{"ids":[1,2],"action":"reset_usage"}`，支持 enable、disable、delete、reset_usage、set_policy（还需传完整 policy）、set_group（还需 group_id）。最多 500 把，任一失败整批回滚。成功返回 `{ok:true,changed:2}`。

```json
{
  "description":"","tags":[],"expires_at":null,
  "max_requests":null,"max_cost":null,"rpm":null,"tpm":null,"max_concurrency":null,
  "allowed_models":[],"allowed_upstreams":[],"excluded_upstreams":[],
  "upstream_weights":{},"sale_multiplier":1
}
```

null 表示不限。累计次数和金额允许设为 0 来停用消费。rpm、tpm、max_concurrency 如设置必须是正整数。allowed_models 为空时允许组内全部模型，非空时任一模式命中即可。支持精确名、`gpt-*`、`?`、`re:^claude-.*$`。allowed_upstreams 和 excluded_upstreams 使用上游 ID，排除优先。upstream_weights 例如 `{"3":1.5}`。这些条件只能缩小已有的分组授权。sale_multiplier 是销售倍率，和价格表倍率相乘。

## 价格和模型市场

- `GET /admin/prices` 返回 `{data:[Price]}`。用 `PUT /admin/prices` 整体新增或替换，直接传下方对象，返回 Price。用 `DELETE /admin/prices?model=...` 删除。
- `GET /admin/marketplace` 返回 `{data:[{model,price,upstreams:[{id,name,enabled,multiplier,price_source}]}]}`，price 和 multiplier 均可能为 null。有报价但暂时无上游的模型也保留。

```json
{"model":"example","input":2,"output":8,"cache_read":0.5,"cache_write":2.5,"per_request":0,"sale_multiplier":1}
```

input、output、cache_read、cache_write 都按每百万 token 的单价填写。per_request 是每次请求固定费用。缓存价省略时沿用输入价。只有明确配置的零价代表免费。固定计次模型仅需设置 model 和 per_request。采购额使用转发最终上游的有效采购倍率，销售额使用模型和 Key 的组合销售倍率。毛利仅汇总两项都已知的请求。

## 用量查询

- `GET /admin/usage?by=day` 支持 day、hour、model、upstream、key、group。返回 `{data:[Usage],total:Usage,from,to}`。Usage 包含 `bucket,requests,successes,failures,active,resource_requests,missing_usage,unpriced,unknown_cost,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,total_tokens,cost,revenue,profit,priced_requests`。bucket 是 UTC 日期或小时、模型名、数字 ID 的字符串，未知上游为 unknown。金额为已知部分之和，无已知项时为 null。按 priced_requests 查看可算毛利的样本数。
- `GET /admin/usage/requests` 返回 `{data:[...]}`，按 id 倒序，支持 `before`、`limit`（默认 50，最多 200）、`request_id` 和公共过滤参数。每行含 id、request_id、key_id、group_id、upstream_id、model、created_at、finished_at、status、state、billable、price、purchase_multiplier、sale_multiplier、cost、revenue、profit、held_cost 和各项 token 数。
- 公共参数为 `from` 含起始秒、`to` 不含结束秒、`key_id`、`group_id`、`upstream_id`、`model`。默认最近 30 天。可显式传 from=0 查询全部历史。

## 计量和限额的实际行为

一次授权对应一个 request_id。准入与扣减在同一笔 SQLite 写事务内完成。系统在开始转发时占一次请求和一个并发名额，切站重试沿用这笔记录。被权限或限额拦截的请求不会写入账单。开始转发后的错误、取消也消耗一次请求。RPM 和 TPM 使用按准入时间计算的最近 60 秒窗口。过期或限额 Key 如访问不允许的模型，可能在进入计量前就被路由拒绝。

- 文件传输、读取状态、取消和删除等资源操作仍计入请求数、RPM 及并发，单列为 resource_requests。明细中的 billable 为 false，不重复收取按次费用或计入旧响应里的历史用量，也不占 TPM 和金额预算。
- 有金额上限的 Key 发起推理时必须使用已定价的对外模型。可将所有单价显式设为 0 表示免费。每次按「累计已确认销售额 + 当前预留 + 本次估算」做准入检查。超过预算、次数、速率或并发返回 429，过期或预算要求定价但模型无价返回 403。
- 设置金额上限或 TPM 后，系统用转发前 JSON 的字节数和上传文件大小预估输入。输出采用请求声明的 token 上限，未指定时预留 4096，多个候选会乘以份数。输入按输入、缓存读和缓存写中最高的价格预留。按次模型可直接核算固定费用。
- 预算预留是估算。上游隐藏提示、工具调用、多轮上下文、图片和音视频都可能使实际 token 数高于估算。网关收到用量后按实际用量结算，单次调用可能超出剩余额度，后续请求会被拦截。建议给生成请求设置明确的最大输出 token 数。
- 非缓存输入、输出、缓存读、缓存写各计一次。OpenAI 已包含在输入中的缓存会先扣出，Claude 的独立缓存直接分项，Gemini 的思考 token 计入输出。流式末帧使用累计快照，重复帧不会重复加总。仅有 total_tokens 又无法确定输入、输出拆分时，保留总量，按 token 计费的金额仍为空。
- 每项单价按百万分之一美元的精度计算。每笔采购额、销售额分别四舍五入到十亿分之一美元后存整数。采购额使用本次选中的上游凭据倍率。市场中的倍率展示站点主凭据的参考值，辅助凭据可以有独立报价。可用 actual_model 区分对外别名和上游真实模型。
- 状态包括 active、completed、failed、cancelled、interrupted。完成或中断会释放并发名额。上游没有返回用量的按 token 计费请求不会被当作零元，缺少采购倍率时也不会推算毛利。未收到响应即失败或取消会释放估算额。已开始输出但无法结算，或本机重启导致请求中断时，已有金额预留继续计入 held_cost，避免反复漏扣。重启时会将残留 active 标为 interrupted。
- 重置前请核实仍有 held_cost 的历史请求。重置会清零该 Key 的累计用量和预留，保留请求记录、价格快照、历史金额和最近 60 秒的速率记录。删除 Key 也会保留账单中的原始 ID。计量表不保存提示词、回答和任何密钥原文。账单记录独立于按次尝试日志。可按[账单归档](archive.md)生成加密快照，原账单持续保留。

## 逐笔核对预留

`GET /admin/usage/requests?pending=true&from=0` 只列出仍有预留且已经结束的逻辑请求。核对上游账单后，可以用 `POST /admin/usage/requests/{id}/reconcile` 处理单笔，路径使用数字 id。

- 确认未收费时发送 `{"action":"release"}`。释放该笔预留，金额仍为空。
- 确认真实用量时发送 `{"action":"record_usage","input_tokens":10,"output_tokens":5,"cache_read_tokens":10,"cache_write_tokens":0}`。输入数量必须不含缓存，两个缓存字段默认 0。网关按原价和原倍率结算，补计销售额，即使核实后的金额超过限额也会如实记账。原采购倍率未知时采购额与毛利仍为空。

接口返回 `{ok:true,resolution,resolved_at,revenue}`。resolution 为 released 或 recorded，原请求状态保持不变。重复处理、在途请求、已重置或已删除 Key 返回 409。此接口仅处理待核实的预留，不改动已结算账单。

## 回归覆盖

单元测试使用临时目录和 SQLite，覆盖 12 个并发请求争用末笔预算、流式重复帧、缓存口径、正则与通配符、额度重置回滚、取消和重启。集成测试 [meter_smoke.py](../tests/meter_smoke.py) 只连接两个回环模拟上游，检查模型别名、首站故障切换、流式输出期间的预留、最终销售额及毛利。可在项目根目录运行 `cargo test --offline --locked --lib meter` 和 `cargo test --offline --locked --test meter_smoke`。
