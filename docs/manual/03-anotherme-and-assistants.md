# 03 · AnotherMe、多助手管理与日常协作

LingerX 以你的个人总协调者 **Another Me** 为核心，配合可按场景定制的专职助手（General Agents）、全局自动化（Automations，旧称 Routines）、多智能体群聊以及共享的个人 Wiki 与记忆体系，帮助你把零散沟通转化为持续推进的工作流。

## AnotherMe的定位与核心能力

**Another Me** 是 LingerX 中专属于你的首席个人智能体，拥有与普通专职助手不同的全局协调能力：

- **默认首选入口与 9 渠道统一旁聊树**：每次打开 LingerX（尚无上次停留房间记录时）都会直接进入你与 Another Me 的私聊房间；桌面的 **Quick Ask / Dispatch** 以及微信、iMessage、Telegram、Discord、飞书/Lark、Slack、钉钉、Matrix、Mattermost 全部 9 个外部个人 IM 渠道均直接桥接到 Another Me，并在左侧栏统一融入 Another Me 节点下的旁聊树中按最近活跃度混排。
- **跨源记忆与个人 Wiki**：读取并整合你授权接入的邮件、日历、Slack、会议记录、文档与对话，每晚将重要事实、偏好与决策沉淀为个人 Wiki 实体图谱，让工作区中的其他助手都能检索到最新背景。
- **主动感知与静默时段（Quiet Hours）**：主动跟进截止日期、日程变更与关键回复，在非紧急事务上保持克制，并在夜间静默时段只记录不打扰。
- **团队编排与任务委派**：面对复杂任务时，Another Me 可以调动现有专职助手或新建缺失角色，编写共享的 `team.md` 协同方案，将耗时工作委派到后台子任务，同时保持前台与你的对话流畅响应。
- **Side Chat（并行侧聊 / 群聊线程）与安全清理**：在私聊或群聊中按下 `⌘⌥S`（Windows/Linux 为 `Ctrl+Alt+S`）即可开启独立的 **Side Chat**（群聊中作为房间线程呈现），把临时支线问题与主对话隔离，不污染主上下文。侧聊支持自动生成标题（自动脱敏敏感片段），收尾回传主房间前会在面板内预览建议摘要（**Preview for {target}**，点击 **Use as draft** 可编辑后发回主房间）；执行 **清理闲置副对话（Archive idle side chats）** 时自动保护当前打开标签、运行中任务、未读消息、未解决失败与未发送草稿，并支持 **6 秒一键撤销**；误关的副对话随时可通过 `Alt+Shift+T` 或命令面板按 LIFO 顺序恢复。
- **结构化后续建议芯片**：在工程模式或较详细的回复下方，聊天区会提供 `Continue with` 结构化后续追问芯片；点击芯片**仅将建议词填入输入框草稿**（绝不自动发送），方便你按需补充后发出。

## 主动规则与夜间自学习

Another Me 不是只会死板提醒的脚本——它会通过 **Dreaming（夜间反思）** 与 **My Rules（我的规则）** 不断贴合你的判断偏好。

### 规则是如何学习的

- **隐式强化（Clues → Rules）**：你不必刻意写规则。当你针对某类提醒回复“太晚了，应该一收到就告诉我”或“这类物流消息不用提醒我”时，Dreaming 会在当晚记录一条 **Clue（线索，仅观察不生效）**；当同类型反馈再次出现后，线索会自动升级为一条 **Shadow Rule（影子规则）**。
- **直接指示**：若你在对话中明确说出类别与期望方式（例如“客户回复邮件时立刻通知我”或“晚上 9 点后会议变更先记到清单，明天再看”），当晚一次 Dreaming 即可直接生成候选规则。

### 影子规则审核与权限边界（My Rules）

前往 **Settings › My Rules**（`/t/:tenantId/settings/my-rules`）可以完整掌控 Another Me 的主动行为边界：

1. **影子先行（Shadow before Active）**：新学到的规则默认处于 **Shadow（影子观察）** 状态，只会在后台对比“如果启用该规则会做何不同决定”，**绝不会擅自接管**。
2. **审查差异并转正（Review new rules）**：点击 **Review new rules**（`/settings/my-rules/review`）或单条规则的 **What this changes next**（`/settings/rule-changes/:ruleId`），查看真实历史事件中的决策差异（`Tell now` / `Follow up later` / `Stay silent`），确认无误后再点 **Promote** 启用，或留作观察、编辑文案、直接删除。重要规则还可以 **Pin（固定）**。
3. **显式行动授权（Mandate）**：即使规则已启用，Another Me 默认也处于 **Only remind（仅提醒）**。只有当你在某条生效规则上显式授权后，它才被允许进一步行动：
   - **Only remind**：仅按规则提醒或静默。
   - **Create a Work Item**：触发规则时自动创建工作项。
   - **Create and delegate**：自动创建工作项并委派给对应助手推进。
   - 规则详情页会完整记录每条规则下已执行过的授权动作，方便随时回溯或撤销授权。

### 夜间策展透明度、受保护永久规则与相处默契（自动成长）

- **Wiki 首页夜间策展状态卡**：前往 **Wiki** 首页即可查看 **Nightly memory curation** 状态卡——极简模式用直观语句展示最近备份时间，专家模式展示生效规则数、观察中影子规则数、待消化线索数以及最近一次夜间快照的文件数，并支持一键跳转至 **Recovery 快照** 或 **My Rules** 管理。
- **每日 Dream 裁剪与受保护永久规则**：后台 Dreaming 会按日执行自动记忆整理与渐进式容量上限裁剪，淘汰冗余过时条目并同步修正上下文占用面板中的提示词记忆体积遥测，避免工作记忆无限膨胀。对于 `MEMORY.md` 中带有显式保护标记（`[permanent]` / `[pinned]` / `[protected]` / `[keep]` / `[locked]` / `[immutable]` 或对应 HTML 注释）、工具链版本底线、环境变量锁定或常驻红线/偏好规则的条目，系统会自动标注 `[PROTECTED]`，严禁夜间 Dreaming 将其淘汰、降级或改写；若出现违规整理操作会被安全跳过而不影响其余有效整理提交。
- **相处默契（自动成长 / Working chemistry，仅桌面端，非 Labs）**：在 **Settings › My Rules**（Another Me 专属，顶部横幅明确声明软性格默契优先级**永远低于**上方硬规则与永久红线）以及每个助手右侧栏的 **Agent Info** 中，提供轻量级 sidecar 特质反思卡（纯网页访问时温和提示在桌面端查看管理）：
  - **自动成长与手动自省**：租户默认开启 **自动成长（Auto-grow）**（默认每 **3 天**复盘一次，可选 `每 3 / 7 / 14 / 30 天`），仅在同时满足冷却到期、累计至少 **12 条**直接人类消息且距上次发言已满 **30 分钟静默窗口**（保护提示词缓存）后自动运行；也可点击 **现在自省一次（Reflect now）** 跳过天数冷却与静默期立即自省（仍需 ≥ 12 条消息并受三层护栏约束）。
  - **容量与用户掌控**：每个助手最多沉淀 **15 条**简洁纯文本习惯（每条 ≤ 200 字），支持逐条 **锁定 / 解锁**（锁定条目不会被自动替换）、**删除**，以及针对被替换旧条目的 **恢复旧条（Restore previous）**。
  - **提示词缓存友好与本地隐私边界**：反思**绝不修改** `SOUL.md`、`## Never`、`## Permanent Rules` 或 `MEMORY.md`，仅在全新会话首轮或上下文压缩后以最低优先级 `<evolved-traits priority="lowest">` 注入一次（后续轮次零额外字节）；三层护栏自动拦截 PII/密钥、文件路径/命令、越权指令及与硬规则的冲突；数据仅存于本机 `0700`/`0600` 隔离目录，飞行模式下仅复用已加载本地模型（绝不联网、绝不冷唤醒待机模型）。

## 多助手管理

除 Another Me 外，你可以根据具体项目或工作领域创建任意数量的专职助手（General Agents），让它们各自拥有独立的指令（`SOUL.md`）、记忆、技能（Skills）、模型运行时与工作目录。

### 创建助手与 21 套内置场景模板

点击侧栏新建助手入口时，可以从 **21 套内置场景模板** 起步，也可以选择 **Blank Agent（空白助手）** 在首轮对话中定义角色。模板按 6 大领域分类：

| 分类                     | 内置场景模板                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- |
| **Coding（研发）**       | `Code Reviewer`、`PR Review Partner`、`Bug Reproducer`、`Dependency Watch`、`Upstream Fork Sync`、`CI Triage` |
| **Releases（发布）**     | `Release Notes`、`Release Readiness`                                                                          |
| **Support（支持）**      | `Support Triage`、`Issue Triage`、`Feedback Synthesizer`                                                      |
| **Planning（规划）**     | `Research Analyst`、`Linear Planner`、`Doc Gardener`、`Weekly Exec Brief`                                     |
| **Ops（运维）**          | `Incident Responder`、`On-Call Handoff`                                                                       |
| **Personal（个人效率）** | `Daily Standup`、`Email Digest`、`Meeting Prep`、`Feishu Office Assistant`                                    |

内置模板默认遵守两项安全护栏：

- **预设自动化默认关闭**：模板附带的定时巡检（如工作日早报、每周依赖审计等）导入后全部处于 **Disabled** 状态，需由你检查并手动启用。
- **先汇报、再外发（Report-first guardrails）**：所有涉及对外发邮件、发 Slack/飞书消息、提交 GitHub Review、合并 PR 或关闭 Issue 的模板，都内置了“先在房间内起草并等待确认”的约束规则。

创建向导中可为每个助手指定：所属的 **Local Computer**、**Runtime（Pi / Codex / Claude Code / Antigravity / Gemini CLI / Cursor CLI / OpenCode / Hermes / DeepSeek Harness 等 9 种原生运行时）**、具体 **Model** 以及 **Thinking effort（思考深度）**，也可在创建后随时从右侧栏 **Agent Info** 调整或更换头像（支持 24 款内置吉祥物形象与自定义图片上传）。

### 直聊助手共享背景资料卡（Background Card）

只有助手的创建者可以编辑**背景资料卡（Background card）**。助手处于活跃状态时，请在未归档的主直聊中填写项目目标、目标读者与长期约定，最多 **2,400 字**。助手会在不同对话与副对话中参考这份资料。**所有与该助手直聊的成员都能看到这张资料卡**，请勿填写私密信息。多端编辑发生版本冲突时，系统会保留你的当前草稿。

### 按电脑分组、分区与安全清理归档

- **按电脑分组与宿主机标签**：当工作区连接了多台电脑时，助手列表会显示宿主机标识（本机 / 远程 / 队友设备、在线/离线状态及当前运行时），方便确认每个助手将在哪台设备上读取文件与消耗算力。
- **自定义分区与置顶**：可将高频使用的助手置顶，或拖拽归入自定义项目分区，在消息列表顶部通过 `Running` 筛选或切换「按状态分组」快速定位正在干活的助手。
- **房间归档、安全清理与保留对话**：阶段性项目完成后可将对应房间归档，移出日常活跃列表；归档父房间时若存在子副对话，可选择**将副对话保留为独立对话**（保留原有成员），或随父房间一同归档并在恢复父房间时一并恢复。归档后的历史消息与文件依然保留且支持在已归档区**内联搜索**（离线降级为本地标题/摘要匹配），关联的自动化会自动进入只读停用状态；删除自动化定时计划时也会默认引导先暂停或删除计划而**完整保留房间内的全部历史对话**。

### My Helpers（「我的助手」按用途整理，全端支持）

**My Helpers** 现已完整落地于 **Web、Desktop 与 Android** 全端（后端 TeamHub / Node Services 与三端体验一致），让你无需理解底层工程术语，直接按生活与工作用途整理所有助手：

- **3 + 1 用途分类**：
  - **办一件事（`Get something done` / `goal`）**：围绕明确目标推进，支持在顶部工作条并行追踪多个目标与完成标准；点击 **Complete goal** 结项时可复盘总结，并选择性将有价值的经验交接给其他活跃助手（**默认全部不勾选**，仅复制你主动勾选的条目；若存在名称和描述完全相同的候选助手，系统会要求先点击查看并区分/改名，防止误交接；目标仍有进行中工作或待决事项时会阻止提前结项）。完成目标后助手仍保留在活跃列表中，也可随时发起 **New goal from experience**（仅携带确认后的经验条目，不带旧聊天记录、权限与提醒计划）。
  - **长期帮忙（`Ongoing help` / `ongoing`）**：持续跟进的长期助手；提醒默认关闭，须由你显式确认周期后才开启，并可随时在顶部工作条一键暂停。
  - **随时问（`Ask anytime` / `reference`）**：默认保持安静、不发主动提醒；在任意聊天中悬浮点击 **Save snippet** 即可把有用片段存入该助手的参考资料（或预览确认后直接新建一个助手），回答时会自动附上 **Sources used** 出处条，并支持直接挂载本机 **Obsidian Vault / Markdown 目录** 作为零拷贝参考源。
  - **已归档（`Archived`）**：收尾后的助手进入独立只读归档区，完整保留历史会话、目标与参考资料且可搜索。
- **一句话新建、相似去重与用途无损转换**：
  - 在 Web / Desktop 端可通过侧栏 `+` 按钮、极简模式 Recent Chats 下拉、全局搜索 `⌘K`（`New helper`）或 macOS 应用菜单 **New Helper…** 打开创建弹窗（底部仍保留 **Browse templates or import package** 入口通往 21 套场景模板与导入包）。
  - 用一句话描述需求后，系统会自动推荐最合适的用途并给出 1 个对应追问（完成标准 / 提醒节奏 / 优先查阅资料），同时自动提示工作区中已有的相似助手以便直接复用。
  - 侧栏顶部的筛选排序菜单支持随时切换 **Default order / By purpose / By computer** 分组视图；随时可点击 **Adjust helper** 修改助手用途（历史笔记与会话完整保留；从 `Ongoing help` 切离时默认勾选暂停活跃提醒，避免意外触发）。
- **三种生命周期动作清晰分离**：
  - **Remove from collaboration**：仅将该助手移出当前群聊协同，不影响助手本体、历史或独立运行；
  - **Archive helper**：当助手仍有运行中的任务时会阻止归档以防静默中断；归档后停止派发新任务并暂停全部活跃提醒，日后点击 **Restore** 恢复时**不会回补漏跑的定时任务**，且提醒保持关闭直到你再次确认；
  - **Delete helper permanently**：永久删除该助手。

### SkillsHub与本地Skill一键导入

前往 **Settings › 扩展 › Skills**（`/t/:tenantId/settings/skills`）或在任意助手右侧栏打开 **Skills** 子标签页，可集中管理平台内置 Skill（Platform library）、工作区 Skill 与本机导入的自定义 Skill：

- **一键导入、附加素材与历史版本无损恢复**：支持直接编写新的 `SKILL.md`、上传 Skill 包或从本机目录一键导入独立 Skill 清单（支持 Preview 渲染视图与 Source 源码视图切换；本地 Skill 来源标签已完整中文化为 `用户目录 / 仓库 / 投影目录`，描述 1,024 字符上限按完整字素簇截断绝不拆碎 Emoji）；编辑共享 Skill 时会为你创建并绑定私有版本，不改动原共享版本，且切换不同助手时行内编辑与版本恢复状态严格隔离。对于自己拥有且仍可编辑的技能，可以在详情页管理 **`assets/` 附加素材**（在线新建/编辑 ≤ 256 KiB 的 UTF-8 文本，或上传图片与 PDF 等本地文件，单文件 ≤ 8 MiB、打包总大小 ≤ 16 MiB，请勿包含密钥）。在 **历史版本** 中恢复仍可用的旧版时，系统会用当时的说明与素材**新建一个版本**，保留原有版本。若恢复操作指定了已绑定的助手，只有该助手会切换到新版本。未指定助手时，所有绑定保持不变。对于自己拥有且不超过 2 MiB 的技能版本，本次会话可缓存发布前的快照（每个技能最多 3 份）。历史记录或绑定加载失败时，仍可下载已缓存的快照。
- **按助手绑定与聊天内 `/skill` 预览**：在助手 **Skills** 面板或 Skills Hub 中可逐个开关、绑定或移除（变更于下一次运行生效；筛选框已支持匹配带前导 `/` 的展示名称）；在聊天流中点击 `/skill` 芯片可打开只读详情弹窗预览版本与指令说明（本机继承的 Skill 可一键跳转至对应助手的 Skills 抽屉查看）。

### 工作区共享MCP与工具扩展中心

设置侧栏现将 **MCP**、**Skills** 与 **工具** 统一收纳在 **扩展（Extensions）** 分组下：

- **工作区共享 MCP Hub（`/t/:tenantId/settings/mcp`）**：提供 **工作区共享（Workspace shared）** 与 **按 Agent 配置（By Agent）** 两个视图。你可以在工作区层添加 `Streamable HTTP`、`SSE` 或受控本地 `Stdio` MCP 服务器，开启共享继承的助手会自动获得这些能力，无需逐个重复配置；删除共享服务器会立即撤销所有继承助手的代理路由。外部 MCP 强制要求 `https://`，API Key 与令牌必须填入加密请求头或 **Bearer 令牌** 字段（拒绝写入 URL 查询参数或启动参数）；若本机启用了带 MCP 或 Skill 的 DeepSeek 扩展，**MCP** 与 **Skills** 页面也会以只读分区展示来源并标注重名防重复；企业模式下遵循组织安全策略（全局禁用或白名单限制）。
- **「工具」二级子菜单栏（`/t/:tenantId/settings/tools/*`）**：以二级侧栏集中承载 **9 项真实工具能力**——**电脑操作**（`computer-use`：macOS 权限体检、已授权桌面应用、屏幕指聊、CUA 人类介入自动暂停与实时操作接管）、**浏览器**（`browser`：Chrome 扩展连接与助手标签分组、隔离浏览器与已授权登录网站撤销）、**网络搜索**（`web-search`：密钥引擎、本地免费多引擎兜底与公网网页读取兜底）、**本地知识库**（`knowledge-vaults`）、**界面组件**（`ui-widgets`：活面板/置顶卡片与核心模块/Labs 双向同步开关）、**连接器与 Webhook**（`connectors`：OAuth 应用集成、Google 直连 OAuth、服务商密钥与入站 Webhook；在聊天输入框输入 `@` 也可通过「应用」标签直接发现并跳转连接未接入的外部应用）、**通用命令行工具（Shared CLI Tools，`cli-tools`）**、**凭据金库**（`credential-vault`：仅桌面端，通过操作系统钥匙串加密保存工具登录凭据）以及 **DeepSeek 扩展（`deepseek-extensions`）**。
  - **通用命令行工具（`/t/:tenantId/settings/tools/cli-tools`）**：由本机所有者**一次安装、所有助手共用**，免去逐个助手配置。内置 4 大分类 **19 款精选 CLI 工具**——协作与代码（`gh`、`linear`、`glab`）、知识与效率（`obsidian`、`opencli`、`rg`、`fd`、`yq`、`uv`、`just`、`rclone`、`all-cli`）、云与部署（`vercel`、`wrangler`、`railway`、`netlify`、`aws`）、容器与运维（`docker`、`kubectl`）。支持自动检测 Homebrew / npm 前置环境、`all-cli` 多账号/多集群上下文增强、按状态与精选筛选（日常模式默认聚焦精选工具）；清晰区分 **`已就绪` / `仅系统钥匙串`（解释沙箱无法读取系统钥匙串并提供文件凭证登录命令） / `仅宿主机与终端` / `需登录` / `离线检查`** 状态，支持一键在 LingerX Terminal 打开登录，以及带命令预览、实时输出与取消控制的安装/升级/卸载日志抽屉（飞行模式下仅做本地检测并暂停安装升级）。
  - **DeepSeek 扩展（`/t/:tenantId/settings/tools/deepseek-extensions`）**：在隔离环境中统一管理 DeepSeek Harness（`dsh`）的**官方内置扩展**（可离线开关）、**官方连接器**（自动检测并提醒与现有 LingerX 飞书/钉钉/企微/Notion/Linear 渠道或连接器的重复冲突）以及**高级/在线目录扩展**（执行**默认拒绝的环境变量白名单**自动剥离云 IAM、无关 LLM 密钥、VCS/注册表令牌及注入变量；Git 源强制要求公网 HTTPS 并锁定 **40 位完整 Commit SHA 或精确 SemVer 标签 `vX.Y.Z`**，拒绝 `main`/`HEAD`/`latest` 等浮动分支及 `file:`/`git+ssh:` 协议，并强制拦截安装期构建脚本与确认非工作区沙箱风险）。每次开关或安装都会自动执行**启动安全自检**（校验握手、只读保护与通道输出洁净度），异常时自动回退关闭以保障正常对话；并内置 Cordis 桥接补齐逐字流式回复与严格只读 Look Around 巡检。
- **活体收件箱与规则编辑器（Living Drop-Folder Autopilot，`Inbox/_RULES.md`，仅桌面端）**：在 **Settings › 系统 › 存储与文件 › 助手文件夹** 中，每个助手提供 **收件箱规则（Inbox rules）** 弹窗，复用 Markdown 所见即所得预览编辑器配置助手工作目录下的 `Inbox/_RULES.md`（YAML frontmatter + Markdown 指令，上限 128 KiB，默认 `enabled: false` 关闭）。启用后，Local Daemon 的 `os.Root` 沙箱隔离监听服务会自动监测该助手的 `Inbox/` 目录，经符号链接/大小安全过滤、SHA-256 去重与防抖合并为批次，以不可信数据信封（`ExternalUntrustedFile`）连同强制策略守卫（禁止改写系统配置、禁止绕过 Tier C 写入审批、遵循 `airgap_only` 断网要求）派发给助手处理，并将最终成果严格写入 `Outbox/`。
- **ACP 动态指令发现、Antigravity `/goal` 透传、Active Goal Bar 与目标模式守护**：当助手运行在 Antigravity 等 ACP 兼容运行时上时，本机守护进程会在探测与运行期间自动发现运行时通告的 `available_commands_update` 并经 TeamHub 同步至主聊天与线程面板的 `/` 双栏命令面板（详见 [02 · 房间顶栏、对话流与平静化信息呈现](./02-interface-and-modes.md#房间顶栏对话流与平静化信息呈现)）。Layer 1 引擎指令以结构化 `runtime_directives` 透传并由守护进程提升至 ACP 提示词首位（第 0 字节），绝不依赖自然语言正则匹配，同时对 `/usage` 实施统一拦截保护以防协议卡死。发送 Antigravity **`/goal` 目标模式** 指令时，输入框上方呈现带两级 **停止目标（温和收尾）/ 强制终止** 的 **Active Goal Bar**，Node Services 将后台等待空闲超时看门狗由默认 **15 分钟自动提升至 30 分钟**，持续追踪 `goal_state`（`active / completed / cancelled`）并与 LingerX 回复守卫协调确保多轮推进不误中断；遇到短暂入队失败时斜杠纠偏会自动重试而非丢弃。

## 本地知识库与ObsidianVault零拷贝挂载

前往 **Settings › 扩展 › 工具 › 本地知识库**（`/t/:tenantId/settings/tools/knowledge-vaults`，旧书签 `/t/:tenantId/settings/knowledge-vaults` 会自动跳转），或在任意助手详情页的 **Local Knowledge Vaults** 区块中，可将本机现有的 **Obsidian Vault** 或普通 **Markdown 文件夹** 零拷贝挂载为资源型知识源：

- **零拷贝原地索引与内置零配置文档解析**：LingerX 直接读取本地目录并在自身私有缓存中建立本地 SQLite FTS5 全文索引（支持中英文检索、Obsidian `[[wikilink]]` 双向链接与 `#tag` 标签统计），**绝不向你的 Vault 目录写入任何隐藏索引文件，也不会把原始笔记复制到远端服务端**。同时内置自动文档解析管线，无需外部密钥即可提取 **PDF 文本层、Office（`.docx` / `.xlsx` / `.pptx`）、Markdown、HTML、邮件、SVG 与压缩包** 中的文本（纯图片扫描 PDF 当前不启用 OCR）。
- **权限策略可控（默认严格只读）**：
  - **Read-only（默认推荐）**：助手仅可检索与引用，无法改动 Vault 中的任何文件；
  - **Controlled inbox write（受控收件箱写入）**：按需为单个 Vault 开放追加写入权限，且严格限定在指定的相对子目录内（如 `Inbox/LingerX`）。
- **挂载到助手与引用溯源**：
  - 点击 **Mount Obsidian Vault / Folder**（桌面端直接调起系统目录选择器，或通过本机 CLI 执行 `linger vault mount ~/Obsidian/Vault`）完成挂载与索引，并支持随时 **Reindex** 或 **Unmount vault**。
  - 在助手详情页点击 **Attach to Helper** 即可为指定助手绑定已挂载的 Vault；对话中命中的本地笔记会以 **Cited from Local Vault** 卡片展示出处，支持一键 **Open in Obsidian**、**Reveal in Finder / Folder** 或复制路径。
  - 设置页下方同时提供一键 **Install `linger` CLI to PATH**（在终端离线检索 Vault 或向助手提问，命令参考见 [06 · 个人日常工作流CLI：linger](./06-cli-and-troubleshooting.md#6-个人日常工作流clilinger)）以及复制 `linger://` 深度链接（协议与安全边界见 [05 · linger深度链接协议](./05-terminal-and-power-features.md#linger深度链接协议)）。

## 自动化Automations（旧称Routines）

点击左侧主导航 **Automations**（`/t/:tenantId/automations`），可以在一个全局管理中心统一查看并操控跨所有助手和房间的自动化任务（旧 `/t/:tenantId/routines` 链接会自动跳转，也可在任意房间的右侧栏 **Automations** 标签页中就地管理）。

### 支持的自动化类型

- **定时自动化（Recurring / Cron）**：按固定周期运行（如工作日 09:00 汇总未读邮件、每周五生成周报）。
- **一次性提醒（Once）**：在指定时间执行一次后自动标记为 `Done`。
- **PR 监控（PR watch）**：持续追踪 Pull Request 状态（显示尝试次数、等待推送、已合并、已关闭、可合并或需要负责人介入等状态）。
- **应用事件监听器（Listeners）**：依托已连接的外部应用持续监听事件并按规则触发。可用来源包括 GitHub、Linear、Slack、Webhook、Gmail、Outlook、飞书邮件和日历，事件规则最多添加 8 条并按“任一规则命中”触发。支持可选的前置检查（`Precheck`）以减少无效唤醒。
- **等待事件（Once wait）**：等待一次 GitHub、Linear、Webhook 或频道事件，可指定事件键、运行结论或等待时限。

### 管理操作

- 支持按状态筛选（`All` / `Active` / `Paused` / `Event wait` / `Listeners` / `Done`）、按助手/房间筛选以及关键词搜索；创建目标选择器与「定时升级为事件监听」推荐卡片会自动消歧同名房间与助手，错过运行宽限预设（`无 / 15 分钟 / 1 小时 / 6 小时`）已完整本地化。
- 支持 **By Agent / Room（按归属分组）** 与 **Next run（按最近触发时间排序）** 两种视图。
- 对任意激活中的自动化可一键 **Run now（立即执行一次）**、暂停/恢复、编辑指令或删除；处于归档房间中的自动化会标注 `Archived · Read-only`，需先恢复房间再编辑或运行。

### 保存前回放触发器变化

编辑自动化时展开 **Backtest changes**，选择最近 31 天内的时间范围并点击 **Compare triggers**，可在保存前比较已保存版本与当前草稿会新增、漏掉、重复或无法判定的事件。结果使用当前账号可见的已保留历史，显示时间、来源、事件类型与判断，不会运行助手、发起联网请求、创建消息或投递结果。修改触发器或时间范围会清空旧结果，点击 **Back to draft** 可回到编辑器。

### 运行记录、安静巡检轨迹与结果投递

自动化的 **Run history** 会区分 `succeeded`、`failed`、`canceled`、`skipped precheck`、`skipped overlap`、`skipped missed grace`、`skipped closed` 和 `quiet no change` 等结果，并显示折叠的后续事件数。默认采用安静更新策略，只有状态有变化时才发布；需要每次更新时可关闭 `Quiet`。无变化巡检后，界面会以低调的 **安静巡检轨迹胶囊（Quiet patrol trace pill）** 呈现最近一次核查时间（极简模式显示 `Quietly checked {time} · All clear`，专家模式附带自动化名称与总数；若外部事件源异常则提示 `Source needs check`），且极简模式的自动化详情抽屉已完整展示全部事件监听规则。结果可以回到原房间、线程，或通过受支持的外部目标（例如 `channel:<id>`、`linear:<issue>`）投递，Air-Gapped 或未授权的目标会明确标为阻断。

### 选中页面区域自动化设置预览

在 **Automations** 页面新增 **Selected page region（选中页面区域）** 只读设置预览：你可以在受控页面预览中点选目标区域或填写 CSS 选择器，预览文本或数值抽取结果与前后快照差异（页面其他无关区域的变化会自动忽略），设置复检频率（每 10 / 30 / 60 分钟）与“无变化时保持静默”，点击 **Set up scheduled rechecks** 直接带入现有定时自动化编辑器。该预览本身只读，不会在后台持久化抓取网页。

### 从示范到 Skill 与自动化

在聊天输入框的加号菜单、自动化页面或隔离浏览器预览中选择 **Show Assistant How**，可录制一次操作并生成可编辑的 Skill 卡片。录制最长 10 分钟，麦克风默认关闭，密码、验证码、令牌和凭证会替换为占位符。确认步骤、成功标准、失败回退和必须人工审批的动作后，可先用无副作用的样例试跑，再跳转到 Automations 编辑器。录制不会自动提交表单、付款或发送外部消息。

对于已有 Skill，前往 **Settings › Skills** 选择 **Test upgrade**，可用历史输入或样例建立最多 10 条本地回归用例，比较旧版与候选版的回复、建议动作和失败原因。试跑不能调用工具，只有全部用例通过且结果完整时才可采用候选版本。

> [!TIP]
> 此外，每个助手在右侧栏 **Agent Info › Look Around** 中还可独立配置 **Look Around** 只读巡检（周期性扫描工作区或频道并提出可执行建议，不会直接做破坏性写入）。

## 群聊协作、任务委派与知识沉淀

### 群聊、线程与多智能体团队（`team.md`）

- 点击创建群聊即可邀请多位专职助手（以及团队成员）进入同一个 **Group Room**，通过 `@` 提及唤醒特定助手发言或接力处理；支持在群聊中使用 **`@everyone`** 路由提及，并可在群聊内开启独立的 **Side Chat 线程** 推进支线讨论。
- 房间内的 **Collaboration（协同）** 面板除 `team.md` 协议文件外，新增 **工作流（Workflow）** 标签页：可为当前房间在本地保存**可复用的多助手工作流模板**——逐步骤指定负责助手、输入与输出约定、前置依赖（自动校验并拒绝循环依赖）、仅传递选定产物以及是否要求人工确认后才派发；发起前必须先 **预览数据流（Preview data flow）**，运行中支持暂停、继续、取消、步骤确认与失败步重试（原有审批卡片仍保留在 Tasks 中，预览界面不会代为批准）。
- 重要结论可右键 **Pin（置顶消息）**，集中沉淀在房间顶部的置顶栏中，方便随时查阅；支持表情回应（Reactions）、消息转发以及只读分享历史链接（`/shared-room-history`）。
- **Agent Ops Canvas 多助手态势画布与安全交接引擎**：
  - **2D 态势画布、冲突雷达、顺序排队与 `.canvas` 导出（Track B1，已接入 Web UI，位于 Labs `live-studio` 下的 `/t/:tenantId/studio#canvas`）**：聚合展示 `room / side_chat / agent / task / automation / approval` 6 类节点与 9 类关系连线，通过 **冲突雷达（Conflict Radar）** 自动识别并发活跃节点间的 4 类真实资源重叠——**`resource_lock`（资源锁，严重）**、**`worktree_overlap`（同 Git Worktree，严重）**、**`branch_overlap`（同可变分支，严重）** 与 **`workspace_overlap`（工作区路径重叠，警告）**；支持拖拽连线或一键按冲突建议创建 **顺序排队（Queue-After）** 依赖规则（自动拒绝自环与多跳环路、幂等防重复并在唤醒前二次校验房间权限），并支持导出严格白名单脱敏的 **JSON Canvas 1.0（`lingerx-ops-canvas.canvas`）**（多阶段擦除 API 密钥、令牌及本机路径）。
  - **实时交接连线与安全执行引擎（Track B2，当前仅 TeamHub 后端 API + OpenAPI 落地，Web 画布交互控件待后续接入）**：后端已实现 `handoff-wires` 安全交接派发引擎——默认强制 `requireOwnerApproval: true`（涉及企业策略锁、外链/Webhook、外部 IM 通道或跨私聊/多人共享房/跨主人信任域时无条件升档人工审批）、自动拒环与最大跳数封顶（默认 `5` 跳，24 小时血缘防循环），并在停用或删除连线时执行原子 **Cut-to-Cancel** 仅取消尚未启动的排队/待审任务而不强杀已运行下游任务。

### 后台任务委派、审批卡片与连接器权限边界

- **后台任务与默认 Steer 交互**：当任务耗时较长时，助手可将工作委派为后台 **Task**（显示在右侧栏 **Tasks** 与全局 **Live Center** 中），主聊天区依然可以继续对话——助手运行期间按 `Enter` 默认直接实时纠偏（**Steer**），按 `⌘↵` / `Ctrl+Enter` 则排队到本轮结束后发送（**Queue**，尚未被认领的排队消息可随时点击 **Withdraw to draft** 撤回至草稿）。
- **群聊新成员暂扣待发内容与联系人分享前审查**：当群聊加入新成员或成员范围发生变更时，系统会自动**暂扣待发内容**并提示你核对可见范围（可选择 **继续发送 / 修改后发送 / 取消**）；当需要向原聊天范围外的联系人分享文本、可约时间、文件或任务进度时，会弹出 **确认分享范围** 预览卡（明确列出对方将看到的内容，发送前若内容变更会自动失效要求重核），确认后才会分享，防止误泄露私密上下文。
- **多 Agent 验证汇总与回溯原出处**：当跨多个旁聊或委派任务并行核查同一主题时，聊天区会自动聚合成一张可折叠的 **验证汇总（Verification rollup）** 卡片——顶部汇总**共识 / 分歧 / 缺口 / 进行中**计数，逐项列出各助手核查范围、结论及原对话/外部证据链接，并支持一键点击 **回到原对话追问** 跳回对应旁聊或任务继续深挖（若原对话已归档、只读或处于离线状态，则诚实标注并展示已缓存的只读摘要）。
- **结构化审批卡片、已连接应用三级权限边界与常见 GitHub/Git 分级**：涉及文件修改、外部写入、权限申请或关键分叉决策时，助手会在房间内发出结构化 **Decision Card（决策卡片）**。对于已连接的外部应用（Connected Apps）与常见代码仓库操作，TeamHub 与本机守护进程按三级边界精细管控：
  1. **已知只读调用与纯只读 GraphQL 查询**（含显式白名单、`readOnlyHint` 以及只读 `LINEAR_RUN_QUERY_OR_MUTATION` / `GITHUB_RUN_GRAPH_QL_QUERY`）直接放行，安全准备性写入除连接设为 `always_ask` 外也自动放行；
  2. **非破坏性工作区写入与常规非默认分支 GitHub/Git 操作**：遵循按助手配置的 `write_policy`（`auto` / `always_allow` / `always_ask`）或可记忆中风险分类——包括显式指向**非默认特性分支**的 GitHub 文件更新/多文件提交（排除敏感仓库路径）、非默认分支引用删除，以及干净裸命令形态的非默认分支删除与受限单段名称的 `orca worktree rm`，同时消除独立 GitHub 工具调用的 Shell + Connected App 双重弹窗；批准已激活账号的连接授权卡时，支持一步授予访问并记忆 `always_allow`；
  3. **严格高危与不可逆保护（绝不降级）**：外发消息/邮件、删除、共享、未列明工具、**默认/受保护分支与标签（Tags）修改或删除、强推（`--force`）、`git branch -D`、`git worktree remove`、`gh pr merge`、敏感路径删除、带 `GIT_*` 环境变量或全局配置参数（`--git-dir`/`-c`/`-C` 等）及路径/包装装饰命令、企业策略锁以及外部非拥有者触发的写操作**一律暂停等待每次人工确认（`can_remember=false`），待处理态标注 `Strict approval · confirm each time`，与渐进式自动放行严格隔离。
- **过期重申与终态清晰化**：审批卡片过期后支持点击 **Request again**（仅向输入框填入脱敏后的重新申请草稿，绝不复用过期摘要锁或自动发送）；若助手自行绕开需求调用 `teamhub apps cancel-confirmation` 撤回卡片或你手动中止运行，卡片会立即呈现清晰终态（不再误导等待审批）。
- **Computer Use 进度截图直推私聊**：当助手通过桌面 GUI 操控（`ui_exec`）执行任务时，本地守护进程会自动对截屏去重并按两阶段节流（前 3 帧每 12 秒、第 4–15 帧每 30 秒，单次运行上限 15 帧）将实时进展图直推至助手与拥有者的**私聊房间**；服务端严格拒绝群聊、线程与非拥有者房间，防止桌面画面外泄或误唤醒其他助手。
- **Work Items 看板**：跨房间的大型工作可统一沉淀到 **Work Items 看板（`/t/:tenantId/dashboard`）**，追踪状态流转、关联 PR / Worktree / 终端以及外部唤醒源（如审批完成、Webhook、定时或配额恢复）。

### 协作文档、个人 Wiki、Personal Pulse 与记忆

- **协作文档（Room Documents）**：房间内内置基于 BlockNote + Yjs 的实时富文本文档，支持你与多个助手协同编辑、查看版本历史与行内评论；全部文档统一归集在 **Library**（`/t/:tenantId/library`）。
- **Living Wiki、无损版本回滚与置顶卡片（`/t/:tenantId/library/wiki`）**：夜间自动将绑定的文档、对话与会议编译为实体化知识图谱（Wiki 与 Pinned Live Cards 采用更清爽的扁平视觉层级；编译器现支持按页面规模动态缩放输出预算并在触发 `output_limited` 时自动进入紧凑恢复模式续写，编辑或合并实体追踪条目时强制保留最后一条行内 `[[source:...]]` 溯源引用），支持 **Wiki nightly lint** 矛盾检测、**Evolution timeline** 版本差异对比（Inline / Side by side）与 **无损版本回滚（恢复此版本）**——在确认弹窗中预览当前与目标版本 Diff 并通过乐观锁防并发覆盖，确认后以**追加新版本**的方式恢复内容（标注 `恢复自 v{version}` 溯源徽章，全部历史快照完整保留，底部浮现一键 **撤销** 条；若查看期间页面已更新或正在刷新则提示 **刷新并重新对比**）；同时支持在任意 Wiki 页面上直接点击 **Ask about this page**（向 Another Me 追问）或 **Dispatch to Agent**（附带页面上下文直接派发给专职助手）；在 **Public Garden** 导出弹窗中，除免费导出本地离线静态包或共享链接（`/s/garden/:token`）外，还可在通过本地密钥扫描后一键发布至 **LingerX Companion Hosted Public Garden**（详见 [05 · LingerXCompanion零知识同步与远程接入](./05-terminal-and-power-features.md#lingerxcompanion零知识同步与远程接入)）。
- **Personal Pulse（`/t/:tenantId/moments`、`ideas`、`goals`）**：基于本机多源信号（Personal Wiki、对话、文档、会议、Pocket Notes 与自动化）提供 **Moments（晨间/午间/晚间私密简报与关键要点）**、**Ideas（一键蒸馏本地信号火花）** 与 **Goals（目标契约版本、进度与信号匹配度推荐）**，现已完成中文停用词识别与全套简体中文本地化。
- **语音会议、按转写编辑音频与 Pocket Note**：支持实时录制会议并生成转录与摘要，可针对会议内容提问并转成后续待办；在会议记录阅读页还支持**按转写文本直接编辑会议音频**——勾选、调序或移除带时间戳的发言片段，在线 **试听选区（Preview selection）** 后 **导出本地剪辑（Export local cut）**，原始录音与转写记录保持完整不变。零散想法可随时记入当日 **Pocket Note**，再一键发给 Another Me 整理。
- **本地个人资料复习卡（Profile review cards）**：在 Wiki 或 Library 文档页面选中任意段落即可创建私密复习卡（集中管理页 `/t/:tenantId/library/review-cards`），支持 **问答（Question and answer）** 与 **挖空（Cloze）** 两种卡片、`Again / Hard / Good / Easy` 间隔复习评分（支持撤销评分）、暂停/隐藏以及 **Check sources** 原文变更提醒；所有卡片仅存本机浏览器，不发送至任何外部服务。
- **本地证据决策草稿（Decision drafts）**：在对话或文档中选中文本片段点击 **构建决策表（Build decision table）**，即可在本地整理带来源引用编号的对比决策表——自定义选项、指标权重（0–100 分，支持越高越好/越低越好、最低分与硬性约束检查）及证据类型（实测 / 主观 / 未知；缺失值保持未知不拉偏加权均分，平分保持未决由你拍板），支持保存本地草稿与快照，全程零外发。
- **记忆可控（Memory）**：你可以在 **Library** 查看每日/每周记忆总结，并通过工作区管理或 CLI（`teamhub memory forget`）移除不再希望保留的记忆条目。

### Library批量管理与回收站

**Library**（`/t/:tenantId/library`）现已支持完整的文件批量整理与安全回收流程：

- **大文件排序与快捷筛选**：列表支持按体积从大到小排序（**Sort by largest**），并提供 **大文件（>5 MB）**、**助手产出** 与 **未关联文档** 三项快捷筛选，方便迅速定位占用空间的文件。
- **批量操作与非空文件夹递归删除**：支持多选文档与文件夹执行批量移动或移入回收站（每批上限 200 项自动分批提交），并支持对**非空文件夹执行递归删除**（自动归并嵌套选区，防重复操作）。
- **8 秒一键撤销与回收站物理清理**：删除文档后底部会弹出 **8 秒一键撤销（Undo）** 提示；已删除文档先进入 **回收站（Trash）** 抽屉，可随时单个或批量恢复，也可勾选永久删除或点击 **清空回收站** 触发后端物理对象垃圾回收，真正释放本地磁盘空间（若清空确认期间回收站内容发生变动，系统会自动中止清理并刷新最新清单要求二次确认）。
- **直达统一存储管理**：点击 Library 顶栏的 **存储管理（Storage）** 按钮，可直接跳转到 **Settings › System › 存储与文件**（详见 [04 · 上下文占用与运行态监控](./04-local-models-and-privacy.md#上下文占用与运行态监控)）。

### 知识来源、冲突记忆与离线分享

- 在挂载的只读 Vault 中，Wiki 页面或周期报告可通过 **Track sources** 绑定到具体段落。笔记在外部编辑后选择 **Check source updates**，可以查看行号、版本摘要、段落差异并逐条保存、延后、撤销或锁定建议。位置变化不明确时需要人工确认，原始文件与已发布内容不会被自动改写。
- 在 Agent 的 **Memory › Check conflicting memories** 中，可比较同一字段的冲突事实，并选择保留一个、按 Room 使用不同值、输入替代值或延后。决定会记录在 Agent 文档和审计历史中，显式忘记操作优先级更高。
- 在加入的群组 Room 中打开 **Room settings › Share › Redact & share offline**，选择要分享的消息后先检查姓名、联系方式、路径、链接和疑似凭证，统一脱敏或别名处理，再下载 `conversation.txt`。文件只包含确认后的预览文本，不包含未选消息、消息 ID、附件、HTML 或原始别名表。

### Library 表格抽取与本地模型表格批处理

- **Library 表格抽取**：在 **Library › New › Extract a table from files** 中可一次选择最多 24 个 TXT、Markdown、DOCX 或文本 PDF 文件，设置最多 12 组文字、数字或日期标签，逐项查看原文行或 PDF 页码并修正冲突。结果可导出为 UTF-8 CSV，未解决的值保持为空，表格公式前缀会被转义。文件只在对话框打开期间读取，不会调用模型或导入 Library。
- **本地模型表格批处理（Process a table）**：本机所有者可在自有活跃助手的详情页打开 **Process a table**，粘贴带表头的 CSV/TSV 或导入 UTF-8 CSV（最多 **100 行、24 列、256 KB**），编写引用列名的任务模板并指定一个已启动的**本地模型**。可先点 **Try first N** 试跑样例确认效果后再批量执行剩余行，支持暂停、继续、取消、重试失败项与导出 CSV；执行过程仅把助手指令与当前行输入发给所选本地模型，不调用工具、不读取聊天记录、不回退云端，结果仅保留在当前浏览器直到清空或登出。

### Work Items 生命周期、本地承诺审查、规划与交付验收

- **Orca 级生命周期、等待依据与完成标准**：在 Work Items 详情或单聊工作项抽屉中，顶部展示清晰的 **Progress 阶段流转条**（进行中的托管任务会标注由运行中助手维护）；处于等待态时展示 **Waiting on（等待依据）** 卡片，集中呈现阻断原因（待审批 / 预算耗尽）、唤醒条件（`Wakes when`）、延后时间（`Snoozed until`）与关联监控的自动化数量（`Active watchers`）；**Done means** 卡片汇总明确的完成标准与通过进度（`{passed}/{total} passed`），下方时间线按 **Status change / Comment / Assignment / Update** 分类呈现。
- **本地承诺审查（Commitments）**：在 Work Items 更多菜单中打开 **Commitments**，可跨聊天或会议记录勾选最多 **32 条**消息/转写摘录交给本机模型扫描潜在承诺（或任选单条原文手动添加，无需模型），并在 **Review / My commitments / Waiting for replies / Archive** 四个视图中确认、合并原话引用、忽略、标记已履约或转为任务。所有本地记录与原话仅保存在当前浏览器直到退出登录，不会自动建任务或发提醒。
- **日计划排程（Plan my day）**：在 **Tasks › List / Board › Plan my day** 中为任务填写估时和可选截止时间，选择工作时段、午休以及本地 ICS 或已连接的 Google Calendar。规划在本机生成，确认后只保存当前计划，可拖动时间块、锁定固定工作并重新规划，也可 **Export ICS**。原任务和日历不会被修改。
- **用量预算（Usage budget）**：在 Task 侧栏或 Work Items 详情中打开 **Usage budget**，可按 Token 或执行秒数设置总预算。系统在达到 80% 时提醒，耗尽后暂停待执行工作并保留输入，使用 **Add and resume** 增加预算后继续。已开始的单轮调用可能超过上限，单轮内部工具不会被中途打断。
- **交付验收（Acceptance checklist）**：对需要人工验收的工作项，展开 **Acceptance checklist**，把文档、评论、结构化交付物或检查报告关联到每条标准。确认缺口后使用 **Request rework** 将缺口发回原助手，所有证据通过后再点 **Accept delivery**。
