# 01 · 安装与首次上手

本章介绍如何在 **macOS、Windows、Linux、Android（以及源码编译的原生 iOS）** 上获取并安装 LingerX，说明统一单包发布策略、桌面端 3+1 增量热更新与 Docker Compose 自托管方式，并带你完成首次环境检查、模型源配置以及极简模式下的第一次对话。

## 系统要求

根据当前 `main` 分支的打包与运行时检查逻辑，各平台要求如下：

| 平台                | 架构与系统要求                                      | 说明                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **macOS**           | Apple Silicon（`arm64`），**macOS 14.0** 及以上     | 桌面端暂不提供 Intel Mac 安装包；Intel Mac 可使用 Docker Compose 方式运行服务端                                                                                                                                                                                            |
| **Windows**         | **Windows x64**（`win32-x64`）                      | 无需安装 WSL；提供无需管理员权限的个人安装版与免安装便携版 ZIP                                                                                                                                                                                                             |
| **Linux**           | **Linux x64**（`linux-x64`），**glibc 2.35** 及以上 | 提供解压即用的 `tar.gz` 归档包                                                                                                                                                                                                                                             |
| **Android**         | **ARM64（`arm64-v8a`）**                            | 原生 Jetpack Compose + 共享 Go 核心（Hybrid v2），不依赖 GMS；支持 **LiteRT-LM + LingerFast（`linger-infer v0.3.0`，按需安装签名 Split APK：`infer_pack_base_arm64` 及高通骁龙 `infer_pack_hexagon_arm64`，Android 10+/API 29）** 双原生端侧引擎离线对话并与 Phone Pi 共存 |
| **iOS（源码编译）** | **iOS 17.0** 及以上（iPhone / iPad）                | 原生 Swift 6 + 共享 Go `LingerCore.xcframework` 已完成 Waves 1–9 源码对齐；当前需通过 Xcode 本地构建，暂未发布签包 IPA                                                                                                                                                     |

> [!TIP]
> 本地托管大模型（由 LingerX 自动下载并运行）需要 **Apple Silicon Mac** 或 **NVIDIA GPU**（Windows / Linux CUDA 驱动满足引擎最低版本要求）。若设备使用 AMD/Intel 显卡或仅使用 CPU，可直接选择 **Model API key（BYOK）**（含复用已运行的本地模型服务）或 **Subscription（订阅制 CLI）**。

## 下载与安装方式

所有正式发布的 LingerX 安装包均托管在 [`oldwinter/linger` GitHub Releases](https://github.com/oldwinter/linger/releases)。从统一单包发布策略起，每次发版仅发布**单一 `vX.Y.Z` GitHub Release（共 10 个核心产物）**——包含 6 个开箱即用的全功能平台安装包/归档，以及供内置自动更新与完整性校验使用的 `manifest.json`、`manifest.json.sig`（Ed25519 签名）、`changelog.json` 与 `SHA256SUMS.txt`；Release Notes 采用混合精简格式（中文主说明、按领域分组的修复摘要、近两版回顾、4 平台精简下载表与折叠英文说明）。

> [!NOTE]
> 旧版发布采用的 `packs-vX.Y.Z` 伴随预发布页、独立 `offline-full` 重复包、独立在线引导安装器（`LingerX-Installer`）与拆分扩展包（`voice` / `computer-use` / `windows-shell` / Android `voice-pack`）已从正式 Release 产物中退役——现在每个平台下载的单一主包均已内置全部桌面与语音能力，同时完整保留对已安装旧版客户端自动更新器的向后兼容（在线安装器源码 `apps/web-installer` 仍保留在仓库供自行构建参考）。

### 方式一：桌面端单包直接安装（推荐）

每个桌面平台只需下载对应单一全功能安装包即可开箱使用（均已内置实时语音、Computer-Use 桌面操控及 Windows Shell 依赖，无需再额外下载扩展包）：

| 平台              | 推荐安装包 / 便携归档                                                                     | 说明                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **macOS (arm64)** | `LingerX-<version>-macos-arm64.dmg`（同页 `*.app.tar.gz` 供内置自动更新器使用，无需手下） | 拖入「应用程序」即可使用；已内置原生 ScreenCaptureKit 辅助组件                                        |
| **Windows (x64)** | `LingerX-<version>-windows-x64-setup.exe` / `LingerX-<version>-windows-x64-portable.zip`  | 个人安装版无需管理员权限；便携版解压即用。关闭主窗口默认退到托盘，彻底退出请右键托盘 **Quit LingerX** |
| **Linux (x64)**   | `LingerX-<version>-linux-x64.tar.gz`                                                      | 解压即用（需 glibc 2.35+）                                                                            |

- **一行命令快速安装与官方下载页（`https://lingerx.oldwinter.top`）**：除直接前往 GitHub Releases 手动下载外，也可访问 Cloudflare 托管的官方主页与下载页（融合电影级多场景视觉展示与交互式房间体验预览，自动识别操作系统与架构，支持中英文及浅色/深色切换，由边缘节点在返回下载清单前强制执行 **Ed25519 签名验证与 `SHA256SUMS.txt` 交叉校验**，且直接 302 指向 GitHub 发行包不经代理中转），或直接运行一行命令安装（校验 SHA-256 与压缩包路径穿越后原子替换，完整保留 `~/.lingerx` / `%USERPROFILE%\.lingerx` 用户数据）：

```bash
# macOS (Apple Silicon / Rosetta 2) & Linux (x86_64，零 sudo)
curl -fsSL https://lingerx.oldwinter.top/install.sh | sh

# 零落盘预演安装计划（不写任何临时文件或磁盘）
curl -fsSL https://lingerx.oldwinter.top/install.sh | LINGERX_DRY_RUN=1 sh
```

```powershell
# Windows (x64, PowerShell 5.1 / 7，无需管理员权限)
powershell -c "irm https://lingerx.oldwinter.top/install.ps1 | iex"

# 零落盘预演安装计划
$env:LINGERX_DRY_RUN='1'; irm https://lingerx.oldwinter.top/install.ps1 | iex
```

脚本全部通过环境变量定制（不接受命令行标志）：支持 `LINGERX_VERSION`（固定安装某版本如 `v0.14.0`）、`LINGERX_INSTALL_DIR`（自定义安装目录，macOS 默认 `/Applications/LingerX.app` 或 `~/Applications/LingerX.app` 并保留含空格 `.app` 路径；Linux 默认 `~/.local/share/lingerx`；Windows 默认 `%LOCALAPPDATA%\Programs\LingerX`）、`LINGERX_MIRROR_URL`（仅限 HTTPS 镜像前缀）、`LINGERX_RELEASES_URL` 及 `LINGERX_SKIP_INTEGRATION=1`（仅 `install.sh`，跳过桌面集成刷新）；Windows Git Bash 下执行 `install.sh` 会自动提示改用上方 PowerShell 命令。

- **3+1 统一增量、断点续传、退出时应用更新与本地模型双轨热更新（Schema 3）**：桌面端内置自动更新器支持将 `web`、`backend` 与 `localmodels` / `localmodels-python` 引擎包纳入统一签名清单（Schema 3 manifest）增量升级——当版本仅更新本地模型引擎或 Python 运行时时，桌面端会在后台静默完成热切换（零遮罩、零服务重启），并与 Web/Backend 隔离失败域（失败仅写入本地 `localmodels-denylist.json` 回退而不连带回滚主应用）。更新下载现已加固为 `.part` 断点续传与自动重试（15 分钟总下载时限优先于单次空闲超时），全量壳更新会持久化已验签暂存元数据（`staged-update.json`），跨重启直接复用、无需重下；Windows 暂存更新现已强制校验全量 SHA-256、Electron `original-fs` 原始 `app.asar`、Ed25519 清单绑定与宿主/目标 Authenticode 签名者一致性，冷启动阶段触发的更新弹窗请求也会缓冲待就绪后平滑呈现。当有处于等待态的已验签壳更新时，主动退出（含 macOS `⌘Q`、菜单栏或托盘退出）会弹出 **退出并安装更新（Quit and Install Update）** 确认提示，在安全停妥任务与本地服务后自动完成替换，下次打开即为新版本（当桌面托管的运行时代理处于活跃状态时，壳重启存活策略自动失败关闭以防孤儿代理；详见 [06 · 更新排障](./06-cli-and-troubleshooting.md#5-更新卡住等待空闲31-热更新或需要回退)）；**Settings › Models** 详情页不再保留独立的本地模型运行时手动更新界面。
- **冷启动独立恢复界面与磁盘空间保护**：若桌面端首次启动或重启后本地服务初始化超时、异常中止或触发本机 PostgreSQL 磁盘写满（`SQLSTATE 53100`，提示 **Your disk is full / 磁盘空间不足**），桌面端会以独立的 **Local Service Recovery（本地服务恢复）** 界面替代空白屏——保留你的历史对话与本地文件。仅在发生可自动恢复的故障时，页面才会显示重试倒计时。若提示需要手动恢复或重新规划安装，请按页面指引处理。你可以展开 **View diagnostic details（查看诊断详情）** 查看脱敏诊断摘要，使用 **Copy redacted diagnostics（复制脱敏诊断信息）**、**Open Logs（打开日志目录）**、**Save Diagnostics（保存诊断包）**（可用时亦提供 **Send Diagnostics（发送诊断信息）**），或点击 **Restart Local Service（重新启动本地服务）**（也可按 `Enter`）。磁盘写满时不会自动重试，请先腾出空间再重启本地服务，无需重置或删除 LingerX 数据（详见 [06 · 冷启动与 PostgreSQL 磁盘耗尽排查](./06-cli-and-troubleshooting.md#11-冷启动异常postgresql-磁盘耗尽与浏览器网站数据受限)）。

### 方式二：Android 伴侣与端侧离线 App 安装

Android 版 LingerX（应用包名 `dev.oldwinter.lingerx.mobile`）在每个 Release 中提供**单一全功能 APK**（已内置 LiveKit 语音原生库，无需另装 Voice Split APK；不捆绑大模型权重以控制包体）：

- **安装包**：`LingerX-<version>-android-arm64.apk`

安装后打开 App，既可免连电脑直接离线使用，也可在 15 秒内配对电脑端：

1. **免连电脑先试手机本机离线对话**：在连接页可直接点击 **先在手机本机离线对话**（或在已配对后的会话列表顶部 / **More › 本机端侧模型** 进入），在端侧模型中心按需从 **ModelScope / HF-Mirror / Hugging Face** 三源容灾下载 `.litertlm`（LiteRT-LM）或 `.gguf`（LingerFast `linger-infer v0.3.0`，加载前会先校验已就绪的独立签名 Split APK `infer_pack_base_arm64` 并同步对齐硬件就绪徽章，高通骁龙机型可额外安装 `infer_pack_hexagon_arm64` 启用 Hexagon HTP 加速，Android 10+/API 29）端侧模型，或导入手机本地模型文件，断网与电脑休眠时也能纯本地零出网对话，并与已配对电脑完全共存（详见 [05 · Android 原生端侧模型与手机 Pi 助手](./05-terminal-and-power-features.md#android-原生端侧模型与手机-pi-助手)）。
2. **局域网自动发现与 3 秒破冰提示**：连接页会自动通过 mDNS 发现同局域网内的电脑；若超过 3 秒仍未发现附近电脑，会温和浮现破冰卡片，提示在电脑端按 `⌘K` 搜索「配对手机」或点击菜单栏托盘中的 **Pair Phone…** 出示二维码，同时提供 **手机本机离线对话**、**先体验离线演示** 与调用系统分享面板的 **分享桌面端安装指引**。
3. **统一单二维码扫码配对、四层透明路由与双模式主界面**：扫描桌面端出示的单个配对二维码（或输入 6 位 PIN 码 / 粘贴 `lingerx://pair?d=...` 链接，现已完成 Web / Android / iOS 三端 100 用例配对 URI/QR 严格一致校验），App 会按 **LAN 直连 → Tailscale 直连 → 虚拟局域网直连（EasyTier / ZeroTier / WireGuard 等）→ 端到端加密 Relay** 顺序自动择优连接，并在顶部实时展示当前路由与延迟角标（断网离线时展示与 iOS 对齐的离线工作区横幅，桌面端 **Settings › Phones** 也会清晰区分中继自动重试与飞行模式暂停状态）。配对后主界面以 **Bot、待你处理请求与会话**为核心聚合呈现，支持与桌面端对齐的 **日常模式（Everyday Mode）/ 工程模式（Engineering Mode）** 零重启切换、在 **More › 今日简报** 查看 Personal Pulse v2 今日重点，并支持**房间附件断点续传下载、后台进度通知与跨电脑来源透明标识**（即使当前执行电脑离线，已同步附件仍可随时下载与打开，离线缓存按已验证工作区严格隔离，详见 [05 · Android 伴侣 App 与配对](./05-terminal-and-power-features.md#android-伴侣-app-与配对)）。
4. **配对后按需通知授权（Android 13+）**：完成真实主机配对后，系统会弹出轻量卡片询问是否开启通知权限（**开启待办与完成通知**，仅推送审批与任务结果；点击 **稍后** 后可随时在 **More › 设置 › 推送通知** 开启）。
5. **空房间 3 张移动端首聊起步卡**：首次进入空对话时，直接提供 **语音速记一件事**（复用 QuickTalk 语音速记或预填输入框）、**看看电脑上正在跑什么**（一键查询电脑端运行任务与待办）与 **随便问个问题** 三张一键起步卡；若已连接的电脑尚无可用模型，顶部会给出明确提示引导前往电脑端启用本地模型或已登录工具。

### 方式三：原生 Swift iOS 伴侣端（当前需源码编译）

仓库 `mobile/ios/` 现已合入原生 Swift 6 / SwiftUI iOS 客户端（最低 **iOS 17.0**，支持 iPhone 与 iPad，Bundle ID `dev.oldwinter.lingerx.ios` 及 `LingerXWidgets` 扩展，共享同一套 Go `LingerCore.xcframework` 核心并完成 Waves 1–9 功能对齐）。由于 Apple 开发者账号签名与中继 APNs 凭据属于外部发版配置，GitHub Releases 暂不分发已签名 IPA 或 TestFlight，如需体验请在 macOS（Xcode 16+）上通过 `mobile/ios/Makefile` 构建（`make core && make gen` 后在 Xcode 中配置签名并运行，能力详情见 [05 · 原生 Swift iOS 伴侣端](./05-terminal-and-power-features.md#原生-swift-ios-伴侣端)）。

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

| 项目                             | LingerX 专属标识与路径                                                                                                                                                                                          |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 应用名称与 Bundle ID             | `LingerX.app` / `LingerX.exe` / `lingerx`；桌面 ID `dev.oldwinter.lingerx.desktop`；Android ID `dev.oldwinter.lingerx.mobile`；iOS ID `dev.oldwinter.lingerx.ios`（小组件 `dev.oldwinter.lingerx.ios.widgets`） |
| 深度链接协议                     | `lingerx://` 与 `linger://`（支持唤起桌面、跳转助手/房间/设置、预填不自动发送的 `ask`、知识库 Vault、飞行模式安全确认及移动配对链接 `lingerx://pair?d=...` / `linger://pair?...`）                              |
| 本地安装主目录（`LINGER_HOME`）  | 默认 `~/.lingerx`（存放安装审计日志、本地实例与运行态元数据）                                                                                                                                                   |
| 桌面端用户数据目录（`userData`） | macOS：`~/Library/Application Support/LingerX`<br>Windows：`%APPDATA%\LingerX`<br>Linux：`~/.config/LingerX`（可通过环境变量 `LINGER_DESKTOP_USER_DATA` 覆盖）                                                  |
| 更新源（Feed URL）               | 默认指向 `https://github.com/oldwinter/linger/releases`，使用独立 Ed25519 公钥验签                                                                                                                              |

## 首次引导与环境检查

首次打开 LingerX 桌面端会进入 **Set Up LingerX** 引导窗口，可选择 **在本机运行（Run on This Computer）**、**以独立本地模型网关启动（Start as Local Model Gateway，直接复用应用自带运行环境，零数据库、免账号、无需另装 Node.js 即开即用，在轻量网关控制台支持原地切换中英文语言与独立记住浅色/深色/纯黑主题、直接下载管理本地模型，并随时无损升级为完整版 LingerX，完整保留已下载模型、端口与 `0600` API 密钥）** 或 **连接到团队服务器（Connect to a team server）**。个人本地使用按以下四步完成：

### 1. 选择模型来源（Model source）

引导会自动检测本机内存、显存、磁盘空间、GPU 型号、CUDA 驱动版本以及本地端口占用情况，提供三种模型来源：

- **Local model（本地模型）**：自动根据本机硬件推荐最优档位（标注 Quality、Speed、Context、VRAM / System RAM 占用与引擎），支持点击 **Change** 更换其他适配模型，下载一次后完全在本地离线运行。硬件资格判断会合理容忍系统保留内存与可回收统一内存，避免误报过高的内存需求；当设备确不满足条件时会直接禁用模型选择器并引导选用云端/订阅来源。
  - 若 Windows NVIDIA 驱动 CUDA 版本过旧，引导会直接提示所需最低驱动版本并提供驱动升级指引或自动更新入口。
  - 若其他程序占用了显存/内存或本地模型网关端口，引导会给出明确原因与 **Check again** 复检按钮。
- **Model API key（BYOK）**：使用自己的云端 API Key 或已有本地模型服务（如 Ollama / LM Studio / oMLX）。支持常见服务商预设（含 Zhipu GLM、Volcano Engine Ark 及自定义 OpenAI/Anthropic 兼容端点），内置 **List models** 拉取模型列表与 **Test** 连通性检测，API Key 仅保存在本机。
- **Subscription（订阅制 CLI）**：首次引导可选择 **Codex、Claude Code 或 Antigravity**。按提示登录后即可使用订阅。要检查本机支持的全部 9 种运行时，请参阅 [06 · 本机 CLI 工具参考](./06-cli-and-troubleshooting.md#本机cli工具参考) 中的 `linger-computer runtime check`。

> [!TIP]
> 在下载体积较大的本地模型期间，引导页面提供 **Use Subscription or a model API key meanwhile** 选项，你可以先用订阅或 API Key 立即开始聊天，本地模型会在后台继续下载。

### 2. 设置工作区目录与个人信息

- **Workspace folder**：选择本地工作区目录（用于存放工作文件与实例数据），引导会校验目录是否位于本地磁盘、可写且剩余空间充足。
- **Profile**：设置工作区显示名称（120 字节以内）及可选头像（支持 JPEG / PNG / WebP，最大 5 MB）。

### 3. 等待本地服务初始化

引导按 4 个里程碑依次推进：**Prepare environment → Set up AI & models → Start local workspace → Wake up agents**。完成安装、升级或运行时切换后，本机守护进程会自动执行 **5 维运行时健康探针**（模型、通信、执行、文件边界、权限隔离）；若耗时过长或某项探针提示需要关注，可随时点击 **View logs** 查看日志、前往 **Settings › Computers** 按提示修复并点击 **Re-check health**，或通过 **Report issue** 导出脱敏诊断包。

### 4. 授予系统权限

进入 **A few permissions** 界面，按需开启以下系统权限（后续可随时在系统设置或菜单栏/托盘中调整）：

- **Notifications**：任务完成或需要审批时发送桌面通知（可点选测试发送）。
- **Folders / Full Disk Access**：授权 Agent 可读写的工作文件夹；macOS 上建议开启 **Full Disk Access** 以免访问受保护目录时反复弹窗。
- **Control other apps（Automation）**：允许 Agent 操控浏览器或其他桌面应用。
- **Prevent sleep**：电脑空闲时保持唤醒，避免中断后台任务。
- **Open at login**：开机自动在菜单栏/系统托盘启动。

## 极简模式首聊体验

点击 **Start Using LingerX** 后，新账号会默认进入 **日常模式（Everyday Mode，旧称极简模式）**，并自动打开你与 **Another Me** 的专属私聊房间（主导航条保留 **Messages / Action Center / Library / Automations** 四项核心入口，`More` 收纳 **Wiki / Dashboard / Connectors**，桌面端对话顶栏直接提供 **工作文件夹** 快捷入口，随时可零重启热切换至 **工程模式 Engineering Mode**），同时提供无打扰的应用内交互式新手引导与 6 项上手清单（可随时跳过或在账户菜单 / **Settings › Onboarding Guide** 中重新打开）：

1. **交互式两步引导卡片**：
   - **第 1 步（桌面快捷体感）**：直接试按 **Global Quick Panel** 全局快捷键（支持 `Default` / `Compact` 预设或自定义录制），按需开关菜单栏托盘常驻及默认关闭的 **Dynamic Island** 状态栏预览；屏幕录制、辅助功能、麦克风等敏感系统权限均采用按需申请，不会在首次进入时集中弹窗打扰。
   - **第 2 步（信任雷达与 3 张日常起步卡）**：查看本机硬件、就绪模型与绿色 **`Local · 0 B outbound` / `Ed25519 & SHA-256 verified`** 信任徽章，并可按数字键 `1`、`2`、`3` 或直接点击三张起步卡开始：
     - **整理零散想法（Organize scattered thoughts）**：将会议要点或待办整理成带负责人与截止时间的行动清单；
     - **只读挂载本地文件夹或 Obsidian Vault**：原地只读授权（不移动、不复制原始文件），让 Another Me 基于本地资料回答；
     - **直接与 Another Me 聊天**：进入简洁专注的首聊界面。
2. **直接发送需求与 6 项渐进清单**：在底部输入框输入自然语言指令，按 `Enter` 发送（`Shift + Enter` 换行）；可按自己的节奏逐项完成主页的 **Getting started checklist**（首聊并核验 `0 B outbound`、呼出 Quick Panel、挂载本地目录/Obsidian Vault、保存为 Routine 或 Helper、单二维码手机配对、预览专家模式），也可随时隐藏清单胶囊。其中第 5 项会直接打开统一的 **Pair your phone** 单二维码配对弹层——自动按需开启临时局域网通道并出示大尺寸二维码（若未配对即关闭，临时通道自动停用），下方支持一键切换 **LAN Direct（推荐） / Encrypted Relay / 6-Digit Code**，并在弹层内原地完成 Relay 6 位确认码审批。
3. **拖拽或添加附件与工具**：点击输入框左侧加号按钮（**Add a file or use a tool**）即可上传本地文件，或按需呼出 **Routines / Terminals / Tasks / Collaboration** 临时工具抽屉。
4. **验证隐私与运行状态**：在输入框旁可以看到当前目标设备、模型来源与绿色本地信任徽章（点击可查看首次安装验签域名、组件数与实时流量）；若本机尚未加载可用模型，系统会提示选择或下载模型，且你已输入的草稿会被完整保留。通过独立浏览器访问 Web 端时若浏览器阻止了 Cookie 或网站数据，登录页会明确提示放行网站数据后重试，避免静默白屏。

> [!NOTE]
> 下一步建议阅读 [02 · 界面导览、极简模式与专家模式](./02-interface-and-modes.md)，了解如何在极简与专家模式间按需切换，以及如何用全局热键与灵动岛 HUD 提升日常效率。
