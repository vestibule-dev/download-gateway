# 多机正式部署

推荐一个 Worker 承载 `public/`、API、Durable Objects 和定时任务。D1 保存发布记录、节点状态和授权流水。安装包从公开 GitHub Releases 同步到 Go 节点，下载流量不经过 Worker。**生产仅支持验证码授权与流量统计，不包含模拟账号、用户登录或扣费。** 本地联调不能替代真实域名、验证码、Cloudflare 及境内外网络验收。

## 1. 配置中心

准备 `download.example.com` 和每个下载节点的独立 HTTPS 域名。部署机需 Wrangler 和 Cloudflare 权限，下载机不需要。以下以 POSIX shell 为例，Windows 复制文件用 `Copy-Item`。

```sh
wrangler login
wrangler d1 create download-releases
cp wrangler.example.toml wrangler.toml
```

编辑 `wrangler.toml`：填写 D1 `database_id`、`GITHUB_REPOSITORY`、`DEFAULT_PRODUCT`、`CAPTCHA_HOSTNAME`（浏览器访问的主机名，不含端口）和至少一个验证码的公开 `SITEKEY`。在供应商控制台允许该主机名。保留 `AUTHORITY` 绑定、SQLite 类迁移和 Cron；已有部署勿重复创建数据库或覆盖原有迁移。将 `NODE_ORIGINS` 设为 JSON 字符串，值必须为规范 HTTPS 源，不带路径或尾斜杠，例如：

```toml
NODE_ORIGINS = '{"jp-01":"https://jp-01.example.com","hk-02":"https://hk-02.example.com"}'
NODE_REGIONS = '{"jp-01":["CN"],"hk-02":["CN"]}'
```

`NODE_REGIONS` 留空不附加分区。`NODE_CN_ONLY` 默认为真；见 [地区策略](RELEASES.md)。`NODE_TIMEOUT_SECONDS=90` 应大于心跳间隔的两倍。限流 `IP_LIMIT` 默认开启，按 Cloudflare 来源 IP 在全部节点和验证方式之间共享滚动 5 次/分钟、20 次/小时、50 次/天。相同验证结果的重试不额外计次，超限返回 429 和 `Retry-After`。

```sh
wrangler d1 execute download-releases --remote --file=releases.sql
wrangler deploy
wrangler secret put RELEASE_ADMIN_TOKEN
wrangler secret put NODE_TOKENS
wrangler secret put TURNSTILE_SECRET
wrangler secret put HCAPTCHA_SECRET
```

SQL 仅增加缺失的表和索引，可用于已有发布库。首次部署前先备份。最后两项只配置启用的供应商。`NODE_TOKENS` 输入单行 JSON，例如 `{"jp-01":"替换为节点一独立令牌","hk-02":"替换为节点二独立令牌"}`。每个节点及管理凭证分别生成独立随机值（例如每次运行 `openssl rand -hex 32`），节点令牌至少 32 字符。不要复用或提交令牌。新节点需在中心预配置域名及令牌，节点不能自行声明重定向地址。Worker 直接调用官方 `siteverify`，Go 不保存验证码密钥。

在 Cloudflare 为 Worker 绑定自定义域名。建议用 Cloudflare Access 额外保护 `/admin` 和 `/api/admin/*`，允许发布流水线按需访问；不要阻断节点 API。禁用对 API、下载入口和 `/d/*` 的缓存及敏感路径日志。可选 Pages：将 Pages Functions 的 `CENTER` 服务绑定指向此 Worker，保留 `functions/[[path]].js` 作为同源转发入口。不要在 Pages 单独复制签发逻辑或使用另一套 D1。使用 Pages 域名时验证码主机名也要匹配。无需第二个授权 Worker。

## 2. 启动节点

构建机使用 Go 1.27.5 或更新版本。SQLite 为纯 Go，无需 CGO、系统 SQLite 或 Node.js。Linux amd64 示例：

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o download-node .
```

将二进制和 `.node.env.example` 放入独立工作目录，使用非特权用户。不要复制模拟版 `.env`、数据库或设置 `LOCAL_COUNTRY`。下载 [DB-IP Lite Country](https://db-ip.com/db/download/ip-to-country-lite) 的 CSV gzip 版到 `data/country.csv.gz`，按月更新并重启，保留 [IP Geolocation by DB-IP](https://db-ip.com/) 署名。大陆限制开启时缺库会拒绝启动。

```sh
mkdir -p data packages
cp .node.env.example .node.env
chmod 600 .node.env
```

修改 `.node.env` 的 `CENTER_URL`、`NODE_ID`、`NODE_REGISTER_TOKEN`，如实设置 `NODE_TRUSTED_PROXY`。进程环境变量优先。默认监听 `127.0.0.1:8801`，使用同机 HTTPS 反代。示例 Nginx `server` 内配置（另配有效证书，直接面向访客，不在前面再接 CDN）：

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

仅信任自己的反代地址，例如 `NODE_TRUSTED_PROXY=127.0.0.1/32`，禁止透传访客给出的 IP 标头。节点域名直连反代，不要让缓存绕过计量。中心和各节点开启时间同步。然后运行：

```sh
./download-node
```

生产用进程管理器指定工作目录、失败重启和持久磁盘。节点首次注册会将 `data/node.sqlite` 的实例 ID 绑定到节点编号；心跳默认 30 秒、同步 60 秒、记录及回传 1 秒，均可通过模板中的时长参数调整。每 IP 并发默认 8，设 `IP_CONCURRENCY=0` 关闭。安装包及数据库目录只能由服务用户写入，禁止原地替换文件。

## 3. 发布和验收

1. 打开 `/admin`，输入 `RELEASE_ADMIN_TOKEN`，检查节点心跳。登记公开固定资产 URL、产品、平台、三段版本号和小写 SHA-256。也可使用 [发布接口](RELEASES.md)。没有摘要的包仅提供 GitHub 直链。不会扫描或导入未登记的 GitHub 资产。
2. 等待节点拉取清单、下载至临时文件、校验后重命名及下一次心跳。同步所有有摘要的历史版本，每个包不超过 2 GiB，每次库存最多 10000 条；不会自动删包，预留充足磁盘。核对 `/api/releases?product=client` 返回的节点库存。停用节点会阻止新签发和新领取，但保留既有本地下载及结算。
3. 用大陆网络打开 `/download`，完成真实验证码，在 `/d/` 测试 HEAD、Range、断点续传和三倍上限；确认下载文件摘要。用非大陆网络检查跳转、目录及节点 403。停止一个节点超过心跳超时，验证新目录不再显示它。
4. `/admin` 查看已结算字节和故障保留量。签发后未领取的链接 15 分钟失效，Cron 每 5 分钟关闭过期未领取记录。首次访问由节点通过 HTTPS 领取，之后按本地额度服务，最后一次有效传输断开后可空闲 15 分钟。中心不可用时未激活链接不能领取，已激活链接仍受本地限制。终态持久入队，收到对应确认才标记完成；未确认的领取会借心跳重送。不要在监控、工单或日志中透露授权 URL。
5. 数据库是额度依据，**不要删除、克隆、回滚或同时运行同一实例**。迁移先停旧机并完整迁移最新数据；丢库时停用原编号、撤销原令牌、人工核对未结算记录，再以新编号上线。过期不自动清除活动授权和历史账本。按业务要求规划 D1、SQLite 容量、备份、留存和告警。勿将测试密钥、测试域名或模拟地区带入生产。

## 本地复测

在仓库目录执行，需 Go 和 Node.js 24；Windows 首条命令输出名改为 `gateway.exe`。

```sh
go build -o gateway .
go test ./...
go vet ./...
node --test
npm install --prefix . --no-save --no-package-lock miniflare@4.20260730.0 esbuild@0.28.2
node cloud-smoke.cjs
wrangler deploy --dry-run -c wrangler.example.toml
```

`cloud-smoke.cjs` 启动本机 workerd、D1、Durable Objects 和 Go 测试进程，使用模拟验证码响应、本地安装包和回环 HTTP，不连接生产库。Go 正式启动仍强制使用 HTTPS 中心。`wrangler dev` 可能读取模拟版 `.env`，使用隔离的 `.dev.vars` 或干净的工作目录。
