# Installer Gateway 生产部署与迁移

中心端为一个 Cloudflare Worker，下载端为独立 Go 进程。域名解析、TLS 证书、防火墙、反向代理、NTP 和持久磁盘由运维维护。请区分全新部署和已有生产迁移；后者先阅读第 5 节。以下命令使用 Node.js 24、Wrangler 4 和 POSIX shell，在 Windows 可用 PowerShell 等价命令。

## 1. 全新部署

使用 Worker 源码包或仓库目录。`wrangler.example.toml` 只包含基础设施，不要将任何业务参数写入 `[vars]`。

```sh
wrangler login
wrangler d1 create download-releases
cp wrangler.example.toml wrangler.toml
# 将 database_id 改为上一步返回的实际值，核对环境、Worker 名称和路由
wrangler d1 execute download-releases --remote --file=releases.sql
wrangler d1 execute download-releases --remote --file=management.sql
wrangler deploy --dry-run
wrangler deploy
wrangler secret put RELEASE_ADMIN_TOKEN
```

保留原有 `AUTHORITY` 的 SQLite 类迁移、`ASSETS` 和每 5 分钟 Cron。使用密码管理器生成至少 32 随机字节的管理员密钥（例如 `openssl rand -hex 32`），不可复用节点密钥。通过 Secret 交互输入，不在命令参数中传值。设置前所有管理接口拒绝访问。给 Worker 绑定自定义 HTTPS 域名；建议另外用 Cloudflare Access 保护管理入口，放行授权的发布流水线和节点 API。禁止缓存 API、授权 URL 和 `/admin`，避免记录请求体、Authorization、Cookie 和 `/d/` 路径。

本地开发仅将 `RELEASE_ADMIN_TOKEN` 写入 `.dev.vars`，按上述顺序用 `--local` 替代 `--remote` 初始化隔离 D1，再运行 `wrangler dev`。不要与节点共享工作目录、`.env` 或生产数据库。使用 `localhost` 或本地受信 HTTPS 访问后台，浏览器要允许 Secure Cookie。Go 正式程序始终要求 HTTPS 中心。

### 后台初始化

- 访问 `/admin`，以管理员密钥登录。随机会话 Cookie 为 `__Host-gateway`、HttpOnly、Secure、SameSite=Strict，绝对期限 8 小时。D1 仅保存会话摘要。登录按来源 IP 限制为 10 分钟内 8 次尝试，成功后清零。退出使当前会话失效。跨站写请求不接受 Cookie。
- 创建首个启用产品，填写产品标识（如 `client`）及 `owner/repository`。第一个启用产品自动设为默认。停用默认产品前先把另一个产品设为默认。仓库必须是公开的。产品标识及已登记版本来源不可改写。
- 在 Turnstile/hCaptcha 控制台允许中心域名，填入 Site Key、Secret Key 和不含协议及端口的验证域名。至少启用一种，未启用时只提供 GitHub 直链。留空 Secret Key 不更改，清空 Site Key 暂停。D1 使用 HKDF-SHA-256 派生 AES-256-GCM 密钥，每次随机盐和 IV；管理 API 只返回是否设置。
- 在下载策略中确认 IP 滚动签发次数（默认 5/分钟、20/小时、50/天）、每 IP 并发、地域、海外跳转和有效期。地域默认 `CN`，逗号分隔，`*` 表示无限制。节点与全局取交集，空交集一律拒绝。海外跳转和节点地域独立。改为允许海外节点下载时，若要展示选择页还需关闭海外自动跳转。
- 在系统设置检查默认监听地址、代理 CIDR、心跳、同步、记录间隔和超时。节点单独设置优先，留空继承全局，再回退程序安全默认值。默认心跳 30 秒、超时 90 秒，建议超时大于两倍心跳。
- 创建节点，输入独立 HTTPS 源（不带路径），分配产品，复制或下载配置。密钥只显示一次，丢失需重置。管理员操作带配置版本，冲突返回 409，刷新核对后重试。

## 2. 下载节点

解压对应平台包或使用 Go 1.27.5 及以上版本自行构建。纯 Go SQLite，无需安装 Node.js、CGO 或 SQLite。Linux/Windows amd64 示例：

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o download-node .
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -o download-node.exe .
```

用独立非特权账户，设置服务工作目录，持久化 `data/` 和 `packages/`，启用进程守护。把下载的文件确认为 `.env`（部分浏览器会去掉前导点）；覆盖模板而非追加。仅需两行，进程环境同名变量优先：

```dotenv
CENTER_URL=https://download.example.com
NODE_REGISTER_TOKEN=后台生成的节点专属密钥
```

### 地区数据库

使用 [DB-IP Lite Country](https://db-ip.com/db/download/ip-to-country-lite) CSV gzip 版。若包内已附带 `data/country.csv.gz`，核对整包 SHA-256 和数据月份；未附带时，先从官方 HTTPS 页面取得最新文件及发布校验值，在部署系统中校验后安装。示例：

```sh
mkdir -p data
# COUNTRY_SOURCE 是部署机已校验的 CSV gzip 文件；无需传入节点进程
gzip -t "$COUNTRY_SOURCE"
install -m 600 "$COUNTRY_SOURCE" data/country.csv.gz.new
mv data/country.csv.gz.new data/country.csv.gz
chmod 600 .env
chmod +x download-node
./download-node
```

数据来源：[IP Geolocation by DB-IP](https://db-ip.com/)，[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。保持署名，每月更新后重启。随包文件为原始 gzip 改名。节点加载时检查 gzip、CSV、选中地区的 IPv4/IPv6 范围及重叠。缺失或校验失败时不启用受限下载。节点仅在有效配置下监听；首次无法连接中心、绑定冲突、监听失败或缺少必需的地区库时每 10 秒重试。

### 反向代理

默认监听 `127.0.0.1:8801`、信任 `127.0.0.1/32`。Nginx 在本机终止 HTTPS，直接面向访客，不能透传访客自行提交的 IP 头。只公开 `/d/`。不经过 CDN 缓存，不让其他用户运行本机代理。示例 `server` 段：

```nginx
location /d/ {
    access_log off;
    proxy_pass http://127.0.0.1:8801;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_buffering off;
    proxy_cache off;
    gzip off;
}
```

直连模式显式选择「不信任反向代理」。不要将监听放宽至公网，除非已经完成隔离和 TLS 设计。节点请求不依赖访客提供的 `CF-IPCountry` 或 `X-Forwarded-For`。

### 生命周期和结算

- 首次启动自动创建目录、SQLite 和随机实例 ID，向 `/api/node/bootstrap` 注册。只允许相同实例继续使用已绑定密钥。节点通过出站 HTTPS 拉取清单和心跳，控制面不需要入站端口。
- 「保存并下发」后，下一次心跳拉取并立即回报新版本；配置未确认时暂不新签发。监听地址修改显示「待重启生效」。参数无效保留上次有效快照，阻断不确定策略下的新请求，直到重试成功。运行中中心断网不清空本地有效授权和队列。
- 停用拒绝新签发和领取，保留已经激活的下载和结算。删除须先停用，等待所有 pending、active 结算，再软删除吊销密钥，不删除历史账本。重置密钥立即吊销旧值，替换 `.env` 后重启。迁移同一实例先停止原机，完整迁移最新数据库和包目录，保持中心地址不变。空机重新绑定必须停用、清算、停止旧实例，再在「更多」解除绑定并使用新密钥。
- 领取前有效期及每次有效传输后的空闲期默认 900 秒，由签发时配置决定。单次授权共享三倍文件大小额度；HEAD 不扣量，支持单 Range 和断点续传。崩溃时未兑现的持久化预留计入 `lost`，不重复发放。结算落盘后重试直至同一授权得到确认；超额或冲突结算被拒。Cron 仅关闭过期未领取授权，不擅自结清 active。
- **不要克隆运行实例、回滚流量账本、删除 SQLite 或原地替换安装包**。丢库后应停用并人工审计挂账，不能通过重绑清空。容量按历史包、审计和授权增长规划，定期备份。

## 3. 产品发布与管理接口

`/download` 默认产品，`/download?product=client&os=windows&arch=x64&version=1.0.0` 指定版本。`/github` 与 `/api/releases` 支持相同参数。GitHub 资产读取只列出公开仓库最近 30 条 Release 中的非草稿资产；API 限流时可手动登记。确认稳定三段版本、系统、架构、文件和小写 SHA-256 后导入，不会自动发布。无摘要仅提供直链。每包 1 字节至 2 GiB，单节点库存上报上限 10000 项，需控制本地历史库存和 D1 容量。

保留 `POST /api/admin/releases` 发布流水线接口（Authorization Bearer）。在安全的 CI 环境注入管理员密钥，禁用调试回显；请求体示例：

```json
{"product":"client","os":"windows","arch":"x64","version":"1.0.0","url":"https://github.com/company/client/releases/download/v1.0.0/client.exe","sha256":"替换为64位小写十六进制摘要"}
```

同产品、平台、架构和版本只允许补摘要，不可替换原地址或已有摘要。更换仓库不改历史 URL，新登记必须匹配新仓库。下架不删除历史或本地文件，不撤回已有授权。节点只接收关联产品中已启用、已上架且有摘要的资产。

其他管理接口采用 `/api/admin/` 前缀。先 GET `status` 获取 `revision`，写操作以 `If-Match: 数字` 提交，D1 batch 原子校验。JSON 接口大小上限 16 KiB；DELETE 通过请求头传版本。登录 POST `session` 传 `{ "token": "..." }`，检查 GET，退出 DELETE，Cookie 写操作要求同源 Origin。流水线 Bearer 的旧版本登记和 `POST nodes` 仅传 `{node,enabled}` 可不提供版本。

| 接口 | 方法及说明 |
|---|---|
| `settings` | GET、PATCH `{settings:{...},turnstileSecret?,hcaptchaSecret?}` |
| `products`、`products/:id` | GET 列表，POST 创建、PUT 编辑，字段 `product,name,repository,enabled,is_default,nodes` |
| `products/:id/github-releases` | GET 读取资产，不发布 |
| `nodes`、`nodes/:id` | GET 列表，POST 创建、PATCH 修改、DELETE 软删除；`node,name,origin,products,enabled,overrides` |
| `nodes/:id/rotate-secret`、`nodes/:id/rebind` | POST `{}`，返回一次性 `secret` |
| `releases` | GET、POST 登记、PATCH `{product,os,arch,version,enabled}` |
| `status`、`logs` | GET 汇总或最近 300 条操作。今日下载为 UTC 当日已领取且未以 unused 关闭的节点授权，不含 GitHub 直链；流量仅含已结算 used 字节 |

## 4. 备份与只读核对

在维护窗口冻结后台和流水线写入。备份现有 Worker 代码、绑定、旧配置和密钥的安全存储引用，记录当前部署版本与 D1 Time Travel 时间点。确认目标数据库 ID、目标账户和可恢复性。备份文件应另存于加密、限权的工作区之外。

```sh
umask 077
wrangler d1 export download-releases --remote --output=/secure/releases.backup.sql
wrangler d1 time-travel info download-releases
```

逐台停机或使用一致性 SQLite 在线备份。停机后完整备份 `data/`（含可能存在的 `-wal`、`-shm`）、旧 `.node.env`、包目录及文件时间戳；用隔离副本运行 `sqlite3 data/node.sqlite 'PRAGMA integrity_check;'`，核对 `SELECT count(*) FROM links WHERE ack=0;`。不要在服务打开独占锁时单独复制主库。备份旧库 `releases`、`download_nodes`、`download_grants` 的行数、库存数量、实例绑定、按节点/状态的 used/lost 汇总。比较时考虑维护期间真实流量变化。

## 5. 已有生产升级与失败回退

1. 完成第 4 节。先在隔离副本执行 `releases.sql`（仅补基础表）与 `management.sql`，旧表均不删列、不改历史。确认后同样在目标库执行。保留原 Worker D1、DO 绑定和既有迁移标签。
2. 从原部署取得 `wrangler.toml` 的 `[vars]` 或等价扁平 JSON/env 文件。Cloudflare 不允许读回已设置的 Secret；从原密钥管理系统在临时受控环境注入 `RELEASE_ADMIN_TOKEN`、`NODE_TOKENS`、启用服务所需的 `TURNSTILE_SECRET`、`HCAPTCHA_SECRET`。使用 TOML 时在工具目录安装 `wrangler@4.176.0`。不要把 Secret 写入公开配置或日志。
3. 可选末尾参数 `overrides.private.json` 按原服务器实际值映射，例如 `{"jp-01":{"listen":"127.0.0.1:8801","proxy":"127.0.0.1/32","heartbeat":30,"sync":60,"record":1,"concurrency":8}}`，间隔单位秒，直连代理为 `""`。先审查全局地域、代理与旧节点本地策略。原地区表非空但缺失的节点按拒绝处理。旧节点关联所有原产品，之后在后台逐个收窄。

```sh
node maintenance.mjs import /secure/old.toml /secure/import.private.sql /secure/overrides.private.json
wrangler d1 execute download-releases --remote --file=/secure/import.private.sql
wrangler d1 execute download-releases --remote --file=verify.sql
```

4. 使用 D1 文件导入的事务保障，不能将 SQL 拆开逐条执行。导入仅允许配置版本 1；密钥转 SHA-256 摘要，验证码私钥加密，不覆盖节点实例、库存、启停状态和历史账本。`missing_config`、`missing_product` 应为 0，外键检查无行。若原节点已不在旧配置中，先人工核对退役节点映射，不可自动复活。核对来源与新旧统计一致后再切流。
5. 使用新模板部署同一个 Worker，保留管理员 Secret。兼容入口 `/api/node/register` 仅对一次性导入、未升级的 `legacy=1` 节点开放，使用原实例 ID 和节点密钥验证。旧节点不理解热更新，升级前不要依赖新下发的地域限制。逐台停机，保留原 SQLite、安装包和实例，非默认路径迁至 `data/node.sqlite`、`packages/`，安装地区资源，改两行 `.env` 并更换二进制。第一次成功 bootstrap 后永久关闭该节点旧注册入口。下一台之前验证心跳、库存、下载及结算。
6. 重跑 `verify.sql`，确认所有活动节点 `legacy=0`，此时旧注册协议不再可用。清理旧 Wrangler 业务变量、旧节点环境变量和已备份的 Worker 旧 Secret（逐个核对，勿删除管理员 Secret）。销毁临时明文文件与进程变量。无需额外长期兼容开关。
7. 失败时暂停变更。SQL 执行失败先确认事务状态与版本，不盲目重复；未切流可保留新增表继续运行旧 Worker。已切流优先保留最新账本，恢复旧 Worker 版本及其密钥/配置，逐台回退旧进程并保留最新 SQLite；同步新旧配置差异，防止旧版本重新发布已下架包。发生真实新授权/结算后禁止直接恢复旧快照，须先隔离、对账和合并增量。只有确认没有新流量时才执行经演练的 D1 Time Travel 或从备份恢复到隔离库，验证后切换绑定。

## 6. 管理员密钥轮换

进入维护窗口，冻结管理和新授权、安排流水线同步更换；备份 D1，保留旧密钥直至验收完成。从密码管理器临时注入原 `RELEASE_ADMIN_TOKEN` 和不同的 `NEW_ADMIN_TOKEN`，两者仅供工具使用。不要将后者配置为额外 Worker Secret。

```sh
umask 077
wrangler d1 execute download-releases --remote --json --command='SELECT revision,secrets FROM gateway_config WHERE id=1' > /secure/rotation.private.json
node maintenance.mjs rotate /secure/rotation.private.json /secure/rotation.private.sql
wrangler d1 execute download-releases --remote --file=/secure/rotation.private.sql
wrangler secret put RELEASE_ADMIN_TOKEN
```

最后一步输入同一新密钥。工具先以旧密钥认证解密，生成新盐与 IV，输出只含密文的版本受保护 SQL，并使全部会话失效。SQL 与 Secret 更新之间存在短暂不可用窗口。用新密钥登录、检查验证码配置及真实签发，再恢复流量。失败时如 SQL 已成功，优先完成新 Secret 设置；需回滚时重新导出当前密文，用新密钥作为原值、旧密钥作为目标，反向生成新的轮换 SQL 并恢复旧 Secret。不要恢复旧账本。完成后清除维护变量和临时文件。

## 7. 本地验收与打包

```sh
npm install --prefix . --no-save --no-package-lock miniflare@4.20260730.0 esbuild@0.28.2 playwright-core@1.61.1 wrangler@4.176.0
node --test
go test -count=1 ./...
go vet ./...
node cloud-smoke.cjs
node cloud-smoke.cjs --migration
node cloud-smoke.cjs --browser
npx wrangler deploy --dry-run -c wrangler.example.toml
```

可设 `TEST_COUNTRY_DB` 指向真实 DB-IP gzip 运行额外 Go 校验。浏览器测试默认系统 Edge，可设 `BROWSER_CHANNEL=chrome`。联调使用临时 workerd、D1、Durable Objects、两个 Go 测试进程及本地包，外部验证码/GitHub 响应为固定测试数据，回环 HTTP 仅存在于测试。PowerShell 7 可运行 `./build.ps1 -CountryFile 路径 -CountrySHA256 已核对的文件摘要`，若省略两项，需另行安装国家库。发布前校验 `dist/SHA256SUMS`。

上线前独立验收：真实域名、TLS、Cloudflare 绑定与 Cron、Access 规则、供应商站点域名与成功/失败验证码、真实 GitHub 下载及重定向、境内外 IP 和反代、HEAD/Range 续传、三倍额度、断网及重启恢复、真实生产副本迁移与回滚。不要使用线上密钥运行自动化测试。
