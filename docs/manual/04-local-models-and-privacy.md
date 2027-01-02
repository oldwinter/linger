# 04 · 本地模型、隐私保护与网络流量透明

本机推理说明模型在哪里运行。联网搜索、工具和后台更新仍可能向机外发送数据。本章介绍 LingerX 的本地模型管理、多模型源路由、实时上下文与硬件性能监控、Privacy Airlock 隐私气闸以及 Network Activity 网络流量观测。

## 本地模型与模型库

前往 **Settings › Models**（`/t/:tenantId/settings/models`，工程模式下顶部分段标签整合了 **模型 `?tab=models` / 后台模型 `?tab=routing` / 统一网关 `?tab=gateway`**），选择顶部目标 **Local Computer**（支持按名称搜索及 `All / Online / Offline` 状态筛选），即可统一管理该电脑上的本地模型、自托管/BYOK 端点与订阅制运行时。

### 本地推理引擎与硬件适配

- **PolyStrata / llama.cpp / oMLX 引擎**：
  - 在消费级 NVIDIA 显卡与 Apple Silicon Mac 上，**PolyStrata** 支持 MoE 专家分层缓存（高频专家常驻显存，其余位于系统内存或 SSD）与 **BasinKV** 稀疏长上下文 KV 卸载，支持 **Qwen4-35B-A3B**（原生视觉 `mmproj-BF16`、内嵌 MTP 推测解码与零思考 `none` 模式）、**Inkling 2 Mini**、**Qwen3.8-Flash-Next** 等模型在消费级设备上稳定运行 64K–256K 上下文。
  - 在 Apple Silicon Mac 上同时支持 **oMLX** 本地原生引擎（具备 Hot RAM Cache、Paged SSD Cache、ANE Prefill、Apple Silicon M5+ 原生 INT8/NAX A8 预填充门控与 Memory Guard 内存保护），支持**实时预填充进度上报**、**跨 Pi/网关/多模态 Worker 的端到端单请求中止（不卸载已加载模型）**、**按模型族推荐采样与纯钩子思考档位对齐**、**超过 64K 上下文的平滑本地压缩**，以及临时对话/冷探针的 `X-oMLX-Cache: off` 缓存隔离。
  - _注（oMLX Wave 2 契约冻结与 Wave 2.5 守护进程进度）_：仅限 Apple Silicon macOS（`darwin/arm64`），Local Daemon 与 Desktop IPC 协议层现已完整合入并冻结 **oMLX Wave 2（`PR-OM3` + `PR-OM4`）** 与 **Wave 2.5 Slice A2** 能力——涵盖 Apple Silicon 智能模型推荐、MoE 卸载适配评估、按文件列表选择性下载、代次绑定的热内存/SSD 前缀缓存清理、零提示词落盘的三态 Cache X-Ray 探针、DFlash/MTP 推测解码预设（与 LoRA / MoE SSD 卸载双向互斥护栏）、结构化 HTTP 503 Metal OOM 降档诊断与 `brew install --cask omlx` 升级提示，以及新增的 **一键本机微基准测试 SSE 流**（`/omlx/bench/start|cancel`，默认 `prompt_tokens=512`、`output_tokens=128`、`runs=3`，两层前台对话独占排斥锁确保压测绝不抢占或阻塞活跃聊天）、**只读用量历史透传**（`/omlx/usage`，支持 `1h`/`6h`/`24h`/`7d`/`30d`/`all` 窗口，仅汇总计数与速率且绝不接触提示词正文）、**零重载单请求 LoRA 切换**（受控本地环回透传 `lora_adapter`，与 `dflash`/`mtp` 互斥并在旧版 422 时结构化降级）、**语义模型别名**（`additional_aliases`，最多 16 个，支持按别名直接加载/卸载）、**只读多模态嵌入能力探测**（识别 Jina v5 omni、EmbeddingGemma 2 等文本/图像/音频模态与维度）以及**按角色（对话/嵌入/辅助）隔离的 oMLX 辅助模型钉住与 1 秒有界重试预算**；外部只读附着实例自动禁用写操作，对应 Web 设置页交互面板待后续合入（技术契约见 [docs/omlx-wave2-contract.md](../omlx-wave2-contract.md)）。
- **Model Autopilot 与模型市场**：
  - **My Models / Model Market** 会自动识别当前电脑的统一内存或独立显存、系统内存与剩余磁盘空间（Apple 芯片已精确对齐 Metal 可用工作集与 24 GB 预算上限，并配套有界托管调优重启与自动回滚保护），标注 **Recommended / Fits right now / Best for this Mac (computer)**，并将超出硬件承载能力的模型归入 **Not available on this computer**。资格判断现会合理估算系统保留内存与可回收统一内存上限，避免误报 64 GB 内存需求或按静态总内存误拒可用设备；当硬件确不满足条件时会直接禁用选择器。
  - 每个模型卡片清晰展示参数量、内存占用、磁盘占用、下载体积与上下文长度，并支持 **Download / Pause / Resume / Start / Stop / Remove**（模型下载已强化完整性校验、206/200 断点续传暂存、磁盘空间失败关闭预检与飞行模式拦截）；磁盘紧张时可使用 **Clean up unused models** 一键清理空闲或加载失败的模型文件。
  - 内存不足时，点击启动会弹窗提示 **Free up memory（停止已占用的其他模型再启动）** 或在低内存模式下自动降级并发槽位与上下文窗口（界面会显示 `Tight memory` 或低内存运行提示）。
  - 所有支持本地推理的模型均可查看并一键复制本地 OpenAI 兼容 **API address**。
  - **统一引擎热更新与详情页精简**：桌面端已通过统一 Schema 3 清单实现 `localmodels` / `localmodels-python` 双轨后台静默热切换（零弹窗、零重启，失败隔离不影响主应用），因此 **Settings › Models** 详情页已移除独立的本地模型运行时更新入口。
- **多维全模态模型中心、开放自定义模型与统一硬件加速开关**：
  - **Settings › Models** 顶部提供 **8 个能力分类标签**——**全部**、**对话与视觉**（支持一键筛出视觉多模态 VLM 模型）、**语音识别 (ASR)**、**语音合成 (TTS)**、**向量与重排**、**文字识别 (OCR)**、**图像与视频** 与 **自定义**，并新增 **VAD（语音活动检测）卡片**与统一内存池用量拆解；**ASR / TTS** 与 **Settings › 语音** 双向实时同步；多模态引擎按宿主机平台如实标注支持状态（如 Apple Silicon MLX 的 `oMLX`、`mflux`、`mlx-video` 仅支持 `darwin/arm64`，其中本地 `mflux` 生图强制要求本机运行时满足 **Python >= 3.11** 与 **Pillow >= 13.0.0** 安全底线，不满足或无法核验时默认失败关闭拦截并给出升级指引）。
  - **跨平台 ONNX 向量、重排与 PP-OCRv6 离线文字识别（已正式上线）**：内置跨平台 ONNX 引擎，原生支持 **`Qwen3-Embedding-0.6B`** 向量嵌入、**`Qwen3-Reranker`** 结果重排与 **`PP-OCRv6`** 离线文字识别（支持 PNG / JPEG / WebP / BMP / TIFF；自动接入本地检索并在加速异常时回退 CPU）。在 **文字识别 (OCR)** 标签页内置 ≤ 2.5 MB 图片实时试测区（展示识别耗时、逐行结果与置信度），同步提供 `teamhub ocr <image>` CLI 离线识图。
  - **全维本地语音引擎**：原生接入跨平台 **Sherpa-ONNX** 引擎的 **FunASR Nano（ASR）** 与 **Kokoro v1.1（中英文混读 TTS，含 8 款中英音色与中英混读试听）**，以及 Apple Silicon 专属 **MLX Audio 8-bit** 引擎的 **Qwen3-ASR 1.7B** 与 **Qwen3-TTS CustomVoice（含中/英/日/韩及方言音色）**；下载前自动检查保存位置磁盘空间并随模型补齐缺失语音组件。
  - **开放式自定义本地模型（Hugging Face / ModelScope 与本机只读目录复用）**：在 **自定义** 标签页可按标准 `作者/模型名` 先探测任意 Hugging Face / ModelScope 仓库（识别权重格式、推荐引擎与体积）再一键下载安装；同时，桌面端 **Settings › 模型 › 本地模型** 页面新增 **复用电脑上已有的模型目录（只读）** 面板，可直接添加电脑上已有的外部权重目录进行只读扫描（支持 `.gguf` / Ollama `sha256-*` 与带 `config.json` 的基础 `.safetensors` 权重，不复制不修改、跳过托管目录重叠路径并自动隐藏重复模型；点击 **移除引用（保留原文件）** 仅解绑索引，绝不删除磁盘原文件；飞行模式下同样可用），与 `teamhub models custom` CLI 能力对齐。
  - **VLM 视觉加载失败时的本机纯文字安全恢复（仅桌面端托管本地模型）**：当托管本地多模态视觉模型因内存/显存不足（`vision_memory`）或视觉投影器/编码器启动失败（`vision_projector`）而未能加载时，Daemon 会先彻底排空并释放失败加载占用的内存，随后在模型页展示 5 分钟有效的授权提示卡——你可以点击 **改用纯文字继续**（仅在本机以 `skip_vision_encoder` 重新加载同一模型处理文字，**绝不静默改用云端**，原输入与图片完整保留）或点击 **取消**。
  - **免加载运行参数预设、分模型空闲 TTL、JIT LRU 上限与单模型 oMLX 内存/KV 缓存上限（仅 LingerX Desktop，非 Labs）**：在 **Settings › Models** 展开任意模型详情时，可在 **运行参数预设（日常模式默认折叠于「默认运行设置 › 展开调整」）** 中按**目录模型 ID 严格隔离**地预配运行参数（离线与飞行模式可用，同系列不同量化版本互不串用；已加载会话自动冻结当前快照，修改「下次加载生效」不会干扰正在进行的对话）：
    - **受托管引擎通用参数**（oMLX / llama.cpp / PolyStrata / Strata / MLX）：**上下文长度**（`512–262,144`，快捷档 `8K / 16K / 32K / 64K`，按模型原生上限自动封顶）、**温度（Temperature）**（`0.0–2.0`，快捷档 `0.2 / 0.7 / 1.0`）、**最大输出长度**（`64–131,072`，快捷档 `2048 / 4096 / 8192`），以及底层预设支持的 **分模型空闲卸载时间（`idle_ttl_seconds`，范围 `1–86,400` 秒）**（优先级高于全局默认空闲卸载时间；自动 JIT 加载的模型默认空闲卸载时间为 **60 秒**，并在内存需要腾挪时按 **LRU 最久未用** 自动替换最旧的空闲自动加载模型，同时严格保护手动加载、已钉住、正在服务租约或正在运行基准测试的模型不被误卸载）。
    - **Apple Silicon 受托管 oMLX 专属内存与 KV 缓存上限**：**内存上限保护（GB）**（`2–192 GB`，按主机物理内存动态封顶；自适应默认 ≤24 GiB 为 `15 GB`、≤48 GiB 为 `24 GB`）、**内存 KV 缓存上限**（`128 MB–32,768 MB`，快捷档 `512MB / 1GB / 2GB / 4GB`，自适应默认 `1GB / 2GB / 4GB`）与 **SSD KV 缓存上限**（`1–256 GB`，快捷档 `8GB / 16GB / 32GB / 64GB`，自适应默认 `32GB / 48GB / 64GB`）。
    - 支持 **保存预设**（未加载时）、**下次加载生效**、**立即应用并重载** 与 **恢复默认**；对于非托管外部引擎（Ollama / LM Studio / vLLM / 非托管 oMLX），界面明确标为 **只读外部引擎** 绝不越权修改，并提供一键 **复制参考配置**。
  - **硬件适配筛选、行内量化、0 Hz 静态指标、单次请求拆解、运行日志、崩溃自愈与一键搬迁**：支持一键筛选 **适合我的电脑** 模型、在卡片行内直接切换量化版本、展示实测或静态预估流畅度徽章（`丝滑 / 流畅 / 可运行 / 较慢 / 吃力`）。展开模型详情的 **性能表现（Performance）** 严格采用 **0 Hz 零后台轮询**（仅在打开页面或手动复检/启停模型后按需读取），以 2×2 卡片呈现 **生成速度（tok/s）、首字响应（s）、上下文读取（tok/s）与显存占用（GB，≥85% 预警）** 及近期火花趋势，并在聊天区由受托管本地库 Pi 模型生成的每条完整回复旁提供按需点击的 **单次请求数值（Request metrics）** 弹层（前缀缓存全命中时在上下文读取项诚实标示 **缓存命中**）；云端与代理模型指标现与同名本地目录模型彻底隔离，避免指标串用。桌面端支持本机只读查看**引擎运行日志**（自动遮蔽常见邮箱与用户主目录路径）；删除模型默认安全移入系统回收站（可勾选永久删除），并支持在桌面端**一键搬迁本地模型目录至其他磁盘**（先复制并校验文件后再切换，搬迁中断或取消后的恢复提示留在打开的卡片内且不将原始路径持久化至浏览器）；底层本地推理引擎配备**有界崩溃自动重启与熔断器**，自动从异常崩溃中恢复而不陷入死循环。
  - 顶部新增 **硬件加速（Hardware acceleration）** 统一开关：默认针对本地语音（ASR / TTS）及跨平台 ONNX / 扩展引擎优先启用 GPU 与神经引擎加速（按设备展示 `Metal / CoreML / CUDA / DirectML / CPU`），也可一键切至 CPU 模式释放显存/内存（Apple Silicon 原生 MLX 媒体引擎保持 Metal 调度）；该开关与 **语音设置** 及 `teamhub models accel` 双向实时同步。
- **上下文感知 Computer MCP 按需暴露、有界工具输出落盘与本地工具调用修复**：对上下文窗口 `<= 64K` 的本地托管 Pi 模型，在非 UI 意图的首轮对话中守护进程会自动将 `computer` GUI 自动化工具延迟至 `tool_search` 按需加载（降低小窗口 Token 占用；出现 UI/浏览器意图、多轮续聊或云端/BYOK 模型时自动直出，亦可通过环境变量 `LINGER_PI_DEFER_EXTERNAL_MCP=0` 关闭），并采用确定性 O(n) 白名单解析器安全修复本地模型偶发的原始 `tool_call` 标签而不误触发 Markdown 代码块示例。同时，当本地工具或 MCP 代理返回超长结果时，会按上下文窗口动态截断并写入单次操作隔离的私有落盘文件（单文件上限 `4 MiB`），在输出末尾提供 `spill_id` 与续读偏移游标供 Agent 通过本机受控 RPC `tools/read_spill` 分片续读（严格绑定操作归属、防路径穿越与符号链接逃逸，操作结束后自动清理）。
- **Layer-2 冷房间输入意图前缀预热**：当你打开一个单助手冷房间并在聊天输入框开始输入时，Web 端会发送带独立节流的 `compose` 意图心跳，由本机守护进程提前预热该房间的模型上下文前缀（多助手群聊自动降级为普通浏览心跳），在你按下发送前缩短首字延迟（TTFT）。

### 下载源切换（Hugging Face / ModelScope）

在 **Settings › Models** 中可随时切换模型下载镜像源：

- **Hugging Face**
- **ModelScope**（中国大陆网络环境推荐）
- **Custom**（自定义镜像源，也可通过 `teamhub models mirror set` 配置）

## 订阅制运行时、BYOK 与 Magpie 本地网关

LingerX 支持在同一台电脑上同时使用多种模型来源，并可按每个助手独立指定模型与运行时：

### 1. 订阅制编码 CLI（Subscription）

在 **Settings › Models** 的 **Subscription** 标签页中，可查看并批量切换当前电脑上已登录且就绪的编码 CLI 运行时。LingerX 本地守护进程原生支持探测与调度以下 **9 种运行时**（含官方内联图标）：

`Pi`、`Claude Code (claude)`、`Codex (codex)`、`Antigravity (agy)`、`Gemini CLI (gemini)`、`Cursor CLI (cursor)`、`OpenCode (opencode)`、`Hermes (hermes)`、`DeepSeek Harness (dsh)`。

其中 **DeepSeek Harness (`dsh`)** 默认运行在干净隔离环境中（仅安全共享本机 Skill 与认证，不加载外部扩展；可在 **Settings › Computers** 按需开启复用本机扩展，或前往 **Settings › 扩展 › 工具 › DeepSeek 扩展** 管理内置/官方扩展与逐字流式/只读巡检桥接）。

批量切换时可选择遇到正在运行助手的处理策略：**Busy: switch after turn（本轮结束后切换）**、**Busy: keep current（跳过忙碌助手）** 或 **Busy: stop and switch now（立即停止并切换）**。

### 2. 手动 BYOK（Model API Key）与自托管本地/局域网端点自动发现

支持为托管的 **Pi** 运行时配置自定义云端 API Key（内置 Zhipu GLM、Volcano Engine Ark 及任意 OpenAI/Anthropic 兼容端点预设），也支持在 **Settings › Models** 中直接**发现并连接自托管（Self-hosted）模型端点**（如本机或局域网已运行的 Ollama、LM Studio、vLLM、oMLX 及普通兼容服务）：

- 界面清晰区分 **下载托管本地模型**、**导入本地模型** 与 **自托管端点（`Self-hosted`）**，并在多源切换、重启与保存失败时保持隔离不串用；
- 自托管端点与云端 BYOK 通道独立排队互不阻塞，且当通过代理访问局域网 HTTP 端点时强制避免泄露密钥；
- 支持为自定义模型设置易记的**模型别名（最多 64 字，仅用于界面展示，请求远端 API 时始终发送真实模型 ID）**，配置时支持拉取模型清单（**List models**）与发送真实连通性测试（**Test**）；系统会自动拦截不完整的 BYOK 保存并在保存失败时保留当前别名草稿、防止覆盖已生效的模型来源配置，所有 Key 仅存储在本机。

### 3. Magpie 本地多订阅网关

如果你同时拥有多个 CLI 订阅或 API 账号，LingerX 在 **Settings › Models** 中集成了可选的 **Magpie local gateway** 接管层：

- **一键接管与无损还原**：检测到本机 Magpie 运行后，点击 **Take over with Magpie** 即可将支持的运行时（如 Claude Code、Codex、Pi、OpenCode）路由经由本地代理统一分发与配额容灾，**不会修改全局 CLI 配置文件**；随时可点击 **Restore previous setup** 一键还原。
- **不干扰本地直连**：本地 **oMLX** 模型、原生直连型运行时以及策略跳过的协议（例如 Privacy Airlock 尚未解析 Gemini 协议时，Gemini 保持原直连配置）均不受影响。
- **离线故障保护（Offline policy）**：当 Magpie 不可达时默认立即暂停请求（`Pause requests immediately`），绝不静默降级到未走代理的云端直连；也可显式选择允许回退到本地 oMLX 或直连。
- **按助手归因（Agent attribution IDs）**：仅传递脱敏后的调用者标识供 Magpie 分账统计，不暴露真实端口或密钥。

### 模型并发、零排队直通与多 Bot 重启恢复

- **云端与代理通道零排队直通**：云端 API 与外部代理模型通道现采用**零排队直通（Zero-queue passthrough）**模式，不再被本地串行槽位阻塞；同时完整保留本机托管 Pi 本地模型的队列调度与 Resource Manager 内存压力安全闸门。
- **本机队列与并行任务默认上限**：
  - 本机受队列保护的每个 Bot 默认允许 **3 个期望并发工作者**，在自托管或高级部署中可通过 `LINGER_AGENT_MODEL_QUEUE_CONCURRENCY=<正整数>` 调节；健康状态会展示期望并发、活跃租约、等待项、阻塞原因和恢复条件。已登录的订阅运行时和已测得的本地模型会继续使用各自协商出的并发上限。
  - 单个执行助手允许同时运行的并发委派后台任务上限（`MaxRunningTasks`）默认已提升至 **30**（可通过 `TEAMHUB_MAX_RUNNING_TASKS` 在 `1..100` 间配置），Agent 唤醒流分发并发（`CONTEXT_DISPATCH_CONCURRENCY`）已提升至 **20**（仍严格保证同一对话上下文内按 FIFO 串行处理）。

```bash
LINGER_AGENT_MODEL_QUEUE_CONCURRENCY=4
TEAMHUB_MAX_RUNNING_TASKS=30
```

- **多 Bot 重启恢复加固**：当电脑离线、升级重启或主动执行更新切换（写入 `force_switch_update` 提示）时，TeamHub 与桌面端会重置在线锚点并分波次平滑恢复中断任务——多波次排队恢复以电脑持续在线时间（受 24 小时手动操作保留期约束）计算过期窗口，防止排在后序波次的助手被误判过期，同时准确保留手动退出时的恢复抑制提示。

## 统一网关UnifiedGateway

前往 **Settings › 模型 › 统一网关（Unified Gateway）**（`/t/:tenantId/settings/models?tab=gateway`，旧 `/t/:tenantId/settings/gateway` 书签自动跳转；仅 LingerX Desktop 本机守护进程可用），你可以将本机已安装的本地模型通过一套统一的本地 HTTP API 暴露给外部编码与聊天客户端（全程零云端外联），并支持切换至低内存 **网关模式（Gateway Mode）**：

- **监听地址与 9 大兼容协议端点（含多轮 Responses 续接、本地生图、本地 OCR 与 ASR 分段时间戳）**：默认关闭，按需在设置页点击 **启动 / 停止**；默认监听本机回环 **`http://127.0.0.1:23333`**（端口可在 `1024–65535` 间自定义），一套端口同时兼容：
  - **OpenAI Chat Completions**：`POST /v1/chat/completions`
  - **OpenAI Responses（支持 `previous_response_id` 多轮续接）**：`POST /v1/responses`（内置有界纯内存会话续接缓存：最多 64 条、单链 256 KiB / 总计 16 MiB、15 分钟 TTL、最大 64 跳深度，按密钥版本与网络边界隔离）
  - **Anthropic Messages**：`POST /v1/messages`、`POST /v1/messages/count_tokens`
  - **OpenAI Embeddings（向量嵌入）**：`POST /v1/embeddings`（单批上限 128 条 / 请求体 4 MiB）
  - **OpenAI Audio Transcriptions（语音转写 ASR）**：`POST /v1/audio/transcriptions`（音频上限 25 MiB；支持 `response_format=json / text / verbose_json`，其中 **`verbose_json`** 返回含 `start` / `end` 的**分段级时间戳**与段落文本）
  - **OpenAI Audio Speech（语音合成 TTS）**：`POST /v1/audio/speech`（单次上限 8,192 字，支持流式 WAV 输出）
  - **OpenAI Image Generations（本地生图）**：`POST /v1/images/generations`（由本机 `mflux` / LocalMedia 引擎执行，单次最多 `n=4` 张、提示词上限 4,000 字、支持 `256×256` 至 `1024×1024` / `1024×576` 等 8 档防 OOM 安全分辨率，强制仅返回 `response_format=b64_json` 零外存依赖，且不在日志与网络审计中记录提示词正文）
  - **本地离线文字识别（OCR）**：`POST /v1/ocr`（本机受托管 ONNX **PP-OCRv6**，默认模型 `pp-ocrv6-medium`，同时在 `GET /v1/models` 中标注 `capabilities.ocr: true`；支持 `multipart/form-data`、`application/json` 的 `image_base64`（JSON 上限 18 MiB）及原始图片二进制，解码图上限 **12 MiB** 并做 PNG/JPEG/WebP/BMP/TIFF 魔数校验，返回全文 + 逐行坐标与置信度或纯文本；严格遵守飞行模式，缺权重返回 `409 airgap_blocked`，ONNX worker 空闲 5 分钟自动回收）
  - **模型列表与健康探针**：`GET /v1/models`、`GET /v1/models/:id` 与 `GET /health`（仅本机回环免鉴权存活探针）
  - _注：当前 **Settings › 统一网关** 网页内的 API 文档抽屉与 7 套客户端预设已覆盖 `/v1/images/generations` 与 Responses `previous_response_id` 示例，尚未补充 `/v1/ocr` 与 `verbose_json` 示例（本机网关 HTTP API 与 `GET /v1/models` 均已可直接调用）。_
- **集中式 24 GiB 本地内存仲裁器、Worker 完成栅栏与统一网关租约准入**：守护进程升级为集中式 **MemoryArbiter**，统一协调主对话 LLM、多模态音频/ONNX/生图/视频 Worker 以及 **Unified Gateway 外部请求租约准入**（24 GiB Apple Silicon 默认安全上限 `15.5 GiB`、预留常驻嵌入/重排模型，自动在 `coexist` 共存、`soft_yield` 卸载非固定 LLM 并保留 oMLX SSD KV 缓存、以及视频生成 `exclusive_lease` 间仲裁），并为多模态推理 Worker 增加活跃请求完成栅栏与端到端中止传播，避免并发调用触发 OOM 或抢占冲突。
- **低内存「网关模式（Gateway Mode）」、零数据库冷启动与无损升满血版（仅桌面端）**：
  - **零数据库独立冷启动（Standalone Gateway）**：首次安装启动时可直接选择 **Start as Local Model Gateway（复用应用内置运行环境，无需数据库、账号或另装 Node.js）**，先核验运行态与纯本地模式后再呈现适配操作，秒级进入轻量独立网关控制台——支持**原地即时切换中英文语言（不离开当前页、不丢搜索与焦点）**、**独立于完整版记住外观主题（浅色/深色/纯黑）**、直接浏览目录并安装/取消/卸载本地模型（飞行模式下暂停下载）；日后随时可点击 **Set up full LingerX** 无损升级为完整版 LingerX，自动保留全部已下载本地模型、统一网关端口与 `0600` API 密钥。
  - **完整版热切换至网关模式**：从桌面托盘或模式设置一键切换至 **网关模式** 后，桌面端会暂停完整 TeamHub / Node / PostgreSQL 服务以显著释放内存，**同时保持已加载的本地模型与统一网关持续运行无需重载**。此时托盘切换为精简网关菜单，独立轻量控制台集中提供网关启停、活跃进程与延迟遥测、**模型空闲自动卸载（`从不 / 5 / 15 / 30 / 60 分钟`）**、进入时自动启动网关、飞行模式、运行期智能防休眠守卫与导出脱敏资源快照，随时一键返回完整模式。
- **模型按需暴露与待机冷启动**：可在 **模型** 列表中逐个开关哪些已安装本地模型对外可见（展示加载状态、能力标签与并发槽数），并可开启 **按需自动加载待机模型**，当外部客户端请求待机模型时自动冷启动加载。
- **内置 API 文档与 7 套客户端预设**：点击 **API 文档** 即可按当前端口与示例模型 ID 一键复制 **Claude Code、Codex CLI、Cursor、Cherry Studio、OpenAI SDK、Anthropic SDK** 与 **`curl (All 7)`** 的即用配置（支持切换占位密钥或填入真实 API 密钥）。
- **零信任鉴权、局域网共享与飞行模式联动**：
  - 守护进程自动生成 `sk-lx-` 前缀的 256-bit 随机 API 密钥，以 `0600` 权限独立存于 `unified-gateway-secret.json`（诊断导出包硬性排除且日志自动脱敏），支持 `Authorization: Bearer <KEY>` 或 `x-api-key: <KEY>` 鉴权，并支持随时一键重置；默认开启鉴权，仅在关闭局域网共享时可勾选 **允许本机回环免密**。
  - 网关强制拒绝跨源浏览器 `Origin` 请求与未授权 `Host` 头以防 DNS 重绑定；视觉输入仅接受 `base64 data URI`，拒绝远程图片 URL 以防 SSRF 与绕过飞行模式。
  - 可按需开启 **局域网共享（LAN Sharing）**：自动发现并绑定私有物理 IPv4 网卡（仅放行 RFC1918 与 Tailscale 私网来源），开启后**强制锁定 API 密钥鉴权不可关闭**；开启 **Air-Gapped Mode** 后局域网共享立即暂停（保留本机 `127.0.0.1` 推理），退出飞行模式后自动恢复；所有网关请求均实时记录在 **Network Activity** 中。

## 后台任务模型路由与省流预设

前往 **Settings › 模型 › 后台模型（Background models）**（`/t/:tenantId/settings/models?tab=routing`，旧 `/t/:tenantId/settings/system-models` 书签自动跳转），可以单独控制 **10 类内置后台系统任务** 使用哪台电脑、哪个运行时和哪个模型，避免后台任务挤占主对话配额或队列：

- `Wiki compiler`（个人 Wiki 夜间/手动编译）
- `Wiki nightly lint`（Wiki 矛盾与无依据声明巡检）
- `Personal Memory`（每日/每周记忆总结与事实抽取）
- `Agent working memory`（无工具后台提炼 `MEMORY.md`）
- `Profile & insights`（个人画像更新与每日洞察）
- `Voice & meeting notes`（会议总结与语音问答）
- `Permission review`（后台工具权限安全预审）
- `Look Around sweeps`（定时只读工作区/频道巡检）
- `Event triage`（唤醒 Another Me 前的外部事件预过滤）
- `Routine default`（后台例程的默认低成本模型）

**按模型族推荐采样温度、快慢双队列与能力分级省流预设**：

- **按模型族控温与思考预算**：为不同本地模型族自动匹配推荐的后台采样温度与自定义微调（如 Spark-X2.6 推荐 `0.2` 并关闭思考、Qwen3/Qwen4 思考模型推荐 `0.4` 防复读、DeepSeek-R1 推荐 `0.5` 防坍缩），并支持关闭或调低后台思考预算；对固定采样温度的推理模型、不支持覆盖的运行时与只读 `Look Around` 会自动禁用手工温度覆盖以免请求失败。
- **快慢双通道队列、按任务分级本地路由与 `<100ms` 内存仲裁让路切换**：后台任务按快/慢双队列调度避免耗时编译阻塞轻量巡检，并支持按需唤醒已下载的待机本地模型。Node Services 混合路由器（`hybrid-router`）现按 **三级任务分类** 动态调度本地与云端——**`trivial_background`**（标题生成、摘要压缩、分类、打标、心跳摘要与巡视等）、**`standard_background`**（记忆整理、个人洞察、Wiki 刷新/Lint、日常例程等）与 **`interactive_reasoning`**（主对话、深度编码、会议纪要、工具审批与任务委派），并通过事件驱动的 `memoryArbiterYielded` 推送在 **`<100ms`** 内感知本机内存仲裁让路：常规模式下本机让路时后台任务自动平滑切换至云端不卡死；而在 **Air-Gapped 飞行模式**、**Privacy Airlock Strict** 或**私有任务**边界下严格 fail-closed 阻断（并强制单调安全姿态下限），绝不静默外发云端。
- **一键省流预设（Token-saving preset）**：按模型能力分级推荐，点击 **Apply to 9 background workloads** 可将除 `Voice & meeting notes` 外的全部 9 项后台任务一键路由到更经济的云端模型或本地模型（oMLX / Ollama / LM Studio），同时保持 Another Me 主对话继续使用你的主力模型；页面底部实时联动 **SavingsLedger** 展示每月节省的云端费用估算与本地卸载比例。

## 上下文占用与运行态监控

### 聊天输入框上下文环形表（Context Occupancy Gauge）与压缩韧性

在聊天输入框模型切换按钮旁，LingerX 提供了一个安静的 **16px 环形上下文占用指示器**：

- 占用率在日常模式下低于 **75%**（工程模式下低于 **60%**）时保持低调静默，不干扰阅读。
- 点击或悬停可展开结构化上下文分布明细（展示当前运行时、Token 占用占比及估算来源拆解），并新增 **诚实提示词缓存有效期倒计时（Prompt cache window）**——明确区分 **Exact（精确）** 与 **Estimated（估算）** 缓存窗口，提醒即将过期时若续发可复用的缓存 Token 数与潜在重读成本。
- **空闲手动压缩、自动压缩阈值与压缩韧性保护**：
  - 在支持压缩的会话空闲期间（回复结束后），直接点击用量环内的 **立即压缩上下文** 即可主动腾出空间（若压缩期间收到新消息会自动安全中止）；对支持的模型或会话，还可按需设置**自动压缩阈值**百分比（或保持自动）。
  - 多次压缩期间系统会自动**保留当前活跃的用户硬约束**并将大体积工具原始输出保持遮罩不灌入压缩历史；若压缩遇到上游 HTTP `429` 或限流/额度错误（`rate_limit*` / `quota_exceeded`），运行时会在**严格遵守当前隐私边界**的前提下尝试安全回退——处于本地模型、BYOK、飞行模式、严格 Airlock、无记忆会话或未知隐私边界时（受 `LINGER_PI_COMPACTION_PRIVACY` 控制，fail-closed）**仅允许回退至已托管本地模型**，普通云端会话仅允许回退至同一云供应商的已配置模型，绝不跨供应商或跨隐私边界外泄；回退完成后时间线会提示“主模型暂时繁忙，已使用 {model} 完成长对话整理”。若自动压缩仍失败，则会进入**失败冷却暂挂**提示（不中断你继续聊天），并就地提供 **立即重试压缩（Retry compaction now）** 按钮供手动恢复。
- 当上下文接近上限时，界面会温和提示“上下文接近已满，早期消息可能会被自动总结”。

### System Monitor、资源与进程、用量洞察及统一存储管理

前往 **Settings › System**（`/t/:tenantId/settings/system`），顶部提供 **5 个一体化系统管理标签页**：**硬件监控（`hardware`）**、**资源与进程（`resources`）**、**网络活动（`network`）**、**用量与上下文（`usage`）** 与 **存储与文件（`storage`）**。其中 **用量与上下文（`?tab=usage`）** 现提供三项可视化洞察能力：

- **53 周每日用量热力图（53-Week Activity Heatmap）**：按 UTC 日历直观展示近 53 周的每日 Token 总量、完成运行次数与估算云端开销，悬停或键盘聚焦任意日期格即可检视当日明细；
- **五维 Token 构成与缓存节省卡（Token Composition & Cache Savings）**：将时间窗内的用量拆解为 **Uncached Input / Output / Reasoning / Cache Read / Cache Write** 五项，并基于目录定价估算提示词缓存节省的云端费用；
- **可选侧栏轻量用量角标（Sidebar Usage Indicator，默认关闭）**：可按需开启在设置侧栏「系统」条目尾部显示紧凑实时指标——支持 **关闭（默认）/ 今日 Token / 今日估算云端费用 / 最紧订阅配额窗口** 四档。

#### 1. 硬件与本地推理遥测（`?tab=hardware`）

实时查看所选 Local Computer 的全栈硬件与推理遥测（支持 `Compact / Verbose` 密度切换与暂停/继续）：

- **实时推理指令带（Command Ribbon）**：Decode 生成速度（`tok/s` 与硬件理论上限占比）、Prefill 预填充速度、首字延迟 **TTFT（Live / p50 / p95 与 Prefix Cache 命中率）**、并发槽位 **In-Flight Batch（active / queued / deferred / stalled）**、内存带宽利用率与本次会话总 Token 里程表，并自动诊断当前瓶颈（`Healthy Headroom` / `Memory BW Bound` / `KV Cache Bound` / `VRAM Pressure` / `Thermal Throttled` / `Prefill Compute Bound`）。
- **内存池精细拆解（Memory Pool）**：按 Apple 统一内存 / 独立显存 / 系统内存逐段可视化：`Pinned Retrieval`（常驻嵌入/重排模型）、`Model Weights`、`KV Cache`（含实时活跃率）、`Compute Buffers`、`Multimodal`、`Voice STT/TTS`、`OS Wired`、`Active Apps`、`Compressed`、`Free Headroom` 与 Swap 速率。
- **并发槽位与请求瀑布流（Request Ledger）**：点击任意本地推理请求，可展开查看 `Gateway → Prefill（Prefix Cache Hit vs Fresh Prefill）→ Decode` 各阶段耗时与上下文占比。
- **芯片与温控监控（Silicon & Thermal Monitor）**：GPU/CPU 负载与核心集群、功耗（Package / GPU Power）、温度与热节流状态、风扇转速、ANE 利用率、磁盘模型缓存以及 64 条本地 AI 生命周期与异常事件时间线（如 SoftYield、OOM Step-down、Thermal Throttle、oMLX Stall、Device Fallback 等）。
- **4 轴本地基准测试与硬件榜（4-Axis Local Benchmark）**：对已加载的本地模型一键运行 **Speed（纯速度）、Power Efficiency（能效）、Thermal Endurance（热持久力）与 Agent Tool Probe（JSON/工具调用/长上下文保真度）** 四轴本地压测；支持查看同档硬件的匿名推荐配置，并在显式勾选同意（Opt-in）后提交匿名跑分。
- **体检跳转入口**：顶部同时提供 **Checkup & tune** 徽章，一键打开当前 Local Computer 的本地模型主动体检与调优面板。

#### 2. 资源与进程管理（Orca Resources 风格，`?tab=resources`）

也可通过快捷路由 `/t/:tenantId/settings/resources`、桌面托盘 **安全与模式 › 内存与资源** 或主机内存持续高危时浮现的顶栏应急胶囊直达（仅桌面端直连本机 IPC，在系统高负载时仍保持响应）：

- **本机守护进程自动内存/GC 治理**：Local Computer Daemon 内置自适应 GC 调速与 `MaxProcs = 4` 上限、256 MiB 基线自适应 `GOMEMLIMIT`、空闲期主动归还操作系统内存，以及每 5 分钟周期的闲置缓存回收（隐私气闸过期会话、旧操作账本与转录/遥测缓存）；高级部署支持通过 `LINGER_DAEMON_GCTUNE=off` 或 `LINGER_DAEMON_MEMLIMIT` 覆盖默认策略。

- **极简与专家双视角**：极简视角按 4 个通俗分组（后台残留、活跃助手与任务、本地模型与语音引擎、LingerX 核心引擎）展示内存去向，支持一键安全释放空闲内存且绝不打断活跃对话；切换专家视角后采用 **Orca Resources 风格三子标签**：
  - **资源（Resources）**：顶部展示主机内存分段占比条（`LingerX Core / Agents / Local Models / Standby & Other`），支持按 **分类与助手 / 进程树 (PPID) / 平铺列表** 分组与按名称/PID/助手搜索；每个进程自动匹配 **28 类离线进程与运行时图标**（涵盖 Node.js、Bun、Deno、Python、Go、Rust、Java、Ruby、PHP、LingerX、Antigravity、Codex/OpenAI、Claude、Gemini、Pi、OpenCode、Cursor、MCP、本地模型、语音模型、Electron、浏览器、终端、Git、SSH、Docker、数据库与通用进程），支持检视详情、复制 PID、优雅终止（SIGTERM）与二次确认强制结束（SIGKILL）。
  - **终端（PTYs）**：集中查看 LingerX 任务拉起的全部活跃交互式 Shell 与 tmux 终端进程及其内存占用。
  - **清理（Cleanup）**：分块执行孤儿进程清理、闲置驻留回收、空闲本地模型卸载、核心服务重启，以及在 **Policy** 抽屉中调节子进程资源守卫（Balanced / Conservative / Off）、高压本机任务错峰与 Swap/RAM 告警阈值，并支持一键 **导出脱敏快照**。

#### 3. 统一「存储与文件」管理页（`?tab=storage`）

也可从 Library 顶栏点击 **存储管理** 进入，一目了然查看磁盘空间分布并安全回收空间：

- **极简 / 专家双视角与 6 类占用条**：展示磁盘剩余与 LingerX 总占用，按 **资料库文档与附件 / 助手工作区与运行缓存 / 本地模型与语音包 / 应用数据与升级备份 / 日志与预览缓存 / 可安全释放空间** 6 大桶呈现占比（支持一键跳转模型管理）。
- **三大管理分区**：
  - **总览与清理（Tier 1 零损卫生 + Tier 2 历史任务安全整理）**：
    - **Tier 1 勾选式零损清理**：一键安全清理 **文件预览缓存、历史日志与旧更新缓存、闲置助手运行缓存、已结束任务临时文件、工具缓存与空残留目录、清空资料库回收站**；后台同步执行零数据损失的 `context-views` 死链与 SQLite WAL 检查点整理，并在 LRU 淘汰前先对闲置超 1 小时的 Codex 追踪日志、Antigravity 临时 `scratch/` 目录与超大 `acp.log` 瘦身；运行中的助手目录自动加锁受保护，扫描受限时诚实隐藏局部可回收估算并统计跳过项，清理完毕展示 **清理前 → 清理后与实际释放量** 对比回执。
    - **Tier 2 历史任务安全整理（Historical task cleanup，仅桌面端）**：同页内提供按 **`7 / 14（默认）/ 30 天`** 闲置阈值先干跑预览再执行的三类安全整理卡片：
      1. **历史任务临时缓存**：覆盖空任务目录、干净临时 Git Worktree 及可重建依赖缓存（`node_modules`、`.venv`、`target`、`dist`、`.next`），提供**默认关闭**的按需自动清理开关（开启后仅作用于此类临时缓存，绝不触碰归档任务或上下文视图）；
      2. **历史任务归档**：手动勾选已结束的闲置任务，默认动作是 **移入废纸篓（Move to Trash）**（当系统废纸篓不可用或跨磁盘卷时自动转入 `<stateDir>/storage-quarantine/` 的 **7 天安全回收区**，绝不静默直删；**永久删除**须经二次确认）；
      3. **旧工作区可重建缓存**：手动清理可重建投影缓存（`.agents/skills`、`memory`、`agent/.venv`、`agent/node_modules`）与已迁移旧副本（未迁移旧副本与 `.previous-context` 历史备份自动排除出批量建议，仅限逐项勾选确认）。
      - **硬安全护栏**：执行前强制实时二次复检并配备 **10 分钟活跃宽限期**保护运行中与刚刚活跃的任务；失败关闭的 Git 状态检测自动跳过任何存在未保存改动、暂存区、未追踪文件、Stash、未推送提交或未发布本地分支/标签的目录。
  - **大文件与助手**：按体积降序展示活跃大文件（支持勾选批量移入回收站），以及按个人与助手去重汇总的占用排行。
  - **本机目录与可见可控的助手工作文件夹**（仅桌面端）：展示受保护状态、文件计数与可释放空间，支持一键在系统文件管理器中打开对应目录（纯网页访问时自动切为资料库与回收站视角）。同时集中管理每个助手的**可见产出工作文件夹**——默认按助手归档至 `~/LingerX/Assistants/` 对应子目录，支持更改全局默认保存位置、为单个助手设置自定义覆盖路径（仅对新对话与新任务生效，不打断运行中助手，自动拒绝系统敏感目录、只读授权与软链接）、将旧隐藏目录产物**安全复制迁移**至新位置（原旧目录文件完整保留，运行中助手自动保护，完成后展示迁移件数与体积回执），以及点击 **收件箱规则** 编辑助手 `Inbox/_RULES.md`（详见 [03 · 工作区共享MCP与工具扩展中心](./03-anotherme-and-assistants.md#工作区共享mcp与工具扩展中心)）。

## 本地模型主动体检与一键回滚调优

**Local Model Checkup** 是 LingerX 的**正式常驻能力（非 Labs 实验开关）**，支持 **Web、Desktop 与 Android**（Android 端位于 **Live Ops** 算力区）。它持续基于本机真实推理遥测评估运行健康度，在发现瓶颈时主动给出可验证、可一键回滚的调优方案：

### 推送与查看入口（L0 + L1 多触点）

- **常驻体检条（L0）**：位于 **Settings › Models** 页面顶部，实时展示健康状态（`Collecting` 基线采集中 / `Healthy` / `Suggested` / `Action needed` / `Regressed`），支持随时点击 **Run checkup** 手动触发体检，或查看历史调优记录（**Tuning history**）。
- **低打扰主动触点（L1）**：仅在发现有效调优建议、严重瓶颈或近期调优出现性能回退时按需浮现：
  - **极简模式聊天框上方轻提示条**：仅在页面可见、空闲 2.5 秒且无弹窗/审批/草稿干扰时温和浮现，点击 **Review fix** 就地打开体检弹窗，不离开当前对话；
  - **Live Center** 的 **Local Model Checkup** 卡片、**Settings › Models** 侧栏红/黄状态点、聊天输入框模型切换器的状态点、**System Monitor** 的 `Checkup & tune` 徽章，以及 **Android Live Ops** 中的体检卡片。
- **反疲劳控制**：每类建议支持 **Remind in 7 days（7 天后再提醒）** 或 **Ignore this type（忽略此类）**；系统内置状态机，回滚后进入 30 天冷却期，仅在相关配置变更或严重程度恶化超过 2 倍时才穿透静默提醒。非本机所有者或电脑离线时自动降级为只读报告模式。

### 12 条确定性诊断规则与双模式视图

系统通过 **12 条确定性规则**覆盖常见本地推理瓶颈：OOM 降级与上下文驱逐、外部应用 GPU/VRAM 显存竞争、并发队列排队等待、KV Cache 抖动与低前缀命中率、解码速率（`tok/s`）低于硬件档位预期、思考 Token 过度膨胀、空闲卸载过快导致的频繁冷启动、空闲模型常驻占内存过久、待机策略导致后台助手任务饥饿、oMLX 卡顿或错误率飙升、持续热节流，以及本机具备充裕算力时的模型档位升级建议。

- **极简模式视图（Simple Mode）**：全程使用零技术术语的白话摘要（例如“内存偏紧导致回复卡顿”“思考耗时偏长”），明确告知预期改善与已知代价，点击 **Optimize now** 一键优化（可随时点 **View technical details** 查看参数明细）。
- **专家模式视图（Expert Mode）**：展示健康评分（0–100）、7 天遥测趋势图、按层归类的参数 Diff（`Daemon` / `TeamHub` / `External`）、热生效（`Hot apply · No restart`）或后台短暂重载预估耗时（`Brief reload ~Ns`）。
- **外部引擎只读指导**：对于并非由 LingerX 托管的 **Ollama / LM Studio** 等外部引擎，体检报告会标注 `External engine · Read-only`，提供可一键复制的调优命令或设置建议，绝不越权修改你的外部服务配置。

### 两阶段事务（Two-Phase Saga）与 48 小时验证回滚

1. **先快照、后变更**：每次点击 **Apply selected (auto-snapshot)** 都会由 Local Daemon 执行两阶段事务（Saga）——Phase 1 进行幂等检查、并发锁校验与配置漂移检测，并自动保存 `pending_apply` 回滚快照；Phase 2 写入参数并按需后台平滑重载（正在忙的助手会在本轮对话结束后自动切换，不会中途打断）；若任意步骤出错则自动补偿还原。
2. **48 小时自动效果验证**：应用调优后，系统跳过前 5 分钟预热期，在随后 **48 小时**验证窗口内（样本不足时最多自动延展至 7 天，至少采集 15 轮有效对话）对比调优前后的 Decode 速度、TTFT P50/P95、队列等待、KV Cache 命中率与错误率，给出 `Verified improvement`、`Performance unchanged`、`Performance regressed` 或 `Inconclusive` 结论。
3. **一键回滚与冲突保护**：任何时候均可在 **Snapshots & 48h verification** 中点击 **Roll back to before** 恢复到调优前参数（若检测到明显性能回退，界面会高亮回滚入口并支持自动回滚保护）；如果调优后你又手动改过部分参数，回滚弹窗会提供 **Roll back untouched keys only（保留手工改动）** 与 **Force roll back all keys（全部强制还原）** 两个明确选项。

## PrivacyAirlock隐私气闸

前往 **Settings › Privacy Airlock**（`/t/:tenantId/settings/privacy-router`），或在聊天界面点击 **Privacy Shield** 徽章，即可管理云端调用前的敏感信息可逆脱敏与阻断机制。

### 工作原理与诚实覆盖范围

- **纯易失性本地内存脱敏**：在请求发往云端前，Privacy Airlock 会在**本机易失性 RAM** 中把检测到的敏感实体替换为占位符，并在云端 SSE 流式返回时实时还原给本地界面；原始密钥与映射表**绝不写入磁盘或日志**，随时可在弹窗中点击 **Purge session vault** 立即销毁当前会话映射表。
- **明确覆盖边界（绝不夸大）**：
  - **本地模型**：推理全程留在设备内，不经过云端。
  - **主动代理脱敏覆盖范围**：适用于 **Pi BYOK** 与经由 **Magpie External Gateway** 代理的 Tier-1 运行时（Claude Code、Codex、Pi、OpenCode）。
  - **未走 Magpie 代理的原生直连订阅**：绕过本地代理层，仅提供发送前提示警告，无法做底层传输拦截。

### 四档防护策略与热模型语义识别

| 策略模式                 | 行为说明                                                                                                                                                                                                                                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Standard（推荐默认）** | 自动对个人隐私信息（PII）和常见密钥做可逆假名化；检测到私钥（Private Keys）等极高风险项时暂停请求等待确认                                                                                                                                                                        |
| **Strict（严格）**       | 只要出现 API Key、证件号、银行卡或私钥，均暂停请求并要求人工决策（跨全部本地代理、流式传输与 HTTP/1.1、HTTP/2 持续强化分段、结构化、多列表格、特殊标点与标签拆分等复杂文本识别边界，消除真实代码与日常文档误判，并将复杂扫描严格控制在稳定线性耗时内，配套 TLA+ 形式化模型校验） |
| **Permissive（宽松）**   | 自动对全部检测到的敏感项做假名化处理，不暂停请求（从更高安全级别降级时需二次确认）                                                                                                                                                                                               |
| **Off（关闭）**          | 暂停脱敏与拦截，内容原样直发（顶部、聊天护盾与热本地语义检测徽章统一明确标注 **已暂停 / 保护已暂停**，易失内存提示同步说明新请求将按原文直发且本轮已有映射仅留存于易失内存不落盘，界面显示显眼警示横幅及一键恢复按钮）                                                           |

请求因高风险暂停时，你可以针对单次请求做出三种决定：**Pseudonymize & send（脱敏后发送）**、**Fallback to local（回退至本地模型）** 或 **Abort（中止发送）**（决策保存后可在 5 分钟内重试该请求）。当选择 **Fallback to local** 时，本地代理会直接将请求实时转向已校验的本机环回（`127.0.0.1` / `::1` / `localhost`）活跃对话模型并彻底剥离入站云端凭据（响应头标记 `X-Linger-Airlock-Fallback: local`）；若本机无可用对话模型，或请求负载携带可能触发外联的非环回远程媒体 URL，则严格 **fail-closed** 拒发（`failed_closed` / `PRIVACY_AIRLOCK_FALLBACK_LOCAL_UNAVAILABLE` / `PRIVACY_AIRLOCK_REMOTE_MEDIA_BLOCKED`），确保 **0 字节云端外泄**。待决暂停横幅严格按**发起房间隔离**，绝不会泄漏至其他房间或群聊；批准后自动续跑采用 4 项失败关闭校验（须携带结构化 `auto_resume_allowed` 决策回执并验真 `room_id` / `run_id` / `session_id`），来源无法确认时界面仅提供 **仅批准脱敏放行（Mask & allow）** 并引导回到原会话手动继续。

其他核心能力：

- **检测实体类别**：覆盖 API Keys、Private Keys、JWT Tokens、Bearer Tokens、内网 IP、邮箱、手机号、银行卡、身份证/SSN、通用 Secrets、人名、公司名、自定义术语、源代码与合同条款。
- **热本地模型语义检测（Hot local model semantic check）**：开启后仅复用**当前已经常驻内存的本地模型**补充识别人名、公司与合同语境，**绝不会额外冷加载新模型**；无热模型时自动平滑回落至确定性 L1 规则 + 术语表。控制开关配有明确语义标签，且当防护策略设为 `Off`（已暂停）时自动联动禁用并显示 **保护已暂停** 徽标。
- **自定义保护术语表（Custom protected glossary）**：添加内部项目代号、客户名称或公司名（支持按分类添加与撤销删除），在发往云端前自动替换。
- **内存级试运行测试器（Live redaction tester）**：提供 3 组示例文本或粘贴自定义提示词，在内存中实时预览“云端模型最终会收到什么文本”，测试内容绝不落盘、不写入会话库。
- **Local Model Savings 看板**：按月展示本机总 Token 的本地卸载比例、按工作负载拆分的本地/云端调用数，以及按所选参考云端模型单价估算的节省金额。
- **企业组织策略底线锁（仅企业模式）**：当连接到启用了企业治理的 TeamHub 且管理员锁定了策略底线时，**Settings › Privacy Airlock** 顶部会展示只读锁横幅（标明策略版本号、最低强制防护等级、组织不可删除术语表、已生效的组织级线性时间 Go **RE2 正则脱敏规则**数量、禁止强制发送云端以及零出站 Airgap 锁）；成员可以在底线之上调高防护等级，但无法调低于组织底线或删除组织保护词条。

## 纯本地飞行模式AirGappedMode

当你处理涉密资料或希望在无需断网线/关 Wi-Fi 的情况下将 LingerX 彻底锁定在本机回环时，可随时开启 **纯本地飞行模式（Air-Gapped Mode）**——**无需重启应用，实时跨进程生效**：

### 开启入口

- 界面状态栏中的 **Air-Gapped / Local Lock** 胶囊开关；
- 全局搜索 `⌘K` / `Ctrl+K` 输入并执行 **Toggle Air-Gapped Mode**；
- **Settings › System › Network activity** 顶部的 **Pure Local Air-Gapped Mode** 开关条，或 **Settings › Companion** 顶部保护栏；
- 桌面托盘 **Privacy & Network** 菜单；
- 本机命令行 `linger airgap on` / `off` / `status`（详见 [06 · 个人日常工作流CLI：linger](./06-cli-and-troubleshooting.md#6-个人日常工作流clilinger)）。

### 四进程协同硬阻断与诚实边界

- **4 进程实时联锁（`0 B` 出站）**：开启后，状态会立即同步至 **Desktop Shell、Local Daemon、TeamHub、Node Services** 四个本地进程，在应用层拨号前硬阻断所有非回环（`127.0.0.1` / `::1`）出站请求，并实时计数展示 `N outbound attempts blocked (0 B sent)`：
  - 硬阻断范围覆盖：Electron 网络会话、自动更新检查、云端模型与 Magpie 外发代理、远程 BYOK、内置联网搜索、远程 MCP 中继、URL 预览、云端语音 ASR/Live、IM 外部通道，以及全部 Companion Sync / Relay / Hosted Garden 网络传输。
  - **自动暂挂连接模块**：`Mobile Companion & Mesh` 与 `External Connectors & IM` 会自动进入 `Paused by Air-Gapped` 状态，但已有设备配对与通道配置完整保留，关闭飞行模式后自动恢复。
  - **云端模型被拦截时的平滑引导**：尝试使用云端模型时，聊天区会弹出阻断提示卡，支持一键 **Switch to Local Model** 切回本机模型或查看网络审计日志。
- **诚实边界（非操作系统内核防火墙）**：Air-Gapped Mode 严格守住 LingerX 自身进程树的应用层出站边界，并为受托管的编码工具注入 `LINGER_AIRGAP_MODE=1` 且剥离代理环境变量；但**你在集成终端中手动运行的外部命令（例如 `curl` 或 `git push`）位于 LingerX 进程边界之外**，如需整机级断网仍需配合操作系统防火墙。
- **防静默解锁护栏**：外部 `linger://airgap?action=off` 深度链接绝不会静默解除飞行模式，必须经桌面端弹窗人工确认；若所在企业组织通过策略锁启用了 `strict_airgap`，成员端将被锁定无法自行关闭飞行模式。

## 网络流量实时可视化与审计

前往 **Settings › System** 并切换到 **Network activity** 标签页（`/t/:tenantId/settings/system?tab=network`），或从托盘 **Privacy & Network**、Live Center 底部摘要条一键进入，即可实时审视所有可观测网络数据流。

### 观测维度与交互能力

- **看路径**。刻度弧线分隔本机和机外。青绿色线在本机节点间往返，蓝色线通往局域网，琥珀色线通往互联网。局域网和互联网都计入已知机外流量。本轮推理与后台更新各走一条线。箭头表示窗口内有记录的收发方向，光点只提示最近一秒的活动。开启系统的减少动态效果后保留箭头。
- **核对证据**。悬停或用键盘聚焦路径、请求可查看对应高亮。点击路径或按 Enter 筛出该路径的请求，展开单笔可查看用途、归属、目标、结果、收发量和依据。估算量带有 ≈。只看到本机代理时，虚线止于本机侧，首跳字节不计入机外总量。发送前被拦截的请求可确认发送了 0 B，失败或取消前已发送的字节仍计入统计。无记录、采集中断或部分可见时，不能据此认定整轮没有外发。
- **四路采集器覆盖**：
  1. **Browser**：登录、配对、实时协作、文件传输与事件流。
  2. **Local TeamHub**：内置联网搜索、模型预览、检索与转写。
  3. **Desktop**：更新检查、组件下载与外部通道同步。
  4. **Local Computer**：托管 Pi、模型代理、媒体处理、下载与 Runner Gateway。
- **筛选与回看**。选择「全部活动」或「本轮对话」，均可再勾选「机外及未知」。图、明细和最近一秒的机外速率随筛选变化，全部机外总量始终按当前时间窗内所有已知机外活动统计。点击「暂停回看」并拖动时间轴查看过去 60 秒内某一时刻的记录，再选「返回实时」。回看不会重发请求。清空记录不会中止正在进行的传输。
- **来源网站图标（Citation Favicon）隐私开关与本机代理缓存**：同一页面内提供 **Auto-load source website icons** 开关（默认开启，偏好保存在本机浏览器）：
  - **开启时**：内置常见站点品牌图标完全离线渲染；其余域名仅通过本机 `local-daemon`（`citationfavicons` 代理）按**公开域名**直连拉取并强制光栅魔数校验（**绝不发送完整页面路径、查询参数或锚点，拒绝远程 SVG**），成功结果在本地持久缓存（14 天 TTL、上限 512 项与 16 MiB），每次出站请求均如实记入 Network Activity 账本；
  - **关闭时**：仅显示离线内置品牌图标与柔和字母徽章，零图标请求发出；
  - **开启 Air-Gapped Mode 时**：已缓存图标继续离线加载，未缓存域名直接回落为字母徽章，严格保持 `0 B` 出站。
- **消息动作回执可见度设置**：也可在此页随时调整聊天区多步骤回复下方 **Message action receipts** 的显示策略（`Always show` / `Off-device only` / `Hidden`），无论是否隐藏，后台网络监控始终保持记录。
- **安装与按需组件透明审计**：同一页面下方完整展示首次在线安装审计记录（来自 `~/.lingerx/installer/install-audit.json`）以及已安装组件的历史域名、URL、Ed25519 验签状态与 SHA-256 记录。

### 内置联网搜索逐次审批、TUN Fake-IP 兼容与诚实盲区说明

- **逐次审批开关**：可开启 **Ask before each built-in web search request**。开启后，每次内置联网搜索都会弹出明确提示（展示发送内容类别、目标域名与估算体积），由你选择 **Allow once（本次放行）** 或 **Stay on device（留在本地拒绝发送）**；单次授权仅对该请求生效，重定向或重试需重新确认。
- **TUN Fake-IP 代理兼容**：当本机运行开启了 TUN Fake-IP 模式的网络代理软件时，内置 RustXNG 联网搜索会自动通过加固本机回环代理完成解析与检索，无需手动关闭 TUN 模式；该路径同样严格受 **Air-Gapped Mode** 硬阻断（飞行模式下保持 `0 B` 出站）。
- **诚实透明的已知边界**：
  - 记录仅保留在**本机内存**中（每个采集器保留最近 **15 分钟或 2,000 条样本**），不持久化上传。
  - **只有内置联网搜索支持逐次拦截审批**，其余路径为只读观测；审批开关状态在 TeamHub 重启后重置。
  - **观测盲区**：第三方独立子进程、直接调用的第三方 SDK 以及代理之后的下游中转连接不在应用层采集器的可视范围内（界面中会如实标出 **Not observed / Blind spots**）。
- **连接器与本地自动访问熔断告警置顶、本地 `Retry-After` 透传与内网通道审计**：TeamHub 的 **OutboundGuard** 与本机 **Auto-review** 熔断器针对每个租户、连接器、站点与操作类型独立隔离熔断桶，触发熔断时返回标准 HTTP `429 Too Many Requests` 并安全透传无符号 `Retry-After` 等待时间（同时严格锚定结构化错误码，避免被网页/浏览器正文误报触发）。当出现活动中的出站受限时，**自动访问需要你的注意** 告警条现已**直接置顶至 Settings › Privacy Airlock 折叠高级区之上**（健康态零占位，无需展开折叠区即可看到），清晰区分三类状态：**明确拒绝已暂停**（401/403，后台停止重试）、**连续暂时异常已暂停**（可点击 **恢复访问** 或 **恢复全部访问** 手动恢复）以及 **冷却等待中**（实时倒计时展示预计恢复时间）；桌面伴侣端新上线的 **内网网页访问通道** 每次连接与拦截同样会实时记入 **Network Activity**；本机 **Credential Vault** 与 **Hybrid-Router** 同步强化了域名/TOTP 严格解析、离线安全保险库报错本地化（不泄露底层 IPC 路径）与路径/密钥脱敏边界。

## OS内核只读SandboxPassport与运行足迹倒后镜

除实时网络观测外，LingerX 现提供两项**正式内置（非 Labs）、只读且零隐私外泄**的本机安全回执能力，帮助你核验运行时沙箱边界与离线复盘历史执行轨迹：

### 只读 OS 内核 SandboxPassport（当前运行时沙箱）

在任意托管于在线本地电脑的助手房间中，点击顶栏 **生效护栏（Active Guardrails）** 弹层第 4 区块，或展开助手回复下方的 **消息动作回执（Action Receipt）** 卡片底部印章，即可查看 **当前运行时沙箱（Current runtime sandbox）** 只读护照：

- **按操作系统如实汇报沙箱引擎**：macOS 显示 **Seatbelt**（`sandbox-exec` SBPL）、Linux 显示 **Landlock**（防符号链接循环与逃逸加固）或 **Bubblewrap**、Windows 显示 **Windows DACL**（受保护只读 DACL + 父目录防删除锁定 + 受限令牌 + Job Object）；同时在 OS 沙箱内封锁 Claude `.claude/settings.json` 及其父目录防未授权篡改；无沙箱时显示 **无（None）**。
- **失败关闭诚实原则**：只要底层引擎为 `none` 或存在任一降级原因（未验证、缺失辅助组件、嵌套沙箱、内核或系统不支持），即强制标注 **未生效（已降级）** 或 **沙箱生效状态未验证** 并给出具体原因，绝不渲染误导性绿标。
- **零本机路径的符号边界**：仅展示符号化标签，绝不暴露宿主机绝对路径——包括网络边界（`已断网 Air-Gap` / `仅限本机回环` / `允许联网`）、只读巡检标识、可写范围（工作区 / 临时目录 / 临时工作区 / 运行时主目录）、拒绝访问的凭据类别（SSH 密钥、GPG 密钥、系统钥匙串、云/容器凭证、密钥与令牌、桌面桥接通道、浏览器配置）及受控 Git 仓库白名单（`owner/repo`）。
- **诚实范围与步骤结果细化**：护照反映的是所分配本地运行时当前的沙箱能力快照（非事后内核逐指令证明）；当多步任务中存在未成功步骤时，展开后的动作回执同时新增 **步骤结果（Step results）** 明确区分 `失败 / 被拒绝 / 未确认 / 成功` 数量，并将读写标签如实改为 **尝试读取 / 尝试写入或发送**。

### 运行足迹 · 倒后镜（Execution Trail · Rearview，仅桌面端）

**运行足迹 · 倒后镜（Execution Trail · Rearview）** 是内置于桌面端的本地零隐私执行轨迹账本，可在 **Settings › Privacy Airlock**（`/t/:tenantId/settings/privacy-router#rearview`）、日常模式 **Settings › 系统**（`/t/:tenantId/settings/system#rearview`）以及设置搜索（`#rearview` / `倒后镜` / `足迹`）中打开；也可直接在聊天输入框键入 **`@足迹`、`@倒后镜`、`@rearview`、`@trail` 或 `@rv_<id>`**（支持附加 `!` / `?` 状态过滤，单条消息最多附带 5 条公开足迹芯片）用于排查故障，或在账本中点击 **在聊天中排查** / **跳回原对话**：

- **零隐私双栏架构与零自动注入**：账本仅保存于本机 `<userData>/rearview/ledger.jsonl`（`0700`/`0600` 权限，满 50 MiB 自动按月轮转，全程零云端上传、绝不自动注入模型提示词）。公开 4 列仅记录随机 ID（`rv_...`）、**UTC 分钟级时间戳**（主动剥离秒与毫秒防时间指纹）、**27 词闭集步骤链**（支持切换通俗标签与 **显示原始词表链**）及单调诚实回执标记，**绝不记录任何聊天正文、文件名、参数、用户身份或密钥**；仅用于本机跳回原对话的私有 `x` 列在导出快照或 `@` 附带至聊天时会被彻底剥离。
- **单调诚实回执（绝不粉饰）**：状态仅允许按 **`✓`（正常完成）→ `?`（状态不明：取消、结果未知、工具未返回或运行滞留超 1 小时）→ `!`（明确失败）** 单调演进，绝不会将异常或不明状态洗白为成功。
- **筛选与冻结公开快照**：支持按 `全部 / 仅异常 (! ?) / 正常完成 (✓) / 明确失败 (!) / 状态不明 (?)` 及关键词筛选，并可一键点击 **冻结公开快照（Freeze public snapshot）** 导出仅含公开 4 列的纯文本文件至 `<userData>/rearview/snapshots/`（支持一键 **复制公开内容** 与 **在文件夹中打开**）。账本当前按月 50 MiB 自动轮转，界面暂不提供手动清空按钮。

## 开发者模式DeveloperMode

面向需要深度排障或本机自动化调试的进阶用户，**Settings › 通用（General）** 内提供按需懒加载的 **开发者模式（Developer mode）** 卡片（极简模式下完全关闭且运行健康时默认隐藏；只要开发者模式或 CDP 监听处于启用状态，即使在极简模式下也会强制可见，避免隐蔽的活跃调试入口）：

- **一键启用（立即生效）**：开启后立刻在任意 Agent 回复菜单与活动侧栏解锁 **查看调用链（Inspect trace / Trace）**，并启用三页签只读 **开发者调试面板**（`调用链 Traces` / `运行态与健康 Runtime & Health` / `事件与错误 Events & Errors`，详见 [06 · 日志路径与脱敏诊断包导出](./06-cli-and-troubleshooting.md#日志路径与脱敏诊断包导出)）。
- **本机自动化（CDP，仅桌面端）**：默认关闭，仅监听本机回环 **`127.0.0.1`**（默认端口 **`9222`**，合法范围 `1024–65534`），启动前强制剥离外部注入的调试开关，绝不绑定 `0.0.0.0` 或开启 `--remote-allow-origins=*`。改动端口或开关后需重启 LingerX Desktop 生效；若通过 `--remote-debugging-port=<port>` 命令行参数启动则以命令行优先，设置页内置回环自检实时展示监听状态与端口冲突告警。
- **只读本机客户端 ID（Client ID）**：仅保存在本机用于关联本地调用链与诊断日志，默认绝不上传云端，支持一键复制。

## 本地数据落盘与隐私边界

| 数据类型                             | 存储位置与保护机制                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面端配置、日志、足迹账本与运行缓存 | `<appData>/LingerX`（macOS `~/Library/Application Support/LingerX`、Windows `%APPDATA%\LingerX`、Linux `~/.config/LingerX`），日志以 `0600` 权限落盘且绝不记录凭证与消息体；运行足迹账本位于 `<appData>/LingerX/rearview/`（`0700`/`0600`，满 50 MiB 按月轮转）                                                                                 |
| 本地模型预设与 7 天存储回收区        | `<stateDir>/local-models/model-presets-lingerx.json`（`0600`）保存免加载运行预设；当系统废纸篓不可用或跨卷时，Tier 2 归档清理安全暂存于 `<stateDir>/storage-quarantine/` 保留 7 天                                                                                                                                                              |
| 本地安装元数据与安装审计             | `~/.lingerx/`（如 `~/.lingerx/installer/install-audit.json`）                                                                                                                                                                                                                                                                                   |
| 本地可读镜像与时光机快照             | 可读镜像位于 `<LINGER_HOME>/instances/desktop/data/vault-mirror`（纯 Markdown / YAML，零凭证落盘，敏感令牌自动脱敏且锁定只读）；时光机增量恢复快照存放在实例受保护目录 `local-recovery/` 中                                                                                                                                                     |
| Companion 与统一网关密钥文件         | Companion 主密钥通过 Electron `safeStorage`（macOS Keychain / Windows DPAPI / Linux `libsecret`/`kwallet`，若退化为 `basic_text` 则拒绝落盘）加密存于 `0700` 目录的 `0600` 文件（`companion-vault.key`、`companion-entitlement.jwt`）；恢复包 `companion-recovery.txt` 与统一网关密钥 `unified-gateway-secret.json` 均为 `0600` 权限            |
| Privacy Airlock 实体映射表           | **仅存易失性 RAM**，进程退出或点击清除即永久消失，绝不落盘                                                                                                                                                                                                                                                                                      |
| 诊断导出包（Diagnostics）            | 自动剔除所有 `.env`、私钥（`.key`/`.pem`）、数据库（`.sqlite`/`.db`）、`credential.json`、`byok.json`、`auth.json`、`cookies`、`unified-gateway-secret.json`、`companion-vault.key`、`companion-entitlement.jwt`、`companion-recovery.txt` 等敏感文件，并对日志中的 Token、API Key（含 `sk-lx-`）、Cookie、URL 凭证及本机家目录路径执行多层脱敏 |
| 本地知识、Wiki 与记忆                | 默认存储在本机实例数据库中，云端仅在你主动使用云端模型或外部连接器时接收经你授权（及经 Airlock 脱敏）的必要上下文                                                                                                                                                                                                                               |
