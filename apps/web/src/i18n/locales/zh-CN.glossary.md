# Simplified Chinese (zh-CN) Glossary

House-style terminology and non-mechanical phrasing decisions shared by Web, Desktop, and Mobile catalogs (`apps/web/src/i18n/locales/zh-CN.json`, `apps/desktop/src/i18n/locales/zh-CN.json`, and `mobile/internal/i18n/locales/zh-Hans.json`); mechanical rules such as forbidding `您` and ASCII `...` are enforced in `catalog.test.ts`.

## Stay in English

- Product & features: `LingerX`, `TeamHub`, `Agent`, `Room`, `Runtime`, `Skill`, `Another Me`, `Wiki`
- Tools & apps: `CLI`, `PowerShell`, `npm`, `Node.js`, `Claude Code`, `Codex`, `Pi`, `Antigravity`, `Lark`, `lark-cli`
- Technical & provider terms: `API`, `URL`, `BYOK`, `PDF`, `Markdown`, `PR`, `Base URL`, `tokens`, `Dense`, `MoE`, `Read All`, `Write All`, `Issue` (Linear)
- `Local Computer` stays English only when naming the background program; use `本地电脑` for the machine itself.

## Key Disambiguations

| English                                    | Chinese                               | Disambiguation                                                              |
| ------------------------------------------ | ------------------------------------- | --------------------------------------------------------------------------- |
| Computer / Local Computer (machine)        | 电脑 / 本地电脑                       | Hardware machine, not the background program                                |
| Mobile App / Relay / Pairing / Bean        | 手机端 / 中继 / 配对 / Bean           | Matches `GLOSSARY.md`; avoid 同步服务器 / 绑定                              |
| Memory (Computer vs Agent)                 | 内存 vs 记忆                          | Never mix RAM with Agent memory                                             |
| Topics (Meeting vs Wiki)                   | 议题 vs 主题                          | Meeting agenda topics vs Wiki topics                                        |
| Create (menu vs confirm button)            | 新建 vs 创建                          | Menu entry opens flow; button commits                                       |
| Allow/Deny vs Approve/Decline              | 允许/拒绝 vs 批准/拒绝                | Permission prompt vs approval card                                          |
| Token vs API key                           | 令牌 vs API 密钥                      | Session/auth token vs provider key                                          |
| Read aloud / engine / model / voice        | 朗读 / 朗读引擎 / 朗读模型 / 音色     | Avoid bare `TTS 引擎` / `TTS 模型`                                          |
| Dictation / Cloud dictation (Soniox)       | 听写 / 云端听写（Soniox）             | Avoid bare `Soniox 云端`                                                    |
| Thinking / Thinking effort / Reasoning     | 思考深度                              | Unified across Agent settings                                               |
| Thread / Messages / Chat / Direct chat     | 话题 / 消息 / 对话 / 私聊             | Distinct UI scopes                                                          |
| Library / Connectors / Space / Workspace   | 资料库 / 连接器 / 空间 / 工作区       | Distinct navigation concepts                                                |
| Automation / Automations                   | 自动化                                | Unified product term; never `Routine` / `例程` / `例行` / `定时任务`        |
| Wake / Watch / Pause / Enable (Automation) | 唤醒 / 监听 / 暂停 / 启用             | Automation lifecycle verbs                                                  |
| Research Analyst / Code Reviewer           | 研究分析员 / 代码审查员               | Starter Agent names                                                         |
| New Agent                                  | 新 Agent                              | Default name of a blank general Agent                                       |
| Action menu / menu section                 | 操作菜单 / 菜单分组                   | Context actions and their optional labeled groups                           |
| Shortcut / danger action                   | 快捷键 / 危险操作                     | Keyboard hint and destructive action terminology in menus                   |
| Archive (Assistant / Side Chat / Room)     | 归档此助手 / 归档此旁聊 / 归档此 Room | Always name the archived object; use `查看已归档旁聊` for read-only history |
| Do not disturb (mentions / Room)           | 免打扰设置 / 免打扰                   | Unified notification quieting copy in conversation menus                    |
| Read-only assistant profile                | 查看助手资料…                         | Read-only fallback when `canEdit` is false (Another Me / non-creator)       |
| Helper grouping / No grouping              | 助手分组 / 不分组                     | Avoid `默认排序` to prevent collision with `智能默认`                       |
| Close pane vs Terminate process            | 关闭窗格（保持后台运行） / 终止进程   | Distinguish safe layout detach from destructive process termination         |
| Hide meeting record                        | 隐藏此会议记录                        | Hides from personal Meetings list only; others keep access                  |

## Style

- Prefer short, natural Chinese phrasing over literal word-for-word English translations.
- Omit trailing periods on labels, buttons, headings, and menu items; keep Chinese full-width periods (`。`) on complete sentences.
- Put a single space between CJK characters and adjacent Latin words or numbers where natural.

## Cross-Platform Governance (`zh-CN` vs `zh-Hans`)

Enforced in CI by `scripts/zh-glossary-governance.test.ts` across Web, Desktop, and Mobile (`mobile/internal/i18n/locales/zh-Hans.json`):

- **Universal canonical terms**: `LingerX` (never legacy `Linger` or `linger://pair`), `Another Me` (never `Anotherme`), `Automation` -> `自动化` (never `Routine` / `Routines`, `例程`, `例行`, or bare `定时任务`), `Pocket Notes` -> `随手记` (never `便笺` or bare `笔记`), `Mobile Companion` -> `移动端伴侣` (never `手机伴侣`), `Open Pairing` -> `开启配对` (never `打开配对`), `Revoke` -> `撤销` (never `吊销`), `Computer use` -> `电脑操作` (never `桌面操作`).
- **Upstream legal attribution exception (`upstreamAttribution.*`)**: Product UI copy always uses `LingerX`; only the dedicated `upstreamAttribution.*` namespace may explicitly name upstream `Linger` to comply with Modified Apache License 2.0 Section 1(b).
- **Platform domain split (`Agent` / `Room`)**: Web/Desktop keep English and forbid `智能体` / `房间`; Mobile localizes them and forbids bare English `Agent` / `Room`.

| Concept         | Web & Desktop (`zh-CN`) | Mobile (`zh-Hans`) |
| --------------- | ----------------------- | ------------------ |
| Agent           | `Agent`                 | `智能体`           |
| Executing Agent | `执行 Agent`            | `执行智能体`       |
| Room            | `Room`                  | `房间`             |
