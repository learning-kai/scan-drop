# ScanDrop · 跨网络扫码传文件、拍照直传与剪贴板同步

打开网页即可连接，**手机端零安装**（系统相机 / 微信扫一扫或输入房间码即进），支持 **WebRTC P2P 优先直连 + WebSocket 断点无感中转**、**手机拍照片直传电脑**、**双向批量传文件**、**自动复制剪贴板（含 Windows 后台无焦点写入文字与图片）** 以及 **AES-256-GCM 端到端加密**。

---

## 核心特性

### 1. 扫码即连 & 手动房间码入房
- 自动生成配对二维码与 8 位房间号，支持一键 **复制链接** 或 **复制码**。
- 支持 **手动输入房间码加入**（4 位以上任意字母/数字/`-`/`_`，自动忽略大小写）或直接粘贴完整配对链接。
- 零第三方 CDN / 外链资源（二维码生成器与全部样式本地内置），国内直接打开即可使用。

### 2. WebRTC P2P 优先 + WebSocket 无感保底
- **进房 0 秒即通**：无需等待 P2P 握手，两台设备一入房即可通过 WebSocket 实时互传，同时后台静默建立 WebRTC DataChannel。
- **多维度第一性原理打洞优化**：
  - **双栈 IPv4 + IPv6 STUN**：即使 Chrome / Safari 默认通过 mDNS（`.local`）隐藏本机 IPv6，也能通过双栈 STUN 反射出双方真实公网 IPv6，跨运营商跳过 IPv4 NAT 直接秒连；
  - **对称型 NAT 步长预测** & **校园/企业多出口 IP 池邻近地址预测**；
  - **15 秒多网卡探测窗口** + `iceCandidatePoolSize` 预收集 + RFC 8838 End-of-Candidates 完整 Trickle ICE。
- **大文件中途断 P2P 自动续传**：P2P 与 WebSocket 共享统一分片与连续确认（`contiguousIndex`）状态机；若大文件传到一半 P2P 断开或卡顿，发送端自动从断点无缝切换至 WebSocket 发完剩余分片（卡片标注 `P2P→中转`），接收端自动拼成完整文件。
- **后台静默自动升级 P2P**：
  - 监听 `navigator.connection`、`online` 与 `visibilitychange` 事件，网络切回 Wi-Fi / 5G 时自动后台探测；
  - 辅以 **`25s → 45s → 1.5m → 3m → 5m`** 指数退避静默重探（切后台自动暂停、传文件时主动避让、探测期间不闪烁 UI），一旦打通立刻丝滑切绿。
- **透明链路状态显示**：实时区分并展示 `P2P 局域网直连` / `P2P Tailscale 直连` / `P2P IPv6 直连` / `P2P 跨网直连` / `服务器中转保底`（附带具体网络原因诊断，点击状态条可随时手动重测）。

### 3. 剪贴板自动复制 + Windows 后台剪贴板助手
- **收到自动复制开关**：支持收到 **文字消息、文本文件（≤ 2MB）、图片（HTTPS 原生 PNG 位图）** 后自动写入系统剪贴板；每条记录也均配有手动复制按钮。
- **窗口焦点兜底**：若因页面未聚焦导致浏览器拦截剪贴板写入，切回浏览器窗口会自动补写（或点击顶部提示横幅即可复制）。
- **Windows 后台剪贴板助手（`win-clip-bridge/`）**：针对浏览器「最小化/未聚焦时禁止写剪贴板」的沙盒限制，内置零依赖 PowerShell 本地桥接助手（仅监听 `127.0.0.1:18899` + 严格 `Origin` 白名单），安装后即使把 Chrome 最小化到任务栏，手机发来的文字和图片也能直接写入 Windows 系统剪贴板，在微信/文档里直接 `Ctrl+V`。

### 4. 隐私与端到端加密
- 服务器仅在内存中实时流式转发，**不落盘保存任何用户文件**。
- 在 HTTPS 环境下扫码配对自动启用 **AES-256-GCM 端到端加密**（密钥仅保存在 URL `#k=` 片段中，不发往服务器）；当存在手动输码或 HTTP 接入的设备时自动协商切换为兼容直传模式。

---

## 快速部署

### 方式一：Node.js 直接运行（推荐，Node 18+）

```bash
npm install --omit=dev
PORT=8899 node server.mjs
```

- 放行服务器安全组 / 防火墙的 TCP `8899` 端口（也可自行改为其他端口）。
- 浏览器访问 `http://<你的服务器IP>:8899` 即可使用。
- 可选原生 TLS：传入 `TLS_CERT=/path/cert.pem TLS_KEY=/path/key.pem PORT=8443 node server.mjs`。

### 方式二：Docker Compose 一键启动

```bash
docker compose up -d --build
```

### 方式三：搭配 Caddy 挂载 HTTPS（推荐，解锁原生图片剪贴板 & 端到端加密）

前端静态资源与 WebSocket 均已采用相对路径，支持直接挂在根目录或任意子路径（如 `/drop/`）：

```caddy
your-domain.example {
    @dropRoot path /drop
    redir @dropRoot /drop/ 308

    handle_path /drop/* {
        reverse_proxy 127.0.0.1:8899 {
            flush_interval -1
            header_down X-Accel-Buffering "no"
        }
    }
}
```

### 方式四：Cloudflare Workers 免费部署（自带 HTTPS 443）

已内置 SQLite Durable Objects（`src/worker.js` + `wrangler.jsonc`）：

```bash
npm install
npx wrangler login
npx wrangler deploy
```

---

## Windows 后台自动复制助手使用说明

如果你希望 **Chrome / Edge 最小化或挂后台时** 也能自动复制手机发来的文字和图片：

1. 进入 `win-clip-bridge/` 目录（或从网页端开启「收到自动复制」后直接下载 `ScanDrop-WinClipBridge.zip` 并解压）。
2. 编辑 `allowed-origins.txt`，添加你部署的 ScanDrop 访问地址（每行一个，**末尾不要带 `/`**），例如：
   ```text
   https://your-domain.example
   http://192.168.1.10:8899
   ```
3. 运行任一启动脚本：
   - **永久静默后台 + 开机自启（推荐）**：双击 `install-startup.bat`
   - **带日志窗口前台测试**：双击 `start-visible.bat`
   - **卸载并停止后台进程**：双击 `uninstall-startup.bat`
4. 在 Chrome 中打开 `chrome://settings/performance`，将你的 ScanDrop 域名/IP 加入 **「始终让这些网站保持活跃」**，防止后台标签页被省电休眠。

> 如果你自部署修改了 `win-clip-bridge/allowed-origins.txt`，可以运行 `node scripts/pack-win-bridge.mjs` 重新生成 `public/ScanDrop-WinClipBridge.zip` 供网页直接下载。

---

## 项目结构

```text
scan-drop/
├── server.mjs                      # Node.js 静态文件 + WebSocket 房间信令/中转服务
├── public/
│   ├── index.html                  # 前端页面
│   ├── app.js                      # WebRTC P2P + WS 无感切换 + 端到端加密 + 剪贴板逻辑
│   ├── styles.css                  # 响应式界面样式
│   ├── qrcode.js                   # 内置本地二维码生成器
│   └── ScanDrop-WinClipBridge.zip  # 供网页下载的 Windows 后台剪贴板助手压缩包
├── win-clip-bridge/                # Windows 后台剪贴板助手源码（零依赖 PowerShell）
│   ├── ScanDropClipBridge.ps1
│   ├── allowed-origins.txt
│   ├── install-startup.bat
│   ├── uninstall-startup.bat
│   ├── start-visible.bat
│   ├── start-silent.vbs
│   └── README.txt
├── scripts/
│   └── pack-win-bridge.mjs         # 重新打包 public/ScanDrop-WinClipBridge.zip
├── src/worker.js                   # Cloudflare Workers + Durable Objects 适配版本
├── wrangler.jsonc                  # Cloudflare Workers 配置
├── Dockerfile
└── docker-compose.yml
```

## License

MIT
