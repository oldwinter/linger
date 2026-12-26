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

进入 **Settings › 设备与渠道 › 渠道（Channels）**（`/t/:tenantId/settings/channels`），打开对应通道的 3 步配置向导。连接测试只使用本地 Mock 或用户明确提供的服务器地址，不会把凭据写入浏览器持久化状态。凭据在 TeamHub 由 secretbox 加密保存，保存后不再明文回显。

> [!NOTE]
> **左侧栏集成位置**：左侧栏不再单列独立的「渠道」大分区。完成配对后，全部 9 个外部渠道都会统一呈现在 **Another Me** 节点下的旁聊树中，以离线品牌微标区分并与普通旁聊按最近活跃度混排（子项超过 4 项时，已断开且零未读的历史渠道会自动折叠为「历史渠道」）；进入渠道对话后，顶栏展示返回 Another Me 主对话的面包屑与 **渠道设置** 快捷入口。

## 六位配对码和单人认主

保存凭据后，LingerX 生成一次性六位配对码。将配对码发到机器人和你的账号之间的私聊中，服务端会把第一个成功认主的远端用户永久锁定为主人。配对码有 TTL，连续五次错误后锁定。多人房间、公开房间、群聊、机器人自己发出的消息和未配对发送者都会被忽略。

决策卡会以清晰 Markdown 展示，可回复 `1`、`2` 等数字或 `👍`。引用回复会被标记并阻止数字或表情误触发审批。媒体消息必须先完成大小检查和安全下载，超过上限或下载失败时不会降级为审批文本。

## 快捷控单指令（`/status` 与 `/stop`）

完成单人认主后，拥有者可以直接在已配对的外部 IM 私聊（涵盖上述 7 种纯出站通道以及 macOS iMessage 隔离渠道房间）发送以下两条内建控制指令，随时远程查询或中止 Another Me 在当前渠道房间内的任务：

- **`/status`**：显示当前渠道房间内活跃任务的阶段（运行中、启动中、排队中或后台执行中）和已用时间。仅在有用量数据时显示已消耗的 Token 数。
- **`/stop`**：在当前渠道房间中，系统会从符合条件的活跃任务里选取优先级最高的一项，发送幂等停止请求并回传结果。部分渠道用消息接收时间代替发送时间，iMessage 不比对发送时间。延迟送达的指令可能停止较新的任务，重试前请先用 `/status` 确认。

两条指令的权限严格绑定到当前配对的拥有者账号与渠道专属隔离房间，无法跨账号、跨房间或由未认主发送者触发。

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

打开 **Air-Gapped Mode** 后，所有外部 IM 连接都会被硬阻断，包括 Matrix 同步、Mattermost WebSocket、REST 调用和媒体传输。在途请求会被取消，Mattermost WebSocket 会关闭，内存中的身份缓存会清空。恢复联网后，通道按瞬时错误策略重新连接。

**Network Activity** 只展示脱敏后的主机、路径、状态和字节数，不记录 query token、Authorization header 或原始凭据。只有物理网络请求真正启动后，发送字节数才会计入审计记录。

## 故障排查

1. 先在通道卡片点击 **Test connection**，确认 URL、Token 和 Air-Gapped Mode 状态。
2. 确认机器人具备私聊读取和发送权限。
3. 重新生成配对码并在一对一私聊中发送。
4. 查看 **Settings › System › Network Activity** 和脱敏诊断包。
5. 遇到 401 或 403 时更新 Token。429、5xx 和 WebSocket 握手超时会自动退避重试（钉钉 Stream 在已建连后断线会自动重置重连退避，Slack 文件上传触发 429 时会同步限流冷却并解除 WAL 意图），发送状态不明确时会暂停自动重发以避免重复消息。
