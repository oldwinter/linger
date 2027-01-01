# LingerX 用户使用手册

欢迎使用 **LingerX**（[`oldwinter/linger`](https://github.com/oldwinter/linger)）用户使用手册。LingerX 是基于 Linger 演进的个人智能体工作台，在保留本地优先、隐私可控、端侧推理核心能力的基础上，提供了双界面模式、桌面灵动岛 HUD、统一快捷面板、Privacy Airlock 隐私气闸、实时网络流量监控、Herdr Core 集成终端、跨设备协同与 Android 伴侣端等特性。

本手册全部内容严格基于当前 `main` 分支真实源码核验编写；处于 **Labs（实验性功能）** 开关下或仅在特定平台可用的特性均已在正文中明确标注。

## 手册目录

| 章节 | 文件                                                                  | 核心内容                                                                                                                                                                                    |
| ---- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01   | [安装与首次上手](./01-quickstart.md)                                  | 电影级交互官网与一行命令安装、全平台统一单包、退出暂存更新、独立网关内置运行时、冷启动与磁盘空间不足恢复、原生 Swift iOS 源码编译与 Android 端侧引擎就绪校验                                |
| 02   | [界面导览、极简模式与专家模式](./02-interface-and-modes.md)           | 3D 大厦 81 款音乐小人与画布 3D 角色检查器双向联动、跨应用全局离线听写与通话 5 秒倒计时、PDF 竖向连续滚动预览、设置导航精简、Another Me 静默首读与右上角到达卡片、目标电脑消歧与草稿保留     |
| 03   | [AnotherMe、多助手管理与日常协作](./03-anotherme-and-assistants.md)   | 工作项「软件工厂」看板视图、官方与自定义 GitHub 插件市场、会议工作区模板/系列/偏好全量对齐、中文内容自动简体化、Ops Canvas 结界与自动接力、MCP 基线漂移审核与 Library 回收站平权            |
| 04   | [本地模型、隐私保护与网络流量透明](./04-local-models-and-privacy.md)  | Apple 芯片 24 GB 内存工作集对齐与本地下载校验加固、本地生图安全底线、oMLX Wave 2、只读目录复用与 VLM 纯文字恢复、不完整 BYOK 拦截、严格隐私气闸跨通道加固与置顶出站熔断告警                 |
| 05   | [集成终端、跨设备协同与进阶能力](./05-terminal-and-power-features.md) | 桌面伴侣端「内网网页访问通道」、Android/iOS 可断点续传附件下载与来源透明标识、电脑操控界面顾问与阻断加固、Compute Mesh 局域网卸载、Evolution Atlas v0.17.0（17 部影片）与企业会话有效期策略 |
| 06   | [CLI 工具、日志诊断与常见问题排查](./06-cli-and-troubleshooting.md)   | `teamhub` CLI 会议模板/系列默认/偏好全量对齐（`meetings templates/series-defaults/preferences`）与 Library 回收站、`mflux` 安全底线/内网网页通道/出站熔断/压缩回退与暂存更新排障            |
| 07   | [外部个人 IM 通道](./07-messaging-channels.md)                        | Telegram、Discord、飞书/Lark、Slack、钉钉、Matrix、Mattermost 纯出站配置、六位配对码、决策卡、`/status` `/stop` `/help`、本地插件通道、微信飞行模式护栏与全渠道韧性退避                     |
| 维护 | [文档持续自动维护规范](./MAINTENANCE.md)                              | 事实核验铁律、上游低冲突规则、基于 `.sync-state.json` 的增量更新流程与自检命令                                                                                                              |

## 新手 5 分钟上手路径

如果你是第一次接触 LingerX，建议按以下顺序完成首聊体验：

1. **选择安装包**：前往 [安装与首次上手 · 下载与安装方式](./01-quickstart.md#下载与安装方式)，在官方下载页 `https://lingerx.oldwinter.top` 运行一行命令快速安装，或直接下载对应平台的**统一全功能单包**（macOS `.dmg`、Windows `setup.exe` / `portable.zip`、Linux `.tar.gz` 或 Android `.apk`）。
2. **完成首次引导**：启动后进入 **Set Up LingerX** 引导，选择模型来源（本地模型 / Model API Key / 订阅制 CLI），设置昵称并授权系统权限（通知、文件夹、自动化等），见 [首次引导与环境检查](./01-quickstart.md#首次引导与环境检查)。
3. **在日常模式完成首次对话**：新账号默认进入 **日常模式（Everyday Mode，旧称极简模式）**，直接与 **Another Me** 开始对话，或使用专注写作弹窗（`⌘⇧E`）、一键提示词润色与示例起步卡整理会议纪要、发起附件处理，见 [极简模式首聊体验](./01-quickstart.md#极简模式首聊体验)。
4. **按需开启快捷入口**：在桌面端记住两个全局热键——`⌘⌥Space` / `Ctrl+Alt+Space` 打开统一 **Quick Panel**（随时提问/派发/记笔记），`⌘⌥⇧N` / `Ctrl+Alt+Shift+N` 一键记入当日 **Pocket Note**，见 [桌面系统能力与快捷小窗](./02-interface-and-modes.md#桌面系统能力与快捷小窗)。

## 进阶工作台路径

当你开始同时调度多个助手、运行本地大模型或跨设备协作时，推荐按以下路线深入了解：

1. **切换工程模式与定制布局**：随时无缝热切换至 **工程模式（Engineering Mode，旧称专家模式）**（不重启、不丢草稿），自定义左侧导航栏、消息分区与状态分组，熟悉 **Live Center（Action Center）原地交互浮层**、右侧多标签工作台（最多 6 个并行标签）与提问目录（`⌘⌥O`），见 [界面导览、极简模式与专家模式](./02-interface-and-modes.md)。
2. **组建专职助手与自动化**：从 21 套内置场景模板创建专职 Agent，为 AnotherMe 审核主动规则与授权（My Rules），并通过全局 **Automations** 页面管理定时任务、事件监听与 PR 监控，见 [AnotherMe、多助手管理与日常协作](./03-anotherme-and-assistants.md)。
3. **精细掌控本地算力与隐私边界**：在 **Settings › Models**（整合 **模型 / 后台模型 / 统一网关** 三页签）配置本地/自托管模型与省流预设，在 **System** 面板观察显存/带宽/53 周用量热力图，并启用 **Privacy Airlock** 与 **Network Activity** 透明审计，见 [本地模型、隐私保护与网络流量透明](./04-local-models-and-privacy.md)。
4. **启用集成终端与跨设备协同**：接入 **Herdr Core（`hc`）** 实时终端与 Git Worktree 审查，开启 **Multi-Device Hub**（LAN / Tailscale）与 **Compute Mesh**，配对 **Android 伴侣 App** 或探索 **Labs** 实验特性，见 [集成终端、跨设备协同与进阶能力](./05-terminal-and-power-features.md)。

## 常见场景速查表

| 我想做什么                                       | 对应功能入口                                                                                                 | 参考章节                                                                                                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 下载安装各平台全功能单包、一行命令脚本与移动端   | 官网 `https://lingerx.oldwinter.top`（`install.sh`/`install.ps1`）与 GitHub Releases                         | [01 · 下载与安装方式](./01-quickstart.md#下载与安装方式)                                                                                                                |
| 与上游 Linger 并行共存、互不干扰                 | 独立目录 `~/.lingerx`、`<appData>/LingerX`、`LingerX.app`                                                    | [01 · 并行隔离与安装路径](./01-quickstart.md#并行隔离与安装路径)                                                                                                        |
| 在日常模式与工程模式间对称热切换                 | **Settings › General（界面布局）**、账户菜单或托盘 **日常模式 / 工程模式**                                   | [02 · 极简模式与专家模式](./02-interface-and-modes.md#极简模式与专家模式)                                                                                               |
| 专注写作、定制发送快捷键、润色提示词或看信息图   | `⌘⇧E` 专注写作、输入框发送键/星标润色、` ```infographic `、分层 `/` 双栏命令面板                             | [02 · 房间顶栏、对话流与平静化信息呈现](./02-interface-and-modes.md#房间顶栏对话流与平静化信息呈现)                                                                     |
| 对比产物版本、离线导出多格式或调试 HTML 预览     | 右侧产物栏 **Before / After**、**Export**（`.md/.docx/.pptx/.pdf/.png`）与 HTML 预览工作台                   | [02 · 房间顶栏、对话流与平静化信息呈现](./02-interface-and-modes.md#房间顶栏对话流与平静化信息呈现)                                                                     |
| 浏览跨对话图片画廊或查看年度/30 天 Wrapped 回顾  | **Library › 图片画廊**（`/library?tab=gallery`）与 **Settings › About › Wrapped**（`/wrapped`）              | [02 · 左侧主导航栏（可定制）](./02-interface-and-modes.md#左侧主导航栏可定制)                                                                                           |
| 体验 3D Agent 大厦 81 款音乐小人或 2D 态势画布   | 工程模式开启 Labs `live-studio` → `/studio#tower`（`⌘⇧O`）与 `/studio#canvas`（3D 角色检查器双向联动）       | [02 · 左侧主导航栏（可定制）](./02-interface-and-modes.md#左侧主导航栏可定制) 与 [03](./03-anotherme-and-assistants.md)                                                 |
| 用「软件工厂」看板实时跟进或演练工作项流转       | **Dashboard（Work Items）** 顶栏切换 **软件工厂**（`/dashboard?view=factory`，含沙盒演练与批审）             | [03 · Work Items 生命周期与软件工厂看板](./03-anotherme-and-assistants.md#work-items-生命周期本地承诺审查规划与交付验收)                                                |
| 发起不写入历史与记忆的临时对话                   | 新建对话菜单 / `⌘K` / `/t/:tenantId/temporary-chat`                                                          | [02 · 房间顶栏、对话流与平静化信息呈现](./02-interface-and-modes.md#房间顶栏对话流与平静化信息呈现)                                                                     |
| 随时跨应用提问、速记、指向对话或离线听写与通话   | `⌘⌥Space` / `⌘⌥⇧N` / `⌘⌥⇧Space` / `⌘⌥⇧D`；**Settings › 语音**（跨应用听写与通话 5 秒倒计时）                 | [02 · 桌面系统能力与快捷小窗](./02-interface-and-modes.md#桌面系统能力与快捷小窗)                                                                                       |
| 在桌面顶部实时监控任务与一键审批                 | 托盘开启 **Dynamic Island HUD**                                                                              | [02 · 桌面灵动岛HUD](./02-interface-and-modes.md#桌面灵动岛hud)                                                                                                         |
| 教 Another Me 硬规则或管理相处默契（自动成长）   | **Settings › My Rules**、影子规则审核与 **相处默契（自动成长）** 卡片                                        | [03 · 主动规则与夜间自学习](./03-anotherme-and-assistants.md#主动规则与夜间自学习)                                                                                      |
| 使用 3 视图会议工作区、校对转写与配置个人词库    | 会议页 **并排视图 / 校对 / 私人备忘录**、**模板与会议偏好** 及 **Settings › 语音 › 个人词库**                | [03 · 协作文档、个人 Wiki、Personal Pulse 与记忆](./03-anotherme-and-assistants.md#协作文档个人-wikipersonal-pulse-与记忆)                                              |
| 调整 Another Me 到达提醒位置或切换目标电脑发送   | **Settings › 通用**（通知位置：右上角/底部横幅）与输入框 **选择电脑** 选择器（离线保留草稿）                 | [02 · 主界面三栏布局](./02-interface-and-modes.md#主界面三栏布局) 与 [对话流](./02-interface-and-modes.md#房间顶栏对话流与平静化信息呈现)                               |
| 浏览官方/GitHub 插件市场、共享 MCP 与工具扩展    | **Settings › 扩展 › Plugins**（官方与公开仓库市场、本地 ZIP）、**MCP**（基线漂移审核）与 **工具**            | [03 · 工作区共享MCP与工具扩展中心](./03-anotherme-and-assistants.md#工作区共享mcp与工具扩展中心)                                                                        |
| 零拷贝挂载 Obsidian Vault 并按文件名/正文检索    | **Settings › 扩展 › 工具 › 本地知识库**（`/settings/tools/knowledge-vaults`）                                | [03 · 本地知识库与ObsidianVault零拷贝挂载](./03-anotherme-and-assistants.md#本地知识库与obsidianvault零拷贝挂载)                                                        |
| 管理内置/本机 Skill 并一键导入本地 `SKILL.md`    | **Settings › 扩展 › Skills**（`/settings/skills`）与助手右侧栏 **Skills**                                    | [03 · SkillsHub与本地Skill一键导入](./03-anotherme-and-assistants.md#skillshub与本地skill一键导入)                                                                      |
| 批量管理、递归删文件夹与清空 Library 回收站      | **Library** 顶栏筛选/多选、**回收站（Trash）**（8 秒撤销）及 `teamhub docs search/storage/trash`             | [03 · Library批量管理与回收站](./03-anotherme-and-assistants.md#library批量管理与回收站) 与 [06 · CLI](./06-cli-and-troubleshooting.md#4-工作区与智能体能力-cliteamhub) |
| 批量管理跨房间的定时任务、额度保护与 PR 监听     | 左侧主导航 **Automations**（`/t/:tenantId/automations`，含前置体检与本地未启用草稿）                         | [03 · 自动化Automations](./03-anotherme-and-assistants.md#自动化automations旧称routines)                                                                                |
| 复用本机外部模型目录、配本地模型与 9 协议网关    | **Settings › 模型**（只读外部模型目录复用、VLM 纯文字恢复、`?tab=models` / `?tab=routing` / `?tab=gateway`） | [04 · 本地模型与模型库](./04-local-models-and-privacy.md#本地模型与模型库) 与 [统一网关](./04-local-models-and-privacy.md#统一网关unifiedgateway)                       |
| 从上下文环看缓存倒计时、压缩对话或看 53 周热力图 | 聊天上下文环形表（含缓存倒计时与失败冷却重试）与 **Settings › System › 用量与上下文**（`?tab=usage`）        | [04 · 上下文占用与运行态监控](./04-local-models-and-privacy.md#上下文占用与运行态监控)                                                                                  |
| 一键体检本地模型瓶颈并可 48h 核验回滚            | **Settings › Models** 顶部体检条 / Live Center / Android Live Ops                                            | [04 · 本地模型主动体检与一键回滚调优](./04-local-models-and-privacy.md#本地模型主动体检与一键回滚调优)                                                                  |
| 查看进程内存树、终端 PTY 与历史任务安全整理      | **Settings › System**（`?tab=resources` / `?tab=storage`，含 Tier 2 整理）与托盘 **内存与资源**              | [04 · 上下文占用与运行态监控](./04-local-models-and-privacy.md#上下文占用与运行态监控)                                                                                  |
| 查看只读 OS 沙箱护照或零隐私运行足迹倒后镜       | 生效护栏/动作回执 **SandboxPassport** 与 `/settings/privacy-router#rearview`（`@足迹`）                      | [04 · OS内核只读SandboxPassport与运行足迹倒后镜](./04-local-models-and-privacy.md#os内核只读sandboxpassport与运行足迹倒后镜)                                            |
| 开启开发者模式查看调用链 Trace、调试面板或 CDP   | **Settings › General** 开发者模式卡片 / 消息菜单 **查看调用链**                                              | [04 · 开发者模式DeveloperMode](./04-local-models-and-privacy.md#开发者模式developermode)                                                                                |
| 防敏感信息外泄、看自动访问熔断与本地环回回退     | **Settings › Privacy Airlock**（含本地环回回退与 **自动访问需要你的注意** 熔断条）与 **Privacy Shield**      | [04 · PrivacyAirlock隐私气闸](./04-local-models-and-privacy.md#privacyairlock隐私气闸)                                                                                  |
| 一键开启纯本地飞行模式（0 B 离机）               | 状态栏 **Air-Gapped** 胶囊 / `⌘K` / 托盘 / `linger airgap on`                                                | [04 · 纯本地飞行模式AirGappedMode](./04-local-models-and-privacy.md#纯本地飞行模式airgappedmode)                                                                        |
| 查看流量、控制来源图标隐私与动作回执可见度       | **Settings › System**（`?tab=network`）与托盘 **Privacy & Network**                                          | [04 · 网络流量实时可视化与审计](./04-local-models-and-privacy.md#网络流量实时可视化与审计)                                                                              |
| 在聊天旁打开交互式终端、休眠归档与检查点回溯     | 右侧栏 **Terminals**（Herdr Core，支持分级休眠、只读归档、影子检查点与终端定时）                             | [05 · HerdrCore集成终端与工作树审查](./05-terminal-and-power-features.md#herdrcore集成终端与工作树审查)                                                                 |
| 配置电脑操作隐私黑名单或观战隔离浏览器/CUA       | **Settings › 电脑 › 电脑操作 / 浏览器**（`?tab=computer-use` / `?tab=browser`）与 **Open Kitchen**           | [05 · Open Kitchen 浏览器协作与人工接管](./05-terminal-and-power-features.md#open-kitchen-浏览器协作与人工接管)                                                         |
| 手机端跑端侧模型、配专属词库或看离线流式问答     | Android **端侧模型中心**（`v0.3.0`/Hexagon HTP）；Android/iOS **More › 专属词库与多语言 / 离线应急问答**     | [05 · Android 原生端侧模型与手机 Pi 助手](./05-terminal-and-power-features.md#android-原生端侧模型与手机-pi-助手)                                                       |
| 接入 9 大外部 IM 渠道或虚拟局域网直连配对        | **Settings › Channels** 与 **Settings › Phones / Companion**（EasyTier / ZeroTier / WireGuard）              | [05 · 跨设备协同与外部通道](./05-terminal-and-power-features.md#跨设备协同与外部通道) 与 [07](./07-messaging-channels.md)                                               |
| 零知识同步、内网网页通道、`/remote` 与公开花园   | **Settings › Companion**（含默认关闭的 **内网网页访问通道**）与 `/remote`                                    | [05 · LingerXCompanion零知识同步与远程接入](./05-terminal-and-power-features.md#lingerxcompanion零知识同步与远程接入)                                                   |
| 用 Obsidian 打开本地可读镜像或时光机一键回滚     | **Settings › Local Mirror & Recovery**（`/settings/recovery`）                                               | [05 · 本地可读镜像与时光机回滚](./05-terminal-and-power-features.md#本地可读镜像与时光机回滚)                                                                           |
| 浏览演进星图（v0.17.0）并观看次版本演示影片      | **Settings › About › Evolution Atlas**（`/evolution`，含 `v0.1.0`–`v0.17.0` 共 17 部影片）                   | [05 · EvolutionAtlas进化星图](./05-terminal-and-power-features.md#evolutionatlas进化星图)                                                                               |
| 迁移整个工作区或打包分享单个 Agent               | **Settings › Data & Migration**（日常与工程模式均可用，支持 3 轮沙盒试用）                                   | [05 · 智能体导出导入与整机迁移](./05-terminal-and-power-features.md#智能体导出导入与整机迁移)                                                                           |
| 关闭不需要的成熟功能释放后台窗口与热键           | **Settings › Core Modules**（`/settings/modules`）                                                           | [05 · 核心模块生命周期开关CoreModules](./05-terminal-and-power-features.md#核心模块生命周期开关coremodules)                                                             |
| 试用实验性功能（World Radio、Live Studio 等）    | **Settings › Experimental features（Labs，仅工程模式）**                                                     | [05 · 实验性功能开关Labs](./05-terminal-and-power-features.md#实验性功能开关labs)                                                                                       |
| 配置企业 OIDC SSO、策略锁、团队机器人与推理池    | **Settings › Organization › Enterprise**（6 大治理页签，仅企业模式管理员/审计员）                            | [05 · 企业内网安全AI工作台](./05-terminal-and-power-features.md#企业内网安全ai工作台)                                                                                   |
| 运行本地 MCP 服务、CLI 自动化或一键导出诊断包    | `teamhub mcp serve` / `linger` / `linger-computer doctor` / 托盘 **Save Diagnostics…**                       | [06 · CLI工具与日志诊断](./06-cli-and-troubleshooting.md)                                                                                                               |

## 文档持续自动维护

本手册配备了机器可读的同步追踪锚点 [`.sync-state.json`](./.sync-state.json) 与规范文档 [MAINTENANCE.md](./MAINTENANCE.md)。当 `oldwinter/linger` 的 `main` 分支合入新的用户可见变更时，维护者或自动化文档维护流程可通过比对 `last_synced_commit..HEAD` 与各章的 `watch_paths`，精准定位受影响的章节、核验最新源码并同步更新文档与追踪状态。

> [!NOTE]
> 如果你在寻找面向开发者或运维人员的底层架构与部署文档（如 Docker Compose 自托管、企业私有化部署运维手册、本地推理底层原理、上游同步流程等），请参阅仓库文档总索引 [docs/README.md](../README.md)。
