# 02 · 界面导览、极简模式与专家模式

LingerX 采用**渐进式双模式界面设计**：日常对话保持简洁专注，需要同时管理多个助手、终端、任务看板和自动化时，可随时切换到专家模式并按需固定常用工具。本章全面介绍双模式机制、三栏布局、实时活动中心、快捷键体系以及桌面端专属能力。

## 极简模式与专家模式

### 双模式定位与默认规则

| 维度               | 极简模式（Simple Mode）                                                                                                                                                                                                                                                                                                                                          | 专家模式（Expert Mode）                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **适用人群与场景** | 新手入门、以 Another Me 对话为主的轻量日常使用                                                                                                                                                                                                                                                                                                                   | 多助手并行调度、代码开发、终端操控、知识库与自动化深度用户                           |
| **默认生效规则**   | 全新账号默认启用                                                                                                                                                                                                                                                                                                                                                 | 升级前已有深度使用记录的老账号自动沿用专家模式                                       |
| **界面呈现**       | 聚焦对话主区域、最近会话下拉（内置 **New helper** 与 **Archived helpers** 入口）、搜索与精简核心设置（顶部保留 **Back to Simple Chat**、**Quick Pair QR** 与 **Onboarding Guide**，默认展示 Models & Privacy、Shortcuts & Desktop、Phone Pairing、Interface Mode & Profile，可一键展开全部专家设置）；高级工具折叠在输入框加号菜单中，以**临时抽屉**方式按需打开 | 默认显示消息、实时中心与资料库。更多工具可直接打开或固定，右侧多标签面板记住你的布局 |
| **Labs 实验特性**  | 聊天区与侧边栏入口默认保持静默隐藏（直接访问实验页面 URL 时仅临时打开）                                                                                                                                                                                                                                                                                          | 开启对应 Labs 开关后显示在导航栏、搜索与聊天区中                                     |
| **生效范围**       | **按当前账号 + 当前设备独立保存**（写入本机 `localStorage`，不会强制覆盖你在其他设备上的偏好）                                                                                                                                                                                                                                                                   | 同左；Android 端同样支持独立界面模式偏好                                             |

### 智能渐进推荐与无损预览

在极简模式下，当你开始高频使用 **Automations、Terminals 或 Collaboration** 等进阶工具（例如在近 7 天内跨至少 2 天累计完成 3 次以上操作）时，界面会温和提示是否尝试专家工作台：

- **Preview Expert mode（预览专家模式）**：立即以专家模式布局体验完整工作台，顶部显示 `Previewing Expert mode · Default unchanged` 提示条；你可以随时点 **Set as default** 永久切换，或点 **Back to Simple** 一键回到极简模式。
- **Stay in Simple（留在极简模式）**：明确选择留在极简模式后，系统会静默记录偏好，不再重复打扰。

### 手动切换入口

你随时可以通过以下任意位置在 **Simple Mode** 与 **Expert Mode** 之间即时切换：

1. **Settings › General**（`/t/:tenantId/settings/general`）中的 **Interface mode** 选项。
2. 桌面端菜单栏 / 系统托盘菜单中的 **Simple Mode / Expert Mode**（需主窗口已打开）。

## 主界面三栏布局

在专家模式下，LingerX 主窗口由 **左侧主导航栏 + 次级列表栏（消息列表 / Live Center / 设置导航）+ 中央主内容区 + 右侧多标签工作面板** 构成。

Windows 桌面端的原生标题栏按钮现在叠加在完整工作区顶部，并随当前主题显示。工具栏会为标题栏按钮保留可拖拽和点击空间，窄窗口与折叠侧栏也沿用同一布局。macOS、Linux 和独立 Web 版保持各自原有的窗口样式。原顶部全局内存告警横幅已移除，改由顶栏 **Resource Health 胶囊**收敛展示（点击弹层即可查看高占用进程并一键安全释放空闲后台内存，不打断活跃对话）。

- **实况天色微光（Live atmosphere）**：可在 **Settings › General**（或账户菜单快捷开关）启用 **Ambient sky glow**，根据本机时钟或 17 座可选城市执行 **100% 离线太阳高度计算**（零定位、零联网请求），在界面背景叠加低饱和度天色微光（支持 `Auto / Dawn / Noon / Dusk / Night` 阶段切换、与 World Radio 当前播放电台城市自动同步，并在设置中提供实时天空预览；使用 **Pure Black** 纯黑主题时自动暂停以保持纯黑观感）。
- **全局平静状态指示与降噪**：侧栏导航、房间状态与系统设置统一使用平静态状态圆点（移除了容易分散注意力的脉冲动画），仅在需要你决策或运行发生异常时温和提醒。
- **Library 文档链接清单**：在 **Library** 文件列表中，原复制动作已明确为 **Copy link list**，一键将当前可见文档链接复制为 Markdown 列表。

### 左侧主导航栏（可定制）

左侧最外侧的图标主导航栏（Primary Navigation Rail）支持拖拽排序、移动至底部工具区（Utility）或收纳进 **More** 折叠菜单（核心项 **Messages** 始终锁定可见）。打开「更多」里的工具时，导航栏会临时显示当前页。想长期保留它，在「更多 › 自定义导航」中选择主导航或底部工具区。已有自定义顺序和收纳位置会保留，重置后才使用新的默认布局。

| 导航项                           | 路由 / 行为                                        | 默认位置             | 说明                                                                              |
| -------------------------------- | -------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------- |
| **Messages**                     | `/t/:tenantId/rooms`                               | 主导航（锁定）       | 所有与 Another Me、专职助手及群聊的对话列表                                       |
| **Action Center（Live Center）** | 非破坏性二级侧栏面板（`⌘.` / `Ctrl+.`）            | 主导航第 2 位        | 跨助手实时活动、待办决策、运行中任务与定时监听总览                                |
| **Library**                      | `/t/:tenantId/library`                             | 主导航               | 我的文档、共享文档、会议记录、每日/每周回顾与记忆                                 |
| **Pulse（Personal Pulse）**      | `/t/:tenantId/moments`（含 `ideas` / `goals`）     | 更多                 | 个人动态脉搏、灵感记录与目标追踪                                                  |
| **Wiki**                         | `/t/:tenantId/library/wiki`                        | 更多                 | 个人知识图谱、Living Wiki 页面与演进差异对比                                      |
| **Dashboard（Work Items）**      | `/t/:tenantId/dashboard`                           | 更多                 | 工作项看板与并排对比视图（`/dashboard/side-by-side`）                             |
| **Automations（自动化）**        | `/t/:tenantId/automations`                         | 更多                 | 全局定时任务、事件监听与 PR 监控管理中心，旧 `/routines` 链接会自动跳转           |
| **Connectors（Apps）**           | `/t/:tenantId/apps`                                | 更多                 | 外部应用连接器、Provider Keys 与 Webhooks（`?tab=webhooks`）                      |
| **Briefing**                     | `/t/:tenantId/briefing`（及 `/t/:tenantId/radio`） | 隐藏（需 Labs 开启） | **Labs**：Soundscape & World Radio（3D 地球电台）、Bot FM、通勤播客简报与会议教练 |
| **Live Studio**                  | `/t/:tenantId/studio`                              | 隐藏（需 Labs 开启） | **Labs**：2.5D 微型办公室雷达与延时回顾                                           |

在与助手的单聊中发送附件并收到回复后，可从输入框上方选择「设为自动化」。选择「从空白自动化开始」可自行编写指令。只有选择「汇总会议待办」才会填入每周整理会议的模板。两种方式都不会把原消息或文件内容复制到指令中。核对时间、范围和指令后，点击创建才会生效。按 Esc 取消后回到原会话。关闭本对话的建议后，仍可从「更多」进入自动化。

空闲时可从「更多」或 Ctrl + 反引号打开终端。任务侧栏可从聊天顶部菜单打开。没有打开标签时，可直接查看任务和文件，展开「更多视图」可选自动化、终端等工具。

设置首页列出通用、模型、系统、隐私气闸和快捷键。其他页面按用途分组。搜索「网络活动」可直接打开系统下的对应标签，返回时导航会展开当前页所在分组。极简模式也可直接搜索全部可用设置。

Android 手机的模式偏好单独保存。专家模式的底栏保留会话、实时中心、资料库和更多。「工作」从「更多」进入，打开后会在底栏标出当前位置。点会话搜索可展开筛选，已选筛选会持续显示。

> [!NOTE]
> 前往 **Settings › Core Modules**（`/t/:tenantId/settings/modules`）可在**不删除任何数据**的前提下按需关闭成熟的内置核心模块（如 `Automations`、`Wiki`、`Pulse`、`Dashboard`、`Connectors`、`Room Deck` 等），关闭后对应的主导航入口与后台服务会立即隐藏并释放资源（详见 [05 · 核心模块生命周期开关CoreModules](./05-terminal-and-power-features.md#核心模块生命周期开关coremodules)）。

此外，还可以直接访问几个特色发现页（通过 Jump 或侧栏入口进入）：

- **Catch up**（`/t/:tenantId/rooms/catch-up`）：集中浏览未读进展。
- **Who is awake**（`/t/:tenantId/awake`）：查看当前在线与活跃的助手状态。
- **Surprise me**（`/t/:tenantId/surprise`）：通过共享 Room Deck 与 3 种视觉风格随机发现可推进的对话与任务。
- **Evolution Atlas**（`/t/:tenantId/evolution`）：LingerX 轨道演进星图，也可从 **Settings › About** 或托盘菜单打开。

### 左侧消息列表：筛选、排序与自定义分区

消息列表顶部的筛选与排序弹层（Header Filter & Sort Popover）整合了全部消息过滤与分组控制：

- **4 种快捷筛选**（弹层打开时支持数字键 `1`–`4` 快速切换）：
  - `1` **All**：显示全部会话。
  - `2` **Unread**：仅看含未读消息或未读 `@` 提及的会话。
  - `3` **Mentions**：仅看提及你的会话。
  - `4` **Running**：仅看有正在运行对话或后台任务的会话（当前正在查看的房间始终保留可见，不会因筛选突然消失）。
- **3 种排序模式**：
  - **Default**：按最近消息或活动时间排序。
  - **Running first**：将正在运行或等待审批的房间置顶到独立 **Running** 分区。
  - **Manual**：支持拖拽自定义顺序，并保留置顶区顺序。
- **3 种助手分组视图（Helper view）**：
  - **Default order**：按默认消息与活动顺序展示。
  - **By purpose**：按 My Helpers 用途分组展示（**办一件事 / 长期帮忙 / 随时问**），并单独收纳只读的已归档助手。
  - **By computer**：按运行宿主机（Local Computer）分组，清晰区分本机 / 远程 / 队友设备的算力归属与在线状态（分组偏好保存在当前浏览器本地）。
- **自定义分区（Custom Sections）**：可新建、重命名、折叠/展开或删除自定义分组，把不同项目的房间和助手拖拽归类（删除分组不会删除任何房间或消息）。

### Live Center（Action Center）实时活动侧栏

按下 `⌘.`（macOS）或 `Ctrl+.`（Windows / Linux），或点击左侧栏 **Action Center** 图标，即可呼出非破坏性的二级实时活动侧栏（不会打断当前聊天上下文），包含四个核心视图与多维筛选：

- **All / Needs you / Live / Schedule**：按全量、待你决策、正在运行、定时与等待中切换。
- **多维筛选**：支持关键词搜索（助手、工作项编号 `#item`、运行记录）、按助手筛选、按类型筛选（Work items / Decisions / Live runs / Terminals）以及仅看已稍后提醒（Snoozed）条目。
- **即时操作与失败告警清理**：可直接审批或拒绝待决卡片、直接向阻塞的终端发送回复、停止运行中的任务、将待办 **Snooze**（1 小时 / 稍后今天 / 明天）或一键标为已读；对于失败运行的告警条目，支持点击单条 **Dismiss** 或顶部的 **Dismiss all failed (N)** 一键批量忽略（同时清晰标注停止阶段与配额已重置时间）。悬浮快捷操作条在浅色、深色与纯黑主题下均保持不透明底色，防止底层文字透出。
- **网络与本地模型体检摘要**：底部实时显示近期出站流量摘要（或“无近期离机请求”），点击 **Inspect** 直达网络流量审计面板；当本机存在本地模型体检建议、性能瓶颈或调优回退时，Live Center 也会展示 **Local Model Checkup** 卡片，支持一键打开体检与调优面板。

### 房间顶栏、对话流与平静化信息呈现

进入任意对话房间后，LingerX 通过一组克制的控件与内联提示兼顾可读性与透明度：

- **精简房间顶栏与三段式溢出菜单（`⋯`）**：顶部紧凑展示状态控件与侧聊入口；点击 `⋯` 菜单严格按 **当前对话（搜索、交接、复制链接等）→ 通知与视图（极简模式下为模式与设置）→ 生命周期（群聊或已删除助手私聊的归档/删除）** 三段组织，并将助手归档与房间归档清晰解耦，避免重复归档入口。
- **平静化运行胶囊与步骤进度**：助手执行多步骤任务时，聊天区底部的实时运行胶囊采用低噪平静样式并展示步骤进度（`{completed} of {total} steps done`）；在极简模式下将底层队列与工具术语转译为直白进度描述，按需点击 **Run details** 展开技术指标。
- **行内上下文压缩与运行时切换分割线**：当会话触发自动、定时或手动上下文压缩（显示压缩前后 Token 变化），或在房间/助手/电脑范围切换模型与运行时（含本轮结束后延迟生效）时，时间线内会自动插入一行低调的上下文分割线，便于回溯行为变化节点。
- **可折叠智能体通信活动组**：连续的工具查询、委派与智能体内部通信会自动聚合为可折叠的活动组，点击任意组可钻取单步细节弹窗，保持主对话流畅易读。
- **消息动作回执（Action Receipt）可见度控制**：多步骤回复下方的动作回执条支持就地或前往 **Settings › System › Network activity** 切换三种显示模式——**Always show（始终显示）**、**Off-device only（仅当有离机流量或外部连接器写入时显示，隐藏 0 B 纯本地轮次）** 或 **Hidden（隐藏）**；隐藏仅影响聊天区展示，后台网络审计始终照常记录。
- **生效护栏内联胶囊（Active Guardrails）**：房间内提供精简护栏胶囊，概览当前助手生效的硬红线（Hard redlines）、永久规则与写作风格挂载状态；点击后按需懒加载弹层，可就地新增/删除红线，并一键跳转至全部规则管理或 **Time Machine** 时光机回滚。
- **统一行内来源引用与三层 Favicon 芯片**：回复引用房间文档或外部网页时，会渲染统一的来源芯片与溯源弹层（展示类型、上下文摘录、打开/复制链接及飞行模式离线提示）。网站图标采用三层渲染策略——内置离线品牌图标 → 本机 `local-daemon` 仅按公开域名代理缓存（遵循飞行模式与 Network Activity 审计，详见 [04 · 网络流量实时可视化与审计](./04-local-models-and-privacy.md#网络流量实时可视化与审计)）→ 柔和字母徽章；同一域名下的多个页面链接会自动附加简短路径标签以便区分。

### 右侧多标签工作面板与任务侧栏

在任意 Room 中打开线程回复、文件预览、助手详情、后台任务、自动化、协同面板或集成终端时，内容会在右侧多标签侧栏中展开：

- **紧凑型并行多标签与统一视觉节奏**：标签条按实测可用宽度自适应排布（避免拥挤截断），采用带激活态胶囊与 16px 图标的紧凑样式，支持实时状态指示（`Running` / `Needs confirmation` / `Failed`）、标签右键菜单（`Close tab` / `Close other tabs`）以及侧栏最大化/还原；右侧栏内卡片间距、内容分组与自动化行交互已统一收束。同一房间最多同时保留 **6 个标签页**（`PANEL_TAB_CAP = 6`），关闭的标签会自动进入最近关闭栈（最多保留 **5 个**，`PANEL_CLOSED_STACK_CAP = 5`），在桌面端可按 `⌘⇧T` / `Ctrl+Shift+T` 恢复刚关闭的标签页。
- **支持的标签类型**：
  - **Agent Info**（含 `Basic` / `Tasks` / `Skills` / `Automations` / `Look Around` / `Connectors` / `Memory` 等子标签，其中 **Skills** 子标签页采用统一卡片与弹窗预览设计，支持快速绑定与启停）
  - **Tasks（agentTasks / taskActivity）** 与 **Agent Activity**（实时工具调用与运行轨迹）
  - **Thread**（消息线程与 Side Chat）
  - **Files**（房间文件与协作文档预览）
  - **Automations / Collaboration / Terminals / Room Info / Room Settings / URL Preview**
- **模式差异**：在专家模式下右侧标签页状态会按账号、工作区和房间持久化记忆；在极简模式下右侧面板作为临时抽屉按需开关，切回房间时自动保持清爽。

## 搜索、快速跳转与快捷键速查

### 全局搜索（`⌘K`）与快速跳转（`⌘J`）

- **全局搜索（`⌘K` / `Ctrl+K`）**：跨消息、文档、房间、助手与快捷命令进行检索（内置 `New helper`、`Toggle Air-Gapped Mode`、以及启用 World Radio Labs 后的 `Roam next station` / `Toggle World Radio` 等快捷指令）；在搜索弹窗内可用 `↑` / `↓` 移动、`Tab` 缩小到当前高亮的结果类型、`Backspace`（查询为空时）返回全部范围、`Delete` 删除高亮的最近搜索记录。
- **快速跳转（`⌘J` / `Ctrl+J`）**：快速定位并跳转到任意房间、会议、Library 页面、Wiki、**Local Mirror & Recovery**（`/settings/recovery`）、**World Radio**（`/radio`，需 Labs 开启）或设置分区（在文本输入框或输入法组词期间不会误触发）。

### 完整快捷键速查表

你也可以随时前往 **Settings › Shortcuts**（`/t/:tenantId/settings/shortcuts`）按动作或按键筛选快捷键，并直接在页面上按下组合键进行实时测试（Shortcut Rehearsal）。

#### 全局快捷键

| 操作                                     | macOS       | Windows / Linux        | 备注                                                                                    |
| ---------------------------------------- | ----------- | ---------------------- | --------------------------------------------------------------------------------------- |
| 打开全局搜索                             | `⌘K`        | `Ctrl+K`               | 任意页面                                                                                |
| 快速跳转到房间、会议或资料库             | `⌘J`        | `Ctrl+J`               | 非输入框焦点时                                                                          |
| 打开/关闭 Action Center（Live Center）   | `⌘.`        | `Ctrl+.`               | 任意页面                                                                                |
| 打开设置（Settings）                     | `⌘,`        | `Ctrl+,`               | 任意页面                                                                                |
| 折叠/展开左侧边栏                        | `⌘\`        | `Ctrl+\`               | 任意页面                                                                                |
| 页面后退 / 前进                          | `⌘[` / `⌘]` | `Ctrl+[` / `Ctrl+]`    | 任意页面                                                                                |
| 切换上一个 / 下一个房间                  | `⌥↑` / `⌥↓` | `Alt+↑` / `Alt+↓`      | 任意页面                                                                                |
| 跨应用呼出 **Quick Ask Another Me** 面板 | `⌘⌥Space`   | `Ctrl+Alt+Space`       | **仅桌面端**，可在 Settings › Shortcuts 自定义；关闭 `quick-capture` 核心模块时自动注销 |
| 跨应用呼出 **Quick Note** 速记面板       | `⌘⌥⇧N`      | `Ctrl+Alt+Shift+N`     | **仅桌面端**，可在 Settings › Shortcuts 自定义；关闭 `quick-capture` 核心模块时自动注销 |
| 跨应用启动 **Point & Chat** 指向对话     | `⌘⌥⇧Space`  | `Ctrl+Alt+Shift+Space` | **仅桌面端**，指向屏幕窗口或界面元素就地提问，可在 Settings › Shortcuts 自定义          |
| 漫游下一座 **World Radio** 电台          | `⌘⌥⇧R`      | `Ctrl+Alt+Shift+R`     | **仅桌面端 · Labs**，仅在启用 `voice-companion-bot-fm` 时注册，支持自定义               |
| 播放 / 暂停 **World Radio**              | `⌘⌥⇧P`      | `Ctrl+Alt+Shift+P`     | **仅桌面端 · Labs**，仅在启用 `voice-companion-bot-fm` 时注册，支持自定义               |

#### 房间内（In a Room）

| 操作                          | macOS         | Windows / Linux             | 备注                               |
| ----------------------------- | ------------- | --------------------------- | ---------------------------------- |
| 在当前房间内搜索消息          | `⌘F`          | `Ctrl+F`                    | 房间内                             |
| 在当前私聊中新建 Side Chat    | `⌘⌥S`         | `Ctrl+Alt+S`                | 私聊房间内                         |
| 切换上一个 / 下一个右侧标签页 | `⌘⌥←` / `⌘⌥→` | `Ctrl+Alt+←` / `Ctrl+Alt+→` | 右侧多标签面板                     |
| 关闭当前右侧标签页或折叠侧栏  | `Escape`      | `Escape`                    | 右侧面板打开时                     |
| 恢复最近关闭的右侧标签页      | `⌘⇧T`         | `Ctrl+Shift+T`              | **仅桌面端**（浏览器保留此快捷键） |

#### 聊天输入框（Chat Composer）

| 操作                                           | macOS                         | Windows / Linux                  |
| ---------------------------------------------- | ----------------------------- | -------------------------------- |
| 发送消息 / 助手运行中默认立即纠偏（**Steer**） | `Enter`                       | `Enter`                          |
| 助手运行中排队到本轮结束后再发（**Queue**）    | `⌘↵`（按住 `⌘` 按钮实时切换） | `Ctrl+Enter`（按住 `Ctrl` 切换） |
| 换行                                           | `Shift+Enter`                 | `Shift+Enter`                    |
| 上下选择 `@` 提及或 `/` Skill 候选项           | `↑` / `↓`                     | `↑` / `↓`                        |
| 确认插入候选项 / 关闭候选菜单                  | `Enter` 或 `Tab` / `Escape`   | `Enter` 或 `Tab` / `Escape`      |

> [!TIP]
> 当助手正在回复时，直接按 `Enter` 会立即以 **Steer** 模式注入当前运行；按住 `⌘`（Windows/Linux 为 `Ctrl`）时发送按钮会实时变为 **Queue**，按下 `⌘↵` / `Ctrl+Enter` 将消息排在本轮之后执行。尚未被助手认领的排队消息可随时在排队条点击 **Withdraw to draft** 撤回并还原至输入框草稿。

#### 文档、看板、Wiki 与会议音频

| 场景            | 操作                                           | 快捷键                                             |
| --------------- | ---------------------------------------------- | -------------------------------------------------- |
| 房间文档编辑器  | 全选文档 / 表格列表继续换行                    | `⌘A`（`Ctrl+A`） / `Enter`                         |
| Work Items 看板 | 新建工作项 / 下一个 / 上一个 / 预览 / 取消选中 | `C` / `J` 或 `↓` / `K` 或 `↑` / `Enter` / `Escape` |
| Wiki 目录       | 聚焦页面过滤框 / 清空并退出过滤                | `/` / `Escape`                                     |
| 会议录音播放器  | 播放或暂停 / 快退或快进 5 秒                   | `Space` / `←` 或 `→`                               |

## 桌面系统能力与快捷小窗

使用 LingerX Desktop 时，除了主窗口，还提供菜单栏/系统托盘、5 态灵动岛 HUD 与统一快捷面板三套原生桌面入口。

### 菜单栏与系统托盘（Tray）与 macOS 应用菜单

桌面托盘图标会实时展示当前在线状态、**Needs You（待你处理）** 数量、**Running（运行中任务）** 数量以及 Computer Use 操控提示，顶层精简为 ≤ 8 项四段结构：

- **实时状态与待办摘要**：顶层首位动态呈现当前在线/待办/运行状态（支持 macOS 角标与 Computer Use 紫点高亮），展开即可进入 `Needs You (N)`、`Running Tasks (N)`、`Live Center…`、`Terminal Workspace`、`Quick Dispatch`、`Pinned Cards Wall…` 与后台引擎切换控制。
- **高频快捷入口**：顶层直达 `Open LingerX`、`Quick Ask`、`Point & Chat`、`New Note`。
- **安全与模式（`Safety & Modes`）**：统一收纳 `Air-Gapped Mode`（含 `Hard-locked · N outbound attempts blocked` 实时拦截计数与外部关闭二次确认）、`Privacy & Network`、`Memory & Tasks`、`Local Model Checkup`，以及 `Keep Online`（保持在线）、`Dynamic Island HUD`、重置 HUD、唯一移动端入口 `Mobile Companion` 子菜单（展开直达 `Quick QR Pairing…` 快速扫码配对与 `Open Mobile Companion…` 完整伴侣窗口；启用 World Radio Labs 时同步展示 `World Radio` 子菜单）和 `Simple Mode / Expert Mode` 切换。
- **设置与诊断（`Settings & Diagnostics`）与退出**：汇总 `Settings…`、`Check for Updates…`、重连电脑、`About LingerX`、`Evolution Atlas`、`Onboarding Guide…` 与 `Show Logs` / `Copy Recent Logs` / `Save Diagnostics…` / `Send Diagnostics…`，底部固定 `Quit LingerX`。
- **macOS 原生应用菜单（Apple HIG）**：按 `LingerX`（关于/检查更新/设置/服务/隐藏/退出）、`文件`（新建助手/快问/新建随手记）、`编辑`、`显示`、`窗口与设备`（主窗口/保持在线/灵动岛/移动端伴侣/重连）与 `帮助`（唯一 `进化星图` + `新手上手引导…` + 日志与诊断）清晰分区。
- **应用未读角标**：macOS 等平台支持未读 `@` 提及角标同步显示。

### 桌面灵动岛HUD

**Dynamic Island HUD** 是常驻屏幕顶部中央的 5 态桌面悬浮胶囊，可在托盘菜单中一键开启或隐藏，支持拖动位置并通过 **Reset HUD to Top Center** 一键归位：

1. **实时状态感知**：展示在线/离线/空闲状态、活跃运行中的 Agent、等待输入/阻塞计数以及 Computer Use 状态。
2. **快捷审批与风险护栏**：当有低风险或中风险的 **Needs You** 请求时，可直接在灵动岛上按 `⌘↵` / `Ctrl+Enter` 批准、`⌘⌫` / `Ctrl+Backspace` 拒绝、`←`/`→` 切换多条待办、`Esc` 折叠。若为 **High risk（高风险操作）**，HUD 会强制要求点击 **Open in LingerX** 查看完整差异后再批准，防止误操作。
3. **拖拽文件交接（Drop to hand off）**：直接把本机文件拖到灵动岛（或某个具体 Agent 上）即可一键上传交接——单次最多 **5 个文件**、单文件最大 **20 MB**，并自动拦截敏感路径或符号链接以保障安全。
4. **快捷命令抽屉**：展开后可一键触发 `Ask Another Me`、`New Note`、`Drop files to Agent` 与 `Action Center`。

### Point & Chat 指向对话与 macOS Floating PiP 预览卡堆

除灵动岛 HUD 与统一快捷面板外，桌面端还提供两项原生桌面交互浮层：

- **Point & Chat 窗口与元素指向对话（`⌘⌥⇧Space` / `Ctrl+Alt+Shift+Space`，也可从托盘启动）**：呼出悬浮拾取遮罩，直接把指针悬停并吸附到任意桌面应用窗口、界面元素（macOS 端支持 Electron / Chromium 辅助功能 AX 树快照命中测试、窗口过滤、提交时实时窗口二次校验与 macOS 14+ ScreenCaptureKit 单窗截屏，同时对受保护密码框/敏感上下文保持失败关闭护栏）或框选区域，就地向默认助手或指定助手发起附带精准视觉上下文的提问；快捷键与默认目标助手可在 **Settings › Shortcuts** 配置。
- **macOS Floating PiP 卡片堆叠（仅 macOS Computer Use）**：当助手在 macOS 上执行桌面操控（Computer Use）时，原生辅助进程 `LingerWindowShare.app` 除呈现系统菜单栏录屏指示器外，还可展示简化的 **Codex 风格无按钮浮动卡片堆叠**——每个并发任务对应一张紧跟其活跃窗口的预览卡，多任务叠为紧凑卡堆，支持悬停窥视、点击后卡前置、点击前卡聚焦目标窗口、点击涟漪提示、前台应用自动隐藏、避开目标点击位置以及自适应 30/5 FPS 刷新率。

### 统一快捷面板与全局热键

按下默认全局快捷键 `⌘⌥Space`（Windows/Linux 为 `Ctrl+Alt+Space`）或 `⌘⌥⇧N`（`Ctrl+Alt+Shift+N`），即使 LingerX 处于后台，也可在任意应用上方呼出 **统一快捷面板（Quick Panel）**，并在三种模式间自由切换：

| 模式                            | 用途                       | 核心能力与快捷键                                                                                                                                                                                                                                                                                    |
| ------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ask（Quick Ask Another Me）** | 随时向 Another Me 快速提问 | 复用 Another Me 的模型、本机文件与 MCP 工具；支持在面板内单独调节 **Thinking 思考深度**（默认 `low`，可选 `Auto / Off / Minimal / Low / Medium / High / Extra High / Max`）；按 `Enter` 提问，支持多轮追问、复制回复，按 `⌘O` / `Ctrl+O` 可无缝升级到 Another Me 的 **Side Chat**（切回主思考配置） |
| **Dispatch**                    | 快速派发后台任务           | 按 `⌘↵` / `Ctrl+Enter` 将任务直接派发到 Another Me 的 Side Chat 中，使用主配置在后台执行                                                                                                                                                                                                            |
| **Quick Note**                  | 灵感与待办速记             | 按 `⌘↵` / `Ctrl+Enter` 直接追加到当日的 **Pocket Note**；支持自动保留未发送草稿，关闭不丢内容                                                                                                                                                                                                       |

> [!TIP]
> 如果默认全局热键与你本机的其他软件冲突，可前往 **Settings › Shortcuts › Desktop global shortcuts** 录制新的组合键（必须包含 `Cmd` / `Ctrl` 或 `Alt` 修饰键）、重置默认热键，或单独关闭某一个全局快捷键；若系统检测到热键已被其他应用占用，设置页会给出明确冲突提示。
