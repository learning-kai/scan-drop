ScanDrop Windows 后台剪贴板助手（零依赖）
========================================

作用：让 ScanDrop 网页在 Chrome/Edge 最小化或挂后台时，也能把手机发来的
文字、文本文件、图片（真实 PNG 位图）直接写入 Windows 系统剪贴板，
不用切回浏览器窗口，在微信/文档/编辑器里直接 Ctrl+V。

配置与使用方法：
1. 先编辑 allowed-origins.txt，填上你自己部署的 ScanDrop 地址（每行一个，末尾不要带 /）：
   例如：https://drop.example.com 或 http://192.168.1.10:8899
2. 启动方式（任选其一）：
   - 【推荐 · 永久静默后台+开机自启】双击 install-startup.bat
   - 【临时前台测试（带日志窗口）】双击 start-visible.bat
   - 【临时无黑框后台运行】双击 start-silent.vbs
3. 【卸载停止】双击 uninstall-startup.bat 即可彻底停止并清理自启。

浏览器防休眠建议：
- Chrome 地址栏打开 chrome://settings/performance
- 在「始终让这些网站保持活跃」中添加你的 ScanDrop 域名或 IP
- 首次连接本地助手时若 Chrome 弹出「允许访问本地网络设备」，点允许即可。

安全说明：
- 仅监听本机 127.0.0.1:18899，外部网络无法访问；
- 严格校验 allowed-origins.txt 白名单与自定义请求头，拒绝其他网站访问。
