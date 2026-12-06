# Simplified Chinese (zh-CN) Glossary

House-style terminology and non-mechanical phrasing decisions shared by Web, Desktop, and Mobile catalogs (`apps/web/src/i18n/locales/zh-CN.json`, `apps/desktop/src/i18n/locales/zh-CN.json`, and `mobile/internal/i18n/locales/zh-Hans.json`); mechanical rules such as forbidding `您` and ASCII `...` are enforced in `catalog.test.ts`.

## Stay in English

- Product & features: `LingerX`, `TeamHub`, `Agent`, `Room`, `Runtime`, `Skill`, `Routine`, `Another Me`, `Wiki`
- Tools & apps: `CLI`, `PowerShell`, `npm`, `Node.js`, `Claude Code`, `Codex`, `Pi`, `Antigravity`, `Lark`, `lark-cli`
- Technical & provider terms: `API`, `URL`, `BYOK`, `PDF`, `Markdown`, `Base URL`, `tokens`, `Dense`, `MoE`, `Read All`, `Write All`, `Issue` (Linear)
- `Local Computer` stays English only when naming the background program; use `本地电脑` for the machine itself.

## Key Disambiguations

| English                                  | Chinese                           | Disambiguation                                 |
| ---------------------------------------- | --------------------------------- | ---------------------------------------------- |
| Computer / Local Computer (machine)      | 电脑 / 本地电脑                   | Hardware machine, not the background program   |
| Mobile App / Relay / Pairing / Bean      | 手机端 / 中继 / 配对 / Bean       | Matches `GLOSSARY.md`; avoid 同步服务器 / 绑定 |
| Memory (Computer vs Agent)               | 内存 vs 记忆                      | Never mix RAM with Agent memory                |
| Topics (Meeting vs Wiki)                 | 议题 vs 主题                      | Meeting agenda topics vs Wiki topics           |
| Create (menu vs confirm button)          | 新建 vs 创建                      | Menu entry opens flow; button commits          |
| Allow/Deny vs Approve/Decline            | 允许/拒绝 vs 批准/拒绝            | Permission prompt vs approval card             |
| Token vs API key                         | 令牌 vs API 密钥                  | Session/auth token vs provider key             |
| Read aloud / engine / model / voice      | 朗读 / 朗读引擎 / 朗读模型 / 音色 | Avoid bare `TTS 引擎` / `TTS 模型`             |
| Dictation / Cloud dictation (Soniox)     | 听写 / 云端听写（Soniox）         | Avoid bare `Soniox 云端`                       |
| Thinking effort / Reasoning              | 思考强度                          | Unified across Agent settings                  |
| Thread / Messages / Chat / Direct chat   | 话题 / 消息 / 对话 / 私聊         | Distinct UI scopes                             |
| Library / Connectors / Space / Workspace | 资料库 / 连接器 / 空间 / 工作区   | Distinct navigation concepts                   |
| Wake / Watch / Pause / Enable (Routine)  | 唤醒 / 监听 / 暂停 / 启用         | Routine lifecycle verbs                        |

## Style

- Prefer short, natural Chinese phrasing over literal word-for-word English translations.
- Omit trailing periods on labels, buttons, headings, and menu items; keep Chinese full-width periods (`。`) on complete sentences.
- Put a single space between CJK characters and adjacent Latin words or numbers where natural.
