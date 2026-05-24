<p align="right"><b>中文</b> | <a href="README.md">English</a></p>

# Web Claude Terminal

轻量级 Web 终端应用，用于在手机浏览器中远程访问 Claude Code 和 Shell。

## 功能

- 密码登录 + Google Authenticator 2FA
- 恢复码登录（2FA 设备丢失时可用）
- 多项目同时打开（每个项目独立终端，互不干扰）
- Claude 和 Shell 双 Tab 终端
- Claude 会话自动续接（`--continue`，首次进入新会话，后续自动恢复，可在设置中关闭）
- 手机友好的虚拟键盘（粘贴、Tab、方向键、Ctrl+C、翻页等）
- 输入框与终端实时双向同步（输入框跟随终端光标，终端跟随输入框）
- Shell 兼容：支持 Bash、Fish 等多种 Shell
- Starship 提示符智能识别（自动跳过 `❯` 等装饰字符，只同步实际命令）
- Fish 自动补全同步（按 `→` 接受灰度补全后自动同步到输入框）
- Nerd Font 图标渲染（JetBrainsMono Nerd Font，完美显示 Starship/ls 图标）
- WebSocket 断线自动重连
- Session 持久化（文件存储，重启不丢失登录状态）
- 设置页支持修改密码、启用/禁用 2FA、查看恢复码剩余数量
- 安全加固（CSP、请求限流、超时、安全头）
- 自带 `systemd` 和 Nginx 部署配置

## 安装

```bash
git clone https://github.com/yourname/web-claude-terminal.git
cd web-claude-terminal
npm install
```

## 配置

复制并编辑 `.env` 文件：

```bash
cp .env.example .env
```

必须设置：

```env
WEB_TERMINAL_PASSWORD=your_secure_password_here
```

可选设置：

```env
# 会话密钥（不设置则每次启动自动生成，生产环境建议固定）
WEB_TERMINAL_SESSION_SECRET=

# 工作区根目录（默认 ~/projects）
WEB_TERMINAL_WORKSPACE_ROOT=

# Shell（默认优先使用 $SHELL，其次回退到 /bin/bash）
WEB_TERMINAL_SHELL=/usr/bin/fish

# 监听地址和端口
HOST=127.0.0.1
PORT=8765
```

说明：

- 本地开发可直接访问 `http://127.0.0.1:8765`
- 公开部署请放在 HTTPS 反向代理后，例如 Nginx + Certbot
- `data/` 目录存放运行时状态，不应提交到 Git

生成固定 Session Secret：

```bash
openssl rand -hex 32
```

## 启动

```bash
# 生产模式
npm start

# 开发模式（自动重启）
npm run dev
```

本地开发访问 `http://127.0.0.1:8765`。
生产环境请通过 HTTPS 域名访问。

## systemd 部署

```bash
sudo cp deploy/web-claude-terminal.service /etc/systemd/system/
sudo nano /etc/systemd/system/web-claude-terminal.service
sudo systemctl daemon-reload
sudo systemctl enable --now web-claude-terminal
sudo journalctl -u web-claude-terminal -f
```

## Nginx 反代

```bash
sudo cp deploy/nginx.conf /etc/nginx/sites-available/web-claude-terminal
sudo nano /etc/nginx/sites-available/web-claude-terminal
sudo ln -s /etc/nginx/sites-available/web-claude-terminal /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

## HTTPS

```bash
sudo apt install certbot python3-certbot-nginx
sudo certbot --nginx -d your-domain.com
```

## 安全特性

| 特性 | 说明 |
|------|------|
| 密码保护 | 除登录页外，其余页面均需登录访问 |
| 2FA | 可选 Google Authenticator，支持恢复码 |
| 请求限流 | 5 次/5 分钟，持久化存储 |
| Session 持久化 | 文件存储，重启不丢失 |
| CSP 安全头 | 限制脚本、样式、图片和字体来源 |
| API 超时 | `/api/*` 请求 30 秒超时返回 |
| 路径校验 | 防止越权访问工作区外目录 |
| 项目隔离 | 只能删除网页创建的项目 |
| 空闲清理 | 2 小时无活动自动关闭终端 |

## 架构

```text
Browser (xterm.js) <-WebSocket-> Node.js (Express + node-pty) <-PTY-> claude / fish
```

- 前端：原生 HTML/CSS/JS + xterm.js + FitAddon，Catppuccin Mocha 主题
- 后端：Express + WebSocket (`ws`) + `node-pty`
- 认证：`express-session` + 文件 Session 存储 + `speakeasy` TOTP
- 部署：`systemd` 守护进程 + Nginx 反代

## 常见问题

### 找不到 `claude` 命令

确保 `claude` 已经在系统 `PATH` 中：

```bash
which claude
```

### `node-pty` 安装失败

```bash
# Debian/Ubuntu
sudo apt install build-essential python3
npm install
```

### WebSocket 连接失败

检查 Nginx 的 WebSocket upgrade headers 和防火墙设置。

### 本地开发能访问但登录状态不保留

确认你使用的是当前版本代码。本项目在本地 HTTP 开发环境下也支持 session cookie；生产环境仍建议放在 HTTPS 反向代理后使用。

## License

MIT，详见仓库根目录的 `LICENSE` 文件。

## Roadmap

- [ ] 支持自定义终端主题
- [ ] 终端输出搜索
- [ ] 文件管理器（上传/下载）
- [ ] 多用户支持（独立密码和项目隔离）
- [ ] 终端录制与回放
- [ ] 手机端手势操作优化
- [ ] Docker 容器化部署
