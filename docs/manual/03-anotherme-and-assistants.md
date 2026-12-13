# 03 · AnotherMe、多助手管理与日常协作

LingerX 以你的个人总协调者 **Another Me** 为核心，配合可按场景定制的专职助手（General Agents）、全局自动化例程（Routines）、多智能体群聊以及共享的个人 Wiki 与记忆体系，帮助你把零散沟通转化为持续推进的工作流。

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

- **预设例程默认关闭**：模板附带的定时巡检（如工作日早报、每周依赖审计等）导入后全部处于 **Disabled** 状态，需由你检查并手动启用。
- **先汇报、再外发（Report-first guardrails）**：所有涉及对外发邮件、发 Slack/飞书消息、提交 GitHub Review、合并 PR 或关闭 Issue 的模板，都内置了“先在房间内起草并等待确认”的约束规则。

创建向导中可为每个助手指定：所属的 **Local Computer**、**Runtime（如 Pi / Codex / Claude Code 等）**、具体 **Model** 以及 **Thinking effort（思考深度）**，也可在创建后随时从右侧栏 **Agent Info** 调整或更换头像（支持 24 款内置吉祥物形象与自定义图片上传）。

### 按电脑分组、分区与归档生命周期

- **按电脑分组与宿主机标签**：当工作区连接了多台电脑时，助手列表会显示宿主机标识（本机 / 远程 / 队友设备、在线/离线状态及当前运行时），方便确认每个助手将在哪台设备上读取文件与消耗算力。
- **自定义分区与置顶**：可将高频使用的助手置顶，或拖拽归入自定义项目分区，在消息列表顶部通过 `Running` 筛选快速定位正在干活的助手。
- **房间归档与只读回看**：阶段性项目完成后可将对应房间归档，移出日常活跃列表；归档后的历史消息与文件依然保留且可搜索，关联的例程会自动进入只读停用状态，随时可一键恢复房间继续对话。

### My Helpers（「我的助手」按用途整理）与跨端进度说明

当前 `main` 分支已经合入了 **My Helpers** 后端能力（TeamHub / Node Services / OpenAPI 契约）以及 **Android 伴侣端完整 UI**：

- **按三种新手友好用途分组**：**办一件事（`goal`）**（围绕明确目标推进并可清晰收尾交接）、**长期帮忙（`ongoing`）**（持续跟进、确认后才开启提醒）、**随时问（`reference`）**（绑定参考资料、按需查阅并附出处、不自动打扰）。
- **一句话新建与经验交接（Handoff & Intake）**：在 Android 端支持用一句话描述目标自动推荐用途，并在目标完成归档时挑选有价值的经验条目交接给其他助手；已归档助手在独立归档区只读保留，随时可搜索或恢复。
- **当前平台边界**：上述独立的「我的助手（My Helpers）」按用途视图目前已完整上线于 **Android 端**（及后端 API）；**Web / Desktop 端**当前通过上文所述的侧栏助手列表、21 套模板、按电脑分组、自定义分区、归档与 Agent 导出/导入管理多助手（Web 端独立的 My Helpers 专属视图仍在后续演进中）。

## 例程Routines与自动化

点击左侧主导航 **Routines**（`/t/:tenantId/routines`），可以在一个全局管理中心统一查看并操控跨所有助手和房间的自动化任务（也可在任意房间的右侧栏 **Routines** 标签页中就地管理）：

### 支持的例程类型

- **定时例程（Recurring / Cron）**：按固定周期运行（如工作日 09:00 汇总未读邮件、每周五生成周报）。
- **一次性提醒（Once）**：在指定时间执行一次后自动标记为 `Done`。
- **PR 监控（PR watch）**：持续追踪 Pull Request 状态（显示尝试次数、等待推送、已合并、已关闭、可合并或需要负责人介入等状态）。
- **应用事件监听器（Listeners）**：依托已连接的外部应用（如邮件、代码仓库、日程、Webhooks）持续监听事件并按规则触发，支持可选的前置检查（`Precheck`）以减少无效唤醒。

### 管理操作

- 支持按状态筛选（`All` / `Active` / `Paused` / `Event wait` / `Listeners` / `Done`）、按助手/房间筛选以及关键词搜索。
- 支持 **By Agent / Room（按归属分组）** 与 **Next run（按最近触发时间排序）** 两种视图。
- 对任意激活中的例程可一键 **Run now（立即执行一次）**、暂停/恢复、编辑指令或删除；处于归档房间中的例程会标注 `Archived · Read-only`，需先恢复房间再编辑或运行。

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
- **Living Wiki（`/t/:tenantId/library/wiki`）**：夜间自动将绑定的文档、对话与会议编译为实体化知识图谱，并支持 **Wiki nightly lint** 矛盾检测、**Evolution timeline** 版本差异对比（Inline / Side by side），以及在任意 Wiki 页面上直接点击 **Ask about this page**（向 Another Me 追问）或 **Dispatch to Agent**（附带页面上下文直接派发给专职助手），还可导出或同步知识花园（Knowledge Garden / 外部分享链接 `/s/garden/:token`）。
- **语音会议与 Pocket Note**：支持实时录制会议并生成转录与摘要，可针对会议内容提问并转成后续待办；零散想法可随时记入当日 **Pocket Note**，再一键发给 Another Me 整理。
- **记忆可控（Memory）**：你可以在 **Library** 查看每日/每周记忆总结，并通过工作区管理或 CLI（`teamhub memory forget`）移除不再希望保留的记忆条目。
