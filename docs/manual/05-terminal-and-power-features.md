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
  - 查看 `All changes / Unstaged / Staged` 统一差异（单次 Diff 预览上限 256 KiB，超出可单选文件查看；大文件行级读取支持流式有界分页，断连自动取消）。
  - 点击任意代码行的 `+` 按钮写下行内评审批注（未发送草稿会自动保留），并一键 **Send to terminal（直接发给终端内的 Agent）**、**Send to Room chat（插入房间对话）** 或 **Copy note**。
  - 通过 **Open in…** 菜单一键在 **VS Code / Cursor / Finder / Explorer / Files** 中打开该工作树目录或复制路径。
  - 审查完毕后可直接移除 Worktree（有未提交变更时需强制移除二次确认，并可勾选同步删除 `linger/*` 分支）。

### 终端实时状态、7 引擎转录、Prompt 卡、面板健康与多文件引用托盘

近期版本的 Herdr Core 终端工作台在可靠性、多引擎跟随与审查协作上全面升级：

- **7 引擎 Transcript v2、流式 v2 富内容、子代理抽屉与图片灯箱**：Conversation 视图升级为零 Fork 系统进程/文件探测与 SSE 实时同步（`实时同步 / 重连中…`）+ 分页加载更早记录，现已支持跟随 **7 大编码引擎**——**Claude Code、Codex、Pi、Oh-My-Pi（`omp`）、Antigravity（`agy`）、OpenCode、Grok CLI**，同步融合跨源运行状态。对话流支持可折叠**思考过程**、可展开**工具卡片**（运行中/已完成/失败与输入/输出）、状态提示、协作消息、阶段摘要、上下文与思考强度标签、可折叠**执行计划勾选清单**以及带 **立即插队发送**（旁观态需先接管）的排队消息条；支持打开 **后台助手 / 子代理抽屉** 检视子代理独立转录；支持终端图片安全本地存储（`ImageStore`，单图上限 8 MiB，工具输入密钥自动脱敏）与点击放大预览的 **图片灯箱**（`Esc` 仅关闭灯箱不误关全屏终端）；侧栏支持按 **树形（Tree）/ 状态（Needs you / Working / Done）/ 时间** 分组筛选。
- **可选分级休眠、只读归档抽屉、影子检查点回溯/分叉、跨会话全文检索与静音/置顶**：
  - **可选分级休眠（默认关闭，按需在「终端休眠设置」开启）**：配置存于 `$XDG_STATE_HOME/linger/herdr-core/sleep-settings.json`（`0600`）。**Tier 1 闲置自动休眠**（默认等待 **30 分钟**，可调 `1–1440` 分钟，60 秒输入宽限保护，绝不休眠当前查看中或有活跃子进程的标签，发消息自动唤醒）；**Tier 2 降级休眠 Shell**（默认 **60 分钟**，经每窗格 HMAC-SHA256 `OSC 7577` 信标防伪造，结构上永不自动关闭活跃标签）；**Tier 3 PTY 容量告急自动紧急归档**（独立开关且**默认关闭**，仅在主机剩余 PTY 低于 `max(96, max/5)` 时归档最久已休眠标签，绝不动活跃标签或工作区最后一张标签）。
  - **已归档与过往会话抽屉（100% 只读发现）**：支持手动归档活跃窗格（上限 512 条），并以 `O_NOFOLLOW` 100% 只读方式自动发现本机外部 **`claude`、`codex`、`pi`、`agy`** 历史会话，支持 `全部 / 已归档 / 过往会话` 筛选、只读转录预览、**在原目录恢复对话** 与移出归档列表（绝不删除磁盘上原有的外部会话文件）。
  - **影子检查点回溯与分叉（零侵入主仓 `.git`）**：在独立裸仓 `$XDG_STATE_HOME/linger/herdr-core/checkpoints/<repo-hash>/` 通过 `objects/info/alternates` 记录检查点，**从不修改主仓库 `.git/index`、`HEAD` 或分支引用**。每轮对话支持 **回溯到此轮**（先看文件差异预览，可选 `对话与文件同时回溯 / 仅回溯对话 / 仅回溯文件`，并在回溯前**自动拍下撤销安全快照**）与 **从此处分叉**（可选 `保留本轮并向后分叉` 或 `从本轮之前分叉` 打开新标签）。
  - **跨会话全文检索与静音/置顶**：侧栏搜索支持切换 **按名称 / 全文检索**（至少 2 字，覆盖脱敏内存索引中的实时与过往会话，且切换电脑或筛选条件时自动清空过期命中）；每窗格支持 **置顶（Pin）** 与 **静音通知（Mute notifications）**。
- **终端定时发送、额度自动继续、权限/模型胶囊、安静 AI 辅助与零写入合入徽章**：
  - **终端定时发送与额度重置自动继续**：支持在终端内设定 `+5 分钟 / +15 分钟 / +30 分钟` 或自定义时间定时发送消息（每 3 秒自动复检，若助手正忙或等待审批则自动暂挂，**绝不代答审批提示**）；面板健康横幅检测到配额耗尽时提供 **额度重置后自动继续（Auto-resume on reset）**，在重置时间加 30 秒缓冲后自动续跑。
  - **操作权限与模型目录胶囊**：顶部胶囊直观展示并切换操作权限（日常模式：`每次询问 / 常规自动 / 全自动放行`；工程模式：`ask / auto / bypass`，切至全自动须二次确认）及 SWR 缓存的可用模型与默认思考强度目录。
  - **安静 AI 辅助（返回摘要与快捷回复）**：离开某终端 **≥ 5 分钟**后返回时呈现 1–2 句脱敏 **欢迎回来摘要**（支持刷新与关闭），并提供 0–3 条脱敏 **快捷回复建议**。
  - **零写入合入状态徽章（Worktree Diff）**：在 Worktree Diff 视图中以纯只读 Git 检测（`git diff-tree` + `git merge-file -p --object-id`，**零写入 `.git/objects`**）标注分支相对目标基线的合入状态——`已合入` / `已压缩合入` / `冲突（N 个文件）`，支持一键重新检查。
- **交互式 Prompt 卡、单轮 Turn Diff、本地防休眠守护与 macOS Aqua 修复**：当终端内的编码助手弹出选择或确认提示时，对话视图会自动将其解析为**交互式 Prompt 卡**（点选选项或输入自定义回复，提交前自动复核屏幕内容是否变化以防误触，并支持切换原始屏幕预览；旁观模式下提示先点 **Take Over** 再作答）；每轮输出下方附带**文件变更折叠条与单轮 Turn Diff 抽屉**，支持一键复制回复与展开完整差异；终端内支持 `Cmd/Ctrl+F` 搜索、可见窗格 WebGL 渲染、内置等宽字体，全屏终端通过持久化 Portal 稳定呈现在侧栏之上并加固 `Esc` 防误关护栏。桌面端防休眠守卫现自动追踪本机活跃的 `herdr-core` 编码代理终端并在任务结束后保持 45 秒平稳宽限；macOS Aqua 会话修复在重启失败时同时保留两阶段报错详情便于排障。
- **面板健康与 PTY 容量预警**：
  - **macOS Aqua 会话修复条**：当检测到本机终端服务未运行在图形桌面会话（可能无法读取系统钥匙串登录凭据）或仍有旧 SSH 会话待平滑交接时，顶部浮现 **Repair session** 修复条一键恢复图形会话；
  - **面板健康横幅（Pane health）**：自动识别终端断连（提供一键 **Reconnect** 与恢复命令）与配额耗尽（明确展示对应周期窗口、重置倒计时与一键 **额度重置后自动继续**）；
  - **主机 PTY 槽位容量指示与告警**：实时显示本机 `已用 / 上限` 终端槽位，接近保留阈值或耗尽（`503 pty_exhausted`）时提醒关闭闲置终端（或按需开启 Tier 3 紧急归档）以释放槽位，同时内置流控防锁死机制。
- **多文件引用托盘与斜杠命令桥接**：在 Worktree Diff 视图中可对任意代码片段点击 **Quote（引用）** 或对文件点击 **Reference（引用路径）**，自动暂存到输入框上方的**多文件引用托盘**（支持展开预览、跳回来源文件或逐条清除）；当检测到需要交互式终端选择器的斜杠命令时，界面会温和提示一键切换至 **Live Terminal** 发送。默认仍以旁观模式连接，只有点击 **Take Over** 后才会把键盘控制权交给你。

## 跨设备协同与外部通道

### Multi-Device Network（局域网 / Tailscale / 虚拟局域网直连自动发现）

前往 **Settings › Computers**（`/t/:tenantId/settings/computers`），可以通过 **Multi-Device Network** 把多台运行 LingerX Desktop 的电脑连入同一个实时工作区，让分布在不同设备上的助手互相 `@` 提及并共享房间、文档、Wiki 与记忆：

1. **在主设备启用 Hub（Host This Device as Hub）**：
   - 支持 **Tailscale Tailnet** 节点接入，也可勾选 **Allow local network (LAN) devices** 允许同局域网（`192.168.x.x` / `10.x.x.x` / `172.16-31.x.x`）设备直连，无需额外搭建公网服务器。
   - 默认监听端口可自定义（1024–65535，示例默认 `48220`），支持自定义主机名（Custom Host）。
2. **生成一次性加入邀请（One-Time Join Invite）**：
   - 点击 **Generate Join Invite** 生成带时效的单次邀请令牌（`linger-mesh-v1…`），随时可撤销。
3. **在从设备加入 Hub（Join Another Device's Hub）**：
   - 打开另一台电脑的 **Settings › Computers › Connect › Join another Hub**，粘贴邀请令牌或 LAN / Tailscale Hub URL 即可自动登录并加入。
   - **本机安装完整保留**：随时可点击 **Switch Back to Local Server** 一键切回本机独立服务。
4. **虚拟局域网直连自动发现与手动地址（EasyTier / ZeroTier / WireGuard / NetBird / Nebula）**：
   - 桌面端与 TeamHub 移动网关现自动分类并发现四类网络候选：除物理局域网（`lan`）与 Tailscale（`100.64.0.0/10`、`*.ts.net`）外，新增 **虚拟局域网直连（`vpn`）** 桶——优先识别 **EasyTier（`easytier`/`et_*`）、ZeroTier（`zerotier`/`zt*`/`feth*`）、NetBird（`netbird`/`wt*`）、Nebula（`nebula`）** 专属组网网卡，其次识别前缀 `<= /24` 的 **WireGuard（`wg*`）与通用 `tun*`/`tap*`/`utun*`** 隧道网卡，并自动排除 Docker/VM/WSL/Clash/Mihomo 与代理 TUN `198.18-19/16` 虚网卡。
   - **手动填写虚拟局域网地址**：主机所有者可在桌面端 **Settings › 手机** 或 **Settings › Companion** 填写最多 **8** 个 IPv4 地址或主机名（逗号或空格分隔，不含协议与端口；手机端不可修改，后台状态刷新不会丢失未保存草稿）。移动端与 `/remote` 控制台路由偏好同步升级为 `自动 / 仅 Tailscale 或虚拟局域网 / 跳过 Tailscale 或虚拟局域网 / 仅中继 / 仅局域网`。

### Compute Mesh 与 Game Mode Auto-Yield

同样在 **Settings › Computers** 下，可查看本机与 Tailscale 节点组成的 **Compute Mesh** 实时聚合显存视图（展示各节点健康度、空闲/总 VRAM、延迟、并发槽位、热节流状态与故障切换目标），并可开启 **Game Mode Auto-Yield**：

- 当系统检测到全屏游戏或重型创意软件占用前台焦点/高 GPU 负载时，自动执行让渡策略：暂停后台任务、将推理重路由至其他空闲 Mesh 节点，或在必要时卸载本机模型释放显存；退出后经过冷却期自动恢复。
- **可信局域网节点单跳卸载（LAN Peer Offload，Unified Gateway + Compute Mesh）**：当本机 `UnifiedGateway` 遭遇 **ExclusiveLease**（如本地独占大型模型/多模态任务）或本机并发饱和返回 `503` 时，守护进程可将聊天补全（OpenAI Chat / Responses / Anthropic Messages 协议）与嵌入请求**单跳卸载**至局域网（RFC1918 / ULA）或 Tailscale Mesh 中已验证的健康 LingerX 节点（按模型预热状态、RTT、空闲内存与活跃负载自动择优打分，响应头标记 `X-Linger-Compute-Route: mesh-peer`）。内置严格安全边界：通过 `X-Linger-Mesh-Offload-Hop` 强制单跳上限（`MaxMeshOffloadHops = 1`）防止多机循环卸载，并严格拒绝环回地址、本机自身网卡 IP（2 秒 TTL 本地 NIC 缓存覆盖 mDNS `.local` 与 Tailscale MagicDNS）、公网/链路本地/元数据地址、前导零非法端口及含空白字符的端点，彻底封堵 SSRF。
- **安装 / 升级 / 切换后运行时健康探针**：在 **Settings › Computers** 中点开任意电脑详情，系统会在安装、升级或切换运行时后自动汇报 **5 维运行时健康探针**结果——**Model（模型）、Communication（通信）、Execution（执行）、Files（文件边界）与 Permissions（权限隔离）**，异常时直接给出建议下一步（如重新登录运行时、核查 TeamHub 通道或检查权限策略），并支持手动点击 **Re-check health** 即时复检。

### Android 伴侣 App 与配对

LingerX Mobile（Android 原生 Jetpack Compose + 共享 Go 核心 `liblingercore.so`）涵盖 **Rooms、Live Ops、Work、Library、More** 五大标签页，支持在手机端查看实时运行轨迹与本地模型主动体检、审批全部 12 类决策卡片、接入 Herdr 终端、浏览文档与 Wiki 知识图谱、管理 My Helpers、录制语音会议、离线记 Pocket Note，以及在开启 Labs 后收听世界电台。

**桌面端统一单二维码配对流程**：

1. **一键出示单二维码（无需手动折腾设置页）**：点击桌面托盘 **Pair Phone…**、极简模式设置顶栏 **Quick Pair QR**、上手清单第 5 项或 `⌘K` 搜索「配对手机」，即可打开统一的 **Pair your phone** 配对弹层；桌面端会**按需临时启用局域网配对通道**并直接展示大尺寸二维码（若未完成配对即关闭弹层，临时通道会自动静默关闭；需要管理已配对设备时仍可前往 **Settings › Phones** `/t/:tenantId/settings/phones` 或托盘 **Mobile Companion…**）。
2. **一行胶囊切换三种方式**：二维码下方支持一键切换 **LAN Direct（Same Wi-Fi，推荐）**、**Encrypted Relay（离开 Wi-Fi 也能连）** 与 **6-Digit Code（6 位 PIN 码 + 桌面地址与 TLS 指纹）**。桌面端自动生成 ECDSA P-256 证书，并在二维码中嵌入 **SHA-256 SPKI 指纹**；配对窗口有效 5 分钟，连续失败 5 次自动锁定（`PAIRING_LOCKED`）。若通过 Relay 配对，弹层内可直接核对 6 位确认码并原地点击 **Approve phone** 完成授权（已完成确认码流转修复，防止手机扫码后卡在确认码界面）；桌面端 **Settings › Phones** 的中继区域也会明确区分 **未连接，将自动重试（请检查网络与 DNS）** 与 **飞行模式下已暂停** 两种状态，避免误判。
3. **四层透明路由角标与 Companion 状态**：Android 端每次连接均严格校验 TLS 1.3 SPKI 或 Noise_XK 密钥锁定，并在连接页与 **More** 首页实时展示透明路由角标——**`1. 局域网直连` → `2. Tailscale 直连` → `3. 虚拟局域网直连（EasyTier / ZeroTier / WireGuard 等）` → `4. 经中继连接（E2EE Relay）`**（附实时往返延迟 `ms`、端到端加密锁图标、中继域名及静态公钥/SPKI 锁定标识）；当前走中继时还提供一键尝试升级回局域网直连按钮。前往 **More › Companion 同步与权益** 可只读查看当前方案、部署模式、端到端保险库解锁状态、云端快照数与保留期（修改同步与恢复短语需在桌面端操作）。已配对设备随时可在桌面端 **Settings › Phones**（支持在「局域网伴侣」与「远程中继」标签直接查看各自已配对设备数及每地址独立复制按钮）或 **Settings › Companion** 中轮换或撤销访问令牌。

Android 与 iOS Mobile App 现均已完成与 Web 端声明式策略对齐的 **日常模式（Everyday Mode）与工程模式（Engineering Mode）双模式体系**：新安装默认进入 **日常模式**（保留对话、资料库、自动化与简化审批卡，折叠原始 Diff 与 CLI 追踪，隐藏终端、工作区浏览、硬件/上下文遥测、复杂筛选与 Labs）；随时可在 **界面布局** 设置中一键切至 **工程模式** 立即生效、零重启且保留全部草稿与运行中任务。Android 采用统一的 Graphite 工作区布局，并将 **Bot、待你处理请求与会话**置于导航与首页体验中心：顶部保留搜索与已保存设备/本机端侧切换，底部依次提供 **Feed（首页）、Bots（Bot）、Sessions（会话）、Activity（动态）、More（更多）**（按 Bot 聚合会话、待审批请求、任务、文件、自动化与模型权限，并在切换主机或生物识别锁定时严格按已验证工作区隔离离线缓存、附件与草稿；网络离线时展示与 iOS 一致的离线工作区横幅）；从 **More** 可进入 **今日简报（Personal Pulse v2，支持晨/午/晚/夜简报、5 类筛选、30 天少推静默与撤销、偏好设置与速记灵感）**、**专属词库与多语言（最多 200 条常用词、从个人 Wiki 按分类只读导入候选词条，以及独立配置最多 8 种会中常说语言与纪要输出语言）**、「运行与待确认」「任务与自动化」「资料库」，也可查看连接状态、管理助手或搜索设置。待处理请求可直接回到原消息，聊天区同步支持 **目标电脑选择器与离线草稿保留**（多电脑间显式指定目标并显示在线/离线/需升级状态，目标不可用时暂停发送并保留草稿，切换目标电脑前提醒核对引用与本机路径，消除首次连接重复拉取事件与多电脑切换时的暂停/撤回状态竞态）、**房间附件断点续传下载与跨电脑来源透明标识**（支持最大 **512 MiB** 房间附件断点续传、流式 SHA-256 与体积校验的私有 `0700` 工作区缓存、**下载 / 暂停 / 继续下载 / 取消 / 打开（已本地缓存秒开）** 与系统安全分享；离开房间后 Android 通过前台同步服务展示单条不含文件名的字节进度通知，登出、换机、取消配对、清空缓存或失去权限时自动停止传输并彻底清除缓存；聊天界面清晰区分 **执行电脑** 与 **文件托管来源（共享同步空间）**，即使执行电脑离线也能随时下载查看已同步附件）、**撤回消息全链路零泄漏清理**（原消息撤回时自动清除草稿与待发队列引用、取消纯引用待发项与在途请求，并原子清理本地缓存、索引与房间预览，服务端同步从搜索/预览/未读/画廊/附件排除已撤回队列消息），以及 **8 秒停止重试反馈与上下文压缩期保留停止按钮**。在 **设置 › 端侧 AI（Edge AI）** 中同步新增 **离线应急问答** 流式卡片：支持按缓存来源（全部 / 记忆 / 知识库 / 例程 / 笔记）检索本地缓存，通过串行化且带文本缓存上限保护的本机环回 SSE 实时逐字流式生成回答（内置 Qwen ChatML、Gemma、Llama 3、Phi 等原生模型族对话模板，桥接不可达时平滑回退内置离线引擎）并展示引用来源与耗时统计，随时可点击 **停止** 立即中断并保留已输出内容。Android 原生体验同步完成了 **4 阶段平台打磨**：内置 **触觉反馈引擎与省电/温控动效守卫**、**实时语音通话前台保活与距离传感器适配**、**锁屏通知隐私脱敏 / 通知栏直接回复与快捷审批 / 系统快捷开关磁贴（Quick Settings Tile）**，以及 **预测性返回手势（Predictive Back）、输入法嵌套滚动、安全系统分享目标、纯黑 OLED 主题、折叠屏自适应布局与后台简报播报服务**。连接器草稿支持 **Edit draft › Review changes**，送出前核对收件人和正文，收件人缺失或送达状态未知时会禁用或提示重查。聊天或附件菜单也可以 **Draft automation**，从当前对话建立空白自动化草稿，不会带入消息内容和附件，手机端此入口需要连接电脑后才能创建。

### Android 原生端侧模型与手机 Pi 助手

除连接桌面主机外，Android 版 LingerX 现已升级为 **多引擎 SPI v2 端侧模型中心（`linger-infer v0.3.0` / ABI v3）**，并与已配对的电脑主机完全共存：

- **双原生推理引擎 SPI v2、高通 Hexagon HTP 与全局单模型互斥保护**：通过全局互斥路由器确保任意时刻手机内存**最多仅加载 1 个端侧模型**（切换前自动卸载旧引擎防 OOM），同时原生支持：
  1. **`LiteRT-LM`**：运行 `.litertlm` / `.task` 模型（内置 5 款精选目录：`Qwen3-4B-Instruct-2507`、`Qwen3-1.7B`、`Qwen3-0.6B`、`Gemma 4 E2B`、`Gemma 4 E4B`）；
  2. **`LingerFast`（GGML / Vulkan + 高通 Hexagon HTP 原生引擎，`linger-infer v0.3.0`，ABI v3）**：运行单文件、分片、多模态（`weights + mmproj`）及 **FlashMoE 流式专家模型**（`.gguf`）。已就绪 `Spark-X2.6-4B Q4_K_M`（思考+工具）、`MiniCPM-V 4.7 1B Q4_K_M`（多模态看图/OCR），并集成 **FlashMoE 目录**——`MiniCPM5-15B-A2.5B Q4_K_M`、`Qwen4-35B-A3B UD-Q4_K_M`（2 分片 + `dflash` 推测解码草稿）与省空间档 `Qwen4-35B-A3B Q3_K (Storage Saver)`（严守质量下限不静默降级至 Q2），支持 `AUTO / NGRAM / DRAFT / MTP / DFLASH2` 推测解码、原生 **`IQ4_NL` Engram UFS 闪存卸载** 与后台内存压力下的**弹性专家内存回收（Elastic Expert Slab Parking）**。
- **按需双签名 Split APK（`infer_pack_base_arm64` + `infer_pack_hexagon_arm64`）、安全模式自愈与更新保护**：基础 APK 保持轻量化零预置权重；在 **本机硬件状态** 卡点击 **启用手机加速引擎** 即可按需下载安装独立签名的基础包 `infer_pack_base_arm64`（引擎版本 `v0.3.0`，需 `arm64-v8a` 与 **Android 10+ / API 29**；加载 `.gguf` 模型前强制核验当前 `infer_pack_base_arm64` 已就绪，加载失败时给出清晰指引并完整保留聊天草稿，硬件就绪徽章与天玑/骁龙设备档位严格同步实际引擎包就绪状态）；**高通骁龙机型**另可一键安装专属 **`infer_pack_hexagon_arm64`（Hexagon HTP 加速包）**，内置签名校验的 QDSP6 骨架（`v73 / v75 / v79 / v81 / v85`）与 **HTP Safe Mode 安全模式自动恢复**（遇到 HTP 异常自动回退安全后端并提示恢复）。两类 Split APK 均严格校验包名、签名证书一致、SHA-256 及 Android 15+ 16 KiB ELF 页对齐；基础 APK 自更新已自动排除 `infer_pack` 分包并对缺失签名或降级执行失败关闭保护。
- **断点续传下载器 v2、三源自动容灾与下载前检查**：基于前台服务与 WorkManager，支持多文件原子提交、强制 64 位流式 SHA-256 校验（含 HTTP 416 断点续传）、`ETag`/`If-Range` 一致性与 **ModelScope / HF-Mirror / Hugging Face 三源自动容灾**（亦支持本机 SAF 文件或目录导入）。下载前弹出三段式 **下载前检查（存储余量、UFS 顺序读速度分级 `UFS 3 >= 1200 MB/s` / `UFS 4 >= 2500 MB/s`、网络类型与电量温度）**，并提供 3 项 **下载保护规则**：**仅在 Wi-Fi 下下载（默认关）**、**低电量 < 15% 自动暂停（默认开）** 与 **机身过热自动暂停（默认开）**。
- **端侧模型中心、本机硬件健康卡、实时性能 HUD 与 VLM/思考体验**：
  - **本机硬件状态卡**：日常模式呈现友好设备档位（`旗舰性能就绪 / 大内存就绪 / 均衡机型 / 轻量机型`）与加速引擎开关；工程模式展示 4 格 **硬件遥测详情**——SoC 与加速指令集（骁龙/Hexagon、天玑旗舰、`sme2`/`i8mm`/`asimddp`/`bf16` 及 Vulkan 黑名单安全回退提示）、可用/总内存、存储与可重测的 **64 MB 顺序读 UFS 测速（MB/s）** 及引擎包状态。
  - **端侧模型中心**：支持 **适合本机 / 全部** 筛选、4 大场景标签（`极速轻量 / 多模态看图 / 高智商旗舰 / 35B 超大推理`）、5 档流畅度评级（`极速 / 流畅 / 可用 / 偏慢 / 装不下`）与 KV 缓存量化（`F16 / Q8_0 默认 / Q4_0`），并明确标注独立端侧模型与已配对工作区 Edge AI 开关的边界。
  - **实时性能 HUD**：日常模式以安静胶囊展示 `纯本地 · 离线可用`、温控自动稳速与分阶段加载进度（`读取权重 → 初始化加速引擎 → 准备对话记忆`）；工程模式实时呈现 `TTFT`、`P/D tok/s`、`RAM / KV MB`、上下文占比、**MoE 专家缓存命中与弹性回收遥测**及 `凉爽 / 微热 / 过热` 温控状态。
  - **思考深度胶囊与 VLM 多模态看图**：端侧输入框新增 4 档 **思考深度胶囊（关闭 / 轻度 / 标准 / 深度）**；加载视觉模型（如 `MiniCPM-V 4.7 1B`）后自动解锁本地照片选择器（上限 16 MiB，头校验）与 3 档 **图像清晰度（标准 256 / 均衡 512 默认 / 高清 OCR 1024）**。
- **硬件适配、纯本机隐私边界与 Phone Pi Agent 共存**：仍支持 **Auto / GPU / CPU / NPU** 加速器选择、上下文长度调节与可选的**本机安全小工具**（所有离线对话仅存手机本机，零数据出网），并继续支持接入本机 `127.0.0.1` OpenAI 兼容模型服务、通过 `mobile/scripts/android-pi-bridge.mjs` 桥接 Termux **手机本机 Pi 助手** 以及默认关闭的 `127.0.0.1` **应用内模型共享服务**。

### 原生 Swift iOS 伴侣端

仓库 `mobile/ios/` 现已合入完整的原生 **Swift 6 / SwiftUI iOS 客户端**（支持 **iOS 17.0+** 的 iPhone 与 iPad，Bundle ID `dev.oldwinter.lingerx.ios` 及小组件扩展 `dev.oldwinter.lingerx.ios.widgets`，复用同一套 Go `LingerCore.xcframework` 核心）：

- **已完成 Waves 1–9、Bot 中心主界面、Personal Pulse v2 今日简报、附件断点续传与日常/工程双模式对齐**：覆盖 Graphite 视觉、以 **Bot、待处理请求与会话为中心**的导航与会话详情、**Personal Pulse v2 今日简报**（支持刷新、筛选、静默与撤销、速记灵感与偏好设置）、**More › 专属词库与多语言**（个人常用词、只读 Wiki 导入与口语/纪要语言解耦）、与 Web/Android 一致的 **日常模式 / 工程模式** 声明式双模式布局与双语词条同步（注：原生手机端侧大模型权重推理当前仍为 Android 专属，但 iOS 端已同步接入串行化有界缓冲的 **设置 › 端侧 AI › 离线应急问答** 环回 SSE 流式输出、停止取消与内置离线回退）、三端统一配对 URI/QR 校验、多主机配对与工作区附件/截图严格隔离、Face ID / Touch ID 应用锁、房间流式 Markdown 与 **512 MiB 附件断点续传下载**（含私有 `0700` SHA-256 缓存、已缓存秒开、系统安全分享、后台时间到期前自动暂停保留断点、**执行电脑与共享同步空间来源清晰分离**以及离线重启后的缓存消息恢复）、**目标电脑选择器与离线草稿保留**、**撤回消息草稿/待发队列/本地缓存零泄漏清理**、8 秒停止重试与压缩期保留停止按钮、14+1 类决策卡片与外发草稿核对、Live Ops 运行观察与算力遥测、Work Center / Automations 编辑与历史 / My Helpers 管理、Library / 文档 / 个人 Wiki / 全局搜索 / Herdr 终端与工作区 Diff、LiveKit 实时语音 / QuickTalk / 通勤简报 / World Radio / 置顶卡片、深度设置与搜索，以及 WidgetKit 桌面小组件、Live Activities 实时活动、App Intents、Share Intake 与经加固的 APNs 推送桥接。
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

- **Chrome 扩展、助手标签页分组与隔离浏览切换（`apps/chrome-extension`）**：通过 `linger-computer` 内置的 Native Messaging Host 桥接你日常已登录的 Chrome 浏览器，两步引导即可完成连接（在 Chrome 启用 LingerX 扩展 + 核对 4 位确认码）。助手在 Chrome 打开的标签页会自动归入独立标签组方便整理——界面会如实说明**标签分组只负责整理页面，不会隔离你在个人 Chrome 中的登录账号、Cookie 或网站权限**；如需与个人账号彻底隔离，可随时一键切换为**内置隔离浏览器**（无需扩展、不共享个人登录态）。可在 **Settings › 电脑 › 浏览器**（`/settings/computers?tab=browser`，旧 `/settings/tools/browser` 自动跳转）中连接与管理。
- **电脑操控（CUA）人类接管自动暂停、界面智能顾问与「禁止助手访问的应用」隐私黑名单（仅桌面端本机）**：前往 **Settings › 电脑 › 电脑操作**（`/settings/computers?tab=computer-use`，旧 `/settings/tools/computer-use` 自动跳转）：
  - **动鼠键自动暂停电脑操作与前台桌面租约**：开启后，助手操控桌面期间检测到你接管键鼠就会暂停。默认在你停止操作 **3 秒**后自动恢复。也可将等待时间改为 **2、5 或 10 秒**，或选择**仅手动恢复**。该监听仅在本机感知活动状态，**绝不记录任何按键或输入内容**。同时，电脑操控与浏览器操控内置轻量级界面顾问、步骤里程碑记录、重复列表自动折叠、跨语言界面检索与前台桌面租约协作，在复杂多步界面操作时保持稳定与低开销。
  - **禁止助手访问的应用（User-Blocked Apps Privacy List，跨 macOS / Windows / Linux）**：被屏蔽的应用不会被助手截屏、读取内容或点击操作，且**优先级高于已允许应用记录**（系统内置的密码与安全关键应用始终受保护不可取消；持续强化跨平台命令级与间接启动绕过拦截，同时消除正常开发命令误判并控制高负载响应耗时）。每台电脑最多可配置 **200** 项自定义屏蔽应用，支持 **一键屏蔽常见隐私应用预设**、**从正在运行的应用中选择**（仅读取展示应用名，绝不读取或上传任何窗口标题）、**从隐私护盾一键导入**，以及手动输入应用名 / Bundle ID / `.exe` / 窗口类名，并提供 **预览拦截提示**；采用**失败关闭守卫**——若本机黑名单文件损坏或无法读取，桌面访问会自动暂停直至保存有效清单。
- **语音设置、Standard Live 超时优化与 Bean 可穿戴麦克风**：前往 **Settings › Voice**（`/t/:tenantId/settings/voice`）配置本地 STT/TTS、会议录制、个人词库与口语/纪要独立语言及朗读语音（Read aloud）；支持连接 Linger 专用可穿戴麦克风 **Bean** 将实时语音流送至 Mobile App。Standard Live 语音模式的单轮模型等待超时已放宽至 **45 秒**以保护较慢回复不被误断，并按识别出的主要语音语种时长自动选用对应语言的超时提示。

### Open Kitchen 浏览器协作与人工接管

当助手需要在隔离浏览器中操作网页时，房间运行区会显示 **Open Kitchen** 实时视口。你可以看到经过脱敏的域名、页面标题、光标和当前步骤，并在遇到登录、二维码、验证码、Passkey 或双重验证时点击 **Take Over**，在隔离窗口中完成这一步后点击 **Hand Back** 让助手继续：

- **平静计时器与交接备注**：等待与接管期间显示低调的耗时指示（`Waiting · {elapsed}` / `Your turn · {elapsed}`）与累计接管次数徽章；归还控制权前可点 **Add a quick note** 附带简短说明（**Hand back with note**）告知助手你刚完成的操作。
- **隐私边界、多环境颜色隔离容器与手动单域名 Cookie 粘贴**：Open Kitchen 不会绕过验证，也不会把 Cookie 或完整 URL 展示给房间。若隔离浏览器意外中断，界面会给出明确恢复卡（**Check again** / **Dismiss**）；**Stop** 会取消当前操作并关闭隔离标签页。前往 **Settings › 电脑 › 浏览器**（`/settings/computers?tab=browser`），除受保护的 **默认环境** 外，最多可新建 **16 个带 8 色标签的自定义隔离浏览器环境**（如「工作号 / 个人号 / 测试号」，登录态与 Cookie 彼此完全隔离，支持编辑、清空环境登录态、删除环境，并在链接预览栏或任务中按环境名称切换）；每个环境还支持 **手动粘贴单域名 Cookie（JSON / Netscape `cookies.txt` / `name=value;`）**——强制先预览并校验目标单域名匹配（单次上限 64 KB / 200 条），自动拦截跨域名或通配符 Cookie 注入，绝不读取系统浏览器或钥匙串。打开 Air-Gapped Mode 后，外部浏览会被阻断并记录为 0 B。
- **桌面悬浮观战小窗（Floating Watch PiP，仅桌面端，非 Labs）**：在 Open Kitchen 视口点击 **悬浮观战（Watch in PiP）** 或放大弹窗点击 **最小化到悬浮小窗**（设置项位于 **Settings › 电脑 › 电脑操作** `/settings/computers?tab=computer-use`）即可在不抢焦点的独立小窗（默认 `380×250`，支持多会话切换、记住位置、右键菜单与手动关闭 10 分钟静默冷却）中持续观战并随时点选 **接管 / 在 LingerX 打开 / 停止**。提供 4 项偏好开关：**助手操作浏览器时自动弹出（默认开）、始终置顶（默认开）、其他应用全屏时自动隐藏（默认关）、防录屏/防共享隐私保护（默认开）**，并具备登录/2FA/验证码/密码填充自动隐私遮罩、锁屏 150 ms 清帧隐藏及飞行模式自动暂停关闭保护；主视口与悬浮小窗独立持有监听租约，来回切换不中断画面。
- **跨平台 CUA PiP 统一策略与锁屏恢复**：桌面端将上述 4 项开关、隐私遮罩、锁屏/飞行模式策略及防重叠避让（14 px 间距）统一同步至本机守护进程——**macOS 14.0+** 由原生 ScreenCaptureKit `FloatingPIP` 呈现桌面操控预览卡堆；**Windows、Linux 与 macOS < 14** 则通过桌面端跨平台悬浮小窗承接限频 CUA 预览流（最高 3 fps、执行点击/输入期间短暂让渡 1.2 秒显示 `Paused briefly for input…`、4 秒无新帧显示 `Preview delayed`）。系统锁屏解锁后自动恢复 CUA PiP 预览，并在切换目标应用/窗口时主动淘汰旧窗口残帧。
- **接管演示胶囊与硬隐私熔断（仅桌面端）**：当你人工接管电脑操控（CUA）救场后，守护进程仅采集接管前后的只读无障碍边界摘要（最多 20 个界面元素、**0 击键录制 / 零原文 / 零剪贴板**），在聊天区浮现一行低干扰 **接管绕法记忆建议（Suggested takeover workaround）** 微条（内存态 90 秒过期，提示 `仅在你确认后本地保存 · 0 击键录制`）。只有你主动点击 **记住此绕法（Remember this workaround）** 才会将 ≤ 40 字窗口级绕法写入工作区本地 `.linger-cua-hints.json`（每个工作区上限 50 条；点 **不记住** 则立即丢弃），并可随时前往 **Settings › 电脑 › 电脑操作** 展开 **管理已记住的绕法（Manage remembered workarounds）** 查看复用次数、单条删除或 **全部清空**。内置**失败关闭硬隐私熔断**——遇到密码管理器/钥匙串/加密货币钱包、无痕窗、密码框、OTP/2FA/网银结账、常见密钥正则、隐私护盾排除项、锁屏或飞行模式一律立即熔断丢弃且前端零渲染。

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

### 2. 四层透明路由与浏览器免安装远程控制台（`/remote`）

- **四层自动择优路由**：**1. LAN Direct（同 Wi-Fi 直连）→ 2. Tailscale Direct（P2P WireGuard）→ 3. Virtual LAN Direct（自动发现 EasyTier / ZeroTier / WireGuard / NetBird / Nebula 虚拟局域网及主机手动配置的最多 8 个地址）→ 4. Blind E2EE Relay（`Noise_XK` 端到端加密盲中继，仅在启用时使用）**。中继节点仅在内存中转发不透明二进制密文帧（上限 `70,000 B`），支持 Ed25519 静态公钥与 TLS SPKI 双重锁定，可在 **Settings › System › Network activity** 实时审计近 15 分钟的中继收发字节。
- **浏览器免安装远程访问（`/remote`）**：在任意现代桌面或手机浏览器打开 `https://<your-web-origin>/remote`（按需懒加载，不增加主应用首屏体积），粘贴桌面端 **Pair / Refresh QR** 生成的 `lingerx://pair?d=...`（兼容 `linger://pair?d=...`）链接，选择路由偏好（`Auto` / `Tailscale / Virtual LAN only` / `Skip Tailscale / Virtual LAN` / `Relay` / `LAN`）后点击 **Connect Encrypted**：
  - 浏览器仅在**易失性内存**中生成临时 X25519 密钥对并发起 `Noise_XK` 握手；
  - 双方核对绑定握手哈希的 **6 位确认码**，在桌面端 **Paired mobile devices** 中点击 **Approve** 后即解锁实时加密工作区（顶部显示 `End-to-End Encrypted · Noise_XK` 与路由角标），可直接浏览 Rooms、收发加密消息与审批 **Needs You** 待办；
  - 点击 **Disconnect & Wipe Keys** 立即销毁浏览器内存私钥，在桌面端点击 **Revoke** 会瞬间断开所有活跃中继连接。

### 内网网页访问通道（Intranet Web Access，默认关闭）

在 **Settings › Companion**（`/t/:tenantId/settings/companion`）中新增默认关闭的 **内网网页访问通道（Intranet web access）** 卡片，方便你离开局域网时通过**本人已配对的手机**经加密通道打开家里或办公局域网中其他设备上的网页（例如路由器管理页、NAS 管理页或局域网开发预览页）：

- **本机独占控制与默认关闭**：出于安全考虑，开关与额外放行地址清单**仅支持在电脑本机桌面端修改**（手机端与远程网页呈只读提示，且语音操控无法触发移除放行项）；默认处于 **默认已关闭** 状态。
- **默认网页端口与自定义放行上限**：开启后默认放行常见局域网网页端口 **`80`、`443`、`3000`、`5173` 与 `8000–9999`**，并可在 **额外放行地址** 中手动添加最多 **32** 个局域网目标（如 `nas.local:8443`）。
- **严格隔离高危端口、本机服务与公网地址**：始终硬拦截本机自身服务、公网地址、广播与特殊保留网段，以及远程登录、共享文件、数据库与容器管理等高危端口（**`22`、`23`、`135`、`139`、`445`、`3306`、`3389`、`5432`、`6379`、`2375`、`2376`、`27017`**），无法加入放行清单。
- **飞行模式硬阻断与全程网络审计**：开启 **Air-Gapped Mode** 时立即阻断所有内网网页连接；每次成功或被拒绝的连接请求均实时记录在 **Settings › System › Network activity** 中可供核对。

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

桌面端前往 **Settings › Computers › 当前电脑 › System › Organize local files**，选择一个临时文件夹后先预览移动计划。可按组修改子目录和重命名规则、排除文件、保存规则并确认系统对话框。重新打开同一文件夹可以查看批次、继续中断的移动或撤销已完成的批次。每个文件在移动前会再次核验（内置目录句柄隔离、并发互斥锁、按操作系统语义处理大小写与 Unicode NFC 冲突折叠，并在崩溃恢复或撤销前比对 SHA-256 指纹），遇到内容变化、目标已被占用或不受支持的文件系统时会安全跳过或失败关闭并保留其余结果。初始范围是一层目录、最多 100 个普通文件和 512 MiB，建议先关闭其他编辑器。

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

> [!NOTE]
> **关于纯声明式蓝图规范 `LingerPack v1`**：仓库 TeamHub 后端现已合入纯声明式、零脚本执行的 `lingerpack/v1`（`.lingerpack.json`）Schema、两阶段零密钥/本机路径脱敏扫描与幂等导入核心包，但目前**尚未接入 Web 界面、HTTP 路由或 CLI**；当前日常助手分享与换机迁移请继续使用上述 `.linger-agent.zip` 与 `.linger-backup.enc`。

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

在 **Settings › About** 点击 **Evolution Atlas**、从托盘菜单打开，或直接访问 `/t/:tenantId/evolution`，即可查看 **LingerX Evolution Atlas** 轨道演进星图（现已同步至 **`v0.17.0`**）：

- 以 5 个演进纪元（`Genesis / Silicon / Airlock / Craft / Horizon`）与 6 条能力谱系（`Sovereignty / Craft / Orchestration / Workbench / Knowledge / Horizon`，支持数字键 `1`–`6` 快捷聚焦）直观呈现 LingerX 从分叉起点至今的全部真实里程碑，并严格区分已发布版本（`released`）、当前 `main` 已合入（`on_main`）与开发中方向（`horizon`）。
- 点击任意节点可查看关联演进脉络，并可直接点击按钮跳转到对应真实功能页面或实验室设置。
- **次版本演示视频影院（Release Film Theater）与 R2 按需代理网关**：演进主轴刻度与版本详情抽屉现已完整上线 **`v0.1.0` 至 `v0.17.0` 共 17 个次版本**正式演示影片元数据、封面与 SHA-256 校验（默认聚焦最新 **`v0.17.0`** 里程碑节点，绝不借用旧版本影片），点击即可在影院弹窗中观看。在桌面端，影片由本机服务内置的 **R2 按需代理网关**（仅绑定 `127.0.0.1`，单影片上限 64 MiB，强化同源 HTTPS 校验、重定向次数上限、代理/拨号防空 Host 守卫与逐跳飞行模式检查，支持环境变量 `LINGERX_ATLAS_VIDEO_BASE_URL` 覆盖源址）按需拉取并持久缓存到本地以供离线回放；清理本地缓存后即使后续状态刷新失败也会保留清理结果快照，每次按需拉取均会记入 **Network Activity**，开启 **Air-Gapped Mode** 时仅播放已缓存影片、未缓存影片保持零出站阻断。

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
- **日常模式严格隔离（全部 7 项 `allowInSimpleMode: false`）**：在日常模式（Everyday Mode）下，全部 **7 项** Labs 实验开关均被严格隔离隐藏（不出现在导航栏、全局搜索、`⌘J` 快速跳转与聊天区）；直接访问对应 Labs 路由链接（含 `/library/pinned-cards`、`/studio`、`/briefing`、`/radio`、`/library/life-alchemy`）会触发路由门禁并提示切回工程模式或开启对应开关。

当前 `main` 分支包含的全部 **7 项 Labs 开关**（均已按源码精确核验，全部仅工程模式生效）：

| 功能 ID                  | 名称                                              | 阶段       | 支持平台              | 路由（如有）                       | 说明                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------- | ---------- | --------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `living-ui`              | **Sidebar layout compare**                        | Preview    | Web, Desktop          | —                                  | 在房间列表顶部对比切换两套本地 Agent 侧栏布局（支持 Option/Alt 预览）；关闭后恢复默认分组（仅工程模式）                                                                       |
| `life-alchemy`           | **Monthly receipts & Sunday Zine**                | Preview    | Web, Desktop          | `/library/life-alchemy`            | 在 Library 与 Wiki 中启用月度打孔票根、慢回放、14 天潜流笔记与周日折页小志（仅工程模式）                                                                                      |
| `tear-off-pinned-cards`  | **Commute briefing tear-off & Pinned live cards** | Preview    | Web, Desktop, Android | `/library/pinned-cards`            | 将聊天消息撕下为通勤简报卡片，或将实时 HTML 小组件钉选到 Library 卡片墙（桌面托盘同步提供 Pinned Cards Wall；路由受 Labs 严格门禁，仅工程模式）                               |
| `live-studio`            | **Live Studio & Supervisor Whip**                 | Preview    | Web, Desktop          | `/studio`（含 `#canvas`/`#tower`） | **仅工程模式**：集成 **2D 微缩工作室**、**2D Ops Canvas（实时交接连线、项目上下文结界、冲突雷达与 `.canvas` 导出）** 与 **3D Agent 大厦（`⌘⇧O` 切换，含口袋合奏音乐盒剧场）** |
| `local-jury`             | **Local Jury (`/jury`)**                          | Preview    | Web, Desktop, Android | —                                  | 在聊天输入框通过 `/jury` 或 Privacy Shield 启动多角色本地合议庭（对应 CLI `teamhub jury`，仅工程模式）；关闭后保留历史裁决卡片                                                |
| `voice-companion-bot-fm` | **Soundscape & World Radio (Bot FM)**             | Preview    | Web, Desktop, Android | `/briefing`、`/radio`              | **仅工程模式**：实时 3D 地球 **World Radio** 远方电波与短波调频、Bot FM 音频条、离线每日通勤播客简报与私密实时会议教练侧栏；关闭立即停止播放                                  |
| `instant-replay`         | **Instant Replay diagnostics**                    | Diagnostic | Web, Desktop, Android | —                                  | 在自己发送的消息下显示内部重连去重回放控制项，用于移动端消息投递排障（仅工程模式）                                                                                            |

### 声景与远方电波WorldRadio

启用 Labs 开关 **`voice-companion-bot-fm`（Soundscape & World Radio (Bot FM)，默认关闭，仅工程模式）** 后，即可在 Web、Desktop（`/t/:tenantId/radio` 或按 `⌘J` 搜 `World Radio` / `远方电波`）与 Android（**More › 世界电台**）体验完整的声景、全球电台与 Bot FM 协同工作台：

- **3D 正射地球微休息舞台（Break Stage）**：内置 `Nocturne Brass`、`Dotscape Glass`、`Porcelain Ink` 三套主题、离线计算的太阳晨昏线与城市当地时间、短波游标调频表盘、收藏与探索护照统计、旅行明信片高分 PNG 导出（横/竖版，按 Unicode 字素安全截断文本并在关闭弹窗时保活下载）、可按需开启的实时本地天气（默认关闭，开启后请求 Open-Meteo），以及休息倒计时与 **Call me back when Agent finishes**（当运行中的助手完成或需要审批时自动横幅召回房间）；桌面 HUD 现按整分钟边界准时刷新，短电台流也会提前订阅 ICY 曲目标题防丢歌名。
- **离线电台目录、BYO 歌单与 0 B 本地环境音**：内置来自 `radio-browser.info`（Public Domain）的离线压缩电台快照（`catalog.v1.json.gz`）及 24 国 HTTPS 种子台；支持按地区锁定、语言过滤（默认 `Skip known` 跳过熟语避免分心 / `Learn` 学习白名单 / `All`）与自动定时漫游；支持粘贴 M3U / OPML 导入自定义 HTTPS 电台。处于离线或 **Air-Gapped Mode** 时自动切换为纯端侧合成环境音（`Local Ambient · 0 B`）。
- **与 Agent / Bot FM 协同、自然语言调台与端侧 15 秒听译**：与 Bot FM 共享音频焦点仲裁（独占语音通话时自动暂停），Agent 触发状态耳标（Status earcons）或轻声播报（Agent whispers）时自动平滑压低电台背景音量（Ducking）；在舞台内按 `/` 可输入自然语言调台（如 `3am Tokyo jazz, no English`）；在桌面端连接 Local Computer 并安装本地 Whisper 模型后，可点击 **Understand last 15s** 仅在本地对最近 15 秒电台语音做端侧转录与本地热模型翻译（标注 `On-device ASR · ↑ 0 B`，零音频上传云端）。
- **网络流量透明与快捷操控**：播放器常驻透明徽章（`↓ {kbps} kbps · ↑ 0 B` 或 `Local · 0 B`），所有电台下行流量与离线拦截均实时上报至 **Settings › System › Network activity**；桌面端同步解锁托盘 **World Radio** 子菜单与条件全局热键（`⌘⌥⇧R` 漫游下一台、`⌘⌥⇧P` 播放/暂停）。
- **Android 端特性**：**More › 世界电台** 完整支持 3 套地球仪主题、严格仅 HTTPS 加密流、端侧 AudioTrack 粉红噪声环境音（0 B）、离线自然语言调频、地区锁定/语言白名单、休息与漫游定时、自定义 HTTPS/M3U 导入以及 Schema v2.0 偏好 JSON 导出/导入。

> [!CAUTION]
> **Labs 功能均处于实验预览或内部诊断阶段**，交互形态与数据结构可能随版本演进调整；日常核心工作流不依赖任何 Labs 开关。

## 企业内网安全AI工作台

面向需要内网离线部署、统一身份认证、防泄密策略锁与合规审计证明的组织，LingerX 内置完整的 **Enterprise On-Premises Team Edition** 控制台（架构选型、部署清单与容灾演练详见 [docs/enterprise-onprem-runbook.md](../enterprise-onprem-runbook.md)）：

- **按需懒加载控制台与角色门禁**：个人部署下完全零开销隐藏；仅当 TeamHub 启用企业模式且当前账号具备 **Owner / Admin / Security Admin / Auditor** 角色时，设置页才会显示 **Organization › Enterprise**（`/t/:tenantId/settings/enterprise`）。其中 **Auditor** 角色拥有全部治理配置的只读视图与完整审计核验/导出权限，普通 **Member** 无法进入管理台。
- **六大治理标签页**：
  1. **License & Overview（离线 Ed25519 许可证）**：支持拖放 `.lingerx-license` 文件或粘贴 `lingerx.license/v1` JSON 信封完全离线激活与热生效（零互联网访问），展示版本（`Community / Team / Enterprise / Airgap Enterprise`）、已占席位与推理节点配额、宽限期与系统时钟回拨告警；许可证到期后自动进入安全只读模式，历史查阅、策略锁、合规审计导出与离线续期永久可用。
  2. **SSO & Members（OIDC 单点登录与 RBAC）**：登录页动态展示企业 OIDC PKCE 登录按钮（内置 `Keycloak`、`Okta`、`Azure AD / Entra ID`、`Feishu / Lark`、`WeCom`、`Authing` 与自定义 OIDC 预设，支持内网离线 **Static JWKS JSON** 验签、强制 SSO-only、首次登录 JIT 建号与组到角色映射）；支持 5 级 RBAC、一次性邀请链接以及一键 **Offboard** 离职回收席位并立即吊销该成员的全部浏览器会话与共享推理池令牌。
  3. **Security Policy Lock（策略底线锁与组织 RE2 脱敏）**：支持一键应用 **Strict Airgap Preset**；集中锁定出站网络边界（`Strict Airgap` 零互联网出站 / `LAN + Allowlist` 域名与 CIDR 白名单 / `Unrestricted`）、强制成员端 **Privacy Airlock** 最低防护等级（`Off / Permissive / Standard / Strict`，成员只能调强绝不能弱化）与禁止云端强行放行、下发不可删除的组织术语表与线性时间 Go **RE2 自定义敏感正则脱敏规则**（自带实时验证器，禁用回溯与前后瞻以防 ReDoS），并统一管控 MCP 白名单、允许的模型来源（`Any / Local & Shared Pool only / Shared Inference Pool only`）、外连应用/通道/联网搜索/本地 Vault 挂载、最大会话时长（在会话续期与多租户登录时均严格生效）与审计保留天数。
  4. **Compliance Audit（防篡改 SHA-256 审计账本）**：只追加 SHA-256 哈希链记录全量治理与推理事件，一键校验哈希链完整性并输出合规裁决（`ZERO_EXFILTRATION_VERIFIED` / `CONTROLLED_EGRESS_COMPLIANT` / `CHAIN_INTEGRITY_VIOLATION`），支持按分类/结果/网络边界筛选，一键导出 **JSON / CSV / Signed HTML** 报告并复制 `lingerx-license-tool verify-audit` 离线验真命令。
  5. **Inference Pool（内网共享推理池）**：登记并健康巡检局域网私有 GPU / Apple Silicon 推理节点（`oMLX`、`Ollama`、`vLLM`、`SGLang / PolyStrata`、`OpenAI Compatible`、`Custom`），配置路由权重、并发上限与自动故障切换，按组织 / 角色 / 成员三层配置日/月 Token 与请求配额，并签发带模型范围与有效期的 `lxpool_` OpenAI 兼容访问令牌。
  6. **Team Bots（团队机器人，`?tab=team-bots`）**：原个人设置中的团队机器人管理已收归企业控制台统一治理（旧 `/t/:tenantId/settings/team-bots` 书签自动跳转至此页签）。
