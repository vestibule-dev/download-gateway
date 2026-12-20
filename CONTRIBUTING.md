# 贡献与开发指南

本文件面向参与 Installer Gateway 开发、测试、打包与发版的贡献者。如果你只是部署和使用本项目，请直接阅读 [README.md](README.md)。

目录放置规范与 commit 规范见 [AGENTS.md](AGENTS.md)。

## 项目结构

```text
download-gateway/
├── .github/workflows/
│   ├── ci.yml                  # CI：服务端测试、Wrangler dry-run、联调测试、Go vet/test 与交叉编译
│   └── release.yml             # 推送 v* 标签或手动触发时构建产物并发布 GitHub Release
├── server/                     # 总服务器（Cloudflare Worker）
│   ├── src/                    # Worker 核心模块（edge / admin / authorization / captcha / config / releases / check）
│   ├── public/                 # /download 与 /admin 静态资源
│   ├── sql/                    # D1 基础表、增量迁移与只读核对 SQL
│   ├── scripts/                # maintenance.mjs：旧配置导入与管理员密钥轮换
│   ├── test/                   # Node.js 单元测试
│   ├── wrangler.example.toml   # Worker 基础设施配置模板（不要写入业务参数）
│   └── .dev.vars.example       # 本地开发环境变量模板
├── node/                       # 下载服务器（Go 1.27.5 独立节点）
│   ├── *.go                    # 主程序、同步、额度、地域校验、热更新、SQLite 存储与测试
│   ├── go.mod / go.sum
│   └── .env.example
├── tests/
│   └── cloud-smoke.cjs         # workerd + D1 + DO + 双 Go 节点 + 浏览器端到端联调
├── scripts/
│   └── build.ps1               # 本地打包脚本
├── AGENTS.md                   # 目录与提交规范
├── CONTRIBUTING.md             # 本文件
└── README.md                   # 面向使用者的项目说明与部署文档
```

## 架构要点

- **控制面与流量面分离**：Cloudflare Worker 只处理页面、目录、管理 API、验证码校验、授权签发与结算审计；安装包文件流量直接走独立 Go 节点。
- **配置管理**：运行时配置全部存储在 D1（由 `/admin` 管理），`server/wrangler.example.toml` 仅保留绑定与触发器基础设施，不写入 `[vars]` 业务参数。
- **下载选择**：`GET /api/releases` 的 `mirror.available` 继续按摘要返回节点编号数组，`mirror.nodeNames` 提供编号到公开名称的映射。`mirror.keys` 按 `captchaPriority` 设置排序，默认 `["turnstile","hcaptcha"]`，只包含完整配置的服务。`PATCH /api/admin/settings` 可在 `settings.captchaPriority` 中提交这两种服务的排列。
- **随机分配**：`POST /api/public/issue` 的 `node` 传空字符串表示随机，传节点编号表示手动指定。随机仅从符合库存、在线状态、配置同步、产品与地区限制的候选节点中选择，Durable Object 内串行分配。同一验证码的并发请求及重试复用已有授权，不重复随机。响应保留 `node` 编号，并增加用于界面展示的 `nodeName`。
- **验证码预加载**：`server/public/challenges.mjs` 并行加载所有已启用服务并各创建一个组件。切换节点或验证方式不会重新加载脚本或销毁组件，过期或错误会清除对应凭据，签发请求完成后重置已使用的验证方式。
- **协议与持久化**：
  - Worker 使用 Durable Object 按来源 IP 串行签发授权；D1 通过 `revision` + `If-Match` 做乐观并发控制。
  - Go 节点使用纯 Go SQLite（`modernc.org/sqlite`，无 CGO），崩溃恢复时将未确认的预留窗口计入 `lost`，避免超额发放；结算落盘后重试至中心确认。
  - 节点本地基于离线 DB-IP Lite Country CSV gzip 做 IPv4/IPv6 范围校验，不信任访客提交的 `CF-IPCountry` 或 `X-Forwarded-For`。

## 本地测试与验收

前置工具：Node.js 24、Go 1.27.5+。

```sh
# 1. 服务端单元测试
node --test

# 2. Go 节点检查与单元测试
cd node && go vet ./... && go test -count=1 ./... && cd ..

# 3. 隔离联调（需先安装测试依赖，不写入 lockfile）
npm install --prefix . --no-save --no-package-lock miniflare@4.20260730.0 esbuild@0.28.2 playwright-core@1.61.1 wrangler@4.176.0
node tests/cloud-smoke.cjs
node tests/cloud-smoke.cjs --migration
node tests/cloud-smoke.cjs --browser

# 4. Worker 打包校验
npx wrangler deploy --dry-run -c server/wrangler.example.toml
```

可选环境变量：
- `TEST_COUNTRY_DB`：指向真实 DB-IP CSV gzip 文件，在 `node/` 中额外运行 `TestRealCountryDB`。
- `BROWSER_CHANNEL`：浏览器测试默认使用系统 Edge，可设为 `chrome`。

联调使用临时 `workerd`、D1、Durable Objects、两个 Go 测试进程与本地测试包；外部验证码与 GitHub 响应均为固定测试数据，回环 HTTP 仅存在于测试代码。**切勿使用线上密钥运行自动化测试。**

## 本地打包

在 Windows PowerShell 5.1 或 PowerShell 7 下运行：

```powershell
# 仅构建（不附带地区库）
./scripts/build.ps1

# 附带已校验的 DB-IP Lite CSV gzip
./scripts/build.ps1 -CountryFile '路径\dbip-country-lite-YYYY-MM.csv.gz' -CountrySHA256 '已核对的64位SHA256'

# 指定输出目录（默认 dist/）
./scripts/build.ps1 -OutDir '路径\out'
```

产物包含 `installer-gateway-worker.zip`、`download-node-windows-amd64.zip`、`download-node-linux-amd64.zip`、`download-node-linux-arm64.zip` 及 `SHA256SUMS`。

> 若在 `server/` 或 `node/` 中新增、移动或重命名文件，请同步更新 `scripts/build.ps1` 与 `.github/workflows/release.yml`，保证本地打包与 CI 产物一致。

## GitHub Actions CI 与自动 Release

仓库内置两个工作流：

- **`.github/workflows/ci.yml`**（推送或 PR 到 `main` 时触发）：
  - `server`：Node.js 24 运行 `node --test`、`wrangler deploy --dry-run -c server/wrangler.example.toml`，以及隔离的 `tests/cloud-smoke.cjs` 和 `tests/cloud-smoke.cjs --migration`。
  - `node`：Go 环境运行 `go vet ./...`、`go test -count=1 ./...`，并验证 `linux/amd64`、`linux/arm64`、`windows/amd64` 的静态交叉编译（`CGO_ENABLED=0`）。
- **`.github/workflows/release.yml`**（推送匹配 `v*` 的标签，或手动 `workflow_dispatch` 触发）：
  - 先执行服务端单测、Go vet/test、`wrangler deploy --dry-run` 与 `cloud-smoke.cjs`（含 `--migration`）门禁，避免发布损坏版本。
  - 默认拉取当月（404 回退上月）DB-IP Lite Country CSV gzip，使用 `gzip -t` 与 `TestRealCountryDB` 校验后打包进 `data/country.csv.gz` 并写入含月份与 SHA-256 的 `data/DB-IP.txt`；若下载源临时不可用，会输出警告并继续构建，同时在 Release 说明中如实标注。
  - 构建并上传以下资产及 `SHA256SUMS`（Linux 二进制保留 `0755` 可执行权限）：
    - `installer-gateway-worker.zip`
    - `download-node-linux-amd64.zip`
    - `download-node-linux-arm64.zip`
    - `download-node-windows-amd64.zip`
    - `SHA256SUMS`
  - 推送 `v*` 标签时通过 `gh release` 自动创建或更新 GitHub Release（含校验清单与 `--generate-notes`；含 `-` 的标签自动标记为 Pre-release）。

发布新版本：

```sh
git tag v1.0.0
git push origin v1.0.0
```

## 提交规范

所有提交信息遵循 `<type>(<what changes>): <reason>` 格式，允许的 `<type>` 为 `feat`、`fix`、`refactor`、`ci`、`docs`，详见 [AGENTS.md](AGENTS.md)。

不要将真实密钥、私有迁移输入、SQLite 数据库、备份文件、验证码结果或已签发的下载 URL 提交到仓库。
