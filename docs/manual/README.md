# LingerX 用户使用手册

欢迎使用 **LingerX**（[`oldwinter/linger`](https://github.com/oldwinter/linger)）用户使用手册。LingerX 是基于 Linger 演进的个人智能体工作台，在保留本地优先、隐私可控、端侧推理核心能力的基础上，提供了双界面模式、桌面灵动岛 HUD、统一快捷面板、Privacy Airlock 隐私气闸、实时网络流量监控、Herdr Core 集成终端、跨设备协同与 Android 伴侣端等特性。

本手册全部内容严格基于当前 `main` 分支真实源码核验编写；处于 **Labs（实验性功能）** 开关下或仅在特定平台可用的特性均已在正文中明确标注。

## 手册目录

| 章节 | 文件                                                                  | 核心内容                                                                                                                                                                    |
| ---- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01   | [安装与首次上手](./01-quickstart.md)                                  | macOS / Windows / Linux / Android 统一单包获取、冷启动与磁盘耗尽独立恢复界面、断点续传更新与 3+1 热更新、原生 Swift iOS 源码编译、Android 离线端侧对话与以 Bot 为中心的引导 |
| 02   | [界面导览、极简模式与专家模式](./02-interface-and-modes.md)           | 日常/工程双模式对称热切换、实时中心原地交互浮层、状态分组侧栏、临时对话、回复遥测与单条朗读、区块引用/表格复制/Glance 缩放、思考强度胶囊、9 款运行时图标与防休眠守卫        |
| 03   | [AnotherMe、多助手管理与日常协作](./03-anotherme-and-assistants.md)   | AnotherMe、共享 MCP/Skills 与通用命令行工具/DeepSeek 扩展、直聊背景资料卡与技能版本恢复、安全清理、群聊暂扣与分享审查、多 Agent 验证汇总与常见 GitHub/Git 审批分级          |
| 04   | [本地模型、隐私保护与网络流量透明](./04-local-models-and-privacy.md)  | 全模态本地模型（含 PP-OCRv6 与语音引擎）、自定义仓库/目录模型、低内存网关模式与 7 协议统一网关、后台模型控温、上下文环形表压缩、助手工作文件夹、隐私气闸暂停态与 TUN 代理   |
| 05   | [集成终端、跨设备协同与进阶能力](./05-terminal-and-power-features.md) | Herdr Core（7 引擎转录、Prompt 卡、Turn Diff、Aqua 修复与多文件引用托盘）、Chrome 标签分组与 CUA 接管暂停、Bot 中心移动端、信任网络本地态、Evolution Atlas v0.14.0 影院     |
| 06   | [CLI 工具、日志诊断与常见问题排查](./06-cli-and-troubleshooting.md)   | `linger-computer`（含 9 运行时 `dsh`）/ `teamhub`（含 `ocr` 与 `models custom`）/ `linger` CLI、冷启动与 PostgreSQL 磁盘耗尽排查、TUN Fake-IP 联网搜索与 8 秒停止重试排障   |
| 07   | [外部个人 IM 通道](./07-messaging-channels.md)                        | Telegram、Discord、飞书/Lark、Slack、钉钉、Matrix、Mattermost 的纯出站配置、六位配对码、决策卡、`/status` 与 `/stop` 快捷控单、飞行模式与 Another Me 旁聊树集成             |
| 维护 | [文档持续自动维护规范](./MAINTENANCE.md)                              | 事实核验铁律、上游低冲突规则、基于 `.sync-state.json` 的增量更新流程与自检命令                                                                                              |

## 新手 5 分钟上手路径

如果你是第一次接触 LingerX，建议按以下顺序完成首聊体验：

1. **选择安装包**：前往 [安装与首次上手 · 下载与安装方式](./01-quickstart.md#下载与安装方式)，直接下载对应平台的**统一全功能单包**（macOS `.dmg`、Windows `setup.exe` / `portable.zip`、Linux `.tar.gz` 或 Android `.apk`，无需额外寻找扩展包）。
2. **完成首次引导**：启动后进入 **Set Up LingerX** 引导，选择模型来源（本地模型 / Model API Key / 订阅制 CLI），设置昵称并授权系统权限（通知、文件夹、自动化等），见 [首次引导与环境检查](./01-quickstart.md#首次引导与环境检查)。
3. **在日常模式完成首次对话**：新账号默认进入 **日常模式（Everyday Mode，旧称极简模式）**，直接与 **Another Me** 开始对话，或点击输入框旁的示例提示整理会议纪要、发起附件处理，见 [极简模式首聊体验](./01-quickstart.md#极简模式首聊体验)。
4. **按需开启快捷入口**：在桌面端记住两个全局热键——`⌘⌥Space` / `Ctrl+Alt+Space` 打开统一 **Quick Panel**（随时提问/派发/记笔记），`⌘⌥⇧N` / `Ctrl+Alt+Shift+N` 一键记入当日 **Pocket Note**，见 [桌面系统能力与快捷小窗](./02-interface-and-modes.md#桌面系统能力与快捷小窗)。

## 进阶工作台路径

当你开始同时调度多个助手、运行本地大模型或跨设备协作时，推荐按以下路线深入了解：

1. **切换工程模式与定制布局**：随时无缝热切换至 **工程模式（Engineering Mode，旧称专家模式）**（不重启、不丢草稿），自定义左侧导航栏、消息分区与状态分组，熟悉 **Live Center（Action Center）原地交互浮层**、右侧多标签工作台（最多 6 个并行标签）与提问目录（`⌘⌥O`），见 [界面导览、极简模式与专家模式](./02-interface-and-modes.md)。
2. **组建专职助手与自动化**：从 21 套内置场景模板创建专职 Agent，为 AnotherMe 审核主动规则与授权（My Rules），并通过全局 **Automations** 页面管理定时任务、事件监听与 PR 监控，见 [AnotherMe、多助手管理与日常协作](./03-anotherme-and-assistants.md)。
3. **精细掌控本地算力与隐私边界**：在 **Settings › Models** 与 **Background models** 配置本地模型与省流预设，在 **System** 面板观察显存/带宽/推理流水线，并启用 **Privacy Airlock** 与 **Network Activity** 透明审计，见 [本地模型、隐私保护与网络流量透明](./04-local-models-and-privacy.md)。
4. **启用集成终端与跨设备协同**：接入 **Herdr Core（`hc`）** 实时终端与 Git Worktree 审查，开启 **Multi-Device Hub**（LAN / Tailscale）与 **Compute Mesh**，配对 **Android 伴侣 App** 或探索 **Labs** 实验特性，见 [集成终端、跨设备协同与进阶能力](./05-terminal-and-power-features.md)。

## 常见场景速查表

| 我想做什么                                     | 对应功能入口                                                                                       | 参考章节                                                                                                                  |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 下载安装各平台全功能单包与移动端               | GitHub Releases（统一单包 `vX.Y.Z` 10 个核心产物）                                                 | [01 · 下载与安装方式](./01-quickstart.md#下载与安装方式)                                                                  |
| 与上游 Linger 并行共存、互不干扰               | 独立目录 `~/.lingerx`、`<appData>/LingerX`、`LingerX.app`                                          | [01 · 并行隔离与安装路径](./01-quickstart.md#并行隔离与安装路径)                                                          |
| 在日常模式与工程模式间对称热切换               | **Settings › General（界面布局）**、账户菜单或托盘 **日常模式 / 工程模式**                         | [02 · 极简模式与专家模式](./02-interface-and-modes.md#极简模式与专家模式)                                                 |
| 发起不写入历史与记忆的临时对话                 | 新建对话菜单 / `⌘K` / `/t/:tenantId/temporary-chat`                                                | [02 · 房间顶栏、对话流与平静化信息呈现](./02-interface-and-modes.md#房间顶栏对话流与平静化信息呈现)                       |
| 随时跨应用向 Another Me 提问、速记或指向对话   | `⌘⌥Space` / `⌘⌥⇧N` / `⌘⌥⇧Space`；**Settings › 指哪问哪**（`/settings/point-chat`）                 | [02 · 桌面系统能力与快捷小窗](./02-interface-and-modes.md#桌面系统能力与快捷小窗)                                         |
| 在桌面顶部实时监控任务与一键审批               | 托盘开启 **Dynamic Island HUD**                                                                    | [02 · 桌面灵动岛HUD](./02-interface-and-modes.md#桌面灵动岛hud)                                                           |
| 教 Another Me 哪些事立即提醒、哪些静默         | **Settings › My Rules** 与影子规则审核                                                             | [03 · 主动规则与夜间自学习](./03-anotherme-and-assistants.md#主动规则与夜间自学习)                                        |
| 集中管理助手共用的命令行工具与 DeepSeek 扩展   | **Settings › 扩展 › 工具 › 通用命令行工具**（`/settings/tools/cli-tools`）与 `deepseek-extensions` | [03 · 工作区共享MCP与工具扩展中心](./03-anotherme-and-assistants.md#工作区共享mcp与工具扩展中心)                          |
| 配置工作区共享 MCP 与电脑/浏览器/搜索等工具    | **Settings › 扩展 › MCP**（`/settings/mcp`）与 **工具**（`/settings/tools/*`）                     | [03 · 工作区共享MCP与工具扩展中心](./03-anotherme-and-assistants.md#工作区共享mcp与工具扩展中心)                          |
| 零拷贝挂载 Obsidian Vault 或本地 Markdown 目录 | **Settings › 扩展 › 工具 › 本地知识库**（`/settings/tools/knowledge-vaults`）                      | [03 · 本地知识库与ObsidianVault零拷贝挂载](./03-anotherme-and-assistants.md#本地知识库与obsidianvault零拷贝挂载)          |
| 管理内置/本机 Skill 并一键导入本地 `SKILL.md`  | **Settings › 扩展 › Skills**（`/settings/skills`）与助手右侧栏 **Skills**                          | [03 · SkillsHub与本地Skill一键导入](./03-anotherme-and-assistants.md#skillshub与本地skill一键导入)                        |
| 批量管理、递归删文件夹与清空 Library 回收站    | **Library** 顶栏筛选/多选与 **回收站（Trash）**（8 秒撤销）                                        | [03 · Library批量管理与回收站](./03-anotherme-and-assistants.md#library批量管理与回收站)                                  |
| 批量管理跨房间的定时任务与 PR 监听             | 左侧主导航 **Automations**（`/t/:tenantId/automations`）                                           | [03 · 自动化Automations](./03-anotherme-and-assistants.md#自动化automations旧称routines)                                  |
| 按能力管理本地模型、离线 OCR、搬迁与硬件加速   | **Settings › Models**（8 类能力标签、PP-OCRv6、自定义仓库与硬件加速开关）                          | [04 · 本地模型与模型库](./04-local-models-and-privacy.md#本地模型与模型库)                                                |
| 启用低内存网关模式或对外开放 7 协议本地 API    | **Settings › 统一网关**（`/settings/gateway`，默认 `127.0.0.1:23333`）与三态托盘                   | [04 · 统一网关UnifiedGateway](./04-local-models-and-privacy.md#统一网关unifiedgateway)                                    |
| 从上下文用量环手动压缩对话或调节自动压缩阈值   | 聊天输入框模型旁上下文环形表（支持压缩的会话回复结束后）                                           | [04 · 上下文占用与运行态监控](./04-local-models-and-privacy.md#上下文占用与运行态监控)                                    |
| 一键体检本地模型瓶颈并可 48h 核验回滚          | **Settings › Models** 顶部体检条 / Live Center / Android Live Ops                                  | [04 · 本地模型主动体检与一键回滚调优](./04-local-models-and-privacy.md#本地模型主动体检与一键回滚调优)                    |
| 查看进程内存树、终端 PTY 与统一磁盘存储清理    | **Settings › System**（`?tab=resources` / `?tab=storage`）与顶栏健康胶囊                           | [04 · 上下文占用与运行态监控](./04-local-models-and-privacy.md#上下文占用与运行态监控)                                    |
| 开启开发者模式查看调用链 Trace、调试面板或 CDP | **Settings › General** 开发者模式卡片 / 消息菜单 **查看调用链**                                    | [04 · 开发者模式DeveloperMode](./04-local-models-and-privacy.md#开发者模式developermode)                                  |
| 防止 API Key 或私密信息发往云端模型            | **Settings › Privacy Airlock** 与聊天框 **Privacy Shield**                                         | [04 · PrivacyAirlock隐私气闸](./04-local-models-and-privacy.md#privacyairlock隐私气闸)                                    |
| 一键开启纯本地飞行模式（0 B 离机）             | 状态栏 **Air-Gapped** 胶囊 / `⌘K` / 托盘 / `linger airgap on`                                      | [04 · 纯本地飞行模式AirGappedMode](./04-local-models-and-privacy.md#纯本地飞行模式airgappedmode)                          |
| 查看流量、控制来源图标隐私与动作回执可见度     | **Settings › System**（`?tab=network`）与托盘 **Privacy & Network**                                | [04 · 网络流量实时可视化与审计](./04-local-models-and-privacy.md#网络流量实时可视化与审计)                                |
| 在聊天旁打开交互式终端与 Git Diff 审查         | 右侧栏 **Terminals**（Herdr Core）                                                                 | [05 · HerdrCore集成终端与工作树审查](./05-terminal-and-power-features.md#herdrcore集成终端与工作树审查)                   |
| 在隔离浏览器中查看助手操作、人工接管并附备注   | 房间运行区 **Open Kitchen**                                                                        | [05 · Open Kitchen 浏览器协作与人工接管](./05-terminal-and-power-features.md#open-kitchen-浏览器协作与人工接管)           |
| 手机端离线跑本地大模型或了解原生 Swift iOS     | Android 连接页 / **More › 本机端侧模型**；iOS 源码 `mobile/ios/`                                   | [05 · Android 原生端侧模型与手机 Pi 助手](./05-terminal-and-power-features.md#android-原生端侧模型与手机-pi-助手)         |
| 接入微信、飞书、钉钉、Matrix 等 9 大外部渠道   | **Settings › Channels**（接入后融入 **Another Me** 旁聊树）                                        | [05 · 跨设备协同与外部通道](./05-terminal-and-power-features.md#跨设备协同与外部通道) 与 [07](./07-messaging-channels.md) |
| 零知识 E2EE 同步、浏览器 `/remote` 与公开花园  | **Settings › Companion**（`/settings/companion`）与 `/remote`                                      | [05 · LingerXCompanion零知识同步与远程接入](./05-terminal-and-power-features.md#lingerxcompanion零知识同步与远程接入)     |
| 用 Obsidian 打开本地可读镜像或时光机一键回滚   | **Settings › Local Mirror & Recovery**（`/settings/recovery`）                                     | [05 · 本地可读镜像与时光机回滚](./05-terminal-and-power-features.md#本地可读镜像与时光机回滚)                             |
| 浏览演进星图（v0.14.0）并观看次版本演示影片    | **Settings › About › Evolution Atlas**（`/evolution`，含 `v0.1.0`–`v0.13.0` 影片）                 | [05 · EvolutionAtlas进化星图](./05-terminal-and-power-features.md#evolutionatlas进化星图)                                 |
| 迁移整个工作区或打包分享单个 Agent             | **Settings › Data & Migration**（支持 3 轮沙盒试用）                                               | [05 · 智能体导出导入与整机迁移](./05-terminal-and-power-features.md#智能体导出导入与整机迁移)                             |
| 关闭不需要的成熟功能释放后台窗口与热键         | **Settings › Core Modules**（`/settings/modules`）                                                 | [05 · 核心模块生命周期开关CoreModules](./05-terminal-and-power-features.md#核心模块生命周期开关coremodules)               |
| 试用实验性功能（World Radio、Live Studio 等）  | **Settings › Experimental features（Labs）**                                                       | [05 · 实验性功能开关Labs](./05-terminal-and-power-features.md#实验性功能开关labs)                                         |
| 配置企业 OIDC SSO、策略锁、审计账本与推理池    | **Settings › Organization › Enterprise**（仅企业模式管理员/审计员）                                | [05 · 企业内网安全AI工作台](./05-terminal-and-power-features.md#企业内网安全ai工作台)                                     |
| 在终端检索 Obsidian Vault 或一键导出诊断包     | `linger` / `linger-computer doctor` / 托盘 **Save Diagnostics…**                                   | [06 · CLI工具与日志诊断](./06-cli-and-troubleshooting.md)                                                                 |

## 文档持续自动维护

本手册配备了机器可读的同步追踪锚点 [`.sync-state.json`](./.sync-state.json) 与规范文档 [MAINTENANCE.md](./MAINTENANCE.md)。当 `oldwinter/linger` 的 `main` 分支合入新的用户可见变更时，维护者或自动化文档维护流程可通过比对 `last_synced_commit..HEAD` 与各章的 `watch_paths`，精准定位受影响的章节、核验最新源码并同步更新文档与追踪状态。

> [!NOTE]
> 如果你在寻找面向开发者或运维人员的底层架构与部署文档（如 Docker Compose 自托管、企业私有化部署运维手册、本地推理底层原理、上游同步流程等），请参阅仓库文档总索引 [docs/README.md](../README.md)。
