# PostgreSQL 存储

默认构建仍使用 SQLite，原启动命令和目录无需修改。启用 Cargo 的 `postgres` 功能后，业务数据使用 PostgreSQL 原生表、事务、索引和触发器。两种运行方式共用管理台、API 和计量逻辑。`GET /health` 返回的 `database` 标识实际驱动。

## 新建 PostgreSQL 实例

1. 准备独立数据库和专用角色。首次运行需要创建模式和表的权限，也可预建一个此角色所有的空模式。每个模式只允许一个网关进程。需要一个持续持有会话锁的连接，另有最多 6 个业务连接。应直连 PostgreSQL 或使用会话级连接池。
2. 将连接串通过安全的环境配置注入 `WG_DATABASE_URL`。远程 TCP 连接强制校验证书和主机名，私有证书可用连接参数 `sslrootcert` 指定 CA。不要把凭据写入命令历史、日志或版本库。
3. 可选设置 `PRISMGATE_PG_SCHEMA`（兼容 `WG_PG_SCHEMA`），默认 `prismgate`。使用 1 至 63 个小写字母、数字或下划线，首位为字母，不能用系统保留的模式。使用独立的私有 `PRISMGATE_HOME` 保存 `master.key` 和 `admin.token`。这两个文件仍需单独备份。
4. 启动对应程序。首次启动在单个事务内安装 v5 表结构。模式已有数据或主密钥不匹配时拒绝错误初始化。

```sh
cargo run --locked --features postgres --bin prismgate
```

保留 SQLite 与 PostgreSQL 两个独立程序时可分别指定 Cargo 的 `--target-dir`，避免默认输出路径相同。只设置环境变量不会改变 SQLite 版的数据库驱动。不要对同一数据同时运行两个版本。

## 从 SQLite 完整迁入

该命令只对 PostgreSQL 版生效。它不启动 HTTP 或定时任务，成功后直接退出。请先在 SQLite 版正常完成结构升级到 v5，确认没有在途请求并停写。保留可恢复的 SQLite 备份以及对应密钥。

1. 在私有目录准备一致的 SQLite 快照，文件名为 `gateway.db`，并放入原实例的 `master.key` 和 `admin.token`。复制运行中的数据库文件可能丢失 WAL 内容，应使用 SQLite 备份功能或正常停机后的完整目录。
2. 将 `WG_HOME` 指向这个目录，将 `WG_DATABASE_URL` 与 `WG_PG_SCHEMA` 指向尚未初始化的目标。首次操作应先执行导入，不能先以普通方式启动生成空表。
3. 运行迁移程序。

```sh
cargo run --locked --features postgres --bin prismgate -- --import-sqlite
```

4. 导入按只读 SQLite 快照复制历史账单、归档与成员关系、累计配额、转发和调度记录、模型价格、分组、密钥池、运维和通知配置等，校验行数与上游凭据绑定，保留自增 ID 高水位。临时 OAuth 会话、进程租约和路由缓存不迁移。目标表与触发器同事务提交，重复导入会拒绝覆盖。
5. 核对目标后再以正常方式启动。完整迁移保留上游启用、自动任务以及待投递通知的状态，启动后可能产生真实请求。若只需配置，可改用加密配置导出和恢复，后者不会复制历史且默认停用外部任务。
6. 校验 `/health`、模型列表、账单、归档和分组。切换后如果已有新写入，直接切回旧 SQLite 会遗漏这些记录。不要把热切换当成实时双写。

## 运行边界和验证

- PostgreSQL 的按密钥事务锁保护并发配额。共享会话锁丢失时，网关会关闭连接池，恢复连接需要重新启动相同实例。多节点共享熔断和调度状态不在支持范围内。
- 内置在线安装与回退依赖 SQLite 文件备份。PostgreSQL 版禁用这两项操作，请使用受控的程序替换方式和独立的 PostgreSQL 数据库备份。
- 测试应使用独立临时数据库，将连接串注入 `WG_TEST_POSTGRES_URL`。以下用例使用随机测试模式并在结束后清理。另设 `WG_TEST_SQLITE_BIN` 指向同版本 SQLite 程序，可额外验证双向配置恢复与完整离线迁移。

```sh
cargo test --locked --features postgres --test postgres -- --ignored
cargo test --locked
```
