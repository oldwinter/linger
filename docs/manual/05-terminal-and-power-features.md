# 05 · 集成终端、跨设备协同与进阶能力

本章涵盖 LingerX 的高频进阶工作台能力，包括 **Herdr Core 集成终端与 Git Worktree 审查**、**多设备 LAN/Tailscale Hub 与 Compute Mesh 算力协同**、**Android 伴侣端（含端侧原生大模型与 Phone Pi 共存）与原生 Swift iOS 伴侣端**、**9 大外部个人 IM 渠道（统一融入 Another Me 旁聊树）**、**LingerX Companion（零知识 E2EE 同步、盲中继与托管知识花园）**、**本地可读镜像与时光机回滚**、**智能体导入导出迁移**、**`linger://` 深度链接协议**、**Evolution Atlas 进化星图（含次版本演示视频影院）**、**核心模块生命周期开关（Core Modules）**、**Labs 实验开关（含声景与远方电波 World Radio）** 以及 **企业内网安全 AI 工作台**。

## HerdrCore集成终端与工作树审查

LingerX 通过本地守护进程桥接 **Herdr Core（`hc`）**，在聊天旁提供真正持久的交互式终端与多智能体终端监控面板（架构细节另见 [docs/herdr-core-integration.md](../herdr-core-integration.md)）。

### 入口与两种连接模式

在任意房间的右侧多标签栏打开 **Terminals**（或从桌面托盘 **Terminal Workspace**、Live Center 阻塞终端条目直接跳入），系统会自动选择最优链路：桌面端优先走 **Direct local bridge（本机直连桥）**，Web 远程访问或移动端走 **TeamHub relay**。

- **Light 模式**：轻量实时输出视图（Transcript），适合快速巡检多终端状态、查看最近输出、一键回复阻塞提示（`Yes` / `No` 或输入指令）以及避免误触按键。
- **Live PTY 模式**：基于 `xterm.js` 的完整交互式终端，默认进入 **Observing（只读旁观模式）** 以防止误操作正在运行的编码 Agent；点击 **Take Over** 获取键盘与窗口缩放控制权，完成后可点 **Release control** 释放回旁观模式。

### 多窗格、tmux 风格快捷键与会话恢复

- **多标签与分屏快捷键**（使用 `Ctrl+B` 前缀，贴近 tmux 肌肉记忆）：
  - `Ctrl+B` 后按 `C`：新建 Shell 标签页
  - `Ctrl+B` 后按 `%`：左右分屏
  - `Ctrl+B` 后按 `"`：上下分屏
  - `Ctrl+B` 后按 `O` 或方向键：切换窗格
  - `Ctrl+B` 后按 `Z`：缩放/还原当前窗格
  - `Ctrl+B` 后按 `N` / `P`：切换下一个 / 上一个标签页
  - `Ctrl+B` 后再按 `Ctrl+B`：向终端内发送字面 `Ctrl+B`
- **会话恢复与项目绑定**：启动终端时可绑定本地项目目录或 Git 仓库路径，并勾选 **Keep terminal alive with recovery shell if program exits**；支持 **Detach（分离窗格但保持后台进程持续运行）**，下次重新打开终端即可无缝回到对应工作区。
- **筛选与工作上下文关联**：支持按机器（All / Local / 远程）、状态（All / Waiting / Working / Error）、范围（This Room / All terminals）、关联 **Work Item ID**、是否按 `herdr-app Space` 分组筛选，并支持拖拽上传文件到终端旁（通过 `terminal.put`，单文件上限 **8 MiB**）。

### 隔离 Git Worktree 与行内 Diff 审查

在启动本地终端时，若工作目录为本地 Git 仓库，可勾选 **Run in isolated Git worktree**：

- 自动从指定基准引用（如 `HEAD` 或 `main`）创建独立的 `linger/*` 分支与隔离工作树（支持自定义 Branch slug），避免多个并发助手互相覆盖代码。
- 切换到终端面板的 **Changes（Diff 视图）** 或 **Files（文件树预览）**：
  - 查看 `All changes / Unstaged / Staged` 统一差异（单次 Diff 预览上限 256 KiB，超出可单选文件查看）。
  - 点击任意代码行的 `+` 按钮写下行内评审批注（未发送草稿会自动保留），并一键 **Send to terminal（直接发给终端内的 Agent）**、**Send to Room chat（插入房间对话）** 或 **Copy note**。
  - 通过 **Open in…** 菜单一键在 **VS Code / Cursor / Finder / Explorer / Files** 中打开该工作树目录或复制路径。
  - 审查完毕后可直接移除 Worktree（有未提交变更时需强制移除二次确认，并可勾选同步删除 `linger/*` 分支）。

### 终端实时状态、7 引擎转录、Prompt 卡、面板健康与多文件引用托盘

近期版本的 Herdr Core 终端工作台在可靠性、多引擎跟随与审查协作上全面升级：

- **7 引擎 Transcript v2、零 Fork 探测与状态融合**：Conversation 视图升级为零 Fork 系统进程/文件探测与 SSE 增量分页转录，现已支持跟随 **7 大编码引擎**——**Claude Code、Codex、Pi、Oh-My-Pi（`omp`）、Antigravity（`agy`）、OpenCode、Grok CLI**，同步融合跨源运行状态；支持终端图片安全本地存储（`ImageStore`，单图上限 8 MiB，工具输入密钥自动脱敏），侧栏支持按 **树形（Tree）/ 状态（Needs you / Working / Done）/ 时间** 分组筛选。
- **交互式 Prompt 卡与单轮 Turn Diff 抽屉**：当终端内的编码助手弹出选择或确认提示时，对话视图会自动将其解析为**交互式 Prompt 卡**（点选选项或输入自定义回复，提交前自动复核屏幕内容是否变化以防误触，并支持切换原始屏幕预览；旁观模式下提示先点 **Take Over** 再作答）；每轮输出下方附带**文件变更折叠条与单轮 Turn Diff 抽屉**，支持一键复制回复与展开完整差异；终端内支持 `Cmd/Ctrl+F` 搜索、可见窗格 WebGL 渲染、内置等宽字体，全屏终端通过持久化 Portal 稳定呈现在侧栏之上并加固 `Esc` 防误关护栏。
- **macOS Aqua 会话修复、面板健康与 PTY 容量预警**：
  - **macOS Aqua 会话修复条**：当检测到本机终端服务未运行在图形桌面会话（可能无法读取系统钥匙串登录凭据）或仍有旧 SSH 会话待平滑交接时，顶部浮现 **Repair session** 修复条一键恢复图形会话；
  - **面板健康横幅（Pane health）**：自动识别终端断连（提供一键 **Reconnect** 与恢复命令）与配额耗尽（明确展示对应周期窗口及重置倒计时）；
  - **主机 PTY 槽位容量指示与告警**：实时显示本机 `已用 / 上限` 终端槽位，接近保留阈值或耗尽（`503 pty_exhausted`）时提醒关闭闲置终端以释放槽位，同时内置流控防锁死机制。
- **多文件引用托盘与斜杠命令桥接**：在 Worktree Diff 视图中可对任意代码片段点击 **Quote（引用）** 或对文件点击 **Reference（引用路径）**，自动暂存到输入框上方的**多文件引用托盘**（支持展开预览、跳回来源文件或逐条清除）；当检测到需要交互式终端选择器的斜杠命令时，界面会温和提示一键切换至 **Live Terminal** 发送。默认仍以旁观模式连接，只有点击 **Take Over** 后才会把键盘控制权交给你。

## 跨设备协同与外部通道

### Multi-Device Network（局域网 / Tailscale Hub 互连）

前往 **Settings › Computers**（`/t/:tenantId/settings/computers`），可以通过 **Multi-Device Network** 把多台运行 LingerX Desktop 的电脑连入同一个实时工作区，让分布在不同设备上的助手互相 `@` 提及并共享房间、文档、Wiki 与记忆：

1. **在主设备启用 Hub（Host This Device as Hub）**：
   - 支持 **Tailscale Tailnet** 节点接入，也可勾选 **Allow local network (LAN) devices** 允许同局域网（`192.168.x.x` / `10.x.x.x` / `172.16-31.x.x`）设备直连，无需额外搭建公网服务器。
   - 默认监听端口可自定义（1024–65535，示例默认 `48220`），支持自定义主机名（Custom Host）。
2. **生成一次性加入邀请（One-Time Join Invite）**：
   - 点击 **Generate Join Invite** 生成带时效的单次邀请令牌（`linger-mesh-v1…`），随时可撤销。
3. **在从设备加入 Hub（Join Another Device's Hub）**：
   - 打开另一台电脑的 **Settings › Computers › Connect › Join another Hub**，粘贴邀请令牌或 LAN / Tailscale Hub URL 即可自动登录并加入。
   - **本机安装完整保留**：随时可点击 **Switch Back to Local Server** 一键切回本机独立服务。

### Compute Mesh 与 Game Mode Auto-Yield

同样在 **Settings › Computers** 下，可查看本机与 Tailscale 节点组成的 **Compute Mesh** 实时聚合显存视图（展示各节点健康度、空闲/总 VRAM、延迟、并发槽位、热节流状态与故障切换目标），并可开启 **Game Mode Auto-Yield**：

- 当系统检测到全屏游戏或重型创意软件占用前台焦点/高 GPU 负载时，自动执行让渡策略：暂停后台任务、将推理重路由至其他空闲 Mesh 节点，或在必要时卸载本机模型释放显存；退出后经过冷却期自动恢复。
- **安装 / 升级 / 切换后运行时健康探针**：在 **Settings › Computers** 中点开任意电脑详情，系统会在安装、升级或切换运行时后自动汇报 **5 维运行时健康探针**结果——**Model（模型）、Communication（通信）、Execution（执行）、Files（文件边界）与 Permissions（权限隔离）**，异常时直接给出建议下一步（如重新登录运行时、核查 TeamHub 通道或检查权限策略），并支持手动点击 **Re-check health** 即时复检。

### Android 伴侣 App 与配对

LingerX Mobile（Android 原生 Jetpack Compose + 共享 Go 核心 `liblingercore.so`）涵盖 **Rooms、Live Ops、Work、Library、More** 五大标签页，支持在手机端查看实时运行轨迹与本地模型主动体检、审批全部 12 类决策卡片、接入 Herdr 终端、浏览文档与 Wiki 知识图谱、管理 My Helpers、录制语音会议、离线记 Pocket Note，以及在开启 Labs 后收听世界电台。

**桌面端统一单二维码配对流程**：

1. **一键出示单二维码（无需手动折腾设置页）**：点击桌面托盘 **Pair Phone…**、极简模式设置顶栏 **Quick Pair QR**、上手清单第 5 项或 `⌘K` 搜索「配对手机」，即可打开统一的 **Pair your phone** 配对弹层；桌面端会**按需临时启用局域网配对通道**并直接展示大尺寸二维码（若未完成配对即关闭弹层，临时通道会自动静默关闭；需要管理已配对设备时仍可前往 **Settings › Phones** `/t/:tenantId/settings/phones` 或托盘 **Mobile Companion…**）。
2. **一行胶囊切换三种方式**：二维码下方支持一键切换 **LAN Direct（Same Wi-Fi，推荐）**、**Encrypted Relay（离开 Wi-Fi 也能连）** 与 **6-Digit Code（6 位 PIN 码 + 桌面地址与 TLS 指纹）**。桌面端自动生成 ECDSA P-256 证书，并在二维码中嵌入 **SHA-256 SPKI 指纹**；配对窗口有效 5 分钟，连续失败 5 次自动锁定（`PAIRING_LOCKED`）。若通过 Relay 配对，弹层内可直接核对 6 位确认码并原地点击 **Approve phone** 完成授权（已完成确认码流转修复，防止手机扫码后卡在确认码界面）；桌面端 **Settings › Phones** 的中继区域也会明确区分 **未连接，将自动重试（请检查网络与 DNS）** 与 **飞行模式下已暂停** 两种状态，避免误判。
3. **三层透明路由角标与 Companion 状态**：Android 端每次连接均严格校验 TLS 1.3 SPKI 或 Noise_XK 密钥锁定，并在连接页与 **More** 首页实时展示透明路由角标——**`LAN 直连`** / **`Tailscale`** / **`E2EE 中继`**（附实时往返延迟 `ms`、端到端加密锁图标、中继域名及静态公钥/SPKI 锁定标识）；当前走中继时还提供一键尝试升级回 LAN 直连按钮。前往 **More › Companion 同步与权益** 可只读查看当前方案、部署模式、端到端保险库解锁状态、云端快照数与保留期（修改同步与恢复短语需在桌面端操作）。已配对设备随时可在桌面端 **Settings › Phones** 或 **Settings › Companion** 中轮换或撤销访问令牌。

Android Mobile App 现采用统一的 Graphite 工作区布局，并将 **Bot、待你处理请求与会话**置于导航与首页体验中心：顶部保留搜索与已保存设备/本机端侧切换，底部依次提供 **Feed（首页）、Bots（Bot）、Sessions（会话）、Activity（动态）、More（更多）**（按 Bot 聚合会话、待审批请求、任务、文件、自动化与模型权限，并在切换主机或生物识别锁定时严格按已验证工作区隔离离线缓存、附件与草稿）；从 **More** 可进入「运行与待确认」「任务与自动化」「资料库」，也可查看连接状态、管理助手或搜索设置。待处理请求可直接回到原消息，聊天区同步支持 **8 秒停止重试反馈与上下文压缩期保留停止按钮**。连接器草稿支持 **Edit draft › Review changes**，送出前核对收件人和正文，收件人缺失或送达状态未知时会禁用或提示重查。聊天或附件菜单也可以 **Draft automation**，从当前对话建立空白自动化草稿，不会带入消息内容和附件，手机端此入口需要连接电脑后才能创建。

### Android 原生端侧模型与手机 Pi 助手

除连接桌面主机外，Android 版 LingerX 现已内置 **原生端侧大模型离线对话（LiteRT-LM）**，并与已配对的电脑主机完全共存：

- **三处快捷入口与零预置权重**：无需先配对电脑即可在连接页点击 **先在手机本机离线对话**，或在会话列表顶部卡片、**More › 本机端侧模型 / Edge AI** 中打开。APK 不捆绑模型权重，按需从 **Hugging Face** 或 **`hf-mirror.com`** 下载 `.litertlm` 端侧模型（内置精选目录包含 `Qwen3-4B-Instruct-2507`、`Qwen3-1.7B`、`Qwen3-0.6B`、`Gemma 4 E2B` 与 `Gemma 4 E4B`），或直接导入手机本地 `.litertlm` 文件，支持断点暂停/继续下载与删除清理。
- **硬件适配与纯本机隐私边界**：支持 **Auto（优先 GPU，初始化失败自动回退 CPU）/ GPU / CPU / NPU（实验）** 加速器选择、上下文长度调节、思考过程折叠展示以及可选的**本机安全小工具**（离线读取时间、电量内存与检索本地缓存消息）；所有离线对话仅存手机本机，不会写入桌面同步记录，全程零数据出网。
- **三种本机执行后端与 Phone Pi Agent 共存**：在进阶设置中除 `LiteRT-LM` 端侧引擎外，还支持接入本机 `127.0.0.1` OpenAI 兼容模型服务，或通过仓内零依赖脚本 `mobile/scripts/android-pi-bridge.mjs` 桥接 Termux 中运行的 **手机本机 Pi 助手**（实时查看工具执行状态）。同时提供默认关闭的 **应用内模型共享服务**（严格仅绑定 `127.0.0.1`、丢弃非回环连接并强制常量时间 Bearer Token 鉴权），让 Termux Pi 直接复用 LingerX 已加载的单个模型权重，避免 12 GB 内存手机因重复加载触发 OOM。

### 原生 Swift iOS 伴侣端

仓库 `mobile/ios/` 现已合入完整的原生 **Swift 6 / SwiftUI iOS 客户端**（支持 **iOS 17.0+** 的 iPhone 与 iPad，Bundle ID `dev.oldwinter.lingerx.ios` 及小组件扩展 `dev.oldwinter.lingerx.ios.widgets`，复用同一套 Go `LingerCore.xcframework` 核心）：

- **已完成 Waves 1–9 与 Bot 中心主界面对齐**：覆盖 Graphite 视觉、以 **Bot、待处理请求与会话为中心**的导航与会话详情、双界面模式、多主机配对与工作区附件/截图严格隔离、Face ID / Touch ID 应用锁、房间流式 Markdown 与附件、8 秒停止重试与压缩期保留停止按钮、14+1 类决策卡片与外发草稿核对、Live Ops 运行观察与算力遥测、Work Center / Automations 编辑与历史 / My Helpers 管理、Library / 文档 / 个人 Wiki / 全局搜索 / Herdr 终端与工作区 Diff、LiveKit 实时语音 / QuickTalk / 通勤简报 / World Radio / 置顶卡片、深度设置与搜索，以及 WidgetKit 桌面小组件、Live Activities 实时活动、App Intents、Share Intake 与 APNs 推送桥接。
- **当前分发定位**：上述全部能力均已在 `main` 分支源码落地并通过模拟器验证闭环；由于 Apple Developer 团队签名与中继 APNs `.p8` 凭据属于外部发版配置，GitHub Releases 暂未提供预签名 IPA 或公开 TestFlight，目前需在 macOS（Xcode 16+）上通过 `mobile/ios/Makefile`（`make core && make gen`）从源码自行签名构建。

### 外部个人 IM 渠道（9 大通道，融入 Another Me 旁聊树）

前往 **Settings › 设备与渠道 › 渠道（Channels）**（`/t/:tenantId/settings/channels`），可将以下 **9 种外部个人 IM 渠道**桥接到 Another Me。凭证均在本机加密存储且保存后不再明文回显；开启 **Air-Gapped Mode** 后全部自动暂停收发并标记为飞行模式已暂停。

> [!NOTE]
> **左侧栏融合入口**：左侧栏已移除独立的「渠道」大分区。全部 9 个外部渠道配置成功后都会统一呈现在 **Another Me** 节点下的旁聊树中——使用离线品牌微标区分、与普通旁聊按最近活跃度混排、子项超过 4 项时自动折叠已断开的历史渠道，进入对话后顶栏提供 **返回 Another Me 主对话 › 渠道名** 面包屑与 **渠道设置** 快捷按钮。

- **WeChat（微信）**：通过扫码配对（必要时输入微信内验证码）将微信账号连接到 Another Me，支持随时重连或断开。
- **iMessage（仅 macOS 桌面端）**：
  - 为避免自发自收循环，**需要在该 Mac 的「信息」应用中登录一个专用的独立 Apple ID** 作为 Another Me 的收发账号。
  - 引导会自动下载校验 `imsg` 组件并提示授予 **Full Disk Access** 与 **控制「信息」应用（Automation）** 权限。
  - 支持扫码发验证码或手动添加白名单号码/邮箱（最多 10 个发件人，Another Me 仅读取白名单发来的消息）。
- **Feishu / Lark（飞书 / 国际版 Lark，纯出站长连接）**：无需公网 Webhook 或反向代理，支持切换 **Feishu China（`feishu.cn`）** 与 **Lark Global（`larksuite.com`）** 区域。在开放平台创建企业自建应用并开启 Bot 能力、配置 **App ID** 与 **App Secret**、在事件与回调中启用**使用长连接接收事件**（订阅 `im.message.receive_v1` 与 `card.action.trigger`），测试保存后在私聊向机器人发送一次性 6 位配对码即可锁定拥有者账号。
- **Slack（Socket Mode 纯出站个人 IM）**：无需公网域名。设置向导内置一键 **Copy App Manifest JSON** 创建应用并开启 **Socket Mode**，填入 **App-Level Token（`xapp-…`）** 与 **Bot Token（`xoxb-…`）**，测试保存后在 Slack 私聊向机器人发送 6 位一次性配对码锁定拥有者账号（具备卡片 WAL 与媒体边界护栏，支持随时重配、更换 Token 或断开清理）。
- **DingTalk（钉钉 Stream Mode 纯出站个人 IM）**：无需公网回调域名。在钉钉开放平台创建企业内部应用并开启机器人与 **Stream 模式**，填入 **Client ID / AppKey**、**Client Secret / AppSecret**（可选填写自定义 **Card Template ID**），测试连接保存后在钉钉私聊向机器人发送 6 位一次性配对码锁定拥有者账号。
- **Telegram / Discord**：各自提供 3 步引导向导，粘贴 Bot Token（Discord 须在 Developer Portal 开启 **Message Content Intent**）后通过私聊发送一次性 6 位配对码绑定私密机器人。
- **Matrix / Mattermost（纯出站自托管个人 IM）**：Matrix 基于 Client-Server API `/sync` 长轮询（填入 **Homeserver URL** 与 **Access Token**），Mattermost 基于 API v4 + WebSocket（填入 **Server URL** 与 **Bot Access Token**），均通过 6 位配对码完成单人认主。默认仅接受公网 `https://`（`wss://`）地址，可按需勾选 **允许私网/局域网自托管地址**，同时始终阻断云元数据端点与含凭据 URL。7 种纯出站配置型通道的完整配对规则、决策卡审批与安全边界详见 [07 · 外部个人 IM 通道](./07-messaging-channels.md)。

### Chrome 浏览器扩展、电脑操控防打扰、语音通话与 Bean 语音硬件

- **Chrome 扩展、助手标签页分组与隔离浏览切换（`apps/chrome-extension`）**：通过 `linger-computer` 内置的 Native Messaging Host 桥接你日常已登录的 Chrome 浏览器，两步引导即可完成连接（在 Chrome 启用 LingerX 扩展 + 核对 4 位确认码）。助手在 Chrome 打开的标签页会自动归入独立标签组方便整理——界面会如实说明**标签分组只负责整理页面，不会隔离你在个人 Chrome 中的登录账号、Cookie 或网站权限**；如需与个人账号彻底隔离，可随时一键切换为**内置隔离浏览器**（无需扩展、不共享个人登录态）。可在 **Settings › 扩展 › 工具 › 浏览器** 或 **Settings › Computers** 中连接与管理。
- **电脑操控（CUA）人类接管自动暂停（仅桌面端本机）**：在 **Settings › 扩展 › 工具 › 电脑操作** 中开启 **动鼠键自动暂停电脑操作** 后，助手操控桌面期间，检测到你接管键鼠就会暂停。默认在你停止操作 **3 秒**后自动恢复。也可将等待时间改为 **2、5 或 10 秒**，或选择**仅手动恢复**。该监听仅在本机感知活动状态，**绝不记录任何按键或输入内容**。
- **语音设置、Standard Live 超时优化与 Bean 可穿戴麦克风**：前往 **Settings › Voice**（`/t/:tenantId/settings/voice`）配置本地 STT/TTS、会议录制与朗读语音（Read aloud）；支持连接 Linger 专用可穿戴麦克风 **Bean** 将实时语音流送至 Mobile App。Standard Live 语音模式的单轮模型等待超时已放宽至 **45 秒**以保护较慢回复不被误断，并按识别出的主要语音语种时长自动选用对应语言的超时提示。

### Open Kitchen 浏览器协作与人工接管

当助手需要在隔离浏览器中操作网页时，房间运行区会显示 **Open Kitchen** 实时视口。你可以看到经过脱敏的域名、页面标题、光标和当前步骤，并在遇到登录、二维码、验证码、Passkey 或双重验证时点击 **Take Over**，在隔离窗口中完成这一步后点击 **Hand Back** 让助手继续：

- **平静计时器与交接备注**：等待与接管期间显示低调的耗时指示（`Waiting · {elapsed}` / `Your turn · {elapsed}`）与累计接管次数徽章；归还控制权前可点 **Add a quick note** 附带简短说明（**Hand back with note**）告知助手你刚完成的操作。
- **隐私边界与异常恢复**：Open Kitchen 不会绕过验证，也不会把 Cookie 或完整 URL 展示给房间。若隔离浏览器意外中断，界面会给出明确恢复卡（**Check again** / **Dismiss**）；**Stop** 会取消当前操作并关闭隔离标签页。前往 **Settings › Computers** 可逐站退出登录或清除隔离浏览器会话。打开 Air-Gapped Mode 后，外部浏览会被阻断并记录为 0 B。

## LingerXCompanion零知识同步与远程接入

**LingerX Companion** 为需要多设备跨网同步、离开局域网远程操控以及一键托管公开知识花园的用户提供**严格可选的零知识伴侣云能力**（底层由独立无上游依赖的 Go 服务 `services/companion-cloud` 承载，完整自托管架构与单二进制/Docker 部署指引见 [docs/companion-self-hosting.md](../companion-self-hosting.md)）。

> [!IMPORTANT]
> **本地核心永久免费，默认零出站**：所有本地 Agent 运行、LAN 直连、Tailscale 直连、本地静态知识花园导出以及自托管 Companion 服务端均**永久免费**。LingerX 默认运行在 **Local only（`0 B outbound`）** 模式；开启 **Air-Gapped Mode**（或在 TeamHub 环境变量设置 `TEAMHUB_COMPANION_AIR_GAPPED=true`）会立即在传输层硬阻断全部 Companion Sync、Relay、Garden 与权益刷新请求。

前往 **Settings › Companion**（`/t/:tenantId/settings/companion`）统一管理以下四大能力（极简模式仅展示核心状态；切换至专家模式可配置自托管服务端点、查看同步冲突 Diff、操作云端时光机、绑定自定义域名 DNS 及兑换离线凭证）：

### 1. 零知识 E2EE 跨设备同步、桌面密钥库与恢复包

- **24 词 BIP-39 恢复短语**：首次点击 **Initialize E2EE Vault** 会在本机生成 256-bit 熵的 24 词英文恢复短语（**仅展示一次**，服务端永不接收且无法找回），本地经 `Argon2id` + `XChaCha20-Poly1305` 与 `HKDF-SHA256` 派生出内容加密、分片去重 MAC、清单加密、校验标签等 5 组域隔离密钥，确保 Companion 服务端只能看到密文分片与聚合字节数，无法看到文件名、路径或正文。
- **桌面端 `safeStorage` 密钥库与恢复包导出**：LingerX Desktop 使用操作系统钥匙串（Electron `safeStorage`：macOS Keychain / Windows DPAPI / Linux `libsecret`/`kwallet`，若 Linux 退化为 `basic_text` 则拒绝落盘）加密缓存主密钥，并支持勾选 **Desktop background auto-sync** 后台增量同步、随时点击 **Clear cached key** 清除本地缓存，以及一键点击 **Save Recovery Kit (0o600)** 将 24 词恢复指南保存为 `0600` 权限的离线文件 `companion-recovery.txt`（该文件及 `companion-vault.key`、`companion-entitlement.jwt` 均被诊断导出包硬性排除）。
- **上传前强制密钥扫描（`HTTP 422`）**：同步前本地自动扫描凭证、API Key、私钥与 Cookie，若检出疑似密钥则阻断上传并仅展示脱敏位置。
- **无损冲突保留与云端时光机**：多端并发编辑同一文件时绝不静默覆盖，而是生成 `<stem>.conflict-<device>-<ts>.md` 无损冲突副本，并在 **Lossless sync conflicts** 中提供对比弹窗（支持 **Keep this device / Use conflict copy / Merge manually**）；**Cloud Time Machine** 可浏览加密同步检查点并一键回滚（回滚前会自动保存一份本地防误操保护快照）。

### 2. 三层透明路由与浏览器免安装远程控制台（`/remote`）

- **三层自动择优路由**：**1. LAN Direct（同 Wi-Fi 直连）→ 2. Tailscale Mesh（P2P WireGuard）→ 3. Blind E2EE Relay（`Noise_XK` 端到端加密盲中继）**。中继节点仅在内存中转发不透明二进制密文帧（上限 `70,000 B`），支持 Ed25519 静态公钥与 TLS SPKI 双重锁定，可在 **Settings › System › Network activity** 实时审计近 15 分钟的中继收发字节。
- **浏览器免安装远程访问（`/remote`）**：在任意现代桌面或手机浏览器打开 `https://<your-web-origin>/remote`（按需懒加载，不增加主应用首屏体积），粘贴桌面端 **Pair / Refresh QR** 生成的 `lingerx://pair?d=...`（兼容 `linger://pair?d=...`）链接，选择路由偏好（`Auto` / `Relay` / `LAN`）后点击 **Connect Encrypted**：
  - 浏览器仅在**易失性内存**中生成临时 X25519 密钥对并发起 `Noise_XK` 握手；
  - 双方核对绑定握手哈希的 **6 位确认码**，在桌面端 **Paired mobile devices** 中点击 **Approve** 后即解锁实时加密工作区（顶部显示 `End-to-End Encrypted · Noise_XK` 与路由角标），可直接浏览 Rooms、收发加密消息与审批 **Needs You** 待办；
  - 点击 **Disconnect & Wipe Keys** 立即销毁浏览器内存私钥，在桌面端点击 **Revoke** 会瞬间断开所有活跃中继连接。

### 3. Hosted Public Gardens（托管公开知识花园）

- 在 **Wiki › Public Garden** 导出弹窗或 **Settings › Companion** 中，可一键将经过白名单审核的 Wiki 页面发布为托管静态站点（`https://<companion-host>/g/<slug>/`），也可继续免费 **Export local bundle (Free)** 本地导出。
- 发布前强制执行本地密钥扫描（命中即 `HTTP 422` 阻断）并剥离原始脚本，托管页面以严格安全头（`Content-Security-Policy: script-src 'none'`、零外部 CDN）提供访问；随时点击 **Unpublish** 立即撤回（返回 `404`）。专家模式下支持绑定自定义域名（通过 `_linger-garden.<domain>` DNS `TXT` 校验与 `CNAME` 指向）。

### 4. 离线 Ed25519 权益验证（`LGRENT1`）、自建中继主动启用与信任网络本地态

- **自建中继主动 Opt-in 与令牌轮换宽限**：LingerX 已退役内置默认上游中继路由——在 **Plan, Quotas & Self-Hosted** 区块中默认保持 **Local only**，自托管 Companion / Relay 须由你主动配置服务器地址与可选公钥锁定（`<kid>:<public_key>`）后启用；兑换凭证码（`LGRX-XXXX-XXXX`）或安装完全离线验签的 `LGRENT1` 令牌（含 14 天到期宽限期），自托管模式（`companion-cloud serve --mode self-hosted`）默认自动签发无限制 `self_hosted` 权益。当桌面端更新或轮换 Companion 访问令牌时，提供有界宽限窗口以防移动端瞬时断连。
- **信任网络（Trust Network）本地态徽章**：前往 **Settings › 信任网络**（`/t/:tenantId/settings/trust-network`）时，若尚未配置 Companion 中继或尚未登录，顶部会清晰展示 **仅本地 · 未配置中继**（或 **未登录 Companion**）状态徽章并禁用远端同步按钮，避免误判为正在云端同步。

## 本地可读镜像与时光机回滚

前往 **Settings › Local Mirror & Recovery**（`/t/:tenantId/settings/recovery`，也可通过 `⌘J` 搜索 `时光机` / `mirror` 打开），即可完全掌控本机可读文件镜像与自动版本快照：

### 本地可读镜像（Local Vault Mirror）

- **纯文本文件主权**：自动将你的个人 Profile、My Rules、所有助手的指令（`SOUL.md`）、Working Memory 与日志等以人类可读的纯 Markdown / YAML 文件同步镜像到 `<LINGER_HOME>/instances/desktop/data/vault-mirror`，顶部展示 **Zero credentials on disk** 护栏——任何含敏感令牌的副本会被自动脱敏并锁定为只读（`Redacted`），防止凭证落盘或误回写。
- **外部编辑器无缝联动**：桌面端提供 **Open in Finder / Explorer**、**Open in Obsidian**（通过 `obsidian://open?path=...` 直开镜像目录）、**Copy Path** 与单文件 **Reveal in Folder**；通过浏览器访问时提供在线只读预览与一键 **Download Mirror (.zip)**（自动脱敏）。
- **外部改动安全回写（绝不静默覆盖）**：你在 Obsidian 或其他编辑器直接修改镜像文件后，LingerX 会保留你的磁盘修改并标注状态（`Edited locally` / `Conflict` / `Orphaned edit`），在界面展示行级 Diff；点击 **Apply Local Changes** 时会先执行密钥扫描阻断（检测到疑似凭证或脱敏占位符则拒绝回写）并自动保存一份安全快照后再应用，也可点击 **Discard Local Edit** 还原为当前应用内状态。

### 时光机快照与一键可逆回滚（Time Machine）

- **全自动前置快照**：每次编辑 `SOUL.md`、Working Memory、Profile、My Rules、Routines、MCP、Look Around、Skill、导入/归档/删除助手、回写本地编辑以及夜间 Dreaming 前，系统均会自动捕获点位快照；你也可以随时点击 **Save Backup Now** 创建带备注的手动快照，并将重要节点 **Pin（固定，免受自动清理）**。
- **保留策略与专家调节**：默认启用变更自动镜像（防抖 `1500 ms`），快照默认保留 **30 天**（可调 7–365 天）、上限 **200 份**（可调 20–2000 份）、存储上限 **100 MiB**，可在专家模式下按需调整。
- **连回滚本身都可一键撤销**：选择任意历史快照对比文件级差异并点击 **Restore This Snapshot** 时，系统会**先自动拍下当前状态的安全预回滚快照（Safety Pre-Rollback）**；恢复完成后顶部会出现 **Undo This Rollback** 一键撤销横幅，误操作零心理负担。

### 批量整理本地文件

桌面端前往 **Settings › Computers › 当前电脑 › System › Organize local files**，选择一个临时文件夹后先预览移动计划。可按组修改子目录和重命名规则、排除文件、保存规则并确认系统对话框。重新打开同一文件夹可以查看批次、继续中断的移动或撤销已完成的批次。每个文件在移动前会再次核验，遇到内容变化或目标已被占用时会跳过该文件并保留其余结果。初始范围是一层目录、最多 100 个普通文件和 512 MiB，建议先关闭其他编辑器。

## 智能体导出导入与整机迁移

前往 **Settings › Data & Migration**（`/t/:tenantId/settings/data`），或在任意单个助手的菜单中点击 **Export Agent…**，即可安全分享单个助手或迁移整台电脑的工作区：

### 导出：两种封装格式与自动密钥扫描

可自由勾选导出的助手列表与数据范围（核心指令与头像必含；工作记忆与月度日志、绑定 Skills、定时与事件 Routines、Look Around 配置、MCP 声明可选），以及账号级工作区配置（Personal Profile & L1 记忆、My Rules、全局偏好设置；**密码、API Key 与 OAuth Token 永不导出**）：

- **Shareable package（`.linger-agent.zip`）**：可审计明文压缩包，适合分享给他人或团队复用；导出前强制执行**零密钥扫描**，若检出疑似密钥（HTTP 422 拦截），会展示脱敏后的精确文件与行列位置，可点击 **Auto-redact & Export** 仅在导出副本中自动替换为 `[REDACTED]`（不改动线上助手）。支持可选填写分享预览卡片（一句话简介 + 最多 3 条试用开场白）。
- **Encrypted personal backup（`.linger-backup.enc`）**：使用 **Argon2id + AES-256-GCM** 加密（口令至少 8 位），专为个人换机迁移设计（加密包不支持 3 轮沙盒试用）。

### 导入：预览映射、3 轮沙盒试用与导入后检查清单

1. **拖入自动预检**：拖入 `.linger-agent.zip` 或 `.linger-backup.enc`（加密包在本地 TeamHub 解密预览）后，系统自动校验结构、检测同名冲突（可选 `Create renamed copy / Overwrite / Skip / Merge into my Another Me`）并自动映射目标电脑与运行时（可按单个助手自定义覆盖）。
2. **3 轮无状态沙盒试用（3-turn sandbox trial）**：对明文分享包，在决定导入前可点击 **Try 3 turns** 在内存中与该助手的 `SOUL.md` 进行最多 3 轮面试式试聊——**零历史落盘、零工具/MCP 权限、零个人数据访问**，关闭即刻销毁（受本机主机 owner 权限与最多 2 个并发试用限流保护）。
3. **高风险项默认停用与 Post-import checklist**：导入后的 **Routines** 与 **Look Around** 一律保持禁用，MCP 凭证保持剥离；导入完成后界面会生成分级的 **Post-import checklist**，引导你逐项补齐连接器授权并手动启用例程。

## linger深度链接协议

LingerX Desktop 同时注册了 `lingerx://` 与 `linger://` 深度链接协议（最大长度 4096 字符，严格拒绝控制字符、Unicode Bidi 欺骗字符、路径穿越 `..`、userinfo、端口与片段），方便从 Obsidian 笔记、Raycast、终端脚本或快捷指令一键呼起桌面工作流：

| 深度链接格式                                                | 行为与内置安全护栏                                                                                                                                                                                                         |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger://open`                                             | 唤起并将 LingerX Desktop 切至前台                                                                                                                                                                                          |
| `linger://agent/<handle-or-id>`                             | 直接跳转到指定 Agent / Helper 的私聊房间                                                                                                                                                                                   |
| `linger://ask?agent=<ref>&q=<text>&vault=<ref>&file=<path>` | **严格仅预填，绝不自动发送（`prefillOnly`）**：打开预览横幅供人工确认后手动点击发送；所有 `autosend`/`send`/`execute`/`run` 参数一律忽略并提示；已有草稿可选择替换或追加；`file` 参数仅允许引用已挂载 Vault 内的已验证文件 |
| `linger://vault/<vaultId>`                                  | 直接跳转到 **Settings › Knowledge Vaults** 并定位到对应本地知识库                                                                                                                                                          |
| `linger://room/<roomId>[?message=<messageId>]`              | 打开指定房间（可选定位到特定消息）                                                                                                                                                                                         |
| `linger://settings/<section>`                               | 跳转到白名单内的设置页（`general` / `models` / `privacy-router` / `modules` / `airgap` / `recovery` / `knowledge-vaults` / `mcp` / `tools` / `shortcuts` / `voice` / `computers` / `about` 等）                            |
| `linger://airgap?action=status\|on\|off\|toggle`            | 查看或切换飞行模式；**`off` 与 `toggle` 强制弹窗要求人工二次确认**，外部链接绝不能静默解锁飞行模式                                                                                                                         |
| `lingerx://pair?d=<base64url>`（兼容 `linger://pair?...`）  | 供移动 App 与浏览器 `/remote` 控制台使用的配对链接                                                                                                                                                                         |

## EvolutionAtlas进化星图

在 **Settings › About** 点击 **Evolution Atlas**、从托盘菜单打开，或直接访问 `/t/:tenantId/evolution`，即可查看 **LingerX Evolution Atlas** 轨道演进星图（现已同步至 **`v0.14.0`**）：

- 以 5 个演进纪元（`Genesis / Silicon / Airlock / Craft / Horizon`）与 6 条能力谱系（`Sovereignty / Craft / Orchestration / Workbench / Knowledge / Horizon`，支持数字键 `1`–`6` 快捷聚焦）直观呈现 LingerX 从分叉起点至今的全部真实里程碑，并严格区分已发布版本（`released`）、当前 `main` 已合入（`on_main`）与开发中方向（`horizon`）。
- 点击任意节点可查看关联的 PR/提交因果脉络，并可直接点击按钮跳转到对应真实功能页面或实验室设置。
- **次版本演示视频影院（Release Film Theater）与 R2 按需代理网关**：演进主轴刻度与版本详情抽屉现已完整上线 **`v0.1.0` 至 `v0.13.0` 共 13 个次版本**正式演示影片元数据、封面与 SHA-256 校验（`v0.14.0` 里程碑节点已入图，绝不借用旧版本影片），点击即可在影院弹窗中观看。在桌面端，影片由本机 `local-daemon` 内置的 **R2 按需代理网关**（仅绑定 `127.0.0.1`，单影片上限 64 MiB，支持环境变量 `LINGERX_ATLAS_VIDEO_BASE_URL` 覆盖源址）按需拉取并持久缓存到本地以供离线回放；每次按需拉取均会记入 **Network Activity**，开启 **Air-Gapped Mode** 时仅播放已缓存影片、未缓存影片保持零出站阻断。

## 核心模块生命周期开关CoreModules

前往 **Settings › Core Modules**（`/t/:tenantId/settings/modules`），可按需启用或停用 LingerX 的 **12 项成熟内置核心模块**，让工作区更轻盈并即时回收后台窗口、全局热键与本地监听资源。

**Core Modules 与 Labs 的清晰分层**：

- **Core Modules（默认开启）**：属于已定型、可长期依赖的成熟核心能力；关闭后会**立即释放对应的后台进程/窗口/热键/导航入口**，且**绝不删除任何笔记、任务、录音或设备配对**；随时可重新开启或点击 **Reset to defaults**（支持 Undo）一键恢复。直接访问已关闭模块的路由时会展示温和的启用引导页。
- **Labs（默认关闭）**：属于仍在演进中的实验预览或诊断功能，独立位于 **Settings › Experimental features**。

当前 `main` 分支的全部 **12 项 Core Modules**（按 4 大类别核验）：

| 类别             | 模块 ID               | 名称                         | 适用平台     | 关闭后立即释放的资源 / 说明                                                                        |
| ---------------- | --------------------- | ---------------------------- | ------------ | -------------------------------------------------------------------------------------------------- |
| **Desktop**      | `hud-island`          | **Dynamic Island HUD**       | 仅桌面端     | 销毁顶部悬浮 HUD 窗口并停止刷新定时器                                                              |
| **Desktop**      | `quick-capture`       | **Quick Ask & Quick Note**   | 仅桌面端     | 注销系统全局热键并销毁悬浮 Quick Panel 窗口                                                        |
| **Workspace**    | `terminal-workspace`  | **Terminal Workspace**       | Desktop, Web | 停止本地 Herdr Core HTTP/WebSocket 桥并隐藏终端入口                                                |
| **Workspace**    | `voice-transcription` | **Voice & Transcription**    | Desktop, Web | 卸载语音会话提供者并关闭悬浮语音窗口（关联按需 `voice-pack`）                                      |
| **Workspace**    | `room-deck`           | **Room Deck & Multi-Pane**   | Desktop, Web | 隐藏 Catch up / Who is awake / Surprise me 与多窗格平铺控制，专注单房间视图                        |
| **Workspace**    | `personal-knowledge`  | **Personal Wiki**            | Desktop, Web | 隐藏 Wiki 主导航并停止 Wiki 路由预取                                                               |
| **Workspace**    | `personal-pulse`      | **Personal Pulse**           | Desktop, Web | 隐藏 Moments / Ideas / Goals 主导航与快捷命令                                                      |
| **Workspace**    | `work-dashboard`      | **Work Dashboard**           | Desktop, Web | 隐藏 Dashboard 主导航并暂停看板轮询                                                                |
| **Automation**   | `computer-automation` | **Computer Automation**      | 仅桌面端     | 停止内置 CUA 驱动并暂停守护进程自动化钩子（关联按需 `computer-use-pack`）                          |
| **Automation**   | `routines-proactive`  | **Routines & Look Around**   | Desktop, Web | 暂停本地提醒调度器与主动巡检扫描并隐藏 Routines 导航                                               |
| **Connectivity** | `external-connectors` | **External Connectors & IM** | Desktop, Web | 停止本地 iMessage 桥与外部 IM 通道轮询；**开启 Air-Gapped Mode 时自动标记 `Paused by Air-Gapped`** |
| **Connectivity** | `companion-mesh`      | **Mobile Companion & Mesh**  | 仅桌面端     | 停止局域网 HTTPS/mDNS 伴侣服务与 Tailscale 网格网关；**开启 Air-Gapped Mode 时自动暂停**           |

## 实验性功能开关Labs

前往 **Settings › Experimental features**（`/t/:tenantId/settings/labs`），可按需试用仍在打磨中的前沿特性。

**Labs 统一原则**：

- **全部默认关闭**，开启或关闭后**立即生效无需重启**；
- **关闭绝不删除你已创建的数据**；
- 顶部提供 **Disable all（一键全部关闭，支持撤销）**；
- **极简模式静默保护**：在 Simple Mode 下，即便开启了某项实验开关，聊天区与侧栏入口仍保持隐藏，直到切换至 Expert Mode（直接访问对应路由链接时可临时预览）。

当前 `main` 分支包含的全部 **7 项 Labs 开关**（均已按源码精确核验）：

| 功能 ID                  | 名称                                              | 阶段       | 支持平台              | 路由（如有）            | 说明                                                                                                                         |
| ------------------------ | ------------------------------------------------- | ---------- | --------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `living-ui`              | **Sidebar layout compare**                        | Preview    | Web, Desktop          | —                       | 在房间列表顶部对比切换两套本地 Agent 侧栏布局（支持 Option/Alt 预览）；关闭后恢复默认分组                                    |
| `life-alchemy`           | **Monthly receipts & Sunday Zine**                | Preview    | Web, Desktop          | `/library/life-alchemy` | 在 Library 与 Wiki 中启用月度打孔票根、慢回放、14 天潜流笔记与周日折页小志                                                   |
| `tear-off-pinned-cards`  | **Commute briefing tear-off & Pinned live cards** | Preview    | Web, Desktop, Android | `/library/pinned-cards` | 将聊天消息撕下为通勤简报卡片，或将实时 HTML 小组件钉选到 Library 卡片墙（桌面托盘同步提供 Pinned Cards Wall）                |
| `live-studio`            | **Live Studio & Supervisor Whip**                 | Preview    | Web, Desktop          | `/studio`               | 2.5D 微型办公室工作区雷达、过夜延时回顾导出与交互式督促轻拍；开启后加入左侧导航与搜索                                        |
| `local-jury`             | **Local Jury (`/jury`)**                          | Preview    | Web, Desktop, Android | —                       | 在聊天输入框通过 `/jury` 或 Privacy Shield 启动多角色本地合议庭（对应 CLI `teamhub jury`）；关闭后保留历史裁决卡片           |
| `voice-companion-bot-fm` | **Soundscape & World Radio (Bot FM)**             | Preview    | Web, Desktop, Android | `/briefing`、`/radio`   | 实时 3D 地球 **World Radio** 远方电波与短波调频、Bot FM 音频条、离线每日通勤播客简报与私密实时会议教练侧栏；关闭立即停止播放 |
| `instant-replay`         | **Instant Replay diagnostics**                    | Diagnostic | Web, Desktop, Android | —                       | 在自己发送的消息下显示内部重连去重回放控制项，用于移动端消息投递排障                                                         |

### 声景与远方电波WorldRadio

启用 Labs 开关 **`voice-companion-bot-fm`（Soundscape & World Radio (Bot FM)，默认关闭）** 后，即可在 Web、Desktop（`/t/:tenantId/radio` 或按 `⌘J` 搜 `World Radio` / `远方电波`）与 Android（**More › 世界电台**）体验完整的声景、全球电台与 Bot FM 协同工作台：

- **3D 正射地球微休息舞台（Break Stage）**：内置 `Nocturne Brass`、`Dotscape Glass`、`Porcelain Ink` 三套主题、离线计算的太阳晨昏线与城市当地时间、短波游标调频表盘、收藏与探索护照统计、旅行明信片高分 PNG 导出（横/竖版）、可按需开启的实时本地天气（默认关闭，开启后请求 Open-Meteo），以及休息倒计时与 **Call me back when Agent finishes**（当运行中的助手完成或需要审批时自动横幅召回房间）。
- **离线电台目录、BYO 歌单与 0 B 本地环境音**：内置来自 `radio-browser.info`（Public Domain）的离线压缩电台快照（`catalog.v1.json.gz`）及 24 国 HTTPS 种子台；支持按地区锁定、语言过滤（默认 `Skip known` 跳过熟语避免分心 / `Learn` 学习白名单 / `All`）与自动定时漫游；支持粘贴 M3U / OPML 导入自定义 HTTPS 电台。处于离线或 **Air-Gapped Mode** 时自动切换为纯端侧合成环境音（`Local Ambient · 0 B`）。
- **与 Agent / Bot FM 协同、自然语言调台与端侧 15 秒听译**：与 Bot FM 共享音频焦点仲裁（独占语音通话时自动暂停），Agent 触发状态耳标（Status earcons）或轻声播报（Agent whispers）时自动平滑压低电台背景音量（Ducking）；在舞台内按 `/` 可输入自然语言调台（如 `3am Tokyo jazz, no English`）；在桌面端连接 Local Computer 并安装本地 Whisper 模型后，可点击 **Understand last 15s** 仅在本地对最近 15 秒电台语音做端侧转录与本地热模型翻译（标注 `On-device ASR · ↑ 0 B`，零音频上传云端）。
- **网络流量透明与快捷操控**：播放器常驻透明徽章（`↓ {kbps} kbps · ↑ 0 B` 或 `Local · 0 B`），所有电台下行流量与离线拦截均实时上报至 **Settings › System › Network activity**；桌面端同步解锁托盘 **World Radio** 子菜单与条件全局热键（`⌘⌥⇧R` 漫游下一台、`⌘⌥⇧P` 播放/暂停）。
- **Android 端特性**：**More › 世界电台** 完整支持 3 套地球仪主题、严格仅 HTTPS 加密流、端侧 AudioTrack 粉红噪声环境音（0 B）、离线自然语言调频、地区锁定/语言白名单、休息与漫游定时、自定义 HTTPS/M3U 导入以及 Schema v2.0 偏好 JSON 导出/导入。

> [!CAUTION]
> **Labs 功能均处于实验预览或内部诊断阶段**，交互形态与数据结构可能随版本演进调整；日常核心工作流不依赖任何 Labs 开关。

## 企业内网安全AI工作台

面向需要内网离线部署、统一身份认证、防泄密策略锁与合规审计证明的组织，LingerX 内置完整的 **Enterprise On-Premises Team Edition** 控制台（架构选型、部署清单与容灾演练详见 [docs/enterprise-onprem-runbook.md](../enterprise-onprem-runbook.md)）：

- **按需懒加载控制台与角色门禁**：个人部署下完全零开销隐藏；仅当 TeamHub 启用企业模式且当前账号具备 **Owner / Admin / Security Admin / Auditor** 角色时，设置页才会显示 **Organization › Enterprise**（`/t/:tenantId/settings/enterprise`）。其中 **Auditor** 角色拥有全部治理配置的只读视图与完整审计核验/导出权限，普通 **Member** 无法进入管理台。
- **五大治理标签页**：
  1. **License & Overview（离线 Ed25519 许可证）**：支持拖放 `.lingerx-license` 文件或粘贴 `lingerx.license/v1` JSON 信封完全离线激活与热生效（零互联网访问），展示版本（`Community / Team / Enterprise / Airgap Enterprise`）、已占席位与推理节点配额、宽限期与系统时钟回拨告警；许可证到期后自动进入安全只读模式，历史查阅、策略锁、合规审计导出与离线续期永久可用。
  2. **SSO & Members（OIDC 单点登录与 RBAC）**：登录页动态展示企业 OIDC PKCE 登录按钮（内置 `Keycloak`、`Okta`、`Azure AD / Entra ID`、`Feishu / Lark`、`WeCom`、`Authing` 与自定义 OIDC 预设，支持内网离线 **Static JWKS JSON** 验签、强制 SSO-only、首次登录 JIT 建号与组到角色映射）；支持 5 级 RBAC、一次性邀请链接以及一键 **Offboard** 离职回收席位并立即吊销该成员的全部浏览器会话与共享推理池令牌。
  3. **Security Policy Lock（策略底线锁与组织 RE2 脱敏）**：支持一键应用 **Strict Airgap Preset**；集中锁定出站网络边界（`Strict Airgap` 零互联网出站 / `LAN + Allowlist` 域名与 CIDR 白名单 / `Unrestricted`）、强制成员端 **Privacy Airlock** 最低防护等级（`Off / Permissive / Standard / Strict`，成员只能调强绝不能弱化）与禁止云端强行放行、下发不可删除的组织术语表与线性时间 Go **RE2 自定义敏感正则脱敏规则**（自带实时验证器，禁用回溯与前后瞻以防 ReDoS），并统一管控 MCP 白名单、允许的模型来源（`Any / Local & Shared Pool only / Shared Inference Pool only`）、外连应用/通道/联网搜索/本地 Vault 挂载、最大会话时长与审计保留天数。
  4. **Compliance Audit（防篡改 SHA-256 审计账本）**：只追加 SHA-256 哈希链记录全量治理与推理事件，一键校验哈希链完整性并输出合规裁决（`ZERO_EXFILTRATION_VERIFIED` / `CONTROLLED_EGRESS_COMPLIANT` / `CHAIN_INTEGRITY_VIOLATION`），支持按分类/结果/网络边界筛选，一键导出 **JSON / CSV / Signed HTML** 报告并复制 `lingerx-license-tool verify-audit` 离线验真命令。
  5. **Inference Pool（内网共享推理池）**：登记并健康巡检局域网私有 GPU / Apple Silicon 推理节点（`oMLX`、`Ollama`、`vLLM`、`SGLang / PolyStrata`、`OpenAI Compatible`、`Custom`），配置路由权重、并发上限与自动故障切换，按组织 / 角色 / 成员三层配置日/月 Token 与请求配额，并签发带模型范围与有效期的 `lxpool_` OpenAI 兼容访问令牌。
