# 外部个人 IM 通道

LingerX 的外部 IM 通道用于让 Another Me 通过个人账号与主人进行双向私聊。所有通道都遵循单人认主、出站发送前授权检查、Air-Gapped Mode 硬阻断和 Network Activity 脱敏记录。

## 支持的通道

| 通道        | 接入模式                         | 首次配置凭据                   |
| ----------- | -------------------------------- | ------------------------------ |
| Telegram    | Bot API 纯出站长轮询             | BotFather Bot Token            |
| Discord     | Gateway + REST 纯出站            | Bot Token 和必要 Intent        |
| 飞书 / Lark | 长连接 + REST                    | App ID、App Secret 和区域      |
| Slack       | Socket Mode + Web API            | App-Level Token 和 Bot Token   |
| 钉钉        | Stream + REST                    | Client ID 和 Client Secret     |
| Matrix      | Client-Server API `/sync` 长轮询 | Homeserver URL 和 Access Token |
| Mattermost  | API v4 + WebSocket               | Server URL 和 Bot Access Token |

进入 **Settings › Channels**，打开对应通道的 3 步配置向导。连接测试只使用本地 Mock 或用户明确提供的服务器地址，不会把凭据写入浏览器持久化状态。凭据在 TeamHub 由 secretbox 加密保存。

## 六位配对码和单人认主

保存凭据后，LingerX 生成一次性六位配对码。将配对码发到机器人和你的账号之间的私聊中，服务端会把第一个成功认主的远端用户永久锁定为主人。配对码有 TTL，连续五次错误后锁定。多人房间、公开房间、群聊、机器人自己发出的消息和未配对发送者都会被忽略。

决策卡会以清晰 Markdown 展示，可回复 `1`、`2` 等数字或 `👍`。引用回复会被标记并阻止数字或表情误触发审批。媒体消息必须先完成大小检查和安全下载，超过上限或下载失败时不会降级为审批文本。

## Matrix 和 Mattermost 自托管地址

默认只接受 HTTPS 公网地址。启用 **允许私网/局域网自托管地址** 后，Matrix 可以使用 HTTP 内网地址，Mattermost 的 WebSocket 也会使用 `ws://`。无论开关状态如何，以下地址始终被拒绝：

- `localhost`、回环、RFC1918、链路本地、CGNAT 和 ULA 地址
- `.local`、`.internal` 和云元数据地址
- 非 HTTP、HTTPS、WS 或 WSS scheme
- 包含 `user:pass@` 的 URL

请求使用手动重定向模式，并在发送前校验主机和解析出的地址。建议为自托管服务使用专用域名和 TLS，限制服务端访问范围，避免把私网开关用于不受信任的地址。

## 纯本地飞行模式和网络透明度

打开 **Air-Gapped Mode** 后，所有外部 IM 连接都会被硬阻断，包括 Matrix 同步、Mattermost WebSocket、REST 调用和媒体传输。在途请求会被取消，Mattermost WebSocket 会关闭，内存中的身份缓存会清空。恢复联网后，通道按瞬时错误策略重新连接。

**Network Activity** 只展示脱敏后的主机、路径、状态和字节数，不记录 query token、Authorization header 或原始凭据。只有物理网络请求真正启动后，发送字节数才会计入审计记录。

## 故障排查

1. 先在通道卡片点击 **Test connection**，确认 URL、Token 和 Air-Gapped Mode 状态。
2. 确认机器人具备私聊读取和发送权限。
3. 重新生成配对码并在一对一私聊中发送。
4. 查看 **Settings › System › Network Activity** 和脱敏诊断包。
5. 遇到 401 或 403 时更新 Token。429、5xx 和 WebSocket 握手超时会自动退避重试，发送状态不明确时会暂停自动重发以避免重复消息。
