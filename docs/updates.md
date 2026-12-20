# Rust 网关在线更新

[在线更新](http://127.0.0.1:5174/updates) 仅对全局管理员开放。无需新增账号。适用于 macOS / Linux 上独立运行、可替换自身程序的网关。它更新 Rust 可执行文件，开发用 Vite 前端和其他服务保持原样。容器或只读安装请按原部署方式升级。

## 发布方

项目没有预设公共发布服务。请使用自己的可信 HTTPS 静态站点。每种操作系统和 CPU 架构使用独立目录。私钥应保留在发布环境，不能复制到网关数据目录、网站或仓库。

在可信的发布环境中，首次生成密钥对。下列命令使用现成的网关程序。它只把 Base64 公钥写到标准输出，拒绝覆盖现有私钥。

```sh
wangguan-rs --update-keygen /private/signing.key
```

发布时使用目标版本的可执行文件，版本号采用递增的三段数字。查看程序版本、平台和库结构后签名，签名命令打包当前运行的这个程序。

```sh
./wangguan-rs --update-info
./wangguan-rs --sign-update /private/signing.key ./release "本次更新说明"
```

将 release 目录中的程序文件和 release.json 放在同一 HTTPS 目录。先上传程序，再替换清单。不要上传私钥。服务器应直接返回文件内容，不支持跳转或带令牌的地址。

## 网关管理员

在 WG_HOME 中放置 update-source.json，公钥从可信渠道独立核对。更新器不接受网页传入的公钥、可执行文件或任意下载地址。

```json
{
  "url": "https://updates.example.org/macos-aarch64/release.json",
  "public_key": "替换为独立核对过的 Ed25519 公钥"
}
```

1. 进入在线更新，点击「重新读取配置」或「检查更新」。只有手动检查和安装会访问更新源。签名验证通过后显示版本、大小、摘要和发布说明。
2. 核对后点击「安装更新」。网关重新读取清单，核对版本、SHA-256、Ed25519 签名和平台，预检目标程序的版本与库结构。单个程序包上限 160 MiB，清单上限 16 KiB。仅接受相同库结构，跨库版本需另做迁移。
3. 避开业务高峰。有正在推理的请求时系统会拒绝切换。切换期间会短时中断新连接。网关停止接收请求，备份数据库到 WG_HOME/backups 下的独立目录，保留上一份程序并替换。长连接可能延迟退出。
4. 新版未通过启动检查会尝试恢复旧程序。可以在页面确认版本或查看 GET /health。手动回退也会先备份。回退保留当前数据库，不会用旧数据覆盖新请求。若宿主进程管理器会自动拉起程序，应由它负责更新。

管理接口包括 GET /admin/updates 和 POST /admin/updates/check、/admin/updates/install、/admin/updates/rollback。安装须提交检查结果中的 version、sha256 和 confirm=true。回退须提交 previous 指定的版本、空 sha256 和 confirm=true。返回 switching=true 仅表示已接受请求，切换成功需以新进程的健康检查版本为准。
