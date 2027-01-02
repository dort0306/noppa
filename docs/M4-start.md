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

## M4 libmedia 音轨、字幕与弹幕

运行 npm.cmd run desktop 后选择条目并播放。音轨与字幕菜单按流 ID 选择，字幕初始关闭。载入字幕使用本机文件选择器，支持尝试 SRT、ASS、SSA 和 VTT，单文件上限 16 MiB。载入 XML 接受不超过 8 MiB 的 UTF-8 本地 Bilibili XML。只在当前文件内使用，切换分段后重新选择。未开启在线匹配。

| 快捷键 | 操作 |
| --- | --- |
| 空格 | 暂停或继续 |
| 左右方向键 | 在当前文件区间内后退或前进 5 秒 |
| 上下方向键 | 音量增减 5 个百分点 |
| A / S | 轮换音轨 / 轮换字幕含关闭 |
| D | 开关弹幕，未载入时选择 XML |
| F / 双击画面 | 切换全屏，Esc 退出 |

下拉列表使用原生键盘导航。弹幕按文件时间重绘，支持滚动、反向、顶部与底部，固定显示 4 秒，滚动 8 秒。高密度时限制最近 80 条并按行取最新一条，不支持高级脚本。

### Windows 回归

在仓库根目录使用 PowerShell 7 执行以下命令。需要上述运行库和含 libopenh264、AAC 编码器的 FFmpeg。

~~~powershell
npm.cmd run typecheck
npm.cmd test
.\test\desktop-tracks.ps1
~~~

脚本在系统临时目录新建独立库、20 秒 H.264 MKV、两路不同频率的 AAC 和内嵌 SRT。隐藏静音 Electron 窗口内发送合成键盘事件，以 File 对象注入外挂 SRT、ASS 和 XML。检查 libmedia 音轨 ID、字幕层可见文本及关闭后清除、弹幕画布像素、暂停恢复、音量控件、快进和回拖、停止后的历史。测试保留临时样本与库供排查。

一次并行回归中，快进后立即回拖未恢复弹幕。定位操作现与轨道切换串行执行，连续按键使用待完成的目标时间。未验证实际扬声器输出、系统文件选择器、物理按键和全屏焦点、多屏 DPI、复杂 ASS 字体与特效、SSA/VTT、其他平台或备用宿主。A15 仍需补齐跳过撤销等验收。

修复后连续三轮 Windows 实测通过，停止位置分别为 7000、6867、7700 毫秒，均未标为看完。类型检查通过，自动测试 75 项中 60 通过、15 跳过、0 失败。

## Muqi 风格媒体库与 danmu_api

参考 Muqi 的 MainWindow.xaml、Appearance.cs、DanmuService.cs 和 [danmu_api 文档](https://github.com/huangxd-/danmu_api)。在 npm.cmd run desktop 首页添加目录后自动扫描。选择卡片进入独立播放视图，返回时刷新库。缩略图仍由 CLI worker 生成，缺图时显示标题首字符。首页按未看完且有进度的条目优先，再按插入顺序近似最近添加。按是否有集号初分电影与剧集，待确认显示未锁定标题，文件页每项展示一个关联文件。这些筛选不写回身份。已排除暂为占位。任务页只读。

在设置里填写部署根地址，可带令牌路径，不要追加 api/v2。使用 HTTPS 或回环 HTTP。令牌路径与地址一起通过 Electron safeStorage 加密，保存在用户配置目录的 noppa-danmu.bin，不进媒体库。地址框留空可单独调整自动匹配，清除地址也会关闭自动匹配。未导入 Muqi 旧凭据。

播放时点在线弹幕，输入片名，从 search/episodes?anime= 的结果选择剧集，再按 comment/{id}?format=xml 加载。自动匹配默认关。启用后以片名和可用季集构造 match 的 fileName，只有集号时改用带 episode 的搜索并要求片名唯一匹配。未识别的原始文件名不自动发送。返回多解不自动选集。响应上限 8 MiB，每次请求超时 12 秒，不跟随重定向。在线失败保留本地 XML。

运行 node --test test/gallery.test.ts test/danmu-service.test.ts 检查翻页前过滤、搜索、续播、服务地址、关闭自动匹配、歧义、手动搜索及 XML 加载。协议测试使用注入响应和回环模拟 HTTP 服务。未连接真实部署，未使用用户凭据。Windows 已用合成库检查首页和设置页，真实目录选择及系统凭据跨重启恢复待验收。

## 作品详情、季集和浮动播放控件

从首页点击条目进入详情。已有作品关联时按作品生成季集列表。未关联作品的集数条目只展示同源、同名且同样未关联作品的候选，选择不会写入绑定或继承进度。季号为空时显示未标季，0 显示特别篇。分集预览和横向背景复用 worker 已生成的缩略图。媒体参数来自已完成的探测，未接入在线简介、评分或海报下载。

更换封面接受不超过 16 MiB 的 JPG、PNG 或 WebP。中心裁剪并重新编码为 480 × 720 的 JPEG，存入 Electron 用户目录的 noppa-covers。已关联的分集共享作品 UUID，未关联条目使用独立 UUID。不改原图及媒体，替换封面只覆盖缓存。

播放时标题和控制栏浮在画面上。空闲 2.4 秒后直接隐藏，移动指针、按键或键盘聚焦可唤回。暂停、菜单和控件聚焦时保持可见。全屏包含浮动栏，停止后回到分集详情并刷新进度。

### Windows 实机复测

~~~powershell
npm.cmd run typecheck
npm.cmd test
.\test\desktop-tracks.ps1
.\test\desktop-tracks.ps1 -Details
~~~

可选环境变量 NOPPA_DETAIL_CAPTURE=1 让 -Details 将合成画面写到 .temp/test-detail.png 和 .temp/test-dock.png。合成视频是彩条测试源，封面由测试绘制。测试在隔离临时库内给两季四集建立显式关联，运行 worker，检查缩略图、换封面与磁盘回读、切季与选集、全屏显隐、音轨字幕弹幕、停止后续播入口和回库封面。测试封面使用独立临时目录。

隐藏窗口初次验证时透明度过渡未稳定完成，改用直接显隐后复测通过。最终选中第 1 季第 2 集，停止于 8500 毫秒，未标记看完。单文件回归通过，停止于 7433 毫秒。类型检查通过，自动测试 81 项中 66 通过、15 跳过。Windows Electron 实际解码，窗口隐藏静音，使用合成输入和 Chromium 用户手势模拟。没有人工操作系统选图器，未测跨进程封面恢复、多屏 DPI、实体键鼠、声音输出及其他平台。

## M4 在线资料刮削与离线展示

运行 npm.cmd run desktop，在作品详情点“刮削资料”。选择媒体源、Bangumi 或 TMDB、影片类别及语言，核对片名，单独授权该来源和服务。TMDB 使用 Node 启动环境的 NOPPA_TMDB_TOKEN，桌面子进程不会继承该变量。Bangumi 查询动画条目，原文简介可能仍为日语。搜索优先读本地缓存。重新联网搜索忽略缓存，点击候选的应用资料或更新资料才会获取完整资料与配图。

每个已关联作品共享一组展示资料，未关联的条目独立保存。同名候选不共享。每家服务保留最近应用的一个版本，含语言、条目编号、标题、简介、日期、评分与票数。点击评分按钮可临时切换简介与海报。保留用户自定义封面优先级及本地标题，独立横图优先使用 TMDB，缺少横图时回退至本地缩略图或海报。仅应用展示资料，不写匹配锁、不改分集归属或进度。无全库自动联网。

SQLite v11 增加 presentations 与 artwork 表。只从许可的图片主机下载，图片请求不带 TMDB 凭据，不跟随跳转，按 URL 复用本地字节。单张图片上限 8 MiB，详情上限 2 MiB。资料授权撤销后仍可浏览已下载内容，撤权不清除缓存。更新同一条目时如配图失败则保留旧图。图片缓存暂未自动回收。打开旧版目录库前请先备份。

参考 [Bangumi API](https://github.com/bangumi/api/blob/master/open-api/v0.yaml) 和 [TMDB 图片接口](https://developer.themoviedb.org/docs/image-basics)。This product uses the TMDB API but is not endorsed or certified by TMDB.

### Windows 复测

~~~powershell
npm.cmd run typecheck
npm.cmd test
node --test test/artwork.test.ts
$env:NOPPA_LIVE='bangumi,tmdb'
node --test test/providers-real.test.ts
.\test\desktop-providers.ps1
.\test\desktop-tracks.ps1 -Details
~~~

真实接口测试需在执行环境提供 TMDB 凭据。Windows 自动使用系统代理。桌面脚本只使用临时库和公开测试片名，设置 NOPPA_DETAIL_CAPTURE=1 可将缓存重启后的画面写至 .temp/test-profile.png。默认套件 83 项中 68 通过、15 跳过，类型检查通过。模拟中断 v10 到 v11 的迁移、坏图、授权撤销、过期回写和离线缓存。未升级用户的真实目录库。

公开样本《葬送的芙莉莲》实际搜索和详情下载 2/2 通过。Bangumi subject:400602 返回封面、234 字符简介和 8.5 分，没有独立背景。TMDB tv:209867 返回海报、背景、122 字符简介和 8.811 分。一次复测未在短超时内获得 Bangumi 候选，调整单次请求时限至 15 秒后复测通过。Windows 隐藏 Electron 窗口验证授权、选取候选、两家海报及简介切换、评分、横图和媒体库海报。撤销授权、移除测试环境的 TMDB 凭据并重启后再查缓存通过。没有物理断网。双季四集播放回归通过，停止于 8367 毫秒。未实测其他平台、真实电影和大规模图片缓存。

## TMDB 桌面凭据

设置页可保存或删除 TMDB Read Access Token，支持去掉 Bearer 前缀。Electron safeStorage 使用系统加密，在用户配置目录的 noppa-tmdb.bin 保存密文。保存的值优先，删除后回退至 NOPPA_TMDB_TOKEN。设置页只返回状态。保存不代表远端令牌已通过认证，联网授权仍按源和提供方单独配置。替换令牌会使进行中的 TMDB 响应失效，并清除 401 暂停，保留 429 限速。

Windows PowerShell 7 运行 .\test\desktop-token.ps1，以占位令牌在隔离目录中验证设置页保存、密文和数据库明文检查、窗口重启后的读取与删除。未改动用户实际配置。

## 媒体源自动刮削、批量匹配和待确认

桌面设置页提供 TMDB 的“联网验证”。验证使用当前生效的凭据，访问 [TMDB 验证接口](https://developer.themoviedb.org/reference/authentication-validate-key)，不发送媒体标题。新令牌请先保存。系统加密保存与网络授权是两个独立步骤。更换令牌后会为已开启 TMDB 自动匹配的来源安排更新。

在媒体源中，按来源及 Bangumi、TMDB 分别选择“允许联网”。选择“批量匹配”执行一次；选择“开启自动匹配”立即执行一次，此后桌面完整扫描该来源后运行。旧授权升级时不会自动开启。可以重新扫描目录，前往任务或媒体源页查看进度、取消或重试。取消保留已提交资料。任务内存进度不跨进程保留，下次批量操作跳过已成功的结果。关闭自动匹配保留手动授权，撤销授权同时关闭自动匹配。未给 CLI 扫描增加后台联网。

批量流程优先处理该源未完成的文件名解析任务，按解析出的片名、类别及默认简体中文请求候选。只为唯一精确片名或原名且没有年份冲突的候选应用作品级展示资料。电影还需要年份。没有可靠片名、无匹配、多个同名候选、缺少年份、复杂分段和失败条目提示复核。解析不明的季集不自动改号。避免重复下载相邻分集的相同作品资料。已有该服务资料、锁定字段或手动选择自动匹配跳过的条目不会被覆盖。作品内任一分集有锁或跳过标记时，自动任务不更新整部作品的共享资料。

在待确认页面选条目，点核对候选，查看缓存的候选或重新检索。应用后更新展示资料，也可在资料窗口选择“自动匹配跳过此条目”，需要时再恢复资格。剧集页按已绑定 Work 或同源同目录、同标题、同服务且外部编号相同的已匹配条目归类，仅影响显示。原始文件、作品绑定、分集 UUID 和历史独立保留。

数据库 v12 新增自动匹配偏好、待确认记录、跳过选择和剧集展示视图。使用真实旧库前请备份。已在临时库模拟中断 v11 到 v12 升级并恢复，验证原有授权不会被升级为自动授权。

### Windows 开发版复测

~~~powershell
npm.cmd run typecheck
npm.cmd test
node --test test/batch.test.ts
.\test\desktop-token.ps1
.\test\desktop-batch.ps1
.\test\desktop-providers.ps1
~~~

Windows 自动使用系统代理。后两项须提供真实 NOPPA_TMDB_TOKEN。令牌持久化用隔离目录和占位值，真实在线验证和批量操作使用环境变量。隐藏 Electron 窗口、合成库，无用户原始收藏写入。测试基于公开片名，线上结果可能变化。实测葬送的芙莉莲两集归为一张剧集卡片，保持两集可选。无年份 Inception 进入待确认，选中 movie:27205 后消失。重跑跳过三条已有资料，撤权关闭自动任务。另测两家服务手动刮削和重启后离线展示。未实测 Bangumi 全流程批量任务、其他平台或大规模真实收藏。

类型检查通过。自动化测试共 88 项，73 通过、15 跳过、0 失败。模拟重复匹配、401 后更换令牌、429 限速保留、取消、撤权及下载期间同作品另一集被锁定。未保存真实令牌到用户配置。

## Windows 系统代理

更新依赖后在仓库根目录运行 npm.cmd ci。Windows 访问 TMDB、Bangumi、图片服务和在线弹幕时使用当前用户的 Internet 选项，不再要求额外设置代理环境变量。仅 Windows 启用，此实现不改变操作系统、其他进程或全局 fetch 的代理。渲染页只连接本地媒体服务。代理路由与是否允许某个服务使用明文 HTTP 是两个独立条件，弹幕服务仍要求 HTTPS，回环地址例外。

首次访问某个协议、主机和端口时，使用系统 Windows PowerShell 调用 [.NET Framework GetSystemWebProxy](https://learn.microsoft.com/en-us/dotnet/api/system.net.webrequest.getsystemwebproxy?view=netframework-4.8.1) 获取用户代理及绕过规则。只提交目标源，不传 URL 路径、搜索参数或令牌。每个进程缓存路由 60 秒。系统返回 DIRECT 时显式直连；代理解析和连接失败不擅自回退到公网直连。设置中的 TMDB 联网验证区分代理读取失败、代理请求失败、认证失败和限速。Windows PowerShell 被禁用、需要交互认证的代理和 SOCKS 专用配置可能不可用。

直连规则按 URL 中的主机判断。localhost、其子域、127.0.0.0/8 和 ::1 是回环。10.0.0.0/8、172.16.0.0/12、192.168.0.0/16、IPv6 ULA、链路本地地址和 .local 名称同样直连，但不视为回环。覆盖 IPv4 映射的 IPv6 写法。其余域名交给 Windows，不额外对公网名称进行本地 DNS 预解析。仅内部 DNS 可解析的域名可加入 Windows 代理例外列表。

### 验证记录

~~~powershell
node --test test/network.test.ts test/danmu-service.test.ts
npm.cmd run typecheck
npm.cmd test
~~~

在子进程中清除 NODE_USE_ENV_PROXY、HTTP_PROXY、HTTPS_PROXY、ALL_PROXY、NO_PROXY 后复测 providers-real、desktop-token、desktop-batch、desktop-providers、desktop-tracks -Details。Windows 对两家 API 和两个图片主机均返回代理。真实 TMDB 令牌校验、批量刮削、图片下载、双源展示、重启缓存和本地播放通过。Bangumi 一次桌面搜索超过原时限，单次请求另测 17.583 秒返回 HTTP 200。Windows 的 Bangumi 搜索改为单次 30 秒、最多两次后复测通过。

另在子进程配置不可用的环境代理，回环弹幕与本地 HTTP 代理模拟等 7 项测试通过。自动化 91 项中 76 通过、15 跳过、0 失败，类型检查通过。未在真实局域网设备、PAC、企业认证代理、Linux 或 macOS 上实测。

## 系列导航与待确认处理

剧集页按已有 Franchise 成员顺序提供作品切换，每部作品独立选季和分集。未指定作品时优先使用资料源编号。同源同名只有一个明确编号时可一起浏览，冲突时不猜归属。展示分组不写入作品绑定或观看记录。

重新扫描原媒体源可以修复旧解析结果中被截断的数字前缀。详情页打开“刮削资料”或“核对候选”可保存本集标题并锁定，或恢复识别标题。手动查询支持片名与 #编号，例如在 TMDB 电影类别输入 #27205。资料应用与标题更正相互独立。

“待确认”中可勾选或全选当前页，选择授权的媒体源和资料源后重试，或批量仅保留本地信息。后者可逐条在详情中恢复。请求临时失败最多尝试三次，Windows 的 Bangumi 搜索最多两次。桌面批量任务收到 429 时按 Retry-After 最多恢复两次，退出后不保留重试计时器。401 等待更新授权。

Windows 验证使用 npm.cmd run typecheck、npm.cmd test、./test/desktop-batch.ps1 和 ./test/desktop-tracks.ps1 -Details。自动化 96 项中通过 81、跳过 15、失败 0。模拟旧解析证据、过期选择、503、429 与取消通过。临时媒体库的 Electron 测试覆盖真实 TMDB 查询与应用、系列切换、保存和解锁标题、批量保留本地信息、所选重试及播放回归。未改动用户媒体库，未实测 Bangumi 按编号查询。

## 刮削时在线校验标题

开启已授权媒体源的自动匹配、批量匹配或重试所选项时，先检查本地解析，再对照资料源的原名、译名和年份。搜索结果只有一个符合条件时，用详情复核。标题片段被截断时，只在本地扩展到相邻已分类字段，完整片段必须与资料名一致。忽略大小写、全半角以及常见分隔符差异。TMDB 明确提供季集范围时，越界条目进入待确认。不会据此重排季集或转移进度。

通过校验的标题作为 verified 候选与资料同时保存，关联原始解析和资料编号。原始文件名、模型输出、手工锁定、已匹配资料的跳过策略保持不变。手工应用资料仍不自动更名。旧库中已有该服务资料的条目不会被本流程批量覆盖。

Windows 临时库真实 TMDB 测试中，16bit的感动 ANOTHER LAYER 匹配成功，breaking.bad S01E01 的基础标题 breaking 经候选原名和本地片段核对后恢复为 Breaking Bad。./test/desktop-batch.ps1 通过。npm.cmd run typecheck 通过，npm.cmd test 共 98 项，83 通过、15 跳过。模拟详情冲突、集数越界及手工覆盖恢复通过。未对 Bangumi 做本轮真实联网复测。

## 已刮削条目的缓存复核

媒体源 → 对应服务 → 复核已刮削。先核对已保存的作品资料和同源搜索缓存中的原名、译名及年份。证据不足时，按已授权的服务与现有作品编号补查详情。TMDB 需要有效凭据。未授权时仍能使用缓存。相同编号、类别、语言的分集共享同一媒体源的补查结果。证据充分时不联网，仍有冲突的详情在 24 小时内复用。不会上传文件名、重选作品或重新下载图片。Qwen 开启时可进一步核对未解决的标题，仍不确定才转待确认。网络错误计入失败，限流后桌面任务按 Retry-After 恢复。人工锁定、手工建立、仅保留本地和多文件条目跳过。任务支持取消，逐项提交。待确认页重试已刮削条目使用同一流程。

Windows 验证使用 npm.cmd run typecheck、npm.cmd test 和 ./test/desktop-batch.ps1。100 项中 84 通过、16 跳过，类型检查通过。Electron 临时库验证了 Qwen 默认关闭、开关切换、TMDB 刮削及撤销授权后离线核对三项。真实 CPU 模型按 inference-integration.md 单独测试，模拟截断旧标题，核对并纠正后重复运行不消耗新额度。一次并行测试未产生修正，原因未确认，随后增加内存不足时的预检查并单独复测通过。未对用户媒体库执行批量修改。

### 缓存不足时的联网补查验证

Windows 临时库执行 npm.cmd run typecheck 和 npm.cmd test，工作区 111 项中 92 通过、19 跳过、0 失败。另执行 ./test/desktop-batch.ps1 验证 Electron 与撤销授权后的缓存复核。以下命令需提供 NOPPA_TMDB_TOKEN，含真实联网的 8 项均通过。

~~~powershell
$env:NOPPA_LIVE='tmdb,bangumi'
node --test test/recheck.test.ts
~~~

TMDB 和 Bangumi 各用两集模拟缺少原名的旧资料，各只发一次请求。TMDB 修正两集标题，Bangumi 核实两集。关闭并重新打开临时库后复核均无新增请求。另模拟缺失上映年份、冲突年份、503、人工锁和授权中途撤销。未修改个人媒体库。
