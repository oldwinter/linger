# 06 · CLI 工具、日志诊断与常见问题排查

本章汇总当前 `main` 分支中已合入的全部本机命令行工具（CLI）、日志存放与轮转机制、一键脱敏诊断包导出流程，以及面向真实错误场景的常见故障排查手册。

## 本机CLI工具参考

### 1. Local Computer 管理命令：`linger-computer`

`linger-computer` 负责把当前电脑连接到 LingerX（或自托管 TeamHub），管理本地后台守护进程、常驻系统服务、编码运行时登录与健康自检。所有命令均支持 `--config <path>` 指定自定义配置文件（独立安装默认路径：macOS/Linux 为 `~/.local/share/linger/computer/config.json`，Windows 为 `%LOCALAPPDATA%\Linger\Computer\config.json`）。

| 命令                                                                            | 说明与常用选项                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-computer login [options]`                                               | 在浏览器完成授权、保存设备凭证并启动守护进程。支持 `--web-url <origin>`、`--name <name>`、`--enabled-runtime <type>`（可重复）、`--token-stdin`、`--gateway-url <wss-url>` 及各运行时可执行路径覆盖（`--codex-path` / `--claude-path` / `--pi-path` / `--antigravity-path` / `--gemini-path` / `--cursor-path` / `--opencode-path` / `--hermes-path` / `--dsh-path`） |
| `linger-computer auth status [--json]`                                          | 显示已保存的站点、Computer ID、工作区与 Gateway 授权状态                                                                                                                                                                                                                                                                                                              |
| `linger-computer daemon start\|stop\|restart\|status`                           | 管理后台守护进程。`stop` 支持 `--if-idle`（仅空闲时停止）与 `--stop-models`（同时停止已加载的本地模型和语音 sidecar）；`status` 支持 `--json`                                                                                                                                                                                                                         |
| `linger-computer daemon drain (--enter \| --exit) [--reason <reason>] [--json]` | 开启或解除可逆更新排空栅栏（让进行中的任务自然完成，新任务暂停入队而不失败）                                                                                                                                                                                                                                                                                          |
| `linger-computer daemon logs [-f] [-n <lines>]`                                 | 查看或实时跟踪守护进程日志（默认最近 200 行）                                                                                                                                                                                                                                                                                                                         |
| `linger-computer daemon runners [inspect\|stop <agent-id>]`                     | 列出、检查或停止正在运行的 Agent runner                                                                                                                                                                                                                                                                                                                               |
| `linger-computer daemon service list\|start\|stop`                              | 管理守护进程托管的子服务                                                                                                                                                                                                                                                                                                                                              |
| `linger-computer service install\|uninstall\|status\|restart`                   | 安装或管理开机常驻操作系统服务（macOS `LaunchAgent` / Linux `systemd --user`；Windows 下 `--dry-run` 生成 Task Scheduler XML）。支持 `--dry-run`、`--keep-awake`（macOS `caffeinate -i -s`）、`--label <id>`、`--state-dir <path>`、`--force`、`--json`。详见 [docs/headless-service.md](../headless-service.md)                                                      |
| `linger-computer runtime check [name] [--live] [--json]`                        | 检查 9 种运行时（`codex\|claude\|pi\|antigravity\|gemini\|cursor\|opencode\|hermes\|dsh`）的安装、登录与协议兼容性，无需先登录或启动守护进程。指定名称时，退出码为 `READY` 0、`NOT_INSTALLED` 13、`AUTH_REQUIRED` 11、`INCOMPATIBLE` 14、`ERROR` 1。省略名称时，任一项为 `READY` 即返回 0，否则返回 13。用 `--live` 测试真实模型应答                                  |
| `linger-computer runtime login <name>`                                          | 在当前终端以与守护进程一致的环境启动指定订阅制运行时完成登录，退出后自动复检                                                                                                                                                                                                                                                                                          |
| `linger-computer bot-import preview\|apply`                                     | 安全扫描并导入外部 OpenClaw / Hermes / Orca 机器人非敏感文件（`SOUL.md`、`MEMORY.md`、`skills/*.md`），自动阻断并脱敏密钥；`apply` 需显式指定 `--candidate <id> --confirm`                                                                                                                                                                                            |
| `linger-computer google status\|scopes\|connect\|disconnect`                    | 管理本机直连 Google OAuth（Gmail / Calendar / Drive，使用 RFC 7636 PKCE + `127.0.0.1` 临时回调，无需第三方中转）；客户端密钥仅通过 `--client-secret-stdin` 传入并加密落盘                                                                                                                                                                                             |
| `linger-computer doctor [--json] [--prune]`                                     | 全面检查安装完整性、配置、网络连通性、Herdr / Herdr Core 与运行时状态；加 `--prune` 可清理本机设备注册信息                                                                                                                                                                                                                                                            |
| `linger-computer version`                                                       | 查看 CLI 版本号                                                                                                                                                                                                                                                                                                                                                       |

### 2. 在线安装器：`lingerx-installer`（源码保留）

> [!NOTE]
> 自统一单包发布策略起，GitHub Releases 不再附带独立 `LingerX-Installer` 产物；日常桌面端一行命令安装请改用官方下载页脚本 `https://lingerx.oldwinter.top/install.sh`（macOS / Linux）与 `install.ps1`（Windows，全部通过 `LINGERX_DRY_RUN=1`、`LINGERX_VERSION`、`LINGERX_INSTALL_DIR`、`LINGERX_MIRROR_URL` 等环境变量定制，详见 [01 · 下载与安装方式](./01-quickstart.md#下载与安装方式)）。本工具源码仍保留在 `apps/web-installer/`，供自建部署、镜像测试或维护旧版安装环境时使用。

用于桌面端签名在线安装、无头自动化部署、镜像测试与卸载（保留用户数据）：

```bash
# 查看版本与内置 Ed25519 公钥指纹
lingerx-installer --version

# 仅验证签名清单并打印完整网络下载计划
lingerx-installer --dry-run

# 指定渠道、镜像与可选组件执行静默安装并启动
lingerx-installer --channel stable --mode expert --components voice,computer-use --mirror auto --yes --launch

# 卸载应用本体文件（保留 ~/.lingerx 及用户数据）
lingerx-installer --uninstall
```

常用参数：`--mode simple|expert`、`--components <csv>`、`--mirror auto|global|cn`、`--mirror-url <url>`、`--channel stable|daily|latest|beta|canary`、`--feed-url <url>`、`--manifest-url <url>`、`--signature-url <url>`、`--public-key-file <path>`、`--install-dir <path>`、`--audit-file <path>`、`--ui auto|cli|native`、`--no-shortcuts`、`--json`、`--yes`。

### 3. Docker Compose 本地模型引导脚本：`install.sh` / `install.ps1`

仓库内置的跨平台引导脚本（`scripts/install/install.sh` 与 `scripts/install/install.ps1`）适用于自托管 Docker Compose 部署后的本机接入与日常运维：

```bash
./scripts/install/install.sh --help
./scripts/install/install.sh --status      # 查看本地模型与 linger-computer 状态
./scripts/install/install.sh --up          # 启动已安装的本地模型并刷新 linger-computer
./scripts/install/install.sh --connect     # 仅安装并连接 linger-computer
./scripts/install/install.sh --remove      # 卸载本地模型服务（保留已下载权重文件）
./scripts/install/install.sh --remove --purge  # 卸载并清理已下载权重与缓存
```

### 4. 工作区与智能体能力 CLI：`teamhub`

`teamhub`（`apps/teamhub-cli`）是面向智能体与高级用户的工作区命令行接口，所有子命令均支持 `--help`（离线帮助）、`--schema`（离线 JSON Schema 输入输出定义）、`--json`（机器可读输出）、结构化错误恢复建议（含 `suggested_command`，已加固阻止 `cmd.exe` 单引号拆分、PowerShell 智能引号、UNC 路径与 NTFS ADS）、输出体积预算控制以及写操作幂等恢复参数 `--operation-id <value>`；写命令统一支持 **`--dry-run`** 预演计划与原子并发保护 **`--expected-version <token>`**（若实时状态发生漂移则返回 HTTP `409 version_conflict`）。主要命令族包括：

- **身份能力、自检、事件流与本地 MCP 服务器**：
  - `whoami --capabilities` / `doctor` / `capabilities search <query>`：自检当前身份权限、能力清单与工作区连通性并按关键词检索可用命令；
  - `wait approval <request-id> [--timeout <dur>] [--interval <dur>]` 与 `events tail`：事件驱动等待审批完成与 NDJSON 实时事件流订阅；
  - `brief today`、`room catchup --room-id <id>` 与 `skills preflight`：聚合今日工作简报、房间补课摘要与技能前置依赖检查；
  - **`mcp serve`**（本地统一 MCP 服务器）：支持 `--transport stdio`（默认）或仅限回环的 `--transport http`（仅允许 `127.0.0.1` / `::1` / `localhost` 并强制 `--auth-token` / `TEAMHUB_MCP_AUTH_TOKEN` Bearer 鉴权），暴露 3 个渐进发现元工具、只读 `linger://` 资源、Tier C 审批桥接与动作回执；传入 **`--read-only`** 可在本地严格限定仅执行 Tier A 只读命令，拦截所有宿主机读取与写入卡片命令。
- **助手与工作区**：`agent`（`list / get / create / update / dispatch / templates / avatar / look-around / package export|import`）、`room`（`create / invite / members / collaborate / handoff / protocol / catchup`）、`side-chat`（`list / create / update / recap / compare / delete`，用于管理私聊与群聊侧聊线程；写操作仅限 Meta 聊天上下文，不支持在委派 Task 中修改）、`message`（`send / read / search / direct / ask-user / card / emoji`——其中 `message send` 默认发往当前配置房间，支持 `--thread <id>` 发往房间线程、不支持位置参数或 `--inbox`，且**不能在 Task 上下文中发消息**，Task 应通过 `message read` 查阅历史并在最终回复中汇报；`message read` 支持 `--inbox` 读取 `room:` / `thread:` / `task:` / `meta:` / `taskmeta:` 地址）、`task`（`create / check / send / stop / update`）、`work-item`（`list / get / create / update / close`）、`automation`（`list / create / update / enable / pause / run / runs / cancel-run / delete / watch-pr`，`routine` 仍为兼容别名）。
- **本地模型、离线 OCR 与隐私**：`models`（`list / status / download / cancel / load / unload / switch / remove / byok / mirror / magpie / kit / accel get|set / custom list|probe|install|import|remove`）、`ocr <image> [--model <id>] [--json]`（在已放置的 Local Computer 上通过 ONNX Runtime + PP-OCRv6 100% 离线识别 PNG/JPEG/WebP/BMP/TIFF 图片文字，上限 12 MiB）、`privacy`（`status / policy set / glossary / vault clear / savings`）、`system status`。
- **终端与电脑控制**：`computer hc ...`（`status / machines / ls / run / exec / send / read / ask / keys / interrupt / kill / rm / file-read / file-write / file-edit / templates`）、`computer permissions status|request`、`browser connect`。
- **知识、图片画廊、会议工作区、目标、文档与记忆**：`docs`（文档读写、文件与图片存取、评论，以及新增与 Web Library 完全对齐的 **`docs search <query> | --query <text> [--limit <1-100>] [--cursor <token>]`** 全文检索、**`docs storage`** 云端存储汇总与 Top 20 大文档统计——严格不含宿主机数据库体积，均为 AnotherMe 专属 Tier A 只读命令，以及 **`docs trash list`**、**`docs trash move <id> | --document-id <id>... | --document-ids <csv>`**（1–200 篇，Tier B 可逆）、**`docs trash restore <id>`**（Tier B）与 **`docs trash purge (--all | --document-id <id>... | --document-ids <csv>) [--rationale <reason>]`**（Tier C 不可逆永久清理，强制经 Sponsor 确认卡 `docs.trash.purge` 并返回退出码 `6`，`--dry-run` 仅返回预演计划退出码 `0`），写命令均支持 `--dry-run`、`--expected-version` 与 `--operation-id`）、**`gallery`**（`list / hide / restore / restore-all / clear`，与 Web 跨对话图片画廊完全对齐，支持 `--dry-run` 与 `--expected-version`）、**`meetings`**（`list [--cursor <cursor>] [--limit <1..100>]` 列出个人会议及摘要状态 `ready / pending / unavailable`、`regenerate <capture-id>` 幂等重生成纪要，以及与 Anarlog 会议工作区全量对齐的 **`memo get|set`**、**`transcript get|edit`**、**`speakers set|delete`**、**`hide`**、**`templates list|create|update|delete|favorite`**（`list` 为 Tier A 只读，`create`/`update`/`favorite` 为 Tier B，`delete` 为 Tier C 需 Sponsor 确认卡且绑定级联摘要防 TOCTOU）、**`series-defaults set|delete <calendar-series-id>`**（Tier B，按周期日历系列配置或移除默认模板与篇幅）与 **`preferences get|set`**（读写自动总结开关、默认模板/篇幅、Auto 格式说明与变量及个人默认说话人配置），所有写命令均支持 `--dry-run`、`--expected-version` 与 `--operation-id`）、`pulse goals [--status <all|active|paused|achieved|archived>]`（仅 Another Me 只读查询个人目标、已锁定验收检查点与执行边界，创建/编辑/删除目标仍严格仅限用户在界面操作）、`wiki`（`sync / propose / export-garden`）、`knowledge`（`search / read`）、`memory forget`、`personal-profile`、`account-profile`、`tracking-items`。
- **连接器与外设**：`apps`（含 `connect / search / execute / auto-reminders list|set` 以及 **`cancel-confirmation <interaction-id>`**，用于撤回已不再需要审批的待决 `connector_write` 或 `connection_auth` 卡片并标记为 `withdrawn_by_agent`）、`channel`、`webhook`、`web`、`mcp list`、`github`、`gmail`、`outlook`、`feishu-mail`、`gcal`、`outlook-calendar`、`gdrive`、`slack`、`notion`、`figma`、`image-gen`、`video-gen`（慢速本地视频生成任务在 CLI 超时后保留任务状态便于恢复查询）、`jury`（Labs）。

自动化相关命令支持 `daily`、`weekly`、`every_n_minutes`、`once`、`cron`、`rrule`、`once_wait` 和 `event_listener` 类型。创建或更新时，`--on` 可以重复传入持久事件规则，单次等待可用 `--wait-source`、`--wait-key`、`--wait-run`、`--wait-kind` 和 `--wait-conclusion` 限定事件，`--work-item` 可关联工作项，`--runs-in` 选择原房间、新线程或全新会话，`--results-to` 选择房间、线程、无投递或受支持的外部目标。`--precheck` 返回非零时会跳过唤醒，默认 `--quiet` 只发布有变化的更新，必要时可使用 `--no-quiet` 或 `--fail-loud`。写入命令仍需遵守权限审核，尤其是 `--precheck` 和 Webhook 写入。

### 5. 服务端与企业运维 CLI

- **`teamhub-account`**（`apps/teamhub/cmd/account`）：单机/自托管部署初始化管理员账号与重置密码（如 `teamhub-account create-owner --email ... --password-stdin`）。
- **`lingerx-license-tool`**（`apps/teamhub/cmd/license-tool`）：企业离线 Ed25519 许可证与合规审计验证工具，包含四个子命令：
  - `keygen`：生成 Ed25519 签发密钥对；
  - `issue`：签发离线 `.lingerx-license` 信封；
  - `verify`：离线校验许可证签名与有效期状态；
  - `verify-audit`：离线校验导出的企业审计报告（同时支持传统审计导出与企业控制台导出的 `ComplianceReport` JSON）的 SHA-256 哈希链完整性与统计摘要一致性（支持 `--expected-org` 与 `--expected-head` 校验）。

### 6. 个人日常工作流CLI：linger

`linger`（别名 `lingerx`，源码位于 `apps/computer/local-daemon/cmd/linger` 与 `internal/lingercli`）是面向个人终端工作流的本机快捷命令工具。在 LingerX Desktop 中前往 **Settings › Knowledge Vaults** 点击 **Install `linger` CLI to PATH** 即可一键安装（macOS / Linux 写入 `~/.local/bin/linger` 与 `lingerx`；Windows 写入 `%LOCALAPPDATA%\Programs\LingerX\bin\linger.cmd` 与 `lingerx.cmd`）。所有命令均支持 `--help` 与 `--json`，其中 `vault` 与 `airgap` 直连 Local Computer Daemon 属主私有控制套接字，**完全离线可用**：

| 命令                                                         | 说明与常用参数                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger open [agent] [--print-url] [--json]`                 | 通过 `linger://` 唤起 LingerX Desktop，或直接跳转到指定 Agent / Helper；`--print-url` 仅输出协议链接不自动打开                                                                                                                                            |
| `linger ask <agent> "<prompt>" [options]`                    | 向指定助手的私聊房间直接提问并等待回复；支持 `--vault <id-or-name>`、`--file <relpath>`（须同时指定 `--vault` 并校验路径在已挂载 Vault 内）、`--open`（仅在桌面端安全预填不自动发送）、`--no-wait`、`--timeout <sec>`、`--json`                           |
| `linger agents list [options]`                               | 列出工作区中的助手与 My Helpers；支持 `--purpose one_time_goal\|ongoing_help\|on_demand_qa`、`--status active\|archived\|all`、`--query <text>`、`--json`                                                                                                 |
| `linger vault list\|status\|reindex\|search\|mount\|unmount` | 离线管理并检索本地挂载的 Obsidian Vault / Markdown 目录：`mount <path> [--name <label>] [--mode read_only\|append_inbox] [--inbox <relpath>]`、`search <query> [--vault <id-or-name>] [--tag <tag>] [--limit <n>]`、`status/reindex/unmount <id-or-name>` |
| `linger airgap status\|on\|off [--json]`                     | 直接通过本地控制套接字查看或切换纯本地飞行模式（Air-Gapped Mode）                                                                                                                                                                                         |
| `linger version`（或 `-v` / `--version`）                    | 查看 `linger` CLI 版本号                                                                                                                                                                                                                                  |

## 日志路径与脱敏诊断包导出

### 日志存放位置与自动轮转规则

- **LingerX Desktop 桌面端日志**：存放在 `<userData>/logs/` 下：
  - macOS：`~/Library/Application Support/LingerX/logs/`
  - Windows：`%APPDATA%\LingerX\logs\`
  - Linux：`~/.config/LingerX/logs/`
  - 桌面主进程日志按 UTC 日期写入 `desktop-YYYYMMDD.log`（JSON Lines 格式），单文件上限 **10 MB**、最多保留 **3 份轮转**、自动清理超过 **14 天** 的历史日志；子进程守护日志写入 `computer-daemon.log`（单文件上限 **5 MB**、最多 3 份轮转），文件权限均为 `0600`。
- **快速打开或复制日志**：
  - 托盘菜单点击 **Show Logs** 直接在系统文件管理器打开日志目录；
  - 托盘菜单点击 **Copy Recent Logs** 自动脱敏后复制最近日志到剪贴板；
  - 前往 **Settings › About**（`/t/:tenantId/settings/about`）可展开 **技术信息与更新诊断明细（Technical & update diagnostics）** 查看已完整中文本地化的本地电脑运行时状态（运行态与桥接态）及最近检查错误分类，并一键点击 **保存诊断信息（Save Diagnostics）**、**复制排障信息（Copy troubleshooting info，复制的纯文本摘要保留英文以便提交 GitHub Issue）** 或 **反馈问题（Report a problem）**。

### 导出或发送脱敏诊断包（Diagnostics）

当你遇到安装失败、服务启动异常或需要提交 GitHub Issue 协助排查时，可通过 **托盘菜单 › Save Diagnostics… / Send Diagnostics…**、**Settings › About** 或引导界面中的 **Report issue** 生成诊断压缩包：

- **体积上限保护**：单文件截断保留最新 **8 MB**，总包不超过 **48 MB** 且最多 **200 个文件**（本地模型运行日志最多 5 个文件、单个上限 256 KB）。
- **硬性排除清单（绝不打包）**：自动跳过所有 `.env` / `*.env`、`*.input.json`、`*.key` / `*.pem` / `*.p12` / `*.sqlite` / `*.db` / `*.dump`、文件名含 `credential` 或 `secret` 的文件，以及 `api-key`、`byok.json`、`gateway.json`、`unified-gateway-secret.json`、`daemon-identity.json`、`credential.json`、`local-account.json`、`postgres-password`、`auth.json`、`cookies`、`devices.json`、`device-sessions.json`、`tls-key.pem`、`companion-vault.key`、`companion-entitlement.jwt`、`companion-recovery.txt`、`id_ed25519` / `id_rsa` / `id_ecdsa`、`.netrc` / `.npmrc` / `.git-credentials` 等凭证文件。
- **文本深度脱敏**：在打包前对保留的日志与状态文本执行正则脱敏，清除 PEM 私钥块、JSON 敏感字段、Cookie / Authorization / `x-api-key` 请求头、URL 中的 userinfo 与敏感查询参数、常见云厂商与平台密钥前缀（如 `sk-lx-`、`sk-`、`ghp_`、`AKIA`、`hf_`、JWT 等），并将本机家目录路径替换为 `~`；本地模型引擎实时运行日志同样会自动遮蔽常见邮箱与用户主目录路径。

### 单次失败运行只读诊断导出包（Failure diagnostics）

当某次助手运行异常失败时，无需打包整机日志，可直接在右侧活动侧栏（Agent Live Activity）中点击 **Failure diagnostics（失败诊断）**：

- 只读展示该次运行的 **已提交事件时间线**、**最早可证实失败点**、**影响范围**、**未知项**与**已提交投递记录**，**绝不重放任何操作**；
- 支持按需勾选是否包含时间线、失败详情以及本地 Run/Room ID（默认**不勾选**本地标识符）；
- 点击 **Export redacted package** 导出的包会自动对 Bearer Token、`sk-` / `ghp_` / `github_pat_`、私钥块及 URL/JSON 敏感字段脱敏。

### 开发者模式调试面板与调用链（Trace）导出

在 **Settings › 通用** 开启 **开发者模式** 后，既可从任意 Agent 回复菜单或活动侧栏点击 **查看调用链（Inspect trace / Trace）**，也可直接打开三页签只读 **开发者调试面板（Developer Debug Panel）**：

1. **调用链（Traces）**：浏览近期运行记录并按全部/运行中/失败筛选，进入瀑布视图按 `All / Prompt / Model / Tools & MCP / Errors` 过滤 Span、一键 **跳至首个错误（Jump to first error）**、查看耗时/TTFT/Token 拆分/KV 命中与工具数，并支持 **Copy summary** 或 **Export JSON**（默认脱敏密钥与私密路径，可按需勾选是否附带本地 ID）。
2. **运行态与健康（Runtime & Health）**：集中查看 Client ID、App/Shell/Electron/Chrome/Node 版本、服务端与 Local Daemon 状态、本机自动化（CDP）回环监听状态、飞行模式状态与活跃操作数；支持一键 **Open DevTools**（仅桌面端）、**Open logs folder**、开启浏览器控制台 `linger.roomDiagnostics` 渲染计时日志以及保存诊断包。
3. **事件与错误（Events & Errors）**：查看当前房间的失败/中断运行与近期本机网络活动事件，并支持在顶栏一键导出脱敏 JSON 快照。

## 常见问题排查手册

### 1. 本地模型无法下载、无法启动或提示硬件不支持

- **提示 NVIDIA CUDA 驱动过旧**：本地模型需要满足引擎最低 CUDA 版本的显卡驱动（无需安装完整 CUDA Toolkit）。请通过引导页提示的驱动更新入口或 NVIDIA App 升级显卡驱动，重启后点击 **Check again**。
- **提示 AMD / Intel 显卡或未检测到受支持 GPU**：当前托管本地模型仅支持 Apple Silicon Mac 与 NVIDIA GPU。请改用 **Model API key（BYOK）**（可连接本机已有的 Ollama / LM Studio 服务）或 **Subscription** 订阅制运行时。
- **提示显存/内存不足（`Not enough free memory` / `Other programs are using GPU memory`）或 oMLX HTTP 503 Metal OOM**：关闭占用显存或内存的大型应用，或在 **Settings › Models** 中先停止其他已加载模型（或点击 **Start** 时的自动释放内存选项），再重新加载。集中式 **MemoryArbiter** 会统一协调主对话、多模态 Worker 与统一网关的 24 GiB 本地内存租约准入；当 Apple Silicon 上的 oMLX 返回结构化 HTTP 503 `omlx_metal_oom` 时，可按降档建议启用 KV 缓存压缩、缩短上下文长度或改用更轻量量化档位；若托管本地视觉模型（VLM）因显存不足或视觉投影器启动失败，Daemon 会先排空释放失败占用内存并在 **Settings › Models** 给出 5 分钟有效的 **改用纯文字继续** 确认卡（仅本机以 `skip_vision_encoder` 重载，绝不改用云端）；若体检提示升级外部 oMLX，可按建议运行 `brew install --cask omlx`。
- **Apple 芯片本地生图（`mflux`）提示 `image_security_floor_blocked`**：为修复历史 Pillow 高危漏洞（`GHSA-5x8w-8jj5-q52h`），本地 `mflux` 图像生成强制校验本机运行时满足 **Python >= 3.11** 与 **Pillow >= 13.0.0**（无法核验时默认 fail-closed 拦截）。请先确认安装 Python ≥ 3.11，再运行 `uv tool install --force 'mflux>=0.25.0' --with 'pillow>=13.0.0'`（或带 `--python '>=3.11'`）完成升级后重试。
- **下载缓慢、外置卷空间误判或模型搬迁恢复**：前往 **Settings › Models** 将下载源切换为 **ModelScope**（或配置自定义镜像），然后点击 **Resume** 断点续传（下载现已强制校验完整度、206/200 断点暂存与磁盘空间预检）。oMLX 运行时现已精确探测所配置模型目录所在分区的真实剩余空间，不再在副盘/外置盘上误报空间不足。若模型目录搬迁中断或取消，恢复提示会保留在打开中的搬迁卡片内（不将本机原始路径写入浏览器持久化存储，刷新页面后仅保留最近一次搬迁记录；日常模式下请在本机切至工程模式查看保留文件位置）。

### 2. 端口冲突或服务健康检查失败

- **桌面端提示本地模型端口被占用**：关闭正在占用对应本地网关端口的程序后点击 **Check again**。
- **Docker Compose 或开发模式服务异常**：使用健康检查端点快速定位哪个服务未就绪：

```bash
curl --fail http://localhost:3000/healthz   # Web 前端
curl --fail http://localhost:8080/healthz   # TeamHub 核心服务
curl --fail http://localhost:4319/readyz    # Node Services (Agent / Document)
curl --fail http://localhost:4321/readyz    # 辅助运行时服务
```

- 若 Docker Compose 端口被占用，重新运行 `./scripts/install/install.sh`（需 Docker Compose 2.24.4+），脚本可自动挑选空闲端口并保存至 `.local/compose.ports.yml`。

### 3. 电脑离线、登录过期或设备身份冲突

- 托盘状态显示 `Sign-in Expired · Reconnect This Computer` 或 `Computer Identity Conflict`：
  - 桌面端直接点击托盘菜单 **Reconnect This Computer**（若冲突提示指向重复设备注册，请先在 **Settings › Computers** 中移除重复条目）。
  - 命令行部署请执行 `linger-computer doctor` 检查配置、令牌与 Gateway 连通性（该命令默认**不会**重置设备身份），必要时再执行 `linger-computer login` 重新授权。
- **Antigravity 令牌/限流冷却与 Cursor 发现**：Linux 或无系统钥匙环环境下已自动兼容新版统一 OAuth 文件令牌（`antigravity-oauth-token-unified*`）并同步至隔离目录；当 Antigravity 处于限流冷却期且本地缓存配额过期或缺失时，守护进程会自动探测 `agy usage --json`（或在 Settings 刷新账号时同步探测），一旦确认新周期已有真实余量即自动解除冷却（飞行模式下跳过探测）。Cursor CLI 路径探测现已正确跳过 `agent-host*` 用户名家目录前缀，避免误判为外部隔离路径。

### 4. 全局快捷键无法触发或与其他软件冲突

- 前往 **Settings › Shortcuts › Desktop global shortcuts** 检查是否显示冲突提示（说明该热键已被其他应用占用），点击 **Change shortcut** 重新录制组合键（需包含 `Cmd`/`Ctrl` 或 `Alt`），或先通过托盘菜单直接打开 **Quick Ask / New Note**。
- 在浏览器中使用 Web 版时，全局热键（`⌘⌥Space`、`⌘⌥⇧N`）与恢复关闭侧栏标签（`⌘⇧T`）受浏览器限制不可用，需使用 LingerX Desktop。

### 5. 更新卡住、等待空闲、3+1 热更新或需要回退

- 当有正在运行的任务或语音会话时，自动更新会进入 `Waiting for Idle` 状态以防打断工作（LingerX 桌面端与本地守护进程已支持在 macOS、Linux 与 Windows 桌面壳更新期间保持后台运行时存活，待空闲后平滑切换）。你也可在托盘或 **Settings › About** 中选择等待自然空闲、点击 **Stop Tasks & Update Now**（桌面端会记录 `force_switch_update` 提示并通过多 Bot 重启恢复机制平滑暂挂活跃任务后再切换，多波次排队恢复按电脑持续在线时间计时，避免后序助手被误判过期），或点击 **Cancel Waiting** 暂缓更新。
- **断点续传自动重试、跨重启暂存复用、Windows 签名一致性与退出时安装更新**：更新下载采用 `.part` 分块文件与 HTTP Range / ETag `If-Range` 断点续传，遇到网络或代理抖动时会自动重试（默认连续失败上限 **8 次**、总计最多 **64 次**、最长 **15 分钟**，且 15 分钟总截止时限优先于单次空闲超时）；失败后保留本地已下载断点缓存，已验签的全量壳更新元数据会持久化至 `staged-update.json`，跨重启自动恢复 `ready` 状态且零字节重复下载（仅校验和或 Ed25519 验签失败时才清除重建）。Windows 暂存更新现已强制校验全量 SHA-256、zip 归档双向映射、Junction/硬链接防逃逸守卫、Electron `original-fs` 原始 `app.asar`、Ed25519 清单绑定与 UTF-8 宿主/目标 Authenticode 签名者一致，冷启动更新弹窗请求也会缓冲待就绪后呈现。当已验签壳更新处于等待态时，用户主动退出桌面端（含 macOS `⌘Q`、应用菜单、Dock 退出与托盘退出）会弹出 **退出并安装更新（Quit and Install Update）** 确认框，安全停止本地服务后原地完成安装，下次打开即为新版本（当桌面托管的运行时代理处于活跃状态时，壳重启存活模式自动失败关闭以防残留孤儿代理）。后台静默检查的网络错误不再频繁弹窗打扰；点击 **Settings › About** 中的 **更新日志（What's new）** 直接打开版本更新日志弹窗，不再误触发检查更新。
- 仅涉及本地模型引擎或 Python 运行时（`localmodels`）的增量更新采用 **3+1 双轨后台静默热切换**，不会弹窗也不重启主服务；若某版引擎包切换失败，桌面端会自动写入本地 `localmodels-denylist.json` 并独立回退，不会连带回滚 Web 或后端。
- 若主应用更新后启动异常，LingerX 桌面端具备自动回滚机制，并在 **Settings › About** 中展示回滚提示与原因。
- 若身处代理计费或限流网络，可在 **Settings › About** 关闭 **Download updates automatically**，并按需配置 **GitHub download mirror**（如 `https://gh-proxy.org`，Ed25519 签名与 SHA-256 校验仍强制生效）。

### 6. Herdr Core 集成终端提示未安装或未运行

- 若提示 `herdr-core is not installed`：请先在该电脑安装 `herdr-core`（`hc`），安装后点击 **Check again**，并运行 `linger-computer doctor` 核验。
- 若提示 `herdr-core is not running`：点击面板中的 **Start herdr-core** 或复制页面给出的本地启动命令在终端中启动。
- 若提示 Worktree 功能仅限本地终端：隔离 Git Worktree 需要本机可访问的本地仓库路径，请将启动对话框中的 **Machine** 切换为 **Local** 并填入绝对路径。
- macOS Aqua 图形会话修复异常：重启交接失败时会同时保留 `server.restart` 与 `server start` 两阶段报错信息，便于结合日志精准定位问题。

### 7. 模型队列拥堵、并发不足或后台命令长时间无响应

- 云端与外部代理模型通道现已切换为**零排队直通**；本机受保护的 Bot 模型队列默认目标并发为 3，自托管环境可在 Agent Service 启动前设置 `LINGER_AGENT_MODEL_QUEUE_CONCURRENCY=<正整数>`（例如 `4`）并重启服务。
- 单个执行助手同时运行的并发委派任务上限默认已提升至 **30**，如需调低或进一步放宽，可在 TeamHub 环境变量中设置 `TEAMHUB_MAX_RUNNING_TASKS`（有效范围 `1..100`）。
- 若状态仍显示等待，先查看健康摘要中的活跃租约、等待项、阻塞原因和恢复条件。主机内存压力闸门可能主动减少可接纳的工作者，调高目标值不会绕过该安全闸门。登录订阅运行时和本地模型也可能受各自的协商上限影响。
- **`waiting_background` 后台命令空闲超时看门狗**：当运行状态处于 **等待后台命令（Waiting for background command）** 且长时间无任何新输出或活动进展时，看门狗默认在 **15 分钟**（`900000 ms`）后自动中止卡死运行并记录失败原因（Antigravity **`/goal` 目标模式**下自动放宽至 **30 分钟**），避免无限挂起；自托管或特殊长任务场景可通过环境变量 `AGENT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS` 在 `30000`（30 秒）至 `86400000`（24 小时）之间调整。

### 8. 外部 IM 通道或移动端配对失败

- **Android 配对提示 `PAIRING_LOCKED` 或中继未连接**：5 分钟窗口内连续输错 5 次 PIN 码会触发保护锁定，请在桌面端 **Mobile Companion…** 重新发起一次新的配对会话；确保手机与电脑在同一局域网（或已配置 Relay / Tailscale）。若在桌面端 **Settings › Phones** 看到中继提示 **未连接，将自动重试**，请检查本机网络与 DNS 设置；若显示 **飞行模式下已暂停**，则需关闭 Air-Gapped Mode 后自动恢复。
- **macOS iMessage 收不到消息或提示发给自己**：请确认 Mac 的「信息」App 登录的是**专门给 Another Me 使用的独立 Apple ID**（而非你自己 iPhone 上的主 Apple ID），并已授予 LingerX **Full Disk Access** 与 **Automation（控制信息）** 权限，且发件号码已加入白名单。
- **WeChat 提示冷却限流（Rate limited）**：微信服务端暂停会话约 1 小时后会自动恢复；若提示 `Conflict` 表示另有客户端占用了该微信会话，请停止冲突端后点击 **Reconnect**。
- **Feishu / Lark 无法连通或收不到卡片点击**：请核对区域是否选对了 **Feishu China（`feishu.cn`）** 与 **Lark Global（`larksuite.com`）**，并在开放平台的「事件与回调」中确认已选择**长连接**并订阅 `im.message.receive_v1` 与 `card.action.trigger` 事件且已发布应用版本。
- **Slack 提示 Token 类型不匹配、缺少权限或配对锁定**：确认在应用设置中已启用 **Socket Mode**、**App-Level Token** 以 `xapp-` 开头（含 `connections:write` 权限）、**Bot Token** 以 `xoxb-` 开头（含必需的 IM / chat / files 权限）；若 6 位配对码因输错次数过多被锁定，点击 **Generate new code** 重新生成即可。
- **钉钉 / Matrix / Mattermost 连接失败或地址被拒绝**：钉钉需确认应用已开启机器人与 **Stream 模式**并已发布；Matrix 与 Mattermost 默认仅接受公网 `https://` 地址，内网自托管请确认勾选了 **允许私网/局域网自托管地址**（云元数据端点与含 `user:pass@` 的 URL 始终被拒绝）。完整排障清单见 [07 · 外部个人 IM 通道](./07-messaging-channels.md#故障排查)。
- **浏览器中麦克风被拦截**：现代浏览器仅在 `localhost` 或 `HTTPS` 环境下允许麦克风权限；局域网自托管使用语音功能时，请为端口 `3000` 前置 HTTPS 反向代理。

### 9. 飞行模式阻断、本地模型调优回退与 Companion 同步/远程排障

- **云端模型报错“Cloud model blocked by Air-Gapped Mode”**：说明当前开启了纯本地飞行模式（0 B 出站）。可直接点击卡片上的 **Switch to Local Model** 切回本机模型；若确需联网，请通过状态栏胶囊、托盘 **Privacy & Network** 或 `linger airgap off` 关闭飞行模式（若提示 `Locked by organization`，则由企业策略 `strict_airgap` 强制锁定，成员无法自行关闭）。
- **本地模型应用调优后回复反而变慢**：前往 **Settings › Models** 顶部体检条（或 Android **Live Ops** 体检卡），打开 **Snapshots & 48h verification** 点击 **Roll back to before** 即可一键恢复调优前参数；若其间你手工修改过部分配置，可按需选择仅回滚未改动项或强制全部还原。
- **Companion 同步或 Public Garden 发布返回 `HTTP 422` 阻断**：本地密钥扫描器在待上传/发布页面中检测到了疑似 API Key、私钥或令牌。请根据弹窗给出的脱敏路径与行号移除敏感内容后重试；若出现 `409 COMMIT_CONFLICT` 同步冲突，请在 **Settings › Companion › Lossless sync conflicts** 中对比合并，无损副本不会丢失数据。
- **浏览器 `/remote` 或手机中继提示 `HOST_OFFLINE` / `PAIRING_EXPIRED` / `PHONE_REMOVED`**：请确认主机桌面端在线、Air-Gapped Mode 已关闭且 **Settings › Companion** 中的 **Companion E2EE Relay** 已开启；链接过期或设备被撤销后请在桌面端重新生成配对链接或二维码。自托管 Companion 服务器的反代与 SPKI 证书锁定排查详见 [docs/companion-self-hosting.md](../companion-self-hosting.md)。

### 10. 统一网关、运行时健康探针与本地存储空间排障

- **统一网关无法启动（端口占用 `GATEWAY_PORT_IN_USE`）或外部客户端返回 `401` / `403`**：默认监听 `127.0.0.1:23333`，若端口冲突请在 **Settings › 模型 › 统一网关 › 高级设置**（`/t/:tenantId/settings/models?tab=gateway`，旧 `/settings/gateway` 自动跳转）更换为 `1024–65535` 间的空闲端口；开启 **局域网共享** 后强制要求 `sk-lx-` API 密钥（`Authorization: Bearer` 或 `x-api-key`）且不可免密，重置密钥后须同步更新外部客户端配置；浏览器跨源请求、非白名单 `Host` 头与远程图片 URL（视觉输入须改传 `base64 data URI`）会被网关安全策略拒绝；开启 **Air-Gapped Mode** 时局域网监听会自动暂停，本机 `127.0.0.1` 仍可用。独立冷启动网关现直接复用应用内置运行环境（无需先建工作区或另装 Node.js）。
- **安装 / 升级 / 切换运行时后出现健康告警**：前往 **Settings › Computers** 点开对应电脑，核对 **Runtime health** 的 5 项探针（Model / Communication / Execution / Files / Permissions）给出的下一步指引，修复后点击 **Re-check health**（或在终端运行 `linger-computer runtime check <name> --live`）。
- **本地磁盘空间不足或缓存膨胀**：前往 **Settings › System › 存储与文件**（`?tab=storage`）查看 6 类存储分布，勾选 Tier 1 可安全释放的缓存分类与 **清空资料库回收站**，或使用 **历史任务安全整理（Tier 2）** 按 `7 / 14 / 30 天` 闲置阈值先预演再整理历史临时缓存、归档任务（默认移入废纸篓或 7 天安全回收区）与旧工作区可重建缓存（运行中、10 分钟内活跃及含未保存/未推送 Git 改动的任务均自动受保护跳过；若扫描受限会诚实隐藏局部可回收估算并记录跳过项）；大体积闲置本地模型可点 **前往模型管理** 卸载清理（删除默认先移入系统回收站，也可一键搬迁整个模型目录至另一块磁盘）。

### 11. 冷启动异常、PostgreSQL 磁盘耗尽与浏览器网站数据受限

- **桌面端冷启动超时或启动中断**：不再停留白屏，会自动呈现独立恢复页（**Local Service Recovery / 本地服务恢复**），完整保留所有对话、设置与本地文件。发生可恢复的启动故障（如超时）时，系统默认最多自动重试两次，第一次等待 2 秒，第二次等待 5 秒。磁盘写满、需要手动恢复或重新规划安装时不会自动重试。要手动重试，请按 `Enter` 或点击 **Restart Local Service（重新启动本地服务）**。展开 **View diagnostic details（查看诊断详情）** 可查看脱敏阶段和错误码，并可使用 **Copy redacted diagnostics（复制脱敏诊断信息）**、**Open Logs（打开日志目录）** 与 **Save Diagnostics（保存诊断包）**（可用时亦提供 **Send Diagnostics（发送诊断信息）**）。仅在反复重启仍无法启动时再使用 **Set Up Again（重新设置）** 复查配置（绝不删除数据）。
- **本机 PostgreSQL 磁盘写满（`SQLSTATE 53100`）**：当系统盘或工作区磁盘剩余空间耗尽导致本地数据库暂停时，启动恢复页会明确显示 **Your disk is full（磁盘空间不足）** 并阻止误触发重置向导。**请保持 LingerX 数据目录原位不动**，将其他大文件移至外部磁盘或清理出足够可用空间后，点击 **Restart Local Service（重新启动本地服务）** 即可安全恢复。
- **浏览器提示“网站数据已被阻止”**：独立浏览器访问 Web 端若禁用了站点 Cookie 或本地存储，登录与文档会话将无法持久化。请在浏览器地址栏/隐私设置中允许该站点使用 Cookie 和网站数据后刷新重试（文档本地存储异常时也会自动尝试安全恢复会话）。

### 12. VPN TUN Fake-IP 联网搜索、弱网停止与模型故障原地恢复

- **代理软件 TUN Fake-IP 模式下内置搜索或 WSS 中继异常**：内置 RustXNG 联网搜索与公共 `wss://` 移动端/Companion 中继连接均已通过加固本机回环代理原生兼容 TUN Fake-IP 虚拟网段（优先遵循 `HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 及 macOS/Windows 系统代理设置，且系统代理例外规则严格按 `host:port` 精确匹配，例如针对 `8443` 端口的例外不会误绕过 `443` 端口），无需手动退出代理；若仍无法连接，请先确认未开启 **Air-Gapped Mode**，并前往 **Settings › System › Network activity** 查看拦截记录。
- **弱网下点击停止无响应或上下文压缩期间想中断**：点击停止后若 **8 秒**内未收到服务端确认，按钮会给出超时反馈并切换为 **Retry stop（重试停止）** 供安全重发；上下文压缩期间会继续保留停止按钮，不会消失（Web / Android / iOS 一致）。
- **本地模型崩溃、自动压缩 429 回退与暂停、MCP 工具基线漂移拦截或云端限流/凭证失效**：托管本地模型配备有界崩溃自动重启与熔断器防止无限重启；当长对话上下文压缩遇上游 `429`/额度错误时，运行时会严格按 `LINGER_PI_COMPACTION_PRIVACY` 隐私边界尝试同边界安全回退（本地/BYOK/飞行模式/严格 Airlock 仅限本地模型），若自动压缩仍失败则会进入冷却暂挂并提示“自动压缩失败，已暂停自动重试。你可以继续聊天”，随时可点击 **立即重试压缩（Retry compaction now）** 手动恢复；若聊天内扩展诊断条提示 **`tools_changed`（工具已变更，需确认）** 或外部扩展工具被整体拦截，请前往 **Settings › 扩展 › MCP** 核对新增/变更工具差异并通过 Tier C 确认卡信任更新（若提示本地信任记录文件 `<stateDir>/mcp-tools-baselines.json` 损坏无法校验，修复或重新生成该文件前外部工具将保持 fail-closed 拦截）；若本地或连接器自动访问因站点拒绝或连续错误被熔断暂停，可直接查看已置顶在 **Settings › Privacy Airlock** 折叠高级区之上的 **自动访问需要你的注意** 横幅，查看预计冷却恢复时间或手动点击 **恢复访问**；若通过手机访问桌面伴侣端 **内网网页访问通道** 返回 `TARGET_DENIED` 或 `AIRGAP_BLOCKED`，请确认已在电脑本机桌面端的 **Settings › Companion** 开启该开关、未开启 **Air-Gapped Mode**、目标属于同局域网其他设备（非本机或公网地址）且端口未被高危端口清单拦截；本地安全保险库离线时的提示已完整中文化且不再暴露底层 IPC 路径；对话中遇到云端限流、服务繁忙、凭证无效、离线或飞行模式阻断时，可直接通过聊天区原地浮现的**备选模型恢复条**切换可用模型并决定是否重发，排队消息也会安全暂停防连环报错。
- **常用本地运行调优环境变量**：除队列并发 `LINGER_AGENT_MODEL_QUEUE_CONCURRENCY` 与后台看门狗 `AGENT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS` 外，还可通过 `LINGER_PI_COMPACTION_PRIVACY` 控制 Pi 长对话压缩的隐私边界约束，以及通过 `LINGER_PI_DEFER_EXTERNAL_MCP=0` 关闭本地 `<= 64K` 小窗口首轮非 UI 对话对 Computer MCP 工具的自动延迟暴露。
