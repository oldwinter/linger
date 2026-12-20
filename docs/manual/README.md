# LingerX 用户使用手册

欢迎使用 **LingerX**（[`oldwinter/linger`](https://github.com/oldwinter/linger)）用户使用手册。LingerX 是基于 Linger 演进的个人智能体工作台，在保留本地优先、隐私可控、端侧推理核心能力的基础上，提供了双界面模式、桌面灵动岛 HUD、统一快捷面板、Privacy Airlock 隐私气闸、实时网络流量监控、Herdr Core 集成终端、跨设备协同与 Android 伴侣端等特性。

本手册全部内容严格基于当前 `main` 分支真实源码核验编写；处于 **Labs（实验性功能）** 开关下或仅在特定平台可用的特性均已在正文中明确标注。

## 手册目录

| 章节 | 文件                                                                  | 核心内容                                                                                                                                                                   |
| ---- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01   | [安装与首次上手](./01-quickstart.md)                                  | macOS / Windows / Linux / Android 统一单包获取与 3+1 热更新、原生 Swift iOS 源码编译、Android 离线端侧对话与 15 秒配对引导                                                 |
| 02   | [界面导览、极简模式与专家模式](./02-interface-and-modes.md)           | 极简/专家双模式、实况天色微光、平静状态点与来源芯片、默认 Steer 与 `⌘↵` 排队、Live Center 失败忽略、灵动岛 HUD、Point & Chat 与 macOS 浮动卡堆                             |
| 03   | [AnotherMe、多助手管理与日常协作](./03-anotherme-and-assistants.md)   | AnotherMe、群聊侧聊与 `@everyone`、Dream 策展透明、Skills Hub、Personal Pulse、安静巡检胶囊、三级连接器审批、Work Items 生命周期、本地承诺审查与表格批处理                 |
| 04   | [本地模型、隐私保护与网络流量透明](./04-local-models-and-privacy.md)  | 本地模型（PolyStrata / oMLX / llama.cpp）、3+1 统一引擎热切换、冷房间前缀预热、云端零排队直通与并发上限、多 Bot 重启恢复、Privacy Airlock 与来源 Favicon 隐私控制          |
| 05   | [集成终端、跨设备协同与进阶能力](./05-terminal-and-power-features.md) | Herdr Core 终端与 Worktree、Open Kitchen 交接备注、Android 端侧模型与 Phone Pi、原生 Swift iOS、Slack/飞书等 6 大通道、Evolution Atlas 视频影院、Companion 与 Core Modules |
| 06   | [CLI 工具、日志诊断与常见问题排查](./06-cli-and-troubleshooting.md)   | `linger-computer` / `teamhub`（含 `side-chat` 与 `apps cancel-confirmation`）/`linger` / 企业运维 CLI、日志与脱敏诊断包、并发/多 Bot 恢复与全通道故障排查                  |
| 07   | [外部个人 IM 通道](./07-messaging-channels.md)                        | Telegram、Discord、飞书/Lark、Slack、钉钉、Matrix、Mattermost 的纯出站配置、六位配对码、决策卡、Air-Gapped Mode 与自托管 SSRF 安全建议                                     |
| 维护 | [文档持续自动维护规范](./MAINTENANCE.md)                              | 事实核验铁律、上游低冲突规则、基于 `.sync-state.json` 的增量更新流程与自检命令                                                                                             |

## 新手 5 分钟上手路径

如果你是第一次接触 LingerX，建议按以下顺序完成首聊体验：

1. **选择安装包**：前往 [安装与首次上手 · 下载与安装方式](./01-quickstart.md#下载与安装方式)，直接下载对应平台的**统一全功能单包**（macOS `.dmg`、Windows `setup.exe` / `portable.zip`、Linux `.tar.gz` 或 Android `.apk`，无需额外寻找扩展包）。
2. **完成首次引导**：启动后进入 **Set Up LingerX** 引导，选择模型来源（本地模型 / Model API Key / 订阅制 CLI），设置昵称并授权系统权限（通知、文件夹、自动化等），见 [首次引导与环境检查](./01-quickstart.md#首次引导与环境检查)。
3. **在极简模式完成首次对话**：新账号默认进入 **极简模式（Simple Mode）**，直接与 **Another Me** 开始对话，或点击输入框旁的示例提示整理会议纪要、发起附件处理，见 [极简模式首聊体验](./01-quickstart.md#极简模式首聊体验)。
4. **按需开启快捷入口**：在桌面端记住两个全局热键——`⌘⌥Space` / `Ctrl+Alt+Space` 打开统一 **Quick Panel**（随时提问/派发/记笔记），`⌘⌥⇧N` / `Ctrl+Alt+Shift+N` 一键记入当日 **Pocket Note**，见 [桌面系统能力与快捷小窗](./02-interface-and-modes.md#桌面系统能力与快捷小窗)。

## 进阶工作台路径

当你开始同时调度多个助手、运行本地大模型或跨设备协作时，推荐按以下路线深入了解：

1. **切换专家模式与定制布局**：体验预览或切换为 **专家模式（Expert Mode）**，自定义左侧导航栏、消息分区与筛选排序，熟悉 **Live Center（Action Center）** 与右侧多标签工作台（最多 6 个并行标签），见 [界面导览、极简模式与专家模式](./02-interface-and-modes.md)。
2. **组建专职助手与自动化**：从 21 套内置场景模板创建专职 Agent，为 AnotherMe 审核主动规则与授权（My Rules），并通过全局 **Automations** 页面管理定时任务、事件监听与 PR 监控，见 [AnotherMe、多助手管理与日常协作](./03-anotherme-and-assistants.md)。
3. **精细掌控本地算力与隐私边界**：在 **Settings › Models** 与 **Background models** 配置本地模型与省流预设，在 **System** 面板观察显存/带宽/推理流水线，并启用 **Privacy Airlock** 与 **Network Activity** 透明审计，见 [本地模型、隐私保护与网络流量透明](./04-local-models-and-privacy.md)。
4. **启用集成终端与跨设备协同**：接入 **Herdr Core（`hc`）** 实时终端与 Git Worktree 审查，开启 **Multi-Device Hub**（LAN / Tailscale）与 **Compute Mesh**，配对 **Android 伴侣 App** 或探索 **Labs** 实验特性，见 [集成终端、跨设备协同与进阶能力](./05-terminal-and-power-features.md)。

## 常见场景速查表

| 我想做什么                                     | 对应功能入口                                                          | 参考章节                                                                                                              |
| ---------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 下载安装各平台全功能单包与移动端               | GitHub Releases（统一单包 `vX.Y.Z` 10 个核心产物）                    | [01 · 下载与安装方式](./01-quickstart.md#下载与安装方式)                                                              |
| 与上游 Linger 并行共存、互不干扰               | 独立目录 `~/.lingerx`、`<appData>/LingerX`、`LingerX.app`             | [01 · 并行隔离与安装路径](./01-quickstart.md#并行隔离与安装路径)                                                      |
| 在极简模式与专家模式间切换                     | **Settings › General** 或托盘菜单 **Simple Mode / Expert Mode**       | [02 · 极简模式与专家模式](./02-interface-and-modes.md#极简模式与专家模式)                                             |
| 随时跨应用向 Another Me 提问、速记或指向对话   | 全局快捷键 `⌘⌥Space` / `⌘⌥⇧N` / `⌘⌥⇧Space`（Win/Linux 用 `Ctrl+Alt`） | [02 · 桌面系统能力与快捷小窗](./02-interface-and-modes.md#桌面系统能力与快捷小窗)                                     |
| 在桌面顶部实时监控任务与一键审批               | 托盘开启 **Dynamic Island HUD**                                       | [02 · 桌面灵动岛HUD](./02-interface-and-modes.md#桌面灵动岛hud)                                                       |
| 教 Another Me 哪些事立即提醒、哪些静默         | **Settings › My Rules** 与影子规则审核                                | [03 · 主动规则与夜间自学习](./03-anotherme-and-assistants.md#主动规则与夜间自学习)                                    |
| 零拷贝挂载 Obsidian Vault 或本地 Markdown 目录 | **Settings › Knowledge Vaults** 或 `linger vault mount`               | [03 · 本地知识库与ObsidianVault零拷贝挂载](./03-anotherme-and-assistants.md#本地知识库与obsidianvault零拷贝挂载)      |
| 管理内置/本机 Skill 并一键导入本地 `SKILL.md`  | **Settings › Skills**（`/settings/skills`）与助手右侧栏 **Skills**    | [03 · SkillsHub与本地Skill一键导入](./03-anotherme-and-assistants.md#skillshub与本地skill一键导入)                    |
| 批量管理跨房间的定时任务与 PR 监听             | 左侧主导航 **Automations**（`/t/:tenantId/automations`）              | [03 · 自动化Automations](./03-anotherme-and-assistants.md#自动化automations旧称routines)                              |
| 切换 Hugging Face / ModelScope 下载本地模型    | **Settings › Models** 下载源选择器                                    | [04 · 本地模型与模型库](./04-local-models-and-privacy.md#本地模型与模型库)                                            |
| 一键体检本地模型瓶颈并可 48h 核验回滚          | **Settings › Models** 顶部体检条 / Live Center / Android Live Ops     | [04 · 本地模型主动体检与一键回滚调优](./04-local-models-and-privacy.md#本地模型主动体检与一键回滚调优)                |
| 防止 API Key 或私密信息发往云端模型            | **Settings › Privacy Airlock** 与聊天框 **Privacy Shield**            | [04 · PrivacyAirlock隐私气闸](./04-local-models-and-privacy.md#privacyairlock隐私气闸)                                |
| 一键开启纯本地飞行模式（0 B 离机）             | 状态栏 **Air-Gapped** 胶囊 / `⌘K` / 托盘 / `linger airgap on`         | [04 · 纯本地飞行模式AirGappedMode](./04-local-models-and-privacy.md#纯本地飞行模式airgappedmode)                      |
| 查看流量、控制来源图标隐私与动作回执可见度     | **Settings › System**（`?tab=network`）与托盘 **Privacy & Network**   | [04 · 网络流量实时可视化与审计](./04-local-models-and-privacy.md#网络流量实时可视化与审计)                            |
| 在聊天旁打开交互式终端与 Git Diff 审查         | 右侧栏 **Terminals**（Herdr Core）                                    | [05 · HerdrCore集成终端与工作树审查](./05-terminal-and-power-features.md#herdrcore集成终端与工作树审查)               |
| 在隔离浏览器中查看助手操作、人工接管并附备注   | 房间运行区 **Open Kitchen**                                           | [05 · Open Kitchen 浏览器协作与人工接管](./05-terminal-and-power-features.md#open-kitchen-浏览器协作与人工接管)       |
| 手机端离线跑本地大模型或了解原生 Swift iOS     | Android 连接页 / **More › 本机端侧模型**；iOS 源码 `mobile/ios/`      | [05 · Android 原生端侧模型与手机 Pi 助手](./05-terminal-and-power-features.md#android-原生端侧模型与手机-pi-助手)     |
| 接入 Slack、飞书、微信、iMessage 等外部通道    | **Settings › Channels**（`/settings/channels`）                       | [05 · 跨设备协同与外部通道](./05-terminal-and-power-features.md#跨设备协同与外部通道)                                 |
| 零知识 E2EE 同步、浏览器 `/remote` 与公开花园  | **Settings › Companion**（`/settings/companion`）与 `/remote`         | [05 · LingerXCompanion零知识同步与远程接入](./05-terminal-and-power-features.md#lingerxcompanion零知识同步与远程接入) |
| 用 Obsidian 打开本地可读镜像或时光机一键回滚   | **Settings › Local Mirror & Recovery**（`/settings/recovery`）        | [05 · 本地可读镜像与时光机回滚](./05-terminal-and-power-features.md#本地可读镜像与时光机回滚)                         |
| 浏览演进星图并按需播放次版本演示影片           | **Settings › About › Evolution Atlas**（`/evolution`）                | [05 · EvolutionAtlas进化星图](./05-terminal-and-power-features.md#evolutionatlas进化星图)                             |
| 迁移整个工作区或打包分享单个 Agent             | **Settings › Data & Migration**（支持 3 轮沙盒试用）                  | [05 · 智能体导出导入与整机迁移](./05-terminal-and-power-features.md#智能体导出导入与整机迁移)                         |
| 关闭不需要的成熟功能释放后台窗口与热键         | **Settings › Core Modules**（`/settings/modules`）                    | [05 · 核心模块生命周期开关CoreModules](./05-terminal-and-power-features.md#核心模块生命周期开关coremodules)           |
| 试用实验性功能（World Radio、Live Studio 等）  | **Settings › Experimental features（Labs）**                          | [05 · 实验性功能开关Labs](./05-terminal-and-power-features.md#实验性功能开关labs)                                     |
| 配置企业 OIDC SSO、策略锁、审计账本与推理池    | **Settings › Organization › Enterprise**（仅企业模式管理员/审计员）   | [05 · 企业内网安全AI工作台](./05-terminal-and-power-features.md#企业内网安全ai工作台)                                 |
| 在终端检索 Obsidian Vault 或一键导出诊断包     | `linger` / `linger-computer doctor` / 托盘 **Save Diagnostics…**      | [06 · CLI工具与日志诊断](./06-cli-and-troubleshooting.md)                                                             |

## 文档持续自动维护

本手册配备了机器可读的同步追踪锚点 [`.sync-state.json`](./.sync-state.json) 与规范文档 [MAINTENANCE.md](./MAINTENANCE.md)。当 `oldwinter/linger` 的 `main` 分支合入新的用户可见变更时，维护者或自动化文档维护流程可通过比对 `last_synced_commit..HEAD` 与各章的 `watch_paths`，精准定位受影响的章节、核验最新源码并同步更新文档与追踪状态。

> [!NOTE]
> 如果你在寻找面向开发者或运维人员的底层架构与部署文档（如 Docker Compose 自托管、企业私有化部署运维手册、本地推理底层原理、上游同步流程等），请参阅仓库文档总索引 [docs/README.md](../README.md)。
