# Installer Gateway

面向开源作者的**中国大陆安装包下载加速与防刷流量网关**。

当你的开源项目把二进制安装包（`.exe`、`.dmg`、`.AppImage`、`.deb` 等）托管在 GitHub Releases 时，大陆用户下载往往缓慢甚至中断。Installer Gateway 让你用 **Cloudflare Worker（总服务器）+ 自建 Go 节点（下载服务器）** 提升大陆用户下载速度，同时防止恶意用户刷爆节点流量：

- **海外用户零消耗**：默认直接 `302` 跳转到 GitHub Releases 原链。
- **流量不经过 Worker**：Worker 只负责下载页、后台、验证与签发授权；安装包流量全部走你的 Go 下载节点。
- **多层防刷**：Turnstile / hCaptcha 验证、Durable Object 按 IP 串行限频、一次性 `/d/<token>` 链接、**3 倍文件大小共享额度**（`HEAD` 不扣量，支持断点续传）、离线 DB-IP 地区校验与 SHA-256 校验。

```mermaid
flowchart LR
    U["用户浏览器"] --> W["总服务器 (Cloudflare Worker)"]
    U -- "海外直链" --> GH["GitHub Releases"]
    N["下载服务器 (Go 节点 + SQLite)"] -- "出站 HTTPS 控制面" --> W
    N -- "同步安装包" --> GH
    U -- "一次性 /d/ 加速链接" --> N
```

## 快速上手

从 [GitHub Releases](https://github.com/vestibule-dev/download-gateway/releases) 下载 `installer-gateway-worker.zip` 和对应平台的 `download-node-*.zip`（或直接使用仓库内的 `server/` 与 `node/`）。

### 1. 部署总服务器（Cloudflare Worker）

```sh
cd installer-gateway   # 若使用仓库源码，改为 cd server
wrangler login
wrangler d1 create download-releases
cp wrangler.example.toml wrangler.toml
# 将 database_id 替换为上一步返回的实际值

wrangler d1 execute download-releases --remote --file=sql/releases.sql
wrangler d1 execute download-releases --remote --file=sql/management.sql
wrangler deploy
wrangler secret put RELEASE_ADMIN_TOKEN   # 输入至少 32 随机字节密钥
```

为 Worker 绑定自定义 HTTPS 域名（如 `https://download.example.com`）。

### 2. 初始化管理后台

访问 `https://download.example.com/admin`，使用 `RELEASE_ADMIN_TOKEN` 登录：

1. 创建产品并填写公开 GitHub 仓库（`owner/repository`）。
2. 在「验证码配置」填入 Turnstile 或 hCaptcha 的 Site Key / Secret Key 与验证域名。
3. 在「下载策略」确认地域限制（默认 `CN`）、限频与海外跳转规则。
4. 在「下载节点」创建节点（填写节点 HTTPS 源地址并勾选产品），下载生成的两行 `.env`。

### 3. 启动下载服务器（Go 节点）

解压 `download-node-<平台>.zip` 到独立工作目录，用后台下载的两行 `.env` 覆盖模板：

```dotenv
CENTER_URL=https://download.example.com
NODE_REGISTER_TOKEN=后台生成的节点专属密钥
```

若启用地区限制，确认 `data/country.csv.gz` 已存在（Release 包通常已附带）。Linux 下授权并启动：

```sh
chmod 600 .env && chmod +x download-node
./download-node
```

反向代理**推荐使用 Caddy**（自动 HTTPS，仅暴露 `/d/*` 并覆盖 `X-Real-IP`）：

```caddyfile
dl-node.example.com {
    handle /d/* {
        reverse_proxy 127.0.0.1:8801 {
            header_up X-Real-IP {remote_host}
            flush_interval -1
        }
    }
    handle {
        respond 404
    }
}
```

### 4. 导入版本并验证

在后台「产品管理 → 读取 GitHub」确认并上架安装包资产，等待节点心跳同步完成后，访问 `https://download.example.com/download?product=<标识>` 测试下载。

## 详细文档（Wiki）

完整配置、Nginx 方案、API、迁移升级与运维规范均已整理到项目 Wiki：

- [文档首页](https://github.com/vestibule-dev/download-gateway/wiki)
- [部署总服务器（Cloudflare Workers）](https://github.com/vestibule-dev/download-gateway/wiki/Deploy-Worker)
- [部署下载服务器（Go 节点）](https://github.com/vestibule-dev/download-gateway/wiki/Deploy-Node)（含 DB-IP 地区库、Caddy / Nginx 配置、结算与运维规则）
- [产品发布与管理接口](https://github.com/vestibule-dev/download-gateway/wiki/Publishing-and-API)（含 CI/CD 自动发布接口）
- [备份、升级迁移与密钥轮换](https://github.com/vestibule-dev/download-gateway/wiki/Upgrade-and-Maintenance)
- [上线前检查清单与安全提示](https://github.com/vestibule-dev/download-gateway/wiki/Launch-Checklist)

---

参与代码开发、测试或查看 CI/Release 流程，请参阅 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [AGENTS.md](AGENTS.md)。

IP 地理位置数据来源：[IP Geolocation by DB-IP](https://db-ip.com/)（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）。
