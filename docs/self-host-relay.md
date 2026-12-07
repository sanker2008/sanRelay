# 自建 HTTPS 中继

手机浏览器通过自建中继连接运行 sanRelay 的 Windows 电脑。Codex、Antigravity 及其登录状态留在 Windows，服务器只运行 sanRelay 中继和 HTTPS 反向代理。部署者使用自己的域名，访问流量走自己的服务器。

下面以使用 systemd 的 Ubuntu 服务器为例。把命令和配置中的 `relay.example.com` 换成自己的域名。建议使用独立子域名，因为桌面端填写的是 HTTPS 根地址。

## 1. 准备域名和服务器

- 给域名设置指向服务器公网 IPv4 的 A 记录。若同时使用 AAAA 记录，确认服务器的 IPv6 可达，并给下方 Nginx 配置加上 `listen [::]:80;`。
- 云安全组和系统防火墙开放 TCP `80` 和 `443`。保留已有的 SSH 管理规则。中继端口 `18766` 仅供本机 Nginx 使用。
- 在服务器安装 Node.js 22 或更新版本及 npm，确认 `command -v node`、`node --version` 和 `npm --version`。准备一个系统服务用户可执行的 Node.js 路径，例如 `/usr/bin/node`。
- 获取完整项目源码并进入项目根目录。确认包含 `relay/`、`web/`、`lib/access.mjs` 和 npm 锁文件。

## 2. 安装并启动中继

在项目根目录用普通用户安装依赖，再将中继运行文件复制到服务器目录。

```bash
npm ci --omit=dev
sudo useradd --system --user-group --shell /usr/sbin/nologin codex-link
sudo install -d -m 0755 /opt/codex-link/lib
sudo cp -R relay web node_modules /opt/codex-link/
sudo install -m 0644 lib/access.mjs /opt/codex-link/lib/access.mjs
```

服务账号已存在时，可以跳过 `useradd`。第一次部署时执行以下命令生成 Cookie 签名密钥。环境文件由 root 持有，权限为 `0600`。备份并保留该密钥，替换密钥后手机需要重新配对。

```bash
sudo install -d -m 0750 /etc/codex-link
sudo bash -c '
  set -e
  umask 077
  if [ ! -e /etc/codex-link/relay.env ]; then
    key=$(openssl rand -hex 32)
    printf "CLINK_PUBLIC_ORIGIN=https://relay.example.com\nCLINK_COOKIE_KEY=%s\nPORT=18766\n" "$key" \
      > /etc/codex-link/relay.env
  fi
'
```

将以下内容保存为 `/etc/systemd/system/codex-link-relay.service`。如果 Node.js 装在其他系统路径，修改 `ExecStart` 中的可执行文件路径。

```ini
[Unit]
Description=sanRelay HTTPS relay
After=network.target

[Service]
Type=simple
User=codex-link
Group=codex-link
WorkingDirectory=/opt/codex-link
EnvironmentFile=/etc/codex-link/relay.env
ExecStart=/usr/bin/node /opt/codex-link/relay/server.mjs
Restart=on-failure
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now codex-link-relay
sudo systemctl status codex-link-relay --no-pager
```

## 3. 配置 Nginx 和 HTTPS

Ubuntu 可安装 Nginx 和 Certbot 的 Nginx 插件。服务器已有 Certbot 时，沿用原安装方式。

```bash
sudo apt update
sudo apt install nginx certbot python3-certbot-nginx
```

将以下内容保存为 `/etc/nginx/sites-available/codex-link`。Ubuntu 默认在 `http` 块中加载 `sites-enabled`。两个 `map` 和限流配置与 `server` 同级。

```nginx
map $http_upgrade $clink_connection_upgrade {
    default upgrade;
    ''      close;
}

map $uri $clink_entry_ip {
    default "";
    /link/connect $binary_remote_addr;
    "~^/link/[a-f0-9]{32}/claim$" $binary_remote_addr;
}

limit_req_zone $clink_entry_ip zone=clink_entry:10m rate=1r/s;

server {
    listen 80;
    server_name relay.example.com;

    location /link/ {
        limit_req zone=clink_entry burst=20 nodelay;
        limit_req_status 429;
        access_log off;
        client_max_body_size 13m;

        proxy_pass http://127.0.0.1:18766;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $clink_connection_upgrade;

        proxy_buffering off;
        proxy_read_timeout 120s;
    }

    location / {
        return 404;
    }
}
```

`proxy_pass` 保留原始 `/link/` 路径和查询参数。WebSocket 用于连接 Windows，关闭响应缓冲可让浏览器及时收到 SSE 事件。示例只对电脑连接和手机配对提交限流，并关闭了 `/link/` 的访问日志，减少记录设备地址。

```bash
sudo ln -s /etc/nginx/sites-available/codex-link /etc/nginx/sites-enabled/codex-link
sudo nginx -t
sudo systemctl enable --now nginx
sudo systemctl reload nginx
sudo certbot --nginx --redirect -d relay.example.com
sudo certbot renew --dry-run
```

## 4. 验证并连接客户端

在服务器上请求回环地址，再从外部请求 HTTPS 地址。两条命令都应返回 `200`。这里使用的是静态页面路由示例，成功时说明网页资源可达。

```bash
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18766/link/00000000000000000000000000000000/
curl -fsS -o /dev/null -w '%{http_code}\n' https://relay.example.com/link/00000000000000000000000000000000/
```

1. 在已配置 Codex 或 Antigravity 的 Windows 电脑上打开 sanRelay。进入「连接设置」，填入 `https://relay.example.com`，点击「测试连接」检查 HTTPS 配对入口。测试成功后点「保存设置」。
2. 用控制面板的「停止服务」和「启动服务」重启网页服务。若服务当前已停止，直接启动即可。
3. 打开「远程访问」，确认中继连接成功。用手机移动数据扫码，在电脑上批准配对。在手机上打开会话并发送一条测试消息，确认回复可以流式显示。换域名后需要使用新的二维码。

如果想让安装包默认使用自己的域名，在装有 Node.js 和 npm 的 Windows x64 构建机上，从项目根目录运行下面两条命令，输出文件为 `dist/sanRelay-Setup.exe`。构建通用版时省略 `-RelayOrigin` 参数。使用现有安装包时，可在「连接设置」修改地址，或清空并保存以停用中继；重启网页服务后生效。

```powershell
npm ci
.\desktop\package.ps1 -RelayOrigin https://relay.example.com
```

## 排查问题

| 现象 | 检查项 |
| --- | --- |
| 本机测试返回连接错误 | 用 `sudo journalctl -u codex-link-relay -n 50 --no-pager` 查看启动日志，检查 Node.js 路径、依赖文件和环境文件。 |
| 外部 HTTPS 请求失败 | 检查 DNS、云安全组、防火墙和证书，运行 `sudo nginx -t` 检查生效配置。 |
| 网页能打开，控制面板显示中继离线 | 检查网页服务是否已经重启，以及 Nginx 是否原样转发 `/link/connect` 和 WebSocket 升级请求。 |
| 手机提交配对返回 `403` | 检查服务器的 `CLINK_PUBLIC_ORIGIN` 是否与手机打开的 HTTPS 根地址完全一致，再在电脑上生成新的二维码。 |
| 图片上传返回 `413` 或回复长时间不刷新 | 确认前置代理均允许 13 MiB 请求体，并检查 Nginx 的 `proxy_buffering off` 设置。 |

## 公开部署前

中继会终止 TLS 并转发会话内容，应使用自己信任的服务器。手机查看会话仍受 Windows 端的配对和撤销控制。当前中继支持任意安装的 sanRelay 客户端发起连接，入口限流只能限制单个来源的请求速率。公网部署时应关注带宽和流量费用。

分享项目时，确保给对方的是包含中继实现的源码版本。服务器环境文件、电脑的 `.runtime/` 和本地打包生成的 `distribution.json` 都应留在各自环境。
