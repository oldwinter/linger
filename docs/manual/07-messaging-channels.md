# 外部个人 IM 通道

LingerX 的外部 IM 通道用于让 Another Me 通过个人账号与主人进行双向私聊。本页详细说明 7 种纯出站配置型通道；它们与桌面端集成的 **WeChat（微信）**、**macOS iMessage** 共同构成 LingerX 的 **9 大外部个人 IM 渠道**（完整总览另见 [05 · 外部个人 IM 渠道](./05-terminal-and-power-features.md#外部个人-im-渠道9-大通道融入-another-me-旁聊树)）。所有通道都遵循单人认主、出站发送前授权检查、Air-Gapped Mode 硬阻断和 Network Activity 脱敏记录。

## 支持的通道

| 通道        | 接入模式                         | 首次配置凭据                                      |
| ----------- | -------------------------------- | ------------------------------------------------- |
| Telegram    | Bot API 纯出站长轮询             | BotFather Bot Token                               |
| Discord     | Gateway + REST 纯出站            | Bot Token 和必要 Intent（Message Content）        |
| 飞书 / Lark | 长连接 + REST                    | App ID、App Secret 和区域（`feishu.cn`/`lark`）   |
| Slack       | Socket Mode + Web API            | App-Level Token（`xapp-`）和 Bot Token（`xoxb-`） |
| 钉钉        | Stream + REST                    | Client ID、Client Secret 与可选 Card Template ID  |
| Matrix      | Client-Server API `/sync` 长轮询 | Homeserver URL 和 Access Token                    |
| Mattermost  | API v4 + WebSocket               | Server URL 和 Bot Access Token                    |

进入 **Settings › 设备与渠道 › 渠道（Channels）**（`/t/:tenantId/settings/channels`），打开对应通道的 3 步配置向导。连接测试只使用本地 Mock 或用户明确提供的服务器地址，不会把凭据写入浏览器持久化状态。凭据在 TeamHub 由 secretbox 加密保存，保存后不再明文回显。（通过本地插件扩展的额外通道也可在桌面端 **Settings › 扩展 › Plugins** 中统一启停管理。）

> [!NOTE]
> **左侧栏集成位置**：左侧栏不再单列独立的「渠道」大分区。完成配对后，全部 9 个外部渠道都会统一呈现在 **Another Me** 节点下的旁聊树中，以离线品牌微标区分并与普通旁聊按最近活跃度混排（子项超过 4 项时，已断开且零未读的历史渠道会自动折叠为「历史渠道」）；进入渠道对话后，顶栏展示返回 Another Me 主对话的面包屑与 **渠道设置** 快捷入口。

## 六位配对码和单人认主

保存凭据后，LingerX 生成一次性六位配对码。将配对码发到机器人和你的账号之间的私聊中，服务端会把第一个成功认主的远端用户永久锁定为主人。配对码有 TTL，连续五次错误后锁定。多人房间、公开房间、群聊、机器人自己发出的消息和未配对发送者都会被忽略。

决策卡会以清晰 Markdown 展示，可回复 `1`、`2` 等数字或 `👍`。引用回复会被标记并阻止数字或表情误触发审批。媒体消息必须先完成大小检查和安全下载，超过上限或下载失败时不会降级为审批文本。

## 快捷控单指令（`/status`、`/stop` 与 `/help`）

完成单人认主后，拥有者可以直接在已配对的外部 IM 私聊中发送内建控制指令，随时远程查询、查看帮助或中止 Another Me 在当前渠道房间内的任务。指令权限严格绑定到当前配对的拥有者账号与渠道专属隔离房间，无法跨账号、跨房间或由未认主发送者触发；引用回复与媒体/附件消息不会误触发指令。

- **7 种纯出站通道与微信（Node Services 通道）**：
  - **支持指令**：`/status`、`/stop` 与 `/help`（输出指令说明及快捷审批提示 `👍`/`👎` 或 `1`/`2`），并自动兼容中文/全角键盘输入（`／status`、`／stop`、`／help`、`＠` 与全角空格均可识别）；IM 展示名称按完整 UTF-8 字符边界安全截断，不拆坏多字节中文或 Emoji。
  - **`/status`**：显示当前渠道房间内活跃任务（最多 8 条，超出附 `+ N more`）的阶段（排队中、启动中、运行中或后台执行中）与已用时间；若存在未决的审批或提问卡（即使当前没有运行中任务），也会一并附带待处理提示行。为保持手机消息简洁直观，**不输出 Token 消耗数或事件序号**。
  - **`/stop`**：在当前渠道房间中按 1 秒精度比对消息发送时间（写入游标前先校验时间戳边界，缺失服务端时间戳的渠道回退为接收时间），从符合条件的活跃任务中选取优先级最高的一项（`running > starting > queued > background`）发送幂等停止请求并回传结果。延迟送达的指令可能停止较新的任务，重试前请先用 `/status` 确认。
- **macOS iMessage（独立隔离房间）**：
  - **支持指令**：仅支持 `/status` 与 `/stop`（不支持 `/help` 及全角 `／` 归一化）。
  - **`/status`**：显示活跃任务阶段与已用时间，并在有数据时附带事件序号（`event <N>`）与已消耗的 Token 数（`<N> tokens`）；不附加待处理审批/提问提示行。
  - **`/stop`**：不比对发送时间，直接按优先级选取当前渠道房间内最优先的活跃任务发送幂等停止请求。

> [!TIP]
> **长回复代码围栏安全分片**：上述外部 IM 通道在拆分超长回复时，会自动执行 CommonMark 代码围栏安全与字素簇安全分片——跨分片的代码块（` ``` ` / `~~~`）会自动补全闭合与重开标记并保留语言标识，不拆碎 Emoji 或中文字符（飞书同时避免在链接中间断开）。

## Matrix 和 Mattermost 自托管地址

- **默认策略（关闭私网开关）**：只接受公网 `https://` 地址（Mattermost WebSocket 使用 `wss://`），自动拒绝 `localhost`、回环、RFC1918 私网、链路本地、CGNAT、ULA 以及 `.local` / `.internal` 地址。
- **启用「允许私网/局域网自托管地址」后**：允许连接你所控制的可信私网或本地自托管实例，Matrix 可使用 `http://` 内网地址，Mattermost 也会相应允许 `http://` 与 `ws://`。
- **无论开关状态如何，以下地址始终被硬拒绝**：
  - 云元数据端点（如 `169.254.169.254`、`169.254.170.2`、`fd00:ec2::254` 及云元数据主机名）
  - 非法主机语法与被禁止的特殊地址段
  - 非 `http`、`https`、`ws` 或 `wss` 协议
  - 包含 `user:pass@` 凭据的 URL

请求使用手动重定向模式，并在 DNS 解析及建连阶段重复校验实际拨号地址以防 DNS 重绑定。建议为自托管服务使用专用域名和 TLS，限制服务端访问范围，仅在可信局域网开启私网开关。

## 纯本地飞行模式和网络透明度

打开 **Air-Gapped Mode** 后，所有外部 IM 连接都会被硬阻断，包括微信 iLink、Matrix 同步、Mattermost WebSocket、REST 调用和媒体传输（Node Services 全局 Undici 层同步实施失败关闭拦截）。在途请求会被取消，Mattermost WebSocket 会关闭，内存中的身份缓存会清空。恢复联网后，通道按瞬时错误策略重新连接。

**Network Activity** 只展示脱敏后的主机、路径、状态和字节数，不记录 query token、Authorization header 或原始凭据。只有物理网络请求真正启动后，发送字节数才会计入审计记录。

## 故障排查

1. 先在通道卡片点击 **Test connection**，确认 URL、Token 和 Air-Gapped Mode 状态。
2. 确认机器人具备私聊读取和发送权限。
3. 重新生成配对码并在一对一私聊中发送。
4. 查看 **Settings › System › Network Activity** 和脱敏诊断包。
5. 遇到 401 或 403 时更新 Token。408、429、5xx 和 WebSocket 握手超时采用带 ±25% 随机抖动的指数退避自动重试（防多绑定同步重连风暴；非鉴权类永久 4xx 快速失败不死循环；飞书长连接遵循 `Retry-After`；钉钉 Stream 具备健康驻留期退避重置；Slack 文件上传触发 429 时同步限流冷却并解除 WAL 意图；Matrix 具备有界去重/重试表且在瞬时故障时保留 `/sync` 游标不丢事件；Mattermost 加固 WebSocket 生命周期与重试上限并在断连前优先校验 Token 有效性），发送状态不明确时会暂停自动重发以避免重复消息。
