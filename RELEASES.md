# GitHub Releases 下载入口

普通用户访问 `/download?product=client`。只需一套 Workers 或 Pages Functions，服务端使用 Cloudflare 提供的 `request.cf.country`，无需 Redirect Rules 或额外的 Pages 项目。默认只有 `CN` 显示选择页，其他地区（含港澳台及未知来源）302 到匹配的 GitHub 资产；没有匹配时前往配置仓库的 Releases 列表。设备信息由 HTTP Client Hints、浏览器 `userAgentData` 和 UA 推测，并非硬件鉴定。选择页中的系统、架构和版本均可调整。

## 地区策略

在本地 `.env` 及 Workers / Pages 环境变量中分别设置。修改后重启本地服务或重新部署云端；Cloudflare 不自动读取本地 `.env`。仅显式 `false` 关闭限制。两端的 `NODE_CN_ONLY` 要一致。

| 变量 | 作用 |
|---|---|
| `OVERSEAS_REDIRECT=true` | 非大陆用户访问下载入口时跳转 GitHub；关闭则同样显示选择页 |
| `NODE_CN_ONLY=true` | 大陆以外及未知地区不返回任何镜像节点，拒绝签发；Go 对每个请求独立检查来源并返回 403 |
| `NODE_REGIONS=` | 可选的额外节点分区，例如 `NODE_REGIONS='{"east":["CN"],"west":["CN","JP"]}'`。留空不附加限制；设置后未列出的节点不显示。不能扩大 `NODE_CN_ONLY` 的范围。此项用于目录和签发，不代替节点侧准入 |
| `LOCAL_COUNTRY=CN` | 仅本地模拟中心及无可信代理的本机回环测试；改成 `US` 可试海外分流。真实部署必须清空，不能把模拟中心挂到公网 |
| `NODE_COUNTRY_DB` | 指向从 [DB-IP Lite Country](https://db-ip.com/db/download/ip-to-country-lite) 下载的 `.csv.gz` 文件，按月更新并重启；数据库不进 Git |
| `NODE_TRUSTED_PROXY=` | 默认取连接源地址。经过自管反代时填写可信代理 CIDR，例如 `127.0.0.1/32`，代理需覆盖 `X-Real-IP` 为真实客户端 IP。来自可信代理的缺失、重复、畸形地址会被拒绝 |

Go 启动时读取地址库中的 IPv4 / IPv6 大陆区间，不依赖访客提供的国家标头。地域限制生效时缺库、坏库或查不到地址均拒绝非模拟下载。GET、HEAD 和 Range 在查找授权之前执行同一检查。IP 定位会有误差，边缘与节点数据源不一致时以节点拒绝为准。DB-IP Lite 数据按 CC BY 4.0 使用；部署时按提供方要求保留署名：[IP Geolocation by DB-IP](https://db-ip.com/)。

`/api/releases` 的 `mirror.available` 以安装包 SHA-256 为键，值为节点编号数组。仅返回已校验该文件、在线、有可用验证码且符合地区规则的节点。无可用节点时为 `{}`，不影响 GitHub 下载。`/api/public/issue` 在签发前重新查询，不接受浏览器自报地区。按地区生成的目录与跳转不可跨访客缓存。

| 入口 | 行为 |
|---|---|
| `/download?product=client&os=windows&arch=arm64` | 预选 Windows ARM64，用户仍可更改 |
| `/api/releases?product=client` | 全部已登记版本、设备建议、每个平台的 `latest` 标记 |
| `/github?product=client&os=windows&arch=x64` | 302 到该平台最新 GitHub Release 资产，不需要登录或验证码 |
| `/github?product=client&os=windows&arch=x64&version=1.9.0` | 精确版本直链；不存在时海外分流到 Releases 列表，其他情况返回 404 |

分享免验证直链时建议带齐 `os` 和 `arch`，避免依赖下载工具的 UA。直链由 GitHub 出流量，不进入自建节点的签发计次、账号预留或 3 倍额度。只使用公开 Release 的固定资产 URL，不支持私有仓库、GitHub 页面地址、临时签名地址或任意用户提交的跳转地址。

## 本地登记安装包

将以下字段加入本地 `.env`，将值替换为实际仓库、产品和独立的高强度管理凭证。保持管理凭证仅在服务端和发布环境，不放在前端构建参数、查询串或 Git 中。

```dotenv
GITHUB_REPOSITORY=owner/repository
DEFAULT_PRODUCT=client
RELEASE_ADMIN_TOKEN=
```

按 README 编译后运行 `node center.mjs`。管理员或发布流水线向后端发送 JSON 即可，不必上传到 R2。以下示例在仓库根目录的另一个 PowerShell 终端执行，URL 和版本需改为实际发布值。Node.js 读取 `.env` 不会自动设置 PowerShell 环境变量，因此示例通过 `--env-file` 读取同一发布凭证。

```powershell
$env:RELEASE_ADMIN_TOKEN = node --env-file=.env -p 'process.env.RELEASE_ADMIN_TOKEN || ""'
if (!$env:RELEASE_ADMIN_TOKEN) { throw '请先配置 RELEASE_ADMIN_TOKEN 并重启中心' }
$body = @{
  product = 'client'
  os = 'windows'
  arch = 'x64'
  version = '1.10.0'
  url = 'https://github.com/owner/repository/releases/download/v1.10.0/client-win-x64.exe'
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8800/api/admin/releases' `
  -Headers @{ Authorization = "Bearer $env:RELEASE_ADMIN_TOKEN" } `
  -ContentType 'application/json' -Body $body
```

每个资产登记一次。`product` 为小写字母、数字、下划线或短横线；`os` 为 `windows`、`macos`、`linux`、`android`、`ios`；`arch` 为 `x64`、`arm64`、`x86`、`arm`。`version` 为稳定版三段数字（不带 v），按产品、系统、架构分别取数值最大者，补录旧版本不改变最新版。按此组合和版本去重，已登记 URL 不允许替换。发布记录以管理员提供的元数据为准，不主动查询 GitHub API，也不自动确认链接是否存在。

## 可选：同步到本机节点

发布时在正文添加 `sha256`（64 位小写十六进制），也可对同一资产补交一次。只使用 GitHub 下载时无需此字段。运行 `node sync.mjs client` 同步各平台有摘要的最新版。默认读本地中心；配置 `RELEASE_ORIGIN=https://你的发布中心域名` 可读取远端发布记录。按需手动运行或加入定时任务，不自动删除旧包。文件先下载至隐藏临时文件，校验无误才放入 `packages`。不要将校验过的文件原地改写。

本地 `/download` 复用现有计量、限流和结算逻辑。模拟账号仅供本机调试。不要将本地模拟中心反代到公网。

### 云端镜像授权

正式版默认使用同一 Worker 中的 `AUTHORITY` Durable Object 和 D1，节点自动拉取所有带摘要的已登记版本，不用运行 `sync.mjs`。部署和验收见 [正式部署指南](DEPLOY.md)。仅在没有 `AUTHORITY` 时兼容旧的 `MIRROR_SERVICE` 私有绑定：

- `GET /catalog?product=client` 返回 `{"keys":{"turnstile":"公开站点密钥"},"available":{"文件摘要":["east"]}}`。只列出在线且已校验对应文件的节点。绑定缺失或目录不可用时隐藏镜像。
- `POST /issue` 接收 `product,os,arch,version,sha256,node,method,token,country,ip`。后端仍须验证人机凭证、授权条件和节点状态。成功返回 `{"node":"east","url":"https://节点域名/d/授权编号"}`。不要将该接口直接对外开放。

## 仅发布与 GitHub 直链：Workers 或 Pages 二选一

1. 建立 D1 数据库，将 `releases.sql` 应用到数据库并绑定为 `DB`。配置 `GITHUB_REPOSITORY`、`DEFAULT_PRODUCT`；把 `RELEASE_ADMIN_TOKEN` 设为 Secret，未配置时发布接口关闭。
2. Workers：需先安装并登录 Wrangler。可用 `wrangler d1 create download-releases` 创建库。复制 `wrangler.example.toml` 为 `wrangler.toml`，填写返回的 D1 ID 和实际仓库信息。执行 `wrangler d1 execute download-releases --remote --file=releases.sql`、`wrangler deploy`、`wrangler secret put RELEASE_ADMIN_TOKEN`。静态资源目录为 `public`。未设置 Secret 前不能发布安装包。
3. Pages：从仓库根目录构建，输出目录指定 `public`，无需前端构建命令；保留 `functions/[[path]].js` 路由，配置同样的 D1 绑定、变量和 Secret。不要只上传静态 HTML。生产与预览环境分开配置。
4. 部署后将示例接口地址换为 HTTPS 域名，登记真实发布记录。通过 `/download` 检查选版，通过 `/github` 验证 302 的目标。GitHub 和 Cloudflare 的线上行为仍需使用实际域名、仓库和凭证验证。
