# Installer Gateway

Cloudflare Worker 提供 `/admin`、`/download`、发布和授权 API。D1 保存配置、版本、授权、结算和审计；Durable Objects 按来源 IP 串行签发；Cron 关闭过期未领取授权。Go 节点从公开 GitHub Releases 同步安装包，在本机校验、下载计量并通过 SQLite 持久化结算。文件流量不经过 Worker。

## 开始使用

1. 阅读 [生产部署与迁移](DEPLOY.md)。部署 Worker，绑定 D1、`AUTHORITY`、静态资源和 Cron，只设置 `RELEASE_ADMIN_TOKEN`。
2. 打开 `/admin`，完成初始化向导：创建产品和仓库，设置验证码和下载策略，创建下载节点并选择产品。
3. 把后台生成的两行 `.env` 放入独立节点工作目录。使用地区限制时，随部署安装 `data/country.csv.gz`。启动 `download-node` 或 `download-node.exe`。
4. 在版本管理登记安装包，或在产品管理读取 GitHub 资产后确认导入。检查节点库存和 `/download?product=client`。日常修改均不需要重新部署 Worker。

## 项目结构

| 路径 | 用途 |
|---|---|
| `edge.mjs`、`public/` | Worker 入口、中文后台与用户下载页 |
| `admin.mjs`、`config.mjs` | 管理员会话、配置、版本校验与加密 |
| `authorization.mjs`、`captcha.mjs`、`releases.mjs` | 授权计量、验证码、产品分发和节点协议 |
| `releases.sql`、`management.sql`、`verify.sql` | 生产基础表、增量迁移、只读核对 |
| `maintenance.mjs` | 一次性旧配置导入与管理员密钥轮换 |
| `*.go` | Go 独立节点、地域策略、SQLite、同步与结算 |
| `cloud-smoke.cjs` | 隔离的 workerd、D1、DO、Go 和浏览器验收 |
| `build.ps1` | 生成 Worker 部署包、Windows/Linux amd64 节点包及校验清单 |

不要将真实密钥、私有迁移输入、数据库、备份、验证码结果或已签发的 URL 提交到仓库。线上迁移前请先在隔离副本演练。
