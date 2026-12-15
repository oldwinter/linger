# 01 · 安装与首次上手

本章介绍如何在 **macOS、Windows、Linux 与 Android** 上获取并安装 LingerX，说明在线引导安装器、精简版、离线完整包与按需能力包的区别，并带你完成首次环境检查、模型源配置以及极简模式下的第一次对话。

## 系统要求

根据当前 `main` 分支的打包与运行时检查逻辑，各平台要求如下：

| 平台        | 架构与系统要求                                      | 说明                                                                            |
| ----------- | --------------------------------------------------- | ------------------------------------------------------------------------------- |
| **macOS**   | Apple Silicon（`arm64`），**macOS 14.0** 及以上     | 桌面端暂不提供 Intel Mac 安装包；Intel Mac 可使用 Docker Compose 方式运行服务端 |
| **Windows** | **Windows x64**（`win32-x64`）                      | 无需安装 WSL；提供安装版、免安装便携版、在线引导安装器与离线完整包              |
| **Linux**   | **Linux x64**（`linux-x64`），**glibc 2.35** 及以上 | 提供 `tar.zst` / `tar.gz` 归档包与在线引导安装器                                |
| **Android** | **ARM64（`arm64-v8a`）**                            | 原生 Jetpack Compose + 共享 Go 核心（Hybrid v2），不依赖 Google 移动服务（GMS） |

> [!TIP]
> 本地托管大模型（由 LingerX 自动下载并运行）需要 **Apple Silicon Mac** 或 **NVIDIA GPU**（Windows / Linux CUDA 驱动满足引擎最低版本要求）。若设备使用 AMD/Intel 显卡或仅使用 CPU，可直接选择 **Model API key（BYOK）**（含复用已运行的本地模型服务）或 **Subscription（订阅制 CLI）**。

## 下载与安装方式

所有正式发布的 LingerX 安装包均托管在 [`oldwinter/linger` GitHub Releases](https://github.com/oldwinter/linger/releases)，并采用**主版本精简页（`vX.Y.Z`，仅保留 9–10 个核心安装包与 `manifest.json` / `manifest.json.sig` / `changelog.json` / `SHA256SUMS.txt`）+ 配套扩展预发布页（`packs-vX.Y.Z`，托管在线引导安装器、全量离线包、按需能力包、`.tar.zst` 核心归档及 Android 语音扩展包，并附独立 `SHA256SUMS.txt`）**的双 Tag 结构。客户端自动更新、在线引导安装器、按需扩展下载与 Android 语音包管理器均会自动跨 Tag 校验签名与 SHA-256，无需手动定位。

### 方式一：在线引导安装器（推荐，10 MB 以内）

LingerX 提供基于原生 Go 构建的签名在线引导安装器（`apps/web-installer`，单文件体积受 10 MB 硬门禁约束），可将初始下载体积从数百 MB 的完整包压缩至 10 MB 以内：

| 平台                  | 发布产物文件名                                | 默认安装位置（无需管理员权限）                                                      |
| --------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------- |
| macOS (Apple Silicon) | `LingerX-Installer-<version>-macos-arm64.dmg` | `/Applications/LingerX.app`（不可写时回退至 `~/Applications/LingerX.app`）          |
| Windows (x64)         | `LingerX-Installer-<version>-windows-x64.exe` | `%LOCALAPPDATA%\Programs\LingerX`（同时注册当前用户 HKCU 卸载项与开始菜单快捷方式） |
| Linux (x64)           | `LingerX-Installer-<version>-linux-x64`       | `~/.local/share/lingerx`（软链 `~/.local/bin/lingerx` 并写入 `.desktop` 快捷方式）  |

在线安装器的核心安全与透明特性：

- **先验证、后下载**：下载任何组件前会先校验证书内置的 Ed25519 签名清单，展示每个目标域名、完整 URL、版本号、精确字节数、签名状态（`Ed25519 OK`）与 SHA-256 校验值；支持 `--dry-run` 仅预览网络计划而不下载。
- **默认精简核心（`--mode simple`）**：默认仅安装核心运行环境；需要完整工作台或可选扩展时可指定 `--mode expert` 或 `--components voice,computer-use`。
- **区域镜像与断点续传**：支持 `--mirror auto|global|cn`（或自定义 `--mirror-url`）自动优选镜像并支持断点续传。
- **原子替换与失败自动回滚**：在临时目录完成 SHA-256 校验与安全解包后再原子替换，任何步骤失败都会完整保留或恢复原有安装。
- **永久安装审计记录**：写入 `~/.lingerx/installer/install-audit.json`，后续可在桌面端 **Settings › System › Network activity** 中回溯首次安装的完整网络来源。

常用命令行参数示例（完整参数见 [06 · lingerx-installer CLI](./06-cli-and-troubleshooting.md#2-在线安装器lingerx-installer)）：

```bash
# 预览签名验证后的网络下载计划（不实际下载）
lingerx-installer --dry-run

# 静默安装精简核心并优先使用中国大陆镜像
lingerx-installer --mode simple --mirror cn --yes

# 静默安装专家模式及语音、电脑操控扩展
lingerx-installer --mode expert --components voice,computer-use --mirror auto --yes
```

### 方式二：桌面精简包与离线完整包

如果你更习惯直接下载桌面安装包，每次 Release 均同时提供 **精简版（`slim`）** 与 **离线完整版（`offline-full`）** 两种规格：

| 平台              | 精简版（核心功能，可选能力包按需下载）                                                   | 离线完整版（预置全部可选能力包，适合离线/受限网络）    |
| ----------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **macOS (arm64)** | `LingerX-<version>-macos-arm64.dmg`（及 `.app.tar.zst` / `.app.tar.gz`）                 | `LingerX-<version>-macos-arm64-offline-full.dmg`       |
| **Windows (x64)** | `LingerX-<version>-windows-x64-setup.exe` / `LingerX-<version>-windows-x64-portable.zip` | `LingerX-<version>-windows-x64-offline-full-setup.exe` |
| **Linux (x64)**   | `LingerX-<version>-linux-x64.tar.zst` / `.tar.gz`                                        | `LingerX-<version>-linux-x64-offline-full.tar.zst`     |

> [!NOTE]
>
> - 精简版安装后，当你需要使用语音通话/会议录制、桌面 GUI 操控（Computer-Use）或 Windows 独立 Shell 环境时，可在 **Settings › System › Network activity**（或相关能力入口）审查来源域名、SHA-256 与 Ed25519 签名后按需下载以下可选能力包（解压至 `extensions/<pack-id>`）：
>   - `voice`（Voice Calls & Meeting Recorder）：LiveKit SFU、精简版 FFmpeg/FFprobe、voice-runtime 等（全平台）。
>   - `computer-use`（Computer-Use & Browser Agent）：CuaDriver 桌面自动化、Playwright MCP 浏览器代理等（全平台；macOS 校验 Apple Team ID `YCK386LBJ7` 代码签名）。
>   - `windows-shell`（Windows Expert Shell Pack）：精简版 PortableGit 与 PowerShell 7 运行时（仅 Windows x64，当本机未安装 Git Bash / `pwsh` 时使用）。
> - 在 Windows 上关闭主窗口默认会退到系统托盘继续运行；如需彻底停止本地服务，请右键点击托盘图标并选择 **Quit LingerX**。

### 方式三：Android 伴侣 App 安装

Android 版 LingerX（应用包名 `dev.oldwinter.lingerx.mobile`）同样提供精简版与离线完整版 APK：

- **精简主包**：`LingerX-<version>-android-arm64.apk`（不含 LiveKit 语音原生库，体积更小）。
- **按需语音 Split APK**：`LingerX-<version>-android-arm64-voice-pack.apk`（配套 `voice-pack-manifest-arm64-v8a.json`，需要实时语音时按需安装）。
- **离线完整版 APK**：`LingerX-<version>-android-arm64-offline-full.apk`（已内置全部语音原生库，单包直装）。

安装后打开 App，即可体验面向移动端的 **15 秒快速配对与首聊闭环**：

1. **局域网自动发现与 3 秒破冰提示**：连接页会自动通过 mDNS 发现同局域网内的电脑；若超过 3 秒仍未发现附近电脑，会温和浮现破冰卡片，提示在电脑端按 `⌘K` 搜索「配对手机」或点击菜单栏托盘中的 **Pair Phone…** 出示二维码，同时提供 **先体验离线演示** 与调用系统分享面板的 **分享桌面端安装指引**。
2. **统一单二维码扫码配对**：扫描桌面端出示的单个配对二维码（或输入 6 位 PIN 码 / 粘贴 `lingerx://pair?d=...` 链接），App 会按 **LAN 直连 → Tailscale → 端到端加密 Relay** 顺序自动择优连接，并在顶部实时展示当前路由与延迟角标（详见 [05 · Android 伴侣与配对](./05-terminal-and-power-features.md#android-伴侣-app-与配对)）。
3. **配对后按需通知授权（Android 13+）**：完成真实主机配对后，系统会弹出轻量卡片询问是否开启通知权限（**开启待办与完成通知**，仅推送审批与任务结果；点击 **稍后** 后可随时在 **More › 设置 › 推送通知** 开启）。
4. **空房间 3 张移动端首聊起步卡**：首次进入空对话时，直接提供 **语音速记一件事**（复用 QuickTalk 语音速记或预填输入框）、**看看电脑上正在跑什么**（一键查询电脑端运行任务与待办）与 **随便问个问题** 三张一键起步卡；若已连接的电脑尚无可用模型，顶部会给出明确提示引导前往电脑端启用本地模型或已登录工具。

### 方式四：Docker Compose 自托管与引导脚本

如果你希望在一台服务器或 Intel Mac 上部署共享服务端，再连接多台电脑作为执行节点，可使用 Docker Compose 搭配仓库引导脚本：

```bash
git clone https://github.com/oldwinter/linger.git
cd linger
cp .env.example .env
docker compose up --build --detach --wait

# 创建初始管理员账号（请替换默认邮箱与密码）
printf '%s\n' 'your-strong-password' | docker compose exec -T teamhub \
  teamhub-account create-owner --email owner@linger.local --password-stdin
```

服务端启动后访问 `http://localhost:3000` 登录，再在要连接的电脑上执行引导安装脚本配置本地模型与 `linger-computer` 守护进程：

```bash
# macOS (Apple Silicon) / Linux
./scripts/install/install.sh

# Windows (普通非管理员 PowerShell)
powershell -ExecutionPolicy Bypass -File .\scripts\install\install.ps1
```

更多局域网访问、HTTPS 语音与端口冲突处理细节请参阅 [docs/self-hosting.md](../self-hosting.md)。

## 并行隔离与安装路径

LingerX 与上游 Linger 保持完整的**端侧并存隔离**，两套应用可同时安装并运行在同一台电脑上而互不覆盖数据：

| 项目                             | LingerX 专属标识与路径                                                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 应用名称与 Bundle ID             | `LingerX.app` / `LingerX.exe` / `lingerx`；桌面 ID `dev.oldwinter.lingerx.desktop`；Android ID `dev.oldwinter.lingerx.mobile`                                                      |
| 深度链接协议                     | `lingerx://` 与 `linger://`（支持唤起桌面、跳转助手/房间/设置、预填不自动发送的 `ask`、知识库 Vault、飞行模式安全确认及移动配对链接 `lingerx://pair?d=...` / `linger://pair?...`） |
| 本地安装主目录（`LINGER_HOME`）  | 默认 `~/.lingerx`（存放安装审计日志、本地实例与运行态元数据）                                                                                                                      |
| 桌面端用户数据目录（`userData`） | macOS：`~/Library/Application Support/LingerX`<br>Windows：`%APPDATA%\LingerX`<br>Linux：`~/.config/LingerX`（可通过环境变量 `LINGER_DESKTOP_USER_DATA` 覆盖）                     |
| 更新源（Feed URL）               | 默认指向 `https://github.com/oldwinter/linger/releases`，使用独立 Ed25519 公钥验签                                                                                                 |

## 首次引导与环境检查

首次打开 LingerX 桌面端会进入 **Set Up LingerX** 引导窗口，可选择 **在本机运行（Run on This Computer）** 或 **连接到团队服务器（Connect to a team server）**。个人本地使用按以下四步完成：

### 1. 选择模型来源（Model source）

引导会自动检测本机内存、显存、磁盘空间、GPU 型号、CUDA 驱动版本以及本地端口占用情况，提供三种模型来源：

- **Local model（本地模型）**：自动根据本机硬件推荐最优档位（标注 Quality、Speed、Context、VRAM / System RAM 占用与引擎），支持点击 **Change** 更换其他适配模型，下载一次后完全在本地离线运行。
  - 若 Windows NVIDIA 驱动 CUDA 版本过旧，引导会直接提示所需最低驱动版本并提供驱动升级指引或自动更新入口。
  - 若其他程序占用了显存/内存或本地模型网关端口，引导会给出明确原因与 **Check again** 复检按钮。
- **Model API key（BYOK）**：使用自己的云端 API Key 或已有本地模型服务（如 Ollama / LM Studio / oMLX）。支持常见服务商预设（含 Zhipu GLM、Volcano Engine Ark 及自定义 OpenAI/Anthropic 兼容端点），内置 **List models** 拉取模型列表与 **Test** 连通性检测，API Key 仅保存在本机。
- **Subscription（订阅制 CLI）**：检测并授权本机已登录的编码 CLI 订阅（如 Codex、Claude Code、Antigravity 等，支持浏览器 OAuth 回调或设备码授权）。

> [!TIP]
> 在下载体积较大的本地模型期间，引导页面提供 **Use Subscription or a model API key meanwhile** 选项，你可以先用订阅或 API Key 立即开始聊天，本地模型会在后台继续下载。

### 2. 设置工作区目录与个人信息

- **Workspace folder**：选择本地工作区目录（用于存放工作文件与实例数据），引导会校验目录是否位于本地磁盘、可写且剩余空间充足。
- **Profile**：设置工作区显示名称（120 字节以内）及可选头像（支持 JPEG / PNG / WebP，最大 5 MB）。

### 3. 等待本地服务初始化

引导按 4 个里程碑依次推进：**Prepare environment → Set up AI & models → Start local workspace → Wake up agents**。若耗时过长，可随时点击 **View logs** 查看日志，或通过 **Report issue** 导出脱敏诊断包。

### 4. 授予系统权限

进入 **A few permissions** 界面，按需开启以下系统权限（后续可随时在系统设置或菜单栏/托盘中调整）：

- **Notifications**：任务完成或需要审批时发送桌面通知（可点选测试发送）。
- **Folders / Full Disk Access**：授权 Agent 可读写的工作文件夹；macOS 上建议开启 **Full Disk Access** 以免访问受保护目录时反复弹窗。
- **Control other apps（Automation）**：允许 Agent 操控浏览器或其他桌面应用。
- **Prevent sleep**：电脑空闲时保持唤醒，避免中断后台任务。
- **Open at login**：开机自动在菜单栏/系统托盘启动。

## 极简模式首聊体验

点击 **Start Using LingerX** 后，新账号会默认进入 **极简模式（Simple Mode）**，并自动打开你与 **Another Me** 的专属私聊房间，同时提供无打扰的应用内交互式新手引导与 6 项上手清单（可随时跳过或在 **Settings › Onboarding Guide** 中重新打开）：

1. **交互式两步引导卡片**：
   - **第 1 步（桌面快捷体感）**：直接试按 **Global Quick Panel** 全局快捷键（支持 `Default` / `Compact` 预设或自定义录制），按需开关菜单栏托盘常驻及默认关闭的 **Dynamic Island** 状态栏预览；屏幕录制、辅助功能、麦克风等敏感系统权限均采用按需申请，不会在首次进入时集中弹窗打扰。
   - **第 2 步（信任雷达与 3 张日常起步卡）**：查看本机硬件、就绪模型与绿色 **`Local · 0 B outbound` / `Ed25519 & SHA-256 verified`** 信任徽章，并可按数字键 `1`、`2`、`3` 或直接点击三张起步卡开始：
     - **整理零散想法（Organize scattered thoughts）**：将会议要点或待办整理成带负责人与截止时间的行动清单；
     - **只读挂载本地文件夹或 Obsidian Vault**：原地只读授权（不移动、不复制原始文件），让 Another Me 基于本地资料回答；
     - **直接与 Another Me 聊天**：进入简洁专注的首聊界面。
2. **直接发送需求与 6 项渐进清单**：在底部输入框输入自然语言指令，按 `Enter` 发送（`Shift + Enter` 换行）；可按自己的节奏逐项完成主页的 **Getting started checklist**（首聊并核验 `0 B outbound`、呼出 Quick Panel、挂载本地目录/Obsidian Vault、保存为 Routine 或 Helper、单二维码手机配对、预览专家模式），也可随时隐藏清单胶囊。其中第 5 项会直接打开统一的 **Pair your phone** 单二维码配对弹层——自动按需开启临时局域网通道并出示大尺寸二维码（若未配对即关闭，临时通道自动停用），下方支持一键切换 **LAN Direct（推荐） / Encrypted Relay / 6-Digit Code**，并在弹层内原地完成 Relay 6 位确认码审批。
3. **拖拽或添加附件与工具**：点击输入框左侧加号按钮（**Add a file or use a tool**）即可上传本地文件，或按需呼出 **Routines / Terminals / Tasks / Collaboration** 临时工具抽屉。
4. **验证隐私与运行状态**：在输入框旁可以看到当前目标设备、模型来源与绿色本地信任徽章（点击可查看首次安装验签域名、组件数与实时流量）；若本机尚未加载可用模型，系统会提示选择或下载模型，且你已输入的草稿会被完整保留。

> [!NOTE]
> 下一步建议阅读 [02 · 界面导览、极简模式与专家模式](./02-interface-and-modes.md)，了解如何在极简与专家模式间按需切换，以及如何用全局热键与灵动岛 HUD 提升日常效率。
