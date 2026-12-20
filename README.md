# PrismGate 网关

Rust 网关和 React 管理台使用独立的本地数据库和凭据。管理台用管理员令牌登录，客户端用绑定分组的下游 Key 调用模型。两种凭据不能互换。

## 功能与使用

- [站点采购价、独立图片池、运行统计和失败分析](docs/procurement.md)
- [首字延迟和输出速度](docs/timing.md)
- [账单归档与下载验证](docs/archive.md)
- [PostgreSQL 原生驱动与 SQLite 离线迁移](docs/postgres.md)

- [多站批量接入、凭据池、选路解释、项目和在线测试](docs/gateway-v3.md)
- [模型市场、用量、毛利和下游限额](docs/meter.md)
- [账号、OAuth、签到、通知和备份](docs/ops.md)
- [转发协议与兼容边界](docs/protocols.md)
- [图片生成、编辑、变体和 Gemini 转换](docs/images.md)
- [在线更新、签名发布和回退](docs/updates.md)
- [运行性能、压测复现与缓存说明](docs/performance.md)

## 生产构建与部署

### 单程序发布（前后端合一）

先构建 React 管理台，再编译 Rust Release 程序。编译时 `build.rs` 会自动把 `frontend/dist` 打包进二进制，启动后单端口同时提供 API 与完整管理台（也可通过 `PRISMGATE_WEB_DIR` 或兼容变量 `WG_WEB_DIR` 覆盖静态目录）。

```sh
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend build

# SQLite 正式版
cargo build --release --locked --bin prismgate

# PostgreSQL 正式版（可选）
cargo build --release --locked --features postgres --bin prismgate
```

常用运行环境变量（参考 `.env.example`，均向后兼容旧 `WG_*` 变量）：

- `PRISMGATE_HOST`：监听地址，默认 `127.0.0.1`；容器或反代部署可设为 `0.0.0.0`。
- `PRISMGATE_PORT`：监听端口，默认 `8091`。
- `PRISMGATE_HOME`：私有数据目录（权限 `0700`），保存 `master.key`、`admin.token` 和 SQLite 数据库。
- `PRISMGATE_WEB_DIR`：可选外部前端静态目录，未设置时直接使用内嵌管理台。
- `PRISMGATE_DATABASE_URL` / `PRISMGATE_PG_SCHEMA`：PostgreSQL 版数据库连接串与模式名。

### Docker Compose 部署

```sh
# 1. SQLite 单容器（默认绑定 127.0.0.1:8091）
docker compose up -d --build

# 2. PostgreSQL 18 高并发部署（需先设置 POSTGRES_PASSWORD）
cp .env.example .env
docker compose --profile postgres up -d --build
```

首次启动后，从数据卷 `/data/admin.token` 读取管理员令牌登录控制台。对外暴露时建议前置 Caddy / Nginx 提供 HTTPS；后端同源校验同时允许 `http://<Host>` 与 `https://<Host>`。

## 本机开发运行

默认使用 SQLite。PostgreSQL 版使用独立的 Cargo feature，启动与迁移步骤见[数据库说明](docs/postgres.md)。开发环境需要 Rust stable、Node.js 24、pnpm 9 和 Python 3。首次运行先在项目目录执行以下命令。

```sh
pnpm --dir frontend install --frozen-lockfile
cargo run --locked
```

另开一个终端，在同一目录启动管理台。

```sh
pnpm --dir frontend dev
```

- [管理台](http://127.0.0.1:5174/) 通过 Vite 代理访问同机 Rust 服务。
- [健康检查](http://127.0.0.1:8091/health) 可确认 API 服务是否就绪。
- OpenAI 兼容客户端使用 `http://127.0.0.1:8091/v1` 作为 Base URL。

两个服务均绑定回环地址。其他设备和容器里的 127.0.0.1 指向它们自身。不要将开发服务器直接暴露到公网。

首次运行自动生成 `admin.token`、`master.key` 和 `gateway.db`。macOS 默认放在 `~/Library/Application Support/PrismGate/`，其他 Unix 系统默认放在 `~/.local/share/prismgate/`（若已存在旧版 `Wangguan-RS` 目录会自动沿用）。通过 `PRISMGATE_HOME` 可以指定独立的私有数据目录，权限为 0700。调整 `PRISMGATE_PORT` 后也要同步修改 Vite 的代理目标和控制台展示的 API 地址。

备份时停止写入，使用 SQLite 的备份功能保存数据库，并单独妥善保存主密钥和管理员令牌。丢失主密钥会导致现有上游凭据无法解密。不要把这些文件放进项目仓库。

## 从空数据库接入

1. 在本机打开管理台，把 `admin.token` 的内容填入登录框。刷新页面会保留当前标签页内的会话，退出登录或收到管理接口的 401 后清除会话。
2. 在[上游管理](http://127.0.0.1:5174/upstreams)点「新增上游」。可直接快速创建 GPT 等分组。填写可信的 HTTPS 地址和上游推理密钥。允许在本机回环地址使用 HTTP。模型留空会拉取上游的 `GET /v1/models`，也可以手动输入模型。
3. 在[模型目录](http://127.0.0.1:5174/models)检查模型 ID 和来源。默认只看已启用的上游，支持按模型、站名和分组筛选。管理员可看所有分组，客户端只看自己的分组。
4. 在[下游密钥](http://127.0.0.1:5174/keys)创建 Key 并绑定分组。完整 Key 仅在创建成功时展示一次，请立即保存。禁用、删除或更换分组对后续请求生效。
5. 在客户端设置 Base URL 和下游 Key。先读模型列表，再发起推理。上游可能会对推理收费。

```sh
curl -fsS http://127.0.0.1:8091/v1/models -H "Authorization: Bearer $PRISMGATE_API_KEY"
```

## 转发和管理接口

| 路径 | 能力 |
| --- | --- |
| `GET /v1/models`、`GET /v1/models/{model}` | 查看下游 Key 获准使用的模型 |
| `POST /v1/chat/completions`、`POST /v1/responses` | 原协议转发普通 JSON 或流式 SSE |
| `/admin/groups`、`/admin/groups/{id}` | 列表、新建、改名、删除空组 |
| `/admin/upstreams`、`/admin/upstreams/{id}` | 列表、单项、新建、编辑、启停、删除 |
| `POST /admin/upstreams/{id}/sync` | 手动同步，失败保留原目录 |
| `/admin/keys`、`/admin/keys/{id}` | 创建、改名、换组、启停、撤销 |
| `GET /admin/requests` | 最近的转发尝试，支持 group_id、request_id、before、limit |
| `POST /mcp`、`prismgate --mcp` | 原生 MCP Server（Streamable HTTP 与 stdio 桥接），供 Claude Code / Codex / Cursor 等 Agent 调用 |

每条上游配置包含一把主密钥和可选的额外凭据，可加入多个分组。换地址须重新填写上游密钥。编辑接口支持 revision 乐观锁。管理端更新凭据时若没有指定模型，将按新密钥重新发现。

## 成本与健康管理

每组可选择优先级轮询、最低成本、速度优先（TTFT/TPS）、性价比优先（价格+速度）、自适应、加权、稳定优先、主备或继承全局策略。优先级数字越小越先。最低成本与性价比模式优先比较预计采购总金额（支持通过 `POST /admin/procurement/sync-prices` 一键同步 [models.dev](https://github.com/anomalyco/models.dev) / 内置 / OpenRouter / LiteLLM 官方价目表，并自动乘以各上游实时有效倍率推导真实采购价），无法核算时按有效倍率回退。支持按首字延迟阈值（`slow_ttft_ms`）与最低输出速度（`min_tps`）自动对慢站降权、开启 Prompt Cache 前缀粘性（`prompt_cache_sticky`）、设置单次最大输出上限（`max_output_tokens`）以及配置模型自动降级链（`model_fallbacks`）。上游可以手填采购倍率，也可选择 Sub2API 或 New API 每 5 分钟自动同步。余额小于或等于保留额时暂停选用，后续同步确认补足后自动恢复。

默认连续三次故障熔断，60 秒后允许一次试探。限流冷却 20 秒，鉴权异常冷却 60 秒。默认最多尝试三次。换站、换密钥、镜像和同站重试共用次数上限，流式内容发出后不会换站重放。主动探测会真正调用模型，默认关闭。各组可独立开启并设置间隔。接入步骤、API、调度记录与费用说明见[调度与上游计费](docs/routing.md)。

## 分组状态和管理员提醒

[分组状态](http://127.0.0.1:5174/stu) 支持 /stu 和 /status，登录页和管理台均有入口。此页面不需要登录，只读取 GET /health/groups。能访问该服务的人都能看到分组显示名、可调度站点数、成功率和平均耗时，请勿在组名填入私人信息。站点地址、上游名称、余额、凭据和请求内容不对外展示。

状态每 30 秒刷新，汇总缓存 10 秒。当前健康结合启用状态、模型映射、余额限制、熔断与站点容量判断。待观测表示暂时缺少当前进程的健康结果，历史数据不能证明此刻可用。色条显示当前及此前 23 个自然小时的请求和探测，重试只计最终结果，排除取消和一般客户端错误。无样本显示灰色。打开页面不会触发付费探测。

管理员可以在[通知通道](http://127.0.0.1:5174/backup#channels)绑定 Telegram 和邮箱，设置方法见[余额提醒](docs/ops.md#管理员余额提醒)。

## 上游对比和故障排查

1. 打开[上游诊断](http://127.0.0.1:5174/#diagnostics)，选择分组和对外模型名。当前状态反映选路是否可用。成功率按近期已完成的转发尝试统计，排除取消。P95 耗时和上次倍率只取成功记录。主动禁用或不对外开放的模型不计入整站故障。
2. 点击站名筛选请求，打开「只看异常与跳过」。同一请求的多次尝试按请求 ID 合并。首站失败、下一站成功时，首站记一次失败，整笔请求显示「重试成功」。只跳过没有发送的站点不计入尝试次数。
3. 点开请求查看选路依据、密钥编号、倍率、状态码和耗时。列表取最近 200 次转发尝试和 500 条选路记录。详情按请求 ID 重新查找，前台每 15 秒刷新。暂无结果可能是请求仍在进行，也可能是日志尚未写入或已超出采样范围。
4. 在[调度记录](http://127.0.0.1:5174/logs)的选路预览检查配置，不会发起推理。需要实际发送时，在[在线测试](http://127.0.0.1:5174/playground)选择下游 Key 并逐次确认。实际费用和用量见[用量统计](http://127.0.0.1:5174/usage)。没有价格时金额可能为空。

## 回归验证

```sh
cargo test --locked
pnpm --dir frontend typecheck
pnpm --dir frontend test:unit
pnpm --dir tests/ui install --frozen-lockfile
pnpm --dir tests/ui exec playwright install chromium
pnpm --dir tests/ui test
```

已有本地 Chromium 时可设置 `WG_CHROMIUM` 指向浏览器可执行文件，跳过浏览器安装。浏览器用例复用 Cargo 测试生成的网关程序，亦可用 `WG_TEST_BINARY` 指向指定版本。测试在临时目录启动独立数据库、模拟上游和随机端口的开发服务器，覆盖登录、批量接入、凭据池、余额倍率与探测、分组策略、选路预览、密钥权限、在线测试、计量入账、请求回放、项目隔离、加密导出和手机布局，不使用真实上游。
