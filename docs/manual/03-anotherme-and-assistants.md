# 03 · AnotherMe、多助手管理与日常协作

LingerX 以你的个人总协调者 **Another Me** 为核心，配合可按场景定制的专职助手（General Agents）、全局自动化（Automations，旧称 Routines）、多智能体群聊以及共享的个人 Wiki 与记忆体系，帮助你把零散沟通转化为持续推进的工作流。

## AnotherMe的定位与核心能力

**Another Me** 是 LingerX 中专属于你的首席个人智能体，拥有与普通专职助手不同的全局协调能力：

- **默认首选入口**：每次打开 LingerX（尚无上次停留房间记录时）都会直接进入你与 Another Me 的私聊房间；桌面的 **Quick Ask / Dispatch** 以及微信、iMessage 等外部通道也均直接桥接到 Another Me。
- **跨源记忆与个人 Wiki**：读取并整合你授权接入的邮件、日历、Slack、会议记录、文档与对话，每晚将重要事实、偏好与决策沉淀为个人 Wiki 实体图谱，让工作区中的其他助手都能检索到最新背景。
- **主动感知与静默时段（Quiet Hours）**：主动跟进截止日期、日程变更与关键回复，在非紧急事务上保持克制，并在夜间静默时段只记录不打扰。
- **团队编排与任务委派**：面对复杂任务时，Another Me 可以调动现有专职助手或新建缺失角色，编写共享的 `team.md` 协同方案，将耗时工作委派到后台子任务，同时保持前台与你的对话流畅响应。
- **Side Chat（并行侧聊）**：在私聊中按下 `⌘⌥S`（Windows/Linux 为 `Ctrl+Alt+S`）即可开启独立的 **Side Chat**，把临时支线问题与主对话隔离，不污染主上下文。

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

创建向导中可为每个助手指定：所属的 **Local Computer**、**Runtime（如 Pi / Codex / Claude Code 等）**、具体 **Model** 以及 **Thinking effort（思考深度）**，也可在创建后随时从右侧栏 **Agent Info** 调整或更换头像（支持 24 款内置吉祥物形象与自定义图片上传）。

### 按电脑分组、分区与归档生命周期

- **按电脑分组与宿主机标签**：当工作区连接了多台电脑时，助手列表会显示宿主机标识（本机 / 远程 / 队友设备、在线/离线状态及当前运行时），方便确认每个助手将在哪台设备上读取文件与消耗算力。
- **自定义分区与置顶**：可将高频使用的助手置顶，或拖拽归入自定义项目分区，在消息列表顶部通过 `Running` 筛选快速定位正在干活的助手。
- **房间归档与只读回看**：阶段性项目完成后可将对应房间归档，移出日常活跃列表；归档后的历史消息与文件依然保留且可搜索，关联的自动化会自动进入只读停用状态，随时可一键恢复房间继续对话。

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

## 本地知识库与ObsidianVault零拷贝挂载

前往 **Settings › Knowledge Vaults**（`/t/:tenantId/settings/knowledge-vaults`），或在任意助手详情页的 **Local Knowledge Vaults** 区块中，可将本机现有的 **Obsidian Vault** 或普通 **Markdown 文件夹** 零拷贝挂载为资源型知识源：

- **零拷贝原地索引**：LingerX 直接读取本地目录并在自身私有缓存中建立本地 SQLite FTS5 全文索引（支持中英文检索、Obsidian `[[wikilink]]` 双向链接与 `#tag` 标签统计），**绝不向你的 Vault 目录写入任何隐藏索引文件，也不会把原始笔记复制到远端服务端**。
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

- 支持按状态筛选（`All` / `Active` / `Paused` / `Event wait` / `Listeners` / `Done`）、按助手/房间筛选以及关键词搜索。
- 支持 **By Agent / Room（按归属分组）** 与 **Next run（按最近触发时间排序）** 两种视图。
- 对任意激活中的自动化可一键 **Run now（立即执行一次）**、暂停/恢复、编辑指令或删除；处于归档房间中的自动化会标注 `Archived · Read-only`，需先恢复房间再编辑或运行。

### 保存前回放触发器变化

编辑自动化时展开 **Backtest changes**，选择最近 31 天内的时间范围并点击 **Compare triggers**，可在保存前比较已保存版本与当前草稿会新增、漏掉、重复或无法判定的事件。结果使用当前账号可见的已保留历史，显示时间、来源、事件类型与判断，不会运行助手、发起联网请求、创建消息或投递结果。修改触发器或时间范围会清空旧结果，点击 **Back to draft** 可回到编辑器。

### 运行记录、安静策略与结果投递

自动化的 **Run history** 会区分 `succeeded`、`failed`、`canceled`、`skipped precheck`、`skipped overlap`、`skipped missed grace`、`skipped closed` 和 `quiet no change` 等结果，并显示折叠的后续事件数。默认采用安静更新策略，只有状态有变化时才发布；需要每次更新时可关闭 `Quiet`。结果可以回到原房间、线程，或通过受支持的外部目标（例如 `channel:<id>`、`linear:<issue>`）投递，Air-Gapped 或未授权的目标会明确标为阻断。

### 从示范到 Skill 与自动化

在聊天输入框的加号菜单、自动化页面或隔离浏览器预览中选择 **Show Assistant How**，可录制一次操作并生成可编辑的 Skill 卡片。录制最长 10 分钟，麦克风默认关闭，密码、验证码、令牌和凭证会替换为占位符。确认步骤、成功标准、失败回退和必须人工审批的动作后，可先用无副作用的样例试跑，再跳转到 Automations 编辑器。录制不会自动提交表单、付款或发送外部消息。

对于已有 Skill，前往 **Settings › Skills** 选择 **Test upgrade**，可用历史输入或样例建立最多 10 条本地回归用例，比较旧版与候选版的回复、建议动作和失败原因。试跑不能调用工具，只有全部用例通过且结果完整时才可采用候选版本。

> [!TIP]
> 此外，每个助手在右侧栏 **Agent Info › Look Around** 中还可独立配置 **Look Around** 只读巡检（周期性扫描工作区或频道并提出可执行建议，不会直接做破坏性写入）。

## 群聊协作、任务委派与知识沉淀

### 群聊与多智能体团队（`team.md`）

- 点击创建群聊即可邀请多位专职助手（以及团队成员）进入同一个 **Group Room**，通过 `@` 提及唤醒特定助手发言或接力处理。
- 房间内的 **Collaboration（协同）** 面板与 `team.md` 协议文件，可让参与同一任务的多个助手共享同一份目标、分工与交接约定。
- 重要结论可右键 **Pin（置顶消息）**，集中沉淀在房间顶部的置顶栏中，方便随时查阅；支持表情回应（Reactions）、消息转发以及只读分享历史链接（`/shared-room-history`）。

### 后台任务委派与审批卡片（Decision Cards）

- 当任务耗时较长时，助手可将工作委派为后台 **Task**（显示在右侧栏 **Tasks** 与全局 **Live Center** 中），主聊天区依然可以继续对话或随时通过 `⌘⇧↵` / `⌥↵`（Windows/Linux 为 `Ctrl+Shift+Enter` / `Alt+Enter`）实时纠偏（Steer）运行中的助手。
- 涉及文件修改、外部写入、权限申请或关键分叉决策时，助手会在房间内发出结构化 **Decision Card（决策卡片）**，由你审批通过、拒绝或补充指示后继续推进。
- 跨房间的大型工作可统一沉淀到 **Work Items 看板（`/t/:tenantId/dashboard`）**，追踪状态流转、关联 PR / Worktree / 终端以及外部唤醒源（如审批完成、Webhook、定时或配额恢复）。

### 协作文档、个人 Wiki 与记忆

- **协作文档（Room Documents）**：房间内内置基于 BlockNote + Yjs 的实时富文本文档，支持你与多个助手协同编辑、查看版本历史与行内评论；全部文档统一归集在 **Library**（`/t/:tenantId/library`）。
- **Living Wiki（`/t/:tenantId/library/wiki`）**：夜间自动将绑定的文档、对话与会议编译为实体化知识图谱，并支持 **Wiki nightly lint** 矛盾检测、**Evolution timeline** 版本差异对比（Inline / Side by side），以及在任意 Wiki 页面上直接点击 **Ask about this page**（向 Another Me 追问）或 **Dispatch to Agent**（附带页面上下文直接派发给专职助手）；在 **Public Garden** 导出弹窗中，除免费导出本地离线静态包或共享链接（`/s/garden/:token`）外，还可在通过本地密钥扫描后一键发布至 **LingerX Companion Hosted Public Garden**（详见 [05 · LingerXCompanion零知识同步与远程接入](./05-terminal-and-power-features.md#lingerxcompanion零知识同步与远程接入)）。
- **语音会议与 Pocket Note**：支持实时录制会议并生成转录与摘要，可针对会议内容提问并转成后续待办；零散想法可随时记入当日 **Pocket Note**，再一键发给 Another Me 整理。
- **记忆可控（Memory）**：你可以在 **Library** 查看每日/每周记忆总结，并通过工作区管理或 CLI（`teamhub memory forget`）移除不再希望保留的记忆条目。

### 知识来源、冲突记忆与离线分享

- 在挂载的只读 Vault 中，Wiki 页面或周期报告可通过 **Track sources** 绑定到具体段落。笔记在外部编辑后选择 **Check source updates**，可以查看行号、版本摘要、段落差异并逐条保存、延后、撤销或锁定建议。位置变化不明确时需要人工确认，原始文件与已发布内容不会被自动改写。
- 在 Agent 的 **Memory › Check conflicting memories** 中，可比较同一字段的冲突事实，并选择保留一个、按 Room 使用不同值、输入替代值或延后。决定会记录在 Agent 文档和审计历史中，显式忘记操作优先级更高。
- 在加入的群组 Room 中打开 **Room settings › Share › Redact & share offline**，选择要分享的消息后先检查姓名、联系方式、路径、链接和疑似凭证，统一脱敏或别名处理，再下载 `conversation.txt`。文件只包含确认后的预览文本，不包含未选消息、消息 ID、附件、HTML 或原始别名表。

### Library 的表格抽取

在 **Library › New › Extract a table from files** 中可一次选择最多 24 个 TXT、Markdown、DOCX 或文本 PDF 文件，设置最多 12 组文字、数字或日期标签，逐项查看原文行或 PDF 页码并修正冲突。结果可导出为 UTF-8 CSV，未解决的值保持为空，表格公式前缀会被转义。文件只在对话框打开期间读取，不会调用模型或导入 Library。

### Work Items 的规划、预算与交付验收

- 在 **Tasks › List / Board › Plan my day** 中为任务填写估时和可选截止时间，选择工作时段、午休以及本地 ICS 或已连接的 Google Calendar。规划在本机生成，确认后只保存当前计划，可拖动时间块、锁定固定工作并重新规划，也可 **Export ICS**。原任务和日历不会被修改。
- 在 Task 侧栏或 Work Items 详情中打开 **Usage budget**，可按 Token 或执行秒数设置总预算。系统在达到 80% 时提醒，耗尽后暂停待执行工作并保留输入，使用 **Add and resume** 增加预算后继续。已开始的单轮调用可能超过上限，单轮内部工具不会被中途打断。
- 对需要人工验收的工作项，展开 **Acceptance checklist**，把文档、评论、结构化交付物或检查报告关联到每条标准。确认缺口后使用 **Request rework** 将缺口发回原助手，所有证据通过后再点 **Accept delivery**。
