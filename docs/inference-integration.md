# Noppa 本机增强识别第三阶段验收

2027-01-02，内部 Windows x64 CPU 集成。消费者只依赖经审批的本地测试包格式和 v1 JSONL 契约，运行时不读取另一个仓库。RC1 保持冻结，未使用 2025 或 2026 语料。没有发布或分发授权。

## 运行

Node 24.17.0，Windows x64 AVX-512，系统 tar.exe、MSVC x64 运行库和 VCOMP140。只接受第二阶段 e14-f-q4_k_m-1、runtime 0.1.0 测试 ZIP，SHA-256 为 9026e46c8b6b9f616bfce4e3c01572ec91b78d3b4be90cb777ec87bb9f7031f4。Core 固定 Ed25519 测试公钥和清单摘要，新组合必须重新验收。先准备本机可写的私有组件目录。安装时需要约 1.11 GB 临时空间，另计已有副本。运行前要求空闲内存至少 1536 MiB，此值是保守策略，未做跨设备标定。

在仓库根目录 PowerShell 中将 $archive 指向现有 ZIP 的绝对路径，$item 和 $source 使用已完成基础解析的条目和来源 ID。示例用独立库，首次使用先按标准 CLI 添加来源、扫描并运行 worker。

```powershell
$env:NOPPA_DB = Join-Path $env:LOCALAPPDATA 'NoppaAcceptance/library.sqlite'
$env:NOPPA_INFERENCE_STORE = Join-Path $env:LOCALAPPDATA 'NoppaAcceptance/inference'
node apps/cli/main.ts installInference (@{archive=$archive} | ConvertTo-Json -Compress)
node apps/cli/main.ts inferenceStatus
node apps/cli/main.ts configureInference '{"enable":true,"budget":5}'
node apps/cli/main.ts enhance (@{item=$item;source=$source} | ConvertTo-Json -Compress)
node apps/cli/main.ts review (@{item=$item} | ConvertTo-Json -Compress)
node apps/cli/main.ts configureInference '{"enable":false}'
```

安装与授权相互独立。安装先核对暂存副本完整摘要，解包后核实清单签名、每项长度和摘要，再以合成文件名自检并原子替换 active.json。安装目录只允许可信单写者，不应放在媒体源内。使用同一目录的不同进程不得并发升级。停用保留文件与历史候选。中断后未引用的目录不参与推理，本轮没有自动清理历史版本或实现卸载。

## 调度与恢复

- SQLite v10 增加库级授权和复核任务。默认关闭。授权预算按本轮保留的任务次数扣减，失败或取消也占用额度。再次授权重置预算并废止旧授权。连续两次组件失败后暂停，修复后显式重新授权。inferenceStatus 展示策略与额度，不代表组件健康检查。
- 增强在显式 enhance 或 search 时运行，扫描线程、基础候选、技术字段和播放进度不变。release-group-1 只处理基础候选带发布组、未锁定的条目。这是独立的产品策略，未验证 E13 阈值，未套用 RC1 15% 选样。不会跨文件或跨季复用。仅向本机进程发送 v、type、随机任务 ID、修订和文件名。
- 本轮采用每次一个进程，单 Core 和单库各限制一项在途任务，忙时跳过或拒绝重复任务。尚未做多库跨进程主机级互斥。启动超时 30 秒，请求超时 15 秒，任务租约 90 秒。磁盘读包时间不计入握手超时。握手后派发前和事务提交前核对授权、任务、基础候选、原文、修订和人工锁。Ctrl+C 取消。不会自动重发已派发的文件名。
- TITLE 的码点区间转换为 UTF-16 后保存为单独候选。多段、非标题字段重叠或原文无法核对时转人工。无建议或进程故障保留标准识别。搜索先做复核，再按来源查缓存，只有独立授权的提供方可联网。不会由组件自动选择作品。
- 当前安装验签、摘要或启动失败时可自检并切回上一安装。测试使用同一版本的两个独立副本。握手后崩溃或协议错误保留基础结果。恢复后可重新授权重试。没有可用副本时仍能离线浏览和纠正。

## 验收记录

```powershell
npm run typecheck
$env:NOPPA_TEST_INFERENCE_ARCHIVE = $archive
node --test test/inference.test.ts
npm test
```

无授权制品时不设置 NOPPA_TEST_INFERENCE_ARCHIVE，真实导入用例自动跳过。测试创建一次性数据库和组件目录，仅损坏临时副本。全套类型检查通过，71 项中通过 57、失败 0、跳过 14。跳过项涉及外部播放器、真实在线提供方、字幕附件环境。专项 6/6 通过。

- AI01、02、05、07–09 本机相关场景覆盖禁用、预算与重复、拒绝错握手、乱码、超长帧、非法区间、重复结果、超时、异常退出、缓存命中与未命中、独立授权、撤销、取消重试和人工锁。模拟提供方只收到标题及筛选条件。另测 v10 迁移中断后重开。冻结 CPU 六条参考测试单独通过。未重跑 RC1 整批模型评分。
- AI06 本机对照使用 AMD Ryzen 7 H 260、Windows x64。合成输入 [🌙] Example - 01.mkv 返回 Example，码点 [4,11) 对应 UTF-16 [5,12)。最终全套单次关闭耗时 0.50 ms，启用冷复核 5030 ms，含验签、逐件摘要、启动、请求和退出。另一次 50 ms 采样覆盖安装自检、复核和恢复，观测到的单个子进程最大峰值工作集 950800384 字节，最大采样累计 CPU 时间 6.19 秒。未统计父进程、队列分布或并发播放掉帧。数据仅为单机观测。
- 实包导入后破坏新副本签名，恢复前一副本并完成复核。再用相同长度的错误分类头替换仅存副本，返回 unavailable，未新增候选。未测试干净系统、非 AVX-512、低配 NAS、其他平台、远端设备、GPU、跨版本升级或正式签名渠道。

## M4 桌面接入

Windows 桌面默认从 LOCALAPPDATA 下的 Noppa/inference 加载，NOPPA_INFERENCE_STORE 可覆盖。设置中的 Qwen 辅助识别支持选择现有签名 ZIP，导入和启用分别操作。初始关闭，开关保存在当前库。默认每轮 100 项，可设为 1–10000，重置额度重新授权。旧授权的历史结果保留。界面显示安装指针状态，运行时仍验证签名和文件摘要。可用内存不足 1536 MiB 时优先使用缓存并暂缓新任务。

普通搜索使用 release-group-1。复核已刮削作品时，只有缓存无法核对标题才调用模型，未标发布组的条目使用 cache-mismatch-1。两种策略均要求有效授权，建议必须通过提供方片名或别名验证才可成为显示标题。安装不依赖研究仓库，未提供模型分发或自动下载。

在安装过签名组件的机器上，另用隔离测试库运行以下验证。

~~~powershell
$env:NOPPA_INFERENCE_STORE = Join-Path $env:LOCALAPPDATA 'Noppa/inference'
$env:NOPPA_TEST_INSTALLED_MODEL = '1'
node --test --test-name-pattern='installed model' test/inference.test.ts
~~~
