# Noppa

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](../LICENSE) [![declauded](https://raw.githubusercontent.com/delip/declauded/main/declauded.svg)](https://github.com/delip/declauded)

[English](../README.md)

Noppa 是一款本地优先的媒体库和播放器，面向动画、电影和电视剧。你可以添加本机目录或已挂载的网络共享目录。媒体库和观看记录保存在本机，原始文件保持不变。

**M3 预览版** · 目前主要通过命令行使用，扫描、文件名识别和续播都可以离线完成。Windows 播放器处于实验阶段，桌面媒体库界面和远程服务仍在规划中。

## 扫描目录

请使用 **Node.js 24.17.0 或更高版本**，在仓库根目录运行命令。CLI 直接运行 TypeScript，使用 Node 内置的 SQLite。扫描前无需安装依赖或构建。

默认数据库为 `~/.noppa/library.sqlite`。打开旧库可能会原地升级，请先备份。试用时可将 `NOPPA_DB` 指向媒体目录外的新数据库文件，后续命令沿用同一设置。分享输出前请隐去本地路径。

以下示例使用 PowerShell 7。请将 `./videos` 换成已有目录。第一条命令会保存 `add` 返回的媒体源 ID。

~~~powershell
$source = (node apps/cli/main.ts add "./videos" | ConvertFrom-Json).id
node apps/cli/main.ts scan $source
node apps/cli/main.ts list $source
~~~

扫描按扩展名查找视频，跳过符号链接和外挂字幕。可在另一个终端运行 `node apps/cli/main.ts status` 查看进度。按 Ctrl+C 会在目录边界停止，已提交的结果会保留。退出码 2 表示扫描未完成，1 表示命令出错。

用 `sources` 找回媒体源 ID，目录变化后再次运行 `scan`。文件缺失时仍保留记录。扫描比较文件大小和修改时间，如果替换前后两者都相同，可能无法发现变化。可以用 `verify` 和 `linkCopy` 核验并手动关联副本。

## 识别与整理

运行 `worker` 处理排队任务。内置的 noppa-parser v0.1.0-rc.1 使用 CPU 推理，无需 Python 或 CUDA。要分析音轨、字幕轨和时长并生成缩略图，请将 `ffprobe` 和 `ffmpeg` 加入 PATH。可用 `jobs` 查看失败任务。

~~~powershell
node apps/cli/main.ts worker
node apps/cli/main.ts jobs
node apps/cli/main.ts items
~~~

从 `items` 的结果中选取一个**条目 ID**（默认显示前 50 条）。结构化命令接收一个 JSON 对象。以下示例使用 PowerShell 7.3 或更高版本，查看原始文件名证据和候选结果。

~~~powershell
$item = 'REPLACE_WITH_ITEM_ID'
$query = @{item=$item} | ConvertTo-Json -Compress
node apps/cli/main.ts detail $query
node apps/cli/main.ts review $query
~~~

- 用 `confirm` 确认候选结果，或用 `edit` 修正并锁定字段。`unlock` 可恢复更新。你可以将剧集归入作品，再将相关作品按顺序编入系列。

- 在线查询可选。访问 Bangumi 或 TMDB 前，需用 `authorize` 按媒体源和服务商授权。TMDB 还需要设置 `NOPPA_TMDB_TOKEN`。查询默认复用缓存，可主动刷新。

## 播放与续播

将 mpv 加入 PATH，或把 `NOPPA_MPV` 设为可执行文件的完整路径。沿用上一步的条目 ID，停止播放后查看记录，再次运行 `play` 即可续播。

~~~powershell
node apps/cli/main.ts play $item
node apps/cli/main.ts history $item
~~~

遇到一集分成多个文件或多集合在一个文件的情况，先用 `preview` 检查分段顺序和手动指定的毫秒区间。用 `arrange` 保存版本，将返回的时间轴 ID 传给 `play $item --timeline <id>`。续播可以跨分段进行，播完中间一段不会把整集标记为已看完。

在 Windows 上，`--engine native` 可选择带 WebView2 控件的实验性 libmpv 宿主。请按[构建脚本](../apps/native-lab/build.ps1)提供 WebView2、libmpv 和 Vue 的路径。可用 `NOPPA_NATIVE_HOST` 指定宿主可执行文件。

## 开发

~~~sh
npm ci
npm run typecheck
npm test
~~~

运行 `node apps/cli/main.ts --help` 查看命令列表。测试使用临时媒体库，真实播放器和在线服务测试需单独启用。贡献指南见 [AGENTS.md](../AGENTS.md)。

## 许可

Noppa 采用 [MIT + NO CLAUDE License (MITNC-1.0)](../LICENSE)。

This product uses the TMDB API but is not endorsed or certified by TMDB.
