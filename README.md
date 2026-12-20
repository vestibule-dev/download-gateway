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

从 [GitHub Releases](https://github.com/vestibule-dev/installer-gateway/releases) 下载 `installer-gateway-worker.zip` 和对应平台的 `download-node-*.zip`（或直接使用仓库内的 `server/` 与 `node/`）。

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

已有部署升级本次下载页与验证码优先级功能，只需更新 Worker 代码和静态资源后运行 `wrangler deploy`，无需执行额外 SQL。新设置沿用现有 `gateway_config.settings` JSON 存储，旧配置自动采用 Turnstile 优先。

为 Worker 绑定自定义 HTTPS 域名（如 `https://download.example.com`）。

### 2. 初始化管理后台

访问 `https://download.example.com/admin`，使用 `RELEASE_ADMIN_TOKEN` 登录：

1. 创建产品并填写公开 GitHub 仓库（`owner/repository`）。
2. 在「验证码配置」填入 Turnstile 或 hCaptcha 的 Site Key / Secret Key 与验证域名，可同时启用两者。默认 Turnstile 优先，也可调整优先级。
3. 在「下载策略」确认地域限制（默认 `CN`）、限频与海外跳转规则。
4. 在「下载节点」创建节点（填写节点 HTTPS 源地址并勾选产品），下载生成的两行 `.env`。

### 3. 启动下载服务器（Go 节点）

在节点服务器（以 Debian / Ubuntu 为例）上安装依赖：

```sh
sudo apt update && sudo apt install caddy unzip wget -y
```

创建 `/opt/installer-gateway`，下载并解压 `download-node-<平台>.zip`（以下以 `linux-amd64` 为例，ARM64 服务器请将 `linux-amd64` 替换为 `linux-arm64`；Release 压缩包内会自带一层 `download-node/` 目录，解压后的实际目录为 `/opt/installer-gateway/download-node`）：

```sh
sudo mkdir -p /opt/installer-gateway
cd /opt/installer-gateway
sudo wget -O download-node-linux-amd64.zip https://github.com/vestibule-dev/installer-gateway/releases/latest/download/download-node-linux-amd64.zip
sudo unzip download-node-linux-amd64.zip
cd /opt/installer-gateway/download-node
```

> 若服务器在国内直连 GitHub 较慢，可先在本地下载 `download-node-<平台>.zip` 上传到 `/opt/installer-gateway` 后再执行 `sudo unzip download-node-<平台>.zip`。

用后台下载的两行 `.env` 覆盖 `/opt/installer-gateway/download-node/.env`（替换为你自己的总服务器域名与节点密钥）：

```sh
sudo tee /opt/installer-gateway/download-node/.env >/dev/null <<'EOF'
CENTER_URL=https://download.example.com
NODE_REGISTER_TOKEN=后台生成的节点专属密钥
EOF
```

若启用地区限制，确认 `data/country.csv.gz` 已存在（Release 包通常已附带），创建专用的非 root 系统用户 `installer-gateway` 并收紧文件权限：

```sh
sudo ls -la /opt/installer-gateway/download-node/data/
sudo useradd --system --no-create-home --shell /usr/sbin/nologin installer-gateway
sudo chown -R root:installer-gateway /opt/installer-gateway/download-node
sudo chmod 750 /opt/installer-gateway/download-node /opt/installer-gateway/download-node/download-node
sudo chmod 640 /opt/installer-gateway/download-node/.env
sudo chown -R installer-gateway:installer-gateway /opt/installer-gateway/download-node/data /opt/installer-gateway/download-node/packages
sudo chmod 700 /opt/installer-gateway/download-node/data /opt/installer-gateway/download-node/packages
```

写入 systemd 服务文件 `/etc/systemd/system/download-node.service`：

```sh
sudo tee /etc/systemd/system/download-node.service >/dev/null <<'EOF'
[Unit]
Description=Installer Gateway Download Node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=installer-gateway
Group=installer-gateway
WorkingDirectory=/opt/installer-gateway/download-node
ExecStart=/opt/installer-gateway/download-node/download-node
Restart=always
RestartSec=5
LimitNOFILE=65536
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
```

重载配置，启动服务并设置开机自启：

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now download-node
sudo systemctl status download-node
```

如需查看运行日志：

```sh
sudo journalctl -u download-node -f
```

配置反向代理（**推荐使用 Caddy**，自动 HTTPS，仅暴露 `/d/*` 并覆盖 `X-Real-IP`；记得将 `dl-node.example.com` 替换为你的节点域名）：

```sh
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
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
EOF
sudo systemctl enable --now caddy
sudo systemctl reload caddy
```

### 4. 导入版本并验证

在后台「产品管理 → 读取 GitHub」确认并上架安装包资产，等待节点心跳同步完成后，访问 `https://download.example.com/download?product=<标识>` 测试下载。

下载页优先展示加速下载，默认选择「随机节点」，由服务端在当前安装包可用且符合地区限制的节点中随机分配，也可按节点名称手动选择。完成验证码后获取专属下载链接。GitHub Releases 免验证原链保留在加速下载区域下方。海外自动跳转 GitHub 的策略保持不变，可在后台关闭。

已启用的 Turnstile 与 hCaptcha 会并行加载脚本并预先创建验证组件，切换方式时保留各自尚未过期的验证状态。未配置的验证码不会加载。

## 详细文档（Wiki）

完整配置、Nginx 方案、API、迁移升级与运维规范均已整理到项目 Wiki：

- [文档首页](https://github.com/vestibule-dev/installer-gateway/wiki)
- [部署总服务器（Cloudflare Workers）](https://github.com/vestibule-dev/installer-gateway/wiki/Deploy-Worker)
- [部署下载服务器（Go 节点）](https://github.com/vestibule-dev/installer-gateway/wiki/Deploy-Node)（含 DB-IP 地区库、Caddy / Nginx 配置、结算与运维规则）
- [产品发布与管理接口](https://github.com/vestibule-dev/installer-gateway/wiki/Publishing-and-API)（含 CI/CD 自动发布接口）
- [备份、升级迁移与密钥轮换](https://github.com/vestibule-dev/installer-gateway/wiki/Upgrade-and-Maintenance)
- [上线前检查清单与安全提示](https://github.com/vestibule-dev/installer-gateway/wiki/Launch-Checklist)

---

参与代码开发、测试或查看 CI/Release 流程，请参阅 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [AGENTS.md](AGENTS.md)。

IP 地理位置数据来源：[IP Geolocation by DB-IP](https://db-ip.com/)（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）。
