# Noppa M4 开发起点

## M3 交接

基线 7c0e18d，Windows x64，Node 24.17.0。按 [路线图](../dev-docs/ROADMAP.md) 和 [验收表](../dev-docs/docs/acceptance.md)，可以开始 M4。

在仓库根目录运行 npm.cmd run typecheck 和 npm.cmd test。类型检查通过，71 项中 56 通过、15 跳过、0 失败。A01–03、A07–10、A14 和 AI01、AI02 相关测试通过。A07 覆盖重扫后人工锁，A08 使用模拟服务，A09 覆盖版本和副本，A10 覆盖区间和迟到的结束事件，A14 覆盖缩略图失败后的浏览与重试。

[既有实测](../dev-docs/M3-results.md) 记录了双引擎分段和两家在线服务通过。本轮未重跑实机、在线服务和 AI06。AI02 现有测试覆盖预算、锁与取消，尚需单独记录别名一致、零命中、多解和编号冲突下的推理次数与推荐结果。建议作为识别回归补测。可选模型增强不阻塞 M4。

## 第一批建议任务

1. Windows 先跑通从库中选择条目及版本、打开播放器、关闭并重启续播。复用 CLI 的播放操作和客户端控制器，Core 独占数据库。桌面采用 Electron + TypeScript，默认用 libmedia 播放。透明 WebView2 + 本地 libmpv 作为手动备用方案。
2. 优先实现 libmedia 控制，再与备用宿主 Bridge.cs 和 overlay.js 核对状态与命令。先测键盘和鼠标切换音轨、内外挂 ASS、全屏和焦点恢复。保留外部 mpv 对照。切换资源后丢弃上次加载的事件。
3. 接入章节或人工标记跳过，5 秒内可撤销。测试跨段、过期、切集、回拖后的进度。加入本地 XML 弹幕，验证暂停、变速与定位后同步，默认关闭外部匹配。

## A15 记录模板

使用隔离库和脱敏素材。每个平台单列系统、硬件、缩放、素材轨道与字体、操作、旧版差异、预期与实测、焦点、字幕和弹幕同步、退出残留进程。复测 A10–13，确认中间段结束和崩溃均不会误记看完。

| 环境 | 本轮状态 | 重点 |
| --- | --- | --- |
| Windows | 待测 | 多音轨 MKV、附件字体、透明层输入、多屏 DPI、全屏退出 |
| macOS | 待测 | 宿主合成、焦点与快捷键 |
| Linux | 待测 | 窗口系统、合成与焦点 |

## 桌面开发版

在仓库根目录用 Node 24.17.0 运行 npm.cmd run desktop。使用 CLI 已扫描的 NOPPA_DB，未设置时沿用默认库。旧库可能升级，请先用隔离库。Node 端运行 Core 和仅监听回环的临时 HTTP 服务，Electron 沙箱页面按每次加载生成的随机地址读取媒体。关闭窗口后退出服务。

本版使用本机已有实验资源，npm ci 不会安装它们。Windows 实测 Electron 30.5.1，仅用于本地验证。发布前需固定受支持的 Electron 版本、配套解码资源及其授权和打包方式。

- NOPPA_ELECTRON 指向 Electron 可执行文件，默认 .temp/electron/electron.exe。
- NOPPA_LAB 默认 .temp/attachment-control，其下需要 vendor/node_modules/@libmedia/avplayer/dist/umd 中的 avplayer.js 和数字分块，以及 libmedia/dist 下 decode、scale、resample、stretchpitch 的 SIMD wasm 文件。
- 备用播放调用已有 Windows 独立宿主。按 apps/native-lab/build.ps1 准备依赖并设置 NOPPA_NATIVE_HOST。解码失败后手动选择，避免重复启动会话。

在隔离库设置 NOPPA_DESKTOP_SMOKE=1 后运行 npm.cmd run desktop 会隐藏窗口，播放第一项并写入测试进度。仅在临时库使用，完成后移除该环境变量。Windows 上使用 FFmpeg libopenh264 生成 12 秒 320×180、30 fps 无声 MP4，三次独立启动停止位置为 600、1200、1800 毫秒，均未看完。此测试验证播放时钟推进与检查点持久化，未测首帧定位误差、声音、字幕、真实分段、备用入口或其他平台。
