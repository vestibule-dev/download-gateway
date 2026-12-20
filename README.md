# 安装包下载与结算

**多机部署请从 [正式部署指南](DEPLOY.md) 开始**。生产使用单个 Cloudflare Worker（静态页面、D1、Durable Objects、Cron）和独立 Go 节点。下载服务器不需要 Node.js。下方模拟账号、管道及 `center.mjs` 仅用于本机测试，不是生产入口。

## 当前可搭建范围

| 目标 | 当前状态 | 需要做什么 |
|---|---|---|
| 本机测试签发、下载与结算 | 可运行 | 安装 Go 和 Node.js、编译、复制 `.env.example`，放入测试文件。不需要 npm 安装、Cloudflare 账号或真实验证码密钥 |
| GitHub Releases 免验证下载页 | 已有 Workers / Pages 入口和 D1 表结构 | 配置 D1 绑定、仓库和发布凭证，部署后登记每个资产。仅填写本机 `.env` 不会创建云资源或导入历史 Release |
| 独立下载节点、跨机签发和结算 | 已实现，已做本地 workerd 联调；尚未在真实 Cloudflare 环境验收 | 配置单 Worker、节点域名、独立令牌、验证码和 IP 库，按 [正式部署指南](DEPLOY.md) 验收 |

**独立下载页**：启动后打开 `/download?product=client`。默认中国大陆显示版本选择页，其余地区跳转 GitHub Releases。`OVERSEAS_REDIRECT` 和 `NODE_CN_ONLY` 分别控制页面跳转与节点准入，和 `IP_LIMIT` 无关。发布、Cloudflare 配置及节点地区规则见 [GitHub Releases 下载入口](RELEASES.md)。原有 `/` 仍是本地模拟账号调试页，不可公开。

## 本地模拟模式

Node.js 24.23.0 模拟账号中心并管理每个节点的 SQLite WAL，Go 1.27.5 提供 HTTP 下载。默认两个节点 `east`、`west` 各有独立进程、端口和数据库，共用只读安装包目录。中心与节点通过父子进程管道传递授权、持久化确认和结算事件。没有接入真实账号，所有服务只绑定 127.0.0.1，不要反代到公网。

## 启动（Windows PowerShell）

在仓库根目录运行，先确认 `go version` 和 `node -v` 可用。若刚安装 Go 但当前终端识别不到 `go`，重新打开终端。编译至少需要 Go 1.27.5，Node.js 建议使用已验证的 24.23.0。

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
go build -o gateway.exe .
node center.mjs
```

打开 http://127.0.0.1:8800/ 。首次启动创建 `packages` 和 `data`。把安装包放入 `packages` 顶层后刷新，选文件、节点以及验证方式，领取后手动点下载。文件版本按大小和修改时间（毫秒）识别，不要原地覆盖或保留时间戳替换同名版本。目录不要包含密钥或私人文件。退出用 Ctrl+C；重启请沿用原数据目录和节点名称。一个数据目录只运行一套服务。

**首次验证**：可在另一个 PowerShell 窗口运行 `Copy-Item README.md packages/quickstart.txt`，刷新 `/` 后选 `alice` 和 `east`，领取链接并下载。`/download` 不会扫描 `packages`，没有登记发布记录时显示空列表是正常现象。默认 `LOCAL_COUNTRY=CN` 仅模拟本机访问，不需要下载 IP 库。若要测试真实来源判断，另行配置 `NODE_COUNTRY_DB`，详见地区策略。

- `.env` 不纳入 Git。本机 `IP_LIMIT=false`，模板为 `true`；`IP_CONCURRENCY=0` 不限制并发，正值为单节点每 IP 的 GET 上限。进程环境变量优先于文件，改完需重启。开启签发限流后按真实连接 IP 合并所有节点和入口，在同一事务里检查滚动 60 秒 5 次、1 小时 20 次、24 小时 50 次。关闭时仍记录授权，重新开启后会计入窗口。
- `INTERVAL_MS=1000` 控制进度检查及过期扫描，`IDLE_MS=900000` 为未开始和最后一次有效断开后的等待时间。到点即拒绝过期下载，释放预留需等待扫描和结算。无写出、HEAD、304 和无效 Range 不刷新时间。单请求只支持单段 Range；并发分段用多个请求。额度不足时在上限处截断响应，不把不完整文件标成成功。
- `HCAPTCHA_SITEKEY` / `HCAPTCHA_SECRET`、`TURNSTILE_SITEKEY` / `TURNSTILE_SECRET` 成对配置后才显示对应入口。`CAPTCHA_HOSTNAME` 可指定回包中要求的主机名（不带协议和端口）。使用提供商允许的测试域名或官方测试密钥；部分供应商不允许普通密钥用于 localhost。密钥只在中心，浏览器只拿 sitekey。一次验证限一个文件，重复提交同一 token 不再创建授权。未配置时只提供模拟账号。
- `alice` 初始 500 MiB、`bob` 5 MiB、`zero` 为零、`debt` 为 −1 MiB，保存在 `data/center.sqlite`。按可用余额非负允许签发，余额为零允许一次透支；每笔预留 3 倍文件大小。可用余额为负时不能新签账号链接，可复用同版本原链接或走验证码，不扣账号流量。结算只扣成功写出的正文，重叠区间重复计量。`balances` 视图区分账面与可用余额，`grants` 保存预留和最终流水。链接是持有即用的凭证，不要分享数据库或下载 URL。

## 计量与故障模型

每个链接共享一把锁。Go `http.ServeContent` 负责条件请求、Range 和文件流，正文写入前从同一额度预占，按 `Write` 返回值计量。发送中与已用、故障保留之和不得超过 3 倍大小。每次扩大可发上界前需 SQLite `synchronous=FULL` 事务确认，所有连接共享最多 4 MiB 的未确认窗口。定时保存不是额度检查。最后连接退出时收紧上界并保存，确认耗尽则立即关闭；其他空闲链接等到超时结算。硬退出后未确认窗口按 `lost` 占用原链接额度，账号不付这部分。磁盘无法确认新的窗口则不放行。断电可能提前结束旧链接（沿用最后保存的期限），不保证恢复客户端未收妥的字节。

模拟节点库中的终态及 `ack=0` 构成持久化回传队列，中心按 `节点:授权编号` 去重并检查用量和归属，确认后才标记完成。模拟签发事务提交后节点若失联，保留 pending 授权、计次和预留，按原节点重试，不自动转移。生产模式改为按需领取，详见 [正式部署指南](DEPLOY.md)。

## 复测

```powershell
go test ./...
go vet ./...
node --test
node bench.mjs --paced
node bench.mjs
```

先构建可执行文件。测试和压测使用 18800–18802 及独立 `data/sim-*` 目录，按顺序执行，不修改正常账号；目录保留便于查账。压测用 Windows PowerShell 采样，临时上调模拟 alice 的余额。详见 [实测](BENCHMARK.md)。

## 开源准备

Go 节点使用 `modernc.org/sqlite`、`github.com/joho/godotenv` 及 `go.mod` 所列依赖。Miniflare 与 esbuild 仅用于可选本地联调。若分发二进制或打包运行时，保留适用的许可文本、版权声明与随附组件通知。hCaptcha、Turnstile 通过网页按需加载供应商托管脚本并调用远程服务，仍须遵守各自条款和隐私要求。公开发布前需确认完整许可清单。
