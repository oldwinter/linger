# 05 · 集成终端、跨设备协同与进阶能力

本章涵盖 LingerX 的高频进阶工作台能力，包括 **Herdr Core 集成终端与 Git Worktree 审查**、**多设备 LAN/Tailscale Hub 与 Compute Mesh 算力协同**、**Android 伴侣端与外部消息通道**、**智能体与工作区导入导出迁移**、**Evolution Atlas 演进星图**，以及 **Labs 实验性功能开关** 与企业私有化部署指引。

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

### Android 伴侣 App 与配对

LingerX Mobile（Android 原生 Jetpack Compose + 共享 Go 核心 `liblingercore.so`）涵盖 **Rooms、Live Ops、Work、Library、More** 五大标签页，支持在手机端查看实时运行轨迹、审批全部 12 类决策卡片、接入 Herdr 终端、浏览文档与 Wiki 知识图谱、管理 My Helpers、录制语音会议与离线记 Pocket Note。

**桌面端开启与配对流程**：

1. **桌面伴侣网关默认关闭（Opt-in）**：出于安全考虑，需先在桌面托盘点击 **Mobile Companion…**（或在 **Settings › Phones** `/t/:tenantId/settings/phones`）主动启用。
2. **扫码或 6 位 PIN 配对**：桌面端自动生成 ECDSA P-256 证书，并在配对二维码（`linger://pair?v=1&...&fp=...`）中嵌入证书的 **SHA-256 SPKI 指纹**；配对窗口有效 5 分钟，连续失败 5 次自动锁定（`PAIRING_LOCKED`）。
3. **安全通信与令牌管理**：Android 端每次 TLS 1.3 握手都会严格校验 SPKI 证书锁定；支持局域网 mDNS 自动发现、Tailscale/直连或官方/自托管 **Relay** 转发（Relay 仅转发加密流量，不保存产品数据）。已配对设备可在 **Settings › Phones** 或手机端随时轮换或撤销 `lmc_` 访问令牌。

### 外部消息通道（WeChat 与 macOS iMessage）

前往 **Settings › Channels**（`/t/:tenantId/settings/channels`），可将外部聊天通道桥接到 Another Me（每个通道在独立房间中与 Another Me 对话）：

- **WeChat**：通过扫码配对（必要时输入微信内验证码）将微信账号连接到 Another Me，支持随时重连或断开。
- **iMessage（仅 macOS 桌面端）**：
  - 为避免自发自收循环，**需要在该 Mac 的「信息」应用中登录一个专用的独立 Apple ID** 作为 Another Me 的收发账号。
  - 引导会自动下载校验 `imsg` 组件并提示授予 **Full Disk Access** 与 **控制「信息」应用（Automation）** 权限。
  - 支持扫码发验证码或手动添加白名单号码/邮箱（最多 10 个发件人，Another Me 仅读取白名单发来的消息）。

### Chrome 浏览器扩展与 Bean 语音硬件

- **Chrome 扩展（`apps/chrome-extension`）**：通过 `linger-computer` 内置的 Native Messaging Host 桥接你日常已登录的 Chrome 浏览器，让授权助手直接在你现有的浏览器会话中协作（无需重复登录）。可在 **Settings › Computers** 中连接与管理。
- **语音设置与 Bean 可穿戴麦克风**：前往 **Settings › Voice**（`/t/:tenantId/settings/voice`）配置本地 STT/TTS、会议录制与朗读语音（Read aloud）；支持连接 Linger 专用可穿戴麦克风 **Bean** 将实时语音流送至 Mobile App。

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

## EvolutionAtlas进化星图

在 **Settings › About** 点击 **Evolution Atlas**、从托盘菜单打开，或直接访问 `/t/:tenantId/evolution`，即可查看 **LingerX Evolution Atlas** 轨道演进星图：

- 以 5 个演进纪元（`Genesis / Silicon / Airlock / Craft / Horizon`）与 6 条能力谱系（`Sovereignty / Craft / Orchestration / Workbench / Knowledge / Horizon`，支持数字键 `1`–`6` 快捷聚焦）直观呈现 LingerX 从分叉起点至今的全部真实里程碑，并严格区分已发布版本（`released`）、当前 `main` 已合入（`on_main`）与开发中方向（`horizon`）。
- 点击任意节点可查看关联的 PR/提交因果脉络，并可直接点击按钮跳转到对应真实功能页面或实验室设置。

## 实验性功能开关Labs

前往 **Settings › Experimental features**（`/t/:tenantId/settings/labs`），可按需试用仍在打磨中的前沿特性。

**Labs 统一原则**：

- **全部默认关闭**，开启或关闭后**立即生效无需重启**；
- **关闭绝不删除你已创建的数据**；
- 顶部提供 **Disable all（一键全部关闭，支持撤销）**；
- **极简模式静默保护**：在 Simple Mode 下，即便开启了某项实验开关，聊天区与侧栏入口仍保持隐藏，直到切换至 Expert Mode（直接访问对应路由链接时可临时预览）。

当前 `main` 分支包含的全部 **7 项 Labs 开关**（均已按源码精确核验）：

| 功能 ID                  | 名称                                              | 阶段       | 支持平台              | 路由（如有）            | 说明                                                                                                               |
| ------------------------ | ------------------------------------------------- | ---------- | --------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `living-ui`              | **Sidebar layout compare**                        | Preview    | Web, Desktop          | —                       | 在房间列表顶部对比切换两套本地 Agent 侧栏布局（支持 Option/Alt 预览）；关闭后恢复默认按电脑分组                    |
| `life-alchemy`           | **Monthly receipts & Sunday Zine**                | Preview    | Web, Desktop          | `/library/life-alchemy` | 在 Library 与 Wiki 中启用月度打孔票根、慢回放、14 天潜流笔记与周日折页小志                                         |
| `tear-off-pinned-cards`  | **Commute briefing tear-off & Pinned live cards** | Preview    | Web, Desktop, Android | `/library/pinned-cards` | 将聊天消息撕下为通勤简报卡片，或将实时 HTML 小组件钉选到 Library 卡片墙（桌面托盘同步提供 Pinned Cards Wall）      |
| `live-studio`            | **Live Studio & Supervisor Whip**                 | Preview    | Web, Desktop          | `/studio`               | 2.5D 微型办公室工作区雷达、过夜延时回顾导出与交互式督促轻拍；开启后加入左侧导航与搜索                              |
| `local-jury`             | **Local Jury (`/jury`)**                          | Preview    | Web, Desktop, Android | —                       | 在聊天输入框通过 `/jury` 或 Privacy Shield 启动多角色本地合议庭（对应 CLI `teamhub jury`）；关闭后保留历史裁决卡片 |
| `voice-companion-bot-fm` | **Bot FM, Commute Briefing & Meeting Coach**      | Preview    | Web, Desktop, Android | `/briefing`             | 环境音 Bot FM 音频条、离线每日通勤播客简报与私密实时会议教练侧栏；关闭立即停止播放                                 |
| `instant-replay`         | **Instant Replay diagnostics**                    | Diagnostic | Web, Desktop, Android | —                       | 在自己发送的消息下显示内部重连去重回放控制项，用于移动端消息投递排障                                               |

> [!CAUTION]
> **Labs 功能均处于实验预览或内部诊断阶段**，交互形态与数据结构可能随版本演进调整；日常核心工作流不依赖任何 Labs 开关。

## 企业私有化部署指引

对于需要内网离线部署、统一身份认证与合规审计的组织，当前 `main` 分支已内置企业私有化部署基础能力：

- **标准 OIDC SSO 登录**与共享局域网推理池（Inference Pool）
- **防篡改 SHA-256 审计账本（Tamper-evident Audit Ledger）**、组织策略锁（Org Policy Lock）与基于 `netaddr` 的出站流量守卫（Egress Guard）
- **离线 Ed25519 许可证签发与离线校验工具**（`lingerx-license-tool`）

完整架构选型、部署清单与容灾演练请直接参阅专业运维手册 [docs/enterprise-onprem-runbook.md](../enterprise-onprem-runbook.md)。
