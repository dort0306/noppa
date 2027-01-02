# Noppa 当前代码功能与人工审计指南

> 核对日期：2027-01-02。代码基线为 `main@da4206f`，外加本次只改可读性的工作区改动。本文以当前代码和自动化测试为准；`dev-docs/` 中的路线图、PRD 和 M4 交接记录仅用于区分“已经实现”和“计划/历史验收”。本轮没有执行真实播放器、在线服务、真实模型包或桌面实物验收。

## 1. 审计结论摘要

- Noppa 目前是一个**本地优先的媒体目录库和播放原型**：Core 独占 SQLite，负责扫描、识别、整理、元数据、进度和推理调度；CLI 是完整的主入口；桌面端是可运行的开发版壳；Windows 原生播放宿主仍是实验/备用路径。
- 主链路已经形成闭环：添加来源 → 增量扫描 → 后台解析/探测/缩略图 → 人工纠正或联网候选 → 编排分段/版本 → 播放入库 → 按会话与序号写进度 → 重启续播。联网、桌面、弹幕和本机 Qwen 都在主链路上是显式选择，默认不启用。
- 当前代码不只是 README 所述的 M3 预览：已有桌面首页、详情、季集、海报缓存、Bangumi/TMDB 刮削、自动匹配、批量复核、本地模型增强及 Windows 系统代理。它们尚未全部经过真实在线服务、真实播放器和跨平台验收，不能把测试通过解释为产品验收完成。
- 本次自动化基线在重构前后相同：Node `v24.17.0`，类型检查通过；自动测试 111 项中 **92 通过、19 跳过、0 失败**。跳过项是需要外部 mpv/native 宿主、真实提供方、模型归档或字幕附件环境的测试。
- 人工审计应优先处理第 8 节的四个问题：**首次 `verify` 对已有进度文件的身份断链、条目 revision 变更使在播报告被静默丢弃、桌面报告 Promise 链失败后永久卡住、剧場合集号回退**。它们都是代码路径观察，除剧场样本外未在真实用户场景复现。

## 2. 本轮范围、证据与可读性重构

### 2.1 范围

- 生产代码共 39 个文件、约 6,566 行：19 个 Core TypeScript 文件、4 个 CLI TypeScript 文件、12 个桌面 TypeScript 文件和 4 个 CommonJS 辅助文件。
- `packages/core/rc1/` 是冻结的解析器参考实现与权重，不参与本次可读性重构；`test/`、实验目录 `apps/player-lab/`、`apps/native-lab/` 也不在变量改名范围内。
- 测试共 20 个 `*.test.ts`、约 3,658 行；本文没有把测试源码改名，以免扩大补丁和掩盖行为差异。
- 本次改动覆盖 37 个生产文件：33 个 TypeScript 文件加 `network.cjs`、`window.cjs`、`preload.cjs`、`service.cjs`。`apps/desktop/media.ts` 和 `apps/desktop/online.ts` 没有足够晦涩的缩写需要改，保持原样。

### 2.2 重构规则

- 只把函数内部或非公开辅助函数的单字母、缩略写改成能直接说明语义的名字，例如 `p` 按上下文改为 `provider` / `profileEntry`，`s` 改为 `source`，`row` 改为 `itemRow` / `reviewRow`，`coreSeq` 改为 `coreSequence`，`loadId` 改为 `loadGeneration`。
- **不改变**公开导出名、类型字段、SQL 列名和别名、数据库结构、JSON/HTTP/IPC 字段、CLI 选项、环境变量、错误文本、退出码或时序。SQL 和类型契约仍以原有名称为准。
- 只在需要解释原因或不变量处补充英文注释，例如为什么授权令牌要轮换、为什么扫描要在目录边界提交、为什么裁剪响应按解码后的字节计数，以及为什么推理撤销后要丢弃在途结果。没有逐行翻译代码。
- 验证方式不是只靠人工目测：做了编辑前后的类型检查、完整自动测试、`node --check` 语法检查、代理/弹幕定向测试和最终差异审查。

### 2.3 建议的阅读顺序

1. [README](../README.md) 与 [M4 开发起点](M4-start.md)，先区分公开能力和历史验收记录。
2. [schema.ts](../packages/core/schema.ts) 与 [index.ts](../packages/core/index.ts)，建立持久化和唯一数据库所有者概念。
3. [source.ts](../packages/core/source.ts)、[scanner.ts](../packages/core/scanner.ts)、[analysis.ts](../packages/core/analysis.ts)、[jobs.ts](../packages/core/jobs.ts)，理解“只读来源、逐目录提交”。
4. [parser.ts](../packages/core/parser.ts)、[recognition.ts](../packages/core/recognition.ts)、[organize.ts](../packages/core/organize.ts)、[verify.ts](../packages/core/verify.ts)。
5. [metadata.ts](../packages/core/metadata.ts)、[artwork.ts](../packages/core/artwork.ts)、[batch.ts](../packages/core/batch.ts)、[recheck.ts](../packages/core/recheck.ts)。
6. [enhance.ts](../packages/core/enhance.ts)、[inference.ts](../packages/core/inference.ts)、[inference-session.ts](../packages/core/inference-session.ts)、[network.cjs](../packages/core/network.cjs)。
7. [playback.ts](../packages/core/playback.ts)、[controller.ts](../packages/core/controller.ts)、CLI 的两个播放适配器。
8. 最后读桌面 HTTP/Electron 桥接和播放控件。它们依赖 Core 的会话与授权约束，单独看容易误判。

## 3. 当前入口与运行形态

### 3.1 CLI

入口是 [apps/cli/main.ts](../apps/cli/main.ts)，以 Node.js 直接运行 TypeScript，不要求构建。位置参数命令有 `add`、`sources`、`scan`、`status`、`list`、`history`、`play`；另有 24 个“单个 JSON 对象”命令，可由 `node apps/cli/main.ts --help` 列出。默认库是 `~/.noppa/library.sqlite`，测试和隔离使用 `NOPPA_DB`。

- 成功结果统一输出 JSON 到 stdout；错误诊断走 stderr，命令错误退出码为 1，扫描不完整退出码为 2。
- `scan` 在目录边界响应 Ctrl+C，并持久化 `cancelled` / `partial` / `offline` 报告；已提交的目录保留。
- `worker` 串行处理 `parse`、`probe`、`thumbnail` 任务；`jobs` 可读状态，`retry` 只重排 `failed` 或 `done` 的旧任务。
- `play` 默认调用外部 mpv；`--engine native` 使用 Windows 实验 libmpv 宿主，`--timeline <id>` 选择显式分段/版本；`--timeline` 与 `--engine` 顺序可以互换，但其他选项会被拒绝。
- 结构化命令把 shell 引号问题留给调用者之外的 JSON 解析，适用于标题、路径和人工修改。CLI 不因打印帮助而创建数据库；只在参数校验通过后打开库。

### 3.2 桌面端

`npm run desktop` 实际运行 [apps/desktop/main.ts](../apps/desktop/main.ts)。Node 进程创建 `Library`、调度器和仅监听 `127.0.0.1:0` 的临时 HTTP 服务，再启动 `apps/desktop/window.cjs` 中的 Electron 窗口。默认依赖仓库 `.temp` 下的 Electron、libmedia 资产和本地实验资源，尚不是可分发安装包。

- 页面是 [apps/desktop/index.html](../apps/desktop/index.html) 加 TypeScript 模块。Node 通过 `stripTypeScriptTypes` 直接提供这些模块文本；当前没有构建产物或版本固定的发布依赖。
- 默认桌面播放是 Electron 渲染层中的 libmedia AVPlayer；原生 `native-lab` **是显式备用选择**，不是默认播放器。桌面 UI 包含首页、待确认、详情、来源、任务、设置和播放层。
- Node HTTP 协议只暴露回环服务地址、随机 UUID 前缀和 `Host`/`Origin` 校验；渲染层不直接拿媒体绝对路径。媒体 URL 只在当前引擎 load key 下开放，并支持单区间字节请求。
- Electron 开启 `sandbox`、`contextIsolation`，关闭 `nodeIntegration`，拒绝新窗口和导航。preload 只暴露一个 `desktop` IPC 入口；主进程校验发送窗口、主 frame 和 URL 来源。
- 凭据与目录库分离：TMDB 令牌和弹幕服务地址/令牌路径经 Electron `safeStorage` 加密存在用户配置目录（smoke 模式用隔离目录）；Core 的 TMDB 令牌在内存 `WeakMap` 中，CLI 回退到 `NOPPA_TMDB_TOKEN`。Linux `basic_text` 后端会被拒绝。

## 4. 模块地图

| 层/模块 | 当前职责 | 关键边界 |
| --- | --- | --- |
| [index.ts](../packages/core/index.ts) | `Library` 门面：来源、列表、浏览、详情、分组、复核、搜索、刮削、推理、任务和播放操作 | 唯一打开 SQLite 的入口；本地客户端通过它读写 |
| [schema.ts](../packages/core/schema.ts) | 从空库到 v12 的完整 DDL 迁移链、DDL 指纹和事务辅助 | 版本与完整结构都匹配才允许打开；每个迁移事务提交前检查完整性和外键 |
| [source.ts](../packages/core/source.ts) / [scanner.ts](../packages/core/scanner.ts) | 目录枚举、扩展名过滤、保守单集猜测；增量扫描 | 不打开视频文件、不跟随符号链接、只扫描可枚举目录；源媒体只读 |
| [analysis.ts](../packages/core/analysis.ts) / [jobs.ts](../packages/core/jobs.ts) | ffprobe 轨道/时长探测、ffmpeg 缩略图、任务租约与发布 | 外部工具输入路径检查、文件协议/格式白名单、超时和大小上限；缩略图存库旁目录 |
| [parser.ts](../packages/core/parser.ts) / [recognition.ts](../packages/core/recognition.ts) | 冻结 RC1 CRF 推理、规则回退、UTF-16 证据、候选、锁和标题投影 | 原始证据不改写；自动结果只能形成候选，人工锁优先 |
| [organize.ts](../packages/core/organize.ts) | 把条目按分段/版本编排为 timeline/binding，预览与应用 | 只改目录库关系，不移动或改写原文件；历史/锁冲突会拒绝 |
| [verify.ts](../packages/core/verify.ts) | 完整 SHA-256、失败时新身份、显式副本合并 | 哈希前后检查文件戳；只在未编辑、无历史且摘要已证实时允许合并副本 |
| [playback.ts](../packages/core/playback.ts) / [controller.ts](../packages/core/controller.ts) | 生成播放计划，驱动会话，过滤事实，写进度/checkpoint | Core 决定完成状态；播放器只上报事实，重排/重复/旧会话事件必须被拒绝 |
| [metadata.ts](../packages/core/metadata.ts) | 按源/提供方授权、搜索、候选、直接 ID、缓存和 TMDB 令牌 | 扫描/浏览不联网；无有效授权且无缓存时拒绝联网；提交前复核授权、revision 和证据 |
| [artwork.ts](../packages/core/artwork.ts) | 候选详情、海报/背景下载、展示资料保存 | 只接受已授权来源和已验证候选；限制 URL 主机、响应大小和媒体类型；不改变绑定/锁/历史 |
| [batch.ts](../packages/core/batch.ts) / [recheck.ts](../packages/core/recheck.ts) | 源/提供方批量刮削与已刮削条目的缓存复核 | 人工锁、local-only、复杂范围和已有资料会阻止自动覆盖；复核默认离线优先 |
| [enhance.ts](../packages/core/enhance.ts) / [inference.ts](../packages/core/inference.ts) / [inference-session.ts](../packages/core/inference-session.ts) | 本地标题复核的授权、预算/租约、签名校验、CPU/CUDA 会话与回退 | 默认关闭；模型只收到本机文件名信息；结果仍需提供方/本地证据核验才能成为显示标题 |
| [network.cjs](../packages/core/network.cjs) | Windows 系统代理探测和按来源路由 | 只向系统解析器传 origin，不传路径、查询或令牌；解析失败不擅自直连公网 |
| [apps/cli/main.ts](../apps/cli/main.ts) / [mpv.ts](../apps/cli/mpv.ts) / [native.ts](../apps/cli/native.ts) / [observe.ts](../apps/cli/observe.ts) | CLI 命令、外部 mpv JSON IPC/Lua 桥、Windows native 协议、测试观察 | 引擎检查在 `plan()` 前；每个 load 的事件有独立上下文，陈旧事实被丢掉 |
| [apps/desktop/main.ts](../apps/desktop/main.ts) / [media.ts](../apps/desktop/media.ts) / [window.cjs](../apps/desktop/window.cjs) / [preload.cjs](../apps/desktop/preload.cjs) / [service.cjs](../apps/desktop/service.cjs) | 本地控制服务、媒体 Range、Electron IPC/凭据/封面、在线弹幕请求 | 控制页面只访问本地能力服务；在线请求由主进程发出，不跟随重定向 |
| [renderer.ts](../apps/desktop/renderer.ts) / [controls.ts](../apps/desktop/controls.ts) / [danmaku.ts](../apps/desktop/danmaku.ts) / [detail.ts](../apps/desktop/detail.ts) / [gallery.ts](../apps/desktop/gallery.ts) / [online.ts](../apps/desktop/online.ts) / [scrape.ts](../apps/desktop/scrape.ts) / [sources.ts](../apps/desktop/sources.ts) / [scheduler.ts](../apps/desktop/scheduler.ts) / [verify.ts](../apps/desktop/verify.ts) | 页面渲染、播放器控制、外挂字幕、XML 弹幕、详情/合集、待确认、来源授权、批量进度和 smoke 验证 | UI 只改 Core 暴露的状态；取消与迟到响应用 generation/valid 和信号防护 |

## 5. 主要功能链路

### 5.1 添加来源和扫描

1. `add` 用 `realpath` 规范化目录并 `INSERT ... ON CONFLICT(root)`，所以同一真实目录不会因路径写法不同产生第二个来源。
2. 扫描以 `scans` 表中的 running 行作为单飞声明，PID 存活采用 `process.kill(pid, 0)` 检查；只有 `ESRCH` 才认为旧进程已退出并允许接管。
3. `source.readDirectory` 只读一层，跳过 symlink、目录外的条目和非视频扩展名，字幕不会成为正片。`source.recognize` 只做“标题 + 一个集号”的保守猜测，范围名和未知名保持未知。
4. 每个成功读到的目录在一个事务内更新 `locations`、新 `assets`/`items`/`bindings`、`coverage` 和计数器，然后才进入子目录。读失败只记录 `coverage` 并把对应位置标为 `unavailable`；根读失败把来源标为 `offline`；取消会丢弃正在读取但尚未提交的目录。
5. `locations.parent` 只和同一父目录下实际出现的子目录比较，所以缺失的 `Show` 不会误伤 `Show2`。成功枚举后才能把未见的直属位置标缺省；未遍历到的位置保持旧值。
6. 扫描只比较文件大小和修改时间来复用已有 asset。同大小且保留 mtime 的替换不会被发现；README 已说明，完整性边界依赖显式 `verify`，不是扫描本身。

### 5.2 解析、探测和缩略图

- 每个 evidence 由数据库触发器排队 `parse`、`probe`、`thumbnail`。`worker` 按 `jobs.token` 领取，并串行处理；过期租约可以被接管，因此写回时必须在同一事务内再次核对 token、位置和来源状态。
- 解析先尝试随包的 RC1 CRF：校验 `crf.safetensors` 的 SHA-256、标签表和 F32 形状，再按词元做 Viterbi 解码，并调用冻结的 JS 规则/合并层；失败时退回规则解析并写告警。模型码点区间会转换为目录库使用的 UTF-16 区间。
- evidence 同时保留 `raw`、`parsed` 和原始 spans。候选表明“来自哪个提供方/本地规则/验证/推理”、原始 revision 和原因列表；`locks` 表是人工字段锁，刷新标题投影时优先级为：**人工锁 > 确认候选 > verified 候选 > local 候选 > 原始文件名投影**。
- ffprobe/ffmpeg 使用文件协议和格式白名单、30 秒超时、4 MiB 输出上限；探测/缩略图完成后复核路径和文件戳。缩略图写到数据库旁的 `noppa-thumbnails`，并拒绝写入任何已注册来源目录。
- 分析失败不会删除媒体或阻止浏览；对应 job 进入失败状态，可 `retry`。thumbnail 写入是唯一的文件系统缓存发布点，不在 SQLite 事务内，采用独占临时文件和原子重命名。

### 5.3 身份、绑定、整理和副本

- 数据模型把 `items`、`assets`、`bindings`（含 timeline/part/start/end）、`locations`、`evidence`、`proofs` 分开：一个文件可以对应多个条目，一个条目可以由多个文件/分段组成。
- `organize` 应用的数组顺序就是 part 顺序；会校验 revision、重叠区间、已知总时长、历史/锁冲突和要吸收条目的约束。吸收旧 placeholder 时只归档、不删除，保留其 UUID 和历史；它不会移动源文件。
- `verify` 在打开的同一文件句柄上读完整 SHA-256，并在提交前复核文件戳、seen 和旧 proof。已有不同摘要、无 proof 但已有进度，或文件大小变化时，会创建新的 item/asset 并把 location 指向新 asset。旧播放历史保留在旧 asset 上，但不会自动迁移到新身份。
- `linkCopy` 只允许把未编辑、无历史/作品、单位置、单绑定的占位条目合并到已有相同摘要的 asset。显式副本策略是“先验证，后关联”，不是按文件名自动去重。

### 5.4 识别、联网、刮削和自动匹配

- 授权按 `(source, provider)` 存在 `grants`，令牌随机生成；重新授权会轮换令牌，撤销会删除授权。选择 source/provider 和后续联网是两步，保存令牌本身不代表允许联网。
- `search` 只使用当前条目的本地证据或显式提交的片名；不会把路径发给提供方。TMDB 使用内存令牌，Bangumi 使用其公开 API；候选写入同一事务，并在提交前再次检查来源授权、item revision 和 evidence。搜索缓存以来源、提供方、类别、语言、标题和年份为键，仅保存白名单摘要字段，不缓存空结果。
- `scrape` 应用候选时按提供方 ID 取详情、受限大小下载海报/背景，保存 `presentations` 和 `artwork`；图片请求不携带 TMDB 令牌，不跟随重定向。它不修改识别锁、绑定、集号或历史。
- 自动批量刮削还要满足独立开关 `auto_scrape`，只处理来源在线、位置可用、当前 revision、无已有资料、无人工锁/本地保留、单绑定、无范围歧义的条目；唯一精确候选仍需实时详情复核片名/年份/TMDB 季集边界。失败或歧义写入待确认，不改身份。
- `recheck` 可离线运行：先用 `search_cache` 中同源同提供方的别名和已有 presentation，仅证据不足时按现有提供方 ID 直查详情，并在授权/凭据/条目变化时丢弃迟到结果。片名仍不匹配且启用了本地模型时，模型只作为最后一道检查，不自动切换作品归属。
- 展示资料按显式 Work 共享；未绑定作品时按 item 独立保存。缓存不自动过期，撤销授权不清除已下载展示内容，这是当前明确的数据保留策略，人工审计需确认它符合预期。

### 5.5 本地模型增强

- 增强授权是库级状态，默认关闭；`configureInference` 会清掉旧运行记录并轮换令牌。高风险（带 release group）使用 `release-group-1`；缓存复核时才使用 `cache-mismatch-1`。低风险且无缓存冲突的输入不调用模型。
- 授权预算在领取时扣减；同一令牌下非 `cancelled` 的已完成/超时结果可复用，`cancelled` 才允许重新尝试。连续失败达到阈值后暂停，需显式重新授权。内存不足会返回 `low-memory`，不扣预算。
- 安装只从指定本地 ZIP 复制到私有目录，校验固定大小与 SHA-256、manifest 的 Ed25519 签名、每个文件长度/摘要、单链接普通文件、无多余项，并运行自测后原子切换 `active.json`。这是一个 Windows x64、需 1.5 GiB 空闲内存的本机组件策略。
- 常驻子进程只继承最小环境，请求是单行 JSON，最多 64 KiB 输入，严格校验 ready/response/version/ID/UTF-8/偏移；单请求超时 15 秒、启动 30 秒、空闲 30 秒回收。CUDA 故障只触发一次 CPU 回退并冷却 60 秒。模型结果先写成单独 `inference` 候选，自动纠错还必须经过提供方片名/别名核验。

### 5.6 播放、分段和历史

- `Library.plan` 选定唯一或指定的非 pending timeline，选择在线且路径仍受控的位置，返回 session、resume、parts 和 index，并写一条 `opening` playback 记录。没有可信前段长度时不计算猜测的总进度。
- `PlaybackController` 先校验引擎，再调用一次 `plan()`；只接受当前 session 且 engine 序号严格递增的事实。`ready`/`started` 只是握手，初始 0 位置在 resume 定位确认前不覆盖历史。
- 进度按约 1 秒节流；暂停立即写。没有有效样点的 `ended` 会转成 error；没有样点的 stop/error 回写旧 checkpoint，而不是把位置写成零。只有最后一个分段的正常 `ended` 才把 item 标为 watched；中间分段结束只推进锚点。
- 历史按 session + Core 自增序号写，重复、乱序和旧 session 事件不改变进度。写入或引擎释放失败只报告并关闭，不重试。`dispose` 可以中断正在等待的引擎检查，并只释放一次资源。
- 外部 mpv 适配器通过 JSON IPC 或 Lua 目录桥接观察 `time-pos`/`pause`/`end-file`；Windows native 适配器使用带版本、requestId、loadId 和 session 的协议。两套适配器都必须等 `file-loaded`/握手后才接收事实，并在错误、EOF、旧加载和进程退出时给出可区分结果。

### 5.7 桌面播放和本地服务

- 桌面页面通过 `desktop` preload 的单一 `invoke` 调用主进程，凭据、目录选择器和模型选择器不把路径或密文暴露回渲染层。`window.cjs` 的 sender/frame/URL 校验和 `main.ts` 的随机能力前缀共同限制 IPC 和本地 HTTP。
- Node 控制服务只绑回环地址；普通 GET 只读、POST 必须匹配 Origin，令牌/模型/目录三个导入入口还要 `X-Noppa-Import`。媒体响应支持 `Range`/`206`，按十进制范围裁剪并拒绝非法 seek。
- 无头/隐藏窗口 smoke 测试使用合成键盘、字幕、XML 和封面验证 UI；自定义封面写入 Electron 用户目录，不写源目录。默认桌面播放由 libmedia 驱动，Windows native 只能在用户明确选择后启动，失败不会自动另开第二个会话。
- 本地弹幕解析拒绝 DOCTYPE，限制文本长度、字号和可见窗口；在线弹幕由主进程请求，支持 HTTPS 或回环 HTTP，禁重定向，12 秒超时、8 MiB 上限；自动匹配默认关闭，重名或多结果不会自动选集。

## 6. 持久化、缓存和外部数据边界

### 6.1 本地数据

- **SQLite 目录库**：默认 `~/.noppa/library.sqlite`，当前 schema 版本由 [schema.ts](../packages/core/schema.ts) 的 12 个迁移步骤定义（`PRAGMA user_version = 12`）。主要表：`sources`、`scans`、`coverage`、`folders`、`locations`、`assets`、`items`、`bindings`、`timelines`、`checkpoints`、`playback`、`evidence`、`candidates`、`locks`、`proofs`、`works`、`franchises`、`members`、`jobs`、`grants`、`metadata`、`search_cache`、`inference_grant`、`title_reviews`、`presentations`、`artwork`、`auto_scrape`、`match_reviews`、`local_only`、`legacy_history`。
- 数据库写事务使用 `BEGIN IMMEDIATE`；连接设 5 秒 busy timeout，迁移后启用 WAL，完整结构指纹不匹配或迁移后完整性检查失败会拒绝/回滚。所有跨 I/O 的业务写入都在事务内复核 token/revision/evidence，防止取消后迟到结果覆盖人工决定。
- **缩略图**：数据库旁的 `noppa-thumbnails/<job-token>.jpg`；不写入已注册来源。缓存文件不在数据库事务内，使用唯一 job token 避免重试覆盖，详见 [analysis.ts](../packages/core/analysis.ts)。
- **封面缓存**：Electron 用户目录 `noppa-covers/<work-or-item-uuid>.jpg`；导出和备份时它是可丢弃 UI 资产，不是源媒体。
- **模型组件**：默认 `%LOCALAPPDATA%/Noppa/inference`，可用 `NOPPA_INFERENCE_STORE` 覆盖；库级授权和状态在目录库，模型文件不在媒体源内。

### 6.2 凭据和隐私

| 数据 | 存储位置 | 发送边界 |
| --- | --- | --- |
| TMDB 令牌 | 桌面：`safeStorage` 加密的用户配置 `noppa-tmdb.bin`；CLI：`NOPPA_TMDB_TOKEN`；Core 运行内存 | 只发往 TMDB API 的 Authorization；不写目录库、不随图片请求发送、不发回渲染层 |
| 弹幕服务地址/令牌路径 | Electron `safeStorage` 加密的 `noppa-danmu.bin` | 只由主进程向该服务请求；不跟随重定向，不把令牌拼进本地 API 路径 |
| 授权状态 | 目录库 `grants`/`auto_scrape` | 扫描和浏览不触发联网；搜索/刮削/批量需要对应来源和提供方授权 |
| 本地模型输入 | 本机进程内存/任务表 | 仅发送文件名原文与 v/revision 等协议字段到本机签名组件；不是在线 API；可在设置中关闭 |
| 媒体路径、历史、观看位置 | 目录库及其备份；桌面页面只拿到 basename/opaque URL | 不发送到提供方；日志、导出和 bug 报告仍可能包含本地路径/历史，分享前必须脱敏 |

### 6.3 网络边界细节

- 联网动作只有：显式搜索/手动 `#ID`、授权后的详情/刮削/自动批量、已刮削条目的复核、TMDB 令牌验证、在线弹幕和 Windows 代理探测。搜索发送的是解析/人工片名、类别、语言；不会用原始文件名代替无可靠标题的查询。
- 图片下载使用单独请求，只接受已知提供的图片 URL，检查文件魔数但不做完整解码；单图 8 MiB、资料 JSON 2 MiB。下载失败保留同一对象旧图并返回失败类型。
- Windows 系统代理只处理公网目标；loopback/private 地址直连，局域网、回环、IPv4-mapped IPv6 的规则在 [network.cjs](../packages/core/network.cjs)。代理探测失败 fail-closed，不默认为 DIRECT。
- 当前没有遥测；`grants`、`auto_scrape`、`local_only` 和推理授权是不同开关，升级旧数据库不会自动把它们变成“允许联网/自动匹配”。

## 7. 自动化验证状态

本轮实际运行：

```powershell
node --version                         # v24.17.0
npm.cmd run typecheck                  # 通过
npm.cmd test                           # 111 项：92 通过，19 跳过，0 失败
node --test test/network.test.ts test/danmu-service.test.ts  # 7/7 通过
node --check packages/core/network.cjs
node --check apps/desktop/service.cjs
node --check apps/desktop/preload.cjs
node --check apps/desktop/window.cjs
```

测试覆盖的主要面：

- 扫描/迁移/持久化：A01–A06、A09/A10/A12/A14/A18/A19 的临时库与模拟场景；逐目录可见、重启 ID、离线和不可读子树、版本/副本/分段、迁移中断。
- 识别和元数据：锁定与 revision、缓存、授权、取消后迟到响应、429/Retry-After、别名、年份、TMDB 季集边界、离线复核、图片缓存与持久化；RC1 冻结参考的六行 CPU 对照。
- 播放：controller 的重复/旧 session/崩溃/取消/失败不重试；native 适配器的严格协议与进程退出的模拟；CLI `play` 参数解析和范围映射。
- 桌面：字节 Range、load URL 退役、XML 弹幕、弹幕时钟；桌面真实窗口的 `.ps1` 回归脚本覆盖音轨、内外挂字幕、弹幕、全屏和进度，但这些脚本在执行环境中默认不是 `npm test` 的一部分。

跳过的 19 项需要显式环境变量或外部资源，主要分为：真实 mpv / native 播放（`NOPPA_REAL`、`NOPPA_NATIVE_REAL`、`NOPPA_SEGMENTS`）、真实提供方（`NOPPA_LIVE`）、签名模型归档/已安装模型（`NOPPA_TEST_INFERENCE_ARCHIVE`、`NOPPA_TEST_INSTALLED_MODEL`）、CUDA add-on（`NOPPA_TEST_CUDA_ADDON`），以及字幕附件环境（`NOPPA_ASS_TEST`）。本次没有提供真实令牌、播放器或模型归档，所以没有把这些算作通过。

## 8. 人工审计重点与待决策项

以下按影响排序。除注明“已复现”外均为静态代码路径观察，不代表已在用户数据上发生；本次可读性重构没有修复这些行为。

| 编号 | 观察与证据 | 影响与审计建议 |
| --- | --- | --- |
| H1 | **首次验证已有进度的文件会重建身份。** [verify.ts](../packages/core/verify.ts#L54-L71) 把“无 proof 但存在正进度或 checkpoint”与摘要变化、大小变化一样处理：创建新 item/asset，location 指向新 asset；旧 playback 只清 session，仍留在旧 asset。 | 用户若先播放出进度再首次 `verify`，新身份通常没有续播点，旧历史和新条目断链。需要产品决定：首次哈希是否应先给已有身份补证明，还是把“未验证内容不继承进度”作为明确规则；并用真实“先播放、后 verify、再重启”的 A19 变体验收。 |
| H2 | **编辑/锁定会间接使在播报告静默失效。** [playback.ts](../packages/core/playback.ts#L75-L82) 要求 playback revision 等于 item 当前 revision；而 [index.ts](../packages/core/index.ts) 的 `assign/edit/unlock/processReview` 等都会增加 item revision。Controller 对 `progress` 收到 Core `false` 只返回 `accepted:false`，不会提示用户。 | 播放中人工改标题或进行复核，后续进度/结束报告可能被丢弃，直到重新开始播放；用户会以为进度已保存。请明确“编辑时是否暂停/重新打开播放”或让播放会话有独立于编辑 revision 的失效规则，并补并发回归。 |
| H3 | **桌面报告链一次失败会永久 rejected。** [renderer.ts](../apps/desktop/renderer.ts#L30-L56) 用 `sequence = sequence.then(async()=>...)` 串行 POST，没有 `catch` 恢复；一次网络/HTTP 失败后后续报告不会执行。 | 播放中任何一次进度/暂停上报失败，可能让 UI 的进度上报从该点起全部停止，且页面刷新才能恢复。至少需要隔离单次失败、保留错误状态和可恢复策略；桌面 smoke 中应模拟 4xx/网络错误。 |
| H4 | **剧场/分段保护没有清掉扫描 stage 的集号投影。** [recognition.ts](../packages/core/recognition.ts#L84-L138) 的解析候选可没有 episode，但 `refresh` 最后回退到 `originalProjection.episode`。**已复现**：隔离临时库扫描 `剧场版 Example 01.mkv` 后，item 显示 `episode=1`，local 候选 `episode=null`，original 是扫描阶段的 `{"episode":1}`。 | 电影/范围识别可能仍显示一个自动猜出的集号，影响详情分组和未来自动匹配。需要决定：电影是否不参与集号展示，或保留集号但标记为“仅供浏览”；应加回归测试，当前不应把它当成已验证保护。 |
| M1 | **模型过期租约与预算恢复。** [enhance.ts](../packages/core/enhance.ts#L64-L84) 先把过期 `running` 标 `timeout`，随后把同一 token 下非 `cancelled` 状态作为缓存返回；领取时扣减预算，失败/超时计入失败，需重新授权才能清缓存。 | 模型崩溃或 90 秒租约超时后，用户可能看到缓存中的失败且预算已减少，只有重新授权才能重跑。应将其作为明确运维策略并在 UI/文档中说明，补崩溃、过期、低内存和跨进程场景。 |
| M2 | **扫描单飞只有 PID 存活判断，无心跳/租约。** [scanner.ts](../packages/core/scanner.ts#L26-L42) 只查 `process.kill(pid, 0)`，只有 ESRCH 允许接管。PID 复用、长时间卡住的进程或权限异常会阻止接管。 | 大规模/异常中断时可能“扫描一直 running”，需要管理员手工处理。考虑加入显式取消/过期策略，或至少在诊断输出中列出 running PID 与开始时间；同时验证跨进程重启。 |
| M3 | **检查—使用窗口仍存在。** [analysis.ts](../packages/core/analysis.ts#L11-L25) 先 `checkedPath`，再由 ffprobe/ffmpeg 打开路径；播放器也是先计划选路径、后由引擎打开。路径中符号链接替换、同路径替换都可能发生在两次操作之间。 | 当前本地信任假设下风险有限，但媒体上传/共享不可信目录时不应把白名单和超时当成沙箱；应考虑句柄传递、受限沙箱或明确威胁模型。 |
| M4 | **桌面页面没有 CSP。** [index.html](../apps/desktop/index.html#L1-L77) 只有脚本标签，没有 `Content-Security-Policy`；虽然 Electron 有 sandbox/contextIsolation、主进程校验 sender，页面一旦被 XSS 就只能限制在同源能力接口内。 | 若要承载不可信或未来的远程资料内容，先加严格 CSP、禁止内联/外部脚本，并审计 `desktop` IPC 的每个 action。目前本地静态模块降低了可利用性，但不能替代 CSP。 |
| M5 | **缓存无 TTL/淘汰策略。** `search_cache` 的查询缓存不随授权撤销自动清理；`artwork` BLOB、`presentations` 也不自动回收；标题复核详情缓存则有 24 小时刷新。 | 长期使用会累积空间，撤销授权后仍可看旧资料是既定行为还是需要清理需产品确认；在隐私场景中还要提供手动清理/导出说明。 |
| M6 | **重新授权会清掉限流暂停。** [metadata.ts](../packages/core/metadata.ts#L64-L70) 以 `until_ms=0` 重新启用授权，而 429 的暂停也写在同一列；换 TMDB 令牌只释放 401，不释放 429。 | 重新授权可能绕过 Retry-After，需确认这是“用户显式重新授权”的预期能力，还是应保留 429 的服务端限流约束。 |
| M7 | **RC1 JS 代码的信任边界。** [parser.ts](../packages/core/parser.ts#L19-L37) 校验冻结权重文件的摘要，但不签名同目录的 `run.cjs`/规则/合并 JS；本机模型存储则验证签名与文件哈希，仍依赖用户目录权限。 | 权重完整性不等于整包代码完整性。发布前应固定依赖并验证整个解析器包的来源；模型仓库 ACL、校验后替换的竞态也应以部署威胁模型验收。 |
| M8 | **解析队列阻塞边界。** [jobs.ts](../packages/core/jobs.ts#L38-L61) 的规则解析是同步 CPU 工作，仅在 `parseSource` 非空时每 8 项让出事件循环；`Library.worker()` 未传这个参数。 | 大目录解析期间 Ctrl+C/桌面进度响应可能延迟。需要测量真实文件名分布下的延迟，再决定是否无条件分片让出；这不影响当前小样本自动测试。 |

### 8.1 手工验收清单

1. **隔离与备份**：只用临时 `NOPPA_DB` 和可丢弃副本；真实目录先备份。导出/分享前脱敏路径、标题和观看历史；不要把令牌贴进日志或 fixture。
2. **离线扫描**：临时目录准备电影、动画、未知名、外挂字幕、嵌套目录、不可读子树和同名替换；运行 `add`、`scan`、`worker`、`items`、`detail`，再重启重复，比较 ID、数量、文件 mtime、内容和 coverage。
3. **身份与副本**：先播放/写入进度，再分别对未变化、同大小替换、复制到另一路径的文件运行 `verify`/`linkCopy`，确认 H1 的产品预期；检查旧历史、锁和分段是否仍可追溯。
4. **并发**：播放中通过另一进程 `edit`/`unlock`、重扫、启动第二次 `scan`、取消扫描、撤销授权；检查 H2/H3/M2 的实际表现和 UI 提示。
5. **播放**：在有真实 mpv/native/libmedia 的 Windows 设备上按 A11–A13 做五分钟、回拖、重复结束、手动停止、杀进程；核对跨段不误标看完、重启续播误差和残留进程。当前普通测试只能证明模拟事件和协议边界。
6. **联网与模型**：以自有 TMDB/Bangumi 凭据和 `NOPPA_LIVE` 测试限流、换令牌、撤权、离线重启、图片失败保留旧图；按 [inference-integration.md](inference-integration.md) 用签名归档验证安装、CPU/CUDA、低内存、租约恢复和权限。未提供真实服务/归档时，应保持“未验收”。
7. **桌面人工操作**：实际系统文件选择器、实体键鼠、音轨、外挂 SRT/ASS/SSA/VTT、复杂字体、全屏焦点、多屏 DPI、扬声器输出和关窗清理；现有 `.ps1` 只覆盖隐藏窗口的合成输入与部分资源。桌面脚本在仓库根目录的预期用法见 [M4 开发起点](M4-start.md#windows-回归)，当前环境能否运行取决于 `.temp` 下的 Electron、解码资源和 FFmpeg 编码器。

## 9. 当前实现与路线图/文档的差异

- M4 路线图的最终目标是原生播放器和桌面宿主集成；当前**默认桌面路径是 Electron + libmedia**，Windows `native-lab`/WebView2/libmpv 仍标为实验或备用。不要把 `npm test` 的模拟 native 结果写成 Windows 实物通过。
- [README](../README.md) 已说明 Windows 原生宿主是实验形态；[M4-start.md](M4-start.md) 的很多段落是历史复测记录，包含当时的提交、临时库和平台限制，不能替代当前工作区代码或本轮的实测结论。
- 当前实现的联网自动刮削、缓存复核、本机模型调度比 M3 预览范围更广；但它们都受授权、显式选项和失败回退保护，且不改变作品/分集身份或观看历史。路线图中的远程库、客户端配对和远程进度仍是后续工作，仓库中没有对应的远程 Core 主体实现。
