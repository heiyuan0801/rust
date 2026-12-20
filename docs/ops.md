# 账号与运维

所有管理路径都相对于 `/admin/ops`，使用管理员 Bearer 凭据。时间均为 Unix 秒，按 UTC+8 统计自然日。除 OAuth 浏览器回调外没有公开运维接口。请求体使用 JSON。列表返回 `{"data":[...]}`，普通操作返回 `{"ok":true}` 或下表字段。除标记已读外，变更和手动外发均须传 `confirm:true`。界面应展示目的站点、操作影响、自动任务范围并经用户确认。输入的密钥、密码、授权码、完整回调 URL 不应进入前端日志、持久存储、页面地址或错误文案。

## 面板账号

| 请求 | 参数或返回 |
| --- | --- |
| GET /accounts | 每项含 id, upstream_id, base_url, provider, label, user_id, verified_user_id, enabled, auto_sync, auto_checkin, auto_notice, credential_id, expires_at, last_sync, last_notice, last_refresh, last_error, balance, currency, created_at, imported_count。可空字段以 null 表示未知 |
| POST /accounts | {upstream_id,base_url,provider,label,access_token,user_id?,enabled?,auto_sync?,auto_checkin?,auto_notice?,confirm} 返回 {id}。provider 为 newapi、oneapi、sub2api。New API 需要账号 ID 时填 user_id。启用和自动任务默认关闭 |
| PATCH /accounts/{id} | {base_url,enabled?,auto_sync?,auto_checkin?,auto_notice?,access_token?,confirm} 更换面板令牌或启停任务。OAuth 账号只能修改 enabled |
| DELETE /accounts/{id} | {confirm} 移除账号、关联记录和授权信息。已导入密钥独立保留，若要停止转发需在凭据池另行停用 |
| POST /accounts/{id}/sync | {base_url,confirm} 读取余额和授权账号的活动令牌，自动将新 Key 加入该站凭据池、轮换已变更的 Key。返回 {added,rotated,skipped,balance,currency}。不会删除或重新启用手工禁用的密钥 |
| GET /accounts/{id}/tokens | 最近一次成功同步的令牌清单，每项含 remote_id、credential_id、status、expires_at、updated_at。status 为 active、inactive、masked、not_seen，不返回上游令牌原文。credential_id 仅表示该账号导入且仍关联的本地凭据 |
| POST /accounts/{id}/checkin | {base_url,confirm} 当日签到，返回 {day,status,reward,unit}。status 为 success、already、failed 或 pending，重复调用返回当日记录。Sub2API 不支持 |
| GET /checkins | 最近 200 条，每项含 account_id,day,status,reward,unit,created_at。不同站点不同单位分别统计 |
| POST /accounts/{id}/notices | {base_url,confirm} 同步公告，返回 {added} |
| GET /notices | 最近 200 条，每项含 id,account_id,content,created_at,read_at。仅作纯文本展示，不渲染 HTML |
| POST /notices/{id}/read | 标记已读，空请求体 |
| POST /newapi/verify | {upstream_id,base_url,credential_id?,access_token,user_id?,token_id?,confirm} 仅在此次请求使用面板令牌。主密钥 credential_id 为 0，其他为池内 ID。有消费记录时优先用日志的 token ID。返回 {group_name,effective_ratio,source,token_id}，自动分组报价为空，不影响调度 |

base_url 须与上游详情中的完整 HTTPS 地址完全相同。账号只向授权站点的固定路径发送请求，不跟随重定向。auto_sync 每 15 分钟同步，auto_notice 每 30 分钟查公告，auto_checkin 每自然日提交一次。每次读取最多 5 页、每页最多 100 条，跳过重复、失效、掩码和池容量上限以外的 Key。新导入的凭据直接参与上游转发。仅账号自己导入、内容未被本地手动修改的 Key 支持自动轮换，手动删除后不会自动重新添加。按上游条目分别写入，部分项失败可重新同步。已有 Key 如被上游撤销，应在池中停用。not_seen 表示本次列表未出现，不能直接判定已撤销。对于仅展示掩码的站点，网关不会尝试还原密钥。费用单位为 Sub2API 美元或面板原始 QUOTA。未知余额和奖励均保留为空。

## OAuth

| 请求 | 参数或返回 |
| --- | --- |
| POST /oauth/start | {provider,upstream_id,base_url,label,client_id,client_secret?,authorize_url,token_url,redirect_uri,scope?,client_auth?,access_type?,prompt?,confirm} 返回 {authorization_url,state,expires_at}，在新窗口打开授权链接 |
| POST /oauth/complete | {state,code,confirm} 手动提交本次授权产生的 state 和 code，返回 {id,credential_id} |
| POST /accounts/{id}/refresh | {base_url,confirm} 手动刷新 OAuth 凭据 |
| GET /oauth/status | 返回 {data:[{id,provider,upstream_id,label,enabled,expires_at,last_refresh,last_error,credential_id}],pending:[{provider,label,upstream_id,expires_at}]} |

provider 可为 codex、claude、gemini_cli、antigravity。需自行注册允许标准授权码和 S256 PKCE 的客户端，提供可信的 HTTPS 授权与交换端点，并在客户端登记回环回调地址，例如 `http://127.0.0.1:8091/oauth/callback`。client_auth 默认 body，支持 basic。可指定 access_type 为 offline 或 online，prompt 为 consent、select_account 或 login。浏览器直达网关根路径 `GET /oauth/callback` 后自动完成，无需将页面地址发给他人。仅在已核实接收访问令牌的上游与该授权对应后连接。授权有效期 10 分钟，一次使用。连接成功后，访问令牌写入该站凭据池，启用的账号在过期前 5 分钟自动刷新。没有刷新令牌或已撤销时需重新授权。此处是标准 OAuth 连接能力，未内置第三方私有客户端凭据，未验证各供应商专属登录、配额和推理协议。

## 通知与备份

| 请求 | 参数或返回 |
| --- | --- |
| GET /channels | 每项含 id,kind,label,enabled,auto_upload,last_at,last_status,created_at，不回显凭据或目标 URL |
| POST /channels | {kind,label,enabled?,auto_upload?,settings,confirm} 返回 {id}。kind 为 webhook、telegram、email、webdav。默认停用 |
| PATCH /channels/{id} | {enabled,auto_upload?,confirm} 启停。WebDAV 必须同时传 enabled 和 auto_upload 为 true 才开启每日备份，省略 auto_upload 将关闭自动上传。更改目标需重新创建 |
| DELETE /channels/{id} | {confirm} 删除通道与投递状态 |
| POST /channels/{id}/test | {confirm} 向通知通道发一次测试消息，WebDAV 使用手动上传 |
| GET /events | 最近 200 条 {id,kind,site_id,account_id,message,created_at,sent,failed} |
| GET /summary | 当前自然日 {day,requests,success,failed,total_tokens,cost_nanos,revenue_nanos,accounts,checkins,checkin_failed,rewards}。rewards 为 [{upstream_id,unit,amount}] |
| POST /backup/export | {confirm} 返回加密配置文件 {format,archive}，需另存 master.key |
| POST /backup/import | {format,archive,confirm} 恢复到使用相同 master.key 的空配置库，仅支持同结构版本。已有配置不会被覆盖 |
| POST /backup/download | {url,username,password,confirm} 单次下载并校验 WebDAV 档案，返回 {format,archive}，不保存远程凭据。适合空库恢复 |
| POST /channels/{id}/backup | {confirm} 立即向已启用的 WebDAV 地址 PUT 加密配置，覆盖该文件 |
| POST /channels/{id}/download | {confirm} 从已启用的 WebDAV 下载并校验配置，返回 {format,archive}，不自动恢复 |

settings 按通道类型分别填写。Webhook 为 `{url,bearer?}`，只向可信 HTTPS 地址 POST 事件。Telegram 为 `{bot_token,chat_id}`。邮件为 `{host,port,username,password,from,to}`，端口 587 使用 STARTTLS，其他端口使用隐式 TLS（建议 465）。WebDAV 为 `{url,username,password}`，url 是已有父目录下的 HTTPS 文件地址。仅启用通道允许手动传输。单独打开 auto_upload 后每日上传一次，首次可能立即执行，上传会覆盖目标文件。

## 统计和告警

网关每天汇总前一天的逻辑请求、用量、金额、签到结果。GET /summary 展示今天的数据。金额为 10⁻⁹ 计价单位，未定价时返回 null，部分定价时只汇总有价格的请求。签到奖励按站点与单位分别相加，无法确认数额时保留为空。时区为 UTC+8。上游凭据或同单位账号余额不高于保留额度时记低额事件，另记录计费查询失败、凭据失效、账号同步失败、签到失败和备份失败。熔断或五分钟内至少三次 5xx 会记站点故障。余额告警按下文的状态变化触发，账号同步错误按小时合并，站点故障按 15 分钟合并，保留 90 天。已启用的通知通道接收新事件及持续中的低余额提醒，失败后至少隔五分钟重试，最多尝试三次。通知只含网关生成的统计和事件说明，不包含远程响应、公告正文或凭据。

## 管理员余额提醒

在[通知通道](http://127.0.0.1:5174/backup#channels)选择 Telegram 或管理员邮箱。Telegram 要填 Bot Token 和管理员的 Chat ID。邮件支持 SMTP，465 使用隐式 TLS，587 使用强制 STARTTLS。目标凭据加密保存。新增默认停用，启用并确认后可以单独发送测试消息。勾选「仅余额告警与恢复」后不投递日报与其他故障，API 参数为 balance_only。原有通道保持原订阅。

上游须配置 Sub2API 或 New API 余额同步。主密钥、额外密钥和有余额的托管面板账号分别跟踪。上游正常约每 5 分钟同步一次，后台每分钟检查缓存。真实投递还受服务响应和队列影响。余额不高于保留额时提醒一次，进一步降至 0 或负数时再次提醒。默认保留额为 0，此时耗尽只通知一次。补足至高于保留额时发送恢复通知，重新触底会再次提醒。未知余额和查询失败不会被当成零或恢复。

每条告警包含本站填写的站名、编号、凭据序号、余额、单位和保留额。不要把密钥或私人信息写在站名中。故障状态保存在本地，重启不会重发同一条已成功投递的告警。新启用的目标可收到尚未恢复的余额告警。Webhook、Telegram 与邮箱共用投递队列，WebDAV 只接收备份。

## 恢复边界

1. 在原网关导出配置档案，单独安全保存原 master.key。档案用本机主密钥认证加密，上限 24 MiB。WebDAV 只接收加密文件。
2. 在全新的私有数据目录中放入原 master.key 并保持仅当前用户可读写，再启动同结构版本。管理员令牌由新目录生成。切勿替换已有数据库的主密钥。
3. 可从本地文件或 /backup/download 取得档案，确认恢复后提交 /backup/import。事务检查档案、库结构、外键与凭据绑定。错误密钥、损坏数据、已有配置或调用历史都会阻止恢复。
4. 配置包括组策略、模型、站点和传输设置、额外凭据池、下游 Key 哈希及其额度策略和累计计数、模型价格、工作区和成员角色、面板与 OAuth 账号、令牌映射和通知通道。未结算的预留费用保留，活跃并发计数清零。不包含请求、计费明细、调度日志、临时回调、远程资源句柄、签到和公告历史、管理员令牌。
5. 恢复后上游和附加凭据、下游 Key、工作区操作员、托管账号、通知通道均停用。定时探测、模型同步、账号同步、签到、公告轮询和自动上传均关闭。请先核对上游地址及报价策略，分别启用已复核的项目。原通道若无法确认接收方，删除后重新配置。
